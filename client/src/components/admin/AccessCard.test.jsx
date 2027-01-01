// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AccessCard, { CONNECTION_LOGOS } from './AccessCard';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import { CONNECTIONS } from '../../../../server/services/claude-access-areas';

afterEach(_resetAdminReadCacheForTests);

let server;
const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });
const area = (id, label, on = true) => ({ id, label, on });
const KEY = { id: 'k1', name: 'Default', cardsOnly: false, endsAt: null, lastUsedAt: null };

beforeEach(() => {
  server = { status: 200, phones: [], access: { on: true, changes: true, asksFirst: true, keys: [], areas: [area('money', 'Money'), area('staff', 'Staff', false)], connections: [area('stripe', 'Stripe'), area('twilio', 'Twilio', false)] }, sent: [] };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = String(url).replace('/api/admin', '');
    if (method !== 'GET') server.sent.push([method, path, body ? JSON.parse(body) : null]);
    if (method !== 'GET' && server.failsToSave) return reply(500);
    if (path === '/glasses/passes') return server.phones ? reply(200, { phones: server.phones }) : reply(404);
    if (path.startsWith('/glasses/passes/')) return reply(200, { ok: true });
    if (server.old && path.includes('/asking-keys')) return reply(404);
    if (['/claude-access/keys', '/claude-access/asking-keys'].includes(path)) {
      const { name } = JSON.parse(body);
      const cardsOnly = path.endsWith('/asking-keys');
      if (server.access.keys.some((key) => key.name === name)) return reply(409);
      server.access = { ...server.access, keys: [...server.access.keys, { ...KEY, id: `k${server.access.keys.length + 1}`, name, cardsOnly }] };
      return reply(200, { key: 'the-secret-key', access: server.access });
    }
    if (path.endsWith('/renew')) return reply(200, { key: 'the-renewed-key', access: server.access });
    if (method === 'DELETE') { server.access = { ...server.access, keys: server.access.keys.filter((key) => !path.endsWith(key.id)) }; return reply(200, server.access); }
    if (method === 'PUT') {
      const change = JSON.parse(body);
      server.access = { ...server.access, ...(change.on === undefined ? {} : { on: change.on }), ...(change.changes === undefined ? {} : { changes: change.changes }), ...(change.asksFirst === undefined ? {} : { asksFirst: change.asksFirst }),
        areas: server.access.areas.map((row) => (change.areasOff ? { ...row, on: !change.areasOff.includes(row.id) } : row)),
        connections: server.access.connections.map((row) => (change.connectionsOff ? { ...row, on: !change.connectionsOff.includes(row.id) } : row)) };
    }
    return reply(server.status, server.access);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('makes a key, shows it once to copy, and forgets it when closed', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  render(<AccessCard />);
  fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Default' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(await screen.findByLabelText('Claude key')).toHaveValue('the-secret-key');
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('the-secret-key');
  fireEvent.click(screen.getByRole('button', { name: /close/i }));
  expect(screen.queryByDisplayValue('the-secret-key')).toBeNull();
  expect(screen.getByText('No end date')).toBeVisible();
});

it('keeps the day on a key that ran out, and still shows when each key was last used', async () => {
  server.access.keys = [{ ...KEY, lastUsedAt: '2026-12-31T17:00:00Z' }, { ...KEY, id: 'k2', name: 'Old', endsAt: '2026-12-30T17:00:00Z' }];
  render(<AccessCard />);
  const live = within(await screen.findByRole('group', { name: 'Default' }));
  expect(live.getByText('No end date')).toBeVisible();
  expect(live.getByText(/^Dec 31, 12:00/)).toBeVisible();
  expect(within(screen.getByRole('group', { name: 'Old' })).getByText('Ends Dec 30, 2026')).toBeVisible();
});

it('makes a key that can only ask, and says so on it', async () => {
  render(<AccessCard />);
  fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Answers' } });
  fireEvent.click(screen.getByRole('switch', { name: 'Can only ask' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(await screen.findByLabelText('Claude key')).toHaveValue('the-secret-key');
  expect(server.sent).toEqual([['POST', '/claude-access/asking-keys', { name: 'Answers' }]]);
  fireEvent.click(screen.getByRole('button', { name: /close/i }));
  expect(within(screen.getByRole('group', { name: 'Answers' })).getByText('Can only ask')).toBeVisible();
});

it('never shows the full key an older server makes when asked for one that can only ask', async () => {
  server.old = true;
  render(<AccessCard />);
  fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Answers' } });
  fireEvent.click(screen.getByRole('switch', { name: 'Can only ask' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryByDisplayValue('the-secret-key')).toBeNull();
});

it.each([[true, 1], [undefined, 0]])('nor when it renews one it says is only asking: %s', async (cardsOnly, asked) => {
  server.old = true;
  server.access.keys = [{ ...KEY, cardsOnly }];
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Renew' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Renew' }));
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(server.sent).toHaveLength(asked);
});

it('turns one area off and leaves the ones already off alone', async () => {
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Money' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Money' })).toHaveAttribute('aria-checked', 'false'));
  expect(server.sent).toEqual([['PUT', '/claude-access', { areasOff: ['money', 'staff'] }]]);
});

