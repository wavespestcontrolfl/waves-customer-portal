// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addETDays, etDateString } from '../../../lib/timezone';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import Review from './Review';

const refusal = (message, status = 409) => Object.assign(new Error(message), { status });
const SENT = new Date().toISOString();
const HOME = { id: 'h1', label: '1 Sample Way' };
const FOUND = {
  id: 'f1', customerId: 'c1', customerName: 'Pat Sample', senderPhone: null, senderEmail: null, propertyId: 'h1', kind: 'neighborhood_gate', code: '#9876', instructions: null,
  life: 'standing', scheduledServiceId: null, sourceType: 'sms', sourceQuote: 'The gate code is #9876', sourceAt: SENT, updatedAt: SENT,
  suggestedCustomer: null, propertyChoices: [HOME], visitChoices: [],
};
const VISIT = { id: 'v1', scheduled_date: etDateString(addETDays(new Date(), 3)), service_type: 'Pest control', status: 'confirmed', property_id: 'h1' };
const STRANGER = {
  ...FOUND, id: 'f2', customerId: null, customerName: null, senderPhone: '+19415550188', propertyId: null, kind: 'pass', code: null, instructions: 'https://pass.example.com/v/abc123',
  sourceQuote: 'A visitor pass for 44 Sample Lane', suggestedCustomer: { id: 'c9', name: 'Lee Sample', address: '44 Sample Lane, Venice' }, propertyChoices: [],
};

// What the server holds, and what it answers to each kind of request.
let codes;
let answers;
const kindOf = (path, options) => {
  if (path.startsWith('/admin/access-codes/found')) return 'codes';
  if (path.startsWith('/admin/access-codes/')) return path.split('/').at(-1);
  if (path.startsWith('/admin/customers')) return 'customers';
  if (path.endsWith('/merge-suggestions')) return 'pairs';
  return path.endsWith('/unplaced') ? 'homes' : options?.method || 'hoods';
};
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);
const sent = (kind) => calls(kind).map(([path, { body }]) => [path, body && JSON.parse(body)]);
const settle = (path) => { codes = codes.filter(({ id }) => !path.includes(`/${id}/`)); return { accessCode: {} }; };

beforeEach(() => {
  codes = [FOUND];
  answers = {
    codes: () => ({ total: codes.length, items: codes }),
    pairs: () => ({ suggestions: [] }),
    homes: () => ({ homes: [] }),
    hoods: () => ({ neighborhoods: [] }),
    customers: () => ({ customers: [{ id: 'c7', firstName: 'Kim', lastName: 'Sample', address: '12 Sample Court', phone: '+19415550142' }] }),
    accept: settle,
    dismiss: settle,
    link: () => { codes = [{ ...STRANGER, customerId: 'c9', customerName: 'Lee Sample', senderPhone: null, suggestedCustomer: null, propertyId: 'h1', propertyChoices: [HOME], updatedAt: 'later' }]; return { accessCode: {} }; },
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)](path));
});
afterEach(cleanup);

const page = (words = '', version = 0) => <MemoryRouter><Review words={words} version={version} linkTo={(id) => `/open/${id}`} /></MemoryRouter>;
const card = () => screen.findByRole('region', { name: 'Codes from messages' });
const lines = async () => within(await card()).getAllByRole('listitem').map((row) => row.textContent);
const tap = (name, where = screen) => fireEvent.click(where.getByRole('button', { name }));
const sheet = async () => within(await screen.findByRole('dialog'));
const question = () => screen.findByRole('dialog', { name: 'Confirmation' });
const answer = async (label) => tap(label, within(await question()));
const noQuestion = () => waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());

