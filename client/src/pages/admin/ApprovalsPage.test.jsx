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
const item = (n, live = true) => ({ id: `card-${n}`, taskId: `task-${n}`, title: `Sample change ${n}`, fact: `Fact ${n}`, why: `Reason ${n}`, no: 'Leave it', card: live ? card(n) : null });

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A server that keeps the list: a decided request is gone the next time it is read. `refuse` names what it answers with an error.
function serve(items, refuse = {}, checks = [], board = { questions: [], audits: [] }, more = {}) {
  let waiting = items;
  let needsYou = checks;
  vi.stubGlobal('fetch', fetch);
  fetch.mockImplementation(async (path, options) => {
    const name = String(path).split('/').pop();
    if (refuse[name]) return answer({ error: refuse[name] }, 409);
    if (name.startsWith('waiting')) return answer({ waiting, finished: more.finished || [] });
    if (name === 'checks') return answer({ needsYou, waiting: [], answered: [], ...more });
    if (name === 'board') return answer(board);
    if (String(path).includes('/board/card/')) return more.opened ? answer(more.opened) : answer({ error: 'That one is not open anymore.' }, 404);
    if (name === 'answer' || options?.method === 'DELETE') return answer({ saved: true });
    if (name === 'done' || name === 'retry') { needsYou = []; return answer({ done: true }); }
    const { pending_action_id: id, words } = JSON.parse(options.body);
    if (name === 'different') { waiting = waiting.map((one) => (one.id === id ? { ...one, note: { words, at: '2026-12-31T02:00:00Z' } } : one)); return answer({ saved: true }); }
    if (name === 'edit') return answer({ pendingAction: card('edited'), by: null, edit: [{ key: 'message', label: 'Message', type: 'text', max: 1600, required: true, value: 'New words' }] });
    if (name === 'show-again') return answer({ pendingAction: card('fresh'), by: more.by ?? null });
    waiting = waiting.filter((one) => one.id !== id);
    return answer(name === 'cancel-action' ? { cancelled: true } : { success: true, outcome: 'completed', result: {} });
  });
}
const sent = () => fetch.mock.calls.filter(([, options]) => options?.body).map(([path, options]) => [path.split('/').pop(), JSON.parse(options.body)]);
const page = () => render(<MemoryRouter><ApprovalsPage /></MemoryRouter>);
const press = async (name) => fireEvent.click(await screen.findByRole('button', { name }));
afterEach(() => { cleanup(); fetch.mockReset(); vi.unstubAllGlobals(); });

test('counts what needs him, and opening a card says why and runs nothing', async () => {
  serve([item(1), item(2)]);
  page();
  expect(await screen.findByRole('heading', { name: '2 need you' })).toBeInTheDocument();
  expect(screen.getByText('About 1 minute')).toBeInTheDocument();
  expect(screen.getByText('Fact 1')).toBeInTheDocument();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining([expect.stringContaining('/admin/intelligence-bar/waiting?from=claude')]));
  await press('Decide: Sample change 1');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
  expect(screen.getByText('Reason 1')).toBeInTheDocument();
  expect(screen.getByText('2 left')).toBeInTheDocument();
  expect(screen.queryByText('Show details')).not.toBeInTheDocument();
  expect(sent()).toEqual([]);
});

test('Next goes from one decision to the following request, then the page says All done', async () => {
  serve([item(1), item(2)]);
  page();
  await press('Decide: Sample change 1');
  await press('Do it');
  expect(await screen.findByText('Done. Sample 1 is done.')).toBeInTheDocument();
  await press('Next');
  await press('Leave it');
  expect(await screen.findByText('Canceled. Nothing changed.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  await press('Close');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(sent()).toEqual([['confirm-action', { pending_action_id: 'card-1', contract_hash: 'hash-1' }], ['cancel-action', { pending_action_id: 'card-2' }]]);
});

test('closing without a decision keeps the request', async () => {
  serve([item(1)]);
  page();
  await press('Decide: Sample change 1');
  await press('Close');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'Decide: Sample change 1' })).toBeInTheDocument();
  expect(sent()).toEqual([]);
});

