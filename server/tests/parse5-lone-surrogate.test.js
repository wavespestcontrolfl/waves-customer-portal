/**
 * parse5 before 8.1.1 threw "Invalid code point 1114112" on two lone low surrogates in a row (CVE-2026-133245).
 * That is half of a broken emoji, twice. Email text goes through this parser on the way out.
 */
const { parse, parseFragment } = require('parse5');
const { htmlToPlainText } = require('../utils/html-to-plain-text');

const BROKEN = '\udc00\udc00';

test('the parser reads two lone low surrogates instead of throwing', () => {
  expect(() => parseFragment(BROKEN)).not.toThrow();
  expect(() => parse(`<html><body>${BROKEN}</body></html>`)).not.toThrow();
});

test('an email body with a broken emoji still becomes plain text', () => {
  expect(htmlToPlainText(`<p>Before</p><p>${BROKEN}</p><p>After</p>`)).toMatch(/^Before\n[\s\S]*\nAfter$/);
});
