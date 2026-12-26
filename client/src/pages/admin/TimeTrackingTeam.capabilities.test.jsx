// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeamTab } from './staff/TeamTab';
import { openPerson } from './staff/rosterTestKit';

const ROSTER = { technicians: [{ id: 'tech-1', name: 'River Tech', role: 'technician', active: true, employment_status: 'active' }] };
const GENERAL_STAMP = '2026-12-01T15:00:00.000Z';
const CAPABILITIES = {
  capabilities: [
    { service_category: 'general', label: 'General pest', state: 'qualified', notes: 'Ride-along done', source: 'admin',
      verified_at: '2026-12-01T15:00:00.000Z', verified_by_name: 'Sample Owner', updated_at: GENERAL_STAMP },
    { service_category: 'mosquito', label: 'Mosquito', state: 'unset', notes: null, source: null, verified_at: null, verified_by_name: null, updated_at: null },
    { service_category: 'termite', label: 'Termite', state: 'off', notes: null, source: 'system_default',
      verified_at: null, verified_by_name: null, updated_at: '2026-11-20T12:00:00.000Z' },
    { service_category: 'wdo', clearance: true, label: 'WDO inspection', state: 'off', notes: null, source: 'system_default',
      verified_at: null, verified_by_name: null, updated_at: '2026-11-20T12:00:00.000Z' },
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
  await within(dialog).findByRole('group', { name: 'General pest' });
  return dialog;
}

describe('Roster capabilities', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('starts an unset category at Needs review and saves only the changed rows, each with the stamp it was read at', async () => {
    let sent = null;
    const showToast = vi.fn();
    stubFetch({ put: (body) => { sent = body; return respond({ futureAssignedVisits: [{ id: 'v1' }, { id: 'v2' }] }); } });
    render(<TeamTab showToast={showToast} />);

    const dialog = await openCapabilities();
    const general = within(dialog).getByRole('group', { name: 'General pest' });
    expect(general).toHaveTextContent('Verified Dec 1, 2026 by Sample Owner');
    expect(within(general).getByRole('radio', { name: 'Qualified' })).toBeChecked();
    expect(within(general).getByRole('textbox', { name: 'General pest note' })).toHaveValue('Ride-along done');
    expect(within(within(dialog).getByRole('group', { name: 'Mosquito' })).getByRole('radio', { name: 'Needs review' })).toBeChecked();
    const termite = within(dialog).getByRole('group', { name: 'Termite' });
    expect(termite).toHaveTextContent('Default, not verified yet');
    expect(within(termite).getByRole('radio', { name: 'Off' })).toBeChecked();

    fireEvent.click(within(general).getByRole('radio', { name: 'Off' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(sent).toEqual({
      capabilities: [
        { service_category: 'general', state: 'off', notes: 'Ride-along done', expected_updated_at: GENERAL_STAMP },
        { service_category: 'mosquito', state: 'review_required', notes: null, expected_updated_at: null },
      ],
    });
    expect(showToast).toHaveBeenCalledWith('Skills saved — 2 upcoming visits in a category now off; reassign on the Schedule');
  });

  it('a clearance is Cleared or Off, and clearing it saves as qualified', async () => {
    let sent = null;
    stubFetch({ put: (body) => { sent = body; return respond({ futureAssignedVisits: [] }); } });
    render(<TeamTab showToast={vi.fn()} />);

    const wdo = within(await openCapabilities()).getByRole('group', { name: 'WDO inspection' });
    expect(within(wdo).getAllByRole('radio')).toHaveLength(2);
    expect(within(wdo).getByRole('radio', { name: 'Off' })).toBeChecked();
    fireEvent.click(within(wdo).getByRole('radio', { name: 'Cleared' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.capabilities).toContainEqual({ service_category: 'wdo', state: 'qualified', notes: null, expected_updated_at: '2026-11-20T12:00:00.000Z' });
  });

  it('reads again after a save someone else beat, and stays open', async () => {
    const showToast = vi.fn();
    const fetchMock = stubFetch({ put: () => respond({ error: 'The General pest capability changed since you opened it — reload and try again' }, 409) });
    render(<TeamTab showToast={showToast} />);

    const dialog = await openCapabilities();
    fireEvent.click(within(within(dialog).getByRole('group', { name: 'General pest' })).getByRole('radio', { name: 'Needs review' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(capabilityReads(fetchMock)).toBe(2));
    expect(showToast).toHaveBeenCalledWith("Someone else changed this technician's skills — reloaded, please review and save again", { error: true });
    const general = await within(dialog).findByRole('group', { name: 'General pest' });
    expect(within(general).getByRole('radio', { name: 'Qualified' })).toBeChecked();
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
    expect(await within(dialog).findByRole('group', { name: 'General pest' })).toBeInTheDocument();
    expect(capabilityReads(fetchMock)).toBe(2);
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
