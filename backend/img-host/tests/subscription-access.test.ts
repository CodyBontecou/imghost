import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database, type Subscription, type User } from '../src/database';
import { checkSubscriptionAccess, handleSubscriptionStatus } from '../src/subscription-handlers';
import worker from '../src/index';
import { RateLimiter } from '../src/rate-limiter';

const now = Date.now();
const user: User = {
  id: 'user', email: 'user@example.com', password_hash: '', created_at: now,
  subscription_tier: 'pro', api_token: 'test-key', storage_limit_bytes: 10_000_000_000,
  email_verified: 1, is_anonymous: 0,
};
const subscription: Subscription = {
  id: 'subscription', user_id: user.id, tier: 'pro', status: 'active',
  current_period_end: now + 86_400_000, cancel_at_period_end: false,
  created_at: now, updated_at: now,
};
const db = new Database({} as D1Database);
const env = {
  DB: {} as D1Database, JWT_SECRET: 'test-secret', UPLOAD_TOKEN: 'legacy-token',
  IMAGES: { put: vi.fn(), get: vi.fn(), delete: vi.fn() },
};
beforeEach(() => {
  vi.spyOn(Database.prototype, 'getUserById').mockResolvedValue(user);
  vi.spyOn(Database.prototype, 'getUserByApiToken').mockResolvedValue(user);
  vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockResolvedValue(subscription);
  vi.spyOn(Database.prototype, 'getStorageUsage').mockResolvedValue({
    user_id: user.id, image_count: 0, total_bytes_used: 0,
  });
  vi.spyOn(Database.prototype, 'updateSubscriptionTierAndStatus').mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

describe('hard paywall', () => {
  it.each([0, 1])('denies active legacy free subscriptions (anonymous=%s)', async (is_anonymous) => {
    vi.mocked(db.getUserById).mockResolvedValue({ ...user, subscription_tier: 'free', is_anonymous });
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, tier: 'free' });
    expect((await checkSubscriptionAccess(user.id, db)).hasAccess).toBe(false);
  });
  it('denies accounts without a subscription record', async () => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue(null);
    expect((await checkSubscriptionAccess(user.id, db)).hasAccess).toBe(false);
  });
  it.each(['pro', 'enterprise', 'ultimate'] as const)('allows current %s subscriptions', async (tier) => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, tier });
    expect((await checkSubscriptionAccess(user.id, db)).hasAccess).toBe(true);
  });
  it.each([
    { status: 'trialing', trial_ends_at: now + 86_400_000 },
    { cancel_at_period_end: true },
  ] as const)('allows current trials and cancelled renewal: %j', async (overrides) => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, ...overrides });
    expect((await checkSubscriptionAccess(user.id, db)).hasAccess).toBe(true);
  });
  it.each([
    { current_period_end: now - 1 },
    { current_period_end: undefined },
    { status: 'trialing', current_period_end: undefined, trial_ends_at: undefined },
    { status: 'trialing', trial_ends_at: now - 1 },
    { status: 'expired' }, { status: 'past_due' },
    { status: 'cancelled', current_period_end: now - 1 },
  ] as const)('denies invalid subscriptions: %j', async (overrides) => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, ...overrides });
    expect((await checkSubscriptionAccess(user.id, db)).hasAccess).toBe(false);
  });
  it('reports no access for legacy free subscriptions', async () => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, tier: 'free' });
    const response = await handleSubscriptionStatus(new Request('https://example.com/subscription/status', {
      headers: { 'X-API-Key': 'test-key' },
    }), env);
    expect(await response.json()).toMatchObject({ has_access: false, will_renew: false });
  });
  it.each(['/upload', '/api/export'])('blocks unpaid requests to %s before processing files', async (path) => {
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, tier: 'free' });
    const response = await worker.fetch(new Request(`https://example.com${path}`, {
      method: 'POST', headers: { 'X-API-Key': 'test-key' },
    }), env as any, {} as ExecutionContext);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ subscription_required: true });
    expect(env.IMAGES.put).not.toHaveBeenCalled();
  });
});

