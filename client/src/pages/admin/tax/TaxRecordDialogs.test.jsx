// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EquipmentTab, MileageTab } from '../TaxPage.jsx';
import { EditExpense, EditRule } from './TaxRecordDialogs.jsx';

let sent;
const equipment = [{ id: 'e1', name: 'Sprayer', makeModel: 'S-100', assetCategory: 'equipment', purchaseDate: '2026-08-29', purchaseCost: 1000, currentBookValue: 0, accumulatedDepreciation: 1000, depreciationMethod: 'section_179', usefulLifeYears: 7, businessUsePct: 100, businessUseConfirmed: true, active: true }];
const entries = [
  { id: 't1', tripDate: '2026-08-29', distanceMiles: 10, startAddress: 'Shop', purpose: 'business', deductionAmount: 7, source: 'manual' },
  { id: 't2', tripDate: '2026-08-28', distanceMiles: 4, purpose: 'business', deductionAmount: 2.8, source: 'bouncie' },
];

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input, { method = 'GET', body } = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/admin/tax', '');
    if (method !== 'GET') sent.push([method, path, body && JSON.parse(body)]);
    return { ok: true, status: 200, json: async () => (path === '/equipment' ? { equipment } : path === '/mileage' ? { entries } : { success: true }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type = (label, value) => fireEvent.change(within(screen.getByRole('dialog')).getByLabelText(label), { target: { value } });
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));

it('equipment sends only what changed, and has no Delete', async () => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Sprayer' }));
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  type(/Cost/, '1250.50');
  press('Save');
  await waitFor(() => expect(sent).toEqual([['PUT', '/equipment/e1', { purchaseCost: '1250.50' }]]));
});

it('choosing MACRS asks for the recovery life', async () => {
  render(<EquipmentTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Sprayer' }));
  expect(screen.queryByLabelText(/Recovery life/)).toBeNull();
  type(/Method/, 'MACRS');
  expect(screen.getByLabelText(/Recovery life/)).toHaveValue('7');
});

it('only a trip typed in by hand opens, and Delete asks first', async () => {
  render(<MileageTab />);
  fireEvent.click(await screen.findByRole('button', { name: /Edit trip on/ }));
  type(/Miles/, '12');
  press('Save');
  await waitFor(() => expect(sent).toEqual([['PATCH', '/mileage/t1', { tripDate: '2026-08-29', startAddress: 'Shop', endAddress: '', distanceMiles: '12', purpose: 'business' }]]));
  sent = [];
  fireEvent.click(await screen.findByRole('button', { name: /Edit trip on/ }));
  press('Delete');
  const question = await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(question).toHaveTextContent('Delete the 10-mile trip from');
  expect(sent).toEqual([]);
  fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(sent).toEqual([['DELETE', '/mileage/t1', undefined]]));
});

const kinds = [{ value: 'expense', label: 'Business' }, { value: 'personal', label: 'Personal' }];
const rule = { id: 'r1', pattern: 'wawa', kind: 'expense', category_id: 'c1', priority: 10, note: null, source: 'owner' };
const openRule = (over) => {
  render(<EditRule rule={{ ...rule, ...over }} kinds={kinds} categories={[{ id: 'c1', name: 'Fuel' }]} onSaved={() => {}} />);
  press('Edit rule wawa');
};

it('a rule that stops being a business one drops its category', async () => {
  openRule();
  type(/Kind/, 'personal');
  press('Save');
  await waitFor(() => expect(sent).toEqual([['PUT', '/bank-import/ledger/rules/r1', { kind: 'personal', categoryId: '' }]]));
});

it('a built-in rule keeps its pattern and has no Delete', () => {
  openRule({ source: 'seed' });
  expect(screen.queryByLabelText(/Pattern/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
});

const expense = { id: 'x1', description: 'Lunch', vendorName: 'Deli', amount: 100, expenseDate: '2026-05-10T00:00:00.000Z', categoryId: 'c1', fromBank: false };
const openExpense = (over) => {
  render(<EditExpense expense={{ ...expense, ...over }} categories={[{ id: 'c1', name: 'Meals' }, { id: 'c2', name: 'Fuel' }]} onSaved={() => {}} />);
  press('Edit Lunch');
};

it('an expense sends only what changed', async () => {
  openExpense();
  type(/Amount/, '80.5');
  press('Save');
  await waitFor(() => expect(sent).toEqual([['PATCH', '/expenses/x1', { amount: '80.5' }]]));
});

it('a bank charge shows no amount or date, and Delete says where the bank charge goes', async () => {
  openExpense({ fromBank: true });
  expect(screen.queryByLabelText(/Amount/)).toBeNull();
  expect(screen.queryByLabelText(/Date/)).toBeNull();
  press('Delete');
  const question = await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(question).toHaveTextContent('Delete the $100.00 expense “Lunch”? Its bank charge goes back to the Inbox.');
  expect(sent).toEqual([]);
  fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(sent).toEqual([['DELETE', '/expenses/x1', undefined]]));
});
