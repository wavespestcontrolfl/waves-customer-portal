// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import OrderCart from './OrderCart';
import { StockOrdersProvider } from './StockOrders';

const size = { key: 'pack:78:fl_oz', label: '78 fl oz', unit: 'fl_oz', amountPerUnit: 78, isPack: true };
const NORTH = { id: 's1', name: 'North Supply', website: 'https://north.example.com' };
const line = (id, name, rest = {}) => ({
  requestId: `r-${id}`, productId: id, name, store: NORTH, amountText: '1 \u00d7 78 fl oz', costCents: 9400, plusShipping: false, url: `https://north.example.com/${id}`,
  order: { orderSize: size, onList: 'On the list', request: { id: `r-${id}`, quantity: 78, count: 1 } }, ...rest,
});
const lowItem = (id, name, count = 1) => ({ productId: id, name, note: 'Out of stock', out: true, count, order: { orderSize: size, onList: null, request: null } });
let lines;
let low;
let refreshing;
let clock;
let orders;
const onStale = vi.fn();
const posts = () => adminFetch.mock.calls.filter(([, init]) => init).map(([path, init]) => [path.replace('/admin/inventory/restock-requests', ''), JSON.parse(init.body)]);

beforeEach(() => {
  lines = [];
  low = [];
  refreshing = false;
  clock = 0;
  orders = {};
  const now = () => new Date(Date.UTC(2026, 11, 23, 10, 0, (clock += 1))).toISOString();
  onStale.mockReset();
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, init) => {
    if (path.endsWith('/order-cart')) return { readAt: now(), lines, ...orders };
    if (path.endsWith('/low')) return { readAt: now(), low, refreshing };
    if (path.endsWith('/action')) { lines = lines.filter((l) => !path.includes(l.requestId)); return { request: { updated_at: now() } }; }
    const body = JSON.parse(init.body);
    lines = [...lines, line(body.productId, body.productId)];
    return { success: true, restockRequest: { id: `r-${body.productId}`, status: 'open', source: 'admin_order_screen', unit: 'fl_oz', requested_quantity: 78 * body.count, updated_at: now() } };
  });
});
afterEach(cleanup);
const mount = ({ isAdmin = true, at = '/admin/schedule' } = {}) => render(
  <MemoryRouter initialEntries={[at]}><StockOrdersProvider isAdmin={isAdmin} onStale={onStale}><OrderCart /></StockOrdersProvider></MemoryRouter>,
);

