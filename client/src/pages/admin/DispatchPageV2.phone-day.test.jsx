// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from '../../components/schedule/ScheduleSaveNotice';
import { patchCalendarReminder } from '../../components/schedule/CalendarRemindersStrip';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import { saveOfflineScheduleSnapshot } from '../../lib/adminOfflineCore';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
let mobileViewport = true;
vi.mock('../../hooks/useIsMobile', () => ({ default: () => mobileViewport }));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));
vi.mock('../../components/admin/AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: ({ onSelect }) => <button type="button" onClick={() => onSelect('2030-01-09')}>Day strip</button> }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
let reminders = [];
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({
  default: function Strip({ onRemindersChange }) { React.useEffect(() => { onRemindersChange({ reminders, active: reminders, busyId: null }); }, [onRemindersChange]); return <div data-testid="reminders" />; },
  ReminderModal: () => null, patchCalendarReminder: vi.fn(),
}));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./useDayStrips', () => ({
  default: () => ({ callers: [], unassigned: [], alerts: { alerts: [] }, reminders: {}, answered: true }), useSettledDay: (date, { reading }) => !reading, warmStrips: vi.fn(),
}));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));
vi.mock('../../components/schedule/TimeGridDay', () => ({ default: ({ onReassignReminder }) => <button type="button" data-testid="day-grid" onClick={() => onReassignReminder?.('r1', 'tech-1')}>Day grid</button> }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service }) => <div data-testid="completion-panel">Completion for {service.id}</div>,
  EditServiceModal: ({ service }) => <div data-testid="edit-service-modal">Edit modal for {service.id}</div>,
  RescheduleModal: () => null,
  ProtocolPanel: ({ service, dayServices, onOpenDetails, onClose }) => (
    <div role="dialog" aria-label={`Brief for ${service.customerName}`}>
      <span>{dayServices.length} stops today</span>
      <button type="button" onClick={() => { onClose(); onOpenDetails(service); }}>Details</button>
    </div>
  ),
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

