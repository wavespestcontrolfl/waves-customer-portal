// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NewsletterPage from './NewsletterPage';

vi.mock('./EmailAutomationsPanelV2', () => ({ default: () => <div>Automation companion</div> }));

const response = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
const event = (n, more = {}) => ({ id: `event-${n}`, title: `Event ${n}`, adminStatus: 'pending', ...more });
const range = (from, count) => Array.from({ length: count }, (_, i) => event(from + i));
const FIRST_PAGE = range(0, 100);
const pages = (query) => response({ events: query.get('offset') === '100' ? range(100, 3) : FIRST_PAGE, counts: {} });

// `inbox(query, options, n)` answers the n-th read of the Events list.
function stubInbox(inbox) {
  const reads = [];
  const fetchMock = vi.fn((url, options = {}) => {
    const [route, search] = String(url).split('?');
    if (route.endsWith('/events/inbox')) {
      const query = new URLSearchParams(search);
      reads.push(Object.fromEntries(query));
      return Promise.resolve(inbox(query, options, reads.length));
    }
    if (route.endsWith('/subscribers')) return Promise.resolve(response({ subscribers: [], counts: {}, total: 0 }));
    if (route.endsWith('/sends')) return Promise.resolve(response({ sends: [], counts: {} }));
    return Promise.resolve(response({}));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, reads };
}

const openEvents = () => render(
  <MemoryRouter initialEntries={['/admin/newsletter?tab=events']}><NewsletterPage /></MemoryRouter>,
);
const row = (title) => screen.getByText(title).closest('tr');
const tick = (title) => fireEvent.click(within(row(title)).getByRole('checkbox'));
const bulk = (count, name) => within(screen.getByText(`${count} selected`).parentElement).getByRole('button', { name });
const sent = (fetchMock, suffix) => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith(suffix))
  .map(([, options]) => JSON.parse(options.body));
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Newsletter events list', () => {
  beforeEach(() => {
    localStorage.setItem('waves_admin_token', 'synthetic-token');
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('clears the ticks at once when the queue changes, so no bulk button acts on rows that are gone', async () => {
    const { reads } = stubInbox((query, options, n) => (n === 1
      ? response({ events: range(0, 2), counts: {} })
      : new Promise(() => {})));
    openEvents();
    await screen.findByText('Event 0');
    tick('Event 0');
    tick('Event 1');
    expect(screen.getByText('2 selected')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'approved' }));
    await screen.findByText('Loading events...');
    expect(screen.queryByText('2 selected')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Merge 2' })).not.toBeInTheDocument();
    expect(reads[1]).toMatchObject({ status: 'approved' });
  });

  it('says the list could not be read instead of saying no events match', async () => {
    stubInbox((query, options, n) => (n === 1
      ? response({ error: 'relation "events_raw" does not exist' }, false, 500)
      : response({ events: range(0, 1), counts: {} })));
    openEvents();
    expect(await screen.findByText('Events could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText('No events match the current filters.')).not.toBeInTheDocument();
    expect(screen.queryByText(/relation/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Event 0')).toBeInTheDocument();
    expect(screen.queryByText('Events could not be loaded.')).not.toBeInTheDocument();
  });

  it('loads the next page under the rows shown, keeps the ticks, and offers no more after a short page', async () => {
    const { reads } = stubInbox(pages);
    openEvents();
    await screen.findByText('Event 0');
    tick('Event 0');

    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    expect(await screen.findByText('Event 102')).toBeInTheDocument();
    expect(screen.getByText('Event 0')).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load' })).not.toBeInTheDocument();
    expect(reads.map((read) => read.offset)).toEqual([undefined, '100']);
  }, 30_000);

  it('loads the next page of the search that was applied, not of text typed since', async () => {
    const { reads } = stubInbox(pages);
    openEvents();
    await screen.findByText('Event 0');
    const box = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.change(box, { target: { value: 'fair' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(reads).toHaveLength(2));
    await screen.findByText('Event 0');

    fireEvent.change(box, { target: { value: 'boat parade' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await screen.findByText('Event 102');
    expect(reads[2]).toMatchObject({ q: 'fair', offset: '100' });
  }, 30_000);

  it('reads every page shown again in place after an action, and the timer leaves a long list alone', async () => {
    let release;
    const { reads } = stubInbox((query, options, n) => (n === 3
      ? new Promise((resolve) => { release = () => resolve(pages(query)); })
      : pages(query)));
    openEvents();
    await screen.findByText('Event 0');
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await screen.findByText('Event 102');

    fireEvent(window, new Event('online'));
    await settle();
    expect(reads).toHaveLength(2);

    fireEvent.click(within(row('Event 101')).getByRole('button', { name: 'Approve' }));
    await screen.findByText('Event updated.');
    await waitFor(() => expect(reads).toHaveLength(3));
    expect(screen.getByText('Event 0')).toBeInTheDocument();
    expect(screen.queryByText('Loading events...')).not.toBeInTheDocument();

    release();
    await waitFor(() => expect(reads).toHaveLength(4));
    expect(reads.slice(2).map((read) => read.offset)).toEqual([undefined, '100']);
    expect(screen.getByText('Event 102')).toBeInTheDocument();
  }, 30_000);

  it('drops a yes when a ticked event changed while the question was open, and says so', async () => {
    let rows = range(0, 2);
    const { fetchMock } = stubInbox(() => response({ events: rows, counts: {} }));
    openEvents();
    await screen.findByText('Event 0');
    tick('Event 0');
    tick('Event 1');
    fireEvent.click(bulk(2, 'Reject'));
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(question).toHaveTextContent('Reject 2 selected events?');

    rows = [event(0, { adminStatus: 'approved' }), event(1)];
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(within(row('Event 0')).getByText('approved')).toBeInTheDocument());

    fireEvent.click(within(question).getByRole('button', { name: 'Reject events' }));
    expect(await screen.findByText('The selected events changed while you were asked. Nothing was done.')).toBeInTheDocument();
    expect(sent(fetchMock, '/events/bulk-action')).toEqual([]);
  });

  it('drops a merge yes when a ticked event was renamed while the question was open', async () => {
    let rows = range(0, 2);
    const { fetchMock } = stubInbox(() => response({ events: rows, counts: {} }));
    openEvents();
    await screen.findByText('Event 0');
    tick('Event 0');
    tick('Event 1');
    fireEvent.click(screen.getByRole('button', { name: 'Merge 2' }));
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(question).toHaveTextContent('Keep "Event 0" and merge 1 duplicate into it?');

    rows = [event(0), event(1, { title: 'A different event' })];
    fireEvent(window, new Event('online'));
    await screen.findByText('A different event');

    fireEvent.click(within(question).getByRole('button', { name: 'Merge events' }));
    expect(await screen.findByText('The selected events changed while you were asked. Nothing was done.')).toBeInTheDocument();
    expect(sent(fetchMock, '/events/merge')).toEqual([]);
  });

  it('keeps the question through a re-read that changed nothing, and the yes then counts', async () => {
    const { fetchMock, reads } = stubInbox(() => response({ events: range(0, 2), counts: {} }));
    openEvents();
    await screen.findByText('Event 0');
    tick('Event 0');
    tick('Event 1');
    fireEvent.click(bulk(2, 'Reject'));
    const question = await screen.findByRole('dialog', { name: 'Confirmation' });

    fireEvent(window, new Event('online'));
    await waitFor(() => expect(reads.length).toBeGreaterThan(1));
    await settle();

    fireEvent.click(within(question).getByRole('button', { name: 'Reject events' }));
    await waitFor(() => expect(sent(fetchMock, '/events/bulk-action')).toEqual([{ action: 'reject', ids: ['event-0', 'event-1'] }]));
  });
});
