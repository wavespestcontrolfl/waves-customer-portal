// @vitest-environment jsdom
// The bell as an inbox (owner 2026-12-24): filters, Later, and "Cleared" with Undo (hooks/useBellInbox.js).
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NotificationBell from '../NotificationBell';
import { holdBellText } from '../../lib/adminBellText';

const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const row = (id, title, over = {}) => ({ id, category: 'billing', title, body: `${title} body`, link: '/admin/invoices', created_at: new Date().toISOString(), read_at: null, version: `v-${id}`, metadata: {}, ...over });
const token = (role) => `h.${btoa(JSON.stringify({ role })).replace(/=+$/, '')}.s`;
let feed;
let inbox;
let calls;
let refuse;

const show = async (role = 'admin') => {
  localStorage.setItem('waves_admin_token', token(role));
  render(<NotificationBell type="admin" />);
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  await screen.findByText('Alert one');
};
const tab = (name) => screen.getByRole('tab', { name });
const cleared = { id: 'c1', title: 'Leads \u2014 New lead', resolution: 'Answered by email', done_at_token: 'T1', metadata: { area: 'Leads' }, customer: { id: 'k', name: 'Kim Example' } };

beforeEach(() => {
  calls = []; refuse = {};
  feed = { all: [row('a', 'Alert one'), row('b', 'Alert two')], money: [row('b', 'Alert two')], next: {} };
  inbox = { counts: { all: 2, people: 0, money: 1, visits: 0 }, cleared: null };
  global.fetch = vi.fn(async (raw, { method = 'GET', body } = {}) => {
    const url = new URL(String(raw), 'http://x');
    const path = url.pathname.replace(/^.*\/admin\/notifications/, '');
    calls.push([method, path + url.search, body && JSON.parse(body)]);
    if (refuse[path]) return answer({ error: 'x' }, refuse[path]);
    if (path === '/inbox') return answer(inbox);
    if (path === '/unread-count') return answer({ count: 2 });
    if (method === 'PUT' && path.endsWith('/later')) { feed.all = feed.all.filter((n) => !path.includes(`/${n.id}/`)); return answer({ until: '2099-01-02T13:00:00.000Z' }); }
    if (method !== 'GET') return answer({ success: true });
    const group = url.searchParams.get('group') || 'all';
    if (url.searchParams.get('before')) return answer({ notifications: [row('z', 'Older alert')], next: null });
    const whole = Number(url.searchParams.get('limit')) > 30 && feed.next[group]; // enough for the second page too
    return answer({ notifications: [...(feed[group] || []), ...(whole ? [row('z', 'Older alert')] : [])], next: whole ? null : feed.next[group] || null });
  });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
const did = (method, path) => calls.filter(([m, p]) => m === method && p === path);

it('filters the list, shows how many each filter holds, and pages inside the filter', async () => {
  feed.next.money = 'CUR';
  await show();
  await waitFor(() => expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['All2', 'People', 'Money1', 'Visits']));
  fireEvent.click(tab(/Money/));
  await waitFor(() => expect(screen.queryByText('Alert one')).toBeNull());
  expect(await screen.findByText('Alert two')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(await screen.findByText('Older alert')).toBeInTheDocument();
  expect(calls.at(-1)[1]).toBe('?limit=30&group=money&before=CUR');
  fireEvent.click(tab(/All/));
  expect(screen.getByText('Alert one')).toBeInTheDocument();
});

it('a quiet refresh keeps every page a filter has loaded', async () => {
  feed.next.money = 'CUR';
  feed.money = Array.from({ length: 30 }, (_, i) => row(`m${i}`, `Bill ${i}`));
  await show();
  await waitFor(() => tab(/Money/));
  fireEvent.click(tab(/Money/));
  fireEvent.click(await screen.findByRole('button', { name: 'Load' }));
  await screen.findByText('Older alert');
  fireEvent.click(screen.getAllByRole('button', { name: 'Later' })[0]);
  await waitFor(() => expect(did('GET', '?limit=31&group=money')).toHaveLength(1));
  expect(await screen.findByText('Older alert')).toBeInTheDocument();
  // Another filter starts at its first page.
  fireEvent.click(tab(/Visits/));
  await waitFor(() => expect(did('GET', '?limit=30&group=visits')).not.toHaveLength(0));
});

it('a refresh already on its way waits for a text being written on a filtered row', async () => {
  inbox.cleared = cleared;
  await show();
  await waitFor(() => tab(/Money/));
  fireEvent.click(tab(/Money/));
  await waitFor(() => expect(screen.queryByText('Alert one')).toBeNull());
  await screen.findByText('Alert two');
  const served = global.fetch;
  let land;
  global.fetch = vi.fn((url, init) => (String(url).includes('group=money') ? new Promise((resolve) => { land = () => resolve(answer({ notifications: [], next: null })); }) : served(url, init)));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(land).toBeDefined());
  const release = holdBellText();
  await act(async () => { land(); });
  release();
  expect(screen.getByText('Alert two')).toBeInTheDocument();
});

it('says a filter did not load, and tries again', async () => {
  await show();
  await waitFor(() => tab(/Money/));
  refuse[''] = 500;
  fireEvent.click(tab(/Money/));
  const retry = await screen.findByRole('button', { name: /retry|try again/i });
  delete refuse[''];
  fireEvent.click(retry);
  expect(await screen.findByText('Alert two')).toBeInTheDocument();
});

it('Later hides the row, says when it is back, and Undo returns it', async () => {
  await show();
  fireEvent.click(screen.getAllByRole('button', { name: 'Later' })[0]);
  await waitFor(() => expect(screen.queryByText('Alert one')).toBeNull());
  expect(did('PUT', '/a/later')[0][2]).toEqual({ version: 'v-a' });
  expect(screen.getByText('Back tomorrow at 8 AM')).toBeInTheDocument();
  feed.all.unshift(row('a', 'Alert one'));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByText('Alert one')).toBeInTheDocument();
  expect(did('DELETE', '/a/later')).toHaveLength(1);
  expect(screen.queryByText(/^Back/)).toBeNull();
});

