// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import StopSlide from './StopSlide';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const gas = { key: 'gas', stopKey: 'gas', gas: 18, added: null, takenBy: null };
const store = { key: 'siteone:9', stopKey: 'siteone:9', store: { name: 'SiteOne', branch: 'Sarasota' }, added: null, takenBy: null };
const show = (errand, more = {}) => {
  const plan = { date: '2099-01-02', gasPrices: true, onChange: vi.fn(async () => {}), ...more };
  render(<ul><StopSlide errand={errand} technicianId="t1" plan={plan} /></ul>);
  return plan;
};
const sent = () => adminFetch.mock.calls.map(([path, { method, body }]) => [method, path, JSON.parse(body)]);

it('a store is added in one tap, and a refusal is said on its card', async () => {
  adminFetch.mockRejectedValueOnce(new Error('It does not fit without making a visit late.')).mockResolvedValueOnce({ id: 'r' });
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
  const plan = show({ ...gas, added: { id: 'r1', time: '13:05', destination: '27.4,-82.4', placeId: 'p-1' } });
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
