// @vitest-environment jsdom
// Contract rule 28 on PPC and Compliance: a view opens again on its last answer, locked until the server answers. Nothing
// from last time may pass for today's blackout, start a bridge run, or be edited.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AdsPage from './AdsPage';
import CompliancePage from './CompliancePage';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));
vi.mock('./PPCDashboardPage', () => ({ default: () => null }));
vi.mock('./CredentialsPage', () => ({ default: () => null }));
vi.mock('../../components/admin/AdsLsaSimulationPanel', () => ({ default: () => null }));
vi.mock('../../components/admin/AdsGapRulePanel', () => ({ default: () => null }));

const NAME = 'Pat Example';
const PERSON = { id: 't1', name: NAME, license: 'JE1', licenseCategories: [], status: 'ok' };
const ANSWERS = {
  '/ads/call-bridge': { configured: true, summary: { googleCalls: 3, ready: 2 }, matches: [], recentMainLineCalls: [{ id: 1, customerName: NAME, fromPhone: '(941) 555-0100' }] },
  '/ads/service-lines': { totalLeads: 1, byBucket: [], bySpecificService: [{ service: NAME, leads: 1, booked: 1, closeRate: 100 }] },
  '/ads/advisor': { report: { date: '2026-12-20', report_data: { grade: 'B', overall_assessment: NAME, recommendations: [] } } },
  '/ads/advisor/history': { reports: [] },
  '/ads/route-fill': { status: 'live', gates: {}, health: {}, window: {}, campaigns: [{ id: 'c1', campaignName: NAME, decision: {}, config: {}, cpaGuard: {}, lowStreak: {}, recoveryHold: {}, ownerHold: {} }], recentBudgetChanges: [] },
  '/compliance-v2/dashboard': { warningCount: 0, licensedTechs: 1, warnings: [] },
  '/compliance-v2/nitrogen-status': { activeBlackoutCount: 0, blackoutPeriods: [], customers: [{ customerId: 'c1', customerName: NAME, city: 'Bradenton', blackoutActive: false }] },
  '/compliance-v2/applications': { applications: [{ id: 'a1', productName: 'Sample', customerName: NAME }], total: 1 },
  '/compliance-v2/licenses': { technicians: [PERSON] },
  '/compliance-v2/solo-clearances': { canDecide: true, people: [{ id: 't1', name: NAME, services: [] }] },
  '/field-ai/scoreboard': {},
  '/field-ai/unconfirmed-grass-lawns': { unconfirmedCount: 1, totalActiveLawns: 1, lawns: [{ customerId: 'c1', customerName: NAME }] },
};
let waiting; // reads held back, or null to answer at once
let failing;
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input, { method = 'GET' } = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/admin', '');
    if (method !== 'GET') return Promise.resolve({ ok: true, json: async () => ({ report: { grade: 'A', overall_assessment: 'New report', recommendations: [] } }) });
    const answer = failing ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => ANSWERS[path] || {} };
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const mount = (Page, tab) => render(<MemoryRouter initialEntries={[`/?tab=${tab}`]}><Page /></MemoryRouter>);
const reopen = (Page, tab) => { cleanup(); waiting = []; mount(Page, tab); };
const VIEWS = [
  ['call-bridge', AdsPage], ['service-lines', AdsPage], ['advisor', AdsPage], ['route-fill', AdsPage],
  ['log', CompliancePage], ['limits', CompliancePage], ['licenses', CompliancePage], ['work-alone', CompliancePage], ['field-ai', CompliancePage],
];

it.each(VIEWS)('%s opens again on its last answer, locked until the server answers', async (tab, Page) => {
  mount(Page, tab);
  expect((await screen.findByText(NAME)).closest('[data-held]')).toBeNull();
  reopen(Page, tab);
  expect(screen.getByText(NAME).closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText(NAME).closest('[data-held]')).toBeNull());
});

it('the blackout is "checking" on a last copy, never clear', async () => {
  mount(CompliancePage, 'log');
  await screen.findByText('No active nitrogen blackout');
  reopen(CompliancePage, 'log');
  expect(screen.getByText('Checking nitrogen blackout…')).toBeInTheDocument();
  expect(screen.queryByText('No active nitrogen blackout')).not.toBeInTheDocument();
  await answerAll();
  expect(await screen.findByText('No active nitrogen blackout')).toBeInTheDocument();

  reopen(CompliancePage, 'limits');
  expect(screen.getByText('Checking')).toBeInTheDocument();
  expect(screen.queryByText('Clear')).not.toBeInTheDocument();
  await answerAll();
  expect(await screen.findByText('Clear')).toBeInTheDocument();
});

it('Call bridge: Apply waits for the server, and a failed read shows no last copy', async () => {
  mount(AdsPage, 'call-bridge');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Apply matches' })).toBeEnabled());
  reopen(AdsPage, 'call-bridge');
  expect(screen.getByRole('button', { name: 'Apply matches' })).toBeDisabled();
  cleanup();
  waiting = null;
  failing = true;
  mount(AdsPage, 'call-bridge');
  expect(await screen.findByText(/Bridge preview did not load/)).toBeInTheDocument();
  expect(screen.queryByText(NAME)).not.toBeInTheDocument();
});

it('Advisor: a report made while the saved one is still loading is kept', async () => {
  waiting = [];
  mount(AdsPage, 'advisor');
  expect(screen.getByText('Loading advisor report…')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Get advice' }));
  expect(await screen.findByText('New report')).toBeInTheDocument();
  await answerAll();
  expect(screen.getByText('New report')).toBeInTheDocument();
  expect(screen.queryByText(NAME)).not.toBeInTheDocument();
});
