// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useIsMobile', () => ({ default: () => false }));
vi.mock('./useBestTimes', () => ({
  useBestTimes: () => ({ pickedByTech: [], availability: null, checking: false }),
}));
vi.mock('./AvailabilityStrip', () => ({ default: () => null }));
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));

import RainOutSheet from './RainOutSheet';
import { summarizeQuickMoveResult } from '../../lib/quickMoveResult';

// GATE_QUICKMOVE_CUSTOMER_DAY (owner 2026-12-30): all of this customer's stops that day move together.
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => body });
const STOPS = [{ id: 'visit-1', date: '2099-01-01', start: '10:00', end: '11:00', plan: null }, { id: 'visit-2', date: '2099-01-01', start: '11:00', end: '12:00', plan: 'plan-2' }];
const LANDING = {
  fits: true, oneText: true, conflicts: [], shiftConflicts: [],
  stops: [
    { id: 'visit-1', address: '1 Example Way', service: 'Quarterly Pest Control', start: '14:00', end: '15:00' },
    { id: 'visit-2', address: '2 Example Way', service: 'Monthly Lawn Care', start: '15:00', end: '16:00' },
  ],
};
let options;
let row;
let commitAnswer;
let fetchMock;

beforeEach(() => {
  row = { kind: 'same_day', date: '2099-01-01', window: { start: '14:00', end: '15:00' }, display: 'Today, 2:00 PM-3:00 PM', customerDay: LANDING };
  options = { service: { window: { start: '10:00', end: '11:00' } }, remainingRouteCount: 0, extraReasonsEnabled: true, customerDay: { stops: STOPS, staying: 0 } };
  commitAnswer = json({ movedCount: 2, failedCount: 0, results: STOPS.map(({ id }) => ({ id, ok: true, smsSent: true })) });
  localStorage.setItem('waves_admin_token', 'fixture-only');
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.split('?')[0].endsWith('/rain-out-options')) return json({ sameDay: [row], days: [], ...options });
    if (path.endsWith('/rain-out')) return commitAnswer;
    return { ok: false, status: 500, json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

async function open(props = {}) {
  render(<RainOutSheet service={{ id: 'visit-1', customerName: 'Fixture Customer' }} onClose={vi.fn()} onDone={vi.fn()} {...props} />);
  await screen.findByText('Today, 2:00 PM');
}
const theirStops = () => screen.queryByRole('button', { name: 'This customer’s 2 stops' });
const sentMove = () => JSON.parse(fetchMock.mock.calls.find(([url]) => String(url).endsWith('/rain-out'))[1].body);

describe('RainOutSheet: all of this customer\'s stops', () => {
  it('shows each new time, then sends the move with the stops it showed', async () => {
    await open();
    expect(screen.queryByRole('region', { name: 'New times' })).not.toBeInTheDocument();
    fireEvent.click(theirStops());
    const times = within(screen.getByRole('region', { name: 'New times' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(times).toEqual(['1 Example WayQuarterly Pest Control2:00–3:00 PM', '2 Example WayMonthly Lawn Care3:00–4:00 PM']);
    expect(screen.getByRole('heading', { name: 'New times, Thu, Jan 1' })).toBeInTheDocument();
    expect(screen.queryByText(/texts go out|other stop/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    await waitFor(() => expect(sentMove()).toMatchObject({ scope: 'customer', shownStops: STOPS }));
  });

  it('is offered to a technician too, who has no rest-of-route choice', async () => {
    options.remainingRouteCount = 3;
    await open({ allowRouteScope: false });
    expect(theirStops()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Rest of route/ })).not.toBeInTheDocument();
  });

  it('is not there without the server\'s offer, and a single-stop move sends no list', async () => {
    delete options.customerDay;
    await open();
    expect(theirStops()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move appointment' }));
    await waitFor(() => expect(sentMove().scope).toBe('job'));
    expect(sentMove()).not.toHaveProperty('shownStops');
  });

  it('says how many texts go out when each stop sends its own', async () => {
    options.customerDay = { stops: STOPS, staying: 1 };
    row.customerDay = { ...LANDING, oneText: false };
    await open();
    fireEvent.click(theirStops());
    expect(screen.getByText('1 other stop stays.')).toBeInTheDocument();
    expect(screen.getByText('2 texts go out, one for each stop.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Gate open please' } });
    expect(screen.getByText('2 texts go out, one for each stop. The note goes with 1 Example Way.')).toBeInTheDocument();
  });

  it('a stop that moves along is no overlap; one that lands on another job is', async () => {
    row.conflicts = [{ id: 'visit-2', windowStart: '14:00', windowEnd: '15:00' }];
    await open();
    expect(screen.getByText(/double-books/)).toBeInTheDocument();
    fireEvent.click(theirStops());
    expect(screen.queryByText(/double-books/)).not.toBeInTheDocument();
    cleanup();
    row.conflicts = [];
    row.customerDay = { ...LANDING, conflicts: [{ id: 'other', windowStart: '15:30', windowEnd: '16:30' }] };
    await open();
    expect(screen.queryByText(/double-books/)).not.toBeInTheDocument();
    fireEvent.click(theirStops());
    expect(screen.getByText(/double-books/)).toBeInTheDocument();
  });

  it('a time that pushes a stop off the day cannot be pressed', async () => {
    row.customerDay = { fits: false };
    await open();
    fireEvent.click(theirStops());
    expect(screen.getByRole('alert')).toHaveTextContent('These stops can’t all move there.');
    expect(screen.getByRole('button', { name: 'Move 2 stops' })).toBeDisabled();
  });

  it('a picked time cannot be pressed until the server has said where each stop lands', async () => {
    let answer;
    const listed = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, init) => (String(url).endsWith('/rain-out/target-check') ? new Promise((resolve) => { answer = resolve; }) : listed(url, init)));
    await open();
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Other time' }));
    const button = screen.getByRole('button', { name: 'Move 2 stops' });
    expect(await screen.findByText('Checking the new times…')).toBeInTheDocument();
    expect(button).toBeDisabled();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    answer(json({ conflicts: [], customerDay: LANDING }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByRole('region', { name: 'New times' })).toBeInTheDocument();
  });

  it.each([
    [['visit-1'], 'Moved 1 stop to Thu, Jan 1, 2:00–3:00 PM, customer texted. 1 stop could not be moved (2 Example Way, Monthly Lawn Care) — review dispatch.'],
    [['visit-2'], 'Moved 1 stop to Thu, Jan 1, 3:00–4:00 PM, customer texted. 1 stop could not be moved (1 Example Way, Quarterly Pest Control) — review dispatch.'],
  ])('says which stop moved, and to when, when only %s did', async (went, words) => {
    commitAnswer = json({ movedCount: 1, failedCount: 1, results: STOPS.map(({ id }) => ({ id, ok: went.includes(id), smsSent: went.includes(id) })) });
    await open();
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('says when the first of several starts', async () => {
    const onDone = vi.fn();
    await open({ onDone });
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ summary: 'Moved 2 stops to Thu, Jan 1, first at 2:00–3:00 PM, customer texted' })));
  });

  it('a picked time that could not be checked says so and stays locked', async () => {
    await open();
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Other time' }));
    expect(await screen.findByText(/The new times could not be checked/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move 2 stops' })).toBeDisabled();
  });

  it('the note counter measures the one text about several stops', async () => {
    options.service.hasPhone = true;
    await open();
    fireEvent.click(theirStops());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Gate open please' } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/sms-preview') && JSON.parse(init.body).stops === 2)).toBe(true));
  });

  it('stops that changed since the sheet opened are named as the reason', async () => {
    commitAnswer = json({ error: 'stops_changed' }, false);
    await open();
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    expect(await screen.findByText('These stops changed. Close Quick Move and open it again.')).toBeInTheDocument();
  });

  it('a text that went out without the note keeps the sheet open to say so', async () => {
    commitAnswer = json({ movedCount: 2, failedCount: 0, noteLeftOut: true, results: STOPS.map(({ id }) => ({ id, ok: true, smsSent: true })) });
    const onDone = vi.fn();
    await open({ onDone });
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    expect(await screen.findByText(/The text went out without your note/)).toBeInTheDocument();
    // What both parents read to keep it open (MobileAppointmentDetailSheet, useNoticeActions).
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ needsAttention: true }));
  });

  it('new times that leave out a stop the sheet would send cannot be pressed', async () => {
    options.customerDay = { stops: [...STOPS, { ...STOPS[1], id: 'visit-3' }], staying: 0 };
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'This customer’s 3 stops' }));
    expect(screen.getByRole('button', { name: 'Move 3 stops' })).toBeDisabled();
    expect(await screen.findByRole('alert')).toHaveTextContent('The new times could not be checked.');
  });

  it('the new times are checked again when the day itself is read again', async () => {
    let newer;
    const listed = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, init) => {
      if (String(url).endsWith('/rain-out/target-check')) return Promise.resolve(json({ conflicts: [], customerDay: LANDING }));
      if (String(url).endsWith('/rain-out-options')) return new Promise((resolve) => { newer = () => listed(url, init).then(resolve); });
      return listed(url, init);
    });
    const checks = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/target-check')).length;
    await open();
    fireEvent.click(theirStops());
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'weather_lightning' } });
    await waitFor(() => expect(newer).toBeTypeOf('function'));
    // The check for this reason is in before the newer day arrives.
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    const before = checks();
    options.customerDay = { stops: [STOPS[0], { ...STOPS[1], start: '13:00', end: '14:00' }], staying: 0 };
    await newer();
    await waitFor(() => expect(checks()).toBe(before + 1));
  });

  it('says whose later visits could not move', async () => {
    commitAnswer = json({ movedCount: 2, failedCount: 0, plansStayed: ['visit-2'], results: STOPS.map(({ id }) => ({ id, ok: true, smsSent: true })) });
    await open();
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    expect(await screen.findByText(/customer texted\. Later visits did NOT move \(2 Example Way, Monthly Lawn Care\) — review dispatch\.$/)).toBeInTheDocument();
  });

  it('names the stops whose later visits move too', async () => {
    row.customerDay = { ...LANDING, stops: LANDING.stops.map((stop, i) => ({ ...stop, movesPlan: i === 1 })) };
    await open();
    fireEvent.click(theirStops());
    expect(screen.getAllByText(/and its later visits$/)).toHaveLength(1);
  });

  it('says when the text went out without the note', () => {
    const results = [{ id: 'a', ok: true, smsSent: true }];
    const say = (extra) => summarizeQuickMoveResult({ movedCount: 1, failedCount: 0, results, ...extra }, { notify: true, display: 'today' });
    expect(say({ noteLeftOut: true })).toMatchObject({ needsAttention: true, message: expect.stringContaining('The text went out without your note.') });
    expect(say({ linksStayed: true })).toMatchObject({ needsAttention: true, message: expect.stringContaining('Link them again on the new day.') });
    expect(say({ linksStayed: false }).needsAttention).toBe(false);
  });

  it.each([
    [['visit-1', 'visit-2'], 'Moved 2 stops to Thu, Jan 1, first at 2:00–3:00 PM, customer texted'],
    [['visit-1'], 'Moved 2 stops to Thu, Jan 1, first at 2:00–3:00 PM, 1/2 texted. The customer was NOT texted about 2 Example Way, Monthly Lawn Care — follow up manually.'],
    [[], 'Moved 2 stops to Thu, Jan 1, first at 2:00–3:00 PM, customer NOT texted. The customer was NOT texted — follow up manually.'],
  ])('one customer, whose stops each send a text: %s went out', async (sent, words) => {
    commitAnswer = json({ movedCount: 2, failedCount: 0, results: STOPS.map(({ id }) => ({ id, ok: true, smsSent: sent.includes(id) })) });
    const onDone = vi.fn();
    await open({ onDone });
    fireEvent.click(theirStops());
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 stops' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ message: words, needsAttention: sent.length < 2 })));
  });
});
