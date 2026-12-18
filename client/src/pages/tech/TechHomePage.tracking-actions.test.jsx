// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';

const mocks = vi.hoisted(() => ({
  navigationBusy: vi.fn(),
  openMessages: vi.fn(),
  bridgeEnRoute: vi.fn(),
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
  useDrivewaySheetBridge: () => ({
    holds: [],
    cancellingId: null,
    reopenHeldService: vi.fn(),
    cancelHold: vi.fn(),
    handleEnRoute: mocks.bridgeEnRoute,
    fieldsFor: () => ({}),
    clearHold: vi.fn(),
    guardProps: { open: false },
  }),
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
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/admin/schedule?')) return { ok: true, status: 200, json: async () => ({ services: scheduleServices }) };
    if (path.includes('/tech/notifications')) return { ok: true, status: 200, json: async () => ({ notifications }) };
    if (path.includes('/tech/line')) return { ok: true, status: 200, json: async () => ({ line: null }) };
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
    fireEvent.click(screen.getByRole('button', { name: 'Message' }));
    expect(mocks.openMessages).toHaveBeenCalledTimes(1);
    const [customerArg, optsArg] = mocks.openMessages.mock.calls[0];
    expect(customerArg).toMatchObject({ id: 'cust-1', phone: '+19415550199' });
    expect(optsArg.quickReplies.some((q) => q.label === 'Running behind')).toBe(true);

    // En Route routes through drivewayBridge (preserving earlier-stop guard).
    fireEvent.click(screen.getByRole('button', { name: 'En Route' }));
    expect(mocks.bridgeEnRoute).toHaveBeenCalledWith('svc-1');

    // Quick Move pre-selects running_late (no ?reasonCode=weather_rain on initial fetch) and skips the 09:00 same-start slot.
    fireEvent.click(screen.getByRole('button', { name: 'Quick Move' }));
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
});
