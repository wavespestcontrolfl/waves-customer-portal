// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QuickOrderButton, QuickOrderNotice, useQuickOrders } from './QuickOrder';

const ID = 'aaaaaaaa-0000-4000-8000-00000000000A';
const KEY = ID.toLowerCase();
const BUY = { order: 'buy', onList: null, sizeKey: '10 oz', quantity: 1, amountText: '1 bottle, 10 oz', cents: 12999 };
let offer;
let answer;
let request;

function Card() {
  const quick = useQuickOrders(request, [ID]);
  return <><QuickOrderButton productId={ID} name="Celsius" quick={quick} /><QuickOrderNotice quick={quick} /></>;
}
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async () => { render(<Card />); await settle(); };
const button = () => screen.getAllByRole('button').find((el) => el.classList.contains('tech-order-button'));
const tap = async (waited = 0) => { await settle(waited); fireEvent.click(button()); await settle(); };
const posts = () => request.mock.calls.filter(([, options]) => options?.method === 'POST').map(([, options]) => JSON.parse(options.body));

beforeEach(() => {
  vi.useFakeTimers();
  offer = BUY;
  answer = { state: 'ordered' };
  request = vi.fn(async (_path, options) => {
    if (!options) return { products: { [KEY]: offer } };
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

test('two taps order it: the first shows the price, the second sends exactly that, and a pop-up says Ordered', async () => {
  await show();
  expect(button().textContent).toBe('Order');
  await tap();
  expect(button().textContent).toBe('Buy $129.99');
  expect(posts()).toEqual([]);
  await tap(500);
  expect(posts()).toEqual([{ productId: ID, sizeKey: '10 oz', quantity: 1, cents: 12999, buy: true }]);
  expect(screen.getByRole('status').textContent).toBe('Ordered');
  expect(button().textContent).toBe('Ordered');
  expect(button().disabled).toBe(true);
  await settle(5000);
  expect(screen.getByRole('status').textContent).toBe('');
});

test('a double tap by accident buys nothing', async () => {
  await show();
  await tap();
  await tap(100);
  expect(posts()).toEqual([]);
  expect(button().textContent).toBe('Buy $129.99');
});

test('taps while an order is on its way send nothing more', async () => {
  let finish;
  await show();
  await tap();
  const read = request.getMockImplementation();
  request.mockImplementation((path, options) => (options ? new Promise((resolve) => { finish = resolve; }) : read(path)));
  await tap(500);
  await tap(500);
  await tap(500);
  expect(posts()).toHaveLength(1);
  finish({ state: 'ordered' });
  await settle();
  expect(button().textContent).toBe('Ordered');
});

test('a technician sees no price', async () => {
  const { cents: _cents, ...noPrice } = BUY;
  offer = noPrice;
  await show();
  await tap();
  expect(button().textContent).toBe('Tap again');
  expect(document.body.textContent).not.toContain('$');
});

test('a product the portal cannot buy is added to the cart with one tap', async () => {
  offer = { ...BUY, order: 'add' };
  answer = { state: 'cart' };
  await show();
  expect(button().textContent).toBe('Add');
  await tap();
  expect(posts()[0].buy).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('In the cart');
});

test('an order that could not go says why and that it is in the cart', async () => {
  answer = { state: 'cart', why: 'The Mac is not running' };
  await show();
  await tap();
  await tap(500);
  expect(screen.getByRole('status').textContent).toBe('In the cart. The Mac is not running');
});

test('a price that moved buys nothing: it says so, and the next two taps are at the new price', async () => {
  answer = new Error('The price changed. Look at it again.');
  await show();
  await tap();
  offer = { ...BUY, cents: 13999 };
  await tap(500);
  expect(screen.getByRole('status').textContent).toBe('The price changed. Look at it again.');
  expect(button().textContent).toBe('Order');
  answer = { state: 'ordered' };
  await tap(500);
  expect(button().textContent).toBe('Buy $139.99');
  await tap(500);
  expect(posts().at(-1).cents).toBe(13999);
});

test('one already on order says so and takes no tap; one with no size to order has no button', async () => {
  offer = { ...BUY, onList: 'Ordered' };
  await show();
  expect(button().disabled).toBe(true);
  cleanup();
  request = vi.fn(async () => ({ products: {} }));
  render(<Card />);
  await settle();
  expect(screen.queryByRole('button')).toBeNull();
});
