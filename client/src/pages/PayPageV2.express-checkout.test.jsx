// @vitest-environment jsdom
// Express Checkout (Apple Pay / Google Pay) guards on PayPageV2:
//  - Explicitly disables Link (link: 'never') and omits Link from copy.
//  - Preflights /update-amount before stripe.confirmPayment so a failed manual
//    credit card finalize can never leave a 2.9% surcharge on a wallet charge.
//  - Enforces single-flight locking and calls event.paymentFailed on abort/error.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PayPageV2 from './PayPageV2';

vi.mock('../glass/glass-engine', () => ({ useGlassSurface: vi.fn() }));
vi.mock('../components/brand', async (importOriginal) => ({
  ...(await importOriginal()),
  WavesShell: ({ children }) => <div>{children}</div>,
  CustomerColumn: ({ children, ...props }) => <div {...props}>{children}</div>,
  BrandCard: ({ children }) => <section>{children}</section>,
  BrandButton: ({ children, ...props }) => <button type="button" {...props}>{children}</button>,
  SerifHeading: ({ children }) => <h1>{children}</h1>,
  HelpPhoneLink: () => <span>call Waves</span>,
}));
vi.mock('../components/BrandFooter', () => ({ default: () => null }));
vi.mock('../components/DocumentActionBar', () => ({ default: () => null }));
vi.mock('../lib/stripeLoader', () => ({ getStripe: vi.fn() }));

