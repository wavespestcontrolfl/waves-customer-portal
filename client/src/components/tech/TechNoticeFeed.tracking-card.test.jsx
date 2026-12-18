// @vitest-environment jsdom
// codex P1 (pre-push audit, feat/noshow-tracking-recut-20260911): a
// follow_through_tracking notification (no-show-detector.js) reaching this
// feed must actually render — not silently occupy a slot with no card —
// and, like a visit card, must never auto-dismiss.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechNoticeFeed from './TechNoticeFeed';

function notification(type, payload, id = `n-${type}`) {
  return { id, type, message: 'server message', payload, created_at: '2026-09-08T18:41:00Z' };
}

const STAGE1 = notification('follow_through_tracking', {
  stage: 1,
  visit_id: 'svc-1',
  customer_name: 'Customer One',
  service_type: 'Quarterly Pest Control',
  when: 'Thu Sep 10, 9–11 AM',
  promised_window: { start_at: '2026-09-10T13:00:00.000Z', end_at: '2026-09-10T15:00:00.000Z' },
}, 'n-track-1');
STAGE1.message = 'No En Route recorded. The promised arrival window ends at 11 AM.';
const STAGE2 = notification('follow_through_tracking', {
  stage: 2,
  visit_id: 'svc-2',
  customer_name: 'Customer Two',
  when: 'Thu Sep 10, 9–11 AM',
  promised_window: { start_at: '2026-09-10T13:00:00.000Z', end_at: '2026-09-10T15:00:00.000Z' },
}, 'n-track-2');
STAGE2.message = 'The promised window ended over 30 minutes ago; no arrival is recorded.';

function stubFeed(notifications, { failPosts = false } = {}) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (!init.method) return { ok: true, json: async () => ({ notifications }) };
    if (failPosts) return { ok: false, status: 503, text: async () => 'down' };
    return { ok: true, json: async () => ({}) };
  }));
  return calls;
}

describe('TechNoticeFeed — missing-tracking cards', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders a stage-1 tracking card with the server message, service subline, and a Got it dismiss', async () => {
    stubFeed([STAGE1]);
    render(<TechNoticeFeed />);
    await act(async () => { await Promise.resolve(); });

    const card = await screen.findByTestId('tracking-notice');
    expect(card).toHaveTextContent('Window ending soon');
    expect(card).toHaveTextContent('No En Route recorded. The promised arrival window ends at 11 AM.');
    // Identifies the visit — a tech with more than one open stop can't tell
    // which one a bare stage message is about (codex P1).
    expect(card).toHaveTextContent('Customer One');
    expect(card).toHaveTextContent('Quarterly Pest Control · Thu Sep 10, 9–11 AM');
    expect(screen.getByRole('button', { name: 'Got it' })).toBeInTheDocument();
    expect(screen.queryByTestId('tracking-notice-actions')).not.toBeInTheDocument();
  });

  it('renders 1-tap actions when resolveTrackingActions returns them, and hides them on stale/unmatched cards', async () => {
    const onQuickMove = vi.fn();
    const onMessage = vi.fn();
    const onEnRoute = vi.fn();
    const onOpenStop = vi.fn();
    stubFeed([STAGE1, STAGE2]);
    const resolveTrackingActions = vi.fn((n) => (
      n.id === STAGE1.id ? { onQuickMove, onMessage, onEnRoute, onOpenStop } : null
    ));
    render(<TechNoticeFeed resolveTrackingActions={resolveTrackingActions} />);
    await act(async () => { await Promise.resolve(); });

    const cards = await screen.findAllByTestId('tracking-notice');
    expect(cards).toHaveLength(2);
    // Stage 2 ranks ahead of Stage 1 inside the cap; Stage 2 resolver returned null -> only Got it.
    expect(cards[0]).toHaveTextContent('Arrival check needed');
    expect(cards[0].querySelector('[data-testid="tracking-notice-actions"]')).toBeNull();
    // Stage 1 has all 4 action buttons.
    fireEvent.click(screen.getByRole('button', { name: 'Quick Move' }));
    fireEvent.click(screen.getByRole('button', { name: 'Message' }));
    fireEvent.click(screen.getByRole('button', { name: 'En Route' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open stop' }));
    expect(onQuickMove).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onEnRoute).toHaveBeenCalledTimes(1);
    expect(onOpenStop).toHaveBeenCalledTimes(1);
  });

  it('does not auto-dismiss a stage-2 card after the 5-minute reminder timer', async () => {
    stubFeed([STAGE2]);
    render(<TechNoticeFeed />);
    await act(async () => { await Promise.resolve(); });
    await screen.findByTestId('tracking-notice');

    await act(async () => { vi.advanceTimersByTime(5 * 60 * 1000 + 1000); await Promise.resolve(); });
    expect(screen.getByTestId('tracking-notice')).toBeInTheDocument();
  });

  it('"Got it" dismisses it and posts the dismiss endpoint', async () => {
    const calls = stubFeed([STAGE1], { failPosts: false });
    render(<TechNoticeFeed />);
    await act(async () => { await Promise.resolve(); });
    await screen.findByTestId('tracking-notice');

    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('tracking-notice')).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.url.includes(`${STAGE1.id}/dismiss`))).toBe(true);
  });

  // codex P1: follow_through_tracking shared the same "sort purely by
  // recency" bucket + MAX_VISIT_CARDS(2) cap as routine visit/tech-line
  // cards, so two newer routine cards could push a stage-2 tracking card
  // (needs an arrival check right now) into the "more notices" summary,
  // hidden until the tech happens to clear the routine ones. Tracking
  // cards must outrank routine cards inside the cap.
  it('a stage-2 tracking card outranks two newer routine visit cards and still renders inside the cap', async () => {
    const trackingStage2 = notification('follow_through_tracking',
      { stage: 2, customer_name: 'Customer Two', when: 'Thu Sep 10, 9–11 AM' }, 'n-track-older');
    trackingStage2.message = 'The promised window ended over 30 minutes ago; no arrival is recorded.';
    trackingStage2.created_at = '2026-09-08T18:00:00Z';
    const newerVisitA = notification('visit_assigned', { headline: 'Routine A visit', service_type: 'Pest control' }, 'n-visit-a');
    newerVisitA.created_at = '2026-09-08T18:30:00Z';
    const newerVisitB = notification('visit_assigned', { headline: 'Routine B visit', service_type: 'Pest control' }, 'n-visit-b');
    newerVisitB.created_at = '2026-09-08T18:40:00Z';

    stubFeed([trackingStage2, newerVisitA, newerVisitB]);
    render(<TechNoticeFeed />);
    await act(async () => { await Promise.resolve(); });

    const card = await screen.findByTestId('tracking-notice');
    expect(card).toHaveTextContent('The promised window ended over 30 minutes ago; no arrival is recorded.');
    // MAX_VISIT_CARDS is 2: the tracking card plus the single newest
    // routine card render; the older-by-creation routine card is the one
    // pushed into the hidden summary, not the tracking card.
    expect(screen.getAllByTestId('visit-notice')).toHaveLength(1);
    expect(screen.getByTestId('visit-notice')).toHaveTextContent('Routine B visit');
    expect(screen.getByTestId('visit-notice-more')).toHaveTextContent('1 more notice');
  });
});