it('turns one connection off and leaves the areas and the other connections alone', async () => {
  render(<AccessCard />);
  const connections = await screen.findByRole('region', { name: 'Connections' });
  fireEvent.click(within(connections).getByRole('switch', { name: 'Stripe' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Stripe' })).toHaveAttribute('aria-checked', 'false'));
  expect(server.sent).toEqual([['PUT', '/claude-access', { connectionsOff: ['stripe', 'twilio'] }]]);
  expect(screen.getByRole('switch', { name: 'Money' })).toHaveAttribute('aria-checked', 'true');
});

it('turns changes off and leaves the look-ups on', async () => {
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Make changes' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Make changes' })).toHaveAttribute('aria-checked', 'false'));
  expect(server.sent).toEqual([['PUT', '/claude-access', { changes: false }]]);
  expect(screen.getByRole('switch', { name: 'Claude' })).toHaveAttribute('aria-checked', 'true');
});

it('a change that is not saved says so and leaves the switch on', async () => {
  render(<AccessCard />);
  const claude = await screen.findByRole('switch', { name: 'Claude' });
  server.failsToSave = true;
  fireEvent.click(claude);
  expect(await screen.findByText('That was not saved. Try again.')).toBeVisible();
  expect(claude).toHaveAttribute('aria-checked', 'true');
});

it('asks before deleting one key, and leaves the other', async () => {
  server.access.keys = [KEY, { ...KEY, id: 'k2', name: 'Website' }];
  render(<AccessCard />);
  const row = await screen.findByRole('group', { name: 'Default' });
  fireEvent.click(within(row).getByRole('button', { name: 'Delete' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Delete the key for Default?');
  expect(server.sent).toEqual([]);
  fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Default' })).toBeNull());
  expect(screen.getByRole('group', { name: 'Website' })).toBeVisible();
  expect(server.sent).toEqual([['DELETE', '/claude-access/keys/k1', null]]);
});

it('renews one key by name', async () => {
  server.access.keys = [KEY, { ...KEY, id: 'k2', name: 'Website' }];
  render(<AccessCard />);
  fireEvent.click(within(await screen.findByRole('group', { name: 'Website' })).getByRole('button', { name: 'Renew' }));
  const question = await screen.findByRole('dialog');
  expect(question).toHaveTextContent('Your other keys keep working.');
  fireEvent.click(within(question).getByRole('button', { name: 'Renew' }));
  expect(await screen.findByLabelText('Claude key')).toHaveValue('the-renewed-key');
  expect(server.sent).toEqual([['POST', '/claude-access/keys/k2/renew', null]]);
});

it('says when a name is taken', async () => {
  server.access.keys = [KEY];
  render(<AccessCard />);
  fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Default' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  expect(await screen.findByText(/A key with that name exists/)).toBeVisible();
});

it('shuts out a lost iPhone', async () => {
  server.phones = [{ id: 'p2', thisPhone: false, since: '2026-12-20T15:00:00Z' }];
  render(<AccessCard />);
  expect(await screen.findByText('iPhone, since Dec 20, 2026')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Glasses' })).toBeNull());
  expect(server.sent).toEqual([['DELETE', '/glasses/passes/p2', null]]);
});

it('stays away for a login that is not the owner', async () => {
  server.status = 403;
  render(<AccessCard />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(screen.queryByText('Access')).toBeNull();
});

it('stops asking only after the owner allows it, and asks again with one tap', async () => {
  render(<AccessCard />);
  const asking = () => screen.getByRole('switch', { name: 'Ask me first' });
  fireEvent.click(await screen.findByRole('switch', { name: 'Ask me first' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(server.sent).toEqual([]);
  fireEvent.click(asking());
  expect(await screen.findByText(/charges, refunds, deletes and messages to customers/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
  await waitFor(() => expect(asking()).toHaveAttribute('aria-checked', 'false'));
  await waitFor(() => expect(asking()).toBeEnabled());
  fireEvent.click(asking());
  await waitFor(() => expect(asking()).toHaveAttribute('aria-checked', 'true'));
  expect(server.sent).toEqual([['PUT', '/claude-access', { asksFirst: false }], ['PUT', '/claude-access', { asksFirst: true }]]);
});

it('every connection has a logo, and each logo is a real file', () => {
  expect(Object.keys(CONNECTION_LOGOS).sort()).toEqual(CONNECTIONS.map(({ id }) => id).sort());
  const files = Object.values(CONNECTION_LOGOS).flat().map((logo) => `public${logo}`);
  expect(files.filter((file) => !existsSync(file))).toEqual([]);
});
