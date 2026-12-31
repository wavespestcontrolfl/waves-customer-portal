// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { TeamTab } from './staff/TeamTab';
import { openPerson } from './staff/rosterTestKit';

const ROSTER = {
  technicians: [{ id: 'tech-1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active', pay_rate: 20 }],
};

function week(from, extra = {}) {
  return {
    technicianId: 'tech-1', from, payRate: 20, payRateSource: 'tech', multiplePayRates: false,
    regularMinutes: 2400, overtimeMinutes: 0, regularPay: 800, overtimePay: 0, grossPay: 800, daysWorked: 5, ...extra,
  };
}

function respond(body, status = 200) {
  return { ok: status < 400, status, json: vi.fn(async () => body) };
}

// Every read but the two earnings weeks gets the roster.
function stubFetch(earnings) {
  const fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (!path.includes('/earnings?period=')) return respond(ROSTER);
    return earnings(path.includes('period=this-week') ? 'this-week' : 'last-week');
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openEarnings() {
  await openPerson('River Tech');
  const actions = await screen.findByRole('group', { name: 'Actions for River Tech' });
  fireEvent.click(within(actions).getByRole('button', { name: 'Earnings' }));
  return screen.findByRole('dialog', { name: 'Earnings for River Tech' });
}

// The value under a label in a week's numbers.
const stat = (scope, label) => within(scope).getByText(label, { selector: 'dt' }).nextElementSibling;

describe('Roster earnings', () => {
  beforeEach(() => {
    _resetAdminReadCacheForTests();
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows this week and last week with their dates, hours, days and pay, and closes', async () => {
    const fetchMock = stubFetch((period) => respond(period === 'this-week'
      ? week('2026-12-14', { regularMinutes: 2400, overtimeMinutes: 90, regularPay: 800, overtimePay: 45, grossPay: 845 })
      : week('2026-12-07', { regularMinutes: 1830, regularPay: 610, grossPay: 610, daysWorked: 4 })));
    render(<TeamTab showToast={vi.fn()} />);

    const dialog = await openEarnings();
    const thisWeek = await within(dialog).findByRole('group', { name: 'This week' });
    expect(thisWeek).toHaveTextContent('Dec 14 to Dec 20, 2026');
    expect(stat(thisWeek, 'Regular')).toHaveTextContent('40.00h');
    expect(stat(thisWeek, 'Overtime')).toHaveTextContent('1.50h');
    expect(stat(thisWeek, 'Overtime')).toHaveClass('text-warn-fg');
    expect(stat(thisWeek, 'Days')).toHaveTextContent('5');
    expect(stat(thisWeek, 'Regular pay')).toHaveTextContent('$800.00');
    expect(stat(thisWeek, 'Overtime pay')).toHaveTextContent('$45.00');
    expect(stat(thisWeek, 'Gross')).toHaveTextContent('$845.00');

    const lastWeek = within(dialog).getByRole('group', { name: 'Last week' });
    expect(lastWeek).toHaveTextContent('Dec 7 to Dec 13, 2026');
    expect(stat(lastWeek, 'Regular')).toHaveTextContent('30.50h');
    expect(stat(lastWeek, 'Overtime')).not.toHaveClass('text-warn-fg');
    expect(stat(lastWeek, 'Gross')).toHaveTextContent('$610.00');
    expect(within(dialog).queryByText(/No pay rate set/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/timetracking/technicians/tech-1/earnings?period=this-week', expect.anything());
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/timetracking/technicians/tech-1/earnings?period=last-week', expect.anything());

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('names the default rate the weeks use when the person has no rate on file', async () => {
    stubFetch((period) => respond(week(period === 'this-week' ? '2026-12-14' : '2026-12-07', { payRate: 35, payRateSource: 'default' })));
    render(<TeamTab showToast={vi.fn()} />);

    const dialog = await openEarnings();
    expect(await within(dialog).findByText('No pay rate set: these use the default $35.00/hr. Set one with Edit.')).toBeInTheDocument();
  });

  it('says a failed read plainly and reads both weeks again on Retry', async () => {
    let fail = true;
    const showToast = vi.fn();
    const fetchMock = stubFetch(() => (fail ? respond({ error: 'Technician not found' }, 404) : respond(week('2026-12-14'))));
    render(<TeamTab showToast={showToast} />);

    const dialog = await openEarnings();
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load earnings: Technician not found');
    expect(showToast).toHaveBeenCalledWith('Earnings failed: Technician not found');
    expect(within(dialog).queryByRole('group', { name: 'This week' })).not.toBeInTheDocument();

    fail = false;
    const readsBefore = fetchMock.mock.calls.filter(([url]) => String(url).includes('/earnings')).length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByRole('group', { name: 'This week' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/earnings')).length).toBe(readsBefore + 2);
  });
});
