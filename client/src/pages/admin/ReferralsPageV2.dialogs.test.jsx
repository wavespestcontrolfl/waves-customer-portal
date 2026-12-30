// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import ReferralsPageV2 from './ReferralsPageV2';

vi.mock('../../components/admin/AdminCommandHeader', () => ({
  default: ({ sections = [], onSectionChange, secondarySections = [], onSecondaryChange }) => (
    <div>
      {sections.map((s) => (
        <button key={s.key} onClick={() => onSectionChange(s.key)}>{s.label}</button>
      ))}
      {secondarySections.map((s) => (
        <button key={s.key} onClick={() => onSecondaryChange(s.key)}>{s.label}</button>
      ))}
    </div>
  ),
}));
vi.mock('../../lib/adminAuth', () => ({ getAdminUser: () => ({ role: 'admin' }) }));

const json = (status, body) =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });

const CUSTOMER = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', phone: '555-0100' };
const QUEUE = [{ id: 'r1', status: 'pending', referee_name: 'Pat Friend', referee_phone: '555-0199' }];
const PAYOUTS = [{ id: 'p1', status: 'pending', first_name: 'Sam', last_name: 'Promo', amount_cents: 2500, payout_method: 'credit' }];
const SETTINGS = { program_active: true, reward_amount: 25, base_url: 'x', invite_sms_template: 'hi' };

let routes;
function installFetch() {
  global.fetch = vi.fn((url, opts = {}) => {
    const path = String(url).replace(/^.*\/api/, '');
    const method = (opts.method || 'GET').toUpperCase();
    const hit = routes[`${method} ${path.split('?')[0]}`];
    if (!hit) return json(404, { error: `no mock for ${method} ${path}` });
    return hit(opts, path);
  });
}

beforeEach(() => {
  _resetAdminReadCacheForTests();
  routes = {
    'GET /admin/referrals/stats': () => json(200, { activePromoters: 1, totalReferrals: 1, convertedReferrals: 0, pendingReferrals: 1 }),
    'GET /admin/referrals/promoters': () => json(200, { promoters: [] }),
    'GET /admin/referrals/queue': () => json(200, { referrals: QUEUE }),
    'GET /admin/referrals/payouts': () => json(200, { payouts: PAYOUTS }),
    'GET /admin/referrals/inbound': () => json(200, { items: [] }),
    'GET /admin/referrals/thank-you-notes': () => json(200, { notes: [], total: 0 }),
    'GET /admin/referrals/settings': () => json(200, { settings: SETTINGS }),
    'GET /admin/customers': () => json(200, { customers: [CUSTOMER] }),
  };
  installFetch();
});
afterEach(cleanup);

async function renderPage() {
  render(<MemoryRouter><ReferralsPageV2 /></MemoryRouter>);
  await screen.findByText('All time');
}

