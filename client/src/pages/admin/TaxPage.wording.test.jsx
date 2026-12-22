// @vitest-environment jsdom
// Taxes page wording (admin audit 2026-12-19): a stored code is shown in plain
// words, a service's tax state reads from its own row, and money and dates
// read the way the rest of the office screens write them.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import TaxPage, { BankImportTab, EquipmentTab, FilingCalendarTab, MileageTab } from './TaxPage.jsx';

const PNL = {
  startDate: '2026-12-01', endDate: '2026-12-22',
  revenue: { serviceRevenue: 1000, otherRevenue: 0, total: 1000, salesTaxCollected: 0 },
  cogs: { labor: 600, materials: 900, total: 1500 },
  grossProfit: -500, grossMargin: -0.5,
  operatingExpenses: { categories: [], total: 0 },
  deductions: { mileage: 0, depreciation: 0, total: 0 },
  netIncome: -500, netMargin: -0.5,
};
const BANK_LINES = { counts: { unmatched: 1 }, months: [], transactions: [
  { id: 'b1', txn_date: '2026-12-03', account_label: 'Example Card 5678', description: 'SAMPLE HARDWARE STORE', direction: 'debit', amount: 42.5, status: 'unmatched', suggestion: null },
] };
const ANSWERS = {
  '/admin/tax/bank-import/status': { enabled: false, counts: { unmatched: 1 }, bankChanges: 1 },
  '/admin/tax/mileage/stats': { totalMiles: 12.5, totalDeduction: 8.75, totalTrips: 1, irsRate: 0.7 },
  '/admin/tax/mileage': { entries: [
    { id: 't1', tripDate: '2026-12-01', startAddress: '1 Sample Way', endAddress: '2 Example Court', distanceMiles: 12.5, purpose: 'business', deductionAmount: 8.75, source: 'bouncie' },
  ] },
  '/admin/tax/accounts-receivable': {
    summary: { total: 120, count: 1, current: 0, days_30: 0, days_60: 0, days_90: 0, over_90: 120 },
    invoices: [{ id: 'i1', customerName: 'Example Customer A', invoiceNumber: 'INV-0001', amount: 120, dueDate: '2026-08-01', daysOverdue: 143, bucket: 'over_90' }],
  },
  '/admin/tax/filings': { filings: [
    { id: 'f1', title: 'Example return Q1', dueDate: '2099-04-20', status: 'upcoming' },
    { id: 'f3', title: 'Example return Q2', dueDate: '2026-07-20', status: 'late' },
    { id: 'f2', title: 'Example return Q4', dueDate: '2026-01-20', status: 'filed', filedDate: '2026-01-10' },
  ] },
  '/admin/tax/equipment': { equipment: [
    { id: 'e1', name: 'Example sprayer 200', makeModel: 'Example sprayer', assetCategory: 'equipment', depreciationMethod: 'section_179', purchaseCost: 1200, currentBookValue: 0, accumulatedDepreciation: 1200, purchaseDate: '2026-01-05', active: true },
    { id: 'e2', name: 'Example trailer', makeModel: 'Sample 6x10', assetCategory: 'vehicle', depreciationMethod: 'SL', purchaseCost: 3000, currentBookValue: 3000, accumulatedDepreciation: 0, purchaseDate: '2026-02-01', active: true },
  ] },
  '/admin/tax/exemptions': { exemptions: [{ id: 'x1', customerName: 'Example Property Group LLC', exemptionType: 'nonprofit', certificateNumber: '85-0000000000C-1', expiryDate: '2099-02-01', verified: false }] },
  '/admin/tax/service-taxability': { services: [
    { id: 's1', serviceKey: 'pest_recurring', serviceLabel: 'Example pest control', isTaxable: true, taxCategory: 'pest_control', flStatuteRef: 'FL §212.05(1)(i)1' },
    { id: 's2', serviceKey: 'insp_std', serviceLabel: 'Example inspection', isTaxable: false, taxCategory: 'inspection' },
  ] },
};

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname.replace(/^\/api/, '');
    const fallback = path.startsWith('/admin/tax/pnl') ? PNL : path.startsWith('/admin/tax/bank-import') ? BANK_LINES : {};
    return { ok: true, status: 200, json: async () => ANSWERS[path] || fallback };
  }));
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const open = (address) => {
  window.history.pushState(null, '', address);
  return render(<TaxPage />);
};
const cardOf = (text) => screen.getByText(text).closest('.ui-card');

it('an open filing shows its status once, in words, and only a late one carries a red mark', async () => {
  render(<FilingCalendarTab />);
  const upcomingRow = (await screen.findByText('Example return Q1')).closest('.ui-card');
  // the picked option of the status box, and no badge repeating it
  expect(within(upcomingRow).getAllByText('Upcoming')).toHaveLength(1);
  expect(within(upcomingRow).getAllByText('Late')).toHaveLength(1);
  expect(within(upcomingRow).getByText(/^In \d+ days$/)).toBeInTheDocument();
  // a late filing: the option, plus the mark
  expect(within(cardOf('Example return Q2')).getAllByText('Late')).toHaveLength(2);
  expect(within(cardOf('Example return Q2')).getByText(/^\d+ days overdue$/)).toBeInTheDocument();
  expect(within(cardOf('Example return Q4')).getByText('Filed')).toBeInTheDocument();
  expect(screen.queryByText('upcoming')).not.toBeInTheDocument();
  expect(screen.queryByText('filed')).not.toBeInTheDocument();
});

