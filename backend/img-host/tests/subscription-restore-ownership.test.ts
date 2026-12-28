import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database, type Subscription, type User } from '../src/database';
import { AppleIAP } from '../src/apple-iap';
import { handleRestorePurchases, handleVerifyPurchase } from '../src/subscription-handlers';

const auth = vi.hoisted(() => ({ current: '', users: {} as Record<string, unknown> }));
vi.mock('../src/request-auth', () => ({ resolveAuthenticatedUser: async () => auth.users[auth.current] }));

const TXN = 'orig-1';
const users = auth.users as Record<string, User>;
let subs: Record<string, Subscription>;
let transfers: number;

const mkUser = (id: string): User => ({
  id, email: `${id}@example.com`, password_hash: '', created_at: 0, subscription_tier: 'free',
  api_token: id, storage_limit_bytes: 1, email_verified: 1, is_anonymous: 0,
});
const env = { DB: {} as D1Database, JWT_SECRET: 's' };
const req = (body: unknown) =>
  new Request('https://x/subscription/restore', { method: 'POST', body: JSON.stringify(body) });
const hasAccess = (id: string) =>
  !!subs[id] && subs[id].tier !== 'free' && subs[id].status !== 'expired' && !!subs[id].apple_original_transaction_id;

beforeEach(() => {
  subs = {};
  transfers = 0;
  for (const id of ['A', 'B']) users[id] = mkUser(id);
  vi.spyOn(Database.prototype, 'getUserById').mockImplementation(async (id: string) => users[id] ?? null);
  vi.spyOn(Database.prototype, 'getStorageUsage').mockResolvedValue({ user_id: '', image_count: 0, total_bytes_used: 0 });
  vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockImplementation(async (id: string) => subs[id] ?? null);
  vi.spyOn(Database.prototype, 'getSubscriptionByAppleTransactionId').mockImplementation(
    async (t: string) => Object.values(subs).find((s) => s.apple_original_transaction_id === t) ?? null
  );
  vi.spyOn(Database.prototype, 'countAppleTransactionTransfers').mockImplementation(async () => transfers);
  vi.spyOn(Database.prototype, 'claimAppleSubscription').mockImplementation(
    async (uid, tier, status, txn, product, end, _t, _has, prev) => {
      if (prev) {
        subs[prev] = { ...subs[prev], tier: 'free', status: 'expired', apple_original_transaction_id: undefined };
        transfers++;
      }
      subs[uid] = {
        id: uid, user_id: uid, tier, status, apple_original_transaction_id: txn, apple_product_id: product,
        current_period_end: end, cancel_at_period_end: false, created_at: 0, updated_at: 0,
      };
    }
  );
  vi.spyOn(AppleIAP.prototype, 'verifyTransaction').mockResolvedValue({
    isValid: true,
    isTrialPeriod: false,
    transaction: { originalTransactionId: TXN, productId: 'imghost.pro.monthly', expiresDate: Date.now() + 1e9 },
  } as never);
  vi.spyOn(AppleIAP.prototype, 'getTierFromProductId').mockReturnValue('pro');
});
afterEach(() => vi.restoreAllMocks());

async function restore(id: string, fn: typeof handleRestorePurchases = handleRestorePurchases) {
  auth.current = id;
  return fn(req({ signedTransactions: ['t'], signedTransaction: 't' }), env);
}

describe('restore ownership', () => {
  it('moves the entitlement to the latest claimant only', async () => {
    const m = { handleRestorePurchases, handleVerifyPurchase };
    expect((await restore('A', m.handleRestorePurchases)).status).toBe(200);
    expect(hasAccess('A')).toBe(true);
    expect((await restore('B', m.handleRestorePurchases)).status).toBe(200);
    expect(hasAccess('B')).toBe(true);
    expect(hasAccess('A')).toBe(false);
  });

  it('same-user restore works and does not count as a transfer', async () => {
    const m = { handleRestorePurchases, handleVerifyPurchase };
    await restore('A', m.handleRestorePurchases);
    expect((await restore('A', m.handleRestorePurchases)).status).toBe(200);
    expect(hasAccess('A')).toBe(true);
    expect(transfers).toBe(0);
  });

  it('refuses after too many recent moves, and verify-purchase uses the same rule', async () => {
    const m = { handleRestorePurchases, handleVerifyPurchase };
    await restore('A', m.handleRestorePurchases);
    transfers = 3;
    expect((await restore('B', m.handleRestorePurchases)).status).toBe(429);
    expect((await restore('B', m.handleVerifyPurchase)).status).toBe(429);
    expect(hasAccess('A')).toBe(true);
    expect(hasAccess('B')).toBe(false);
  });
});
