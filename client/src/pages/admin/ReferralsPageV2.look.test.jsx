// @vitest-environment jsdom
// Referrals: what the page prints. A phone number reads as it does in the other sections, the normal case
// carries no label, and a block with nothing in it is left out.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReferralsPageV2 from './ReferralsPageV2';
import { fc, fd } from './referrals/parts';

vi.mock('../../lib/adminAuth', () => ({ getAdminUser: () => ({ role: 'admin' }) }));

const json = (status, body) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
const QUEUE = [
  { id: 'r1', status: 'pending', referee_name: 'Pat Friend', referee_phone: '+19415550142', referee_email: 'pat@example.test', promoter_first: 'Sam', promoter_last: 'Promo', source: 'admin' },
  { id: 'r2', status: 'sms_failed', referee_name: 'Lee Friend', referee_phone: '9415550143', promoter_first: 'Sam', promoter_last: null, source: 'portal' },
  { id: 'r3', status: 'contacted', referee_name: 'Kit Friend', referee_phone: '+19415550144' },
];
const promoter = (id, name, extra) => ({
  id, first_name: name, last_name: 'Member', customer_phone: `+1941555010${id.slice(1)}`, referral_code: `CODE${id}`, referral_link: `https://example.test/r/${id}`,
  available_balance_cents: 0, pending_earnings_cents: 0, total_referrals_converted: 0, total_referrals_sent: 0, total_clicks: 0, ...extra,
});
const PROMOTERS = [
  promoter('p1', 'Busy', { available_balance_cents: 2500, total_referrals_converted: 1, total_referrals_sent: 2, total_clicks: 9, total_earned_cents: 2500 }),
  promoter('p2', 'New'),
];
const PAYOUTS = [
  { id: 'pay1', status: 'pending', first_name: 'Busy', last_name: 'Member', amount_cents: 141600, method: 'service_credit', requires_1099: false },
  { id: 'pay2', status: 'applied', first_name: 'Paid', last_name: 'Member', amount_cents: 60000, payout_method: 'check', requires_1099: true },
];
const SETTINGS = { program_active: true, base_url: 'https://example.test/r/', referrer_reward_cents: 2500, cooldown_days: 30, auto_credit_enabled: true, min_payout_cents: 1000 };

let routes;
beforeEach(() => {
  routes = {
    'GET /admin/referrals/stats': () => json(200, { activePromoters: 2, totalReferrals: 3, convertedReferrals: 1, pendingReferrals: 2, totalRewardsDollars: 1416, totalPaidOutCents: 0, pendingPayouts: 0, programROI: 120 }),
    'GET /admin/referrals/promoters': () => json(200, { promoters: PROMOTERS }),
    'GET /admin/referrals/queue': () => json(200, { referrals: QUEUE }),
    'GET /admin/referrals/payouts': () => json(200, { payouts: [] }),
    'GET /admin/referrals/inbound': () => json(200, { items: [] }),
    'GET /admin/referrals/analytics': () => json(500, { error: 'down' }),
    'GET /admin/referrals/thank-you-notes': () => json(200, { notes: [], total: 0 }),
    'GET /admin/referrals/settings': () => json(200, { settings: SETTINGS }),
  };
  global.fetch = vi.fn((url, opts = {}) => {
    const path = String(url).replace(/^.*\/api/, '').split('?')[0];
    const hit = routes[`${(opts.method || 'GET').toUpperCase()} ${path}`];
    return hit ? hit(opts) : json(404, { error: `no mock for ${path}` });
  });
});
afterEach(cleanup);

const open = (tab) => render(<MemoryRouter initialEntries={[`/admin/referrals?tab=${tab}`]}><ReferralsPageV2 /></MemoryRouter>);
const page = () => document.body;

