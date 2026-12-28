// @vitest-environment jsdom
// "Not listed? Ask for it" (owner 2026-12-23): the technician's ask and the office's line for it, on the real Order tab.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import EquipmentPage from './EquipmentPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const ASK = '66666666-6666-4666-8666-666666666666';
const itemAsk = (rest = {}) => ({
  id: ASK, kind: 'product', name: 'Synthetic foam', quantity: 2, reason: 'Wasp nests', status: 'open', photos: [],
  createdAt: '2026-12-23T14:00:00.000Z', closedAt: null, ...rest,
});
const officeAsk = (rest) => itemAsk({ askedBy: 'Sam Fixture', added: false, onFile: null, ...rest });
const reply = (data, status = 200) => ({ ok: status < 400, status, headers: new Headers(), json: async () => data, text: async () => '', clone() { return this; } });
let asks;
let onPost;
let where;
let go;
const sent = (part) => fetch.mock.calls.filter(([url, init]) => String(url).endsWith(part) && init?.method === 'POST').map(([, init]) => init.body);

beforeEach(() => {
  asks = [];
  onPost = () => reply({ id: ASK });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test', setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    const path = String(url);
    if (init?.method === 'POST') return Promise.resolve(onPost(path));
    if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [], usual: [], itemAsks: asks }));
    if (path.endsWith('/inventory/stats')) return Promise.resolve(reply({ restockRequests: { open: asks.length } }));
    if (path.includes('/order-catalog?')) return Promise.resolve(reply({ products: [] }));
    return Promise.resolve(reply({}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host({ role }) {
  where = useLocation();
  go = useNavigate();
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role } }} /></IntelligenceBarPageDataProvider>;
}
const mount = (role) => render(<MemoryRouter initialEntries={['/admin/inventory?tab=restock']}><Routes>
  <Route element={<Host role={role} />}>
    <Route path="/admin/inventory" element={<InventoryPage />} /><Route path="/admin/equipment" element={<EquipmentPage />} />
  </Route>
</Routes></MemoryRouter>);

describe('a technician', () => {
  it('asks with the searched words filled in; a resend keeps its id', async () => {
    onPost = () => reply({ error: 'x' }, 503);
    mount('technician');
    fireEvent.change(await screen.findByLabelText('Search products'), { target: { value: 'wasp foam' } });
    await screen.findByText('No matching products.');
    fireEvent.click(screen.getByRole('button', { name: 'Not listed? Ask for it' }));
    expect(screen.getByLabelText('What is it?')).toHaveValue('wasp foam');
    expect(screen.queryByLabelText('Search products')).toBeNull();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled(); // product or equipment is a real choice
    fireEvent.click(screen.getByLabelText('Equipment'));
    fireEvent.click(screen.getByRole('button', { name: 'One more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Not sent. Check your signal and try again.')).toBeInTheDocument();
    onPost = () => reply({ id: ASK });
    asks = [itemAsk({ name: 'wasp foam' })];
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Asked. The office sees it now.')).toBeInTheDocument();
    const [first, second] = sent('/item-asks').map((form) => Object.fromEntries(form));
    expect(first).toEqual({ clientId: expect.any(String), name: 'wasp foam', kind: 'equipment', quantity: '2', reason: '' });
    expect(second).toEqual(first);
    const list = await screen.findByRole('list', { name: 'My asks, not listed' });
    expect(within(list).getByRole('listitem')).toHaveTextContent('wasp foam2 \u00b7 Dec 23Asked');
    expect(within(list).queryByRole('button')).toBeNull();
  });

  it('asks before a tab change drops an ask that was not sent', async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    mount('technician');
    fireEvent.click(await screen.findByRole('button', { name: 'Not listed? Ask for it' }));
    fireEvent.click(screen.getByLabelText('Equipment'));
    fireEvent.click(screen.getByRole('button', { name: 'Forecast' }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Equipment')).toBeChecked();
  });
});

describe('the office', () => {
  it('puts an item that is not listed on the list itself', async () => {
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: '+ Item' }));
    fireEvent.change(screen.getByLabelText('What is it?'), { target: { value: 'Soil injector' } });
    fireEvent.click(screen.getByLabelText('Equipment'));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('Added to the list.')).toBeInTheDocument();
    expect(Object.fromEntries(sent('/item-asks')[0])).toMatchObject({ name: 'Soil injector', kind: 'equipment', quantity: '1' });
  });

  it('marks an ask bought, and asks first before it says no', async () => {
    asks = [officeAsk({ onFile: { name: 'Synthetic Foam II', hidden: true } })];
    mount('admin');
    const list = await screen.findByRole('list', { name: 'Asked for, not listed' });
    expect(list).toHaveTextContent('similar in Inventory');
    fireEvent.click(within(list).getByRole('button', { name: /^Synthetic foam/ }));
    expect(list).toHaveTextContent('Wasp nests');
    expect(list).toHaveTextContent('Similar in Inventory: Synthetic Foam II. Technicians cannot see it.');
    fireEvent.click(within(list).getByRole('button', { name: 'Not buying' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Not buying' }));
    await waitFor(() => expect(sent(`/item-asks/${ASK}/action`)).toEqual(['{"action":"decline"}']));
    fireEvent.click(await screen.findByRole('button', { name: 'Bought Synthetic foam' }));
    await waitFor(() => expect(sent(`/item-asks/${ASK}/action`)).toHaveLength(2));
  });

  it('shows a new ask when its alert opens over the list', async () => {
    asks = [officeAsk()];
    mount('admin');
    await screen.findByRole('button', { name: /^Synthetic foam/ });
    asks = [officeAsk(), officeAsk({ id: 'second', name: 'Synthetic wand' })];
    act(() => go('/admin/inventory?tab=restock&ask=second'));
    expect(await screen.findByRole('button', { name: /^Synthetic wand/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /^Order.*2/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Synthetic wand/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /^Synthetic foam/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('adds a product from the ask and comes back to the list', async () => {
    asks = [officeAsk()];
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic foam/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to Inventory' }));
    expect(await screen.findByLabelText(/Product name/)).toHaveValue('Synthetic foam');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(where.search).toBe('?tab=restock'));
    expect(JSON.parse(sent('/admin/inventory')[0])).toMatchObject({
      // No unit guessed: the server opens the product in its stock unit.
      name: 'Synthetic foam', itemAskId: ASK, defaultUnit: '',
    });
  });

  it('adds a tool from the ask on the Equipment page', async () => {
    asks = [officeAsk({ kind: 'equipment', name: 'Synthetic wand' })];
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic wand/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to Equipment' }));
    expect(await screen.findByLabelText('Name *')).toHaveValue('Synthetic wand');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(where).toMatchObject({ pathname: '/admin/inventory', search: '?tab=restock' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic wand/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to Equipment' }));
    await screen.findByLabelText('Name *');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(where).toMatchObject({ pathname: '/admin/inventory', search: '?tab=restock' }));
    expect(JSON.parse(sent('/equipment/equipment')[0])).toMatchObject({ name: 'Synthetic wand', item_ask_id: ASK });
  });
});
