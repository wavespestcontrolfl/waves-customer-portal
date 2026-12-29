// @vitest-environment jsdom
// Owner 2026-12-29: a product with history could not be deleted and had no other way off the list.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const PRODUCT = { id: 'p-1', name: 'Synthetic Herbicide', active: true, inventoryOnHand: 0, inventoryUnit: 'oz', vendorPricing: [] };
let archived;
let refusal;
beforeEach(() => {
  archived = false;
  refusal = null;
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method === 'POST' && refusal) return response({ error: refusal }, 409);
    if (opts.method === 'POST') { archived = path.endsWith('/archive'); return response({ success: true }); }
    if (path.includes('/inventory/stats')) return response({ products: { total: archived ? 0 : 1, archived: archived ? 1 : 0 } });
    if (path.includes('/inventory?')) {
      const products = path.includes('stock=archived') === archived ? [{ ...PRODUCT, active: !archived, archivedAt: archived ? '2026-12-29T12:00:00Z' : null }] : [];
      return response({ products, total: products.length });
    }
    return response(path.endsWith('/vendors') ? { vendors: [] } : {});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const posts = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([url]) => String(url).split('/admin/inventory')[1]);
function mount(role = 'admin') {
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=products']}><Routes>
    <Route element={<IntelligenceBarPageDataProvider><Outlet context={{ user: { role } }} /></IntelligenceBarPageDataProvider>}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
    </Route>
  </Routes></MemoryRouter>);
}
async function confirmArchive() {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Herbicide' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
  const dialog = screen.getByRole('dialog', { name: 'Archive Synthetic Herbicide?' });
  expect(posts()).toEqual([]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Archive product' }));
  return dialog;
}

it('an archived product leaves the list, shows under Archived, and Restore brings it back', async () => {
  await confirmArchive();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Synthetic Herbicide' })).not.toBeInTheDocument());
  expect(posts()).toEqual(['/p-1/archive']);

  fireEvent.click(await screen.findByRole('button', { name: 'Archived 1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Herbicide' }));
  // Nothing on an archived product can be changed until it is restored.
  for (const name of ['Edit', 'Delete', 'Archive']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  expect(screen.queryByText('Manual Adjustment')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument());
  expect(posts()).toEqual(['/p-1/archive', '/p-1/restore']);
});

it('a refused archive says why in the dialog', async () => {
  refusal = 'Synthetic Herbicide still has an open order, so it was not archived.';
  const dialog = await confirmArchive();
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(refusal);
});

it('a technician has no Archived tab and no Archive button', async () => {
  mount('technician');
  fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Herbicide' }));
  expect(screen.queryByRole('button', { name: /Archive/ })).not.toBeInTheDocument();
});
