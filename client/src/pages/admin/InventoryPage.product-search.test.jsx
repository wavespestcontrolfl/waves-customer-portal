// @vitest-environment jsdom
// Admin audit 12-19: one blank search box replaces the category dropdown, waits
// for a pause in typing, and a link to a product opens it wherever it sorts.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Outlet, Route, Routes, useNavigate } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body) => ({ ok: true, status: 200, json: async () => body });
const PRODUCTS = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic Herbicide', active: true, vendorPricing: [] },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Synthetic Retired Bait', active: false, vendorPricing: [] },
];

let rowsFor;
beforeEach(() => {
  rowsFor = () => PRODUCTS;
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/inventory/stats')) return response({ products: { total: 51 } });
    if (path.includes('/inventory?')) return response({ products: rowsFor(path), total: 51 });
    if (path.endsWith('/vendors')) return response({ vendors: [] });
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const paths = (part) => fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));
const lists = () => paths('/inventory?');

function Host() {
  const navigate = useNavigate();
  return <IntelligenceBarPageDataProvider>
    <button type="button" onClick={() => navigate(`/admin/inventory?tab=products&productId=${PRODUCTS[1].id}`)}>Open linked product</button>
    <Outlet context={{ user: { role: 'admin' } }} />
  </IntelligenceBarPageDataProvider>;
}
async function mount(query = 'tab=products') {
  render(<MemoryRouter initialEntries={[`/admin/inventory?${query}`]}><Routes>
    <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
  await screen.findByRole('button', { name: 'Synthetic Herbicide' });
}

describe('Products search', () => {
  it('is one box that says Search, with no category dropdown beside it', async () => {
    await mount();
    const box = screen.getByRole('searchbox', { name: 'Search' });
    expect(box).toHaveAttribute('placeholder', 'Search');
    expect(screen.queryByLabelText('Product category')).not.toBeInTheDocument();
  });

  it('sends one request for a typed word, and never reads the vendors again', async () => {
    await mount();
    const before = lists().length;
    const box = screen.getByRole('searchbox', { name: 'Search' });
    for (const typed of ['f', 'fu', 'fun', 'fung', 'fungicide']) fireEvent.change(box, { target: { value: typed } });
    expect(lists()).toHaveLength(before);
    await waitFor(() => expect(lists()).toHaveLength(before + 1));
    expect(lists().at(-1)).toContain('search=fungicide');
    expect(paths('/inventory/vendors')).toHaveLength(1);
  });

  it('marks a product that is no longer in use', async () => {
    await mount();
    expect(screen.getByRole('button', { name: 'Synthetic Retired Bait' })).toHaveTextContent('Inactive');
    expect(screen.getByRole('button', { name: 'Synthetic Herbicide' })).not.toHaveTextContent('Inactive');
  });

  it('asks for the linked product, and a second link opens its own product', async () => {
    await mount(`tab=products&productId=${PRODUCTS[0].id}`);
    expect(lists()[0]).toContain(`productId=${PRODUCTS[0].id}`);
    expect(screen.getByRole('button', { name: 'Synthetic Herbicide' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Open linked product' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Synthetic Retired Bait' })).toHaveAttribute('aria-expanded', 'true'));
    expect(lists().at(-1)).toContain(`productId=${PRODUCTS[1].id}`);
  });

  it('steps back when the last row of the last page is gone', async () => {
    rowsFor = (path) => (path.includes('page=2') ? [] : PRODUCTS);
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(() => expect(paths('page=2')).toHaveLength(1));
    await waitFor(() => expect(lists().at(-1)).toContain('page=1'));
    expect(await screen.findByRole('button', { name: 'Synthetic Herbicide' })).toBeInTheDocument();
  });
});