function response(status, body = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

function invoicePayload() {
  return {
    invoice: {
      id: 'inv-1',
      invoiceNumber: 'WPC-2026-0999',
      title: 'General Pest Control',
      status: 'sent',
      version: 1,
      saveRequired: false,
      captureNeeded: false,
      lineItems: [],
      subtotal: 150,
      discountAmount: 0,
      discountLabel: null,
      taxRate: 0,
      taxAmount: 0,
      total: 150,
      amountDue: 150,
      creditApplied: 0,
      dueDate: '2026-12-20',
      paidAt: null,
      notes: null,
      annualPrepay: null,
      attachments: [],
    },
    service: { type: 'General Pest Control', date: '2026-12-10', productsApplied: [], photos: [] },
    customer: { firstName: 'Pat', lastName: 'Doe', email: 'pat@example.com', city: 'Parrish', state: 'FL', zip: '34219' },
    payer: null,
    processor: 'stripe',
    stripe: { available: true, publishableKey: 'pk_test_1' },
    payFaq: true,
  };
}

function setupResponse(id = 'pi_1') {
  return {
    clientSecret: `cs_${id}`,
    paymentIntentId: id,
    amount: 150,
    baseAmount: 150,
    publishableKey: 'pk_test_1',
    status: 'requires_payment_method',
    version: 1,
    cardSurchargeRate: 0.029,
  };
}

let elementCalls = [];
let expressHandlers = {};
let confirmPaymentMock;
let fetchUpdatesMock;

function buildFakeStripe() {
  elementCalls = [];
  expressHandlers = {};
  confirmPaymentMock = vi.fn(async () => ({ paymentIntent: { id: 'pi_1', status: 'succeeded', payment_method: 'pm_wallet_1' } }));
  fetchUpdatesMock = vi.fn(async () => ({}));
  const make = (type, opts) => {
    elementCalls.push({ type, opts });
    return {
      on: vi.fn((evt, cb) => {
        if (type === 'expressCheckout') expressHandlers[evt] = cb;
        if (evt === 'ready') setTimeout(() => cb({ availablePaymentMethods: { applePay: true, googlePay: true } }), 0);
      }),
      mount: vi.fn(),
      destroy: vi.fn(),
      unmount: vi.fn(),
    };
  };
  return {
    elements: vi.fn(() => ({ create: make, submit: vi.fn(async () => ({})), update: vi.fn(), fetchUpdates: fetchUpdatesMock })),
    createPaymentMethod: vi.fn(async () => ({ paymentMethod: { id: 'pm_1' } })),
    confirmPayment: confirmPaymentMock,
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/pay/deadbeefdeadbeefdeadbeef']}>
      <Routes>
        <Route path="/pay/:token" element={<PayPageV2 />} />
        <Route path="/receipt/:token" element={<div>receipt page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function mountWithHandlers(updateAmountImpl) {
  const { getStripe } = await import('../lib/stripeLoader');
  getStripe.mockResolvedValue(buildFakeStripe());
  const callOrder = [];
  const fetchMock = vi.fn(async (url, init) => {
    const u = String(url);
    if (!init || !init.method || init.method === 'GET') return response(200, invoicePayload());
    if (u.endsWith('/setup')) return response(200, setupResponse('pi_1'));
    if (u.endsWith('/update-amount')) {
      const body = JSON.parse(init.body || '{}');
      callOrder.push({ step: 'update-amount', body });
      return updateAmountImpl ? updateAmountImpl(body, callOrder) : response(200, { base: 150, surcharge: 0, total: 150 });
    }
    if (u.endsWith('/confirm')) {
      callOrder.push({ step: 'confirm' });
      return response(200, { success: true, payment: { id: 'pay-1', amount: 150, status: 'paid' } });
    }
    if (u.endsWith('/error')) return response(200, { success: true });
    return response(204, {});
  });
  vi.stubGlobal('fetch', fetchMock);
  renderPage();
  await screen.findByRole('group', { name: 'Payment method' }, { timeout: 4000 });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to review' })).not.toBeDisabled());
  // Clear mount-time saveCard sync so assertions inspect only the wallet confirm path.
  callOrder.length = 0;
  fetchUpdatesMock.mockClear();
  return { fetchMock, callOrder };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PayPageV2 — Express Checkout (Apple Pay & Google Pay)', () => {
  it('configures Express Checkout for Apple Pay & Google Pay with Link explicitly off and omits Link from copy', async () => {
    await mountWithHandlers();
    const expressCall = elementCalls.find((c) => c.type === 'expressCheckout');
    expect(expressCall).toBeTruthy();
    expect(expressCall.opts.paymentMethodOrder).toEqual(['applePay', 'googlePay']);
    expect(expressCall.opts.paymentMethods).toEqual({ applePay: 'auto', googlePay: 'auto', link: 'never' });

    expect(screen.getByTestId('card-surcharge-pre-disclosure').textContent).not.toMatch(/\bLink\b/);
    fireEvent.click(screen.getByText('Why is there a card fee, and how do I avoid it?'));
    expect(screen.getByText(/Apple Pay and Google Pay are currently charged/).textContent).not.toMatch(/\bLink\b/);
  });

  it('preflights /update-amount to reset any stale surcharge BEFORE calling stripe.confirmPayment', async () => {
    const { callOrder } = await mountWithHandlers();
    confirmPaymentMock.mockImplementation(async () => {
      callOrder.push({ step: 'stripe.confirmPayment' });
      return { paymentIntent: { id: 'pi_1', status: 'succeeded', payment_method: 'pm_wallet_1' } };
    });

    const paymentFailed = vi.fn();
    await act(async () => {
      await expressHandlers.confirm({ paymentFailed });
    });

    expect(paymentFailed).not.toHaveBeenCalled();
    expect(callOrder.map((c) => c.step)).toEqual(['update-amount', 'stripe.confirmPayment', 'confirm']);
    expect(callOrder[0].body).toMatchObject({ paymentIntentId: 'pi_1', methodCategory: 'card', saveCard: false });
    // Preflight skips fetchUpdates during active confirm so the native wallet sheet isn't disrupted.
    expect(fetchUpdatesMock).not.toHaveBeenCalled();
  });

  it('the amount in the heading follows a total the server lowers without a new PaymentIntent', async () => {
    let base = 150;
    await mountWithHandlers(() => response(200, { base, surcharge: 0, total: base, combined: null }));
    expect(screen.getByTestId('amount-to-pay')).toHaveTextContent('$150.00');
    confirmPaymentMock.mockResolvedValue({ error: { message: 'Your card was declined.' } });
    base = 110;
    await act(async () => {
      await expressHandlers.confirm({ paymentFailed: vi.fn() });
    });
    expect(screen.getByTestId('amount-to-pay')).toHaveTextContent('$110.00');
  });

  it('aborts stripe.confirmPayment and notifies paymentFailed when preflight /update-amount fails', async () => {
    let calls = 0;
    await mountWithHandlers(() => {
      calls += 1;
      if (calls === 1) return response(200, { base: 150, surcharge: 0, total: 150 });
      return response(400, { error: 'Could not reset payment total' });
    });

    const paymentFailed = vi.fn();
    await act(async () => {
      await expressHandlers.confirm({ paymentFailed });
    });

    expect(confirmPaymentMock).not.toHaveBeenCalled();
    expect(paymentFailed).toHaveBeenCalledWith({ reason: 'fail' });
  });

  it('aborts stripe.confirmPayment and notifies paymentFailed when preflight replaces the PaymentIntent', async () => {
    await mountWithHandlers(() => response(200, {
      replaced: true,
      clientSecret: 'cs_pi_2',
      paymentIntentId: 'pi_2',
      base: 150,
      surcharge: 0,
      total: 150,
    }));

    const paymentFailed = vi.fn();
    await act(async () => {
      await expressHandlers.confirm({ paymentFailed });
    });

    expect(confirmPaymentMock).not.toHaveBeenCalled();
    expect(paymentFailed).toHaveBeenCalledWith({ reason: 'fail' });
  });

  it('enforces single-flight locking on concurrent Express Checkout confirms and releases lock on error', async () => {
    let resolveConfirm;
    await mountWithHandlers();
    confirmPaymentMock.mockImplementationOnce(() => new Promise((resolve) => { resolveConfirm = resolve; }));

    const firstFailed = vi.fn();
    const secondFailed = vi.fn();
    let firstPromise;
    await act(async () => {
      firstPromise = expressHandlers.confirm({ paymentFailed: firstFailed });
      // Wait a microtask so preflight starts and processingRef is locked.
      await Promise.resolve();
      await expressHandlers.confirm({ paymentFailed: secondFailed });
    });

    expect(secondFailed).toHaveBeenCalledWith({ reason: 'fail' });

    await act(async () => {
      resolveConfirm({ error: { message: 'Wallet canceled' } });
      await firstPromise;
    });

    expect(confirmPaymentMock).toHaveBeenCalledTimes(1);
    expect(firstFailed).toHaveBeenCalledWith({ reason: 'fail' });
    expect(screen.getByText('Wallet canceled')).toBeInTheDocument();

    // Lock was released so a retry can proceed.
    const retryFailed = vi.fn();
    await act(async () => {
      await expressHandlers.confirm({ paymentFailed: retryFailed });
    });
    expect(confirmPaymentMock).toHaveBeenCalledTimes(2);
    expect(retryFailed).not.toHaveBeenCalled();
  });
});
