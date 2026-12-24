// @vitest-environment jsdom
/**
 * PPC -> Routes "Active budget holds" card. A manual hold still steers a live
 * Google budget, so the card shows every active hold, asks before releasing
 * one, and says so when its read fails. The 7-day rule's editor is gone.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdsGapRulePanel from './AdsGapRulePanel';

function json(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

const HELD = {
  id: 'camp-1', campaign_name: 'Test Search Campaign', budget_mode: 'stop', daily_budget_current: 0.05, daily_budget_base: 5,
  hold: { mode: 'stop', until: '2026-11-06', set_at: '2026-10-30T15:00:00Z', set_by: 'tech-1' },
};

// What the server sends while GATE_ADS_GAP_RULE is on: the rule's settings and window ride along with the campaigns.
function rulePayload(campaigns) {
  return {
    mode: 'live',
    settings: { weekday_limit: 8, saturday_limit: 5, sunday_limit: 2, window_days: 7, run_at_open: 10, stop_below_open: 4 },
    window: { start: '2026-10-30', end: '2026-11-05', days: [], total_open: 12, total_limit: 13, total_stops: 7 },
    decision: { mode: 'base', reason: 'Open stops are at or above the run threshold.' },
    campaigns,
    last_run: null,
  };
}

let calls;
function route(handlers) {
  calls = [];
  globalThis.fetch = vi.fn((url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = handlers[`${method} ${url.replace(/^.*\/api/, '')}`];
    return handler ? handler() : json({ error: 'unexpected' }, 500);
  });
}
const sent = (method) => calls.filter((c) => c.method === method);

describe('AdsGapRulePanel', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'test-token');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('renders nothing when the rule is off and no hold is active (404)', async () => {
    route({ 'GET /admin/ads/gap-rule': () => json({ error: 'gap_rule_off' }, 404) });
    const { container } = render(<AdsGapRulePanel />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the rule is on and no campaign is held', async () => {
    route({ 'GET /admin/ads/gap-rule': () => json(rulePayload([{ ...HELD, hold: null }])) });
    const { container } = render(<AdsGapRulePanel />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('a failed read says so, never looks like "no holds", and retries', async () => {
    let answer = () => json({ error: 'boom' }, 500);
    route({ 'GET /admin/ads/gap-rule': () => answer() });
    render(<AdsGapRulePanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Budget holds did not load.');

    // While the retry is out the error stays: an empty card would read as "no holds".
    let release;
    answer = () => new Promise((resolve) => { release = () => resolve(json(rulePayload([HELD]))); });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert')).toHaveTextContent('Budget holds did not load.');

    release();
    expect(await screen.findByText('Held off until Nov 6')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a network error says so too', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline')));
    render(<AdsGapRulePanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Budget holds did not load.');
  });

  it('shows only the held campaigns and never the 7-day rule editor, even while the rule is on', async () => {
    route({
      'GET /admin/ads/gap-rule': () =>
        json(rulePayload([HELD, { ...HELD, id: 'camp-2', campaign_name: 'Automatic Campaign', hold: null }])),
    });
    render(<AdsGapRulePanel />);
    expect(await screen.findByText('Active budget holds')).toBeInTheDocument();
    expect(screen.getByText('Test Search Campaign')).toBeInTheDocument();
    expect(screen.getByText('Held off until Nov 6')).toBeInTheDocument();
    expect(screen.getByText('Budget now $0.05/day (full budget $5.00/day)')).toBeInTheDocument();
    expect(screen.queryByText('Automatic Campaign')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Weekday limit')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Keep ads off until this date' })).not.toBeInTheDocument();
  });

  it('shows a hold that keeps ads on, while the rule is off', async () => {
    const heldOn = { ...HELD, budget_mode: 'base', daily_budget_current: 5, hold: { ...HELD.hold, mode: 'base' } };
    route({ 'GET /admin/ads/gap-rule': () => json({ mode: 'off', settings: null, window: null, decision: null, campaigns: [heldOn], last_run: null }) });
    render(<AdsGapRulePanel />);
    expect(await screen.findByText('Held on until Nov 6')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to automatic' })).toBeInTheDocument();
  });

  // Releasing can put the full budget back on Google at once (server: DELETE /campaigns/:id/hold).
  it('asks before releasing a hold, then sends DELETE and reads the card and the tab again', async () => {
    const onHoldChanged = vi.fn();
    route({
      'GET /admin/ads/gap-rule': () => json(rulePayload([HELD])),
      'DELETE /admin/ads/campaigns/camp-1/hold': () => json({ hold: null }),
    });
    render(<AdsGapRulePanel onHoldChanged={onHoldChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to automatic' }));
    expect(
      await screen.findByText('Release the hold on Test Search Campaign? Its Google Ads budget can go back up to $5.00/day.'),
    ).toBeInTheDocument();
    expect(sent('DELETE')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Release hold' }));
    await waitFor(() => expect(sent('DELETE')).toHaveLength(1));
    await waitFor(() => expect(sent('GET')).toHaveLength(2));
    await waitFor(() => expect(onHoldChanged).toHaveBeenCalledTimes(1));
  });

  it('sends nothing when the release is cancelled', async () => {
    route({ 'GET /admin/ads/gap-rule': () => json(rulePayload([HELD])) });
    render(<AdsGapRulePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to automatic' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Release hold' })).not.toBeInTheDocument());
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(screen.getByText('Held off until Nov 6')).toBeInTheDocument();
  });

  it('shows the server message when the release is refused and keeps the hold on screen', async () => {
    route({
      'GET /admin/ads/gap-rule': () => json(rulePayload([HELD])),
      'DELETE /admin/ads/campaigns/camp-1/hold': () => json({ error: 'Google refused the budget change' }, 502),
    });
    render(<AdsGapRulePanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Back to automatic' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Release hold' }));
    expect(await screen.findByText('Google refused the budget change')).toBeInTheDocument();
    expect(screen.getByText('Held off until Nov 6')).toBeInTheDocument();
    expect(sent('GET')).toHaveLength(1);
  });
});
