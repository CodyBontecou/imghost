/**
 * landing/locales: en.json plus all 28 target languages exist and parse, every data-i18n key
 * in index.html is in en.json, and no locale has keys that en.json lacks.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const LANGS = ['ar', 'bn', 'da', 'de', 'es', 'fi', 'fr', 'he', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'nb', 'nl', 'pl',
  'pt-BR', 'ru', 'sv', 'ta', 'th', 'tr', 'uk', 'ur', 'vi', 'zh-Hans', 'zh-Hant'];
const load = (n: string): Record<string, string> =>
  JSON.parse(readFileSync(new URL(`../../../landing/locales/${n}.json`, import.meta.url), 'utf8'));

describe('landing locales', () => {
  const en = load('en');

  it('has en.json and all 28 language files that parse', () => {
    expect(LANGS).toHaveLength(28);
    for (const l of LANGS) expect(typeof load(l), l).toBe('object');
  });

  it('every data-i18n key in index.html exists in en.json', () => {
    const html = readFileSync(new URL('../../../landing/index.html', import.meta.url), 'utf8');
    const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((k) => !(k in en))).toEqual([]);
  });

  it('no locale has keys absent from en.json', () => {
    for (const l of LANGS) expect(Object.keys(load(l)).filter((k) => !(k in en)), l).toEqual([]);
  });
});
