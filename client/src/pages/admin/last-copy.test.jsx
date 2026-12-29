// @vitest-environment jsdom
// Contract rule 28: a screen opened before shows its last copy at once, in the same frame, and nothing in that copy can be
// acted on until the server has answered. The copy lives in memory only.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomersPageV2 from './CustomersPageV2';
import AdminInvoicesPage from './AdminInvoicesPage';
import InventoryPage from './InventoryPage';
import AgentControlCenterTab from './agents/AgentControlCenterTab';
import { makeData } from './agents/modelDraft.fixture';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';
import { _resetAdminReadCacheForTests, readLastList } from '../../lib/adminReadCache';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const invoice = (total) => ({
  id: 'invoice-1', invoice_number: 'INV-1', customer_id: 'customer-1', first_name: 'Sample', last_name: 'Client',
  status: 'sent', total, due_date: '2099-12-31', service_date: '2026-10-20', line_items: [],
});
const product = (over) => ({ id: 'product-1', name: 'Synthetic Mix', category: 'insecticide', inventoryOnHand: 4, inventoryUnit: 'oz', bidList: false, vendorPricing: [], ...over });

// `answers` maps a path to its body; `wait(path)` holds the next read of it until it is let go.
let answers;
let waiting;
const wait = (path) => { waiting[path] = []; };
const letGo = (path, response) => act(async () => { waiting[path].splice(0).forEach((resolve) => resolve(response)); });

