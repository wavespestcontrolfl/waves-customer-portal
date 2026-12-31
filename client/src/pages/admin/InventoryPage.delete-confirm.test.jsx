// @vitest-environment jsdom
// Admin audit 12-19: the product delete asked "Yes / No" under the thumb that
// had just tapped Delete, without naming the product, and hid why it failed. A
// product usage line went on one tap.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const PRODUCT = { id: 'p-1', name: 'Synthetic Herbicide', inventoryOnHand: 4, inventoryUnit: 'oz', vendorPricing: [] };
const LINE = {
  id: 'line-1', productId: 'p-1', productName: 'Synthetic Herbicide', usageAmount: null, usageUnit: 'oz',
  usagePer1000sf: '0.5000', isPrimary: false, notes: 'Spring only [usage:max_base_or_per_1000]',
};

let deleteReply;
beforeEach(() => {
  deleteReply = response({ success: true });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method === 'DELETE') return deleteReply;
    if (opts.method === 'PUT') return response({ success: true });
    if (path.includes('/inventory/stats')) return response({ products: { total: 1 } });
    if (path.endsWith('/inventory/service-usage')) return response({ services: [{ serviceType: 'Synthetic Lawn', products: [LINE], totalCost: 0 }] });
    if (path.includes('/inventory?')) return response({ products: [PRODUCT], total: 1 });
    if (path.endsWith('/vendors')) return response({ vendors: [] });
    return response({});
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sent = (method) => fetch.mock.calls.filter(([, opts]) => opts?.method === method);
const statReads = () => fetch.mock.calls.filter(([url]) => String(url).includes('/inventory/stats')).length;

function mount(tab) {
  render(<MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
    <Route element={<IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
    </Route>
  </Routes></MemoryRouter>);
}
async function askToDeleteProduct() {
  mount('products');
  fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Herbicide' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  return screen.getByRole('dialog', { name: 'Delete Synthetic Herbicide?' });
}

describe('deleting a product', () => {
  it('names the product, and Cancel deletes nothing', async () => {
    const dialog = await askToDeleteProduct();
    expect(sent('DELETE')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(sent('DELETE')).toHaveLength(0);
  });

  it('a confirmed delete sends one request and refreshes the counts', async () => {
    const dialog = await askToDeleteProduct();
    const before = statReads();
    const confirm = within(dialog).getByRole('button', { name: 'Delete product' });
    fireEvent.click(confirm);
    // A busy button keeps its name.
    expect(confirm).toHaveAttribute('aria-busy', 'true');
    expect(confirm).toHaveTextContent('Delete product');
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sent('DELETE').map(([url]) => String(url))).toEqual([expect.stringMatching(/\/admin\/inventory\/p-1$/)]);
    expect(await screen.findByText('Deleted Synthetic Herbicide')).toBeInTheDocument();
    expect(statReads()).toBeGreaterThan(before);
  });

  it('a refused delete says why in the dialog and keeps the product', async () => {
    deleteReply = response({ error: 'Synthetic Herbicide has stock movements. Deleting it would lose them, so it was not deleted.' }, 409);
    const dialog = await askToDeleteProduct();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete product' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Synthetic Herbicide has stock movements.');
    expect(within(dialog).getByRole('button', { name: 'Delete product' })).toBeEnabled();
  });

  it('a server fault shows its status, never the server\'s own text', async () => {
    deleteReply = response({ error: 'relation "products_catalog" does not exist' }, 500);
    const dialog = await askToDeleteProduct();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete product' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The server had a problem. This may have gone through, so check first.');
    expect(dialog).not.toHaveTextContent('products_catalog');
  });
});

describe('a product usage line', () => {
  it('asks before it is removed, naming the product and the service', async () => {
    mount('protocols');
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic Herbicide/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic Herbicide' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove Synthetic Herbicide from Synthetic Lawn?' });
    expect(sent('DELETE')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove product' }));
    await waitFor(() => expect(sent('DELETE').map(([url]) => String(url))).toEqual([expect.stringMatching(/\/service-usage\/line-1$/)]));
  });

  it('an edit to the amount saves the notes it was given, costing tag included', async () => {
    mount('protocols');
    const card = await screen.findByRole('group', { name: 'Synthetic Lawn' });
    fireEvent.click(within(card).getByRole('button', { name: /^Synthetic Herbicide/ }));
    expect(card).not.toHaveTextContent(/null|usage:/);
    expect(card).toHaveTextContent('Spring only');
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByDisplayValue('0.5'), { target: { value: '0.75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('PUT')).toHaveLength(1));
    expect(JSON.parse(sent('PUT')[0][1].body)).toMatchObject({ usagePer1000sf: '0.75', notes: LINE.notes });
  });

  it('offers the whole catalog when a product is added, not the first 200 by name', async () => {
    mount('protocols');
    await screen.findByRole('button', { name: /^Synthetic Herbicide/ });
    const limit = fetch.mock.calls.map(([url]) => /\/inventory\?limit=(\d+)/.exec(String(url))?.[1]).find(Boolean);
    expect(Number(limit)).toBeGreaterThanOrEqual(1000);
  });
});
