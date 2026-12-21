// @vitest-environment jsdom
// Inventory > unit review: one picker holds every unit the server counts in. The eight buttons
// it replaces left out quarts, pints and each.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, json: async () => data });
const PRODUCT = {
  id: 'p1', name: 'Synthetic jug', category: 'test', inventoryOnHand: 2, inventoryUnit: 'jug', suggestedUnit: 'gal',
  reasons: [{ code: 'unsupported', severity: 'block', message: 'Unsupported unit: jug' }],
};
let fixes;

beforeEach(() => {
  fixes = [];
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (options?.method === 'POST') { fixes.push(JSON.parse(options.body)); return reply({ success: true }); }
    if (String(url).includes('/inventory/unit-review?')) return reply({ products: [PRODUCT], forecastRows: [] });
    return reply({});
  }));
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=unit-review']}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('the suggested unit is ready to save, and every unit the server counts in can be picked', async () => {
  const picker = await screen.findByLabelText('Unit');
  expect(picker).toHaveValue('gal');
  expect(within(picker).getAllByRole('option').map((option) => option.value))
    .toEqual(['', 'fl_oz', 'gal', 'qt', 'pt', 'ml', 'l', 'oz', 'lb', 'g', 'kg', 'each']);
  fireEvent.click(screen.getByRole('button', { name: 'Save unit' }));
  await waitFor(() => expect(fixes).toEqual([{ inventoryUnit: 'gal', convertExistingStock: true }]));
});

test('a picked unit and the conversion choice are what is sent', async () => {
  fireEvent.change(await screen.findByLabelText('Unit'), { target: { value: 'each' } });
  fireEvent.click(screen.getByLabelText('Convert existing stock and low-stock threshold'));
  fireEvent.click(screen.getByRole('button', { name: 'Save unit' }));
  await waitFor(() => expect(fixes).toEqual([{ inventoryUnit: 'each', convertExistingStock: false }]));
});

test('no unit is sent when none is picked', async () => {
  fireEvent.change(await screen.findByLabelText('Unit'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save unit' }));
  expect(await screen.findByText('Choose a unit first')).toBeInTheDocument();
  expect(fixes).toEqual([]);
});
