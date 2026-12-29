// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AccessCard from './AccessCard';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

afterEach(_resetAdminReadCacheForTests);

let server;
const reply = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });
const area = (id, label, on = true) => ({ id, label, on });
const KEY = { endsAt: '2027-01-27T17:00:00Z', lastUsedAt: null };

beforeEach(() => {
  server = { status: 200, phones: [], access: { on: true, changes: true, asksFirst: true, key: null, areas: [area('money', 'Money'), area('staff', 'Staff', false)] }, sent: [] };
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const path = String(url).replace('/api/admin', '');
    if (method !== 'GET') server.sent.push([method, path, body ? JSON.parse(body) : null]);
    if (method !== 'GET' && server.failsToSave) return reply(500);
    if (path === '/glasses/passes') return server.phones ? reply(200, { phones: server.phones }) : reply(404);
    if (path.startsWith('/glasses/passes/')) return reply(200, { ok: true });
    if (path === '/claude-access/key' && method === 'POST') { server.access = { ...server.access, key: KEY }; return reply(200, { key: 'the-secret-key', access: server.access }); }
    if (path === '/claude-access/key') { server.access = { ...server.access, key: null }; return reply(200, server.access); }
    if (method === 'PUT') {
      const change = JSON.parse(body);
      server.access = { ...server.access, ...(change.on === undefined ? {} : { on: change.on }), ...(change.changes === undefined ? {} : { changes: change.changes }), ...(change.asksFirst === undefined ? {} : { asksFirst: change.asksFirst }),
        areas: server.access.areas.map((row) => (change.areasOff ? { ...row, on: !change.areasOff.includes(row.id) } : row)) };
    }
    return reply(server.status, server.access);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('makes a key, shows it once to copy, and forgets it when closed', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
  expect(await screen.findByLabelText('Claude key')).toHaveValue('the-secret-key');
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeVisible();
  expect(writeText).toHaveBeenCalledWith('the-secret-key');
  fireEvent.click(screen.getByRole('button', { name: /close/i }));
  expect(screen.queryByDisplayValue('the-secret-key')).toBeNull();
  expect(screen.getByText('Jan 27, 2027')).toBeVisible();
});

it('turns one area off and leaves the ones already off alone', async () => {
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Money' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Money' })).toHaveAttribute('aria-checked', 'false'));
  expect(server.sent).toEqual([['PUT', '/claude-access', { areasOff: ['money', 'staff'] }]]);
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

it('asks before deleting the key', async () => {
  server.access.key = KEY;
  render(<AccessCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  const question = await screen.findByRole('dialog');
  expect(server.sent).toEqual([]);
  fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
  expect(await screen.findByRole('button', { name: 'Create' })).toBeVisible();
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
