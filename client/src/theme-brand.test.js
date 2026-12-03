import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FONTS, SECTION_HEADING, CARD_TITLE, FAQ_QUESTION, FORM_HEADER } from './theme-brand';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe('theme-brand heading font stack (no cursive fallback flash)', () => {
  it('uses metric-matched condensed sans fallbacks for FONTS.display and never cursive/fantasy', () => {
    expect(FONTS.display).toMatch(/^'Anton',\s*'Anton Fallback Impact',\s*'Anton Fallback Sans',.*sans-serif$/);
    for (const [name, stack] of Object.entries(FONTS)) {
      expect(stack, `FONTS.${name} must not fall back to cursive or fantasy`).not.toMatch(/\b(?:cursive|fantasy)\b/i);
    }
    for (const styleObj of [SECTION_HEADING, CARD_TITLE, FAQ_QUESTION, FORM_HEADER]) {
      expect(styleObj.fontFamily).toBe(FONTS.display);
    }
  });

  it('defines matching Anton Fallback @font-face rules in client/src/fonts.css', () => {
    const css = fs.readFileSync(path.join(CLIENT_ROOT, 'src/fonts.css'), 'utf8');
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"Anton Fallback Impact"[^}]*src:\s*local\("Impact"\)[^}]*size-adjust:/s);
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*"Anton Fallback Sans"[^}]*src:\s*local\("Arial Bold"\)[^}]*size-adjust:/s);
  });

  it('has zero cursive or fantasy font declarations across client HTML, CSS, and source files', () => {
    const files = walkFiles(CLIENT_ROOT, ['.html', '.css', '.js', '.jsx', '.ts', '.tsx']);
    const hits = [];
    const fontDeclRe = /(?:font-family|fontFamily|display)\s*:\s*[^;\n}]+/gi;
    for (const file of files) {
      if (file.endsWith('.test.js') || file.endsWith('.test.jsx') || file.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(fontDeclRe)) {
        if (/\b(?:cursive|fantasy)\b/i.test(m[0])) {
          hits.push(`${path.relative(CLIENT_ROOT, file)}: ${m[0].trim()}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
