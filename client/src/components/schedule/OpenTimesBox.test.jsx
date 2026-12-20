// @vitest-environment jsdom
// The open-times box (owner 2026-10-25, layout A): only open times, 15 dates,
// Best / Soonest, parts of the day, the Date field searches, tech pick.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import OpenTimesBox, { addsPhrase, openTimesRows, arrivesAtWindowEnd, END_OF_WINDOW_TAG } from './OpenTimesBox';
import AvailabilityStrip, { stripCoversRouteWarning } from './AvailabilityStrip';

afterEach(cleanup);

const ADAM = { technicianId: 't1', technicianName: 'Fixture Tech' };
const NEW = { technicianId: 't2', technicianName: 'Second Fixture' };
const hour = (date, start, detourMinutes, over = {}) => ({
  date, start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, detourMinutes,
  driveSource: null, rainTier: null, ...ADAM, ...over,
});
const day = (date, hours, over = {}) => ({ date, status: hours.length ? 'open' : 'full', hours, ...over });
// Far-future fixture dates (Mon Jan 1 2035 onward).
const DAYS = [
  day('2035-01-01', [hour('2035-01-01', '09:00', 12), hour('2035-01-01', '14:00', 7)]),
  day('2035-01-02', [hour('2035-01-02', '08:00', 3)]),
  day('2035-01-03', []),
  day('2035-01-04', [hour('2035-01-04', '17:00', 41)]),
  day('2035-01-05', [hour('2035-01-05', '10:00', 3)]),
  day('2035-01-07', [hour('2035-01-07', '10:00', 1)], { closed: true }),
];
const answer = (days = DAYS, over = {}) => ({ openTimes: { from: '2035-01-01', to: '2035-01-28' }, days, best: null, picked: null, ...over });
const rowTexts = () => screen.queryAllByTestId('open-time-row').map((row) => row.textContent);