test('a card that ended is made again at the tap', async () => {
  serve([item(1, false)]);
  page();
  await press('Decide: Sample change 1');
  expect(await screen.findByText('Sample change fresh?')).toBeInTheDocument();
  expect(sent()).toEqual([['show-again', { pending_action_id: 'card-1' }]]);
});

test('a card made again says its own deadline, not the one the list had', async () => {
  serve([{ ...item(1, false), fact: 'Posts Tue, Jan 5, 12:05 PM', due: '2027-01-05T17:05:00Z' }], {}, [], undefined, { by: { due: '2027-01-06T17:05:00Z', fact: 'Posts Wed, Jan 6, 12:05 PM' } });
  page();
  await press('Decide: Sample change 1');
  await screen.findByText('Sample change fresh?');
  expect(screen.getByRole('dialog')).toHaveTextContent('Posts Wed, Jan 6, 12:05 PM');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('Jan 5');
});

test('a request whose card can no longer be made says why and can still be dropped', async () => {
  serve([item(1, false)], { 'show-again': 'That record is gone.' });
  page();
  await press('Decide: Sample change 1');
  expect(await screen.findByText('That record is gone.')).toBeInTheDocument();
  expect(sent().map(([name]) => name)).toEqual(['show-again']);
  await press('Leave it');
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

test('a promise with no answer is only to read: it says so, links its chat and is dropped, never Done', async () => {
  serve([], {}, [promise]);
  page();
  expect(await screen.findByText(/^No answer since Jan 5, 6:45/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
  await press('Read: Did the route save?');
  expect(screen.getByRole('link', { name: 'Open chat' })).toHaveAttribute('href', 'https://claude.ai/code/session_1');
  expect(screen.queryByRole('button', { name: 'Done' })).not.toBeInTheDocument();
  await press('Drop');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('Start opens what needs him, then each answer opens the next one until none is left', async () => {
  serve([item(1)], {}, [promise], { questions: [question], audits: [audit] });
  page();
  expect((await screen.findAllByRole('heading', { level: 2 })).map((title) => title.textContent)).toEqual(['2 need you', 'To read']);
  await press('Start');
  await press('Do it');
  await press('Next');
  expect(await screen.findByRole('link', { name: 'Open customer' })).toHaveAttribute('href', '/admin/customers?customerId=c-1');
  expect(screen.getByText('(555) 070-0012')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Right' })).toBeInTheDocument();
  await press('Wrong');
  await press('Drop');
  expect(await screen.findByRole('dialog', { name: 'Sample agent did not run' })).toBeInTheDocument();
  await press('Done');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(sent().slice(1)).toEqual([['answer', { key: 'leads:1', answer: 'wrong' }], ['done', { answered_at: null }], ['answer', { key: 'missed:one', answer: 'done' }]]);
});

test('a promise answered with something for him is Done', async () => {
  serve([], {}, [{ ...promise, answer: 'It saved. Pick a day.', needs_you: true, answered_at: '2027-01-05T11:50:00Z' }]);
  page();
  await press('Decide: Did the route save?');
  expect(screen.queryByRole('button', { name: 'Drop' })).not.toBeInTheDocument();
  await press('Done');
  expect(await screen.findByText('All done')).toBeInTheDocument();
});

test('promises still coming and those answered are only read', async () => {
  serve([], {}, [], undefined, { waiting: [{ ...promise, id: 'w', what: 'Is the list right?' }], answered: [{ ...promise, id: 'a', what: 'Did the backup finish?', answer: 'Yes.' }] });
  page();
  expect(await screen.findByText(/^Jan 5, 6:45/)).toBeInTheDocument();
  expect(screen.getByText('Yes.')).not.toHaveClass('line-clamp-2');
  expect(screen.queryByRole('button', { name: /^(Decide|Read|Start)/ })).not.toBeInTheDocument();
  expect(screen.queryByText('Route chat')).not.toBeInTheDocument();
});

test('an answer that was not saved stays, and a board that did not load is never All done', async () => {
  serve([], { answer: 'That one is not open anymore.' }, [], { questions: [question], audits: [audit] });
  page();
  await press(/^Decide: Right to make 3 leads/);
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
  await press(`Decide: ${job.what}`);
  await press('Retry');
  expect(await screen.findByText('All done')).toBeInTheDocument();
  expect(fetch.mock.calls.some(([path, options]) => path.endsWith('/admin/agents/checks/run-1/retry') && options.method === 'POST')).toBe(true);
});

test('a refused Retry says why and leaves both buttons usable', async () => {
  serve([], { retry: 'That one cannot be tried again now.' }, [{ ...job, claimed_at: null }]);
  page();
  await press(`Decide: ${job.what}`);
  await press('Retry');
  expect(await screen.findByText('That one cannot be tried again now.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
});

test('a job that started has no Retry, because a second one would do the work twice', async () => {
  serve([], {}, [{ ...job, claimed_at: '2027-01-02T06:24:00Z' }]);
  page();
  await press(`Decide: ${job.what}`);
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
  keepLastList('agents:waiting', { waiting: [item(1)], finished: [] }, { anyWidth: true });
  keepLastList('agents:checks', { needsYou: [], waiting: [], answered: [] }, { anyWidth: true });
  let reply;
  vi.stubGlobal('fetch', fetch);
  keepLastList('agents:board', { questions: [], audits: [] }, { anyWidth: true });
  fetch.mockImplementation((path) => (String(path).includes('board') ? Promise.resolve(answer({ questions: [], audits: [] })) : String(path).includes('checks')
    ? Promise.resolve(answer({ needsYou: [], waiting: [], answered: [] }))
    : new Promise((resolve) => { reply = () => resolve(answer({ waiting: [item(1)], finished: [] })); })));
  page();
  const review = screen.getByRole('button', { name: 'Decide: Sample change 1' });
  expect(review).toBeDisabled();
  reply();
  await waitFor(() => expect(review).toBeEnabled());
  localStorage.clear();
});

test('a suggested fix needs him too; Approve is saved for that commit and Drop is the quiet button', async () => {
  const fix = { key: 'fix:1:abc', kind: 'fix', title: 'Stop making a second lead for one caller?', fact: '5 mistakes', from: 'A new lead for every call', to: 'The call goes on the open lead', rows: [{ label: 'Old mistakes it now gets right', value: '5 of 5' }] };
  serve([item(1)], {}, [], { fixes: [fix], questions: [], audits: [] });
  page();
  expect((await screen.findAllByRole('heading', { level: 2 })).map((title) => title.textContent)).toEqual(['2 need you']);
  await press(`Decide: ${fix.title}`);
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
  await press(`Decide: ${fix.title}`);
  await press('Approve');
  await waitFor(() => expect(sent()).toEqual([['answer', { key: 'fix:1:abc', answer: 'yes' }]]));
});

test('a deadline is red, and the button for no says what stays', async () => {
  serve([{ ...item(1), fact: 'Posts Tue, Jan 5, 12:05 PM', due: '2027-01-05T17:05:00Z', no: 'Let it post' }, item(2)]);
  page();
  expect(await screen.findByText('Posts Tue, Jan 5, 12:05 PM')).toHaveClass('text-alert-fg');
  expect(screen.getByText('Fact 2')).not.toHaveClass('text-alert-fg');
  await press('Decide: Sample change 1');
  expect(await screen.findByRole('button', { name: 'Let it post' })).toBeInTheDocument();
  // Start and Next pass the list by, so the card says it too.
  expect(screen.getByRole('dialog')).toHaveTextContent('Posts Tue, Jan 5, 12:05 PM');
});

test.each([['says so', true], ['was made before cards said so', undefined]])('a card with more to say than its short words that %s shows all of it, with nothing to unfold', async (_what, more) => {
  const full = card(1);
  full.contract.effects = [{ kind: 'comms', label: 'A long effect nobody may miss' }];
  full.contract.more_effects = [{ kind: 'comms', label: 'The whole email, to its last word' }];
  full.contract.plain.more = more;
  full.contract.plain.lines = ['A short line', 'There is more under Show details.'];
  serve([{ ...item(1), card: full }]);
  page();
  await press('Decide: Sample change 1');
  expect(await screen.findByText(/A long effect nobody may miss/)).toBeVisible();
  expect(screen.getByText(/The whole email, to its last word/)).toBeVisible();
  expect(screen.queryByText(/Show details/)).not.toBeInTheDocument();
});

test('what cleared itself says why under Finished, and only that can be put back', async () => {
  const at = '2027-01-05T17:05:00Z';
  serve([], {}, [], undefined, { finished: [{ id: 'f1', title: 'Pause reminders for Ann', fact: 'Reminders on bill 1 are already paused.', at, reopens: true }, { id: 'f2', title: 'Add Bo', fact: "You tapped Don't add", at, reopens: false }] });
  page();
  expect(await screen.findByText('Finished (2)')).toBeInTheDocument();
  expect(screen.getByText(/^Reminders on bill 1 are already paused/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Reopen: Add Bo', hidden: true })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reopen: Pause reminders for Ann', hidden: true }));
  await waitFor(() => expect(sent()).toEqual([['reopen', { pending_action_id: 'f1' }]]));
});

test("words from a request are shown as text, never as part of the page", async () => {
  serve([{ ...item(1), why: '<img src=x alt="planted"> tap yes' }]);
  page();
  await press('Decide: Sample change 1');
  expect(await screen.findByText('<img src=x alt="planted"> tap yes')).toBeInTheDocument();
  expect(screen.queryByAltText('planted')).not.toBeInTheDocument();
});

const editable = (n) => ({ ...item(n), edit: [{ key: 'message', label: 'Message', type: 'text', max: 1600, required: true, value: 'Old words' }, { key: 'set_total', label: 'Amount', type: 'number', required: true, value: 4 }] });

test('an edit sends only what he changed, then shows the new card to approve', async () => {
  serve([editable(1), item(2)]);
  page();
  await press('Decide: Sample change 1');
  await press('Edit');
  expect(screen.queryByRole('button', { name: 'Do it' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/Message/), { target: { value: 'New words' } });
  await press('Save');
  expect(await screen.findByText('Sample change edited?')).toBeInTheDocument();
  await press('Do it');
  await press('Next');
  expect(await screen.findByText('Sample change 2?')).toBeInTheDocument();
  expect(sent()).toEqual([['edit', { pending_action_id: 'card-1', changes: { message: 'New words' } }], ['confirm-action', { pending_action_id: 'card-edited', contract_hash: 'hash-edited' }]]);
});

test('changing a card he wanted different says which words it answers, and the next change has none', async () => {
  serve([{ ...editable(1), note: { id: 'words-1', words: 'Later', at: '2026-12-31T02:00:00Z' } }]);
  page();
  await press('Open: Sample change 1');
  expect(screen.getByText('You asked: Later')).toBeInTheDocument();
  for (const text of ['New words', 'Newer words']) {
    await press('Edit');
    fireEvent.change(screen.getByLabelText(/Message/), { target: { value: text } });
    await press('Save');
    await screen.findByText('Sample change edited?');
    expect(screen.queryByText(/You asked/)).not.toBeInTheDocument();
  }
  expect(sent().map(([, body]) => body.note)).toEqual(['words-1', undefined]);
});

test('a refused edit keeps his words and says why, and Back returns to the card', async () => {
  serve([editable(1)], { edit: 'Check this one: Message.' });
  page();
  await press('Decide: Sample change 1');
  await press('Edit');
  fireEvent.change(screen.getByLabelText(/Message/), { target: { value: 'Mine' } });
  await press('Save');
  expect(await screen.findByText('Check this one: Message.')).toBeInTheDocument();
  expect(screen.getByLabelText(/Message/)).toHaveValue('Mine');
  await press('Back');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
});

test('a card with nothing to change has no Edit', async () => {
  serve([item(1)]);
  page();
  await press('Decide: Sample change 1');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
});

test('an edit that answers after he closed the card opens nothing', async () => {
  serve([editable(1), item(2)]);
  const served = fetch.getMockImplementation();
  let finish;
  fetch.mockImplementation((path, options) => (String(path).endsWith('/edit') ? new Promise((done) => { finish = () => done(served(path, options)); }) : served(path, options)));
  page();
  await press('Decide: Sample change 1');
  await press('Edit');
  fireEvent.change(screen.getByLabelText(/Message/), { target: { value: 'New words' } });
  await press('Save');
  await press('Close');
  await press('Decide: Sample change 2');
  finish();
  await waitFor(() => expect(fetch.mock.calls.filter(([path]) => String(path).includes('waiting?from=claude')).length).toBeGreaterThan(2));
  expect(screen.getByText('Sample change 2?')).toBeInTheDocument();
  expect(screen.queryByText('Sample change edited?')).not.toBeInTheDocument();
});

const asking = (more = {}) => ({ id: 'check-1', what: 'Which grass is in the price?', chat: 'Lawn chat', chat_link: null, due_at: '2026-12-30T12:00:00Z', answer: 'The price is for Floratam.', needs_you: true,
  answered_at: '2026-12-30T13:00:00Z', ask: 'Which grass for lawn plugging?', choices: ['Floratam', 'Match the lawn'], ...more });
const answersSent = () => fetch.mock.calls.filter(([path, options]) => path.endsWith('/checks/check-1/answer') && options?.method === 'POST').map(([, options]) => JSON.parse(options.body));

test('a question is asked in one line, and one tap on a choice answers it and opens the next card', async () => {
  serve([item(1)], {}, [asking()]);
  page();
  await press('Decide: Which grass for lawn plugging?');
  expect(screen.getAllByText('The price is for Floratam.').length).toBeGreaterThan(0);
  await press('Match the lawn');
  expect(await screen.findByText('Sample change 1?')).toBeInTheDocument();
  expect(answersSent()).toEqual([{ answered_at: '2026-12-30T13:00:00Z', words: 'Match the lawn' }]);
});

test('he can write his own answer, and one that was not saved stays on the card', async () => {
  serve([], { answer: 'That question changed or is already answered. Open it again.' }, [asking({ choices: null })]);
  page();
  await press('Decide: Which grass for lawn plugging?');
  expect(screen.getByRole('button', { name: 'Save answer' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: ' Ask Sam ' } });
  await press('Save answer');
  expect(await screen.findByText(/already answered/)).toBeInTheDocument();
  expect(screen.getByLabelText('Your answer')).toHaveValue(' Ask Sam ');
  expect(answersSent()).toEqual([{ answered_at: '2026-12-30T13:00:00Z', words: 'Ask Sam' }]);
});

test('a late check, and a job no session started, have nobody to answer', async () => {
  serve([], {}, [asking({ answer: null, answered_at: null, needs_you: false }), asking({ id: 'run-1', ask: null, what: 'Weekly job', job: 'weekly', claimed_at: null }),
    asking({ id: 'run-2', ask: null, choices: null, what: 'Stopped job', job: 'weekly', claimed_at: '2026-12-30T10:00:00Z' })]);
  page();
  await press('Read: Which grass for lawn plugging?');
  expect(screen.queryByLabelText(/answer/i)).not.toBeInTheDocument();
  await press('Close');
  await press('Decide: Weekly job');
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  expect(screen.queryByLabelText(/answer/i)).not.toBeInTheDocument();
  await press('Close');
  await press('Decide: Stopped job');
  expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
  expect(screen.queryByLabelText(/answer/i)).not.toBeInTheDocument();
});

test('asking for something different moves the card to what Claude is working on, where it still opens', async () => {
  serve([item(1), item(2)]);
  page();
  await press('Decide: Sample change 1');
  await press('Ask for something different');
  fireEvent.change(screen.getByLabelText('What should it be?'), { target: { value: 'Only the first two' } });
  await press('Tell Claude');
  expect(await screen.findByText('Sample change 2?')).toBeInTheDocument();
  await press('Close');
  expect(await screen.findByRole('heading', { name: '1 needs you' })).toBeInTheDocument();
  expect(await screen.findByText(/^Answered, waiting for Claude/)).toBeInTheDocument();
  await press('Open: Sample change 1');
  expect(await screen.findByRole('button', { name: 'Do it' })).toBeInTheDocument();
  expect(sent()).toEqual([['different', { pending_action_id: 'card-1', words: 'Only the first two' }]]);
});

test('a card he wants different still says its deadline when he opens it', async () => {
  serve([{ ...item(1), fact: 'Posts Thu, Dec 31, 12:05 PM', due: '2026-12-31T17:05:00Z', note: { words: 'Later', at: '2026-12-31T02:00:00Z' } }]);
  page();
  await press('Open: Sample change 1');
  expect(await screen.findByText('Posts Thu, Dec 31, 12:05 PM')).toBeInTheDocument();
});

test('what he answered shows there too, with when', async () => {
  serve([], {}, [], undefined, { ownerAnswered: [asking({ owner_answer: 'Floratam', owner_answered_at: '2026-12-31T02:00:00Z' })] });
  page();
  expect(await screen.findByText('Claude is working on (1)')).toBeInTheDocument();
  expect(screen.getByText(/^Answered, waiting for Claude, Dec 30/)).toBeInTheDocument();
});

test.each([['starting', /^Claude is starting, Dec 30/], ['working', /^Claude is on it, Dec 30/], ['missed', /^Not picked up, Dec 30/], ['stopped', /^Not finished, Dec 30/]])('what became of the chat his answer started: %s', async (state, words) => {
  const at = '2026-12-31T02:00:00Z';
  serve([], {}, [], undefined, { ownerAnswered: [asking({ owner_answer: 'Floratam', owner_answered_at: at })], starts: { [`${asking().id} ${at}`]: state } });
  page();
  expect(await screen.findByText(words)).toBeInTheDocument();
});

test('what Claude did without asking stands by itself, and Undo says why when it could not', async () => {
  serve([], { undo: 'It changed since, so it was not undone.' }, [], undefined, { finished: [
    { id: 'f1', title: 'Change Sample lead', fact: 'New → Duplicate', at: '2026-12-31T01:00:00Z', done: { id: 'd1', undone: false } },
    { id: 'f2', title: 'Change Other lead', fact: 'You undid this.', at: '2026-12-31T01:00:00Z', done: { id: 'd2', undone: true } }] });
  page();
  expect(await screen.findByText('Done for you (2)')).toBeInTheDocument();
  expect(screen.queryByText(/^Finished/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Undo: Change Other lead', hidden: true })).not.toBeInTheDocument();
  await press('Undo: Change Sample lead');
  expect(await screen.findByText('It changed since, so it was not undone.')).toBeInTheDocument();
  expect(fetch.mock.calls.some(([path]) => path.endsWith('/admin/agents/done/d1/undo'))).toBe(true);
});

test('the switch keeps a picked answer for next time, and is not there when it cannot be kept', async () => {
  serve([], {}, [asking({ can_keep: true })]);
  page();
  await press('Decide: Which grass for lawn plugging?');
  const keep = await screen.findByRole('switch', { name: 'Use this answer next time' });
  fireEvent.click(keep);
  // Words he writes are not kept, and the switch says so.
  fireEvent.change(screen.getByLabelText('Or type your answer'), { target: { value: 'Ask me later' } });
  expect(keep).toHaveAttribute('aria-checked', 'false');
  expect(keep).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Or type your answer'), { target: { value: '' } });
  await press('Match the lawn');
  await waitFor(() => expect(answersSent()).toEqual([{ answered_at: '2026-12-30T13:00:00Z', words: 'Match the lawn', next_time: true }]));
  cleanup();
  serve([], {}, [asking()]);
  page();
  await press('Decide: Which grass for lawn plugging?');
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
});

test('with words typed the switch is off, for a picked answer too', async () => {
  serve([], {}, [asking({ can_keep: true })]);
  page();
  await press('Decide: Which grass for lawn plugging?');
  fireEvent.click(await screen.findByRole('switch', { name: 'Use this answer next time' }));
  fireEvent.change(screen.getByLabelText('Or type your answer'), { target: { value: 'Ask me later' } });
  await press('Match the lawn');
  await waitFor(() => expect(answersSent()).toEqual([{ answered_at: '2026-12-30T13:00:00Z', words: 'Match the lawn' }]));
});

test('answers Claude uses are listed with how often, and can be removed', async () => {
  serve([], {}, [], undefined, { savedAnswers: [{ id: 'k1', ask: 'Which chart first?', answer: 'Bars', used: 2, used_at: '2026-12-31T02:00:00Z' }] });
  page();
  expect(await screen.findByText('Answers Claude uses (1)')).toBeInTheDocument();
  expect(screen.getByText(/Bars\s+Used 2 times, last Dec 30/)).toBeInTheDocument();
  await press('Remove: Which chart first?');
  await waitFor(() => expect(fetch.mock.calls.some(([path, options]) => path.endsWith('/admin/agents/saved-answers/k1') && options.method === 'DELETE')).toBe(true));
});

const prepayCard = { key: 'card:a', kind: 'call_prepay_choice', title: "Accept Pat Sample's annual prepay?", fact: '$472, first visit Jan 12', rows: [{ label: 'Draft invoice', value: '$472' }], lines: ['Nothing is sent to the customer.'], warnings: [], call_id: 'call-1', accept: { id: 'triage-1', expected_updated_at: '2026-12-31T02:00:00Z', preview_token: 'seen' } };
// The list names the card; its terms come when he opens it.
const listed = { key: prepayCard.key, kind: prepayCard.kind, title: prepayCard.title, fact: 'Call on Dec 31', call_id: prepayCard.call_id };
const complaint = { key: 'card:b', kind: 'prior_complaint_unresolved', title: "Is Lou Lee's complaint settled?", fact: '2 calls, last Dec 21', place: '2 calls, last Dec 21', quote: 'The grass is still brown.', call_id: 'call-2' };
const withCalls = (...calls) => ({ calls, questions: [], audits: [] });

test('accepting a call card sends the terms he saw to the card itself, then opens the next one', async () => {
  serve([], {}, [], withCalls(listed, complaint), { opened: prepayCard });
  page();
  await screen.findByText('Call on Dec 31');
  expect(fetch.mock.calls.some(([path]) => String(path).includes('/board/card/'))).toBe(false);
  await press("Decide: Accept Pat Sample's annual prepay?");
  expect(await screen.findByText('Nothing is sent to the customer.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Keep estimate open' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Open call' })).toHaveAttribute('href', '/admin/communications#tab=calls&call=call-1');
  fetch.mockImplementationOnce(async () => answer({ ok: true, warnings: [] }));
  await press('Accept');
  await waitFor(() => expect(fetch.mock.calls.some(([path]) => String(path).endsWith('/admin/triage/triage-1/accept-call-prepay'))).toBe(true));
  expect(sent()).toContainEqual(['accept-call-prepay', { expected_updated_at: '2026-12-31T02:00:00Z', preview_token: 'seen' }]);
  expect(await screen.findByText('The grass is still brown.')).toBeInTheDocument();
  await press('Done');
  await waitFor(() => expect(sent()).toContainEqual(['answer', { key: 'card:b', answer: 'done' }]));
});

test('an accept that went through with a problem after it says so before the next card', async () => {
  serve([], {}, [], withCalls(listed), { opened: prepayCard });
  page();
  await press("Decide: Accept Pat Sample's annual prepay?");
  await screen.findByRole('button', { name: 'Accept' });
  fetch.mockImplementationOnce(async () => answer({ ok: true, warnings: ['The plan was not added to the schedule.'] }));
  await press('Accept');
  expect(await screen.findByText('The plan was not added to the schedule.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
});

test('a card whose accept cannot run shows why and no Accept', async () => {
  serve([], {}, [], withCalls(listed), { opened: { ...prepayCard, accept: null, lines: [], warnings: ['The customer already has a plan.'] } });
  page();
  await press("Decide: Accept Pat Sample's annual prepay?");
  expect(await screen.findByText('The customer already has a plan.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
});

test('a card that closed since the list loaded says so and offers no answer', async () => {
  serve([], {}, [], withCalls(listed));
  page();
  await press("Decide: Accept Pat Sample's annual prepay?");
  expect(await screen.findByText('That one is not open anymore.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Accept$|Keep estimate open/ })).not.toBeInTheDocument();
});
