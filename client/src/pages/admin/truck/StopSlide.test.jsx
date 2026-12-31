// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import StopSlide from './StopSlide';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../../../lib/productPhotos', () => ({ useProductPhoto: (id) => `/photo-of-${id}` }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const gas = { key: 'gas', stopKey: 'gas', gas: 18, added: null, takenBy: null };
const store = { key: 'siteone:9', stopKey: 'siteone:9', store: { name: 'SiteOne', branch: 'Sarasota' }, added: null, takenBy: null };
const show = (errand, more = {}) => {
  const plan = { date: '2099-01-02', gasPrices: true, onChange: vi.fn(async () => {}), onPickedUp: vi.fn(async () => {}), ...more };
  render(<ul><StopSlide errand={errand} technicianId="t1" plan={plan} /></ul>);
  return plan;
};
const sent = () => adminFetch.mock.calls.map(([path, { method, body }]) => [method, path, JSON.parse(body)]);

it('a store is added in one tap, and a refusal is said on its card', async () => {
  adminFetch.mockRejectedValueOnce(new Error('It does not fit in the next 7 days.')).mockResolvedValueOnce({ id: 'r' });
  const plan = show(store);
  const add = screen.getByRole('button', { name: 'Add stop: Stop at SiteOne (Sarasota)' });
  fireEvent.click(add);
  expect((await screen.findByRole('alert')).textContent).toContain('does not fit');
  expect(plan.onChange).not.toHaveBeenCalled();
  fireEvent.click(add);
  await waitFor(() => expect(plan.onChange).toHaveBeenCalled());
  expect(sent()[1]).toEqual(['POST', '/tech/truck-day/stops', { technicianId: 't1', date: '2099-01-02', stopKey: 'siteone:9' }]);
});

it('gas is looked up only when asked for, and the picked station is what is sent', async () => {
  adminFetch.mockResolvedValueOnce({ stations: [{ placeId: 'p-1', name: 'Sample Gas', price: 2.89, pricedAt: new Date().toISOString(), addedMin: 9, lat: 27.4, lng: -82.4 }] }).mockResolvedValueOnce({ id: 'r' });
  const plan = show(gas);
  expect(adminFetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Find gas' }));
  expect(await screen.findByText('$2.89 (today), adds 9 min')).toBeTruthy();
  expect(screen.getByText('Google Maps')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Add Sample Gas' }));
  await waitFor(() => expect(plan.onChange).toHaveBeenCalled());
  expect(sent()[1][2]).toEqual({ technicianId: 't1', date: '2099-01-02', stopKey: 'gas', station: { placeId: 'p-1', lat: 27.4, lng: -82.4 } });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('an added stop says when, with Directions and Remove; with gas prices off or the store taken there is nothing to tap', async () => {
  adminFetch.mockResolvedValue({});
  const plan = show({ ...gas, added: { id: 'r1', date: '2099-01-02', time: '13:05', destination: '27.4,-82.4', placeId: 'p-1' } });
  expect(screen.getByText('1:05 PM')).toBeTruthy();
  expect(screen.getByRole('link', { name: /Directions/ }).getAttribute('href')).toContain('destination=27.4%2C-82.4&destination_place_id=p-1');
  fireEvent.click(screen.getByRole('button', { name: /Remove/ }));
  await waitFor(() => expect(plan.onChange).toHaveBeenCalled());
  expect(sent()[0]).toEqual(['PATCH', '/admin/schedule/reminders/r1', { status: 'dismissed' }]);
  cleanup();
  show(gas, { gasPrices: false });
  expect(screen.queryByRole('button')).toBeNull();
  cleanup();
  show({ ...store, takenBy: 'Alex' });
  expect(screen.getByText('Alex has it')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('a stop on a later day says which', () => {
  show({ ...store, added: { id: 'r1', date: '2098-12-31', time: '07:45', destination: null, placeId: null } }, { date: '2098-12-30' });
  expect(screen.getByText('Wed, Dec 31, 7:45 AM')).toBeTruthy();
});

const ready = (products = []) => ({ ...store, key: 'M900000001', store: { ...store.store, ready: { number: 'M900000001', by: '2099-01-09', products } } });
const NAME = 'SiteOne order ready (Sarasota)';
const openOrder = () => { fireEvent.click(screen.getByRole('button', { name: NAME })); return within(screen.getByRole('dialog')); };

it('an order that is ready says until when, and a tap shows its number, what is in it and Picked up', async () => {
  adminFetch.mockResolvedValue({ number: 'M900000001' });
  const plan = show(ready([{ productId: 'p1', name: 'Product A', amountText: '1 × 1 gal' }, { productId: 'p1', name: 'Product A', amountText: '2 × 1 gal' }]));
  expect(screen.getByText('Pick up by Fri, Jan 9')).toBeTruthy();
  expect(screen.getByRole('button', { name: `Add stop: ${NAME}` })).toBeTruthy();
  const order = openOrder();
  expect(order.getByRole('heading', { name: 'SiteOne #M900000001' })).toBeTruthy();
  expect(order.getAllByRole('listitem').map((item) => [item.textContent, item.querySelector('img').getAttribute('src')])).toEqual([['Product A1 × 1 gal', '/photo-of-p1'], ['Product A2 × 1 gal', '/photo-of-p1']]);
  expect(adminFetch).not.toHaveBeenCalled();
  fireEvent.click(order.getByRole('button', { name: 'Picked up' }));
  await waitFor(() => expect(plan.onPickedUp).toHaveBeenCalledTimes(1));
  expect(sent()).toEqual([['POST', '/tech/truck-day/picked-up', { number: 'M900000001' }]]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('one with its number alone lists nothing, and a tap that was not saved says so there, once', async () => {
  adminFetch.mockRejectedValueOnce(new Error('No connection.'));
  const plan = show(ready());
  const order = openOrder();
  expect(order.queryByRole('listitem')).toBeNull();
  fireEvent.click(order.getByRole('button', { name: 'Picked up' }));
  expect((await order.findByRole('alert')).textContent).toBe('No connection.');
  expect(screen.getAllByText('No connection.')).toHaveLength(1);
  expect(plan.onPickedUp).not.toHaveBeenCalled();
});

it('Add stop on it names the order, so one collected meanwhile is refused', async () => {
  adminFetch.mockRejectedValueOnce(new Error('The order is not there any more.'));
  show(ready());
  fireEvent.click(screen.getByRole('button', { name: `Add stop: ${NAME}` }));
  expect((await screen.findByRole('alert')).textContent).toContain('The order is not there any more.');
  expect(sent()).toEqual([['POST', '/tech/truck-day/stops', { technicianId: 't1', date: '2099-01-02', stopKey: 'siteone:9', number: 'M900000001' }]]);
});

it('it opens as well once it is on a route, mine or someone else\'s', () => {
  show({ ...ready(), added: { id: 'r1', date: '2099-01-02', time: '10:15', destination: null, placeId: null } });
  expect(screen.getByText('10:15 AM')).toBeTruthy();
  expect(screen.queryByText(/Pick up by/)).toBeNull();
  expect(openOrder().getByRole('button', { name: 'Picked up' })).toBeTruthy();
  cleanup();
  show({ ...ready(), takenBy: 'Alex' });
  expect(screen.getByText('Alex has it')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Add stop/ })).toBeNull();
  expect(openOrder().getByRole('button', { name: 'Picked up' })).toBeTruthy();
});
