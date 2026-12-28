// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ReturnTab from './ReturnTab.jsx';
import { etParts } from '../../../lib/timezone';

// Locked-down behaviors: the
// server's lines on screen with each carry-in's source; Save year, Mark filed
// and Unmark post what they should; a failed return shows its message.

// the form renders after two fetches: a loaded machine needs more than the 1s default
configure({ asyncUtilTimeout: 10000 });

const YEAR = etParts().year;

let calls;
let detail;
let ret;
let retError;

function json(body, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body };
}

const baseRow = { tax_year: YEAR, filing_status: 'single', status: 'draft', filed_on: null, other_income: 0, estimates_paid: 0, nol_in: null, qbi_loss_in: null, sec179_carry_in: 1500, home_office_carry_in: null, notes: null };

beforeEach(() => {
  calls = [];
  retError = null;
  detail = {
    year: YEAR, exists: true, row: baseRow,
    carry_in: {
      nol: { value: 26000, source: 'prior_year', from_year: YEAR - 1, default_value: 26000, default_source: 'prior_year', default_from_year: YEAR - 1 },
      qbi_loss: { value: 0, source: 'none', from_year: null, default_value: 0, default_source: 'none', default_from_year: null },
      sec179: { value: 1500, source: 'entered', from_year: null, default_value: 700, default_source: 'prior_year', default_from_year: YEAR - 1 },
      home_office: { value: 0, source: 'none', from_year: null, default_value: 0, default_source: 'none', default_from_year: null },
    },
  };
  ret = {
    year: YEAR, filing_status: 'single', standard_deduction: 15750,
    schedule_c: [
      { line: '1', label: 'Gross receipts', amount: 150000 },
      { line: '8', label: 'Advertising', amount: 3000 },
      { line: '13', label: 'Section 179 deduction', amount: 61000 },
      { line: '31', label: 'Net profit or (loss)', amount: 65000 },
    ],
    se_tax: 9184.21, half_se_deduction: 4592.11, agi: 60407.89, nol_used: 26000, qbi_deduction: 3731.58,
    taxable_income: 14926.31, income_tax: 1552.66, additional_medicare_tax: 0, total_tax: 10736.87, estimates_paid: 2000, owed: 8736.87,
    carry_out: { nol: 0, qbi_loss: 0, sec179: 1000, home_office: 250 },
    estimates: { note: 'To be safe from the underpayment penalty, pay 100% of this year.' },
    reserve: { amount: 8736.87, months_left: 3, monthly: 2912.29, basis: 'the months left in the year' },
    warnings: [{ code: 'year_in_progress', message: 'This year is not over. These figures are to date.' }],
    fingerprint: 'fp-shown',
  };
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (u.endsWith('/return')) return retError ? json({ error: retError }, false) : json(ret);
    if (u.includes('/tax-years/') && method === 'GET') return json(detail);
    return json(detail);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows the Schedule C lines, the tax, the carryovers, the warnings and each carry-in source', async () => {
  render(<ReturnTab />);
  await screen.findByText('Schedule C line 8: Advertising');
  expect(screen.getByText('Schedule C line 13: Section 179 deduction')).toBeInTheDocument();
  expect(screen.getByText('Schedule C line 31: Net profit or (loss)')).toBeInTheDocument();
  expect(screen.getByTestId('total-tax')).toHaveTextContent('$10,736.87');
  expect(screen.getByTestId('owed')).toHaveTextContent('$8,736.87');
  expect(screen.getByText('Balance due')).toBeInTheDocument();
  expect(screen.getByTestId('carry-out')).toHaveTextContent(`Carried to ${YEAR + 1}`);
  expect(screen.getByTestId('carry-out')).toHaveTextContent('Section 179: $1,000.00');
  expect(screen.getByTestId('warnings')).toHaveTextContent('These figures are to date.');
  expect(screen.getByText(/Set aside about \$2,912.29 a month/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTestId('source-nol')).toHaveTextContent(`Default: $26,000.00 from the ${YEAR - 1} filed return`));
  expect(screen.getByLabelText('Net operating loss carried in')).toHaveValue('');
  expect(screen.getByLabelText('Net operating loss carried in')).toHaveAttribute('placeholder', 'Default $26,000.00');
  expect(screen.getByTestId('source-sec179')).toHaveTextContent(`Your number. Clear the box to use the default: $700.00 from the ${YEAR - 1} filed return.`);
  expect(screen.getByLabelText('Section 179 carried in')).toHaveValue('1500');
  // no filed return behind it: the empty box says Default $0.00 and nothing else does
  expect(screen.queryByTestId('source-qbi_loss')).not.toBeInTheDocument();
  expect(screen.getByLabelText('QBI loss carried in')).toHaveAttribute('placeholder', 'Default $0.00');
});

