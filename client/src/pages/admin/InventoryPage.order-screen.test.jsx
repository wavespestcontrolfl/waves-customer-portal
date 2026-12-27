// @vitest-environment jsdom
// The Order tab (owner 2026-12-21): one shared list of what to buy. The office reads it, taps Bought and adds to
// it; a technician asks and sees their own asks, with no price, vendor or office action.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const SPRAY = '33333333-3333-4333-8333-333333333333';
const BAIT = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const ASK = '66666666-6666-4666-8666-666666666666';

const product = (id, name, rest = {}) => ({
  id, name, inventoryOnHand: 128.4, inventoryUnit: 'fl_oz', low: false,
  orderSize: { key: 'pack:78:fl_oz', label: '78 fl oz' }, onList: null, ...rest,
});
const request = (rest = {}) => ({
  id: ASK, productId: BAIT, productName: 'Synthetic bait, long catalog name', shortName: 'Synthetic bait', status: 'open',
  amountText: '2 \u00d7 16 fl oz', requestedQuantity: 32, unit: 'fl_oz', liveStock: 8, inventoryUnit: 'fl_oz',
  source: 'tech_order_ask', createdByName: 'Sam Fixture', createdAt: '2026-12-21T14:00:00.000Z', order: null, ...rest,
});

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
let data;
let onPost;
const posts = (part) => fetch.mock.calls.filter(([url, init]) => String(url).endsWith(part) && init?.method === 'POST').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  data = { requests: [], usual: [], found: [] };
  onPost = () => reply({ success: true, existing: false });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    const path = String(url);
    if (init?.method === 'POST') return Promise.resolve(onPost(path));
    if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: data.requests, usual: data.usual }));
    if (path.includes('/order-catalog?')) return Promise.resolve(reply({ products: data.found }));
    return Promise.resolve(reply({}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host({ role }) {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role } }} /></IntelligenceBarPageDataProvider>;
}
const Schedule = () => `The schedule ${useLocation().search.slice(1)}`;
function mount(role, entry = '/admin/inventory?tab=restock') {
  render(<MemoryRouter initialEntries={[entry]}><Routes>
    <Route element={<Host role={role} />}><Route path="/admin/inventory" element={<InventoryPage />} /><Route path="/admin/schedule" element={<Schedule />} /></Route>
  </Routes></MemoryRouter>);
}
const row = (id) => within(screen.getByTestId(`order-product-${id}`));

