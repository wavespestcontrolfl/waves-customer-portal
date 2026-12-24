// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import VisitSummaryPage from './VisitSummaryPage';

const token = 'a'.repeat(64);
const summary = { serviceDate: '2020-01-01', services: [
  { id: 'service-a', serviceType: 'Pest Control', outcome: 'completed', reportUrl: `/report/${'b'.repeat(32)}` },
  { id: 'service-b', serviceType: 'Lawn Care', outcome: 'incomplete', reportUrl: `/report/${'c'.repeat(32)}` },
  { id: 'service-c', serviceType: 'Tree & Shrub', outcome: 'follow_up_needed', reportUrl: `/report/${'d'.repeat(32)}` },
  { id: 'service-d', serviceType: 'Mosquito', outcome: 'customer_concern', reportUrl: `/report/${'e'.repeat(32)}` },
  { id: 'service-e', serviceType: 'Termite', outcome: 'unexpected_value', reportUrl: `/report/${'f'.repeat(32)}` },
] };
const mount = (path = token) => render(<MemoryRouter initialEntries={[`/visit/${path}`]}><Routes><Route path="/visit/:token" element={<VisitSummaryPage />} /></Routes></MemoryRouter>);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows each recorded outcome and opens its own report', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => summary })));
  mount();
  expect(await screen.findByText('Pest Control')).toBeInTheDocument();
  expect(screen.getByText('Not completed — we will return')).toBeInTheDocument();
  expect(screen.getByText('Follow-up needed')).toBeInTheDocument();
  expect(screen.getByText('Concern noted — we will follow up')).toBeInTheDocument();
  expect(screen.getByText('Service recorded')).toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: /View service report/ }).map((link) => link.getAttribute('href'))).toEqual(summary.services.map((service) => service.reportUrl));
});

it('keeps temporary failures retryable and distinguishes a missing link', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: false, status: 404 }));
  mount();
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/This visit summary is unavailable/)).toBeInTheDocument();
});

it('rejects malformed tokens before fetching and refuses unsafe report destinations', async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ...summary, services: [{ ...summary.services[0], reportUrl: 'https://example.invalid/private' }] }) }));
  vi.stubGlobal('fetch', fetchMock);
  const view = mount('invalid');
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
  view.unmount();
  mount();
  expect(await screen.findByText('Pest Control')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /View service report/ })).not.toBeInTheDocument();
});

it('lists the reports of several jobs done the same day, with one invoice', async () => {
  const day = { serviceDate: '2026-12-27', linkedJobs: true, invoice: { total: 318.6, due: 318.6, url: '/pay/synthetic' },
    services: summary.services.slice(0, 3).map((service, i) => ({ ...service, address: ['12 Test Palm Ave', '48 Test Shell St', '12 Test Palm Ave'][i] })) };
  const reply = vi.fn(async () => ({ ok: true, json: async () => day }));
  vi.stubGlobal('fetch', reply);
  const view = mount();
  expect(await screen.findByRole('heading', { name: 'Your 3 reports' })).toBeInTheDocument();
  expect(screen.getByText('Sunday, December 27')).toBeInTheDocument();
  expect(screen.getAllByText('12 Test Palm Ave')).toHaveLength(2);
  expect(screen.getAllByRole('link', { name: /View$/ }).map((link) => link.getAttribute('href'))).toEqual(day.services.map((service) => service.reportUrl));
  expect(screen.getByText('$318.60')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'See invoice' })).toHaveAttribute('href', '/pay/synthetic');
  view.unmount();
  // One home: its address once. No bill owed or paid: no bill shown.
  reply.mockImplementation(async () => ({ ok: true, json: async () => ({ ...day, invoice: undefined, services: day.services.map((service) => ({ ...service, address: '12 Test Palm Ave' })) }) }));
  mount();
  expect(await screen.findAllByText('12 Test Palm Ave')).toHaveLength(1);
  expect(screen.queryByText('Invoice total')).toBeNull();
});
