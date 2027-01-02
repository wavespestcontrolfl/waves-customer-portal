// @vitest-environment jsdom
// Contract rule 28: Settings opens again on what it last held, locked until the server answers, and nothing old is saved.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SettingsPage from './SettingsPage';
import CallRoutingPanel from '../../components/admin/CallRoutingSettingsV2';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../lib/adminUsage', () => ({ trackAdminPageView: vi.fn() }));

const ANSWERS = {
  '/admin/auth/me': { name: 'Synthetic operator', role: 'admin' },
  '/admin/settings/gates': { gates: [{ name: 'GATE_SYNTHETIC', label: 'Synthetic switch', set: true, value: 'true', readsOn: true }] },
  '/admin/communications/link-library': { links: [{ id: 'l1', name: 'Synthetic link', url: 'https://example.invalid', source: 'manual' }] },
  '/admin/schedule/blackout-dates': { blackouts: [{ id: 'b1', date: '2026-12-25', reason: 'Synthetic day' }], weeklyDaysOff: [0], holidays: [] },
  '/admin/schedule/departure-time': { departureTime: '07:30', inUse: false },
  '/admin/kpi-targets': { targets: [] },
  '/admin/revenue/settings': { settings: { owner_office_hours_per_month: 10 } },
  '/admin/revenue/costs': { revenue: 0, ebitda: 0, marginPct: null, month: '2026-12', months: ['2026-12'], lines: [], leftOut: [], software: [{ month: '2026-12', amount: 0 }] },
  '/admin/claude-access': { on: true, changes: false, asksFirst: true, areas: [], keys: [] },
  '/admin/glasses/passes': { phones: [] },
  '/admin/settings/visit-timeline': { config: { minimumDurationMinutes: 5 } },
  '/admin/settings/service-coverage': { config: { defaultTitle: 'Synthetic coverage' } },
  '/admin/integrations/health': { integrations: [{ id: 'synthetic', name: 'Synthetic provider', category: 'Messaging & Reviews', health: { status: 'connected' }, gates: [], env: [] }] },
  '/admin/usage/summary': { windowDays: 30, totals: { views: 3, activeDays: 1 }, users: [], pages: [{ pageKey: 'dispatch', views: 3, activeDays: 1, sources: {}, tabs: [] }] },
  '/admin/settings/call-routing': { config: { agentEndpoint: 'sip:synthetic', ringTimeoutSec: 20 }, gateEnabled: true },
  '/admin/settings/call-routing/status': { effectiveMode: 'normal_only' },
  '/admin/settings/call-routing/staff-ring': { staff: [{ phone: '1', label: 'Synthetic phone', phoneLast4: '0101', enabled: true, canToggleOff: true }] },
};
let waiting; // reads held back, or null to answer at once
let failing; // paths that answer 503
let asked;
const answerAll = async () => {
  for (let round = 0; round < 4; round += 1) {
    await act(async () => { const held = waiting || []; waiting = []; held.forEach((go) => go()); });
  }
};
beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = [];
  asked = [];
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input, { method = 'GET' } = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    asked.push(`${method} ${path}`);
    const down = failing.includes(path);
    const answer = new Response(JSON.stringify(down ? { error: 'down' } : ANSWERS[path] || {}), { status: down ? 503 : 200, headers: { 'Content-Type': 'application/json' } });
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const text = (words) => () => screen.queryAllByText(words)[0];
const field = (label) => () => screen.queryByLabelText(label);
const PAGES = {
  gates: text('Synthetic switch'),
  'link-library': text('Synthetic link'),
  'blackout-days': text('Synthetic day'),
  'day-start': field('Van leaves at'),
  'kpi-targets': () => screen.queryAllByLabelText(/ target$/)[0],
  'operating-costs': field(/^Your office hours/),
  'service-reports': field(/^Shortest time to show/),
  integrations: text('Synthetic provider'),
  usage: text(/3 page views/),
};
const mount = (tab) => render(tab === 'calls'
  ? <CallRoutingPanel />
  : <MemoryRouter initialEntries={[`/admin/settings?tab=${tab}`]}><SettingsPage /></MemoryRouter>);

it.each([...Object.entries(PAGES), ['calls', field('AI phone number or SIP address')]])('%s opens again on what it last held, locked until the server answers', async (tab, row) => {
  waiting = [];
  mount(tab);
  expect(row()).toBeFalsy();
  await answerAll();
  await waitFor(() => expect(row().closest('[data-held]')).toBeNull());

  cleanup();
  waiting = [];
  mount(tab);
  expect(row().closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(row().closest('[data-held]')).toBeNull());
});

it('the section tabs stand in place before the profile answers, and no panel opens until it has', async () => {
  waiting = [];
  mount('gates');
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'Advanced' })).toBeInTheDocument();
  expect(asked).toEqual(['GET /admin/auth/me']);
});

it('a last copy is never a form when the read fails: a save would write settings nobody read', async () => {
  mount('day-start');
  await screen.findByLabelText('Van leaves at');
  cleanup();
  failing = ['/admin/schedule/departure-time'];
  mount('day-start');
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.queryByLabelText('Van leaves at')).toBeNull();
  failing = [];
  fireEvent.click(retry);
  expect((await screen.findByLabelText('Van leaves at')).closest('[data-held]')).toBeNull();
});

it('after a failed profile read the owner tabs are gone, even with a last copy', async () => {
  mount('general');
  await screen.findByText('Synthetic operator');
  cleanup();
  failing = ['/admin/auth/me'];
  mount('general');
  await screen.findByText(/owner settings are hidden/);
  expect(screen.queryByRole('button', { name: 'Financials' })).toBeNull();
});

it('system status is never last time\'s answer: the rows say Checking until it lands', async () => {
  ANSWERS['/health'] = { status: 'ok', database: 'ok' };
  mount('system');
  await screen.findAllByText('OK');
  cleanup();
  waiting = [];
  mount('system');
  expect(screen.getAllByText('Checking…')).toHaveLength(4);
  expect(screen.queryByText('OK')).toBeNull();
});
