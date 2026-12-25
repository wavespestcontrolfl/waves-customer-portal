// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Form1099Tab from './Form1099Tab.jsx';
import { etParts } from '../../../lib/timezone';

// Locked-down behaviors: payees with
// their status, how-paid words and the footers; a payee expands to its
// payments; a changed year re-reads; a failed read shows the server's message.

configure({ asyncUtilTimeout: 10000 });

const LAST_YEAR = etParts().year - 1;

let calls;
let list;
let listError;

function json(body, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body };
}

beforeEach(() => {
  calls = [];
  listError = null;
  list = {
    year: LAST_YEAR, threshold: 2000, due_date: `${LAST_YEAR + 1}-02-01`,
    payees: [
      {
        key: 'pat-example', name: 'Pat Example', total: 3500, count: 2, channels: ['zelle', 'check'], lines: ['11'], needs_1099: true, unclear_method: false,
        payments: [
          { expense_id: 'e1', date: `${LAST_YEAR}-03-04`, amount: 2000, channel: 'zelle', line: '11', category: 'contract_labor', text: 'ZELLE TO PAT EXAMPLE' },
          { expense_id: 'e2', date: `${LAST_YEAR}-05-09`, amount: 1500, channel: 'check', line: '11', category: 'contract_labor', text: 'CHECK 1042' },
        ],
      },
      {
        key: 'lee-sample', name: 'Lee Sample', total: 900, count: 1, channels: ['unknown'], lines: ['17'], needs_1099: false, unclear_method: true,
        payments: [{ expense_id: 'e3', date: `${LAST_YEAR}-07-15`, amount: 900, channel: 'unknown', line: '17', category: 'legal_professional', text: 'CONSULT FEE' }],
      },
    ],
    left_out: { count: 3, total: 410.5, by_channel: { card: { count: 2, total: 300 }, debit_card: { count: 1, total: 110.5 }, platform: { count: 0, total: 0 } } },
    inbox_pending: { count: 2, total: 640 },
    notes: ['Payments to corporations are usually exempt.'],
  };
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    if (u.includes('/worksheets/1099/payee')) return json({ ok: true });
    if (u.includes('/worksheets/1099')) return listError ? json({ error: listError }, false) : json(list);
    return json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const listCalls = () => calls.filter((c) => c.url.includes('/worksheets/1099'));

it('reads last year by default and shows the payees, statuses, how paid words and footers', async () => {
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  expect(listCalls()[0].url).toContain(`year=${LAST_YEAR}`);
  expect(screen.getByTestId('summary')).toHaveTextContent(`Threshold $2,000.00 per person · 1099-NEC due Feb 1, ${LAST_YEAR + 1}`);
  const pat = screen.getByText('Pat Example').closest('tr');
  expect(pat).toHaveTextContent('$3,500.00');
  expect(pat).toHaveTextContent('Zelle, Check');
  expect(pat).toHaveTextContent('Needs a 1099-NEC');
  const lee = screen.getByText('Lee Sample').closest('tr');
  expect(lee).toHaveTextContent('Not clear');
  expect(lee).toHaveTextContent('Under $2,000.00');
  expect(lee).toHaveTextContent('Check how you paid');
  expect(lee).not.toHaveTextContent('Needs a 1099-NEC');
  expect(screen.getByText('Left out: 3 card, debit card or platform payments ($410.50). The card network or the platform files a 1099-K for those.')).toBeInTheDocument();
  expect(screen.getByText('2 Zelle, Venmo, Cash App or Wise payments ($640.00) still wait in the Inbox. Book the helper payments as contract labor to complete this list.')).toBeInTheDocument();
  expect(screen.getByText('Payments to corporations are usually exempt.')).toBeInTheDocument();
});

it('omits the left-out and Inbox lines when their counts are 0', async () => {
  list = { ...list, left_out: { count: 0, total: 0, by_channel: {} }, inbox_pending: { count: 0, total: 0 }, notes: [] };
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  expect(screen.queryByText(/Left out:/)).toBeNull();
  expect(screen.queryByText(/still wait in the Inbox/)).toBeNull();
});

it('expanding a payee lists its payments and hiding closes them', async () => {
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  expect(screen.queryByTestId('payments-pat-example')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Show payments' })[0]);
  const box = await screen.findByTestId('payments-pat-example');
  expect(box).toHaveTextContent('Mar 4, ' + LAST_YEAR);
  expect(box).toHaveTextContent('$2,000.00');
  expect(box).toHaveTextContent('Zelle');
  expect(box).toHaveTextContent('Contract labor');
  expect(box).toHaveTextContent('ZELLE TO PAT EXAMPLE');
  expect(box).toHaveTextContent('CHECK 1042');
  fireEvent.click(screen.getByRole('button', { name: 'Hide payments' }));
  expect(screen.queryByTestId('payments-pat-example')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Show payments' })[1]);
  expect(await screen.findByTestId('payments-lee-sample')).toHaveTextContent('Legal and professional');
});

it('a payment that names no person shows its own line marked unresolved', async () => {
  list.payees.push({
    key: 'unresolved:e9', name: 'Check 1043 (payee not in the bank text)', unresolved: true, total: 1100, count: 1, channels: ['check'], lines: ['11'], needs_1099: false, unclear_method: false,
    payments: [{ expense_id: 'e9', date: `${LAST_YEAR}-08-01`, amount: 1100, channel: 'check', line: '11', category: 'contract_labor', text: 'Check 1043' }],
  });
  render(<Form1099Tab />);
  expect(await screen.findByText('Check 1043 (payee not in the bank text)')).toBeInTheDocument();
  expect(screen.getAllByText('Payee not in the bank text: check who you paid')).toHaveLength(1);
});

it('changing the year reads the new year', async () => {
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  fireEvent.change(screen.getByLabelText('Year'), { target: { value: String(LAST_YEAR - 1) } });
  await waitFor(() => expect(listCalls().some((c) => c.url.includes(`year=${LAST_YEAR - 1}`))).toBe(true));
});

it('shows the empty state when no payee needs a check', async () => {
  list = { ...list, payees: [] };
  render(<Form1099Tab />);
  await screen.findByText(`No contract labor or legal and professional payments for ${LAST_YEAR} that need a 1099 check.`);
});

it('a failed read shows the server error text', async () => {
  listError = 'the 1099 list needs a year from 2024';
  render(<Form1099Tab />);
  await screen.findByText('the 1099 list needs a year from 2024');
  expect(screen.queryByText('Pat Example')).toBeNull();
});

it('shows 1099-MISC rent payees and saves W-9/filing status via PUT', async () => {
  list = {
    ...list,
    misc_payees: [{
      key: 'jordan landlord',
      name: 'Jordan Landlord',
      form_type: '1099-MISC',
      box: 'Box 1 (Rents)',
      total: 3500,
      count: 7,
      channels: ['zelle'],
      lines: ['20b'],
      needs_1099: true,
      exempt_corp: false,
      filing_required: true,
      unclear_method: false,
      tracking: { display_name: null, entity_type: 'unknown', w9_status: 'needed', w9_received_on: null, filed_on: null, notes: null },
      payments: [{ expense_id: 'r1', date: `${LAST_YEAR}-06-01`, amount: 500, channel: 'zelle', line: '20b', category: 'Rent', text: 'ZELLE TO JORDAN LANDLORD' }],
    }],
  };
  render(<Form1099Tab />);
  await screen.findByText('1099-MISC Box 1 (Rents)');
  const row = screen.getByText('Jordan Landlord').closest('tr');
  expect(row).toHaveTextContent('Needs a 1099-MISC');
  const trackBtns = screen.getAllByRole('button', { name: 'Track W-9' });
  fireEvent.click(trackBtns[trackBtns.length - 1]);
  fireEvent.change(screen.getByLabelText('W-9 status for Jordan Landlord'), { target: { value: 'requested' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save W-9 / filing' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url.includes('/worksheets/1099/payee'))).toBe(true));
  const putCall = calls.find((c) => c.method === 'PUT');
  expect(putCall.body).toMatchObject({
    tax_year: LAST_YEAR,
    form_type: '1099-MISC',
    payee_key: 'jordan landlord',
    w9_status: 'requested',
  });
});

const tracked = (over) => ({ display_name: null, entity_type: 'unknown', w9_status: 'needed', w9_received_on: null, filed_on: null, notes: null, ...over });

it('under the threshold a W-9 status someone saved shows on the row; the default "needed" does not', async () => {
  // the server sends a tracking record for every payee, "needed" until someone saves another status
  list.payees[1] = { ...list.payees[1], tracking: tracked({ w9_status: 'requested' }) };
  list.payees.push({
    key: 'kim-fixture', name: 'Kim Fixture', total: 300, count: 1, channels: ['check'], lines: ['11'], needs_1099: false, unclear_method: false,
    tracking: tracked(), payments: [],
  });
  render(<Form1099Tab />);
  const lee = (await screen.findByText('Lee Sample')).closest('tr');
  expect(lee).toHaveTextContent('Under $2,000.00');
  expect(lee).toHaveTextContent('W-9 requested');
  const kim = screen.getByText('Kim Fixture').closest('tr');
  expect(kim).toHaveTextContent('Under $2,000.00');
  expect(kim).not.toHaveTextContent('W-9 needed');
});

it('over the threshold the default "W-9 needed" still shows, and an exempt corporation shows no W-9 line', async () => {
  list.payees[0] = { ...list.payees[0], tracking: tracked() };
  list.payees.push({
    key: 'sample-supply-inc', name: 'Sample Supply Inc', total: 5200, count: 3, channels: ['check'], lines: ['11'], needs_1099: true, exempt_corp: true, unclear_method: false,
    tracking: tracked({ entity_type: 'c_corp', w9_status: 'received' }), payments: [],
  });
  render(<Form1099Tab />);
  const pat = (await screen.findByText('Pat Example')).closest('tr');
  expect(pat).toHaveTextContent('W-9 needed');
  const corp = screen.getByText('Sample Supply Inc').closest('tr');
  expect(corp).toHaveTextContent('Exempt corp');
  expect(corp).not.toHaveTextContent('W-9 received');
});

it('the W-9 form has date boxes: saved dates show, a cleared date is sent as null, and the other date is kept', async () => {
  list.payees[0] = { ...list.payees[0], tracking: tracked({ w9_status: 'received', w9_received_on: `${LAST_YEAR}-10-01`, filed_on: `${LAST_YEAR + 1}-01-20` }) };
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  fireEvent.click(screen.getAllByRole('button', { name: 'Track W-9' })[0]);
  const received = screen.getByLabelText('W-9 received date for Pat Example');
  const filed = screen.getByLabelText('1099 filed date for Pat Example');
  expect(received).toHaveAttribute('type', 'date');
  expect(filed).toHaveAttribute('type', 'date');
  expect(received).toHaveValue(`${LAST_YEAR}-10-01`);
  expect(filed).toHaveValue(`${LAST_YEAR + 1}-01-20`);
  fireEvent.change(received, { target: { value: '' } });
  fireEvent.change(screen.getByLabelText('Notes for Pat Example'), { target: { value: 'asked again by email' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save W-9 / filing' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
  expect(calls.find((c) => c.method === 'PUT').body).toMatchObject({
    payee_key: 'pat-example', w9_status: 'received', w9_received_on: null, filed_on: `${LAST_YEAR + 1}-01-20`, notes: 'asked again by email',
  });
});

it('totals the payments that do not say who was paid, across both lists, and says nothing when every payee is named', async () => {
  const unnamed = (key, name, total) => ({ ...list.payees[1], key, name, total, unresolved: true, unclear_method: false });
  list.payees.push(unnamed('unresolved:e8', 'Check 1050', 1500));
  list.misc_payees = [unnamed('unresolved:e9', 'Check 1051', 700)];
  const { unmount } = render(<Form1099Tab />);
  expect(await screen.findByText('Payments that do not say who was paid: 2 ($2,200.00). Check whether one person got several.')).toBeInTheDocument();
  unmount();

  list.payees.pop();
  list.misc_payees = [];
  render(<Form1099Tab />);
  await screen.findByText('Pat Example');
  expect(screen.queryByText(/do not say who was paid/)).toBeNull();
});
