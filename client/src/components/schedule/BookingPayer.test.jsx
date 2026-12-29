// @vitest-environment jsdom
// "Who pays?" on New Appointment (owner 2026-12-29).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch, isAdminLogin } = vi.hoisted(() => ({ adminFetch: vi.fn(), isAdminLogin: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('../../lib/adminAuth', () => ({ isAdminLogin }));
import BookingPayer, { useBookingPayer } from './BookingPayer';

const OAK = { id: 7, display_name: 'Oak Management', ap_email: 'ap@oak.example' };
let payer;
function Form({ customerId, answer }) {
  payer = useBookingPayer(customerId, answer);
  return <BookingPayer value={payer} />;
}
const settle = (ms) => act(() => new Promise((done) => { setTimeout(done, ms); }));
const someoneElse = async () => { fireEvent.click(screen.getByRole('button', { name: 'Someone else' })); await settle(20); };
const pick = (value) => fireEvent.change(screen.getByLabelText('Payer'), { target: { value } });

beforeEach(() => { isAdminLogin.mockReturnValue(true); adminFetch.mockResolvedValue({ payers: [OAK] }); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('the customer pays unless someone else is chosen; then the booking waits for a payer and nobody asks for a card', async () => {
  render(<Form customerId="a" />);
  expect(payer).toMatchObject({ unfinished: false, bodyFields: {} });
  expect(payer.asks(true)).toBe(true);
  await someoneElse();
  expect(payer).toMatchObject({ unfinished: true, bodyFields: {} });
  expect(payer.asks(true)).toBe(false);
  pick('7');
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { payerId: 7 } });
  expect(screen.queryByText('Payer not confirmed')).toBeNull();
});

it('a new payer needs only a name, and shows as not confirmed without an email', async () => {
  render(<Form customerId="a" />);
  await someoneElse();
  pick('new');
  expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Payer name'), { target: { value: 'Synthetic Rentals' } });
  adminFetch.mockResolvedValueOnce({ payer: { id: 9, display_name: 'Synthetic Rentals', ap_email: null } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
  expect(JSON.parse(adminFetch.mock.lastCall[1].body)).toMatchObject({ displayName: 'Synthetic Rentals', dedupeByEmail: true });
  expect(payer.bodyFields).toEqual({ payerId: 9 });
  expect(screen.getByText('Payer not confirmed')).toBeVisible();
});

it('a payer that did not save says why and keeps the booking waiting', async () => {
  render(<Form customerId="a" />);
  await someoneElse();
  pick('new');
  fireEvent.change(screen.getByLabelText('Payer name'), { target: { value: 'X' } });
  adminFetch.mockRejectedValueOnce(new Error('AP email looks wrong'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
  expect(screen.getByRole('alert')).toHaveTextContent('AP email looks wrong');
  expect(payer.unfinished).toBe(true);
});

it('stays with a new customer once they are saved, and never carries to another customer', async () => {
  const { rerender } = render(<Form />);
  await someoneElse();
  pick('7');
  rerender(<Form customerId="a" />);
  expect(payer.bodyFields).toEqual({ payerId: 7 });
  rerender(<Form customerId="b" />);
  expect(payer).toMatchObject({ other: false, bodyFields: {} });
});

it("starts on the account's own payer; choosing Customer bills the customer for this booking", async () => {
  const { rerender } = render(<Form customerId="a" answer={{ customerId: 'a', payer: OAK }} />);
  await act(async () => {});
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { payerId: 7 } });
  expect(payer.asks(true)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Customer' }));
  expect(payer.bodyFields).toEqual({ selfPayOverride: true });
  expect(payer.asks(true)).toBe(true);
  rerender(<Form customerId="b" answer={{ customerId: 'a', payer: OAK }} />);
  expect(payer.bodyFields).toEqual({});
});

it("an account that could not be read has nobody picked and waits; Customer then says so to the server", () => {
  render(<Form customerId="a" answer={{ customerId: 'a', unread: true }} />);
  expect(payer.unfinished).toBe(true);
  expect(payer.asks(true)).toBe(false);
  expect(screen.getByRole('button', { name: 'Customer' })).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Customer' }));
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { selfPayOverride: true } });
});

it('a list too long to show whole can be searched on the server', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ id: i + 100, display_name: `Payer ${i}` }));
  adminFetch.mockImplementation(async (url) => ({ payers: url.includes('search=zed') ? [{ id: 900, display_name: 'Zed Homes', ap_email: 'z@z.example' }] : many }));
  render(<Form customerId="a" />);
  await someoneElse();
  fireEvent.change(screen.getByLabelText('Search payers'), { target: { value: 'zed' } });
  await settle(320);
  pick('900');
  expect(payer.bodyFields).toEqual({ payerId: 900 });
});

it('is not shown to a technician', () => {
  isAdminLogin.mockReturnValue(false);
  render(<Form customerId="a" answer={{ customerId: 'a', unread: true }} />);
  expect(payer.unfinished).toBe(false);
  expect(screen.queryByText('Who pays?')).toBeNull();
});