beforeEach(() => {
  answers = {};
  waiting = {};
  _resetAdminReadCacheForTests();
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'fixture-user', role: 'admin' }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn((input) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    if (waiting[pathname]) return new Promise((resolve) => { waiting[pathname].push(resolve); });
    return Promise.resolve(json(answers[pathname] || {}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

const open = (entry, page) => render(
  <IntelligenceBarPageDataProvider><MemoryRouter initialEntries={[entry]}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="*" element={page} /></Route>
  </Routes></MemoryRouter></IntelligenceBarPageDataProvider>,
);

describe('Invoices', () => {
  const LIST = '/api/admin/invoices';
  const openInvoices = () => open('/admin/invoices', <AdminInvoicesPage />);
  const row = () => screen.findByRole('button', { name: /Sample Client/ });

  it('shows the last rows at once, locked, then the new ones', async () => {
    answers[LIST] = { invoices: [invoice(100)], total: 1, page: 1 };
    openInvoices();
    expect(await row()).toBeEnabled();
    cleanup();
    wait(LIST);
    openInvoices();
    const old = screen.getByRole('button', { name: /Sample Client/ });
    expect(old).toHaveTextContent('$100.00');
    expect(old).toBeDisabled();
    fireEvent.click(old);
    expect(old).toHaveAttribute('aria-expanded', 'false');
    await letGo(LIST, json({ invoices: [invoice(140)], total: 1, page: 1 }));
    expect(await row()).toHaveTextContent('$140.00');
    expect(await row()).toBeEnabled();
  });

  it('a failed read takes the old rows away and says so', async () => {
    answers[LIST] = { invoices: [invoice(100)], total: 1, page: 1 };
    openInvoices();
    await row();
    cleanup();
    wait(LIST);
    openInvoices();
    await letGo(LIST, json({ error: 'down' }, 500));
    expect(await screen.findByText('Could not load invoices')).toBeInTheDocument();
    expect(screen.queryByText(/Sample Client/)).toBeNull();
  });
});

describe('Customers', () => {
  const LIST = '/api/admin/customers';
  const customers = (firstName) => ({ customers: [{ id: 'customer-1', firstName, lastName: 'Client', address: '10 Palm Ave, Naples FL 34102' }], total: 1, totalPages: 1 });
  const openCustomers = () => open('/admin/customers', <CustomersPageV2 />);

  it('keeps the search field while the first list loads', async () => {
    wait(LIST);
    openCustomers();
    expect(screen.getByRole('searchbox')).toBeEnabled();
    expect(screen.getByText('Loading customers…')).toBeInTheDocument();
    expect(screen.queryByText('No customers found')).toBeNull();
    await waitFor(() => expect(waiting[LIST]).toHaveLength(1));
    await letGo(LIST, json(customers('Avery')));
    expect(await screen.findByText(/Avery Client/)).toBeInTheDocument();
  });

  it('shows the last rows at once, locked, then the new ones', async () => {
    answers[LIST] = customers('Avery');
    openCustomers();
    await screen.findByText(/Avery Client/);
    cleanup();
    wait(LIST);
    openCustomers();
    expect(screen.getByText(/Avery Client/).closest('fieldset')).toBeDisabled();
    await waitFor(() => expect(waiting[LIST]).toHaveLength(1));
    await letGo(LIST, json(customers('Blair')));
    expect((await screen.findByText(/Blair Client/)).closest('fieldset')).toBeEnabled();
    expect(screen.queryByText(/Avery Client/)).toBeNull();
  });

  it('never keeps the rows on screen as the answer to a new search', async () => {
    answers[LIST] = customers('Avery');
    openCustomers();
    await screen.findByText(/Avery Client/);
    wait(LIST);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'blair' } });
    expect(readLastList('customers:' + JSON.stringify(['blair', 'all', 'lastName', 'asc', 100, 1, 'directory']), { anyWidth: true })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    expect(screen.getByText(/Avery Client/)).toBeInTheDocument();
  });
});

describe('another person signs in while a read is on its way', () => {
  const signInAsSomeoneElse = () => {
    localStorage.setItem('waves_admin_token', 'second-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'second-user', role: 'admin' }));
  };
  it.each([
    ['/admin/invoices', '/api/admin/invoices', <AdminInvoicesPage />, { invoices: [invoice(100)], total: 1, page: 1 }, /Sample Client/],
    ['/admin/inventory?tab=products', '/api/admin/inventory', <InventoryPage />, { products: [product()], total: 1 }, 'Synthetic Mix'],
  ])('%s never shows them the first person\'s rows', async (entry, path, page, body, text) => {
    wait(path);
    open(entry, page);
    await waitFor(() => expect(waiting[path].length).toBeGreaterThan(0));
    cleanup();
    signInAsSomeoneElse();
    await letGo(path, json(body));
    open(entry, page);
    expect(screen.queryByText(text)).toBeNull();
  });
});

describe('Inventory products', () => {
  const LIST = '/api/admin/inventory';
  const openInventory = (query = '') => open(`/admin/inventory?tab=products${query}`, <InventoryPage />);

  it('keeps the search box on screen while the first list is read', async () => {
    wait(LIST);
    openInventory();
    expect(screen.getByText('Loading products…')).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
    await letGo(LIST, json({ products: [product()], total: 1 }));
    expect((await screen.findAllByText('Synthetic Mix')).length).toBeGreaterThan(0);
  });

  it('shows the last list locked, and opens a linked product only on the new values', async () => {
    answers[LIST] = { products: [product()], total: 1 };
    openInventory('&productId=product-1');
    expect(await screen.findByLabelText('Show on the Bid kit product list (bid work)')).not.toBeChecked();
    cleanup();
    wait(LIST);
    openInventory('&productId=product-1');
    expect(screen.getAllByText('Synthetic Mix').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Edit/ })).toBeDisabled();
    expect(screen.queryByLabelText('Show on the Bid kit product list (bid work)')).toBeNull();
    await letGo(LIST, json({ products: [product({ bidList: true })], total: 1 }));
    expect(await screen.findByLabelText('Show on the Bid kit product list (bid work)')).toBeChecked();
    expect(screen.getByRole('button', { name: /Edit/ })).toBeEnabled();
  });
});

describe('Agents', () => {
  const LANES = '/api/admin/agents/control/lanes';
  const lane = (name) => ({ id: 'lane-1', name, area: 'sms', ledger: 'call', status: 'active', attentionReasons: [], continuity: 'verified', modelNow: 'm1' });
  const openAgents = (areas) => open('/admin/agents', <AgentControlCenterTab areas={areas} />);
  const AREAS = [{ key: 'sms', label: 'Texts' }];

  it('shows the last numbers at once, and nothing before the areas are known', async () => {
    answers['/api/admin/agents/control/usage'] = { window: { key: '30d', unit: 'day', buckets: ['2026-12-28'] }, recording: true, costed: true, rows: [] };
    answers['/api/admin/agents/models'] = makeData();
    answers[LANES] = { lanes: [lane('Old name')] };
    openAgents(AREAS);
    await screen.findByText('Old name');
    cleanup();
    wait(LANES);
    openAgents(AREAS);
    expect(screen.getByText('Old name')).toBeInTheDocument();
    await letGo(LANES, json({ lanes: [lane('New name')] }));
    expect(await screen.findByText('New name')).toBeInTheDocument();
    cleanup();
    openAgents(null);
    await waitFor(() => expect(screen.getByText('Loading…')).toBeInTheDocument());
    expect(screen.queryByText('New name')).toBeNull();
  });
});
