// @vitest-environment jsdom
// Taxes page behaviour (admin audit 2026-12-19): the open tab lives in the
// address, Custom P&L never asks the server without both dates, the three add
// forms say what is missing beside their Save button, Revenue shows only the
// boxes the server fills, and the export shortcut sits on the Overview only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TaxPage, { EquipmentTab, ExpensesTab, MileageTab } from './TaxPage.jsx';

let calls;

const PNL = { startDate: '2026-01-01', endDate: '2026-12-22', revenue: { total: 0 }, cogs: { total: 0 }, grossProfit: 0, operatingExpenses: { total: 0 }, netIncome: 0 };
const FIXED = {
  '/admin/tax/bank-import/status': { enabled: false },
  '/admin/tax/dashboard': { ytdTaxCollected: 250, expenses: { total: 1000, count: 4 }, equipment: { bookValue: 5000, count: 1 }, nextDeadlines: [], pendingAlerts: {}, latestReport: null },
  '/admin/tax/accounts-receivable': { summary: { total: 0, count: 0 }, invoices: [] },
  '/admin/tax/filings': { filings: [{ id: 'f1', title: 'FL DR-15 Q1', filingType: 'dr15_sales_tax', periodLabel: 'Q1 2099', dueDate: '2099-04-20', status: 'upcoming' }] },
  '/admin/tax/equipment': { equipment: [] },
};

function answer(path) {
  if (path.startsWith('/admin/tax/pnl?')) return PNL;
  // what the server sends today: it never works out the tax owed
  if (path.startsWith('/admin/tax/revenue/reconcile')) return { totalRevenue: 1200, taxCollected: 30, taxOwed: null, difference: null };
  if (path.startsWith('/admin/tax/revenue/quarterly-estimate')) return { quarter: 'Q4' };
  if (path.startsWith('/admin/tax/mileage/stats')) return { totalMiles: 0, totalDeduction: 0, tripCount: 0, irsRate: 0.7 };
  if (path.startsWith('/admin/tax/mileage')) return { entries: [] };
  if (path.startsWith('/admin/tax/expenses')) return { total: 0, expenses: [], summary: [] };
  return FIXED[path] || {};
}

const open = (address) => {
  window.history.pushState(null, '', address);
  return render(<TaxPage />);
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

  fireEvent.click(nav('Tax sub-section').getByRole('button', { name: 'P&L' }));
  expect(await screen.findByRole('button', { name: 'Custom' })).toBeInTheDocument();
  expect(window.location.search).toBe('?tab=pnl');

  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Compliance' }));
  expect(await screen.findByRole('button', { name: 'Download ZIP' })).toBeInTheDocument();
  expect(window.location.search).toBe('?tab=exports');

  // the Overview is the plain address, with no tab on it
  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Overview' }));
  expect(await screen.findByText('Upcoming deadlines')).toBeInTheDocument();
  expect(window.location.search).toBe('');
});

it('a reload on any tab comes back to that tab, and a tab name the page does not have opens the Overview', async () => {
  const first = open('/admin/tax?tab=exports');
  expect(await screen.findByRole('button', { name: 'Download ZIP' })).toBeInTheDocument();
  first.unmount();

  open('/admin/tax?tab=constructor');
  expect(await screen.findByText('Upcoming deadlines')).toBeInTheDocument();
});

// The shortcut is a second door to Compliance > Exports. On every other tab it
// sat above the tab's own action (Add equipment, Add expense) or did nothing.
it('the Export tax package shortcut shows on the Overview only, and opens Exports', async () => {
  open('/admin/tax');
  fireEvent.click(await screen.findByRole('button', { name: 'Export tax package' }));
  expect(window.location.search).toBe('?tab=exports');
  expect(await screen.findByRole('button', { name: 'Download ZIP' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Export tax package' })).not.toBeInTheDocument();

  fireEvent.click(nav('Taxes section').getByRole('button', { name: 'Overview' }));
  expect(await screen.findByRole('button', { name: 'Export tax package' })).toBeInTheDocument();
});

it('Custom P&L opens on this year so far and never asks the server while a date is empty', async () => {
  open('/admin/tax?tab=pnl');
  fireEvent.click(await screen.findByRole('button', { name: 'Custom' }));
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

it('Add equipment with no purchase date says what is missing beside Save and sends nothing; with all three it saves', async () => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: '+ Add equipment' }));
  fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Sample spreader' } });
  fireEvent.change(screen.getByLabelText('Cost *'), { target: { value: '450' } });
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  expect(await screen.findByText('Enter a name, a purchase date and a purchase cost.')).toBeInTheDocument();
  expect(messageBefore(save)).toHaveTextContent('Enter a name, a purchase date and a purchase cost.');
  expect(posts()).toHaveLength(0);

  fireEvent.change(screen.getByLabelText('Purchase date *'), { target: { value: '2026-11-02' } });
  fireEvent.click(save);
  await waitFor(() => expect(posts()).toEqual([{ path: '/admin/tax/equipment', method: 'POST' }]));
  expect(screen.queryByText('Enter a name, a purchase date and a purchase cost.')).not.toBeInTheDocument();
});

it('Save on an expense with no amount says what is missing beside Save and sends nothing', async () => {
  render(<MemoryRouter><ExpensesTab /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: '+ Add expense' }));
  fireEvent.change(screen.getByLabelText('Description *'), { target: { value: 'Sample hose reel' } });
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  expect(await screen.findByText('Enter a description, an amount and a date.')).toBeInTheDocument();
  expect(messageBefore(save)).toHaveTextContent('Enter a description, an amount and a date.');
  expect(posts()).toHaveLength(0);
});

it('+ Add on a trip with no miles, or with miles below zero, says what is missing and sends nothing', async () => {
  render(<MileageTab />);
  await screen.findByText(/No mileage entries yet/);
  fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
  expect(await screen.findByText('Enter the trip date and the miles, more than 0.')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Miles'), { target: { value: '-4' } });
  fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
  expect(await screen.findByText('Enter the trip date and the miles, more than 0.')).toBeInTheDocument();
  expect(posts()).toHaveLength(0);
});

it('Revenue shows the two figures the server fills, and no Tax Owed or Difference box', async () => {
  open('/admin/tax?tab=revenue');
  expect(await screen.findByText('Tax collected')).toBeInTheDocument();
  expect(screen.getByText('$1,200.00')).toBeInTheDocument();
  expect(screen.getByText('$30.00')).toBeInTheDocument();
  expect(screen.queryByText('Tax Owed')).not.toBeInTheDocument();
  expect(screen.queryByText('Difference')).not.toBeInTheDocument();
  expect(screen.queryByText('Not recorded')).not.toBeInTheDocument();
});