it('equipment names its category and its depreciation method in words', async () => {
  render(<EquipmentTab />);
  const sprayer = (await screen.findByText('Example sprayer 200')).closest('.ui-card');
  expect(within(sprayer).getByText('Equipment')).toBeInTheDocument();
  expect(within(sprayer).getByText('Section 179')).toBeInTheDocument();
  const trailer = cardOf('Example trailer');
  expect(within(trailer).getByText('Vehicle')).toBeInTheDocument();
  expect(within(trailer).getByText('Straight line')).toBeInTheDocument();
  expect(screen.queryByText('section_179')).not.toBeInTheDocument();
  // a make and model the name already carries is not printed again; another one is
  expect(within(sprayer).queryByText('Example sprayer')).not.toBeInTheDocument();
  expect(within(trailer).getByText('Sample 6x10')).toBeInTheDocument();
});

it('an exemption shows its type in words', async () => {
  open('/admin/tax?tab=exemptions');
  const row = (await screen.findByText('Example Property Group LLC')).closest('.ui-card');
  expect(within(row).getByText('Nonprofit')).toBeInTheDocument();
  expect(screen.queryByText('nonprofit')).not.toBeInTheDocument();
});

it('a taxable service row is a pressed button, an exempt one is not, and the internal key stays off the screen', async () => {
  open('/admin/tax?tab=services');
  const taxable = await screen.findByRole('button', { name: /Example pest control/ });
  expect(taxable).toHaveAttribute('aria-pressed', 'true');
  expect(within(taxable).getByText('Taxable')).toBeInTheDocument();
  expect(within(taxable).getByText('Pest control')).toBeInTheDocument();
  expect(within(taxable).getByText('FL §212.05(1)(i)1')).toBeInTheDocument();
  const exempt = screen.getByRole('button', { name: /Example inspection/ });
  expect(exempt).toHaveAttribute('aria-pressed', 'false');
  expect(within(exempt).getByText('Exempt')).toBeInTheDocument();
  expect(screen.queryByText('pest_recurring')).not.toBeInTheDocument();
  expect(screen.queryByText('insp_std')).not.toBeInTheDocument();
});

it('a loss reads with the minus before the dollar sign, the P&L dates read as dates, and a section heading prints no amount', async () => {
  open('/admin/tax?tab=pnl');
  const net = (await screen.findByText('Net income')).parentElement;
  expect(within(net).getByText('-$500.00')).toBeInTheDocument();
  expect(screen.queryByText('$-500.00')).not.toBeInTheDocument();
  expect(screen.getByText('12/1/2026 to 12/22/2026')).toBeInTheDocument();
  // a heading row used to print a dash where its amount would be
  expect(screen.getByText('Cost of goods sold').parentElement).toHaveTextContent(/^Cost of goods sold$/);
  // the period chips read in sentence case
  expect(['This month', 'Last month', 'This quarter', 'YTD', 'Last year', 'Custom'].map((name) => screen.getByRole('button', { name }).textContent)).toHaveLength(6);
});

it('a trip shows its purpose and its source in words', async () => {
  render(<MileageTab />);
  const row = (await screen.findByText('12.5')).closest('tr');
  expect(within(row).getByText('Business')).toBeInTheDocument();
  expect(within(row).getByText('Bouncie')).toBeInTheDocument();
});

it('a bank line shows its status in words, and the Changed by bank box reads as a picked choice once tapped', async () => {
  render(<BankImportTab />);
  const row = (await screen.findByText('SAMPLE HARDWARE STORE')).closest('tr');
  expect(within(row).getByText('Needs review')).toBeInTheDocument();
  const box = screen.getByRole('button', { name: /Changed by bank/ });
  expect(box).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(box);
  expect(box).toHaveAttribute('aria-pressed', 'true');
});

it('a late bill is a record card: the customer leads and every other value carries its column name', async () => {
  open('/admin/tax?tab=ar');
  const row = (await screen.findByText('Example Customer A')).closest('tr');
  expect(row.closest('.ui-records-table')).not.toBeNull();
  expect([...row.querySelectorAll('td[data-label]')].map((cell) => cell.getAttribute('data-label'))).toEqual(['Invoice', 'Amount', 'Due date', 'Days overdue', 'Bucket']);
  // the age reads in words; the bucket repeats it, so a phone card leaves that row out
  expect(within(row).getByText('143 days')).toBeInTheDocument();
  expect(within(row).getByText('Over 90 days').closest('td').className).toContain('max-[1100px]:!hidden');
  expect(screen.getByText('1 invoice')).toBeInTheDocument();
  expect(screen.queryByText('Accounts Receivable Aging')).not.toBeInTheDocument();
});
