import { describe, expect, it } from 'vitest';
import { generatePublicId } from '../src/ids';
import { fileKeyFromLink } from '../src/abuse';

describe('public ids', () => {
  it('has at least 96 bits, alphanumeric, and is unique', () => {
    const ids = new Set(Array.from({ length: 100 }, generatePublicId));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{24,}$/);
  });

  it('works with the file route pattern and fileKeyFromLink; short keys still match', () => {
    const route = /^\/([a-zA-Z0-9]+\.[a-zA-Z0-9]+)$/;
    for (const id of [generatePublicId(), 'abcd1234']) {
      expect(route.test(`/${id}.jpg`)).toBe(true);
      expect(fileKeyFromLink(`https://imghost.isolated.tech/${id}.jpg`)).toBe(`${id}.jpg`);
    }
  });
});