it("each code stands beside the customer's own words; Save keeps it as it is, and its row goes", async () => {
  render(page());
  expect(await lines()).toEqual(['Pat SampleNeighborhood gate#9876SaveDismiss“The gate code is #9876”']);
  tap('Save the code from Pat Sample');
  expect(await screen.findByText('Nothing to review.')).toBeInTheDocument();
  expect(sent('accept')).toEqual([['/admin/access-codes/f1/accept', { propertyId: 'h1' }]]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('Dismiss asks first, then drops the code; a refusal is said in its row', async () => {
  answers.dismiss = () => { throw refusal('That code was already decided'); };
  render(page());
  await card();
  tap('Dismiss the code from Pat Sample');
  expect(await question()).toHaveTextContent("Dismiss the code from Pat Sample? It won't be saved.");
  await answer('Cancel');
  await noQuestion();
  expect(calls('dismiss')).toHaveLength(0);
  tap('Dismiss the code from Pat Sample');
  await answer('Dismiss');
  expect(await screen.findByRole('alert')).toHaveTextContent('Not dismissed. That code was already decided');
  answers.dismiss = settle;
  tap('Dismiss the code from Pat Sample');
  await answer('Dismiss');
  expect(await screen.findByText('Nothing to review.')).toBeInTheDocument();
  expect(sent('dismiss').at(-1)[0]).toBe('/admin/access-codes/f1/dismiss');
});

it('closing a code with something typed in it asks first, and so does opening its customer', async () => {
  const Where = () => { const { pathname, search } = useLocation(); return <output>{pathname + search}</output>; };
  render(<MemoryRouter><Review words="" version={0} linkTo={(id) => `/open/${id}`} /><Where /></MemoryRouter>);
  await card();
  tap(/^Pat Sample/);
  const popUp = await sheet();
  fireEvent.change(popUp.getByLabelText('Directions'), { target: { value: 'Side gate' } });
  tap('Close', popUp);
  expect(await question()).toHaveTextContent('Leave without saving?');
  await answer('Cancel');
  await noQuestion();
  expect(popUp.getByLabelText('Directions')).toHaveValue('Side gate');
  tap('Pat Sample', popUp);
  await answer('Leave');
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('/admin/customers?customerId=c1'));
  tap('Close', popUp);
  await answer('Leave');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls('accept')).toHaveLength(0);
});

it('its name opens the message, where every part can be changed before it is saved', async () => {
  render(page());
  await card();
  tap(/^Pat Sample/);
  const popUp = await sheet();
  expect(popUp.getByRole('heading', { level: 2 }).textContent).toMatch(/^Text, /);
  expect(popUp.getByRole('link', { name: 'Pat Sample' })).toHaveAttribute('href', '/admin/customers?customerId=c1');
  expect(popUp.getByText('“The gate code is #9876”')).toBeInTheDocument();
  fireEvent.change(popUp.getByLabelText('Kind'), { target: { value: 'property_gate' } });
  fireEvent.change(popUp.getByLabelText('Directions'), { target: { value: 'Side gate' } });
  answers.accept = () => { throw new TypeError('Failed to fetch'); };
  tap('Save', popUp);
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not saved. Check your connection and try again.');
  answers.accept = settle;
  tap('Save', popUp);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  // Only what was changed is sent, with its home.
  expect(sent('accept').at(-1)).toEqual(['/admin/access-codes/f1/accept', { kind: 'property_gate', instructions: 'Side gate', propertyId: 'h1' }]);
});

it('a code that changed on the server while it is open starts over, so nothing old is sent back', async () => {
  const { rerender } = render(page());
  await card();
  tap(/^Pat Sample/);
  const popUp = await sheet();
  fireEvent.change(popUp.getByLabelText('Code'), { target: { value: '1111' } });
  codes = [{ ...FOUND, life: 'visit', code: '#5555', updatedAt: 'later' }];
  rerender(page('', 1));
  await waitFor(() => expect(popUp.getByLabelText('Code')).toHaveValue('#5555'));
  expect(popUp.getByRole('button', { name: 'This visit only' })).toHaveAttribute('aria-pressed', 'true');
  tap('Save', popUp);
  await waitFor(() => expect(sent('accept')).toEqual([['/admin/access-codes/f1/accept', {}]]));
});

it('while the visit or the home still has to be chosen, Save opens the message for it', async () => {
  codes = [{ ...FOUND, kind: 'door', life: 'visit', visitChoices: [VISIT] }, { ...FOUND, id: 'f3', customerName: 'Two Homes', propertyId: null, propertyChoices: [HOME, { id: 'h2', label: '2 Sample Way' }] }];
  render(page());
  expect((await lines())[0]).toContain('Door or lock, one visit');
  tap('Save the code from Pat Sample');
  let popUp = await sheet();
  expect(sent('accept')).toEqual([]);
  fireEvent.change(popUp.getByLabelText('Visit'), { target: { value: 'v1' } });
  tap('Save', popUp);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  tap('Save the code from Two Homes');
  popUp = await sheet();
  fireEvent.change(popUp.getByLabelText('Home'), { target: { value: 'h2' } });
  tap('Save', popUp);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent('accept').map(([, body]) => body)).toEqual([{ scheduledServiceId: 'v1' }, { propertyId: 'h2' }]);
});

