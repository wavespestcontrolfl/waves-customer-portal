// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OnSiteContactRow, { OnSiteContactSection } from './OnSiteContactRow';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('OnSiteContactRow', () => {
  it('renders admin Call and Text buttons and routes Call with onSiteVisitId only', async () => {
    const onMessage = vi.fn();
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, callSid: 'CA123' }),
    });
    const contact = {
      name: 'Chris Carter',
      phone: '+19415558391',
      formattedPhone: '(941) 555-8391',
      role: 'listing_agent',
      roleLabel: 'Listing agent',
      smsOptedOut: false,
    };

    render(<OnSiteContactRow contact={contact} visitId="visit-1" onMessage={onMessage} />);
    expect(screen.getByText('On-site contact')).toBeInTheDocument();
    expect(screen.getByText('Listing agent')).toBeInTheDocument();
    expect(screen.getByText('Chris Carter')).toBeInTheDocument();
    expect(screen.getByText('(941) 555-8391')).toBeInTheDocument();
    expect(screen.queryByText(/Opted out of texts/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(onMessage).toHaveBeenCalledWith(contact);

    fireEvent.click(screen.getByRole('button', { name: /Call Chris Carter/i }));
    const question = () => within(screen.getByRole('dialog', { name: 'Confirmation' }));
    await act(async () => { fireEvent.click(question().getByRole('button', { name: 'Cancel' })); });
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Call Chris Carter/i }));
    await act(async () => { fireEvent.click(question().getByRole('button', { name: 'Call' })); });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ to: '+19415558391', onSiteVisitId: 'visit-1' });
    expect(body.customerIdHint).toBeUndefined();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('shows single opt-out warning and disables Text while keeping Call enabled when smsOptedOut is true', () => {
    const onMessage = vi.fn();
    render(
      <OnSiteContactRow
        contact={{
          name: 'Chris Carter',
          phone: '+19415558391',
          formattedPhone: '(941) 555-8391',
          roleLabel: 'Tenant',
          smsOptedOut: true,
        }}
        visitId="visit-2"
        onMessage={onMessage}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Opted out of texts — call only');
    expect(screen.getByRole('button', { name: 'Text' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Call Chris Carter/i })).toBeEnabled();
  });

  it("a technician's Call and Text go through their Waves line, and never name a number to the server", async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
    const contact = { name: 'Riley Example', roleLabel: 'Tenant', phone: '+19415550100', formattedPhone: '(941) 555-0100' };
    const posts = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') posts.push([String(url).replace(/^.*\/api/, ''), JSON.parse(init.body)]);
      const body = String(url).endsWith('/tech/line') ? { line: { formatted: '(941) 555-0199' }, canCall: true }
        : String(url).includes('/visit-notes') ? { lines: [], contact: null, offers: [], onSiteContact: contact } : { success: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    // The schedule's own copy of the contact holds no number for a technician.
    render(<OnSiteContactSection service={{ id: 'visit-1', onSiteContact: { name: 'Riley Example', roleLabel: 'Tenant' } }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Call' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(dialog).toHaveTextContent('Call Riley Example from (941) 555-0199?');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Call' })); });
    expect(posts).toEqual([['/tech/line/call', { scheduledServiceId: 'visit-1', target: 'onsite' }]]);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'On my way' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    expect(posts[1]).toEqual(['/tech/line/sms', { scheduledServiceId: 'visit-1', target: 'onsite', body: 'On my way' }]);
  });

  it("a technician who lost their line never calls from their own cell", async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ line: null }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const before = window.location.href;
    render(<OnSiteContactRow contact={{ name: 'Riley Example', phone: '+19415550100' }} visitId="visit-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    expect(await screen.findByText(/You have no Waves number right now/)).toBeInTheDocument();
    expect(window.location.href).toBe(before);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'OK' })); });
  });

  it('renders tech-stripped contact with name and role only and zero phone digits or call/text buttons', () => {
    render(
      <OnSiteContactRow
        contact={{ name: 'Chris Carter', roleLabel: 'Listing agent', phone: null, formattedPhone: null }}
        visitId="visit-3"
      />,
    );
    expect(screen.getByText('Chris Carter')).toBeInTheDocument();
    expect(screen.getByText('Listing agent')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Call' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Text' })).not.toBeInTheDocument();
    expect(screen.getByTestId('onsite-contact-row').textContent).not.toMatch(/\d{3}/);
  });
});
