import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAppleSignIn } from '../src/auth-handlers';
import { AppleAuth } from '../src/apple-auth';

type Row = Record<string, unknown>;

function createEnv(users: Row[]) {
  const writes: string[] = [];
  const DB = {
    prepare(query: string) {
      const q = query.toLowerCase();
      return {
        bind: (...params: unknown[]) => ({
          first: async () => {
            if (q.includes('from users where apple_user_id'))
              return users.find((u) => u.apple_user_id === params[0]) ?? null;
            if (q.includes('from users where email'))
              return users.find((u) => u.email === params[0]) ?? null;
            return null;
          },
          all: async () => ({ results: [] }),
          run: async () => {
            if (q.startsWith('update') || q.startsWith('insert')) writes.push(q);
            return { success: true };
          },
        }),
      };
    },
  };
  return { env: { DB, JWT_SECRET: 'test-secret' } as any, writes };
}

const victim = {
  id: 'u1', email: 'victim@example.com', subscription_tier: 'pro',
  api_token: 'secret-api-token', email_verified: 1, apple_user_id: null,
};

function post(body: Row) {
  return new Request('https://x/auth/apple', { method: 'POST', body: JSON.stringify(body) });
}

describe('Apple sign-in account linking', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('ignores a body email when the token has none', async () => {
    vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue({ sub: 'apple-1' } as any);
    const { env, writes } = createEnv([{ ...victim }]);
    const res = await handleAppleSignIn(
      post({ identity_token: 't', user_identifier: 'apple-1', email: victim.email }), env);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain('secret-api-token');
    expect(text).not.toContain('access_token');
    expect(writes.filter((w) => w.includes('apple_user_id'))).toEqual([]);
  });

  it('does not link on an unverified token email', async () => {
    vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue(
      { sub: 'apple-1', email: victim.email, email_verified: 'false' } as any);
    const { env } = createEnv([{ ...victim }]);
    const res = await handleAppleSignIn(post({ identity_token: 't', user_identifier: 'apple-1' }), env);
    expect(res.status).toBe(400);
  });

  it('refuses to overwrite a different existing Apple link', async () => {
    vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue(
      { sub: 'apple-2', email: victim.email, email_verified: 'true' } as any);
    const { env, writes } = createEnv([{ ...victim, apple_user_id: 'apple-1' }]);
    const res = await handleAppleSignIn(post({ identity_token: 't', user_identifier: 'apple-2' }), env);
    expect(res.status).toBe(409);
    expect(writes.filter((w) => w.includes("apple_user_id"))).toEqual([]);
  });

  it('lets a user linked by sub sign in without an email', async () => {
    vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue({ sub: 'apple-1' } as any);
    const { env } = createEnv([{ ...victim, apple_user_id: 'apple-1' }]);
    const res = await handleAppleSignIn(post({ identity_token: 't', user_identifier: 'apple-1' }), env);
    expect(res.status).toBe(200);
    expect((await res.json() as any).user_id).toBe('u1');
  });

  it('links using a verified token email (boolean or string)', async () => {
    for (const v of [true, 'true']) {
      vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue(
        { sub: 'apple-1', email: victim.email, email_verified: v } as any);
      const { env, writes } = createEnv([{ ...victim }]);
      const res = await handleAppleSignIn(post({ identity_token: 't', user_identifier: 'apple-1' }), env);
      expect(res.status).toBe(200);
      expect(writes.some((w) => w.includes('apple_user_id'))).toBe(true);
    }
  });

  it('accepts a website sign-in, which sends only the token', async () => {
    const verify = vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue({ sub: 'apple-1' } as any);
    const { env } = createEnv([{ ...victim, apple_user_id: 'apple-1' }]);
    const res = await handleAppleSignIn(post({ identity_token: 't' }), env);
    expect(res.status).toBe(200);
    expect((await res.json() as any).user_id).toBe('u1');
    expect(verify.mock.calls[0][1]).toEqual(
      ['com.codybontecou.imghost', 'com.codybontecou.imghost.mac', 'com.codybontecou.imghost.web']);
  });

  it('rejects a user identifier that does not match the token', async () => {
    vi.spyOn(AppleAuth, 'verifyIdentityToken').mockResolvedValue({ sub: 'apple-1' } as any);
    const { env } = createEnv([{ ...victim, apple_user_id: 'apple-1' }]);
    const res = await handleAppleSignIn(post({ identity_token: 't', user_identifier: 'apple-2' }), env);
    expect(res.status).toBe(401);
  });
});
