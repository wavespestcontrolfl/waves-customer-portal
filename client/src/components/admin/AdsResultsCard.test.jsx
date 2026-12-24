// @vitest-environment jsdom
/**
 * Ads -> Dashboard "Ad results" card. Campaign lines add the days up; a click opens the per-day view; a bad reply
 * shows a muted line, never a crash.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdsResultsCard, { rollUp } from './AdsResultsCard';

const zero = {
  spend: 0, clicks: 0, leads: 0, calls: 0, booked: 0, paid_customers: 0, plan_customers: 0, one_time_customers: 0,
  paid90: 0, cancels: 0, customers: [],
};
const rows = [
  { ...zero, date: '2026-10-01', campaign_id: 'a', campaign: 'Test Campaign A', platform: 'google_ads', spend: 10, leads: 2, paid_customers: 1, plan_customers: 1, paid90: 40 },
  { ...zero, date: '2026-10-02', campaign_id: 'a', campaign: 'Test Campaign A', platform: 'google_ads', spend: 5, leads: 1 },
  { ...zero, date: '2026-10-01', campaign_id: null, campaign: '(no campaign)', platform: 'google_lsa', leads: 3, one_time_customers: 1, paid_customers: 1 },
];

function reply(body, status = 200) {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })),
  );
}

afterEach(() => cleanup());

describe('rollUp', () => {
  it('adds a campaign days up and puts the highest spend first', () => {
    const groups = rollUp(rows);
    expect(groups.map((g) => g.campaign)).toEqual(['Test Campaign A', '(no campaign)']);
    expect(groups[0].total).toMatchObject({ spend: 15, leads: 3, paid_customers: 1, paid90: 40 });
    expect(groups[0].days.map((d) => d.date)).toEqual(['2026-10-02', '2026-10-01']);
  });

  it('sums staff response timing across days, keeps platform grouping, and refuses partial sums on lead-bearing days', () => {
    const mixed = [
      { ...zero, date: '2026-10-01', campaign_id: 'c1', campaign: 'Search Core', platform: 'google_ads', spend: 50, leads: 3, response: { within: 2, later: 1, noContact: 0, unknown: 0, withinMinutes: 15 } },
      { ...zero, date: '2026-10-02', campaign_id: 'c1', campaign: 'Search Core', platform: 'google_ads', spend: 20, leads: 0, response: null },
      { ...zero, date: '2026-10-01', campaign_id: 'c2', campaign: 'Display Mix', platform: 'google_ads', spend: 40, leads: 2, response: { within: 1, later: 0, noContact: 1, unknown: 0, withinMinutes: 15 } },
      { ...zero, date: '2026-10-02', campaign_id: 'c2', campaign: 'Display Mix', platform: 'google_ads', spend: 10, leads: 1, response: null },
      { ...zero, date: '2026-10-01', campaign_id: null, campaign: '(no campaign)', platform: 'google_ads', spend: 5, leads: 1, response: { within: 0, later: 1, noContact: 0, unknown: 0, withinMinutes: 15 } },
      { ...zero, date: '2026-10-01', campaign_id: null, campaign: '(no campaign)', platform: 'google_lsa', spend: 4, leads: 2, response: { within: 0, later: 0, noContact: 1, unknown: 1, withinMinutes: 15 } },
    ];
    const groups = rollUp(mixed);
    expect(groups.map((g) => g.key)).toEqual(['c1', 'c2', 'none:google_ads', 'none:google_lsa']);
    expect(groups[0].total.response).toEqual({ within: 2, later: 1, noContact: 0, unknown: 0, withinMinutes: 15 });
    expect(groups[1].total.response).toBeNull();
    expect(groups[2].total.response).toEqual({ within: 0, later: 1, noContact: 0, unknown: 0, withinMinutes: 15 });
    expect(groups[3].total.response).toEqual({ within: 0, later: 0, noContact: 1, unknown: 1, withinMinutes: 15 });
  });
});

describe('AdsResultsCard', () => {
  it('names the source of an unlinked line and omits retired rain columns', async () => {
    const twoCampaigns = [
      ...rows,
      { ...zero, date: '2026-10-01', campaign_id: 'b', campaign: 'Test Campaign B', platform: 'google_ads', spend: 1 },
    ];
    reply({ period: '90d', since: 'x', until: 'y', rows: twoCampaigns, totals: zero });
    render(<AdsResultsCard />);
    await screen.findByText('Test Campaign B');
    expect(screen.getByRole('button', { name: 'Show days for (no campaign) · Google LSA' })).toBeInTheDocument();
    expect(screen.queryByText('Rain days')).toBeNull();
  });

  it('shows campaign lines and opens the per-day view', async () => {
    reply({ period: '90d', since: '2026-10-01', until: '2026-12-29', rows, totals: { ...zero, spend: 15, leads: 6 } });
    render(<AdsResultsCard />);
    await screen.findByText('Test Campaign A');
    expect(globalThis.fetch.mock.calls[0][0]).toContain('/admin/ads/results?period=90d');
    expect(screen.queryByText('Oct 1, 2026')).toBeNull();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show days for Test Campaign A' }));
    expect(screen.getByText('Oct 1, 2026')).toBeInTheDocument();
  });

  it('gives each step as a share of the one before, and only a count when the step is bigger', async () => {
    const row = (campaign_id, campaign, counts) => ({ ...zero, date: '2026-10-01', campaign_id, campaign, platform: 'google_ads', ...counts });
    reply({ rows: [
      row('a', 'Steady', { spend: 9, clicks: 200, leads: 40, booked: 20, paid_customers: 15 }),
      row('b', 'Calls only', { spend: 1, clicks: 0, leads: 12, booked: 14, paid_customers: 7 }),
    ], totals: zero });
    render(<AdsResultsCard />);
    await screen.findByText('Steady');
    const values = (label) => screen.getAllByText(label, { selector: 'li *' }).map((name) => name.closest('li').textContent.replace(label, ''));
    expect(values('Leads').slice(0, 2)).toEqual(['40 · 20% of clicks', '12']);
    expect(values('Booked').slice(0, 2)).toEqual(['20 · 50% of leads', '14']);
    expect(values('Paid').slice(0, 2)).toEqual(['15 · 75% of booked', '7 · 50% of booked']);
  });

  it('a slow old reply never replaces the newer period', async () => {
    let finishOld;
    const oldBody = new Promise((resolve) => { finishOld = resolve; });
    const newRows = [{ ...zero, date: '2026-10-01', campaign_id: 'n', campaign: 'Newer Campaign', platform: 'google_ads' }];
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: () => oldBody })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ rows: newRows, totals: zero }) });
    render(<AdsResultsCard />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await screen.findByText('Newer Campaign');
    finishOld({ rows, totals: zero });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Test Campaign A')).toBeNull();
    expect(screen.getByText('Newer Campaign')).toBeInTheDocument();
  });

  it('shows empty state when a period has no spend or leads', async () => {
    reply({ period: '30d', since: 'x', until: 'y', rows: [], totals: zero });
    render(<AdsResultsCard />);
    expect(await screen.findByText('No ad spend or leads in this period.')).toBeInTheDocument();
  });

  it('asks again when the period changes', async () => {
    reply({ period: '90d', since: 'x', until: 'y', rows, totals: zero });
    render(<AdsResultsCard />);
    await screen.findByText('Test Campaign A');
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await waitFor(() => expect(globalThis.fetch.mock.calls.at(-1)[0]).toContain('period=30d'));
  });

  it('a failed read says so and retries', async () => {
    reply({ error: 'x' }, 500);
    render(<AdsResultsCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Ad results could not load: HTTP 500');
    reply({ period: '90d', since: 'x', until: 'y', rows, totals: zero });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Test Campaign A')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders staff response timing alongside booked and collected 90d, including daily detail and platform grouping', async () => {
    const reportRows = [
      {
        ...zero,
        date: '2026-10-01', campaign_id: 's1', campaign: 'Search Local', platform: 'google_ads',
        spend: 120, leads: 4, booked: 2, paid90: 325,
        response: { within: 2, later: 1, noContact: 0, unknown: 1, withinMinutes: 15 },
      },
      {
        ...zero,
        date: '2026-10-02', campaign_id: 's1', campaign: 'Search Local', platform: 'google_ads',
        spend: 80, leads: 2, booked: 1, paid90: 125,
        response: { within: 0, later: 0, noContact: 1, unknown: 1, withinMinutes: 15 },
      },
      {
        ...zero,
        date: '2026-10-01', campaign_id: null, campaign: '(no campaign)', platform: 'google_lsa',
        spend: 30, leads: 2, booked: 1, paid90: 90,
        response: { within: 0, later: 0, noContact: 2, unknown: 0, withinMinutes: 15 },
      },
      {
        ...zero,
        date: '2026-10-01', campaign_id: null, campaign: '(no campaign)', platform: 'facebook',
        spend: 10, leads: 0, booked: 0, paid90: 0,
        response: null,
      },
    ];
    const totals = {
      ...zero,
      spend: 240, leads: 8, booked: 4, paid90: 540,
      response: { within: 2, later: 1, noContact: 3, unknown: 2, withinMinutes: 15 },
    };
    reply({ period: '90d', since: '2026-10-01', until: '2026-12-29', rows: reportRows, totals });
    render(<AdsResultsCard />);
    await screen.findByText('Search Local');

    expect(screen.getByText(/net payments and deposits after refunds, from lead day through day 90/i)).toBeInTheDocument();
    expect(screen.getByText(/First staff contact excludes automation/i)).toBeInTheDocument();

    const searchRow = screen.getByRole('button', { name: 'Show days for Search Local' }).parentElement;
    expect(within(searchRow).getByText('$450.00')).toBeInTheDocument();
    expect(within(searchRow).getByText('Within 15m: 2 · Later: 1')).toBeInTheDocument();
    expect(within(searchRow).getByText('None verified: 1 · Unknown: 2')).toBeInTheDocument();

    const lsaRow = screen.getByRole('button', { name: 'Show days for (no campaign) · Google LSA' }).parentElement;
    expect(within(lsaRow).getByText('$90.00')).toBeInTheDocument();
    expect(within(lsaRow).getByText('Within 15m: 0 · Later: 0')).toBeInTheDocument();
    expect(within(lsaRow).getByText('None verified: 2 · Unknown: 0')).toBeInTheDocument();

    const fbRow = screen.getByRole('button', { name: 'Show days for (no campaign) · Facebook' }).parentElement;
    expect(within(fbRow).getByText('No leads')).toBeInTheDocument();

    const totalsRow = screen.getByText('All campaigns').parentElement;
    expect(within(totalsRow).getByText('$540.00')).toBeInTheDocument();
    expect(within(totalsRow).getByText('Within 15m: 2 · Later: 1')).toBeInTheDocument();
    expect(within(totalsRow).getByText('None verified: 3 · Unknown: 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show days for Search Local' }));
    const oct2Row = screen.getByText('Oct 2, 2026').parentElement;
    expect(within(oct2Row).getByText('$125.00')).toBeInTheDocument();
    expect(within(oct2Row).getByText('Within 15m: 0 · Later: 0')).toBeInTheDocument();
    expect(within(oct2Row).getByText('None verified: 1 · Unknown: 1')).toBeInTheDocument();
  });

  it('shows timing unavailable when a lead-bearing day lacks response data without treating missing days as zeros', async () => {
    const partialRows = [
      {
        ...zero,
        date: '2026-10-01', campaign_id: 'p1', campaign: 'Partial Timing', platform: 'google_ads',
        spend: 50, leads: 2, booked: 1, paid90: 150,
        response: { within: 2, later: 0, noContact: 0, unknown: 0, withinMinutes: 15 },
      },
      {
        ...zero,
        date: '2026-10-02', campaign_id: 'p1', campaign: 'Partial Timing', platform: 'google_ads',
        spend: 25, leads: 1, booked: 0, paid90: 0,
        response: null,
      },
    ];
    reply({ period: '90d', since: '2026-10-01', until: '2026-12-29', rows: partialRows, totals: { ...zero, spend: 75, leads: 3, booked: 1, paid90: 150, response: null } });
    render(<AdsResultsCard />);
    await screen.findByText('Partial Timing');

    const campaignRow = screen.getByRole('button', { name: 'Show days for Partial Timing' }).parentElement;
    expect(within(campaignRow).getByText('Timing unavailable')).toBeInTheDocument();
    expect(within(campaignRow).queryByText(/Within 15m:/)).toBeNull();

    const totalsRow = screen.getByText('All campaigns').parentElement;
    expect(within(totalsRow).getByText('Timing unavailable')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show days for Partial Timing' }));
    const oct1Row = screen.getByText('Oct 1, 2026').parentElement;
    expect(within(oct1Row).getByText('Within 15m: 2 · Later: 0')).toBeInTheDocument();
    const oct2Row = screen.getByText('Oct 2, 2026').parentElement;
    expect(within(oct2Row).getByText('Timing unavailable')).toBeInTheDocument();
  });
});
