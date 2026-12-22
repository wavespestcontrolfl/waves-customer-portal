// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';

const mocks = vi.hoisted(() => ({
  navigationBusy: vi.fn(),
  openMessages: vi.fn(),
  bridgeEnRoute: vi.fn(),
  rawEnRoute: null,
}));

vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() }) }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));
vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({ useCustomerSms: () => mocks.openMessages }));
vi.mock('../../components/tech/TechIntelligenceBar', () => ({ default: () => <div>Field assistant</div> }));
vi.mock('../../components/tech/CreateProjectModal', () => ({ default: () => null, wdoFeeSeedFromVisit: () => null }));
vi.mock('../../components/tech/TechTimeTrackingCard', () => ({ default: () => <div>Shift time</div> }));
vi.mock('../../components/tech/TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('../../components/tech/TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('../../components/tech/FieldLeadModal', () => ({ default: () => null }));
vi.mock('../../components/ServiceRecapModal', () => ({ default: () => null }));
vi.mock('../admin/ProjectsPage', () => ({ ProjectDetail: () => null }));
vi.mock('./VisitBriefPanel', () => ({ default: ({ stop }) => <p>Property brief for {stop.primary.id}</p> }));
vi.mock('./sameDrivewayFlow', () => ({
  BackgroundHoldStrip: () => null,
  DriveOffGuardModal: () => null,
  useDrivewaySheetBridge: ({ rawHandleEnRoute } = {}) => {
    mocks.rawEnRoute = rawHandleEnRoute;
    return {
      holds: [],
      cancellingId: null,
      reopenHeldService: vi.fn(),
      cancelHold: vi.fn(),
      handleEnRoute: mocks.bridgeEnRoute,
      fieldsFor: () => ({}),
      clearHold: vi.fn(),
      guardProps: { open: false },
    };
  },
}));

import TechHomePage from './TechHomePage';

function todayIsoAt9ET(today) {
  // Build an exact ISO timestamp whose ET wall-clock is `today` at 09:00.
  const guess = new Date(`${today}T14:00:00.000Z`);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }).format(guess);
  const offsetHours = 9 - Number(parts);
  return new Date(guess.getTime() + offsetHours * 3600000).toISOString();
}

let scheduleServices;
let notifications;
let rainOutOptionsResponse;
let techLineResponse;
let scheduleVisitHold;
let fetchMock;

