// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AddressAskContent from './AddressAskContent.jsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const cards = [{ id: 'card-1', updated_at: '2026-12-24T12:00:00.000Z' }];
const reply = (body, ok = true) => vi.fn(async () => ({ ok, json: async () => body }));
const show = (fetcher, props) => {
  vi.stubGlobal('fetch', fetcher);
  const onAnswer = vi.fn();
  render(<AddressAskContent notice={{ heading: 'Google could not find this address', message: '418 Oak St.', confirm: { address: '418 Oak St', cards } }} customerId="cust-1" propertyId="home-1" onAnswer={onAnswer} {...props} />);
  return onAnswer;
};

it('sends the address and the cards that were on screen, and hands back the new answer', async () => {
  const fetcher = reply({ ok: true, address_notice: null });
  const onAnswer = show(fetcher);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(null));
  expect(fetcher.mock.calls[0][0]).toMatch(/\/admin\/triage\/confirm-address$/);
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ customer_id: 'cust-1', property_id: 'home-1', address: '418 Oak St', cards });
});

it('shows no button when a yes would not settle it', () => {
  show(reply({}), { notice: { kind: 'differs', confirm: null } });
  expect(screen.queryByRole('button')).toBeNull();
});

it('only the estimate, which looks the property up, warns about the whole building', () => {
  const unit = { kind: 'unit', heading: 'Unit number missing', message: 'No unit.', confirm: null };
  show(reply({}), { notice: unit });
  expect(screen.queryByText(/whole building/)).toBeNull();
  cleanup();
  show(reply({}), { notice: unit, serviceAddress: '' });
  expect(screen.getByText(/whole building/)).toBeTruthy();
});

it('a refused confirm shows the changed answer; a failed one keeps the box and says so', async () => {
  const changed = { kind: 'differs' };
  const refused = show(reply({ error: 'This changed.', address_notice: changed }, false));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(refused).toHaveBeenCalledWith(changed));
  cleanup();
  const failed = show(vi.fn(async () => { throw new Error('offline'); }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Try again');
  expect(failed).not.toHaveBeenCalled();
});
