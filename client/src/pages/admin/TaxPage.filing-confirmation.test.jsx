// @vitest-environment jsdom
// Payroll layer 2: marking a filing filed or paid asks for an optional
// confirmation number (Cancel aborts the change, blank sends none), and a
// completed row shows it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FilingCalendarTab, EquipmentTab } from './TaxPage.jsx';

const filings = [
  { id: 'f-open', sourceKey: null, filingType: 'payroll_941', title: 'Form 941 — Q1 2099', periodLabel: 'Q1 2099', dueDate: '2099-04-30', status: 'upcoming', amountDue: 120.5, amountPaid: null, filedDate: null, paidDate: null, confirmationNumber: null, notes: 'Pay on EFTPS by 8 PM ET the day before the due date.' },
  { id: 'f-done', filingType: 'payroll_941', title: 'Form 941 — Q4 2098', periodLabel: 'Q4 2098', dueDate: '2099-01-31', status: 'filed', amountDue: null, amountPaid: null, filedDate: '2099-01-20', paidDate: null, confirmationNumber: 'EFT-998877', notes: 'A pay run changed after this was marked done.' },
];
let puts;
let seenInBank;
let list;

beforeEach(() => {
  puts = [];
  seenInBank = false;
  list = filings;
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (!options.method || options.method === 'GET') {
      if (String(url).endsWith('/tax/equipment')) return { ok: true, json: async () => ({ equipment: [{
        id: 'v1', active: true, assetCategory: 'vehicle', name: 'Test van', businessUsePct: 84,
        purchaseDate: '2026-01-01', currentBookValue: 0, accumulatedDepreciation: 0,
      }] }) };
    }
    if (options.method === 'PUT') {
      puts.push({ url: String(url), body: JSON.parse(options.body) });
      return { ok: true, json: async () => ({ success: true }) };
    }
    return { ok: true, json: async () => ({ filings: seenInBank ? list.map(f => ({ ...f, bankSeenOn: '2099-04-28' })) : list }) };
  }));
});
afterEach(() => { filings[0].sourceKey = null; cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const markFiled = async () => {
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Form 941 — Q1 2099')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('Filing status'), { target: { value: 'filed' } });
};

it('shows the confirmation number on a completed row', async () => {
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Conf. EFT-998877')).toBeInTheDocument());
});

it('shows the date a payment was seen in the bank on both cards, and nothing without it', async () => {
  const first = render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Form 941 — Q1 2099')).toBeInTheDocument());
  expect(screen.queryByText(/Seen in the bank on/)).toBeNull();
  first.unmount();
  seenInBank = true;
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getAllByText(/Seen in the bank on/)).toHaveLength(2));
});

it('shows the notes on both the upcoming and the completed cards', async () => {
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Pay on EFTPS by 8 PM ET the day before the due date.')).toBeInTheDocument());
  expect(screen.getByText('A pay run changed after this was marked done.')).toBeInTheDocument();
});

it('sends the trimmed confirmation number when marking filed', async () => {
  await markFiled();
  fireEvent.change(screen.getByLabelText('Confirmation number'), { target: { value: '  EFT-555  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Mark filed' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].url).toContain('/admin/tax/filings/f-open');
  expect(puts[0].body).toMatchObject({ status: 'filed', confirmationNumber: 'EFT-555' });
});

it('sends no confirmation number when the prompt is left blank', async () => {
  await markFiled();
  fireEvent.change(screen.getByLabelText('Confirmation number'), { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Mark filed' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].body.status).toBe('filed');
  expect(puts[0].body).not.toHaveProperty('confirmationNumber');
});

it('a payroll row requires the confirmation number: a blank answer sends nothing', async () => {
  filings[0].sourceKey = 'payroll:941:2099-Q1';
  await markFiled();
  fireEvent.change(screen.getByLabelText('Confirmation number'), { target: { value: '  ' } });
  expect(screen.getByRole('button', { name: 'Mark filed' })).toBeDisabled();
  expect(puts).toHaveLength(0);
});

it('cancelling the prompt aborts the status change', async () => {
  await markFiled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByLabelText('Filing status')).toBeEnabled());
  expect(puts).toHaveLength(0);
});

it('asks for the amount first, then the confirmation number, when marking paid', async () => {
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Form 941 — Q1 2099')).toBeInTheDocument());
  fireEvent.change(screen.getByLabelText('Filing status'), { target: { value: 'paid' } });
  expect(screen.getByLabelText('Amount paid')).toHaveValue('120.5');
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.change(await screen.findByLabelText('Confirmation number'), { target: { value: 'PAY-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Mark paid' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].body).toMatchObject({ status: 'paid', amountPaid: 120.5, confirmationNumber: 'PAY-1' });
});

it('keeps a Late filing in the open list with its status control, and shows no Deadlines list once none is open', async () => {
  list = [{ ...filings[0], status: 'late' }, filings[1]];
  const first = render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Form 941 — Q1 2099')).toBeInTheDocument());
  expect(screen.getByLabelText('Filing status')).toHaveValue('late');
  expect(screen.getByText('Deadlines')).toBeInTheDocument();
  expect(screen.getByText('Completed (1)')).toBeInTheDocument();
  first.unmount();
  list = [filings[1]];
  render(<FilingCalendarTab />);
  expect(await screen.findByText('Completed (1)')).toBeInTheDocument();
  expect(screen.queryByText('Deadlines')).toBeNull();
  expect(screen.queryByLabelText('Filing status')).toBeNull();
});

it('treats skipped filings as completed and hides skipped from payroll rows', async () => {
  list = [
    { ...filings[0], sourceKey: 'payroll:941:2099-Q1' },
    { ...filings[1], id: 'f-skipped', title: 'FL Sales Tax Return (DR-15) — Nov 2026', status: 'skipped', filedDate: null, confirmationNumber: null },
  ];
  render(<FilingCalendarTab />);
  await waitFor(() => expect(screen.getByText('Completed (1)')).toBeInTheDocument());
  expect(screen.getByText('FL Sales Tax Return (DR-15) — Nov 2026')).toBeInTheDocument();
  const options = Array.from(screen.getByLabelText('Filing status').querySelectorAll('option')).map((o) => o.value);
  expect(options).not.toContain('skipped');
});

it('does not mark a filing paid when staff cancel the second question', async () => {
  render(<FilingCalendarTab />);
  fireEvent.change(await screen.findByLabelText('Filing status'), { target: { value: 'paid' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByLabelText('Filing status')).toBeEnabled());
  expect(puts).toHaveLength(0);
});

it.each([['yes', true], ['no', false]])('saves only the explicit vehicle exemption choice %s', async (choice, expected) => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm for depreciation' }));
  const save = screen.getByRole('button', { name: 'Save vehicle use' });
  expect(save).toBeDisabled();
  const pct = screen.getByLabelText('Business use (%)');
  expect(pct).toHaveValue('84');
  fireEvent.change(screen.getByLabelText('Depreciation limits'), { target: { value: choice } });
  for (const value of ['', '101', '-1', 'abc']) {
    fireEvent.change(pct, { target: { value } });
    expect(save).toBeDisabled();
  }
  fireEvent.change(pct, { target: { value: '77.5' } });
  fireEvent.click(save);
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].body).toEqual({ businessUsePct: 77.5, luxuryAutoExempt: expected });
});

it('does not save a non-exempt vehicle when staff dismiss the dialog', async () => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm for depreciation' }));
  fireEvent.change(screen.getByLabelText('Depreciation limits'), { target: { value: 'no' } });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(puts).toHaveLength(0);
});
