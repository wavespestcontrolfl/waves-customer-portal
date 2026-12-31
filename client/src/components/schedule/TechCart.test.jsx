// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import OrderCart from './OrderCart';
import StockOrderRow from './StockOrderRow';
import { StockOrdersProvider } from './StockOrders';

const size = { key: 'pack:10:oz', label: '10 oz', unit: 'oz', amountPerUnit: 10, isPack: true };
const NORTH = { id: 's1', name: 'North Supply', website: null };
const SOUTH = { id: 's2', name: 'South Supply', website: null };
const line = (id, name, rest = {}) => ({
  requestId: `r-${id}`, productId: id, name, store: NORTH, amountText: '1 \u00d7 10 oz', state: null, why: null,
  order: { cart: true, orderSize: size, onList: 'Asked', request: { id: `r-${id}`, quantity: 10, count: 1 } }, ...rest,
});
let answers;
const posts = () => adminFetch.mock.calls.filter(([, init]) => init).map(([path, init]) => [path, JSON.parse(init.body)]);
beforeEach(() => {
  answers = {};
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, init) => (init ? { success: true, ...answers.post } : answers[path.split('/').pop()] || { lines: [], low: [], readAt: '2026-12-23T10:00:00Z' }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
const mount = (isAdmin, children = null) => render(
  <MemoryRouter initialEntries={['/admin/schedule']}><StockOrdersProvider isAdmin={isAdmin} onStale={vi.fn()}>{children}<OrderCart /></StockOrdersProvider></MemoryRouter>,
);
const tech = (lines, rest = {}) => { answers['tech-cart'] = { readAt: '2026-12-23T10:00:00Z', lines, ...rest }; };

describe('the technician cart', () => {
  it('asks for one store at a time, and never shows a price', async () => {
    tech([line('a', 'Synthetic spray'), line('b', 'Synthetic dust', { store: SOUTH, why: 'store_by_hand' })]);
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\$|price/);
    expect(screen.getByRole('button', { name: 'Ask from South Supply' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask from North Supply' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/order', { requestIds: ['r-a'] }]]));
  });

  it('Ask waits for an amount still saving, and amounts hold still while an order is sent', async () => {
    tech([line('a', 'Synthetic spray')]);
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 1' }));
    const finish = [];
    const answer = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, init) => (init ? new Promise((resolve) => { finish.push(resolve); }) : answer(path, init)));
    const button = (name) => screen.getByRole('button', { name });
    fireEvent.click(button('One more Synthetic spray'));
    expect(button('Ask from North Supply').disabled).toBe(true);
    finish[0]({ request: { id: 'r-a', status: 'open', source: 'tech_cart', unit: 'oz', requested_quantity: '20', updated_at: '2026-12-23T10:00:09Z' } });
    await waitFor(() => expect(button('Ask from North Supply').disabled).toBe(false));
    fireEvent.click(button('Ask from North Supply'));
    expect(button('One more Synthetic spray').disabled).toBe(true);
    expect(posts().map(([path]) => path.split('/').pop())).toEqual(['count', 'order']);
    finish[1]({ success: true });
    await waitFor(() => expect(button('One more Synthetic spray').disabled).toBe(false));
  });

  it('says before the tap that the store is over the limit', async () => {
    tech([line('a', 'Synthetic spray', { why: 'over_limit' })]);
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: /^Cart 1/ }));
    expect(screen.getByText('Over the limit')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask from North Supply' })).toBeTruthy();
  });

  it('one who buys on their own taps Order, and Ask where the office has to look', async () => {
    tech([line('a', 'Synthetic spray'), line('b', 'Synthetic dust', { store: SOUTH, why: 'store_by_hand' })], { buys: true });
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    expect(screen.getByRole('button', { name: 'Ask from South Supply' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask from North Supply' })).toBeNull();
    answers.post = { request: { id: 'r-a', status: 'open', source: 'tech_cart', unit: 'oz', requested_quantity: '20', updated_at: '2026-12-23T10:00:09Z' } };
    fireEvent.click(screen.getByRole('button', { name: 'One more Synthetic spray' }));
    const order = screen.getByRole('button', { name: 'Order from North Supply' });
    await waitFor(() => expect(order.disabled).toBe(false));
    fireEvent.click(order); // it says what it saw, the new amount too: the server buys nothing else
    await waitFor(() => expect(posts().at(-1)).toEqual(['/admin/inventory/tech-cart/order', { requestIds: ['r-a'], buy: { storeId: 's1', quantities: { 'r-a': 20 } } }]));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/\$|price/);
  });

  it('a line whose amount cannot be changed any more is an Ask, also for one who buys on their own', async () => {
    tech([line('a', 'Synthetic spray', { order: { cart: true, orderSize: size, onList: 'Asked', request: null } }), line('b', 'Synthetic dust', { store: SOUTH, order: null })], { buys: true });
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    expect(screen.queryByRole('button', { name: /^Order from/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ask from North Supply' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/order', { requestIds: ['r-a'] }]]));
  });

  it('shows what was sent, with nothing left to tap', async () => {
    const sent = { order: { cart: true, orderSize: size, onList: 'Ordered', request: null } };
    tech([line('a', 'Synthetic spray', { ...sent, state: 'ordered' }), line('b', 'Synthetic dust', { ...sent, state: 'asked' })]);
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Ordered')).toBeTruthy();
    expect(within(dialog).getByText('Asked')).toBeTruthy();
    const buttons = within(dialog).getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute('aria-label')).toBe('Close');
  });

  it('while an order is on its way the open cart follows it by itself', async () => {
    const sent = (state) => line('a', 'Synthetic spray', { state, order: { cart: true, orderSize: size, onList: 'Asked', request: null } });
    tech([sent('approved')], { buys: true });
    mount(false);
    const button = await screen.findByRole('button', { name: 'Cart 1' });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByText('Ordering')).toBeTruthy();
    tech([sent('asked')], { buys: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(screen.queryByText('Ordering')).toBeNull();
    const reads = adminFetch.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(adminFetch.mock.calls.length).toBe(reads); // nothing on its way, nothing asked
  });

  it('shows what the office decided meanwhile, on opening the cart and on coming back to the page', async () => {
    const sent = (state) => line('a', 'Synthetic spray', { state, order: { cart: true, orderSize: size, onList: 'Asked', request: null } });
    tech([sent('asked')]);
    mount(false);
    const button = await screen.findByRole('button', { name: 'Cart 1' });
    tech([sent('approved')]);
    fireEvent.click(button);
    expect(await screen.findByText('Ordering')).toBeTruthy();
    tech([sent('check')]);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await screen.findByText('Check with the store')).toBeTruthy();
    for (const [state, word] of [['ordered', 'Ordered'], ['ready', 'Ready'], ['picked_up', 'Picked up']]) {
      tech([sent(state)]);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(await screen.findByText(word)).toBeTruthy();
    }
  });

  it('Order on the schedule fills the cart, then minus and plus change the same line', async () => {
    tech([]);
    const item = { productId: 'a', name: 'Synthetic spray', note: 'Low', share: 0.2, order: { cart: true, orderSize: size, onList: null, request: null } };
    answers.post = { restockRequest: { id: 'r-a', status: 'open', unit: 'oz', requestedQuantity: 10, createdAt: '2026-12-23T10:00:05Z' }, request: { id: 'r-a', status: 'open', source: 'tech_cart', unit: 'oz', requested_quantity: '20', updated_at: '2026-12-23T10:00:09Z' } };
    mount(false, <StockOrderRow readiness={{ issues: [], stock: [item], ordersReadAt: '2026-12-23T10:00:00Z' }} onOpen={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Order Synthetic spray' }));
    expect(await screen.findByText('In the cart, 10 oz')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'One more Synthetic spray' }));
    await screen.findByLabelText('2 on the order list');
    expect(posts()).toEqual([
      ['/admin/inventory/tech-cart/lines', { productId: 'a', count: 1, sizeKey: size.key }],
      ['/admin/inventory/tech-cart/r-a/count', { count: 2, sizeKey: size.key, expectedQuantity: 10 }],
    ]);
  });
});

