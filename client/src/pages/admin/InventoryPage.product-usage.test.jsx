// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: Product usage from a phone. The server stores every add, so a double tap
// used to put a product in a service twice and count its cost twice. The unit list had no fluid ounces, the
// unit of most stored rows, so a liquid could not be added in its own unit.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, status: 200, json: async () => data });
const SERVICES = [{ serviceType: 'Synthetic Lawn', totalCost: 0, products: [
  { id: 'line-1', productId: 'p1', productName: 'Synthetic fertilizer', usageAmount: 3, usageUnit: 'can', costWarning: 'No normalized cost data for Synthetic fertilizer' },
] }];
const LINES = [
  { serviceLine: 'lawn', status: 'warning', templateCount: 2, cogsRows: 1, missingCostRows: 1,
    warnings: [{ serviceType: 'Synthetic Lawn', productName: 'Synthetic fertilizer', warning: 'No normalized cost data for Synthetic fertilizer' }] },
  { serviceLine: 'rodent', status: 'missing', templateCount: 1, cogsRows: 0, missingCostRows: 0, warnings: [] },
];
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method) return reply({ success: true });
    if (path.endsWith('/service-usage')) return reply({ services: SERVICES });
    if (path.endsWith('/protocol-health')) return reply({ lines: LINES });
    if (path.includes('/inventory?')) return reply({ products: [{ id: 'p1', name: 'Synthetic fertilizer' }, { id: 'p2', name: 'Synthetic bait' }], total: 2 });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (query = '') => render(
  <MemoryRouter initialEntries={[`/admin/inventory?tab=protocols${query}`]}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
      <Route path="/admin/dispatch" element={<div>Service SOPs page</div>} />
    </Route>
  </Routes></MemoryRouter>,
);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const openProduct = async () => fireEvent.click(await screen.findByRole('button', { name: /^Synthetic fertilizer/ }));
const adds = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([, opts]) => JSON.parse(opts.body));

test('a double tap in the add form stores the product once', async () => {
  open('&serviceLine=rodent&add=1');
  expect(await screen.findByRole('heading', { name: 'Rodent Control' })).toBeInTheDocument();
  type('Product', 'p2');
  type('Amount', '2');
  type('Unit', 'blocks');
  const save = screen.getAllByRole('button', { name: 'Add product' }).find((button) => !button.disabled);
  fireEvent.click(save);
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Rodent Control' })).not.toBeInTheDocument());
  expect(adds()).toEqual([{
    serviceType: 'Rodent Control', productId: 'p2', usageAmount: 2, usageUnit: 'blocks', usagePer1000sf: null, isPrimary: false, notes: '',
  }]);
});

test('All lists what each service line still needs, and a tap opens that line', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: /^Lawn\s*Needs prices/ }));
  expect(screen.getByText('1 product · 1 without a cost')).toBeInTheDocument();
  expect(screen.getByText('Needs a price or package size')).toBeInTheDocument();
  expect(within(screen.getByRole('group', { name: 'Service line' })).getByRole('button', { name: 'Lawn' })).toHaveAttribute('aria-pressed', 'true');
  tap('Service SOPs');
  expect(await screen.findByText('Service SOPs page')).toBeInTheDocument();
});

test('a service line without products opens the add form for its usual service', async () => {
  open('&serviceLine=rodent');
  fireEvent.click(await screen.findByRole('button', { name: 'Add product' }));
  expect(screen.getByRole('heading', { name: 'Rodent Control' })).toBeInTheDocument();
});

test('a new service type needs a name, then opens its own add form', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'New service type' }));
  expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  type('Service type', ' Synthetic Mole ');
  tap('Create');
  expect(screen.getByRole('heading', { name: 'Synthetic Mole' })).toBeInTheDocument();
});

test('the unit list has fluid ounces and every unit already stored, by the names people read', async () => {
  open('&serviceLine=rodent&add=1');
  const units = within(await screen.findByLabelText('Unit')).getAllByRole('option').map((option) => [option.value, option.textContent]);
  expect(units).toContainEqual(['fl_oz', 'fl oz']);
  expect(units).toContainEqual(['can', 'can']);
  expect(new Set(units.map(([value]) => value)).size).toBe(units.length);
});

test('Edit opens the same form in the row, and a double tap on Save sends one change', async () => {
  open();
  await openProduct();
  tap('Edit');
  expect(screen.getByRole('heading', { name: 'Synthetic fertilizer' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Product')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Unit')).toHaveDisplayValue('can');
  type('Amount', '4');
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());
  const puts = fetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT');
  expect(puts).toHaveLength(1);
  expect(puts[0][0]).toContain('/service-usage/line-1');
  expect(JSON.parse(puts[0][1].body)).toMatchObject({ usageAmount: '4', usageUnit: 'can' });
});

test('a row shows the product, its amount and what it needs; a tap opens its price and actions', async () => {
  open();
  const row = await screen.findByRole('button', { name: /^Synthetic fertilizer/ });
  expect(row).toHaveTextContent('3 can');
  expect(row).toHaveTextContent('Needs a price or package size');
  expect(row).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  await openProduct();
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'Remove Synthetic fertilizer' })).toBeInTheDocument();
  expect(screen.queryByText(/normalized|COGS|Templates|\/app/)).not.toBeInTheDocument();
});

test('All keeps the services of one line together, Foam Drill Treatment sits with termite and a palm injection with trees', async () => {
  const service = (serviceType, over = {}) => ({ serviceType, totalCost: 4.1, products: [
    { id: serviceType, productName: `${serviceType} product`, usageAmount: '0.5000', usageUnit: 'fl_oz', usagePer1000sf: '32.0000', costPerApp: 4.1, bestPrice: '39.08', unitPrices: [{ unit: 'fl-oz', pricePerUnit: 0.31 }, { unit: 'gal', pricePerUnit: 39.08 }], ...over },
  ] });
  const answer = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, opts) => (String(url).endsWith('/service-usage') && !opts?.method
    ? reply({ services: [service('Bora-Care Treatment'), service('Flea Treatment'), service('Palm Fungal Injection'), service('Foam Drill Treatment'), service('Lawn Care')] })
    : answer(url, opts)));
  open();
  await screen.findByRole('group', { name: 'Flea Treatment' });
  const cards = () => screen.getAllByRole('group').map((group) => group.getAttribute('aria-label')).filter((name) => name && name !== 'Service line');
  expect(cards()).toEqual(['Flea Treatment', 'Bora-Care Treatment', 'Foam Drill Treatment', 'Lawn Care', 'Palm Fungal Injection']);
  const card = screen.getByRole('group', { name: 'Flea Treatment' });
  expect(card).toHaveTextContent('Cost $4.10');
  fireEvent.click(within(card).getByRole('button', { name: /^Flea Treatment product\s*0\.5 fl oz/ }));
  expect(within(card).getByText('32 fl oz')).toBeInTheDocument();
  expect(within(card).getByText('$0.31/fl oz · $39.08/gal')).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('group', { name: 'Service line' })).getByRole('button', { name: 'Termite' }));
  expect(cards()).toEqual(['Bora-Care Treatment', 'Foam Drill Treatment']);
});
