// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import MissedStockTab from './InventoryMissedStock';

const reply = (data, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });
let answers;
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('/missed-stock') ? answers.shift() : reply({}))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const mount = () => render(<MemoryRouter><MissedStockTab /></MemoryRouter>);

const visit = (extra) => ({ recordId: 'r1', date: '2026-12-20', customer: 'Synthetic Customer', amount: 20, unit: 'lb', ...extra });

it('names the visit, the amount and why, and links to the product', async () => {
  answers = [reply({ days: 30, products: [
    { productId: 'p1', name: 'Synthetic Fertilizer', stockUnit: 'bags', visits: [visit({ reason: 'unit' })] },
    { productId: 'p2', name: 'Synthetic Gel', stockUnit: 'g', visits: [visit({ reason: 'no_amount', amount: null, unit: null })] },
  ] })];
  mount();
  expect(await screen.findByText('Logged in lb, stocked in bags')).toBeInTheDocument();
  expect(screen.getByText(/Dec 20 · Synthetic Customer · 20 lb/)).toBeInTheDocument();
  expect(screen.getByText('No amount entered')).toBeInTheDocument();
  // Both open the product itself: its Edit form holds the count and the stock unit.
  expect(screen.getByRole('link', { name: 'Count it or fix its unit' })).toHaveAttribute('href', '/admin/inventory?tab=products&productId=p1');
  expect(screen.getByRole('link', { name: 'Count it' })).toHaveAttribute('href', '/admin/inventory?tab=products&productId=p2');
});

it('says so when nothing was missed', async () => {
  answers = [reply({ days: 30, products: [] })];
  mount();
  expect(await screen.findByText('Every product logged in the last 30 days came off stock.')).toBeInTheDocument();
});

it('shows a failed read with a Retry, never as an empty list', async () => {
  answers = [reply({}, false), reply({ days: 30, products: [] })];
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /retry/i }));
  expect(await screen.findByText(/came off stock/)).toBeInTheDocument();
});
