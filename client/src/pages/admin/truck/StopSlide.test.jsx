// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

it('a store says when its stop would go, is added in one tap, and a refusal is said on its card', async () => {
  adminFetch.mockResolvedValueOnce({ date: '2099-01-05', time: '09:40', addedMin: 6 }).mockRejectedValueOnce(new Error('It does not fit in the next 7 days.')).mockResolvedValueOnce({ id: 'r' });
  const plan = show(store);
  expect(await screen.findByText('Mon, Jan 5, 9:40 AM, adds 6 min')).toBeTruthy();
  const add = screen.getByRole('button', { name: 'Add stop: Stop at SiteOne (Sarasota)' });
  fireEvent.click(add);
  expect((await screen.findByRole('alert')).textContent).toContain('does not fit');
  expect(plan.onChange).not.toHaveBeenCalled();
  fireEvent.click(add);
  await waitFor(() => expect(plan.onChange).toHaveBeenCalled());
  const body = { technicianId: 't1', date: '2099-01-02', stopKey: 'siteone:9' };
  expect([sent()[0], sent()[2]]).toEqual([['POST', '/tech/truck-day/stops/preview', body], ['POST', '/tech/truck-day/stops', body]]);
});

const card = (errand, technicianId, plan = {}) => <ul><StopSlide errand={errand} technicianId={technicianId} plan={{ date: '2099-01-04', gasPrices: true, onChange: vi.fn(), ...plan }} /></ul>;

it('two orders being made at one branch ask for its time once', async () => {
  adminFetch.mockResolvedValue({ date: '2099-01-04', time: '09:40', addedMin: 6 });
  const plan = { date: '2099-01-04', gasPrices: true, onChange: vi.fn(), read: {} };
  render(<ul>{['M900000001', 'M900000002'].map((number) => <StopSlide key={number} errand={{ ...store, key: number, store: { ...store.store, order: { number, products: [] } } }} technicianId="t1" plan={plan} />)}</ul>);
  expect(await screen.findAllByText('9:40 AM, adds 6 min')).toHaveLength(2);
  expect(sent()).toHaveLength(1);
});

it('a store\'s time is asked again when the day is read again, and goes once it no longer fits', async () => {
  adminFetch.mockResolvedValueOnce({ date: '2099-01-04', time: '09:40', addedMin: 6 }).mockResolvedValueOnce({ date: '2099-01-04', time: '13:00', addedMin: 2 }).mockRejectedValueOnce(new Error('No.'));
  const { rerender } = render(card(store, 't1', { read: {} }));
  expect(await screen.findByText('9:40 AM, adds 6 min')).toBeTruthy();
  rerender(card(store, 't1', { read: {} }));
  expect(await screen.findByText('1:00 PM, adds 2 min')).toBeTruthy();
  rerender(card(store, 't1', { read: {} }));
  await waitFor(() => expect(screen.queryByText(/adds 2 min/)).toBeNull());
});

it('an open card looks gas up again once the hour is up, and after a failure only on a tap', async () => {
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  adminFetch.mockResolvedValueOnce({ gallons: 20, stations: [station(1)] }).mockResolvedValueOnce({ gallons: 20, stations: [station(2)] }).mockRejectedValueOnce(new Error('Gas prices did not load.'));
  const { rerender } = render(card(gas, 'hourly', { read: {} }));
  const readAgain = async (minutes) => { clock.mockReturnValue(start + minutes * 60000); await act(async () => rerender(card(gas, 'hourly', { read: {} }))); };
  expect(await screen.findByText('Sample Gas 1')).toBeTruthy();
  await readAgain(30);
  expect(adminFetch).toHaveBeenCalledTimes(1);
  await readAgain(61);
  expect(screen.getByText('Sample Gas 2')).toBeTruthy();
  await readAgain(122);
  expect(screen.getByRole('alert').textContent).toContain('did not load');
  await readAgain(124);
  expect(adminFetch).toHaveBeenCalledTimes(3);
  clock.mockRestore();
});

it('a slow gas answer for the last truck never lands on the one now open', async () => {
  let late;
  adminFetch.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce({ gallons: 20, stations: [station(2)] });
  const { rerender } = render(card(gas, 'slow'));
  rerender(card(gas, 'next'));
  expect(await screen.findByText('Sample Gas 2')).toBeTruthy();
  await act(async () => late({ gallons: 3, stations: [station(1)] }));
  expect(screen.queryByText('Sample Gas 1')).toBeNull();
  expect(screen.getByText('About 20 gal, $58')).toBeTruthy();
});

const station = (n, over = {}) => ({ placeId: `p-${n}`, name: `Sample Gas ${n}`, price: 2.89, pricedAt: new Date().toISOString(), addedMin: 9, lat: 27.4, lng: -82.4, ...over });

