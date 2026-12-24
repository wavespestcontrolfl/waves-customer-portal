// @vitest-environment jsdom
// The open-times box (owner 2026-12-24): the best and closest times, a
// calendar of open days, the shown day's hours, the Date field search, tech pick.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import OpenTimesBox, { addedDrive, addsPhrase, arrivesAtWindowEnd, dayHours, suggestedTimes } from './OpenTimesBox';
import AvailabilityStrip from './AvailabilityStrip';

afterEach(cleanup);

const FIRST = { technicianId: 't1', technicianName: 'Fixture Tech' };
const SECOND = { technicianId: 't2', technicianName: 'Second Fixture' };
const hour = (date, start, detourMinutes, over = {}) => ({
  date, start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, detourMinutes,
  driveSource: null, rainTier: null, ...FIRST, ...over,
});
const day = (date, hours, over = {}) => ({ date, status: hours.length ? 'open' : 'full', hours, ...over });
// Far-future fixture dates (Mon Jan 1 2035 onward).
const DAYS = [
  day('2035-01-01', [hour('2035-01-01', '14:00', 7), hour('2035-01-01', '09:00', 12)]),
  day('2035-01-02', [hour('2035-01-02', '08:00', 3)]),
  day('2035-01-03', []),
  day('2035-01-04', [hour('2035-01-04', '17:00', 41)]),
  day('2035-01-05', [hour('2035-01-05', '10:00', 3)]),
  day('2035-01-07', [hour('2035-01-07', '10:00', 1)], { closed: true }),
];
const answer = (days = DAYS, over = {}) => ({ openTimes: { from: '2035-01-01', to: '2035-01-28' }, days, best: null, picked: null, ...over });
const box = (props = {}) => <OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" currentTechnicianId="t1" onPick={() => {}} {...props} />;
const texts = (id) => screen.queryAllByTestId(id).map((el) => el.textContent);
const starts = (hours) => hours.map((h) => `${h.date.slice(8)} ${h.start}`);

describe('suggestedTimes', () => {
  it('the best hour of each open date, a day sooner worth a minute of driving; never a closed day', () => {
    expect(starts(suggestedTimes(DAYS))).toEqual(['02 08:00', '01 14:00', '05 10:00', '04 17:00']);
  });
  it('a sooner day beats a slightly shorter drive, not a much shorter one', () => {
    const pair = (soonMin, laterMin) => [day('2035-01-03', [hour('2035-01-03', '14:00', soonMin)]), day('2035-01-10', [hour('2035-01-10', '15:00', laterMin)])];
    expect(suggestedTimes(pair(12, 8))[0].date).toBe('2035-01-03');
    expect(suggestedTimes(pair(28, 8))[0].date).toBe('2035-01-10');
  });
  it('no more than 6', () => {
    const many = Array.from({ length: 9 }, (_, i) => day(`2035-01-0${i + 1}`, [hour(`2035-01-0${i + 1}`, '09:00', 5)]));
    expect(suggestedTimes(many)).toHaveLength(6);
  });
  it('an outdoor job: a wet hour (rain tier 2) loses to a dry one', () => {
    const wet = [day('2035-01-01', [hour('2035-01-01', '09:00', 1, { rainTier: 2 }), hour('2035-01-01', '15:00', 9, { rainTier: 0 })])];
    expect(starts(suggestedTimes(wet))).toEqual(['01 15:00']);
  });
  it('a matching-family day wins when wait and drive are close, loses past it, and never beats the rain tier', () => {
    const pair = (a, b, tierB = null) => [
      day('2035-01-01', [hour('2035-01-01', '09:00', a, { serviceFamilyScore: -1.5, rainTier: tierB == null ? null : 0 })]),
      day('2035-01-02', [hour('2035-01-02', '09:00', b, { serviceFamilyScore: 1.5, rainTier: tierB })]),
    ];
    const first = (days) => suggestedTimes(days)[0];
    expect(first(pair(10, 11)).date).toBe('2035-01-02');
    // The number on screen stays the real one.
    expect(addedDrive(first(pair(10, 11)))).toBe('about +11 min');
    expect(first(pair(8, 12)).date).toBe('2035-01-01');
    expect(first(pair(10, 12, 1)).date).toBe('2035-01-01');
  });
  it('a last-resort day is suggested only when no other day has an open time', () => {
    const sunday = day('2035-01-07', [hour('2035-01-07', '10:00', 1)], { last_resort: true });
    expect(starts(suggestedTimes([...DAYS.slice(0, 2), sunday]))).toEqual(['02 08:00', '01 14:00']);
    expect(starts(suggestedTimes([day('2035-01-01', []), sunday]))).toEqual(['07 10:00']);
  });
});

