// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NotificationBell from '../NotificationBell';
import { setDictationPending } from '../../hooks/dictationPending';
import { adminFetch } from '../../lib/adminFetch';

vi.mock('../../lib/adminFetch', async (load) => ({ ...(await load()), adminFetch: vi.fn() }));

const ID = '00000000-0000-4000-8000-0000000000c1';
const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const row = (over = {}) => ({
  id: ID, category: 'estimate', title: 'Estimates: Dana Example viewed the estimate', body: 'Two views today.',
  link: '/admin/estimates?estimateId=est-1', created_at: new Date().toISOString(), read_at: null, version: 'v1',
  metadata: { dedupeKey: 'estimate-viewed:est-1', estimateId: 'est-1' }, text: 'draft',
  actions: [{ id: 'call', label: 'Call' }], ...over,
});
const preview = { editVersion: 'e1', messageVersion: 'm1', messages: { sms: 'Hi Dana, your estimate: https://example.test/e/1 Reply STOP to opt out.' } };
const sends = (path) => adminFetch.mock.calls.filter(([url]) => url === path).map(([, options]) => options.body);
let puts;

async function open(n, routes) {
  global.fetch = vi.fn(async (url, options = {}) => {
    if (options.method === 'PUT') puts.push([String(url), options.body && JSON.parse(options.body)]);
    if (options.method === 'PUT') return answer({ success: true });
    return answer(String(url).includes('/unread-count') ? { count: 1 } : { notifications: [n] });
  });
  adminFetch.mockImplementation(async (path) => routes[path]());
  render(<NotificationBell type="admin" />);
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  await screen.findByRole('group', { name: 'Alert actions' });
}
const buttons = () => Array.from(screen.getByRole('group', { name: 'Alert actions' }).querySelectorAll('button')).map((b) => b.textContent);

beforeEach(() => {
  puts = [];
  localStorage.setItem('waves_admin_token', `h.${btoa(JSON.stringify({ role: 'admin' })).replace(/=+$/, '')}.s`);
});
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks(); });

