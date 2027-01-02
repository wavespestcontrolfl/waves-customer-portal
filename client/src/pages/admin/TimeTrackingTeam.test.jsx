// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { addStaffCalendarDays } from '../../lib/staffTimeDate';
import { etDateString } from '../../lib/timezone';
import { resolveStaffTab } from './TimeTrackingPage';
import { TeamTab } from './staff/TeamTab';
import { openPerson, personButton } from './staff/rosterTestKit';
import { fullDay } from './staff/rosterWords';

function apiResponse(body) {
  return {
    ok: true,
    json: vi.fn(async () => body),
  };
}

describe('TimeTrackingPage team account actions', () => {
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

  it('describes, cancels, and performs staff deactivation without offering a data purge', async () => {
    const showToast = vi.fn();
    let active = true;
    let resolveDelete;
    const deleteResponse = new Promise((resolve) => { resolveDelete = resolve; });
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'DELETE') {
        active = false;
        return deleteResponse;
      }
      return Promise.resolve(apiResponse({
        technicians: [{
          id: 'tech-1',
          name: 'River Tech',
          email: 'river@example.com',
          role: 'technician',
          active,
        }],
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<TeamTab showToast={showToast} />);

    fireEvent.click(await personButton('Deactivate'));

    let dialog = await screen.findByRole('dialog', { name: 'Deactivate River Tech?' });
    expect(dialog).toHaveTextContent('Historical time, payroll, job, and audit records will be kept.');
    expect(dialog).not.toHaveTextContent(/permanent|purge|delete/i);
    expect(fetchMock.mock.calls.some(([, options = {}]) => options.method === 'DELETE')).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Deactivate River Tech?' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, options = {}]) => options.method === 'DELETE')).toBe(false);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deactivate' })).toHaveFocus());

    fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    dialog = await screen.findByRole('dialog', { name: 'Deactivate River Tech?' });
    const confirmButton = within(dialog).getByRole('button', { name: 'Deactivate' });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/timetracking/technicians/tech-1',
      expect.objectContaining({ method: 'DELETE' }),
    ));
    expect(fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'DELETE')).toHaveLength(1);
    resolveDelete(apiResponse({ success: true, deactivated: true }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('force=true'))).toBe(false);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('River Tech deactivated'));
    expect(await personButton('Activate')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });

  it('reactivates an inactive account with an explicit active update', async () => {
    const showToast = vi.fn();
    let active = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') {
        active = true;
        return apiResponse({ success: true });
      }
      return apiResponse({
        technicians: [{
          id: 'tech-1',
          name: 'River Tech',
          email: 'river@example.com',
          role: 'technician',
          active,
        }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<TeamTab showToast={showToast} />);
    fireEvent.click(await personButton('Activate'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/timetracking/technicians/tech-1',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ active: true }),
      }),
    ));
    expect(showToast).toHaveBeenCalledWith('River Tech activated');
    expect(await personButton('Deactivate')).toBeInTheDocument();
  });

  it('shows a technician the roster with only its own Photo action: no add, edit, earnings or activation controls', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-2', role: 'technician' }));
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [
        { id: 'tech-1', name: 'River Tech', role: 'technician', active: true },
        { id: 'tech-3', name: 'Lake Tech', role: 'technician', active: true, field_dispatchable: true, capability_summary: { review_required: 1 } },
        { id: 'tech-2', name: 'Sky Tech', email: 'sky@example.com', role: 'technician', active: true },
      ],
    })));

    render(<TeamTab showToast={vi.fn()} />);

    expect(await personButton('Photo', 'Sky Tech')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'sky@example.com' })).toBeInTheDocument();
    // A coworker the server sends a name and role for has nothing to open.
    expect(within(screen.getByText('River Tech').closest('tr')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Staff view' })).not.toBeInTheDocument();
    expect(screen.queryByText('Review skills')).not.toBeInTheDocument();
    for (const name of ['Add technician', 'Edit', 'Earnings', 'Skills', 'Deactivate', 'Activate']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it("groups each person's buttons under their name and words a license that runs out soon or has run out", async () => {
    const today = etDateString();
    const soon = addStaffCalendarDays(today, 30);
    const past = addStaffCalendarDays(today, -1);
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [
        { id: 'tech-1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active', fl_applicator_license: 'JE1', license_expiry: soon },
        { id: 'tech-2', name: 'Lake Tech', role: 'technician', active: true, employment_status: 'active', fl_applicator_license: 'JE2', license_expiry: past },
      ],
    })));

    render(<TeamTab showToast={vi.fn()} />);

    await openPerson('River Tech');
    const river = screen.getByRole('group', { name: 'Actions for River Tech' });
    expect(within(river).getAllByRole('button').map((b) => b.textContent))
      .toEqual(['ID', 'Edit', 'Earnings', 'Skills', 'Photo', 'Deactivate']);
    expect(screen.getByText(`JE1, expires ${fullDay(soon)}`)).toBeInTheDocument();
    expect(screen.getByText('River Tech').closest('tr')).toHaveTextContent('Renew license');
    expect(screen.getByText('Lake Tech').closest('tr')).toHaveTextContent('License expired');
    await openPerson('Lake Tech');
    expect(screen.getByText(`JE2, expired ${fullDay(past)}`)).toBeInTheDocument();
  });

  it('a row says only what needs attention; the tabs and the search narrow the list', async () => {
    const person = (id, name, more = {}) => ({ id, name, role: 'technician', active: true, employment_status: 'active', ...more });
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [
        person('1', 'River Tech', { phone: '+19415550112', email: 'river@example.com' }),
        person('2', 'Lake Tech', { field_dispatchable: true, capability_summary: { review_required: 2 } }),
        person('3', 'New Hire', { active: false, employment_status: 'prospective', hire_date: '2099-01-04T00:00:00.000Z' }),
        person('4', 'Past Tech', { active: false, employment_status: 'inactive' }),
      ],
    })));
    render(<TeamTab showToast={vi.fn()} />);

    const row = (name) => screen.getByText(name).closest('tr');
    await screen.findByText('River Tech');
    expect(row('River Tech')).not.toHaveTextContent(/active/i);
    expect(row('Lake Tech')).toHaveTextContent('Review skills');
    expect(row('New Hire')).toHaveTextContent('Starts Jan 4');
    expect(row('Past Tech')).toHaveTextContent('Inactive');

    const tabs = within(screen.getByRole('group', { name: 'Staff view' }));
    expect(tabs.getAllByRole('button').map((b) => b.textContent)).toEqual(['All 4', 'Attention 1', 'Hiring 1', 'Inactive 1']);
    fireEvent.click(tabs.getByRole('button', { name: /Attention/ }));
    expect(screen.queryByText('River Tech')).not.toBeInTheDocument();
    expect(screen.getByText('Lake Tech')).toBeInTheDocument();
    fireEvent.click(tabs.getByRole('button', { name: /All/ }));

    const search = screen.getByRole('searchbox', { name: 'Search staff' });
    fireEvent.change(search, { target: { value: '(941) 555-0112' } });
    expect(screen.getByText('River Tech')).toBeInTheDocument();
    expect(screen.queryByText('Lake Tech')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'nobody here' } });
    expect(screen.getByText('No one found')).toBeInTheDocument();
  });

  it('a tab shows its count only above zero', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [{ id: '1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active' }],
    })));
    render(<TeamTab showToast={vi.fn()} />);
    await screen.findByText('River Tech');
    const tabs = within(screen.getByRole('group', { name: 'Staff view' })).getAllByRole('button');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['All 1', 'Attention', 'Hiring', 'Inactive']);
  });

  it('a phone calls, an email opens Gmail, and tapping either leaves the row closed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [{ id: '1', name: 'River Tech', role: 'technician', active: true, phone: '+19415550112', email: 'river@example.com' }],
    })));
    render(<TeamTab showToast={vi.fn()} />);
    const phone = await screen.findByRole('link', { name: '(941) 555-0112' });
    expect(phone).toHaveAttribute('href', 'tel:+19415550112');
    expect(screen.getByRole('link', { name: 'river@example.com' }))
      .toHaveAttribute('href', 'https://mail.google.com/mail/?view=cm&fs=1&to=river%40example.com');
    phone.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(phone);
    expect(screen.getByRole('button', { name: 'River Tech' })).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('TimeTrackingPage protocol-audit deep-link resolution', () => {
  it('opens for an admin and sends a technician (or no role) to Dashboard: it is an office-only tab', () => {
    expect(resolveStaffTab('protocol-audit', 'admin')).toBe('protocol-audit');
    expect(resolveStaffTab('protocol-audit', 'technician')).toBe('dashboard');
    expect(resolveStaffTab('protocol-audit')).toBe('dashboard');
  });
});

