// @vitest-environment jsdom
// The Follow-ups tab of Schedule: every list open, one card each, and how many there are (owner 2026-12-26).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import FollowUpsPage from './FollowUpsPage';
import useFollowUps from './followUps/useFollowUps';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
// The visit's own fields, read before the move opens.
vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn(async () => ({ ok: true, json: async () => ({ office: { customerAskedTime: null } }) })) }));
vi.mock('./SchedulePage', () => ({
  RescheduleModal: ({ service, onRescheduled }) => (
    <div role="dialog" aria-label="Move">
      <span>{service.customerName} {service.scheduledDate} {service.windowStart}</span>
      <span data-testid="moving">{JSON.stringify([service.windowStart, service.windowEnd, service.estimatedDuration, service.technicianId, service.customerId])}</span>
      <button type="button" onClick={onRescheduled}>Moved</button>
    </div>
  ),
}));

// The closeouts this phone holds.
const phone = vi.hoisted(() => ({ attempts: new Map(), checkPending: false }));
vi.mock('../../hooks/useSavedFastCompletions', async (original) => ({ ...(await original()), default: () => phone }));

const VISITS = '/admin/command-center/stale-visits';
const MONEY = '/admin/schedule/forgotten-money';
const HELD = '/admin/schedule/on-hold';
const ALERTS = '/admin/dispatch/alerts';
const OWN = '/tech/follow-ups';

const late = (id, name, day, over = {}) => ({
  id: `${id}_stale_visit`, sourceRecordId: id, href: `/admin/dispatch?tab=schedule&date=${day}&appointment=${id}`,
  customer: { id: `c-${id}`, name }, employee: { id: 't1', name: 'Tech One', role: 'technician' },
  metadata: { serviceType: 'Quarterly Pest Control', status: 'confirmed', scheduledDate: day, invoiceStatus: 'none' }, ...over,
});
const started = (id, name, day) => ({
  id, customerName: name, serviceType: 'Rodent Trapping', scheduledDate: day, estimatedPrice: 117, invoiceStatus: null,
  link: `/admin/dispatch?tab=schedule&date=${day}&appointment=${id}`,
});
const heldVisit = (id, name, day, over = {}) => ({
  id, customerId: `c-${id}`, customerName: name, serviceType: 'Monthly Lawn Care', scheduledDate: day, windowStart: '09:00', windowEnd: '11:00',
  technicianId: 't1', estimatedDuration: 45, heldAt: '2026-12-23T15:00:00Z', holdNote: null, daysOnHold: 2, cancelRisk: false, ...over,
});

// An open alert as the list answers it: a column date is a time stamp there, and a time has its seconds.
const alert = (id, type, name, day, over = {}, payload = {}) => {
  const [first, last] = name.split(' ');
  return {
    id, type, severity: 'info', tech_id: 't1', job_id: `v-${id}`, tech_name: 'Tech One', customer_first_name: first, customer_last_name: last,
    customer_id: `c-${id}`, job_status: 'completed', service_type: 'Cockroach Treatment', scheduled_date: `${day}T00:00:00.000Z`,
    window_start: '09:00:00', window_end: '10:30:00', created_at: `${day}T22:00:00Z`, resolved_at: null, payload, ...over,
  };
};
const flagged = (id, name, day, over = {}, payload = {}) => alert(id, 'visit_not_closed_out', name, day,
  { job_status: 'confirmed', service_type: 'Quarterly Pest Control', severity: 'warn', ...over },
  { source: 'missed_appointment_check', log_id: `log-${id}`, scheduled_date: day, miss_confirmed: false, ...payload });
const followUp = (id, name, day, due, over = {}, payload = {}) => alert(id, 'follow_up_needed', name, day, { followup_due: due, followup_settled: null, ...over }, payload);

const nothing = () => ({
  [VISITS]: { visits: [], reviewWindowDays: 7, unbilledCompleted: [], ambiguousCharges: [] },
  [MONEY]: { summary: {}, stuckOnSite: [], droppedBookings: [], forgottenQuotes: [] },
  [HELD]: { enabled: true, visits: [] },
  [ALERTS]: { alerts: [], total: 0 },
});
let answers;
let write;

function Where() {
  const { pathname, search, hash } = useLocation();
  return <output data-testid="where">{pathname + search + hash}</output>;
}

