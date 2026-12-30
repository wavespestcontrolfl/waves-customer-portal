// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ApprovalsPage from './ApprovalsPage';
import AgentChecksTab from './agents/AgentChecks';
import { keepLastList } from '../../lib/adminReadCache';

const fetch = vi.fn();

const card = (n) => ({ id: `card-${n}`, tool: 'sample', summary: 'Sample', params: {}, expiresInMs: 600000, contract_hash: `hash-${n}`,
  contract: { effects: [], plain: { title: `Sample change ${n}?`, button: 'Do it', done: `Sample ${n} is done.`, not_done: 'Nothing changed.', rows: [], lines: [] } } });
const item = (n, live = true) => ({ id: `card-${n}`, taskId: `task-${n}`, title: `Sample change ${n}`, fact: `Fact ${n}`, card: live ? card(n) : null });

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A server that keeps the list: a decided request is gone the next time it is read. `refuse` names what it answers with an error.
function serve(items, refuse = {}, checks = []) {
  let waiting = items;
  let needsYou = checks;
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation(async (path, options) => {
    const name = String(path).split('/').pop();
    if (refuse[name]) return answer({ error: refuse[name] }, 409);
    if (name.startsWith('waiting')) return answer({ waiting });
    if (name === 'checks') return answer({ needsYou, waiting: [], answered: [] });
    if (name === 'done') { needsYou = []; return answer({ done: true }); }
    const { pending_action_id: id } = JSON.parse(options.body);
    if (name === 'show-again') return answer({ pendingAction: card('fresh') });
    waiting = waiting.filter((one) => one.id !== id);
    return answer(name === 'cancel-action' ? { cancelled: true } : { success: true, outcome: 'completed', result: {} });
  });
}
const sent = () => fetch.mock.calls.filter(([, options]) => options?.body).map(([path, options]) => [path.split('/').pop(), JSON.parse(options.body)]);
const page = () => render(<MemoryRouter><ApprovalsPage /></MemoryRouter>);
const press = async (name) => fireEvent.click(await screen.findByRole('button', { name }));
afterEach(() => { cleanup(); fetch.mockReset(); vi.unstubAllGlobals(); });

test('lists only what Claude asked for, and Review alone runs nothing', async () => {
  serve([item(1), item(2)]);
  page();
  expect(await screen.findByText('Fact 1')).toBeInTheDocument();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining([expect.stringContaining('/admin/intelligence-bar/waiting?from=claude')]));
  await press('Review: Sample change 1');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
  expect(sent()).toEqual([]);
});

test('Next goes from one decision to the following request, then the page says All done', async () => {
  serve([item(1), item(2)]);
  page();
  await press('Review: Sample change 1');
  await press('Do it');
  expect(await screen.findByText('Done. Sample 1 is done.')).toBeInTheDocument();
  await press('Next');
  await press('Drop');
  expect(await screen.findByText('Canceled. Nothing changed.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  await press('Close');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(sent()).toEqual([['confirm-action', { pending_action_id: 'card-1', contract_hash: 'hash-1' }], ['cancel-action', { pending_action_id: 'card-2' }]]);
});

test('closing without a decision keeps the request', async () => {
  serve([item(1)]);
  page();
  await press('Review: Sample change 1');
  await press('Close');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Review: Sample change 1' })).toBeInTheDocument();
  expect(sent()).toEqual([]);
});

test('a card that ended is made again at the tap', async () => {
  serve([item(1, false)]);
  page();
  await press('Review: Sample change 1');
  expect(await screen.findByText('Sample change fresh?')).toBeInTheDocument();
  expect(sent()).toEqual([['show-again', { pending_action_id: 'card-1' }]]);
});

test('a request whose card can no longer be made says why and can still be dropped', async () => {
  serve([item(1, false)], { 'show-again': 'That record is gone.' });
  page();
  await press('Review: Sample change 1');
  expect(await screen.findByText('That record is gone.')).toBeInTheDocument();
  expect(sent().map(([name]) => name)).toEqual(['show-again']);
  await press('Drop');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(sent().at(-1)).toEqual(['cancel-action', { pending_action_id: 'card-1' }]);
});

test('a list that did not load says so and offers Retry, never All done', async () => {
  serve([], { 'waiting?from=claude': 'down' });
  page();
  expect(await screen.findByText('What Claude asked for did not load.')).toBeInTheDocument();
  expect(screen.queryByText('All done')).not.toBeInTheDocument();
  serve([item(1)]);
  await press('Retry');
  expect(await screen.findByText('Sample change 1')).toBeInTheDocument();
});

test('a check with no answer says so and links its chat; Done puts it away', async () => {
  serve([], {}, [{ id: 'check-1', what: 'Did the route save?', chat: 'Route chat', chat_link: 'https://claude.ai/code/session_1', due_at: '2027-01-05T11:45:00Z', answer: null }]);
  page();
  expect(await screen.findByText(/^No answer since Jan 5, 6:45/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Route chat' })).toHaveAttribute('href', 'https://claude.ai/code/session_1');
  expect(screen.queryByText('All done')).not.toBeInTheDocument();
  await press('Done: Did the route save?');
  expect(await screen.findByText('All done')).toBeInTheDocument();
});

test('never says All done while the checks did not load', async () => {
  serve([], { checks: 'down' });
  page();
  expect(await screen.findByText('Checks did not load.')).toBeInTheDocument();
  expect(screen.queryByText('All done')).not.toBeInTheDocument();
});

test('the last copy shows at once, and nothing in it can be tapped until the server answers', async () => {
  localStorage.setItem('waves_admin_token', 'sample');
  keepLastList('agents:requests', [item(1)], { anyWidth: true });
  keepLastList('agents:checks', { needsYou: [], waiting: [], answered: [] }, { anyWidth: true });
  let reply;
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation((path) => (String(path).includes('checks')
    ? Promise.resolve(answer({ needsYou: [], waiting: [], answered: [] }))
    : new Promise((resolve) => { reply = () => resolve(answer({ waiting: [item(1)] })); })));
  page();
  const review = screen.getByRole('button', { name: 'Review: Sample change 1' });
  expect(review).toBeDisabled();
  reply();
  await waitFor(() => expect(review).toBeEnabled());
  localStorage.clear();
});

test('Checking links no chat, and says All done when it is empty', async () => {
  const check = { id: 'a', what: 'Did the backup finish?', chat: 'Backups', chat_link: 'https://claude.ai/code/session_1', due_at: '2027-01-05T11:45:00Z', answered_at: '2027-01-05T12:00:00Z', answer: 'Yes.' };
  let answered = [check];
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation(async () => answer({ needsYou: [], waiting: [], answered }));
  const { unmount } = render(<AgentChecksTab />);
  expect(await screen.findByText('Yes.')).toBeInTheDocument();
  expect(screen.queryByText('Backups')).not.toBeInTheDocument();
  unmount();
  answered = [];
  render(<AgentChecksTab />);
  expect(await screen.findByText('All done')).toBeInTheDocument();
});
