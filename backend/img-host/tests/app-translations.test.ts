import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The apps have no CI build, so this guards their strings: a key missing from a language is shown
// to people as the raw key ("paywall.tier.starter.name").
const APPS = resolve(__dirname, '../../../frontend/imghost');
const TARGETS = ['imghost', 'imghostMac', 'ShareExtension', 'MacShareExtension'];

// Spelled the same in at least one other language.
const SAME_AS_ENGLISH = new Set([
  'paywall.comparison.row.export',
  'menubar.not_signed_in.button.open',
  'share.not_logged_in.button.open_app',
]);

function strings(target: string, language: string): Map<string, string> {
  const file = join(APPS, target, `${language}.lproj`, 'Localizable.strings');
  const entries = readFileSync(file, 'utf8').matchAll(/^"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/gm);
  return new Map([...entries].map((entry) => [entry[1], entry[2]]));
}

function swiftSource(target: string): string {
  return [target, 'Shared']
    .flatMap((folder) =>
      readdirSync(join(APPS, folder), { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.swift'))
        .map((file) => readFileSync(join(APPS, folder, file), 'utf8')),
    )
    .join('\n');
}

const placeholders = (text: string) => (text.match(/%(?:\d+\$)?(?:@|l*d)/g) ?? []).sort();

describe.each(TARGETS)('%s translations', (target) => {
  const english = strings(target, 'en');
  const source = swiftSource(target);
  const used = [...english.keys()].filter((key) => source.includes(`"${key}"`));
  const languages = readdirSync(join(APPS, target))
    .filter((name) => name.endsWith('.lproj') && name !== 'en.lproj')
    .map((name) => name.replace('.lproj', ''))
    .filter((name) => existsSync(join(APPS, target, `${name}.lproj`, 'Localizable.strings')));

  it('finds strings and languages to check', () => {
    expect(used.length).toBeGreaterThan(0);
    expect(languages.length).toBeGreaterThan(0);
  });

  it.each(languages)('%s has every string the app uses', (language) => {
    const translated = strings(target, language);
    expect(used.filter((key) => !translated.has(key))).toEqual([]);
    expect(
      used.filter((key) => String(placeholders(translated.get(key)!)) !== String(placeholders(english.get(key)!))),
    ).toEqual([]);
    // Two or more words in a row, unchanged from English, were pasted in and never translated.
    expect(
      used.filter(
        (key) =>
          !SAME_AS_ENGLISH.has(key) &&
          /[A-Za-z]{2,} [A-Za-z]{2,}/.test(english.get(key)!) &&
          translated.get(key) === english.get(key),
      ),
    ).toEqual([]);
  });
});