describe('TimeTrackingPage scoreboard preview', () => {

  it('the admin preview is an office-only tab that does not depend on the gate', () => {
    expect(resolveStaffTab('scoreboard-preview', 'admin')).toBe('scoreboard-preview');
    expect(resolveStaffTab('scoreboard-preview', 'technician')).toBe('dashboard');
  });
});

describe('TimeTrackingPage payroll deep-link resolution', () => {
  it('withholds the payroll tab while the admin status probe is pending, then resolves it', () => {
    expect(resolveStaffTab('payroll', 'admin', null)).toBeNull();
    expect(resolveStaffTab('payroll', 'admin', true)).toBe('payroll');
    expect(resolveStaffTab('payroll', 'admin', false)).toBe('team');
  });

  it('gives each page of Payroll its own link, for an admin with payroll on only', () => {
    for (const key of ['payroll-employees', 'payroll-leave', 'payroll-share', 'payroll-forms']) {
      expect(resolveStaffTab(key, 'admin', null)).toBeNull();
      expect(resolveStaffTab(key, 'admin', true)).toBe(key);
      expect(resolveStaffTab(key, 'admin', false)).toBe('team');
      expect(resolveStaffTab(key, 'technician', true)).toBe('team');
    }
  });

  it('falls back to Team for non-admins and when the status is unknown to the caller', () => {
    expect(resolveStaffTab('payroll', 'technician', true)).toBe('team');
    expect(resolveStaffTab('payroll', null, true)).toBe('team');
    expect(resolveStaffTab('payroll', 'admin')).toBe('team');
  });
});

