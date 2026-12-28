/**
 * Upload failures carry a machine-readable code, and analytics accepts every reason the apps send.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { handleAppAnalyticsIngest } from '../src/app-analytics';
import { Database } from '../src/database';

const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as any;
const user = {
  id: 'u1', email: 'a@example.com', subscription_tier: 'pro', api_token: 'tok',
  storage_limit_bytes: 10, email_verified: 1, is_anonymous: 0,
};
const env = {
  DB: {
    prepare: () => ({
      bind: () => ({
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => ({ success: true }),
      }),
    }),
  },
  IMAGES: { put: vi.fn() },
  JWT_SECRET: 'test',
} as any;

afterEach(() => vi.restoreAllMocks());

describe('/upload error codes', () => {
  beforeEach(() => {
    vi.spyOn(Database.prototype, 'getUserByApiToken').mockResolvedValue(user as any);
    vi.spyOn(Database.prototype, 'getUserById').mockResolvedValue(user as any);
    vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockResolvedValue({
      tier: 'pro', status: 'active', current_period_end: Date.now() + 86_400_000,
    } as any);
    vi.spyOn(Database.prototype, 'checkStorageLimit').mockResolvedValue(false);
    vi.spyOn(Database.prototype, 'getStorageUsage').mockResolvedValue({ image_count: 0, total_bytes_used: 0 } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  async function upload(file?: File, key = 'tok') {
    const form = new FormData();
    if (file) form.append('image', file);
    const res = await worker.fetch(
      new Request('https://imghost.isolated.tech/upload', { method: 'POST', headers: { 'X-API-Key': key }, body: form }),
      env,
      ctx,
    );
    return { status: res.status, body: (await res.json()) as { code: string; error: string } };
  }

  it('names each reason and keeps the existing message', async () => {
    expect(await upload()).toMatchObject({ status: 400, body: { code: 'missing_file', error: 'Missing image field' } });
    expect(await upload(new File(['x'], 'a.bin', { type: 'model/obj' }))).toMatchObject({ status: 400, body: { code: 'unsupported_type' } });
    expect(await upload(new File(['x'], 'a.exe', { type: 'application/octet-stream' }))).toMatchObject({ status: 400, body: { code: 'security_check' } });
    expect(await upload(new File(['x'], 'a.txt', { type: 'text/plain' }))).toMatchObject({ status: 403, body: { code: 'storage_full' } });
  });

  it('names a missing subscription and a missing sign-in', async () => {
    vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockResolvedValue(null as any);
    expect(await upload()).toMatchObject({ status: 403, body: { code: 'subscription_required' } });
    vi.spyOn(Database.prototype, 'getUserByApiToken').mockResolvedValue(null as any);
    expect(await upload()).toMatchObject({ status: 401, body: { code: 'unauthorized' } });
  });
});

describe('upload failure analytics', () => {
  const bound: unknown[][] = [];
  const db = {
    prepare: () => ({ bind: (...values: unknown[]) => (bound.push(values), values) }),
    batch: async () => [],
  };

  function ingest(properties: Record<string, string>) {
    return handleAppAnalyticsIngest(
      new Request('https://imghost.isolated.tech/v1/events', {
        method: 'POST',
        body: JSON.stringify({
          installId: crypto.randomUUID(),
          events: [{ eventId: crypto.randomUUID(), eventName: 'upload_failed', properties }],
        }),
      }),
      { DB: db } as any,
    );
  }

  it('stores the reason and status in the payload', async () => {
    const res = await ingest({ errorCategory: 'unknown', errorReason: 'security_check', httpStatus: '400' });
    expect(res.status).toBe(200);
    expect(JSON.parse(bound.at(-1)!.at(-1) as string).properties).toMatchObject({ errorReason: 'security_check', httpStatus: '400' });
  });

  it('rejects free text', async () => {
    expect((await ingest({ errorReason: 'could not read holiday.jpg' })).status).toBe(400);
    expect((await ingest({ httpStatus: '4000' })).status).toBe(400);
  });

  it('accepts every reason the apps can send', async () => {
    const swift = readFileSync(
      new URL('../../../frontend/imghost/Shared/Analytics/AppAnalytics.swift', import.meta.url), 'utf8');
    const body = swift.split('enum AppAnalyticsErrorReason')[1].split('init(_ error')[0];
    const reasons = [...body.matchAll(/case (\w+)(?: = "(\w+)")?/g)].map((m) => m[2] ?? m[1]);
    expect(reasons.length).toBeGreaterThan(20);
    for (const reason of reasons) {
      expect((await ingest({ errorReason: reason })).status, reason).toBe(200);
    }
  });
});
