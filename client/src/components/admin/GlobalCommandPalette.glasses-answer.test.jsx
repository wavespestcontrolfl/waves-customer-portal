// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GlobalCommandPalette from './GlobalCommandPalette';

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
let slow;
let go;
function Address() {
  const location = useLocation();
  go = useNavigate();
  return <output data-testid="address">{location.pathname}{location.search}</output>;
}
const open = (path) => render(<MemoryRouter initialEntries={[path]}><Address /><GlobalCommandPalette user={{ id: 'one', role: 'admin' }} /></MemoryRouter>);
const asked = (part) => fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  slow = null;
  last = { taskId: TASK, sessionId: SPOKEN, cardId: CARD, threadId: 'thread-1', outcome: 'card' };
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith('/admin/glasses/last')) { await slow; return ok({ last }); }
    if (path.includes(`/tasks/${TASK}`)) return path.includes(SPOKEN) ? ok(task()) : { ok: false, status: 404, json: async () => ({ error: 'Task not found' }) };
    if (path.includes('/threads/latest')) return ok({ thread: null });
    return ok({ actions: [], tasks: [], threads: [], waiting: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('a tap on the notification shows the spoken command with its card, and leaves no mark in the address', async () => {
  open('/admin/schedule?tab=board&ask=latest');
  expect(await screen.findByText('Shakedown Test moves to Tuesday, December 29.')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
  expect(screen.getByTestId('address')).toHaveTextContent('/admin/schedule?tab=board');
  expect(asked('/admin/glasses/last')).toHaveLength(1);
});

it('works again for the next notification while the same page is open', async () => {
  open('/admin/schedule');
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/schedule'));
  expect(asked('/admin/glasses/last')).toHaveLength(0);
  act(() => go('/admin/schedule?ask=latest'));
  await waitFor(() => expect(asked('/admin/glasses/last')).toHaveLength(1));
  act(() => go('/admin/schedule?ask=latest'));
  await waitFor(() => expect(asked('/admin/glasses/last')).toHaveLength(2));
  expect(await screen.findByRole('button', { name: /confirm/i })).toBeInTheDocument();
});

it('an answer that comes late does not replace what he asked meanwhile', async () => {
  let answer;
  slow = new Promise((resolve) => { answer = resolve; });
  open('/admin/schedule?ask=latest');
  await waitFor(() => expect(asked('/admin/glasses/last')).toHaveLength(1));
  act(() => go('/admin/customers')); // the box starts clean for another page: a newer conversation, as a question is
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/customers'));
  await act(async () => { answer(); await new Promise((resolve) => { setTimeout(resolve, 30); }); });
  expect(asked(`/tasks/${TASK}`)).toHaveLength(0);
});

it('nothing to show any more: says so', async () => {
  last = null;
  open('/admin/schedule?ask=latest');
  expect(await screen.findByText('That answer is gone. Ask again here.')).toBeInTheDocument();
});

it('the restock page keeps its own ?ask=', async () => {
  open('/admin/inventory?tab=restock&ask=7');
  await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/admin/inventory?tab=restock&ask=7'));
  expect(asked('/admin/glasses/last')).toHaveLength(0);
});
