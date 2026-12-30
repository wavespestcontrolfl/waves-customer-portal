// @vitest-environment jsdom
// Answering the address box at a customer's second home: the visit stays at that home, and the customer card
// keeps the main home's address.
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: false, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const json = (body) => ({ ok: true, status: 200, json: async () => body });
const CUSTOMER = { id: 'cust-1', firstName: 'Sample', lastName: 'Customer', address: '100 Synthetic Ln, Bradenton, FL 34201' };
const PROPERTIES = [
  { id: 'prop-home', is_primary: true, address_line1: '100 Synthetic Ln', city: 'Bradenton', state: 'FL', zip: '34201' },
  { id: 'prop-rental', is_primary: false, address_line1: '200 Synthetic Ln', city: 'Bradenton', state: 'FL', zip: '34201' },
];
const RENTAL = { line1: '200 Synthetic Ln', line2: '', city: 'Bradenton', zip: '34201' };
const notice = {
  kind: 'differs', heading: 'Two different addresses', message: 'On file: 200 Synthetic Ln.\nHeard on the Dec 23 call: 202 Synthetic Ln.', cardId: 'card-1', callId: 'call-1',
  selected: RENTAL, edit: 'file', actions: ['keep', 'change'], choices: { keep: '200 Synthetic Ln', change: '202 Synthetic Ln', address: { ...RENTAL, line1: '202 Synthetic Ln' }, ready: true, homeId: null },
};

async function openAtTheRental() {
  let settled = false;
  const fetcher = vi.fn((input, options = {}) => {
    const url = String(input);
    if (url.endsWith('/address-pick')) { settled = true; return Promise.resolve(json({ ok: true, closed: 1, moved: [], left: [] })); }
    if (url.endsWith('/address-change')) return Promise.resolve(json({ from: RENTAL, visits: [] }));
    if (url.includes('/admin/triage?')) return Promise.resolve(json({ items: [], address_notice: !settled && url.includes('property_id=prop-rental') ? notice : null }));
    if (url.includes('/properties?context=appointment_address')) return Promise.resolve(json({ properties: PROPERTIES }));
    if (url.endsWith('/admin/discounts')) return Promise.resolve(json([]));
    return Promise.resolve(json(options.method === 'POST' ? { results: [] } : { estimates: [], technicians: [], visits: [], items: [] }));
  });
  vi.stubGlobal('fetch', fetcher);
  render(<CreateAppointmentModal defaultCustomer={CUSTOMER} defaultDate="2026-12-30" defaultWindowStart="09:00" onClose={vi.fn()} onCreated={vi.fn()} />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Service address 200 Synthetic Ln' }));
  return () => fetcher.mock.calls.filter(([url]) => String(url).includes('/properties?context=appointment_address')).length;
}
const rental = () => screen.queryByRole('switch', { name: 'Service address 200 Synthetic Ln' });

it('Keep at a second home leaves the visit booked at that home', async () => {
  const reads = await openAtTheRental();
  fireEvent.click(await screen.findByRole('button', { name: 'Keep 200 Synthetic Ln' }));
  await waitFor(() => expect(reads()).toBe(2));
  await waitFor(() => expect(rental()).not.toBeNull());
  expect(rental().getAttribute('aria-checked')).toBe('true');
});

it("Change at a second home stays there and does not put its address on the customer card", async () => {
  const reads = await openAtTheRental();
  fireEvent.click(await screen.findByRole('button', { name: 'Change to 202 Synthetic Ln' }));
  await screen.findByText('No booked visits to move.');
  fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
  await waitFor(() => expect(reads()).toBe(2));
  await waitFor(() => expect(rental()).not.toBeNull());
  expect(rental().getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByText(/202 Synthetic Ln, Bradenton/)).toBeNull();
});
