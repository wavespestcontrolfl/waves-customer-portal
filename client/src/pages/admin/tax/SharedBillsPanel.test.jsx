// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SharedBillsPanel from './SharedBillsPanel.jsx';
import { etParts } from '../../../lib/timezone';

const categories = [{ id: 'cat-1', name: 'Utilities' }];
const bill = { id: 'b-1', pattern: 'VERIZON', label: 'Phone plan', business_pct: '50.00', category_id: null, enabled: true };

let calls;
let bills;
let home;
let refuse; // the server's answer to a new bill, when it says no

function json(body, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body };
}

beforeEach(() => {
  calls = [];
  bills = [bill];
  refuse = null;
  home = { year: 2026, row: null, deduction: 0 };
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (u.includes('/expense-categories')) return json({ categories });
    if (u.includes('/home-office/')) {
      if (method === 'PUT') return json({ year: 2026, row: { tax_year: 2026, sq_ft: 300, months: 12 }, deduction: 1500 });
      return json(home);
    }
    if (u.endsWith('/shared-bills') && method === 'POST') return refuse || json({ bill }, true);
    if (u.endsWith('/shared-bills')) return json({ bills });
    return json({ success: true });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const openForm = async () => {
  await screen.findByText('Phone plan');
  fireEvent.click(screen.getByRole('button', { name: 'Add shared bill' }));
};
const posts = () => calls.filter((c) => c.method === 'POST');

it('the add form waits behind + Bill, and its X closes it and sends nothing', async () => {
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  expect(screen.getByRole('button', { name: 'Add shared bill' })).toHaveTextContent('+ Bill');
  expect(screen.queryByLabelText('Bill name')).toBeNull();
  await openForm();
  fireEvent.change(screen.getByLabelText('Bill name'), { target: { value: 'Home internet' } });
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByLabelText('Bill name')).toBeNull();
  expect(posts()).toEqual([]);
});

it('a failed save keeps the form open with what was typed, and the next Save sends the same bill', async () => {
  refuse = json({ error: 'Synthetic refusal' }, false);
  render(<SharedBillsPanel />);
  await openForm();
  fireEvent.change(screen.getByLabelText('Bill name'), { target: { value: 'Home internet' } });
  fireEvent.change(screen.getByLabelText('Bank text (whole words)'), { target: { value: 'SPECTRUM' } });
  fireEvent.change(screen.getByLabelText('Business %'), { target: { value: '60' } });
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'cat-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Synthetic refusal')).toBeInTheDocument();
  expect(screen.getByLabelText('Bill name')).toHaveValue('Home internet');
  expect(screen.getByLabelText('Business %')).toHaveValue('60');
  refuse = null;
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByLabelText('Bill name')).toBeNull());
  const body = { label: 'Home internet', pattern: 'SPECTRUM', business_pct: '60', category_id: 'cat-1' };
  expect(posts().map((c) => c.body)).toEqual([body, body]);
});