describe('the office sees what a technician asked', () => {
  it('approves in one tap, asks before a decline, and shows the week', async () => {
    answers['order-cart'] = { readAt: '2026-12-23T10:00:00Z', lines: [], techs: { asked: [line('a', 'Synthetic spray', { techId: 't1', techName: 'Sam Example', state: 'asked', costCents: 10000, plusShipping: false, coming: true })], spent: [{ techId: 't1', name: 'Sam Example', cents: 18800 }] } };
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 1' }));
    expect(screen.getByText('Sam asked, $100.00')).toBeTruthy();
    expect(screen.getByText(/Already being bought/)).toBeTruthy();
    expect(screen.getByText('$188.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve Sam' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/decide', { requestIds: ['r-a'], approve: true }]]));
    fireEvent.click(await screen.findByRole('button', { name: 'Decline Sam' }));
    expect(screen.getByText(/Decline what Sam asked for/)).toBeTruthy();
    expect(posts()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(posts().at(-1)).toEqual(['/admin/inventory/tech-cart/decide', { requestIds: ['r-a'], approve: false }]));
  });
});

describe('the office buys what a technician asked for', () => {
  const asked = (quote) => { answers['order-cart'] = { readAt: '2026-12-23T10:00:00Z', lines: [], sent: [], orderStores: [], techs: { quotes: quote ? { q1: quote } : {}, asked: [line('a', 'Synthetic spray', { techId: 't1', techName: 'Sam Example', state: 'asked', askKey: 'q1', branch: 'Sarasota', costCents: 10000, plusShipping: false })], spent: [{ techId: 't1', name: 'Sam Example', cents: 40000 }] } }; };
  it('at the store total, with the branch next to it', async () => {
    asked({ id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10700, branchId: '9', branch: 'Sarasota' });
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 1' }));
    expect(screen.getByText('Pick up: Sarasota')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve|Order/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Buy from North Supply for $107.00' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/order-cart/buy', { quoteId: 'q1', totalCents: 10700 }]]));
  });

  it('unless they buy on their own: then it can only be declined', async () => {
    asked({ id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10700, branchId: '9', branch: 'Sarasota' });
    answers['order-cart'].techs.asked[0].auto = true;
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 1' }));
    expect(screen.getByText('Sam is ordering, $100.00')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve|^Order|Buy/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Decline Sam' })).toBeTruthy();
  });

  it('and the open cart follows it by itself, also once the price is there', async () => {
    asked({ id: 'q1', state: 'ready', count: 1, inStock: 1, totalCents: 10700, branchId: '9', branch: 'Sarasota' });
    answers['order-cart'].techs.asked[0].auto = true;
    mount(true);
    const button = await screen.findByRole('button', { name: 'Cart 1' });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(button); });
    answers['order-cart'].techs.asked[0].auto = false; // handed to the office
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(screen.getByRole('button', { name: 'Buy from North Supply for $107.00' })).toBeTruthy();
  });

  it('or asks the store again when the price is too old', async () => {
    asked(null);
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Order Sam' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/decide', { requestIds: ['r-a'], approve: true }]]));
  });
});

