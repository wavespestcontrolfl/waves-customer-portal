// @vitest-environment jsdom
// Admin audit 12-19 (owner "ok go"): on a phone the history was an 820 px table in
// a 308 px slot, and a failed read looked like an empty history.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ProductsTab } from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const movement = (n, fields = {}) => ({ id: `move-${n}`, movementType: 'usage', quantity: 1, unit: 'oz', stockBefore: 10, stockAfter: 9, createdAt: '2026-12-18T15:00:00.000Z', ...fields });

let product;
let replies;
beforeEach(() => {
  product = { id: 'product-1', name: 'Synthetic product', inventoryOnHand: 10, inventoryUnit: 'oz', vendorPricing: [] };
  replies = { movements: () => response({ movements: [] }) };
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith('/adjust')) return response({ success: true });
    if (path.endsWith('/movements')) return replies.movements();
    if (path.includes('/inventory?')) return response({ products: [product], total: 1 });
    if (path.endsWith('/vendors')) return response({ vendors: [] });
    if (path.endsWith('/label-pipeline')) return response({ enabled: false });
    throw new Error(`Unexpected request: ${path}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

async function openProduct() {
  render(<MemoryRouter><IntelligenceBarPageDataProvider>
    <ProductsTab initialProductId="product-1" canAuthor showToast={vi.fn()} />
  </IntelligenceBarPageDataProvider></MemoryRouter>);
  await screen.findByRole('button', { name: 'Apply Adjustment' });
}

describe('movement history', () => {
  it('lists each change with its sign, its stock and its reason, newest ten first', async () => {
    replies.movements = () => response({ movements: [
      movement(0, { movementType: 'correction', quantity: 4, stockBefore: 10, stockAfter: 14, metadata: { reason: 'Shelf count' } }),
      movement(1, { movementType: 'damaged_lost', quantity: 2, stockBefore: 14, stockAfter: 12 }),
      ...Array.from({ length: 10 }, (_, i) => movement(i + 2)),
    ] });
    await openProduct();
    const list = await screen.findByRole('list');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(10);
    expect(rows[0]).toHaveTextContent('Correction');
    expect(rows[0]).toHaveTextContent('+4 oz');
    expect(rows[0]).toHaveTextContent('10 → 14 · Shelf count');
    expect(rows[1]).toHaveTextContent('Damaged/Lost');
    expect(rows[1]).toHaveTextContent('-2 oz');
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(12);
  });

  it('a use recorded after a later count keeps its amount, with no sign: the stock did not move', async () => {
    replies.movements = () => response({ movements: [movement(1, { quantity: 3, stockBefore: 9, stockAfter: 9, customerName: 'Synthetic Customer' })] });
    await openProduct();
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent(/Usage3 oz/);
    expect(row).toHaveTextContent('9 → 9 · Synthetic Customer');
  });

  it('bait counted in ounces before its stock moved to pounds reads the same blocks', async () => {
    product = { ...product, inventoryUnit: 'lb', unitWeightOz: 1 };
    replies.movements = () => response({ movements: [
      movement(1, { quantity: 0.5, unit: 'lb', stockBefore: 1, stockAfter: 0.5 }),
      movement(2, { quantity: 8, unit: 'oz', stockBefore: 24, stockAfter: 16 }),
    ] });
    await openProduct();
    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('-8 blocks');
    expect(rows[0]).toHaveTextContent('16 → 8');
    expect(rows[1]).toHaveTextContent('-8 blocks');
    expect(rows[1]).toHaveTextContent('24 → 16');
  });

  it('a failed read says so and offers Retry, never "no movements"', async () => {
    replies.movements = () => response({}, 503);
    await openProduct();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load movement history: The server had a problem. Try again.');
    expect(screen.queryByText('No inventory movements yet.')).not.toBeInTheDocument();
    replies.movements = () => response({ movements: [movement(1)] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('listitem')).toHaveTextContent('-1 oz');
  });
});
