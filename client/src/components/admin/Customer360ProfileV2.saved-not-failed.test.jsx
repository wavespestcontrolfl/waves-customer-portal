// @vitest-environment jsdom
// Customers audit 2026-12-19: work the server has already done (a prepay, a
// charge, a sent document) never reads as failed, and its answer shows where
// the office tapped. Synthetic names, numbers and links only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Customer360ProfileV2 from './Customer360ProfileV2';

// The record's header links need a router.
const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('./CallBridgeLink', () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

const SAVED = 'The change was saved. Refresh this record to see it.';

function response(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

const document = (over = {}) => ({
  id: 'doc-1', contractType: 'document_template', title: 'Sample agreement', status: 'sent',
  createdAt: '2026-12-01T15:00:00Z', ...over,
});

function detail({ customer, ...over }) {
  return {
    customer: {
      id: 'customer-a', firstName: 'Avery', lastName: 'Customer', phone: '9415550188', email: 'avery@example.invalid',
      address: { line1: '1 Main St', line2: null, city: 'Naples', state: 'FL', zip: '34102' },
      active: true, monthlyRate: 55, tier: 'Silver', billingMode: 'per_application', ...customer,
    },
    notificationPrefs: {}, preferences: {}, healthScore: {},
    invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
    customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
    payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
    ...over,
  };
}

// state.refreshFails turns every later read of the record into a 503.
function installFetch({ record = {}, routes = {} } = {}) {
  const state = { refreshFails: false, calls: [] };
  vi.stubGlobal('fetch', vi.fn((url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const path = String(url).split('?')[0];
    state.calls.push({ method, path, body: init.body });
    const key = Object.keys(routes).find((route) => {
      const [verb, ending] = route.split(' ');
      return verb === method && path.endsWith(ending);
    });
    if (key) return routes[key](init);
    if (path.endsWith('/customer-a') && method === 'GET') {
      return state.refreshFails ? response({ error: 'Profile unavailable' }, 503) : response(detail(record));
    }
    if (path.endsWith('/autopay-state')) return response({ state: 'active' });
    if (path.endsWith('/services/dropdown')) return response([]);
    return response({});
  }));
  state.posts = (ending) => state.calls.filter((call) => call.method === 'POST' && call.path.endsWith(ending));
  state.reads = () => state.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/customer-a'));
  return state;
}

async function openRecord(initialTab) {
  render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab={initialTab} />);
  await screen.findAllByText('Avery Customer');
}

async function submitPrepay(openName, dialogName, amountName, submitName) {
  fireEvent.click(screen.getAllByRole('button', { name: openName })[0]);
  const dialog = await screen.findByRole('dialog', { name: dialogName });
  fireEvent.change(within(dialog).getByRole('spinbutton', { name: new RegExp(`^${amountName}`) }), { target: { value: '600' } });
  const submit = within(dialog).getByRole('button', { name: submitName });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
}

describe('Saved work on the customer record never reads as failed', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'test-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('closes the prepay form once the payment is recorded, even when the re-read fails', async () => {
    const state = installFetch({ routes: { 'POST /annual-prepay': () => { state.refreshFails = true; return response({ success: true }, 201); } } });
    await openRecord('billing');
    await submitPrepay('Record collected payment', 'Record collected annual prepay', 'Amount collected', 'Create paid annual term');
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /prepay/i })).not.toBeInTheDocument();
    expect(state.posts('/annual-prepay')).toHaveLength(1);
  });

  it('closes the prepay invoice form when the invoice exists but could not be sent', async () => {
    const state = installFetch({ routes: { 'POST /annual-prepay-invoice': () => response({ success: true, delivery: { ok: false, error: 'No mobile number' } }, 201) } });
    await openRecord('billing');
    const before = state.reads().length;
    await submitPrepay('Send prepay invoice', 'Send annual prepay invoice', 'Invoice amount', 'Create & send invoice');
    expect(await screen.findByText('Invoice created, but delivery failed: No mobile number. Open Invoices to resend.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /prepay/i })).not.toBeInTheDocument();
    expect(state.posts('/annual-prepay-invoice')).toHaveLength(1);
    await waitFor(() => expect(state.reads().length).toBe(before + 1));
  });

  it.each([
    ['the answer was lost', { ok: false, code: 'OUTCOME_UNCERTAIN', error: 'Bad gateway' }, 'Bad gateway'],
    ['the server says it is not sure', { ok: false, code: 'INVOICE_DELIVERY_OUTCOME_UNCERTAIN', error: 'No answer yet' }, 'No answer yet'],
    ['the text could not be confirmed', { ok: false, sms: { ok: false, deliveryOutcome: 'uncertain', error: 'No answer from the carrier' } }, 'No answer from the carrier'],
  ])('does not say to resend a prepay invoice when %s', async (_what, delivery, reason) => {
    installFetch({ routes: { 'POST /annual-prepay-invoice': () => response({ success: true, delivery }, 201) } });
    await openRecord('billing');
    await submitPrepay('Send prepay invoice', 'Send annual prepay invoice', 'Invoice amount', 'Create & send invoice');
    expect(await screen.findByText(`Invoice created, but it may already have gone out (${reason}). Check it in Invoices before sending it again.`)).toBeInTheDocument();
  });

  it('says a prepay invoice went out when only the record of it failed', async () => {
    const error = 'The invoice went out, but the app could not record it as sent. Check the invoice by hand and do not send it again.';
    installFetch({ routes: { 'POST /annual-prepay-invoice': () => response({ success: true, delivery: { ok: false, code: 'INVOICE_DELIVERY_RECORD_FAILED', error } }, 201) } });
    await openRecord('billing');
    await submitPrepay('Send prepay invoice', 'Send annual prepay invoice', 'Invoice amount', 'Create & send invoice');
    expect(await screen.findByText(`Invoice created. ${error}`)).toBeInTheDocument();
  });

  it('re-reads the record after Charge now, and keeps the result when that read fails', async () => {
    const state = installFetch({ routes: { 'POST /charge-now': () => { state.refreshFails = true; return response({ payment: { status: 'paid', amount: '55.00' } }); } } });
    await openRecord('billing');
    const before = state.reads().length;
    fireEvent.click(await screen.findByRole('button', { name: /^Charge( |$)/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Charge now?' })).getByRole('button', { name: /^Charge \$55\.00/ }));
    expect(await screen.findByText('Payment $55.00 completed')).toBeInTheDocument();
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    expect(state.reads().length).toBe(before + 1);
    expect(state.posts('/charge-now')).toHaveLength(1);
  });

  it('says Bill-To was saved when only the re-read fails', async () => {
    const state = installFetch({ routes: {
      'GET /admin/payers': () => response({ payers: [{ id: 7, display_name: 'Sample Manager' }] }),
      'PUT /customer-a': () => { state.refreshFails = true; return response({ success: true }); },
    } });
    await openRecord('contacts');
    await screen.findByRole('option', { name: 'Sample Manager' });
    fireEvent.change(screen.getByLabelText('Default bill-to'), { target: { value: '7' } });
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
  });

  it('never shows "Customer pays" for a customer whose payer is not in the list', async () => {
    installFetch({ record: { customer: { payerId: 412 } }, routes: { 'GET /admin/payers': () => response({ payers: [{ id: 7, display_name: 'Sample Manager' }] }) } });
    await openRecord('contacts');
    await screen.findByRole('option', { name: 'Sample Manager' });
    expect(screen.getByLabelText('Default bill-to')).toHaveDisplayValue('Assigned payer (not in this list)');
  });

  it('asks for the billing email when only a contact name is typed, because the server drops the name', async () => {
    const state = installFetch();
    await openRecord('contacts');
    fireEvent.change(screen.getByLabelText('Billing contact name'), { target: { value: 'Sample Landlord' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Add the billing recipient email. A name alone is not saved.')).toBeInTheDocument();
    expect(state.calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('reports a sent document in its own card when only the re-read fails', async () => {
    const state = installFetch({
      record: { contracts: [document(), document({ id: 'doc-2', title: 'Other agreement' })] },
      routes: { 'POST /send-email': () => { state.refreshFails = true; return response({ ok: true, signingUrl: 'https://example.invalid/sign/1' }); } },
    });
    await openRecord('contracts');
    const card = (await screen.findByText('Sample agreement')).closest('article');
    fireEvent.click(within(card).getByRole('button', { name: 'Email' }));
    expect(await within(card).findByText('Email sent with a fresh document link.')).toBeInTheDocument();
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
    expect(within(card).getByText('https://example.invalid/sign/1')).toBeInTheDocument();
    expect(screen.getAllByText('https://example.invalid/sign/1')).toHaveLength(1);
    expect(state.posts('/send-email')).toHaveLength(1);
  });

  it('never leaves one contract\'s link in another contract\'s card', async () => {
    installFetch({
      record: { contracts: [document(), document({ id: 'doc-2', title: 'Other agreement' })] },
      routes: {
        'POST /doc-1/share-link': () => response({ signingUrl: 'https://example.invalid/sign/1' }),
        'POST /doc-2/share-link': () => response({ error: 'Link refused' }, 409),
      },
    });
    await openRecord('contracts');
    const first = (await screen.findByText('Sample agreement')).closest('article');
    const second = screen.getByText('Other agreement').closest('article');
    fireEvent.click(within(first).getByRole('button', { name: 'Link' }));
    expect(await within(first).findByText('https://example.invalid/sign/1')).toBeInTheDocument();
    await waitFor(() => expect(within(second).getByRole('button', { name: 'Link' })).toBeEnabled());
    fireEvent.click(within(second).getByRole('button', { name: 'Link' }));
    expect(await within(second).findByText('Link refused')).toBeInTheDocument();
    expect(screen.queryByText('https://example.invalid/sign/1')).not.toBeInTheDocument();
  });

  it('never says a link was copied when the browser cannot copy', async () => {
    installFetch({
      record: { contracts: [document()] },
      routes: { 'POST /share-link': () => response({ signingUrl: 'https://example.invalid/sign/1' }) },
    });
    await openRecord('contracts');
    const card = (await screen.findByText('Sample agreement')).closest('article');
    fireEvent.click(within(card).getByRole('button', { name: 'Link' }));
    fireEvent.click(await within(card).findByRole('button', { name: 'Copy' }));
    expect(await within(card).findByText('Could not copy. Select the link above and copy it.')).toBeInTheDocument();
    expect(screen.queryByText(/copied/)).not.toBeInTheDocument();
  });

  it('offers no Cancel on a contract that is already voided', async () => {
    installFetch({ record: { contracts: [document({ status: 'voided' })] } });
    await openRecord('contracts');
    const card = (await screen.findByText('Sample agreement')).closest('article');
    expect(within(card).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('locks the Auto Pay form while an unsigned request is open, because a new link ignores it', async () => {
    installFetch({ record: {
      cards: [{ id: 'pm-1', card_brand: 'visa', last_four: '4242' }],
      contracts: [{ id: 'auto-1', contractType: 'autopay_authorization', status: 'sent', createdAt: '2026-12-01T15:00:00Z' }],
    } });
    await openRecord('contracts');
    fireEvent.click(await screen.findByText('Auto Pay authorization', { selector: 'strong' }));
    expect(screen.getByLabelText('Renewal date')).toBeDisabled();
    expect(screen.getByText('An unsigned request is open. Cancel it in Contract history to change these details.')).toBeInTheDocument();
  });

  it('names a saved bank account by its bank', async () => {
    installFetch({ record: { cards: [{ id: 'pm-2', method_type: 'us_bank_account', bank_name: 'Sample Bank', bank_last_four: '6789' }] } });
    await openRecord('billing');
    expect(await screen.findByText('Sample Bank ending 6789')).toBeInTheDocument();
  });

  it('shows the billing arrangement the server works out, not a guess from the plan name', async () => {
    installFetch({ record: { customer: { billingMode: null, tier: 'One-Time', billingLane: 'per_visit' } } });
    await openRecord('billing');
    expect(await screen.findByLabelText('Pays')).toHaveDisplayValue('Per visit (not set)');
  });
});
