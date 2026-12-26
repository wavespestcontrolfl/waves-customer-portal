// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
const useBestTimes = vi.hoisted(() => vi.fn(() => ({ availability: null })));
vi.mock('./useBestTimes', () => ({ useBestTimes }));
vi.mock('./useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [], shiftWarning: null }) }));
import BookVisitSheet from './BookVisitSheet';

const STOP = { id: 'v1', customerId: 'c1', customerName: 'Dana Sample', technicianId: 't1', serviceType: 'Quarterly Pest' };
const SERVICES = { groups: [{ items: [
  { id: 's1', name: 'Quarterly Pest', serviceKey: 'pest_quarterly', duration: 30 }, { id: 's2', name: 'Bee Removal', duration: 90 },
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

it.each([
  ['the home it will book at', { propertyId: 'p2', lat: 27.4, lng: -82.5 }, true],
  ["the customer's own address when there is one home", {}, true],
  ['nowhere when that home has no map point', { propertyId: 'p2', lat: null, lng: null }, false],
])('looks for open times from %s', async (_name, place, enabled) => {
  adminFetch.mockImplementation(async (path) => (path.endsWith('/services-dropdown') ? SERVICES : { price: 0, place }));
  render(<BookVisitSheet service={STOP} onClose={() => {}} />);
  expect(useBestTimes.mock.lastCall[0].enabled).toBe(false);
  await screen.findByText('$0');
  expect(useBestTimes.mock.lastCall[0]).toMatchObject({ customerId: 'c1', durationMinutes: 30, serviceTypes: ['Quarterly Pest'], serviceKeys: ['pest_quarterly'], ...place, enabled });
});

const open = async (answer) => {
  adminFetch.mockImplementation(async (path, options) => {
    if (options?.method === 'POST') return post(path, JSON.parse(options.body));
    return path.endsWith('/services-dropdown') ? SERVICES : { price: 90, place: {}, plans: true, ...answer(path) };
  });
  render(<BookVisitSheet service={STOP} onClose={() => {}} />);
  await screen.findByLabelText('Price per visit ($)');
};

it('books a plan at the price typed over the usual one', async () => {
  await open(() => ({}));
  fireEvent.change(screen.getByLabelText('How often'), { target: { value: 'quarterly' } });
  await waitFor(() => expect(screen.getByLabelText('Price per visit ($)')).toHaveValue('90'));
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/v1/next-visit?serviceId=s1&repeat=quarterly');
  fireEvent.change(screen.getByLabelText('Price per visit ($)'), { target: { value: '9x' } });
  expect(screen.getByText('Type a price, like 120 or 120.50.')).toBeInTheDocument();
  expect(bookButton()).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Price per visit ($)'), { target: { value: '75.50' } });
  fireEvent.click(bookButton());
  await waitFor(() => expect(post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ price: 90, repeat: 'quarterly', ownPrice: 75.5 })));
});

it('sends no price of their own when the usual one is left, and drops a typed one when the service changes', async () => {
  await open(() => ({}));
  fireEvent.change(screen.getByLabelText('Price per visit ($)'), { target: { value: '10' } });
  fireEvent.change(screen.getByLabelText('Service'), { target: { value: 's2' } });
  await waitFor(() => expect(screen.getByLabelText('Price per visit ($)')).toHaveValue('90'));
  fireEvent.click(bookButton());
  await waitFor(() => expect(post).toHaveBeenCalled());
  expect(Object.keys(post.mock.calls[0][1])).toEqual(['serviceId', 'date', 'start', 'note', 'price']);
});

it('has no price to type when the membership covers the plan', async () => {
  await open((path) => (path.includes('repeat=') ? { price: null, covered: true } : {}));
  fireEvent.change(screen.getByLabelText('How often'), { target: { value: 'monthly' } });
  expect(await screen.findByText('The monthly membership covers this plan.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Price per visit ($)')).toBeNull();
  expect(bookButton()).toBeEnabled();
});
