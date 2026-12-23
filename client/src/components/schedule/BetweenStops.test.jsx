// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString } from '../../lib/timezone';
import BetweenStops from './BetweenStops';

const { sendQuote } = vi.hoisted(() => ({ sendQuote: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
vi.mock('../admin/EstimateSendDialog', () => ({ EstimateSendProvider: ({ children }) => children, useEstimateSend: () => sendQuote }));

const ITEMS = [
  { kind: 'question', id: 'q1', technicianId: 't2', name: 'Sam Tech', text: 'Can I treat the shed?' },
  { kind: 'text', id: 'd1', name: 'Robin T.', asked: 'Can we do Friday?', text: 'Friday at 1 works.' },
  { kind: 'payment', id: 'n1', title: "Jo F's $84.00 payment failed", text: 'The card expired.', invoiceId: 'inv1', link: '/admin/invoices?invoice=inv1' },
  { kind: 'quote', id: 'e1', name: 'Alex W.', service: 'Quarterly Pest', text: '$39 a month' },
];
let items;
let replies;
const calls = (method) => adminFetch.mock.calls.filter(([, options]) => options?.method === method);

beforeEach(() => {
  localStorage.clear();
  items = [...ITEMS];
  replies = { '/admin/drafts/d1': { draftResponse: 'Friday at 1 works.', recipientPhone: '+19415550101' } };
  sendQuote.mockReset().mockResolvedValue({ ok: true });
  adminFetch.mockReset().mockImplementation(async (url) => {
    if (url === '/admin/needs-me/between-stops') return { items, failed: replies.failed || [] };
    if (replies[url] instanceof Error) throw replies[url];
    return replies[url] || { success: true };
  });
});
afterEach(cleanup);

const show = (props) => render(<MemoryRouter><BetweenStops compactDay isAdminRole date={etDateString()} {...props} /></MemoryRouter>);
async function openList(count = '4 things need you') {
  show();
  fireEvent.click(await screen.findByRole('button', { name: count }));
  return screen.findByRole('dialog', { name: 'Between stops' });
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));

it('shows nothing, and reads nothing, for a technician or another day', () => {
  show({ isAdminRole: false });
  show({ date: '2026-01-02' });
  show({ compactDay: false });
  expect(adminFetch).not.toHaveBeenCalled();
});

it('takes no room when nothing is waiting', async () => {
  items = [];
  show();
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();
});

it('answers a technician with one tap, under the same id if it is sent twice', async () => {
  await openList();
  items = ITEMS.slice(1);
  tap('Yes');
  expect(await screen.findByText('Answered')).toBeInTheDocument();
  const [[url, { body }]] = calls('POST');
  expect(url).toBe('/admin/staff-chat/threads/t2/reply');
  expect(Object.fromEntries(body)).toEqual({ clientId: 'q1', body: 'Yes', replyToId: 'q1' });
  expect(screen.queryByText('Can I treat the shed?')).toBeNull();
});

it('asks before texting a customer, naming the number, and sends nothing on a no', async () => {
  await openList();
  tap('Send it');
  const question = await screen.findByText(/Text Robin T\. at .*555.*0101\? "Friday at 1 works\."/);
  fireEvent.click(within(question.closest('[role="dialog"]')).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByText(/Text Robin T\. at/)).toBeNull());
  expect(calls('PUT')).toHaveLength(0);

  tap('Send it');
  const again = await screen.findByText(/Text Robin T\. at/);
  fireEvent.click(within(again.closest('[role="dialog"]')).getByRole('button', { name: 'Send it' }));
  await waitFor(() => expect(calls('PUT').map(([url]) => url)).toEqual(['/admin/drafts/d1/approve']));
  expect(calls('PUT')[0][1].body).toBe('{"expectedText":"Friday at 1 works."}');
});

it('does not send a text that changed since it was shown', async () => {
  replies['/admin/drafts/d1'].draftResponse = 'Saturday works.';
  await openList();
  tap('Send it');
  expect(await screen.findByText(/This text changed/)).toBeInTheDocument();
  expect(calls('PUT')).toHaveLength(0);
});

it('shows the new words when the text was rewritten while the question was open', async () => {
  await openList();
  tap('Send it');
  const question = await screen.findByText(/Text Robin T\. at/);
  items = ITEMS.map((item) => (item.kind === 'text' ? { ...item, text: 'Saturday works.' } : item));
  replies['/admin/drafts/d1/approve'] = new Error('This text changed. Read it again before sending.');
  fireEvent.click(within(question.closest('[role="dialog"]')).getByRole('button', { name: 'Send it' }));
  expect(await screen.findByText(/This text changed/)).toBeInTheDocument();
  expect(await screen.findByText('“Saturday works.”')).toBeInTheDocument();
});

it('asks before sending a pay link, and says when it did not go out', async () => {
  replies['/admin/invoices/inv1/send'] = { sms: { ok: false }, email: { ok: false } };
  await openList();
  tap('Send link');
  const question = await screen.findByText(/Send the invoice again with its pay link\?/);
  expect(calls('POST')).toHaveLength(0);
  fireEvent.click(within(question.closest('[role="dialog"]')).getByRole('button', { name: 'Send link' }));
  expect(await screen.findByText(/The link was not sent/)).toBeInTheDocument();
  expect(screen.getByText("Jo F's $84.00 payment failed")).toBeInTheDocument();
});

it('a sent pay link stays away until tomorrow, though the payment is still open', async () => {
  replies['/admin/invoices/inv1/send'] = { sms: { ok: true } };
  await openList();
  tap('Send link');
  const question = await screen.findByText(/Send the invoice again with its pay link\?/);
  fireEvent.click(within(question.closest('[role="dialog"]')).getByRole('button', { name: 'Send link' }));
  expect(await screen.findByText('Link sent')).toBeInTheDocument();
  expect(calls('POST').map(([url, { body }]) => [url, body])).toEqual([['/admin/invoices/inv1/send', '{"resend":true}']]);
  await waitFor(() => expect(adminFetch.mock.calls.filter(([url]) => url.endsWith('between-stops'))).toHaveLength(2));
  expect(screen.queryByText("Jo F's $84.00 payment failed")).toBeNull();
});

it('Later puts a failed payment away until tomorrow', async () => {
  await openList();
  tap('Later');
  expect(screen.queryByText("Jo F's $84.00 payment failed")).toBeNull();
  cleanup();
  await openList('3 things need you');
  cleanup();
  localStorage.setItem('waves_between_stops_later', JSON.stringify({ date: '2026-01-02', keys: ['payment:n1'] }));
  await openList();
});

it("sends a quote through the quote's own send screen", async () => {
  await openList();
  tap('Send quote');
  await waitFor(() => expect(sendQuote).toHaveBeenCalledWith('e1'));
});

it.each([
  ['one kind', () => { replies.failed = ['payments']; }, 'Could not load failed payments.'],
  ['the whole list', () => { items = undefined; }, 'Could not load the list.'],
])('never looks empty when %s could not be read', async (_name, breakIt, words) => {
  items = [];
  breakIt();
  await openList('Could not check what needs you');
  expect(screen.getByText(words)).toBeInTheDocument();
  expect(screen.queryByText('Nothing waiting')).toBeNull();
  replies.failed = [];
  items = [...ITEMS];
  tap('Retry');
  expect(await screen.findByText('4 waiting')).toBeInTheDocument();
});

it('says which part of the list could not be read', async () => {
  replies.failed = ['payments'];
  await openList();
  expect(screen.getByText('Could not load failed payments.')).toBeInTheDocument();
});
