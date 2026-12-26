// @vitest-environment jsdom
// One reminder for a customer's whole day (GATE_DAY_REMINDER_FIRST_STOP, owner 2026-12-24): the page it links to lists the
// day's visits. The server decides when (appointment-public.js dayVisitsField); an absent key renders nothing.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import AppointmentPage from './AppointmentPage';

vi.mock('../components/brand', async (importOriginal) => ({
  ...(await importOriginal()),
  WavesShell: ({ children }) => <div>{children}</div>,
  CustomerColumn: ({ children, ...props }) => <div {...props}>{children}</div>,
}));

const VISITS = [
  { address: '1 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '8:00 AM - 10:00 AM', dayOnly: false, state: 'scheduled', thisVisit: true },
  { address: '2 Example Court', service: 'Lawn Care', arrivalWindow: null, dayOnly: true, state: 'scheduled', thisVisit: false },
  { address: null, service: 'Lawn Care', arrivalWindow: '1:00 PM - 3:00 PM', dayOnly: false, state: 'complete', thisVisit: false },
];
const renderPage = (over) => {
  const body = {
    state: 'upcoming', service: { type: 'Quarterly Pest Control' }, isTomorrow: true, confirmed: true, confirmable: false,
    appointment: { date: '2026-12-27', windowStart: '08:00', arrivalWindow: '8:00 AM - 10:00 AM' },
    tech: null, plan: null, weather: null, rescheduleToken: 'deadbeef', canMoveOnline: true, calendarEligible: false, ...over,
  };
  global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));
  render(<MemoryRouter initialEntries={['/appointment/deadbeef']}><Routes><Route path="/appointment/:token" element={<AppointmentPage />} /></Routes></MemoryRouter>);
};
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('lists every visit in order, with the hour only where the server sent one', async () => {
  renderPage({ dayVisits: VISITS });
  const list = (await screen.findByRole('heading', { name: 'Your visits tomorrow' })).parentElement.querySelector('ul');
  expect(within(list).getAllByRole('listitem').map((li) => [...li.children].map((d) => d.textContent))).toEqual([
    ['1 Example Court', 'Quarterly Pest Control', '8:00 AM - 10:00 AM'],
    ['2 Example Court', 'Lawn Care', 'Arrival window comes the day before'],
    ['Lawn Care', 'Done'],
  ]);
  expect(screen.getByText('At 1 Example Court').parentElement).toHaveTextContent('This is 1 of your 3 visits tomorrow. They are all listed below.');
  expect(screen.getByTestId('appointment-confirmed')).toHaveTextContent("This visit is confirmed. We'll see you then.");
  expect(screen.getByText(/This moves your Quarterly Pest Control at 1 Example Court\./)).toBeInTheDocument();
});

it('three days out: the date is in the heading and the missing hours are said once', async () => {
  renderPage({ isTomorrow: false, dayVisits: VISITS.slice(0, 2).map((v) => ({ ...v, arrivalWindow: null, dayOnly: true })) });
  expect(await screen.findByRole('heading', { name: 'Your visits on Sunday, December 27' })).toBeInTheDocument();
  expect(screen.getAllByText(/Arrival windows? comes? the day before/)).toHaveLength(1);
});

it('the first visit is cancelled: the page still lists the rest of the day', async () => {
  renderPage({ state: 'cancelled', dayVisits: VISITS.slice(1, 2), lawnPrep: { petsOnFile: false } });
  expect(await screen.findByRole('heading', { name: 'Your other visit on Sunday, December 27 is still on' })).toBeInTheDocument();
  expect(screen.getByText('2 Example Court')).toBeInTheDocument();
  expect(screen.getByText('Arrival windows come the day before.')).toBeInTheDocument();
  expect(screen.getByTestId('lawn-prep-card')).toBeInTheDocument();
});

it.each(['complete', 'past'])('the first visit is cancelled: a visit that is %s is not "still on"', async (state) => {
  renderPage({ state: 'cancelled', dayVisits: VISITS.slice(2).map((v) => ({ ...v, state })) });
  expect(await screen.findByRole('heading', { name: 'Your other visits on Sunday, December 27' })).toBeInTheDocument();
  cleanup();
  renderPage({ state: 'cancelled', dayVisits: VISITS.slice(1) });
  expect(await screen.findByRole('heading', { name: 'Your other visit on Sunday, December 27 is still on' })).toBeInTheDocument();
});

it('a visit whose time is over says so instead of its arrival window', async () => {
  renderPage({ dayVisits: VISITS.slice(0, 2).map((v, i) => (i ? { ...v, state: 'past', arrivalWindow: '8:00 AM - 10:00 AM', dayOnly: false } : v)) });
  await screen.findByRole('heading', { name: 'Your visits tomorrow' });
  expect(within(screen.getByTestId('day-visits')).getAllByRole('listitem')[1]).toHaveTextContent('2 Example CourtLawn CareThis time has passed');
});

it('a visit with no window set never promises one', async () => {
  renderPage({ dayVisits: VISITS.slice(0, 2).map((v) => ({ ...v, arrivalWindow: null, dayOnly: false })) });
  await screen.findByRole('heading', { name: 'Your visits tomorrow' });
  expect(within(screen.getByTestId('day-visits')).queryByText(/Arrival window/)).toBeNull();
});

it('passes the signed day key of the text\'s link to the server, and nothing without one', async () => {
  window.history.pushState({}, '', '/appointment/deadbeef?day=abc123');
  renderPage({});
  await screen.findByText('See open times');
  expect(String(global.fetch.mock.calls[0][0])).toMatch(/\/public\/appointment\/deadbeef\?day=abc123$/);
  cleanup();
  window.history.pushState({}, '', '/appointment/deadbeef');
  renderPage({});
  await screen.findByText('See open times');
  expect(String(global.fetch.mock.calls[0][0])).toMatch(/\/public\/appointment\/deadbeef$/);
});

it('no key: no list, and the move card reads as before', async () => {
  renderPage({});
  expect(await screen.findByText('See open times')).toBeInTheDocument();
  expect(screen.getByTestId('appointment-confirmed')).toHaveTextContent(/^Confirmed\. We'll see you then\.$/);
  expect(screen.queryByTestId('day-visits')).toBeNull();
});

it('a day that holds only this stop\'s own services lists them once, in the first card', async () => {
  const names = ['Quarterly Pest Control', 'Lawn Care'];
  renderPage({ rescheduleToken: null, service: { type: 'x', names, visit: { serviceCount: 2 } }, dayVisits: VISITS.slice(0, 2) });
  expect((await screen.findByTestId('visit-services')).children).toHaveLength(2);
  expect(screen.queryByTestId('day-visits')).toBeNull();
  expect(screen.queryByText(/This is 1 of your/)).toBeNull();
});
