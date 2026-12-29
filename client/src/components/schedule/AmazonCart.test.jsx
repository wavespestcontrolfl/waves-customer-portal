// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import AmazonCart, { amazonLines } from './AmazonCart';

const cart = (state, rest = {}) => ({ id: 'c1', state, why: null, testMode: false, poNumber: 'WAVES-1', version: 'v1', totalCents: 2500, maxCents: 2750, shippingCents: null, taxCents: null, lines: [{ itemId: 'B000EXMPL1', name: 'Gloves', quantity: 2, unitCents: 1250 }], ...rest });
const onDone = vi.fn();
const mount = (carts, on = true) => render(<AmazonCart data={{ amazon: { on, carts } }} onDone={onDone} />);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const names = () => screen.queryAllByRole('button').map((one) => one.textContent);
const sent = () => adminFetch.mock.calls.map(([path, init]) => [path.replace('/admin/inventory/amazon-carts/', ''), init.body && JSON.parse(init.body)]);

beforeEach(() => { onDone.mockReset(); adminFetch.mockReset().mockResolvedValue({}); });
afterEach(cleanup);

describe('Amazon in the cart', () => {
  it('shows nothing while switched off, and an order that was sent even then', () => {
    expect(mount([], false).container.textContent).toBe('');
    cleanup();
    mount([cart('check')], false);
    expect(names()).toEqual(['No', 'Yes']);
  });
  it('opens the page Amazon gave, in this tab', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    adminFetch.mockResolvedValue({ url: 'https://www.amazon.com/start' });
    mount([]);
    tap('Shop on Amazon');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://www.amazon.com/start'));
    vi.unstubAllGlobals();
  });
  it('buys at the total on the button', async () => {
    mount([cart('waiting')]);
    expect(screen.getByText('Amazon may charge up to $27.50')).toBeTruthy();
    tap('Buy for $25.00 + tax');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(sent()).toEqual([['c1/buy', { totalCents: 2500, maxCents: 2750 }]]);
  });
  it('never promises that a test costs nothing: Amazon decides that, so the most it may charge stays', () => {
    const { container } = mount([cart('waiting', { testMode: true })]);
    expect(screen.getByText('A test, as long as Amazon\u2019s own page says Test')).toBeTruthy();
    expect(screen.getByText('Amazon may charge up to $27.50')).toBeTruthy();
    expect(container.textContent).not.toMatch(/nothing is charged/i);
  });
  it('offers one thing at a time: no new shopping while a cart can be bought or an order must be checked', () => {
    mount([cart('waiting')]);
    expect(names()).toEqual(['Remove cart', 'Buy for $25.00 + tax']);
    cleanup();
    mount([cart('check')]);
    expect(names()).toEqual(['No', 'Yes']);
  });
  it('offers no Buy when it cannot be bought, and says why', () => {
    mount([cart('waiting', { why: 'Over the limit for this month' })]);
    expect(names()).toEqual(['Remove cart', 'Shop on Amazon']);
    expect(screen.getByText('Over the limit for this month')).toBeTruthy();
  });
  it.each(['ordering', 'sent', 'check', 'stopped'])('never offers Buy again for one that is %s', (state) => {
    mount([cart(state)]);
    expect(names().some((name) => name.startsWith('Buy'))).toBe(false);
  });
  it('says when a sent order was a test', () => {
    mount([cart('sent', { testMode: true })]);
    expect(screen.getByRole('region', { name: 'Amazon, Test sent' })).toBeTruthy();
    expect(screen.getByText('Test sent')).toBeTruthy();
    cleanup();
    mount([cart('sent')]);
    expect(screen.getByRole('region', { name: 'Amazon, Sent' })).toBeTruthy();
    expect(screen.queryByText('Test sent')).toBeNull();
  });
  it('asks once more before it says an order is not on Amazon', async () => {
    mount([cart('check')]);
    tap('No');
    const dialog = await screen.findByRole('dialog');
    expect(adminFetch).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Not on Amazon' }));
    await waitFor(() => expect(sent()).toEqual([['c1/answer', { answer: 'not_there', version: 'v1' }]]));
  });
  it('takes a sent order off when Amazon refused it by email, after one more question', async () => {
    mount([cart('sent')]);
    expect(screen.getByText('Order WAVES-1. Amazon confirms by email')).toBeTruthy();
    tap('Did Amazon refuse it?');
    expect((await screen.findByRole('dialog')).textContent).toContain('order WAVES-1');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Amazon refused it' }));
    await waitFor(() => expect(sent()).toEqual([['c1/answer', { answer: 'refused', version: 'v1' }]]));
  });
  it('keeps what went wrong on the screen', async () => {
    adminFetch.mockRejectedValue(new Error('This cart was already sent or removed.'));
    mount([cart('waiting')]);
    tap('Buy for $25.00 + tax');
    expect(await screen.findByText('This cart was already sent or removed.')).toBeTruthy();
  });
  it('counts only what waits in the cart total', () => {
    expect(amazonLines({ amazon: { carts: [cart('waiting'), cart('sent')] } })).toEqual([{ costCents: 2500, plusShipping: true }]);
    expect(amazonLines(undefined)).toEqual([]);
  });
});