describe('equal added drive', () => {
  const late = { estimatedArrival: '16:33' };
  it('an hour the van reaches late goes after the on-time ones, on the day and in the suggestions', () => {
    const days = [day('2035-01-01', [hour('2035-01-01', '15:00', 33.6, late), hour('2035-01-01', '16:00', 34.2), hour('2035-01-01', '17:00', 34.2)])];
    expect(starts(dayHours(days, '2035-01-01').hours)).toEqual(['01 16:00', '01 17:00', '01 15:00']);
    expect(starts(suggestedTimes(days))).toEqual(['01 16:00']);
    const sooner = [day('2035-01-01', [hour('2035-01-01', '15:00', 5, late)]), day('2035-01-02', [hour('2035-01-02', '09:00', 4)])];
    expect(starts(suggestedTimes(sooner))).toEqual(['02 09:00', '01 15:00']);
  });
  it('a late arrival with less added drive still wins', () => {
    const days = [day('2035-01-01', [hour('2035-01-01', '15:00', 5, late), hour('2035-01-01', '16:00', 9)])];
    expect(starts(dayHours(days, '2035-01-01').hours)).toEqual(['01 15:00', '01 16:00']);
  });
});

describe('dayHours', () => {
  it('every open hour, best first; a closed or full day has none', () => {
    expect(starts(dayHours(DAYS, '2035-01-01').hours)).toEqual(['01 14:00', '01 09:00']);
    expect(dayHours(DAYS, '2035-01-07')).toEqual({ hours: [], empty: 'No open times this day' });
    expect(dayHours(DAYS, '2035-01-03').empty).toBe('No open times this day');
  });
  it('a day nobody could check says so, not that it has no open times', () => {
    for (const status of ['unchecked', 'unverified']) {
      expect(dayHours([{ date: '2035-01-06', status, hours: [] }], '2035-01-06')).toEqual({ hours: [], empty: 'Could not check this day' });
    }
  });
});

describe('the added drive', () => {
  it('"about" in the box and "~" on the board for the model, neither for a road time', () => {
    expect(addedDrive(hour('2035-01-01', '09:00', 7.4))).toBe('about +7 min');
    expect(addsPhrase(hour('2035-01-01', '09:00', 7.4))).toBe('adds ~7 min');
    const road = hour('2035-01-01', '09:00', 7, { driveSource: 'google' });
    expect(addedDrive(road)).toBe('+7 min');
    expect(addsPhrase(road)).toBe('adds 7 min');
    expect(addedDrive(hour('2035-01-01', '09:00', null))).toBe('drive unknown');
  });
  it('arrivesAtWindowEnd: more than 90 minutes after the hour', () => {
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '13:31' })).toBe(true);
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '13:30' })).toBe(false);
    expect(arrivesAtWindowEnd({ start: '12:00' })).toBe(false);
    expect(arrivesAtWindowEnd(null)).toBe(false);
  });
});