describe('TimeTrackingPage pay stubs deep-link resolution', () => {
  it('opens for any role once its request says ready, waits while pending, and falls back when off (Timesheet for an admin, Dashboard for a technician)', () => {
    expect(resolveStaffTab('pay-stubs', 'technician', false, 'ready')).toBe('pay-stubs');
    expect(resolveStaffTab('pay-stubs', 'admin', false, 'ready')).toBe('pay-stubs');
    expect(resolveStaffTab('pay-stubs', 'technician', false, 'loading')).toBeNull();
    expect(resolveStaffTab('pay-stubs', 'admin', false, 'off')).toBe('approvals');
    expect(resolveStaffTab('pay-stubs', 'admin', false, 'error')).toBe('approvals');
    expect(resolveStaffTab('pay-stubs', 'technician', false, 'off')).toBe('dashboard');
    expect(resolveStaffTab('pay-stubs', 'technician', false, 'error')).toBe('dashboard');
    expect(resolveStaffTab('pay-stubs', 'technician')).toBe('dashboard');
  });
});

describe('TimeTrackingPage office-only leaves', () => {
  it('opens Dashboard for a technician link to Entries, Timesheets, Analytics or Recruiting and leaves an admin where it asked', () => {
    for (const leaf of ['entries', 'approvals', 'analytics', 'recruiting']) {
      expect(resolveStaffTab(leaf, 'technician')).toBe('dashboard');
      expect(resolveStaffTab(leaf)).toBe('dashboard');
      expect(resolveStaffTab(leaf, 'admin')).toBe(leaf);
    }
    expect(resolveStaffTab('team', 'technician')).toBe('team');
  });

  it('opens Documents for a technician while the library is on, waits for that answer, and leaves an admin the uploaded files', () => {
    expect(resolveStaffTab('documents', 'technician', false, 'off', true)).toBe('documents');
    expect(resolveStaffTab('documents', 'technician', false, 'off', null)).toBeNull();
    expect(resolveStaffTab('documents', 'technician', false, 'off', false)).toBe('dashboard');
    expect(resolveStaffTab('documents', 'admin', false, 'off', false)).toBe('documents');
  });
});

