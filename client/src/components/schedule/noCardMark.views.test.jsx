// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MobileDispatchList from './MobileDispatchList';
import RouteListDay from './RouteListDay';
import TimeGridDay from './TimeGridDay';
import TimeGridDays from './TimeGridDays';

// The red "no card on file" icon (owner 2026-12-29) sits on the visit with no card and only there, in every view.
const DATE = '2026-12-29';
const TECHS = [{ id: 't1', name: 'Alex Tech' }];
const visit = (id, customerName, windowStart, windowEnd, extra) => ({
  id, customerId: `c-${id}`, customerName, windowStart, windowEnd, scheduledDate: DATE, status: 'confirmed',
  serviceType: 'Pest Control', technicianId: 't1', technicianName: 'Alex Tech', duration: 60, ...extra,
});
const VISITS = [
  visit('a', 'Nora Nocard', '09:00', '10:00', { noCardOnFile: true, prepaidAmount: 400 }),
  visit('b', 'Carl Card', '13:00', '14:00', { noCardOnFile: false }),
];

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => (String(url).includes('/schedule/week') ? { days: [{ date: DATE, services: VISITS }], technicians: TECHS } : {}),
  })));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

it.each([
  ['the phone day list', () => <MobileDispatchList date={DATE} services={VISITS} reminders={[]} onOpenStopMenu={vi.fn()} />],
  ['the route list', () => <RouteListDay services={VISITS} technicians={TECHS} />],
  ['the day grid', () => <TimeGridDay date={DATE} services={VISITS} technicians={TECHS} />],
  ['the week grid', () => <TimeGridDays date={DATE} dayCount={7} />],
])('%s marks the customer with no card, prepaid or not, and nobody else', async (_name, view) => {
  render(view());
  const mark = await screen.findByRole('img', { name: 'No card on file' });
  expect(screen.getAllByRole('img', { name: 'No card on file' })).toHaveLength(1);
  let block = mark;
  await waitFor(() => { expect(screen.getAllByText(/Carl Card/).length).toBeGreaterThan(0); });
  while (!within(block).queryByText(/Nora Nocard|Carl Card/)) block = block.parentElement;
  expect(within(block).getByText(/Nora Nocard/)).toBeInTheDocument();
});
