import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { ContentModerator, computeFileSha256 } from '../src/content-moderation';
import { Database } from '../src/database';
import { stripLocation } from '../src/strip-location';

// Generated 64x48 images and test-pattern clips tagged with the Eiffel Tower (48.8584, 2.2945).
function fixture(name: string): ArrayBuffer {
  const file = readFileSync(new URL(`./fixtures/location/${name}`, import.meta.url));
  return new Uint8Array(file).buffer;
}
const text = (buffer: ArrayBuffer) => Buffer.from(buffer).toString('latin1');
// Text forms used by XMP and QuickTime, 48° as an Exif rational in both byte orders, and the
// 16.16 fixed-point form of the MP4 `loci` atom.
const COORDINATES = ['48,51.504', '48.8584', '\0\x30\xdb\xc0', '\0\0\0\x30\0\0\0\x01', '\x30\0\0\0\x01\0\0\0'];
const hasCoordinates = (buffer: ArrayBuffer) => COORDINATES.some(c => text(buffer).includes(c));

const FILES = [
  ['geotagged.jpg', 'image/jpeg'], ['geotagged.heic', 'image/heic'], ['geotagged.png', 'image/png'],
  ['geotagged.webp', 'image/webp'], ['geotagged-loci.mp4', 'video/mp4'],
  ['geotagged-keys.mov', 'video/quicktime'], ['geotagged-xyz.mov', 'video/quicktime'],
];

describe('stripLocation', () => {
  it.each(FILES)('removes the coordinates from %s and keeps its size', (name) => {
    const buffer = fixture(name);
    const size = buffer.byteLength;
    expect(hasCoordinates(buffer)).toBe(true);
    expect(stripLocation(buffer)).toBe(true);
    expect(hasCoordinates(buffer)).toBe(false);
    expect(buffer.byteLength).toBe(size);
    expect(stripLocation(buffer)).toBe(false);
  });

  it('keeps the camera make and capture date', () => {
    const buffer = fixture('geotagged.jpg');
    stripLocation(buffer);
    expect(text(buffer)).toContain('TestCam');
    expect(text(buffer)).toContain('2026:01:02 03:04:05');
  });

  it('cleans the clip inside a motion photo', () => {
    const photo = new Uint8Array(fixture('geotagged.jpg'));
    const clip = new Uint8Array(fixture('geotagged-loci.mp4'));
    const motion = new Uint8Array(photo.length + clip.length);
    motion.set(photo);
    motion.set(clip, photo.length);
    expect(stripLocation(motion.buffer)).toBe(true);
    expect(hasCoordinates(motion.buffer)).toBe(false);
  });

  it('leaves other files alone', () => {
    const note = new TextEncoder().encode('exif:GPSLatitude="48,51.504N" in a text file').buffer as ArrayBuffer;
    const before = text(note);
    expect(stripLocation(note)).toBe(false);
    expect(text(note)).toBe(before);
  });

  it.each(FILES)('survives a cut-off %s', (name) => {
    const whole = fixture(name);
    for (let length = 0; length < whole.byteLength; length += 7) {
      expect(() => stripLocation(whole.slice(0, length))).not.toThrow();
    }
  });
});

describe('POST /upload', () => {
  const user = {
    id: 'u1', email: 'a@example.com', password_hash: 'x', created_at: Date.now(), subscription_tier: 'pro',
    api_token: 'tok', storage_limit_bytes: 1_000_000_000, email_verified: 1, is_anonymous: 0,
  };
  beforeEach(() => {
    const now = Date.now();
    vi.spyOn(Database.prototype, 'getUserByApiToken').mockResolvedValue(user as any);
    vi.spyOn(Database.prototype, 'getSubscriptionByUserId').mockResolvedValue({
      id: 's', user_id: user.id, tier: 'pro', status: 'active', current_period_end: now + 86_400_000,
      cancel_at_period_end: false, created_at: now, updated_at: now,
    } as any);
    vi.spyOn(Database.prototype, 'getStorageUsage').mockResolvedValue({
      user_id: user.id, image_count: 0, total_bytes_used: 0,
    } as any);
  });
  afterEach(() => vi.restoreAllMocks());

  const env = () => ({
    DB: {
      prepare: (query: string) => ({
        bind: () => ({
          first: async () => (query.toLowerCase().includes('from users') ? user : null),
          all: async () => ({ results: [] }),
          run: async () => ({ success: true }),
        }),
      }),
    },
    IMAGES: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    UPLOAD_TOKEN: 'legacy-token',
    JWT_SECRET: 'test-secret',
  }) as any;

  const upload = (target: any) => {
    const form = new FormData();
    form.append('image', new File([fixture('geotagged.jpg')], 'photo.jpg', { type: 'image/jpeg' }));
    return worker.fetch(new Request('https://imghost.isolated.tech/upload', {
      method: 'POST', headers: { 'X-API-Key': 'tok' }, body: form,
    }), target, {} as ExecutionContext);
  };

  it('stores the photo without its coordinates', async () => {
    const target = env();
    expect((await upload(target)).status).toBe(200);
    const stored = target.IMAGES.put.mock.calls[0][1] as ArrayBuffer;
    expect(hasCoordinates(stored)).toBe(false);
  });

  it('still blocks a photo that was removed before coordinates were stripped', async () => {
    const original = await computeFileSha256(fixture('geotagged.jpg'));
    vi.spyOn(ContentModerator.prototype, 'checkHashBlocklist').mockImplementation(async hash => (hash === original ? 'copyright' : null));
    const target = env();
    expect((await upload(target)).status).toBe(451);
    expect(target.IMAGES.put).not.toHaveBeenCalled();
  });
});
