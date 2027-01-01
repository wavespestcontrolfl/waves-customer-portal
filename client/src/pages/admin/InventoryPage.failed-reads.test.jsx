// @vitest-environment jsdom
// Operations audit OP-10: Vendors, Protocols and Scraping left "Loading..."
// up forever after a failed read; Registry, Approvals and Margins showed it as
// an empty list. A failure now shows the error and a Retry that re-issues the read.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, json: async () => data });
const VENDOR = { id: 'v1', name: 'Synthetic Vendor', active: true, scrapingEnabled: true };
let failing;

function installFetch() {
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (failing.some((part) => path.includes(part))) return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    if (path.includes('/inventory/vendors')) return Promise.resolve(reply({ vendors: [VENDOR] }));
    if (path.includes('/inventory/service-usage')) return Promise.resolve(reply({ services: [] }));
    if (path.includes('/inventory?')) return Promise.resolve(reply({ products: [], categories: [], total: 0 }));
    return Promise.resolve(reply({}));
  }));
}

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}
function mount(query) {
  render(<MemoryRouter initialEntries={[`/admin/inventory?${query}`]}><Routes>
    <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  installFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ['tab=vendors', '/inventory/vendors', 'vendors', 'Loading vendors…'],
  ['tab=protocols', '/inventory/service-usage', 'product usage', 'Loading product usage…'],
  // Same class, follow-up: these three showed a failed read as an empty list.
  ['tab=registry', '/inventory?limit=500', 'the registry', 'Loading the registry…'],
  ['tab=approvals', '/inventory/approvals', 'approvals', 'Loading approvals…'],
  // Admin audit 12-19: the last six said "nothing here" after a failed read.
  ['tab=forecast', '/inventory/waveguard-forecast', 'the forecast', 'Building forecast...'],
  ['tab=unit-review', '/inventory/unit-review', 'the unit review', 'Loading unit review...'],
  ['tab=restock', '/inventory/restock-requests?', 'restock requests', 'Loading restock requests...'],
  ['tab=lawnFacts', '/inventory/lawn-outline-facts', 'lawn product facts', 'Loading lawn product facts…'],
  ['tab=lawnContent', '/service-outlines/content-modules', 'lawn content', 'Loading lawn content…'],
  ['tab=vendors', '/price-sync/vendors', 'vendors', 'Loading vendors…'],
  ['tab=mapping', '/price-sync/needs-mapping', 'products to map', 'Loading products to map…'],
  ['tab=approvals', '/price-sync/review-queue', 'vendor price updates', 'Loading approvals…'],
])('%s: a failed read shows the error and Retry, not an endless spinner', async (query, endpoint, what, spinner) => {
  failing = [endpoint];
  mount(query);
  expect(await screen.findByRole('alert')).toHaveTextContent(`Failed to load ${what}: The server had a problem. Try again.`);
  expect(screen.queryByText(spinner)).not.toBeInTheDocument();

  failing = [];
  const before = fetch.mock.calls.filter(([url]) => String(url).includes(endpoint)).length;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(fetch.mock.calls.filter(([url]) => String(url).includes(endpoint)).length).toBe(before + 1);
  await waitFor(() => expect(screen.queryByText(spinner)).not.toBeInTheDocument());
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('a failed protocols read does not open the deep-linked add form over an empty list', async () => {
  failing = ['/inventory/service-usage'];
  mount('tab=protocols&serviceLine=pest&add=1');
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load product usage: The server had a problem. Try again.');
  expect(screen.queryByText(/Add a COGS product/)).not.toBeInTheDocument();
});

it('a forecast that fails for a new window does not keep the old window\'s counts', async () => {
  failing = [];
  fetch.mockImplementation((url) => Promise.resolve(String(url).includes('waveguard-forecast?days=7')
    ? reply({ forecast: { serviceCount: 41, productCount: 3, products: [], counts: { short: 2 } } })
    : String(url).includes('waveguard-forecast') ? { ok: false, status: 503, json: async () => ({}) } : reply({})));
  mount('tab=forecast');
  expect(await screen.findByText('WaveGuard visits 41')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '30 days' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load the forecast: The server had a problem. Try again.');
  expect(screen.queryByText(/41/)).not.toBeInTheDocument();
});

it('the forecast counts leave out a warning of zero and keep one that is not', async () => {
  failing = [];
  fetch.mockImplementation((url) => Promise.resolve(reply(String(url).includes('waveguard-forecast')
    ? { forecast: { serviceCount: 0, productCount: 0, products: [], statusCounts: { short: 2, warning: 0, unit_mismatch: 0 } } } : {})));
  mount('tab=forecast');
  expect(await screen.findByText('Short 2')).toBeInTheDocument();
  expect(screen.getByText('WaveGuard visits 0')).toBeInTheDocument();
  expect(screen.getByText('Products 0')).toBeInTheDocument();
  expect(screen.queryByText(/^(Warnings|Unit fixes)/)).not.toBeInTheDocument();
});

it('Units says when the lawn schedule half failed, and never that no issues were found', async () => {
  failing = [];
  fetch.mockImplementation((url) => Promise.resolve(reply(String(url).includes('/unit-review')
    ? { products: [], forecastRows: [], forecastError: 'Protocol catalog unavailable', counts: {} } : {})));
  mount('tab=unit-review');
  expect(await screen.findByText('Lawn schedule: Protocol catalog unavailable')).toBeInTheDocument();
  expect(screen.queryByText('No inventory unit issues found.')).not.toBeInTheDocument();
});