function mount(initialEntry = '/admin/today', techRole = 'technician') {
  localStorage.setItem('waves_admin_token', 'fixture-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-fixture', name: 'Fixture Tech', role: techRole }));
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/admin/today" element={<Outlet context={{ setNavigationBusy: mocks.navigationBusy, techRole }} />}>
          <Route index element={<TechHomePage />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.scrollTo = vi.fn();
  const today = etDateString();
  const start9 = todayIsoAt9ET(today);
  const end11 = new Date(Date.parse(start9) + 120 * 60000).toISOString();
  scheduleServices = [
    {
      id: 'svc-1',
      technicianId: 'tech-fixture',
      customerId: 'cust-1',
      customerName: 'Jordan Example',
      customerFirstName: 'Jordan',
      customerPhone: '+19415550199',
      address: '100 Example Lane',
      serviceType: 'Quarterly Pest Control',
      scheduledDate: today,
      status: 'confirmed',
      windowStart: '09:00:00',
      windowEnd: '11:00:00',
    },
  ];
  notifications = [
    {
      id: 'n-track-1',
      type: 'follow_through_tracking',
      message: 'No En Route recorded. The promised arrival window ends at 11 AM.',
      created_at: new Date().toISOString(),
      payload: {
        stage: 1,
        visit_id: 'svc-1',
        customer_name: 'Example',
        service_type: 'Quarterly Pest Control',
        when: 'Today, 9–11 AM',
        promised_window: { start_at: start9, end_at: end11 },
      },
      visits: [{ id: 'svc-1', date: today, status: 'confirmed', customerId: 'cust-1', customerName: 'Jordan Example', customerFirstName: 'Jordan', customerPhone: '+19415550199', serviceType: 'Quarterly Pest Control', address: '100 Example Lane' }],
    },
  ];
  rainOutOptionsResponse = {
    ok: true,
    extraReasonsEnabled: true,
    days: [],
    remainingRouteCount: 1,
    service: { window: { start: '09:00', end: '11:00' }, customerFirstName: 'Jordan' },
    today: {},
    sameDay: [
      { kind: 'same_day', date: today, window: { start: '09:00', end: '11:00' }, label: 'Same slot', display: 'Today, 9:00 AM-11:00 AM' },
      { kind: 'same_day', date: today, window: { start: '13:00', end: '15:00' }, label: 'Later today', display: 'Today, 1:00 PM-3:00 PM' },
    ],
  };
  techLineResponse = { line: { number: '+19415550100', formatted: '(941) 555-0100', label: 'Waves Tech Line' }, canCall: true };
  scheduleVisitHold = true;
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/admin/schedule?')) return { ok: true, status: 200, json: async () => ({ services: scheduleServices, visitHold: scheduleVisitHold }) };
    if (path.includes('/tech/notifications')) return { ok: true, status: 200, json: async () => ({ notifications }) };
    if (path.includes('/tech/line/call')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (path.includes('/tech/line')) return { ok: true, status: 200, json: async () => techLineResponse };
    if (path.includes('/rain-out-options')) return { ok: true, status: 200, json: async () => rainOutOptionsResponse };
    return { ok: true, status: 200, json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('TechHomePage — tracking card actions & deep link', () => {
  it('opens Quick Move pre-set to running_late before first fetch, picks a later-only slot, opens Message with Running behind quick reply, and routes En Route through drivewayBridge', async () => {
    mount('/admin/today', 'technician');
    const card = await screen.findByTestId('tracking-notice');
    expect(card).toHaveTextContent('Window ending soon');

    // Message client reuses CustomerSmsPanel with the live "Running behind" quick reply.
    // The notice can render before the route resolves its stop and enables actions.
    fireEvent.click(await within(card).findByRole('button', { name: 'Message' }));
    expect(mocks.openMessages).toHaveBeenCalledTimes(1);
    const [customerArg, optsArg] = mocks.openMessages.mock.calls[0];
    expect(customerArg).toMatchObject({ id: 'cust-1', phone: '+19415550199' });
    expect(optsArg.quickReplies.some((q) => q.label === 'Running behind')).toBe(true);

    // En Route routes through drivewayBridge (preserving earlier-stop guard).
    await waitFor(() => expect(within(card).getByRole('button', { name: 'En route' })).toBeEnabled());
    fireEvent.click(within(card).getByRole('button', { name: 'En route' }));
    expect(mocks.bridgeEnRoute).toHaveBeenCalledWith('svc-1');

    // Quick Move pre-selects running_late (no ?reasonCode=weather_rain on initial fetch) and skips the 09:00 same-start slot.
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Quick Move' })).toBeEnabled());
    fireEvent.click(within(card).getByRole('button', { name: 'Quick Move' }));
    await screen.findByText(/Today, 1:00 PM-3:00 PM/);
    const optionsCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/rain-out-options'));
    expect(optionsCalls).toHaveLength(1);
    expect(String(optionsCalls[0][0])).not.toContain('reasonCode=weather_rain');
    expect(screen.queryByText(/Today, 9:00 AM-11:00 AM/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Move this stop/ })).not.toBeDisabled();
  });

  it('deep-links /admin/today?visit=row%3A<id> into a grouped stop and shows Visit unavailable when missing', async () => {
    const today = etDateString();
    scheduleServices = [
      { id: 'grp-a', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Pest Control', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
      { id: 'grp-b', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Lawn Care', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
    ];
    mount('/admin/today?visit=row%3Agrp-b', 'technician');
    await screen.findByText('Property brief for grp-a');

    cleanup();
    mount('/admin/today?visit=row%3Ano-such-stop', 'technician');
    await waitFor(() => expect(screen.getByText('Visit unavailable')).toBeInTheDocument());
    expect(screen.getByText(/no longer on your assigned route/i)).toBeInTheDocument();
  });

  it('opens pop-over Actionable Arrival Sheet over an active stop with zero auto-sends, Waves press-1 Call confirm, Hold, and blocks Cancel for technicians', async () => {
    const today = etDateString();
    const start9 = todayIsoAt9ET(today);
    const end11 = new Date(Date.parse(start9) + 120 * 60000).toISOString();
    scheduleServices = [
      { id: 'svc-active', technicianId: 'tech-fixture', customerId: 'cust-a', customerName: 'Active Stop', address: '10 Oak St', serviceType: 'Pest Control', scheduledDate: today, status: 'on_site', windowStart: '08:00:00', windowEnd: '10:00:00' },
      { id: 'svc-1', technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', customerFirstName: 'Jordan', customerPhone: '+19415550199', address: '100 Example Lane', serviceType: 'Quarterly Pest Control', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
    ];
    notifications[0].payload = { ...notifications[0].payload, stage: 2, visit_id: 'svc-1', promised_window: { start_at: start9, end_at: end11 } };
    const nativeConfirmSpy = vi.spyOn(window, 'confirm');

    mount('/admin/today?visit=row%3Asvc-active&alertVisit=svc-1', 'technician');
    const header = await screen.findByTestId('arrival-alert-sheet-header');
    expect(header).toHaveTextContent('Arrival window passed');
    // Underlying active stop stays mounted behind the pop-over sheet.
    expect(screen.getByText('Property brief for svc-active')).toBeInTheDocument();
    // Guard: opening the alert sends zero customer texts, calls, moves, or cancels.
    const mutatingCalls = fetchMock.mock.calls.filter(([u, init]) => init?.method && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(init.method) && !String(u).includes('/notifications/'));
    expect(mutatingCalls).toHaveLength(0);
    // Guard: technicians NEVER see Cancel appointment; Hold IS visible on single stops.
    expect(screen.queryByRole('button', { name: /Cancel appointment/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Customer will call - put on hold/i })).toBeInTheDocument();

    // Call uses Waves press-1 bridge after explicit Waves ConfirmDialog (never native window.confirm or personal tel:).
    fireEvent.click(screen.getByTestId('arrival-alert-call-btn'));
    expect(await screen.findByText(/Ring your phone, then connect you to Jordan Example/)).toBeInTheDocument();
    expect(nativeConfirmSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Call now' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/tech/line/call'), expect.objectContaining({ method: 'POST', body: JSON.stringify({ scheduledServiceId: 'svc-1' }) })));
    expect(await screen.findByText(/Ringing your phone — press 1 to connect/i)).toBeInTheDocument();
    nativeConfirmSpy.mockRestore();
  });

  it('allows admin Cancel only behind the 2nd-tap Manage section (never top row) and hides Call when no Waves line is assigned', async () => {
    techLineResponse = { line: null, canCall: false };
    mount('/admin/today?alertVisit=svc-1', 'admin');
    const primary = await screen.findByTestId('arrival-alert-primary-actions');
    // Cancel is NOT in the top primary row (fat-finger protection) and Call is hidden with no Waves line.
    expect(primary).not.toHaveTextContent(/Cancel/i);
    expect(screen.queryByTestId('arrival-alert-call-btn')).not.toBeInTheDocument();
    expect(document.querySelector('a[href^="tel:"]')).toBeNull();
    // Admin Cancel is available below in the Manage section.
    expect(screen.getByRole('button', { name: 'Cancel appointment' })).toBeInTheDocument();
  });

  it('targets the exact service on a stored grouped stop and hides Hold on stored visit groups', async () => {
    const today = etDateString();
    const start9 = todayIsoAt9ET(today);
    const end11 = new Date(Date.parse(start9) + 120 * 60000).toISOString();
    scheduleServices = [
      { id: 'grp-a', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Pest Control', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
      { id: 'grp-b', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Lawn Care', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
    ];
    notifications[0].payload = { stage: 1, visit_id: 'grp-b', customer_name: 'Example', service_type: 'Lawn Care', when: 'Today, 9–11 AM', promised_window: { start_at: start9, end_at: end11 } };

    mount('/admin/today?alertVisit=grp-b', 'technician');
    const header = await screen.findByTestId('arrival-alert-sheet-header');
    expect(header).toHaveTextContent('Lawn Care');
    // Stored visit group cannot be held individually: Hold control stays hidden.
    expect(screen.queryByRole('button', { name: /Customer will call - put on hold/i })).not.toBeInTheDocument();
    // Quick Move targets grp-b (Lawn Care), NOT grp-a (Pest Control).
    fireEvent.click(within(screen.getByTestId('arrival-alert-primary-actions')).getByRole('button', { name: 'Quick Move' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/grp-b/rain-out-options'), expect.anything()));
  });

  it('shows read-only stale status with zero sheet mutations for held/completed stops and a clean missing sheet for off-day stops', async () => {
    // Confirmed stop whose slot moved away from the alert's promised 9-11 AM slot -> genuinely read-only sheet (no Complete/Cancel/Quick Move below).
    scheduleServices[0].windowStart = '13:00:00';
    scheduleServices[0].windowEnd = '15:00:00';
    mount('/admin/today?alertVisit=svc-1', 'admin');
    const stale = await screen.findByTestId('arrival-alert-stale');
    expect(stale).toHaveTextContent(/no longer matches the current schedule slot/i);
    expect(screen.queryByTestId('arrival-alert-primary-actions')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Complete service/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel appointment/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Quick Move Appointment/i })).not.toBeInTheDocument();

    cleanup();
    mount('/admin/today?alertVisit=missing-id', 'admin');
    await waitFor(() => expect(screen.getByTestId('arrival-alert-missing-sheet')).toHaveTextContent(/no longer on today/i));
    expect(screen.getByRole('button', { name: 'Back to Today' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Dispatch' })).toBeInTheDocument();
  });

  it('saves dirty appointment notes when loaded, blocks note editing when notes are unloaded, and transitions on Open full stop', async () => {
    // 1. P0 guard: when schedule feed omits `notes`, textarea is hidden (prevents overwriting stored DB notes).
    mount('/admin/today?alertVisit=svc-1', 'admin');
    await screen.findByTestId('arrival-alert-sheet-header');
    expect(screen.getByTestId('note-unloaded-guard')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    // Open full stop transitions cleanly even while sheet holds navigationBusy.
    fireEvent.click(screen.getByRole('button', { name: 'Open full stop' }));
    await screen.findByText('Property brief for svc-1');

    // 2. When `notes` IS loaded, dirty edits save via PATCH /admin/dispatch/svc-1/note before Quick Move closes.
    cleanup();
    localStorage.clear();
    scheduleServices[0].notes = 'Original gate note';
    mount('/admin/today?alertVisit=svc-1', 'admin');
    await screen.findByTestId('arrival-alert-sheet-header');
    const noteBox = await screen.findByDisplayValue('Original gate note');
    fireEvent.change(noteBox, { target: { value: 'Gate latch sticks' } });
    fireEvent.click(within(screen.getByTestId('arrival-alert-primary-actions')).getByRole('button', { name: 'Quick Move' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/admin/dispatch/svc-1/note'), expect.objectContaining({ method: 'PATCH' })));
  });

  it('hides Hold on 1-member visit groups, requires live notice for alert actions, and routes stop actions to a live sibling after completion', async () => {
    // 1. Single visible member with visit.id still hides Hold (server visit-hold rejects any visit_id).
    scheduleServices[0].visit = { id: 'vg-single' };
    mount('/admin/today?alertVisit=svc-1', 'admin');
    await screen.findByTestId('arrival-alert-sheet-header');
    expect(screen.queryByRole('button', { name: /Customer will call - put on hold/i })).not.toBeInTheDocument();

    // 2. Missing/cleared tracking notice cannot bypass stale validation.
    cleanup();
    notifications = [];
    mount('/admin/today?alertVisit=svc-1', 'admin');
    const cleared = await screen.findByTestId('arrival-alert-stale');
    expect(cleared).toHaveTextContent(/already cleared or been dismissed/i);

    // 3. Partially completed combined stop: ?visit=row:grp-a (completed) keeps En route and Quick Move on live sibling grp-b.
    cleanup();
    const today = etDateString();
    scheduleServices = [
      { id: 'grp-a', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Pest Control', scheduledDate: today, status: 'completed', windowStart: '09:00:00', windowEnd: '11:00:00' },
      { id: 'grp-b', visit: { id: 'vg-99' }, technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', address: '100 Example Lane', serviceType: 'Lawn Care', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
    ];
    notifications = [];
    mount('/admin/today?visit=row%3Agrp-a', 'admin');
    await screen.findByText('Property brief for grp-b');
    fireEvent.click(screen.getByRole('button', { name: 'En route' }));
    expect(mocks.bridgeEnRoute).toHaveBeenCalledWith('grp-b');
    fireEvent.click(screen.getByRole('button', { name: 'Quick Move' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/grp-b/rain-out-options'), expect.anything()));
  });

  it('closes the arrival alert sheet cleanly after a normal Quick Move', async () => {
    const baseFetch = fetchMock;
    fetchMock = vi.fn(async (url, init) => {
      if (String(url).endsWith('/admin/dispatch/svc-1/rain-out') && init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ movedCount: 1, failedCount: 0, results: [{ id: 'svc-1', ok: true, smsSent: true }] }) };
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    mount('/admin/today?alertVisit=svc-1', 'admin');
    await screen.findByTestId('arrival-alert-sheet-header');
    fireEvent.click(screen.getByRole('button', { name: 'Quick Move Appointment' }));
    await screen.findByText(/Today, 1:00 PM-3:00 PM/);
    // Nested Quick Move from an arrival alert defaults to running_late (no ?reasonCode=weather_rain) and skips the 09:00 same-start slot.
    const adminOptionsCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/admin/dispatch/svc-1/rain-out-options'));
    expect(adminOptionsCalls).toHaveLength(1);
    expect(String(adminOptionsCalls[0][0])).not.toContain('reasonCode=weather_rain');
    expect(screen.queryByText(/Today, 9:00 AM-11:00 AM/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Move appointment' }));
    await waitFor(() => expect(screen.queryByTestId('arrival-alert-sheet-header')).not.toBeInTheDocument());
  });

  it('keeps the nested Quick Move sheet mounted for move warnings even when the alert clears', async () => {
    const baseFetch = fetchMock;
    fetchMock = vi.fn(async (url, init) => {
      if (String(url).endsWith('/admin/dispatch/svc-1/rain-out') && init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ movedCount: 1, failedCount: 0, results: [{ id: 'svc-1', ok: true, smsSent: false }] }) };
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    mount('/admin/today?alertVisit=svc-1', 'admin');
    await screen.findByTestId('arrival-alert-sheet-header');
    fireEvent.click(screen.getByRole('button', { name: 'Quick Move Appointment' }));
    await screen.findByText(/Today, 1:00 PM-3:00 PM/);
    notifications = [];
    fireEvent.click(screen.getByRole('button', { name: 'Move appointment' }));
    expect(await screen.findByText(/NOT texted/i)).toBeInTheDocument();
  });

  it('distinguishes failed notification reads from cleared alerts, hides stale visit banners, and surfaces alert En route failures on Today', async () => {
    // 1. Failed notification read shows retryable error instead of falsely reporting a cleared alert.
    const baseFetch = fetchMock;
    fetchMock = vi.fn(async (url, init) => {
      if (String(url).includes('/tech/notifications')) return { ok: false, status: 503, text: async () => 'unavailable' };
      if (String(url).includes('/en-route') && init?.method === 'POST') return { ok: false, status: 500, json: async () => ({ error: 'GPS service offline' }) };
      return baseFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    mount('/admin/today?alertVisit=svc-1', 'admin');
    const errSheet = await screen.findByTestId('arrival-alert-error');
    expect(errSheet).toHaveTextContent(/Could not verify arrival alert/i);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();

    // 2. Stale tracking notice on an already on_site stop hides the visit-arrival-banner.
    cleanup();
    fetchMock = baseFetch;
    vi.stubGlobal('fetch', fetchMock);
    scheduleServices[0].status = 'on_site';
    mount('/admin/today?visit=row%3Asvc-1', 'admin');
    await screen.findByText('Property brief for svc-1');
    expect(screen.queryByTestId('visit-arrival-banner')).not.toBeInTheDocument();

    // 3. En route failure triggered from an arrival alert while another stop is open surfaces on Today.
    cleanup();
    const today = etDateString();
    scheduleServices = [
      { id: 'svc-active', technicianId: 'tech-fixture', customerId: 'cust-a', customerName: 'Active Stop', address: '10 Oak St', serviceType: 'Pest Control', scheduledDate: today, status: 'on_site', windowStart: '08:00:00', windowEnd: '10:00:00' },
      { id: 'svc-1', technicianId: 'tech-fixture', customerId: 'cust-1', customerName: 'Jordan Example', customerFirstName: 'Jordan', customerPhone: '+19415550199', address: '100 Example Lane', serviceType: 'Quarterly Pest Control', scheduledDate: today, status: 'confirmed', windowStart: '09:00:00', windowEnd: '11:00:00' },
    ];
    fetchMock = vi.fn(async (url, init) => {
      if (String(url).includes('/en-route') && init?.method === 'POST') return { ok: false, status: 500, json: async () => ({ error: 'Dispatch unavailable' }) };
      return baseFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    mocks.bridgeEnRoute.mockImplementation((id) => mocks.rawEnRoute?.(id));
    mount('/admin/today?visit=row%3Asvc-active&alertVisit=svc-1', 'technician');
    await screen.findByTestId('arrival-alert-sheet-header');
    fireEvent.click(within(screen.getByTestId('arrival-alert-sheet-header')).getByRole('button', { name: 'En route' }));
    const toast = await screen.findByTestId('today-en-route-feedback');
    expect(toast).toHaveTextContent(/Jordan Example — Dispatch unavailable/);
    mocks.bridgeEnRoute.mockReset();
  });
});
