// @vitest-environment jsdom
// Taxes page behaviour (admin audit 2026-12-19): the open tab lives in the
// address, Custom P&L never asks the server without both dates, the three add
// forms say what is missing beside their Save button, the retired Revenue and
// A/R links open what replaced them, and the export shortcut sits on the Overview only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { etDateString } from '../../lib/timezone';
import TaxPage, { estimateQuarter, EquipmentTab, ExpensesTab, MileageTab } from './TaxPage.jsx';

let calls;

const PNL = { startDate: '2026-01-01', endDate: '2026-12-22', revenue: { total: 0 }, cogs: { total: 0 }, grossProfit: 0, operatingExpenses: { categories: [], total: 0 }, deductions: { total: 0 }, netIncome: 0, vehicleDeduction: { method: null } };
const ESTIMATE = { quarter: 'Q4', ytdRevenue: 5000, ytdExpenses: 1000, quarterlyPayment: 361.25 };
const FIXED = {
  '/admin/tax/bank-import/status': { enabled: false },
  '/admin/tax/dashboard': { ytdTaxCollected: 250, expenses: { total: 1000, count: 4 }, equipment: { bookValue: 5000, count: 1 }, nextDeadlines: [], pendingAlerts: {}, latestReport: null },
  '/admin/billing-recovery/aging': { total_outstanding: 840, invoice_count: 6, aging: { over_90: 120 } },
  '/admin/tax/filings': { filings: [{ id: 'f1', title: 'FL DR-15 Q1', filingType: 'dr15_sales_tax', periodLabel: 'Q1 2099', dueDate: '2099-04-20', status: 'upcoming' }] },
  '/admin/tax/equipment': { equipment: [] },
};

function answer(path) {
  if (path.startsWith('/admin/tax/pnl?')) return PNL;
  if (path.startsWith('/admin/tax/revenue/quarterly-estimate')) return ESTIMATE;
  if (path.startsWith('/admin/tax/mileage/stats')) return { totalMiles: 0, totalDeduction: 0, tripCount: 0, irsRate: 0.7 };
  if (path.startsWith('/admin/tax/mileage')) return { entries: [] };
  if (path.startsWith('/admin/tax/expenses')) return { total: 0, expenses: [], summary: [] };
  return FIXED[path] || {};
}

// Where the page sent the router; the tabs themselves live in window.location.
function Address() {
  const { pathname, search } = useLocation();
  return <output data-testid="address">{pathname + search}</output>;
}
const open = (address) => {
  window.history.pushState(null, '', address);
  return render(<MemoryRouter><TaxPage /><Address /></MemoryRouter>);
};
const nav = (label) => within(screen.getByRole('navigation', { name: label }));
const pnlAsks = () => calls.filter(({ path }) => path.startsWith('/admin/tax/pnl?period=custom')).map(({ path }) => path);
const posts = () => calls.filter(({ method }) => method === 'POST');
// the message is the element right before the button that raised it, so it is on a phone screen with it
const messageBefore = (button) => button.previousElementSibling;

beforeEach(() => {
  calls = [];
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const path = String(url).replace(/^\/api/, '');
    calls.push({ path, method: options.method || 'GET' });
    return { ok: true, json: async () => answer(path) };
  }));
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('opens the tab named in the address and keeps the address in step as tabs are picked', async () => {
  open('/admin/tax?tab=filings');
  expect(await screen.findByText('FL DR-15 Q1')).toBeInTheDocument();

  fireEvent.click(nav('Tax sub-section').getByRole('button', { name: 'Income' }));
  expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
  expect(window.location.search).toBe('?tab=pnl');

  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Exports' }));
  expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
  expect(window.location.search).toBe('?tab=exports');

  // the Overview is the plain address, with no tab on it
  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Overview' }));
  expect(await screen.findByText('Deadlines')).toBeInTheDocument();
  expect(window.location.search).toBe('');
});

it('picking a time for the charts keeps the page on its tab', async () => {
  open('/admin/tax?tab=exports');
  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Overview' }));
  fireEvent.change(await screen.findByRole('combobox', { name: 'Time' }), { target: { value: 'year' } });
  expect(screen.getByTestId('address')).toHaveTextContent('?period=year');
  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Exports' }));
  expect(screen.getByTestId('address')).not.toHaveTextContent('tab=pnl');
});

