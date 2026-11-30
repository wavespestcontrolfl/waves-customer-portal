import { describe, expect, it } from 'vitest';
import { formatArrivalWindow2h, formatMinutes12h, formatWindowWithPlanned } from './arrivalWindowDisplay';

describe('arrivalWindowDisplay', () => {
  it('formats 2-hour customer arrival windows from window_start', () => {
    expect(formatArrivalWindow2h('09:00:00', '10:00:00')).toBe('9:00–11:00 AM');
    expect(formatArrivalWindow2h('11:00:00', '12:00:00')).toBe('11:00 AM–1:00 PM');
    expect(formatArrivalWindow2h('14:00:00', null)).toBe('2:00–4:00 PM');
  });

  it('formats planned arrival beside the 2-hour arrival window in both full and compact forms', () => {
    expect(formatMinutes12h(9 * 60 + 50)).toBe('9:50 AM');
    expect(formatWindowWithPlanned({
      windowStart: '09:00:00',
      windowEnd: '10:00:00',
      plannedArrivalMin: 9 * 60 + 50,
    })).toBe('Planned ~9:50 AM · 9:00–11:00 AM window');

    expect(formatWindowWithPlanned({
      windowStart: '09:00:00',
      windowEnd: '10:00:00',
      plannedArrivalMin: 9 * 60 + 50,
      compact: true,
    })).toBe('~9:50 AM · 9:00–11:00 AM');

    expect(formatWindowWithPlanned({
      windowStart: '09:00:00',
      windowEnd: '10:00:00',
      plannedArrivalMin: null,
    })).toBe('9:00–11:00 AM arrival window');
  });
});