describe('Text on a notification', () => {
  const draftPath = `/admin/notifications/${ID}/text-draft`;
  const smsPath = '/admin/communications/sms';
  const accepted = () => answer({ sent: true, providerMessageId: `SM${'a'.repeat(32)}` });
  const draft = () => answer({ to: '+15555550100', customerId: 'cust-1', body: 'Hi Dana, any questions?' });

  it('opens in the row already written, sends what the person left in the box, and closes the row', async () => {
    await open(row(), { [draftPath]: draft, [smsPath]: accepted });
    expect(buttons()).toEqual(['Call', 'Text', 'View', 'Later', 'Done']);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    const box = await screen.findByDisplayValue('Hi Dana, any questions?');
    expect(sends(smsPath)).toEqual([]);
    fireEvent.change(box, { target: { value: 'Hi Dana, want me to book it?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(puts).toContainEqual([expect.stringContaining(`${ID}/done`), { version: 'v1', resolution: 'Text sent' }]));
    expect(sends(smsPath)).toEqual([{ to: '+15555550100', customerId: 'cust-1', body: 'Hi Dana, want me to book it?' }]);
    await waitFor(() => expect(screen.queryByText(/viewed the estimate/)).not.toBeInTheDocument());
  });

  it('answers a customer\'s text in the row: an empty box, sent from the line they texted (owner 2026-12-24)', async () => {
    const theirs = row({ category: 'inbound_sms', title: 'Lee Example texted', link: '/admin/communications?thread=cust-2', metadata: { triggerKey: 'sms_reply' } });
    await open(theirs, { [draftPath]: () => answer({ to: '+15555550101', customerId: 'cust-2', body: '', fromNumber: '+15555550199' }), [smsPath]: accepted });
    expect(buttons()).toEqual(['Call', 'Text', 'Later', 'Done']);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    const box = await screen.findByRole('textbox');
    expect(box).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.change(box, { target: { value: 'Yes, 2 PM works.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(smsPath)).toEqual([{ to: '+15555550101', customerId: 'cust-2', fromNumber: '+15555550199', body: 'Yes, 2 PM works.' }]));
    await waitFor(() => expect(puts).toContainEqual([expect.stringContaining(`${ID}/done`), { version: 'v1', resolution: 'Text sent' }]));
  });

  it('says the text went even when the row could not be closed', async () => {
    await open(row(), { [draftPath]: draft, [smsPath]: accepted });
    const list = global.fetch;
    global.fetch = vi.fn((url, options) => (String(url).endsWith('/done') ? Promise.resolve(answer({ error: 'changed' }, 409)) : list(url, options)));
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana, any questions?');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Text sent')).toBeInTheDocument();
  });

  it('keeps the words and lets the person try again when nothing was sent', async () => {
    await open(row(), { [draftPath]: draft, [smsPath]: () => answer({ error: 'This number opted out.' }, 422) });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana, any questions?');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This number opted out.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(puts.some(([url]) => url.includes('/done'))).toBe(false);
  });

  it.each([
    ['the server failed', () => answer({ error: 'boom' }, 500)],
    ['the connection dropped', () => { throw new TypeError('Failed to fetch'); }],
    ['the carrier never answered', () => answer({ error: 'x', deliveryOutcome: 'unknown' }, 422)],
  ])('never offers a second send when %s', async (_why, reply) => {
    await open(row(), { [draftPath]: draft, [smsPath]: reply });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana, any questions?');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('It may have been sent.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('does not call a held-back text sent', async () => {
    await open(row(), { [draftPath]: draft, [smsPath]: () => answer({ sent: true, deliveryOutcome: 'not_sent', providerMessageId: 'gated', reason: 'Texting is off.' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana, any questions?');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Texting is off.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(puts.some(([url]) => url.includes('/done'))).toBe(false);
  });

  it('is the Messages box: its buttons wait for a tap, and a photo goes with the text', async () => {
    await open(row(), { [draftPath]: draft, [smsPath]: accepted });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    const box = await screen.findByDisplayValue('Hi Dana, any questions?');
    expect(screen.queryByRole('button', { name: 'Add a photo' })).not.toBeInTheDocument();
    fireEvent.focus(box);
    for (const name of ['Rewrite', 'Quick Links', 'Add a photo']) expect(screen.getByRole('button', { name: new RegExp(name, 'i') })).toBeInTheDocument();
    const photo = { key: 'sms-attachments/9999999999999-a.jpg', url: 'https://example.test/a.jpg', fileName: 'a.jpg', size: 10 };
    const served = global.fetch;
    global.fetch = vi.fn(async (url, options) => (String(url).endsWith('/communications/attach') ? answer({ attachments: [photo] }) : served(url, options)));
    URL.createObjectURL = () => 'blob:a';
    const picker = box.closest('.ask-bar').querySelector('input[type="file"]');
    await act(async () => { fireEvent.change(picker, { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } }); });
    await screen.findByAltText('a.jpg');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(smsPath)).toEqual([{ to: '+15555550100', customerId: 'cust-1', body: 'Hi Dana, any questions?', mediaAttachments: [photo] }]));
  });

  it('keeps the bell and the words when a sheet opened from the box is pressed', async () => {
    await open(row(), { [draftPath]: draft });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    fireEvent.focus(await screen.findByDisplayValue('Hi Dana, any questions?'));
    fireEvent.click(screen.getByRole('button', { name: /quick links/i }));
    fireEvent.mouseDown(await screen.findByPlaceholderText('Search'));
    expect(screen.getByDisplayValue('Hi Dana, any questions?')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByDisplayValue('Hi Dana, any questions?')).not.toBeInTheDocument());
  });

  it('holds Send while spoken words are on their way', async () => {
    await open(row(), { [draftPath]: draft });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana, any questions?');
    act(() => setDictationPending('mic', true));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    act(() => setDictationPending('mic', false));
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('says why when the server has no text to offer', async () => {
    await open(row(), { [draftPath]: () => answer({ error: 'No phone number on file.' }, 409) });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(await screen.findByText('No phone number on file.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(buttons()).toContain('Text');
  });
});

describe('Send on an estimate that never went out', () => {
  const unsent = row({ text: 'estimate', metadata: { dedupeKey: 'estimate-unsent:est-1', estimateId: 'est-1' }, actions: [] });
  const previewPath = '/admin/estimates/est-1/send-preview';
  const sendPath = '/admin/estimates/est-1/send';

  it("sends through the estimate's own send, with an edit only when there is one", async () => {
    await open(unsent, { [previewPath]: () => answer(preview), [sendPath]: () => answer({ success: true }) });
    expect(buttons()).toEqual(['Send', 'View', 'Later', 'Done']);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    // The estimate's send takes words only: no photo or link button that would drop what was added.
    fireEvent.focus(await screen.findByDisplayValue(preview.messages.sms));
    expect(screen.queryByRole('button', { name: 'Add a photo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /quick links/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(puts).toContainEqual([expect.stringContaining('/done'), { version: 'v1', resolution: 'Estimate sent' }]));
    expect(sends(sendPath)).toEqual([{ sendMethod: 'sms', expectedEditVersion: 'e1', messageVersion: 'm1', idempotencyKey: expect.any(String) }]);
  });

  it.each([
    ['a block', { blockReason: 'Price needs review.' }, 'Price needs review.'],
    ['an earlier send nobody can vouch for', { uncertainAttempt: true }, 'Open the estimate to send this one.'],
    ['a palm count to confirm', { satellitePalmCount: 0 }, 'Open the estimate to send this one.'],
    ['several versions', { groupVersions: { a: 1 } }, 'Open the estimate to send this one.'],
  ])('leaves %s to the estimate page', async (_what, over, words) => {
    await open(unsent, { [previewPath]: () => answer({ ...preview, ...over }) });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('never offers a second send when the estimate may have gone', async () => {
    await open(unsent, { [previewPath]: () => answer(preview), [sendPath]: () => answer({ error: 'x', channels: { sms: { ok: false, uncertain: true } } }, 422) });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByDisplayValue(preview.messages.sms);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('It may have been sent.');
  });
});

it.each([['stock-low:p1', 'Order'], ['stock-unit:p1', 'Fix'], ['visit-overdue:v1', 'View']])('names the way in on %s: %s', async (dedupeKey, label) => {
  await open(row({ text: undefined, actions: [], metadata: { dedupeKey } }), {});
  expect(buttons()).toEqual([label, 'Later', 'Done']);
});

describe('the open list', () => {
  const lists = () => global.fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('limit=')).length;
  const serve = (rows) => {
    global.fetch = vi.fn(async (url) => answer(String(url).includes('/unread-count') ? { count: 1 } : { notifications: rows }));
  };

  it('shows a new alert and drops one handled elsewhere without a tap', async () => {
    await open(row(), {});
    serve([row({ id: '00000000-0000-4000-8000-0000000000c2', title: 'Billing: Lee Sample owes $90' })]);
    fireEvent.focus(window);
    expect(await screen.findByText(/Lee Sample owes/)).toBeInTheDocument();
    expect(screen.queryByText(/viewed the estimate/)).not.toBeInTheDocument();
  });

  it('leaves a text being written alone', async () => {
    await open(row(), { [`/admin/notifications/${ID}/text-draft`]: () => answer({ to: '+15555550100', body: 'Hi Dana' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    await screen.findByDisplayValue('Hi Dana');
    serve([]);
    await act(async () => { fireEvent.focus(window); });
    expect(lists()).toBe(0);
    expect(screen.getByDisplayValue('Hi Dana')).toBeInTheDocument();
  });

  it('a refresh already on its way does not take away a text opened meanwhile', async () => {
    await open(row(), { [`/admin/notifications/${ID}/text-draft`]: () => answer({ to: '+15555550100', body: 'Hi Dana' }) });
    let finish;
    global.fetch = vi.fn((url) => (String(url).includes('/unread-count') ? Promise.resolve(answer({ count: 0 }))
      : new Promise((resolve) => { finish = () => resolve(answer({ notifications: [] })); })));
    fireEvent.focus(window);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    fireEvent.change(await screen.findByDisplayValue('Hi Dana'), { target: { value: 'Hi Dana, my own words' } });
    await act(async () => finish());
    expect(screen.getByDisplayValue('Hi Dana, my own words')).toBeInTheDocument();
  });

  it('keeps its rows when a refresh fails', async () => {
    await open(row(), {});
    global.fetch = vi.fn(async () => answer({}, 500));
    await act(async () => { fireEvent.focus(window); });
    expect(lists()).toBe(1);
    expect(screen.getByText(/viewed the estimate/)).toBeInTheDocument();
  });

  it('does not bring back a row closed while a refresh was on its way', async () => {
    await open(row(), {});
    let finish;
    global.fetch = vi.fn((url, options = {}) => {
      if (options.method === 'PUT') return Promise.resolve(answer({ success: true }));
      if (String(url).includes('/unread-count')) return Promise.resolve(answer({ count: 0 }));
      return new Promise((resolve) => { finish = () => resolve(answer({ notifications: [row()] })); });
    });
    fireEvent.focus(window);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(/viewed the estimate/)).not.toBeInTheDocument());
    await act(async () => finish());
    expect(screen.queryByText(/viewed the estimate/)).not.toBeInTheDocument();
  });
});
