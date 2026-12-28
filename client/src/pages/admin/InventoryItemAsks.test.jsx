// @vitest-environment jsdom
// "Not listed? Ask for it" (owner 2026-12-23): the technician's ask and the office's line for it, on the real Buy tab.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import EquipmentPage from './EquipmentPage';
import { IntelligenceBarPageDataProvider, useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const ASK = '66666666-6666-4666-8666-666666666666';
const itemAsk = (rest = {}) => ({
  id: ASK, kind: 'product', name: 'Synthetic foam', quantity: 2, reason: 'Wasp nests', status: 'open', photos: [],
  createdAt: new Date().toISOString(), closedAt: null, ...rest,
});
const officeAsk = (rest) => itemAsk({ askedBy: 'Sam Fixture', added: false, onFile: null, ...rest });
const reply = (data, status = 200) => ({ ok: status < 400, status, headers: new Headers(), json: async () => data, text: async () => '', clone() { return this; } });
let asks;
let onPost;
let where;
let go;
let mutated;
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

function Mutations() {
  mutated = useIntelligenceBarActions().notifyMutation;
  return null;
}
function Host({ role }) {
  where = useLocation();
  go = useNavigate();
  return <IntelligenceBarPageDataProvider><Mutations /><Outlet context={{ user: { role } }} /></IntelligenceBarPageDataProvider>;
}
const mount = (role, at = '/admin/inventory?tab=restock') => render(<MemoryRouter initialEntries={[at]}><Routes>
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
    expect(within(list).getByRole('listitem')).toHaveTextContent('wasp foamQty 2Added todayAsked');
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

it('a technician has the same Buy tab on Equipment, with no price, store or Deciding', async () => {
  asks = [itemAsk()];
  mount('technician', '/admin/equipment?tab=buy');
  expect(await screen.findByRole('list', { name: 'My asks, not listed' })).toHaveTextContent('Synthetic foam');
  fireEvent.click(screen.getByRole('button', { name: 'Not listed? Ask for it' }));
  expect(screen.getByLabelText('What is it?')).toBeInTheDocument();
  expect(screen.queryByLabelText('Price each ($)')).toBeNull();
  expect(screen.queryByLabelText('Store link')).toBeNull();
  expect(screen.queryByText('Deciding')).toBeNull();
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

  const buying = { priceCents: 34736, storeUrl: 'https://store.test/b-g', deciding: false };
  const puts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [String(url), JSON.parse(init.body)]);

  it('keeps what it has not decided on apart, and moves it over with one tap', async () => {
    asks = [officeAsk({ ...buying, name: 'Synthetic wand' }), officeAsk({ id: 'second', name: 'Synthetic rig', deciding: true })];
    mount('admin');
    const list = await screen.findByRole('list', { name: 'Asked for, not listed' });
    expect(list).toHaveTextContent('$347.36 each');
    expect(list).not.toHaveTextContent('Synthetic rig');
    fireEvent.click(screen.getByRole('button', { name: 'Deciding' }));
    expect(screen.queryByText('Synthetic wand')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Move Synthetic rig to To buy' }));
    await waitFor(() => expect(puts()).toEqual([[expect.stringContaining('/item-asks/second'), { deciding: false }]]));
  });

  it('opens the store and saves an edit', async () => {
    asks = [officeAsk(buying)];
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic foam/ }));
    expect(screen.getByRole('link', { name: 'Open the store for Synthetic foam' })).toHaveAttribute('href', 'https://store.test/b-g');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Price each ($)'), { target: { value: '400' } });
    fireEvent.click(screen.getByLabelText('Deciding'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(puts()[0][1]).toEqual({ price: '400', deciding: true }));
  });

  it('opens the Equipment form when a tool is bought, and comes back to the tab it was on', async () => {
    asks = [officeAsk({ ...buying, kind: 'equipment', name: 'Synthetic wand' })];
    mount('admin', '/admin/equipment?tab=buy');
    fireEvent.click(await screen.findByRole('button', { name: 'Bought Synthetic wand' }));
    expect(await screen.findByLabelText('Name *')).toHaveValue('Synthetic wand');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(where).toMatchObject({ pathname: '/admin/equipment', search: '?tab=buy' }));
    expect(JSON.parse(sent('/equipment/equipment')[0])).toMatchObject({ item_ask_id: ASK, purchase_price: 347.36 });
  });

  it('comes back to Equipment from a product form that was opened there', async () => {
    asks = [officeAsk()];
    mount('admin', '/admin/equipment?tab=buy');
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic foam/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to Inventory' }));
    expect(await screen.findByLabelText(/Product name/)).toHaveValue('Synthetic foam');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(where).toMatchObject({ pathname: '/admin/equipment', search: '?tab=buy' }));
  });

  it.each([
    ['a new item', async () => { fireEvent.click(await screen.findByRole('button', { name: '+ Item' })); fireEvent.change(screen.getByLabelText('What is it?'), { target: { value: 'Soil injector' } }); }],
    ['an edit', async () => { fireEvent.click(await screen.findByRole('button', { name: /^Synthetic foam/ })); fireEvent.click(screen.getByRole('button', { name: 'Edit' })); fireEvent.change(screen.getByLabelText('Price each ($)'), { target: { value: '5' } }); }],
  ])('asks before an Equipment section change drops %s', async (_what, type) => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    asks = [officeAsk()];
    mount('admin', '/admin/equipment?tab=buy');
    await type();
    fireEvent.click(screen.getByRole('button', { name: 'Assets' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deciding' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('What is it?')).toBeInTheDocument();
    expect(where.search).toBe('?tab=buy');
  });

  it('reads the list on Equipment again when Ask Waves changes it', async () => {
    mount('admin', '/admin/equipment?tab=buy');
    await screen.findByText('Nothing to buy.');
    asks = [officeAsk()];
    act(() => mutated({ id: 'one', domain: 'inventory' }));
    expect(await screen.findByRole('button', { name: /^Synthetic foam/ })).toBeInTheDocument();
  });

  it('says when a line was added in plain words, with the year only for another year', async () => {
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    asks = [officeAsk({ id: 'a', name: 'New', createdAt: daysAgo(0) }), officeAsk({ id: 'b', name: 'Recent', createdAt: daysAgo(1) }), officeAsk({ id: 'c', name: 'Old', createdAt: '2025-03-05T17:00:00.000Z' })];
    mount('admin');
    expect(await screen.findByRole('button', { name: /^New/ })).toHaveTextContent(/Added today by \w+$/);
    expect(screen.getByRole('button', { name: /^Recent/ })).toHaveTextContent(/Added yesterday by/);
    expect(screen.getByRole('button', { name: /^Old/ })).toHaveTextContent('Added Mar 5, 2025 by');
  });

  it('shows the stock picture on the line, and a bigger one that enlarges when the line is open', async () => {
    asks = [officeAsk({ picture: 'data:image/webp;base64,AAAA' })];
    mount('admin');
    const line = await screen.findByRole('button', { name: /^Synthetic foam/ });
    expect(line.querySelector('img')).toHaveAttribute('src', 'data:image/webp;base64,AAAA');
    fireEvent.click(line);
    expect(screen.getByRole('button', { name: 'Enlarge picture of Synthetic foam' })).toBeInTheDocument();
  });

  it('still offers to add a bought tool whose form was closed, and nothing else', async () => {
    asks = [officeAsk({ kind: 'equipment', name: 'Synthetic wand', status: 'bought', closedAt: '2026-12-24T14:00:00.000Z' })];
    mount('admin', '/admin/equipment?tab=buy');
    fireEvent.click(await screen.findByRole('button', { name: 'All' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Synthetic wand/ }));
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not buying' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Equipment' }));
    expect(await screen.findByLabelText('Name *')).toHaveValue('Synthetic wand');
  });

  it('shows a new ask when its alert opens over the list', async () => {
    asks = [officeAsk()];
    mount('admin');
    await screen.findByRole('button', { name: /^Synthetic foam/ });
    asks = [officeAsk(), officeAsk({ id: 'second', name: 'Synthetic wand' })];
    act(() => go('/admin/inventory?tab=restock&ask=second'));
    expect(await screen.findByRole('button', { name: /^Synthetic wand/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /^Buy.*2/ })).toBeInTheDocument();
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
