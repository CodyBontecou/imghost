import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database, type User } from '../src/database';
import { AppleAuth } from '../src/apple-auth';
import { RateLimiter } from '../src/rate-limiter';
import { handleAppleSignIn } from '../src/auth-handlers';

const base: User = {
  id: 'u1', email: 'a@example.com', password_hash: 'hash', created_at: 1,
  subscription_tier: 'free', api_token: 'old-api', storage_limit_bytes: 1,
  email_verified: 0, is_anonymous: 0,
};
const env: any = { DB: {}, JWT_SECRET: 's', IOS_CLIENT_ID: 'x', APPLE_CLIENT_ID: 'x' };
const req = () => new Request('https://x/auth/apple', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ identity_token: 't', user_identifier: 'apple1' }),
});
afterEach(() => vi.restoreAllMocks());

function setup(user: User) {
  vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue({ sub: 'apple1', email: user.email, email_verified: 'true' } as any);
  vi.spyOn(Database.prototype, 'getUserByAppleId').mockResolvedValue(null);
  vi.spyOn(Database.prototype, 'getUserByEmail').mockResolvedValue(user);
  vi.spyOn(Database.prototype, 'createRefreshToken').mockResolvedValue({} as any);
  vi.spyOn(RateLimiter.prototype, 'checkIpRateLimit').mockResolvedValue({ allowed: true } as any);
  return {
    reset: vi.spyOn(Database.prototype, 'linkAppleIdToUnverifiedUser').mockResolvedValue('new-api'),
    link: vi.spyOn(Database.prototype, 'linkAppleIdToUser').mockResolvedValue(),
  };
}

describe('Apple link to existing account', () => {
  it('resets credentials for unverified accounts', async () => {
    const { reset, link } = setup({ ...base });
    const res = await handleAppleSignIn(req(), env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).api_token).toBe('new-api');
    expect(reset).toHaveBeenCalledWith('u1', 'apple1');
    expect(link).not.toHaveBeenCalled();
  });
  it('leaves verified accounts unchanged', async () => {
    const { reset, link } = setup({ ...base, email_verified: 1 });
    const res = await handleAppleSignIn(req(), env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).api_token).toBe('old-api');
    expect(reset).not.toHaveBeenCalled();
    expect(link).toHaveBeenCalled();
  });
  it('batches the credential reset in one D1 batch', async () => {
    const calls: string[] = [];
    const stmt = (q: string) => ({ bind: () => ({ q }) });
    const d1: any = { prepare: (q: string) => stmt(q), batch: async (s: any[]) => { calls.push(...s.map((x) => x.q)); } };
    const token = await new Database(d1).linkAppleIdToUnverifiedUser('u1', 'apple1');
    expect(token).not.toBe('old-api');
    expect(calls.some((q) => q.includes("password_hash = 'APPLE_SIGN_IN_ONLY'") && q.includes('api_token'))).toBe(true);
    expect(calls.some((q) => q.includes('refresh_tokens SET revoked = 1'))).toBe(true);
  });
});
