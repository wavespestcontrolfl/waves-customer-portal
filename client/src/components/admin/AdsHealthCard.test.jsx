// @vitest-environment jsdom
/**
 * Ads -> Dashboard "Ad health" card. One failed Google section must not hide
 * the others, and a reply without the documented shape renders nothing.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdsHealthCard from './AdsHealthCard';

function reply(body, status = 200) {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })),
  );
}

function change(i) {
  return {
    at: `2026-11-02T16:${String(10 + i).padStart(2, '0')}:00.000Z`,
    source: 'google',
    who: 'owner@example.test',
    via: 'Google Ads app',
    campaign: 'Test Search Campaign',
    what: `Change number ${i}`,
    detail: null,
  };
}

function payload(overrides = {}) {
  return {
    generatedAt: '2026-11-05T05:40:00.000Z',
    google: {
      configured: true,
      serving: {
        campaigns: [
          { id: '1', name: 'Test Search Campaign', status: 'PAUSED', primaryStatus: 'PAUSED', reasons: ['CAMPAIGN_PAUSED'], dailyBudget: 5 },
        ],
      },
      disapprovals: { total: 0, truncated: false, ads: [] },
      uploadCheck: {
        actions: [
          {
            name: 'Test - Qualified Lead',
            status: 'EXCELLENT',
            lastUploadAt: '2026-11-03T11:40:01.956Z',
            accepted: 25,
            failed: 0,
            pending: 0,
            uploadDays: 7,
            alerts: [{ error: 'UNPARSEABLE_GCLID', percent: 12.5 }],
          },
        ],
      },
    },
    uploads: {
      google: { sent: 104, pending: 7, failed: 0, lastSentAt: '2026-11-04T11:40:03.551Z' },
      meta: { sent: 108, pending: 0, failed: 0, lastSentAt: '2026-11-04T11:45:02.584Z' },
    },
    timeline: [change(1)],
    notes: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-token' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AdsHealthCard', () => {
  it('renders nothing when the reply is not the documented shape', async () => {
    reply({});
    const { container } = render(<AdsHealthCard />);
    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the four sections from a payload', async () => {
    reply(payload());
    render(<AdsHealthCard />);
    expect(await screen.findByText('Ad health')).toBeInTheDocument();
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.getByText('Campaign paused')).toBeInTheDocument();
    expect(screen.getByText('$5.00/day')).toBeInTheDocument();
    expect(screen.getByText('All ads approved.')).toBeInTheDocument();
    expect(screen.getByText(/Google: 104 sent, 7 pending,/)).toBeInTheDocument();
    expect(screen.queryByText(/partly refused/)).not.toBeInTheDocument();
    expect(screen.getByText(/Google accepted 25 in the last 7 upload days/)).toBeInTheDocument();
    expect(screen.getByText('Change number 1')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Load" })).not.toBeInTheDocument();
  });

  it('shows each ad\'s approval status and marks only a disapproved ad as an alert', async () => {
    const body = payload();
    body.google.disapprovals = {
      total: 2,
      truncated: false,
      ads: [
        { campaign: 'Test Search Campaign', adGroup: 'Pests', adId: '1', status: 'ENABLED', approvalStatus: 'APPROVED_LIMITED', topics: [] },
        { campaign: 'Test Search Campaign', adGroup: 'Lawn', adId: '2', status: 'ENABLED', approvalStatus: 'DISAPPROVED', topics: ['DESTINATION_NOT_WORKING'] },
      ],
    };
    reply(body);
    render(<AdsHealthCard />);
    const limited = await screen.findByText('Test Search Campaign, Pests: Approved limited');
    expect(limited).not.toHaveClass('text-alert-fg');
    const disapproved = screen.getByText('Test Search Campaign, Lawn: Disapproved (Landing page not working)');
    expect(disapproved).toHaveClass('text-alert-fg');
    expect(screen.queryByText('All ads approved.')).not.toBeInTheDocument();
  });

  it('shows rows in a batch Google partly refused', async () => {
    const body = payload();
    body.uploads.google = { sent: 100, pending: 0, failed: 0, partial: 3 };
    reply(body);
    render(<AdsHealthCard />);
    expect(await screen.findByText(', 3 in batches Google partly refused')).toBeInTheDocument();
  });

  it('shows a section error but still renders the other sections', async () => {
    const body = payload();
    body.google.serving = { error: 'Google serving check failed' };
    reply(body);
    render(<AdsHealthCard />);
    expect(await screen.findByText('Google serving check failed')).toBeInTheDocument();
    expect(screen.getByText('All ads approved.')).toBeInTheDocument();
    expect(screen.getByText('Change number 1')).toBeInTheDocument();
  });

  it('offers Show all only past 10 timeline rows', async () => {
    reply(payload({ timeline: Array.from({ length: 12 }, (_, i) => change(i + 1)) }));
    render(<AdsHealthCard />);
    expect(await screen.findByText('Change number 10')).toBeInTheDocument();
    expect(screen.queryByText('Change number 11')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    expect(screen.getByText('Change number 12')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Load" })).not.toBeInTheDocument();
  });

  it('says Google Ads is not connected', async () => {
    reply(payload({ google: { configured: false, serving: null, disapprovals: null, uploadCheck: null } }));
    render(<AdsHealthCard />);
    expect(await screen.findByText('Google Ads is not connected.')).toBeInTheDocument();
    expect(screen.getByText(/Meta: 108 sent/)).toBeInTheDocument();
  });

  it('a failed read says so and retries', async () => {
    reply({ error: 'boom' }, 500);
    render(<AdsHealthCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Ad health could not load: The server had a problem. Try again.');
    reply(payload());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Campaign paused')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders Search safeguards and Click quality campaign invalid-click totals', async () => {
    const body = payload({
      clickQuality: {
        windowDays: 30,
        campaigns: [
          { id: '1', name: 'Test Search Campaign', status: 'active', clicks: 30, invalidClicks: 10, invalidClickRatePct: 25, daysWithData: 7, daysTotal: 7 },
        ],
      },
    });
    body.google.hygiene = {
      checked: 1,
      allOk: false,
      campaigns: [{ id: '1', name: 'Test Search Campaign', ok: false, issues: ['Search Partners is ON'] }],
    };
    reply(body);
    render(<AdsHealthCard />);
    expect(await screen.findByText('Search safeguards')).toBeInTheDocument();
    expect(screen.getByText('Search Partners is ON')).toBeInTheDocument();
    expect(screen.getByText('Click quality')).toBeInTheDocument();
    expect(screen.getByText('10 invalid / 40 total (25%)')).toBeInTheDocument();
    expect(screen.getByText('(7 of 30 days synced)')).toBeInTheDocument();
  });

  it('renders Repeat paid-click IPs with badges and Copy IP', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    reply(payload({
      paidClicks: {
        windowDays: 7,
        repeatIps: [
          {
            ipBucket: '198.51.100.42',
            distinctClicks: 3,
            verifiedClicks: 2,
            unverifiedClicks: 1,
            hasWebdriver: true,
            isMobileHint: true,
            becameLead: true,
            lastSeenAt: '2026-12-17T18:00:00.000Z',
          },
        ],
      },
    }));
    render(<AdsHealthCard />);
    expect(await screen.findByText('Repeat clicks, last 7 days')).toBeInTheDocument();
    expect(screen.getByText('198.51.100.42')).toBeInTheDocument();
    expect(screen.getByText('Became lead')).toBeInTheDocument();
    expect(screen.getByText('Mobile device (may share carrier IP)')).toBeInTheDocument();
    expect(screen.getByText('Automated browser')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy IP' }));
    expect(writeText).toHaveBeenCalledWith('198.51.100.42');
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('shows Copy failed instead of Copied when clipboard write rejects', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    reply(payload({
      paidClicks: {
        windowDays: 7,
        repeatIps: [
          {
            ipBucket: '198.51.100.42',
            distinctClicks: 2,
            verifiedClicks: 1,
            unverifiedClicks: 1,
            hasWebdriver: false,
            isMobileHint: false,
            becameLead: false,
            lastSeenAt: '2026-12-17T18:00:00.000Z',
          },
        ],
      },
    }));
    render(<AdsHealthCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy IP' }));
    expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
  });
});
