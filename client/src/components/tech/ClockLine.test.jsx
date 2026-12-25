// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ClockLine from './ClockLine';

const STOP = { id: 'visit-1', status: 'confirmed', customerName: 'River Home' };
const DONE = { id: 'visit-0', status: 'completed', customerName: 'Oak Home' };
let status;
let posts;

const clock = (over = {}) => ({
  clockedIn: false, onBreak: false, currentJob: null, truckTracksMe: false, truckClockOutActive: false,
  todaySummary: { shiftMinutes: 0, jobCount: 0 }, ...over,
});
const ON = { clockedIn: true, shiftStart: '2026-12-24T12:42:00Z', todaySummary: { shiftMinutes: 200, jobCount: 1 } };
const GPS = { truckTracksMe: true, truckClockOutActive: true };
const answer = (code, body) => ({ ok: code < 300, status: code, json: async () => body });
const punch = () => screen.queryByRole('button', { name: /^(Start|End) shift$/ });
const line = () => screen.findByRole('button', { name: /^(Since|Off the clock|Clocked out)/ });
let refused;

beforeEach(() => {
  posts = [];
  refused = null;
  localStorage.setItem('waves_admin_token', 'tech-token');
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (options.method === 'POST') { posts.push(String(url).split('/timetracking')[1]); return refused ? answer(409, { error: refused }) : answer(200, {}); }
    if (String(url).includes('/my-hours')) {
      return answer(200, { weekStart: '2026-12-21', weekEnd: '2026-12-27', days: [{ date: '2026-12-21', shiftMinutes: 480, jobCount: 5 }], entries: [],
        totals: { shiftMinutes: 480, jobCount: 5, jobMinutes: 0, driveMinutes: 0, breakMinutes: 0, unpaidMealMinutes: 0 } });
    }
    return status ? answer(200, status) : answer(503, { error: 'Time clock unavailable' });
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('starts the shift with one tap', async () => {
  status = clock();
  render(<ClockLine services={[STOP]} />);
  expect(await screen.findByText('Off the clock')).toBeInTheDocument();
  fireEvent.click(punch());
  await waitFor(() => expect(posts).toEqual(['/clock-in']));
});

it('asks before it ends the shift, and ends nothing on Cancel', async () => {
  status = clock(ON);
  render(<ClockLine services={[STOP]} />);
  expect((await line()).textContent).toBe('Since 7:42 AM');
  fireEvent.click(punch());
  let ask = await screen.findByRole('dialog');
  expect(ask).toHaveTextContent('End your day?');
  fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(posts).toEqual([]);
  fireEvent.click(punch());
  ask = await screen.findByRole('dialog');
  fireEvent.click(within(ask).getByRole('button', { name: 'End' }));
  await waitFor(() => expect(posts).toEqual(['/clock-out']));
});

it.each([
  ['GPS starts the shift', GPS, [STOP], null],
  ['at a stop with no shift', GPS, [{ ...STOP, status: 'on_site' }], 'Start'],
  ['a stop left after clock-out', { ...GPS, todaySummary: { shiftMinutes: 300 } }, [DONE, STOP], 'Start'],
  ['GPS ends the shift', { ...GPS, ...ON }, [DONE], null],
  ['a shop day, which GPS never ends', { ...GPS, ...ON }, [], 'End'],
  ['no truck', ON, [STOP], 'End'],
  ['a route that is not read yet', ON, undefined, null],
])('offers the button the card on Today would: %s', async (_, over, services, label) => {
  status = clock(over);
  render(<ClockLine services={services} />);
  await line();
  expect(punch()?.textContent ?? null).toBe(label);
});

it('says how long the day was once it is over', async () => {
  status = clock({ ...GPS, todaySummary: { shiftMinutes: 485 } });
  render(<ClockLine services={[DONE]} />);
  expect((await line()).textContent).toBe('Clocked out8 h 5 m');
});

it('opens to My hours, with the clock by hand for a shift GPS keeps', async () => {
  status = clock(GPS);
  render(<ClockLine services={[STOP]} />);
  fireEvent.click(await line());
  const hours = within(await screen.findByRole('dialog', { name: 'My hours' }));
  expect((await hours.findAllByRole('listitem'))[0].textContent).toBe('On shift8 h 0 m');
  expect(hours.getByText(/Truck GPS starts your shift/)).toBeInTheDocument();
  expect(hours.getByText(/Did GPS miss work time/)).toBeInTheDocument();
  const reads = () => fetch.mock.calls.filter(([url]) => String(url).includes('/my-hours')).length;
  expect(reads()).toBe(1);
  fireEvent.click(punch());
  await waitFor(() => expect(posts).toEqual(['/clock-in']));
  // The shift just started belongs to the week on screen.
  await waitFor(() => expect(reads()).toBe(2));
  fireEvent.click(hours.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('says why a punch was refused where it was tapped: in the pop-up, or on the line', async () => {
  status = clock(GPS);
  refused = 'Your truck is still moving.';
  const { unmount } = render(<ClockLine services={[STOP]} />);
  fireEvent.click(await line());
  const hours = within(await screen.findByRole('dialog', { name: 'My hours' }));
  await hours.findByText('On shift');
  fireEvent.click(punch());
  expect((await screen.findByRole('alert')).textContent).toBe('Your truck is still moving.');
  expect(hours.getByRole('alert')).toBeInTheDocument();
  unmount();
  status = clock();
  render(<ClockLine services={[STOP]} />);
  await line();
  fireEvent.click(punch());
  expect(within(screen.getByRole('region', { name: 'Time clock' })).queryByRole('alert')).toBeNull();
  expect(await within(screen.getByRole('region', { name: 'Time clock' })).findByRole('alert')).toHaveTextContent('Your truck is still moving.');
});

it('keeps the rows under it while the clock is read, fails, or is known', async () => {
  status = null;
  render(<ClockLine services={[STOP]}><button type="button">3 to do</button></ClockLine>);
  const card = within(screen.getByRole('region', { name: 'Time clock' }));
  expect(card.getByRole('button', { name: '3 to do' })).toBeInTheDocument();
  await card.findByRole('button', { name: 'Retry' });
  expect(card.getByRole('button', { name: '3 to do' })).toBeInTheDocument();
  status = clock();
  fireEvent.click(card.getByRole('button', { name: 'Retry' }));
  await line();
  expect(card.getByRole('button', { name: '3 to do' })).toBeInTheDocument();
});

it('offers Retry and no punch while the clock cannot be read', async () => {
  status = null;
  render(<ClockLine services={[STOP]} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Time clock unavailable');
  expect(punch()).toBeNull();
  status = clock();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Off the clock')).toBeInTheDocument();
});

it('does not take an answer that was cut off for "Off the clock"', async () => {
  fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new TypeError('No answer from Waves.'); } });
  status = clock({ clockedIn: true, shiftStart: '2026-12-24T13:02:00Z' });
  render(<ClockLine services={[STOP]} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('No answer from Waves.');
  expect(punch()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Since 8:02 AM')).toBeInTheDocument();
});

it('stays away with no signal, keeps the rows under it, and comes back with the signal', async () => {
  status = clock();
  const answers = fetch.getMockImplementation();
  const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  fetch.mockRejectedValue(new TypeError('No answer from Waves.'));
  render(<ClockLine services={[STOP]}><button type="button">3 to do</button></ClockLine>);
  const card = screen.getByRole('region', { name: 'Time clock' });
  await act(async () => {});
  expect(fetch).toHaveBeenCalled();
  expect(card.textContent).toBe('3 to do');
  onLine.mockReturnValue(true);
  fetch.mockImplementation(answers);
  act(() => { window.dispatchEvent(new Event('online')); });
  await line();
  expect(card.textContent).toBe('Off the clockStart3 to do');
});

it('says nothing when the phone comes back with no signal, and reads the clock once there is some', async () => {
  status = clock();
  render(<ClockLine services={[STOP]} />);
  await line();
  const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  fetch.mockClear();
  act(() => { window.dispatchEvent(new Event('focus')); });
  expect(fetch).not.toHaveBeenCalled();
  status = clock(ON);
  onLine.mockReturnValue(true);
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(await screen.findByText('Since 7:42 AM')).toBeInTheDocument();
});

it('reads the clock again by itself after no answer', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  status = clock();
  fetch.mockRejectedValueOnce(new TypeError('No answer from Waves.'));
  render(<ClockLine services={[STOP]} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('No answer from Waves.');
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await line();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says that a punch got no answer, and shows by itself whether it counted', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  status = clock();
  render(<ClockLine services={[STOP]} />);
  await line();
  fetch.mockRejectedValueOnce(new TypeError('No answer from Waves.'));
  fireEvent.click(punch());
  expect(await screen.findByRole('alert')).toHaveTextContent('No answer from Waves.');
  status = clock({ clockedIn: true, shiftStart: '2026-12-24T13:02:00Z' });
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(await screen.findByText('Since 8:02 AM')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});
