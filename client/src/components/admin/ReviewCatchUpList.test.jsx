// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: (...args) => mockFetch(...args) }));
import ReviewCatchUpList from './ReviewCatchUpList';

let on; let customers;
const sends = () => mockFetch.mock.calls.filter(([path]) => path.endsWith('/send'));
beforeEach(() => {
  on = true;
  customers = [
    { customerId: 'c1', visitId: 'v1', name: 'Morgan Price', city: 'Ellenton', service: 'Pest Control', visitedOn: '2026-12-18' },
    { customerId: 'c2', visitId: 'v2', name: 'Riley Stone', city: 'Palmetto', service: 'Lawn Care', visitedOn: '2026-12-09' },
  ];
  mockFetch.mockReset().mockImplementation(async (path) => {
    if (path === '/admin/reviews/catch-up') return { days: 180, customers };
    if (path.endsWith('/setup')) return { enabled: on };
    if (path.endsWith('/send')) { customers = customers.slice(1); return { sent: true }; }
    return { name: 'Morgan P.', lastFour: '0142', greeting: 'Hi Morgan,', middle: 'Thanks for having us out.', closing: 'Mind dropping a quick review?', lastAskedAt: null, cannotSend: null };
  });
});
afterEach(cleanup);

it('one tap opens one text, nothing goes until Send, and a sent customer leaves the list', async () => {
  render(<ReviewCatchUpList />);
  fireEvent.click(await screen.findByRole('button', { name: 'Text Morgan Price' }));
  const send = await screen.findByRole('button', { name: 'Send' });
  expect(sends()).toHaveLength(0);
  fireEvent.click(send);
  fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.queryByText('Morgan Price')).not.toBeInTheDocument());
  expect(JSON.parse(sends()[0][1].body)).toMatchObject({ visitId: 'v1' });
  expect(screen.getByText('Riley Stone')).toBeInTheDocument();
});

it('there is no way to pick several, and no sentence explains the list', async () => {
  render(<ReviewCatchUpList />);
  expect(await screen.findByText(/Never asked for a review: \d/)).toBeInTheDocument();
  expect(document.querySelector('p')).toBeNull();
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /all/i })).not.toBeInTheDocument();
});

it('switch off: the list shows, with no way to text', async () => {
  on = false;
  render(<ReviewCatchUpList />);
  expect(await screen.findByText('Morgan Price')).toBeInTheDocument();
  expect(screen.getByText('Texting from this list is switched off.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Text / })).not.toBeInTheDocument();
});
