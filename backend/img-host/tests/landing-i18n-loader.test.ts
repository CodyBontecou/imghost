/**
 * landing/i18n.js: per-key English fallback, and empty locales leave lang/dir untouched.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../../../landing/i18n.js', import.meta.url), 'utf8');

async function run(language: string, messages: Record<string, string>, fail = false) {
  const node = { textContent: 'English', getAttribute: () => 'k' } as any;
  const missing = { textContent: 'Other', getAttribute: () => 'other' } as any;
  const doc: any = { documentElement: { lang: 'en', dir: 'ltr' }, querySelectorAll: () => [node, missing] };
  runInNewContext(src, {
    navigator: { languages: [language] },
    document: doc,
    window: { addEventListener() {} },
    fetch: async () => {
      if (fail) throw new Error('network');
      return { ok: true, json: async () => messages };
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  return { node, missing, doc };
}

describe('landing i18n.js', () => {
  it('falls back to English per missing key', async () => {
    const { node, missing, doc } = await run('de', { k: 'Deutsch' });
    expect(node.textContent).toBe('Deutsch');
    expect(missing.textContent).toBe('Other');
    expect(doc.documentElement.lang).toBe('de');
  });
  it('empty RTL locale stays English, LTR', async () => {
    const { node, doc } = await run('ar', {});
    expect(node.textContent).toBe('English');
    expect(doc.documentElement.dir).toBe('ltr');
    expect(doc.documentElement.lang).toBe('en');
  });
  it('stays English and LTR when the locale fetch fails', async () => {
    const { node, doc } = await run('ar', {}, true);
    expect(node.textContent).toBe('English');
    expect(doc.documentElement.dir).toBe('ltr');
  });
});
