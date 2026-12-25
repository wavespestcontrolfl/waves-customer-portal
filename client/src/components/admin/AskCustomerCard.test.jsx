// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import AskCustomerCard, { useAskLive } from './AskCustomerCard';

const year = new Date().getFullYear();
const CARD = { customer_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Synthetic Person', phone: '+19415550100',
  today: [{ service: 'Roach treatment', time: '14:00', status: 'on_site' }],
  last_visit: { service: 'Quarterly pest', date: `${year}-07-09` },
  last_bill: { status: 'paid', total: 180, paid_on: `${year}-07-28`, sent_on: `${year}-07-09` } };
const show = (shown, props) => render(<MemoryRouter><AskCustomerCard shown={shown} canCall onPick={vi.fn()} onNavigate={vi.fn()} {...props} /></MemoryRouter>);
const withBill = last_bill => show({ card: { ...CARD, last_bill } });
afterEach(cleanup);

it('shows today, the last visit and the last bill, with links to the screens that already exist', () => {
  show({ card: CARD });
  expect(screen.getByText('Roach treatment, 2 PM, on site')).toBeInTheDocument();
  expect(screen.getByText('Jul 9, Quarterly pest')).toBeInTheDocument();
  expect(screen.getByText('$180.00, paid Jul 28')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Call Synthetic Person' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Text Synthetic Person' })).toHaveAttribute('href',
    `/admin/communications?phone=%2B19415550100&customerId=${CARD.customer_id}&action=sms#tab=sms`);
  expect(screen.getByRole('link', { name: 'Open Synthetic Person' })).toHaveAttribute('href', `/admin/customers?customerId=${CARD.customer_id}`);
});

it('uses the phone\'s own dialer for a login the call route refuses, and no Call or Text without a number', () => {
  show({ card: CARD }, { canCall: false });
  expect(screen.getByRole('link', { name: 'Call Synthetic Person' })).toHaveAttribute('href', 'tel:+19415550100');
  cleanup();
  show({ card: { ...CARD, phone: null } });
  expect(screen.queryByText('Call')).toBeNull();
  expect(screen.queryByText('Text')).toBeNull();
  expect(screen.getByText('Open')).toBeInTheDocument();
});

it.each([
  [{ status: 'viewed', total: 180, sent_on: `${year}-07-09` }, '$180.00, sent Jul 9'],
  [{ status: 'overdue', total: 180, sent_on: null }, '$180.00'],
  [{ status: 'prepaid', total: 180, paid_on: `${year}-07-28` }, '$180.00, prepaid'],
  [{ status: 'processing', total: 180, sent_on: `${year}-07-09` }, '$180.00, sent Jul 9'],
  [{ status: 'refunded', total: 180, sent_on: `${year}-07-09` }, '$180.00, refunded'],
  [null, 'None yet'],
])('says plainly how the last bill stands: %j', (bill, words) => {
  withBill(bill);
  expect(screen.getByText(words)).toBeInTheDocument();
});

it('leaves the bill line out when the server could not tell who pays', () => {
  withBill(undefined);
  expect(screen.queryByText('Last bill')).toBeNull();
});

it('asks which person when it could be two, once the answer is in', () => {
  const onPick = vi.fn();
  show({ choices: [{ customer_id: 'one', name: 'Alex Sample', address: '1 Test Way' }, { customer_id: 'two', name: 'Alec Sample', address: '' }] }, { onPick });
  fireEvent.click(screen.getByRole('button', { name: /Alec Sample/ }));
  expect(onPick).toHaveBeenCalledWith('two');
  fireEvent.click(screen.getByRole('button', { name: /Alex Sample/ }));
  expect(onPick).toHaveBeenLastCalledWith('one');
  cleanup();
  show({ choices: [{ customer_id: 'one', name: 'Alex Sample', address: '' }] }, { running: true });
  expect(screen.queryByText('Which customer?')).toBeNull();
});

