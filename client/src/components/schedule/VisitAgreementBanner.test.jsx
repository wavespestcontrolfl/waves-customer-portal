// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import VisitAgreementBanner from './VisitAgreementBanner';

describe('VisitAgreementBanner', () => {
  afterEach(() => cleanup());
  test('renders nothing when agreement status is ok', () => {
    const { container } = render(
      <VisitAgreementBanner agreementInfo={{ status: 'ok', contracts: [] }} adminActions />,
    );
    expect(container.firstChild).toBeNull();
  });

  test('shows warning without resend button for technician view (adminActions=false)', () => {
    render(
      <VisitAgreementBanner
        agreementInfo={{
          status: 'unsigned',
          contracts: [{
            id: 'ctr-1',
            title: 'Bora-Care Wood Treatment Agreement',
            rawStatus: 'sent',
            recipientEmailHint: 'm***@comcast.net',
            canResend: true,
          }],
        }}
        adminActions={false}
        onResend={vi.fn()}
      />,
    );
    expect(screen.getByTestId('visit-agreement-banner')).toBeTruthy();
    expect(screen.getByText('Agreement awaiting signature')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /resend signing link/i })).toBeNull();
  });

  test('calls onResend when admin clicks Resend signing link', () => {
    const onResend = vi.fn();
    const contract = {
      id: 'ctr-1',
      title: 'Bora-Care Wood Treatment Agreement',
      rawStatus: 'sent',
      recipientEmailHint: 'm***@comcast.net',
      canResend: true,
    };
    render(
      <VisitAgreementBanner
        agreementInfo={{ status: 'unsigned', contracts: [contract] }}
        adminActions
        onResend={onResend}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /resend signing link/i }));
    expect(onResend).toHaveBeenCalledWith(contract);
  });

  test('emails one signing link only after approval for the same visit and recipient', async () => {
    const adminFetch = vi.fn().mockResolvedValue({});
    const banner = (id, email) => <VisitAgreementBanner serviceId={id} adminFetch={adminFetch} adminActions
      agreementInfo={{ status: 'unsigned', contracts: [{ id: 'ctr-1', title: 'Agreement', recipientEmailHint: email, canResend: true }] }} />;
    const view = render(banner('one', 'a***@example.test'));
    const ask = () => fireEvent.click(screen.getByRole('button', { name: 'Resend signing link' }));
    ask();
    expect(screen.getByText(/to a\*\*\*@example.test/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    ask();
    view.rerender(banner('one', 'b***@example.test'));
    expect(screen.queryByRole('dialog')).toBeNull();
    ask();
    view.rerender(banner('two', 'b***@example.test'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(adminFetch).not.toHaveBeenCalled();
    ask();
    const send = screen.getByRole('button', { name: 'Email link' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(1));
    expect(adminFetch).toHaveBeenCalledWith('/admin/dispatch/two/agreement-resend', {
      method: 'POST', body: JSON.stringify({ contractId: 'ctr-1' }),
    });
  });

  test('renders missing agreement warning without resend button', () => {
    render(
      <VisitAgreementBanner agreementInfo={{ status: 'missing', contracts: [] }} adminActions />,
    );
    expect(screen.getByText('No written agreement on file')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /resend signing link/i })).toBeNull();
  });
});
