// @vitest-environment jsdom
// "Bill to" on New Appointment (owner 2026-12-29).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch, isAdminLogin } = vi.hoisted(() => ({ adminFetch: vi.fn(), isAdminLogin: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('../../lib/adminAuth', () => ({ isAdminLogin }));
import BookingPayer, { useBookingPayer } from './BookingPayer';

const OAK = { id: 7, display_name: 'Oak Management', ap_email: 'ap@oak.example', ap_phone: '+19415550177' };
let payer;
function Form({ customerId, answer, said }) {
  payer = useBookingPayer(customerId, answer, said);
  return <BookingPayer value={payer} />;
}
const settle = (ms = 20) => act(() => new Promise((done) => { setTimeout(done, ms); }));
const show = async (props) => { const view = render(<Form {...props} />); await settle(); return view; };
const pick = (value) => fireEvent.change(screen.getByLabelText('Bill to'), { target: { value } });

beforeEach(() => { isAdminLogin.mockReturnValue(true); adminFetch.mockResolvedValue({ payers: [OAK] }); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('the customer pays unless a payer is picked; while one is being added the booking waits and nobody asks for a card', async () => {
  await show({ customerId: 'a' });
  expect(screen.getByLabelText('Bill to')).toHaveValue('customer');
  expect(payer).toMatchObject({ unfinished: false, bodyFields: {} });
  expect(payer.asks(true)).toBe(true);
  pick('new');
  expect(payer).toMatchObject({ unfinished: true, bodyFields: {} });
  expect(payer.asks(true)).toBe(false);
  pick('7');
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { payerId: 7 } });
  expect(screen.queryByText('Payer not confirmed')).toBeNull();
});

it('a new payer needs only a name, and shows as not confirmed without an email', async () => {
  await show({ customerId: 'a' });
  pick('new');
  expect(screen.getByRole('button', { name: '+ Payer' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Synthetic Rentals' } });
  adminFetch.mockResolvedValueOnce({ payer: { id: 9, display_name: 'Synthetic Rentals', ap_email: null } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '+ Payer' })); });
  expect(JSON.parse(adminFetch.mock.lastCall[1].body)).toMatchObject({ displayName: 'Synthetic Rentals', dedupeByEmail: true });
  expect(payer.bodyFields).toEqual({ payerId: 9 });
  expect(screen.getByLabelText('Bill to')).toHaveValue('9');
  expect(screen.getByText('Payer not confirmed')).toBeVisible();
});

it('a payer the caller named is filled in, and nothing is saved until + Payer', async () => {
  await show({ customerId: 'a', said: { name: 'Oak Homes', email: 'ap@oak.example', phone: '+19415550188' } });
  expect(screen.getByLabelText('Bill to')).toHaveValue('new');
  expect(screen.getByLabelText('Name')).toHaveValue('Oak Homes');
  expect(screen.getByLabelText('Invoice email')).toHaveValue('ap@oak.example');
  expect(screen.getByLabelText('Phone')).toHaveValue('+19415550188');
  expect(payer).toMatchObject({ unfinished: true, bodyFields: {} });
  expect(adminFetch.mock.calls.every(([, options]) => !options)).toBe(true);
  pick('customer');
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { selfPayOverride: true } });
});

it('the account\'s own payer wins over the one named on the call, and a technician is never held up', async () => {
  const said = { name: 'Oak Homes' };
  await show({ customerId: 'a', said, answer: { customerId: 'a', payer: OAK } });
  expect(screen.getByLabelText('Bill to')).toHaveValue('7');
  cleanup();
  isAdminLogin.mockReturnValue(false);
  await show({ customerId: 'a', said });
  expect(payer).toMatchObject({ unfinished: false, bodyFields: {} });
});

it('a payer still saving when somebody else is picked never takes the pick back', async () => {
  await show({ customerId: 'a' });
  pick('new');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Late Homes' } });
  let answer;
  adminFetch.mockReturnValueOnce(new Promise((done) => { answer = done; }));
  fireEvent.click(screen.getByRole('button', { name: '+ Payer' }));
  pick('customer');
  await act(async () => { answer({ payer: { id: 9, display_name: 'Late Homes' } }); });
  expect(payer.bodyFields).toEqual({ selfPayOverride: true });
});

it('a payer that did not save says why and keeps the booking waiting', async () => {
  await show({ customerId: 'a' });
  pick('new');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'X' } });
  adminFetch.mockRejectedValueOnce(new Error('AP email looks wrong'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '+ Payer' })); });
  expect(screen.getByRole('alert')).toHaveTextContent('AP email looks wrong');
  expect(payer.unfinished).toBe(true);
});

it('a list that did not load says so, and Retry reads it again', async () => {
  adminFetch.mockRejectedValueOnce(new Error('down'));
  await show({ customerId: 'a' });
  expect(screen.getByRole('alert')).toHaveTextContent('Payers did not load.');
  expect(payer.unfinished).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await settle();
  expect(screen.queryByRole('alert')).toBeNull();
  pick('7');
  expect(payer.bodyFields).toEqual({ payerId: 7 });
});

it('stays with a new customer once they are saved, and never carries to another customer', async () => {
  const { rerender } = await show({});
  pick('7');
  rerender(<Form customerId="a" />);
  expect(payer.bodyFields).toEqual({ payerId: 7 });
  rerender(<Form customerId="b" />);
  expect(payer).toMatchObject({ other: false, bodyFields: {} });
});