it.each([[409, 'That alert changed'], [500, 'Couldn\u2019t put that off']])('a Later refused with %s keeps the row and says why', async (status, words) => {
  refuse['/a/later'] = status;
  await show();
  fireEvent.click(screen.getAllByRole('button', { name: 'Later' })[0]);
  expect(await screen.findByText(new RegExp(words))).toBeInTheDocument();
  expect(screen.getByText('Alert one')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});

it('names the alert that cleared and why, and Undo reopens that exact close', async () => {
  inbox.cleared = cleared;
  await show();
  expect(await screen.findByText('Cleared: Kim Example, answered by email')).toBeInTheDocument();
  inbox.cleared = null;
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(screen.queryByText(/^Cleared/)).toBeNull());
  expect(did('PUT', '/c1/reopen')[0][2]).toEqual({ doneAt: 'T1' });
});

it('without a customer the line uses the alert\'s own title, once', async () => {
  inbox.cleared = { ...cleared, customer: undefined, resolution: null };
  await show();
  expect(await screen.findByText('Cleared: New lead')).toBeInTheDocument();
});

it('a technician\'s bell has no filters, no Later and reads no inbox', async () => {
  await show('technician');
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Later' })).toBeNull();
  expect(did('GET', '/inbox')).toEqual([]);
});

it('an alert shows what the owner already decided about that customer', async () => {
  feed.all[0].ownerSaid = ['Dec 24, owner said about invoice A-1: "hold these for now" (do not charge)'];
  await show();
  expect(screen.getAllByText(/hold these for now/)).toHaveLength(1);
});

it('an SOS that says where the phone was has a Map button, and no other alert has', async () => {
  feed.all = [
    row('a', 'Alert one', { metadata: { place: { lat: 27.3364, lng: -82.5307, accuracy: 8 } } }),
    row('b', 'Alert two', { metadata: { place: { lat: 'javascript:x', lng: 1 } } }),
  ];
  await show();
  const map = screen.getByRole('link', { name: 'Map' });
  expect(map).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=27.3364,-82.5307');
  expect(map).toHaveAttribute('target', '_blank');
});

it('opens again on the alerts it had, locked until they are read again', async () => {
  await show();
  fireEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
  let settle;
  const quick = global.fetch;
  global.fetch = vi.fn((url, options) => (/notifications\?limit=30$/.test(String(url)) ? new Promise((resolve) => { settle = resolve; }) : quick(url, options)));
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  const old = screen.getByText('Alert one');
  expect(old.closest('fieldset')).toBeDisabled();
  expect(screen.queryByText(/^Loading/)).toBeNull();
  await act(async () => settle(answer({ notifications: [row('a', 'Alert one'), row('n', 'Alert new')], next: null })));
  expect(screen.getByText('Alert one')).toBe(old);
  expect(old.closest('fieldset')).toBeEnabled();
  expect(screen.getByText('Alert new')).toBeInTheDocument();
  expect(screen.queryByText('Alert two')).toBeNull();
});

it('does not show the alerts it had when they cannot be read again', async () => {
  await show();
  fireEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
  const quick = global.fetch;
  global.fetch = vi.fn((url, options) => (/notifications\?limit=30$/.test(String(url)) ? Promise.resolve(answer({ error: 'x' }, 500)) : quick(url, options)));
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  expect(await screen.findByText("Notifications couldn't be loaded.")).toBeInTheDocument();
  expect(screen.queryByText('Alert one')).toBeNull();
});
