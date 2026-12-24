// @vitest-environment jsdom
// The termite short forms on admin Dispatch: an eligible visit opens it,
// Full form opens CompletionPanel, and an unpaid invoice opens the payment step
// (Codex P2 on #10582).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchPageV2 from './DispatchPageV2';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock('./SchedulePage', () => ({
  CompletionPanel: ({ service }) => <div>Completion panel for {service.id}</div>,
  RescheduleModal: () => null,
  EditServiceModal: () => null,
  ProtocolPanel: () => null,
  completionResumeOwed: () => false,
}));
vi.mock('../../components/tech/FastCompleteTermiteTreatmentSheet', () => ({
  default: ({ service, onCompleted, onFullForm }) => (
    <div>
      Termite sheet for {service.id} <span data-testid="sheet-phone">{service.customerPhone}</span>
      <button type="button" onClick={() => onCompleted({ invoiceId: 'inv-fixture', invoiceToken: 'tok-fixture', invoiceTotal: 85, invoicePaymentActionRequired: true })}>Sheet completed unpaid</button>
      <button type="button" onClick={() => onCompleted({ invoiceId: 'inv-fixture', invoiceToken: 'tok-fixture', invoiceTotal: 85, invoiceStatus: 'paid' })}>Sheet completed paid</button>
      <button type="button" onClick={onFullForm}>Sheet full form</button>
    </div>
  ),
}));
vi.mock('../../components/tech/FastCompleteRodentTrappingSheet', () => ({
  default: ({ service, onFullForm }) => <div>Trapping sheet for {service.id}<button type="button" onClick={onFullForm}>Trapping full form</button></div>,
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
vi.mock('../../components/schedule/MobileDispatchList', () => ({ default: ({ services = [], onEdit }) => <div>
  {services.map((service) => <button key={service.id} aria-label={`Open mobile ${service.id}`} onClick={() => onEdit(service)}>Mobile visit</button>)}
</div> }));
vi.mock('../../components/schedule/MobilePaymentSheet', () => ({
  default: ({ invoiceId, service }) => <div>Payment sheet for {invoiceId} ({service?.id || 'no service'})</div>,
}));
vi.mock('../../components/schedule/MobileDayStrip', () => ({ default: () => <div>Day strip</div> }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false, useFeatureFlagReady: () => ({ enabled: false, ready: true, known: true }) }));

const visit = (id, overrides = {}) => ({
  id,
  customerName: `Fixture ${id}`,
  address: '100 Example Lane',
  serviceType: 'Termite Trenching Service',
  status: 'on_site',
  scheduledDate: '2026-09-12',
  propertyId: null,
  completionProfile: { category: 'termite', serviceKey: 'termite_trenching', findingsType: 'termite_treatment' },
  ...overrides,
});

function mount(services, path = '/admin/dispatch?date=2026-09-12') {
  vi.mocked(adminFetch).mockImplementation(async (url) => (
    url === '/admin/dispatch/products/catalog'
      ? { products: [] }
      : { services, technicians: [], techSummary: [], products: [], types: [] }
  ));
  return render(<MemoryRouter initialEntries={[path]}><DispatchPageV2 activeTab="board" /></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ alerts: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('Dispatch completion routing for termite treatments', () => {
  it('opens the sheet, not CompletionPanel, for an eligible open visit', async () => {
    mount([visit('svc-termite-on', { customerPhone: '+19415550100' })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-termite-on' }));
    expect(await screen.findByText('Termite sheet for svc-termite-on')).toBeInTheDocument();
    expect(screen.getByTestId('sheet-phone')).toHaveTextContent('+19415550100');
    expect(screen.queryByText(/Completion panel/)).not.toBeInTheDocument();
  });

  it('sends the sheet\'s full-form escape to CompletionPanel for that visit', async () => {
    mount([visit('svc-termite-escape')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-termite-escape' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sheet full form' }));
    expect(await screen.findByText('Completion panel for svc-termite-escape')).toBeInTheDocument();
    expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument();
  });

  it('hands an unpaid invoice to the payment sheet, like a CompletionPanel completion', async () => {
    mount([visit('svc-termite-unpaid')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-termite-unpaid' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sheet completed unpaid' }));
    expect(await screen.findByText('Payment sheet for inv-fixture (svc-termite-unpaid)')).toBeInTheDocument();
    expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument();
  });

  it('opens no payment sheet when the invoice is already paid', async () => {
    mount([visit('svc-termite-paid')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-termite-paid' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sheet completed paid' }));
    await waitFor(() => expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument());
    expect(screen.queryByText(/Payment sheet/)).not.toBeInTheDocument();
  });

  it('opens no second payment sheet for an invoice the visit already sent', async () => {
    mount([visit('svc-termite-sent', { completionInvoiceAlreadySent: true, invoicedVisitFastCompleteEnabled: true })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-termite-sent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sheet completed unpaid' }));
    await waitFor(() => expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument());
    expect(screen.queryByText(/Payment sheet/)).not.toBeInTheDocument();
  });
});

describe('Dispatch completion routing for termite inspections', () => {
  const inspection = (id, overrides = {}) => visit(id, {
    serviceType: 'Termite Inspection Service', completionProfile: { category: 'inspection', serviceKey: 'termite_inspection', findingsType: 'termite_inspection' }, ...overrides,
  });
  const openVisit = async (row) => { mount([row]); fireEvent.click(await screen.findByRole('button', { name: `Open mobile ${row.id}` })); };

  it('opens the inspection sheet, with the credit only where the full form offers it, and its Full form', async () => {
    await openVisit(inspection('svc-insp', { inspectionCreditAvailable: true }));
    expect(await screen.findByText('Inspection sheet for svc-insp with credit')).toBeInTheDocument();
    expect(screen.queryByText(/Termite sheet/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Inspection full form' }));
    expect(await screen.findByText('Completion panel for svc-insp')).toBeInTheDocument();
    cleanup();
    await openVisit(inspection('svc-plain'));
    expect(await screen.findByText('Inspection sheet for svc-plain')).toBeInTheDocument();
  });

  it('hands an unpaid invoice to the payment sheet', async () => {
    await openVisit(inspection('svc-insp-unpaid'));
    fireEvent.click(await screen.findByRole('button', { name: 'Inspection completed unpaid' }));
    expect(await screen.findByText('Payment sheet for inv-fixture (svc-insp-unpaid)')).toBeInTheDocument();
  });
});

it('opens the trapping sheet for a trapping visit, and its Full form', async () => {
  mount([visit('svc-trap', { serviceType: 'Rodent Trapping Service', completionProfile: { category: 'rodent', serviceKey: 'rodent_trapping', findingsType: 'rodent_trapping' } })]);
  fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-trap' }));
  expect(await screen.findByText('Trapping sheet for svc-trap')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Trapping full form' }));
  expect(await screen.findByText('Completion panel for svc-trap')).toBeInTheDocument();
});

it('opens the mosquito sheet for a mosquito plan visit, and its Full form', async () => {
  mount([visit('svc-mosq', { serviceType: 'Mosquito Control', completionProfile: { category: 'mosquito', serviceKey: 'mosquito_monthly', findingsType: null } })]);
  fireEvent.click(await screen.findByRole('button', { name: 'Open mobile svc-mosq' }));
  expect(await screen.findByText('Mosquito sheet for svc-mosq')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Mosquito full form' }));
  expect(await screen.findByText('Completion panel for svc-mosq')).toBeInTheDocument();
});
