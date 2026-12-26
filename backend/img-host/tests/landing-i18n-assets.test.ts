/**
 * Landing page i18n assets: /i18n.js and /locales/<lang>.json are served from R2.
 */

import { describe, it, expect } from 'vitest';
import worker from '../src/index';

function envWith(files: Record<string, string>) {
  return {
    IMAGES: {
      get: async (key: string) =>
        key in files ? { body: new TextEncoder().encode(files[key]) } : null,
    },
  } as any;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

describe('landing i18n assets', () => {
  const env = envWith({ 'i18n.js': '//js', 'locales/de.json': '{"a":"b"}', 'locales/zh-Hans.json': '{}' });

  it('serves i18n.js as JavaScript', async () => {
    const res = await worker.fetch(new Request('https://x.test/i18n.js'), env, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/javascript');
  });

  it('serves locale files as JSON, including script-subtag languages', async () => {
    for (const lang of ['de', 'zh-Hans']) {
      const res = await worker.fetch(new Request(`https://x.test/locales/${lang}.json`), env, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('application/json');
    }
  });

  it('404s for missing locales and refuses path tricks', async () => {
    const missing = await worker.fetch(new Request('https://x.test/locales/fr.json'), env, ctx);
    expect(missing.status).toBe(404);
    const sneaky = await worker.fetch(new Request('https://x.test/locales/..%2Fsecret.json'), env, ctx);
    expect(sneaky.status).not.toBe(200);
  });
});
