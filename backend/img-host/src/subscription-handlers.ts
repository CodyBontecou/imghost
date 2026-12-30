// Subscription endpoint handlers for Apple In-App Purchases
import { Database } from './database';
import { AppleIAP } from './apple-iap';
import { resolveAuthenticatedUser } from './request-auth';

interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  APPLE_BUNDLE_ID?: string;
  APPLE_ALLOW_SANDBOX?: string;
  FREE_UPLOAD_LIMIT?: string;
}

/** Largest file the free plan accepts. */
export const FREE_MAX_FILE_SIZE = 50 * 1024 * 1024;
/** Uploads per day on the free plan. Deleting frees a slot, so this caps endless replacing. */
export const FREE_DAILY_UPLOADS = 20;

/** How many files an account without a plan may keep. 0 (or unset) turns the free plan off. */
export function getFreeUploadLimit(env: { FREE_UPLOAD_LIMIT?: string }): number {
  const limit = Number(env.FREE_UPLOAD_LIMIT ?? 0);
  return Number.isInteger(limit) && limit > 0 ? limit : 0;
}

/** Free plan allowance for an account with `storedCount` files. */
export function getFreeAllowance(env: { FREE_UPLOAD_LIMIT?: string }, storedCount: number) {
  const limit = getFreeUploadLimit(env);
  return { limit, remaining: Math.max(0, limit - storedCount), storageBytes: limit * FREE_MAX_FILE_SIZE };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const MAX_TRANSACTION_TRANSFERS_PER_WINDOW = 3;
const TRANSFER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Grant an Apple transaction to `userId`. If another account owns it, the
 * entitlement moves (previous owner is downgraded) subject to a transfer limit.
 * Returns a Response on refusal, or null on success.
 */
async function grantAppleTransaction(
  db: Database,
  userId: string,
  transaction: { originalTransactionId: string; productId: string; expiresDate: number },
  tier: 'trial' | 'pro' | 'enterprise' | 'ultimate',
  status: 'active' | 'trialing',
  trialEndsAt: number | undefined
): Promise<Response | null> {
  const owner = await db.getSubscriptionByAppleTransactionId(transaction.originalTransactionId);
  const previousOwnerId = owner && owner.user_id !== userId ? owner.user_id : undefined;

  if (previousOwnerId) {
    const recent = await db.countAppleTransactionTransfers(
      transaction.originalTransactionId,
      Date.now() - TRANSFER_WINDOW_MS
    );
    if (recent >= MAX_TRANSACTION_TRANSFERS_PER_WINDOW) {
      return json({ error: 'This subscription was moved between accounts too many times recently. Try again later.' }, 429);
    }
  }

  const currentSubscription = await db.getSubscriptionByUserId(userId);
  await db.claimAppleSubscription(
    userId,
    tier,
    status,
    transaction.originalTransactionId,
    transaction.productId,
    transaction.expiresDate,
    trialEndsAt,
    !!currentSubscription,
    previousOwnerId
  );
  return null;
}

/**
 * Get authenticated user from request
 */
async function getAuthenticatedUser(request: Request, env: Env) {
  const db = new Database(env.DB);
  return resolveAuthenticatedUser(request, env, db);
}

/**
 * Verify purchase and activate subscription
 * POST /subscription/verify-purchase
 * Body: { signedTransaction: string }
 */
export async function handleVerifyPurchase(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const user = await getAuthenticatedUser(request, env);

  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  try {
    const body = await request.json() as { signedTransaction: string };
    const { signedTransaction } = body;

    if (!signedTransaction) {
      return json({ error: 'signedTransaction is required' }, 400);
    }

    // Initialize Apple IAP verifier (Production only unless APPLE_ALLOW_SANDBOX=true)
    const bundleId = env.APPLE_BUNDLE_ID || 'com.codybontecou.imghost';
    const appleIAP = new AppleIAP(bundleId, { allowSandbox: env.APPLE_ALLOW_SANDBOX === 'true' });

    // Verify the transaction
    const result = await appleIAP.verifyTransaction(signedTransaction);

    if (!result.isValid || !result.transaction) {
      console.error('Transaction verification failed:', result.error);
      return json({
        error: 'Invalid transaction',
        details: result.error,
      }, 400);
    }

    const transaction = result.transaction;
    console.log(`Verified transaction: productId=${transaction.productId}, env=${transaction.environment}, expires=${new Date(transaction.expiresDate).toISOString()}`);

    // Determine tier and status
    const isTrialPeriod = result.isTrialPeriod;
    const productTier = appleIAP.getTierFromProductId(transaction.productId);
    const tier = isTrialPeriod ? 'trial' : productTier;
    const status = isTrialPeriod ? 'trialing' : 'active';
    const trialEndsAt = isTrialPeriod ? transaction.expiresDate : undefined;

    const refused = await grantAppleTransaction(db, user.id, transaction, tier, status, trialEndsAt);
    if (refused) return refused;

    // Get updated user info
    const updatedUser = await db.getUserById(user.id);
    const usage = await db.getStorageUsage(user.id);

    return json({
      success: true,
      subscription: {
        status,
        tier,
        product_id: transaction.productId,
        expires_at: new Date(transaction.expiresDate).toISOString(),
        is_trial_period: isTrialPeriod,
        trial_ends_at: trialEndsAt ? new Date(trialEndsAt).toISOString() : undefined,
      },
      user: {
        subscription_tier: updatedUser?.subscription_tier,
        storage_limit_bytes: updatedUser?.storage_limit_bytes,
        storage_used_bytes: usage.total_bytes_used,
        image_count: usage.image_count,
      },
    });
  } catch (error) {
    console.error('Verify purchase error:', error);
    return json({ error: 'Failed to verify purchase' }, 500);
  }
}

/**
 * Get current subscription status
 * GET /subscription/status
 */
export async function handleSubscriptionStatus(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const user = await getAuthenticatedUser(request, env);

  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  try {
    const subscription = await db.getSubscriptionByUserId(user.id);
    const usage = await db.getStorageUsage(user.id);
    const free = getFreeAllowance(env, usage.image_count);

    if (!subscription) {
      return json({
        status: 'none',
        tier: 'trial',
        has_access: false,
        will_renew: false,
        free_upload_limit: free.limit,
        free_uploads_remaining: free.remaining,
        user: {
          subscription_tier: user.subscription_tier,
          storage_limit_bytes: free.storageBytes || user.storage_limit_bytes,
          storage_used_bytes: usage.total_bytes_used,
          image_count: usage.image_count,
        },
      });
    }

    // Use the same entitlement policy as uploads and exports.
    const access = await checkSubscriptionAccess(user.id, db);
    const effectiveStatus = access.status;
    const hasAccess = access.hasAccess;
    const now = Date.now();

    // Calculate trial days remaining
    let trialDaysRemaining: number | undefined;
    if (subscription.trial_ends_at && subscription.status === 'trialing') {
      const msRemaining = subscription.trial_ends_at - now;
      trialDaysRemaining = Math.max(0, Math.ceil(msRemaining / (24 * 60 * 60 * 1000)));
    }

    return json({
      status: effectiveStatus,
      tier: subscription.tier,
      has_access: hasAccess,
      product_id: subscription.apple_product_id,
      expires_at: subscription.current_period_end
        ? new Date(subscription.current_period_end).toISOString()
        : undefined,
      trial_ends_at: subscription.trial_ends_at
        ? new Date(subscription.trial_ends_at).toISOString()
        : undefined,
      trial_days_remaining: trialDaysRemaining,
      will_renew: hasAccess && !subscription.cancel_at_period_end,
      free_upload_limit: free.limit,
      free_uploads_remaining: free.remaining,
      user: {
        subscription_tier: user.subscription_tier,
        storage_limit_bytes: (!hasAccess && free.storageBytes) || user.storage_limit_bytes,
        storage_used_bytes: usage.total_bytes_used,
        image_count: usage.image_count,
      },
    });
  } catch (error) {
    console.error('Subscription status error:', error);
    return json({ error: 'Failed to get subscription status' }, 500);
  }
}

/**
 * Restore purchases from App Store
 * POST /subscription/restore
 * Body: { signedTransactions: string[] }
 */
export async function handleRestorePurchases(request: Request, env: Env): Promise<Response> {
  const db = new Database(env.DB);
  const user = await getAuthenticatedUser(request, env);

  if (!user) {
    return json({ error: 'Unauthorized' }, 401);
  }

  try {
    const body = await request.json() as { signedTransactions: string[] };
    const { signedTransactions } = body;

    if (!signedTransactions || !Array.isArray(signedTransactions) || signedTransactions.length === 0) {
      return json({ error: 'signedTransactions array is required' }, 400);
    }

    // Initialize Apple IAP verifier (Production only unless APPLE_ALLOW_SANDBOX=true)
    const bundleId = env.APPLE_BUNDLE_ID || 'com.codybontecou.imghost';
    const appleIAP = new AppleIAP(bundleId, { allowSandbox: env.APPLE_ALLOW_SANDBOX === 'true' });

    // Find the most recent valid subscription
    let latestTransaction: {
      transaction: any;
      isTrialPeriod: boolean;
    } | null = null;

    for (const signedTransaction of signedTransactions) {
      const result = await appleIAP.verifyTransaction(signedTransaction);

      if (result.isValid && result.transaction) {
        // Check if this is more recent than current latest
        if (!latestTransaction || result.transaction.expiresDate > latestTransaction.transaction.expiresDate) {
          latestTransaction = {
            transaction: result.transaction,
            isTrialPeriod: result.isTrialPeriod,
          };
        }
      }
    }

    if (!latestTransaction) {
      return json({
        success: false,
        message: 'No valid subscriptions found to restore',
      });
    }

    const { transaction, isTrialPeriod } = latestTransaction;

    // Check if subscription is expired
    const now = Date.now();
    if (transaction.expiresDate < now) {
      return json({
        success: false,
        message: 'All subscriptions have expired',
        expired_at: new Date(transaction.expiresDate).toISOString(),
      });
    }

    // Determine tier and status
    const productTier = appleIAP.getTierFromProductId(transaction.productId);
    const tier = isTrialPeriod ? 'trial' : productTier;
    const status = isTrialPeriod ? 'trialing' : 'active';
    const trialEndsAt = isTrialPeriod ? transaction.expiresDate : undefined;

    const refused = await grantAppleTransaction(db, user.id, transaction, tier, status, trialEndsAt);
    if (refused) return refused;

    // Get updated user info
    const updatedUser = await db.getUserById(user.id);
    const usage = await db.getStorageUsage(user.id);

    return json({
      success: true,
      message: 'Subscription restored successfully',
      subscription: {
        status,
        tier,
        product_id: transaction.productId,
        expires_at: new Date(transaction.expiresDate).toISOString(),
        is_trial_period: isTrialPeriod,
        trial_ends_at: trialEndsAt ? new Date(trialEndsAt).toISOString() : undefined,
      },
      user: {
        subscription_tier: updatedUser?.subscription_tier,
        storage_limit_bytes: updatedUser?.storage_limit_bytes,
        storage_used_bytes: usage.total_bytes_used,
        image_count: usage.image_count,
      },
    });
  } catch (error) {
    console.error('Restore purchases error:', error);
    return json({ error: 'Failed to restore purchases' }, 500);
  }
}

/**
 * Check if user has subscription access (helper for other handlers).
 * Only a current paid subscription or subscription trial grants access.
 * Legacy free accounts remain valid identities but have no hosting entitlement.
 */
export async function checkSubscriptionAccess(userId: string, db: Database): Promise<{
  hasAccess: boolean;
  tier: string;
  status: string;
  reason?: string;
}> {
  const user = await db.getUserById(userId);
  if (!user) {
    return { hasAccess: false, tier: 'free', status: 'none', reason: 'User not found' };
  }

  const subscription = await db.getSubscriptionByUserId(userId);

  // An account without a subscription has no hosting access
  if (!subscription) {
    return { hasAccess: false, tier: user.subscription_tier, status: 'none', reason: 'No subscription' };
  }

  if (subscription.tier === 'free') {
    return { hasAccess: false, tier: 'free', status: 'none', reason: 'Subscription required' };
  }

  // App Store subscriptions always have an expiration date. Do not grant
  // indefinite access to legacy trial or malformed subscription records.
  if (!subscription.current_period_end) {
    return { hasAccess: false, tier: subscription.tier, status: 'none', reason: 'No subscription expiration' };
  }

  const now = Date.now();

  // Check trial expiration
  if (subscription.status === 'trialing' && subscription.trial_ends_at && subscription.trial_ends_at <= now) {
    await db.updateSubscriptionTierAndStatus(userId, 'free', 'expired');
    return { hasAccess: false, tier: 'free', status: 'expired', reason: 'Trial expired' };
  }

  // Check subscription period expiration
  if (subscription.current_period_end && subscription.current_period_end <= now) {
    if (subscription.status === 'active' || subscription.status === 'trialing') {
      await db.updateSubscriptionTierAndStatus(userId, 'free', 'expired');
      return { hasAccess: false, tier: 'free', status: 'expired', reason: 'Subscription expired' };
    }
  }

  // Active subscription or trial
  if (subscription.status === 'active' || subscription.status === 'trialing') {
    return { hasAccess: true, tier: subscription.tier, status: subscription.status };
  }

  // Cancelled, past due, or other status
  return { hasAccess: false, tier: subscription.tier, status: subscription.status, reason: `Subscription ${subscription.status}` };
}
