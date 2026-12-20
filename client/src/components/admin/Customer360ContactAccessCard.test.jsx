// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Customer360ContactAccessCard from './Customer360ContactAccessCard';

function jsonResponse(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

const sampleContacts = () => ([
  {
    slot: 1,
    name: 'Taylor Spouse',
    phone: '+19415550199',
    email: 'taylor@example.com',
    role: null,
    phoneKey: '9415550199',
    accessLevel: 'view_only',
    eligibleForFullAccess: true,
    grantedBy: null,
    expired: false,
  },
  {
    slot: 2,
    name: 'Casey Tenant',
    phone: '+19415550122',
    email: '',
    role: 'tenant',
    phoneKey: '9415550122',
    accessLevel: 'view_only',
    eligibleForFullAccess: false,
    grantedBy: null,
    expired: false,
  },
]);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-admin-token');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Customer360ContactAccessCard', () => {
  it('renders nothing and makes zero network requests for technicians (isAdmin=false)', async () => {
    const fetchMock = vi.fn(() => jsonResponse({ enabled: true, contacts: sampleContacts() }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Customer360ContactAccessCard customerId="cust-1" isAdmin={false} refreshKey={0} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('contact-access-card')).not.toBeInTheDocument();
  });

  it('renders nothing when GATE_CONTACT_FULL_ACCESS is dark (enabled=false)', async () => {
    const fetchMock = vi.fn(() => jsonResponse({ enabled: false, contacts: sampleContacts() }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Customer360ContactAccessCard customerId="cust-1" isAdmin refreshKey={0} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('contact-access-card')).not.toBeInTheDocument();
  });

  it('lets an admin grant full access only after verification method + note and disables full access for ineligible tenant slots', async () => {
    let current = sampleContacts();
    const fetchMock = vi.fn((url, options) => {
      if (String(url).endsWith('/admin/customers/cust-1/contact-access') && (!options?.method || options.method === 'GET')) {
        return jsonResponse({ enabled: true, verificationMethods: ['call_back', 'primary_email_reply'], contacts: current });
      }
      if (String(url).endsWith('/admin/customers/cust-1/contact-access') && options?.method === 'PUT') {
        const body = JSON.parse(options.body);
        current = current.map((c) => (
          c.phone === body.phone
            ? { ...c, accessLevel: body.accessLevel, grantedBy: body.accessLevel === 'full_access' ? 'admin' : null }
            : c
        ));
        return jsonResponse({ success: true, accessLevel: body.accessLevel, contacts: current });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<Customer360ContactAccessCard customerId="cust-1" isAdmin refreshKey={0} />);
    const card = await screen.findByTestId('contact-access-card');
    expect(within(card).getByText('Taylor Spouse')).toBeInTheDocument();
    expect(within(card).getByText('Casey Tenant')).toBeInTheDocument();

    // Ineligible tenant slot disables Full access in the dialog.
    fireEvent.click(within(card).getByRole('button', { name: 'Manage app access for Casey Tenant' }));
    const tenantDialog = await screen.findByRole('dialog');
    expect(within(tenantDialog).getByRole('radio', { name: /Full access/i })).toBeDisabled();
    fireEvent.click(within(tenantDialog).getByRole('button', { name: 'Cancel' }));

    // Eligible spouse slot requires verification method + note before submitting PUT.
    fireEvent.click(within(card).getByRole('button', { name: 'Manage app access for Taylor Spouse' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Full access/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save access' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Select how you verified/i);

    fireEvent.click(within(dialog).getByRole('radio', { name: /Called back primary phone/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save access' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Enter a short verification note/i);

    fireEvent.change(within(dialog).getByLabelText(/Verification note/i), {
      target: { value: 'Called primary holder back; confirmed spouse full access' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save access' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/admin\/customers\/cust-1\/contact-access$/),
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          phone: '+19415550199',
          accessLevel: 'full_access',
          verificationMethod: 'call_back',
          note: 'Called primary holder back; confirmed spouse full access',
        }),
      }),
    ));
    expect(await within(card).findByText('Full access')).toBeInTheDocument();
    expect(within(card).getByText('Granted by office')).toBeInTheDocument();

    // Revoking to 'none' requires no verification method.
    fireEvent.click(within(card).getByRole('button', { name: 'Manage app access for Taylor Spouse' }));
    const revokeDialog = await screen.findByRole('dialog');
    fireEvent.click(within(revokeDialog).getByRole('radio', { name: /No app login/i }));
    expect(within(revokeDialog).queryByText('Primary holder verification')).not.toBeInTheDocument();
    fireEvent.click(within(revokeDialog).getByRole('button', { name: 'Save access' }));
    await waitFor(() => expect(within(card).getByText('No login')).toBeInTheDocument());
  });
});

it('offers Try again when app access does not load', async () => {
  const fetchMock = vi.fn(() => jsonResponse({ enabled: true, contacts: sampleContacts() }));
  fetchMock.mockImplementationOnce(() => jsonResponse({ error: 'Server busy' }, 503));
  vi.stubGlobal('fetch', fetchMock);
  render(<Customer360ContactAccessCard customerId="c1" isAdmin />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Server busy');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Taylor Spouse')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
