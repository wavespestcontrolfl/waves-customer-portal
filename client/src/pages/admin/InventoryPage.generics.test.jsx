// @vitest-environment jsdom
// Owner 2027-01-01: a way to check the generics in Inventory against the brands they stand in for.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProductsTab } from './InventoryPage';

const reply = (data) => ({ ok: true, status: 200, json: async () => data });
const rows = [
  { id: 'a', name: 'Synthetic generic', genericFor: [{ brand: 'Sample Brand', on: true }, { brand: 'Dear Brand', on: false }] },
  { id: 'b', name: 'Synthetic spare', genericFor: [{ brand: 'Other Brand', on: false }] },
  { id: 'c', name: 'Sample Brand' },
];
const stats = { products: { total: 3, inStock: 0, lowStock: 0, missingDocuments: 0, generics: 2, priced: 3, needsPrice: 0 } };

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    if (!String(url).includes('/admin/inventory?')) return reply({ vendors: [] });
    const products = String(url).includes('&stock=generics') ? rows.slice(0, 2) : rows;
    return reply({ products: products.map((p) => ({ vendorPricing: [], ...p })), total: products.length });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

function List({ canAuthor }) {
  const [filter, setFilter] = useState('all');
  return <ProductsTab canAuthor={canAuthor} stats={stats} filter={filter} onFilterChange={setFilter} showToast={vi.fn()} setShowAddForm={vi.fn()} />;
}

it.each([['the office', true], ['a technician', false]])('%s can list only the generics, each with its brand', async (_who, canAuthor) => {
  render(<List canAuthor={canAuthor} />);
  expect(await screen.findByRole('button', { name: 'Sample Brand' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Generics 2' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Sample Brand' })).not.toBeInTheDocument());
  expect(screen.getByText('Generic for Sample Brand')).toBeInTheDocument();
  expect(screen.getByText('Generic for Other Brand, not in use')).toBeInTheDocument();
});