it('a reload on any tab comes back to that tab, and a tab name the page does not have opens the Overview', async () => {
  const first = open('/admin/tax?tab=exports');
  expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
  first.unmount();

  open('/admin/tax?tab=constructor');
  expect(await screen.findByText('Deadlines')).toBeInTheDocument();
});

it('Exports opens from its own tab, with no second button on the Overview', async () => {
  open('/admin/tax');
  fireEvent.click(await screen.findByRole('button', { name: 'Exports' }));
  expect(window.location.search).toBe('?tab=exports');
  expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();

  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Overview' }));
  expect(await screen.findByText('Deadlines')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Export tax package' })).not.toBeInTheDocument();
});

it('Custom P&L opens on this year so far and never asks the server while a date is empty', async () => {
  open('/admin/tax?tab=pnl');
  fireEvent.change(await screen.findByLabelText('Period'), { target: { value: 'custom' } });
  await waitFor(() => expect(pnlAsks()).toHaveLength(1));
  expect(pnlAsks()[0]).toMatch(/^\/admin\/tax\/pnl\?period=custom&start_date=\d{4}-01-01&end_date=\d{4}-\d{2}-\d{2}$/);

  // clearing a date sends nothing, and the statement on screen stays
  fireEvent.change(screen.getByLabelText('End date'), { target: { value: '' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pnlAsks()).toHaveLength(1);
  expect(screen.queryByText(/Could not load P&L/)).not.toBeInTheDocument();
  expect(screen.getByText('1/1/2026 to 12/22/2026')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-03-31' } });
  await waitFor(() => expect(pnlAsks()).toHaveLength(2));
  expect(pnlAsks()[1]).toMatch(/&end_date=2026-03-31$/);
});

it('opens the income statement in the Ledger while the Ledger is on, and does not list it twice', async () => {
  FIXED['/admin/accounting/status'] = { enabled: true };
  try {
    const first = open('/admin/tax?tab=pnl');
    await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/accounting?tab=reports&report=pnl&basis=tax'));
    first.unmount();
    open('/admin/tax?tab=filings');
    await waitFor(() => expect(nav('Tax sub-section').queryByRole('button', { name: 'Income' })).toBeNull());
    expect(nav('Tax sub-section').getByRole('button', { name: 'Filings' })).toBeInTheDocument();
  } finally {
    delete FIXED['/admin/accounting/status'];
  }
});

it('keeps its own income statement when the Ledger is off or cannot be asked', async () => {
  const answered = fetch.getMockImplementation();
  for (const status of [{ ok: true, json: async () => ({ enabled: false }) }, { ok: false, status: 500, json: async () => ({ error: 'down' }) }]) {
    fetch.mockImplementation(async (url, options) => (String(url).endsWith('/admin/accounting/status') ? status : answered(url, options)));
    const page = open('/admin/tax?tab=pnl');
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(screen.getByTestId('address')).not.toHaveTextContent('accounting');
    page.unmount();
  }
});

it('asks before it saves the vehicle method, and sends nothing on Cancel', async () => {
  open('/admin/tax?tab=pnl');
  const puts = () => calls.filter(({ method }) => method === 'PUT').map(({ path }) => path);
  const pick = async () => fireEvent.change(await screen.findByLabelText('Vehicle method'), { target: { value: 'standard_mileage' } });
  await pick();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByLabelText('Vehicle method')).toBeEnabled());
  expect(puts()).toEqual([]);
  await pick();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save method' }));
  await waitFor(() => expect(puts()).toEqual(['/admin/revenue/settings']));
});

it('Add equipment with no purchase date says what is missing beside Save and sends nothing; with all three it saves', async () => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add equipment' }));
  fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Sample spreader' } });
  fireEvent.change(screen.getByLabelText('Cost *'), { target: { value: '450' } });
  const save = screen.getByRole('button', { name: 'Save' });
  expect(screen.getByLabelText('Purchase date *')).toHaveValue(etDateString());
  fireEvent.change(screen.getByLabelText('Purchase date *'), { target: { value: '' } });
  fireEvent.click(save);
  expect(await screen.findByText('Enter a name, a purchase date and a purchase cost.')).toBeInTheDocument();
  expect(messageBefore(save.parentElement)).toHaveTextContent('Enter a name, a purchase date and a purchase cost.');
  expect(posts()).toHaveLength(0);

  fireEvent.change(screen.getByLabelText('Purchase date *'), { target: { value: '2026-11-02' } });
  fireEvent.click(save);
  await waitFor(() => expect(posts()).toEqual([{ path: '/admin/tax/equipment', method: 'POST' }]));
  expect(screen.queryByText('Enter a name, a purchase date and a purchase cost.')).not.toBeInTheDocument();
});

it('Save on an expense with no amount says what is missing beside Save and sends nothing', async () => {
  render(<MemoryRouter><ExpensesTab /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Add expense' }));
  fireEvent.change(screen.getByLabelText('Description *'), { target: { value: 'Sample hose reel' } });
  expect(screen.getByLabelText('Date *')).toHaveValue(etDateString());
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  expect(await screen.findByText('Enter a description, an amount and a date.')).toBeInTheDocument();
  expect(messageBefore(save)).toHaveTextContent('Enter a description, an amount and a date.');
  expect(posts()).toHaveLength(0);
});

it('Save on a trip with no miles, or with miles below zero, says what is missing and sends nothing', async () => {
  render(<MileageTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add trip' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter the trip date and the miles, more than 0.')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Miles'), { target: { value: '-4' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter the trip date and the miles, more than 0.')).toBeInTheDocument();
  expect(posts()).toHaveLength(0);
});

