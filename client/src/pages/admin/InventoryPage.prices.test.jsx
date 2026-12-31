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
let refusal;
let approvalsRead;
beforeEach(() => {
  updates = [];
  refusal = null;
  approvalsRead = async () => reply({});
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method) return refusal || reply({ message: 'Done', imported: 1, rowsReceived: 1 });
    if (path.endsWith('/inventory/vendors')) return reply({ vendors: [{ id: 'v1', name: 'Synthetic Vendor', type: 'distributor', active: true, hasCredentials: true }] });
    if (path.endsWith('/inventory/stats')) return reply({ approvals: { pending: 3 } });
    if (path.endsWith('/price-sync/vendors')) return reply({ vendors: [VENDOR] });
    if (path.endsWith('/price-sync/needs-mapping')) return reply({ products: [{ id: 'p1', name: 'Synthetic bait' }, { id: 'p2', name: 'Synthetic gel' }] });
    if (path.includes('/inventory/approvals?')) return approvalsRead();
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
const openVendor = async () => fireEvent.click(await screen.findByRole('button', { name: /Synthetic Vendor/ }));
const sent = (part) => fetch.mock.calls.filter(([url, opts]) => opts?.method === 'POST' && String(url).endsWith(part)).map(([, opts]) => JSON.parse(opts.body));

test('Auto-map asks before its paid search, and Cancel sends nothing', async () => {
  open('vendors');
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Auto-map' }));
  const ask = await screen.findByRole('dialog');
  expect(ask).toHaveTextContent('Search the web for up to 8 products at Synthetic Vendor? This is a paid AI search.');
  fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(sent('/price-sync/auto-map')).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Auto-map' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Auto-map' }));
  await waitFor(() => expect(sent('/price-sync/auto-map')).toEqual([{ vendorId: 'v1', limit: 8 }]));
});

test('a vendor with nothing left to do shows its type and no next step', async () => {
  const saved = VENDOR.nextAction;
  try {
    VENDOR.nextAction = 'Ready for manual seed review';
    open('vendors');
    const row = (await screen.findByText('Synthetic Vendor')).closest('li');
    expect(row).toHaveTextContent('Distributor');
    expect(row).not.toHaveTextContent('Ready for');
  } finally { VENDOR.nextAction = saved; }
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

test('an old Prices link opens Vendors, where one row says what is left to do and opens the login and the price status', async () => {
  open('price-sync');
  const row = (await screen.findByText('Synthetic Vendor')).closest('li');
  expect(row).toHaveTextContent('Needs mapping');
  expect(row).not.toHaveTextContent('2 current');
  await openVendor();
  expect(row).toHaveTextContent('2 current · 1 best');
  expect(row).toHaveTextContent('3 mapped · 1 verified');
  expect(row).toHaveTextContent('manual csv');
  expect(within(row).getByRole('button', { name: 'Edit login' })).toBeInTheDocument();
  const main = within(screen.getByRole('navigation', { name: 'Inventory section' }));
  await waitFor(() => expect(main.getByRole('button', { current: 'page' })).toHaveTextContent('Vendors (3)'));
  for (const name of [/Prices/, /Approvals/, /Matching/]) expect(main.queryByRole('button', { name })).not.toBeInTheDocument();
  const sub = within(screen.getByRole('navigation', { name: 'Vendors section' }));
  expect(sub.getAllByRole('button').map((tab) => tab.textContent)).toEqual(['All vendors', 'Approvals (3)', 'Needs mapping', 'Price match', 'Rebates']);
});

const UPDATE = { id: 'e1', productName: 'Synthetic bait', vendorName: 'Synthetic Vendor', category: 'Bait', oldPrice: 8, newPrice: 10, changePercent: 25,
  pack: '2.5 gal', savedPrice: 8, savedPack: '1 gal', unitPrices: [{ unit: 'gal', pricePerUnit: 4 }], savedUnitPrices: [{ unit: 'gal', pricePerUnit: 8 }], unitChange: { percent: -50, unit: 'gallon' }, sourceUrl: 'https://vendor.example/item', approvalReason: 'Vendor price report' };
const decisions = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'POST').map(([url]) => String(url).split('/admin/inventory/')[1]);

test('a vendor price update shows its pack and source, and a double tap on Approve decides it once', async () => {
  updates = [UPDATE];
  open('approvals');
  const list = within((await screen.findByRole('heading', { name: 'Vendor price updates' })).closest('section'));
  expect(list.getByRole('heading', { name: 'Synthetic Vendor' })).toBeInTheDocument();
  for (const text of ['$8.00/gal · $8.00 for 1 gal', '$4.00/gal', '$10.00 for 2.5 gal', '50% less per gallon than the saved price']) expect(list.getByText(text)).toBeInTheDocument();
  expect(list.getByRole('link', { name: /Price page/ })).toHaveAttribute('href', 'https://vendor.example/item');
  expect(screen.queryByText('No pending approvals')).not.toBeInTheDocument();
  const statsReads = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/inventory/stats')).length;
  const before = statsReads();
  updates = [];
  fireEvent.click(list.getByRole('button', { name: 'Approve' }));
  fireEvent.click(list.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByText('No pending approvals')).toBeInTheDocument();
  expect(decisions()).toEqual(['price-sync/review-queue/e1/approve']);
  expect(statsReads()).toBe(before + 1);
});

test('Reject sends a rejection, and an update decided elsewhere says so and leaves the list', async () => {
  updates = [UPDATE, { ...UPDATE, id: 'e2', productName: 'Synthetic gel' }];
  open('approvals');
  await screen.findByText('Synthetic gel');
  updates = [updates[1]];
  fireEvent.click(screen.getAllByRole('button', { name: 'Reject' })[0]);
  await waitFor(() => expect(screen.queryByText('Synthetic bait')).not.toBeInTheDocument());
  expect(decisions()).toEqual(['price-sync/review-queue/e1/reject']);
  refusal = { ok: false, status: 409, json: async () => ({ error: 'Already decided' }) };
  updates = [];
  await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  expect(await screen.findByText('Failed: Already decided')).toBeInTheDocument();
  expect(await screen.findByText('No pending approvals')).toBeInTheDocument();
});

test.each([
  ['fails', async () => ({ ok: false, status: 500, json: async () => ({ error: 'synthetic failure' }) })],
  ['is slow', () => new Promise(() => {})],
])('a vendor price update can still be approved when the approvals read %s', async (_, read) => {
  approvalsRead = read;
  updates = [UPDATE];
  open('approvals');
  await screen.findByRole('heading', { name: 'Vendor price updates' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(decisions()).toEqual(['price-sync/review-queue/e1/approve']));
});

test('an export shows the file to copy', async () => {
  open('mapping');
  fireEvent.click(await screen.findByRole('button', { name: 'Export mappings' }));
  expect(await screen.findByRole('textbox', { name: 'price-sync.csv' })).toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/price-sync/mappings/export?mode=existing'))).toBe(true);
});