describe('the office', () => {
  it('reads one line per product and marks it bought with one tap', async () => {
    data.requests = [request({ id: 'r-2', shortName: 'Synthetic dust', status: 'ordered', boughtAt: '2026-12-20T15:00:00.000Z' }), request()];
    mount('admin');
    const list = await screen.findByRole('list', { name: 'To buy' });
    // Still to buy first; a bought line stays on the list, below, until its stock is in.
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Synthetic bait2 \u00d7 16 fl oz \u00b7 Sam \u00b7 Dec 21Bought',
      'Synthetic dust2 \u00d7 16 fl oz \u00b7 Sam \u00b7 Dec 21Bought Dec 20',
    ]);
    fireEvent.click(within(list).getByRole('button', { name: 'Bought Synthetic bait' }));
    await waitFor(() => expect(posts(`/restock-requests/${ASK}/action`)).toEqual([{ action: 'mark_ordered' }]));
  });

  it('where the portal can order, the line says Order and opens the cart; Bought waits under the line', async () => {
    data.requests = [
      request({ portalOrders: true }),
      request({ id: 'r-2', shortName: 'Synthetic dust', portalOrders: true, cameIn: { amountText: '1 \u00d7 16 fl oz', on: '2026-12-21', enough: true } }),
      request({ id: 'r-3', shortName: 'Synthetic gel' }),
    ];
    mount('admin');
    const list = await screen.findByRole('list', { name: 'To buy' });
    // What already came in is never ordered again, and another store has no Order.
    expect(within(list).getAllByRole('button', { name: /^(Order|Bought) / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Order Synthetic bait', 'Bought Synthetic dust', 'Bought Synthetic gel']);
    fireEvent.click(within(list).getByRole('button', { name: /^Synthetic bait/ }));
    fireEvent.click(within(list).getByRole('button', { name: 'Bought Synthetic bait' }));
    await waitFor(() => expect(posts(`/restock-requests/${ASK}/action`)).toEqual([{ action: 'mark_ordered' }]));
    fireEvent.click(within(list).getByRole('button', { name: 'Order Synthetic bait' }));
    expect(await screen.findByText('The schedule cart=1')).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1); // Order sends nothing from here
  });

  it('says what an invoice already brought, and what to do about it', async () => {
    const cameIn = { amountText: '1 \u00d7 16 fl oz', on: '2026-12-21', enough: false };
    data.requests = [
      request({ cameIn }),
      request({ id: 'r-2', shortName: 'Synthetic dust', cameIn: { ...cameIn, enough: true } }),
      request({ id: 'r-3', shortName: 'Synthetic gel', status: 'ordered', boughtAt: '2026-12-21T15:00:00.000Z', cameIn }),
    ];
    mount('admin');
    const list = await screen.findByRole('list', { name: 'To buy' });
    const [short, sameDay, bought] = within(list).getAllByRole('listitem');
    expect(short).toHaveTextContent('1 \u00d7 16 fl oz came in Dec 21.');
    expect(short).not.toHaveTextContent('tap Bought');
    expect(sameDay).toHaveTextContent('1 \u00d7 16 fl oz came in Dec 21. If that was it, tap Bought.');
    expect(bought).toHaveTextContent('came in Dec 21.Bought Dec 21');
  });

  it('Bought after the invoice already added the stock says the line is done', async () => {
    data.requests = [request()];
    onPost = () => reply({ success: true, request: { id: ASK, status: 'received' } });
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: 'Bought Synthetic bait' }));
    expect(await screen.findByText('Already in stock. Off the list.')).toBeInTheDocument();
  });

  it('a notice link opens its own request with the rare actions showing', async () => {
    data.requests = [request()];
    mount('admin', `/admin/inventory?tab=restock&requestId=${ASK}`);
    expect(await screen.findByRole('button', { name: 'Receive' })).toBeInTheDocument();
    expect(screen.getByText('Synthetic bait, long catalog name')).toBeInTheDocument();
    expect(screen.queryByText('Add to the list')).not.toBeInTheDocument();
  });

  it.each([
    ['the saved product page', { vendorProductUrl: 'https://shop.example/p/1' }, 'Open order page \u2197', 'https://shop.example/p/1'],
    ['a search, named as one', { vendorProductUrl: null, vendorSearchUrl: 'https://shop.example/s?q=bait' }, 'Find it at Sample Store \u2197', 'https://shop.example/s?q=bait'],
  ])('links a line to %s', async (_what, links, label, href) => {
    data.requests = [request({ vendor: 'Sample Store', ...links })];
    mount('admin', `/admin/inventory?tab=restock&requestId=${ASK}`);
    expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href);
  });

  it('adds a product in two taps, with one more container per plus', async () => {
    data.usual = [product(SPRAY, 'Synthetic spray')];
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Synthetic spray' }));
    expect(row(SPRAY).getByLabelText('How many')).toHaveValue(1);
    expect(posts('/restock-requests')).toHaveLength(0);
    fireEvent.click(row(SPRAY).getByRole('button', { name: 'One more' }));
    fireEvent.click(row(SPRAY).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(posts('/restock-requests')).toEqual([{ productId: SPRAY, count: 2, sizeKey: 'pack:78:fl_oz' }]));
    expect(await screen.findByText('Added to the list.')).toBeInTheDocument();
    expect(row(SPRAY).queryByLabelText('How many')).not.toBeInTheDocument();
  });

  it('Cancel closes the count and saves nothing', async () => {
    data.usual = [product(SPRAY, 'Synthetic spray')];
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Synthetic spray' }));
    fireEvent.click(row(SPRAY).getByRole('button', { name: 'Cancel' }));
    expect(row(SPRAY).queryByLabelText('How many')).not.toBeInTheDocument();
    expect(posts('/restock-requests')).toHaveLength(0);
  });
});

