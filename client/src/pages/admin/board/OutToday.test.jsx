// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TECH_OUT_ALERTS_EVENT } from '../../../hooks/useDispatchBoard';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import OutToday from './OutToday';

const refusal = (status, message) => Object.assign(new Error(message), { status });
const SICK = { id: 'a1', reason: 'sick', note: null, parked_open_count: 0 };

// What the server holds, and what it answers to each kind of request.
let now;
let answers;
const kindOf = (path, options) => (path.endsWith('/auto-assign') ? 'assign' : options?.method || 'read');
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);

beforeEach(() => {
  now = { enabled: true, absence: null, auto_move_enabled: false };
  answers = {
    read: () => now,
    POST: (sent) => { now = { ...now, absence: { ...SICK, ...sent, parked_open_count: 2 } }; return { absence: now.absence }; },
    DELETE: () => { now = { ...now, absence: null }; return {}; },
    assign: () => { now = { ...now, absence: { ...now.absence, parked_open_count: 1 } }; return { moved: [{}], left_parked: [{}] }; },
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)](options?.body && JSON.parse(options.body)));
});
afterEach(cleanup);

const onChanged = vi.fn();
beforeEach(() => onChanged.mockReset());
const section = (patch) => <MemoryRouter><OutToday tech={{ id: 't1', name: 'Tech One', out_today: false, ...patch }} onChanged={onChanged} /></MemoryRouter>;
const lines = () => screen.getAllByRole('listitem').map((row) => row.textContent);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const form = () => screen.findByRole('combobox', { name: 'Reason' });
const answer = async (name) => fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name }));
const out = (patch) => { now = { ...now, absence: { ...SICK, ...patch } }; };

it('shows nothing where it is switched off, but a day off is shown and can be ended there too', async () => {
  answers.read = () => { throw refusal(404, 'Request failed'); };
  const { container, rerender } = render(section());
  await waitFor(() => expect(calls('read')).toHaveLength(1));
  expect(container).toBeEmptyDOMElement();
  answers.read = () => now;
  out({ reason: 'other' });
  rerender(section({ out_today: true }));
  await waitFor(() => expect(lines()).toEqual(['OtherReturned']));
});

it('Mark out asks first, sends the reason and the note, and says how many stops wait', async () => {
  render(section());
  fireEvent.change(await form(), { target: { value: 'emergency' } });
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: ' Car trouble ' } });
  tap('Mark out');
  const question = await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(question).toHaveTextContent('Mark Tech One out today? The stops they still have will wait on Follow-ups.');
  await answer('Cancel');
  expect(calls('POST')).toEqual([]);
  tap('Mark out');
  await answer('Mark out');
  await waitFor(() => expect(lines()).toEqual(['EmergencyCar troubleReturned', '2 stops wait']));
  expect(calls('POST')).toEqual([['/admin/tech-out/t1', { method: 'POST', body: JSON.stringify({ reason: 'emergency', note: 'Car trouble' }) }]]);
  expect(screen.getByRole('link', { name: '2 stops wait' })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&view=follow-ups');
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
});

it.each([
  ['a refusal', refusal(500, 'Try again in a moment.'), 'Not marked out. Try again in a moment.'],
  ['a lost connection', new TypeError('Failed to fetch'), 'Not marked out. Check your connection and try again.'],
])('%s is said by the button, and what was filled in stays', async (_name, error, words) => {
  answers.POST = () => { throw error; };
  render(section());
  fireEvent.change(await form(), { target: { value: 'no_show' } });
  tap('Mark out');
  await answer('Mark out');
  expect(await screen.findByRole('alert')).toHaveTextContent(words);
  expect(screen.getByLabelText('Reason')).toHaveValue('no_show');
  expect(screen.getByRole('button', { name: 'Mark out' })).toBeEnabled();
  expect(onChanged).not.toHaveBeenCalled();
});

it.each([
  ['marked out by someone else first', () => { out({ reason: 'emergency' }); throw refusal(409, 'already_out'); }, () => expect(lines()).toEqual(['EmergencyReturned'])],
  ['switched off meanwhile', () => { now = { enabled: false }; throw refusal(404, 'Request failed'); }, () => expect(screen.queryByText('Out today')).toBeNull()],
])('%s: what is on file is shown, and no error', async (_name, reply, shown) => {
  answers.POST = reply;
  render(section());
  await form();
  tap('Mark out');
  await answer('Mark out');
  await waitFor(shown);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['Returned ends it', () => answers.DELETE],
  ['Returned after someone else ended it', () => () => { now = { ...now, absence: null }; throw refusal(404, 'not_out'); }],
])('%s, and they can be marked out again', async (_name, reply) => {
  out();
  answers.DELETE = reply();
  render(section({ out_today: true }));
  await screen.findByRole('button', { name: 'Returned' });
  tap('Returned');
  await form();
  expect(calls('DELETE')[0][0]).toMatch(/^\/admin\/tech-out\/t1\?date=\d{4}-\d\d-\d\d$/);
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
});

