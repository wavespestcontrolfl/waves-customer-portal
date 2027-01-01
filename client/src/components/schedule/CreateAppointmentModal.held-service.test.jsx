// @vitest-environment jsdom
// Book on a held call fills in the service the call named, only when it is exactly one catalog service (owner 2026-12-27).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { etDateString } from '../../lib/timezone';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

const CUSTOMER = { id: 'cust-1', firstName: 'Pat', lastName: 'Sampleton', phone: '9415550100', address: '12 Test Lane', city: 'Bradenton', zip: '34205' };
const ROACH = { id: 'svc-roach', service_key: 'cockroach_control', name: 'Cockroach Treatment Service', category: 'pest_control', billing_type: 'one_time', base_price: 350, default_duration_minutes: 45 };
const QUOTE = {
  id: 'est-1', customerId: 'cust-1', status: 'accepted', annualTotal: 472,
  lines: [{ name: 'Quarterly Pest Control', serviceKey: null, serviceId: null, price: 118, cadence: 'quarterly', duration: 30 }],
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open({ catalog = [ROACH], estimates = [], serviceName = 'cockroach treatment service', customer = CUSTOMER, picked, minutes } = {}) {
  const searches = [];
  vi.stubGlobal('fetch', vi.fn(async (raw) => {
    const url = String(raw);
    const isSearch = url.includes('/admin/services?');
    if (isSearch) searches.push(new URL(url, 'http://x').searchParams);
    const body = url.includes('/services/minutes?') ? await minutes : isSearch ? { services: catalog } : url.includes('/schedule-estimates') ? { estimates } : url.includes('/properties') ? { properties: [] } : {};
    return { ok: true, status: 200, json: async () => body };
  }));
  render(
    <MemoryRouter>
      <CreateAppointmentModal defaultCustomer={customer} defaultDate={etDateString()} defaultWindowStart="16:00" defaultService={{ name: serviceName, picked }} onClose={vi.fn()} onCreated={vi.fn()} />
    </MemoryRouter>,
  );
  return searches;
}

it('fills in the one catalog service with that name, once', async () => {
  const searches = open({ catalog: [ROACH, { ...ROACH, id: 'svc-2', name: 'Cockroach Treatment Service Follow-up' }] });
  expect(await screen.findAllByText('Cockroach Treatment Service')).toHaveLength(1);
  expect(searches).toHaveLength(1);
  expect(Object.fromEntries(searches[0])).toMatchObject({ is_active: 'true', sellable: 'true', sellable_customer_id: 'cust-1' });
});

it.each([
  ['only a near match exists', [{ ...ROACH, name: 'Cockroach Treatment' }]],
  ['two services share the name', [ROACH, { ...ROACH, id: 'svc-2' }]],
  ['nothing matches', []],
])('leaves the service blank when %s', async (_why, catalog) => {
  const searches = open({ catalog });
  await waitFor(() => expect(searches).toHaveLength(1));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(screen.queryByText(/^Cockroach Treatment/)).toBeNull();
});

it('waits for a customer, or for the office to start adding one', async () => {
  const searches = open({ customer: null });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(searches).toHaveLength(0);
  fireEvent.click(screen.getAllByRole('button', { name: /new customer/i })[0]);
  expect(await screen.findAllByText('Cockroach Treatment Service')).toHaveLength(1);
});

it('an accepted quote keeps its own services', async () => {
  const searches = open({ estimates: [QUOTE] });
  expect((await screen.findAllByText(/Quarterly Pest Control/)).length).toBeGreaterThan(0);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(searches).toHaveLength(0);
  expect(screen.queryByText('Cockroach Treatment Service')).toBeNull();
});

it('a service picked on the call card comes before a quote for something else', async () => {
  open({ estimates: [QUOTE], picked: true });
  expect(await screen.findAllByText('Cockroach Treatment Service')).toHaveLength(1);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(screen.queryByText('Quarterly Pest Control')).toBeNull();
});

it('a quote for the picked service fills in with its own price', async () => {
  const searches = open({ estimates: [{ ...QUOTE, lines: [{ ...QUOTE.lines[0], name: ROACH.name, price: 275, cadence: 'one_time' }] }], picked: true });
  expect(await screen.findByDisplayValue('275')).toBeInTheDocument();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(searches).toHaveLength(0);
});

it('of two open quotes, the one for the picked service fills in', async () => {
  const sent = { ...QUOTE, status: 'sent', bookable: true, sentAt: new Date(Date.now() - 86400000).toISOString() };
  open({ estimates: [sent, { ...sent, id: 'est-2', lines: [{ ...QUOTE.lines[0], name: ROACH.name, price: 275, cadence: 'one_time' }] }], picked: true });
  expect(await screen.findByDisplayValue('275')).toBeInTheDocument();
});

it('booster months are sliders that stay open while months are picked', async () => {
  open({ estimates: [QUOTE] });
  const months = await screen.findByRole('button', { name: 'Booster months' });
  expect(months).toHaveTextContent('None');
  fireEvent.click(months);
  fireEvent.click(screen.getByRole('switch', { name: 'Booster month 6' }));
  fireEvent.click(screen.getByRole('switch', { name: 'Booster month 3' }));
  expect(screen.getByRole('switch', { name: 'Booster month 6' })).toBeChecked();
  expect(months).toHaveTextContent('Mar, Jun');
  fireEvent.click(screen.getByRole('switch', { name: 'Booster month 6' }));
  expect(months).toHaveTextContent('Mar');
  expect(months).not.toHaveTextContent('Jun');
});

it('a termite check cannot be booked until the length for this home is in, then books that length', async () => {
  const CHECK = { id: 'svc-t', service_key: 'termite_bait', name: 'Termite Bait Station Service', category: 'termite', billing_type: 'one_time', base_price: 99, default_duration_minutes: 60 };
  let answer;
  const minutes = new Promise((resolve) => { answer = () => resolve({ minutes: { 'svc-t': 80 } }); });
  open({ catalog: [CHECK], serviceName: CHECK.name, minutes });
  expect(await screen.findAllByText(CHECK.name)).toHaveLength(1);
  const book = () => screen.getByRole('button', { name: 'Schedule appointment' });
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/admin/services/minutes?ids=svc-t&customerId=cust-1'))).toBe(true));
  await new Promise((resolve) => { setTimeout(resolve, 100); });
  expect(book()).toBeDisabled();
  answer();
  await waitFor(() => expect(book()).toBeEnabled());
  fireEvent.click(book());
  const posted = () => fetch.mock.calls.find(([url, options]) => /\/admin\/schedule$/.test(String(url)) && options?.method === 'POST');
  await waitFor(() => expect(posted()).toBeTruthy());
  expect(JSON.parse(posted()[1].body)).toMatchObject({ estimatedDuration: 80, windowStart: '16:00', windowEnd: '17:20' });
});