describe('orders that came back to the office', () => {
  it.each([
    ['for two branches', ['Sarasota', 'Lakewood Ranch'], ['2026-12-23T09:00:00Z', '2026-12-23T09:00:00Z']],
    ['from two asks', ['Sarasota', 'Sarasota'], ['2026-12-23T09:00:00Z', '2026-12-23T09:30:00Z']],
  ])('%s are asked again one at a time', async (_what, branches, times) => {
    const back = (key, branch, askedAt) => line(key, `Synthetic ${key}`, { techId: 't1', techName: 'Sam Example', state: 'asked', askKey: null, askedAt, branch, costCents: 10000, plusShipping: false });
    answers['order-cart'] = { readAt: '2026-12-23T10:00:00Z', lines: [], sent: [], orderStores: [], techs: { quotes: {}, asked: [back('a', branches[0], times[0]), back('b', branches[1], times[1])], spent: [] } };
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Approve Sam' })[0]);
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/decide', { requestIds: ['r-a'], approve: true }]]));
  });
});

describe('what the technicians spent', () => {
  it('can be opened with nothing in the office cart', async () => {
    answers['order-cart'] = { readAt: '2026-12-23T10:00:00Z', lines: [], techs: { asked: [], spent: [{ techId: 't1', name: 'Sam Example', cents: 18800 }] } };
    mount(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Tech spending, $188.00' }));
    expect(screen.getByText('$188.00')).toBeTruthy();
  });
});

describe('a cart that did not load', () => {
  it.each([['a technician', false, 'tech-cart'], ['the office', true, 'order-cart']])('%s can try again', async (_who, isAdmin, path) => {
    adminFetch.mockRejectedValueOnce(new Error('offline'));
    mount(isAdmin);
    answers[path] = { readAt: '2026-12-23T10:00:00Z', lines: [line('a', 'Synthetic spray')] };
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /^Cart 1/ })).toBeTruthy();
    expect(screen.queryByText('The cart did not load.')).toBeNull();
  });

  it('says nothing with no signal, and loads when the signal is back', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    adminFetch.mockRejectedValueOnce(new TypeError('No answer from Waves.'));
    tech([line('a', 'Synthetic spray')]);
    mount(false);
    await act(async () => {});
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('The cart did not load.')).toBeNull();
    onLine.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(await screen.findByRole('button', { name: 'Cart 1' })).toBeTruthy();
  });

  it('loads by itself after a read that failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    adminFetch.mockRejectedValueOnce(new Error('Request failed (500)'));
    tech([line('a', 'Synthetic spray')]);
    mount(false);
    expect(await screen.findByText('The cart did not load.')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await screen.findByRole('button', { name: 'Cart 1' })).toBeTruthy();
    expect(screen.queryByText('The cart did not load.')).toBeNull();
  });
  it('a technician starts on their own branch and can pick another; a store without a choice shows none', async () => {
    tech([line('a', 'Synthetic spray'), line('b', 'Synthetic dust', { store: SOUTH, why: 'store_by_hand' })]);
    answers['tech-cart'].pickup = { storeId: line('a', '').store.id, usual: '9', branches: [{ id: '238', name: 'Lakewood Ranch' }, { id: '9', name: 'Sarasota' }] };
    mount(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Cart 2' }));
    const pick = screen.getByLabelText('Pick up at'); // one, though there are two stores
    expect(pick.value).toBe('9');
    fireEvent.change(pick, { target: { value: '238' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask from North Supply' }));
    await waitFor(() => expect(posts()).toEqual([['/admin/inventory/tech-cart/order', { requestIds: ['r-a'], branchId: '238' }]]));
  });
});