describe('the order cart', () => {
  it('shows no button with nothing on the list, and nothing to a technician while their cart is switched off', async () => {
    mount();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    adminFetch.mockReset();
    adminFetch.mockResolvedValue({ enabled: false });
    mount({ isAdmin: false, at: '/admin/schedule?cart=1' });
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/inventory/tech-cart'));
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('groups lines by store, says when a total leaves something out, and opens the store', async () => {
    lines = [line('a', 'Synthetic spray'), line('b', 'Synthetic dust', { store: null, costCents: null, url: null }), line('c', 'Synthetic gel')];
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 3, from $188.00' }));
    expect(screen.getByRole('heading', { name: 'Cart from $188.00' })).toBeTruthy();
    const store = within(screen.getByRole('region', { name: 'North Supply' }));
    expect(store.getByText('$188.00')).toBeTruthy();
    expect(store.getByRole('link', { name: 'Open North Supply' }).getAttribute('href')).toBe('https://north.example.com');
    expect(store.getByRole('link', { name: 'Synthetic gel' }).getAttribute('href')).toBe('https://north.example.com/c');
    const none = within(screen.getByRole('region', { name: 'No store set' }));
    expect(none.getByText('78 fl oz, no price')).toBeTruthy();
    expect(none.queryByRole('link')).toBeNull();
  });

  it('shows the last low list at once and swaps in the newer one when it is ready', async () => {
    lines = [line('a', 'Synthetic spray')];
    low = [lowItem('b', 'Synthetic older')];
    refreshing = true;
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByText('Synthetic older')).toBeTruthy();
    low = [lowItem('c', 'Synthetic newer')];
    refreshing = false;
    expect(await screen.findByText('Synthetic newer', {}, { timeout: 4500 })).toBeTruthy();
    expect(screen.queryByText('Synthetic older')).toBeNull();
  }, 10000);

  it('a product taken off the cart is offered again without closing it', async () => {
    lines = [line('a', 'Synthetic spray')];
    low = [{ ...lowItem('a', 'Synthetic spray', 2), order: lines[0].order }];
    mount({ at: '/admin/schedule?cart=1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Take Synthetic spray off the order list' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Synthetic spray' }));
    // A new line for all it needs, not a change to the one just taken off.
    await waitFor(() => expect(posts().at(-1)).toEqual(['', { productId: 'a', count: 2, sizeKey: size.key }]));
  });

  it('opens from the alert link, adds everything low, and one product opens on its own page', async () => {
    low = [lowItem('a', 'Synthetic spray', 2), lowItem('b', 'Synthetic dust')];
    mount({ at: '/admin/schedule?cart=1' });
    const names = within(await screen.findByRole('region', { name: 'Running low' })).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    expect(names).toEqual(['Add Synthetic spray', 'Add Synthetic dust']);
    fireEvent.click(screen.getByRole('button', { name: 'Add all' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Running low' })).toBeNull());
    expect(posts()).toEqual([
      ['', { productId: 'a', count: 2, sizeKey: size.key }],
      ['', { productId: 'b', count: 1, sizeKey: size.key }],
    ]);
    expect(await screen.findByRole('region', { name: 'North Supply' })).toBeTruthy();
  });

  it('what booked visits need, what is running low and what no protocol names are three lists, and each product says which services use it', async () => {
    low = [
      { ...lowItem('a', 'Synthetic spray'), forVisits: true, services: { protocol: ['pest control', 'cockroach'], recorded: [] } },
      { ...lowItem('e', 'Synthetic gel'), services: { protocol: ['flea'], recorded: [] } },
      { ...lowItem('f', 'Synthetic yard sign'), services: null },
      { ...lowItem('c', 'Synthetic lawn bag'), services: { protocol: [], recorded: [] } },
      { ...lowItem('d', 'Synthetic bait'), services: { protocol: [], recorded: ['Lawn Care Service'] } },
    ];
    mount({ at: '/admin/schedule?cart=1' });
    const needed = within(await screen.findByRole('region', { name: 'Needed for visits' }));
    expect(needed.getByText(/For pest control, cockroach/)).toBeTruthy();
    const running = within(screen.getByRole('region', { name: 'Running low' }));
    expect(running.getAllByRole('link').map((link) => link.textContent)).toEqual(['Synthetic gel', 'Synthetic yard sign']);
    const outside = within(screen.getByRole('region', { name: 'Not in a protocol' }));
    expect(outside.getByText(/Used on Lawn Care Service/)).toBeTruthy();
    expect(outside.getByRole('link', { name: 'Synthetic lawn bag' }).getAttribute('href')).toBe('/admin/inventory?tab=products&productId=c');
  });

  it('the usual SiteOne order is its own list, after what visits need, and adds like the rest', async () => {
    low = [
      { ...lowItem('u', 'Synthetic concentrate', 2), usual: true, out: false, note: 'Bought on 12 days in the past year, last Dec 14', services: { protocol: ['pest control'], recorded: [] } },
      { ...lowItem('a', 'Synthetic spray'), forVisits: true, services: { protocol: ['pest control'], recorded: [] } },
    ];
    mount({ at: '/admin/schedule?cart=1' });
    const usual = within(await screen.findByRole('region', { name: 'Usual SiteOne order' }));
    expect(usual.getByText(/Bought on 12 days in the past year, last Dec 14/)).toBeTruthy();
    expect(screen.getAllByRole('region').map((region) => region.getAttribute('aria-label'))).toEqual(['Needed for visits', 'Usual SiteOne order']);
    fireEvent.click(usual.getByRole('button', { name: 'Add Synthetic concentrate' }));
    await waitFor(() => expect(posts()).toEqual([['', { productId: 'u', count: 2, sizeKey: size.key }]]));
  });

  it('Bought marks every line of that store and only that store', async () => {
    lines = [line('a', 'Synthetic spray'), line('c', 'Synthetic gel'), line('b', 'Synthetic dust', { store: null })];
    mount({ at: '/admin/schedule?cart=1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Bought from North Supply' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'North Supply' })).toBeNull());
    expect(posts()).toEqual([['/r-a/action', { action: 'mark_ordered' }], ['/r-c/action', { action: 'mark_ordered' }]]);
    expect(screen.getByRole('region', { name: 'No store set' })).toBeTruthy();
    expect(onStale).toHaveBeenCalled();
  });

  it('says why when a line could not be marked, and keeps it', async () => {
    lines = [line('a', 'Synthetic spray')];
    const answer = adminFetch.getMockImplementation();
    adminFetch.mockImplementation(async (path, init) => { if (path.endsWith('/action')) throw new Error('This request is already cancelled.'); return answer(path, init); });
    mount({ at: '/admin/schedule?cart=1' });
    const open = await screen.findByRole('link', { name: 'Open North Supply' });
    expect(open.getAttribute('href')).toBe('https://north.example.com/a');
    fireEvent.click(screen.getByRole('button', { name: 'Bought from North Supply' }));
    expect(await screen.findByText('This request is already cancelled.')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'North Supply' })).toBeTruthy();
  });

  it('an amount someone else changed is read again, so the next tap works', async () => {
    lines = [line('a', 'Synthetic spray')];
    mount({ at: '/admin/schedule?cart=1' });
    await screen.findByRole('region', { name: 'North Supply' });
    const reads = () => adminFetch.mock.calls.filter(([path]) => path.endsWith('/order-cart')).length;
    const before = reads();
    adminFetch.mockRejectedValueOnce(Object.assign(new Error('Someone else just changed this amount.'), { status: 409 }));
    fireEvent.click(screen.getByRole('button', { name: 'Take Synthetic spray off the order list' }));
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(screen.getByText('Someone else just changed this amount.')).toBeTruthy();
  });

  it('a failed read says so and offers Retry, never an empty cart', async () => {
    adminFetch.mockRejectedValue(new Error('No connection'));
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('Nothing to buy.')).toBeNull();
  });

  it('a first read that fails with the cart closed can be tried again', async () => {
    lines = [line('a', 'Synthetic spray')];
    adminFetch.mockRejectedValueOnce(new Error('No connection'));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Cart 1/ })).toBeTruthy();
    expect(screen.queryByText('The cart did not load.')).toBeNull();
  });

  it('a container size that changed is read again, so Add works on the next tap', async () => {
    low = [lowItem('a', 'Synthetic spray')];
    mount({ at: '/admin/schedule?cart=1' });
    const add = await screen.findByRole('button', { name: 'Add Synthetic spray' });
    const bigger = { ...size, key: 'pack:128:fl_oz', label: '128 fl oz', amountPerUnit: 128 };
    low = [{ ...low[0], order: { ...low[0].order, orderSize: bigger } }];
    adminFetch.mockRejectedValueOnce(Object.assign(new Error('The size of this product changed.'), { status: 409 }));
    fireEvent.click(add);
    await waitFor(() => expect(adminFetch.mock.calls.filter(([path]) => path.endsWith('/low'))).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Synthetic spray' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Add Synthetic spray' }));
    await waitFor(() => expect(posts().at(-1)[1].sizeKey).toBe('pack:128:fl_oz'));
  });

  it('Order sends the priced lines at the total on the button, only for a store the portal can order from', async () => {
    const SOUTH = { id: 's2', name: 'South Supply', website: 'https://south.example.com' };
    lines = [line('a', 'Synthetic spray'), line('b', 'Synthetic gel', { costCents: null }), line('c', 'Synthetic dust', { store: SOUTH })];
    orders = { orderStores: ['s1'], sent: [] };
    mount({ at: '/admin/schedule?cart=1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Order from North Supply, $94.00' }));
    expect(screen.queryByRole('button', { name: /Order from South/ })).toBeNull();
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/inventory/order-cart/order', { method: 'POST', body: JSON.stringify({ requestIds: ['r-a'], shownCents: 9400 }) }));
  });

  it('shows the store total with Buy instead of Order, and Buy sends exactly that total', async () => {
    lines = [line('a', 'Synthetic spray')];
    // With no choice of branch the price still says which branch it is for.
    orders = { orderStores: ['s1'], pickup: null, sent: [], quotes: { s1: { id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10058, branchId: '238', branch: 'branch #238' } } };
    mount({ at: '/admin/schedule?cart=1' });
    const buy = await screen.findByRole('button', { name: 'Buy from North Supply for $100.58' });
    expect(screen.getByText('With tax, pay at branch')).toBeTruthy();
    expect(screen.queryByText(/in stock/)).toBeNull(); // everything is: nothing to say
    expect(screen.getByText('Pick up: branch #238')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Order from/ })).toBeNull();
    fireEvent.click(buy);
    fireEvent.click(buy);
    await waitFor(() => expect(adminFetch.mock.calls.filter(([path]) => path.endsWith('/buy'))).toEqual([['/admin/inventory/order-cart/buy', { method: 'POST', body: JSON.stringify({ quoteId: 'q1', totalCents: 10058 }) }]]));
  });

  it('says the saved card the store will charge, and Buy sends the card it said', async () => {
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], pickup: null, sent: [], quotes: { s1: { id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10058, payCard: 'Spark-4321' } } };
    mount({ at: '/admin/schedule?cart=1' });
    const buy = await screen.findByRole('button', { name: 'Buy from North Supply for $100.58' });
    expect(screen.getByText('With tax, charged to Spark-4321')).toBeTruthy();
    expect(screen.queryByText(/pay at branch/)).toBeNull();
    fireEvent.click(buy);
    await waitFor(() => expect(adminFetch.mock.calls.find(([path]) => path.endsWith('/buy'))?.[1].body).toBe(JSON.stringify({ quoteId: 'q1', totalCents: 10058, payCard: 'Spark-4321' })));
  });

  it('names what the branch does not have, above Buy', async () => {
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], sent: [], quotes: { s1: { id: 'q1', state: 'ready', count: 1, inStock: 0, short: ['Synthetic spray'], totalCents: 10058 } } };
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByText('Not in stock at this branch: Synthetic spray. The store usually brings it from another branch, which takes a couple of days and may add a charge.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Buy from North Supply for $100.58' })).toBeTruthy();
  });

  it.each([
    ['asked', {}, 'Checking price...', false],
    ['stopped', { why: 'Not in stock', name: 'Synthetic spray' }, 'Not in stock: Synthetic spray', true],
    ['blocked', { totalCents: 40000, count: 1, inStock: 1, why: 'Over the limit for one order' }, 'Over the limit for one order', false],
  ])('a price that is %s has no Buy, and Order comes back only when it can be asked again', async (state, rest, words, again) => {
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], sent: [], quotes: { s1: { id: 'q1', state, ...rest } } };
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Buy/ })).toBeNull();
    if (state === 'blocked') expect(screen.getByText('$400.00 with tax, pay at branch')).toBeTruthy(); // no Buy to say it
    expect(Boolean(screen.queryByRole('button', { name: /Order from North Supply/ }))).toBe(again);
  });

  it('while the Mac works on a price, the cart reads itself again until it is there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      lines = [line('a', 'Synthetic spray')];
      orders = { orderStores: ['s1'], sent: [], quotes: { s1: { id: 'q1', state: 'asked' } } };
      mount({ at: '/admin/schedule?cart=1' });
      await screen.findByText('Checking price...');
      orders = { ...orders, quotes: { s1: { id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10058 } } };
      await vi.advanceTimersByTimeAsync(10500);
      expect(await screen.findByRole('button', { name: 'Buy from North Supply for $100.58' })).toBeTruthy();
      const reads = adminFetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30000);
      expect(adminFetch.mock.calls.length).toBe(reads);
    } finally { vi.useRealTimers(); }
  });

  it('leaves Bought and Open out while Order can do it, and brings them back when it cannot', async () => {
    const byHand = async (rest, own = [line('a', 'Synthetic spray')]) => {
      cleanup();
      lines = own;
      orders = { orderStores: ['s1'], sent: [], mac: null, ...rest };
      mount({ at: '/admin/schedule?cart=1' });
      await screen.findByRole('region', { name: 'North Supply' });
      const shown = [screen.queryByRole('button', { name: 'Bought from North Supply' }), screen.queryByRole('link', { name: 'Open North Supply' })].map(Boolean);
      expect(shown[0]).toBe(shown[1]);
      return shown[0];
    };
    const quote = (state, more) => ({ quotes: { s1: { id: 'q1', state, count: 1, ...more } } });
    expect(await byHand({})).toBe(false);
    expect(await byHand(quote('asked'))).toBe(false);
    expect(await byHand(quote('ready', { inStock: 1, totalCents: 10058 }))).toBe(false);
    expect(await byHand({ orderStores: [] })).toBe(true);
    expect(await byHand({ mac: 'offline' })).toBe(true);
    expect(await byHand({ mac: 'failing' })).toBe(true);
    expect(await byHand(quote('stopped', { why: 'Not in stock', byHand: true }))).toBe(true);
    expect(screen.getByText('Not in stock')).toBeTruthy();
    // Nothing wrong with the product or the store: Order alone, with why it stopped.
    expect(await byHand(quote('stopped', { why: 'A setting changed', byHand: false }))).toBe(false);
    expect(screen.getByText('Not ordered: a setting changed. Tap Order to try again.')).toBeTruthy();
    await byHand(quote('stopped', { why: 'Not ordered in time', byHand: false }));
    expect(screen.getByText('Not ordered in time. Tap Order to try again.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Order from North Supply/ })).toBeTruthy();
    expect(await byHand({ mac: 'failing', ...quote('stopped', { why: 'A setting changed', byHand: false }) })).toBe(true);
    expect(await byHand(quote('blocked', { totalCents: 40000, why: 'Over the limit for one order', byHand: true }))).toBe(true);
    expect(await byHand({}, [line('a', 'Synthetic spray'), line('b', 'Synthetic gel', { costCents: null })])).toBe(true);
  });

  it.each([
    ['Order', {}, 'One order can have 20 products. Take some off first.'],
    ['Buy', { quotes: { s1: { id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10058 } } }, 'Over the limit for this month. Buy it at the store.'],
  ])('brings Bought and Open back when %s is refused, and keeps them after the next tap', async (tap, rest, why) => {
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], sent: [], mac: null, ...rest };
    mount({ at: '/admin/schedule?cart=1' });
    const button = await screen.findByRole('button', { name: new RegExp(`^${tap} `) });
    expect(screen.queryByRole('button', { name: 'Bought from North Supply' })).toBeNull();
    adminFetch.mockRejectedValueOnce(new Error(why));
    fireEvent.click(button);
    expect(await screen.findByText(why)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open North Supply' })).toBeTruthy();
    adminFetch.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(screen.getByRole('button', { name: 'Bought from North Supply' }));
    await waitFor(() => expect(screen.queryByText(why)).toBeNull());
    expect(screen.getByRole('button', { name: 'Bought from North Supply' })).toBeTruthy();
  });

  it('says the total once with one store, and never "Nothing to buy" under what was ordered', async () => {
    lines = [line('a', 'Synthetic spray')];
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByRole('heading', { name: 'Cart $94.00' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'North Supply' })).queryByText('$94.00')).toBeNull();
    cleanup();
    lines = [];
    orders = { orderStores: [], sent: [line('one', 'Synthetic one', { state: 'ordered', orderNumber: '777', paidCents: 9900 })] };
    mount({ at: '/admin/schedule?cart=1' });
    await screen.findByText('Ordered #777');
    await waitFor(() => expect(screen.queryByText('Checking stock...')).toBeNull());
    expect(screen.queryByText('Nothing to buy.')).toBeNull();
  });

  it('shows how each order went, and offers nothing to buy again when the store may have it', async () => {
    const sentLine = (id, state, rest = {}) => line(id, `Synthetic ${id}`, { state, ...rest });
    orders = { orderStores: [], sent: [sentLine('one', 'ordered', { orderNumber: '777', paidCents: 9900 }), sentLine('two', 'check'), sentLine('three', 'stopped', { why: 'The price went up' })] };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Orders 3' }));
    expect(within(screen.getByRole('region', { name: 'Ordered, North Supply' })).getByText('Ordered #777')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Check with the store, North Supply' })).queryByRole('button')).toBeNull();
    const stopped = within(screen.getByRole('region', { name: 'Not ordered, North Supply' }));
    expect(stopped.getByText('The price went up')).toBeTruthy();
    fireEvent.click(stopped.getByRole('button', { name: 'Bought from North Supply by hand' }));
    await waitFor(() => expect(posts()).toContainEqual(['/r-three/action', { action: 'mark_ordered' }]));
  });

  it('an order the store has ready comes before what is still on its way, and one picked up comes last, each with its number', async () => {
    const sentLine = (id, state, orderNumber) => line(id, `Synthetic ${id}`, { state, orderNumber, paidCents: 9900 });
    orders = { orderStores: [], sent: [sentLine('one', 'picked_up', 'M900000003'), sentLine('two', 'ordered', '777'), sentLine('three', 'ready', 'M900000001')] };
    mount({ at: '/admin/schedule?cart=1' });
    await screen.findByText('Ready #M900000001');
    const parts = screen.getAllByRole('region').filter((part) => /North Supply/.test(part.getAttribute('aria-label')));
    expect(parts.map((part) => within(part).getByText(/#/).textContent)).toEqual(['Ready #M900000001', 'Ordered #777', 'Picked up #M900000003']);
    expect(parts.flatMap((part) => within(part).queryAllByRole('button'))).toEqual([]);
  });

  it('a line of several containers says its cost is for all of them', async () => {
    lines = [line('a', 'Synthetic spray', { order: { orderSize: size, onList: 'On the list', request: { id: 'r-a', quantity: 156, count: 2 } } })];
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByText('78 fl oz, $94.00 for 2')).toBeTruthy();
  });

  it('says before the tap that the Mac is not running', async () => {
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], sent: [], mac: 'offline' };
    mount({ at: '/admin/schedule?cart=1' });
    expect(await screen.findByText('The Mac is not running. Prices and orders wait until it is.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Order from North Supply/ })).toBeTruthy();
  });

  it('Remove asks first, and only then takes a waiting order back', async () => {
    orders = { orderStores: [], sent: [line('one', 'Synthetic one', { state: 'ordering' })] };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Orders 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic one' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('It will not be ordered.')).toBeNull());
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Synthetic one' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(posts()).toEqual([['/r-one/action', { action: 'cancel' }]]));
  });

  it('orders at the branch that was picked, and says it on the order', async () => {
    const pickup = { storeId: 's1', usual: '238', branches: [{ id: '238', name: 'Lakewood Ranch' }, { id: '9', name: 'Sarasota' }] };
    lines = [line('a', 'Synthetic spray')];
    orders = { orderStores: ['s1'], pickup, sent: [line('b', 'Synthetic dust', { state: 'ordering', branch: 'Sarasota' })] };
    mount({ at: '/admin/schedule?cart=1' });
    const pick = await screen.findByLabelText('Pick up at');
    expect(pick.value).toBe('238');
    fireEvent.change(pick, { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: /^Order from North Supply/ }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/inventory/order-cart/order', { method: 'POST', body: JSON.stringify({ requestIds: ['r-a'], shownCents: 9400, branchId: '9' }) }));
    expect(screen.getByText('1 \u00d7 78 fl oz, Sarasota')).toBeTruthy();
  });

  it('reads an open cart again while an Amazon order is still being sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const one = (state) => ({ amazon: { on: true, carts: [{ id: 'c1', state, why: null, poNumber: 'WAVES-1', totalCents: 1000, taxCents: 60, shippingCents: null, lines: [] }] } });
      orders = one('ordering');
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Orders 1' }));
      expect(await screen.findByText('Ordering')).toBeTruthy();
      orders = one('sent');
      await vi.advanceTimersByTimeAsync(30000);
      expect(await screen.findByText('Sent')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('opens an empty cart when Amazon can be shopped from it, and counts an Amazon cart in the total', async () => {
    orders = { amazon: { on: true, carts: [] } };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Cart' }));
    expect(await screen.findByRole('button', { name: 'Shop on Amazon' })).toBeTruthy();
    expect(screen.queryByText('Nothing to buy.')).toBeNull();
    cleanup();
    lines = [line('a', 'A')];
    orders = { amazon: { on: true, carts: [{ id: 'c1', state: 'waiting', why: null, totalCents: 1000, taxCents: 60, shippingCents: null, lines: [] }] } };
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2, $104.00' }));
    expect(await screen.findByRole('heading', { name: 'Cart $104.00' })).toBeTruthy();
  });
});