it('Assign moves the stops that wait, and says what it did', async () => {
  now.auto_move_enabled = true;
  out({ parked_open_count: 2 });
  render(section({ out_today: true }));
  await screen.findByRole('button', { name: 'Assign the stops that wait' });
  tap('Assign the stops that wait');
  expect(await screen.findByText('1 stop moved.')).toBeInTheDocument();
  expect(lines()).toEqual(['SickReturned', '1 stop waitsAssign']);
  expect(JSON.parse(calls('assign')[0][1].body)).toEqual({ date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
  answers.assign = () => ({ moved: [], left_parked: [], failed: [{}] });
  tap('Assign the stops that wait');
  expect(await screen.findByText('No stop was moved. 1 failed. Try again.')).toBeInTheDocument();
  answers.assign = () => { throw refusal(500, 'Try again in a moment.'); };
  tap('Assign the stops that wait');
  expect(await screen.findByRole('alert')).toHaveTextContent('Not assigned. Try again in a moment.');
});

it('has no Assign where that is switched off, and nothing to assign when no stop waits', async () => {
  out({ parked_open_count: 1 });
  const { unmount } = render(section({ out_today: true }));
  await waitFor(() => expect(lines()).toEqual(['SickReturned', '1 stop waits']));
  unmount();
  now.auto_move_enabled = true;
  out({ parked_open_count: 0 });
  render(section({ out_today: true }));
  await waitFor(() => expect(lines()).toEqual(['SickReturned']));
});

it('counts again when a stop of theirs was dealt with, or one that may be theirs', async () => {
  out({ parked_open_count: 3 });
  render(section({ out_today: true }));
  await screen.findByText('3 stops wait');
  const news = (techId) => act(async () => { window.dispatchEvent(new CustomEvent(TECH_OUT_ALERTS_EVENT, { detail: { tech_id: techId } })); });
  out({ parked_open_count: 2 });
  await news('t9');
  expect(screen.getByText('3 stops wait')).toBeInTheDocument();
  await news('t1');
  expect(await screen.findByText('2 stops wait')).toBeInTheDocument();
  out({ parked_open_count: 1 });
  await news(null);
  expect(await screen.findByText('1 stop waits')).toBeInTheDocument();
});

it('a change made on another screen is read when the board brings it', async () => {
  const { rerender } = render(section());
  await form();
  out();
  rerender(section({ out_today: true }));
  await waitFor(() => expect(lines()).toEqual(['SickReturned']));
});

it('closed while it is saving: the board is read again all the same', async () => {
  let saved;
  answers.POST = () => new Promise((resolve) => { saved = resolve; });
  const { unmount } = render(section());
  await form();
  tap('Mark out');
  await answer('Mark out');
  await waitFor(() => expect(calls('POST')).toHaveLength(1));
  unmount();
  await act(async () => saved({}));
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it.each([
  ['Mark out', () => {}, false, 'Mark out'],
  ['Returned', () => out(), true, 'Returned'],
])('%s was saved but could not be read again: the card says it is not up to date, with Retry', async (button, before, outToday, still) => {
  before();
  render(section({ out_today: outToday }));
  await screen.findByRole('button', { name: button });
  answers.read = () => { throw refusal(500, 'Request failed'); };
  tap(button);
  if (!outToday) await answer(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('Out today is not up to date.');
  expect(screen.getByRole('button', { name: still })).toBeEnabled();
  expect(onChanged).toHaveBeenCalledTimes(1);
  answers.read = () => now;
  tap('Retry');
  await screen.findByRole('button', { name: outToday ? 'Mark out' : 'Returned' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a failed read keeps what was typed, and says nothing where it is switched off', async () => {
  const { rerender } = render(section());
  await form();
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Car trouble' } });
  answers.read = () => { throw refusal(500, 'Request failed'); };
  rerender(section({ out_today: undefined }));
  await screen.findByRole('alert');
  expect(screen.getByLabelText('Note')).toHaveValue('Car trouble');
  cleanup();
  answers.read = () => ({ enabled: false });
  const off = render(section());
  await waitFor(() => expect(calls('read').length).toBeGreaterThan(2));
  answers.read = () => { throw refusal(500, 'Request failed'); };
  const asked = calls('read').length;
  off.rerender(section({ out_today: true }));
  await waitFor(() => expect(calls('read').length).toBeGreaterThan(asked));
  await act(async () => {});
  expect(off.container).toBeEmptyDOMElement();
});

it('says so when it did not load, with Retry', async () => {
  answers.read = () => { throw refusal(500, 'Request failed'); };
  render(section());
  expect(await screen.findByRole('alert')).toHaveTextContent('Out today did not load.');
  answers.read = () => now;
  tap('Retry');
  await form();
});
