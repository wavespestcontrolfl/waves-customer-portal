// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { AnalyticsTab } from './staff/AnalyticsTab';

// The Analytics tab in the new look: each read-out is a card, figures are computed as before, colour marks a
// problem only, and the dates stay on screen while a new range loads. Synthetic figures only.
const ANALYTICS = {
  defaultLaborRate: 40,
  serviceTypeStats: [
    { svc_type: 'Quarterly pest', job_count: 12, avg_estimated: '30', avg_actual: '36' },
    { svc_type: 'Lawn', job_count: 4, avg_estimated: null, avg_actual: '20' },
  ],
  efficiencyByTech: [{ technician_id: 't1', tech_name: 'Sample Alpha', budget_minutes: 1800, shift_minutes: 2400, efficiency_pct: 45, jobs_with_budget: 9, jobs: 10 }],
  loadAhead: { weeks: [{ week_start: '2026-12-21', stops: 18, planned_minutes: 900 }], trailing: { weeks: 4, avg_job_minutes_per_week: 1500, avg_shift_minutes_per_week: 2400 } },
  // 4-week average weighted by shift hours: (1000 + 600) / ((1200 + 1200) / 60) = $40.00 a man-hour.
  rpmhByTech: [
    { technician_id: 't1', tech_name: 'Sample Alpha', week_start: '2026-12-14', avg_rpmh: '30', total_revenue: '600', total_shift_minutes: '1200' },
    { technician_id: 't1', tech_name: 'Sample Alpha', week_start: '2026-12-07', avg_rpmh: '50', total_revenue: '1000', total_shift_minutes: '1200' },
  ],
  overtimeTrend: [
    { tech_name: 'Sample Alpha', week_start: '2026-12-07', total_job_minutes: '600', total_shift_minutes: '1000', overtime_minutes: '0' },
    { tech_name: 'Sample Alpha', week_start: '2026-12-14', total_job_minutes: '800', total_shift_minutes: '1000', overtime_minutes: '420' },
    // An office week: no job, so it is not in the team's share.
    { tech_name: 'Sample Office', week_start: '2026-12-14', total_job_minutes: '0', total_shift_minutes: '2400', overtime_minutes: '0' },
  ],
};
const COMPARISON = [{ tech_name: 'Sample Alpha', svc_type: 'Quarterly pest', job_count: 12, avg_estimated: '30', avg_actual: '28' }];

function stubReads({ fail = false } = {}) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn((url) => {
    calls.push(String(url));
    if (fail) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'Analytics read failed' }) });
    const body = String(url).includes('/analytics/comparison') ? COMPARISON : ANALYTICS;
    return Promise.resolve({ ok: true, json: async () => body });
  }));
  return calls;
}

const card = (name) => screen.getByRole('region', { name });

describe('Staff Analytics tab', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    localStorage.setItem('waves_admin_token', 'synthetic-token');
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('shows each read-out as a card with the same figures', async () => {
    stubReads();
    render(<AnalyticsTab />);
    await screen.findByRole('region', { name: 'Actual vs estimated by service' });
    const pest = within(card('Actual vs estimated by service')).getByText('Quarterly pest').closest('tr');
    // 36 minutes against 30 is 6 over and 80% accurate; over the estimate reads red.
    expect(within(pest).getByText('+6')).toHaveClass('text-alert-fg');
    expect(within(pest).getByText('80%')).not.toHaveClass('text-warn-fg');
    const lawn = within(card('Actual vs estimated by service')).getByText('Lawn').closest('tr');
    expect(within(lawn).getAllByText('—')).toHaveLength(3);
    expect(within(card('Service time by tech')).getByText('-2 min')).not.toHaveClass('text-alert-fg');
    expect(within(card('Efficiency')).getByText('45%')).toHaveClass('text-alert-fg');
    expect(within(card('Booked ahead')).getByText(/Last 4 weeks averaged 25.0 job hours and 40.0 shift hours a week/)).toBeInTheDocument();
    const rpmh = within(card('Revenue per man-hour'));
    expect(rpmh.getByRole('columnheader', { name: 'vs $40 benchmark' })).toBeInTheDocument();
    expect(rpmh.getByText('$30.00')).toBeInTheDocument();
    expect(rpmh.getByText('$40.00')).toBeInTheDocument();
    expect(rpmh.getByText('Above benchmark')).toBeInTheDocument();
    expect(within(card('Utilization, last 12 weeks')).getByRole('img', { name: /over 2 weeks; latest 80%/ })).toBeInTheDocument();
    // Only the week with overtime is listed; 7 hours is high.
    const overtime = within(card('Weekly overtime'));
    expect(overtime.getAllByRole('row')).toHaveLength(2);
    expect(overtime.getByText('7.0')).toHaveClass('text-alert-fg');
    expect(overtime.getByText('High overtime')).toBeInTheDocument();
  });

  it('shows the latest week above the chart, and a tapped week in its place', async () => {
    stubReads();
    render(<AnalyticsTab />);
    await screen.findByRole('region', { name: 'Utilization, last 12 weeks' });
    const chart = card('Utilization, last 12 weeks');
    expect(within(chart).getByText('Week of Dec 14: 80%')).toBeInTheDocument();
    fireEvent.click(chart.querySelector('rect[data-week="2026-12-07"]'));
    expect(within(chart).getByText('Week of Dec 7: 60%')).toBeInTheDocument();
  });

  it('says plainly when analytics could not load, and Retry reads again', async () => {
    const calls = stubReads({ fail: true });
    render(<AnalyticsTab />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Analytics read failed');
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    const before = calls.length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(calls.length).toBe(before + 2));
  });

  it('keeps the dates on screen while a new range loads', async () => {
    const calls = stubReads();
    render(<AnalyticsTab />);
    await screen.findByRole('region', { name: 'Efficiency' });
    fireEvent.change(screen.getByLabelText('Start'), { target: { value: '2026-11-01' } });
    expect(screen.getByLabelText('Start')).toHaveValue('2026-11-01');
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    await screen.findByRole('region', { name: 'Efficiency' });
    expect(calls.some((u) => u.includes('startDate=2026-11-01'))).toBe(true);
  });
});
