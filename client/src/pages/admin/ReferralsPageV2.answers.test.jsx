// @vitest-environment jsdom
// Referrals: after an action the page says what the server did, and a refusal the screen can see coming is
// said before anything is sent.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import ReferralsPageV2 from './ReferralsPageV2';

vi.mock('../../components/admin/AdminCommandHeader', () => ({ default: () => <div /> }));
vi.mock('../../lib/adminAuth', () => ({ getAdminUser: () => ({ role: 'admin' }) }));

const json = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
const CUSTOMER = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', phone: '941-555-0100' };
const QUEUE = [{ id: 'r1', status: 'pending', referee_name: 'Pat Friend', referee_phone: '941-555-0199' }];
const LINK = 'https://example.test/r/SAM1';
const PROMOTER = { id: 'p1', first_name: 'Sam', last_name: 'Promo', referral_code: 'SAM1', referral_link: LINK, total_referrals_converted: 0, total_referrals_sent: 0 };

let routes;
beforeEach(() => {
  _resetAdminReadCacheForTests();
  routes = {
    'GET /admin/referrals/stats': () => json(200, { activePromoters: 1, totalReferrals: 1, convertedReferrals: 0, pendingReferrals: 1 }),
    'GET /admin/referrals/promoters': () => json(200, { promoters: [PROMOTER] }),
    'GET /admin/referrals/queue': () => json(200, { referrals: QUEUE }),
    'GET /admin/referrals/payouts': () => json(200, { payouts: [] }),
    'GET /admin/referrals/inbound': () => json(200, { items: [] }),
    'GET /admin/referrals/charts': () => json(500, { error: 'down' }),
    'GET /admin/referrals/thank-you-notes': () => json(200, { notes: [], total: 0 }),
    'GET /admin/customers': () => json(200, { customers: [CUSTOMER] }),
  };
  global.fetch = vi.fn((url, opts = {}) => {
    const path = String(url).replace(/^.*\/api/, '').split('?')[0];
    const hit = routes[`${(opts.method || 'GET').toUpperCase()} ${path}`];
    return hit ? hit(opts) : json(404, { error: `no mock for ${path}` });
  });
});
afterEach(cleanup);

const open = (tab) => render(<MemoryRouter initialEntries={[`/admin/referrals?tab=${tab}`]}><ReferralsPageV2 /></MemoryRouter>);
const callsTo = (part) => global.fetch.mock.calls.filter(([u]) => String(u).includes(part));
const problem = async (text) => expect((await screen.findByText(text)).parentElement).toHaveAttribute('role', 'alert');
const type = (box, value) => fireEvent.change(box, { target: { value } });

