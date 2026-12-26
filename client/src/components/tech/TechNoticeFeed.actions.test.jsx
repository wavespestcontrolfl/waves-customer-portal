// @vitest-environment jsdom
// Every technician alert offers the buttons its plan names (owner 2026-12-22), in that order, each one does its job, and
// none shows when it cannot work. The server attaches `visits` only for the technician's own live visits.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';

const openMessages = vi.hoisted(() => vi.fn());
vi.mock('../admin/customer360/CustomerSmsPanel', () => ({ useCustomerSms: () => openMessages }));
vi.mock('../schedule/RainOutSheet', () => ({ default: ({ service, initialReason, onDone, onClose }) => (
  <div role="dialog" aria-label="Move visit">{`${service.id} ${service.customerName} ${initialReason}`}
    <button onClick={() => onDone({ movedCount: 1 })}>Moved</button><button onClick={onClose}>Close move</button></div>) }));
import TechNoticeFeed from './TechNoticeFeed';

const TODAY = etDateString();
const VISIT = { id: 'v1', date: TODAY, status: 'confirmed', customerId: 'c1', customerName: 'Avery Example', customerFirstName: 'Avery', customerPhone: '+15555550100', serviceType: 'Pest Control', windowStart: '09:00:00', windowEnd: '10:00:00', address: '1 Sample St, Sampleton, FL' };
const LINE = { line: { number: '+15555550111', formatted: '(555) 555-0111' }, canCall: true };
const card = (type, payload = {}, visits = [VISIT]) => ({ id: `n-${type}`, type, message: 'Server words.', created_at: new Date().toISOString(), payload, ...(visits ? { visits } : {}) });
const url = (tail) => `/admin/dispatch?tab=schedule&date=${TODAY}${tail}`;

