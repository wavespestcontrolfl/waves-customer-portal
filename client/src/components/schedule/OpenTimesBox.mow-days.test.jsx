// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import OpenTimesBox, { openTimesRows, MOW_DAY_TAG, MOW_BEFORE_TAG } from './OpenTimesBox';
import { normalizeOpenTimes } from './useBestTimes';

afterEach(cleanup);

const slot = (date, start, extra = {}) => ({
  date,
  start,
  end: '10:00',
  detourMinutes: 5,
  driveSource: 'google',
  rainTier: 0,
  technicianId: 't1',
  technicianName: 'Sam Tech',
  ...extra,
});

describe('OpenTimesBox mowing-day tags and ordering', () => {
  it('normalizeOpenTimes preserves day.mow on both days and hours', () => {
    const out = normalizeOpenTimes({
      summary: {
        open_times: { from: '2035-01-01', to: '2035-01-03' },
        days: [
          { date: '2035-01-01', status: 'open', mow: 'before', hours: [{ start_time: '09:00', end_time: '10:00', detour_minutes: 3 }] },
          { date: '2035-01-02', status: 'open', mow: 'day', hours: [{ start_time: '09:00', end_time: '10:00', detour_minutes: 2 }] },
          { date: '2035-01-03', status: 'open', hours: [{ start_time: '09:00', end_time: '10:00', detour_minutes: 9 }] },
        ],
      },
    }, { date: '2035-01-01' });
    expect(out.days.map((d) => d.mow || null)).toEqual(['before', 'day', null]);
    expect(out.days[0].hours[0].mow).toBe('before');
    expect(out.days[1].hours[0].mow).toBe('day');
    expect(out.days[2].hours[0].mow).toBeUndefined();
  });

  it('sorts mow days after non-mow days in Best, keeps Soonest chronological, and still lets staff pick them', () => {
    const days = [
      { date: '2035-01-01', status: 'open', mow: 'before', hours: [slot('2035-01-01', '09:00', { detourMinutes: 2, mow: 'before' })] },
      { date: '2035-01-02', status: 'open', mow: 'day', hours: [slot('2035-01-02', '09:00', { detourMinutes: 1, mow: 'day' })] },
      { date: '2035-01-03', status: 'open', hours: [slot('2035-01-03', '09:00', { detourMinutes: 12 })] },
    ];
    expect(openTimesRows(days, { mode: 'best', band: 'any', techId: '', focusDate: null }).rows.map((r) => r.date))
      .toEqual(['2035-01-03', '2035-01-02', '2035-01-01']);
    expect(openTimesRows(days, { mode: 'soonest', band: 'any', techId: '', focusDate: null }).rows.map((r) => r.date))
      .toEqual(['2035-01-01', '2035-01-02', '2035-01-03']);

    const onPick = vi.fn();
    render(
      <OpenTimesBox
        availability={{ openTimes: { from: '2035-01-01', to: '2035-01-03' }, days }}
        currentDate="2035-01-05"
        currentStart="09:00"
        onPick={onPick}
      />,
    );
    const rows = screen.getAllByTestId('open-time-row');
    expect(rows[0].getAttribute('data-best')).toBe('true');
    expect(rows[1].textContent).toContain(MOW_DAY_TAG);
    expect(rows[2].textContent).toContain(MOW_BEFORE_TAG);
    fireEvent.click(rows[1]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-02', mow: 'day' }));
  });

  it('never highlights a mow day as Best route when only mow days remain', () => {
    const days = [
      { date: '2035-01-02', status: 'open', mow: 'day', hours: [slot('2035-01-02', '09:00', { detourMinutes: 3, mow: 'day' })] },
    ];
    render(
      <OpenTimesBox
        availability={{ openTimes: { from: '2035-01-02', to: '2035-01-02' }, days }}
        currentDate="2035-01-05"
        currentStart="09:00"
        onPick={() => {}}
      />,
    );
    const [row] = screen.getAllByTestId('open-time-row');
    expect(row.getAttribute('data-best')).toBeNull();
    expect(row.textContent).toContain(MOW_DAY_TAG);
  });
});