describe('a technician', () => {
  it('asks for a product found by search, and sees their asks with a plain state and no office action', async () => {
    data.requests = [request({ status: 'ordered', boughtAt: '2026-12-22T15:00:00.000Z' })];
    data.found = [product(OTHER, 'Synthetic granules', { orderSize: { key: 'pack:50:lb', label: '50 lb' } })];
    mount('technician');
    const asks = await screen.findByRole('list', { name: 'My asks' });
    expect(within(asks).getByRole('listitem')).toHaveTextContent('Synthetic bait2 \u00d7 16 fl oz \u00b7 Dec 21Bought Dec 22');
    expect(within(asks).queryByRole('button')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'granules' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Synthetic granules' }));
    fireEvent.click(row(OTHER).getByRole('button', { name: 'Ask' }));
    await waitFor(() => expect(posts('/restock-requests')).toEqual([{ productId: OTHER, count: 1, sizeKey: 'pack:50:lb' }]));
    expect(await screen.findByText('Asked. The office sees it now.')).toBeInTheDocument();
    // The box clears, so the next ask starts from the usual products.
    expect(screen.getByLabelText('Search products')).toHaveValue('');
  });

  it('sees what came in and when an ask was closed, with nothing to tap', async () => {
    data.requests = [
      request({ cameIn: { amountText: '1 \u00d7 16 fl oz', on: '2026-12-21', enough: true } }),
      request({ id: 'r-2', shortName: 'Synthetic dust', status: 'received', closedAt: '2026-12-22T15:00:00.000Z' }),
    ];
    mount('technician');
    const asks = await screen.findByRole('list', { name: 'My asks' });
    expect(within(asks).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Synthetic bait2 \u00d7 16 fl oz \u00b7 Dec 211 \u00d7 16 fl oz came in Dec 21.Asked',
      'Synthetic dust2 \u00d7 16 fl oz \u00b7 Dec 21Received Dec 22',
    ]);
  });

  it('a size that changed on file is shown, and the next tap sends the new one', async () => {
    data.usual = [product(SPRAY, 'Synthetic spray')];
    onPost = () => reply({ error: 'The size of this product changed. Check it and try again.', orderSize: { key: 'pack:20:fl_oz', label: '20 fl oz' } }, 409);
    mount('technician');
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Synthetic spray' }));
    fireEvent.click(row(SPRAY).getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('The size of this product changed. Check it and try again.')).toBeInTheDocument();
    expect(row(SPRAY).getByText('\u00d7 20 fl oz')).toBeInTheDocument();
    onPost = () => reply({ success: true, existing: true });
    fireEvent.click(row(SPRAY).getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Already on the list.')).toBeInTheDocument();
    expect(posts('/restock-requests').at(-1).sizeKey).toBe('pack:20:fl_oz');
  });

  it('sees the stock in plain numbers, and that a product is on the list already', async () => {
    // A count below zero is a count that is behind, not a negative amount.
    data.usual = [product(SPRAY, 'Synthetic spray'), product(BAIT, 'Synthetic bait', { low: true, inventoryOnHand: -4, onList: 'On the list' })];
    mount('technician');
    await screen.findByText('Low: 0 fl oz left');
    expect(row(SPRAY).getByText('128 fl oz left')).toBeInTheDocument();
    expect(row(BAIT).getByText('On the list')).toBeInTheDocument();
    expect(row(BAIT).queryByRole('button')).not.toBeInTheDocument();
  });

  it('a product with no stock unit says to tell the office', async () => {
    data.usual = [product(SPRAY, 'Synthetic spray', { orderSize: null })];
    mount('technician');
    expect(await screen.findByText('Tell the office')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ask / })).not.toBeInTheDocument();
  });

  it('a link to someone else\'s request says it is not in their list', async () => {
    mount('technician', `/admin/inventory?tab=restock&requestId=${ASK}`);
    expect(await screen.findByText('This request is not in your list.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all requests' })).toBeInTheDocument();
  });
});
