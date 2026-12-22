// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { decodeHtmlEntities } from './decodeHtmlEntities';

it('turns escaped text into plain text and never into markup', () => {
  expect(decodeHtmlEntities('Netflix&#39;s new price &amp; plan')).toBe("Netflix's new price & plan");
  expect(decodeHtmlEntities('&lt;img src=x onerror=alert(1)&gt;')).toBe('<img src=x onerror=alert(1)>');
  expect(decodeHtmlEntities('a &amp; </textarea><b>b</b>')).toBe('a & </textarea><b>b</b>');
  expect(decodeHtmlEntities('plain')).toBe('plain');
  expect(decodeHtmlEntities(null)).toBe('');
});
