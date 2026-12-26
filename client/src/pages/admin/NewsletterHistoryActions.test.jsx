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
// the list reads, `record` collects every other read and `read` answers it.
function openHistory(rows, answer = () => response({ accepted: true }), read = () => response({})) {
  const log = { sent: [], reads: 0, record: [] };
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
    log.record.push(path.replace('/api/admin/newsletter', ''));
    return read(path);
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
// A second, sent campaign: it carries no action, and its open figure shows
// on screen, so a test can see that a refreshed list has landed.
const other = (delivered) => send({ id: 'send-2', subject: 'Synthetic older issue', status: 'sent', delivered_count: delivered, opened_count: delivered, rates: { openRate: 1 } });
const refreshed = async () => {
  fireEvent(window, new Event('focus'));
  await screen.findByText('10 of 10 opened');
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
  ['Recover', send({ status: 'sending', sending_stale: true }), 'Recover "Synthetic weekly issue"? It is sent only to the people it has not reached yet.', 'Recover send'],
  ['Recover', send({ status: 'sending', sending_stale: true, resume_sends_to_all: true }), 'Recover "Synthetic weekly issue"? It never went out, so it is sent to everyone on its list.', 'Send to everyone'],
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

// ── The rows and a campaign's record ────────────────────────────────
const rowOf = async (subject) => (await screen.findByText(subject)).closest('li');

it('shows each campaign as its subject and the facts that decide what to do, red only where a look is needed', async () => {
  openHistory(() => [
    // 03:00 UTC on Jan 1 is still Dec 31 in Florida.
    send({ id: 'a', subject: 'Synthetic sent issue', status: 'sent', sent_at: '2035-01-01T03:00:00.000Z', recipient_count: 152, delivered_count: 150, rates: { openRate: 0.534, bounceRate: 0.01 } }),
    send({ id: 'b', subject: 'Synthetic bounced issue', status: 'sent', sent_at: '2035-01-08T15:00:00.000Z', recipient_count: 160, delivered_count: 155, rates: { openRate: 0.4, bounceRate: 0.031 } }),
    // Three addresses: too few for a rate, so the row counts them, and one bounce is not marked.
    send({ id: 'i', subject: 'Synthetic tiny issue', status: 'sent', sent_at: '2035-01-09T15:00:00.000Z', recipient_count: 3, delivered_count: 2, opened_count: 1, rates: { openRate: 0.5, bounceRate: 0.333 } }),
    send({ id: 'c', subject: 'Synthetic draft issue', status: 'draft', recipient_count: 0, created_at: '2035-01-02T15:00:00.000Z' }),
    send({ id: 'd', subject: 'Synthetic scheduled issue', status: 'scheduled', recipient_count: 0, scheduled_for: '2035-01-15T15:00:00.000Z' }),
    send({ id: 'e', subject: 'Synthetic failed issue' }),
    send({ id: 'f', subject: 'Synthetic stalled issue', status: 'sending', sending_stale: true }),
    send({ id: 'g', subject: 'Synthetic sending issue', status: 'sending' }),
    send({ id: 'h', subject: '', status: 'draft', recipient_count: 0 }),
  ]);
  expect((await rowOf('Synthetic sent issue')).textContent).toBe('Synthetic sent issueDec 31, 2034 · 53% opened');
  expect((await rowOf('Synthetic bounced issue')).textContent).toBe('Synthetic bounced issueJan 8, 2035 · 40% opened · 3.1% bounced');
  expect((await rowOf('Synthetic tiny issue')).textContent).toBe('Synthetic tiny issueJan 9, 2035 · 1 of 2 opened');
  expect((await rowOf('Synthetic draft issue')).textContent).toBe('Synthetic draft issueDraft · Jan 2, 2035Delete');
  expect((await rowOf('Synthetic scheduled issue')).textContent).toMatch(/^Synthetic scheduled issueScheduled for Jan 15, 2035, 10:00\sAM ESTCancel schedule$/);
  expect((await rowOf('Synthetic failed issue')).textContent).toBe('Synthetic failed issueFailedResume');
  expect((await rowOf('Synthetic stalled issue')).textContent).toBe('Synthetic stalled issueStalledRecover');
  expect((await rowOf('Synthetic sending issue')).textContent).toBe('Synthetic sending issueSending…');
  expect((await rowOf('No subject')).textContent).toBe('No subjectDraftDelete');
  for (const red of ['3.1% bounced', 'Failed', 'Stalled']) expect(screen.getByText(red)).toHaveClass('text-alert-fg');
  for (const plain of ['53% opened', 'Draft', 'Sending…']) expect(screen.getAllByText(plain)[0]).not.toHaveClass('text-alert-fg');

  // A campaign that went out opens its record; a draft or a scheduled one has nothing to open.
  expect(within(await rowOf('Synthetic sent issue')).getByRole('button')).toHaveTextContent('Synthetic sent issue');
  expect(within(await rowOf('Synthetic draft issue')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Delete']);
  expect(within(await rowOf('Synthetic scheduled issue')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel schedule']);

  // What the row no longer prints, and the three Show buttons that are gone.
  for (const gone of ['Past sends', 'Delivered', 'Unsub', 'Bounced', 'Segmented', 'Sent']) expect(screen.queryByText(gone)).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/\d campaigns?|not sent|Admin ·/);
  expect(screen.queryByRole('button', { name: /A\/B|quiz|feedback/i })).not.toBeInTheDocument();
});

const sentIssue = (overrides = {}) => send({
  id: 'send-2', subject: 'Synthetic sent issue', status: 'sent', sent_at: '2035-01-01T15:00:00.000Z',
  recipient_count: 100, delivered_count: 80, opened_count: 40, clicked_count: 10, bounced_count: 20, unsubscribed_count: 1, complained_count: 0,
  rates: { openRate: 0.5, bounceRate: 0.2, complaintRate: 0 },
  ...overrides,
});

it('opens a campaign record: its figures as bars, then the A/B split, the quiz and the reactions, each read once', async () => {
  const log = openHistory(
    () => [sentIssue({ subject_b: 'Synthetic subject B', has_quiz: true, segment_filter: { zone: 'venice' } })],
    undefined,
    (path) => (path.endsWith('/quiz-results')
      ? response({ totalResponses: 3, responseRate: 3, totalRecipients: 100, quizzes: [{ quizId: 'q1', question: 'Synthetic question?', responses: 3, answers: [{ key: 'a', label: 'Synthetic answer', count: 3 }] }] })
      : response({
        variantStats: { a: { total: 5, delivered: 4, opened: 3, clicked: 1 }, b: { total: 5, delivered: 4, opened: 1, clicked: 0 } },
        feedback: { reactions: { great: 2, okay: 1 }, missing: {} },
      })),
  );
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic sent issue/ }));
  const record = await screen.findByRole('dialog', { name: 'Synthetic sent issue' });
  const bar = (label) => within(record).getByText(label, { selector: 'span' }).closest('li').textContent;
  expect([bar('Sent'), bar('Delivered'), bar('Opened'), bar('Clicked')]).toEqual(['Sent100', 'Delivered80 · 80%', 'Opened40 · 50%', 'Clicked10 · 13%']);
  const figure = (label) => within(record).getByText(label, { selector: 'dt' }).nextSibling;
  expect(figure('Bounced')).toHaveTextContent('20');
  expect(figure('Bounced')).toHaveClass('text-alert-fg');
  expect(figure('Unsubscribed')).toHaveTextContent('1');
  expect(figure('Marked as spam')).toHaveTextContent('0');
  expect(figure('Marked as spam')).not.toHaveClass('text-alert-fg');
  expect(within(record).getByText('Segmented')).toBeInTheDocument();

  expect(await within(record).findByText('Variant A')).toBeInTheDocument();
  // The second subject is shown only here, so it is never cut short; its opens read like the bars above.
  expect(within(record).getByText('Synthetic subject B')).not.toHaveClass('truncate');
  expect(within(record).getByText('3 · 75%')).toBeInTheDocument();
  expect(within(record).getByText('1 · 25%')).toBeInTheDocument();
  expect(within(record).getByText('Winner').parentElement).toHaveTextContent('Variant A');
  expect(record.querySelector('.uppercase')).toBeNull();
  expect(await within(record).findByText('Synthetic question?')).toBeInTheDocument();
  expect(within(record).getByText('👍 Great')).toBeInTheDocument();
  expect(within(record).queryByText('Loading…')).not.toBeInTheDocument();
  expect([...log.record].sort()).toEqual(['/sends/send-2', '/sends/send-2/quiz-results']);

  // A refresh of the list behind it does not read the record again.
  const reads = log.reads;
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(log.reads).toBeGreaterThan(reads));
  expect(log.record).toHaveLength(2);

  fireEvent.click(within(record).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('leaves out the parts of a record that have nothing in them, reads no quiz for a campaign without one, and marks no bounce on a handful of addresses', async () => {
  const tiny = sentIssue({ recipient_count: 3, delivered_count: 2, opened_count: 1, bounced_count: 1, rates: { openRate: 0.5, bounceRate: 0.333, complaintRate: 0 } });
  const log = openHistory(() => [tiny], undefined, () => response({ variantStats: null, feedback: { reactions: {}, missing: {} } }));
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic sent issue/ }));
  const record = await screen.findByRole('dialog', { name: 'Synthetic sent issue' });
  await waitFor(() => expect(within(record).queryByText('Loading…')).not.toBeInTheDocument());
  expect(log.record).toEqual(['/sends/send-2']);
  expect(record).not.toHaveTextContent(/Variant|reaction|response|yet|Segmented/);
  // One bounce among three addresses is counted, not marked.
  expect(within(record).getByText('Bounced', { selector: 'dt' }).nextSibling).toHaveTextContent('1');
  expect(within(record).getByText('Bounced', { selector: 'dt' }).nextSibling).not.toHaveClass('text-alert-fg');
  expect(within(record).getAllByRole('button').map((b) => b.textContent.trim()).filter(Boolean)).toContain('Close');
});

it('opens a record for a send that stopped part way with its count still at 0 and for a draft with two subjects, not for one nobody was queued for, which says on its row that it is segmented', async () => {
  openHistory(
    () => [
      // A worker that stops after a batch leaves recipient_count at 0; the deliveries are real.
      send({ id: 'p', subject: 'Synthetic part way issue', status: 'failed', recipient_count: 0, delivered_count: 4, opened_count: 2, resume_sends_to_all: false }),
      send({ id: 'n', subject: 'Synthetic never queued issue', status: 'failed', recipient_count: 0, resume_sends_to_all: true, segment_filter: { tags: ['synthetic'] } }),
      send({ id: 'g', subject: 'Synthetic segment draft', status: 'draft', recipient_count: 0, created_at: '2035-01-02T15:00:00.000Z', segment_filter: { tags: ['synthetic'] } }),
      send({ id: 't', subject: 'Synthetic two subject draft', subject_b: 'Synthetic second subject', status: 'draft', created_at: '2035-01-02T15:00:00.000Z' }),
    ],
    undefined,
    (path) => response(path.endsWith('/sends/p') ? { variantStats: { a: { total: 4, delivered: 4, opened: 2, clicked: 0 } } } : { variantStats: {} }),
  );
  expect(within(await rowOf('Synthetic never queued issue')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Resume']);
  // With no record to carry it, the segment is said on the row.
  expect((await rowOf('Synthetic never queued issue')).textContent).toBe('Synthetic never queued issueFailed · SegmentedResume');
  expect((await rowOf('Synthetic segment draft')).textContent).toBe('Synthetic segment draftDraft · Jan 2, 2035 · SegmentedDelete');

  fireEvent.click(screen.getByRole('button', { name: /Synthetic part way issue/ }));
  const partWay = await screen.findByRole('dialog', { name: 'Synthetic part way issue' });
  expect(within(partWay).getByText('Delivered', { selector: 'span' }).closest('li')).toHaveTextContent('Delivered4');
  expect(await within(partWay).findByText('Variant A')).toBeInTheDocument();
  fireEvent.click(within(partWay).getByRole('button', { name: 'Close' }));

  fireEvent.click(screen.getByRole('button', { name: /Synthetic two subject draft/ }));
  const draft = await screen.findByRole('dialog', { name: 'Synthetic two subject draft' });
  expect(await within(draft).findByText('Synthetic second subject')).toBeInTheDocument();
  expect(within(draft).getAllByText('No deliveries recorded.')).toHaveLength(2);
});

it('prints no lifetime figures: a campaign over a limit is marked on its own row', async () => {
  openHistory(() => [send({ id: 'j', subject: 'Synthetic reported issue', status: 'sent', sent_at: '2035-01-10T15:00:00.000Z', recipient_count: 150, delivered_count: 150, rates: { openRate: 0.4, bounceRate: 0, complaintRate: 0.0067 } })]);
  expect((await rowOf('Synthetic reported issue')).textContent).toBe('Synthetic reported issueJan 10, 2035 · 40% opened · 0.7% marked as spam');
  expect(screen.getByText('0.7% marked as spam')).toHaveClass('text-alert-fg');
  for (const gone of ['Delivery', 'Complaint', 'Unsub', 'Click', 'Bounce']) expect(screen.queryByText(gone)).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/Pooled across|of all emails/);
});
