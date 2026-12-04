// @vitest-environment jsdom
/**
 * The phone stop menu on the schedule page (owner 2026-12-03, Phase 4). Each row opens the existing flow and
 * sends nothing by itself: Message opens the message sheet in place, Reschedule the office's reschedule window,
 * Cancel appointment the visit's own cancel panel (where a person still picks the text choice and confirms).
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('../../hooks/useIsMobile', () => ({ default: () => true }));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }),
}));
vi.mock('../../components/admin/AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => <div>Day strip</div> }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./OnHoldStrip', () => ({ default: () => null }));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service, onViewDetails }) => (
    <div>
      Completion for {service.id}
      <button type="button" onClick={() => onViewDetails(service)}>View details</button>
    </div>
  ),
  RescheduleModal: ({ service, onClose }) => (
    <div role="dialog" aria-label="Reschedule window">
      Reschedule window for {service.id}
      <button type="button" onClick={onClose}>Close reschedule</button>
    </div>
  ),
  EditServiceModal: () => null,
  ProtocolPanel: () => null,
}));

const STOP = {
  id: 'svc-1',
  customerId: '11111111-1111-4111-8111-111111111111',
  customerName: 'Avery Sample',
  customerFirstName: 'Avery',
  customerPhone: '+19415550101',
  address: '123 Palm Ave, Bradenton',
  serviceType: 'General Pest Control',
  status: 'confirmed',
  scheduledDate: '2026-09-12',
  windowStart: '09:00',
  windowEnd: '10:00',
  technicianId: 'tech-1',
  customerAskedTime: null,
};

function renderDispatch(role) {
  const staffUser = { id: `staff-${role}`, role };
  localStorage.setItem('waves_admin_user', JSON.stringify(staffUser));
  return render(
    <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}>
      <Routes>
        <Route element={<Outlet context={{ user: staffUser }} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab="board" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const openMenu = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'More actions for Avery Sample' }));
  return screen.findByRole('dialog', { name: 'Actions for Avery Sample' });
};

// Every request the page made that could change a visit or reach the customer.
function writes() {
  const viaFetch = fetch.mock.calls.filter(([, init]) => init && init.method && init.method !== 'GET');
  const viaAdmin = adminFetch.mock.calls.filter(([, init]) => init && init.method && init.method !== 'GET');
  return [...viaFetch, ...viaAdmin].map(([url, init]) => `${init.method} ${url}`);
}

describe('DispatchPageV2 stop menu (Phase 4)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP], technicians: [], products: [], types: [] };
      }
      if (url.includes('/comms?limit=100')) return { comms: [] };
      return { products: [] };
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    document.body.style.position = '';
  });

  it('office: Message closes the menu and opens the message sheet in place', async () => {
    renderDispatch('admin');
    const menu = await openMenu();
    expect(within(menu).queryByText(/mark prepaid/i)).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole('button', { name: 'Message' }));

    expect(await screen.findByRole('dialog', { name: 'Messages with Avery Sample' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Actions for Avery Sample' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('office: Reschedule opens the office reschedule window and moves nothing', async () => {
    renderDispatch('admin');
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Reschedule' }));

    expect(await screen.findByText('Reschedule window for svc-1')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Actions for Avery Sample' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('office: Cancel opens Details on the cancel panel; Confirm waits a moment; Details opened later is plain', async () => {
    renderDispatch('admin');
    fireEvent.click(within(await openMenu()).getByRole('button', { name: 'Cancel appointment' }));

    const details = await screen.findByRole('dialog', { name: 'Appointment details' }, { timeout: 3000 });
    const confirm = within(details).getByRole('button', { name: 'Confirm cancellation' });
    // Off at first, so a second tap on the menu row cannot cancel (and text) by accident.
    expect(confirm).toBeDisabled();
    expect(within(details).getByRole('radio', { name: 'Text message (preferred)' })).toBeChecked();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(writes()).toEqual([]);

    fireEvent.click(within(details).getByRole('button', { name: 'Keep appointment' }));
    fireEvent.click(within(details).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Appointment details' })).not.toBeInTheDocument());

    // The card opens completion for an active visit; its View details reopens Details for the same row.
    fireEvent.click(screen.getByRole('button', { name: /123 Palm Ave/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'View details' }, { timeout: 3000 }));
    const again = await screen.findByRole('dialog', { name: 'Appointment details' }, { timeout: 3000 });
    expect(within(again).getByRole('button', { name: 'Cancel appointment' })).toBeEnabled();
    expect(within(again).queryByRole('button', { name: 'Confirm cancellation' })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('technician: Message and a dialer Call only', async () => {
    renderDispatch('technician');
    const menu = await openMenu();
    expect(within(menu).getByRole('button', { name: 'Message' })).toBeInTheDocument();
    expect(within(menu).getByRole('link', { name: 'Call' })).toHaveAttribute('href', 'tel:+19415550101');
    expect(within(menu).queryByRole('button', { name: 'Call' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('button', { name: 'Reschedule' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('button', { name: 'Cancel appointment' })).not.toBeInTheDocument();
  });
});