it('a one-visit code with no visit to tie it to is saved from its row', async () => {
  codes = [{ ...FOUND, life: 'visit' }];
  render(page());
  await card();
  tap('Save the code from Pat Sample');
  await waitFor(() => expect(sent('accept')).toEqual([['/admin/access-codes/f1/accept', {}]]));
});

it('a code from an unknown number is linked to its likely customer with one tap, then it can be saved', async () => {
  codes = [STRANGER];
  render(page());
  expect(await lines()).toEqual(['(941) 555-0188Visitor passhttps://pass.example.com/v/abc123May be Lee Sample, 44 Sample Lane, VeniceLinkDismiss“A visitor pass for 44 Sample Lane”']);
  expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
  tap('Link the code from (941) 555-0188');
  expect(await screen.findByRole('button', { name: 'Save the code from Lee Sample' })).toBeInTheDocument();
  expect(sent('link')).toEqual([['/admin/access-codes/f2/link', { customerId: 'c9' }]]);
});

it('with nobody suggested, Link opens a search; the picked customer gets the code, and it stays open to be saved', async () => {
  codes = [{ ...STRANGER, senderPhone: null, senderEmail: 'someone@example.com', sourceType: 'email', kind: 'neighborhood_gate', code: '#4821', instructions: 'Left lane', suggestedCustomer: null }];
  render(page());
  await card();
  tap('Link the code from someone@example.com');
  const popUp = await sheet();
  expect(popUp.getByRole('heading', { level: 2 }).textContent).toMatch(/^Email, /);
  expect(popUp.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['someone@example.comLeft lane#4821', '“A visitor pass for 44 Sample Lane”']);
  fireEvent.change(popUp.getByRole('searchbox', { name: 'Customer' }), { target: { value: 'Kim & co' } });
  const kim = await popUp.findByRole('button', { name: /^Kim Sample/ });
  expect(kim.textContent).toBe('Kim Sample12 Sample Court, (941) 555-0142');
  expect(calls('customers')[0][0]).toBe('/admin/customers?search=Kim%20%26%20co&suggest=1&view=compact&limit=100&page=1');
  answers.link = ((link) => () => { if (sent('link').length === 1) throw refusal('That code is the same as a house number or ZIP of this customer'); return link(); })(answers.link);
  fireEvent.click(kim);
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not linked. That code is the same as a house number or ZIP of this customer');
  fireEvent.click(kim);
  expect(await popUp.findByRole('link', { name: 'Lee Sample' })).toBeInTheDocument();
  expect(sent('link').at(-1)).toEqual(['/admin/access-codes/f2/link', { customerId: 'c7' }]);
  tap('Save', popUp);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('Nothing to review.')).toBeInTheDocument();
});

it('an answer that comes after its code was closed leaves the one open now alone', async () => {
  codes = [FOUND, { ...FOUND, id: 'f3', customerName: 'Kim Sample' }];
  let end;
  answers.accept = (path) => new Promise((resolve) => { end = () => resolve(settle(path)); });
  render(page());
  await card();
  tap(/^Pat Sample/);
  const first = await sheet();
  tap('Save', first);
  await waitFor(() => expect(calls('accept')).toHaveLength(1));
  tap('Close', first);
  tap(/^Kim Sample/);
  await act(async () => end());
  await waitFor(async () => expect(await lines()).toHaveLength(1));
  expect((await sheet()).getByRole('link', { name: 'Kim Sample' })).toBeInTheDocument();
});

it.each([403, 404])('a refused read of the codes from messages (%i) is said, not shown as nothing to review', async (status) => {
  answers.codes = () => { throw refusal('Not found', status); };
  render(page());
  expect(await screen.findByText('This did not load.')).toBeInTheDocument();
  expect(screen.queryByText('Nothing to review.')).toBeNull();
});

it('a list that did not load says so with Retry; a search keeps the codes it names', async () => {
  const load = answers.codes;
  answers.codes = () => { throw refusal('Request failed', 500); };
  const { rerender } = render(page());
  expect(await screen.findByText('This did not load.')).toBeInTheDocument();
  codes.push({ ...STRANGER });
  answers.codes = load;
  tap('Retry');
  expect(await lines()).toHaveLength(2);
  rerender(page('sample lane'));
  expect(await lines()).toEqual([expect.stringContaining('(941) 555-0188')]);
  rerender(page('zzz'));
  expect(await screen.findByText('Nothing matches.')).toBeInTheDocument();
});
