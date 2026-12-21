// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: Prices from a phone. Auto-map is a paid AI web search, and a single tap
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
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method) return reply({ message: 'Done', imported: 1, rowsReceived: 1 });
    if (path.endsWith('/price-sync/vendors')) return reply({ vendors: [VENDOR] });
    if (path.endsWith('/price-sync/needs-mapping')) return reply({ products: [{ id: 'p1', name: 'Synthetic bait' }, { id: 'p2', name: 'Synthetic gel' }] });
    if (path.endsWith('/price-sync/review-queue')) return reply({ approvals: [] });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = () => render(
  <MemoryRouter initialEntries={['/admin/inventory?tab=price-sync']}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>,
);
const sent = (part) => fetch.mock.calls.filter(([url, opts]) => opts?.method === 'POST' && String(url).endsWith(part)).map(([, opts]) => JSON.parse(opts.body));

test('Auto-map asks before its paid search, and Cancel sends nothing', async () => {
  open();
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
  open();
  const views = within(await screen.findByRole('group', { name: 'Prices view' }));
  expect(views.getByRole('button', { name: /^Needs mapping\s*2$/ })).toBeInTheDocument();
  fireEvent.click(views.getByRole('button', { name: 'CSV' }));
  fireEvent.change(screen.getByLabelText('Mapping CSV to import'), { target: { value: 'internal_product_id,vendor_id\np1,v1' } });
  const importButton = screen.getByRole('button', { name: 'Import mappings' });
  fireEvent.click(importButton);
  fireEvent.click(importButton);
  expect(await screen.findByText(/Imported 1 of 1 rows/)).toBeInTheDocument();
  expect(sent('/price-sync/mappings/import')).toHaveLength(1);
});
