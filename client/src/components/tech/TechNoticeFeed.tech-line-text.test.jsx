// @vitest-environment jsdom
// A text to the tech's own Twilio line (tech-line.js → tech_line_sms) renders
// as a kept card: sender, body, an X to dismiss — never the 5-minute timer.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechNoticeFeed from './TechNoticeFeed';

const TEXT = {
  id: 'n-text', type: 'tech_line_sms', message: 'server message', created_at: '2026-09-08T18:41:00Z',
  payload: { headline: 'Text on your line', customer_name: 'Maria Ruiz', from: '+19415550199', body: 'Gate code is 4412, dog is friendly', media_count: 0 },
};
const PHOTOS = {
  id: 'n-photos', type: 'tech_line_sms', message: 'server message', created_at: '2026-09-08T18:42:00Z',
  payload: { headline: 'Text on your line', customer_name: '(941) 555-0199', from: '+19415550199', body: '', media_count: 2 },
};

function stubFeed(notifications) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (!init.method) return { ok: true, json: async () => ({ notifications }) };
    return { ok: true, json: async () => ({}) };
  }));
  return calls;
}

describe('TechNoticeFeed — tech line text card', () => {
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

  it('shows who texted and what they said; a photos-only text names the media', async () => {
    stubFeed([TEXT, PHOTOS]);
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    const cards = await screen.findAllByTestId('tech-line-text');
    expect(cards).toHaveLength(2);
    // newest first
    expect(cards[0]).toHaveTextContent('(941) 555-0199');
    expect(cards[0]).toHaveTextContent('2 photos');
    expect(cards[1]).toHaveTextContent('Text on your line');
    expect(cards[1]).toHaveTextContent('Maria Ruiz');
    expect(cards[1]).toHaveTextContent('Gate code is 4412, dog is friendly');
  });

  // Owner 2026-12-24: a card that went away says so, with Undo (useNoticeUndo.jsx).
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
  it('the X says what was cleared, and Undo brings the card back', async () => {
    const calls = stubFeed([TEXT]);
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect(screen.getByRole('status')).toHaveTextContent('Cleared: Maria Ruiz');
    expect(screen.queryByTestId('tech-line-text')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByTestId('tech-line-text')).toBeInTheDocument();
    expect(calls).toContainEqual({ url: expect.stringContaining('/api/tech/notifications/n-text/restore'), method: 'POST' });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('a text somebody answered says so; one joined by the customer\'s next text does not', async () => {
    const feed = [TEXT];
    stubFeed(feed);
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    await screen.findByTestId('tech-line-text');
    feed.splice(0, 1, { ...TEXT, id: 'n-next' });
    await poll();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    feed.length = 0;
    await poll();
    expect(await screen.findByText('Cleared: Maria Ruiz, answered')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('a text somebody answered says so even when another customer texts at the same moment', async () => {
    const feed = [TEXT];
    stubFeed(feed);
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    await screen.findByTestId('tech-line-text');
    feed.splice(0, 1, { ...TEXT, id: 'n-other', payload: { ...TEXT.payload, customer_name: 'Sam Ortiz', from: '+19415550177' } });
    await poll();
    expect(await screen.findByText('Cleared: Maria Ruiz, answered')).toBeInTheDocument();
  });

  it('Undo waits for the X to land, so the close cannot arrive after it', async () => {
    const calls = stubFeed([TEXT]);
    const served = global.fetch;
    let land;
    vi.stubGlobal('fetch', vi.fn((url, init) => (String(url).endsWith('/dismiss')
      ? new Promise((resolve) => { land = () => resolve({ ok: true, json: async () => ({}) }); }) : served(url, init))));
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const restores = () => calls.filter(({ url }) => url.endsWith('/restore'));
    expect(restores()).toHaveLength(0);
    await act(async () => { land(); });
    expect(await screen.findByTestId('tech-line-text')).toBeInTheDocument();
    expect(restores()).toHaveLength(1);
  });

  it.each([[true, 'lands'], [false, 'fails']])('a card closed while another one\'s Undo is on its way keeps its own line when that Undo lands: %s (%s)', async (ok) => {
    const second = { ...TEXT, id: 'n-other', payload: { ...TEXT.payload, customer_name: 'Sam Ortiz', from: '+19415550177' } };
    stubFeed([TEXT, second]);
    const served = global.fetch;
    let answer;
    vi.stubGlobal('fetch', vi.fn((url, init) => (String(url).endsWith('/restore')
      ? new Promise((resolve) => { answer = () => resolve({ ok, status: ok ? 200 : 500, json: async () => ({}) }); }) : served(url, init))));
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Dismiss' }))[0]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    const line = screen.getByText(/^Cleared: /).textContent;
    await act(async () => { answer(); });
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  // Reply (C17): the server names the visit (reply_visit_id) only for the tech's own visit when
  // the phone on file texted; Reply sends from the tech's own line through POST /tech/line/sms.
  const LINE = { line: { number: '+19413529161', formatted: '(941) 352-9161', label: 'Tech line' } };
  const VISIT = { id: 'svc-1', date: '2026-09-08', status: 'confirmed', customerName: 'Maria Ruiz' };
  const REPLYABLE = { ...TEXT, payload: { ...TEXT.payload, reply_visit_id: 'svc-1' }, visits: [VISIT] };

  it('Reply texts back from the tech\'s line through the visit the card names; the X and the page wait for the send', async () => {
    stubFeed([REPLYABLE]);
    let finishSend;
    const request = vi.fn(() => new Promise((resolve) => { finishSend = resolve; }));
    const onReplySending = vi.fn();
    render(<TechNoticeFeed techLine={LINE} request={request} onReplySending={onReplySending} />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    expect(screen.getByTestId('line-text-compose')).toHaveTextContent('Text from your line (941) 352-9161');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Be there in 10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(request).toHaveBeenCalledWith('/tech/line/sms', {
      method: 'POST', body: JSON.stringify({ scheduledServiceId: 'svc-1', body: 'Be there in 10', replyToNoticeId: 'n-text' }),
    });
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    expect(onReplySending).toHaveBeenLastCalledWith(true);
    await act(async () => { finishSend({ ok: true }); });
    expect(await screen.findByText('Sent.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).not.toBeDisabled();
    // An open compose with no send in flight does not hold the page.
    expect(onReplySending).toHaveBeenLastCalledWith(false);
  });

  // Pre-push audit P1: the feed shows two kept cards; newer cards must not unmount an open Reply.
  it('newer cards keep an open Reply on screen with its draft and its send in flight', async () => {
    let feed = [REPLYABLE];
    vi.stubGlobal('fetch', vi.fn(async (_url, init = {}) => (init.method
      ? { ok: true, json: async () => ({}) }
      : { ok: true, json: async () => ({ notifications: feed }) })));
    let finishSend;
    const request = vi.fn(() => new Promise((resolve) => { finishSend = resolve; }));
    render(<TechNoticeFeed techLine={LINE} request={request} />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Draft reply' } });

    const newer = (id, minute) => ({ ...TEXT, id, created_at: `2026-09-08T18:${minute}:00Z`, payload: { ...TEXT.payload, body: `Newer ${id}` } });
    feed = [newer('n-2', 50), newer('n-3', 51), REPLYABLE];
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getAllByTestId('tech-line-text')).toHaveLength(3);
    expect(screen.getByLabelText('Message')).toHaveValue('Draft reply');

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    feed = [newer('n-4', 52), newer('n-2', 50), newer('n-3', 51), REPLYABLE];
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeInTheDocument();
    await act(async () => { finishSend({ ok: true }); });
    expect(await screen.findByText('Sent.')).toBeInTheDocument();
  });

  // Pre-push audit P1: the server feed (20 rows, or a dismiss on another device) can stop listing the card.
  it('a poll that no longer lists the card keeps it while the Reply is open; the next poll after Close removes it', async () => {
    let feed = [REPLYABLE];
    vi.stubGlobal('fetch', vi.fn(async (_url, init = {}) => (init.method
      ? { ok: true, json: async () => ({}) }
      : { ok: true, json: async () => ({ notifications: feed }) })));
    render(<TechNoticeFeed techLine={LINE} request={vi.fn()} />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Draft reply' } });

    feed = [];
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('tech-line-text')).toBeInTheDocument();
    expect(screen.getByLabelText('Message')).toHaveValue('Draft reply');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('tech-line-text')).not.toBeInTheDocument();
  });

  it.each([
    ['the tech holds no line', REPLYABLE, null],
    ['the line could not be checked', REPLYABLE, { unknown: true }],
    ['the card names no visit', TEXT, LINE],
    ['the visit is no longer this technician\'s', { ...REPLYABLE, visits: undefined }, LINE],
  ])('no Reply when %s', async (_label, card, techLine) => {
    stubFeed([card]);
    render(<TechNoticeFeed techLine={techLine} request={vi.fn()} />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByTestId('tech-line-text')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument();
  });

  it('stays until the X (dismiss); the reminder timer never marks it read', async () => {
    const calls = stubFeed([TEXT]);
    render(<TechNoticeFeed />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByTestId('tech-line-text')).toBeInTheDocument();

    await act(async () => { vi.advanceTimersByTime(6 * 60 * 1000); });
    expect(screen.getByTestId('tech-line-text')).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/read'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('tech-line-text')).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/n-text/dismiss'))).toBe(true);
  });

  it('renders on-site text card with Reply targeting replyToNoticeId and never falls back to raw phone digits', async () => {
    const onsiteCard = {
      id: 'n-onsite', type: 'tech_line_sms', message: 'Text from Sarah Agent · Listing agent: Gate is open', created_at: '2026-12-15T18:45:00Z',
      payload: {
        headline: 'On-site contact text', customer_name: 'Sarah Agent · Listing agent',
        body: 'Gate is open', media_count: 0, reply_visit_id: 'svc-onsite', reply_target: 'onsite',
      },
      visits: [{ ...VISIT, id: 'svc-onsite' }],
    };
    stubFeed([onsiteCard]);
    const request = vi.fn(async () => ({ success: true }));
    render(<TechNoticeFeed techLine={LINE} request={request} />, { wrapper: MemoryRouter });
    await act(async () => { await Promise.resolve(); });
    const card = await screen.findByTestId('tech-line-text');
    expect(card).toHaveTextContent('On-site contact text');
    expect(card).toHaveTextContent('Sarah Agent · Listing agent');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(screen.getByTestId('line-text-compose')).toHaveTextContent('Reply to Sarah Agent · Listing agent from your line (941) 352-9161');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'On my way in' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    expect(request).toHaveBeenCalledWith('/tech/line/sms', {
      method: 'POST',
      body: JSON.stringify({ scheduledServiceId: 'svc-onsite', body: 'On my way in', replyToNoticeId: 'n-onsite' }),
    });
  });
});
