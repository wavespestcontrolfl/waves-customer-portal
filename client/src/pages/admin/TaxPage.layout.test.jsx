// @vitest-environment jsdom
// Taxes page phone layout (admin audit 2026-12-19): the Mileage trips and the
// Import rows are record cards on a phone, so each value carries its column
// name. "Select all" sits above the trips, because a card list has no header
// row to hold it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { BankImportTab, MileageTab } from './TaxPage.jsx';

const TRIPS = [
  { id: 't1', tripDate: '2026-12-01', startAddress: '1 Sample Way', endAddress: '2 Example Court', distanceMiles: 12.5, purpose: 'business', deductionAmount: 8.75, source: 'manual' },
  { id: 't2', tripDate: '2026-12-02', startAddress: '2 Example Court', endAddress: '1 Sample Way', distanceMiles: 3, purpose: 'unclassified', deductionAmount: 0, source: 'bouncie' },
];
const BANK_LINE = { id: 'b1', txn_date: '2026-12-03', account_label: 'Example Card 5678', description: 'SAMPLE HARDWARE STORE', direction: 'debit', amount: 42.5, status: 'ignored', suggestion: null };

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    const json = (data) => ({ ok: true, status: 200, json: async () => data });
    if (path.endsWith('/mileage/stats')) return json({ totalMiles: 15.5, totalDeduction: 8.75, totalTrips: 2, irsRate: 0.7 });
    if (path.endsWith('/mileage')) return json({ entries: TRIPS });
    return json({ counts: {}, transactions: [BANK_LINE], months: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const cardLabels = (row) => [...row.querySelectorAll('td[data-label]')].map((cell) => cell.getAttribute('data-label'));

it('each trip is a record card: every value carries its column name, and the tick box has no printed label', async () => {
  render(<MileageTab />);
  const row = (await screen.findByText('12.5')).closest('tr');
  expect(row.closest('.ui-records-table')).not.toBeNull();
  expect(cardLabels(row)).toEqual(['Date', 'From', 'To', 'Miles', 'Purpose', 'Deduction', 'Source']);
  expect(within(row).getByLabelText('Select trip').closest('td')).not.toHaveAttribute('data-label');
});

it('Select all sits above the trips, outside the table, and turns every listed trip on or off', async () => {
  render(<MileageTab />);
  const all = await screen.findByLabelText('Select all');
  expect(all.closest('table')).toBeNull();
  fireEvent.click(all);
  expect(screen.getAllByLabelText('Select trip').map((box) => box.getAttribute('aria-checked'))).toEqual(['true', 'true']);
  expect(screen.getByText('2 selected')).toBeInTheDocument();
  fireEvent.click(all);
  expect(screen.getAllByLabelText('Select trip').map((box) => box.getAttribute('aria-checked'))).toEqual(['false', 'false']);
  expect(screen.queryByText('2 selected')).not.toBeInTheDocument();
});

// The table shows the dash; the phone card drops a Suggestion line that holds
// nothing but that dash. Both hang on the dash being marked and alone.
it('each imported bank line is a record card, and a line with no suggestion holds only the marked dash', async () => {
  render(<BankImportTab />);
  const row = (await screen.findByText('SAMPLE HARDWARE STORE')).closest('tr');
  expect(row.closest('.ui-records-table')).not.toBeNull();
  expect(cardLabels(row)).toEqual(['Date', 'Account', 'Amount', 'Status', 'Suggestion']);
  const dash = within(row.querySelector('td[data-label="Suggestion"]')).getByText('—');
  expect(dash).toHaveAttribute('data-empty');
  expect(dash.parentElement.children).toHaveLength(1);
});
