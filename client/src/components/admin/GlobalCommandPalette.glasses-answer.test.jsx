// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GlobalCommandPalette from './GlobalCommandPalette';
import { IntelligenceBarPageDataProvider, usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../tech/DictationButton', () => ({ default: () => null }));
vi.mock('../../lib/adminUsage', () => ({ markUsageSource: vi.fn(), trackAdminPageView: vi.fn() }));

const TASK = '11111111-1111-4111-8111-111111111111';
const SPOKEN = '22222222-2222-4222-8222-222222222222'; // the session of the glasses
const CARD = '33333333-3333-4333-8333-333333333333';
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const task = () => ({ taskId: TASK, response: 'Shakedown Test moves to Tuesday, December 29.', threadId: 'thread-1', threadSeq: 2, state: 'awaiting_approval',
  conversationHistory: [{ role: 'user', content: 'Move Shakedown Test to Tuesday' }, { role: 'assistant', content: 'Shakedown Test moves to Tuesday, December 29.' }],
  pendingActions: [{ id: CARD, tool: 'move_stops_to_day', summary: 'Move Shakedown Test to Tuesday', contract: { hash: 'h' }, expiresInMs: 600000 }] });

let last;
const COMMAND = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const LAST = '/admin/glasses/last?command=';
let slow;
let slowTask;
let resumed; // what /threads/latest gives
let go;
function Address() {
  const location = useLocation();
  go = useNavigate();
  return <output data-testid="address">{location.pathname}{location.search}</output>;
}
let pageLoaded; // the page behind the box says which day it shows
function Page() {
  const [day, setDay] = useState(null);
  pageLoaded = setDay;
  usePublishIntelligenceBarPageData({ viewed_date: day });
  return null;
}
const open = (path) => render(<MemoryRouter initialEntries={[path]}><IntelligenceBarPageDataProvider>
  <Address /><Page /><GlobalCommandPalette user={{ id: 'one', role: 'admin' }} />
</IntelligenceBarPageDataProvider></MemoryRouter>);
const asked = (part) => fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  slow = null;
  slowTask = null;
  resumed = null;
  last = { taskId: TASK, sessionId: SPOKEN, cardId: CARD, threadId: 'thread-1', outcome: 'card' };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (/\/admin\/glasses\/last(\?command=|$)/.test(path)) { await slow; return ok({ last }); }
    if (path.includes(`/tasks/${TASK}`)) { await slowTask; return path.includes(SPOKEN) ? ok(task()) : { ok: false, status: 404, json: async () => ({ error: 'Task not found' }) }; }
    if (path.includes('/threads/latest')) return ok({ thread: resumed });
    return ok({ actions: [], tasks: [], threads: [], waiting: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('a tap on the notification shows the spoken command with its card, and leaves no mark in the address', async () => {
  open(`/admin/schedule?tab=board&spoken=${COMMAND}`);
  expect(await screen.findByText('Shakedown Test moves to Tuesday, December 29.')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(screen.getByTestId('address')).toHaveTextContent('/admin/schedule?tab=board');
  expect(asked(LAST)).toHaveLength(1);
});

it('works again for the next notification while the same page is open', async () => {
  open('/admin/schedule');
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/schedule'));
  expect(asked(LAST)).toHaveLength(0);
  act(() => go(`/admin/schedule?spoken=${COMMAND}`));
  await waitFor(() => expect(asked(LAST)).toHaveLength(1));
  act(() => go(`/admin/schedule?spoken=${COMMAND}`));
  await waitFor(() => expect(asked(LAST)).toHaveLength(2));
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
});

it('a question he asks while the answer is on its way is not replaced by it', async () => {
  let answer;
  slow = new Promise((resolve) => { answer = resolve; });
  open(`/admin/schedule?spoken=${COMMAND}`);
  await waitFor(() => expect(asked(LAST)).toHaveLength(1));
  const box = screen.getByLabelText('Ask Waves AI');
  fireEvent.change(box, { target: { value: 'Synthetic ask' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(asked('/query')).toHaveLength(1));
  await act(async () => { answer(); await new Promise((resolve) => { setTimeout(resolve, 30); }); });
  expect(asked(`/tasks/${TASK}`)).toHaveLength(0);
});

it.each(['while the answer is on its way', 'after the answer is shown'])('the page behind it finishes loading %s: the card is there', async (when) => {
  let answer;
  if (when.startsWith('while')) slow = new Promise((resolve) => { answer = resolve; });
  open(`/admin/schedule?spoken=${COMMAND}`);
  await waitFor(() => expect(asked(LAST)).toHaveLength(1));
  if (!answer) await screen.findByRole('button', { name: /confirm/i });
  act(() => pageLoaded('2026-12-24'));
  await act(async () => { answer?.(); await new Promise((resolve) => { setTimeout(resolve, 30); }); });
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(asked(LAST)).toHaveLength(1);
});

it('the last conversation, which the box loads by itself when it opens, does not come over the answer', async () => {
  let answer;
  slowTask = new Promise((resolve) => { answer = resolve; });
  resumed = { id: 'old', messages: [{ role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' }] };
  open(`/admin/schedule?spoken=${COMMAND}`);
  await waitFor(() => expect(asked(`/tasks/${TASK}`)).toHaveLength(1));
  fireEvent.focus(screen.getByLabelText('Ask Waves AI'));
  await act(async () => { answer(); await new Promise((resolve) => { setTimeout(resolve, 30); }); });
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(asked('/threads/latest')).toHaveLength(0);
});

it('a late answer opens the command it belongs to, not the newest', async () => {
  open(`/admin/schedule?spoken=${COMMAND}`);
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(asked(`/admin/glasses/last?command=${COMMAND}`)).toHaveLength(1);
});

it("the iPhone's own notification, which knows no command, opens the newest one", async () => {
  open('/admin/schedule?ask=latest');
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(asked('/admin/glasses/last')).toHaveLength(1);
  expect(asked(LAST)).toHaveLength(0);
  expect(screen.getByTestId('address').textContent).toBe('/admin/schedule');
});

it("Inventory's own ?ask=<id> link is left alone", async () => {
  open(`/admin/schedule?ask=${COMMAND}`);
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 20); }); });
  expect(asked(LAST)).toHaveLength(0);
});

it('New chat puts the answer away for good, also when the page changes after it', async () => {
  open(`/admin/schedule?spoken=${COMMAND}`);
  await screen.findByRole('button', { name: /confirm/i });
  fireEvent.click(screen.getByText('New chat'));
  act(() => pageLoaded('2026-12-24'));
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); });
  expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull();
  expect(asked(`/tasks/${TASK}`)).toHaveLength(1);
});

it('nothing to show any more: says so', async () => {
  last = null;
  open(`/admin/schedule?spoken=${COMMAND}`);
  expect(await screen.findByText('That answer is gone. Ask again here.')).toBeInTheDocument();
});

it('the restock page keeps its own ?ask=', async () => {
  open('/admin/inventory?tab=restock&ask=7');
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/inventory?tab=restock&ask=7'));
  expect(asked(LAST)).toHaveLength(0);
});
