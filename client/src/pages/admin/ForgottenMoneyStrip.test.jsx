// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ForgottenMoneyStrip from './ForgottenMoneyStrip';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const PAYLOAD = {
  asOfDateEt: '2026-12-18',
  totalCount: 3,
  summary: {
    stuckOnSiteCount: 1,
    stuckOnSiteUsd: 117,
    droppedBookingsCount: 1,
    forgottenQuotesCount: 1,
  },
  stuckOnSite: [
    {
      id: 'v-101',
      customerId: 'c-1',
      customerName: 'Jordan Rivera',
      scheduledDate: '2026-12-11',
      serviceType: 'Quarterly Pest Control Service',
      estimatedPrice: 117,
      invoiceStatus: 'draft',
      link: '/admin/dispatch?tab=schedule&date=2026-12-11&appointment=v-101',
    },
  ],
  droppedBookings: [
    {
      callLogId: 'call-201',
      customerId: null,
      callerName: 'Casey Morgan',
      callAt: '2026-12-17T18:00:00Z',
      serviceName: 'Rodent Inspection Service',
      confirmedStartAt: '2026-12-18T11:00:00-05:00',
      link: '/admin/communications#tab=calls&call=call-201',
    },
  ],
  forgottenQuotes: [
    {
      callLogId: 'call-301',
      customerId: 'c-3',
      callerName: 'Taylor Brooks',
      callAt: '2026-12-15T15:00:00Z',
      serviceCategory: 'lawn_care',
      serviceName: 'Lawn Care',
      hasDraftEstimate: true,
      link: '/admin/communications#tab=calls&call=call-301',
    },
  ],
};

describe('ForgottenMoneyStrip', () => {
  it('fetches nothing and renders nothing when disabled (non-admin tech view)', () => {
    const { container } = render(<ForgottenMoneyStrip enabled={false} />);
    expect(adminFetch).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows an empty result only after a successful read', async () => {
    adminFetch.mockResolvedValueOnce({ asOfDateEt: '2026-12-18', totalCount: 0, summary: {}, stuckOnSite: [], droppedBookings: [], forgottenQuotes: [] });
    render(<ForgottenMoneyStrip enabled />);
    expect(await screen.findByText(/No missed bookings/)).toBeVisible();
  });

  it('distinguishes an unavailable list from a clean one', async () => {
    adminFetch.mockRejectedValueOnce(new Error('offline'));
    render(<ForgottenMoneyStrip enabled />);
    expect(await screen.findByText(/Could not load money follow-ups/)).toBeVisible();
    expect(screen.queryByText(/No missed bookings/)).toBeNull();
  });

  it('shows summary counts and links for all three forgotten-money buckets', async () => {
    adminFetch.mockResolvedValueOnce(PAYLOAD);
    render(<ForgottenMoneyStrip enabled />);
    expect(await screen.findByTestId('forgotten-money-strip')).toBeInTheDocument();
    expect(screen.getByText(/1 unclosed on-site \(\$117\)/)).toBeInTheDocument();
    expect(screen.getByText(/1 dropped booking/)).toBeInTheDocument();
    expect(screen.getByText(/1 unsent quote/)).toBeInTheDocument();
    expect(screen.getByText(/Jordan Rivera/)).toBeInTheDocument();
    expect(screen.getByText(/draft invoice unsent/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open visit' })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2026-12-11&appointment=v-101');
    const callLinks = screen.getAllByRole('link', { name: 'Open call' });
    expect(callLinks[0]).toHaveAttribute('href', '/admin/communications#tab=calls&call=call-201');
    expect(callLinks[1]).toHaveAttribute('href', '/admin/communications#tab=calls&call=call-301');
  });

  it('paginates with offset past 200 items until every remaining row is loaded', async () => {
    const page1 = {
      ...PAYLOAD,
      totalCount: 250,
      summary: { stuckOnSiteCount: 250, stuckOnSiteUsd: 25000, droppedBookingsCount: 0, forgottenQuotesCount: 0 },
      droppedBookings: [],
      forgottenQuotes: [],
    };
    const page2 = {
      ...page1,
      stuckOnSite: [{ ...PAYLOAD.stuckOnSite[0], id: 'v-202', customerName: 'Alex Second' }],
    };
    const page3 = {
      ...page1,
      stuckOnSite: [{ ...PAYLOAD.stuckOnSite[0], id: 'v-303', customerName: 'Sam Third' }],
    };
    adminFetch.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2).mockResolvedValueOnce(page3);
    render(<ForgottenMoneyStrip enabled />);
    const btn1 = await screen.findByRole('button', { name: 'Load more (249 left)' });
    fireEvent.click(btn1);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/forgotten-money?limit=200&offset=25'));
    expect(await screen.findByText(/Alex Second/)).toBeInTheDocument();
    const btn2 = screen.getByRole('button', { name: 'Load more (248 left)' });
    fireEvent.click(btn2);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/forgotten-money?limit=200&offset=225'));
    expect(await screen.findByText(/Sam Third/)).toBeInTheDocument();
  });
});