it('the best station shows by itself with the gallons the tank needs, and one lookup serves the day', async () => {
  adminFetch.mockResolvedValueOnce({ gallons: 19, stations: [station(1), station(2, { price: null })] }).mockResolvedValueOnce({ id: 'r' });
  show(gas);
  expect(await screen.findByText('Sample Gas 1')).toBeTruthy();
  expect(screen.getByText('$2.89 (today), adds 9 min')).toBeTruthy();
  expect(screen.getByText('About 19 gal, $55')).toBeTruthy();
  expect(screen.getByText('Google Maps')).toBeTruthy();
  expect(screen.queryByText('Sample Gas 2')).toBeNull();
  cleanup();
  const plan = show(gas);
  fireEvent.click(await screen.findByRole('button', { name: 'More gas stations' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add Sample Gas 2' }));
  await waitFor(() => expect(plan.onChange).toHaveBeenCalled());
  expect(sent()).toEqual([
    ['POST', '/tech/truck-day/gas', { technicianId: 't1', date: '2099-01-02' }],
    ['POST', '/tech/truck-day/stops', { technicianId: 't1', date: '2099-01-02', stopKey: 'gas', station: { placeId: 'p-2', lat: 27.4, lng: -82.4 } }],
  ]);
});

it('a failed lookup says so and can be tried again; no station on the route says that', async () => {
  adminFetch.mockRejectedValueOnce(new Error('The gas level did not load. Try again.')).mockResolvedValueOnce({ gallons: 19, stations: [] });
  show(gas, { date: '2099-01-03' });
  expect((await screen.findByRole('alert')).textContent).toContain('did not load');
  fireEvent.click(screen.getByRole('button', { name: 'Find gas' }));
  expect(await screen.findByText('No station fits the route.')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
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
// The card asks first when its stop would go; these are about what comes after.
const noTime = () => adminFetch.mockRejectedValueOnce(new Error('No time.'));
const openOrder = () => { fireEvent.click(screen.getByRole('button', { name: NAME })); return within(screen.getByRole('dialog')); };

it('an order that is ready says until when, and a tap shows its number, what is in it and Picked up', async () => {
  adminFetch.mockResolvedValue({ number: 'M900000001' });
  noTime();
  const plan = show(ready([{ productId: 'p1', name: 'Product A', amountText: '1 × 1 gal' }, { productId: 'p1', name: 'Product A', amountText: '2 × 1 gal' }]));
  expect(screen.getByText('Pick up by Fri, Jan 9')).toBeTruthy();
  expect(screen.getByRole('button', { name: `Add stop: ${NAME}` })).toBeTruthy();
  const order = openOrder();
  expect(order.getByRole('heading', { name: 'SiteOne #M900000001' })).toBeTruthy();
  expect(order.getAllByRole('listitem').map((item) => [item.textContent, item.querySelector('img').getAttribute('src')])).toEqual([['Product A1 × 1 gal', '/photo-of-p1'], ['Product A2 × 1 gal', '/photo-of-p1']]);
  expect(adminFetch).toHaveBeenCalledTimes(1);
  fireEvent.click(order.getByRole('button', { name: 'Picked up' }));
  await waitFor(() => expect(plan.onPickedUp).toHaveBeenCalledTimes(1));
  expect(sent().slice(1)).toEqual([['POST', '/tech/truck-day/picked-up', { number: 'M900000001' }]]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('one with its number alone lists nothing, and a tap that was not saved says so there, once', async () => {
  noTime();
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
  noTime();
  adminFetch.mockRejectedValueOnce(new Error('The order is not there any more.'));
  show(ready());
  fireEvent.click(screen.getByRole('button', { name: `Add stop: ${NAME}` }));
  expect((await screen.findByRole('alert')).textContent).toContain('The order is not there any more.');
  expect(sent().slice(1)).toEqual([['POST', '/tech/truck-day/stops', { technicianId: 't1', date: '2099-01-02', stopKey: 'siteone:9', number: 'M900000001' }]]);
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

it('one the store is still making is a stop as before, and a tap shows its number and what is in it, with nothing to confirm', () => {
  noTime();
  show({ ...store, key: 'M900000001', store: { ...store.store, order: { number: 'M900000001', products: [{ productId: null, name: 'Synthetic Gasket', amountText: 'Quantity 1' }] } } });
  expect(screen.getByRole('button', { name: 'Add stop: Stop at SiteOne (Sarasota)' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Stop at SiteOne (Sarasota)' }));
  const order = within(screen.getByRole('dialog'));
  expect(order.getByRole('heading', { name: 'SiteOne #M900000001' })).toBeTruthy();
  expect(order.getByRole('listitem').textContent).toBe('Synthetic GasketQuantity 1');
  expect(order.queryByRole('button', { name: 'Picked up' })).toBeNull();
});
