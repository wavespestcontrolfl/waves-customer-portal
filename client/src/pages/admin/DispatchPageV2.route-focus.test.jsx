// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2, { ScheduleFollowUps } from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
let mobileViewport = true;
vi.mock('../../hooks/useIsMobile', () => ({ default: () => mobileViewport }));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));
vi.mock('../../components/admin/AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: ({ tools }) => <div><div>Day strip</div>{tools}</div> }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null, ReminderModal: () => null, patchCalendarReminder: vi.fn() }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./ForgottenMoneyStrip', () => ({ default: () => <div>Money queue</div> }));
vi.mock('./OnHoldStrip', () => ({ default: () => <div>Hold queue</div> }));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));
vi.mock('../../components/schedule/TimeGridDay', () => ({ default: () => <div data-testid="day-grid">Day grid</div> }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service }) => <div data-testid="completion-panel">Completion for {service.id}</div>,
  EditServiceModal: ({ service }) => <div data-testid="edit-service-modal">Edit modal for {service.id}</div>,
  RescheduleModal: () => null,
  ProtocolPanel: () => null,
}));
vi.mock('../../components/schedule/MobileAppointmentDetailSheet', () => ({
  default: ({ service }) => <div data-testid="detail-sheet">Detail sheet for {service.id}</div>,
}));

const TODAY = etDateString(new Date());

const ACTIVE_STOP = {
  id: 'svc-active',
  customerId: '11111111-1111-4111-8111-111111111111',
  customerName: 'Jordan Brooks',
  customerFirstName: 'Jordan',
  customerPhone: '+19415550101',
  address: '5518 Tidewater Loop, Parrish, FL 34219',
  city: 'Parrish',
  serviceType: 'Pest + mosquito',
  status: 'on_site',
  scheduledDate: TODAY,
  windowStart: '09:00',
  windowEnd: '11:00',
  technicianId: 'tech-1',
  customerAskedTime: null,
  propertyAlerts: [{ type: 'gate', text: 'Gate: #4812' }],
};

