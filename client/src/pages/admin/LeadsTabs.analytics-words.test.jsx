// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimatesPageV2 from './EstimatesPageV2';

vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

const overview = {
  avgSpeedToLead: 51019, // 35 days, 10 hours and 19 minutes
  openUnansweredCount: 37,
  speedToLeadSince: '2026-07-01T04:00:00.000Z',
  medianResponseTime: 12,
  recentMedianResponseTime: 185,
};
const lost = { reasons: [{ reason: 'no_response', count: 4 }, { reason: 'moved_away', count: 1 }] };

const mountAnalytics = () => render(
  <MemoryRouter initialEntries={['/admin/pipeline?tab=leads&leadsTab=analytics']}><EstimatesPageV2 /></MemoryRouter>,
);

beforeEach(() => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    const body = path.includes('/analytics/overview') ? overview
      : path.includes('/analytics/lost') ? lost
        : path.includes('/admin/leads?') ? { leads: [], total: 0 }
          : path.includes('/admin/estimates') ? { estimates: [] } : {};
    const answer = { ok: true, status: 200, json: async () => body };
    return { ...answer, clone: () => answer };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Leads analytics in plain words', () => {
  it('shows a long wait in days and hours, not as a clock past 24 hours', async () => {
    mountAnalytics();
    expect(await screen.findByText('35 d 10 h')).toBeInTheDocument();
    expect(screen.getByText('37 waiting since 7/1 · Needs work')).toBeInTheDocument();
    expect(screen.getByText('12 min')).toBeInTheDocument();
    expect(screen.getByText('7-day: 3 h 5 min')).toBeInTheDocument();
    expect(screen.queryByText('850:19:00')).toBeNull();
  });

  it('names each lost reason in words, never as a stored code', async () => {
    mountAnalytics();
    expect(await screen.findByText('No response')).toBeInTheDocument();
    expect(screen.getByText('moved away')).toBeInTheDocument();
    expect(screen.queryByText('no_response')).toBeNull();
  });
});
