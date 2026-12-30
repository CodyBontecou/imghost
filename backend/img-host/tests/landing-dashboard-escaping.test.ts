import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../../../landing/index.html', import.meta.url), 'utf8');

describe('landing dashboard rendering', () => {
  it('never interpolates upload values into inline handlers', () => {
    expect(html).not.toMatch(/onclick="[^"]*\$\{(img|user|id|url)\b/);
    expect(html).not.toMatch(/onclick: `[^`]*\$\{/);
  });
  it('escapes upload and account values placed into markup', () => {
    for (const expr of ['img.url', 'img.filename', 'img.id', 'user.email']) {
      expect(html).not.toContain('${' + expr + '}');
      expect(html).toContain('${esc(' + expr + ')}');
    }
  });
});
