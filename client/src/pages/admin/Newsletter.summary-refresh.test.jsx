// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import NewsletterPage from './NewsletterPage';

vi.mock('./EmailAutomationsPanelV2', () => ({ default: () => <div>Automations</div> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const response = (data, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  json: async () => data,
});

it('clears History loading when a queued poll supersedes History re-entry', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let reads = 0;
  let finishForeground;
  const read = (n) => ({ sends: [{ id: 'send-1', subject: `Synthetic read ${n}`, status: 'sent', recipient_count: 10, delivered_count: 10 }], counts: { sent: 1 } });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    let data = {};
    if (path.endsWith('/sends')) {
      reads += 1;
      if (reads === 2) {
        // Focus arrives after the foreground request starts, before its loading render.
        window.dispatchEvent(new Event("focus"));
        return new Promise((resolve) => { finishForeground = resolve; });
      }
      data = read(reads);
    }
    return { ok: true, json: async () => data };
  }));
  render(<MemoryRouter><NewsletterPage /></MemoryRouter>);
  await screen.findByText('Synthetic read 1');
  fireEvent.click(screen.getByRole('button', { name: 'Automations', exact: true }));
  fireEvent.click(screen.getByRole('button', { name: 'History', exact: true }));
  await waitFor(() => expect(finishForeground).toBeTypeOf('function'));
  await screen.findByText('Synthetic read 3');
  await act(async () => { finishForeground({ ok: true, json: async () => read(2) }); });
  expect(screen.getByText('Synthetic read 3')).toBeInTheDocument();
  fireEvent(window, new Event("focus"));
  await screen.findByText('Synthetic read 4');
});

// Audit 2026-10-30 NEWS-03 / NEWS-08: History kept its mount-time rows while
// the page refreshed /sends, and a failed read looked like "No campaigns yet".
const historySend = (overrides = {}) => ({
  id: 'send-1',
  subject: 'Synthetic weekly issue',
  status: 'sending',
  recipient_count: 10,
  delivered_count: 0,
  ...overrides,
});

it('History shows the refreshed delivery status while the tab stays open', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let sendsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends')) {
      sendsReads += 1;
      const send = sendsReads === 1
        ? historySend()
        : historySend({ status: 'sent', delivered_count: 10, opened_count: 4, sent_at: '2026-10-27T10:05:00.000Z', rates: { openRate: 0.4 } });
      return response({ sends: [send], counts: { [send.status]: 1 } });
    }
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage /></MemoryRouter>);
  expect(await screen.findByText('Sending…')).toBeInTheDocument();
  fireEvent(window, new Event('focus'));
  expect(await screen.findByText('Oct 27, 2026')).toBeInTheDocument();
  expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  expect(screen.getByText('4 of 10 opened')).toBeInTheDocument();
});

it('History shows a failed read with retry instead of an empty list', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let sendsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends')) {
      sendsReads += 1;
      if (sendsReads === 1) return response({ error: 'Synthetic outage' }, { ok: false, status: 503 });
      return response({ sends: [historySend({ status: 'sent' })], counts: { sent: 1 } });
    }
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage /></MemoryRouter>);
  expect(await screen.findByText('Campaigns could not be loaded.')).toBeInTheDocument();
  expect(screen.queryByText(/No campaigns yet/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Synthetic weekly issue')).toBeInTheDocument();
  expect(screen.queryByText('Campaigns could not be loaded.')).not.toBeInTheDocument();
});

it('History keeps the last rows through a failed refresh and marks them out of date', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let sendsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends')) {
      sendsReads += 1;
      if (sendsReads === 2) return response({ error: 'Synthetic outage' }, { ok: false, status: 503 });
      return response({ sends: [historySend({ status: 'sent' })], counts: { sent: 1 } });
    }
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage /></MemoryRouter>);
  expect(await screen.findByText('Synthetic weekly issue')).toBeInTheDocument();
  fireEvent(window, new Event('focus'));
  expect(await screen.findByText('Campaigns could not be refreshed. This list may be out of date.')).toBeInTheDocument();
  expect(screen.getByText('Synthetic weekly issue')).toBeInTheDocument();
});

it('a failed read of a campaign record shows an error with retry instead of loading forever', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let detailReads = 0;
  const abSend = historySend({ status: 'sent', subject_b: 'Synthetic subject B', delivered_count: 10 });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends/send-1')) {
      detailReads += 1;
      if (detailReads === 1) return response({ error: 'Synthetic outage' }, { ok: false, status: 503 });
      return response({ variantStats: { a: { delivered: 5, opened: 2 }, b: { delivered: 5, opened: 1 } } });
    }
    if (path.endsWith('/sends')) return response({ sends: [abSend], counts: { sent: 1 } });
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic weekly issue/ }));
  const record = await screen.findByRole('dialog', { name: 'Synthetic weekly issue' });
  expect(await within(record).findByText('The rest of this campaign could not be loaded.')).toBeInTheDocument();
  expect(within(record).queryByText('Loading…')).not.toBeInTheDocument();
  fireEvent.click(within(record).getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(detailReads).toBe(2));
  expect(await within(record).findByText('Synthetic subject B')).toBeInTheDocument();
  expect(within(record).queryByText('The rest of this campaign could not be loaded.')).not.toBeInTheDocument();
});

it('History re-reads campaigns when it opens, so a draft saved since the last read is listed', async () => {
  localStorage.setItem('waves_admin_token', 'fixture');
  let saved = false;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends')) {
      return response(saved
        ? { sends: [historySend({ status: 'draft', subject: 'Synthetic saved draft' })], counts: { draft: 1 } }
        : { sends: [], counts: {} });
    }
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=subscribers']}><NewsletterPage /></MemoryRouter>);
  await screen.findByRole('button', { name: 'History' });
  saved = true; // e.g. a draft saved after the page's last read
  fireEvent.click(screen.getByRole('button', { name: 'History' }));
  expect(await screen.findByText('Synthetic saved draft')).toBeInTheDocument();
  expect(screen.queryByText(/No campaigns yet/)).not.toBeInTheDocument();
});

it.each(['/admin/newsletter', '/admin/newsletter?tab=dashboard'])('%s opens History, without the three figures that sat above it', async (link) => {
  localStorage.setItem('waves_admin_token', 'fixture');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).split('?')[0];
    if (path.endsWith('/sends')) {
      return response({
        sends: [historySend({ status: 'scheduled' }), historySend({ id: 'send-2', status: 'sent', delivered_count: 10, opened_count: 4 })],
        counts: { sent: 1, scheduled: 2 },
      });
    }
    return response({});
  }));
  render(<MemoryRouter initialEntries={[link]}><NewsletterPage /></MemoryRouter>);
  await screen.findAllByText('Synthetic weekly issue');
  expect(screen.getAllByText('Synthetic weekly issue')).toHaveLength(2);
  for (const gone of ['Last open rate', 'most recent send', 'queued sends', 'active list']) {
    expect(screen.queryByText(gone)).not.toBeInTheDocument();
  }
  expect(fetch.mock.calls.filter(([url]) => String(url).includes('/subscribers'))).toEqual([]);
});
