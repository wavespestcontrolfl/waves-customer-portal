// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamTab } from './TeamTab';
import MyWorkId from './WorkIdDialog';
import { openPerson, personButton } from './rosterTestKit';

const person = {
  id: 'tech-1', name: 'River', applicator_printed_name: 'River Example', role: 'technician', active: true,
  job_title: 'Lawn technician', avatar_url: '/river.jpg', fl_applicator_license: 'JF000001', license_expiry: '2099-01-01',
};
const roster = (viewer, row) => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ technicians: [{ ...person, ...row }] }) })));
  render(<TeamTab showToast={vi.fn()} staffProfile={viewer} />);
};
const openId = async (viewer, row) => {
  roster(viewer, row);
  fireEvent.click(await personButton('ID'));
  return screen.getByRole('dialog', { name: 'Work ID' });
};
const admin = { id: 'admin-1', role: 'admin' };

describe('work ID', () => {
  beforeEach(() => localStorage.setItem('waves_admin_token', 'token'));
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

  it('shows the photo, full name, job title, licenses and contact details, and closes', async () => {
    const dialog = await openId(admin);
    expect(within(dialog).getByRole('img', { name: 'River Example' })).toHaveAttribute('src', '/river.jpg');
    for (const words of ['Lawn technician', 'Waves Pest Control, LLC', 'JF000001', 'JB351547', '(941) 297-5749', 'contact@wavespestcontrol.com', 'Licensed & insured']) expect(dialog).toHaveTextContent(words);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('leaves off an expired license and never prints Admin as a job', async () => {
    const dialog = await openId(admin, { role: 'admin', job_title: null, license_expiry: '2020-01-01' });
    expect(dialog).not.toHaveTextContent('JF000001');
    expect(dialog).not.toHaveTextContent('Admin');
  });

  it('opens for a technician on their own row', async () => {
    expect(await openId({ id: 'tech-1', role: 'technician' }, { job_title: undefined })).toHaveTextContent('Technician');
  });

  it("opens the signed-in person's own ID, and Retry recovers from a failed load", async () => {
    const technicians = [{ ...person, id: 'other', applicator_printed_name: 'Someone Else' }, person];
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true, json: async () => ({ technicians }) });
    vi.stubGlobal('fetch', fetchMock);
    render(<MyWorkId staffId="tech-1" onClose={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Your ID did not load.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('River Example')).toBeInTheDocument();
    expect(screen.queryByText('Someone Else')).not.toBeInTheDocument();
  });

  it('is not offered on a coworker or on someone inactive', async () => {
    roster({ id: 'tech-2', role: 'technician' }, { capability_summary: { qualified: 1 }, field_dispatchable: true });
    await openPerson('River');
    expect(screen.queryByRole('button', { name: 'ID' })).not.toBeInTheDocument();
    cleanup();
    roster(admin, { active: false });
    await openPerson('River');
    expect(screen.queryByRole('button', { name: 'ID' })).not.toBeInTheDocument();
  });
});
