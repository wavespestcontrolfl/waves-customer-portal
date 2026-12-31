// @vitest-environment jsdom
// Contract rule 28: each Staff tab opens again on its last rows, locked until the server answers.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AnalyticsTab } from './staff/AnalyticsTab';
import { ApprovalsTab } from './staff/ApprovalsTab';
import { DashboardTab } from './staff/DashboardTab';
import { DocumentsTab } from './staff/DocumentsTab';
import { EntriesTab } from './staff/EntriesTab';
import { TeamTab } from './staff/TeamTab';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../components/dashboard/ChartsTab', () => ({ default: () => null }));
vi.mock('./TerritoryReadoutCard', () => ({ default: () => null }));

const TECH = { id: 't1', name: 'Synthetic Tech', role: 'technician', active: true };
const ANSWERS = {
  '/admin/timetracking': { allTechs: [TECH], activeShifts: [], todaySummaries: [{ technician_id: 't1', total_shift_minutes: 60 }], weekDailies: [], weekStart: '2026-12-28', today: '2026-12-29' },
  '/admin/timetracking/daily': [{ technician_id: 't1', work_date: '2026-12-22', total_shift_minutes: 480 }],
  '/admin/timetracking/technicians': { technicians: [TECH] },
  '/admin/timetracking/entries': { entries: [{ id: 'e1', entry_type: 'job', status: 'completed', tech_name: 'Synthetic Tech', duration_minutes: 60 }], total: 1 },
  '/admin/timetracking/documents': { documents: [{ id: 'd1', title: 'Synthetic policy', category: 'policy' }] },
  '/admin/timetracking/analytics': { serviceTypeStats: [{ svc_type: 'Synthetic service', job_count: 1, avg_actual: 30 }] },
  '/admin/timetracking/analytics/comparison': [],
  '/admin/timesheets/pending': { techs: [{ technician_id: 't1', tech_name: 'Synthetic Tech', status: 'pending', total_shift_minutes: 2700, overtime_minutes: 300 }] },
};
let waiting; // reads held back, or null to answer at once
let failing;
let asked;
const answerAll = async () => {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => { const held = waiting || []; waiting = null; held.forEach((go) => go()); });
  }
};
const showToast = vi.fn();
beforeEach(() => {
  _resetAdminReadCacheForTests();
  showToast.mockClear();
  waiting = null;
  failing = null;
  asked = [];
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.stubGlobal('fetch', vi.fn((input) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api', '');
    asked.push(path);
    const down = failing === path;
    const answer = new Response(JSON.stringify(down ? { error: 'down' } : ANSWERS[path] || {}), { status: down ? 503 : 200 });
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const lockedRow = (find) => find().closest('[data-held]');
const TABS = {
  dashboard: [<DashboardTab showToast={showToast} />, () => screen.getByRole('region', { name: 'Synthetic Tech' })],
  approvals: [<ApprovalsTab showToast={showToast} />, () => screen.getByRole('button', { name: 'Approve' })],
  week: [<ApprovalsTab showToast={showToast} />, () => screen.getByRole('table', { name: /^Timesheet, / })],
  entries: [<EntriesTab showToast={showToast} />, () => screen.getByRole('table', { name: 'Time entries' })],
  documents: [<DocumentsTab showToast={showToast} />, () => screen.getByText('Synthetic policy')],
  analytics: [<AnalyticsTab />, () => screen.getByText('Synthetic service')],
  team: [<TeamTab showToast={showToast} staffProfile={{ role: 'admin' }} />, () => screen.getByRole('table', { name: 'Technicians' })],
};

it.each(Object.keys(TABS))('%s opens again on its last rows, locked until the server answers', async (name) => {
  const [tab, row] = TABS[name];
  waiting = [];
  render(tab);
  expect(screen.getAllByText(/^Loading .+…$/)[0]).toBeInTheDocument();
  await answerAll();
  await waitFor(() => expect(lockedRow(row)).toBeNull());

  cleanup();
  waiting = [];
  render(tab);
  expect(lockedRow(row)).not.toBeNull();
  expect(screen.queryByText(/^Loading/)).toBeNull();
  await answerAll();
  await waitFor(() => expect(lockedRow(row)).toBeNull());
});

it('the week by day is read only once the approval cards have answered', async () => {
  waiting = [];
  render(TABS.week[0]);
  await act(async () => {});
  expect(asked).toEqual(['/admin/timesheets/pending']);
  await answerAll();
  await waitFor(() => expect(asked).toContain('/admin/timetracking/daily'));
});

it('nothing can be approved from last cards, and a failed read takes them away', async () => {
  render(TABS.approvals[0]);
  await screen.findByRole('button', { name: 'Approve' });
  cleanup();
  failing = '/admin/timesheets/pending';
  waiting = [];
  render(TABS.approvals[0]);
  expect(screen.getByRole('button', { name: 'Select all pending' })).toBeDisabled();
  expect(screen.getByText(/5\.0h overtime/)).toBeInTheDocument();
  await answerAll();
  expect(await screen.findByText(/Could not load timesheets for/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
});

it('a roster the server never confirmed stays locked when its read fails, and Retry unlocks it', async () => {
  const [tab, row] = TABS.team;
  render(tab);
  await waitFor(row);
  cleanup();
  failing = '/admin/timetracking/technicians';
  render(tab);
  expect(await screen.findByText('Could not refresh the team. This list may be out of date.')).toBeInTheDocument();
  expect(lockedRow(row)).not.toBeNull();
  failing = null;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(lockedRow(row)).toBeNull());
});
