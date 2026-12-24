// @vitest-environment jsdom
// Admin audit 12-19: the form cleared itself before the save answered, so a refused
// price had to be typed again, and it could start on a vendor that is not in its list.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const PRODUCT = { id: 'p1', name: 'Synthetic Barrier', active: true, inventoryOnHand: 10, inventoryUnit: 'oz', vendorPricing: [] };
const VENDORS = [{ id: 'v-old', name: 'Retired Vendor', active: false }, { id: 'v-new', name: 'Synthetic Supply', active: true }];
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
let save;
const sent = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/pricing')).map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  save = () => reply({ success: true });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (path.endsWith('/pricing')) return Promise.resolve(save());
    if (path.includes('/inventory/vendors')) return Promise.resolve(reply({ vendors: VENDORS }));
    if (path.includes('/movements')) return Promise.resolve(reply({ movements: [] }));
    if (path.includes('/inventory?')) return Promise.resolve(reply({ products: [PRODUCT], total: 1 }));
    return Promise.resolve(reply({}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}
async function openForm() {
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=products&productId=p1']}><Routes>
    <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
  await waitFor(() => expect(within(screen.getByLabelText('Vendor')).getByRole('option', { name: 'Synthetic Supply' })).toBeInTheDocument());
  expect(screen.getByLabelText('Vendor')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Price'), { target: { value: '45.50' } });
  fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '32 oz' } });
  const button = screen.getByRole('button', { name: 'Add Price' });
  expect(button).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Vendor'), { target: { value: 'v-new' } });
  return button;
}

it('a price needs a picked vendor, offers only vendors still in use, and saves under the one picked', async () => {
  const button = await openForm();
  expect(screen.queryByRole('option', { name: 'Retired Vendor' })).not.toBeInTheDocument();
  fireEvent.click(button);
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toMatchObject({ vendorId: 'v-new', price: 45.5, quantity: '32 oz' });
  await waitFor(() => expect(screen.getByLabelText('Price')).toHaveValue(null));
});

it('a refused price stays in the form with the reason', async () => {
  save = () => reply({ error: 'vendorSku must be 1-50 characters' }, 400);
  fireEvent.click(await openForm());
  expect(await screen.findByText('Failed: vendorSku must be 1-50 characters')).toBeInTheDocument();
  expect(screen.getByLabelText('Price')).toHaveValue(45.5);
  expect(screen.getByLabelText('Quantity')).toHaveValue('32 oz');
});

it('while a price saves, the boxes are locked and a second tap sends nothing more', async () => {
  let finish;
  save = () => new Promise((resolve) => { finish = () => resolve(reply({ success: true })); });
  const button = await openForm();
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  // Nothing can be typed over the price being saved: a save clears the boxes.
  for (const box of ['Vendor', 'Price', 'Quantity']) expect(screen.getByLabelText(box)).toBeDisabled();
  fireEvent.click(button);
  finish();
  await waitFor(() => expect(screen.getByLabelText('Price')).toHaveValue(null));
  expect(sent()).toHaveLength(1);
});
