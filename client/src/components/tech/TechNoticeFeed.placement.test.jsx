// @vitest-environment jsdom
// Owner 2026-10-05 (phone screenshots): notices must never cover the page.
// On the Today overview every card sits in the page flow; away from Today no
// card shows, and one line points to Today.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechNoticeFeed from './TechNoticeFeed';

const now = () => new Date().toISOString();
const n = (id, type, payload = {}, message = 'server message') => ({ id, type, message, payload, created_at: now() });
const FEED = [
  n('n-v1', 'visit_assigned', { headline: 'New visit on your route', customer_name: 'Ruiz', service_type: 'Pest Control', when: 'Thu 9 AM' }),
  n('n-v2', 'visit_cancelled', { headline: 'Visit cancelled', customer_name: 'Ruiz', service_type: 'Pest Control', when: 'Thu 9 AM' }),
  n('n-v3', 'visit_rescheduled', { headline: 'Visit moved', customer_name: 'Ruiz', service_type: 'Pest Control', previous_when: 'Thu 9 AM', when: 'Fri 1 PM' }),
  n('n-text', 'tech_line_sms', { customer_name: 'Ruiz', body: 'Gate is open' }),
  n('n-photo', 'customer_visit_photos', { scheduled_date: '2099-01-05' }, 'A customer sent photos'),
  n('n-track', 'follow_through_tracking', { stage: 1, customer_name: 'Ruiz' }, 'Window underway'),
  n('n-nudge', 'tech_open_visit_nudge', {}, '2 visits still open'),
  n('n-storm', 'storm_watch_alert', { job_id: 'job-1', city: 'Bradenton' }),
];

function stubFeed(notifications) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (!init.method) return { ok: true, json: async () => ({ notifications }) };
    return { ok: true, json: async () => ({}) };
  }));
  return calls;
}

function mount(props) {
  return render(<MemoryRouter initialEntries={['/admin/today/tools']}><Routes>
    <Route path="/admin/today" element={<div>Today page</div>} />
    <Route path="/admin/today/tools" element={<TechNoticeFeed {...props} />} />
  </Routes></MemoryRouter>);
}

