// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { adminFetch } from '../../../utils/admin-fetch';
import StaleVisitsCard, { OverdueVisits } from './StaleVisitsCard';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

afterEach(cleanup);
it('hides a confirmed empty backlog but shows its failed refresh and retries', () => {
  const onRetry = vi.fn();
  const { rerender } = render(<StaleVisitsCard data={{ visits: [] }} />);
  expect(screen.queryByText('Overdue visits')).not.toBeInTheDocument();
  rerender(<StaleVisitsCard data={{ visits: [] }} error={new Error('offline')} onRetry={onRetry} />);
  expect(screen.getByRole('alert')).toHaveTextContent('could not be refreshed');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(onRetry).toHaveBeenCalledOnce();
});
it('keeps previously loaded visit links visible alongside the failure', () => {
  render(<MemoryRouter><StaleVisitsCard data={{ visits: [{ id: 'test', href: '/admin/dispatch', customer: { name: 'Fixture account' }, metadata: { daysOverdue: 2, status: 'pending' } }] }} error={new Error('offline')} /></MemoryRouter>);
  expect(screen.getByRole('link')).toHaveTextContent('Fixture account');
  expect(screen.getByRole('alert')).toHaveTextContent('Showing last loaded data');
});
const visit = (id, name, scheduledDate, invoiceStatus = null) => ({ id, href: '/admin/dispatch', customer: { name }, metadata: { serviceType: 'Pest', scheduledDate, status: 'pending', invoiceStatus } });

it('finds a visit by the date the row shows', () => {
  const visits = [visit('a', 'Fixture One', '2026-12-12'), visit('b', 'Fixture Two', '2026-11-03')];
  render(<MemoryRouter><StaleVisitsCard data={{ total: 2, visits }} query="dec 12" /></MemoryRouter>);
  expect(screen.getByText('Fixture One')).toBeInTheDocument();
  expect(screen.queryByText('Fixture Two')).not.toBeInTheDocument();
});

it('keeps a failed money check in view when the search matches nothing', () => {
  render(<StaleVisitsCard data={{ visits: [], hasMore: false, ambiguousChargesError: 'Stuck card charges could not be loaded.' }} query="nobody" />);
  expect(screen.getByRole('alert')).toHaveTextContent('Stuck card charges could not be loaded.');
});