describe('free plan', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(32).fill(0)]);
  const withFreePlan = (limit?: string) => ({
    ...env, FREE_UPLOAD_LIMIT: limit, IMAGES: { put: vi.fn(), get: vi.fn(), delete: vi.fn() },
    DB: {
      prepare: () => ({ bind: () => ({
        first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }),
      }) }),
    } as unknown as D1Database,
  });
  const stored = (image_count: number) => vi.mocked(db.getStorageUsage).mockResolvedValue({
    user_id: user.id, image_count, total_bytes_used: image_count * 1000,
  });
  const upload = (target: ReturnType<typeof withFreePlan>, bytes: Uint8Array = png) => {
    const form = new FormData();
    form.append('image', new File([bytes as BlobPart], 'a.png', { type: 'image/png' }));
    return worker.fetch(new Request('https://example.com/upload', {
      method: 'POST', headers: { 'X-API-Key': 'test-key' }, body: form,
    }), target as any, {} as ExecutionContext);
  };

  beforeEach(() => {
    const freeUser = { ...user, subscription_tier: 'free' as const, storage_limit_bytes: 0 };
    vi.mocked(db.getUserById).mockResolvedValue(freeUser);
    vi.mocked(db.getUserByApiToken).mockResolvedValue(freeUser);
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue({ ...subscription, tier: 'free' });
  });

  it('accepts uploads up to the limit, then asks for a plan', async () => {
    const target = withFreePlan('10');
    stored(9);
    expect((await upload(target)).status).toBe(200);
    expect(target.IMAGES.put).toHaveBeenCalledTimes(1);
    stored(10);
    const refused = await upload(target);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: 'free_limit_reached', subscription_required: true, free_upload_limit: 10,
    });
    expect(target.IMAGES.put).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', '0', '-5', 'ten', '1.5'])('is off when the limit is %j', async (limit) => {
    const target = withFreePlan(limit);
    const response = await upload(target);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'subscription_required' });
    expect(target.IMAGES.put).not.toHaveBeenCalled();
  });

  it('refuses files over 50 MB', async () => {
    const target = withFreePlan('10');
    const big = new Uint8Array(50 * 1024 * 1024 + 1);
    big.set(png);
    const response = await upload(target, big);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'free_file_too_large', upgrade_required: true });
    expect(target.IMAGES.put).not.toHaveBeenCalled();
  });

  it('caps uploads per day', async () => {
    vi.spyOn(RateLimiter.prototype, 'checkUserRateLimit').mockResolvedValue({
      allowed: false, limit: 20, remaining: 0, reset: now + 1000,
    });
    const target = withFreePlan('10');
    const response = await upload(target);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: 'free_daily_limit' });
    expect(target.IMAGES.put).not.toHaveBeenCalled();
  });

  it('never limits paying subscribers', async () => {
    vi.mocked(db.getUserById).mockResolvedValue(user);
    vi.mocked(db.getUserByApiToken).mockResolvedValue(user);
    vi.mocked(db.getSubscriptionByUserId).mockResolvedValue(subscription);
    const daily = vi.spyOn(RateLimiter.prototype, 'checkUserRateLimit');
    stored(5000);
    expect((await upload(withFreePlan('10'))).status).toBe(200);
    expect(daily).not.toHaveBeenCalled();
  });

  it.each([['10', 3, 10, 7], ['10', 40, 10, 0], [undefined, 3, 0, 0]] as const)(
    'reports the allowance (limit %s, %i stored)', async (limit, count, free_upload_limit, free_uploads_remaining) => {
      stored(count);
      const response = await handleSubscriptionStatus(new Request('https://example.com/subscription/status', {
        headers: { 'X-API-Key': 'test-key' },
      }), withFreePlan(limit));
      expect(await response.json()).toMatchObject({ has_access: false, free_upload_limit, free_uploads_remaining });
    });
});
