/**
 * Range requests (Safari needs 206 responses to play video) and HEAD on public files.
 */
import { describe, expect, it, vi } from 'vitest';
import worker, { parseByteRange } from '../src/index';

const BYTES = new TextEncoder().encode('0123456789');
const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as any;

function createEnv(takenDown = 0) {
  return {
    IMAGES: {
      get: vi.fn(async (key: string, options?: { range?: { offset: number; length: number } }) => {
        if (key === 'missing.mp4') return null;
        const r = options?.range;
        const bytes = r ? BYTES.slice(r.offset, r.offset + r.length) : BYTES;
        return {
          body: new Response(bytes).body,
          size: BYTES.length,
          httpEtag: '"etag"',
          httpMetadata: { contentType: 'video/mp4' },
        };
      }),
    },
    DB: {
      prepare: () => ({ bind: () => ({ first: async () => ({ dmca_taken_down: takenDown }) }) }),
    },
    JWT_SECRET: 'test',
  } as any;
}

function send(path: string, init: RequestInit = {}, env = createEnv()) {
  return worker.fetch(new Request(`https://imghost.isolated.tech${path}`, init), env, ctx);
}

describe('parseByteRange', () => {
  it.each([
    ['bytes=0-1', { offset: 0, length: 2 }],
    ['bytes=4-', { offset: 4, length: 6 }],
    ['bytes=-3', { offset: 7, length: 3 }],
    ['bytes=-99', { offset: 0, length: 10 }],
    ['bytes=8-99', { offset: 8, length: 2 }],
    ['bytes=10-', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=5-2', null],
    ['bytes=0-1,4-5', null],
    ['bytes=-', null],
    ['items=0-1', null],
    [null, null],
  ])('%s', (header, expected) => {
    expect(parseByteRange(header as string | null, 10)).toEqual(expected);
  });
});

describe('range requests', () => {
  it('sends only the requested bytes', async () => {
    const res = await send('/abc123.mp4', { headers: { Range: 'bytes=2-4' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 2-4/10');
    expect(res.headers.get('Content-Length')).toBe('3');
    expect(res.headers.get('Content-Type')).toBe('video/mp4');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.text()).toBe('234');
  });

  it('sends the whole file and says ranges work when none is asked for', async () => {
    const res = await send('/abc123.mp4');
    expect(res.status).toBe(200);
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(await res.text()).toBe('0123456789');
  });

  it('answers 416 past the end of the file', async () => {
    const res = await send('/abc123.mp4', { headers: { Range: 'bytes=50-' } });
    expect(res.status).toBe(416);
    expect(res.headers.get('Content-Range')).toBe('bytes */10');
  });

  it('sends the whole file when If-Range no longer matches', async () => {
    const stale = await send('/abc123.mp4', { headers: { Range: 'bytes=0-1', 'If-Range': '"old"' } });
    expect(stale.status).toBe(200);
    const current = await send('/abc123.mp4', { headers: { Range: 'bytes=0-1', 'If-Range': '"etag"' } });
    expect(current.status).toBe(206);
  });

  it('still blocks taken-down files', async () => {
    const res = await send('/abc123.mp4', { headers: { Range: 'bytes=0-1' } }, createEnv(1));
    expect(res.status).toBe(451);
  });
});

describe('HEAD', () => {
  it.each(['/', '/blog/', '/demo.png', '/demo-640.webp', '/abc123.mp4', '/health'])('mirrors GET for %s', async (path) => {
    const res = await send(path, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('reports the full size and ignores Range', async () => {
    const res = await send('/abc123.mp4', { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe('10');
    expect(res.headers.get('Content-Type')).toBe('video/mp4');
  });

  it('is 404 for missing files and 451 for taken-down ones', async () => {
    expect((await send('/missing.mp4', { method: 'HEAD' })).status).toBe(404);
    expect((await send('/abc123.mp4', { method: 'HEAD' }, createEnv(1))).status).toBe(451);
  });

  it('never runs GET routes that change data', async () => {
    const env = createEnv();
    env.DB.prepare = vi.fn();
    const res = await send('/auth/verify-email?token=x', { method: 'HEAD' }, env);
    expect(res.status).toBe(404);
    expect(env.DB.prepare).not.toHaveBeenCalled();
  });
});
