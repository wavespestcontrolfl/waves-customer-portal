// @vitest-environment jsdom
// Customers audit 2026-12-19: the customer record asks every question in the
// shared confirm step. Cancel and Escape answer no: nothing is charged, sent,
// recorded, cancelled or deleted, and only the question closes.
// Synthetic names, numbers and links only.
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

const response = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
}));

const SIGNED = {
  id: 'contract-1', contractType: 'autopay_authorization', title: 'Auto Pay authorization', status: 'signed',
  signedAt: '2026-12-01T15:00:00Z', createdAt: '2026-12-01T15:00:00Z',
};
const DETAIL = {
  customer: {
    id: 'customer-a', firstName: 'Avery', lastName: 'Customer', phone: '9415550188', email: 'avery@example.invalid',
    address: { line1: '1 Main St', line2: null, city: 'Naples', state: 'FL', zip: '34102' },
    active: true, monthlyRate: 55, tier: 'Silver', billingMode: 'monthly_membership',
  },
  notificationPrefs: {}, preferences: {}, healthScore: {},
  invoices: [], cards: [], paymentMethodConsents: [], contracts: [SIGNED], photos: [],
  customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
  payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
};
const SETUP_FEE = { error: 'This plan owes a setup fee.', setupFeeRequired: true, setupFeeAmount: 99 };
const NOTICED = { error: 'Amount differs.', code: 'RENEWAL_AMOUNT_NOTICED', noticedAmount: 500, chargedAmount: 600 };

let calls;
let creditReply;
function installFetch(refusal) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn((url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const path = String(url).split('?')[0];
    if (method !== 'GET') calls.push(`${method} ${path.split('/customer-a').pop()}`);
    if (method === 'POST' && /\/annual-prepay(-invoice)?$/.test(path)) return response(refusal, 409);
    if (path.endsWith('/customer-a') && method === 'GET') return response(DETAIL);
    if (path.endsWith('/autopay-state')) return response({ state: 'active' });
    if (path.endsWith('/collection-holds')) return response({ holds: [] });
    if (path.endsWith('/services/dropdown')) return response([]);
    if (path.endsWith('/credits')) return method === 'POST' ? creditReply : response({ balance: 0, ledger: [] });
    return response({});
  }));
}

async function openRecord(initialTab) {
  const onClose = vi.fn();
  render(<Customer360ProfileV2 customerId="customer-a" onClose={onClose} initialTab={initialTab} />);
  await screen.findAllByText('Avery Customer');
  return onClose;
}
const tap = async (name) => fireEvent.click((await screen.findAllByRole('button', { name }))[0]);
async function submitPrepay(openName, dialogName, amountName, submitName) {
  await tap(openName);
  const dialog = await screen.findByRole('dialog', { name: dialogName });
  fireEvent.change(within(dialog).getByRole('spinbutton', { name: new RegExp(`^${amountName}`) }), { target: { value: '600' } });
  const submit = within(dialog).getByRole('button', { name: submitName });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
}
const recordPayment = () => submitPrepay('Record collected payment', 'Record collected annual prepay', 'Amount collected', 'Create paid annual term');
const sendInvoice = () => submitPrepay('Send prepay invoice', 'Send annual prepay invoice', 'Invoice amount', 'Create & send invoice');

