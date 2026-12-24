// @vitest-environment jsdom
// GATE_TECH_PRICE_CHANGES (owner 2026-12-23): Edit on a visit opens the price for a technician and the whole
// appointment for the office, and a technician's save lands back on the visit with the new price.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: () => null,
  RescheduleModal: () => null,
  EditServiceModal: ({ service }) => <div>Edit appointment form for {service.id}</div>,
  ProtocolPanel: () => null,
  completionResumeOwed: () => false,
}));
vi.mock('../../components/schedule/MobileDispatchList', () => ({
  default: ({ services = [], onViewDetails, onEdit }) => <div>
    {services.map((service) => <button key={service.id} aria-label={`Open ${service.id}`} onClick={() => (onViewDetails || onEdit)(service)}>Visit</button>)}
  </div>,
}));
vi.mock('../../components/schedule/MobileAppointmentDetailSheet', () => ({
  default: ({ service, adminActions, canEditPrice, onEdit }) => (
    <div>
      Details ${service.estimatedPrice}
      {[adminActions, canEditPrice].includes(true) && <button type="button" onClick={() => onEdit(service)}>Edit</button>}
    </div>
  ),
}));
vi.mock('../../components/schedule/MobileServiceEditModal', () => ({
  default: ({ service, priceOnly, onSaved }) => <button type="button" onClick={onSaved}>{priceOnly ? 'Price sheet' : 'Service sheet'} for {service.id}</button>,
}));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => null }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));

let price;
function mount(role, techPriceChanges) {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-1', role }));
  vi.mocked(adminFetch).mockImplementation(async () => ({
    services: [{ id: 'svc-1', customerName: 'Fixture One', serviceType: 'Rodent Inspection', status: 'completed', technicianId: 'staff-1', scheduledDate: '2026-09-12', estimatedPrice: price, customerAskedTime: null }],
    technicians: [], techSummary: [], products: [], types: [], techPriceChanges,
  }));
  render(<MemoryRouter initialEntries={['/admin/dispatch?date=2026-09-12']}><DispatchPageV2 activeTab="board" /></MemoryRouter>);
}
const openVisit = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open svc-1' })); await screen.findByText(/^Details/); };

beforeEach(() => {
  price = 135;
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); });

it('a technician edits the price alone, then sees the new price on the visit', async () => {
  mount('technician', true);
  await openVisit();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  price = 110;
  fireEvent.click(await screen.findByRole('button', { name: 'Price sheet for svc-1' }));
  expect(await screen.findByText(/Details \$110/)).toBeInTheDocument();
});

it('a technician has no Edit while price changes are off', async () => {
  mount('technician', false);
  await openVisit();
  expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
});

it('the office still edits the whole appointment', async () => {
  mount('admin', true);
  await openVisit();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(await screen.findByText('Edit appointment form for svc-1')).toBeInTheDocument();
  expect(screen.queryByText(/Price sheet/)).not.toBeInTheDocument();
});