describe('openTimesRows', () => {
  it('Best: the best hour of each date, least added drive first, the sooner date on a tie', () => {
    const { rows } = openTimesRows(DAYS, { mode: 'best', band: 'any', techId: '', focusDate: null });
    expect(rows.map((h) => `${h.date.slice(8)} ${h.start}`)).toEqual(['02 08:00', '05 10:00', '01 14:00', '04 17:00']);
  });
  it('Soonest: the same rows in date order; a closed day never lists', () => {
    const { rows } = openTimesRows(DAYS, { mode: 'soonest', band: 'any', techId: '', focusDate: null });
    expect(rows.map((h) => h.date.slice(8))).toEqual(['01', '02', '04', '05']);
  });
  it('lists at most 15 dates', () => {
    const many = Array.from({ length: 20 }, (_, i) => {
      const date = `2035-02-${String(i + 1).padStart(2, '0')}`;
      return day(date, [hour(date, '09:00', i)]);
    });
    expect(openTimesRows(many, { mode: 'best', band: 'any', techId: '', focusDate: null }).rows).toHaveLength(15);
  });
  it('a part of the day keeps only its start hours', () => {
    const { rows } = openTimesRows(DAYS, { mode: 'best', band: 'evening', techId: '', focusDate: null });
    expect(rows.map((h) => h.start)).toEqual(['17:00']);
    expect(openTimesRows(DAYS, { mode: 'best', band: 'morning', techId: '', focusDate: null }).rows.map((h) => h.start))
      .toEqual(['08:00', '10:00', '09:00']);
  });
  it('an outdoor job: a wet hour (rain tier 2) sorts after the dry ones', () => {
    const wet = [day('2035-01-01', [hour('2035-01-01', '09:00', 1, { rainTier: 2 }), hour('2035-01-01', '15:00', 9, { rainTier: 0 })])];
    expect(openTimesRows(wet, { mode: 'best', band: 'any', techId: '', focusDate: null }).rows.map((h) => h.start)).toEqual(['15:00']);
  });
  it('Best dates prefer a matching-family day within <= 3 min while keeping displayed drive minutes, rain priority, and > 3 min drive wins', () => {
    const mixed = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 10, { serviceFamilyScore: -1.5 })]), // eff 11.5
      day('2035-01-02', [hour('2035-01-02', '09:00', 12, { serviceFamilyScore: 1.5 })]),  // eff 10.5
    ];
    const { rows } = openTimesRows(mixed, { mode: 'best', band: 'any', techId: '', focusDate: null });
    expect(rows.map((h) => h.date)).toEqual(['2035-01-02', '2035-01-01']);
    // Displayed drive minutes stay raw (12 min, never distorted by tie-break).
    expect(addsPhrase(rows[0])).toBe('adds ~12 min');

    // > 3 min real drive saving still wins (detour 8, family -1.5 => eff 9.5 < 10.5).
    const wider = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 8, { serviceFamilyScore: -1.5 })]),
      day('2035-01-02', [hour('2035-01-02', '09:00', 12, { serviceFamilyScore: 1.5 })]),
    ];
    expect(openTimesRows(wider, { mode: 'best', band: 'any', techId: '', focusDate: null }).rows.map((h) => h.date))
      .toEqual(['2035-01-01', '2035-01-02']);

    // Rain tier still beats family tie-break.
    const rainy = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 10, { rainTier: 0, serviceFamilyScore: -1.5 })]),
      day('2035-01-02', [hour('2035-01-02', '09:00', 12, { rainTier: 1, serviceFamilyScore: 1.5 })]),
    ];
    expect(openTimesRows(rainy, { mode: 'best', band: 'any', techId: '', focusDate: null }).rows.map((h) => h.date))
      .toEqual(['2035-01-01', '2035-01-02']);
  });
  it('a last-resort day lists only when no other day has an open time', () => {
    const sunday = day('2035-01-07', [hour('2035-01-07', '10:00', 1)], { last_resort: true });
    expect(openTimesRows([...DAYS.slice(0, 2), sunday], { mode: 'best', band: 'any', techId: '', focusDate: null }).rows
      .map((h) => h.date.slice(8))).toEqual(['02', '01']);
    expect(openTimesRows([day('2035-01-01', []), sunday], { mode: 'best', band: 'any', techId: '', focusDate: null }).rows
      .map((h) => h.date.slice(8))).toEqual(['07']);
  });
  it('one day: its every open time, Best by added drive or Soonest by the clock', () => {
    expect(openTimesRows(DAYS, { mode: 'best', band: 'any', techId: '', focusDate: '2035-01-01' }).rows.map((h) => h.start)).toEqual(['14:00', '09:00']);
    expect(openTimesRows(DAYS, { mode: 'soonest', band: 'any', techId: '', focusDate: '2035-01-01' }).rows.map((h) => h.start)).toEqual(['09:00', '14:00']);
    expect(openTimesRows(DAYS, { mode: 'best', band: 'any', techId: '', focusDate: '2035-01-07' })).toEqual({ rows: [], empty: 'No open times this day' });
  });
  it('a day nobody could check says so, not that it has no open times', () => {
    // A far day whose lookup failed, and a route the engine could not verify (under way, a stop with no location).
    const days = [...DAYS, { date: '2035-02-20', status: 'unchecked', hours: [] }, { date: '2035-01-06', status: 'unverified', hours: [] }];
    for (const focusDate of ['2035-02-20', '2035-01-06']) {
      expect(openTimesRows(days, { mode: 'best', band: 'any', techId: '', focusDate })).toEqual({ rows: [], empty: 'Could not check this day' });
    }
    // A full day stays a day with no open times.
    expect(openTimesRows(days, { mode: 'best', band: 'any', techId: '', focusDate: '2035-01-03' }).empty).toBe('No open times this day');
  });
  it('the number: "~" for the model, none for a road time, and no number for an unpriced route', () => {
    expect(addsPhrase(hour('2035-01-01', '09:00', 7.4))).toBe('adds ~7 min');
    expect(addsPhrase(hour('2035-01-01', '09:00', 7, { driveSource: 'google' }))).toBe('adds 7 min');
    expect(addsPhrase(hour('2035-01-01', '09:00', null))).toBe('drive unknown');
  });
});

