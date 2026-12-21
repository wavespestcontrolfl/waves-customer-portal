// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OnSiteContactRow from './OnSiteContactRow';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