describe('Referrals: Submit referral', () => {
  const fillSubmit = async (phone) => {
    open('queue');
    fireEvent.click(await screen.findByRole('button', { name: 'Submit referral' }));
    const dialog = await screen.findByRole('dialog', { name: 'Submit referral' });
    type(within(dialog).getByLabelText(/^Friend's name/), 'Pat Friend');
    type(within(dialog).getByLabelText(/^Phone/), phone);
    type(within(dialog).getByRole('searchbox'), 'ada');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Ada Lovelace/ }));
    return dialog;
  };

  it('a number under ten digits is refused before the question, and nothing is sent', async () => {
    const dialog = await fillSubmit('555-0199');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a valid phone number');
    expect(screen.queryByRole('dialog', { name: 'Text Pat Friend?' })).toBeNull();

    type(within(dialog).getByLabelText(/^Phone/), '(941) 555-0199');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit' }));
    expect(await screen.findByRole('dialog', { name: 'Text Pat Friend?' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(callsTo('/submit')).toHaveLength(0);
  });

  it('a referral that saved while its text did not send says so, and the line stays', async () => {
    routes['POST /admin/referrals/submit'] = () => json(200, { referral: { id: 'r9', status: 'sms_failed', sms_sent: false } });
    const dialog = await fillSubmit('941-555-0199');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit and text' }));
    await problem('Referral saved. The invite text did not send: it shows as Text failed in the queue.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('has no Notes box: the server never kept what was typed there', async () => {
    const dialog = await fillSubmit('941-555-0199');
    expect(within(dialog).queryByLabelText('Notes')).toBeNull();
    expect(within(dialog).getByLabelText('Address')).toBeInTheDocument();
  });
});

describe('Referrals: Convert', () => {
  const openConvert = async () => {
    open('queue');
    fireEvent.click(await screen.findByRole('button', { name: 'Convert' }));
    return screen.findByRole('dialog', { name: 'Convert referral' });
  };

  it('a monthly value below zero is refused in the dialog and nothing is sent', async () => {
    const dialog = await openConvert();
    type(within(dialog).getByLabelText('Monthly value ($)'), '-5');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Monthly value must be 0 or more.');
    expect(callsTo('/convert')).toHaveLength(0);
  });

  it.each([
    [{ rewardDollars: 25, requiresServiceCompletion: true }, "Referral converted. The reward waits for the friend's first service.", 'status'],
    [{ rewardDollars: 25, requiresServiceCompletion: false }, "Referral converted. $25.00 added to the referrer's referral balance.", 'status'],
    [{ alreadyConverted: true, status: 'rejected', rewardDollars: 0, requiresServiceCompletion: true }, 'Nothing changed. This referral is already rejected.', 'alert'],
  ])('says what the conversion did: %o', async (answer, line, role) => {
    routes['POST /admin/referrals/r1/convert'] = () => json(200, { referralId: 'r1', ...answer });
    const dialog = await openConvert();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    expect((await screen.findByText(line)).parentElement).toHaveAttribute('role', role);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Referrals: Enroll customer', () => {
  const pick = async (answer) => {
    routes['POST /admin/referrals/enroll'] = () => json(200, { promoter: PROMOTER, ...answer });
    open('promoters');
    fireEvent.click(await screen.findByRole('button', { name: 'Enroll customer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Enroll customer' });
    type(within(dialog).getByRole('searchbox'), 'ada');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Ada Lovelace/ }));
  };

  it.each([
    [{ alreadyEnrolled: false }, 'Promoter enrolled'],
    [{ alreadyEnrolled: true }, 'Already enrolled.'],
    [{ alreadyEnrolled: true, household: true }, 'Already enrolled through their household.'],
  ])('says what the enroll did: %o', async (answer, line) => {
    await pick(answer);
    expect(await screen.findByText(line)).toBeInTheDocument();
  });

  it('a search that finds nobody says so, and the line leaves with the text', async () => {
    routes['GET /admin/customers'] = () => json(200, { customers: [] });
    open('promoters');
    fireEvent.click(await screen.findByRole('button', { name: 'Enroll customer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Enroll customer' });
    type(within(dialog).getByRole('searchbox'), 'zzz');
    expect(await within(dialog).findByText('No customers match this search')).toBeInTheDocument();
    type(within(dialog).getByRole('searchbox'), '');
    expect(within(dialog).queryByText('No customers match this search')).toBeNull();
  });
});

describe('Referrals: Copy a promoter link', () => {
  const clipboard = (writeText) => Object.defineProperty(navigator, 'clipboard', { value: writeText && { writeText }, configurable: true });
  afterEach(() => clipboard(undefined));

  it('Copied shows on the button once the link is on the clipboard', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    clipboard(writeText);
    open('promoters');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(LINK);
  });

  it.each([
    ['the browser refuses', vi.fn(() => Promise.reject(new Error('denied')))],
    ['the page has no clipboard', undefined],
  ])('when %s, the row prints the link to copy by hand', async (_why, writeText) => {
    clipboard(writeText);
    open('promoters');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await problem(`Could not copy. The link is ${LINK}`);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument());
  });
});
