// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: vendor prices from a phone. Auto-map is a paid AI web search, and a single tap
// used to start it. Two taps on Import sent the mappings twice.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, status: 200, json: async () => data });
const VENDOR = {
  id: 'v1', name: 'Synthetic Vendor', connections: [{ id: 'c1', type: 'manual_csv', approvalStatus: 'approved', credentialStatus: 'missing' }],
  mappedProducts: 3, verifiedMappings: 1, currentPrices: 2, bestPrices: 1, pendingApprovals: 0, nextAction: 'Needs mapping',
};
let updates;
beforeEach(() => {
  updates = [];
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method) return reply({ message: 'Done', imported: 1, rowsReceived: 1 });
    if (path.endsWith('/inventory/vendors')) return reply({ vendors: [{ id: 'v1', name: 'Synthetic Vendor', type: 'distributor', active: true, hasCredentials: true }] });
    if (path.endsWith('/inventory/stats')) return reply({ approvals: { pending: 3 } });
    if (path.endsWith('/price-sync/vendors')) return reply({ vendors: [VENDOR] });
    if (path.endsWith('/price-sync/needs-mapping')) return reply({ products: [{ id: 'p1', name: 'Synthetic bait' }, { id: 'p2', name: 'Synthetic gel' }] });
    if (path.endsWith('/price-sync/review-queue')) return reply({ approvals: updates });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (tab) => render(
  <MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>,
);
const sent = (part) => fetch.mock.calls.filter(([url, opts]) => opts?.method === 'POST' && String(url).endsWith(part)).map(([, opts]) => JSON.parse(opts.body));

test('Auto-map asks before its paid search, and Cancel sends nothing', async () => {
  open('vendors');
  fireEvent.click(await screen.findByRole('button', { name: 'Auto-map' }));
  const ask = await screen.findByRole('dialog');
  expect(ask).toHaveTextContent('Search the web for up to 8 products at Synthetic Vendor? This is a paid AI search.');
  fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(sent('/price-sync/auto-map')).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Auto-map' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Auto-map' }));
  await waitFor(() => expect(sent('/price-sync/auto-map')).toEqual([{ vendorId: 'v1', limit: 8 }]));
});

test('two taps on Import send the mappings once, and the result shows what was imported', async () => {
  open('mapping');
  expect(await screen.findByText('Synthetic gel')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: '2 products' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Import CSV' }));
  fireEvent.change(screen.getByLabelText('Mapping CSV to import'), { target: { value: 'internal_product_id,vendor_id\np1,v1' } });
  const importButton = screen.getByRole('button', { name: 'Import mappings' });
  fireEvent.click(importButton);
  fireEvent.click(importButton);
  expect(await screen.findByText(/Imported 1 of 1 rows/)).toBeInTheDocument();
  expect(sent('/price-sync/mappings/import')).toHaveLength(1);
});

test('an old Prices link opens Vendors, where one card holds the login and the price status', async () => {
  open('price-sync');
  const card = (await screen.findByText('Synthetic Vendor')).closest('.ui-card');
  expect(card).toHaveTextContent('Login saved');
  expect(card).toHaveTextContent('2 current prices · 1 best');
  expect(card).toHaveTextContent('3 mapped · 1 verified');
  expect(card).toHaveTextContent('manual csv');
  expect(within(card).getByRole('button', { name: 'Edit login' })).toBeInTheDocument();
  const main = within(screen.getByRole('navigation', { name: 'Inventory section' }));
  await waitFor(() => expect(main.getByRole('button', { current: 'page' })).toHaveTextContent('Vendors (3)'));
  for (const name of [/Prices/, /Approvals/, /Matching/]) expect(main.queryByRole('button', { name })).not.toBeInTheDocument();
  const sub = within(screen.getByRole('navigation', { name: 'Vendors section' }));
  expect(sub.getAllByRole('button').map((tab) => tab.textContent)).toEqual(['All vendors', 'Approvals (3)', 'Needs mapping', 'Price match']);
});

test('Approvals also lists the vendor price updates, view only, and leaves them out when there are none', async () => {
  updates = [{ id: 'e1', productName: 'Synthetic bait', vendorName: 'Synthetic Vendor', oldPrice: 8, newPrice: 10, changePercent: 25, sourceType: 'manual_csv', confidence: 0.9 }];
  open('approvals');
  const table = await screen.findByRole('table', { name: 'Vendor price updates' });
  expect(table).toHaveTextContent('$10.00');
  expect(within(table).queryByRole('button')).not.toBeInTheDocument();
  cleanup();
  updates = [];
  open('approvals');
  expect(await screen.findByText('No pending approvals')).toBeInTheDocument();
  expect(screen.queryByText(/Vendor price updates/)).not.toBeInTheDocument();
});

test('an export shows the file to copy', async () => {
  open('mapping');
  fireEvent.click(await screen.findByRole('button', { name: 'Export mappings' }));
  expect(await screen.findByRole('textbox', { name: 'price-sync.csv' })).toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/price-sync/mappings/export?mode=existing'))).toBe(true);
});
