// @vitest-environment jsdom

// Codex round (07-18, P2 on #2820): the server-side requireAdmin on
// POST /admin/invoices/:id/charge-card left the technician checkout UI
// rendering a tender that could only 403. The Card on File tender renders
// for admin-role users only; technician, corrupt, and missing profiles all
// fail closed to hidden.
//
// Owner 2026-11-04 (technician visibility audit D4 A): a technician takes
// cards only. Cash, Check and Invoice are office tenders; Card on File shows
// to a technician only when GET /admin/invoices/:id marks the invoice
// tech_card_on_file (GATE_TECH_CARD_ON_FILE, its own visit today). A missing
// or corrupt profile gets the technician's list.

import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import MobilePaymentSheet from './MobilePaymentSheet';
import { launchTapToPay } from '../../lib/tapToPay';
import { usePaidByTap } from '../../lib/tap-paid-visits';

const PaidByTap = () => <output>{`by tap: ${usePaidByTap('svc-1')}`}</output>;

vi.mock('../../lib/tapToPay', () => ({ launchTapToPay: vi.fn() }));

function stubLocalStorage(entries) {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key) => (key in entries ? entries[key] : null)),
  });
}

// The technician sheet reads the invoice once to learn whether to show Card on File.
function stubInvoiceRead(invoice) {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => invoice }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderSheet(props = {}) {
  render(
    <MobilePaymentSheet
      desktopVisible
      service={{ id: 'svc-1' }}
      invoiceId="inv-1"
      amount={125}
      {...props}
    />,
  );
}

describe('MobilePaymentSheet tenders by role', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders every tender for an admin-role user with an invoice token, with no invoice read', () => {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u1', role: 'admin' }),
    });
    const fetchMock = stubInvoiceRead({ id: 'inv-1' });
    renderSheet({ invoiceToken: 'tok-admin-1' });
    const rows = screen.getAllByRole('button').map((b) => b.textContent).filter(Boolean);
    expect(rows).toEqual(['Tap to Pay on iPhone', 'Send invoice', 'Check', 'Cash', 'Zelle', 'Card on file', 'Enter card']);
    cleanup();
    renderSheet({ invoiceToken: 'tok-admin-1', hideZelle: true });
    expect(screen.queryByText('Zelle')).not.toBeInTheDocument();
    expect(screen.queryByText('Cash or check: the office records it.')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a technician takes cards only: no Cash, Check, Invoice, or token-gated Manual Card Entry when no public token is present', async () => {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u2', role: 'technician' }),
    });
    const fetchMock = stubInvoiceRead({ id: 'inv-1', tech_card_on_file: false });
    renderSheet();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/admin\/invoices\/inv-1$/);
    expect(screen.getByText('Tap to Pay on iPhone')).toBeInTheDocument();
    for (const label of ['Cash', 'Check', 'Zelle', 'Send invoice', 'Card on file', 'Enter card']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
    expect(screen.getByText('Cash or check: the office records it.')).toBeInTheDocument();
  });

  it('a part payment that takes Zelle away still brings the smaller balance back to cash and check', async () => {
    stubLocalStorage({ waves_admin_token: 'test-token', waves_admin_user: JSON.stringify({ id: 'u1', role: 'admin' }) });
    stubInvoiceRead({ available: false, reason: 'unavailable', amountDue: 55 });
    renderSheet({ invoiceToken: 'tok-admin-1' });
    fireEvent.click(screen.getByText('Zelle'));
    await screen.findByText(/can’t be paid by Zelle/);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('$55.00')).toBeInTheDocument();
    expect(screen.queryByText('$125.00')).not.toBeInTheDocument();
  });

  it('a balance Zelle read again replaces the older one for every other way to pay', async () => {
    stubLocalStorage({ waves_admin_token: 'test-token', waves_admin_user: JSON.stringify({ id: 'u1', role: 'admin' }) });
    stubInvoiceRead({ available: true, recipient: '+19415550100', invoiceNumber: 'WPC-1', amountDue: 95 });
    renderSheet({ invoiceToken: 'tok-admin-1' });
    expect(screen.getByText('$125.00')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Zelle'));
    await screen.findByText('Copy number');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('$95.00')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Cash'));
    expect(screen.queryByText('$125.00')).not.toBeInTheDocument();
    expect(screen.getAllByText('$95.00')).toHaveLength(2); // the list behind, and the cash form
  });

  it('a technician who handles billing also gets Cash, Check and Zelle, never Send Invoice', () => {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u2', role: 'technician', canManageBilling: true }),
    });
    stubInvoiceRead({ id: 'inv-1', tech_card_on_file: false });
    renderSheet();
    expect(screen.getByText('Cash')).toBeInTheDocument();
    expect(screen.getByText('Check')).toBeInTheDocument();
    expect(screen.getByText('Zelle')).toBeInTheDocument();
    expect(screen.queryByText('Send invoice')).not.toBeInTheDocument();
    expect(screen.queryByText('Cash or check: the office records it.')).not.toBeInTheDocument();
  });

  it('a technician sees Card on File when the server marks the invoice chargeable for it', async () => {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u2', role: 'technician' }),
    });
    stubInvoiceRead({ id: 'inv-1', tech_card_on_file: true });
    renderSheet();
    expect(await screen.findByText('Card on file')).toBeInTheDocument();
    expect(screen.queryByText('Cash')).not.toBeInTheDocument();
  });

  it('fails closed to the technician list when the stored profile is missing or corrupt', async () => {
    stubLocalStorage({ waves_admin_token: 'test-token' });
    const first = stubInvoiceRead({ id: 'inv-1' });
    renderSheet();
    await waitFor(() => expect(first).toHaveBeenCalled());
    expect(screen.queryByText('Card on file')).not.toBeInTheDocument();
    expect(screen.queryByText('Cash')).not.toBeInTheDocument();
    expect(screen.queryByText('Enter card')).not.toBeInTheDocument();
    cleanup();

    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: 'not-json{',
    });
    const second = stubInvoiceRead({ id: 'inv-1' });
    renderSheet();
    await waitFor(() => expect(second).toHaveBeenCalled());
    expect(screen.queryByText('Cash')).not.toBeInTheDocument();
    expect(screen.queryByText('Card on file')).not.toBeInTheDocument();
    expect(screen.queryByText('Enter card')).not.toBeInTheDocument();
  });
});