it('shows a refund as a refund', async () => {
  ret = { ...ret, owed: -150 };
  render(<ReturnTab />);
  await screen.findByText('Refund');
  expect(screen.getByTestId('owed')).toHaveTextContent('$150.00');
});

it('Save year posts the typed amounts: a blank amount as 0, a blank carry-in as null (the default), a typed 0 kept', async () => {
  render(<ReturnTab />);
  await screen.findByLabelText('Other income (wages, interest)');
  // Wait for the loaded year to populate the form before editing it.
  await waitFor(() => expect(screen.getByLabelText('Section 179 carried in')).toHaveValue('1500'));
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '1200.50' } });
  fireEvent.change(screen.getByLabelText('Filing status'), { target: { value: 'mfj' } });
  fireEvent.change(screen.getByLabelText('QBI loss carried in'), { target: { value: '0' } });
  fireEvent.change(screen.getByLabelText('Section 179 carried in'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save year' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true), { timeout: 5000 });
  const put = calls.find((c) => c.method === 'PUT');
  expect(put.url).toContain(`/tax-years/${YEAR}`);
  expect(put.body).toEqual({
    filing_status: 'mfj', other_income: '1200.50', estimates_paid: '0',
    outside_gross_receipts: '0', outside_processing_fees: '0', other_schedule_c_income: '0',
    startup_amortization: '0', prior_macrs_other: '0',
    nol_in: null, qbi_loss_in: '0',
    sec179_carry_in: null, home_office_carry_in: null, notes: '',
  });
});

it('Mark filed posts the fingerprint of the return on screen to the file route and reloads the year', async () => {
  render(<ReturnTab />);
  const button = await screen.findByRole('button', { name: 'Mark filed' });
  const before = calls.length;
  fireEvent.click(button);
  await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith(`/tax-years/${YEAR}/file`))).toBe(true));
  expect(calls.find((c) => c.method === 'POST' && c.url.endsWith(`/tax-years/${YEAR}/file`)).body).toEqual({ fingerprint: 'fp-shown' });
  await waitFor(() => expect(calls.length).toBeGreaterThan(before + 1));
  expect(calls.filter((c) => c.url.endsWith('/return')).length).toBeGreaterThan(1);
});

it('Mark filed waits for a saved year: edits disable it, saving reloads the return, and only then it files', async () => {
  const returnCalls = () => calls.filter((c) => c.url.endsWith('/return')).length;
  const filePosts = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/tax-years/${YEAR}/file`)).length;
  render(<ReturnTab />);
  const button = await screen.findByRole('button', { name: 'Mark filed' });
  await screen.findByLabelText('Other income (wages, interest)');
  expect(button).not.toBeDisabled(); // a clean year
  expect(screen.queryByText(/Save the year first/)).toBeNull();
  // edit a field: dirty
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '500' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Mark filed' })).toBeDisabled());
  expect(screen.getByText(/Save the year first/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Mark filed' }));
  expect(filePosts()).toBe(0); // a disabled button files nothing
  // reverting the edit is clean again
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Mark filed' })).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '500' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Mark filed' })).toBeDisabled());
  // save: the return reloads, and only then can the year be filed
  const before = returnCalls();
  fireEvent.click(screen.getByRole('button', { name: 'Save year' }));
  await waitFor(() => expect(returnCalls()).toBe(before + 1));
  const again = await screen.findByRole('button', { name: 'Mark filed' });
  await waitFor(() => expect(again).not.toBeDisabled());
  expect(screen.queryByText(/Save the year first/)).toBeNull();
  expect(filePosts()).toBe(0);
  fireEvent.click(again);
  await waitFor(() => expect(filePosts()).toBe(1));
});

it('a failed save leaves the year dirty and Mark filed disabled', async () => {
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, opts = {}) => {
    if (opts.method === 'PUT') return json({ error: 'nope' }, false);
    return base(url, opts);
  });
  render(<ReturnTab />);
  await screen.findByRole('button', { name: 'Mark filed' });
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '500' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save year' }));
  await screen.findByText('nope');
  expect(screen.getByRole('button', { name: 'Mark filed' })).toBeDisabled();
  expect(screen.getByText(/Save the year first/)).toBeInTheDocument();
});

it('a filed year shows its date and locks the form; Unmark filed asks first and only a yes posts to unfile', async () => {
  detail = { ...detail, row: { ...baseRow, status: 'filed', filed_on: '2026-04-10' } };
  render(<ReturnTab />);
  await screen.findByText('Filed Apr 10, 2026');
  expect(screen.getByLabelText('Other income (wages, interest)')).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save year' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Mark filed' })).toBeNull();
  const unfiled = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/tax-years/${YEAR}/unfile`));

  // Unmarking deletes the saved copy of the filed return and its filed date: the question says so
  fireEvent.click(screen.getByRole('button', { name: 'Unmark filed' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent(`Unmark ${YEAR} as filed?`);
  expect(question).toHaveTextContent('The saved copy of the filed return and its filed date are removed.');
  expect(question).toHaveTextContent(`The ${YEAR + 1} default carry-ins come from that copy and can change.`);
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(unfiled()).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Unmark filed' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Unmark filed' }));
  await waitFor(() => expect(unfiled()).toHaveLength(1));
});

