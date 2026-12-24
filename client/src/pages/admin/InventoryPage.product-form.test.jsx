// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: products are added and edited from a phone. The stock unit was a free
// text box, so a typo made a product the server could not count, and the default unit had no fluid ounces.
// Two taps on Save sent the edit twice, and the second was refused as "stock changed".
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductsTab } from './InventoryPage';

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

let product;
let total;
let write;
beforeEach(() => {
  total = 1;
  product = { id: 'product-1', name: 'Synthetic product', inventoryOnHand: 10, inventoryUnit: 'fl_oz', lowStockThreshold: 2 };
  write = async () => response({ success: true });
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (opts.method) return write();
    if (String(url).includes('/admin/inventory?')) return response({ products: [product], total });
    if (String(url).endsWith('/vendors')) return response({ vendors: [] });
    if (String(url).endsWith('/label-pipeline')) return response({ enabled: false });
    throw new Error(`Unexpected request: ${url}`);
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const sent = (method) => fetch.mock.calls.filter(([, opts]) => opts?.method === method).map(([, opts]) => JSON.parse(opts.body));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

async function openList(props = {}) {
  const showToast = vi.fn();
  render(<ProductsTab canAuthor showToast={showToast} setShowAddForm={vi.fn()} {...props} />);
  await screen.findByRole('button', { name: 'Edit' });
  return showToast;
}

describe('adding a product', () => {
  it('sends what was typed once, with a unit the server can count in', async () => {
    const setShowAddForm = vi.fn();
    await openList({ showAddForm: true, setShowAddForm });
    expect(within(screen.getByLabelText('Stock unit')).getAllByRole('option').map((o) => o.value))
      .toEqual(['', 'fl_oz', 'gal', 'qt', 'pt', 'ml', 'l', 'oz', 'lb', 'g', 'kg', 'each']);
    expect(within(screen.getByLabelText('Default unit')).getByRole('option', { name: 'fl oz' })).toHaveValue('fl_oz');
    // Untouched, the box says what is saved: the stock unit, not oz.
    expect(screen.getByLabelText('Default unit')).toHaveDisplayValue('Same as stock unit');
    type(/Product name/, 'Synthetic bait');
    type('On hand', '4');
    type('Stock unit', 'lb');
    type('Low at', '1');
    tap('Save');
    tap('Saving…');
    await waitFor(() => expect(setShowAddForm).toHaveBeenCalledWith(false));
    expect(sent('POST')).toHaveLength(1);
    expect(sent('POST')[0]).toMatchObject({ name: 'Synthetic bait', inventoryOnHand: '4', inventoryUnit: 'lb', lowStockThreshold: '1' });
  });

  it('a product without a name is not sent', async () => {
    const showToast = await openList({ showAddForm: true });
    tap('Save');
    expect(showToast).toHaveBeenCalledWith('Product name required');
    expect(sent('POST')).toHaveLength(0);
  });

  it('a refusal says why and keeps what was typed', async () => {
    write = async () => response({ error: 'A product with this name exists' }, 409);
    const setShowAddForm = vi.fn();
    const showToast = await openList({ showAddForm: true, setShowAddForm });
    type(/Product name/, 'Synthetic bait');
    tap('Save');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Failed: A product with this name exists'));
    expect(screen.getByLabelText(/Product name/)).toHaveValue('Synthetic bait');
    expect(setShowAddForm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});

describe('editing a product in the list', () => {
  it('two taps on Save send one change', async () => {
    let finish;
    write = () => new Promise((resolve) => { finish = () => resolve(response({ success: true })); });
    await openList();
    tap('Edit');
    type('On hand', '12');
    tap('Save');
    tap('Saving…');
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled());
    expect(sent('PUT')).toEqual([{ inventoryOnHand: '12', inventoryOnHandBefore: 10 }]);
  });

  it('an edit cannot take the name away', async () => {
    const showToast = await openList();
    tap('Edit');
    type(/Product name/, ' ');
    tap('Save');
    expect(showToast).toHaveBeenCalledWith('Product name required');
    expect(sent('PUT')).toHaveLength(0);
  });

  it('a unit saved with another spelling stays as it is until someone picks one', async () => {
    product.inventoryUnit = 'ounces';
    await openList();
    tap('Edit');
    expect(screen.getByLabelText('Stock unit')).toHaveDisplayValue('ounces');
    type('Low at', '3');
    tap('Save');
    await waitFor(() => expect(sent('PUT')).toEqual([{ lowStockThreshold: '3' }]));
  });
});

it('a long list turns pages with the shared pager', async () => {
  total = 120;
  await openList();
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  tap('Next page');
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => /[?&]page=2(&|$)/.test(String(url)))).toBe(true));
});
