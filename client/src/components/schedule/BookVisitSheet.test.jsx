// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('./useBestTimes', () => ({ useBestTimes: () => ({ availability: null }) }));
vi.mock('./useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [], shiftWarning: null }) }));
import BookVisitSheet from './BookVisitSheet';

const STOP = { id: 'v1', customerId: 'c1', customerName: 'Dana Sample', technicianId: 't1', serviceType: 'Quarterly Pest' };
const SERVICES = { groups: [{ items: [
  { id: 's1', name: 'Quarterly Pest', default_duration_minutes: 30 }, { id: 's2', name: 'Bee Removal', default_duration_minutes: 90 },
  { id: 's3', name: 'Old Plan', retiredForSale: true },
] }] };
let post;
beforeEach(() => {
  post = vi.fn().mockResolvedValue({ id: 'new' });
  adminFetch.mockReset().mockImplementation(async (path, options) => {
    if (options?.method === 'POST') return post(path, JSON.parse(options.body));
    if (path.endsWith('/services-dropdown')) return SERVICES;
    return { price: path.endsWith('s2') ? 250 : 0 };
  });
});
afterEach(cleanup);
const bookButton = () => screen.getByRole('button', { name: 'Book' });

it("starts on the stop's service and books what is on the screen", async () => {
  const onChanged = vi.fn();
  render(<BookVisitSheet service={STOP} onChanged={onChanged} onClose={() => {}} />);
  expect(bookButton()).toBeDisabled();
  expect(await screen.findByText('$0')).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'Old Plan' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Service'), { target: { value: 's2' } });
  expect(bookButton()).toBeDisabled();
  expect(await screen.findByText('$250')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2027-01-08' } });
  fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '10:00' } });
  fireEvent.change(screen.getByLabelText('Note for the visit'), { target: { value: 'Back fence' } });
  fireEvent.click(bookButton());
  expect(await screen.findByText('Booked Fri, Jan 8, 10 AM.')).toBeInTheDocument();
  expect(post).toHaveBeenCalledWith('/admin/schedule/v1/next-visit', { serviceId: 's2', date: '2027-01-08', start: '10:00', note: 'Back fence', price: 250 });
  expect(onChanged).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
});

it('keeps what was entered when it is refused, and reads the price again', async () => {
  post.mockRejectedValue(new Error('The price changed. Check it and book again.'));
  render(<BookVisitSheet service={STOP} onClose={() => {}} />);
  await screen.findByText('$0');
  const reads = () => adminFetch.mock.calls.filter(([path]) => path.includes('next-visit?')).length;
  const before = reads();
  fireEvent.click(bookButton());
  expect(await screen.findByText('The price changed. Check it and book again.')).toBeInTheDocument();
  await waitFor(() => expect(reads()).toBe(before + 1));
  expect(screen.getByLabelText('Service')).toHaveValue('s1');
});
