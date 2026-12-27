// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../utils/admin-fetch', async (original) => ({ ...(await original()), adminFetch: vi.fn() }));
import { adminFetch } from '../../utils/admin-fetch';
import AddressAskBox, { VisitAddressAsk } from './AddressAskBox';

const HOME = { line1: '418 Oak St', line2: '', city: 'Bradenton', zip: '34205' };
const HEARD = { ...HOME, line1: '412 Oak St' };
const differs = (over = {}) => ({
  kind: 'differs', heading: 'Two different addresses', message: 'On file: 418 Oak St.\nHeard on the Dec 23 call: 412 Oak St.', cardId: 'card-1', callId: 'call-1',
  selected: HOME, edit: 'file', actions: ['keep', 'change'], choices: { keep: '418 Oak St', change: '412 Oak St', address: HEARD, ready: true, homeId: null }, ...over,
});
const bodies = () => adminFetch.mock.calls.filter(([, o]) => o?.method === 'POST').map(([url, o]) => [url, JSON.parse(o.body)]);
const onChanged = vi.fn();
const show = (notice, props = {}) => { const onSettled = vi.fn(); onChanged.mockClear(); render(<AddressAskBox notice={notice} where={{ property_id: 'home-1' }} onChanged={onChanged} onSettled={onSettled} {...props} />); return onSettled; };
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

it('Keep is one tap and sends exactly what was shown', async () => {
  adminFetch.mockResolvedValue({ ok: true, closed: 1 });
  const onSettled = show(differs());
  expect(screen.getByRole('link', { name: 'Open the call' }).getAttribute('href')).toBe('/admin/communications#tab=calls&call=call-1');
  tap('Keep 418 Oak St');
  await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  expect(onChanged).not.toHaveBeenCalled();
  expect(bodies()).toEqual([['/admin/triage/card-1/address-pick', { choice: 'keep', seen: differs().message, property_id: 'home-1' }]]);
});

it('Change saves nothing until the confirm card, which names the visits that move', async () => {
  adminFetch.mockImplementation(async (url) => (url.endsWith('/address-change')
    ? { from: HOME, visits: [{ id: 'v1', date: '2026-12-28', service: 'Pest Control' }] } : { ok: true, moved: [], left: [] }));
  const onSettled = show(differs());
  tap('Change to 412 Oak St');
  await screen.findByText('Mon, Dec 28 · Pest Control');
  expect(bodies()).toEqual([]);
  tap('Save address');
  await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  expect(onChanged).toHaveBeenCalledWith(HEARD);
  expect(bodies()[0][1]).toMatchObject({ choice: 'change', address: HEARD, from: HOME });
});