it('only ever shows the newest question\'s card, and nothing when the read fails', async () => {
  const waiting = [];
  const request = vi.fn(() => new Promise((resolve, reject) => waiting.push({ resolve, reject })));
  const { result } = renderHook(() => useAskLive(request));
  const words = [];
  act(() => { words.push(result.current.ask('first'), result.current.ask('second')); });
  await act(async () => waiting[0].resolve({ card: CARD }));
  act(() => words[0]('Words of the first'));
  expect(result.current).toMatchObject({ shown: null, words: '' });
  await act(async () => waiting[1].resolve({ card: { ...CARD, name: 'Second' } }));
  act(() => words[1]('Words of the second'));
  expect(result.current.shown.card.name).toBe('Second');
  expect(result.current.words).toBe('Words of the second');
  act(() => { result.current.ask('third'); });
  expect(result.current).toMatchObject({ shown: null, words: '' });
  await act(async () => waiting[2].reject(new Error('offline')));
  expect(result.current.shown).toBeNull();
});

it('a refresh of the same request keeps its card; another request drops it; a pick loads that person', async () => {
  const request = vi.fn(async () => ({ card: CARD }));
  const { result } = renderHook(() => useAskLive(request));
  await act(async () => { result.current.ask('first'); });
  act(() => result.current.follow(undefined, true));
  expect(result.current.shown.card.name).toBe(CARD.name);
  act(() => result.current.follow(undefined, false));
  expect(result.current.shown).toBeNull();
  await act(async () => result.current.follow({ customer_id: 'picked' }, true));
  expect(JSON.parse(request.mock.calls.at(-1)[1].body)).toEqual({ customer_id: 'picked' });
});

it('reads the same customer again after a confirmed change, with the old number gone at once', async () => {
  const answers = [{ card: CARD }, { card: { ...CARD, phone: '+19415550199' } }];
  const request = vi.fn(async () => answers.shift());
  const { result } = renderHook(() => useAskLive(request));
  act(() => result.current.refresh());
  expect(request).not.toHaveBeenCalled(); // no card, nothing to read
  await act(async () => { result.current.ask('first'); });
  act(() => result.current.refresh());
  expect(result.current.shown).toBeNull();
  await waitFor(() => expect(result.current.shown.card.phone).toBe('+19415550199'));
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ customer_id: CARD.customer_id });
});

it.each([['fails', () => Promise.reject(new Error('offline'))], ['finds nobody', async () => ({})]])('a second read that %s takes the old card away', async (_how, second) => {
  const request = vi.fn(async () => ({ card: CARD }));
  const { result } = renderHook(() => useAskLive(request));
  await act(async () => { result.current.ask('first'); });
  request.mockImplementation(second);
  await act(async () => result.current.refresh());
  expect(result.current.shown).toBeNull();
});

it('shows nobody while the answer itself asks which customer, or over the list of old conversations', () => {
  const task = { taskState: 'needs_information', candidates: [{ customer_id: 'one' }, { customer_id: 'two' }] };
  expect(show({ card: CARD }, { task }).container).toBeEmptyDOMElement();
  expect(show({ card: CARD }, { hidden: true }).container).toBeEmptyDOMElement();
});

it('keeps the card when the answer settled who was meant, and for the next question asked meanwhile', () => {
  const candidates = [{ customer_id: 'one' }];
  show({ card: CARD }, { task: { taskState: 'responded', candidates } });
  expect(screen.getByText(CARD.name)).toBeInTheDocument();
  cleanup();
  show({ card: CARD }, { running: true, task: { taskState: 'needs_information', candidates } });
  expect(screen.getByText(CARD.name)).toBeInTheDocument();
});

it('drops the card when the answer turned out to be about somebody else', () => {
  const task = (customer_id) => ({ taskState: 'responded', taskTarget: { customer_id } });
  expect(show({ card: CARD }, { task: task('somebody-else') }).container).toBeEmptyDOMElement();
  show({ card: CARD }, { task: task(CARD.customer_id) });
  expect(screen.getByText(CARD.name)).toBeInTheDocument();
});

it('does not ask which customer beside names that are already on screen', () => {
  show({ choices: [{ customer_id: 'one', name: 'Alex Sample' }] }, { asked: [undefined, [{}]] });
  expect(screen.queryByText('Which customer?')).toBeNull();
});
