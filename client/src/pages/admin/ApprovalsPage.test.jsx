// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ApprovalsPage from './ApprovalsPage';
import { keepLastList } from '../../lib/adminReadCache';

const fetch = vi.fn();

const card = (n) => ({ id: `card-${n}`, tool: 'sample', summary: 'Sample', params: {}, expiresInMs: 600000, contract_hash: `hash-${n}`,
  contract: { effects: [], plain: { title: `Sample change ${n}?`, button: 'Do it', done: `Sample ${n} is done.`, not_done: 'Nothing changed.', rows: [], lines: [] } } });
const item = (n, live = true) => ({ id: `card-${n}`, taskId: `task-${n}`, title: `Sample change ${n}`, fact: `Fact ${n}`, card: live ? card(n) : null });

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A server that keeps the list: a decided request is gone the next time it is read. `refuse` names what it answers with an error.
function serve(items, refuse = {}, checks = [], board = { questions: [], audits: [] }, more = {}) {
  let waiting = items;
  let needsYou = checks;
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation(async (path, options) => {
    const name = String(path).split('/').pop();
    if (refuse[name]) return answer({ error: refuse[name] }, 409);
    if (name.startsWith('waiting')) return answer({ waiting });
    if (name === 'checks') return answer({ needsYou, waiting: [], answered: [], ...more });
    if (name === 'board') return answer(board);
    if (name === 'answer') return answer({ saved: true });
    if (name === 'done' || name === 'retry') { needsYou = []; return answer({ done: true }); }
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

const promise = { id: 'check-1', what: 'Did the route save?', chat: 'Route chat', chat_link: 'https://claude.ai/code/session_1', due_at: '2027-01-05T11:45:00Z', answer: null };
const question = { key: 'leads:1', title: 'Right to make 3 leads for one phone number?', fact: 'Ann, Bo, Cy', rows: [{ label: 'Phone', value: '(555) 070-0012' }], customer_id: 'c-1', at: '2027-01-05T11:45:00Z' };
const audit = { key: 'missed:one', title: 'Sample agent did not run', fact: 'Last good run', at: '2027-01-04T11:45:00Z' };

test('a promise with no answer says so, links its chat and is dropped, never Done', async () => {
  serve([], {}, [promise]);
  page();
  expect(await screen.findByText(/^No answer since Jan 5, 6:45/)).toBeInTheDocument();
  await press('Review: Did the route save?');
  expect(screen.getByRole('link', { name: 'Open chat' })).toHaveAttribute('href', 'https://claude.ai/code/session_1');
  expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  await press('Drop');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('every kind has the same row, and each answer opens the next one until none is left', async () => {
  serve([item(1)], {}, [promise], { questions: [question], audits: [audit] });
  page();
  expect((await screen.findAllByRole('heading', { level: 2 })).map((title) => title.textContent)).toEqual(['Approvals', 'Promises', 'Questions', 'Audits']);
  await press('Review: Sample change 1');
  await press('Do it');
  await press('Next');
  await press('Drop');
  expect(await screen.findByRole('link', { name: 'Open customer' })).toHaveAttribute('href', '/admin/customers?customerId=c-1');
  expect(screen.getByText('(555) 070-0012')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Right' })).toBeInTheDocument();
  await press('Wrong');
  expect(await screen.findByRole('dialog', { name: 'Sample agent did not run' })).toBeInTheDocument();
  await press('Done');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(sent().slice(1)).toEqual([['done', { answered_at: null }], ['answer', { key: 'leads:1', answer: 'wrong' }], ['answer', { key: 'missed:one', answer: 'done' }]]);
});

test('a promise answered with something for him is Done', async () => {
  serve([], {}, [{ ...promise, answer: 'It saved. Pick a day.', needs_you: true, answered_at: '2027-01-05T11:50:00Z' }]);
  page();
  await press('Review: Did the route save?');
  expect(screen.queryByRole('button', { name: 'Drop' })).not.toBeInTheDocument();
  await press('Done');
  expect(await screen.findByText('All done')).toBeInTheDocument();
});

test('promises still coming and those answered are only read', async () => {
  serve([], {}, [], undefined, { waiting: [{ ...promise, id: 'w', what: 'Is the list right?' }], answered: [{ ...promise, id: 'a', what: 'Did the backup finish?', answer: 'Yes.' }] });
  page();
  expect(await screen.findByText(/^Jan 5, 6:45/)).toBeInTheDocument();
  expect(screen.getByText('Yes.')).not.toHaveClass('line-clamp-2');
  expect(screen.queryByRole('button', { name: /^Review/ })).not.toBeInTheDocument();
  expect(screen.queryByText('Route chat')).not.toBeInTheDocument();
});

test('an answer that was not saved stays, and a board that did not load is never All done', async () => {
  serve([], { answer: 'That one is not open anymore.' }, [], { questions: [question], audits: [audit] });
  page();
  await press(/^Review: Right to make 3 leads/);
  await press('Right');
  expect(await screen.findByText('That one is not open anymore.')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: question.title })).toBeInTheDocument();
  cleanup();
  serve([], { board: 'down' });
  page();
  expect(await screen.findByText('Audits and questions did not load.')).toBeInTheDocument();
  expect(screen.queryByText('All done')).not.toBeInTheDocument();
});

const job = { id: 'run-1', job: 'weekly-flaky-tests', what: 'Weekly flaky test fixes', chat: 'Weekly flaky test fixes', due_at: '2027-01-02T18:23:00Z', run_at: '2027-01-02T06:23:00Z', answer: 'Neither Claude account started this job.', answered_at: '2027-01-02T07:00:00Z' };
test('a job no account started can be tried again', async () => {
  serve([], {}, [{ ...job, claimed_at: null }]);
  page();
  await press(`Review: ${job.what}`);
  await press('Retry');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(fetch.mock.calls.some(([path, options]) => path.endsWith('/admin/agents/checks/run-1/retry') && options.method === 'POST')).toBe(true);
});

test('a refused Retry says why and leaves both buttons usable', async () => {
  serve([], { retry: 'That one cannot be tried again now.' }, [{ ...job, claimed_at: null }]);
  page();
  await press(`Review: ${job.what}`);
  await press('Retry');
  expect(await screen.findByText('That one cannot be tried again now.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
});

test('a job that started has no Retry, because a second one would do the work twice', async () => {
  serve([], {}, [{ ...job, claimed_at: '2027-01-02T06:24:00Z' }]);
  page();
  await press(`Review: ${job.what}`);
  expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});

test('a job that has not started shows when it runs, not when its answer is due', async () => {
  serve([], {}, [], undefined, { waiting: [{ ...job, answer: null, claimed_at: null }] });
  page();
  expect(await screen.findByText(/^Jan 2, 1:23/)).toBeInTheDocument();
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
  keepLastList('agents:board', { questions: [], audits: [] }, { anyWidth: true });
  fetch.mockImplementation((path) => (String(path).includes('board') ? Promise.resolve(answer({ questions: [], audits: [] })) : String(path).includes('checks')
    ? Promise.resolve(answer({ needsYou: [], waiting: [], answered: [] }))
    : new Promise((resolve) => { reply = () => resolve(answer({ waiting: [item(1)] })); })));
  page();
  const review = screen.getByRole('button', { name: 'Review: Sample change 1' });
  expect(review).toBeDisabled();
  reply();
  await waitFor(() => expect(review).toBeEnabled());
  localStorage.clear();
});

test('a suggested fix sits under Approvals; Approve is saved for that commit and Drop is the quiet button', async () => {
  const fix = { key: 'fix:1:abc', kind: 'fix', title: 'Stop making a second lead for one caller?', fact: '5 mistakes', from: 'A new lead for every call', to: 'The call goes on the open lead', rows: [{ label: 'Old mistakes it now gets right', value: '5 of 5' }] };
  serve([item(1)], {}, [], { fixes: [fix], questions: [], audits: [] });
  page();
  expect((await screen.findAllByRole('heading', { level: 2 })).map((title) => title.textContent)).toEqual(['Approvals']);
  await press(`Review: ${fix.title}`);
  expect(screen.getByText('The call goes on the open lead')).toBeInTheDocument();
  expect(screen.getByText('5 of 5')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Drop' })).toHaveClass('ui-btn-ghost');
  await press('Approve');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
  expect(screen.queryByText(fix.title)).not.toBeInTheDocument();
  expect(sent()).toEqual([['answer', { key: 'fix:1:abc', answer: 'yes' }]]);
});

test('a suggested fix can be answered while the list of requests cannot be read', async () => {
  const fix = { key: 'fix:1:abc', kind: 'fix', title: 'One lead for one caller?', fact: '5 mistakes', from: 'Two', to: 'One', rows: [] };
  serve([], { 'waiting?from=claude': 'Down' }, [], { fixes: [fix], questions: [], audits: [] });
  page();
  await press(`Review: ${fix.title}`);
  await press('Approve');
  await waitFor(() => expect(sent()).toEqual([['answer', { key: 'fix:1:abc', answer: 'yes' }]]));
});
