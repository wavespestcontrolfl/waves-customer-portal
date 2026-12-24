// @vitest-environment jsdom
// Every staff list below shows each product's own picture, found by the row's product id and never by its name.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from '../pages/admin/InventoryPage';
import { ProtocolMixCard } from '../pages/admin/ProtocolReferenceTabV2';
import { StopsView } from '../pages/admin/truck/TruckViews';
import { AppliedProductName } from './tech/FullFormVisitParts';
import { IntelligenceBarPageDataProvider } from '../hooks/useIntelligenceBarPageData';
import { forgetProductPhotos } from '../lib/productPhotos';

vi.mock('../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

// The same name twice: only the id can tell them apart. "none" has no picture.
const NAME = 'Synthetic product';
const rows = (idKey, nameKey, rest = {}) => ['a', 'b', 'none'].map((id) => ({ ...rest, id: `row-${id}`, [idKey]: id, [nameKey]: NAME }));
const LIMIT = { unit: 'gal', onHand: 5, currentThreshold: 1, currentReorder: 2, suggestedThreshold: 2, suggestedReorder: 3, status: 'ok', usageRecords: 4 };
const FORECAST = { committedDemand: 2, demandUnit: 'oz', inventoryUnit: 'oz', onHand: 5, projectedRemaining: 3, status: 'ok', appointments: [] };
const REPLIES = {
  '/inventory/photos': { photos: { a: 'https://signed.example/a', b: 'https://signed.example/b' } },
  '/restock-requests?': { requests: rows('productId', 'productName', { status: 'open', amountText: '1 bag', source: 'office', createdAt: '2026-12-21T14:00:00.000Z', order: null }), usual: [] },
  '/waveguard-forecast?': { forecast: { days: 7, statusCounts: {}, errors: [], products: rows('productId', 'productName', FORECAST) } },
  '/reorder-suggestions': { today: '2026-12-23', options: { leadDays: 3, bufferDays: 7, reorderDays: 21 }, products: rows('productId', 'name', LIMIT) },
  '/unit-review': { products: rows('id', 'name', { inventoryUnit: 'x', reasons: [] }), forecastRows: [], counts: {} },
  '/lawn-outline-facts': { summary: {}, facts: rows('key', 'needle').map((row) => ({ ...row, product: { id: row.key, name: NAME }, readiness: { status: 'approved', missing: [] } })) },
  '/service-usage': { services: [{ serviceType: 'General Pest Control', totalCost: 0, products: rows('productId', 'productName', { usageAmount: 1, usageUnit: 'oz' }) }] },
  '/protocol-health': { lines: [] },
  '/inventory/approvals?': { approvals: rows('product_id', 'product_name', { vendor_name: 'Synthetic Vendor', new_price: '10.00' }), total: 3 },
  '/price-sync/review-queue': { approvals: rows('productId', 'productName', { vendorName: 'Synthetic Vendor', newPrice: 10 }) },
  '/price-sync/needs-mapping': { products: rows('id', 'name') },
};

beforeEach(() => {
  forgetProductPhotos();
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const key = Object.keys(REPLIES).find((part) => String(url).includes(part));
    return { ok: true, status: 200, json: async () => (key ? REPLIES[key] : {}) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const pictures = () => [...document.querySelectorAll('img')].map((img) => img.getAttribute('src'));
const both = ['https://signed.example/a', 'https://signed.example/b'];

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}

const show = (tab) => render(<MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
  <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
</Routes></MemoryRouter>);

test.each(['restock', 'forecast', 'limits', 'unit-review', 'lawnFacts', 'protocols', 'mapping'])('Inventory %s', async (tab) => {
  show(tab);
  await waitFor(() => expect(pictures()).toEqual(both));
  expect(screen.getAllByText(NAME).length).toBeGreaterThanOrEqual(3);
});

test('the price approvals and the vendor price updates below them', async () => {
  show('approvals');
  await waitFor(() => expect(pictures()).toEqual([...both, ...both]));
});

test('the mix list, its mixing order and the product labels', async () => {
  const items = ['a', 'b', 'none'].map((id) => ({ raw: `${NAME} ${id}`, matched: true, selected: true, product: { id, name: NAME }, jobMix: null, plannedMix: null }));
  const steps = [{ step: 1, productId: null, productName: 'Water', instruction: 'Fill halfway.' }, { step: 2, productId: 'a', productName: NAME, instruction: 'Add it.' }];
  render(<ProtocolMixCard selectedConditionalIds={[]} onToggleConditional={() => {}}
    plan={{ items, selectedItems: items, equipment: { tankCapacityGal: 110 }, visit: {}, mixingOrder: steps, warnings: [], blocks: [] }} />);
  await waitFor(() => expect(pictures()).toEqual([...both, ...both, both[0], ...both])); // the list is drawn for desktop and for phones
});

test('a stop on the truck page', async () => {
  const products = ['a', 'b', 'none'].map((productId) => ({ productId, name: NAME }));
  render(<StopsView row={{ stops: [{ key: 's', number: 1, services: ['Lawn Care'], customer: {}, state: 'ready', stock: [], products, tools: [], gateCode: false }] }} />);
  await waitFor(() => expect(pictures()).toEqual(both));
});

test('the full completion form, but not the WDO and pretreatment layout', async () => {
  const product = { productId: 'a', name: NAME };
  const { rerender } = render(<AppliedProductName service={{ serviceType: 'Lawn Care' }} product={product} />);
  await waitFor(() => expect(pictures()).toEqual([both[0]]));
  rerender(<AppliedProductName service={{ serviceType: 'WDO Inspection' }} product={product} />);
  expect(pictures()).toEqual([]);
});