it('a year with no constants shows the server message instead of a return', async () => {
  retError = 'tax constants for 2027 are not loaded';
  render(<ReturnTab />);
  await screen.findByText('tax constants for 2027 are not loaded');
  expect(screen.queryByRole('button', { name: 'Mark filed' })).toBeNull();
});

it('a save the server refuses shows its message', async () => {
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, opts = {}) => {
    if (opts.method === 'PUT') return json({ error: 'other_income must be an amount from 0 to 1000000000' }, false);
    return base(url, opts);
  });
  render(<ReturnTab />);
  await screen.findByLabelText('Other income (wages, interest)');
  fireEvent.change(screen.getByLabelText('Other income (wages, interest)'), { target: { value: '50junk' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save year' }));
  await screen.findByText(/other_income must be an amount/);
});

it('renders the FreeTaxUSA entry sheet and sends outside sales and filing adjustments on Save year', async () => {
  ret = {
    ...ret,
    entry_sheet: {
      tax_year: YEAR,
      filing_status: 'single',
      schedule_c: {
        lines: [
          { line: '1', label: 'Gross receipts', amount: 160000 },
          { line: '7', label: 'Gross income', amount: 160000 },
          { line: '28', label: 'Total expenses before business use of home', amount: 85000 },
          { line: '29', label: 'Tentative profit or (loss)', amount: 75000 },
          { line: '30', label: 'Business use of home', amount: 5000 },
          { line: '31', label: 'Net profit or (loss)', amount: 70000 },
        ],
        books_gross_receipts: 150000,
        outside_gross_receipts: 10000,
        other_schedule_c_income: 0,
        outside_processing_fees: 250,
        startup_amortization: 200,
      },
      form_8829: {
        method: 'actual', sq_ft: 200, home_sq_ft: 1000, months: 12, business_pct: 20,
        rent: 12000, utilities: 1200, insurance: 300, other: 500,
        current_year_full: 2800, carry_in: 2200, allowed: 5000, carry_out: 0,
      },
      form_4562: {
        equipment_regular_depreciation: 0, prior_macrs_other: 38.4, regular_depreciation_total: 38.4,
        sec179_elected: 0, sec179_carry_in: 0, sec179_allowed: 0, sec179_carry_out: 0, startup_amortization: 200,
      },
      form_1040: {
        schedule_c_net_profit: 70000, other_income: 0, half_se_deduction: 4500, nol_deduction: 0, agi: 65500,
        standard_deduction: 16100, qbi_deduction: 0, taxable_income: 49400, income_tax: 6000, se_tax: 9000,
        additional_medicare_tax: 0, total_tax: 15000, estimates_paid: 0, balance_due: 15000, refund: 0,
      },
      carryovers_out: { nol: 0, qbi_loss: 0, sec179: 0, home_office: 0 },
    },
  };
  render(<ReturnTab />);
  const sheet = await screen.findByTestId('entry-sheet');
  expect(sheet).toHaveTextContent(`${YEAR} FreeTaxUSA entry sheet`);
  expect(sheet).toHaveTextContent('Line 1 breakdown: $150,000.00 portal books + $10,000.00 outside gross receipts.');
  expect(sheet).toHaveTextContent('Form 8829 Home Office (actual)');
  fireEvent.change(screen.getByLabelText('Outside gross receipts (Line 1)'), { target: { value: '10000' } });
  fireEvent.change(screen.getByLabelText('Start-up amortization (Other expenses)'), { target: { value: '200' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save year' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
  expect(calls.find((c) => c.method === 'PUT').body).toMatchObject({
    outside_gross_receipts: '10000',
    startup_amortization: '200',
  });
  expect(sheet).toHaveTextContent(`Start-up amortization (IRC 195, included in Line ${YEAR >= 2025 ? '27b' : '27a'}): $200.00`);
});
