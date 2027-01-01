// @vitest-environment jsdom
// Guard tests for WalletCardSaveButton (GATE_WALLET_CARD_SAVE, owner 2026-12-14 ALL REC):
//  - Gate off (enabled=false) or door-side handoff (hideWallets=true): renders nothing, mounts nothing.
//  - Bank-first: hidden while visible=false (Bank tab); shown when visible=true (Card tab).
//  - Consent gate: click rejects & confirm refuses stripe.confirmSetup when agreed=false.
//  - Configures link: 'never'; omits Apple Pay monthly recurringPaymentRequest unless recurringBilling='monthly'.
//  - Aborts BEFORE stripe.confirmSetup if async onBeforeConfirm returns false (e.g. estimate terms fail).
//  - Single-flight locking + onConfirmingChange locks parent form while Stripe confirms and onSaved runs.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WalletCardSaveButton, { buildWalletSaveExpressOptions } from './WalletCardSaveButton';

function makeFakeStripeElements() {
  const handlers = {};
  const createOpts = [];
  const destroy = vi.fn();
  const mount = vi.fn();
  const elements = {
    create: vi.fn((type, opts) => {
      createOpts.push({ type, opts });
      return {
        on: vi.fn((evt, cb) => { handlers[evt] = cb; }),
        mount,
        destroy,
      };
    }),
  };
  const stripe = {
    confirmSetup: vi.fn(async () => ({ setupIntent: { id: 'seti_wallet_1', status: 'succeeded', payment_method: 'pm_wallet_1' } })),
  };
  return { stripe, elements, handlers, createOpts, mount, destroy };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('WalletCardSaveButton', () => {
  it('renders nothing and creates no Stripe element when gate is off or hideWallets is true', () => {
    const { stripe, elements } = makeFakeStripeElements();
    const { container: offContainer } = render(
      <WalletCardSaveButton enabled={false} visible agreed stripe={stripe} elements={elements} />,
    );
    expect(offContainer.innerHTML).toBe('');
    expect(elements.create).not.toHaveBeenCalled();

    const { container: handoffContainer } = render(
      <WalletCardSaveButton enabled visible hideWallets agreed stripe={stripe} elements={elements} />,
    );
    expect(handoffContainer.innerHTML).toBe('');
    expect(elements.create).not.toHaveBeenCalled();
  });

  it('disables Stripe Link and omits Apple Pay recurringPaymentRequest on SetupIntents', () => {
    expect(buildWalletSaveExpressOptions(true).buttonType).toEqual({ applePay: 'book', googlePay: 'book' });
    const opts = buildWalletSaveExpressOptions();
    expect(opts.paymentMethodOrder).toEqual(['applePay', 'googlePay']);
    expect(opts.paymentMethods).toEqual({ applePay: 'auto', googlePay: 'auto', link: 'never' });
    expect(opts.applePay).toBeUndefined();
  });

  it('hides wallet button under Bank tab and shows consent hint until agreed is ticked on Card tab', async () => {
    const { stripe, elements, handlers } = makeFakeStripeElements();
    const { rerender } = render(
      <WalletCardSaveButton enabled visible={false} agreed={false} stripe={stripe} elements={elements} />,
    );
    await act(async () => {
      handlers.ready?.({ availablePaymentMethods: { applePay: false, googlePay: true } });
    });

    expect(screen.getByTestId('wallet-card-save-mount')).toHaveStyle({ display: 'none' });
    expect(screen.queryByTestId('wallet-card-save-consent-hint')).toBeNull();

    rerender(<WalletCardSaveButton enabled visible agreed={false} stripe={stripe} elements={elements} />);
    expect(screen.getByTestId('wallet-card-save-consent-hint')).toBeInTheDocument();
    expect(screen.getByTestId('wallet-card-save-mount')).toHaveStyle({ display: 'none' });

    rerender(<WalletCardSaveButton enabled visible agreed stripe={stripe} elements={elements} />);
    expect(screen.queryByTestId('wallet-card-save-consent-hint')).toBeNull();
    expect(screen.getByTestId('wallet-card-save-mount')).toHaveStyle({ display: 'block' });

    rerender(<WalletCardSaveButton enabled books visible agreed stripe={stripe} elements={elements} />);
    await act(async () => { handlers.ready?.({ availablePaymentMethods: { applePay: true } }); });
    expect(screen.getByText(/credit card surcharge of up to/)).toBeInTheDocument();
  });

  it('fails closed when agreed is omitted, false, or visible is false (Bank tab) and refuses stripe.confirmSetup', async () => {
    const { stripe, elements, handlers } = makeFakeStripeElements();
    const onError = vi.fn();
    const { rerender } = render(
      <WalletCardSaveButton enabled visible stripe={stripe} elements={elements} onError={onError} />,
    );

    const resolve = vi.fn();
    const reject = vi.fn();
    handlers.click({ resolve, reject });
    expect(reject).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();

    const paymentFailed = vi.fn();
    await act(async () => {
      await handlers.confirm({ paymentFailed });
    });
    expect(paymentFailed).toHaveBeenCalledWith({ reason: 'fail' });
    expect(stripe.confirmSetup).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();

    // Even with agreed=true, Bank tab (visible=false) must reject both click and confirm.
    rerender(<WalletCardSaveButton enabled visible={false} agreed stripe={stripe} elements={elements} onError={onError} />);
    const bankReject = vi.fn();
    const bankFail = vi.fn();
    handlers.click({ resolve, reject: bankReject });
    await act(async () => { await handlers.confirm({ paymentFailed: bankFail }); });
    expect(bankReject).toHaveBeenCalledTimes(1);
    expect(bankFail).toHaveBeenCalledWith({ reason: 'fail' });
    expect(stripe.confirmSetup).not.toHaveBeenCalled();
  });

  it('aborts before stripe.confirmSetup when async onBeforeConfirm returns false', async () => {
    const { stripe, elements, handlers } = makeFakeStripeElements();
    const onBeforeConfirm = vi.fn(async () => false);
    const onSaved = vi.fn();
    const onConfirmingChange = vi.fn();
    render(
      <WalletCardSaveButton
        enabled
        visible
        agreed
        stripe={stripe}
        elements={elements}
        onBeforeConfirm={onBeforeConfirm}
        onSaved={onSaved}
        onConfirmingChange={onConfirmingChange}
      />,
    );

    const paymentFailed = vi.fn();
    await act(async () => {
      await handlers.confirm({ paymentFailed });
    });
    expect(onBeforeConfirm).toHaveBeenCalledTimes(1);
    expect(stripe.confirmSetup).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(paymentFailed).toHaveBeenCalledWith({ reason: 'fail' });
    expect(onConfirmingChange).toHaveBeenNthCalledWith(1, true);
    expect(onConfirmingChange).toHaveBeenNthCalledWith(2, false);
  });

  it('confirms SetupIntent cleanly once consented, shares confirming lock, and enforces single-flight', async () => {
    const { stripe, elements, handlers } = makeFakeStripeElements();
    let resolveConfirm;
    stripe.confirmSetup.mockImplementationOnce(() => new Promise((r) => { resolveConfirm = r; }));
    const onBeforeConfirm = vi.fn(async () => true);
    const onSaved = vi.fn();
    const onConfirmingChange = vi.fn();

    render(
      <WalletCardSaveButton
        enabled
        visible
        agreed
        stripe={stripe}
        elements={elements}
        onBeforeConfirm={onBeforeConfirm}
        onSaved={onSaved}
        onConfirmingChange={onConfirmingChange}
      />,
    );

    const resolve = vi.fn();
    const reject = vi.fn();
    handlers.click({ resolve, reject });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(reject).not.toHaveBeenCalled();

    const firstFail = vi.fn();
    const secondFail = vi.fn();
    let firstPromise;
    await act(async () => {
      firstPromise = handlers.confirm({ paymentFailed: firstFail });
      await handlers.confirm({ paymentFailed: secondFail });
    });
    expect(secondFail).toHaveBeenCalledWith({ reason: 'fail' });
    expect(onConfirmingChange).toHaveBeenCalledWith(true);

    await act(async () => {
      resolveConfirm({ setupIntent: { id: 'seti_wallet_1', status: 'succeeded', payment_method: 'pm_wallet_1' } });
      await firstPromise;
    });

    expect(onBeforeConfirm).toHaveBeenCalledTimes(1);
    expect(stripe.confirmSetup).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith({ id: 'seti_wallet_1', status: 'succeeded', payment_method: 'pm_wallet_1' });
    expect(firstFail).not.toHaveBeenCalled();
    expect(onConfirmingChange).toHaveBeenLastCalledWith(false);
  });
});
