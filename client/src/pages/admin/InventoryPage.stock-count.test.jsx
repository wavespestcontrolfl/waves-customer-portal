// @vitest-environment jsdom
// Admin audit 12-19 (owner "ok go"): a physical count had no field of its own, so
// the person holding the product worked out the difference by hand.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ProductsTab } from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

let product;
beforeEach(() => {
  product = { id: 'product-1', name: 'Synthetic product', inventoryOnHand: 10, inventoryUnit: 'oz', vendorPricing: [] };
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith('/adjust')) return response({ success: true });
    if (path.endsWith('/inventory/product-1')) return response({ success: true });
    if (path.endsWith('/movements')) return response({ movements: [] });
    if (path.includes('/inventory?')) return response({ products: [product], total: 1 });
    if (path.endsWith('/vendors')) return response({ vendors: [] });
    if (path.endsWith('/label-pipeline')) return response({ enabled: false });
    throw new Error(`Unexpected request: ${path}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const bodies = (suffix) => fetch.mock.calls.filter(([url, opts]) => String(url).endsWith(suffix) && opts?.method).map(([, opts]) => JSON.parse(opts.body));

async function openProduct() {
  const showToast = vi.fn();
  render(<MemoryRouter><IntelligenceBarPageDataProvider>
    <ProductsTab initialProductId="product-1" canAuthor showToast={showToast} />
  </IntelligenceBarPageDataProvider></MemoryRouter>);
  await screen.findByRole('button', { name: 'Apply Adjustment' });
  return showToast;
}
const chooseCount = () => fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'count' } });

describe('a physical count', () => {
  it.each([['7', 7], ['0', 0], ['2.5', 2.5]])('saves %s as the total on hand, never as a difference', async (typed, total) => {
    const showToast = await openProduct();
    chooseCount();
    fireEvent.change(screen.getByLabelText(/^Counted total/), { target: { value: typed } });
    expect(screen.getByText(/On hand 10 →/)).toHaveTextContent(`On hand 10 → ${total} oz`);
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Count saved'));
    const [sent] = bodies('/adjust');
    expect(sent).toMatchObject({ movementType: 'correction', setTotal: total, unit: 'oz' });
    expect(sent).not.toHaveProperty('quantity');
  });

  // Owner 2026-12-24 "switch into blocks": counted in blocks, saved in the pounds the stock is kept in.
  it('counts bait in blocks and saves pounds', async () => {
    product = { ...product, inventoryOnHand: 4.25, inventoryUnit: 'lb', unitWeightOz: 1, rateUnit: 'oz', lowStockThreshold: 1 };
    const showToast = await openProduct();
    expect(screen.getAllByText('68 blocks').length).toBeGreaterThan(0);
    expect(screen.getByText('16 blocks')).toBeInTheDocument();
    chooseCount();
    fireEvent.change(screen.getByLabelText('Counted total (blocks)'), { target: { value: '60' } });
    expect(screen.getByText(/On hand 68 →/)).toHaveTextContent(/^On hand 68 → 60 blocks$/);
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Count saved'));
    expect(bodies('/adjust')[0]).toMatchObject({ movementType: 'correction', setTotal: 3.75, unit: 'lb' });
  });

  it('edits bait stock in blocks, from the pounds the server holds', async () => {
    product = { ...product, inventoryOnHand: 4.25, inventoryUnit: 'lb', unitWeightOz: 1, lowStockThreshold: 1 };
    await openProduct();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    expect(screen.getByLabelText('On hand (blocks)')).toHaveValue(68);
    fireEvent.change(screen.getByLabelText('On hand (blocks)'), { target: { value: '64' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies('/inventory/product-1')).toEqual([{ inventoryOnHand: 4, inventoryOnHandBefore: 4.25, expectedInventoryUnit: 'lb' }]));
  });

  it('refuses a count below zero before anything is sent', async () => {
    const showToast = await openProduct();
    chooseCount();
    fireEvent.change(screen.getByLabelText(/^Counted total/), { target: { value: '-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    expect(showToast).toHaveBeenCalledWith('A count must be zero or more');
    expect(bodies('/adjust')).toEqual([]);
  });

  it.each([['restock', '5', 15], ['correction', '-4', 6], ['damaged_lost', '3', 7]])('a %s of %s still sends the difference, and shows what it leaves', async (type, typed, left) => {
    await openProduct();
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: type } });
    fireEvent.change(screen.getByLabelText(/^Amount/), { target: { value: typed } });
    expect(screen.getByText(/On hand 10 →/)).toHaveTextContent(`On hand 10 → ${left} oz`);
    fireEvent.click(screen.getByRole('button', { name: 'Apply Adjustment' }));
    await waitFor(() => expect(bodies('/adjust')).toHaveLength(1));
    expect(bodies('/adjust')[0]).toMatchObject({ movementType: type, quantity: Number(typed) });
    expect(bodies('/adjust')[0]).not.toHaveProperty('setTotal');
  });

  it('a product with a stock unit is never asked for one; the server takes no other', async () => {
    await openProduct();
    expect(screen.getByLabelText('Amount (oz)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Unit')).not.toBeInTheDocument();
  });

  it('a unit reads the way people write it, and is sent the way the server spells it', async () => {
    product.inventoryUnit = 'fl_oz';
    await openProduct();
    fireEvent.change(screen.getByLabelText('Amount (fl oz)'), { target: { value: '5' } });
    expect(screen.getByText(/On hand 10 →/)).toHaveTextContent('On hand 10 → 15 fl oz');
    expect(screen.queryByText(/fl_oz/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Adjustment' }));
    await waitFor(() => expect(bodies('/adjust')).toHaveLength(1));
    expect(bodies('/adjust')[0].unit).toBe('fl_oz');
  });

  it('a product with no stock unit asks for one instead of assuming ounces', async () => {
    product.inventoryUnit = null;
    const showToast = await openProduct();
    chooseCount();
    fireEvent.change(screen.getByLabelText('Counted total'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    expect(showToast).toHaveBeenCalledWith('Amount and unit required');
    expect(bodies('/adjust')).toEqual([]);
    fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'each' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(bodies('/adjust')).toHaveLength(1));
    expect(bodies('/adjust')[0]).toMatchObject({ setTotal: 3, unit: 'each' });
  });

  it('an iPhone can type a minus sign for a correction', async () => {
    await openProduct();
    expect(screen.getByLabelText(/^Amount/)).toHaveAttribute('inputmode', 'decimal');
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'correction' } });
    expect(screen.getByLabelText(/^Amount/)).not.toHaveAttribute('inputmode');
  });
});

describe('a dry product rated in ounces', () => {
  beforeEach(() => { Object.assign(product, { name: 'Arena 50 WDG', inventoryOnHand: 3.5709, lowStockThreshold: 0.5, inventoryUnit: 'lb', rateUnit: 'oz' }); });

  it('reads in ounces, while a count is asked for, sent and saved in pounds', async () => {
    const showToast = await openProduct();
    expect(screen.getAllByText('57.1 oz').length).toBe(2);
    expect(screen.getByText('8 oz')).toBeInTheDocument();
    chooseCount();
    fireEvent.change(screen.getByLabelText('Counted total (lb)'), { target: { value: '2.5' } });
    expect(screen.getByText(/On hand 3.5709 →/)).toHaveTextContent('On hand 3.5709 → 2.5 lb (40 oz)');
    fireEvent.click(screen.getByRole('button', { name: 'Save count' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Count saved'));
    expect(bodies('/adjust')[0]).toMatchObject({ setTotal: 2.5, unit: 'lb' });
  });

  it('history converts each movement from the unit it was saved in', async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).endsWith('/movements') ? response({ movements: [
      { id: 'use', movementType: 'usage', quantity: 0.125, unit: 'lb', stockBefore: 3.6959, stockAfter: 3.5709 },
      { id: 'first-count', movementType: 'correction', quantity: 20, unit: 'oz', stockBefore: 0, stockAfter: 20 },
    ] }) : answer(url, opts));
    await openProduct();
    expect(await screen.findByText('-2 oz')).toBeInTheDocument();
    expect(screen.getByText('59.1 → 57.1')).toBeInTheDocument();
    expect(screen.getByText('+20 oz')).toBeInTheDocument();
    expect(screen.getByText('0 → 20')).toBeInTheDocument();
  });

  it('the edit form names the pounds its boxes hold', async () => {
    await openProduct();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('On hand (lb)')).toHaveValue(3.5709);
    expect(screen.getByLabelText('Low at (lb)')).toHaveValue(0.5);
  });
});