it("starts on the account's own payer; choosing Customer bills the customer for this booking", async () => {
  const { rerender } = await show({ customerId: 'a', answer: { customerId: 'a', payer: OAK } });
  expect(screen.getByLabelText('Bill to')).toHaveValue('7');
  expect(payer).toMatchObject({ unfinished: false, payerId: 7, bodyFields: {} }); // the server uses the account's own
  expect(payer.asks(true)).toBe(false);
  pick('customer');
  expect(payer.bodyFields).toEqual({ selfPayOverride: true });
  expect(payer.asks(true)).toBe(true);
  rerender(<Form customerId="b" answer={{ customerId: 'a', payer: OAK }} />);
  expect(payer.bodyFields).toEqual({});
});

it('an account that could not be read has nobody picked and waits; Customer then says so to the server', async () => {
  await show({ customerId: 'a', answer: { customerId: 'a', unread: true } });
  expect(payer.unfinished).toBe(true);
  expect(payer.asks(true)).toBe(false);
  expect(screen.getByLabelText('Bill to')).toHaveValue('');
  pick('customer');
  expect(payer).toMatchObject({ unfinished: false, bodyFields: { selfPayOverride: true } });
});

it('a list too long to show whole can be searched on the server', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ id: i + 100, display_name: `Payer ${i}` }));
  adminFetch.mockImplementation(async (url) => ({ payers: url.includes('search=zed') ? [{ id: 900, display_name: 'Zed Homes', ap_email: 'z@z.example' }] : many }));
  await show({ customerId: 'a' });
  fireEvent.change(screen.getByLabelText('Search payers'), { target: { value: 'zed' } });
  await settle(320);
  pick('900');
  expect(payer.bodyFields).toEqual({ payerId: 900 });
});

it('is not shown to a technician, and reads no payers for them', async () => {
  isAdminLogin.mockReturnValue(false);
  await show({ customerId: 'a', answer: { customerId: 'a', unread: true } });
  expect(payer.unfinished).toBe(false);
  expect(screen.queryByText('Bill to')).toBeNull();
  expect(adminFetch).not.toHaveBeenCalled();
});

const notice = () => screen.queryByRole('switch');
const asked = () => payer.notice.ask(0);

const BOTH = ['email', 'text'];
it('the payer is told by default, both ways; turned off, nobody is, and only the first save asks', async () => {
  await show({ customerId: 'a', answer: { customerId: 'a', payerNotice: true } });
  expect(notice()).toBeNull(); // the customer pays
  expect(asked()).toEqual({});
  pick('new');
  expect(notice()).toBeNull();
  pick('7');
  expect(screen.getByRole('switch', { name: 'Email and text payer' })).toBeChecked();
  expect(asked()).toEqual({ notifyPayerId: 7, notifyPayerBy: BOTH });
  expect(payer.notice.ask(1)).toEqual({});
  const saved = payer.savedAs;
  fireEvent.click(notice());
  expect(notice()).not.toBeChecked();
  expect(asked()).toEqual({});
  expect(payer.savedAs).not.toBe(saved);
});

it('names only the ways the payer has, and is not there without one', async () => {
  const PINE = { id: 8, display_name: 'Pine', ap_phone: '+19415550178' };
  adminFetch.mockResolvedValue({ payers: [{ ...OAK, ap_phone: null }, PINE, { id: 9, display_name: 'Elm' }] });
  await show({ customerId: 'a', answer: { customerId: 'a', payerNotice: true } });
  pick('7');
  expect(screen.getByRole('switch', { name: 'Email payer' })).toBeChecked();
  expect(asked()).toEqual({ notifyPayerId: 7, notifyPayerBy: ['email'] });
  pick('8');
  expect(screen.getByRole('switch', { name: 'Text payer' })).toBeChecked();
  pick('9');
  expect(notice()).toBeNull();
  expect(asked()).toEqual({});
});

it('is hidden and asks for nothing unless the server offers it now', async () => {
  const { rerender } = await show({ customerId: 'a', answer: { customerId: 'a', payer: OAK, payerNotice: true } });
  expect(asked()).toEqual({ notifyPayerId: 7, notifyPayerBy: BOTH });
  rerender(<Form customerId="a" answer={{ customerId: 'a', payer: OAK }} />); // the gate went off, or the read failed
  expect(notice()).toBeNull();
  expect(asked()).toEqual({});
});

it('turned off for one booking: stays off while a new customer is saved, on again for another payer or customer', async () => {
  adminFetch.mockResolvedValue({ payers: [OAK, { id: 8, display_name: 'Pine', ap_email: 'p@pine.example' }] });
  const { rerender } = await show({ answer: { payerNotice: true } });
  pick('7');
  fireEvent.click(notice());
  rerender(<Form customerId="a" answer={{ payerNotice: true }} />);
  expect(asked()).toEqual({});
  pick('8');
  expect(asked()).toEqual({ notifyPayerId: 8, notifyPayerBy: ['email'] });
  fireEvent.click(notice());
  rerender(<Form customerId="b" answer={{ customerId: 'b', payer: OAK, payerNotice: true }} />);
  expect(asked()).toEqual({ notifyPayerId: 7, notifyPayerBy: BOTH });
});
