// @vitest-environment jsdom
// A product's staff photo in Inventory: the office adds or replaces it; a technician only sees it.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const productId = '10000000-0000-4000-8000-000000000003';
const reply = (data) => ({ ok: true, json: async () => data });
const mount = (role, photoUrl) => {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/movements')) return reply({ movements: [] });
    if (path.includes('/inventory/vendors')) return reply({ vendors: [] });
    if (path.includes('/inventory?')) return reply({ products: [{ id: productId, name: 'Termidor SC', photoUrl, vendorPricing: [] }], total: 1 });
    return reply({ success: true });
  }));
  render(<MemoryRouter initialEntries={[`/admin/inventory?tab=products&search=Termidor&productId=${productId}`]}><Routes>
    <Route element={<IntelligenceBarPageDataProvider><Outlet context={{ user: { role } }} /></IntelligenceBarPageDataProvider>}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
    </Route>
  </Routes></MemoryRouter>);
};

beforeEach(() => { vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('the office picks a photo and it is sent as one file', async () => {
  mount('admin', null);
  await screen.findByRole('button', { name: 'Add photo' });
  const file = new File(['synthetic'], 'jug.jpg', { type: 'image/jpeg' });
  fireEvent.change(screen.getByLabelText('Photo of Termidor SC'), { target: { files: [file] } });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith(`/admin/inventory/${productId}/photo`))).toBe(true));
  const [, init] = fetch.mock.calls.find(([url]) => String(url).endsWith('/photo'));
  expect(init.method).toBe('POST');
  expect(init.body.get('photo').name).toBe('jug.jpg');
  expect(new Headers(init.headers).has('Content-Type')).toBe(false);
});

it('a product with a photo offers Replace; a technician sees the photo and no button', async () => {
  mount('admin', 'https://signed.example/a');
  await screen.findByRole('button', { name: 'Replace photo' });
  cleanup();
  mount('technician', 'https://signed.example/a');
  await waitFor(() => expect(document.querySelector('img[src="https://signed.example/a"]')).toBeTruthy());
  expect(screen.queryByRole('button', { name: /photo/ })).toBeNull();
});

it.each(['admin', 'technician'])('the product list shows the picture beside the name (%s)', async (role) => {
  mount(role, 'https://signed.example/a');
  const row = (await screen.findByRole('button', { name: 'Termidor SC' })).closest('tr');
  expect(row.querySelector('img[src="https://signed.example/a"]')).toBeTruthy();
});

it.each(['admin', 'technician'])("an opened product's own picture opens large, like the one in its row (%s)", async (role) => {
  mount(role, 'https://signed.example/a');
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Enlarge picture of Termidor SC' })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole('button', { name: 'Enlarge picture of Termidor SC' })[1]);
  expect(screen.getByRole('dialog', { name: 'Termidor SC' })).toBeInTheDocument();
});
