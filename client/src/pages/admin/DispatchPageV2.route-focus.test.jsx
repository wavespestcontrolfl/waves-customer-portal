// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => <div>Day strip</div> }));
vi.mock('../../components/schedule/RecurringAlertsBannerV2', () => ({ default: () => null }));
vi.mock('../../components/schedule/CalendarRemindersStrip', () => ({ default: () => null, EditReminderModal: () => null, patchCalendarReminder: vi.fn() }));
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

function renderPage({ role = 'technician', date = TODAY, activeTab = 'board', isMobile = true } = {}) {
  mobileViewport = isMobile;
  localStorage.clear();
  const user = role ? { id: `staff-${role}`, role } : null;
  if (user) localStorage.setItem('waves_admin_user', JSON.stringify(user));
  return render(
    <MemoryRouter initialEntries={[`/admin/dispatch?date=${date}`]}>
      <Routes>
        <Route element={<Outlet context={user ? { user } : {}} />}>
          <Route path="/admin/dispatch" element={<DispatchPageV2 activeTab={activeTab} />} />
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

describe('DispatchPageV2 RouteFocus integration', () => {
  it('renders RouteFocus on today board, wires mobile Review visit, Message, and More without extra writes', async () => {
    renderPage({ role: 'technician', isMobile: true });

    const hero = await screen.findByTestId('route-focus');
    expect(within(hero).getByRole('heading', { name: '5518 Tidewater Loop' })).toBeInTheDocument();
    expect(within(hero).getByTestId('schedule-access-line')).toHaveTextContent('#4812');

    // Review visit opens CompletionPanel for an active stop (shouldOpenMobileCompletion = true)
    fireEvent.click(within(hero).getByRole('button', { name: 'Review visit' }));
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
  it('puts Review and all warnings on the first scheduled visit, once, in service order', async () => {
    appointments = [LATER, NEXT];
    renderPage({ role: 'admin' });
    const review = await screen.findByRole('button', { name: 'Review visit' });
    expect(screen.queryByTestId('route-focus')).toBeNull();
    expect(screen.getByText('Next visit')).toBeVisible();
    expect(screen.getByText('Jordan Brooks')).toBeVisible();
    const cards = document.querySelectorAll('[data-place-id]');
    expect(Array.from(cards, el => el.dataset.placeId)).toEqual(['visit-1', 'visit-2']);
    const first = within(cards[0]);
    expect(first.getByTestId('schedule-access-line')).toHaveTextContent('#4812');
    expect(first.getByText('Dog in backyard. Use the front door.')).toBeVisible();
    expect(first.getByText('No spray near the pond.')).toBeVisible();
    expect(first.getByText(/Pest \+ mosquito · Alex Tech/)).toBeVisible();
    expect(first.getByRole('link', { name: /Google Maps/ })).toBeVisible();
    for (const name of ['Tech En Route', 'Review visit', 'Message Jordan Brooks', 'Reschedule Jordan Brooks', 'More actions for Jordan Brooks']) {
      expect(first.getByRole('button', { name })).toBeEnabled();
    }
    fireEvent.click(review);
    expect(await screen.findByTestId('completion-panel')).toHaveTextContent('Completion for visit-1');
    expect(adminFetch.mock.calls.filter(([, options]) => options?.method && options.method !== 'GET')).toEqual([]);
  });

  it('shares one set of arrows with the calendar and appointment search', async () => {
    appointments = [NEXT];
    renderPage({ role: 'admin' });
    expect(await screen.findByText('Day strip')).toBeVisible();
    expect(screen.queryByText(/(Money|Hold) queue/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Previous day' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Next day' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Search appointments' }));
    expect(screen.getByText('Day strip')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Search appointments' })).toBeEnabled();
  });

  it.each([
    ['active visit', [NEXT, ACTIVE_STOP], 'admin', true],
    ['earlier completed visit', [{ ...ACTIVE_STOP, windowStart: '07:00', status: 'completed' }, NEXT], 'admin', true],
    ['incomplete assignment', [{ ...NEXT, technicianName: '' }], 'admin', true],
    ['mixed route', [NEXT, { ...LATER, technicianId: 'tech-2' }], 'admin', false],
    ['unassigned', [{ ...NEXT, technicianId: null }], 'admin', false],
  ])('keeps the existing view for %s', async (_, services, role, hasHero) => {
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
    expect(screen.queryByTestId('route-focus')).toBeNull();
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