describe('Customer record confirm steps', () => {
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

  // [what, tab, start, question, yes button, requests before the answer, the request a yes sends]
  const STEPS = [
    ['Charge now', 'billing', () => tap(/^Charge now/), 'Charge now?', 'Charge $55.00', [], 'POST /charge-now'],
    ['a texted Auto Pay link', 'contracts', () => tap('Text Auto Pay link'), 'Text Auto Pay link', 'Text the link', [], 'POST /autopay-setup-link'],
    ['an emailed Auto Pay link', 'contracts', () => tap('Email Auto Pay link'), 'Email Auto Pay link', 'Email the link', [], 'POST /autopay-setup-link'],
    ['a cancelled contract', 'contracts', () => tap('Cancel contract'), 'Cancel contract', 'Cancel contract', [], 'POST /api/admin/contracts/contract-1/cancel'],
    ['a deleted customer', 'overview', async () => { await tap('Edit customer'); await tap('Delete customer'); }, 'Delete customer', 'Delete customer', [], 'DELETE '],
    ['a setup fee on a recorded prepay', 'billing', recordPayment, 'Include bait station setup', 'Record with setup', ['POST /annual-prepay'], 'POST /annual-prepay', SETUP_FEE],
    ['a setup fee on a prepay invoice', 'billing', sendInvoice, 'Add bait station setup', 'Add $99.00 setup', ['POST /annual-prepay-invoice'], 'POST /annual-prepay-invoice', SETUP_FEE],
    ['a changed renewal amount on a recorded prepay', 'billing', recordPayment, 'Confirm renewal amount', 'Record this amount', ['POST /annual-prepay'], 'POST /annual-prepay', NOTICED],
    ['a changed renewal amount on a prepay invoice', 'billing', sendInvoice, 'Confirm renewal amount', 'Send with this amount', ['POST /annual-prepay-invoice'], 'POST /annual-prepay-invoice', NOTICED],
  ];
  const question = (title) => waitFor(() => {
    const open = screen.getAllByRole('dialog', { name: title });
    return open[open.length - 1];
  });

  it.each(STEPS)('asks before %s, and the way out sends nothing', async (_what, tab, start, title, _yes, before, _sent, refusal) => {
    installFetch(refusal);
    await openRecord(tab);
    await start();
    const step = await question(title);
    expect(calls).toEqual(before);
    fireEvent.click(within(step).getByRole('button', { name: /^(Cancel|Keep it)$/ }));
    await waitFor(() => expect(step).not.toBeInTheDocument());
    expect(calls).toEqual(before);
  });

  it.each(STEPS)('sends %s once after a yes', async (_what, tab, start, title, yes, before, sent, refusal) => {
    installFetch(refusal);
    await openRecord(tab);
    await start();
    fireEvent.click(within(await question(title)).getByRole('button', { name: yes }));
    await waitFor(() => expect(calls).toEqual([...before, sent]));
  });

  it('keeps the credit form open, with no way out, until its save is answered', async () => {
    let answerSave;
    creditReply = new Promise((resolve) => { answerSave = resolve; });
    installFetch();
    await openRecord('billing');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Issue credit' })).toBeEnabled());
    await tap('Issue credit');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Amount' }), { target: { value: '25' } });
    await tap('Add credit to Avery Customer');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    answerSave(await response({ success: true }));
    await waitFor(() => expect(cancel).not.toBeInTheDocument());
    expect(calls).toEqual(['POST /credits']);
  });

  it('shows a credit the server refused as a repeat, and reloads the credits it already booked', async () => {
    creditReply = response({ error: 'This same credit was booked less than 2 minutes ago, so it was not booked again.' }, 409);
    installFetch();
    await openRecord('billing');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Issue credit' })).toBeEnabled());
    const creditReads = () => fetch.mock.calls.filter(([url, init = {}]) => (
      String(url).split('?')[0].endsWith('/credits') && (init.method || 'GET').toUpperCase() === 'GET'
    )).length;
    const readsBefore = creditReads();
    await tap('Issue credit');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Amount' }), { target: { value: '25' } });
    await tap('Add credit to Avery Customer');
    expect(await screen.findByText(/booked less than 2 minutes ago/)).toBeInTheDocument();
    await waitFor(() => expect(creditReads()).toBeGreaterThan(readsBefore));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(calls).toEqual(['POST /credits']);
  });

  it('closes only the question on Escape: the form and the record stay open', async () => {
    installFetch();
    const onClose = await openRecord('overview');
    await tap('Edit customer');
    await tap('Delete customer');
    const step = await question('Delete customer');
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(step).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Edit customer' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});
