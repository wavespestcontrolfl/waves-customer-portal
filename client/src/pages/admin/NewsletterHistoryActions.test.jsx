// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NewsletterPage from './NewsletterPage';

vi.mock('./EmailAutomationsPanelV2', () => ({ default: () => <div>Automations</div> }));
beforeEach(() => { localStorage.setItem('waves_admin_token', 'fixture'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const send = (overrides = {}) => ({
  id: 'send-1',
  subject: 'Synthetic weekly issue',
  status: 'failed',
  recipient_count: 10,
  delivered_count: 0,
  ...overrides,
});

// History on the page. `rows()` is the campaign list of the moment and `answer`
// what an action route says. `sent` collects the action requests, `reads` counts
// the list reads.
function openHistory(rows, answer = () => response({ accepted: true })) {
  const log = { sent: [], reads: 0 };
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const path = String(url).split('?')[0];
    if (options.method && options.method !== 'GET') {
      log.sent.push(`${options.method} ${path.replace('/api/admin/newsletter', '')}`);
      return answer();
    }
    if (path.endsWith('/sends')) {
      log.reads += 1;
      return response({ sends: rows(), counts: {} });
    }
    if (path.endsWith('/subscribers')) return response({ subscribers: [], counts: { active: 10 } });
    return response({});
  }));
  render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage /></MemoryRouter>);
  return log;
}
const question = () => screen.findByRole('dialog', { name: 'Confirmation' });
const noQuestion = () => waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).not.toBeInTheDocument());
// The answer to an action comes in a box with one button, in front of whatever row was pressed.
const told = async (line) => {
  const box = (await screen.findByText(line)).closest('[role="dialog"]');
  expect(within(box).getAllByRole('button').map((b) => b.textContent)).toEqual(['OK']);
  return box;
};
// A second, sent campaign: it carries no action, and its delivered figure shows
// on screen, so a test can see that a refreshed list has landed.
const other = (delivered) => send({ id: 'send-2', subject: 'Synthetic older issue', status: 'sent', delivered_count: delivered });
const refreshed = async () => {
  fireEvent(window, new Event('focus'));
  await screen.findByText('10 (100%)');
};

it('says a campaign that never went out goes to everyone on its list, and sends nothing on Cancel', async () => {
  const log = openHistory(() => [send({ resume_sends_to_all: true })]);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  const asked = await question();
  expect(asked).toHaveTextContent('Resume "Synthetic weekly issue"? It never went out, so it is sent to everyone on its list.');
  expect(within(asked).queryByRole('button', { name: 'Resume send' })).not.toBeInTheDocument();
  fireEvent.click(within(asked).getByRole('button', { name: 'Cancel' }));
  await noQuestion();
  expect(log.sent).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  fireEvent.click(within(await question()).getByRole('button', { name: 'Send to everyone' }));
  await waitFor(() => expect(log.sent).toEqual(['POST /sends/send-1/resume']));
});

it.each([
  ['Resume', send({ resume_sends_to_all: false }), 'Resume "Synthetic weekly issue"? It is sent only to the people it has not reached yet.', 'Resume send'],
  ['Resume', send({ status: 'sent', correctable: true }), 'Resume "Synthetic weekly issue"? It is sent only to the people it has not reached yet.', 'Resume send'],
  ['Recover stalled send', send({ status: 'sending', sending_stale: true }), 'Recover "Synthetic weekly issue"? It is sent only to the people it has not reached yet.', 'Recover send'],
  ['Recover stalled send', send({ status: 'sending', sending_stale: true, resume_sends_to_all: true }), 'Recover "Synthetic weekly issue"? It never went out, so it is sent to everyone on its list.', 'Send to everyone'],
])('%s asks with who gets the campaign (%#)', async (rowButton, row, text, confirmLabel) => {
  const log = openHistory(() => [row]);
  fireEvent.click(await screen.findByRole('button', { name: rowButton }));
  const asked = await question();
  expect(asked).toHaveTextContent(text);
  fireEvent.click(within(asked).getByRole('button', { name: confirmLabel }));
  await waitFor(() => expect(log.sent).toEqual(['POST /sends/send-1/resume']));
});

it('keeps a yes through a list refresh that changed nothing about the campaigns with an action', async () => {
  let delivered = 5;
  const log = openHistory(() => [send({ status: 'scheduled', scheduled_for: '2035-01-01T15:00:00.000Z' }), other(delivered)]);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel schedule' }));
  const asked = await question();
  expect(asked).toHaveTextContent('Cancel the scheduled send of "Synthetic weekly issue" and return it to draft?');
  delivered = 10;
  await refreshed();

  fireEvent.click(within(asked).getByRole('button', { name: 'Cancel send' }));
  await waitFor(() => expect(log.sent).toEqual(['POST /sends/send-1/cancel-schedule']));
  await noQuestion();
});