describe('Referrals: the queue rows', () => {
  it('print the phone as the other sections do, the referrer once, and a status only when it is not the normal one', async () => {
    open('queue');
    expect(await screen.findByText('(941) 555-0142')).toBeInTheDocument();
    expect(screen.getByText('(941) 555-0143')).toBeInTheDocument();
    expect(screen.getByText('pat@example.test')).toBeInTheDocument();
    expect(screen.queryByText('Pending')).toBeNull();
    expect(screen.getByText('Text failed')).toBeInTheDocument();
    // "Contacted" is the status of the third row and the action of the other two.
    expect(screen.getAllByRole('button', { name: 'Contacted' })).toHaveLength(2);
    expect(screen.getAllByText('Contacted')).toHaveLength(3);
    expect(screen.getByText('From Sam Promo')).toBeInTheDocument();
    expect(screen.getByText('From Sam')).toBeInTheDocument();
    expect(screen.getAllByText(/^From /)).toHaveLength(2);
    expect(page()).not.toHaveTextContent('--');
    expect(page()).not.toHaveTextContent(/· (admin|portal)/);
    expect(page()).not.toHaveTextContent('+1941');
  });

  it('an empty queue keeps its title and writes no "none" line', async () => {
    routes['GET /admin/referrals/queue'] = () => json(200, { referrals: [] });
    open('queue');
    expect(await screen.findByText('Referral queue (0)')).toBeInTheDocument();
    expect(page()).not.toHaveTextContent(/No pending|No referrals/);
  });

  it('a failed read says so in one line, with Retry', async () => {
    routes['GET /admin/referrals/queue'] = () => json(500, { error: 'down' });
    open('queue');
    expect(await screen.findByText('Could not load the referral queue.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText(/Referral queue \(/)).toBeNull();
  });
});

describe('Referrals: the promoters', () => {
  it('a row prints money and results only when there are some, and no click count', async () => {
    open('promoters');
    expect(await screen.findByText('Busy Member')).toBeInTheDocument();
    expect(screen.getByText('(941) 555-0101')).toBeInTheDocument();
    expect(screen.getByText('$25.00 available')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 converted')).toBeInTheDocument();
    expect(screen.getAllByText(/available|converted/)).toHaveLength(2);
    expect(page()).not.toHaveTextContent(/clicks|\$0\.00/);
  });

  it('has no Payouts tab; with no payout request there is no Payouts block either', async () => {
    open('promoters');
    await screen.findByText('Busy Member');
    expect(screen.queryByText('Payouts')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('payout requests show above the promoters: Approve on the waiting one, 1099 only where it applies', async () => {
    routes['GET /admin/referrals/payouts'] = () => json(200, { payouts: PAYOUTS });
    open('promoters');
    expect(await screen.findByText('Payouts')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);
    expect(screen.getByText('$1,416.00')).toBeInTheDocument();
    expect(screen.getByText('Applied')).toBeInTheDocument();
    expect(screen.queryByText('Pending')).toBeNull();
    expect(screen.getAllByText('1099: Yes')).toHaveLength(1);
    expect(page()).not.toHaveTextContent('--');
    const block = screen.getByText('Payouts');
    expect(block.compareDocumentPosition(screen.getByText('New Member')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a failed payouts read says so, with Retry; it is not an empty block', async () => {
    routes['GET /admin/referrals/payouts'] = () => json(500, { error: 'down' });
    open('promoters');
    expect(await screen.findByText('Could not load payouts.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByText('Busy Member')).toBeInTheDocument();
  });

  it('an old ?tab=payouts link opens Promoters, which now holds the payout requests', async () => {
    open('payouts');
    expect(await screen.findByText('Busy Member')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Promoters' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('Referrals: Overview and Settings', () => {
  it('Overview has no copy of the queue; Top promoters lists members with a conversion', async () => {
    open('dashboard');
    expect(await screen.findByText('All time')).toBeInTheDocument();
    expect(screen.queryByText('Recent activity')).toBeNull();
    expect(screen.queryByText('Pat Friend')).toBeNull();
    expect(screen.getByText('Top promoters')).toBeInTheDocument();
    expect(screen.getByText('$1,416.00')).toBeInTheDocument();
    expect(screen.queryByText('0 pending')).toBeNull();
  });

  it('Top promoters is left out when nobody has a conversion', async () => {
    routes['GET /admin/referrals/promoters'] = () => json(200, { promoters: [PROMOTERS[1]] });
    open('dashboard');
    await screen.findByText('All time');
    expect(screen.queryByText('Top promoters')).toBeNull();
  });

  it('Settings shows no setting that nothing reads, and names the link field in plain words', async () => {
    open('settings');
    expect(await screen.findByLabelText('Referral link starts with')).toHaveValue('https://example.test/r/');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Program active' })).toBeChecked();
    expect(page()).not.toHaveTextContent(/Cooldown days|Auto credit/);
    expect(screen.getByLabelText('Minimum payout ($)')).toHaveValue(10);
  });
});

describe('Referrals: money', () => {
  it('has thousands commas and never prints $NaN', () => {
    expect(fd(1416)).toBe('$1,416.00');
    expect(fd('59.00')).toBe('$59.00');
    expect(fc(60000)).toBe('$600.00');
    expect(fc(undefined)).toBe('$0.00');
    expect(fd(null)).toBe('$0.00');
  });
});