describe('MobilePaymentSheet Invoice tender request contract (fourth round-1 P2 #4633)', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubAdmin() {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u1', role: 'admin' }),
    });
  }


  it.each([
    ['Cash', 'Cash payment'],
    ['Check', 'Check payment'],
    ['Enter card', 'Enter card'],
    ['Card on file', 'Charge card on file'],
  ])('shows a visible title for %s and returns to the same chooser with Back', (method, title) => {
    stubAdmin();
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    renderSheet({ invoiceToken: 'fixture-token', stackedOverSheet: true });
    const chooser = screen.getByRole('dialog', { name: 'Take payment' });
    fireEvent.click(screen.getByText(method));
    const form = screen.getByRole('dialog', { name: title });
    expect(screen.getByRole('heading', { name: title })).toBeVisible();
    expect(form).toHaveAttribute('data-ui-density', 'touch');
    expect(chooser).toHaveAttribute('inert');
    expect(chooser).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('dialog')).toBe(chooser);
    expect(screen.getByRole('heading', { name: 'Take payment' })).toBeVisible();
    expect(chooser).not.toHaveAttribute('inert');
  });

  it.each([['Cash'], ['Check']])(
    '%s keeps focus and a pending payment inside the form until acknowledgement',
    async (method) => {
      stubAdmin();
      let answer;
      vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { answer = resolve; })));
      const onPrepaidRecorded = vi.fn();
      renderSheet({ onPrepaidRecorded });
      fireEvent.click(screen.getByText(method));
      fireEvent.click(screen.getByText('Record payment'));
      const entry = screen.queryByRole('textbox', { name: 'Check number' });
      expect(Boolean(entry)).toBe(method === 'Check');
      if (entry) expect(entry).toBeDisabled();
      expect(screen.getByLabelText('Back')).toBeDisabled();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByLabelText('Back')).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'Tab' });
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement);

      answer({ ok: true, json: async () => ({ invoice: { id: 'inv-1' }, receipt: { manual: true } }) });
      await screen.findByText('Done');
      if (entry) expect(entry).toBeDisabled();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onPrepaidRecorded).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText('Back')).not.toBeInTheDocument();
    },
  );

  it('a fresh invoice send states firstDelivery: true — no internal legacy no-body request', async () => {
    stubAdmin();
    let capturedBody = null;
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      capturedBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true, sms: { ok: true }, email: { ok: true } }) };
    }));
    const onInvoiceSent = vi.fn();
    render(
      <MobilePaymentSheet
        desktopVisible
        service={{ id: 'svc-1' }}
        invoiceId="inv-1"
        amount={125}
        onInvoiceSent={onInvoiceSent}
      />,
    );
    fireEvent.click(screen.getByText('Send invoice'));
    await waitFor(() => expect(onInvoiceSent).toHaveBeenCalled());
    expect(capturedBody).toEqual({ firstDelivery: true, checkoutSendInvoice: true });
  });

  it('a no-op already_delivered outcome (ok:true) proceeds exactly like a normal send', async () => {
    stubAdmin();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ok: true, already_delivered: true, sms: { ok: false, code: 'already_delivered' }, email: { ok: false, code: 'already_delivered' } }),
    })));
    const onInvoiceSent = vi.fn();
    render(
      <MobilePaymentSheet
        desktopVisible
        service={{ id: 'svc-1' }}
        invoiceId="inv-1"
        amount={125}
        onInvoiceSent={onInvoiceSent}
      />,
    );
    fireEvent.click(screen.getByText('Send invoice'));
    await waitFor(() => expect(onInvoiceSent).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Failed to send invoice/)).not.toBeInTheDocument();
  });
});

