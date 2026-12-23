// @vitest-environment jsdom
// Termite short form routing (inspections at the end): trenching, liquid, foam and spot visits open
// it from Today; a pre-treat and the sheet's own Full form keep the Dispatch deep link.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigationBusy: vi.fn() }));
vi.mock('socket.io-client', () => ({ io: () => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() }) }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));
vi.mock('../../components/tech/TechIntelligenceBar', () => ({ default: () => <div>Field assistant</div> }));
vi.mock('../../components/tech/TechNoticeFeed', () => ({ default: () => null }));
vi.mock('../../components/tech/CreateProjectModal', () => ({ default: () => null, wdoFeeSeedFromVisit: () => null }));
vi.mock('../../components/tech/TechTimeTrackingCard', () => ({ default: () => <div>Shift time</div> }));
vi.mock('../../components/tech/TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('../../components/tech/TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('../../components/tech/FieldLeadModal', () => ({ default: () => null }));
vi.mock('../../components/ServiceRecapModal', () => ({ default: () => null }));
vi.mock('../../components/tech/FastCompleteSheet', () => ({ default: () => null }));
vi.mock('../../components/tech/FastCompleteTermiteTreatmentSheet', () => ({
  default: ({ service, collectOnSheet, onFullForm }) => (
    <div>
      Termite sheet for {service.id} at {service.routedPropertyId}{collectOnSheet ? ' with payment' : ''}
      <button type="button" onClick={onFullForm}>Sheet full form</button>
    </div>
  ),
}));
vi.mock('../../components/tech/FastCompleteRodentTrappingSheet', () => ({
  default: ({ service, collectOnSheet, onFullForm }) => <div>Trapping sheet for {service.id}{collectOnSheet ? ' with payment' : ''}<button type="button" onClick={onFullForm}>Trapping full form</button></div>,
}));
vi.mock('../../components/tech/FastCompleteMosquitoSheet', () => ({
  default: ({ service, onFullForm }) => <div>Mosquito sheet for {service.id}<button type="button" onClick={onFullForm}>Mosquito full form</button></div>,
}));
vi.mock('../../components/tech/FastCompleteTermiteInspectionSheet', () => ({
  default: ({ service, onCompleted, onFullForm }) => (
    <div>
      Inspection sheet for {service.id}{service.inspectionCredit ? ' with credit' : ''}
      <button type="button" onClick={() => onCompleted?.({ invoiceId: 'inv-fixture', invoiceToken: 'tok-fixture', invoiceTotal: 85, invoicePaymentActionRequired: true })}>Inspection completed unpaid</button>
      <button type="button" onClick={onFullForm}>Inspection full form</button>
    </div>
  ),
}));
import TechHomePage from './TechHomePage';

const row = (id, overrides = {}) => ({
  id,
  technicianId: 'tech-fixture',
  customerName: `Fixture ${id}`,
  address: '100 Example Lane',
  // The day feed always sends the key (visitPremiseFields); Dispatch's sheet rules ask for it.
  propertyId: 'prop-fixture',
  serviceType: 'Termite Trenching Service',
  scheduledDate: '2099-01-01',
  status: 'confirmed',
  windowStart: '09:00:00',
  windowEnd: '10:00:00',
  completionProfile: { category: 'termite', serviceKey: 'termite_trenching', findingsType: 'termite_treatment' },
  ...overrides,
});

let rows;
let assign;

function mount(path = '/admin/today/tools') {
  localStorage.setItem('waves_admin_token', 'fixture-only');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-fixture', name: 'Fixture Technician', role: 'technician' }));
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/admin/today" element={<Outlet context={{ setNavigationBusy: mocks.navigationBusy }} />}>
      <Route index element={<TechHomePage />} />
      <Route path="tools" element={<TechHomePage section="tools" />} />
    </Route>
  </Routes></MemoryRouter>);
}

beforeEach(() => {
  mocks.navigationBusy.mockClear();
  assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  vi.stubGlobal('fetch', vi.fn(async (path) => {
    if (path.includes('/admin/schedule?')) return { ok: true, status: 200, json: async () => ({ services: rows }) };
    return { ok: true, status: 200, json: async () => ({}) };
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const DEEP_LINK = (id) => `/admin/dispatch?tab=schedule&date=2099-01-01&completeService=${id}`;

it('opens the short form for a termite trenching visit, and its Full form opens the Dispatch form', async () => {
  rows = [row('svc-termite')];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
  expect(await screen.findByText('Termite sheet for svc-termite at prop-fixture with payment')).toBeInTheDocument();
  expect(assign).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Sheet full form' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK('svc-termite')));
});

it('keeps the full form for a new-construction pre-treat', async () => {
  rows = [row('svc-pretreat', { completionProfile: { category: 'termite', serviceKey: 'termite_pretreatment', findingsType: 'termite_treatment' } })];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK('svc-pretreat')));
  expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument();
});

it('opens the inspection short form, with the credit where offered, and its Full form', async () => {
  rows = [row('svc-insp', { inspectionCreditAvailable: true, completionProfile: { category: 'inspection', serviceKey: 'termite_inspection', findingsType: 'termite_inspection' } })];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
  expect(await screen.findByText('Inspection sheet for svc-insp with credit')).toBeInTheDocument();
  expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Inspection full form' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK('svc-insp')));
});

it('opens the trapping short form, and its Full form', async () => {
  rows = [row('svc-trap', { serviceType: 'Rodent Trapping Service', completionProfile: { category: 'rodent', serviceKey: 'rodent_trapping', findingsType: 'rodent_trapping' } })];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
  expect(await screen.findByText('Trapping sheet for svc-trap with payment')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Trapping full form' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK('svc-trap')));
});

it('opens the mosquito short form for a plan visit, and its Full form', async () => {
  rows = [row('svc-mosq', { serviceType: 'Mosquito Control', completionProfile: { category: 'mosquito', serviceKey: 'mosquito_monthly', findingsType: null } })];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Project Report/ }));
  expect(await screen.findByText('Mosquito sheet for svc-mosq')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Mosquito full form' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK('svc-mosq')));
});
