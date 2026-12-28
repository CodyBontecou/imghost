// Apple In-App Purchase verification for StoreKit 2
import { verifyAppleJws } from './apple-jws';
// Handles JWS (JSON Web Signature) verification and validation

export interface DecodedTransaction {
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  purchaseDate: number;
  expiresDate: number;
  type: 'Auto-Renewable Subscription' | 'Non-Consumable' | 'Consumable';
  inAppOwnershipType: 'PURCHASED' | 'FAMILY_SHARED';
  signedDate: number;
  environment: 'Production' | 'Sandbox';
  bundleId: string;
  offerType?: number; // 1 = introductory, 2 = promotional, 3 = offer code
  offerIdentifier?: string;
}

export interface AppleVerificationResult {
  isValid: boolean;
  transaction?: DecodedTransaction;
  error?: string;
  isTrialPeriod: boolean;
  status: 'active' | 'expired' | 'billing_retry' | 'grace_period' | 'unknown';
}

export interface SubscriptionStatusResponse {
  status: 'active' | 'trialing' | 'expired' | 'none';
  productId?: string;
  expiresDate?: number;
  trialEndsAt?: number;
  willRenew: boolean;
  originalTransactionId?: string;
}

export interface AppleIAPOptions {
  /** Accept Sandbox-environment transactions (App Review / TestFlight). Default: false. */
  allowSandbox?: boolean;
  /** Clock override (tests). */
  now?: () => number;
  /** DER of the pinned root certificate override (tests only). */
  rootCertDer?: Uint8Array;
}

const MAX_SIGNED_AGE_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const MAX_TERM_MS = 400 * 24 * 60 * 60 * 1000;

export class AppleIAP {
  private bundleId: string;
  private allowSandbox: boolean;
  private now: () => number;
  private rootCertDer?: Uint8Array;

  constructor(bundleId: string, options: AppleIAPOptions = {}) {
    this.bundleId = bundleId;
    this.allowSandbox = options.allowSandbox ?? false;
    this.now = options.now ?? Date.now;
    this.rootCertDer = options.rootCertDer;
  }

