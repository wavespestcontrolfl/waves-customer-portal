// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StopReadiness from './StopReadiness';

const A = '33333333-3333-4333-8333-333333333333';
const B = '44444444-4444-4444-8444-444444444444';
const low = { kind: 'stock', status: 'low', label: 'Low stock: Sample A, Sample B' };
const wind = { kind: 'weather', status: 'hold', label: 'Wind hold' };
const stock = [
  { productId: A, name: 'Sample A', share: 0, detail: 'Out of stock', onList: null },
  { productId: B, name: 'Sample B', share: 0.25, detail: 'Low stock, 12 oz left', onList: null },
];
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const catalog = (rest = {}) => ({ products: [{ id: B, name: 'Sample B', inventoryOnHand: 12, inventoryUnit: 'oz', low: true, orderSize: { key: 'pack:78:fl_oz', label: '78 fl oz' }, onList: null, ...rest }] });
const posts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
let product;

beforeEach(() => {
  product = catalog();
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => reply(init?.method === 'POST' ? { success: true, existing: false } : product)));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('the products on a stop card', () => {
  it('gives each product its own slide, bar and Order button, and leaves the strip to the other checks', () => {
    const open = vi.fn();
    render(<StopReadiness readiness={{ issues: [low, wind], stock }} onOpen={open} />);
    const slides = within(screen.getByRole('list', { name: 'Products to order' })).getAllByRole('listitem');
    expect(slides.map((slide) => slide.querySelectorAll('[data-segment="filled"]').length)).toEqual([0, 2]);
    expect(screen.getByRole('button', { name: 'Order Sample A' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Wind hold. Open Job Card' })).toBeVisible();
    expect(screen.queryByText(/Low stock: Sample A/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Sample B\. Low stock/ }));
    expect(open).toHaveBeenCalledOnce();
  });

  it('drops the strip when stock is all there is, and keeps it for a server that sends no list', () => {
    const { rerender } = render(<StopReadiness readiness={{ issues: [low], stock }} onOpen={() => {}} />);
    expect(screen.queryByText('View Job Card')).toBeNull();
    rerender(<StopReadiness readiness={{ issues: [low] }} onOpen={() => {}} />);
    expect(screen.getByRole('button', { name: `${low.label}. Open Job Card` })).toBeVisible();
  });

  it('orders the tapped product by count, then says it is on the list', async () => {
    render(<StopReadiness readiness={{ issues: [low], stock }} onOpen={() => {}} canAuthor />);
    fireEvent.click(screen.getByRole('button', { name: 'Order Sample B' }));
    fireEvent.click(await screen.findByRole('button', { name: 'One more' }));
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts()).toEqual([{ productId: B, count: 2, sizeKey: 'pack:78:fl_oz' }]);
    expect(screen.queryByRole('button', { name: 'Order Sample B' })).toBeNull();
    expect(screen.getByText('On the list')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Order Sample A' })).toBeVisible();
  });

  it('a technician asks the office, and Cancel sends nothing', async () => {
    render(<StopReadiness readiness={{ issues: [low], stock }} onOpen={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Order Sample B' }));
    expect(await screen.findByRole('button', { name: 'Ask' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts()).toEqual([]);
  });

  it('offers no Order for a product already asked for', async () => {
    render(<StopReadiness readiness={{ issues: [low], stock: [{ ...stock[1], onList: 'Bought' }] }} onOpen={() => {}} />);
    expect(screen.getByText('Bought')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Order Sample B' })).toBeNull();
  });

  it('keeps the slides and an open order while the checks are read again', async () => {
    const { rerender } = render(<StopReadiness readiness={{ issues: [low], stock }} onOpen={() => {}} canAuthor />);
    fireEvent.click(screen.getByRole('button', { name: 'Order Sample B' }));
    await screen.findByRole('button', { name: 'Add' });
    rerender(<StopReadiness readiness={{ pending: true, issues: [{ kind: 'readiness', status: 'unknown', label: 'Checking readiness…' }] }} onOpen={() => {}} canAuthor />);
    expect(screen.getByRole('button', { name: 'Add' })).toBeVisible();
    expect(screen.getByText('Sample A')).toBeInTheDocument();
    expect(screen.queryByText('Checking readiness…')).toBeNull();
  });
});