it('still says that invoice badges are missing after a later page loads them', async () => {
  adminFetch.mockReset();
  adminFetch.mockResolvedValueOnce({ total: 2, sort: 'newest', hasMore: false, invoiceStatusUnavailable: false, visits: [visit('b', 'Fixture Two', '2026-11-03', 'none')] });
  render(<MemoryRouter><StaleVisitsCard data={{ total: 2, sort: 'newest', hasMore: true, invoiceStatusUnavailable: true, visits: [visit('a', 'Fixture One', '2026-12-12')] }} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  await screen.findByText('Fixture Two');
  expect(screen.getByText('Invoice status badges could not be loaded right now.')).toBeInTheDocument();
});

it('distinguishes initial loading from failed initial load', () => {
  const { rerender } = render(<StaleVisitsCard data={null} pending />);
  expect(screen.getByText('Loading overdue visits…')).toBeInTheDocument();
  rerender(<StaleVisitsCard data={null} error={new Error('offline')} />);
  expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
  expect(screen.queryByText('Loading overdue visits…')).not.toBeInTheDocument();
});

it('keeps an unrequested feed hidden until loading or failure is reported', () => {
  render(<StaleVisitsCard data={null} />);
  expect(screen.queryByText('Overdue visits')).not.toBeInTheDocument();
});

it('shows newest-first footer and highlights visits inside the 7-day review-ask window', () => {
  render(
    <MemoryRouter>
      <StaleVisitsCard
        data={{
          total: 104,
          recentCount: 2,
          reviewWindowDays: 7,
          visits: [
            {
              id: 'recent-1',
              href: '/admin/dispatch?tab=schedule&date=2026-12-12',
              customer: { name: 'Alexandria Montgomery-Fitzwilliam' },
              metadata: { serviceType: 'General Pest Control', scheduledDate: '2026-12-12', status: 'on_site', daysOverdue: 3, withinReviewWindow: true },
            },
            {
              id: 'old-1',
              href: '/admin/dispatch?tab=schedule&date=2026-11-01',
              customer: { name: 'Fixture older account' },
              metadata: { serviceType: 'Lawn Care', scheduledDate: '2026-11-01', status: 'pending', daysOverdue: 44, withinReviewWindow: false },
            },
          ],
        }}
      />
    </MemoryRouter>,
  );
  expect(screen.getByText(/2 in 7d review window/)).toBeInTheDocument();
  expect(screen.getByText('104')).toBeInTheDocument();
  expect(screen.getAllByText('review window')).toHaveLength(1);
  expect(screen.getByText('Showing the newest 2 of 104.')).toBeInTheDocument();
});

it('omits the review-window badge when recentCount is zero', () => {
  render(
    <MemoryRouter>
      <StaleVisitsCard
        data={{
          total: 5,
          recentCount: 0,
          reviewWindowDays: 7,
          visits: [
            {
              id: 'old-only',
              href: '/admin/dispatch?tab=schedule&date=2026-10-15',
              customer: { name: 'Fixture older account' },
              metadata: { serviceType: 'Mosquito Control', scheduledDate: '2026-10-15', status: 'confirmed', daysOverdue: 61, withinReviewWindow: false },
            },
          ],
        }}
      />
    </MemoryRouter>,
  );
  expect(screen.queryByText(/in 7d review window/)).not.toBeInTheDocument();
  expect(screen.queryByText('review window')).not.toBeInTheDocument();
});

it('renders invoice status badge, Load more pagination button, and EOD unbilled/ambiguous reconciliation panels', () => {
  render(
    <MemoryRouter>
      <StaleVisitsCard
        data={{
          total: 60,
          recentCount: 1,
          reviewWindowDays: 7,
          hasMore: true,
          visits: [
            {
              id: 'v-1',
              href: '/admin/dispatch?tab=schedule&date=2026-12-12',
              customer: { name: 'Fixture Customer' },
              metadata: {
                serviceType: 'General Pest Control',
                scheduledDate: '2026-12-12',
                status: 'on_site',
                daysOverdue: 3,
                withinReviewWindow: true,
                invoiceStatus: 'draft',
              },
            },
          ],
          unbilledCompleted: [
            { id: 'u-1', customerName: 'Pat Unbilled', serviceType: 'Lawn Care', scheduledDate: '2026-12-10', estimatedPrice: 149, href: '/admin/dispatch?tab=schedule&date=2026-12-10' },
          ],
          ambiguousCharges: [
            { id: 'a-1', invoiceNumber: 'WPC-900', customerName: 'Sam Stuck', amount: 129, href: '/admin/invoices?invoice=inv-900' },
          ],
        }}
      />
    </MemoryRouter>,
  );
  expect(screen.getByText(/Dec 12 · on site · 3d overdue · invoice draft/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Load' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Oldest first' })).toBeInTheDocument();
  expect(screen.getByText(/Completed self-pay stops without an invoice/)).toBeInTheDocument();
  expect(screen.getByText(/Verify each invoice in Stripe Dashboard/)).toBeInTheDocument();
});