describe('the box', () => {
  it('the suggestions, the open days in date order with their best minutes, and the shown day\'s hours', () => {
    render(box());
    expect(texts('open-time-row')).toEqual([
      'Tue Jan 28 AMabout +3 min',
      'Mon Jan 12 PMabout +7 min',
      'Fri Jan 510 AMabout +3 min',
      'Thu Jan 45 PMabout +41 min',
    ]);
    expect(texts('open-day')).toEqual(['1+7', '2+3', '4+41', '5+3']);
    expect(screen.getByRole('img', { name: 'Wed Jan 3, no open times' })).toBeTruthy();
    // The form's own date shows first.
    expect(screen.getByRole('button', { name: 'Thu Jan 4, about +41 min' }).getAttribute('aria-pressed')).toBe('true');
    expect(texts('open-hour')).toEqual(['5 PMabout +41 min']);
  });
  it('has no Best / Soonest, part-of-day filter, estimate legend or verdict', () => {
    render(box());
    expect(screen.queryByRole('button', { name: /^(Best|Soonest|Any time|Morning|Afternoon|Evening)$/ })).toBeNull();
    expect(screen.queryByText(/straight-line|driving added|doesn't fit|anyway/i)).toBeNull();
  });
  it('a form date with no open times opens on the best suggestion\'s day', () => {
    render(box({ currentDate: '2035-01-03' }));
    expect(screen.getByRole('heading', { name: 'Tue Jan 2' })).toBeTruthy();
  });
  it('two weeks of days show; More days opens the rest', () => {
    const far = answer([...DAYS, day('2035-01-13', [hour('2035-01-13', '09:00', 9)]), day('2035-01-14', [hour('2035-01-14', '09:00', 9)])]);
    render(box({ availability: far }));
    expect(texts('open-day')).toEqual(['1+7', '2+3', '4+41', '5+3', '13+9']);
    expect(screen.queryByText('Or pick a day')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More days' }));
    expect(texts('open-day')).toContain('14+9');
    expect(screen.queryByRole('button', { name: 'More days' })).toBeNull();
  });
  it('a form date in a later week is never hidden', () => {
    const far = answer([...DAYS, day('2035-01-20', [hour('2035-01-20', '09:00', 9)])]);
    render(box({ availability: far, currentDate: '2035-01-20' }));
    expect(texts('open-day')).toContain('20+9');
  });
  it('a day only shows its hours; an hour fills the fields, then reads as taken', () => {
    const onPick = vi.fn();
    const { rerender } = render(box({ onPick }));
    fireEvent.click(screen.getByRole('button', { name: /^Mon Jan 1, about/ }));
    expect(onPick).not.toHaveBeenCalled();
    expect(texts('open-hour')).toEqual(['2 PMabout +7 min', '9 AMabout +12 min']);
    fireEvent.click(screen.getAllByTestId('open-hour')[0]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-01', start: '14:00', end: '15:00', technicianId: 't1', pickTech: false }));
    rerender(box({ onPick, currentDate: '2035-01-01', currentStart: '14:00' }));
    const taken = [screen.getAllByTestId('open-hour')[0], screen.getAllByTestId('open-time-row')[1]];
    for (const el of taken) {
      expect(el.getAttribute('aria-pressed')).toBe('true');
      expect(el.disabled).toBe(true);
    }
  });
  it('a long day shows its 3 best times plus the taken one, the rest behind Show more times', () => {
    const long = answer([
      day('2035-01-01', ['08:00', '09:00', '10:00', '11:00', '12:00'].map((start, i) => hour('2035-01-01', start, 10 + i))),
      day('2035-01-02', ['08:00', '09:00', '10:00', '11:00'].map((start, i) => hour('2035-01-02', start, 20 + i))),
    ]);
    render(box({ availability: long, currentDate: '2035-01-01', currentStart: '12:00' }));
    const labels = () => texts('open-hour').map((text) => text.replace(/about.*/, ''));
    expect(labels()).toEqual(['8 AM', '9 AM', '10 AM', '12 PM']);
    fireEvent.click(screen.getByRole('button', { name: 'Show more times' }));
    expect(labels()).toEqual(['8 AM', '9 AM', '10 AM', '11 AM', '12 PM']);
    expect(screen.queryByRole('button', { name: 'Show more times' })).toBeNull();
    // Another day starts short again.
    fireEvent.click(screen.getByRole('button', { name: /^Tue Jan 2, about/ }));
    expect(labels()).toEqual(['8 AM', '9 AM', '10 AM']);
  });
  it('a suggestion fills the fields and shows its day', () => {
    const onPick = vi.fn();
    render(box({ onPick }));
    fireEvent.click(screen.getAllByTestId('open-time-row')[2]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-05', start: '10:00' }));
    expect(screen.getByRole('heading', { name: 'Fri Jan 5' })).toBeTruthy();
  });
  it('the Date field searches: a new date shows that day, and a far one reads as being looked up', () => {
    const { rerender } = render(box());
    rerender(box({ currentDate: '2035-01-03' }));
    expect(screen.getByRole('heading', { name: 'Wed Jan 3' })).toBeTruthy();
    expect(screen.getByText('No open times this day')).toBeTruthy();
    rerender(box({ currentDate: '2035-03-01', availability: answer(DAYS, { stale: true }) }));
    expect(screen.getByText('Finding open times…')).toBeTruthy();
    rerender(box({ currentDate: '2035-03-01', availability: answer([...DAYS, day('2035-03-01', [hour('2035-03-01', '11:00', 6)])]) }));
    expect(texts('open-hour')).toEqual(['11 AMabout +6 min']);
  });
  it('display only and mid re-check: days can be looked at, no time can be taken', () => {
    const onPick = vi.fn();
    const { rerender } = render(box({ onPick: undefined }));
    const times = () => [...screen.getAllByTestId('open-time-row'), ...screen.getAllByTestId('open-hour')];
    expect(times().every((el) => el.disabled)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Mon Jan 1, about/ }));
    expect(texts('open-hour')).toHaveLength(2);
    rerender(box({ onPick, availability: answer(DAYS, { stale: true }) }));
    times().forEach((el) => fireEvent.click(el));
    expect(onPick).not.toHaveBeenCalled();
  });
  it('an unassigned visit: its own hour stays tappable and books the technician', () => {
    const onPick = vi.fn();
    render(box({ onPick, currentDate: '2035-01-02', currentStart: '08:00', currentTechnicianId: null, techPick: true }));
    fireEvent.click(screen.getByTestId('open-hour'));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ start: '08:00', technicianId: 't1', pickTech: true }));
  });
  it('tech pick filters suggestions, days and hours; a technician gone from a new list no longer filters', () => {
    const two = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 30, SECOND), hour('2035-01-01', '09:00', 4)]),
      day('2035-01-02', [hour('2035-01-02', '11:00', 6)]),
    ];
    const props = { techPick: true, currentDate: '2035-01-01' };
    const { rerender } = render(box(props));
    expect(screen.queryByRole('combobox', { name: 'Tech' })).toBeNull();
    rerender(box({ ...props, availability: answer(two) }));
    // The same hour on two routes is one row, the better one; the one in the fields when it is there.
    expect(texts('open-hour')).toEqual(['9 AMabout +4 min']);
    rerender(box({ ...props, availability: answer(two), currentTechnicianId: 't2' }));
    expect(texts('open-hour')).toEqual(['9 AMabout +30 min']);
    expect(screen.getByTestId('open-hour').disabled).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Tech' }), { target: { value: 't2' } });
    expect(texts('open-time-row')).toEqual(['Mon Jan 19 AMabout +30 min']);
    expect(texts('open-day')).toEqual(['1+30']);
    expect(texts('open-hour')).toEqual(['9 AMabout +30 min']);
    const third = { technicianId: 't3', technicianName: 'Third Fixture' };
    rerender(box({ ...props, availability: answer([day('2035-01-01', [hour('2035-01-01', '09:00', 4), hour('2035-01-01', '11:00', 8, third)])]) }));
    expect(screen.getByRole('combobox', { name: 'Tech' }).value).toBe('');
    expect(texts('open-hour')).toHaveLength(2);
  });
  it('no technician name and no arrival time on any row', () => {
    const late = [day('2035-01-01', [hour('2035-01-01', '12:00', 4, { estimatedArrival: '13:55' }), hour('2035-01-01', '09:00', 6, { estimatedArrival: '10:30' })])];
    render(box({ availability: answer(late), currentDate: '2035-01-01' }));
    expect(texts('open-time-row')).toEqual(['Mon Jan 112 PMabout +4 min']);
    expect(texts('open-hour')).toEqual(['12 PMabout +4 min', '9 AMabout +6 min']);
  });
  it('one Far stop note, only when every open time is far', () => {
    render(box());
    expect(screen.queryByTestId('far-stop-note')).toBeNull();
    cleanup();
    render(box({ availability: answer([day('2035-01-01', [hour('2035-01-01', '09:00', 38)]), day('2035-01-02', [hour('2035-01-02', '10:00', 52)])]) }));
    expect(screen.getByTestId('far-stop-note').textContent).toContain('38+ min');
  });
  it('an already-late day is tagged on its suggestion and its heading, not on each hour', () => {
    const late = [day('2035-01-01', [hour('2035-01-01', '15:00', 4, { dayAlreadyLate: true })], { alreadyLate: true }), day('2035-01-02', [hour('2035-01-02', '10:00', 6)])];
    render(box({ availability: answer(late), currentDate: '2035-01-01' }));
    expect(screen.getAllByTestId('already-late-tag')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'Mon Jan 1 · already late' })).toBeTruthy();
    expect(texts('open-hour')).toEqual(['3 PMabout +4 min']);
  });
  it('a day nobody could check stays tappable and says so', () => {
    render(box({ availability: answer([...DAYS, { date: '2035-01-08', status: 'unverified', hours: [] }]) }));
    fireEvent.click(screen.getByRole('button', { name: 'Mon Jan 8, could not check' }));
    expect(screen.getByText('Could not check this day')).toBeTruthy();
  });
  it('Now and New sit at the top once the time differs from the visit\'s own', () => {
    const visit = { scheduledDate: '2035-01-04T00:00:00.000Z', windowStart: '09:00:00' };
    const { rerender } = render(box({ visit }));
    expect(screen.queryByTestId('move-summary')).toBeNull();
    rerender(box({ visit, currentDate: '2035-01-01', currentStart: '14:00' }));
    expect(screen.getByTestId('move-summary').textContent).toBe('Now: Thu Jan 4, 9 AMNew: Mon Jan 1, 2 PM');
  });
  it('the spending-limit line shows only while a time on screen is an estimate', () => {
    const roadLimit = 'Google road times paused: month limit reached. Times marked "about" use the estimate.';
    render(box({ availability: answer(DAYS, { roadLimit }) }));
    expect(screen.getByTestId('road-limit-note').textContent).toBe(roadLimit);
    cleanup();
    render(box({ availability: answer([day('2035-01-01', [hour('2035-01-01', '09:00', 4, { driveSource: 'google' })])], { roadLimit }) }));
    expect(screen.queryByTestId('road-limit-note')).toBeNull();
  });
  it('while the first search runs it says so', () => {
    render(<AvailabilityStrip availability={{ openTimes: { pending: true }, days: [], best: null, picked: null }} currentDate="2035-01-04" currentStart="09:00" />);
    expect(screen.getByRole('status').textContent).toBe('Finding open times…');
  });
});