describe('TechNoticeFeed placement', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'tech-token');
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

  it.each(['offline', 'failed', 'stalled'])('hides only stale wins if the next poll is %s', async (reason) => {
    stubFeed([n('w', 'tech_win', { headline: 'Estimate accepted' }), FEED[3]]);
    mount({ placement: 'page' });
    await screen.findByRole('article', { name: 'Estimate accepted' });
    if (reason === 'offline') fireEvent(window, new Event('offline'));
    else {
      if (reason === 'failed') fetch.mockResolvedValue({ ok: false, status: 503 });
      else fetch.mockImplementation(() => new Promise(() => {}));
      await act(async () => { await vi.advanceTimersByTimeAsync(reason === 'failed' ? 11000 : 21000); });
    }
    expect(screen.queryByRole('article', { name: 'Estimate accepted' })).toBeNull();
    expect(screen.getByText(FEED[3].payload.body)).toBeInTheDocument();
  });

  it('keeps a private milestone dismissible while the scoreboard is off', async () => {
    const calls = stubFeed([n('w', 'tech_win', { headline: 'Google review credited', scoreboard: false })]);
    mount({ placement: 'page' });
    const card = await screen.findByRole('article', { name: 'Google review credited' });
    expect(within(card).queryByRole('link')).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Got it' }));
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/w/dismiss'))).toBe(true);
    expect(card).not.toBeInTheDocument();
  });

  it('shows one milestone at a time, including when several arrive together', async () => {
    stubFeed([n('a', 'tech_win', { headline: 'Review credited' }), n('b', 'scoreboard_win', { headline: 'Tier reached' })]);
    mount({ placement: 'page' });
    await screen.findByTestId('notice-stack');
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByTestId('visit-notice-more')).toHaveTextContent('1 more notice');
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.queryByTestId('visit-notice-more')).toBeNull();
  });

  it('promotes a delayed banner when the next poll updates its timestamp', async () => {
    const earlier = { ...n('w', 'tech_win', { headline: 'Estimate accepted' }), created_at: '2027-01-08T10:00:00Z' };
    const other = { ...n('r', 'tech_win', { headline: 'Review credited' }), created_at: '2027-01-08T11:00:00Z' };
    stubFeed([other, earlier]);
    mount({ placement: 'page' });
    await screen.findByText('Review credited');
    stubFeed([{ ...earlier, type: 'scoreboard_win', created_at: '2027-01-08T12:00:00Z' }, other]);
    await act(async () => { await vi.advanceTimersByTimeAsync(11000); });
    expect(screen.getByText('Estimate accepted')).toBeInTheDocument();
  });

  it('defers milestones while Today shows inline schedule changes and keeps customer messages', async () => {
    const win = n('w', 'tech_win', { headline: 'Estimate accepted' });
    stubFeed([win, FEED[0], FEED[3]]);
    const page = mount({ inlineScheduleChanges: true });
    expect(await screen.findByTestId('tech-line-text')).toBeInTheDocument();
    expect(screen.queryByText('Estimate accepted')).toBeNull();
    page.unmount();
    stubFeed([win]);
    mount({ inlineScheduleChanges: true });
    expect(await screen.findByText('Estimate accepted')).toBeInTheDocument();
  });

  it('protects the unsent text when a milestone arrives', async () => {
    const text = { ...FEED[3], payload: { ...FEED[3].payload, reply_visit_id: 'svc-1' } };
    stubFeed([n('w', 'tech_win', { headline: 'Estimate accepted', scoreboard: true }), text]);
    mount({ placement: 'page', techLine: { line: { number: '+19415550100', formatted: '(941) 555-0100' } }, request: vi.fn() });
    await screen.findByRole('link', { name: 'View scoreboard' });
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Draft' } });
    expect(screen.queryByRole('link', { name: 'View scoreboard' })).toBeNull();
    expect(screen.getByLabelText('Message')).toHaveValue('Draft');
  });

  it('holds scoreboard navigation while a customer reply is sending', async () => {
    stubFeed([n('w', 'scoreboard_win', { headline: 'Estimate accepted', scoreboard: true })]);
    mount({ placement: 'page', navigationBusy: true });
    expect(await screen.findByText('Estimate accepted')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View scoreboard' })).not.toBeInTheDocument();
  });

  it('puts customer texts and visits ahead of a milestone and links to the live scoreboard', async () => {
    stubFeed([n('w', 'scoreboard_win', { headline: 'Estimate accepted', scoreboard: true }), FEED[3], FEED[0]]);
    mount({ placement: 'page' });
    await screen.findByTestId('tech-line-text');
    expect(screen.getByTestId('visit-notice')).toBeInTheDocument();
    expect(screen.queryByText('Estimate accepted')).toBeNull();
    fireEvent.click(within(screen.getByTestId('visit-notice')).getByRole('button', { name: 'Got it' }));
    expect(await screen.findByRole('link', { name: 'View scoreboard' })).toHaveAttribute('href', '/admin/timetracking?tab=scoreboard');
  });

  it('Today overview: every card renders in the page flow (no overlay), with the caps and summary lines', async () => {
    stubFeed(FEED);
    mount({ placement: 'page' });
    const stack = await screen.findByTestId('notice-stack');
    expect(stack).toHaveAttribute('data-placement', 'page');
    expect(stack.style.position).toBe('');
    expect(stack.style.zIndex).toBe('');
    expect(stack.style.maxHeight).toBe('');
    expect(stack.style.overflowY).toBe('');
    // MAX_VISIT_CARDS (2) of the seven kept cards show; the rest are summarized.
    expect(within(stack).getAllByRole('button', { name: 'Got it' })).toHaveLength(2);
    expect(screen.getByTestId('visit-notice-more')).toHaveTextContent('5 more notices');
    expect(screen.getByText(/Storm watch/)).toBeInTheDocument();
    expect(screen.queryByTestId('notices-on-today')).not.toBeInTheDocument();
    // No card wrapper floats or carries a pointer-events overlay.
    for (const card of stack.children) expect(card.style.pointerEvents).toBe('');
  });

  it('Today overview: Review options on a storm card still reaches onStormReview', async () => {
    stubFeed([FEED[7]]);
    const onStormReview = vi.fn();
    mount({ placement: 'page', onStormReview });
    fireEvent.click(await screen.findByRole('button', { name: 'Review options' }));
    expect(onStormReview).toHaveBeenCalledWith({ job_id: 'job-1', city: 'Bradenton' });
  });

  it('Tools, More and an open visit: no card shows; the notices are one "N notices on Today" line', async () => {
    const calls = stubFeed(FEED);
    mount({ placement: 'elsewhere' });
    const line = await screen.findByTestId('notices-on-today');
    expect(screen.queryByTestId('notice-stack')).not.toBeInTheDocument();
    for (const id of ['visit-notice', 'photo-notice', 'tech-line-text', 'tracking-notice', 'tech-open-visits', 'visit-notice-more']) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
    expect(screen.queryByText(/Storm watch/)).not.toBeInTheDocument();
    expect(line).toHaveTextContent('8 notices on Today');
    expect(line).toHaveAttribute('href', '/admin/today');
    // Waiting notices stay unread: the 5-minute auto-dismiss never touches them.
    await act(async () => { vi.advanceTimersByTime(6 * 60 * 1000); });
    expect(calls.filter((c) => c.method === 'POST' && /n-(storm|v1|photo)/.test(c.url))).toEqual([]);
    fireEvent.click(line);
    expect(await screen.findByText('Today page')).toBeInTheDocument();
  });

  it('the line is singular for one notice, absent for none, and held while a visit action is in flight', async () => {
    stubFeed([FEED[2]]);
    const mounted = mount({ placement: 'elsewhere', navigationBusy: true });
    const line = await screen.findByTestId('notices-on-today');
    expect(line).toHaveTextContent(/^1 notice on Today$/);
    expect(line).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(line);
    expect(screen.queryByText('Today page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('notice-stack')).not.toBeInTheDocument();
    mounted.unmount();
    stubFeed([]);
    mount({ placement: 'elsewhere' });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('notices-on-today')).not.toBeInTheDocument();
  });
});