  /**
   * Decode a JWS signed transaction from StoreKit 2, verifying its ES256 signature
   * and x5c chain against the pinned Apple Root CA. Returns null if verification fails.
   */
  async decodeJWS(jwsString: string): Promise<DecodedTransaction | null> {
    try {
      const { payload } = await verifyAppleJws(jwsString, this.now(), this.rootCertDer);

      const transaction: DecodedTransaction = {
        transactionId: payload.transactionId,
        originalTransactionId: payload.originalTransactionId,
        productId: payload.productId,
        purchaseDate: payload.purchaseDate,
        expiresDate: payload.expiresDate,
        type: payload.type,
        inAppOwnershipType: payload.inAppOwnershipType,
        signedDate: payload.signedDate,
        environment: payload.environment,
        bundleId: payload.bundleId,
        offerType: payload.offerType,
        offerIdentifier: payload.offerIdentifier,
      };

      return transaction;
    } catch (error) {
      console.error('Failed to verify JWS:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  /**
   * Verify a signed transaction and return subscription status
   */
  async verifyTransaction(signedTransaction: string): Promise<AppleVerificationResult> {
    const invalid = (error: string): AppleVerificationResult => ({
      isValid: false,
      error,
      isTrialPeriod: false,
      status: 'unknown',
    });
    try {
      const transaction = await this.decodeJWS(signedTransaction);

      if (!transaction) {
        return {
          isValid: false,
          error: 'Failed to decode transaction',
          isTrialPeriod: false,
          status: 'unknown',
        };
      }

      // Validate bundle ID matches
      if (transaction.bundleId !== this.bundleId) {
        return {
          isValid: false,
          error: `Bundle ID mismatch: expected ${this.bundleId}, got ${transaction.bundleId}`,
          isTrialPeriod: false,
          status: 'unknown',
        };
      }

      // Production only, unless Sandbox is explicitly enabled by configuration
      if (
        transaction.environment !== 'Production' &&
        !(this.allowSandbox && transaction.environment === 'Sandbox')
      ) {
        return invalid(`Unsupported transaction environment: ${transaction.environment}`);
      }

      // Sanity-check the signed fields
      const isId = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 64;
      const now = this.now();
      if (
        !isId(transaction.transactionId) ||
        !isId(transaction.originalTransactionId) ||
        !(Object.values(PRODUCT_IDS) as string[]).includes(transaction.productId) ||
        transaction.type !== 'Auto-Renewable Subscription' ||
        typeof transaction.expiresDate !== 'number' ||
        typeof transaction.purchaseDate !== 'number' ||
        !Number.isFinite(transaction.expiresDate) ||
        !Number.isFinite(transaction.purchaseDate) ||
        transaction.purchaseDate > now + 5 * 60 * 1000 ||
        transaction.expiresDate <= transaction.purchaseDate ||
        transaction.expiresDate - transaction.purchaseDate > MAX_TERM_MS ||
        transaction.signedDate < now - MAX_SIGNED_AGE_MS
      ) {
        return invalid('Invalid transaction fields');
      }

      // Determine if this is a trial period
      // offerType 1 = introductory offer (includes free trials)
      const isTrialPeriod = transaction.offerType === 1;

      // Determine subscription status
      let status: AppleVerificationResult['status'] = 'unknown';

      if (transaction.expiresDate > now) {
        status = 'active';
      } else {
        // Check if within grace period (typically 16 days for billing retry)
        const gracePeriodMs = 16 * 24 * 60 * 60 * 1000; // 16 days
        if (transaction.expiresDate + gracePeriodMs > now) {
          status = 'billing_retry';
        } else {
          status = 'expired';
        }
      }

      return {
        isValid: true,
        transaction,
        isTrialPeriod,
        status,
      };
    } catch (error) {
      console.error('Transaction verification failed:', error);
      return {
        isValid: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        isTrialPeriod: false,
        status: 'unknown',
      };
    }
  }

  /**
   * Get subscription status from a verified transaction
   */
  getSubscriptionStatus(transaction: DecodedTransaction): SubscriptionStatusResponse {
    const now = Date.now();
    const isTrialPeriod = transaction.offerType === 1;
    const isActive = transaction.expiresDate > now;

    if (!isActive) {
      return {
        status: 'expired',
        productId: transaction.productId,
        expiresDate: transaction.expiresDate,
        willRenew: false,
        originalTransactionId: transaction.originalTransactionId,
      };
    }

    return {
      status: isTrialPeriod ? 'trialing' : 'active',
      productId: transaction.productId,
      expiresDate: transaction.expiresDate,
      trialEndsAt: isTrialPeriod ? transaction.expiresDate : undefined,
      willRenew: true, // We can't determine this from the transaction alone
      originalTransactionId: transaction.originalTransactionId,
    };
  }

  /**
   * Determine the tier based on product ID.
   * imghost.pro.*       → 'pro'       (Starter, 10 GB, $2/mo)
   * imghost.enterprise.* → 'enterprise' (Pro plan, 100 GB, $7.50/mo)
   * imghost.ultimate.*  → 'ultimate'  (Ultimate, 1 TB, $25/mo)
   */
  getTierFromProductId(productId: string): 'pro' | 'enterprise' | 'ultimate' {
    if (productId.startsWith('imghost.ultimate')) {
      return 'ultimate';
    }
    if (productId.startsWith('imghost.enterprise')) {
      return 'enterprise';
    }
    // imghost.pro.monthly / imghost.pro.yearly (legacy → Starter 10 GB)
    return 'pro';
  }
}

// Product IDs for all subscription plans
export const PRODUCT_IDS = {
  // Starter — 10 GB @ $2/mo (legacy product IDs kept for existing subscribers)
  STARTER_MONTHLY: 'imghost.pro.monthly',
  STARTER_YEARLY: 'imghost.pro.yearly',
  // Pro — 100 GB @ $7.50/mo
  PRO_MONTHLY: 'imghost.enterprise.monthly',
  PRO_YEARLY: 'imghost.enterprise.yearly',
  // Ultimate — 1 TB @ $25/mo
  ULTIMATE_MONTHLY: 'imghost.ultimate.monthly',
  ULTIMATE_YEARLY: 'imghost.ultimate.yearly',
} as const;

// Trial period duration (7 days)
export const TRIAL_PERIOD_DAYS = 7;
export const TRIAL_PERIOD_MS = TRIAL_PERIOD_DAYS * 24 * 60 * 60 * 1000;
