// @vitest-environment jsdom
// Owner 2026-12-27: a Missing Documents list beside Low Stock, and Edit takes the label and safety sheet links.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProductsTab } from './InventoryPage';

const reply = (data) => ({ ok: true, status: 200, json: async () => data });
const rows = [
  { id: 'a', name: 'Synthetic meal', missingDocuments: ['No label', 'No safety sheet'], labelUrl: null, sdsUrl: null },
  { id: 'b', name: 'Synthetic gel', missingDocuments: [], labelUrl: 'https://maker.example/a.pdf', sdsUrl: 'https://maker.example/s.pdf' },
];
const stats = { products: { total: 2, inStock: 0, lowStock: 0, missingDocuments: 1, priced: 2, needsPrice: 0 } };

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (opts.method) return reply({ success: true });
    if (String(url).includes('/admin/inventory?')) {
      const products = String(url).includes('&stock=missing_documents') ? rows.slice(0, 1) : rows;
      return reply({ products: products.map((p) => ({ vendorPricing: [], ...p })), total: products.length });
    }
    return reply({ vendors: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

function List({ canAuthor }) {
  const [filter, setFilter] = useState('all');
  return <ProductsTab canAuthor={canAuthor} stats={stats} filter={filter} onFilterChange={setFilter} showToast={vi.fn()} setShowAddForm={vi.fn()} />;
}

it.each([['the office', true], ['a technician', false]])('%s sees what each product is missing and can list only those', async (_who, canAuthor) => {
  render(<List canAuthor={canAuthor} />);
  expect(await screen.findByText('No label, No safety sheet')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Synthetic gel' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Missing Documents 1' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Synthetic gel' })).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Synthetic meal' })).toBeInTheDocument();
  expect(screen.queryAllByRole('button', { name: 'Edit' })).toHaveLength(canAuthor ? 1 : 0);
});

it('Edit saves a pasted link and sends nothing else', async () => {
  render(<List canAuthor />);
  const row = (await screen.findByRole('button', { name: 'Synthetic meal' })).closest('tr');
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
  expect(screen.getByLabelText('Safety sheet link')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Label link'), { target: { value: 'https://maker.example/meal.pdf' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const saved = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT').map(([url, opts]) => [String(url).split('/').pop(), JSON.parse(opts.body)]);
  await waitFor(() => expect(saved()).toEqual([['a', { labelUrl: 'https://maker.example/meal.pdf' }]]));
});
