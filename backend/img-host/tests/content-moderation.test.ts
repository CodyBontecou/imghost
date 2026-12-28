/**
 * Content Moderation Tests — hash blocklist, Hive moderation, DMCA (NCMEC reporting: ncmec.test.ts)
 *
 * Run with: npm test
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  ContentModerator,
  HiveModerationClient,
  type HiveModerationResult,
} from '../src/content-moderation';

// ---------------------------------------------------------------------------
// Mock D1 Database
// ---------------------------------------------------------------------------

class MockD1Database {
  private tables: Map<string, any[]> = new Map();

  seed(table: string, rows: any[]) {
    this.tables.set(table, [...rows]);
  }

  rows(table: string) {
    return this.tables.get(table) ?? [];
  }

  prepare(query: string) {
    const db = this;
    const lq = query.toLowerCase().trim();

    return {
      bind: (...params: any[]) => ({
        first: async () => {
          // blocked_hashes lookup
          if (lq.includes('from blocked_hashes')) {
            const rows = db.rows('blocked_hashes');
            return rows.find(r => r.hash === params[0]) ?? null;
          }
          // dmca_takedowns lookup
          if (lq.includes('from dmca_takedowns')) {
            const rows = db.rows('dmca_takedowns');
            return rows.find(r => r.image_id === params[0]) ?? null;
          }
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => {
          // INSERT [OR IGNORE] INTO blocked_hashes
          if (lq.includes('blocked_hashes') && (lq.includes('insert'))) {
            const existing = db.rows('blocked_hashes');
            existing.push({ hash: params[0], reason: params[1], blocked_at: params[2] });
            db.tables.set('blocked_hashes', existing);
          }
          // INSERT INTO dmca_takedowns
          if (lq.includes('dmca_takedowns') && lq.includes('insert')) {
            const existing = db.rows('dmca_takedowns');
            existing.push({
              id: params[0],
              image_id: params[1],
              reported_url: params[2],
              complainant_email: params[3],
              description: params[4],
              status: 'pending',
              created_at: params[5],
            });
            db.tables.set('dmca_takedowns', existing);
          }
          // UPDATE images SET dmca_taken_down
          if (lq.includes('update images')) {
            const existing = db.rows('images');
            const img = existing.find(r => r.id === params[0]);
            if (img) img.dmca_taken_down = 1;
          }
          return { success: true };
        },
      }),
    };
  }
}

// ---------------------------------------------------------------------------
// Hash Blocklist
// ---------------------------------------------------------------------------

describe('Hash Blocklist', () => {
  let moderator: ContentModerator;
  let mockDb: MockD1Database;

  beforeEach(() => {
    mockDb = new MockD1Database();
    moderator = new ContentModerator(mockDb as any);
  });

  it('returns false for an unknown hash', async () => {
    const blocked = await moderator.checkHashBlocklist('abc123');
    expect(blocked).toBeNull();
  });

  it('returns true for a hash that has been blocked', async () => {
    mockDb.seed('blocked_hashes', [{ hash: 'deadbeef', reason: 'csam', blocked_at: Date.now() }]);
    const blocked = await moderator.checkHashBlocklist('deadbeef');
    expect(blocked).toBeTruthy();
  });

  it('adds a new hash to the blocklist', async () => {
    await moderator.addToHashBlocklist('cafebabe', 'copyright');
    const rows = mockDb.rows('blocked_hashes');
    expect(rows.some(r => r.hash === 'cafebabe' && r.reason === 'copyright')).toBe(true);
  });

  it('accepts only allowed reason values', async () => {
    // Should not throw for valid reasons
    await expect(moderator.addToHashBlocklist('aaa', 'csam')).resolves.toBeUndefined();
    await expect(moderator.addToHashBlocklist('bbb', 'copyright')).resolves.toBeUndefined();
    await expect(moderator.addToHashBlocklist('ccc', 'malware')).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Hive Moderation Client
// ---------------------------------------------------------------------------

describe('HiveModerationClient', () => {
  // Shapes from docs.thehive.ai (visual-moderation-api, csam-detection-combined-api-reference)
  const reply = (output: unknown) => vi.fn(async () =>
    Response.json({ status: [{ status: { code: 200, message: 'SUCCESS' }, response: { input: {}, output } }] }));
  const hash = (hashSet: string) => ({
    hashType: 'saferhashv0', matchTypes: ['CSAM'], reasons: ['matched'], sources: [{ hashSet, matches: [{ sourceId: 1 }] }],
  });
  const classify = (fetchFn: any, key = 'key') => new HiveModerationClient(key, fetchFn).classify(new ArrayBuffer(8), 'a.jpg');

  it('sends the file to the documented endpoint', async () => {
    const fetchFn = reply([{ time: 0, classes: [] }]);
    expect((await classify(fetchFn)).error).toBeUndefined();
    const [url, init] = fetchFn.mock.calls[0] as any;
    expect(url).toBe('https://api.thehive.ai/api/v2/task/sync');
    expect(init.headers.Authorization).toBe('Token key');
    expect(init.body.get('media').size).toBe(8);
  });

  it('finds a known CSAM hash', async () => {
    const result = await classify(reply({ file: { reasons: ['matched'], classifierPrediction: null }, hashes: [hash('ncmec')] }));
    expect(result).toMatchObject({ csam: true, csamDetectedBy: expect.stringContaining('known CSAM hash') });
  });

  it("ignores Thorn's test hash set", async () => {
    const result = await classify(reply({ file: { reasons: ['matched'], classifierPrediction: null }, hashes: [hash('test')] }));
    expect(result.csam).toBe(false);
  });

  it.each([[0.98, true], [0.5, false]])('classifier score %s → csam %s', async (csam, expected) => {
    const result = await classify(reply({
      file: { reasons: [], classifierPrediction: { csam_classifier: { pornography: 0.01, csam, other: 0.01 } } }, hashes: [],
    }));
    expect(result.csam).toBe(expected);
  });

  it('marks high-confidence NSFW, taking the highest frame', async () => {
    const frame = (score: number) => ({ time: 0, classes: [{ class: 'yes_sexual_activity', score }] });
    expect(await classify(reply([frame(0.1), frame(0.93)]))).toMatchObject({ nsfw: true, csam: false, confidence: 0.93 });
    expect(await classify(reply([frame(0.4)]))).toMatchObject({ nsfw: false });
  });

  it.each([
    ['network failure', vi.fn().mockRejectedValue(new Error('timeout'))],
    ['refused key', vi.fn(async () => Response.json({ return_code: 403 }, { status: 403 }))],
    ['unknown shape', vi.fn(async () => Response.json({ output: [{ classes: [{ class: 'yes_csam', score: 1 }] }] }))],
  ])('reports an error instead of "clean" on %s', async (_name, fetchFn) => {
    expect((await classify(fetchFn)).error).toBeTruthy();
  });

  it('is skipped without a key', async () => {
    const fetchFn = vi.fn();
    expect((await classify(fetchFn, '')).skipped).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DMCA Takedown
// ---------------------------------------------------------------------------

describe('DMCA Takedown', () => {
  let moderator: ContentModerator;
  let mockDb: MockD1Database;

  beforeEach(() => {
    mockDb = new MockD1Database();
    mockDb.seed('images', [{ id: 'img-abc', r2_key: 'img-abc.jpg', size_bytes: 1024 }]);
    moderator = new ContentModerator(mockDb as any);
  });

  it('creates a DMCA takedown record', async () => {
    const result = await moderator.createDmcaTakedown({
      imageId: 'img-abc',
      reportedUrl: 'https://imghost.isolated.tech/img-abc.jpg',
      complainantEmail: 'legal@example.com',
      description: 'Infringes my copyright',
    });

    const rows = mockDb.rows('dmca_takedowns');
    expect(rows).toHaveLength(1);
    expect(rows[0].image_id).toBe('img-abc');
    expect(result.status).toBe('pending');
  });

  it('marks the image as DMCA taken down', async () => {
    await moderator.createDmcaTakedown({
      imageId: 'img-abc',
      reportedUrl: 'https://imghost.isolated.tech/img-abc.jpg',
      complainantEmail: 'legal@example.com',
      description: 'Copyright claim',
    });

    const images = mockDb.rows('images');
    const img = images.find(r => r.id === 'img-abc');
    expect(img?.dmca_taken_down).toBe(1);
  });

  it('adds the file hash to the blocklist after a takedown', async () => {
    await moderator.createDmcaTakedown({
      imageId: 'img-abc',
      reportedUrl: 'https://imghost.isolated.tech/img-abc.jpg',
      complainantEmail: 'legal@example.com',
      description: 'Copyright',
      fileHash: 'sha256-of-file',
    });

    const blocked = await moderator.checkHashBlocklist('sha256-of-file');
    expect(blocked).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// SHA-256 File Hashing Helper
// ---------------------------------------------------------------------------

describe('computeFileSha256', () => {
  it('returns a 64-char lowercase hex string', async () => {
    const { computeFileSha256 } = await import('../src/content-moderation');
    const buf = new TextEncoder().encode('hello world').buffer as ArrayBuffer;
    const hash = await computeFileSha256(buf);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns the same hash for identical input', async () => {
    const { computeFileSha256 } = await import('../src/content-moderation');
    const buf = new TextEncoder().encode('deterministic').buffer as ArrayBuffer;
    const a = await computeFileSha256(buf);
    const b = await computeFileSha256(buf);
    expect(a).toBe(b);
  });
});
