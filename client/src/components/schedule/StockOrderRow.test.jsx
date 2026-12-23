// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import StockOrderRow from './StockOrderRow';
import { StockOrdersProvider } from './StockOrders';

const READ_AT = '2026-12-22T10:00:00.000Z';
const orderSize = { key: 'pack:78:fl_oz', label: '78 fl oz', unit: 'fl_oz', amountPerUnit: 78, isPack: true };
const taurus = (order = {}, rest = {}) => ({ productId: 'taurus', name: 'Taurus SC', status: 'low', share: 0.25, note: '20 fl oz left', order: { orderSize, onList: null, request: null, ...order }, ...rest });
const readiness = (stock, issues = [{ kind: 'stock', status: 'low', label: 'Low stock: Taurus SC, 20 fl oz left' }], ordersReadAt = READ_AT) => ({ issues, stock, ordersReadAt });
const row = (count, rest = {}) => ({ id: 'req-1', status: 'open', source: 'admin_order_screen', unit: 'fl_oz', requested_quantity: String(78 * count), updated_at: '2026-12-22T10:00:05.000Z', ...rest });
const sent = () => adminFetch.mock.calls.map(([path, init]) => [path, JSON.parse(init.body)]);
const onOpen = vi.fn();
const onStale = vi.fn();
const page = (stops, isAdmin = true) => (
  <StockOrdersProvider isAdmin={isAdmin} onStale={onStale}>{stops.map((stop, i) => <div key={i} data-testid={`stop-${i}`}><StockOrderRow readiness={stop} onOpen={onOpen} /></div>)}</StockOrdersProvider>
);

beforeEach(() => { adminFetch.mockReset(); onOpen.mockReset(); onStale.mockReset(); });
afterEach(cleanup);