describe('Referrals dialogs and payout feedback', () => {
  it('Convert: dialog semantics, keyboard-selectable result, 409 stays inside the open dialog', async () => {
    routes['POST /admin/referrals/r1/convert'] = () => json(409, { error: 'Customer already converted' });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    const opener = await screen.findByRole('button', { name: 'Convert' });
    fireEvent.click(opener); // the opener takes focus itself, so closing hands it back

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleName('Convert referral');
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(within(dialog).getByRole('combobox', { name: 'WaveGuard tier' })).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("Friend's customer record"), { target: { value: 'ada' } });
    const result = await within(dialog).findByRole('button', { name: /Ada Lovelace/ });
    expect(result.tagName).toBe('BUTTON');
    fireEvent.click(result);
    expect(within(dialog).getByLabelText("Friend's customer record")).toHaveValue('Ada Lovelace');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Customer already converted');
    // Dialog and its draft stay open; the primary action is usable again.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Friend's customer record")).toHaveValue('Ada Lovelace');
    expect(within(dialog).getByRole('button', { name: 'Convert' })).toBeEnabled();

    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Convert' }));
  });

  it('Convert: primary action is disabled while the request is in flight', async () => {
    let release;
    routes['POST /admin/referrals/r1/convert'] = () =>
      new Promise((resolve) => { release = () => resolve(json(409, { error: 'nope' })); });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Convert' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Convert' })).toHaveAttribute('aria-busy', 'true'));
    expect(within(dialog).getByRole('button', { name: 'Convert' })).toBeDisabled();
    release();
    await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('button', { name: 'Convert' })).toBeEnabled();
    expect(global.fetch.mock.calls.filter(([u]) => String(u).includes('/convert'))).toHaveLength(1);
  });

  it('Enroll: dialog semantics, keyboard result, 409 shown inside the dialog', async () => {
    routes['POST /admin/referrals/enroll'] = () => json(409, { error: 'Already a promoter' });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Promoters/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Enroll customer' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName('Enroll customer');
    fireEvent.change(within(dialog).getByLabelText('Search customers to enroll'), { target: { value: 'ada' } });
    const result = await within(dialog).findByRole('button', { name: /Ada Lovelace/ });
    expect(result.tagName).toBe('BUTTON');
    fireEvent.click(result);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Already a promoter');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('Enroll: a failed customer search says so and new text drops the old rows', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Promoters/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Enroll customer' }));
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Search customers to enroll');
    fireEvent.change(box, { target: { value: 'ada' } });
    await within(dialog).findByRole('button', { name: /Ada Lovelace/ });
    routes['GET /admin/customers'] = () => json(500, { error: 'down' });
    fireEvent.change(box, { target: { value: 'adam' } });
    expect(within(dialog).queryByRole('button', { name: /Ada Lovelace/ })).toBeNull();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Customers could not be searched');
  });

  const openSubmit = async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Submit referral' }));
    return screen.findByRole('dialog', { name: 'Submit referral' });
  };
  const pickAda = async (dialog) => {
    fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search for the customer who referred them' }), { target: { value: 'ada' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: /Ada Lovelace/ }));
  };
  const callsTo = (part) => global.fetch.mock.calls.filter(([u]) => String(u).includes(part));

  it('Submit referral: texts only after the confirm, keeps the draft and the reason on a refusal, closes on success', async () => {
    const bodies = [];
    let status = 400;
    routes['POST /admin/referrals/submit'] = (opts) => {
      bodies.push(JSON.parse(opts.body));
      return json(status, status === 400 ? { error: 'You have already referred this phone number' } : { referral: {} });
    };
    const dialog = await openSubmit();
    const submit = within(dialog).getByRole('button', { name: 'Submit' });
    expect(dialog).toHaveTextContent('Submitting texts the friend an invite from Waves.');
    fireEvent.change(within(dialog).getByLabelText(/^Friend's name/), { target: { value: 'Pat Friend' } });
    fireEvent.change(within(dialog).getByLabelText(/^Phone/), { target: { value: '941-555-0199' } });
    expect(submit).toBeDisabled(); // no referrer yet
    await pickAda(dialog);
    expect(document.activeElement).toBe(within(dialog).getByLabelText(/^Friend's name/));
    fireEvent.click(submit);

    const ask = await screen.findByRole('dialog', { name: 'Text Pat Friend?' });
    expect(ask).toHaveTextContent('Waves will text 941-555-0199 right away. The text says Ada referred them');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Text Pat Friend?' })).toBeNull());
    expect(bodies).toHaveLength(0);
    expect(within(dialog).getByLabelText(/^Friend's name/)).toHaveValue('Pat Friend');

    fireEvent.click(submit);
    fireEvent.click(await screen.findByRole('button', { name: 'Submit and text' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You have already referred this phone number');
    expect(dialog).toHaveTextContent('Ada Lovelace · 555-0100');
    status = 200;
    fireEvent.click(submit);
    fireEvent.click(await screen.findByRole('button', { name: 'Submit and text' }));
    expect(await screen.findByText('Referral submitted')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    const body = { customerId: 'c1', name: 'Pat Friend', phone: '941-555-0199', email: '', address: '' };
    expect(bodies).toEqual([body, body]);
  });

  it('Submit referral: Change drops the picked customer, so Submit waits for a new one', async () => {
    const dialog = await openSubmit();
    fireEvent.change(within(dialog).getByLabelText(/^Friend's name/), { target: { value: 'Pat Friend' } });
    fireEvent.change(within(dialog).getByLabelText(/^Phone/), { target: { value: '941-555-0199' } });
    await pickAda(dialog);
    expect(within(dialog).getByRole('button', { name: 'Submit' })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change' }));
    expect(within(dialog).getByRole('searchbox')).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Submit' })).toBeDisabled();
  });

  it('Reject: asks by name first; Cancel leaves the referral alone', async () => {
    const bodies = [];
    routes['PATCH /admin/referrals/r1/status'] = (opts) => { bodies.push(JSON.parse(opts.body)); return json(200, { success: true }); };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const ask = await screen.findByRole('dialog', { name: 'Reject Pat Friend?' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reject referral' }));
    await waitFor(() => expect(bodies).toEqual([{ status: 'rejected' }]));
  });

  it('Contacted still saves without a question', async () => {
    const bodies = [];
    routes['PATCH /admin/referrals/r1/status'] = (opts) => { bodies.push(JSON.parse(opts.body)); return json(200, { success: true }); };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Contacted' }));
    await waitFor(() => expect(bodies).toEqual([{ status: 'contacted' }]));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Payout approval: asks with the amount first, shows the server message and is disabled while pending', async () => {
    let release;
    routes['POST /admin/referrals/payouts/p1/approve'] = () =>
      new Promise((resolve) => {
        release = () => resolve(json(400, { error: 'Insufficient promoter balance for this payout' }));
      });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Promoters/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const ask = await screen.findByRole('dialog', { name: 'Approve $25.00 payout?' });
    expect(ask).toHaveTextContent("takes $25.00 off Sam Promo's referral balance");
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(callsTo('/approve')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve payout' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    release();
    expect(await screen.findByRole('alert')).toHaveTextContent('Insufficient promoter balance for this payout');
    expect(callsTo('/approve')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('Convert: editing the search after a pick drops that customer; only a fresh pick links one', async () => {
    const JORDAN = { id: 'c2', firstName: 'Jordan', lastName: 'Reyes', phone: '555-0111' };
    routes['GET /admin/customers'] = (_opts, path) =>
      json(200, { customers: /search=jor/i.test(path) ? [JORDAN] : [CUSTOMER] });
    const bodies = [];
    routes['POST /admin/referrals/r1/convert'] = (opts) => {
      bodies.push(JSON.parse(opts.body));
      return json(409, { error: 'stop here' });
    };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Convert' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByLabelText("Friend's customer record");

    fireEvent.change(field, { target: { value: 'ada' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: /Ada Lovelace/ }));
    fireEvent.change(field, { target: { value: 'Jordan' } });
    await within(dialog).findByRole('button', { name: /Jordan Reyes/ });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Pick the customer from the search results');
    expect(bodies).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: /Jordan Reyes/ }));
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].customerId).toBe('c2');

    // Clearing the field converts without a linked customer, as before.
    fireEvent.change(field, { target: { value: '' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Convert' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1].customerId).toBe('');
  });

  it('Customer search: an older reply never replaces newer results, and a cleared field stays empty', async () => {
    const JORDAN = { id: 'c2', firstName: 'Jordan', lastName: 'Reyes', phone: '555-0111' };
    const held = [];
    routes['GET /admin/customers'] = (_opts, path) => {
      if (/search=jor/i.test(path)) return json(200, { customers: [JORDAN] });
      return new Promise((resolve) => { held.push(() => resolve(json(200, { customers: [CUSTOMER] }))); });
    };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Queue/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Convert' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByLabelText("Friend's customer record");

    fireEvent.change(field, { target: { value: 'ada' } });
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.change(field, { target: { value: 'jor' } });
    await within(dialog).findByRole('button', { name: /Jordan Reyes/ });
    held.shift()();
    await new Promise((r) => setTimeout(r, 0));
    expect(within(dialog).queryByRole('button', { name: /Ada Lovelace/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: /Jordan Reyes/ })).toBeInTheDocument();

    fireEvent.change(field, { target: { value: 'ada' } });
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.change(field, { target: { value: '' } });
    held.shift()();
    await new Promise((r) => setTimeout(r, 0));
    expect(within(dialog).queryByRole('button', { name: /Ada Lovelace/ })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Jordan Reyes/ })).toBeNull();
  });

  it('Settings: captions are associated with their controls; toggles name setting and state', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    expect(await screen.findByLabelText('Referral link starts with')).toBeInTheDocument();
    expect(screen.getByLabelText('Invite text')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Program active' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Program active' })).toBeDisabled();
  });

  it('Settings: money reads in dollars and saves whole cents; only the changed amount is sent', async () => {
    const stored = { ...SETTINGS, referrer_reward_cents: 2500, min_payout_cents: 1999, bonus_gold_cents: null };
    routes['GET /admin/referrals/settings'] = () => json(200, { settings: stored });
    const bodies = [];
    routes['PUT /admin/referrals/settings'] = (opts) => {
      bodies.push(JSON.parse(opts.body));
      return json(200, { settings: { ...stored, ...bodies.at(-1) } });
    };
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    const reward = () => screen.getByLabelText('Referrer reward ($)');
    expect(await screen.findByLabelText('Referrer reward ($)')).toHaveValue(25);
    expect(reward()).toBeDisabled();
    expect(screen.getByLabelText('Minimum payout ($)')).toHaveValue(19.99);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(reward(), { target: { value: '32.55' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ referrer_reward_cents: 3255 });
    await screen.findByRole('button', { name: 'Edit' });

    // Cancel puts the saved amount back in the box.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(reward(), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(reward()).toHaveValue(32.55);
    expect(bodies).toHaveLength(1);
  });
});