it('lists the bills and adds one with the typed values, then closes the form', async () => {
  render(<SharedBillsPanel />);
  await openForm();
  fireEvent.change(screen.getByLabelText('Bill name'), { target: { value: 'Home internet' } });
  fireEvent.change(screen.getByLabelText('Bank text (whole words)'), { target: { value: 'SPECTRUM' } });
  fireEvent.change(screen.getByLabelText('Business %'), { target: { value: '60' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].body).toEqual({ label: 'Home internet', pattern: 'SPECTRUM', business_pct: '60' });
  await waitFor(() => expect(screen.queryByLabelText('Bill name')).toBeNull());
});

it('does not post a bill with no percent', async () => {
  render(<SharedBillsPanel />);
  await openForm();
  fireEvent.change(screen.getByLabelText('Bill name'), { target: { value: 'Home internet' } });
  fireEvent.change(screen.getByLabelText('Bank text (whole words)'), { target: { value: 'SPECTRUM' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter the business share, from 0 to 100.')).toBeInTheDocument();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
});

it('toggles a bill off with one tap', async () => {
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  fireEvent.click(screen.getByRole('switch', { name: 'Enable Phone plan' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
  expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ url: expect.stringContaining('/shared-bills/b-1'), body: { enabled: false } });
});

it('Remove asks first for a shared bill: Cancel sends nothing, and only a yes deletes it', async () => {
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  const deletes = () => calls.filter((c) => c.method === 'DELETE');

  fireEvent.click(screen.getByRole('button', { name: 'Remove Phone plan' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Remove the shared bill "Phone plan"?');
  expect(question).toHaveTextContent('Its business share (50%) is no longer applied to expenses made from its bank rows.');
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(deletes()).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Remove Phone plan' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove bill' }));
  await waitFor(() => expect(deletes()).toHaveLength(1));
  expect(deletes()[0].url).toMatch(/\/shared-bills\/b-1$/);
});

it('Remove asks first for a home office year: Cancel keeps the saved figures, and only a yes deletes them', async () => {
  const year = etParts().year;
  home = { year, row: { tax_year: year, method: 'simplified', sq_ft: 150, months: 12 }, deduction: 750 };
  render(<SharedBillsPanel />);
  const removeYear = await screen.findByRole('button', { name: `Remove ${year}` });
  const deletes = () => calls.filter((c) => c.method === 'DELETE');

  fireEvent.click(removeYear);
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent(`Remove the ${year} home office?`);
  expect(question).toHaveTextContent(`Its saved figures are deleted, and ${year} has no home office deduction until you save one again.`);
  fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(deletes()).toHaveLength(0);
  expect(screen.getByLabelText('Office square feet')).toHaveValue('150');

  fireEvent.click(screen.getByRole('button', { name: `Remove ${year}` }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: `Remove ${year}` }));
  await waitFor(() => expect(deletes()).toHaveLength(1));
  expect(deletes()[0].url).toMatch(new RegExp(`/home-office/${year}$`));
  expect(await screen.findByText(`Removed the ${year} home office.`)).toBeInTheDocument();
});

it('previews the home office deduction, caps it at 300 sq ft, and saves it', async () => {
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  const out = screen.getByTestId('home-office-deduction');
  fireEvent.change(screen.getByLabelText('Office square feet'), { target: { value: '300' } });
  fireEvent.change(screen.getByLabelText('Months used'), { target: { value: '5' } });
  expect(out).toHaveTextContent('$625.00');
  fireEvent.change(screen.getByLabelText('Office square feet'), { target: { value: '400' } });
  fireEvent.change(screen.getByLabelText('Months used'), { target: { value: '12' } });
  expect(out).toHaveTextContent('$1,500.00');
  fireEvent.click(screen.getByRole('button', { name: 'Save home office' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url.includes('/home-office/'))).toBe(true));
  // the server refuses 400 sq ft: what was typed goes up as typed, never silently changed
  expect(calls.find((c) => c.method === 'PUT').body).toMatchObject({ sq_ft: '400', months: '12' });
});

it('offers the actual method: no 300 sq ft limit, the year costs over the home share, and saves what was typed', async () => {
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  expect(screen.getByText(/original return filed on time/)).toBeInTheDocument();
  expect(screen.queryByLabelText('Home square feet')).toBeNull();
  fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'actual' } });
  expect(screen.queryByLabelText('Months used')).toBeNull();
  fireEvent.change(screen.getByLabelText('Office square feet'), { target: { value: '300' } });
  fireEvent.change(screen.getByLabelText('Home square feet'), { target: { value: '1000' } });
  fireEvent.change(screen.getByLabelText('Rent for the year'), { target: { value: '12000' } });
  fireEvent.change(screen.getByLabelText('Utilities for the year'), { target: { value: '600' } });
  expect(screen.getByTestId('home-office-deduction')).toHaveTextContent('$3,780.00'); // 12,600 x 300/1000
  fireEvent.change(screen.getByLabelText('Office square feet'), { target: { value: '500' } });
  expect(screen.getByTestId('home-office-deduction')).toHaveTextContent('$6,300.00'); // no 300 sq ft limit
  fireEvent.click(screen.getByRole('button', { name: 'Save home office' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PUT' && c.url.includes('/home-office/'))).toBe(true));
  expect(calls.find((c) => c.method === 'PUT').body).toMatchObject({
    method: 'actual', sq_ft: '500', home_sq_ft: '1000', rent: '12000', utilities: '600', insurance: '', other: '',
  });
});

it('loads a saved actual-method row into the form', async () => {
  home = { year: 2026, row: { tax_year: 2026, method: 'actual', sq_ft: 300, months: 12, home_sq_ft: 1200, rent: '1000.00', utilities: '50.50', insurance: '0.00', other: null, notes: null }, deduction: 320.12 };
  render(<SharedBillsPanel />);
  await waitFor(() => expect(screen.getByLabelText('Home square feet')).toHaveValue('1200'));
  expect(screen.getByLabelText('Method')).toHaveValue('actual');
  expect(screen.getByLabelText('Utilities for the year')).toHaveValue('50.5');
  expect(screen.getByLabelText('Other home costs for the year')).toHaveValue('');
});

it('keeps the newer year when an older year answers late, and blocks Save until the year loads', async () => {
  let releaseThisYear;
  const base = fetch.getMockImplementation();
  const thisYear = etParts().year; // the Eastern year, as the screen reads it
  fetch.mockImplementation(async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith(`/home-office/${thisYear}`) && !opts.method) {
      calls.push({ url: u, method: 'GET' });
      await new Promise((r) => { releaseThisYear = r; });
      return json({ year: thisYear, row: { tax_year: thisYear, sq_ft: 100, months: 12 }, deduction: 500 });
    }
    if (u.endsWith(`/home-office/${thisYear - 1}`) && !opts.method) {
      calls.push({ url: u, method: 'GET' });
      return json({ year: thisYear - 1, row: { tax_year: thisYear - 1, sq_ft: 250, months: 12 }, deduction: 1250 });
    }
    return base(url, opts);
  });
  render(<SharedBillsPanel />);
  await screen.findByText('Phone plan');
  await waitFor(() => expect(releaseThisYear).toBeTypeOf('function'));
  expect(screen.getByRole('button', { name: 'Save home office' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Tax year'), { target: { value: String(thisYear - 1) } });
  await waitFor(() => expect(screen.getByLabelText('Office square feet')).toHaveValue('250'));
  releaseThisYear();
  await new Promise((r) => setTimeout(r, 0));
  expect(screen.getByLabelText('Office square feet')).toHaveValue('250');
  expect(screen.getByRole('button', { name: 'Save home office' })).not.toBeDisabled();
});

it('offers Try again after a failed home office load, and the retry unlocks Save', async () => {
  const base = fetch.getMockImplementation();
  let fail = true;
  fetch.mockImplementation(async (url, opts = {}) => {
    if (String(url).includes('/home-office/') && !opts.method && fail) return json({ error: 'server down' }, false);
    return base(url, opts);
  });
  render(<SharedBillsPanel />);
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.getByRole('button', { name: 'Save home office' })).toBeDisabled();
  fail = false;
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save home office' })).not.toBeDisabled());
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