// Inside the Waves Admin app, Tap to Pay answers on this page. A paid tap
// finishes like the other card tenders (the parents re-read the invoice);
// a failed or canceled tap leaves the sheet usable for another try.
describe('MobilePaymentSheet Tap to Pay inside the Waves Admin app', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function renderTapSheet() {
    stubLocalStorage({
      waves_admin_token: 'test-token',
      waves_admin_user: JSON.stringify({ id: 'u2', role: 'technician' }),
    });
    stubInvoiceRead({ id: 'inv-1', tech_card_on_file: false });
    const onChargeSuccess = vi.fn();
    const onClose = vi.fn();
    render(
      <MobilePaymentSheet
        desktopVisible
        service={{ id: 'svc-1' }}
        invoiceId="inv-1"
        amount={125}
        onChargeSuccess={onChargeSuccess}
        onClose={onClose}
      />,
    );
    return { onChargeSuccess, onClose };
  }

  // Runs before the paid tap below: that one marks the visit for the rest of the file.
  it('a canceled tap does not mark the visit; a paid one does, so its review code can show', async () => {
    launchTapToPay.mockResolvedValueOnce({ inApp: true, status: 'canceled' }).mockResolvedValueOnce({ inApp: true, status: 'succeeded', paymentIntentId: 'pi_1' });
    renderTapSheet();
    render(<PaidByTap />);
    fireEvent.click(screen.getByText('Tap to Pay on iPhone'));
    await waitFor(() => expect(screen.getByText('Tap to Pay on iPhone')).not.toBeDisabled());
    expect(screen.getByText('by tap: false')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Tap to Pay on iPhone'));
    expect(await screen.findByText('by tap: true')).toBeInTheDocument();
  });

  it('a paid tap reports the charge and closes the sheet', async () => {
    launchTapToPay.mockResolvedValue({ inApp: true, status: 'succeeded', paymentIntentId: 'pi_1', message: null });
    const { onChargeSuccess, onClose } = renderTapSheet();
    fireEvent.click(screen.getByText('Tap to Pay on iPhone'));
    await waitFor(() => expect(onChargeSuccess).toHaveBeenCalledWith({ paymentIntentId: 'pi_1' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(launchTapToPay).toHaveBeenCalledWith('inv-1');
  });

  it('a failed tap shows the reason and re-enables Tap to Pay', async () => {
    launchTapToPay.mockResolvedValue({
      inApp: true,
      status: 'failed',
      paymentIntentId: null,
      message: 'The invoice total changed. Close this and tap Tap to Pay again.',
    });
    const { onChargeSuccess, onClose } = renderTapSheet();
    fireEvent.click(screen.getByText('Tap to Pay on iPhone'));
    expect(await screen.findByText('The invoice total changed. Close this and tap Tap to Pay again.')).toBeInTheDocument();
    expect(screen.getByText('Tap to Pay on iPhone')).not.toBeDisabled();
    expect(onChargeSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a canceled tap re-enables Tap to Pay with no error', async () => {
    launchTapToPay.mockResolvedValue({ inApp: true, status: 'canceled', paymentIntentId: null, message: null });
    const { onChargeSuccess, onClose } = renderTapSheet();
    fireEvent.click(screen.getByText('Tap to Pay on iPhone'));
    await waitFor(() => expect(screen.getByText('Tap to Pay on iPhone')).not.toBeDisabled());
    expect(screen.queryByText(/did not go through/)).not.toBeInTheDocument();
    expect(onChargeSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
