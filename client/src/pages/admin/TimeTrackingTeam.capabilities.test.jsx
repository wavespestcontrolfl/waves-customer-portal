// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

import { TeamTab } from './staff/TeamTab';
import { openPerson } from './staff/rosterTestKit';

const ROSTER = { technicians: [{ id: 'tech-1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active' }] };
const GENERAL_STAMP = '2026-12-01T15:00:00.000Z';
const BUG_STAMP = '2026-11-20T12:00:00.000Z';
const row = (service_category, label, state, extra = {}) => ({
  service_category, group: service_category.split('.')[0], clearance: false, label, state, notes: null, updated_at: state === 'unset' ? null : BUG_STAMP, ...extra,
});
const CAPABILITIES = {
  capabilities: [
    row('general', 'General pest', 'qualified', { notes: 'Ride-along done', updated_at: GENERAL_STAMP }),
    row('mosquito', 'Mosquito', 'unset'),
    row('termite', 'Termite', 'review_required'),
    row('general.general_pest', 'General pest', 'qualified'),
    row('general.bed_bugs', 'Bed bugs', 'qualified'),
    row('mosquito.recurring', 'Recurring mosquito', 'unset'),
    row('termite.foam_spot', 'Foam & spot treatment', 'qualified'),
    row('termite.slab', 'Slab pre-treat', 'off'),
    row('wdo', 'WDO inspection', 'off', { group: 'termite', clearance: true }),
  ],
};

function respond(body, status = 200) {
  return { ok: status < 400, status, json: vi.fn(async () => body) };
}

