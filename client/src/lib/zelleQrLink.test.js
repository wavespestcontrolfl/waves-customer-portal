import { describe, expect, it } from 'vitest';
import { zelleQrLink } from './zelleQrLink';

const token = (recipient) => JSON.parse(atob(new URL(zelleQrLink(recipient)).searchParams.get('data'))).token;

describe('zelleQrLink', () => {
  it.each([['+19415550100', '9415550100'], ['(941) 555-0100', '9415550100'], [' pay@example.com ', 'pay@example.com']])('%s', (recipient, expected) => {
    expect(token(recipient)).toBe(expected);
  });

  it.each(['(941) 555-0100 ext 2', '94155501002', '555-0100', '+9415550100', '941+5550100', '+44 941 555 0100', 'pay@example', '', null])('makes no code for %s', (recipient) => {
    expect(() => zelleQrLink(recipient)).toThrow();
  });
});
