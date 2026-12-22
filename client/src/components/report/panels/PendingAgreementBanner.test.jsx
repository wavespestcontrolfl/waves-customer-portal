// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import PendingAgreementBanner from './PendingAgreementBanner';
import { staffViewTokens } from './reportPanelUtils';

describe('PendingAgreementBanner', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test('renders nothing in pdf or static modes', () => {
    const data = {
      pendingAgreements: [{ id: 'ctr-1', title: 'Bora-Care Wood Treatment Agreement', recipientEmailHint: 'm***@comcast.net' }],
    };
    const { container: pdfC } = render(<PendingAgreementBanner data={data} token="tok-1" mode="pdf" />);
    const { container: staticC } = render(<PendingAgreementBanner data={data} token="tok-1" mode="static" />);
    expect(pdfC.firstChild).toBeNull();
    expect(staticC.firstChild).toBeNull();
  });

  test('emails signing link via report endpoint and shows masked confirmation', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, sentTo: 'm***@comcast.net' }),
    });
    const data = {
      pendingAgreements: [{ id: 'ctr-1', title: 'Bora-Care Wood Treatment Agreement', recipientEmailHint: 'm***@comcast.net' }],
    };
    render(<PendingAgreementBanner data={data} token="tok-1" mode="live" />);
    expect(screen.getByTestId('pending-agreement-banner')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /email signing link/i }));
    await waitFor(() => {
      expect(screen.getByText(/Signing link emailed to m\*\*\*@comcast\.net/i)).toBeTruthy();
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/reports/tok-1/agreement-sign-link'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ contractId: 'ctr-1' }),
      }),
    );
  });

  test('a staff viewer is told about the button and cannot email the customer', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    staffViewTokens.add('tok-staff');
    render(<PendingAgreementBanner data={{ pendingAgreements: [{ id: 'ctr-1', title: 'Agreement' }] }} token="tok-staff" mode="live" />);
    expect(screen.getByText('Staff view: the customer gets the signing button here.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    staffViewTokens.delete('tok-staff');
  });
});