it('expands reconciliation rows beyond 6 and renders explicit section errors instead of empty lists', () => {
  const sevenUnbilled = Array.from({ length: 7 }, (_, i) => ({
    id: `u-${i + 1}`,
    customerName: `Customer ${i + 1}`,
    serviceType: 'Lawn Care',
    scheduledDate: '2026-12-10',
    estimatedPrice: 100 + i,
    href: '/admin/dispatch?tab=schedule&date=2026-12-10',
  }));
  render(
    <MemoryRouter>
      <StaleVisitsCard
        data={{
          total: 0,
          visits: [],
          unbilledCompleted: sevenUnbilled,
          ambiguousCharges: [],
          ambiguousChargesError: 'Stuck card charges could not be loaded.',
          invoiceStatusUnavailable: true,
        }}
      />
    </MemoryRouter>,
  );
  expect(screen.queryByText('Customer 7')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show all (7)' }));
  expect(screen.getByText('Customer 7')).toBeInTheDocument();
  expect(screen.getByText('Stuck card charges could not be loaded.')).toBeInTheDocument();
  expect(screen.getByText('Invoice status badges could not be loaded right now.')).toBeInTheDocument();
});

it('refetches active sort and loaded range on dashboard refresh and clears resolved empty backlogs', async () => {
  adminFetch.mockReset();
  adminFetch.mockResolvedValueOnce({
    total: 2,
    sort: 'oldest',
    hasMore: false,
    visits: [
      { id: 'v-old', href: '/admin/dispatch?tab=schedule&date=2026-10-01', customer: { name: 'Oldest Customer' }, metadata: { serviceType: 'Lawn', scheduledDate: '2026-10-01', status: 'pending', daysOverdue: 60 } },
    ],
  });
  adminFetch.mockResolvedValueOnce({
    total: 1,
    sort: 'oldest',
    hasMore: false,
    visits: [
      { id: 'v-refreshed', href: '/admin/dispatch?tab=schedule&date=2026-10-05', customer: { name: 'Refreshed Customer' }, metadata: { serviceType: 'Lawn', scheduledDate: '2026-10-05', status: 'pending', daysOverdue: 56 } },
    ],
  });
  const initial = {
    total: 2,
    sort: 'newest',
    visits: [
      { id: 'v-new', href: '/admin/dispatch?tab=schedule&date=2026-12-10', customer: { name: 'Newest Customer' }, metadata: { serviceType: 'Pest', scheduledDate: '2026-12-10', status: 'pending', daysOverdue: 5 } },
    ],
  };
  const { rerender } = render(<MemoryRouter><StaleVisitsCard data={initial} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Oldest first' }));
  await waitFor(() => expect(screen.getByText(/Oldest Customer/)).toBeInTheDocument());

  // Parent dashboard refreshes: must refetch oldest sort and replace stale rows
  rerender(<MemoryRouter><StaleVisitsCard data={{ ...initial, total: 1 }} /></MemoryRouter>);
  await waitFor(() => expect(screen.getByText(/Refreshed Customer/)).toBeInTheDocument());
  expect(screen.queryByText(/Oldest Customer/)).not.toBeInTheDocument();
  expect(adminFetch).toHaveBeenLastCalledWith('/admin/command-center/stale-visits?sort=oldest&limit=50&offset=0');

  // Parent dashboard refreshes with empty backlog: card hides cleanly
  rerender(<MemoryRouter><StaleVisitsCard data={{ total: 0, visits: [] }} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Overdue visits')).not.toBeInTheDocument());
});

it('reads its own list on Schedule follow-ups, and Retry reads it again', async () => {
  adminFetch.mockReset();
  adminFetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ total: 1, visits: [visit('a', 'Fixture One', '2026-12-12')] });
  render(<MemoryRouter><OverdueVisits refreshKey={0} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Fixture One')).toBeInTheDocument();
  expect(adminFetch.mock.calls.map(([path]) => path)).toEqual(['/admin/command-center/stale-visits', '/admin/command-center/stale-visits']);
});

it('drops a visit closed elsewhere when the person comes back to the page', async () => {
  adminFetch.mockReset();
  adminFetch.mockResolvedValueOnce({ total: 1, visits: [visit('a', 'Fixture One', '2026-12-12')] }).mockResolvedValue({ total: 0, visits: [] });
  render(<MemoryRouter><OverdueVisits refreshKey={0} /></MemoryRouter>);
  await screen.findByText('Fixture One');
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByText('Fixture One')).not.toBeInTheDocument());
});
