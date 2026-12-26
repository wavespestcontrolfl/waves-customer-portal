import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { transform } from 'lightningcss';

const SRC = join(import.meta.dirname, '..');
const sheets = readdirSync(SRC, { recursive: true }).filter((file) => String(file).endsWith('.css'));
const blurs = (rule) => (rule.match(/(?<!-)backdrop-filter\s*:/g) || []).length;
const safariBlurs = (rule) => (rule.match(/-webkit-backdrop-filter\s*:/g) || []).length;

// The build's CSS step drops a `backdrop-filter` that is followed by its -webkit- twin. Chrome and Android
// then show the page through every glass card. The -webkit- line has to come first.
describe('glass blur survives the build', () => {
  it.each(sheets)('%s keeps the blur for Chrome and Android', (file) => {
    const css = readFileSync(join(SRC, String(file)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const lost = [...css.matchAll(/\{([^{}]*)\}/g)].map(([, body]) => body).filter((body) => blurs(body) && safariBlurs(body)).filter((body) => {
      const built = transform({ filename: 'rule.css', code: Buffer.from(`a{${body}}`), minify: true, errorRecovery: true, targets: { chrome: 111 << 16, safari: (16 << 16) | (4 << 8) } });
      return !blurs(built.code.toString());
    });
    expect(lost).toEqual([]);
  });
});