function renderPage({ role = 'technician', date = TODAY, activeTab = 'board', isMobile = true, onToday } = {}) {
  mobileViewport = isMobile;
  localStorage.clear();
  const user = role ? { id: `staff-${role}`, role } : null;
  if (user) localStorage.setItem('waves_admin_user', JSON.stringify(user));
  return render(
    <MemoryRouter initialEntries={[`/admin/dispatch?date=${date}`]}>
      <Routes>
        <Route element={<Outlet context={user ? { user } : {}} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab={activeTab} onToday={onToday} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const NEXT = {
  ...ACTIVE_STOP, id: 'visit-1', status: 'confirmed', technicianName: 'Alex Tech',
  propertyAlerts: [...ACTIVE_STOP.propertyAlerts, { type: 'pet', text: 'Dog in backyard. Use the front door.' },
    { type: 'chemical', text: 'No spray near the pond.' }],
};
const LATER = { ...NEXT, id: 'visit-2', customerName: 'Lee Sample', windowStart: '12:00', windowEnd: '13:00', propertyAlerts: [] };
let appointments;

beforeEach(() => {
  appointments = [ACTIVE_STOP];
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({ matches: mobileViewport, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
  adminFetch.mockImplementation(async (url) => {
    if (String(url).startsWith('/admin/schedule?date=')) {
      return { date: TODAY, services: appointments, technicians: [{ id: 'tech-1', name: 'Adam' }], techSummary: [] };
    }
    if (String(url).startsWith('/admin/communications')) {
      return { messages: [], customer: { id: ACTIVE_STOP.customerId, phone: ACTIVE_STOP.customerPhone } };
    }
    return { products: [] };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const statusWrites = () => adminFetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')
  .map(([url, init]) => [url, init.body ? JSON.parse(init.body).status : undefined]);

it("reports today's visits for the time clock, and never another day's", async () => {
  const onToday = vi.fn();
  const { unmount } = renderPage({ onToday });
  await waitFor(() => expect(onToday).toHaveBeenCalledWith([expect.objectContaining({ id: ACTIVE_STOP.id })]));
  unmount();
  onToday.mockClear();
  adminFetch.mockImplementation(async () => ({ date: '2020-01-02', services: [ACTIVE_STOP], technicians: [], techSummary: [] }));
  renderPage({ onToday, date: '2020-01-02' });
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule?date=2020-01-02', expect.anything()));
  await screen.findByText('Day strip');
  expect(onToday).not.toHaveBeenCalled();
});

it("keeps the owner's waiting decisions inside Show more, and reads them only once it is open", async () => {
  const feed = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (url, ...rest) => (url === '/admin/needs-me/between-stops'
    ? { items: [{ kind: 'text', id: 'd1', name: 'Robin T.', text: 'Friday at 1 works.' }], failed: [] } : feed(url, ...rest)));
  const reads = () => adminFetch.mock.calls.filter(([url]) => url === '/admin/needs-me/between-stops');
  renderPage({ role: 'admin' });
  const hero = within(await screen.findByTestId('route-focus'));
  expect(reads()).toHaveLength(0);
  fireEvent.click(hero.getByRole('button', { name: 'Show more' }));
  fireEvent.click(await hero.findByRole('button', { name: '1 thing needs you' }));
  expect(within(await screen.findByRole('dialog', { name: 'Between stops' })).getByText('Robin T.')).toBeInTheDocument();
  expect(reads()).toHaveLength(1);
});

describe('DispatchPageV2 RouteFocus integration', () => {
  it('renders RouteFocus on today board, wires mobile Close out, Message, and More without extra writes', async () => {
    renderPage({ role: 'technician', isMobile: true });

    const hero = await screen.findByTestId('route-focus');
    expect(within(hero).getByRole('heading', { name: '5518 Tidewater Loop' })).toBeInTheDocument();
    fireEvent.click(within(hero).getByRole('button', { name: 'Show more' }));
    expect(within(hero).getByTestId('stop-brief')).toHaveTextContent('#4812');

    // Close out opens CompletionPanel for an active stop (shouldOpenMobileCompletion = true)
    fireEvent.click(within(hero).getByRole('button', { name: 'Close out' }));
    expect(await screen.findByTestId('completion-panel')).toHaveTextContent('Completion for svc-active');

    // More opens QuickActionMenu
    fireEvent.click(within(hero).getByRole('button', { name: 'More actions for Jordan Brooks' }));
    expect(await screen.findByRole('dialog', { name: 'Actions for Jordan Brooks' })).toBeInTheDocument();

    // Message opens in-place SMS sheet without mutating anything
    fireEvent.click(within(hero).getByRole('button', { name: 'Message Jordan Brooks' }));
    expect(await screen.findByRole('dialog', { name: 'Messages with Jordan Brooks' })).toBeInTheDocument();

    const mutatingCalls = adminFetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
    expect(mutatingCalls).toHaveLength(0);
  });

  it('orders a low product from the current stop, and the next stop that needs it shows the order too', async () => {
    appointments = [ACTIVE_STOP, LATER];
    const orderSize = { key: 'pack:78:fl_oz', label: '78 fl oz', unit: 'fl_oz', amountPerUnit: 78, isPack: true };
    const stock = [{ productId: 'taurus', name: 'Taurus SC', status: 'low', note: '20 fl oz left', order: { orderSize, onList: null, request: null } }];
    fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).includes('/job-card/readiness')
      ? { enabled: true, visits: [ACTIVE_STOP, LATER].map(({ id }) => ({ serviceId: id, ordersReadAt: '2026-12-22T10:00:00.000Z', stock, issues: [{ kind: 'stock', status: 'low', label: 'Low stock: Taurus SC' }] })) }
      : { alerts: [] }) }));
    const answer = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((url, init) => (url === '/admin/inventory/restock-requests' && init?.method === 'POST'
      ? Promise.resolve({ restockRequest: { id: 'req-1', status: 'open', source: 'admin_order_screen', unit: 'fl_oz', requested_quantity: '78', updated_at: '2026-12-22T10:00:05.000Z' } })
      : answer(url, init)));
    renderPage({ role: 'admin', isMobile: true });

    const hero = await screen.findByTestId('route-focus');
    fireEvent.click(await within(hero).findByRole('button', { name: 'Add Taurus SC' }));
    await waitFor(() => expect(screen.getAllByLabelText('1 on the order list')).toHaveLength(2));
    expect(within(hero).getAllByLabelText('1 on the order list')).toHaveLength(1);
  });

  it.each([['on_site', 'admin'], ['en_route', 'admin'], ['on_site', 'technician']])('keeps the technician change in More for a stop that is %s, for the office only: %s', async (status, role) => {
    appointments = [{ ...ACTIVE_STOP, status, technicianName: 'Adam' }];
    renderPage({ role, isMobile: true });
    fireEvent.click(within(await screen.findByTestId('route-focus')).getByRole('button', { name: 'More actions for Jordan Brooks' }));
    const menu = await screen.findByRole('dialog', { name: 'Actions for Jordan Brooks' });
    expect(within(menu).queryAllByRole('button', { name: /^Technician/ })).toHaveLength(role === 'admin' ? 1 : 0);
    expect(statusWrites()).toEqual([]);
  });

  it('wires desktop View stop through editBoardVisit for admin', async () => {
    renderPage({ role: 'admin', isMobile: false });

    const hero = await screen.findByTestId('route-focus');
    fireEvent.click(within(hero).getByRole('button', { name: 'View stop' }));
    expect(await screen.findByTestId('edit-service-modal')).toHaveTextContent('Edit modal for svc-active');
  });

  it('does not render RouteFocus on stale/non-today date or unknown role', async () => {
    renderPage({ role: 'admin', date: '2026-09-12', isMobile: true });
    await screen.findByText(ACTIVE_STOP.customerName);
    expect(screen.queryByTestId('route-focus')).not.toBeInTheDocument();

    cleanup();
    renderPage({ role: null, date: TODAY, isMobile: true });
    await screen.findByText(ACTIVE_STOP.customerName);
    expect(screen.queryByTestId('route-focus')).not.toBeInTheDocument();
  });
});


describe('Today on an office phone', () => {
  it.each(['admin', 'technician'])('shows the first scheduled visit once for %s, its warning and notes one tap away', async (role) => {
    appointments = [LATER, NEXT];
    renderPage({ role });
    const hero = within(await screen.findByTestId('route-focus'));
    expect(hero.getByText('Jordan Brooks')).toBeVisible();
    const notes = ['No spray near the pond.', 'Dog in backyard. Use the front door.'];
    notes.forEach((text) => expect(hero.queryByText(text)).toBeNull());
    fireEvent.click(hero.getByRole('button', { name: 'Show more' }));
    expect(hero.getByText('No spray near the pond.')).toBeVisible();
    expect(hero.getByText('Dog in backyard. Use the front door.')).toBeVisible();
    expect(Array.from(document.querySelectorAll('[data-place-id]'), (el) => el.dataset.placeId)).toEqual(['visit-2']);
    expect(statusWrites()).toEqual([]);
  });

  it('Go marks the stop en route in one tap, and Close out follows in the same spot', async () => {
    appointments = [NEXT];
    renderPage({ role: 'admin' });
    fireEvent.click(await screen.findByRole('link', { name: 'Go' }));
    expect(await screen.findByRole('button', { name: 'Close out' })).toBeVisible();
    expect(statusWrites()).toEqual([['/admin/schedule/visit-1/status', 'en_route']]);
  });

  it("Go on a person's own stop uses the route that also moves their other visits in that driveway, and reads the day again", async () => {
    appointments = [{ ...NEXT, technicianId: 'staff-admin' }];
    renderPage({ role: 'admin' });
    const go = await screen.findByRole('link', { name: 'Go' });
    const reads = () => adminFetch.mock.calls.filter(([url]) => String(url).startsWith('/admin/schedule?date=')).length;
    const before = reads();
    fireEvent.click(go);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(adminFetch).toHaveBeenCalledWith('/tech/services/visit-1/en-route', { method: 'POST', keepalive: true });
    expect(statusWrites()).toEqual([['/tech/services/visit-1/en-route', undefined]]);
  });

  it('asks before leaving a stop still on site, and opens Maps only once the answer is yes', async () => {
    const opened = [];
    const onClick = (event) => { const link = event.target.closest('a[href*="maps"]'); if (link && !event.defaultPrevented) { opened.push(link.href); event.preventDefault(); } };
    window.addEventListener('click', onClick);
    appointments = [{ ...NEXT, technicianId: 'staff-admin' },
      { ...ACTIVE_STOP, customerId: 'c2', customerName: 'Pat Open', address: '9 Elm St, Parrish', windowStart: '08:00', technicianId: null }];
    renderPage({ role: 'admin' });
    expect(fireEvent.click(await screen.findByRole('link', { name: 'Go' }))).toBe(false);
    expect(await screen.findByText(/Leave Pat Open/)).toBeVisible();
    expect(statusWrites()).toEqual([]);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(/Leave Pat Open/)).toBeNull());
    expect([statusWrites(), opened]).toEqual([[], []]);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    fireEvent.click(screen.getByRole('link', { name: 'Go' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getAllByRole('button').find((b) => b.textContent !== 'Cancel'));
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(statusWrites()).toHaveLength(1);
    expect(opened[0]).toContain('destination=');
    window.removeEventListener('click', onClick);
  });

  it("opens the owner's day on their own stops, with everyone's one tap away", async () => {
    const own = { ...NEXT, technicianId: 'staff-admin' };
    appointments = [{ ...LATER, technicianId: 'tech-2', technicianName: 'Sam Tech' }, own];
    renderPage({ role: 'admin' });
    const hero = await screen.findByTestId('route-focus');
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(hero).getByText('Jordan Brooks')).toBeVisible();
    expect(screen.queryByText('Lee Sample')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Everyone' }));
    expect(within(screen.getByTestId('route-focus')).getByText('Sam Tech')).toBeVisible();
    expect(document.querySelectorAll('[data-place-id]')).toHaveLength(2);
  });

  it.each(['admin', 'technician'])('closes out a stop still en route for %s without marking it on site first', async (role) => {
    appointments = [{ ...NEXT, technicianId: `staff-${role}`, status: 'en_route' }];
    renderPage({ role });
    fireEvent.click(await screen.findByRole('button', { name: 'Close out' }));
    expect(await screen.findByTestId(/completion-panel|detail-sheet/)).toHaveTextContent('visit-1');
    expect(screen.queryByRole('button', { name: 'On site' })).toBeNull();
    expect(statusWrites()).toEqual([]);
  });

  it('uses the day strip as the only date picker, with appointment search beside it', async () => {
    appointments = [NEXT];
    renderPage({ role: 'admin' });
    expect(await screen.findByText('Day strip')).toBeVisible();
    expect(screen.queryByText(/(Money|Hold) queue/)).toBeNull();
    expect(screen.queryByRole('button', { name: /(Previous|Next) day/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Search appointments' }));
    expect(screen.getByText('Day strip')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Search appointments' })).toBeEnabled();
  });

  it.each([
    ['active visit', [NEXT, ACTIVE_STOP], 'admin', true],
    ['earlier completed visit', [{ ...ACTIVE_STOP, windowStart: '07:00', status: 'completed' }, NEXT], 'admin', true],
    ['incomplete assignment', [{ ...NEXT, technicianName: '' }], 'admin', true],
    ['mixed route', [NEXT, { ...LATER, technicianId: 'tech-2' }], 'admin', true],
    ['unassigned', [{ ...NEXT, technicianId: null }], 'admin', false],
  ])('shows the card where one applies: %s', async (_, services, role, hasHero) => {
    appointments = services;
    renderPage({ role });
    await screen.findAllByText('Jordan Brooks');
    expect(Boolean(screen.queryByTestId('route-focus'))).toBe(hasHero);
    expect(screen.getByText('Day strip')).toBeVisible();
  });

  // Owner 2026-12-19: the technician's screens mirror the office's, minus office tools.
  it('gives a technician the same phone day, without Block Time', async () => {
    appointments = [NEXT];
    renderPage({ role: 'technician' });
    expect(await screen.findByRole('button', { name: 'Search appointments' })).toBeVisible();
    await screen.findAllByText('Jordan Brooks');
    expect(screen.getByTestId('route-focus')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Block Time' })).toBeNull();
  });

  it('keeps ScheduleFollowUps focused on money and held visits without a gate entrances banner', () => {
    render(
      <MemoryRouter initialEntries={['/admin/dispatch?tab=schedule&view=follow-ups']}>
        <ScheduleFollowUps />
      </MemoryRouter>,
    );
    expect(screen.getByText('Money queue')).toBeVisible();
    expect(screen.getByText('Hold queue')).toBeVisible();
    expect(screen.queryByTestId('gate-coverage-banner')).toBeNull();
    expect(screen.queryByText(/Gate entrances/i)).toBeNull();
  });
});