let answers;
let calls;
const Where = () => { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; };
const where = () => screen.getByTestId('where').textContent;
const show = (cards, props = {}) => {
  answers['/tech/notifications'] = () => ({ notifications: [cards].flat() });
  return render(<MemoryRouter initialEntries={['/start']}><Where /><TechNoticeFeed techLine={LINE} {...props} /></MemoryRouter>);
};
const buttons = async (testId) => within(await screen.findByTestId(testId)).queryAllByRole('button').map((b) => b.textContent).filter(Boolean);
const tap = async (name) => {
  const button = await screen.findByRole('button', { name });
  await act(async () => { fireEvent.click(button); });
};
const sent = (method, part) => calls.filter((c) => c.method === method && c.url.includes(part));

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'tech-token');
  openMessages.mockClear();
  calls = [];
  answers = {
    '/admin/schedule?date=': () => ({ services: [{ ...VISIT, technicianId: 't1' }] }),
    '/timetracking/status': () => ({ clockedIn: false }),
  };
  vi.stubGlobal('fetch', vi.fn(async (input, init = {}) => {
    calls.push({ url: String(input), method: init.method || 'GET', body: init.body });
    const key = Object.keys(answers).find((k) => String(input).includes(k));
    const body = key ? answers[key]() : {};
    return new Response(JSON.stringify(body), { status: body.httpStatus || 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const WAITS = { stage: 1, customer_name: 'Example' };
const TEXT = { customer_name: 'Avery Example', body: 'Gate is open', reply_visit_id: 'v1' };
it.each([
  ['a moved visit', card('visit_rescheduled', { visit_id: 'v1' }), 'visit-notice', ['Open', 'Map', 'Message']],
  ['a new visit', card('visit_assigned', { visit_id: 'v1' }), 'visit-notice', ['Open', 'Map', 'Message']],
  ['a new visit since given to someone else', card('visit_assigned', { visit_id: 'v1' }, null), 'visit-notice', []],
  ['a new visit with no phone or address', card('visit_assigned', {}, [{ ...VISIT, customerPhone: null, address: '' }]), 'visit-notice', ['Open']],
  ['a cancelled visit', card('visit_cancelled', { date: '2026-12-29' }, null), 'visit-notice', ['Schedule']],
  ['a visit moved to someone else', card('visit_unassigned', { date: '2026-12-29' }, null), 'visit-notice', ['Schedule']],
  ['late, no departure', card('follow_through_tracking', WAITS), 'tracking-notice', ['En route', 'Message', 'Move', 'Open']],
  ['late, already on the way', card('follow_through_tracking', WAITS, [{ ...VISIT, status: 'en_route' }]), 'tracking-notice', ['Message', 'Move', 'Open']],
  ['late, moved to another day', card('follow_through_tracking', WAITS, [{ ...VISIT, date: '2030-01-02' }]), 'tracking-notice', ['Message', 'Move', 'Open']],
  ['late, on site by now', card('follow_through_tracking', WAITS, [{ ...VISIT, status: 'on_site' }]), 'tracking-notice', ['Message', 'Open']],
  ['late, no arrival', card('follow_through_tracking', { ...WAITS, stage: 2 }), 'tracking-notice', ['Open', 'Message', 'Move']],
  ['a text', card('tech_line_sms', TEXT), 'tech-line-text', ['Reply', 'Call', 'Open']],
  ['a text from an on-site contact', card('tech_line_sms', { ...TEXT, reply_target: 'onsite' }), 'tech-line-text', ['Reply', 'Open']],
  ['a text with no visit in reach', card('tech_line_sms', { body: 'Hi' }, null), 'tech-line-text', ['Messages']],
  ['customer photos', card('customer_visit_photos', { scheduled_date: TODAY }), 'photo-notice', ['Photos', 'Message', 'Open']],
  ['a storm', card('storm_watch_alert', { job_id: 'v1' }), 'storm-notice', ['Move', 'Message', 'Open']],
  ['heat or wind: never a move', card('weather_safety_advisory', { job_id: 'v1' }), 'weather-advisory-notice', ['Open']],
  ['water this in', card('lawn_watering_tech_note', { service_id: 'v1' }), 'lawn-watering-tech-note', ['Open']],
  ['block time', card('schedule_block_reminder', { date: TODAY }, null), 'tech-open-visits', ['Schedule']],
  ['customers moved to the route', card('series_handover', {}, null), 'tech-open-visits', ['Schedule']],
  ['a win', card('tech_win', { headline: 'Estimate accepted', scoreboard: true }, null), 'win-notice', ['Scoreboard']],
  ['the truck set the clock-in', card('tech_clock_notice', { kind: 'truck_start' }, null), 'tech-open-visits', ['Clock']],
  ['shift closed automatically', card('tech_auto_clock_out', { work_date: TODAY }, null), 'tech-open-visits', ['Report']],
])('%s offers its buttons in order', async (_, n, testId, expected) => {
  show(n);
  await waitFor(async () => expect(await buttons(testId)).toEqual(expected));
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
});

it('without a Waves line a text offers Message, and no Reply or Call', async () => {
  show(card('tech_line_sms', TEXT), { techLine: null });
  await waitFor(async () => expect(await buttons('tech-line-text')).toEqual(['Message', 'Open']));
});

it.each([
  ['visit_assigned', {}, 'Open', url('&appointment=v1')],
  ['visit_cancelled', { date: '2026-12-29' }, 'Schedule', '/admin/dispatch?tab=schedule&date=2026-12-29'],
  ['series_handover', {}, 'Schedule', url('')],
  ['tech_win', { headline: 'Win', scoreboard: true }, 'Scoreboard', '/admin/dispatch?tab=scoreboard'],
  ['tech_clock_notice', { kind: 'truck_start' }, 'Clock', '/admin/dispatch?tab=schedule'],
])('%s: %s %s goes to its screen, and the alert stays', async (type, payload, name, target) => {
  show(card(type, payload));
  await tap(name);
  expect(where()).toBe(target);
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  expect(sent('POST', '/dismiss')).toHaveLength(0);
});

it('Messages opens Messages for a text with no visit', async () => {
  show(card('tech_line_sms', { body: 'Hi' }, null));
  await tap('Messages');
  expect(where()).toBe('/admin/communications');
});

it('Map waits for the gate a visitor may use, then opens directions to it', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  let answer;
  answers['/admin/schedule?date='] = () => ({ services: [{ ...VISIT, gateGuidance: { entryGate: { lat: 27.41, lng: -82.41 } } }] });
  const real = fetch;
  vi.stubGlobal('fetch', vi.fn((input, init) => (String(input).includes('/admin/schedule?date=') ? new Promise((r) => { answer = () => r(real(input, init)); }) : real(input, init))));
  show(card('visit_assigned'));
  expect(await screen.findByRole('button', { name: 'Map' })).toBeDisabled();
  await act(async () => { answer(); });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Map' })).toBeEnabled());
  await tap('Map');
  expect(open.mock.calls[0][0]).toContain(encodeURIComponent('27.41,-82.41'));
});

it('Map falls back to the address when the schedule cannot be read', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  answers['/admin/schedule?date='] = () => ({ httpStatus: 500, error: 'down' });
  show(card('visit_assigned'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Map' })).toBeEnabled());
  await tap('Map');
  expect(open.mock.calls[0][0]).toContain(encodeURIComponent(VISIT.address));
});

it('Message opens the conversation for that customer and sends nothing', async () => {
  show(card('storm_watch_alert', { job_id: 'v1' }));
  await tap('Message');
  expect(openMessages.mock.calls[0][0]).toMatchObject({ id: 'c1', phone: '+15555550100' });
  expect(sent('POST', '/sms')).toHaveLength(0);
});

it('Call asks first, then rings through the Waves line', async () => {
  show(card('tech_line_sms', TEXT));
  await tap('Call');
  expect(sent('POST', '/tech/line/call')).toHaveLength(0);
  await tap('Call now');
  expect(JSON.parse(sent('POST', '/tech/line/call')[0].body)).toEqual({ scheduledServiceId: 'v1' });
  expect(await screen.findByText(/Ringing your phone/)).toBeInTheDocument();
});

it.each([['storm_watch_alert', 'weather_rain', true], ['follow_through_tracking', 'running_late', false]])('%s: Move opens with %s picked; the schedule refreshes once it moved', async (type, reason, clears) => {
  const onVisitMoved = vi.fn();
  show(card(type, WAITS), { onVisitMoved });
  await tap('Move');
  expect(screen.getByRole('dialog', { name: 'Move visit' })).toHaveTextContent(`v1 Avery Example ${reason}`);
  await tap('Close move');
  expect(onVisitMoved).not.toHaveBeenCalled();
  expect(sent('POST', '/read')).toHaveLength(0);
  await tap('Move');
  await tap('Moved');
  expect(onVisitMoved).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog', { name: 'Move visit' })).toBeNull();
  expect(sent('POST', '/read')).toHaveLength(clears ? 1 : 0);
});

it('En route goes through the technician route, which moves their other visits in that driveway too', async () => {
  const onVisitMoved = vi.fn();
  show(card('follow_through_tracking', WAITS), { onVisitMoved });
  await tap('En route');
  await waitFor(() => expect(sent('POST', '/tech/services/v1/en-route')).toHaveLength(1));
  await waitFor(() => expect(onVisitMoved).toHaveBeenCalledTimes(1));
});

it('En route asks first while another stop is still on site, and Cancel sends nothing', async () => {
  answers['/admin/schedule?date='] = () => ({ services: [{ ...VISIT, technicianId: 't1' }, { ...VISIT, id: 'v0', technicianId: 't1', customerId: 'c0', customerName: 'Riley Example', address: '9 Other Rd', status: 'on_site' }] });
  show(card('follow_through_tracking', WAITS));
  await tap('En route');
  expect(await screen.findByText(/Leave Riley Example\?/)).toBeInTheDocument();
  await tap('Cancel');
  expect(sent('POST', '/en-route')).toHaveLength(0);
});

it('En route on a visit that changed says so and sends nothing', async () => {
  answers['/admin/schedule?date='] = () => ({ services: [{ ...VISIT, status: 'on_site' }] });
  show(card('follow_through_tracking', WAITS));
  await tap('En route');
  expect(await screen.findByRole('alert')).toHaveTextContent('This visit changed.');
  expect(sent('POST', '/en-route')).toHaveLength(0);
});

it('Photos shows them on the card', async () => {
  answers['/visit-prep-photos'] = () => ({ photos: [{ id: 'p1', url: 'https://example.test/one.jpg' }, { id: 'p2', url: 'https://example.test/two.jpg' }] });
  show(card('customer_visit_photos', { scheduled_date: TODAY }));
  await tap('Photos');
  expect(await screen.findAllByRole('img')).toHaveLength(2);
  expect(sent('GET', '/admin/schedule/v1/visit-prep-photos')).toHaveLength(1);
  await tap('Hide');
  expect(screen.queryAllByRole('img')).toHaveLength(0);
});

it.each([
  ['tech_clock_notice', { kind: 'not_clocked_in' }, false, 'Clock in', '/clock-in'],
  ['tech_clock_out_reminder', {}, true, 'Clock out', '/clock-out'],
])('%s: %s %s punches the clock and the alert goes', async (type, payload, clockedIn, name, path) => {
  answers['/timetracking/status'] = () => ({ clockedIn });
  show(card(type, payload, null));
  await tap(name);
  await waitFor(() => expect(sent('POST', `/timetracking${path}`)).toHaveLength(1));
  await waitFor(() => expect(sent('POST', '/dismiss')).toHaveLength(1));
  expect(screen.queryByRole('button', { name })).toBeNull();
});

it.each([
  ['the truck starts the shift', 'tech_clock_notice', { kind: 'truck_start' }, 1],
  ['the shift closes by itself', 'tech_auto_clock_out', { work_date: TODAY }, 1],
  ['nothing about the clock changed', 'tech_clock_notice', { kind: 'not_clocked_in' }, 0],
])('an open time clock reads again when %s', async (_name, type, payload, times) => {
  const changed = vi.fn();
  window.addEventListener('waves:time-clock-changed', changed);
  show(card(type, payload, null));
  await screen.findByTestId('tech-open-visits');
  window.removeEventListener('waves:time-clock-changed', changed);
  expect(changed).toHaveBeenCalledTimes(times);
});

it('a punch that fails keeps the alert and says why', async () => {
  answers['/clock-in'] = () => ({ httpStatus: 409, error: 'Already clocked in' });
  show(card('tech_clock_notice', { kind: 'not_clocked_in' }, null));
  await tap('Clock in');
  expect(await screen.findByRole('alert')).toHaveTextContent('Already clocked in');
  expect(sent('POST', '/dismiss')).toHaveLength(0);
});

it('no punch button once the clock already agrees; the time clock opens when it cannot be read', async () => {
  answers['/timetracking/status'] = () => ({ clockedIn: true });
  show(card('tech_clock_notice', { kind: 'not_clocked_in' }, null));
  await waitFor(() => expect(sent('GET', '/status')).toHaveLength(1));
  expect(await buttons('tech-open-visits')).toEqual([]);
  cleanup();
  answers['/timetracking/status'] = () => ({ httpStatus: 500 });
  show(card('tech_clock_notice', { kind: 'not_clocked_in' }, null));
  expect(await screen.findByRole('button', { name: 'Clock' })).toBeInTheDocument();
});

it('the 7 PM alert lists each visit with its own Finish, and only counts what Unfinished visits already shows', async () => {
  const visits = [VISIT, { ...VISIT, id: 'v2', customerName: 'Jordan Example' }, { ...VISIT, id: 'v3', status: 'completed', customerName: 'Done Example' },
    { ...VISIT, id: 'v4', date: '2026-12-01', status: 'on_site', customerName: 'Below Example' }, { ...VISIT, id: 'v5', date: '2026-12-01', customerName: 'Again Example' }];
  show(card('tech_open_visit_nudge', { headline: '2 visits from today are still open', visit_ids: ['v1', 'v2', 'v3'], carryover_ids: ['v4', 'v5'] }, visits));
  const notice = await screen.findByTestId('tech-open-visits');
  expect(within(notice).getAllByRole('button', { name: 'Finish' })).toHaveLength(3);
  expect(notice).toHaveTextContent('Again ExampleTue, Dec 1');
  expect(notice).not.toHaveTextContent(/Below|Done/);
  expect(notice).toHaveTextContent('1 from earlier days, listed on this page.');
  fireEvent.click(within(notice).getAllByRole('button', { name: 'Finish' })[1]);
  expect(where()).toBe(url('&completeService=v2&completeSheet=1'));
});

it("the evening alert says when the truck was there, and Finish fills in the minutes", async () => {
  const visits = ['v1', 'v2', 'v3', 'v4'].map((id) => ({ ...VISIT, id }));
  const there = { from: '2026-12-22T22:51:00Z', to: '2026-12-22T23:16:00Z', minutes: 25 };
  show(card('tech_open_visit_nudge', { visit_ids: visits.map((v) => v.id), truck: { v1: there, v2: { ...there, shared: true }, v3: { seen: false } } }, visits));
  const notice = await screen.findByTestId('tech-open-visits');
  expect(within(notice).getAllByText('Truck there 25 min, from 5:51 PM')).toHaveLength(2);
  expect(within(notice).getAllByText('Truck not seen at this address')).toHaveLength(1);
  const finish = (i) => { fireEvent.click(within(notice).getAllByRole('button', { name: 'Finish' })[i]); return where(); };
  expect(finish(0)).toBe(url('&completeService=v1&completeSheet=1&onSiteMinutes=25'));
  // Shared with another visit, or unknown: the technician fills it in.
  expect(finish(1)).toBe(url('&completeService=v2&completeSheet=1'));
  expect(finish(2)).toBe(url('&completeService=v4&completeSheet=1'));
  // The truck never got there: Open, where the visit can be moved too.
  // It must not look like Finish in a list of them.
  const open = within(notice).getByRole('button', { name: 'Open' });
  expect(open.className).not.toBe(within(notice).getAllByRole('button', { name: 'Finish' })[0].className);
  fireEvent.click(open);
  expect(where()).toBe(url('&appointment=v3'));
});

it('the evening alert also clocks out while the shift runs, and stays for the visits', async () => {
  answers['/timetracking/status'] = () => ({ clockedIn: true });
  show(card('tech_open_visit_nudge', { headline: '1 visit from today still open', visit_ids: ['v1'], clock_out: true }, [VISIT]));
  expect(await screen.findByText('You are still clocked in.')).toBeInTheDocument();
  await tap('Clock out');
  await waitFor(() => expect(sent('POST', '/timetracking/clock-out')).toHaveLength(1));
  expect(screen.getByRole('button', { name: 'Finish' })).toBeInTheDocument();
  cleanup();
  answers['/timetracking/status'] = () => ({ clockedIn: false });
  show(card('tech_open_visit_nudge', { headline: '1 visit from today still open', visit_ids: ['v1'], clock_out: true }, [VISIT]));
  await screen.findByRole('button', { name: 'Finish' });
  expect(screen.queryByText('You are still clocked in.')).toBeNull();
});

it('the truck left an open stop: Close out opens that closeout with its minutes', async () => {
  show({ ...card('truck_left_stop', { visit_id: 'v1', minutes: 34 }, [{ ...VISIT, status: 'on_site' }]), message: 'Finish Avery E.?' });
  expect(await screen.findByTestId('truck-left-stop')).toHaveTextContent('Finish Avery E.?On site 34 min');
  expect(await buttons('truck-left-stop')).toEqual(['Close out', "I'm coming back"]);
  await tap('Close out');
  expect(where()).toBe(url('&completeService=v1&completeSheet=1&onSiteMinutes=34'));
});

it("I'm coming back puts the question away and changes nothing on the visit", async () => {
  show(card('truck_left_stop', { visit_id: 'v1', minutes: 34 }));
  await tap("I'm coming back");
  await waitFor(() => expect(screen.queryByTestId('truck-left-stop')).toBeNull());
  expect(calls.filter((c) => c.method !== 'GET').map((c) => c.url)).toEqual([expect.stringContaining('/tech/notifications/n-truck_left_stop/dismiss')]);
});

it('a poll that finds the visit reassigned takes its buttons away', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  show(card('visit_assigned'));
  expect(await screen.findByRole('button', { name: 'Open' })).toBeInTheDocument();
  answers['/tech/notifications'] = () => ({ notifications: [card('visit_assigned', {}, null)] });
  await act(async () => { vi.advanceTimersByTime(10_000); });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Open' })).toBeNull());
  expect(screen.getByTestId('visit-notice')).toBeInTheDocument();
  vi.useRealTimers();
});
