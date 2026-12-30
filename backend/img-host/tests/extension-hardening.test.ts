import { describe, expect, it } from 'vitest';
import { getExtension } from '../src/index';

describe('getExtension', () => {
  it('keeps plain alphanumeric extensions', () => {
    expect(getExtension('a.PNG')).toBe('png');
    expect(getExtension('a.b.jpeg')).toBe('jpeg');
    expect(getExtension('noext')).toBe('png');
  });
  it('falls back for punctuation or overlong extensions', () => {
    for (const name of ['a.p"ng', "a.x'onclick='1", 'a.<b>', 'a.&#39;', 'a. png', 'a.abcdefghijk', 'a.']) {
      const ext = getExtension(name);
      expect(`id.${ext}`).toMatch(/^[a-z0-9-]+\.[a-z0-9]+$/);
      expect(ext).toBe('png');
    }
  });
});
