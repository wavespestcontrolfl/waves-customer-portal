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

  it('renders nothing when totalCount is 0', async () => {
    adminFetch.mockResolvedValueOnce({ asOfDateEt: '2026-12-18', totalCount: 0, summary: {}, stuckOnSite: [], droppedBookings: [], forgottenQuotes: [] });
    const { container } = render(<ForgottenMoneyStrip enabled />);
    await screen.findByText(() => true).catch(() => {});
    expect(container).toBeEmptyDOMElement();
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

  it('offers Show all when a bucket has more items than shown and fetches expanded limit', async () => {
    const truncated = {
      ...PAYLOAD,
      totalCount: 41,
      summary: { ...PAYLOAD.summary, stuckOnSiteCount: 41 },
    };
    adminFetch.mockResolvedValueOnce(truncated).mockResolvedValueOnce(truncated);
    render(<ForgottenMoneyStrip enabled />);
    const btn = await screen.findByRole('button', { name: 'Show all (41)' });
    fireEvent.click(btn);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/forgotten-money?limit=200'));
  });
});
