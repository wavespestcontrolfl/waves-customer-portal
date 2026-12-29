import { describe, expect, it } from 'vitest';
import { askedTimeCreateFields, toldBadgeText, toldEarlierText } from './dayOnlyPromise';

describe('day-only promise words and request fields', () => {
  it('the create request carries customerAskedTime only when the box is checked', () => {
    expect(askedTimeCreateFields(true)).toEqual({ customerAskedTime: true });
    expect(askedTimeCreateFields(false)).toEqual({});
    expect(askedTimeCreateFields(undefined)).toEqual({});
  });

  it('levels day / hour / none map to the badge text, from the promise not the visit\'s window', () => {
    expect(toldBadgeText({ level: 'day', dayOnly: true, date: null, window: null }, '2026-11-10')).toBe('Told: day only');
    expect(toldBadgeText({ level: 'hour', dayOnly: false, date: '2026-11-10', window: '9:00 AM - 11:00 AM' }, '2026-11-10')).toBe('Told: 9:00 AM - 11:00 AM');
    expect(toldBadgeText({ level: 'hour', dayOnly: false, date: null, window: null }, '2026-11-10')).toBe('Told: time not recorded');
    expect(toldBadgeText({ level: 'none', dayOnly: false }, '2026-11-10')).toBe('');
    expect(toldBadgeText(undefined, '2026-11-10')).toBe('');
    expect(toldBadgeText(null, 'x')).toBe('');
  });

  it('a promised date that differs from the visit\'s current date leads the text (a silent move)', () => {
    const told = { level: 'hour', dayOnly: false, date: '2026-11-10', window: '9:00 AM - 11:00 AM' };
    expect(toldBadgeText(told, '2026-11-12')).toBe('Told: Tue, Nov 10, 9:00 AM - 11:00 AM');
    expect(toldBadgeText(told, '2026-11-12T00:00:00.000Z')).toBe('Told: Tue, Nov 10, 9:00 AM - 11:00 AM');
    expect(toldBadgeText(told, '2026-11-10T00:00:00.000Z')).toBe('Told: 9:00 AM - 11:00 AM');
    expect(toldBadgeText({ level: 'day', dayOnly: true, date: '2026-11-10', window: null }, '2026-11-12')).toBe('Told: Tue, Nov 10, day only');
    expect(toldBadgeText({ level: 'day', dayOnly: true, date: '2026-11-10', window: null }, '2026-11-10')).toBe('Told: day only');
  });
});

describe('a visit moved after its customer was told an hour', () => {
  const told = { level: 'hour', dayOnly: false, date: '2026-11-10', window: '12:00 PM - 2:00 PM' };
  it('names the told window only while the visit starts at another time', () => {
    expect(toldEarlierText({ windowStart: '13:00:00', scheduledDate: '2026-11-10', told })).toBe('Told: 12:00 PM - 2:00 PM');
    expect(toldEarlierText({ windowStart: '12:00:00', scheduledDate: '2026-11-10', told })).toBe('');
    expect(toldEarlierText({ windowStart: '13:00:00', scheduledDate: '2026-11-10', told: { level: 'day' } })).toBe('');
    expect(toldEarlierText({ windowStart: '13:00:00', scheduledDate: '2026-11-10' })).toBe('');
  });
});
