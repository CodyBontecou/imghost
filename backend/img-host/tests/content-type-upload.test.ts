import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { normalizeContentType } from '../src/index';
import { Database } from '../src/database';
import { ContentModerator } from '../src/content-moderation';

const user = {
  id: 'u1',
  email: 'a@example.com',
  password_hash: 'x',
  created_at: Date.now(),
  subscription_tier: 'pro',
  api_token: 'tok',
  storage_limit_bytes: 1_000_000_000,
  email_verified: 1,
  is_anonymous: 0,
};

beforeEach(() => {
  const now = Date.now();
  vi.spyOn(Database.prototype, 'getUserByApiToken').mockResolvedValue(user as any);
  vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockResolvedValue({
    id: 's', user_id: user.id, tier: 'pro', status: 'active',
    current_period_end: now + 86_400_000, cancel_at_period_end: false,
    created_at: now, updated_at: now,
  } as any);
  vi.spyOn(Database.prototype, 'getStorageUsage').mockResolvedValue({
    user_id: user.id, image_count: 0, total_bytes_used: 0,
  } as any);
});
afterEach(() => vi.restoreAllMocks());

function createEnv() {
  return {
    DB: {
      prepare(query: string) {
        const q = query.toLowerCase();
        return {
          bind: (..._p: unknown[]) => ({
            first: async () => (q.includes('from users') ? user : null),
            all: async () => ({ results: [] }),
            run: async () => ({ success: true }),
          }),
        };
      },
    },
    IMAGES: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    UPLOAD_TOKEN: 'legacy-token',
    JWT_SECRET: 'test-secret',
  } as any;
}

async function upload(env: any, type: string) {
  const form = new FormData();
  form.append('image', new File(['<script>1</script>'], 'x.html', { type }));
  return worker.fetch(
    new Request('https://imghost.isolated.tech/upload', {
      method: 'POST',
      headers: { 'X-API-Key': 'tok' },
      body: form,
    }),
    env,
    {} as ExecutionContext,
  );
}

describe('normalizeContentType', () => {
  it('keeps bare types and strips parameters', () => {
    expect(normalizeContentType('IMAGE/PNG; charset=x')).toBe('image/png');
    expect(normalizeContentType('image/svg+xml')).toBe('image/svg+xml');
  });
  it('rejects malformed or comma-joined values', () => {
    for (const t of ['audio/x, text/html', 'video/mp4,text/html', 'text', '', null, undefined, 'a/b/c']) {
      expect(normalizeContentType(t as any)).toBeNull();
    }
  });
});

describe('validateFileType', () => {
  it('rejects comma-joined types', async () => {
    const m = new ContentModerator({} as any);
    for (const t of ['audio/x, text/html', 'video/mp4,text/html']) {
      const r = await m.validateFileType(new File(['x'], 'x.html', { type: t }));
      expect(r.valid).toBe(false);
    }
  });
});

describe('upload content type handling', () => {
  for (const t of ['audio/x, text/html', 'video/mp4,text/html']) {
    it(`rejects ${t} without storing`, async () => {
      const env = createEnv();
      const res = await upload(env, t);
      expect(res.status).toBe(400);
      expect(env.IMAGES.put).not.toHaveBeenCalled();
    });
  }

  it('stores a normalized type for an allowed upload', async () => {
    const env = createEnv();
    const res = await upload(env, 'text/plain; charset=utf-8');
    expect(res.status).toBeLessThan(400);
    expect(env.IMAGES.put.mock.calls[0][2].httpMetadata.contentType).toBe('text/plain');
  });
});
