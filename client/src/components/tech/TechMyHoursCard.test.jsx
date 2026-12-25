// @vitest-environment jsdom
// "My hours" on Today (owner 2026-11-04, D5 A): the technician's own week.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechMyHoursCard from './TechMyHoursCard';

const WEEK = (overrides = {}) => ({
  weekStart: '2026-11-02', weekEnd: '2026-11-08', prevWeekStart: '2026-10-26', nextWeekStart: null,
  days: [{ date: '2026-11-02', shiftMinutes: 480, jobMinutes: 300, driveMinutes: 60, breakMinutes: 30, unpaidMealMinutes: 30, jobCount: 5, firstClockIn: '2026-11-02T12:00:00Z', lastClockOut: '2026-11-02T20:30:00Z', status: 'pending' }],
  totals: { shiftMinutes: 480, jobMinutes: 300, driveMinutes: 60, breakMinutes: 30, unpaidMealMinutes: 30, jobCount: 5 },
  week: { regularMinutes: 450, overtimeMinutes: 0, shiftMinutes: 480, daysWorked: 1, jobCount: 5, status: 'pending', signed: false },
  entries: [{ id: 'e-1', type: 'job', status: 'completed', clockIn: '2026-11-02T14:00:00Z', clockOut: '2026-11-02T15:00:00Z', minutes: 60, serviceType: 'Quarterly Pest Control', edited: false }],
  entriesTruncated: false,
  ...overrides,
});

const rows = (inside = screen) => inside.getAllByRole('listitem').map((row) => row.textContent);
const openHours = () => fireEvent.click(screen.getByRole('button', { name: 'My hours' }));

describe('TechMyHoursCard', () => {
  let fetchMock;
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
    fetchMock = vi.fn(async (url) => {
      const earlier = String(url).includes('weekStart=2026-10-26');
      return { ok: true, status: 200, json: async () => (earlier ? WEEK({ weekStart: '2026-10-26', weekEnd: '2026-11-01', prevWeekStart: '2026-10-19', nextWeekStart: '2026-11-02', days: [], entries: [], totals: { shiftMinutes: 0, jobMinutes: 0, driveMinutes: 0, breakMinutes: 0, unpaidMealMinutes: 0, jobCount: 0 }, week: null }) : WEEK()) };
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

  it('reads nothing until it is opened, then shows the week and its days; a day opens its entries', async () => {
    render(<TechMyHoursCard />);
    expect(fetchMock).not.toHaveBeenCalled();
    openHours();
    expect(await screen.findByText('Nov 2 to Nov 8')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/tech/timetracking/my-hours', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer tech-token' }) }));
    expect(rows()).toEqual(['On shift8 h 0 m', '5 jobs5 h 0 m', 'Drive1 h 0 m', 'Breaks30 m', 'Unpaid lunch30 m', 'Regular7 h 30 m', 'Overtime0 m', 'Mon, Nov 27:00 AM to 3:30 PM, 5 jobs8 h 0 m']);
    fireEvent.click(screen.getByRole('button', { name: /^Mon, Nov 2/ }));
    const day = within(await screen.findByRole('dialog', { name: 'Mon, Nov 2' }));
    expect(rows(day)).toEqual(['Quarterly Pest Control9:00 AM to 10:00 AM1 h 0 m']);
    // No money word anywhere on the card.
    expect(document.body.textContent).not.toMatch(/revenue|\$|rate/i);
    fireEvent.click(day.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves out what is zero, says from when a running day counts, and names every kind of entry', async () => {
    const at = (time) => `2026-11-02T${time}:00Z`;
    const entry = (id, type, more) => ({ id, type, clockIn: at('12:00'), clockOut: at('12:20'), minutes: 20, serviceType: null, edited: false, ...more });
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => WEEK({
      days: [{ date: '2026-11-02', shiftMinutes: 61, jobCount: 1, firstClockIn: at('12:00'), lastClockOut: null }, { date: '2026-11-03', shiftMinutes: 60, jobCount: 0, firstClockIn: null, lastClockOut: null }],
      totals: { shiftMinutes: 121, jobMinutes: 20, driveMinutes: 0, breakMinutes: 0, unpaidMealMinutes: 0, jobCount: 1 }, week: null, entriesTruncated: true,
      entries: [entry('1', 'shift', { clockOut: null, minutes: null, edited: true }), entry('2', 'job'), entry('3', 'drive', { serviceType: 'Lawn' }), entry('4', 'break'), entry('5', 'admin_time'), entry('6', 'other')],
    }) }));
    render(<TechMyHoursCard />);
    openHours();
    await screen.findByText('On shift');
    expect(rows()).toEqual(['On shift2 h 1 m', '1 job20 m', 'Mon, Nov 2From 7:00 AM, 1 job1 h 1 m', 'Tue, Nov 31 h 0 m']);
    expect(screen.getByText('Only the first entries of this week are listed.')).toBeInTheDocument();
    // Nothing is listed for that day, so there is nothing to open.
    expect(screen.queryByRole('button', { name: /^Tue, Nov 3/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Mon, Nov 2/ }));
    expect(rows(within(await screen.findByRole('dialog', { name: 'Mon, Nov 2' })))).toEqual([
      'Shift7:00 AM to now, edited by the office', ...['Job', 'Drive', 'Break', 'Admin time', 'Entry'].map((name) => `${name}7:00 AM to 7:20 AM20 m`)]);
  });

  it('moves to an earlier week, and cannot go past this week', async () => {
    render(<TechMyHoursCard />);
    openHours();
    await screen.findByText('On shift');
    expect(screen.getByRole('button', { name: 'Next week' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/tech/timetracking/my-hours?weekStart=2026-10-26', expect.anything()));
    expect(await screen.findByText('No hours this week.')).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.getByRole('button', { name: 'Next week' })).toBeEnabled();
  });

  it('keeps what an approved week counts, also when no day of it is left', async () => {
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => WEEK({
      days: [], entries: [], totals: { shiftMinutes: 0, jobMinutes: 0, driveMinutes: 0, breakMinutes: 0, unpaidMealMinutes: 0, jobCount: 0 },
      week: { status: 'approved', shiftMinutes: 2460, regularMinutes: 2400, overtimeMinutes: 60 },
    }) }));
    render(<TechMyHoursCard />);
    openHours();
    await screen.findByText('Regular');
    expect(rows()).toEqual(['On shift0 m', 'Regular40 h 0 m', 'Overtime1 h 0 m']);
    expect(screen.queryByText('No hours this week.')).toBeNull();
  });

  it('says why the hours cannot be read, and Retry asks for the same week again', async () => {
    render(<TechMyHoursCard />);
    openHours();
    await screen.findByText('On shift');
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({ error: 'Hours unavailable now' }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Hours unavailable now');
    // The week that was read stays.
    expect(screen.getByText('Nov 2 to Nov 8')).toBeInTheDocument();
    fetchMock.mockImplementation(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Oct 26 to Nov 1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads the shown week again each time it is opened, so a shift closed since the last look appears', async () => {
    let shift = 480;
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => WEEK({ totals: { ...WEEK().totals, shiftMinutes: shift } }) }));
    render(<TechMyHoursCard />);
    openHours();
    await screen.findByText('On shift');
    expect(rows()[0]).toBe('On shift8 h 0 m');
    openHours();
    shift = 540;
    openHours();
    await waitFor(() => expect(rows()[0]).toBe('On shift9 h 0 m'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
