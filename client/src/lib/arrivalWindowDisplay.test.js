import { describe, expect, it } from 'vitest';
import { formatArrivalWindow2h, formatMinutes12h } from './arrivalWindowDisplay';

describe('arrivalWindowDisplay', () => {
  it('formats 2-hour customer arrival windows from window_start', () => {
    expect(formatArrivalWindow2h('09:00:00', '10:00:00')).toBe('9:00–11:00 AM');
    expect(formatArrivalWindow2h('11:00:00', '12:00:00')).toBe('11:00 AM–1:00 PM');
    expect(formatArrivalWindow2h('14:00:00', null)).toBe('2:00–4:00 PM');
  });

  it('formats minutes since midnight in 12-hour clock format', () => {
    expect(formatMinutes12h(9 * 60 + 50)).toBe('9:50 AM');
    expect(formatMinutes12h(14 * 60 + 5)).toBe('2:05 PM');
    expect(formatMinutes12h(null)).toBeNull();
  });
});
