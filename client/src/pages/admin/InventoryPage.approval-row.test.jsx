// @vitest-environment jsdom
// Inventory > Approvals: the person deciding sees what pack the price is for and where it came
// from, and one tap decides once (the list moves up after each decision).
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, json: async () => data });
const APPROVAL = {
  id: 'a1', product_name: 'Synthetic product', vendor_name: 'Synthetic Vendor', category: 'test',
  old_price: '8.00', new_price: '10.00', new_quantity: '2.5 gal', savedPrice: 8, savedPack: '2.5 gal',
  unitPrices: [{ unit: 'fl-oz', pricePerUnit: 0.03125 }, { unit: 'gal', pricePerUnit: 4 }], savedUnitPrices: [{ unit: 'fl-oz', pricePerUnit: 0.025 }, { unit: 'gal', pricePerUnit: 3.2 }],
  unitChange: { percent: 25, unit: 'gallon' }, source_url: 'https://vendor.example/item',
};
let posts;
let finishDecision;
let readList;
const show = () => render(<MemoryRouter initialEntries={['/admin/inventory?tab=approvals']}><Routes>
  <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
</Routes></MemoryRouter>);

beforeEach(() => {
  posts = [];
  readList = async () => reply({ approvals: [APPROVAL], total: 1 });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    if (options?.method === 'POST') {
      posts.push({ url: String(url), body: options.body && JSON.parse(options.body) });
      return new Promise((resolve) => { finishDecision = (answer = reply({ success: true, processed: 1 })) => resolve(answer); });
    }
    if (String(url).includes('/inventory/approvals?')) return readList();
    return Promise.resolve(reply({}));
  }));
  show();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('an approval leads with cost per unit, then the pack the price is for and the page it came from', async () => {
  expect(await screen.findByText('$0.03/fl oz · $4.00/gal')).toBeInTheDocument();
  expect(screen.getByText('$10.00 for 2.5 gal')).toBeInTheDocument();
  expect(screen.getByText(/· \$8\.00 for 2\.5 gal$/)).toHaveTextContent('/fl oz · $3.20/gal · $8.00 for 2.5 gal');
  expect(screen.getByText('25% more per gallon than the saved price')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Price page/ })).toHaveAttribute('href', 'https://vendor.example/item');
});

test('packs that cannot be compared show both prices and no percent', async () => {
  cleanup();
  readList = async () => reply({ approvals: [{ ...APPROVAL, savedPack: '12 count', unitChange: null, unitPrices: null, savedUnitPrices: [{ unit: 'each', pricePerUnit: 0.666667 }] }], total: 1 });
  show();
  expect(await screen.findByText('$10.00 for 2.5 gal')).toBeInTheDocument();
  expect(screen.getByText('$0.67/each · $8.00 for 12 count')).toBeInTheDocument();
  expect(screen.queryByText(/%/)).not.toBeInTheDocument();
});

test('a double tap on Approve decides once, and the next product cannot be tapped until the new list is on screen', async () => {
  const approve = await screen.findByRole('button', { name: 'Approve' });
  let showNewList;
  readList = () => new Promise((resolve) => {
    showNewList = () => resolve(reply({ approvals: [{ ...APPROVAL, id: 'a2', product_name: 'Next product' }], total: 1 }));
  });
  fireEvent.click(approve);
  fireEvent.click(approve);
  expect(posts).toEqual([{ url: expect.stringContaining('/approvals/a1/approve'), body: undefined }]);
  finishDecision();
  await waitFor(() => expect(showNewList).toBeDefined());
  expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
  showNewList();
  expect(await screen.findByText('Next product')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
});

test('a decision the server refuses gives the buttons back', async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  finishDecision({ ok: false, status: 409, json: async () => ({ error: 'Already decided' }) });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
  expect(screen.getByText('Failed: Already decided')).toBeInTheDocument();
});

test('the buttons for ticked rows say they act on the selection only', async () => {
  fireEvent.click(await screen.findByLabelText('Select Synthetic product from Synthetic Vendor'));
  expect(screen.getByText('1 selected')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reject selected' }));
  expect(posts[0].body).toEqual({ ids: ['a1'], action: 'reject' });
  expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
  finishDecision();
  await waitFor(() => expect(screen.queryByText('1 selected')).not.toBeInTheDocument());
});
