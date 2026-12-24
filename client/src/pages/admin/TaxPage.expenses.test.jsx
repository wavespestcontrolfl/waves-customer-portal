// @vitest-environment jsdom
// Tax > Expenses: Records is the year's total, and "Show 50 more" reads the next page of the same year.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ExpensesTab } from './TaxPage.jsx';

const TOTAL = 120;
const row = (n) => ({ id: `e-${n}`, description: `Example expense ${n}`, amount: 1, expenseDate: '2026-12-01' });
let reads;
let failPage;

beforeEach(() => {
  reads = [];
  failPage = null;
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    const url = new URL(String(input), 'http://localhost');
    if (!url.pathname.endsWith('/tax/expenses')) return { ok: true, json: async () => ({ categories: [] }) };
    const page = Number(url.searchParams.get('page') || 1);
    reads.push({ year: url.searchParams.get('year'), page });
    if (page === failPage) return { ok: false, status: 503, json: async () => ({ error: 'HTTP 503' }) };
    const from = (page - 1) * 50;
    const expenses = Array.from({ length: Math.min(50, TOTAL - from) }, (_, i) => row(from + i));
    return { ok: true, json: async () => ({ total: TOTAL, expenses, summary: [] }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const mount = () => render(<MemoryRouter><ExpensesTab /></MemoryRouter>);

it('shows the total, pages to the end, and starts over when the year changes', async () => {
  mount();
  expect(await screen.findByText('50 of 120 shown')).toBeInTheDocument();
  expect(screen.getByText('120')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
  expect(await screen.findByText('100 of 120 shown')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show 20 more' }));
  expect(await screen.findByText('120 of 120 shown')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument();
  expect(reads.map((r) => r.page)).toEqual([1, 2, 3]);

  const year = screen.getByLabelText('Tax year');
  const earlier = String(Number(year.value) - 1);
  fireEvent.change(year, { target: { value: earlier } });
  await waitFor(() => expect(reads.at(-1)).toEqual({ year: earlier, page: 1 }));
  expect(await screen.findByText('50 of 120 shown')).toBeInTheDocument();
});

it('keeps the loaded rows and the button when the next page fails', async () => {
  failPage = 2;
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Show 50 more' }));
  expect(await screen.findByText(/Could not load more expenses/)).toBeInTheDocument();
  expect(screen.getByText('50 of 120 shown')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Show 50 more' })).toBeEnabled();
});

it('a new expense is dated today, even on a page left open overnight, and a picked day is kept', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T18:00:00Z') });
  try {
    mount();
    const toggle = () => screen.getByRole('button', { name: '+ Add expense' });
    await waitFor(toggle);
    vi.setSystemTime(new Date('2026-12-24T18:00:00Z'));
    fireEvent.click(toggle());
    expect(screen.getByLabelText('Date *')).toHaveValue('2026-12-24');
    fireEvent.change(screen.getByLabelText('Description *'), { target: { value: 'Sample hose' } });
    fireEvent.change(screen.getByLabelText('Amount *'), { target: { value: '12.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const sent = () => fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ expenseDate: '2026-12-24', amount: 12.5 });
    await waitFor(() => expect(toggle()).toBeEnabled());

    fireEvent.click(toggle());
    fireEvent.change(screen.getByLabelText('Date *'), { target: { value: '2025-12-30' } });
    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(screen.getByLabelText('Date *')).toHaveValue('2025-12-30');
  } finally {
    vi.useRealTimers();
  }
});
