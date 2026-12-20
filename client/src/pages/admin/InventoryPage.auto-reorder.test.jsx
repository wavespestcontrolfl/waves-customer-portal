// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: the auto-reorder boxes had no names on the phone (the amount and the use
// per visit were told apart by their greyed example text only), and a line took two taps to pick.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const PRODUCT = {
  id: 'p1', name: 'Synthetic Station', active: true, inventoryOnHand: 10, inventoryUnit: 'fl_oz', vendorPricing: [],
  autoReorderEnabled: false, autoReorderVendorId: null, reorderQuantity: 24, perCompletionUsage: null, perCompletionServiceLines: null,
};
const reply = (data) => ({ ok: true, json: async () => data });
const sent = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [String(url), JSON.parse(init.body)]);

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/inventory/vendors')) return reply({ vendors: [{ id: 'v1', name: 'Synthetic Supply', active: true }] });
    if (path.includes('/movements')) return reply({ movements: [] });
    if (path.includes('/inventory?')) return reply({ products: [PRODUCT], total: 1 });
    return reply({});
  }));
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=products&productId=p1']}><Routes>
    <Route element={<IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
    </Route>
  </Routes></MemoryRouter>);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('saves the vendor, both amounts and the one line that was picked', async () => {
  const box = within((await screen.findByText('Auto-reorder')).parentElement);
  fireEvent.click(box.getByLabelText('Reorder when low'));
  await waitFor(() => expect(box.getByRole('option', { name: 'Synthetic Supply' })).toBeInTheDocument());
  fireEvent.change(box.getByLabelText('Reorder from'), { target: { value: 'v1' } });
  expect(box.getByLabelText('Reorder amount (fl oz)')).toHaveValue(24);
  fireEvent.change(box.getByLabelText('Used per visit (fl oz)'), { target: { value: '1.5' } });
  expect(box.getByLabelText('All')).toBeChecked();
  fireEvent.click(box.getByLabelText('Lawn'));
  expect(box.getByLabelText('All')).not.toBeChecked();
  fireEvent.click(box.getByRole('button', { name: 'Save auto-reorder' }));
  await waitFor(() => expect(sent()).toEqual([[expect.stringMatching(/\/admin\/inventory\/p1$/), {
    autoReorderEnabled: true, autoReorderVendorId: 'v1', reorderQuantity: 24, perCompletionUsage: 1.5, perCompletionServiceLines: ['lawn'],
  }]]));
});
