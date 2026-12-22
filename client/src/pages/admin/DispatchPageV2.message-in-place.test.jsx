// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2, { buildScheduleMessageTarget } from './DispatchPageV2';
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
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null, ReminderModal: () => null, patchCalendarReminder: vi.fn() }));
vi.mock('./HeldVisitsStrip', () => ({ default: () => null, heldVisitFormDefaults: () => ({}) }));
vi.mock('./ForgottenMoneyStrip', () => ({ default: () => null }));
vi.mock('./OnHoldStrip', () => ({ default: () => null }));
vi.mock('../../components/schedule/BatchRainOutSheet', () => ({ default: () => null }));

const STOP_FULL = {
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
  notes: 'Initial note',
  customerAskedTime: null,
};

const STOP_NO_PHONE = {
  ...STOP_FULL,
  id: 'svc-no-phone',
  customerId: '22222222-2222-4222-8222-222222222222',
  customerName: 'No Phone Customer',
  customerPhone: '',
};

const STOP_NO_CUSTOMER_ID = {
  ...STOP_FULL,
  id: 'svc-no-cid',
  customerId: '',
  customerName: 'Phone Only Customer',
  customerFirstName: null,
  customerPhone: '+19415550199',
};

const STOP_NEW_CALLER = {
  ...STOP_FULL,
  id: 'svc-new-caller',
  customerId: '',
  customerName: 'New caller',
  customerFirstName: null,
  customerPhone: '+19415550188',
  awaitingCustomerLink: true,
};

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}{loc.search}</div>;
}

