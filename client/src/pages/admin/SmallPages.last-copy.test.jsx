// @vitest-environment jsdom
// Contract rule 28: Banking payouts, Builders, Referrals and Recruiting open again on their last rows, locked until the
// server answers, also when that read fails, and keep their buttons on a first load.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import BankingPage from './BankingPage';
import BuilderProspectsPage from './BuilderProspectsPage';
import RecruitingPage from './RecruitingPage';
import ReferralsPageV2 from './ReferralsPageV2';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../components/dashboard/ChartsTab', () => ({ default: () => null }));

const payout = { id: 'p1', amount: 1234.5, status: 'paid', transaction_count: 3, fee_total: 1, arrival_date: '2026-12-20', created_at: '2026-12-18T15:00:00Z', reconciled: false };
const ANSWERS = {
  '/admin/banking/payouts': { payouts: [payout], pages: 2, total: 21 },
  '/admin/banking/reconciliation': { payouts: [payout] },
  '/admin/banking/balance': { total_available: 10, total_pending: 5, total_instant_available: 10 },
  '/admin/banking/stats': { mtd_deposited: 1, payout_count: 1 },
  '/admin/banking/cash-today': {},
  '/admin/prospects/builders': { week: { permits: 1, builders: 1, through: '2026-12-20' }, builders: [{ key: 'A', name: 'Synthetic Pools', permits30: 1, permits90: 1, permits365: 1 }] },
  '/admin/careers': { applications: [{ id: 'a1', role: 'technician', status: 'new', created_at: '2026-12-20T15:00:00Z', contact_snapshot: { name: 'Synthetic Applicant' } }], counts: { new: 1 } },
  '/admin/referrals/stats': { activePromoters: 7 },
  '/admin/referrals/promoters': { promoters: [{ id: 'x', first_name: 'Synthetic', last_name: 'Promoter' }] },
  '/admin/referrals/queue': { referrals: [{ id: 'r1', referee_name: 'Synthetic Friend', status: 'pending' }] },
  '/admin/referrals/payouts': { payouts: [] },
  '/admin/referrals/inbound': { items: [] },
  '/admin/referrals/thank-you-notes': { notes: [], total: 0 },
};
let waiting; // reads held back, or null to answer at once
let failing;
const answerAll = async () => {
  await act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });
};
beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = false;
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    const status = failing ? 503 : 200;
    const answer = new Response(JSON.stringify(failing ? { error: 'down' } : ANSWERS[path] || {}), { status });
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const PAGES = {
  banking: [<BankingPage />, '/admin/banking', '$1,234.50', 'Standard payout'],
  builders: [<BuilderProspectsPage view="pool" />, '/admin/bids', 'Synthetic Pools', null],
  recruiting: [<RecruitingPage />, '/admin/timetracking', 'Synthetic Applicant', 'New'],
  queue: [<ReferralsPageV2 />, '/admin/referrals?tab=queue', 'Synthetic Friend', 'Submit referral'],
  promoters: [<ReferralsPageV2 />, '/admin/referrals?tab=promoters', 'Synthetic Promoter', 'Enroll customer'],
};
const mount = (name) => render(<MemoryRouter initialEntries={[PAGES[name][1]]}>{PAGES[name][0]}</MemoryRouter>);

it.each(Object.keys(PAGES))('%s keeps its buttons on a first load, and opens again on its last rows, locked until the server answers', async (name) => {
  const [, , row, button] = PAGES[name];
  waiting = [];
  mount(name);
  expect(screen.getByText(/^Loading .+(…|\.\.\.)$/)).toBeInTheDocument();
  if (button) expect(screen.getAllByRole('button', { name: button })[0]).toBeInTheDocument();
  await answerAll();
  expect((await screen.findByText(row)).closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  mount(name);
  expect(screen.getByText(row).closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText(row).closest('[data-held]')).toBeNull());
});

it.each(['banking', 'recruiting'])('%s: last rows the server never confirmed stay locked when the read fails, and Retry unlocks them', async (name) => {
  const row = PAGES[name][2];
  mount(name);
  await screen.findByText(row);
  cleanup();
  failing = true;
  mount(name);
  const problem = await screen.findByText(name === 'banking' ? /Couldn't load payouts/ : 'down');
  expect(screen.getByText(row).closest('[data-held]')).not.toBeNull();
  failing = false;
  const retries = name === 'banking' ? screen.getAllByRole('button', { name: 'Retry' }) : [problem.closest('[role=alert]').querySelector('button')];
  await act(async () => { retries.forEach((button) => fireEvent.click(button)); });
  await waitFor(() => expect(screen.getByText(row).closest('[data-held]')).toBeNull());
});

it('Recruiting: a stage opened before shows its own last rows and never another stage\'s', async () => {
  mount('recruiting');
  await screen.findByText('Synthetic Applicant');
  waiting = [];
  fireEvent.click(screen.getByRole('button', { name: /^Interview/ }));
  expect(screen.queryByText('Synthetic Applicant')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^New/ }));
  expect(screen.getByText('Synthetic Applicant').closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText('Synthetic Applicant').closest('[data-held]')).toBeNull());
});

it('Referral totals keep their places while they are read', async () => {
  waiting = [];
  render(<MemoryRouter initialEntries={['/admin/referrals']}><ReferralsPageV2 /></MemoryRouter>);
  expect(screen.getByText('Active promoters').nextSibling).toHaveTextContent('—');
  await answerAll();
  await waitFor(() => expect(screen.getByText('Active promoters').nextSibling).toHaveTextContent('7'));
});