describe('low-stock row', () => {
  it('orders one container, counts it up and down, and takes it off, on every stop that needs it', async () => {
    render(page([readiness([taurus()]), readiness([taurus()])]));
    adminFetch.mockResolvedValueOnce({ success: true, restockRequest: row(1) });
    fireEvent.click(screen.getAllByRole('button', { name: 'Order Taurus SC' })[0]);
    await waitFor(() => expect(screen.getAllByText('On the list, 78 fl oz')).toHaveLength(2));
    adminFetch.mockResolvedValueOnce({ request: row(2) });
    fireEvent.click(within(screen.getByTestId('stop-1')).getByRole('button', { name: 'One more Taurus SC' }));
    await waitFor(() => expect(screen.getAllByLabelText('2 on the order list')).toHaveLength(2));
    adminFetch.mockResolvedValueOnce({ request: row(1) });
    fireEvent.click(screen.getAllByRole('button', { name: 'One less Taurus SC' })[0]);
    await waitFor(() => expect(screen.getAllByLabelText('1 on the order list')).toHaveLength(2));
    adminFetch.mockResolvedValueOnce({ request: row(1, { status: 'cancelled' }) });
    fireEvent.click(screen.getAllByRole('button', { name: 'Take Taurus SC off the order list' })[0]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Order Taurus SC' })).toHaveLength(2));
    expect(sent()).toEqual([
      ['/admin/inventory/restock-requests', { productId: 'taurus', count: 1, sizeKey: orderSize.key }],
      ['/admin/inventory/restock-requests/req-1/count', { count: 2, sizeKey: orderSize.key, expectedQuantity: 78 }],
      ['/admin/inventory/restock-requests/req-1/count', { count: 1, sizeKey: orderSize.key, expectedQuantity: 156 }],
      ['/admin/inventory/restock-requests/req-1/action', { action: 'cancel', expectedQuantity: 78 }],
    ]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('keeps minus and plus when the size was converted to another unit', async () => {
    const grams = { key: 'pack:10:oz', label: '10 oz', unit: 'g', amountPerUnit: 283.4949, isPack: true };
    const item = taurus({ orderSize: grams, onList: 'On the list', request: { id: 'req-1', quantity: 1133.9796, count: 4 } });
    adminFetch.mockResolvedValue({ request: row(5, { unit: 'g', requested_quantity: '1417.4745' }) });
    render(page([readiness([item])]));
    fireEvent.click(screen.getByRole('button', { name: 'One more Taurus SC' }));
    expect(await screen.findByLabelText('5 on the order list')).toBeTruthy();
  });

  it('shows the product photo, and only the name when there is none or it will not load', () => {
    render(page([readiness([taurus({ photoUrl: 'https://signed.example/taurus' }), taurus({}, { productId: 'cross', name: 'Crosscheck' })])]));
    const [photo, ...rest] = document.querySelectorAll('img');
    expect([photo.src, rest.length]).toEqual(['https://signed.example/taurus', 0]);
    fireEvent.error(photo);
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('Taurus SC')).toBeTruthy();
  });

  it('two quick taps send one order', async () => {
    let finish;
    adminFetch.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(page([readiness([taurus()]), readiness([taurus()])]));
    const [first, second] = screen.getAllByRole('button', { name: 'Order Taurus SC' });
    fireEvent.click(first);
    fireEvent.click(second);
    finish({ restockRequest: row(1) });
    await waitFor(() => expect(screen.getAllByLabelText('1 on the order list')).toHaveLength(2));
    expect(adminFetch).toHaveBeenCalledTimes(1);
  });

  it('a technician asks once and gets no minus or plus', async () => {
    adminFetch.mockResolvedValue({ success: true, alreadyOnList: false, restockRequest: { id: 'req-1', createdAt: '2026-12-22T10:00:05.000Z' } });
    render(page([readiness([taurus()])], false));
    expect(screen.queryByRole('button', { name: 'Order Taurus SC' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ask Taurus SC' }));
    expect(await screen.findByText('Asked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(One more|Ask) / })).toBeNull();
  });

  it('a refused change says why and reads the list again; a newer read replaces this page’s own change', async () => {
    adminFetch.mockRejectedValue(Object.assign(new Error('Someone else just changed this amount.'), { status: 409 }));
    const listed = { onList: 'On the list', request: { id: 'req-1', quantity: 78, count: 1 } };
    const { rerender } = render(page([readiness([taurus(listed)])]));
    fireEvent.click(screen.getByRole('button', { name: 'One more Taurus SC' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Someone else just changed this amount.');
    expect(onStale).toHaveBeenCalledOnce();
    adminFetch.mockResolvedValue({ request: row(2) });
    fireEvent.click(screen.getByRole('button', { name: 'One more Taurus SC' }));
    await screen.findByLabelText('2 on the order list');
    rerender(page([readiness([taurus({ onList: 'Bought' })], [], '2026-12-22T10:01:00.000Z')]));
    expect(screen.getByText('Bought')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /One more/ })).toBeNull();
  });

  it('gives each product a slide with its bar and no red, keeps the weather on its own strip, and the name opens the Job Card', () => {
    const issues = [{ kind: 'stock', status: 'hold', label: 'Out of stock: Tekko Pro' }, { kind: 'weather', status: 'hold', label: 'Wind hold' }];
    render(page([readiness([taurus({}, { productId: 'tekko', name: 'Tekko Pro', status: 'hold', share: 0, note: 'Out of stock' }), taurus()], issues)]));
    const slides = screen.getByRole('group', { name: 'Products to order' });
    expect([...slides.children].map((slide) => slide.querySelectorAll('[data-segment="filled"]').length)).toEqual([0, 2]);
    expect(slides.innerHTML).not.toMatch(/alert/);
    expect(screen.getByRole('button', { name: 'Wind hold. Open Job Card' })).toBeTruthy();
    expect(screen.queryByText(/Out of stock: Tekko Pro/)).toBeNull();
    fireEvent.click(within(slides).getByRole('button', { name: /^Tekko Pro/ }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('keeps the slides while the checks are read again, and drops them when the new answer has none', () => {
    const { rerender } = render(page([readiness([taurus()])]));
    rerender(page([{ pending: true, issues: [{ kind: 'readiness', status: 'unknown', label: 'Checking readiness…' }] }]));
    expect(screen.getByRole('button', { name: 'Order Taurus SC' })).toBeTruthy();
    expect(screen.queryByText('Checking readiness…')).toBeNull();
    rerender(page([readiness([], [])]));
    expect(screen.queryByRole('button', { name: 'Order Taurus SC' })).toBeNull();
  });

  it('shows the plain strip with no low product, and no button when the order list could not be read', () => {
    render(page([readiness([], []), readiness([{ ...taurus(), order: null }])]));
    expect(within(screen.getByTestId('stop-0')).getByRole('button').textContent).toBe('View Job Card');
    expect(within(screen.getByTestId('stop-1')).getAllByRole('button')).toHaveLength(1);
  });
});
