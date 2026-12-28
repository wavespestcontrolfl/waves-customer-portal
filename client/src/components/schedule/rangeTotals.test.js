import { expect, it } from 'vitest';
import { effectiveDuration, rangeTotals } from './rangeTotals';

it('uses planned minutes, then the window, then 30', () => {
  expect(effectiveDuration({ estimatedDuration: 45, windowStart: '09:00', windowEnd: '11:00' })).toBe(45);
  expect(effectiveDuration({ windowStart: '09:00', windowEnd: '10:30' })).toBe(90);
  expect(effectiveDuration({})).toBe(30);
});

it('adds up a range without inventing prices for unpriced visits', () => {
  expect(rangeTotals({ startDate: '2026-09-07', dayCount: 7, services: [
    { status: 'completed', estimatedDuration: 60, estimatedPrice: 100 },
    { status: 'skipped', estimatedDuration: 30, estimatedPrice: 50 },
    { status: 'confirmed', estimatedDuration: 45 },
  ] })).toMatchObject({
    startDate: '2026-09-07', dayCount: 7, totalCount: 3, completedCount: 1, remainingCount: 1,
    revenue: 150, totalMin: 135,
  });
});

it('does not count a no-show as left', () => {
  expect(rangeTotals({ services: [{ status: 'no_show' }, { status: 'en_route' }] }).remainingCount).toBe(1);
});
