// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import CallScreenPop from './CallScreenPop';

const socketHandlers = {};
const mockSocket = {
  on: vi.fn((evt, cb) => { socketHandlers[evt] = cb; }),
  off: vi.fn((evt) => { delete socketHandlers[evt]; }),
  disconnect: vi.fn(),
};

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}));

vi.mock('../../lib/adminAuth', () => ({
  getAdminAuthToken: vi.fn(() => 'test-admin-jwt'),
  bindStaffSocketTokenExpiry: vi.fn(() => vi.fn()),
  subscribeAdminTokenRefresh: vi.fn(() => vi.fn()),
}));

const navGuardMock = { allow: true };
// Google's suggestions are not in a test: typing, then the Pick button stands in for tapping one.
vi.mock('../AddressAutocomplete', () => ({
  default: ({ value, onChange, onSelect, id, geocodeOnBlur = true }) => (
    <>
      {/* The real box looks the text up again on blur unless told not to, and that answer has no unit. */}
      <input id={id} value={value} onChange={(e) => onChange(e.target.value)} onBlur={() => geocodeOnBlur && onSelect({ line1: '100 Example Ct', line2: '', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 })} />
      <button type="button" onClick={() => onSelect({ line1: '100 Example Ct', line2: '', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 })}>Pick</button>
      <button type="button" onClick={() => onSelect({ line1: '100 Example Ct', line2: 'Unit 4', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 })}>Pick unit</button>
    </>
  ),
}));

vi.mock('../../lib/navigation-guard', () => ({
  confirmLeaveIfGuarded: vi.fn(() => navGuardMock.allow),
}));

const fieldLockMock = { navigationBusy: false };
vi.mock('../tech/TechNavigationLock', () => ({
  useTechNavigationLock: vi.fn(() => fieldLockMock),
}));

function LocationEcho() {
  const loc = useLocation();
  return <div data-testid="current-url">{loc.pathname}{loc.search}</div>;
}

const EXISTING_DETAIL = {
  call_id: '11111111-1111-4111-8111-111111111111',
  state: 'live',
  started_at: '2035-01-02T15:00:00Z',
  caller_type: 'multi_property',
  caller_name: 'Tom Miller',
  office_line: 'Bradenton',
  customer: { id: 'cust-1', name: 'Tom Miller', address: '1240 Palm Ct, Bradenton, 34211', tier: 'silver', lawn_sqft: 6200 },
  lead: null,
  properties: [
    { id: 'prop-1', label: 'Primary Home', address: '1240 Palm Ct' },
    { id: 'prop-2', label: 'Rental Condo', address: '810 Bayview Dr' },
  ],
  selected_property_id: 'prop-1',
  open_visits: [
    { id: 'visit-1', date: '2035-01-11', window_start: '10:00', window_end: '12:00', service_type: 'Quarterly Pest', status: 'on_site', technician_name: 'Adam' },
  ],
  best_slots: [
    { date: '2035-01-03', window_start: '09:00', window_end: '10:00', detour_minutes: 4, technician_id: 't1', technician_name: 'Adam', is_best: true, soonest_pinned: false },
    { date: '2035-01-04', window_start: '11:00', window_end: '12:00', detour_minutes: 9, technician_id: 't1', technician_name: 'Adam', is_best: false, soonest_pinned: true },
  ],
  open_questions: [
    { kind: 'unanswered_text', label: 'Unanswered text', text: 'Can you spray the pool cage too?' },
    { kind: 'open_commitment', label: 'Open promise we made', text: 'Send 9x Lawn Care quote' },
  ],
  previous_context: {
    recent_calls: [{ id: 'c0', summary: 'Asked about chinch bugs in front yard' }],
    recent_texts: [{ text: 'See you Friday!' }],
    open_estimates: [{ id: 'est-1', status: 'draft', service: 'Lawn Care', price_summary: '$492/yr' }],
    balance_due: 100,
    last_visit: { date: '2034-10-14', service_type: 'Quarterly Pest' },
    property_notes: ['Pets: Two dogs in backyard'],
  },
};

function renderPop({ initialUrl = '/admin/dispatch', isMobile = false } = {}) {
  return render(
    <MemoryRouter initialEntries={[initialUrl]}>
      <CallScreenPop isMobile={isMobile} />
      <LocationEcho />
    </MemoryRouter>,
  );
}

const LEAD_CALL = { call_id: 'lead-1', state: 'live', started_at: '2035-01-02T15:00:00Z', caller_type: 'lead', caller_name: 'Sample Lead', lead: { id: 'l-1', name: 'Sample Lead', address: '200 Example Way, Parrish, 34219' } };