it('drops a yes when the campaign changed while the question was open, and says so', async () => {
  let rows = [send({ resume_sends_to_all: false }), other(5)];
  const log = openHistory(() => rows);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  const asked = await question();
  expect(asked).toHaveTextContent('It is sent only to the people it has not reached yet.');

  // The same campaign now has nobody queued: a yes would mail its whole list.
  rows = [send({ resume_sends_to_all: true }), other(10)];
  await refreshed();
  fireEvent.click(within(asked).getByRole('button', { name: 'Resume send' }));
  fireEvent.click(within(await told('The campaigns changed while you were asked. Nothing was done.')).getByRole('button', { name: 'OK' }));
  expect(log.sent).toEqual([]);

  // Asked again, the question is the true one for the campaign as it is now.
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  expect(await question()).toHaveTextContent('It never went out, so it is sent to everyone on its list.');
});

it.each([
  [409, { error: 'campaign is actively sending; refusing to resume', code: 'STILL_SENDING' }, 'This campaign is still sending.'],
  [409, { error: 'campaign already claimed', code: 'ALREADY_CLAIMED' }, 'This campaign is already being sent.'],
  [400, { error: 'no outstanding deliveries to resume', code: 'NOTHING_TO_RESUME' }, 'Nobody is left to send to.'],
  [400, { error: 'campaign no longer passes validation; correct the copy and resume again: Subject line is required', code: 'VALIDATION_FAILED' }, 'This campaign did not pass its content checks. Nothing was sent.'],
  [400, { error: 'the segment filter names a holdout this server does not know', code: 'UNKNOWN_HOLDOUT' }, 'This campaign cannot be resumed as it stands. Nothing was sent.'],
  [500, { error: 'SendGrid not configured (SENDGRID_API_KEY missing)' }, 'Could not resume this campaign. Try again.'],
])('shows a refused resume (%i %#) in plain words and reads the list again', async (status, body, line) => {
  const log = openHistory(() => [send()], () => response(body, status));
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  fireEvent.click(within(await question()).getByRole('button', { name: 'Resume send' }));
  const reads = log.reads;
  await told(line);
  expect(document.body).not.toHaveTextContent(body.error);
  await waitFor(() => expect(log.reads).toBeGreaterThan(reads));
});

it('sends one request when the row button is pressed again while the first is out', async () => {
  let finish;
  const log = openHistory(() => [send()], () => new Promise((resolve) => { finish = resolve; }));
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  fireEvent.click(within(await question()).getByRole('button', { name: 'Resume send' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await noQuestion();

  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  expect(screen.queryByRole('dialog', { name: 'Confirmation' })).not.toBeInTheDocument();
  finish(response({ accepted: true }));
  await waitFor(() => expect(log.reads).toBeGreaterThan(1));
  expect(log.sent).toEqual(['POST /sends/send-1/resume']);
});

it('names the draft it deletes, and says when it is no longer a draft', async () => {
  let refuse = false;
  const log = openHistory(
    () => [send({ status: 'draft', subject: 'Synthetic draft issue' })],
    () => (refuse ? response({ error: 'can only delete drafts' }, 400) : response({ success: true })),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  const asked = await question();
  expect(asked).toHaveTextContent('Delete "Synthetic draft issue"?');
  expect(asked).not.toHaveTextContent(/autopilot/i);
  fireEvent.click(within(asked).getByRole('button', { name: 'Delete draft' }));
  await waitFor(() => expect(log.sent).toEqual(['DELETE /sends/send-1']));
  await waitFor(() => expect(log.reads).toBeGreaterThan(1));
  await noQuestion();

  refuse = true;
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  fireEvent.click(within(await question()).getByRole('button', { name: 'Delete draft' }));
  await told('This is no longer a draft. Nothing was deleted.');
});

it('says when a send is no longer scheduled', async () => {
  openHistory(
    () => [send({ status: 'scheduled', subject: '', scheduled_for: '2035-01-01T15:00:00.000Z' })],
    () => response({ error: 'scheduled send was already claimed; it was not cancelled' }, 409),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel schedule' }));
  const asked = await question();
  expect(asked).toHaveTextContent('Cancel the scheduled send of this campaign and return it to draft?');
  fireEvent.click(within(asked).getByRole('button', { name: 'Cancel send' }));
  await told('This send is no longer scheduled. Nothing was cancelled.');
});
