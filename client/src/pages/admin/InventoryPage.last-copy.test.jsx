// @vitest-environment jsdom
// Contract rule 28: these Inventory tabs keep their frame while they load, and open again on their last rows, locked until
// the server answers. A save keeps the rows on screen while they are read again.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const NAME = 'Synthetic Product';
const reply = (data) => ({ ok: true, json: async () => data });
const product = { id: 'p1', name: NAME, category: 'test', contentStatus: 'draft', customerVisibility: 'internal_only' };
const ANSWERS = {
  '/inventory/lawn-outline-facts': { summary: { total: 1 }, facts: [{ key: 'f1', needle: 'Fact', product, readiness: { status: 'needs_facts', missing: [] } }] },
  '/service-outlines/content-modules': { modules: [{ id: 'm1', key: 'module', version: 1, title: NAME, audience: 'estimate_packet', status: 'draft', plain_text: 'Text' }] },
  '/inventory/missed-stock': { days: 30, products: [{ productId: 'p1', name: NAME, visits: [] }] },
  '/price-sync/needs-mapping': { products: [product] },
  '/inventory/service-usage': { services: [{ serviceType: 'Flea Treatment', totalCost: 0, products: [{ id: 'u1', productName: NAME, usageAmount: '1', usageUnit: 'oz' }] }] },
  '/inventory?': { products: [product], total: 1 },
};
let waiting; // reads held back, or null to answer at once
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  vi.stubGlobal('localStorage', { getItem: (key) => (key === 'waves_admin_token' ? 'synthetic-test' : null) });
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    const part = Object.keys(ANSWERS).find((key) => String(url).includes(key));
    const answer = reply(part && !options?.method ? ANSWERS[part] : {});
    return waiting && part ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}
const mount = (tab) => render(<MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
  <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
</Routes></MemoryRouter>);
const row = () => screen.getAllByText((_, el) => el.children.length === 0 && el.textContent.includes(NAME))[0];

it.each([
  ['lawnFacts', () => screen.getByRole('group', { name: 'Fact status' })],
  ['lawnContent', () => null],
  ['registry', () => screen.getByRole('group', { name: 'Registry view' })],
  ['protocols', () => { screen.getByRole('group', { name: 'Service line' }); screen.getByRole('button', { name: 'New service type' }); }],
  ['mapping', () => screen.getByRole('button', { name: 'Import CSV' })],
  ['missed-stock', () => screen.getByRole('heading', { name: "Didn't come off stock" })],
])('%s keeps its frame on a first load, and opens again on its last rows, locked until the server answers', async (tab, frame) => {
  waiting = [];
  mount(tab);
  expect(await screen.findByText(/^Loading .+…$/)).toBeInTheDocument();
  frame();
  await answerAll();
  await waitFor(() => expect(row()).toBeInTheDocument());
  expect(row().closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  mount(tab);
  expect(row().closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(row().closest('[data-held]')).toBeNull());
});

it('a save keeps the registry rows on screen, locked, while they are read again', async () => {
  mount('registry');
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  waiting = [];
  fireEvent.click(screen.getByRole('button', { name: 'Save registry' }));
  // The save itself is not held back; the read after it is.
  await waitFor(() => expect(waiting.length).toBe(1));
  expect(row().closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled());
});