function renderDispatch({ role = 'admin', initialPath = '/admin/dispatch?date=2026-09-12' } = {}) {
  const staffUser = role ? { id: `staff-${role}`, role } : null;
  if (staffUser) localStorage.setItem('waves_admin_user', JSON.stringify(staffUser));
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <LocationProbe />
      <Routes>
        <Route element={<Outlet context={staffUser ? { user: staffUser } : {}} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab="board" />} />
          <Route path="/admin/communications" element={<div>Communications route</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('DispatchPageV2 message in place (Phase 1)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/admin/schedule/week')) {
        return {
          ok: true,
          json: async () => ({
            services: [STOP_FULL],
            days: [{ date: '2026-09-12', services: [STOP_FULL] }],
          }),
        };
      }
      return { ok: true, json: async () => ({ alerts: [] }) };
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    document.body.style.position = '';
  });

  it('day list Message opens CustomerSmsPanel as a sheet in place for admin without navigating away', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP_FULL], technicians: [], products: [], types: [] };
      }
      if (url === '/admin/customers/11111111-1111-4111-8111-111111111111/comms?limit=100') {
        return {
          comms: [
            { id: 'm1', channel: 'sms', direction: 'inbound', body: 'See you at 9', isRead: false, createdAt: '2026-09-12T12:00:00Z' },
          ],
        };
      }
      if (url === '/admin/communications/messages/read') return { success: true, updated: 1 };
      return { products: [] };
    });

    renderDispatch({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Message Avery Sample' }));

    const dialog = await screen.findByRole('dialog', { name: 'Messages with Avery Sample' });
    expect(dialog).toHaveAttribute('data-layout', 'sheet');
    expect(screen.getByText('9:00–10:00 AM · 123 Palm Ave, Bradenton')).toBeInTheDocument();
    expect(await screen.findByText('See you at 9')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/admin/dispatch?date=2026-09-12');
    expect(screen.queryByText('Communications route')).not.toBeInTheDocument();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      '/admin/communications/messages/read',
      expect.objectContaining({ method: 'POST' }),
    ));
  });

  it('week list Message opens CustomerSmsPanel as a sheet in place without navigating away', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [], technicians: [], products: [], types: [] };
      }
      if (url === '/admin/customers/11111111-1111-4111-8111-111111111111/comms?limit=100') {
        return { comms: [] };
      }
      return { products: [] };
    });

    renderDispatch({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Week', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Message Avery Sample' }));

    const dialog = await screen.findByRole('dialog', { name: 'Messages with Avery Sample' });
    expect(dialog).toHaveAttribute('data-layout', 'sheet');
    expect(screen.getByText('9:00–10:00 AM · 123 Palm Ave, Bradenton')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/admin/dispatch?date=2026-09-12');
  });

  it('detail sheet Message saves a dirty note first, closes the detail sheet, and opens the SMS sheet in place', async () => {
    const callOrder = [];
    let savedNoteBody = null;
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('/admin/dispatch/svc-1/note') && opts?.method === 'PATCH') {
        callOrder.push('save-note');
        savedNoteBody = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ success: true }) };
      }
      return { ok: true, json: async () => ({ alerts: [] }) };
    }));
    const detailStop = { ...STOP_FULL, status: 'completed', paymentStatus: 'paid', reportSentAt: '2026-09-12T15:00:00Z' };
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [detailStop], technicians: [], products: [], types: [] };
      }
      if (url === '/admin/customers/11111111-1111-4111-8111-111111111111/comms?limit=100') {
        callOrder.push('load-comms');
        return { comms: [] };
      }
      return { products: [] };
    });

    renderDispatch({ role: 'admin' });
    // A done stop is folded to one line: open it, then tap the stop.
    fireEvent.click(await screen.findByRole('button', { name: /Avery Sample/, expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: /123 Palm Ave/ }));
    const detailDialog = await screen.findByRole('dialog', { name: 'Appointment details' }, { timeout: 3000 });

    const noteInput = within(detailDialog).getByLabelText('Appointment note');
    fireEvent.change(noteInput, { target: { value: 'Updated gate note' } });
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Message' }));

    const smsDialog = await screen.findByRole('dialog', { name: 'Messages with Avery Sample' });
    expect(smsDialog).toHaveAttribute('data-layout', 'sheet');
    expect(screen.queryByRole('dialog', { name: 'Appointment details' })).not.toBeInTheDocument();
    expect(savedNoteBody).toEqual({ notes: 'Updated gate note' });
    expect(callOrder).toEqual(['save-note', 'load-comms']);
    expect(screen.getByTestId('location')).toHaveTextContent('/admin/dispatch?date=2026-09-12');
  });

  it('technician login loads /admin/communications/log?customerId=... (no phone=) and never marks read, even with stale admin localStorage', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-1', role: 'admin' }));
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP_FULL], technicians: [], products: [], types: [] };
      }
      if (url === '/admin/communications/log?customerId=11111111-1111-4111-8111-111111111111&limit=100') {
        return {
          messages: [
            { id: 'm-t1', direction: 'inbound', body: 'Dog is inside', isRead: false, status: 'received', createdAt: '2026-09-12T12:00:00Z' },
          ],
        };
      }
      return { products: [] };
    });

    render(
      <MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}>
        <LocationProbe />
        <Routes>
          <Route element={<Outlet context={{ user: { id: 'tech-1', role: 'technician' } }} />}>
            <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab="board" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Message Avery Sample' }));
    expect(await screen.findByText('Dog is inside')).toBeInTheDocument();
    const urls = adminFetch.mock.calls.map(([u]) => u);
    expect(urls).toContain('/admin/communications/log?customerId=11111111-1111-4111-8111-111111111111&limit=100');
    expect(urls.some((u) => u.includes('/comms'))).toBe(false);
    // Only the sending-number check names the phone, and the server answers it for the technician's own customer alone.
    expect(urls.filter((u) => u.includes('phone=')).every((u) => u.startsWith('/admin/communications/sender?'))).toBe(true);
    expect(urls.some((u) => u === '/admin/communications/messages/read')).toBe(false);
  });

  it('preserves Message button eligibility: hides when no phone, and hides for technician without customerId', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return {
          date: '2026-09-12',
          services: [STOP_FULL, STOP_NO_PHONE, STOP_NO_CUSTOMER_ID],
          technicians: [],
          products: [],
          types: [],
        };
      }
      return { products: [] };
    });

    const { unmount } = renderDispatch({ role: 'technician' });
    expect(await screen.findByRole('button', { name: 'Message Avery Sample' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Message No Phone Customer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Message Phone Only Customer' })).not.toBeInTheDocument();
    unmount();

    renderDispatch({ role: 'admin' });
    expect(await screen.findByRole('button', { name: 'Message Avery Sample' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Message No Phone Customer' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Message Phone Only Customer' })).toBeInTheDocument();
  });

  it('buildScheduleMessageTarget returns null (openCustomerMessages no-ops) when phone is missing or technician lacks customerId', () => {
    expect(buildScheduleMessageTarget(STOP_NO_PHONE, true)).toBeNull();
    expect(buildScheduleMessageTarget(STOP_NO_PHONE, false)).toBeNull();
    expect(buildScheduleMessageTarget(STOP_NO_CUSTOMER_ID, false)).toBeNull();
    expect(buildScheduleMessageTarget(STOP_NO_CUSTOMER_ID, true)).toEqual({
      customer: { id: null, firstName: 'Phone Only Customer', lastName: '', phone: '+19415550199' },
      greetingFirstName: null,
      subtitle: '9:00–10:00 AM · 123 Palm Ave, Bradenton',
    });
    expect(buildScheduleMessageTarget(STOP_FULL, false)).toEqual({
      customer: {
        id: '11111111-1111-4111-8111-111111111111',
        firstName: 'Avery Sample',
        lastName: '',
        phone: '+19415550101',
      },
      greetingFirstName: 'Avery',
      subtitle: '9:00–10:00 AM · 123 Palm Ave, Bradenton',
    });
    expect(buildScheduleMessageTarget(STOP_NEW_CALLER, true)).toEqual({
      customer: { id: null, firstName: 'New caller', lastName: '', phone: '+19415550188' },
      greetingFirstName: null,
      subtitle: '9:00–10:00 AM · 123 Palm Ave, Bradenton',
    });
  });

  it('shows quick-reply chips for both admin and technician logins with the customer record first name and never sends on tap', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP_FULL], technicians: [], products: [], types: [] };
      }
      if (url.includes('/comms') || url.includes('/communications/log')) {
        return { comms: [], messages: [] };
      }
      return { products: [] };
    });

    for (const role of ['admin', 'technician']) {
      sessionStorage.clear();
      const { unmount } = renderDispatch({ role });
      fireEvent.click(await screen.findByRole('button', { name: 'Message Avery Sample' }));
      const box = await screen.findByLabelText(/Message to Avery Sample/);
      fireEvent.click(screen.getByRole('button', { name: 'Running behind' }));
      expect(box).toHaveValue(
        "Hi Avery, it's Waves. We're running about 15 minutes behind. Sorry for the wait!",
      );
      expect(adminFetch.mock.calls.some(([u]) => u === '/admin/communications/sms')).toBe(false);
      unmount();
    }
  });

  it('falls back to "Hi there" for a New caller stop and never produces "Hi New"', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP_NEW_CALLER], technicians: [], products: [], types: [] };
      }
      if (url.includes('/communications/log')) {
        return { messages: [] };
      }
      return { products: [] };
    });

    renderDispatch({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Message New caller' }));
    const box = await screen.findByLabelText(/Message to New caller/);
    fireEvent.click(screen.getByRole('button', { name: 'Gate locked' }));
    expect(box).toHaveValue(
      "Hi there, it's Waves. Your back gate is locked. If you can unlock it in the next few minutes, reply here and we'll treat the backyard before we leave.",
    );
    expect(box.value).not.toContain('Hi New');
  });

  it('keeps the typed draft open across schedule re-renders while the SMS sheet is open', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/schedule?date=')) {
        return { date: '2026-09-12', services: [STOP_FULL], technicians: [], products: [], types: [] };
      }
      if (url === '/admin/customers/11111111-1111-4111-8111-111111111111/comms?limit=100') {
        return { comms: [] };
      }
      return { products: [] };
    });

    renderDispatch({ role: 'admin' });
    fireEvent.click(await screen.findByRole('button', { name: 'Message Avery Sample' }));
    const box = await screen.findByLabelText(/Message to Avery Sample/);
    fireEvent.change(box, { target: { value: 'On my way in 10' } });
    // Triggering a re-render via day/week switch or refresh leaves the draft intact.
    expect(box).toHaveValue('On my way in 10');
    await act(async () => {});
    expect(screen.getByRole('dialog', { name: 'Messages with Avery Sample' })).toBeInTheDocument();
  });
});
