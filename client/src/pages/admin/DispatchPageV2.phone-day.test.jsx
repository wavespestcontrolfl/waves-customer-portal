// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2, { ScheduleFollowUps } from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from '../../components/schedule/ScheduleSaveNotice';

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

const row = async (id) => {
  await screen.findAllByText('Jordan Brooks');
  return within(document.querySelector(`[data-place-id="${id}"]`));
};

describe('Today on a phone', () => {
  it.each(['admin', 'technician'])('lists the stop under way like every other row for %s', async (role) => {
    appointments = [{ ...ACTIVE_STOP, technicianName: 'Alex Tech' }, LATER];
    renderPage({ role });
    const now = await row('svc-active');
    const next = await row('visit-2');
    const labels = (r) => r.getAllByText(/^(Map|En route|Brief|Protocol|Message|Move)$/).filter((el) => el.closest('.phone-stop-actions')).map((el) => el.textContent);
    const move = role === 'admin' ? ['Move'] : [];
    expect(labels(next)).toEqual(['Map', 'En route', 'Brief', 'Protocol', 'Message', ...move]);
    expect(labels(now)).toEqual(['Map', 'Brief', 'Protocol', 'Message', ...move]);
    expect(now.getByText('On site')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Close out' })).toBeNull();
  });

  it('opens closeout from a tap on the stop, and changes nothing by itself', async () => {
    renderPage({ role: 'technician' });
    fireEvent.click((await row('svc-active')).getByText('5518 Tidewater Loop, Parrish, FL 34219'));
    expect(await screen.findByTestId('completion-panel')).toHaveTextContent('Completion for svc-active');
    expect(statusWrites()).toEqual([]);
  });

  it.each(['admin', 'technician'])('opens the brief of any stop, warnings included, and Details from it, for %s', async (role) => {
    appointments = [ACTIVE_STOP, { ...NEXT, id: 'visit-3', customerId: '33333333-3333-4333-8333-333333333333', customerName: 'Pat Next', prepaidYearPlan: 'Pest year', prepaidYearEnds: '2027-01-05' }];
    renderPage({ role });
    await row('svc-active');
    fireEvent.click(screen.getByRole('button', { name: 'Brief for Pat Next' }));
    const brief = within(await screen.findByRole('dialog', { name: 'Brief for Pat Next' }));
    ['No spray near the pond.', 'Dog in backyard. Use the front door.', 'Pest year ends Jan 5. Ask about next year.'].forEach((text) => expect(brief.getByText(text)).toBeVisible());
    fireEvent.click(brief.getByRole('button', { name: 'Details' }));
    expect(await screen.findByTestId('detail-sheet')).toHaveTextContent('visit-3');
    expect(screen.queryByRole('dialog', { name: 'Brief for Pat Next' })).toBeNull();
    expect(statusWrites()).toEqual([]);
  });

  it('reads the whole visit before a brief opens from the week, so its warnings show', async () => {
    render(<ScheduleSaveNotice />);
    const day = '2030-01-09';
    const full = { ...NEXT, scheduledDate: day };
    const answer = adminFetch.getMockImplementation();
    let failDay = true;
    adminFetch.mockImplementation(async (url, init) => {
      if (url !== `/admin/schedule?date=${day}`) return answer(url, init);
      if (failDay) throw new Error('offline');
      return { date: day, services: [full] };
    });
    fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).includes('/schedule/week')
      ? { startDate: String(url).split('start=')[1], days: [{ date: day, services: [{ ...full, propertyAlerts: undefined }] }] } : { alerts: [] }) }));
    renderPage({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Week' }));
    const button = await screen.findByRole('button', { name: 'Brief for Jordan Brooks' });
    fireEvent.click(button);
    expect(await screen.findByText(/Couldn't open that visit/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Brief for Jordan Brooks' })).toBeNull();
    failDay = false;
    fireEvent.click(button);
    const brief = within(await screen.findByRole('dialog', { name: 'Brief for Jordan Brooks' }));
    expect(brief.getByText('No spray near the pond.')).toBeVisible();
    expect(brief.getByText(/#4812/)).toBeVisible();
    clearScheduleSaveNotices();
  });

  it('En route is one tap, and its button leaves the row', async () => {
    appointments = [NEXT];
    renderPage({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Tech En Route' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tech En Route' })).toBeNull());
    expect((await row('visit-1')).getByText('En route')).toBeVisible();
    expect(statusWrites()).toEqual([['/admin/schedule/visit-1/status', 'en_route']]);
  });

  it("En route on a person's own stop uses the route that also moves their other visits in that driveway, and reads the day again", async () => {
    appointments = [{ ...NEXT, technicianId: 'staff-admin' }];
    renderPage({ role: 'admin' });
    const button = await screen.findByRole('button', { name: 'Tech En Route' });
    const reads = () => adminFetch.mock.calls.filter(([url]) => String(url).startsWith('/admin/schedule?date=')).length;
    const before = reads();
    fireEvent.click(button);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(adminFetch).toHaveBeenCalledWith('/tech/services/visit-1/en-route', { method: 'POST', keepalive: true });
    expect(statusWrites()).toEqual([['/tech/services/visit-1/en-route', undefined]]);
  });

  it('asks before leaving a stop still on site', async () => {
    appointments = [{ ...NEXT, technicianId: 'staff-admin' },
      { ...ACTIVE_STOP, customerId: 'c2', customerName: 'Pat Open', address: '9 Elm St, Parrish', windowStart: '08:00', technicianId: null }];
    renderPage({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Tech En Route' }));
    expect(await screen.findByText(/Leave Pat Open/)).toBeVisible();
    expect(statusWrites()).toEqual([]);
  });

  it("opens the owner's day on their own stops, with everyone's one tap away", async () => {
    appointments = [{ ...LATER, technicianId: 'tech-2', technicianName: 'Sam Tech' }, { ...NEXT, technicianId: 'staff-admin' }];
    renderPage({ role: 'admin' });
    await row('visit-1');
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Lee Sample')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Everyone' }));
    expect(document.querySelectorAll('[data-place-id]')).toHaveLength(2);
  });

  it.each([['on_site', 'admin'], ['en_route', 'admin'], ['on_site', 'technician']])('keeps the technician change in More for a stop that is %s, for the office only: %s', async (status, role) => {
    appointments = [{ ...ACTIVE_STOP, status, technicianName: 'Adam' }];
    renderPage({ role });
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Jordan Brooks' }));
    const menu = await screen.findByRole('dialog', { name: 'Actions for Jordan Brooks' });
    expect(within(menu).queryAllByRole('button', { name: /^Technician/ })).toHaveLength(role === 'admin' ? 1 : 0);
    expect(statusWrites()).toEqual([]);
  });

  it('orders a low product from one stop, and the next stop that needs it shows the order too', async () => {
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

    fireEvent.click((await screen.findAllByRole('button', { name: 'Add Taurus SC' }))[0]);
    await waitFor(() => expect(screen.getAllByLabelText('1 on the order list')).toHaveLength(2));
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

  // Owner 2026-12-19: the technician's screens mirror the office's, minus office tools.
  it('gives a technician the same phone day, without Block Time', async () => {
    appointments = [NEXT];
    renderPage({ role: 'technician' });
    expect(await screen.findByRole('button', { name: 'Search appointments' })).toBeVisible();
    await screen.findAllByText('Jordan Brooks');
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