it('says the street is unconfirmed, and lists visits that could not move', async () => {
  adminFetch.mockImplementation(async (url) => (url.endsWith('/address-change') ? { from: HOME, visits: [] }
    : { ok: true, moved: [], left: [{ id: 'v1', date: '2026-12-28', service: 'Lawn Care' }] }));
  const onSettled = show(differs({ choices: { ...differs().choices, ready: false } }));
  tap('Change to 412 Oak St');
  expect(screen.getByText(/Google could not confirm 412 Oak St/)).toBeTruthy();
  await screen.findByText('No booked visits to move.');
  expect(screen.queryByRole('button', { name: 'Save address' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Street'), { target: { value: '412 Oak Street' } });
  expect(screen.getByRole('button', { name: 'Save address' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Street'), { target: { value: '412 Oak St' } });
  tap('Save anyway');
  await screen.findByText('Mon, Dec 28 · Lawn Care');
  expect(onSettled).not.toHaveBeenCalled();
  tap('Done');
  expect(onSettled).toHaveBeenCalledTimes(1);
});

it('an address that is only on the estimate changes there, with no save to the customer', async () => {
  const onSettled = show(differs({ edit: 'estimate' }), { where: { service_address: '418 Oak St' } });
  tap('Change to 412 Oak St');
  tap('Save address');
  await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  expect(onChanged).toHaveBeenCalledWith(HEARD);
  expect(adminFetch).not.toHaveBeenCalled();
});

it('a card opened the instant the box appears stays open', () => {
  // The box is on screen before React runs its effects: a reset in an effect closed the card again.
  const tapAtOnce = (box) => [...(box?.querySelectorAll('button') || [])].find((b) => b.textContent === 'Change to 412 Oak St')?.click();
  render(<AddressAskBox notice={differs({ edit: 'estimate' })} where={{}} onSettled={vi.fn()} boxRef={tapAtOnce} />);
  expect(screen.getByRole('button', { name: 'Save address' })).toBeTruthy();
});

it('another question starts fresh, without the card of the one before', () => {
  const box = (cardId) => <AddressAskBox notice={differs({ edit: 'estimate', cardId })} where={{}} onSettled={vi.fn()} />;
  const { rerender } = render(box('card-1'));
  tap('Change to 412 Oak St');
  rerender(box('card-1'));
  expect(screen.getByRole('button', { name: 'Save address' })).toBeTruthy();
  rerender(box('card-2'));
  expect(screen.queryByRole('button', { name: 'Save address' })).toBeNull();
});

it('No unit is one tap: no card, no typing', async () => {
  adminFetch.mockResolvedValue({ ok: true });
  const onSettled = show(differs({ kind: 'unit', choices: undefined, actions: ['unit', 'no_unit'] }));
  tap('No unit');
  await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  const [path, { body }] = adminFetch.mock.calls[0];
  expect(path).toMatch(/\/address-pick$/);
  expect(JSON.parse(body)).toMatchObject({ choice: 'no_unit' });
  expect(onChanged).not.toHaveBeenCalled();
});

it('a unit is typed in place; a saved home is picked, not edited; a refusal is shown', async () => {
  adminFetch.mockRejectedValue(new Error('This address check changed since you opened it.'));
  show(differs({ kind: 'unit', choices: undefined, actions: ['unit'] }));
  expect(screen.getByRole('button', { name: 'Add the unit' }).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Unit number'), { target: { value: '4B' } });
  tap('Add the unit');
  expect(screen.getByLabelText('Unit (if any)').value).toBe('4B');
  cleanup();

  const onUseHome = vi.fn();
  const other = differs({ actions: ['keep', 'use_home'], choices: { ...differs().choices, homeId: 'home-2' } });
  show(other, { homes: [{ id: 'home-2' }], onUseHome });
  tap('Change to 412 Oak St');
  expect(onUseHome).toHaveBeenCalledWith('home-2');
  tap('Keep 418 Oak St');
  await screen.findByText('This address check changed since you opened it.');
  cleanup();
  show(other);
  expect(screen.queryByRole('button', { name: 'Change to 412 Oak St' })).toBeNull();
});

it('Confirm sends the cards and address the box showed; a changed check offers the latest', async () => {
  const confirm = { address: '418 Oak St, Bradenton, 34205', cards: [{ id: 'card-1', updated_at: 'then' }] };
  adminFetch.mockRejectedValue(Object.assign(new Error('This changed since you opened it.'), { status: 409 }));
  const onSettled = show(differs({ kind: 'unconfirmed', actions: ['change'], choices: undefined, confirm }), { customerId: 'c1' });
  tap('Confirm');
  await screen.findByText('This changed since you opened it.');
  expect(bodies()).toEqual([['/admin/triage/confirm-address', { customer_id: 'c1', property_id: 'home-1', ...confirm }]]);
  tap('Show the latest');
  expect(onSettled).toHaveBeenCalledTimes(1);
});

it('a booked visit shows a real mismatch only, and only while it is ahead', async () => {
  adminFetch.mockResolvedValue({ address_notice: differs({ kind: 'unconfirmed', actions: ['change'], choices: undefined }) });
  const { rerender } = render(<VisitAddressAsk visitId="v1" customerId="c1" status="confirmed" />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
  expect(adminFetch.mock.calls[0][0]).toContain('service_id=v1');
  expect(screen.queryByTestId('address-ask-box')).toBeNull();
  adminFetch.mockResolvedValue({ address_notice: differs() });
  rerender(<VisitAddressAsk visitId="v2" customerId="c1" status="confirmed" />);
  await screen.findByText('Two different addresses');
  rerender(<VisitAddressAsk visitId="v3" customerId="c1" status="completed" />);
  expect(screen.queryByTestId('address-ask-box')).toBeNull();
  expect(adminFetch).toHaveBeenCalledTimes(2);
});

it('names a stop already under way, and tells the visit screen its address changed', async () => {
  const underWay = [{ id: 'v1', date: '2026-12-24', service: 'Lawn Care' }];
  const changed = vi.fn();
  adminFetch.mockImplementation(async (url) => {
    if (url.endsWith('/address-change')) return { from: HOME, visits: [], under_way: underWay };
    return url.endsWith('/address-pick') ? { ok: true, moved: [], left: underWay } : { address_notice: differs() };
  });
  render(<VisitAddressAsk visitId="v1" customerId="c1" status="on_site" onChanged={changed} />);
  await screen.findByText('Two different addresses');
  tap('Change to 412 Oak St');
  await screen.findByText('Already under way, so this does not move it. Call the technician:');
  tap('Save address');
  await screen.findByText('These visits did not move. Open each one and check its address:');
  expect(changed).not.toHaveBeenCalled();
  tap('Done');
  expect(changed).toHaveBeenCalledTimes(1);
});

it('a booked visit heard at another saved home: picked where the homes are listed, said plainly where they are not', async () => {
  const other = differs({ actions: ['keep', 'use_home'], choices: { ...differs().choices, change: '9 Pine Ct', homeId: 'home-2' } });
  adminFetch.mockResolvedValue({ address_notice: other });
  const { unmount } = render(<VisitAddressAsk visitId="v1" customerId="c1" status="confirmed" />);
  await screen.findByText('That is another saved home. To use it, edit the visit and pick it under Service address.');
  expect(screen.queryByRole('button', { name: 'Change to 9 Pine Ct' })).toBeNull();
  unmount();
  const pick = vi.fn();
  render(<VisitAddressAsk visitId="v1" customerId="c1" status="confirmed" homes={[{ id: 'home-2' }]} onUseHome={pick} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Change to 9 Pine Ct' }));
  expect(pick).toHaveBeenCalledWith('home-2');
  expect(bodies()).toEqual([]);
});
