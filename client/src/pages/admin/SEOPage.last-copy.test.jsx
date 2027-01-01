// @vitest-environment jsdom
// Contract rule 28: an SEO view keeps its buttons while it loads, and opens again on its last answer, locked until the
// server answers. An answer for days no longer picked never shows.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SEOPage from './SEOPage';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('./SEODashboardPage', () => ({ default: () => null }));

const NAME = 'synthetic.example';
const ANSWERS = {
  '/seo/advisor': { report: { date: '2026-12-21', report_data: { grade: 'C', overall_assessment: NAME } } },
  '/seo/rankings-monitor': { window: {}, summary: { pages_tracked: 1, clicks: 4321 }, pages: [] },
  '/seo/backlinks': { total: 4321, warning: 4321, citations: [] },
  '/seo/site-rollup': { totals: { calls: 4321 } },
  '/analytics/overview': { totals: { sessions: 4321 } },
  '/backlink-agent/queue': { items: [{ id: 'q1', url: 'https://synthetic.example', domain: NAME, status: 'pending' }] },
};
let noReport; // the advisor has none yet
let failing; // a path that fails
let waiting; // reads held back, or null to answer at once
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = '';
  noReport = false;
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'seo-test', role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input) => {
    const url = new URL(String(input), 'http://localhost');
    const path = url.pathname.replace('/api/admin', '');
    const body = noReport && path === '/seo/advisor' ? { report: null } : url.searchParams.get('days') === '7' ? { totals: { calls: 77 } } : ANSWERS[path] || {};
    const answer = path === failing
      ? { ok: false, status: 503, statusText: 'Outage', clone() { return this; }, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => body };
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const mount = (search) => render(<MemoryRouter initialEntries={[`/admin/seo${search}`]}><SEOPage /></MemoryRouter>);

it.each([
  ['Advisor', '?view=advisor', NAME, 'Get advice'],
  ['Monitor', '?view=rankings-monitor', '4,321', '28d'],
  ['Links', '?view=backlinks', '4,321', 'Scan'],
  ['Agent', '?view=backlinks&linksTab=agent', NAME, 'Add target'],
  ['Sites', '?view=by-site', '4,321', '7d'],
  ['Analytics', '?view=analytics', '4,321', '28d'],
])('%s keeps its buttons on a first load, and opens again on its last answer, locked until the server answers', async (_view, search, shown, button) => {
  waiting = [];
  mount(search);
  expect(await screen.findByRole('button', { name: button })).toBeInTheDocument();
  expect(screen.queryByText(shown)).not.toBeInTheDocument();
  await answerAll();
  expect((await screen.findAllByText(shown))[0].closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  mount(search);
  expect(screen.getAllByText(shown)[0].closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getAllByText(shown)[0].closest('[data-held]')).toBeNull());
});

it('drops an answer for days no longer picked', async () => {
  mount('?view=by-site');
  await screen.findByText('4,321');
  waiting = [];
  fireEvent.click(screen.getByRole('button', { name: '7d' }));
  expect(screen.queryByText('4,321')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '30d' }));
  await answerAll();
  expect(await screen.findByText('4,321')).toBeInTheDocument();
  expect(screen.queryByText('77')).not.toBeInTheDocument();
});

it('keeps an agent list that failed locked, and the ones that answered open', async () => {
  ANSWERS['/backlink-agent/targets'] = { targets: [{ id: 't1', x_username: 'sample', is_active: true }] };
  mount('?view=backlinks&linksTab=agent');
  await screen.findByRole('button', { name: 'Skip' });
  cleanup();
  failing = '/backlink-agent/queue';
  mount('?view=backlinks&linksTab=agent');
  await screen.findByText('Some backlink data could not be loaded.');
  expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Remove' })).toBeEnabled();

  failing = '';
  fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled());
});

it('waits for the saved report before new advice can be asked for', async () => {
  waiting = [];
  mount('?view=advisor');
  expect(await screen.findByRole('button', { name: 'Get advice' })).toBeDisabled();
  await answerAll();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Get advice' })).toBeEnabled());
});

it('says the advisor read failed when the last answer was that there is no report', async () => {
  noReport = true;
  mount('?view=advisor');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Get advice' })).toBeEnabled());
  cleanup();
  failing = '/seo/advisor';
  mount('?view=advisor');
  expect(await screen.findByText(/^SEO advisor not refreshed/)).toBeInTheDocument();

  failing = '';
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Get advice' })).toBeEnabled());
  expect(screen.queryByText(/not refreshed/)).not.toBeInTheDocument();
});
