// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CredentialsPage from './CredentialsPage';

const credential = (over = {}) => ({
  id: 'cred-1', slug: 'sample_pest_license', displayName: 'Sample pest license', credentialType: 'license',
  credentialNumber: 'TEST-100', status: 'active', isPublic: true, sortOrder: 100, jurisdictions: [],
  expirationDate: null, daysUntilExpiration: null, archivedAt: null, ...over,
});

const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });

// Every request the screen makes, keyed "METHOD /path". A request with no answer fails the test.
function stubApi(routes) {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const key = `${options.method || 'GET'} ${String(url).replace(/^.*\/api/, '')}`;
    calls.push({ key, body: options.body ? JSON.parse(options.body) : undefined });
    const route = routes[key];
    if (!route) throw new Error(`Unexpected request ${key}`);
    return typeof route === 'function' ? route() : route;
  }));
  return calls;
}

// A credential's details and buttons show once its row is open.
const openRow = async (name = 'Sample pest license') => fireEvent.click(await screen.findByRole('button', { name }));

describe('CredentialsPage', () => {
  beforeEach(() => { localStorage.setItem('waves_admin_token', 'tok-admin'); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

  it('shows the server\'s reason for a refused save beside the buttons, and names the slug after the credential', async () => {
    const calls = stubApi({
      'GET /admin/credentials': answer(200, { credentials: [] }),
      'POST /admin/credentials': answer(409, { error: 'A credential with that slug already exists' }),
    });
    render(<CredentialsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Add Credential/i }));
    fireEvent.change(screen.getByLabelText(/Display name/), { target: { value: 'Sample Pest License!' } });
    expect(screen.getByLabelText(/Slug/)).toHaveValue('sample_pest_license');
    fireEvent.change(screen.getByLabelText(/Credential number/), { target: { value: 'TEST-100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create credential' }));

    const message = await screen.findByText('Save failed: A credential with that slug already exists');
    // Outside the scrolling fields: the message is a sibling of the form body, not inside it.
    expect(message.closest('form')).not.toBeNull();
    expect(screen.getByLabelText(/Display name/).closest('.overflow-y-auto')).not.toContainElement(message);
    expect(calls.find((c) => c.key === 'POST /admin/credentials').body).toMatchObject({ slug: 'sample_pest_license', sortOrder: 100 });
  });

  it('reads the expiry words from the server\'s Eastern day count: valid through the last day', async () => {
    stubApi({
      'GET /admin/credentials': answer(200, { credentials: [
        credential({ id: 'a', displayName: 'Ends today', expirationDate: '2026-12-22', daysUntilExpiration: 0 }),
        credential({ id: 'b', displayName: 'Ended yesterday', expirationDate: '2026-12-21', daysUntilExpiration: -1 }),
        credential({ id: 'c', displayName: 'Ends in January', expirationDate: '2027-01-15', daysUntilExpiration: 24 }),
        credential({ id: 'd', displayName: 'No date' }),
      ] }),
    });
    render(<CredentialsPage />);
    // Dates read as Eastern calendar days: the expiry day as stored, never the day before.
    const tagOf = async (name) => within((await screen.findByText(name)).closest('tr'));
    expect((await tagOf('Ends today')).getByText('Expires today')).toBeInTheDocument();
    expect((await tagOf('Ended yesterday')).getByText('Expired')).toBeInTheDocument();
    expect((await tagOf('Ends in January')).getByText('Expires in 24 days')).toBeInTheDocument();
    expect((await tagOf('Ends in January')).getByText('Jan 15, 2027')).toBeInTheDocument();
    expect((await tagOf('No date')).getByText('No expiry date')).toBeInTheDocument();
    // The tab is the title, and a card carries no slug.
    expect(screen.queryByRole('heading', { name: 'Credentials' })).not.toBeInTheDocument();
    expect(screen.queryByText(/sample_pest_license/)).not.toBeInTheDocument();
  });

  it('a failed load offers Try again and never claims there are no credentials', async () => {
    let attempt = 0;
    stubApi({
      'GET /admin/credentials': () => { attempt += 1; return attempt === 1 ? answer(503, { error: 'Database is restarting' }) : answer(200, { credentials: [credential()] }); },
    });
    render(<CredentialsPage />);
    expect(await screen.findByText("Couldn't load credentials: Database is restarting")).toBeInTheDocument();
    expect(screen.queryByText('No credentials yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Sample pest license')).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load credentials/)).not.toBeInTheDocument();
  });

  it('archive asks first and says a public credential leaves the customer\'s view; restore brings it back', async () => {
    let archived = false;
    const calls = stubApi({
      // Archived at 03:10 UTC on July 2, which is 11:10 PM Eastern on July 1.
      'GET /admin/credentials': () => answer(200, { credentials: [credential({ archivedAt: archived ? '2026-07-02T03:10:00Z' : null })] }),
      'DELETE /admin/credentials/cred-1': () => { archived = true; return answer(200, { success: true }); },
      'POST /admin/credentials/cred-1/restore': () => { archived = false; return answer(200, { success: true }); },
    });
    render(<CredentialsPage />);
    await openRow();
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/It is public: customers will no longer see it\. You can restore it later\./)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls.some((c) => c.key.startsWith('DELETE'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive credential' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archived 1' }));
    expect(screen.getByText('Jul 1, 2026')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(await screen.findByRole('button', { name: 'All 1' }));
    expect(await screen.findByRole('button', { name: 'Archive' })).toBeInTheDocument();
    expect(calls.map((c) => c.key).filter((key) => !key.startsWith('GET'))).toEqual([
      'DELETE /admin/credentials/cred-1', 'POST /admin/credentials/cred-1/restore',
    ]);
  });

  it('an edit shows the slug but cannot change it, and a sort order of 0 is saved as 0', async () => {
    const calls = stubApi({
      'GET /admin/credentials': answer(200, { credentials: [credential()] }),
      'PATCH /admin/credentials/cred-1': answer(200, credential({ sortOrder: 0 })),
    });
    render(<CredentialsPage />);
    await openRow();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/Slug/)).not.toBeInTheDocument();
    expect(within(dialog).getByText('sample_pest_license')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/Display name/), { target: { value: 'Renamed license' } });
    fireEvent.change(within(dialog).getByLabelText(/Website order/), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(true));
    const body = calls.find((c) => c.key.startsWith('PATCH')).body;
    expect(body).toMatchObject({ displayName: 'Renamed license', sortOrder: 0 });
    expect(body).not.toHaveProperty('slug');
  });

  it('the tabs and the search narrow the list, and a row opens to what customers see', async () => {
    stubApi({
      'GET /admin/credentials': answer(200, { credentials: [
        credential({ expirationDate: '2028-05-01', daysUntilExpiration: 500, displayFormatShort: 'License #TEST-100', issuingAuthority: 'Sample Agency' }),
        credential({ id: 'b', displayName: 'Sample insurance', credentialType: 'insurance', credentialNumber: 'POL-7', status: 'pending_renewal' }),
        credential({ id: 'c', displayName: 'Old permit', credentialNumber: 'OLD-1', archivedAt: '2026-07-02T03:10:00Z' }),
      ] }),
    });
    render(<CredentialsPage />);
    const tabs = within(await screen.findByRole('group', { name: 'Credentials view' }));
    expect(tabs.getAllByRole('button').map((b) => b.textContent)).toEqual(['All 2', 'Attention 1', 'Archived 1']);
    expect(screen.queryByText('Old permit')).not.toBeInTheDocument();

    await openRow();
    expect(screen.getByText('License #TEST-100')).toBeInTheDocument();
    const answerTo = (label) => screen.getByText(label).nextElementSibling;
    expect(answerTo('Shown to customers')).toHaveTextContent('Yes');
    // Public, but only an active credential is sent to our sites and reports.
    await openRow('Sample insurance');
    expect(answerTo('Shown to customers')).toHaveTextContent('No');

    fireEvent.click(tabs.getByRole('button', { name: 'Attention 1' }));
    expect(screen.queryByText('Sample pest license')).not.toBeInTheDocument();
    expect(screen.getByText('Pending renewal')).toBeInTheDocument();
    fireEvent.click(tabs.getByRole('button', { name: 'All 2' }));

    const search = screen.getByRole('searchbox', { name: 'Search credentials' });
    fireEvent.change(search, { target: { value: 'pol-7 insurance' } });
    expect(screen.getByText('Sample insurance')).toBeInTheDocument();
    expect(screen.queryByText('Sample pest license')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'nothing like this' } });
    expect(screen.getByText('Nothing found')).toBeInTheDocument();
  });
});