describe('the box', () => {
  it('shows only open times: no verdict, #1 Best highlighted in Waves Blue, and Save keeps its plain label', () => {
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" currentTechnicianId="t1" onPick={() => {}} />);
    expect(rowTexts()).toEqual([
      'Tue Jan 2 · 8 AMadds ~3 minFixture Tech · Best route',
      'Fri Jan 5 · 10 AMadds ~3 minFixture Tech',
      'Mon Jan 1 · 2 PMadds ~7 minFixture Tech',
      'Thu Jan 4 · 5 PMadds ~41 minFixture Tech',
    ]);
    const rows = screen.getAllByTestId('open-time-row');
    expect(rows[0].dataset.best).toBe('true');
    expect(rows[1].dataset.best).toBeUndefined();
    expect(screen.queryByText(/doesn't fit|fits\.|anyway/i)).toBeNull();
    // A route warning would say what does not fit; the double-booking notice stays.
    expect(stripCoversRouteWarning(answer(), { currentDate: '2035-01-04', currentStart: '09:00' })).toBe(true);
    expect(screen.getByText('~ = straight-line estimate, not a road time.')).toBeTruthy();
  });
  it('marks rows over 30 min with data-far, keeps neutral styling, and shows one Far stop note only when all rows are far', () => {
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    const rows = screen.getAllByTestId('open-time-row');
    expect(rows.filter((row) => row.dataset.far).map((row) => row.textContent)).toEqual(['Thu Jan 4 · 5 PMadds ~41 minFixture Tech']);
    expect(screen.queryByTestId('far-stop-note')).toBeNull();
    cleanup();
    const allFarDays = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 38)]),
      day('2035-01-02', [hour('2035-01-02', '10:00', 52)]),
    ];
    render(<OpenTimesBox availability={answer(allFarDays)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByTestId('far-stop-note').textContent).toContain('38+ min');
    expect(screen.getAllByTestId('open-time-row')[0].dataset.best).toBe('true');
  });
  it('shows 5 dates initially without clipping and expands the rest with Show more dates', () => {
    const eight = Array.from({ length: 8 }, (_, i) => {
      const d = `2035-02-${String(i + 1).padStart(2, '0')}`;
      return day(d, [hour(d, '09:00', i + 2)]);
    });
    render(<OpenTimesBox availability={answer(eight)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getAllByTestId('open-time-row')).toHaveLength(5);
    const toggle = screen.getByTestId('open-times-toggle-more');
    expect(toggle.textContent).toBe('Show 3 more dates');
    fireEvent.click(toggle);
    expect(screen.getAllByTestId('open-time-row')).toHaveLength(8);
    expect(toggle.textContent).toBe('Show fewer dates');
  });
  it('Best and Soonest sit at the top; parts of the day filter the list and use a 2x2 grid on narrow widths', () => {
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    const bandGroup = screen.getByRole('group', { name: 'Part of the day' });
    expect(bandGroup.getAttribute('data-layout')).toBe('2x2');
    expect(bandGroup.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');
    expect(screen.getByTestId('open-times-box').style.background).toContain('var(--surface-primary');
    fireEvent.click(screen.getByRole('button', { name: 'Soonest' }));
    expect(rowTexts().map((t) => t.slice(0, 9))).toEqual(['Mon Jan 1', 'Tue Jan 2', 'Thu Jan 4', 'Fri Jan 5']);
    fireEvent.click(screen.getByRole('button', { name: 'Afternoon' }));
    expect(rowTexts()).toEqual(['Mon Jan 1 · 2 PMadds ~7 minFixture Tech']);
  });
  it('a row fills the fields and shows its day; "All dates" goes back', () => {
    const onPick = vi.fn();
    const { rerender } = render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" currentTechnicianId="t1" onPick={onPick} />);
    fireEvent.click(screen.getAllByTestId('open-time-row')[2]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-01', start: '14:00', end: '15:00', technicianId: 't1', pickTech: false }));
    rerender(<OpenTimesBox availability={answer()} currentDate="2035-01-01" currentStart="14:00" currentTechnicianId="t1" onPick={onPick} />);
    expect(screen.getByText('Mon Jan 1')).toBeTruthy();
    expect(rowTexts()).toEqual(['2 PMadds ~7 minFixture Tech', '9 AMadds ~12 minFixture Tech']);
    // The time in the fields is marked and cannot be taken again.
    const [taken] = screen.getAllByTestId('open-time-row');
    expect(taken.getAttribute('aria-pressed')).toBe('true');
    expect(taken.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'All dates' }));
    expect(rowTexts()).toHaveLength(4);
  });
  it('the Date field searches: a new date shows that day, or says it has no open times', () => {
    const { rerender } = render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    // The form's first date shows the 15 dates.
    expect(rowTexts()).toHaveLength(4);
    rerender(<OpenTimesBox availability={answer()} currentDate="2035-01-03" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByText('Wed Jan 3')).toBeTruthy();
    expect(screen.getByText('No open times this day')).toBeTruthy();
  });
  it('display only (the drag-and-drop confirm) and mid re-check: rows show, none can be taken', () => {
    const { rerender } = render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" />);
    expect(screen.getAllByTestId('open-time-row').every((row) => row.disabled)).toBe(true);
    const onPick = vi.fn();
    rerender(<OpenTimesBox availability={answer(DAYS, { stale: true })} currentDate="2035-01-04" currentStart="09:00" onPick={onPick} />);
    fireEvent.click(screen.getAllByTestId('open-time-row')[0]);
    expect(onPick).not.toHaveBeenCalled();
  });
  it('tech pick: one technician shows no Tech list; two do, and the row books its technician', () => {
    const { rerender } = render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} techPick />);
    expect(screen.queryByRole('combobox', { name: 'Tech' })).toBeNull();
    const two = [
      day('2035-01-01', [hour('2035-01-01', '09:00', 30, NEW), hour('2035-01-01', '09:00', 4)]),
      day('2035-01-02', [hour('2035-01-02', '11:00', 2, NEW)]),
    ];
    const onPick = vi.fn();
    rerender(<OpenTimesBox availability={answer(two)} currentDate="2035-01-04" currentStart="09:00" onPick={onPick} techPick />);
    expect(rowTexts()).toEqual(['Tue Jan 2 · 11 AMadds ~2 minSecond Fixture · Best route', 'Mon Jan 1 · 9 AMadds ~4 minFixture Tech']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Tech' }), { target: { value: 't2' } });
    expect(rowTexts()).toEqual(['Tue Jan 2 · 11 AMadds ~2 minSecond Fixture · Best route', 'Mon Jan 1 · 9 AMadds ~30 minSecond Fixture']);
    fireEvent.click(screen.getAllByTestId('open-time-row')[1]);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-01', start: '09:00', technicianId: 't2', pickTech: true }));
  });
  it('an unassigned visit: the row at the form\'s own hour stays tappable and books its technician', () => {
    const onPick = vi.fn();
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-02" currentStart="08:00" currentTechnicianId={null} onPick={onPick} techPick />);
    const row = screen.getAllByTestId('open-time-row').find((r) => r.textContent.startsWith('Tue Jan 2'));
    expect(row.disabled).toBe(false);
    expect(row.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(row);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ date: '2035-01-02', start: '08:00', technicianId: 't1', pickTech: true }));
  });
  it('a picked technician missing from a refreshed list no longer filters it', () => {
    const THIRD = { technicianId: 't3', technicianName: 'Third Fixture' };
    const before = [day('2035-01-01', [hour('2035-01-01', '09:00', 4), hour('2035-01-01', '10:00', 6, NEW), hour('2035-01-01', '11:00', 8, THIRD)])];
    const { rerender } = render(<OpenTimesBox availability={answer(before)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} techPick />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Tech' }), { target: { value: 't2' } });
    expect(rowTexts()).toEqual(['Mon Jan 1 · 10 AMadds ~6 minSecond Fixture · Best route']);
    // New services: the second technician cannot take the visit any more.
    const after = [day('2035-01-01', [hour('2035-01-01', '09:00', 4), hour('2035-01-01', '11:00', 8, THIRD)])];
    rerender(<OpenTimesBox availability={answer(after)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} techPick />);
    expect(screen.getByRole('combobox', { name: 'Tech' }).value).toBe('');
    expect(rowTexts()).toEqual(['Mon Jan 1 · 9 AMadds ~4 minFixture Tech · Best route']);
  });
  it('a far date still being looked up reads as being found, not as a day with no open times', () => {
    const { rerender } = render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    rerender(<OpenTimesBox availability={answer(DAYS, { stale: true })} currentDate="2035-03-01" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByText('Finding open times…')).toBeTruthy();
    expect(screen.queryByText('No open times this day')).toBeNull();
  });
  it('while the first search runs it says so; the strip hands over to the box', () => {
    render(<AvailabilityStrip availability={{ openTimes: { pending: true }, days: [], best: null, picked: null }} currentDate="2035-01-04" currentStart="09:00" />);
    expect(screen.getByRole('status').textContent).toBe('Finding open times…');
    cleanup();
    render(<AvailabilityStrip bestRows availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByTestId('open-times-box')).toBeTruthy();
    expect(screen.queryByTestId('availability-strip')).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Open dates' })).getAllByRole('listitem')).toHaveLength(4);
  });
});

