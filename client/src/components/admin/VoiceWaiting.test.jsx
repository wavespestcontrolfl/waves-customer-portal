// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceWaiting from './VoiceWaiting';

const item = (n, extra = {}) => ({ id: `card-${n}`, taskId: `task-${n}`, said: `Move sample customer ${n} to Thursday`, saidAt: '2026-12-22T19:05:00Z', card: null, ...extra });
const card = (id) => ({ id, tool: 'reschedule_appointment', summary: 'Move a visit', params: {}, expiresInMs: 600000 });
const bar = (waiting, answers = {}) => vi.fn(async (path) => {
  if (path.endsWith('/waiting')) return { waiting };
  const answer = answers[path.split('/').pop()];
  if (answer instanceof Error) throw answer;
  return answer;
});
afterEach(cleanup);

test('shows the words that were said, and Review opens a new card in place without confirming it', async () => {
  const request = bar([item(1)], { 'show-again': { pendingAction: card('fresh') } });
  render(<VoiceWaiting request={request} />);
  expect(await screen.findByText('“Move sample customer 1 to Thursday”')).toBeInTheDocument();
  expect(screen.getByText('Said 2:05 PM')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(await screen.findByRole('button', { name: 'Confirm' })).toBeInTheDocument();
  expect(request.mock.calls.map(([path]) => path.split('/').pop())).toEqual(['waiting', 'show-again']);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ pending_action_id: 'card-1' });
});

test('a card that has not ended yet is shown as it is', async () => {
  const request = bar([item(1, { card: card('card-1') })]);
  render(<VoiceWaiting request={request} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review' }));
  expect(await screen.findByRole('button', { name: 'Confirm' })).toBeInTheDocument();
  expect(request).toHaveBeenCalledTimes(1);
});

test('Drop it removes the request; a refusal is said on its own row', async () => {
  const request = bar([item(1), item(2)], { 'cancel-action': { cancelled: true }, 'show-again': new Error('That visit is already done.') });
  render(<VoiceWaiting request={request} />);
  fireEvent.click((await screen.findAllByRole('button', { name: 'Drop it' }))[0]);
  await waitFor(() => expect(screen.queryByText(/customer 1/)).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That visit is already done.');
  expect(screen.getByText(/customer 2/)).toBeInTheDocument();
});

test('three rows first, the rest on request; the request on screen is not repeated', async () => {
  render(<VoiceWaiting request={bar([1, 2, 3, 4, 5].map((n) => item(n)))} currentTask={{ taskId: 'task-2' }} />);
  expect(await screen.findAllByRole('listitem')).toHaveLength(3);
  expect(screen.queryByText(/customer 2/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(4);
});

test('nothing shows with nothing waiting, or with the switch off', async () => {
  const off = vi.fn().mockRejectedValue(new Error('Not found'));
  const { container } = render(<><VoiceWaiting request={bar([])} /><VoiceWaiting request={off} /></>);
  await waitFor(() => expect(off).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
});