describe('CallScreenPop (admin-only global inbound call screen-pop)', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    navGuardMock.allow = true;
    fieldLockMock.navigationBusy = false;
    sessionStorage.clear();
    localStorage.clear();
    Object.keys(socketHandlers).forEach((k) => delete socketHandlers[k]);
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  it('renders nothing when /active returns disabled or no calls, and cleans up socket on unmount', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, enabled: false, calls: [] }) }));
    const { unmount } = renderPop();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('call-screen-pop-root')).toBeNull();
    unmount();
    expect(mockSocket.off).toHaveBeenCalledWith('dispatch:call_screen_pop', expect.any(Function));
    expect(mockSocket.disconnect).toHaveBeenCalled();
  });

  it('renders Priority 1 (open visits + 5 best slots) ABOVE Priority 2 (open questions + context) and supports property switch + slot booking', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.endsWith('/active')) {
        return { ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) };
      }
      if (url.includes('propertyId=prop-2')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            enabled: true,
            call: {
              ...EXISTING_DETAIL,
              selected_property_id: 'prop-2',
              open_visits: [],
              best_slots: [{ date: '2035-01-06', window_start: '13:00', window_end: '14:00', detour_minutes: 7, technician_id: 't1', technician_name: 'Adam', is_best: true }],
            },
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: true, enabled: true, call: EXISTING_DETAIL }) };
    });
    global.fetch = fetchMock;

    renderPop();

    const p1 = await screen.findByText('Visits', { selector: 'h3' });
    const p2 = screen.getByText('Questions', { selector: 'h3' });
    expect(Boolean(p1.compareDocumentPosition(p2) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    expect(screen.getByText(/On site · Quarterly Pest · Adam/)).toBeInTheDocument();
    expect(screen.getByText(/\+4 min drive/)).toBeInTheDocument();
    expect(screen.getByText(/Can you spray the pool cage too\?/)).toBeInTheDocument();
    expect(screen.getByText(/Balance due: \$100\.00/)).toBeInTheDocument();

    // Switch property -> re-fetches with ?propertyId=prop-2
    fireEvent.click(screen.getByRole('button', { name: 'Rental Condo' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('propertyId=prop-2'), expect.any(Object)));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Visits' })).toBeNull());

    // Click best slot -> navigates to booking modal URL preserving propertyId=prop-2 and techId=t1, and minimizes drawer
    fireEvent.click(screen.getByTestId('screen-pop-slot'));
    expect(screen.getByTestId('current-url').textContent).toBe('/admin/dispatch?tab=schedule&book=1&customer=cust-1&propertyId=prop-2&date=2035-01-06&windowStart=13%3A00&techId=t1');
    expect(screen.queryByTestId('call-screen-pop-drawer')).toBeNull();
  });

  it('names who else is at the home, with the role, and which way it runs', async () => {
    const home_people = [{ name: 'Pat Renter', role: 'Tenant', is_home: true }, { name: 'Grace Owner', role: 'Tenant', is_home: false }];
    global.fetch = vi.fn(async (url) => (url.endsWith('/active')
      ? { ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) }
      : { ok: true, json: async () => ({ ok: true, enabled: true, call: { ...EXISTING_DETAIL, home_people } }) }));
    renderPop();
    expect((await screen.findAllByTestId('screen-pop-home-person')).map((row) => row.textContent)).toEqual(['Tenant: Pat Renter', 'Tenant at the home of Grace Owner']);
  });

  it('clears previous caller details on call switch, blocks navigation when guarded/busy, and invalidates pending fetches on dismiss', async () => {
    let resolveSecond;
    const secondPromise = new Promise((r) => { resolveSecond = r; });
    global.fetch = vi.fn((url) => {
      if (url.endsWith('/active')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) });
      }
      if (url.includes('call-2')) return secondPromise;
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, call: EXISTING_DETAIL }) });
    });

    renderPop();
    await screen.findByText(/On site · Quarterly Pest · Adam/);

    // Unsaved leave guard blocks navigation and keeps drawer open
    navGuardMock.allow = false;
    fireEvent.click(screen.getAllByTestId('screen-pop-slot')[0]);
    expect(screen.getByTestId('current-url').textContent).toBe('/admin/dispatch');
    expect(screen.getByTestId('call-screen-pop-drawer')).toBeInTheDocument();

    // Field busy lock also blocks navigation
    navGuardMock.allow = true;
    fieldLockMock.navigationBusy = true;
    fireEvent.click(screen.getAllByTestId('screen-pop-slot')[0]);
    expect(screen.getByTestId('current-url').textContent).toBe('/admin/dispatch');
    fieldLockMock.navigationBusy = false;

    // Switching to call-2 immediately clears Tom Miller's detail and disables footer actions until loaded
    await act(async () => {
      socketHandlers['dispatch:call_screen_pop']({ call_id: 'call-2', state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Jane Caller' });
    });
    expect(screen.queryByText(/On site · Quarterly Pest · Adam/)).toBeNull();
    expect(screen.getByText('Loading caller context...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Book' })).toBeDisabled();

    // Dismissing while call-2 fetch is still in flight brings back the live call it was hiding, never call-2
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss call screen-pop' })); });
    expect(screen.getByTestId('call-screen-pop-bar')).toHaveTextContent('Tom Miller');
    await act(async () => {
      resolveSecond({ ok: true, json: async () => ({ ok: true, enabled: true, call: { ...EXISTING_DETAIL, call_id: 'call-2', caller_name: 'Jane Caller' } }) });
    });
    expect(screen.getByTestId('call-screen-pop-bar')).toHaveTextContent('Tom Miller');
  });

  it('prevents stale /active snapshot from overwriting a newer call and resyncs /active on socket reconnect', async () => {
    let resolveInitialActive;
    let activeCalls = 0;
    const initialActive = new Promise((r) => { resolveInitialActive = r; });
    global.fetch = vi.fn((url) => {
      if (url.endsWith('/active')) {
        activeCalls += 1;
        if (activeCalls === 1) return initialActive;
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: 'missed-call', state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Missed Caller' }] }) });
      }
      if (url.includes('newer-call')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, call: { ...EXISTING_DETAIL, call_id: 'newer-call', caller_name: 'Newer Caller' } }) });
      }
      if (url.includes('missed-call')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, call: { ...EXISTING_DETAIL, call_id: 'missed-call', caller_name: 'Missed Caller' } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, enabled: true, call: EXISTING_DETAIL }) });
    });

    renderPop();
    // Newer socket call arrives before initial /active resolves
    await act(async () => {
      socketHandlers['dispatch:call_screen_pop']({ call_id: 'newer-call', state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Newer Caller' });
    });
    expect(await screen.findByRole('heading', { name: 'Newer Caller' })).toBeInTheDocument();

    // Stale initial /active resolves with an older call -> must NOT replace Newer Caller
    await act(async () => {
      resolveInitialActive({ ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) });
    });
    expect(screen.getByRole('heading', { name: 'Newer Caller' })).toBeInTheDocument();

    // Socket reconnect triggers /active reconciliation and picks up a missed call
    await act(async () => {
      socketHandlers.connect();
    });
    expect(await screen.findByRole('heading', { name: 'Missed Caller' })).toBeInTheDocument();
  });

  it('preserves customer and selected property in the no-slots booking fallback button', async () => {
    const noSlotsExisting = { ...EXISTING_DETAIL, best_slots: [] };
    global.fetch = vi.fn(async (url) => {
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) };
      return { ok: true, json: async () => ({ ok: true, enabled: true, call: noSlotsExisting }) };
    });
    renderPop();
    const fallbackBtn = await screen.findByRole('button', { name: 'Enter address to see 5 best slots' });
    fireEvent.click(fallbackBtn);
    expect(screen.getByTestId('current-url').textContent).toBe('/admin/dispatch?tab=schedule&book=1&customer=cust-1&propertyId=prop-1');
  });

  it('opens immediately on Socket.IO dispatch:call_screen_pop, stays open on ended calls, and supports ?callPop deep link on mobile', async () => {
    const newCallerDetail = {
      call_id: '22222222-2222-4222-8222-222222222222',
      state: 'ended',
      started_at: '2035-01-02T15:00:00Z',
      caller_type: 'new',
      caller_name: '+19415550199',
      customer: null,
      lead: null,
      properties: [],
      open_visits: [],
      best_slots: [],
      open_questions: [{ kind: 'checklist', label: 'First call checklist', text: 'Ask for name and service address.' }],
      previous_context: { recent_calls: [], recent_texts: [], open_estimates: [], balance_due: null, last_visit: null, property_notes: [] },
    };

    global.fetch = vi.fn(async (url) => {
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ ok: true, enabled: true, calls: [] }) };
      return { ok: true, json: async () => ({ ok: true, enabled: true, call: newCallerDetail }) };
    });

    renderPop({ initialUrl: `/admin/schedule?callPop=${newCallerDetail.call_id}`, isMobile: true });

    const endedDrawer = await screen.findByTestId('call-screen-pop-drawer');
    expect(await within(endedDrawer).findByText('Call ended')).toBeInTheDocument();
    expect(screen.getByLabelText('Address')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Book' })).toBeInTheDocument();
    // callPop query param stripped cleanly
    expect(screen.getByTestId('current-url').textContent).toBe('/admin/schedule');

    // Dismiss hides bar + drawer
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss call screen-pop' }));
    expect(screen.queryByTestId('call-screen-pop-bar')).toBeNull();

    // New live call arrives over Socket.IO -> reopens automatically
    await act(async () => {
      socketHandlers['dispatch:call_screen_pop']({
        call_id: EXISTING_DETAIL.call_id,
        state: 'live',
        started_at: EXISTING_DETAIL.started_at,
        caller_name: 'Tom Miller',
      });
    });
    expect(await screen.findByTestId('call-screen-pop-drawer')).toBeInTheDocument();
  });

  it('slides every caller fact through the phone bar, counting visits and questions separately', async () => {
    global.fetch = vi.fn(async (url) => {
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) };
      return { ok: true, json: async () => ({ ok: true, enabled: true, call: EXISTING_DETAIL }) };
    });
    renderPop({ isMobile: true });
    await screen.findByText('Questions', { selector: 'h3' });
    const facts = [...document.querySelectorAll('[data-ticker-primary] .schedule-status-item')].map((el) => el.textContent);
    expect(facts[0]).toMatch(/^Live call \d+:\d\d$/);
    expect(facts.slice(1)).toEqual(['Tom Miller', '1240 Palm Ct, Bradenton, 34211', '1 visit', '2 questions']);

    fireEvent.click(screen.getByRole('button', { name: 'Minimize call screen-pop' }));
    expect(screen.queryByTestId('call-screen-pop-drawer')).toBeNull();
    fireEvent.click(screen.getByTestId('call-screen-pop-facts'));
    expect(screen.getByTestId('call-screen-pop-drawer')).toBeInTheDocument();
  });

  it('keeps a dismissed call dismissed after the app restarts and when the same call signals again', async () => {
    global.fetch = vi.fn(async (url) => {
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }) };
      return { ok: true, json: async () => ({ ok: true, enabled: true, call: EXISTING_DETAIL }) };
    });
    const { unmount } = renderPop({ isMobile: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss call screen-pop' }));
    const signalAgain = () => act(async () => {
      socketHandlers['dispatch:call_screen_pop']({ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' });
    });
    await signalAgain();
    expect(screen.queryByTestId('call-screen-pop-bar')).toBeNull();

    unmount();
    sessionStorage.clear();
    renderPop({ isMobile: true });
    await signalAgain();
    expect(screen.queryByTestId('call-screen-pop-bar')).toBeNull();
  });

  it('shows a new caller\'s source on the bar and in the caller screen, and does not count the first call script as a question', async () => {
    const detail = {
      ...EXISTING_DETAIL, caller_type: 'new', caller_name: '+19415550101', customer: null, properties: [], open_visits: [], best_slots: [], previous_context: {},
      source: { kind: 'google_business', label: 'Google Business, Parrish' },
      open_questions: [{ kind: 'checklist', label: 'First call checklist', text: 'Ask for name.' }],
    };
    global.fetch = vi.fn(async (url) => ({ ok: true, json: async () => (url.endsWith('/active')
      ? { ok: true, enabled: true, calls: [{ call_id: detail.call_id, state: 'live', started_at: detail.started_at, caller_name: detail.caller_name, caller_type: 'new', source: detail.source }] }
      : { ok: true, enabled: true, call: detail }) }));
    renderPop();
    expect(await screen.findByText('First call checklist')).toBeInTheDocument();
    const facts = [...screen.getByTestId('call-screen-pop-facts').querySelectorAll('.schedule-status-item')];
    expect(facts.slice(1).map((el) => el.textContent)).toEqual(['(941) 555-0101', 'Google Business, Parrish']);
    expect(facts[1].querySelector('img')).toHaveAttribute('src', expect.stringContaining('google-business-profile'));
    expect(within(screen.getByTestId('call-screen-pop-drawer')).getByText('Google Business, Parrish')).toBeInTheDocument();
  });

  it.each([
    ['notes on a lead', [{ kind: 'lead_note', label: 'Lead inquiry', text: 'Ants' }, { kind: 'lead_scope', label: 'Service interest', text: 'Pest' }]],
    ['no open items', []],
  ])('shows no question count for %s', async (_name, open_questions) => {
    global.fetch = vi.fn(async (url) => ({ ok: true, json: async () => (url.endsWith('/active')
      ? { ok: true, enabled: true, calls: [{ call_id: EXISTING_DETAIL.call_id, state: 'live', started_at: EXISTING_DETAIL.started_at, caller_name: 'Tom Miller' }] }
      : { ok: true, enabled: true, call: { ...EXISTING_DETAIL, open_questions } }) }));
    renderPop();
    expect(await screen.findByText('1 visit')).toBeInTheDocument();
    expect(screen.queryByText(/question/)).toBeNull();
  });

  describe('when the call ends', () => {
    const MIN = 60 * 1000;
    const T0 = Date.parse('2035-01-02T15:00:00Z');
    const CALL = 'call-a';
    const iso = (ms) => new Date(ms).toISOString();
    const payload = (over = {}) => ({ call_id: CALL, state: 'live', started_at: iso(T0), ended_at: null, caller_name: 'Tom Miller', ...over });
    const signal = (over) => act(async () => { socketHandlers['dispatch:call_screen_pop'](payload(over)); });
    const hangUp = (callId, at) => act(async () => { socketHandlers['dispatch:call_screen_pop_ended']({ call_id: callId, ended_at: iso(at) }); });
    const pass = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const bar = () => screen.queryByTestId('call-screen-pop-bar');
    // What the server answers now: the calls in /active, and each call's own detail.
    let server;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      server = { active: [], detail: {} };
      global.fetch = vi.fn(async (url) => {
        if (url.endsWith('/active')) return { ok: true, json: async () => ({ ok: true, enabled: true, calls: server.active }) };
        const id = url.split('/').pop().split('?')[0];
        return { ok: true, json: async () => ({ ok: true, enabled: true, call: { ...EXISTING_DETAIL, ended_at: null, call_id: id, started_at: iso(T0), ...server.detail[id] } }) };
      });
    });
    afterEach(() => vi.useRealTimers());

    it('says "Call ended" after an answered call, stays 15 minutes, then closes itself for good', async () => {
      renderPop();
      await signal();
      await pass(4 * MIN);
      expect(bar()).toHaveTextContent('Live call 4:00');
      await hangUp(CALL, T0 + 4 * MIN);
      expect(bar()).toHaveTextContent('Call ended');
      expect(bar()).not.toHaveTextContent('Live call');
      await pass(14 * MIN);
      expect(bar()).toBeInTheDocument();
      await pass(MIN + 10 * 1000);
      expect(bar()).toBeNull();
      await signal();
      expect(bar()).toBeNull();
    });

    const spamOverRealCaller = async (realOver = {}) => {
      const real = payload({ caller_name: 'Real Caller', state: 'ended', ended_at: iso(T0 + MIN), ...realOver });
      const spam = payload({ call_id: 'call-spam', caller_name: 'Spam Caller', state: 'ended', started_at: iso(T0 + 2 * MIN), ended_at: iso(T0 + 3 * MIN) });
      server.detail = { [CALL]: real, 'call-spam': spam };
      renderPop();
      await signal(real);
      server.detail['call-spam'] = { ...spam, state: 'live', ended_at: null };
      await signal(server.detail['call-spam']);
      await hangUp('call-spam', T0 + 3 * MIN);
      server.detail['call-spam'] = spam;
      expect(bar()).toHaveTextContent('Spam Caller');
      server.active = [spam, real];
    };
    const clear = (callId) => act(async () => { socketHandlers['dispatch:call_screen_pop_cleared']({ call_id: callId }); });

    it('closing a call shows the one it was hiding, on the bar only', async () => {
      await spamOverRealCaller({ state: 'live', ended_at: null });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss call screen-pop' })); });
      expect(bar()).toHaveTextContent('Real Caller');
      expect(screen.queryByTestId('call-screen-pop-drawer')).toBeNull();
    });

    it('a call labeled spam goes at once and the real caller comes back for the rest of their 15 minutes', async () => {
      await spamOverRealCaller();
      server.active = [server.detail[CALL]]; // the server stops listing it
      await clear('call-spam');
      expect(bar()).toHaveTextContent('Real Caller');
      await pass(17 * MIN);
      expect(bar()).toBeNull();
    });

    it('a label on a hidden call leaves the call on screen alone and keeps the hidden one away', async () => {
      await spamOverRealCaller();
      await clear(CALL);
      expect(bar()).toHaveTextContent('Spam Caller');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss call screen-pop' })); });
      expect(bar()).toBeNull();
    });

    it('says "Call ended" after a missed call, and never closes a call that is still live', async () => {
      renderPop();
      server.detail[CALL] = { state: 'ringing' };
      await signal({ state: 'ringing' });
      expect(bar()).toHaveTextContent('Incoming call');
      await hangUp(CALL, T0 + 20 * 1000);
      expect(bar()).toHaveTextContent('Call ended');
      server.detail['call-b'] = { state: 'live' };
      await signal({ call_id: 'call-b' });
      await pass(60 * MIN);
      expect(bar()).toHaveTextContent('Live call 60:00');
    });

    it('never opens a card, reopens a dismissed one, or touches a newer call', async () => {
      renderPop();
      await hangUp('never-shown', T0);
      expect(bar()).toBeNull();
      await signal();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss call screen-pop' }));
      await hangUp(CALL, T0);
      expect(bar()).toBeNull();
      await signal({ call_id: 'call-b', caller_name: 'Newer Caller' });
      await hangUp(CALL, T0);
      await hangUp('call-c', T0);
      await signal({ call_id: 'call-c', caller_name: 'Late Signal' });
      // The same when this browser missed the hang-up and the late signal carries the time itself.
      await signal({ call_id: 'call-d', caller_name: 'Late Signal', ended_at: iso(T0) });
      expect(global.fetch).not.toHaveBeenCalledWith(expect.stringMatching(/call-[cd]/), expect.anything());
      await pass(20 * MIN);
      expect(bar()).toHaveTextContent('Live call 20:00');
    });

    it('shows a quick missed call over an older ended card, but not the other way round', async () => {
      renderPop();
      await signal({ state: 'ended', ended_at: iso(T0 + MIN) });
      const newer = { call_id: 'call-b', state: 'ringing', started_at: iso(T0 + 2 * MIN) };
      server.detail['call-b'] = { caller_name: 'Newer Caller', started_at: newer.started_at };
      await hangUp('call-b', T0 + 2 * MIN);
      await signal(newer);
      expect(bar()).toHaveTextContent('Newer Caller');
      expect(bar()).toHaveTextContent('Call ended');
      await signal();
      expect(bar()).toHaveTextContent('Newer Caller');

      // A live call and the older call's late ring land together: the live call stays.
      await act(async () => {
        const send = socketHandlers['dispatch:call_screen_pop'];
        send(payload({ call_id: 'call-c', started_at: iso(T0 + 3 * MIN) }));
        send(payload({ call_id: 'call-d', started_at: iso(T0 + 2.5 * MIN), ended_at: iso(T0 + 2.6 * MIN) }));
      });
      expect(bar()).toHaveTextContent('Live call');
      expect(global.fetch.mock.lastCall[0]).toContain('call-c');
    });

    it('a reconnect keeps the live call when a newer call was missed, then shows that one once the live call is over', async () => {
      renderPop();
      await signal();
      const missed = payload({ call_id: 'call-b', state: 'ended', caller_name: 'Newer Caller', started_at: iso(T0 + MIN), ended_at: iso(T0 + MIN) });
      server.detail['call-b'] = { ...missed };
      server.active = [missed, payload()];
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Live call');
      server.active = [missed, payload({ state: 'ended', ended_at: iso(T0 + 2 * MIN) })];
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Newer Caller');
    });

    it('a call the server refused does not block the next quick missed call', async () => {
      const answer = global.fetch;
      renderPop();
      await signal();
      global.fetch = vi.fn(async (url) => (url.endsWith('/active') ? answer(url) : { ok: false, status: 404, json: async () => ({}) }));
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toBeNull();
      global.fetch = answer;
      await hangUp('call-b', T0);
      await signal({ call_id: 'call-b', state: 'ringing' });
      expect(bar()).toHaveTextContent('Call ended');
    });

    it('stays ended when an answer signal or a slower read lands after the hang-up', async () => {
      renderPop();
      await signal({ state: 'ringing' });
      await hangUp(CALL, T0 + MIN);
      await signal({ state: 'live' });
      expect(bar()).toHaveTextContent('Call ended');
      server.active = [payload()];
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Call ended');
    });

    it('keeps a hang-up learned on reconnect when an older detail read lands after it', async () => {
      const answer = global.fetch;
      let landOldRead;
      global.fetch = vi.fn((url) => (url.endsWith('/active') ? answer(url) : new Promise((resolve) => { landOldRead = () => resolve(answer(url)); })));
      renderPop();
      await signal();
      server.active = [payload({ state: 'ended', ended_at: iso(T0) })];
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Call ended');
      await act(async () => { landOldRead(); });
      expect(screen.getByText(/On site · Quarterly Pest · Adam/)).toBeInTheDocument();
      expect(bar()).toHaveTextContent('Call ended');
      await pass(15 * MIN + 10 * 1000);
      expect(bar()).toBeNull();
    });

    it('recovers a missed hang-up on reconnect: inside the window it says ended, after it the card closes', async () => {
      renderPop();
      await signal();
      await pass(5 * MIN);
      const ended = { state: 'ended', ended_at: iso(T0 + 2 * MIN) };
      server.active = [payload(ended)];
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Call ended');

      await signal({ call_id: 'call-b' });
      await pass(40 * MIN);
      expect(bar()).toHaveTextContent('Live call');
      server.active = [];
      server.detail['call-b'] = ended;
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toBeNull();
    });

    it('on reconnect keeps the property just picked, closes a call the server no longer serves, and rides out an error', async () => {
      const answer = global.fetch;
      renderPop();
      await signal();
      // The switch is still loading when the socket reconnects.
      global.fetch = vi.fn((url) => (url.endsWith('/active') ? answer(url) : new Promise(() => {})));
      fireEvent.click(screen.getByRole('button', { name: 'Rental Condo' }));
      await act(async () => { socketHandlers.connect(); });
      expect(global.fetch.mock.lastCall[0]).toContain('propertyId=prop-2');

      const failWith = (status) => vi.fn(async (url) => (url.endsWith('/active') ? answer(url) : { ok: false, status, json: async () => ({ error: 'no' }) }));
      global.fetch = failWith(500);
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toBeInTheDocument();
      global.fetch = failWith(404);
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toBeNull();
      server.active = [payload()]; // an older list that still carries it
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toBeNull();
    });

    it('keeps a long live call open when the reconnect list no longer carries it', async () => {
      renderPop();
      await signal();
      await pass(125 * MIN);
      await act(async () => { socketHandlers.connect(); });
      expect(bar()).toHaveTextContent('Live call 125:00');
    });

    it('running out never loses a newer call that a reconnect is about to find', async () => {
      const answer = global.fetch;
      let held = false;
      renderPop();
      await signal({ state: 'ended', ended_at: iso(T0) });
      // A second call was missed while this browser was offline, and the reconnect read is still out.
      global.fetch = vi.fn((url) => {
        if (!url.endsWith('/active') || held) return answer(url);
        held = true;
        return new Promise(() => {});
      });
      await act(async () => { socketHandlers.connect(); });
      server.active = [payload({ call_id: 'call-b', caller_name: 'Newer Caller' })];
      await pass(15 * MIN + 10 * 1000);
      expect(bar()).toHaveTextContent('Live call');
    });

    it('running out never cancels another call that is still loading', async () => {
      const answer = global.fetch;
      let landDetail;
      render(<MemoryRouter><CallScreenPop /><Link to="/admin/schedule?callPop=call-b">banner</Link></MemoryRouter>);
      await signal({ state: 'ended', ended_at: iso(T0) });
      await pass(14 * MIN);
      global.fetch = vi.fn((url) => new Promise((resolve) => { landDetail = () => resolve(answer(url)); }));
      expect(screen.getByRole('button', { name: 'Book' })).toBeEnabled();
      fireEvent.click(screen.getByText('banner'));
      expect(screen.getByRole('button', { name: 'Book' })).toBeDisabled();
      await hangUp('call-z', T0); // someone else's hang-up changes nothing here
      await pass(2 * MIN);
      expect(bar()).toBeNull();
      await act(async () => { landDetail(); });
      expect(bar()).toHaveTextContent('Live call');
    });

    it.each([
      ['the server answers with an error', async () => ({ ok: false, status: 500, json: async () => ({}) })],
      ['the connection drops', async () => { throw new TypeError('Failed to fetch'); }],
    ])('a tapped banner that cannot load leaves the current card working: %s', async (_label, failing) => {
      const answer = global.fetch;
      render(<MemoryRouter><CallScreenPop /><Link to="/admin/schedule?callPop=call-b">banner</Link></MemoryRouter>);
      await signal({ state: 'ended', ended_at: iso(T0) });
      global.fetch = vi.fn((url) => (url.endsWith('/active') ? answer(url) : failing()));
      fireEvent.click(screen.getByText('banner'));
      await pass(0);
      expect(bar()).toHaveTextContent('Call ended');
      global.fetch = answer;
      server.detail['call-c'] = { caller_name: 'Newer Caller' };
      await hangUp('call-c', T0 + MIN);
      await signal({ call_id: 'call-c', state: 'ringing', started_at: iso(T0 + MIN) });
      expect(bar()).toHaveTextContent('Newer Caller');
    });

    it('starts the 15 minutes again when the banner is tapped while the ended card is still up', async () => {
      server.detail[CALL] = { state: 'ended', ended_at: iso(T0) };
      const link = `/admin/schedule?callPop=${CALL}`;
      render(<MemoryRouter initialEntries={[link]}><CallScreenPop /><Link to={link}>banner</Link></MemoryRouter>);
      await pass(10 * MIN);
      fireEvent.click(screen.getByText('banner'));
      await pass(14 * MIN);
      expect(bar()).toBeInTheDocument();
      await pass(MIN + 10 * 1000);
      expect(bar()).toBeNull();
    });

    it('gives a banner tapped long after the call its own 15 minutes', async () => {
      server.detail[CALL] = { state: 'ended', ended_at: iso(T0 - 60 * MIN) };
      renderPop({ initialUrl: `/admin/schedule?callPop=${CALL}` });
      await pass(14 * MIN);
      expect(bar()).toHaveTextContent('Call ended');
      await pass(MIN + 10 * 1000);
      expect(bar()).toBeNull();
    });
  });

  it("finds a new caller's best times at the picked address, and books and quotes with it", async () => {
    const call = { call_id: 'new-1', state: 'live', started_at: '2035-01-02T15:00:00Z', caller_type: 'new', caller_name: '+19415550101', caller_phone: '+19415550101' };
    let timesOk = false;
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/times?')) return { ok: timesOk, json: async () => ({ best_slots: EXISTING_DETAIL.best_slots }) };
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [call] }) };
      return { ok: true, json: async () => ({ enabled: true, call }) };
    });
    renderPop({ isMobile: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Pick' }));
    expect(screen.getByLabelText('Address')).toHaveValue('100 Example Ct, Parrish, 34219');
    timesOk = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findAllByTestId('screen-pop-slot')).toHaveLength(2);
    expect(global.fetch.mock.calls.filter(([url]) => url.includes('/times?')).at(-1)[0]).toContain('lat=27.58&lng=-82.42');

    // Changing the address takes the old address's times away.
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '200' } });
    expect(screen.queryByTestId('screen-pop-slot')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    fireEvent.click((await screen.findAllByTestId('screen-pop-slot'))[0]);
    const booked = new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]);
    expect(Object.fromEntries(booked)).toMatchObject({ book: '1', date: '2035-01-03', windowStart: '09:00', line1: '100 Example Ct', city: 'Parrish', zip: '34219', lat: '27.58', lng: '-82.42' });

    // The card was only minimized, so the address is still there.
    fireEvent.click(screen.getByRole('button', { name: 'Open call' }));
    fireEvent.click(screen.getByRole('button', { name: 'Quote' }));
    const quoted = new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]);
    expect(Object.fromEntries(quoted)).toEqual({ tab: 'new', customerPhone: '+19415550101', address: '100 Example Ct, Parrish, 34219' });
  });

  it("searches an open lead's own address as the card opens, and says so when it is not placed", async () => {
    const call = LEAD_CALL;
    let address = null;
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/times?')) return { ok: true, json: async () => ({ address, best_slots: address ? EXISTING_DETAIL.best_slots : [] }) };
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [call] }) };
      return { ok: true, json: async () => ({ enabled: true, call }) };
    });
    renderPop();
    expect(await screen.findByText('Pick this address from the list.')).toBeInTheDocument();
    expect(screen.getByLabelText('Address')).toHaveValue('200 Example Way, Parrish, 34219');
    cleanup();

    address = { line1: '200 Example Way', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 };
    renderPop();
    fireEvent.click((await screen.findAllByTestId('screen-pop-slot'))[0]);
    const booked = new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]);
    expect(booked.get('line1')).toBe('200 Example Way');
    expect(booked.get('techId')).toBeNull();
  });

  it('holds the space of five times while they load, so the card does not move', async () => {
    const call = LEAD_CALL;
    let answer;
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/times?')) return new Promise((resolve) => { answer = resolve; });
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [call] }) };
      return { ok: true, json: async () => ({ enabled: true, call }) };
    });
    renderPop();
    expect((await screen.findByRole('status', { name: 'Finding times' })).children).toHaveLength(5);
    expect(screen.getByRole('button', { name: 'Book' })).toBeEnabled();
    answer({ ok: true, json: async () => ({ address: null, best_slots: [] }) });
    expect(await screen.findByText('Pick this address from the list.')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Finding times' })).toBeNull();
  });

  it('keeps the picked unit, and the times, when staff leave the address box', async () => {
    const call = { ...LEAD_CALL, lead: null, caller_type: 'new' };
    let searches = 0;
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/times?')) { searches += 1; return { ok: true, json: async () => ({ best_slots: EXISTING_DETAIL.best_slots }) }; }
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [call] }) };
      return { ok: true, json: async () => ({ enabled: true, call }) };
    });
    renderPop();
    fireEvent.click(await screen.findByRole('button', { name: 'Pick unit' }));
    await screen.findAllByTestId('screen-pop-slot');
    fireEvent.blur(screen.getByLabelText('Address'));
    expect(screen.getByLabelText('Address')).toHaveValue('100 Example Ct Unit 4, Parrish, 34219');
    expect(searches).toBe(1);
    fireEvent.click((await screen.findAllByTestId('screen-pop-slot'))[0]);
    expect(new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]).get('line1')).toBe('100 Example Ct Unit 4');
  });

  it('searches again for the picked service, books with it, and drops it with the X', async () => {
    const service = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Rodent Exclusion Service' };
    const searches = [];
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/admin/services?')) return { ok: true, json: async () => ({ services: [service] }) };
      if (url.includes('/times?')) {
        searches.push(Object.fromEntries(new URLSearchParams(url.split('?')[1])));
        return { ok: true, json: async () => ({ address: { line1: '200 Example Way', city: 'Parrish', state: 'FL', zip: '34219', lat: 27.58, lng: -82.42 }, best_slots: EXISTING_DETAIL.best_slots }) };
      }
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [LEAD_CALL] }) };
      return { ok: true, json: async () => ({ enabled: true, call: LEAD_CALL }) };
    });
    renderPop();
    await screen.findAllByTestId('screen-pop-slot');
    const pickService = async () => {
      fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'rodent' } });
      fireEvent.click(await screen.findByRole('button', { name: service.name }));
    };
    await pickService();
    await screen.findAllByTestId('screen-pop-slot');
    fireEvent.click(screen.getByRole('button', { name: 'Remove service' }));
    await screen.findAllByTestId('screen-pop-slot');
    const point = { lat: '27.58', lng: '-82.42' };
    expect(searches).toEqual([{ leadId: LEAD_CALL.lead.id }, { ...point, serviceId: service.id }, point]);

    await pickService();
    // A new address keeps the service and searches for it.
    fireEvent.click(screen.getByRole('button', { name: 'Pick' }));
    expect(searches.at(-1)).toEqual({ ...point, serviceId: service.id });
    fireEvent.click((await screen.findAllByTestId('screen-pop-slot'))[0]);
    const booked = new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]);
    expect(booked.get('service')).toBe(service.name);
    expect(booked.get('techId')).toBeNull();
  });

  describe('the service box on a customer card', () => {
    const service = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Termite Trenching Service' };
    const HOMES = { 'prop-1': { lat: 27.5, lng: -82.5 }, 'prop-2': { lat: 27.6, lng: -82.6 } };
    const LONG = [{ date: '2035-01-09', window_start: '13:00', window_end: '14:00', detour_minutes: 6, technician_id: 't1', technician_name: 'Adam' }];
    const open = async (place = HOMES['prop-1']) => {
      const searches = [];
      global.fetch = vi.fn(async (url) => {
        const query = new URLSearchParams(url.split('?')[1]);
        if (url.includes('/admin/services?')) return { ok: true, json: async () => ({ services: [service] }) };
        if (url.includes('/times?')) { searches.push(Object.fromEntries(query)); return { ok: true, json: async () => ({ best_slots: LONG }) }; }
        if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [EXISTING_DETAIL] }) };
        const home = query.get('propertyId') || 'prop-1';
        return { ok: true, json: async () => ({ enabled: true, call: { ...EXISTING_DETAIL, selected_property_id: home, place: place && HOMES[home] } }) };
      });
      renderPop();
      fireEvent.change(await screen.findByLabelText('Service'), { target: { value: 'termite' } });
      expect(await screen.findAllByTestId('screen-pop-slot')).toHaveLength(2);
      expect(searches).toEqual([]);
      fireEvent.click(await screen.findByRole('button', { name: service.name }));
      return searches;
    };
    const booked = () => Object.fromEntries(new URLSearchParams(screen.getByTestId('current-url').textContent.split('?')[1]));

    it('searches once for the picked service and books the customer with it', async () => {
      const searches = await open();
      fireEvent.click(await screen.findByText('Tue, Jan 9, 1 PM'));
      expect(searches).toEqual([{ lat: '27.5', lng: '-82.5', customerId: 'cust-1', propertyId: 'prop-1', serviceId: service.id }]);
      expect(booked()).toMatchObject({ customer: 'cust-1', propertyId: 'prop-1', date: '2035-01-09', windowStart: '13:00', service: service.name, servicePicked: '1' });
      expect(booked().techId).toBeUndefined();
    });

    it('goes back to the card times with the X, without another search', async () => {
      const searches = await open();
      await screen.findByText('Tue, Jan 9, 1 PM');
      fireEvent.click(screen.getByRole('button', { name: 'Remove service' }));
      const slots = screen.getAllByTestId('screen-pop-slot');
      expect(slots).toHaveLength(2);
      expect(searches).toHaveLength(1);
      fireEvent.click(slots[0]);
      expect(booked()).toMatchObject({ customer: 'cust-1', techId: 't1' });
      expect(booked().service).toBeUndefined();
    });

    it('keeps the service at another home and searches there', async () => {
      const searches = await open();
      await screen.findByText('Tue, Jan 9, 1 PM');
      fireEvent.click(screen.getByRole('button', { name: 'Rental Condo' }));
      await waitFor(() => expect(searches.at(-1)).toEqual({ lat: '27.6', lng: '-82.6', customerId: 'cust-1', propertyId: 'prop-2', serviceId: service.id }));
      expect(searches).toHaveLength(2);
    });

    it('with no place on the map, searches nothing and still books with the service', async () => {
      const searches = await open(null);
      fireEvent.click(screen.getByRole('button', { name: 'Book' }));
      expect(searches).toEqual([]);
      expect(booked()).toMatchObject({ customer: 'cust-1', service: service.name });
    });
  });

  it('says so when services do not load', async () => {
    const call = { ...LEAD_CALL, lead: null, caller_type: 'new' };
    global.fetch = vi.fn(async (url) => {
      if (url.includes('/admin/services?')) return { ok: false, json: async () => ({}) };
      if (url.endsWith('/active')) return { ok: true, json: async () => ({ enabled: true, calls: [call] }) };
      return { ok: true, json: async () => ({ enabled: true, call }) };
    });
    renderPop();
    fireEvent.change(await screen.findByLabelText('Service'), { target: { value: 'rodent' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Services could not be loaded');
  });
});