const estimateAsks = () => calls.filter(({ path }) => path.startsWith('/admin/tax/revenue/quarterly-estimate'));

it('an old Revenue link opens Filings, where the quarterly estimate now sits', async () => {
  open('/admin/tax?tab=revenue');
  expect(await screen.findByText('FL DR-15 Q1')).toBeInTheDocument();
  expect(await screen.findByText(/^Q4 estimated tax: /)).toBeInTheDocument();
  expect(estimateAsks()[0].path).toMatch(/\?quarter=Q[1-4]&year=\d{4}$/);
  expect(screen.queryByRole('button', { name: 'Revenue' })).not.toBeInTheDocument();
});

it('the estimate is read again after a filing changes, so a payment is credited at once', async () => {
  open('/admin/tax?tab=filings');
  await screen.findByText('FL DR-15 Q1');
  await waitFor(() => expect(estimateAsks()).toHaveLength(1));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'prepared' } });
  await waitFor(() => expect(estimateAsks()).toHaveLength(2));
});

it('the estimate stays on the quarter whose payment is still due', () => {
  expect(estimateQuarter('2026-12-22')).toEqual({ quarter: 4, year: 2026 });
  expect(estimateQuarter('2027-01-15')).toEqual({ quarter: 4, year: 2026 });
  expect(estimateQuarter('2027-01-16')).toEqual({ quarter: 1, year: 2027 });
  expect(estimateQuarter('2027-04-15')).toEqual({ quarter: 1, year: 2027 });
  expect(estimateQuarter('2027-04-16')).toEqual({ quarter: 2, year: 2027 });
});

it('an old A/R link and the Customer invoices tile both open Recovery > Unpaid', async () => {
  const old = open('/admin/tax?tab=ar');
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/billing-recovery?tab=unpaid'));
  old.unmount();

  open('/admin/tax');
  const tile = await screen.findByRole('button', { name: /Customer invoices/ });
  // First of the boxes that swipe, so unpaid money in red is never off the screen.
  expect(tile.previousElementSibling).toBeNull();
  expect(tile.parentElement.childElementCount).toBeGreaterThan(1);
  await waitFor(() => expect(tile).toHaveTextContent('$840.00'));
  expect(tile).toHaveTextContent('6 unpaid');
  fireEvent.click(tile);
  expect(screen.getByTestId('address')).toHaveTextContent('/admin/billing-recovery?tab=unpaid');
});