describe('TimeTrackingPage team edit form names', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('links a company Google account after the profile save, only when it changed and the gate is on', async () => {
    const showToast = vi.fn();
    const roster = {
      googleSigninEnabled: true,
      technicians: [{
        id: 'tech-1', name: 'River Tech', email: 'river@example.com', role: 'technician',
        active: true, employment_status: 'active', google_email: null, google_linked: false,
      }],
    };
    const fetchMock = vi.fn(async (url, options = {}) => (
      options.method === 'PUT' ? apiResponse({ success: true, technician: roster.technicians[0] }) : apiResponse(roster)
    ));
    vi.stubGlobal('fetch', fetchMock);
    render(<TeamTab showToast={showToast} />);
    fireEvent.click(await personButton('Edit'));
    const field = screen.getByRole('textbox', { name: 'Google sign-in' });
    expect(field).not.toHaveAccessibleDescription();
    fireEvent.change(field, { target: { value: ' River@WavesPestControl.com ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/timetracking/technicians/tech-1/google-signin',
      expect.objectContaining({ method: 'PUT' }),
    ));
    const puts = fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'PUT');
    expect(puts.map(([url]) => url)).toEqual([
      '/api/admin/timetracking/technicians/tech-1',
      '/api/admin/timetracking/technicians/tech-1/google-signin',
    ]);
    expect(JSON.parse(puts[0][1].body)).not.toHaveProperty('googleEmail');
    expect(JSON.parse(puts[1][1].body)).toEqual({ googleEmail: 'River@WavesPestControl.com' });

    // An edit that leaves the address alone sends no Google request.
    fetchMock.mockClear();
    fireEvent.click(await personButton('Edit'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/google-signin'))).toBe(false);
  });

  it('shows no Google sign-in field while the gate is off', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [{ id: 'tech-1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active' }],
    })));
    render(<TeamTab showToast={() => {}} />);
    fireEvent.click(await personButton('Edit'));
    expect(screen.queryByRole('textbox', { name: 'Google sign-in' })).not.toBeInTheDocument();
  });

  it('gives every edit field the name of its visible label', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => apiResponse({
      technicians: [{
        id: 'tech-1',
        name: 'River Tech',
        role: 'technician',
        active: true,
        employment_status: 'active',
        pay_rate: '22.50',
      }],
    })));
    render(<TeamTab showToast={() => {}} />);
    fireEvent.click(await personButton('Edit'));

    // A pay rate on the row opens the payroll section with the form.
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('River Tech');
    for (const name of ['Phone', 'Email', 'Job title', 'Address', 'SSN (last 4)',
      'Emergency contact name', 'Emergency contact phone']) {
      expect(screen.getByRole('textbox', { name })).toBeInTheDocument();
    }
    for (const name of ['Employment', 'Tech line', 'Employment type']) {
      expect(screen.getByRole('combobox', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('spinbutton', { name: 'Pay rate ($/hr)' })).toHaveValue(22.5);
    expect(screen.getByLabelText('Hire date')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Date of birth')).toHaveAttribute('type', 'date');
  });
});