// The roster for every read but the capabilities; `put` answers the save.
function stubFetch({ read = () => respond(CAPABILITIES), put = () => respond({ capabilities: [] }) } = {}) {
  const fetchMock = vi.fn(async (url, opts = {}) => {
    if (!String(url).endsWith('/technicians/tech-1/capabilities')) return respond(ROSTER);
    return opts.method === 'PUT' ? put(JSON.parse(opts.body)) : read();
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const capabilityReads = (fetchMock) => fetchMock.mock.calls.filter(([url, opts = {}]) => String(url).endsWith('/capabilities') && opts.method !== 'PUT').length;

async function openCapabilities() {
  await openPerson('River Tech');
  const actions = await screen.findByRole('group', { name: 'Actions for River Tech' });
  fireEvent.click(within(actions).getByRole('button', { name: 'Skills' }));
  const dialog = await screen.findByRole('dialog', { name: 'Skills for River Tech' });
  await within(dialog).findByRole('combobox', { name: 'All pest jobs' });
  return dialog;
}

describe('Roster capabilities', () => {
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

  const skill = (dialog, name) => within(dialog).getByRole('combobox', { name });
  const choose = (dialog, name, value) => fireEvent.change(skill(dialog, name), { target: { value } });
  const openTab = (dialog, name) => fireEvent.click(within(dialog).getByRole('tab', { name }));
  const save = (dialog) => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

  it('lists the jobs of each tab; saves only what changed, each with the stamp it was read at, and starts an unset job at Needs review', async () => {
    let sent = null;
    const showToast = vi.fn();
    stubFetch({ put: (body) => { sent = body; return respond({ futureAssignedVisits: [{ id: 'v1' }, { id: 'v2' }] }); } });
    render(<TeamTab showToast={showToast} />);

    const dialog = await openCapabilities();
    expect(within(dialog).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Pest', 'Mosquito', 'Lawn', 'Rodent', 'Exclusion', 'Termite']);
    expect(skill(dialog, 'All pest jobs')).toHaveValue('qualified');
    expect(within(dialog).getByRole('textbox', { name: 'Pest note' })).toHaveValue('Ride-along done');
    choose(dialog, 'Bed bugs', 'off');
    expect(skill(dialog, 'All pest jobs')).toHaveDisplayValue('Mixed');
    expect(skill(dialog, 'General pest')).toHaveValue('qualified');
    openTab(dialog, 'Mosquito');
    expect(within(dialog).queryByRole('combobox', { name: 'Bed bugs' })).not.toBeInTheDocument();
    expect(skill(dialog, 'Recurring mosquito')).toHaveValue('review_required');
    save(dialog);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sent).toEqual({
      capabilities: [
        { service_category: 'general.bed_bugs', state: 'off', expected_updated_at: BUG_STAMP },
        { service_category: 'mosquito.recurring', state: 'review_required', expected_updated_at: null },
      ],
    });
    expect(showToast).toHaveBeenCalledWith('Skills saved. 2 upcoming visits for a job now off; reassign on the Schedule');
  });

  it('"All" sets every job in the tab and leaves the clearance; a note is saved with no setting', async () => {
    let sent = null;
    stubFetch({ put: (body) => { sent = body; return respond({ futureAssignedVisits: [] }); } });
    render(<TeamTab showToast={vi.fn()} />);

    const dialog = await openCapabilities();
    openTab(dialog, 'Termite');
    expect(skill(dialog, 'All termite jobs')).toHaveDisplayValue('Mixed');
    choose(dialog, 'All termite jobs', 'qualified');
    expect(skill(dialog, 'Slab pre-treat')).toHaveValue('qualified');
    expect(skill(dialog, 'WDO inspection')).toHaveValue('off');
    expect(within(skill(dialog, 'WDO inspection')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Cleared', 'Off']);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Termite note' }), { target: { value: 'License class booked ' } });
    save(dialog);

    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.capabilities).toEqual([
      { service_category: 'termite', notes: 'License class booked', expected_updated_at: BUG_STAMP },
      { service_category: 'mosquito.recurring', state: 'review_required', expected_updated_at: null },
      { service_category: 'termite.slab', state: 'qualified', expected_updated_at: BUG_STAMP },
    ]);
  });

  it('a clearance is Cleared or Off, and clearing it saves as qualified', async () => {
    let sent = null;
    stubFetch({ put: (body) => { sent = body; return respond({ futureAssignedVisits: [] }); } });
    render(<TeamTab showToast={vi.fn()} />);

    const dialog = await openCapabilities();
    openTab(dialog, 'Termite');
    choose(dialog, 'WDO inspection', 'qualified');
    save(dialog);

    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.capabilities).toContainEqual({ service_category: 'wdo', state: 'qualified', expected_updated_at: BUG_STAMP });
  });

  it('reads again after a save someone else beat, and stays open', async () => {
    const showToast = vi.fn();
    const fetchMock = stubFetch({ put: () => respond({ error: 'The Bed bugs capability changed since you opened it — reload and try again' }, 409) });
    render(<TeamTab showToast={showToast} />);

    const dialog = await openCapabilities();
    choose(dialog, 'Bed bugs', 'off');
    save(dialog);

    await waitFor(() => expect(capabilityReads(fetchMock)).toBe(2));
    expect(showToast).toHaveBeenCalledWith("Someone else changed this technician's skills. The latest is loaded. Review it and save again", { error: true });
    expect(await within(dialog).findByRole('combobox', { name: 'Bed bugs' })).toHaveValue('qualified');
    expect(screen.getByRole('dialog', { name: 'Skills for River Tech' })).toBeInTheDocument();
  });

  it('says a failed read plainly and reads again on Retry', async () => {
    let fail = true;
    const fetchMock = stubFetch({ read: () => (fail ? respond({ error: 'Technician not found' }, 404) : respond(CAPABILITIES)) });
    render(<TeamTab showToast={vi.fn()} />);

    await openPerson('River Tech');
  const actions = await screen.findByRole('group', { name: 'Actions for River Tech' });
    fireEvent.click(within(actions).getByRole('button', { name: 'Skills' }));
    const dialog = await screen.findByRole('dialog', { name: 'Skills for River Tech' });
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Could not load skills: Technician not found');
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();

    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByRole('combobox', { name: 'All pest jobs' })).toBeInTheDocument();
    expect(capabilityReads(fetchMock)).toBe(2);
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
