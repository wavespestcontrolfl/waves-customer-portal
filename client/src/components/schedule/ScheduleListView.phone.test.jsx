// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ScheduleListView from './ScheduleListView';

const rows = [
  { id: 'qa-1', customerId: 'c1', customerName: 'Synthetic Beta', serviceType: 'Lawn Care', scheduledDate: '2026-09-09', windowStart: '09:00', windowEnd: '10:30', technicianName: 'Fixture Tech', status: 'confirmed', estimatedPrice: 89, prepaidAmount: 89 },
  { id: 'qa-2', customerId: 'c2', customerName: 'Synthetic Alpha', serviceType: 'Pest Control', scheduledDate: '2026-09-10', status: 'pending', isRecurring: true },
];
const technicians = [{ id: 't1', name: 'Fixture Tech' }];
const setRole = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
const bulkPosts = () => fetch.mock.calls.filter(([url]) => String(url).includes('bulk-action')).map(([, init]) => JSON.parse(init.body));
const lastListUrl = () => new URL(String(fetch.mock.calls.filter(([url]) => String(url).includes('/schedule/list')).at(-1)[0]), 'http://qa');
const names = () => screen.getAllByRole('listitem').map((card) => within(card).getByText(/^Synthetic/).textContent);

beforeEach(() => {
  setRole('admin');
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => String(url).includes('/schedule/list')
    ? { services: rows, total: rows.length } : { updatedCount: 2, failed: [] } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows each visit as a card that opens it, with no table', async () => {
  const onEdit = vi.fn();
  render(<ScheduleListView technicians={technicians} onEdit={onEdit} />);
  const [card] = await screen.findAllByRole('listitem');
  for (const text of ['Lawn Care', '9/9 · 9 AM–10:30 AM · Fixture Tech', 'Confirmed', 'Prepaid', '$89.00']) {
    expect(within(card).getByText(text)).toBeInTheDocument();
  }
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  fireEvent.click(within(card).getByRole('button', { name: /Open appointment: Synthetic Beta/ }));
  expect(onEdit).toHaveBeenCalledTimes(1);
  expect(onEdit).toHaveBeenCalledWith(rows[0]);
});

it('selecting a card does not open the visit', async () => {
  const onEdit = vi.fn();
  render(<ScheduleListView technicians={technicians} onEdit={onEdit} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Select Synthetic Beta/ }));
  expect(screen.getByText('1 selected')).toBeInTheDocument();
  expect(onEdit).not.toHaveBeenCalled();
});

it('reassigns every selected visit', async () => {
  render(<ScheduleListView technicians={technicians} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all on this page' }));
  fireEvent.change(screen.getByDisplayValue('Choose action…'), { target: { value: 'reassign' } });
  fireEvent.change(screen.getByDisplayValue('Unassign'), { target: { value: 't1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(bulkPosts()).toEqual([{ action: 'reassign', serviceIds: ['qa-1', 'qa-2'], payload: { technicianId: 't1' } }]));
});

it('cancels only after confirmation, and says whether customers are texted', async () => {
  render(<ScheduleListView technicians={technicians} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Select Synthetic Alpha/ }));
  fireEvent.change(screen.getByDisplayValue('Choose action…'), { target: { value: 'cancel' } });
  expect(screen.getByText(/belong to a recurring plan: 1\./)).toBeInTheDocument();
  expect(screen.getByDisplayValue('Text each customer')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Text each customer.');
  expect(bulkPosts()).toEqual([]);
  fireEvent.click(within(dialog).getByRole('button', { name: /Confirm cancellation/ }));
  await waitFor(() => expect(bulkPosts()).toEqual([{ action: 'cancel', serviceIds: ['qa-2'], payload: { waiveCardHoldFee: false, notifyCustomer: true } }]));
});

it('filters, sorts and clears from the Filters panel, keeping the search', async () => {
  render(<ScheduleListView technicians={technicians} />);
  await screen.findAllByRole('listitem');
  const defaultFrom = lastListUrl().searchParams.get('from');
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.change(screen.getByLabelText('Sort this page'), { target: { value: 'customerName:asc' } });
  await waitFor(() => expect(names()).toEqual(['Synthetic Alpha', 'Synthetic Beta']));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'Syn' } });
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'pending' } });
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-09-01' } });
  await waitFor(() => expect(Object.fromEntries(lastListUrl().searchParams)).toMatchObject({ status: 'pending', from: '2026-09-01', search: 'Syn' }));
  expect(screen.getByRole('button', { name: 'Filters 2' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => expect(lastListUrl().searchParams.has('status')).toBe(false));
  expect(Object.fromEntries(lastListUrl().searchParams)).toMatchObject({ from: defaultFrom, search: 'Syn' });
});

it('a technician gets the cards without selection', async () => {
  setRole('technician');
  render(<ScheduleListView technicians={technicians} />);
  await screen.findAllByRole('listitem');
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
});

it('a failed load offers Retry', async () => {
  fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  render(<ScheduleListView technicians={technicians} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load appointments');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findAllByRole('listitem')).toHaveLength(2);
});