// `saved`: the stops this phone kept of today while it had signal.
function renderPage({ role = 'technician', date = TODAY, isMobile = true, onToday, onCreate, saved, link = '' } = {}) {
  mobileViewport = isMobile;
  localStorage.clear();
  const user = role ? { id: `staff-${role}`, role } : null;
  if (user) localStorage.setItem('waves_admin_user', JSON.stringify(user));
  if (saved) {
    localStorage.setItem('waves_admin_token', 'fixture-token');
    saveOfflineScheduleSnapshot({ staffId: user.id, role, date: TODAY, scheduleData: { ...DAY, services: saved } });
  }
  return render(
    <MemoryRouter initialEntries={[`/admin/dispatch?date=${date}${link}`]}>
      <Routes>
        <Route element={<Outlet context={user ? { user } : {}} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 onToday={onToday} setOpenCreateHandler={onCreate} />} />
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
const DAY = { date: TODAY, technicians: [{ id: 'tech-1', name: 'Adam' }], techSummary: [], rainoutBatchMover: true };
let appointments;

async function answer(url) {
  if (String(url).startsWith('/admin/schedule?date=')) return { ...DAY, services: appointments };
  if (String(url).startsWith('/admin/communications')) {
    return { messages: [], customer: { id: ACTIVE_STOP.customerId, phone: ACTIVE_STOP.customerPhone } };
  }
  return { products: [] };
}

beforeEach(() => {
  appointments = [ACTIVE_STOP];
  reminders = [];
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({ matches: mobileViewport, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
  adminFetch.mockImplementation(answer);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

it('reads the day once when the page comes back on screen, however many events that brings', async () => {
  renderPage();
  await screen.findAllByText('Jordan Brooks');
  const dayReads = () => adminFetch.mock.calls.filter(([url]) => url === `/admin/schedule?date=${TODAY}`).length;
  const before = dayReads();
  // The events come a moment apart, while the read is on its way.
  adminFetch.mockImplementation((url) => (String(url).startsWith('/admin/schedule?date=') ? new Promise(() => {}) : answer(url)));
  for (const back of [() => document.dispatchEvent(new Event('visibilitychange')), () => window.dispatchEvent(new Event('focus')), () => window.dispatchEvent(new Event('focus'))]) {
    await act(async () => { back(); await new Promise((resolve) => { setTimeout(resolve, 5); }); });
  }
  expect(dayReads()).toBe(before + 1);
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
    const labels = (r) => [...r.getByRole('button', { name: /^More actions/ }).parentElement.children].map((el) => el.textContent);
    const office = role === 'admin' ? ['Move', 'Block'] : [];
    expect(labels(next)).toEqual(['Map', 'En route', ...office, 'Call', 'Text', 'Brief', 'More']);
    expect(labels(now)).toEqual(['Map', ...office, 'Call', 'Text', 'Brief', 'More']);
    expect(now.getByText('On site')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Close out' })).toBeNull();
  });

  it('opens closeout from a tap on the stop, and changes nothing by itself', async () => {
    renderPage({ role: 'technician' });
    fireEvent.click((await row('svc-active')).getByText('5518 Tidewater Loop, Parrish, FL 34219'));
    expect(await screen.findByTestId('completion-panel')).toHaveTextContent('Completion for svc-active');
    expect(statusWrites()).toEqual([]);
  });

  it.each(['admin', 'technician'])('opens the one visit screen of any stop with the day around it, and Details from it, for %s', async (role) => {
    appointments = [ACTIVE_STOP, { ...NEXT, id: 'visit-3', customerId: '33333333-3333-4333-8333-333333333333', customerName: 'Pat Next', prepaidYearPlan: 'Pest year', prepaidYearEnds: '2027-01-05' }];
    renderPage({ role });
    await row('svc-active');
    fireEvent.click(screen.getByRole('button', { name: 'Brief for Pat Next' }));
    const brief = within(await screen.findByRole('dialog', { name: 'Brief for Pat Next' }));
    expect(brief.getByText('2 stops today')).toBeVisible();
    fireEvent.click(brief.getByRole('button', { name: 'Details' }));
    expect(await screen.findByTestId('detail-sheet')).toHaveTextContent('visit-3');
    expect(screen.queryByRole('dialog', { name: 'Brief for Pat Next' })).toBeNull();
    expect(statusWrites()).toEqual([]);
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

  it('keeps a stop nobody has yet on Mine, labeled Unassigned (owner 2026-12-26)', async () => {
    appointments = [{ ...LATER, technicianId: 'tech-2', technicianName: 'Sam Tech' }, { ...NEXT, technicianId: 'staff-admin' },
      { ...LATER, id: 'visit-nobody', customerName: 'Pat Open', technicianId: null, technicianName: null }];
    renderPage({ role: 'admin' });
    expect(await screen.findByText('Pat Open')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/· Unassigned/)).toBeVisible();
    expect(screen.queryByText('Lee Sample')).toBeNull();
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

    fireEvent.click((await screen.findAllByRole('button', { name: 'Order Taurus SC' }))[0]);
    await waitFor(() => expect(screen.getAllByLabelText('1 on the order list')).toHaveLength(2));
  });

  it.each(['admin', 'technician'])('opens on the day alone for %s: search, then the strip, with no view, route or block buttons above the visits', async (role) => {
    appointments = [NEXT];
    renderPage({ role });
    expect(await screen.findByText('Day strip')).toBeVisible();
    expect(screen.queryByText(/(Money|Hold) queue/)).toBeNull();
    const search = screen.getByRole('searchbox', { name: 'Search' });
    expect(search.compareDocumentPosition(screen.getByText('Day strip')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const name of [/(Previous|Next) day/, 'Search appointments', 'Day', 'Week', 'Month', 'List', 'Block Time', 'Rain-Out Route', 'Today']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('offers Today beside the days only when another day is open, and goes there', async () => {
    renderPage({ role: 'admin', date: '2030-01-09' });
    fireEvent.click(await screen.findByRole('button', { name: 'Today' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(`/admin/schedule?date=${TODAY}`, expect.anything()));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Today' })).toBeNull());
  });

  it("Block on a stop opens the block form on that stop's day, technician and end time", async () => {
    // A coming day: today, a stop that is over blocks from now on.
    appointments = [{ ...NEXT, scheduledDate: '2030-01-09' }];
    renderPage({ role: 'admin', date: '2030-01-09' });
    fireEvent.click(await screen.findByRole('button', { name: 'Block time near Jordan Brooks' }));
    const form = within(await screen.findByRole('dialog', { name: 'Block time' }));
    expect(['Who', 'Date', 'Start (ET)', 'End (ET)'].map((label) => form.getByLabelText(label).value)).toEqual(['tech-1', '2030-01-09', '11:00', '11:30']);
    expect(statusWrites()).toEqual([]);
  });

  it('Block from an open hour opens the block form at that hour, with the technician who is free', async () => {
    appointments = [];
    renderPage({ role: 'admin', date: '2030-01-09' });
    fireEvent.click(await screen.findByRole('button', { name: 'Book open hour 10:00–11:00 AM' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Block' }));
    const form = within(await screen.findByRole('dialog', { name: 'Block time' }));
    expect(['Who', 'Date', 'Start (ET)', 'End (ET)'].map((label) => form.getByLabelText(label).value)).toEqual(['tech-1', '2030-01-09', '10:00', '10:30']);
    expect(screen.queryByRole('tab', { name: 'Appointment' })).toBeNull();
  });
});

describe('A phone that gets no answer', () => {
  const line = () => screen.findByTestId('dispatch-offline-banner');
  const unanswered = ({ signal }) => {
    adminFetch.mockRejectedValue(new TypeError('No answer from Waves.'));
    return vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(signal);
  };

  it.each(['admin', 'technician'])('shows the stops it saved in the same cards under one line, with nothing to book or move, for %s', async (role) => {
    unanswered({ signal: false });
    renderPage({ role, saved: [{ ...NEXT, technicianId: `staff-${role}` }] });
    const stop = await row('visit-1');
    expect(document.querySelector('[data-compact-day="true"]')).toBeInTheDocument();
    expect([...stop.getByRole('button', { name: /^More actions/ }).parentElement.children].map((el) => el.textContent))
      .toEqual(['Map', 'En route', 'Call', 'Text', 'Brief', 'More']);
    expect((await line()).textContent).toMatch(/^No signalSaved \d+:\d\d [AP]M$/);
    expect(screen.queryByRole('button', { name: /open hour/ })).toBeNull();
    expect(screen.queryByText(/open hrs|left$|Weather/)).toBeNull();
    expect(screen.queryByTestId('reminders')).toBeNull();
    fireEvent.click(stop.getByRole('button', { name: /^More actions/ }));
    expect(within(await screen.findByRole('dialog', { name: 'Actions for Jordan Brooks' })).queryByRole('button', { name: /^Technician/ })).toBeNull();
  });

  it('offers no technician for a stop that has none on the saved copy', async () => {
    unanswered({ signal: false });
    renderPage({ role: 'admin', saved: [{ ...NEXT, technicianId: null, technicianName: null }] });
    const stop = await row('visit-1');
    expect(stop.getByText('Map')).toBeVisible();
    expect(stop.queryByRole('button', { name: 'Assign technician' })).toBeNull();
  });

  it('keeps the days over one it did not save, and shows that day once the signal is back, under the search being typed', async () => {
    const onLine = unanswered({ signal: false });
    const onCreate = vi.fn();
    renderPage({ date: '2030-01-09', onCreate });
    expect((await line()).textContent).toBe('No signalNot loaded');
    expect(screen.getByText('Day strip')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Today' })).toBeVisible();
    expect(screen.queryByText(/Failed to load/)).toBeNull();
    expect(onCreate).toHaveBeenLastCalledWith(null);
    const search = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.change(search, { target: { value: 'S' } });
    onLine.mockReturnValue(true);
    adminFetch.mockImplementation(async (url) => ({ ...(await answer(url)), date: '2030-01-09' }));
    act(() => { window.dispatchEvent(new Event('online')); });
    await row('svc-active');
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBe(search);
    expect(search).toHaveValue('S');
    expect(onCreate).toHaveBeenLastCalledWith(expect.any(Function));
    expect(screen.queryByTestId('dispatch-offline-banner')).toBeNull();
    expect(screen.getByTestId('reminders')).toBeInTheDocument();
  });

  it('with signal says No connection, and reads the day again by itself', async () => {
    unanswered({ signal: true });
    renderPage({ saved: [{ ...NEXT, technicianId: 'staff-technician' }] });
    expect((await line()).textContent).toMatch(/^No connectionSaved /);
    adminFetch.mockImplementation(answer);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await row('svc-active');
    expect(screen.queryByTestId('dispatch-offline-banner')).toBeNull();
  });

  it.each([
    ['Retry', () => fireEvent.click(screen.getByRole('button', { name: 'Retry' }))],
    ['itself when the person is back', () => act(() => { window.dispatchEvent(new Event('focus')); })],
  ])('keeps the days over one that failed, which comes back by %s', async (_, back) => {
    adminFetch.mockRejectedValue(new Error('Request failed (500)'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load schedule: Request failed (500)');
    expect(screen.getByText('Day strip')).toBeVisible();
    expect(screen.queryByTestId('dispatch-offline-banner')).toBeNull();
    adminFetch.mockImplementation(answer);
    back();
    await row('svc-active');
  });

  it('has no reminders on the saved copy, which could not change them', async () => {
    reminders = [{ id: 'r1', status: 'active', reminderDate: TODAY, reminderTime: '09:00', title: 'Restock' }];
    renderPage({ saved: [] });
    expect(await screen.findByText('Restock')).toBeVisible();
    unanswered({ signal: true });
    act(() => { window.dispatchEvent(new Event('online')); });
    await line();
    expect(screen.queryByText('Restock')).toBeNull();
  });

  it('keeps the stops under a link to a visit the saved copy does not have', async () => {
    unanswered({ signal: false });
    renderPage({ role: 'admin', saved: [NEXT], link: '&appointment=added-since' });
    expect(await screen.findByRole('dialog', { name: 'Could not load this visit' })).toBeVisible();
    await row('visit-1');
  });

  it('keeps what was done on the saved copy when the next read gets no answer', async () => {
    const read = () => adminFetch.mock.calls.filter(([url]) => String(url).startsWith('/admin/schedule?date=')).length;
    unanswered({ signal: true });
    renderPage({ role: 'admin', saved: [NEXT] });
    await line();
    adminFetch.mockImplementation(async (url) => { if (String(url).endsWith('/status')) return {}; throw new TypeError('No answer from Waves.'); });
    fireEvent.click(screen.getByRole('button', { name: 'Tech En Route' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tech En Route' })).toBeNull());
    const before = read();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(read()).toBe(before + 1);
    expect(screen.queryByRole('button', { name: 'Tech En Route' })).toBeNull();
  });

  it('shows the saved day as saved while it is read again, without the numbers it does not know', async () => {
    unanswered({ signal: true });
    renderPage({ role: 'admin', saved: [NEXT] });
    await line();
    fireEvent.click(screen.getByText('Day strip'));
    await screen.findByText(/Failed to load/);
    adminFetch.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await row('visit-1');
    expect((await line()).textContent).toMatch(/^No connectionSaved /);
    expect(screen.queryByText(/open hrs|left$/)).toBeNull();
  });

  it('says that a reminder was not given to someone else, over the day', async () => {
    patchCalendarReminder.mockRejectedValueOnce(new TypeError('No answer from Waves.'));
    render(<ScheduleSaveNotice />);
    renderPage({ role: 'admin', isMobile: false });
    fireEvent.click(await screen.findByTestId('day-grid'));
    expect(await screen.findByText('The reminder was not saved: No answer from Waves.')).toBeVisible();
    expect(screen.getByTestId('day-grid')).toBeVisible();
    clearScheduleSaveNotices();
  });
});