function Tab({ own = false }) {
  const followUps = useFollowUps({ enabled: !own, own, operatorId: 't1', open: true });
  return <><output data-testid="count">{followUps.settled ? followUps.count : 'reading'}</output><FollowUpsPage followUps={followUps} /></>;
}
const open = (own) => render(<MemoryRouter initialEntries={['/admin/dispatch?tab=follow-ups']}><Tab own={own} /><Where /></MemoryRouter>);
const unsent = (...rows) => { phone.attempts = new Map(rows.map(([serviceId, storedAt]) => [serviceId, { serviceId, storedAt: Date.parse(storedAt) }])); };
const section = (name) => screen.getByRole('region', { name });
const rowsOf = (name) => within(section(name)).getAllByRole('listitem').map((row) => row.textContent);
const buttonsIn = (name) => within(section(name)).queryAllByRole('button').map((button) => button.getAttribute('aria-label'));
const linkTo = (name) => {
  const url = new URL(screen.getByRole('link', { name }).getAttribute('href'), 'https://staff.example');
  return [url.pathname, Object.fromEntries(url.searchParams)];
};
const asked = (path) => adminFetch.mock.calls.filter(([url]) => url.split('?')[0] === path).length;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-25T15:00:00Z'), toFake: ['Date'] });
  answers = nothing();
  phone.attempts = new Map();
  write = vi.fn(async () => ({ success: true }));
  adminFetch.mockReset().mockImplementation(async (url, options) => {
    if (options?.method) return write(`${options.method} ${url}`, JSON.parse(options.body || '{}'));
    const [path] = url.split('?');
    const answer = typeof answers[path] === 'function' ? answers[path](url) : answers[path];
    if (answer instanceof Error) throw answer;
    return structuredClone(answer);
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('Follow-ups', () => {
  it('gives a technician their own visits in one read, to close or to book as offered, and nothing of the office', async () => {
    const visit = (id, name, day, arrived) => ({ sourceRecordId: id, href: `/admin/dispatch?tab=schedule&date=${day}&appointment=${id}`, customer: { id: `c-${id}`, name }, metadata: { serviceType: 'Rodent Trapping', scheduledDate: day, status: arrived ? 'on_site' : 'confirmed', arrived } });
    const offer = { source: 'typed_completion', followupPolicy: 'required', suggestedFollowupDate: '2026-12-30' };
    const mine = (row) => ({ ...row, tech_name: undefined, tech_id: undefined });
    answers[OWN] = {
      reviewWindowDays: 7, visits: [visit('v1', 'Sam Sample', '2026-12-22', true), visit('v2', 'Pat Sample', '2026-12-23', false)],
      held: [{ id: 'h1', customerName: 'Held Sample', serviceType: 'Monthly Lawn Care', scheduledDate: '2026-12-31', holdNote: 'Back in January', daysOnHold: 2 }],
      alerts: [
        mine(followUp('f1', 'Book Sample', '2026-12-20', '2026-12-30', {}, offer)),
        mine(followUp('f2', 'Late Sample', '2026-12-01', '2026-12-15', { closed_to_tech: true }, offer)),
      ],
    };
    write.mockResolvedValue({ appointment: { id: 'new-1', scheduledDate: '2026-12-30' } });
    phone.attempts = new Map();
    open(true);
    await screen.findByText('Sam Sample');
    expect(screen.getAllByRole('region').map((part) => part.getAttribute('aria-label'))).toEqual(['Not closed out', 'No arrival on record', 'Follow-ups to book', 'On hold']);
    expect(screen.getByTestId('count')).toHaveTextContent('5');
    expect([VISITS, MONEY, HELD, ALERTS].map(asked)).toEqual([0, 0, 0, 0]);
    expect(screen.queryByRole('button', { name: /^(Move|Done|Missed)/ })).toBeNull();
    expect(buttonsIn('On hold')).toEqual(['Release Held Sample']);
    expect(linkTo('Close Pat Sample')[1]).toEqual({ tab: 'schedule', completeService: 'v2', date: '2026-12-23', completeSheet: '1' });
    expect(rowsOf('On hold')[0]).toContain('Back in January');
    // A visit past the days a technician can open it only says it is due; the office books it.
    expect(screen.queryByRole('link', { name: /Late Sample/ })).toBeNull();
    expect(buttonsIn('Follow-ups to book')).toEqual(['Book Book Sample']);
    fireEvent.click(screen.getByRole('button', { name: 'Book Book Sample' }));
    await waitFor(() => expect(write).toHaveBeenCalledWith('POST /admin/dispatch/v-f1/schedule-followup', { date: '2026-12-30' }));
  });

  it('opens a technician\'s unsent closeout as they saved it, also for a visit no list knows', async () => {
    answers[OWN] = { visits: [{ sourceRecordId: 'v1', customer: { id: 'c1', name: 'Sam Sample' }, metadata: { serviceType: 'Rodent Trapping', scheduledDate: '2026-12-22', status: 'on_site', arrived: true } }], held: [], alerts: [] };
    unsent(['v1', '2026-12-22T18:00:00Z'], ['v9', '2026-12-25T14:00:00Z']);
    open(true);
    await screen.findByText('Sam Sample');
    expect(linkTo('Open Sam Sample')[1]).toEqual({ tab: 'schedule', date: '2026-12-25', savedCloseout: 'v1' });
    expect(screen.getAllByRole('link', { name: /^Open / })).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /^Close / })).toBeNull();
  });

  it('says when a technician\'s list did not load, and asks again', async () => {
    answers[OWN] = new Error('down');
    open(true);
    expect(await screen.findByText('Follow-ups did not load.')).toBeVisible();
    answers[OWN] = { visits: [], held: [], alerts: [] };
    fireEvent.click(screen.getByRole('button', { name: /again|retry/i }));
    expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
  });

  it('lists a visit with no arrival on its own, to move or close, whatever its age', async () => {
    const visit = (id, name, day, status, arrived) => late(id, name, day, { metadata: { serviceType: 'Rodent Trapping', status, scheduledDate: day, invoiceStatus: 'none', arrived, windowStart: '09:00:00', windowEnd: '10:30:00', estimatedDuration: 90 } });
    answers[VISITS].visits = [
      visit('v1', 'Sam Sample', '2026-12-22', 'on_site', true), visit('v2', 'Pat Sample', '2026-12-23', 'confirmed', false), visit('v3', 'Old Sample', '2026-11-02', 'en_route', false),
    ];
    open();
    await screen.findByText('Sam Sample');
    expect(screen.getAllByRole('region').map((part) => part.getAttribute('aria-label'))).toEqual(['Not closed out', 'No arrival on record']);
    expect(rowsOf('Not closed out')).toHaveLength(1);
    expect(rowsOf('No arrival on record').map((row) => [row.slice(0, 10), row.slice(-9)])).toEqual([['Pat Sample', 'MoveClose'], ['Old Sample', 'MoveClose']]);
    // A 90-minute visit is moved as one.
    fireEvent.click(within(section('No arrival on record')).getAllByRole('button', { name: /^Move/ })[0]);
    expect(JSON.parse((await screen.findByTestId('moving')).textContent)).toEqual(['09:00:00', '10:30:00', 90, 't1', 'c-v2']);
  });

  it('shows every list open, in one order, each row with its facts once', async () => {
    answers[VISITS] = {
      reviewWindowDays: 7,
      visits: [
        late('v1', 'Sam Sample', '2026-12-22', { metadata: { serviceType: 'Rodent Trapping', status: 'on_site', scheduledDate: '2026-12-22', invoiceStatus: 'draft' } }),
        late('v2', 'Pat Sample', '2026-12-24', { employee: null }),
        late('v3', 'Old Sample', '2026-11-02'),
      ],
      unbilledCompleted: [{ id: 'b1', customerName: 'Bill Sample', serviceType: 'Cockroach Treatment', scheduledDate: '2026-12-16', estimatedPrice: 149, href: '/admin/dispatch?tab=schedule&date=2026-12-16&appointment=b1' }],
      ambiguousCharges: [{ id: 'a1', invoiceNumber: 'WPC-900', customerName: 'Card Sample', amount: 129, href: '/admin/invoices?invoice=inv-9' }],
    };
    answers[MONEY] = {
      stuckOnSite: [started('v1', 'Sam Sample', '2026-12-22')],
      droppedBookings: [{ callLogId: 'k1', callerName: 'Call Sample', serviceName: 'General Pest', callAt: '2026-12-23T15:00:00Z', confirmedStartAt: '2026-12-26T15:00:00Z', link: '/admin/communications#tab=calls&call=k1' }],
      forgottenQuotes: [
        { callLogId: 'k2', callerName: 'Quote Sample', serviceName: 'Termite Inspection', callAt: '2026-12-21T15:00:00Z', hasDraftEstimate: true, link: '/admin/communications#tab=calls&call=k2' },
        { callLogId: 'k3', callerName: 'New Sample', serviceName: 'Lawn Care', callAt: '2026-12-24T15:00:00Z', hasDraftEstimate: false, link: '/admin/communications#tab=calls&call=k3' },
      ],
    };
    answers[HELD].visits = [heldVisit('h1', 'Hold Sample', '2026-12-29', { holdNote: 'Away until January', cancelRisk: true })];
    open();
    await screen.findByText('Sam Sample');
    expect(screen.getAllByRole('region').map((part) => part.getAttribute('aria-label')))
      .toEqual(['Not closed out', 'On hold', 'Missed bookings', 'Quotes to send', 'To bill', 'Stuck charges', 'Older, not closed out']);
    // The newest day first, and a visit both lists know is one row.
    expect(rowsOf('Not closed out')).toEqual([
      'Pat SampleQuarterly Pest ControlYesterdayClose',
      'Sam SampleRodent TrappingDec 22, Tech One, arrived, $117.00, invoice draftClose',
    ]);
    expect(rowsOf('On hold')).toEqual(['Hold SampleMonthly Lawn CareHeld 2 days, was Dec 29Away until JanuaryLikely to cancelMoveRelease']);
    expect(rowsOf('Missed bookings')).toEqual(['Call SampleGeneral PestTomorrow, 10:00 AM']);
    expect(rowsOf('Quotes to send')).toEqual(['Quote SampleTermite InspectionPromised Dec 21, has a draft', 'New SampleLawn CarePromised yesterday']);
    expect(rowsOf('To bill')).toEqual(['Bill SampleCockroach TreatmentDec 16$149.00', 'Billing recovery']);
    expect(rowsOf('Stuck charges')).toEqual(['Check Stripe before charging again. Nothing is retried on its own.', 'Card SampleWPC-900$129.00']);
    expect(rowsOf('Older, not closed out')).toEqual(['Old SampleQuarterly Pest ControlNov 2, Tech OneClose']);
    // One for every visit, booking, quote and charge on the page.
    expect(screen.getByTestId('count')).toHaveTextContent(/^9$/);
    // Nothing on the page waits behind a button.
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Move', 'Release']);
  });

  it('opens the visit from its name and the finish form from Close, inside the app', async () => {
    answers[VISITS].visits = [late('v1', 'Sam Sample', '2026-12-22')];
    open();
    fireEvent.click(await screen.findByRole('link', { name: /^Sam Sample/ }));
    expect(screen.getByTestId('where').textContent).toBe('/admin/dispatch?tab=schedule&date=2026-12-22&appointment=v1');
    fireEvent.click(screen.getByRole('link', { name: 'Close Sam Sample' }));
    expect(screen.getByTestId('where').textContent).toBe('/admin/dispatch?tab=schedule&date=2026-12-22&completeService=v1&completeSheet=1');
  });

  it('puts a closeout this phone could not send first, once, with Open and no Missed', async () => {
    answers[VISITS].visits = [late('v1', 'Sam Sample', '2026-12-24'), late('v2', 'Old Sample', '2026-11-02')];
    answers[ALERTS].alerts = [flagged('a1', 'Sam Sample', '2026-12-24', { job_id: 'v1' }), flagged('a2', 'Pat Sample', '2026-12-24', { job_id: 'v3' })];
    answers['/admin/schedule/list'] = { services: [{ id: 'v4', customerName: 'Lee Sample', serviceType: 'Lawn Care', scheduledDate: '2026-12-25', technicianName: 'Tech One', status: 'on_site' }] };
    unsent(['v2', '2026-12-23T15:00:00Z'], ['v1', '2026-12-24T15:00:00Z'], ['v4', '2026-12-25T14:00:00Z']);
    open();
    await screen.findByText('Lee Sample');
    await waitFor(() => expect(rowsOf('Not closed out')).toEqual([
      'Lee SampleLawn CareToday, Tech One, arrivedNot sentOpen',
      'Sam SampleQuarterly Pest ControlYesterday, Tech OneNot sentOpen',
      'Old SampleQuarterly Pest ControlNov 2, Tech OneNot sentOpen',
      'Pat SampleQuarterly Pest ControlYesterday, Tech OneCloseMissed',
    ]));
    expect(screen.queryByRole('region', { name: 'Older, not closed out' })).toBeNull();
    expect(screen.getByTestId('count')).toHaveTextContent(/^4$/);
    expect(linkTo('Open Sam Sample')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-25', savedCloseout: 'v1' }]);
  });

  it('still lists and opens an unsent closeout with no signal', async () => {
    for (const path of [VISITS, MONEY, HELD, ALERTS, '/admin/schedule/list']) answers[path] = new TypeError('Failed to fetch');
    unsent(['v1', '2026-12-24T15:00:00Z']);
    open();
    await screen.findByText('Closeout');
    expect(rowsOf('Not closed out')).toEqual(['CloseoutDec 24, 10:00 AMNot sentOpen']);
    expect(linkTo('Open Closeout')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-25', savedCloseout: 'v1' }]);
  });

  it('keeps a started visit that only the money list knows', async () => {
    answers[MONEY].stuckOnSite = [started('v9', 'Gate Sample', '2026-12-20')];
    open();
    await screen.findByText('Gate Sample');
    expect(rowsOf('Not closed out')).toEqual(['Gate SampleRodent TrappingDec 20, arrived, $117.00Close']);
  });

  it('releases a visit whose day is still ahead; one whose day is over can only move', async () => {
    answers[HELD].visits = [heldVisit('h1', 'Ahead Sample', '2026-12-25'), heldVisit('h2', 'Past Sample', '2026-12-24')];
    open();
    await screen.findByText('Ahead Sample');
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Move Ahead Sample', 'Release Ahead Sample', 'Move Past Sample']);
    answers[HELD].visits = [heldVisit('h2', 'Past Sample', '2026-12-24')];
    fireEvent.click(screen.getByRole('button', { name: 'Release Ahead Sample' }));
    await waitFor(() => expect(screen.queryByText('Ahead Sample')).toBeNull());
    expect(write.mock.calls).toEqual([['POST /admin/schedule/h1/hold/release', {}]]);
    expect(screen.getByText('Past Sample')).toBeVisible();
  });

  it.each([
    ['why the server refused', Object.assign(new Error('That time was booked.'), { status: 409 }), 'That time was booked.'],
    ['a lost connection in plain words', new TypeError('Failed to fetch'), 'Check your connection and try again.'],
  ])('says %s in the row that was tapped', async (_what, error, words) => {
    answers[HELD].visits = [heldVisit('h1', 'Ahead Sample', '2026-12-29'), heldVisit('h2', 'Other Sample', '2026-12-30')];
    write.mockRejectedValue(error);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Release Ahead Sample' }));
    const said = await screen.findByRole('alert');
    expect(said.textContent).toBe(words);
    expect(said.closest('li').textContent).toContain('Ahead Sample');
    expect(screen.getByRole('button', { name: 'Release Ahead Sample' })).toBeEnabled();
  });

  it('moves a held visit in the usual pop-up and reads the lists again', async () => {
    answers[HELD].visits = [heldVisit('h1', 'Hold Sample', '2026-12-29')];
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Move Hold Sample' }));
    expect(await screen.findByText('Hold Sample 2026-12-29 09:00')).toBeVisible();
    answers[HELD].visits = [];
    fireEvent.click(screen.getByRole('button', { name: 'Moved' }));
    expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says there is nothing only when every list answered', async () => {
    answers[HELD] = Object.assign(new Error('Holds are off'), { status: 404, details: { enabled: false } });
    open();
    expect(screen.getByText('Loading')).toBeVisible();
    expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    answers[MONEY] = new Error('down');
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Missed bookings and quotes did not load.Retry');
    expect(screen.queryByText('Nothing to follow up.')).toBeNull();
  });

  it('asks again for the list that failed, and keeps the rows it had when a later read fails', async () => {
    answers[VISITS] = new Error('down');
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Open visits did not load.Retry');
    answers[VISITS] = { ...nothing()[VISITS], visits: [late('v1', 'Sam Sample', '2026-12-22')] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Sam Sample')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect([asked(VISITS), asked(MONEY), asked(HELD)]).toEqual([2, 1, 1]);
    answers[VISITS] = new Error('down');
    fireEvent(window, new Event('focus'));
    expect((await screen.findByRole('alert')).textContent).toBe('Open visits are not up to date.Retry');
    expect(screen.getByText('Sam Sample')).toBeVisible();
  });

  it('says which part of the open visits is missing', async () => {
    answers[VISITS] = { ...nothing()[VISITS], invoiceStatusUnavailable: true, unbilledCompletedError: 'Unbilled completed stops could not be loaded.', ambiguousChargesError: 'Stuck card charges could not be loaded.' };
    open();
    await screen.findAllByRole('alert');
    expect(screen.getAllByRole('alert').map((part) => part.textContent))
      .toEqual(['Invoices did not load.Retry', 'Unbilled completed stops could not be loaded.Retry', 'Stuck card charges could not be loaded.Retry']);
    expect(screen.queryByText('Nothing to follow up.')).toBeNull();
  });

  it('reads every page of a long list, without a button and without a row twice', async () => {
    const all = Array.from({ length: 230 }, (_, i) => late(`v${i}`, `Person ${i}`, '2026-10-01'));
    answers[VISITS] = (url) => {
      const offset = Number(new URLSearchParams(url.split('?')[1]).get('offset'));
      // A row closed meanwhile moves the second page by one, so it starts with a row the first page had.
      // The second page could not read its invoices.
      return {
        reviewWindowDays: 7, visits: all.slice(offset && offset - 1, offset + 200), invoiceStatusUnavailable: offset > 0,
        ...(offset ? {} : { unbilledCompleted: [], ambiguousCharges: [] }),
      };
    };
    open();
    await screen.findByText('Person 229');
    expect(screen.getByRole('alert').textContent).toBe('Invoices did not load.Retry');
    expect(within(section('Older, not closed out')).getAllByRole('listitem')).toHaveLength(230);
    expect(adminFetch.mock.calls.map(([url]) => url).filter((url) => url.startsWith(VISITS))).toEqual([`${VISITS}?limit=200&offset=0`, `${VISITS}?limit=200&offset=200`]);
  });

  describe('a visit the evening check found open', () => {
    it('is the same row as in the other lists, with Missed under Close; today\'s stands there too', async () => {
      answers[VISITS].visits = [late('v-a', 'Sam Sample', '2026-12-22'), late('v-z', 'No Flag', '2026-12-21')];
      answers[ALERTS].alerts = [
        flagged('a', 'Sam Sample', '2026-12-22'),
        flagged('b', 'Kim Sample', '2026-12-25', { job_status: 'on_site', unbilled_arrived_amount: 135 }),
        // Closed a minute ago: nothing is left to do.
        flagged('c', 'Done Sample', '2026-12-24', { job_status: 'completed' }),
      ];
      open();
      await screen.findByText('Kim Sample');
      expect(rowsOf('Not closed out')).toEqual([
        'Kim SampleQuarterly Pest ControlToday, Tech One, arrived, $135.00CloseMissed',
        'Sam SampleQuarterly Pest ControlDec 22, Tech OneCloseMissed',
        'No FlagQuarterly Pest ControlDec 21, Tech OneClose',
      ]);
      expect(linkTo('Close Kim Sample')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-25', completeService: 'v-b', completeSheet: '1' }]);
      // A day that is over opens the same sheet, which has the backdated closeout.
      expect(linkTo('Close Sam Sample')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-22', completeService: 'v-a', completeSheet: '1' }]);
      expect(linkTo(/^Kim Sample/)).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-25', appointment: 'v-b' }]);
    });

    it('Missed says so in the row, which then moves in the usual pop-up; Undo takes it back', async () => {
      answers[ALERTS].alerts = [flagged('a', 'Sam Sample', '2026-12-24')];
      open();
      answers[ALERTS] = { alerts: [flagged('a', 'Sam Sample', '2026-12-24', {}, { miss_confirmed: true })] };
      fireEvent.click(await screen.findByRole('button', { name: 'Missed Sam Sample' }));
      expect(await screen.findByRole('button', { name: 'Undo Sam Sample' })).toBeVisible();
      expect(rowsOf('Not closed out')).toEqual(['Sam SampleQuarterly Pest ControlYesterday, Tech OneMissedMoveUndo']);
      fireEvent.click(screen.getByRole('button', { name: 'Move Sam Sample' }));
      expect(await screen.findByText('Sam Sample 2026-12-24 09:00:00')).toBeVisible();
      answers[ALERTS] = { alerts: [] };
      fireEvent.click(screen.getByRole('button', { name: 'Undo Sam Sample' }));
      expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
      expect(write.mock.calls.map(([call]) => call)).toEqual(['POST /admin/dispatch/not-closed-out/log-a/confirm-miss', 'POST /admin/dispatch/not-closed-out/log-a/dismiss']);
    });

    it('a no-show is booked again, and Done closes it', async () => {
      answers[ALERTS].alerts = [flagged('a', 'Sam Sample', '2026-12-23', { job_status: 'no_show' }, { miss_confirmed: true }), flagged('b', 'Pat Sample', '2026-12-22', { job_status: 'no_show' })];
      open();
      await screen.findByText('Sam Sample');
      expect(rowsOf('Not closed out')).toEqual([
        'Sam SampleQuarterly Pest ControlDec 23, Tech OneNo-showBookDone',
        // Nobody has said yet whether it was missed.
        'Pat SampleQuarterly Pest ControlDec 22, Tech OneNo-showBookMissedDone',
      ]);
      expect(linkTo('Book Sam Sample')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-25', book: '1', customer: 'c-a', chooseTime: '1', techId: 't1' }]);
      fireEvent.click(screen.getByRole('button', { name: 'Done Sam Sample' }));
      fireEvent.click(screen.getByRole('button', { name: 'Done Pat Sample' }));
      await waitFor(() => expect(write.mock.calls).toEqual([
        ['POST /admin/dispatch/not-closed-out/log-a/done', {}],
        // Done with one that was not missed: the server records just that.
        ['POST /admin/dispatch/not-closed-out/log-b/dismiss', {}],
      ]));
    });

    it('goes when someone else settled it first', async () => {
      answers[ALERTS].alerts = [flagged('a', 'Sam Sample', '2026-12-24')];
      write.mockRejectedValue(Object.assign(new Error('This visit was already settled.'), { status: 404 }));
      open();
      answers[ALERTS] = { alerts: [] };
      fireEvent.click(await screen.findByRole('button', { name: 'Missed Sam Sample' }));
      expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('Follow-ups to book', () => {
    const program = { source: 'typed_completion', followupPolicy: 'alert', followupDays: 14 };
    const later = followUp('p', 'Pat Sample', '2026-12-16', '2026-12-30', {}, { ...program, suggestedFollowupDate: '2026-12-30' });

    it('lists the ones nobody booked yet, the soonest first, with what the technician wrote', async () => {
      answers[ALERTS].alerts = [
        later,
        followUp('s', 'Sam Sample', '2026-12-10', '2026-12-24', {}, { note: 'Check the attic traps' }),
        followUp('b', 'Booked Sample', '2026-12-10', '2026-12-24', { followup_settled: 'booked' }),
        alert('i', 'visit_incomplete', 'Kim Sample', '2026-12-23', { followup_settled: null }, { incompleteReason: 'Gate locked', note: 'Back yard not treated' }),
        alert('u', 'visit_incomplete', 'Returned Sample', '2026-12-23', { followup_settled: 'booked' }, { incompleteReason: 'Gate locked' }),
        // The server could not read when it is due.
        followUp('n', 'New Sample', '2026-12-24', undefined, { tech_name: null }),
        alert('c', 'customer_concern', 'Other Sample', '2026-12-23'),
      ];
      open();
      await screen.findByText('Pat Sample');
      expect(rowsOf('Follow-ups to book')).toEqual([
        'Kim SampleCockroach TreatmentNot finished Dec 23, Tech OneGate lockedBack yard not treatedBookDone',
        'Sam SampleCockroach TreatmentDue yesterday, Tech OneCheck the attic trapsBookDone',
        'New SampleCockroach TreatmentVisit was yesterdayBookDone',
        'Pat SampleCockroach TreatmentDue Dec 30, Tech OneBookDone',
      ]);
      expect(linkTo(/^Pat Sample/)).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-16', appointment: 'v-p' }]);
    });

    it('books the one the closeout offered in one tap, and shows the visit', async () => {
      answers[ALERTS].alerts = [later];
      write.mockResolvedValue({ success: true, alreadyScheduled: false, appointment: { id: 'new-1', scheduledDate: '2026-12-30', status: 'pending' } });
      open();
      fireEvent.click(await screen.findByRole('button', { name: 'Book Pat Sample' }));
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/admin/dispatch?tab=schedule&date=2026-12-30&appointment=new-1'));
      expect(write.mock.calls).toEqual([['POST /admin/dispatch/v-p/schedule-followup', { date: '2026-12-30' }]]);
    });

    it.each([
      ['a refusal', Object.assign(new Error('Book this follow-up with a valid window.'), { status: 409, code: 'followup_window_invalid' }), true],
      ['money on its way', Object.assign(new Error('Wait for settlement.'), { status: 409, code: 'followup_prior_invoice_pending_settlement' }), false],
      ['a lost connection', new TypeError('Failed to fetch'), false],
    ])('says why after %s; only a refusal leaves the usual form', async (_what, error, form) => {
      answers[ALERTS].alerts = [later];
      write.mockRejectedValue(error);
      open();
      fireEvent.click(await screen.findByRole('button', { name: 'Book Pat Sample' }));
      expect((await screen.findByRole('alert')).textContent).toBe(error.status ? error.message : 'Check your connection and try again.');
      await waitFor(() => expect(buttonsIn('Follow-ups to book')).toEqual(form ? ['Done Pat Sample'] : ['Book Pat Sample', 'Done Pat Sample']));
      if (form) expect(linkTo('Book Pat Sample')).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-30', book: '1', customer: 'c-p', chooseTime: '1', techId: 't1' }]);
    });

    it.each([
      ['a day that is over', '2026-12-24', program],
      ['a project', '2026-12-30', { ...program, source: 'project_completion' }],
      ['what a technician asked for', '2026-12-30', { note: 'Look again' }],
    ])('opens the usual form for %s', async (_what, due, payload) => {
      answers[ALERTS].alerts = [followUp('s', 'Sam Sample', '2026-12-10', due, { property_id: 'home' }, { ...payload, ...(payload.followupPolicy && { suggestedFollowupDate: due }) })];
      open();
      await screen.findByText('Sam Sample');
      expect(linkTo('Book Sam Sample')[1]).toMatchObject({ book: '1', customer: 'c-s', propertyId: 'home', date: due < '2026-12-25' ? '2026-12-25' : due });
      expect(buttonsIn('Follow-ups to book')).toEqual(['Done Sam Sample']);
    });

    it('Done takes it off the list', async () => {
      answers[ALERTS].alerts = [later];
      open();
      await screen.findByText('Pat Sample');
      answers[ALERTS] = { alerts: [] };
      fireEvent.click(screen.getByRole('button', { name: 'Done Pat Sample' }));
      expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
      expect(write.mock.calls).toEqual([['PATCH /admin/dispatch/alerts/p/resolve', {}]]);
    });

    it('says when it did not load', async () => {
      answers[ALERTS] = new Error('down');
      open();
      expect((await screen.findByRole('alert')).textContent).toBe('Follow-ups to book and To check did not load.Retry');
      expect(screen.queryByText('Nothing to follow up.')).toBeNull();
    });
  });

  describe('To check', () => {
    const noVisit = { job_id: null, customer_id: null, customer_first_name: null, customer_last_name: null, service_type: null, scheduled_date: null, tech_name: null };
    const check = (type, payload, over = {}) => alert(over.id || 'x', type, 'Sam Sample', '2026-12-24', over, payload);
    const row = async (one) => {
      answers[ALERTS].alerts = [one];
      open();
      return (await within(await screen.findByRole('region', { name: 'To check' })).findByRole('listitem')).textContent;
    };

    it.each([
      ['a concern', check('customer_concern', { status: 'open', visitOutcome: 'customer_concern', customerId: 'c-x', customerName: 'Sam Sample', serviceType: 'Lawn', note: 'Brown patches came back.' }),
        'Sam SampleCustomer concernCockroach TreatmentYesterday, Tech OneBrown patches came back.Done'],
      ['a yearly limit that names its product', check('application_limit', { limit_type: 'annual_max_rate', active_ingredient: 'Sample', product_name: 'Sample 65 WG', current: 104, max: 100, message: 'Sample 65 WG: 104% of the yearly label cap.' }, { severity: 'critical' }),
        'Sam SampleProduct limitCockroach TreatmentYesterday, Tech OneSample 65 WG: 104% of the yearly label cap.Done'],
      ['a rotation conflict that does not', check('moa_violation', { moa_group: '3A', product_name: 'Sample 65 WG', consecutive: 3, max: 2, message: 'MOA rotation due: 3 consecutive Group 3A.' }),
        'Sam SampleProduct rotation conflictCockroach TreatmentYesterday, Tech OneMOA rotation due: 3 consecutive Group 3A.Sample 65 WGDone'],
      ['a status that did not save', check('track_transition_failed', { action: 'mark_complete', actor_id: 'a', error: 'returned ok=false', occurred_at: '2026-12-24T18:00:00Z' }, { severity: 'critical', tech_name: null }),
        'Sam SampleVisit status did not saveCockroach TreatmentYesterdayIt should say completed.Done'],
      ['a closeout', check('visit_closeout_review', { visitId: 'v', packetId: 'p', payment: 'office_required', reason: 'payer_assigned', payerId: 7, delivery: 'delivery_review', setupFeeParked: [{ amount: 99, seriesId: 's' }] }),
        'Sam SampleCloseout needs reviewCockroach TreatmentYesterday, Tech OneThe payment needs a check.The bill moved to another payer.The summary may not have arrived.Setup fee to bill: $99.00Done'],
      ['a code it has no words for', check('visit_closeout_review', { visitId: 'v', packetId: 'p', serviceId: 's', code: 'some_new_code' }),
        'Sam SampleCloseout needs reviewCockroach TreatmentYesterday, Tech OneCode: Some new codeDone'],
      ['a kind the page does not know', check('brand_new_kind', { source: 'x', somethingOdd: 'half_done', count: 3, recordId: 'r-1', limits: [{ name: 'Nitrogen', totalAmount: 4, rowId: 'x-1' }], zones: ['front', 'back'] }),
        'Sam SampleBrand new kindCockroach TreatmentYesterday, Tech OneSomething odd: Half doneCount: 3Limits: Name Nitrogen, Total amount 4Zones: front; backDone'],
    ])('says what is wrong for %s, without ids or technical text', async (_what, one, words) => {
      expect(await row(one)).toBe(words);
      expect(linkTo(/^Sam Sample/)).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-24', appointment: 'v-x' }]);
    });

    it('shows a limit and a status that did not save in red', async () => {
      await row(check('application_limit', { message: 'Over the limit.' }, { severity: 'critical' }));
      expect(screen.getByText('Product limit')).toHaveClass('text-alert-fg');
    });

    it('opens the customer for a setup fee to bill, with the part that is billed already', async () => {
      const words = await row(check('setup_fee_office_billing', { amount: 59, feeAmount: 99, seriesId: 's', customerId: 'c-x', origin: 'completion', existingSetupCharges: [{ invoiceId: 'inv-4', amount: 40 }] }));
      expect(words).toBe('Sam SampleSetup fee needs billingCockroach TreatmentYesterday, Tech One$59.00DoneSetup fee already billed: $40.00');
      expect(linkTo(/^Sam Sample/)).toEqual(['/admin/customers', { customerId: 'c-x' }]);
      expect(linkTo('Setup fee already billed: $40.00')).toEqual(['/admin/invoices', { invoice: 'inv-4' }]);
    });

    it('is named after its kind when it is about no visit, and opens its invoice', async () => {
      const held = check('collection_hold_invoice_queue_failed', { invoiceId: 'inv-1', customerId: 'c-9', error: 'deadlock detected', action: 'Send it from the invoice page after the hold is released.' }, noVisit);
      expect(await row(held)).toBe('Held invoice not queuedSend it from the invoice page after the hold is released.Done');
      expect(linkTo(/^Held invoice/)).toEqual(['/admin/invoices', { invoice: 'inv-1' }]);
    });

    it('opens the day of a route to review, and says each problem on its own line', async () => {
      const route = check('schedule_route_quality', { date: '2026-12-27', techName: 'Tech One', issues: ['2 visits are double-booked.', '1 visit may start late.'], doubleBookings: 1, departureMinutes: 480 }, noVisit);
      expect(await row(route)).toBe('Route needs reviewDec 27, Tech One2 visits are double-booked.1 visit may start late.Done');
      expect(linkTo(/^Route needs review/)).toEqual(['/admin/dispatch', { tab: 'schedule', date: '2026-12-27' }]);
    });

    it('links each of several invoices', async () => {
      const owed = check('visit_closeout_review', { reason: 'review_enrollment_unrecorded', source: 'statement', invoiceIds: ['inv-1', 'inv-2'], detail: 'These settled invoices owe a review ask.' }, noVisit);
      expect(await row(owed)).toBe('Closeout needs reviewThese settled invoices owe a review ask.DoneInvoice 1Invoice 2');
      expect([linkTo('Invoice 1'), linkTo('Invoice 2')].map(([, query]) => query.invoice)).toEqual(['inv-1', 'inv-2']);
    });

    it('leaves out the two kinds that ring and close by themselves; Done takes a row off', async () => {
      answers[ALERTS].alerts = [check('tech_late', { delay_minutes: 20 }, { id: 'late' }), check('unassigned_overdue', {}, { id: 'free' }), check('customer_concern', {})];
      open();
      await screen.findByText('Customer concern');
      expect(rowsOf('To check')).toHaveLength(1);
      answers[ALERTS] = { alerts: [] };
      fireEvent.click(screen.getByRole('button', { name: 'Done Sam Sample' }));
      expect(await screen.findByText('Nothing to follow up.')).toBeVisible();
      expect(write.mock.calls).toEqual([['PATCH /admin/dispatch/alerts/x/resolve', {}]]);
    });
  });
});