// Late days: a day whose booked stops already arrive late keeps its open hours and
// carries a small tag. Owner 2026-10-24/25: still only open times, never a "doesn't fit" sentence.
describe('already-late days', () => {
  const lateDays = [
    day('2035-01-01', [hour('2035-01-01', '15:00', 4, { dayAlreadyLate: true })], { alreadyLate: true }),
    day('2035-01-02', [hour('2035-01-02', '10:00', 6)]),
  ];

  it('tags the day on its row, leaves the other days plain, and adds no sentence', () => {
    render(<OpenTimesBox availability={answer(lateDays)} currentDate="2035-01-05" currentStart="09:00" onPick={() => {}} />);
    const rows = screen.getAllByTestId('open-time-row');
    expect(rows).toHaveLength(2);
    const tagged = rows.filter((row) => within(row).queryByTestId('already-late-tag'));
    expect(tagged).toHaveLength(1);
    expect(tagged[0].textContent).toContain('Mon Jan 1');
    expect(tagged[0].textContent).toContain('already late');
    expect(tagged[0].textContent).toContain('3 PM');
    expect(screen.queryByText(/doesn't fit|fits\.|anyway|full/i)).toBeNull();
  });

  it('the one-day view tags the day header once, not every hour', () => {
    const { rerender } = render(<OpenTimesBox availability={answer(lateDays)} currentDate="2035-01-05" currentStart="15:00" onPick={() => {}} />);
    rerender(<OpenTimesBox availability={answer(lateDays)} currentDate="2035-01-01" currentStart="15:00" onPick={() => {}} />);
    expect(screen.getAllByTestId('already-late-tag')).toHaveLength(1);
    expect(screen.getByText('Mon Jan 1').textContent).toContain('already late');
    expect(rowTexts()).toEqual(['3 PMadds ~4 minFixture Tech']);
  });

  it('a day with no flag shows no tag at all', () => {
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.queryByTestId('already-late-tag')).toBeNull();
  });
});

describe('the stopped-limit line', () => {
  const NOTE = 'Google road times paused: month limit reached. Times marked ~ use the estimate.';
  it('sits under the "~" legend, and is absent without the server\'s line', () => {
    render(<OpenTimesBox availability={answer(DAYS, { roadLimit: NOTE })} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByText('~ = straight-line estimate, not a road time.')).toBeTruthy();
    expect(screen.getByTestId('road-limit-note').textContent).toBe(NOTE);
    cleanup();
    render(<OpenTimesBox availability={answer()} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByText('~ = straight-line estimate, not a road time.')).toBeTruthy();
    expect(screen.queryByTestId('road-limit-note')).toBeNull();
  });
  it('shows only while the legend does: every row on a road time, no line', () => {
    const google = [day('2035-01-01', [hour('2035-01-01', '09:00', 4, { driveSource: 'google' })])];
    render(<OpenTimesBox availability={answer(google, { roadLimit: NOTE })} currentDate="2035-01-01" currentStart="09:00" onPick={() => {}} />);
    expect(screen.queryByText('~ = straight-line estimate, not a road time.')).toBeNull();
    expect(screen.queryByTestId('road-limit-note')).toBeNull();
  });
});

// Route-dispatcher audit D (owner 2026-10-31 "ok go"): an hour the van reaches more than 90 minutes after it
// starts carries a word tag, with the arrival as its title; the row keeps its one number (owner ruling #6655).
describe('end-of-window tag', () => {
  const LATE_DAYS = [
    day('2035-01-01', [
      hour('2035-01-01', '12:00', 4, { estimatedArrival: '13:55' }),
      hour('2035-01-01', '09:00', 6, { estimatedArrival: '10:30' }),
    ]),
    day('2035-01-02', [hour('2035-01-02', '10:00', 3, { estimatedArrival: '10:20' })]),
  ];

  it('arrivesAtWindowEnd: more than 90 minutes after the hour; exactly 90, earlier or no arrival is not', () => {
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '13:55' })).toBe(true);
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '13:31' })).toBe(true);
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '13:30' })).toBe(false);
    expect(arrivesAtWindowEnd({ start: '12:00', estimatedArrival: '12:40' })).toBe(false);
    expect(arrivesAtWindowEnd({ start: '12:00' })).toBe(false);
    expect(arrivesAtWindowEnd(null)).toBe(false);
  });

  it('all dates: the tag sits on the row with arrival title and keeps one number', () => {
    render(<OpenTimesBox availability={answer(LATE_DAYS)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    const tags = screen.getAllByTestId('end-of-window-tag');
    expect(tags).toHaveLength(1);
    expect(tags[0].textContent).toBe(END_OF_WINDOW_TAG);
    expect(tags[0].getAttribute('title')).toBe('Arrives about 1:55 PM');
    expect(rowTexts()).toEqual([
      'Tue Jan 2 · 10 AMadds ~3 minFixture Tech · Best route',
      `Mon Jan 1 · 12 PMadds ~4 minFixture Tech · ${END_OF_WINDOW_TAG}`,
    ]);
  });

  it('one day: every hour that reaches its stop late in the window is tagged, and only those', () => {
    render(<OpenTimesBox availability={answer(LATE_DAYS)} currentDate="2035-01-04" currentStart="09:00" onPick={() => {}} />);
    const mon = screen.getAllByTestId('open-time-row').find((row) => row.textContent.startsWith('Mon Jan 1'));
    fireEvent.click(mon);
    const rows = screen.getAllByTestId('open-time-row');
    const tagged = rows.filter((row) => within(row).queryByTestId('end-of-window-tag'));
    expect(tagged.map((row) => row.textContent)).toEqual([`12 PMadds ~4 minFixture Tech · ${END_OF_WINDOW_TAG}`]);
  });
});
