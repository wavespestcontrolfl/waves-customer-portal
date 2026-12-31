// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import QRCode from 'qrcode';
import MobileZelleSheet from './MobileZelleSheet';

const OFFER = { available: true, recipient: '+19415550100', invoiceNumber: 'WPC-2026-1042', amountDue: 95 };
const answer = (body, ok = true) => ({ ok, json: async () => body });

describe('Zelle at the visit', () => {
  let writeText;
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => 'test-token') });
    writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    vi.spyOn(QRCode, 'toDataURL').mockResolvedValue('data:image/png;base64,AA==');
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const show = (props) => render(<MobileZelleSheet desktopVisible invoiceId="inv-1" invoiceToken="tok-1" onClose={vi.fn()} {...props} />);

  it("shows the server's amount, number and memo, and its code names our number", async () => {
    const fetchMock = vi.fn(async () => answer(OFFER));
    vi.stubGlobal('fetch', fetchMock);
    show();
    expect(await screen.findByText('$95.00')).toBeInTheDocument();
    expect(screen.getByText('(941) 555-0100')).toBeInTheDocument();
    expect(screen.getByText('Memo: invoice WPC-2026-1042')).toBeInTheDocument();
    const link = new URL(QRCode.toDataURL.mock.calls[0][0]);
    expect(link.origin + link.pathname).toBe('https://enroll.zellepay.com/qr-codes');
    expect(JSON.parse(atob(link.searchParams.get('data')))).toEqual({ name: 'WAVES PEST CONTROL', action: 'payment', token: '9415550100' });
    // It reads and never records a payment.
    expect(fetchMock.mock.calls).toEqual([[expect.stringMatching(/\/admin\/invoices\/inv-1\/zelle$/), expect.not.objectContaining({ method: expect.anything() })]]);
  });

  it('copies the number, and the pay page link when this person may hand it out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(OFFER)));
    show();
    fireEvent.click(await screen.findByText('Copy number'));
    fireEvent.click(screen.getByText('Copy payment link'));
    expect(await screen.findByText('Copied payment link')).toBeInTheDocument();
    // The link replaced the number on the clipboard, so only the link says so.
    expect(screen.getByText('Copy number')).toBeInTheDocument();
    expect(writeText.mock.calls).toEqual([['(941) 555-0100'], [`${window.location.origin}/pay/tok-1`]]);
    cleanup();
    show({ invoiceToken: null });
    await screen.findByText('Copy number');
    expect(screen.queryByText('Copy payment link')).not.toBeInTheDocument();
  });

  it('shows no code when the invoice cannot take Zelle, and offers Retry when the read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ available: false })));
    show();
    expect(await screen.findByText(/can’t be paid by Zelle/)).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    cleanup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer({}, false)).mockResolvedValueOnce(answer(OFFER)));
    show();
    fireEvent.click(await screen.findByText('Retry'));
    expect(await screen.findByText('$95.00')).toBeInTheDocument();
  });

  it('says why Zelle is held back', async () => {
    for (const [reason, words] of [['auto_pay', /could charge them twice/], ['card_held', /may already have been charged/], ['not_sent', /once this invoice has been sent/]]) {
      vi.stubGlobal('fetch', vi.fn(async () => answer({ available: false, reason })));
      show();
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(screen.queryByRole('img')).not.toBeInTheDocument();
      cleanup();
    }
  });

  it('shows and copies an email exactly as it is, even one with ten digits in it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ ...OFFER, recipient: 'billing9415550100@example.com' })));
    show();
    expect(await screen.findByText('billing9415550100@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Copy email'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('billing9415550100@example.com'));
  });

  it('asks again every 45 seconds and when the app comes back, and takes an old code down', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const fetchMock = vi.fn(async () => answer(OFFER));
      vi.stubGlobal('fetch', fetchMock);
      show();
      expect(await screen.findByText('$95.00')).toBeInTheDocument();
      let late;
      fetchMock.mockReturnValue(new Promise((resolve) => { late = resolve; }));
      act(() => { vi.advanceTimersByTime(45_000); });
      expect(screen.getByText('Loading…')).toBeInTheDocument(); // down while the answer is on its way
      expect(screen.queryByText('$95.00')).not.toBeInTheDocument();
      late(answer({ available: false, reason: 'unavailable' }));
      expect(await screen.findByText(/can’t be paid by Zelle/)).toBeInTheDocument();
      expect(screen.queryByText('$95.00')).not.toBeInTheDocument();
      fetchMock.mockResolvedValue(answer(OFFER));
      fireEvent(document, new Event('visibilitychange'));
      expect(await screen.findByText('$95.00')).toBeInTheDocument();
      fetchMock.mockReturnValue(new Promise(() => {}));
      fireEvent(document, new Event('visibilitychange'));
      expect(await screen.findByText('Loading…')).toBeInTheDocument();
      expect(screen.queryByText('$95.00')).not.toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });
});
