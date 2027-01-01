// @vitest-environment jsdom
// Contract rule 28: a Tax tab keeps its buttons and filters while it loads, and opens again on its last rows, locked until
// the server answers. One year's expenses never show under another year.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EquipmentTab, ExpensesTab, FilingCalendarTab, MileageTab, TaxRatesTab } from './TaxPage';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

const YEAR = String(new Date().getFullYear());
const ANSWERS = {
  '/tax/rates': () => ({ rates: [{ id: 'r1', status: 'current', county: 'Synthetic', combinedRate: 0.07 }] }),
  '/tax/equipment': () => ({ equipment: [{ id: 'e1', name: 'Synthetic Sprayer', active: true, purchaseCost: 10, currentBookValue: 5, accumulatedDepreciation: 5 }] }),
  '/tax/expenses': (url) => ({ expenses: [{ id: 'x1', description: `Synthetic ${url.searchParams.get('year')}`, amount: 5, expenseDate: `${YEAR}-01-02` }], total: 1, summary: [{ category: null, count: 3, total: 5, deductible: 5 }] }),
  '/tax/filings': () => ({ filings: [{ id: 'f1', title: 'Synthetic filing', status: 'upcoming', dueDate: '2026-12-30' }] }),
  '/tax/mileage': () => ({ entries: [{ id: 'm1', startAddress: 'Synthetic Shop', distanceMiles: 3, purpose: 'business' }] }),
  '/tax/mileage/stats': () => ({ totalTrips: 1, totalMiles: 3, totalDeduction: 2, irsRate: 0.7 }),
};
let waiting; // reads held back, or null to answer at once
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  vi.stubGlobal('fetch', vi.fn((input, options = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const answer = { ok: true, json: async () => ANSWERS[url.pathname.replace('/api/admin', '')]?.(url) || {} };
    return waiting && !options.method ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it.each([
  ['Rates', TaxRatesTab, /^Synthetic County/, null],
  ['Equipment', EquipmentTab, 'Synthetic Sprayer', 'Add equipment'],
  ['Expenses', ExpensesTab, `Synthetic ${YEAR}`, 'Add expense'],
  ['Filings', FilingCalendarTab, 'Synthetic filing', null],
  ['Mileage', MileageTab, 'Synthetic Shop', 'Add trip'],
])('%s keeps its frame on a first load, and opens again on its last rows, locked until the server answers', async (_, Tab, text, button) => {
  waiting = [];
  render(<Tab />);
  expect(screen.getByText(/^Loading .+…$/)).toBeInTheDocument();
  if (button) expect(screen.getByRole('button', { name: button })).toBeEnabled();
  await answerAll();
  expect((await screen.findByText(text)).closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  render(<Tab />);
  expect(screen.getByText(text).closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText(text).closest('[data-held]')).toBeNull());
});

it('another year shows none of this year\'s expenses or its uncategorized count while it loads', async () => {
  render(<ExpensesTab />);
  await screen.findByText(`Synthetic ${YEAR}`);
  expect(screen.getByRole('button', { name: /AI-categorize/ })).toBeEnabled();
  waiting = [];
  fireEvent.change(screen.getByLabelText('Tax year'), { target: { value: String(YEAR - 1) } });
  expect(screen.queryByText(`Synthetic ${YEAR}`)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /AI-categorize/ })).not.toBeInTheDocument();
  await answerAll();
  expect(await screen.findByText(`Synthetic ${YEAR - 1}`)).toBeInTheDocument();
});

it('old expenses never start a paid AI run, and old trips cannot be selected', async () => {
  for (const [Tab, control] of [[ExpensesTab, () => screen.getByRole('button', { name: /AI-categorize/ })], [MileageTab, () => screen.getByLabelText('Select all')]]) {
    waiting = null;
    render(<Tab />);
    await waitFor(() => expect(control()).toBeEnabled());
    cleanup();
    waiting = [];
    render(<Tab />);
    expect(control()).toBeDisabled();
    cleanup();
  }
});
