// Shared Express Checkout (Apple Pay & Google Pay) options and confirm flows.
// Stripe Link is kept explicitly off (link: 'never') because Waves intents
// restrict payment_method_types to card/bank and native Link hides card
// brand/last4/funding details needed for surcharge compliance.

export const EXPRESS_WALLET_OPTIONS = {
  paymentMethodOrder: ['applePay', 'googlePay'],
  paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never' },
};

async function runInvoiceExpressPreflight({ syncingAmountRef, syncAmountForMethodRef, saveCardRef, setElementError, failWallet }) {
  for (let i = 0; i < 100 && syncingAmountRef.current; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  if (syncingAmountRef.current) {
    setElementError('Still updating your payment — please try again in a moment.');
    failWallet();
    return false;
  }
  const preflight = await syncAmountForMethodRef.current('card', !!saveCardRef.current, { skipFetchUpdates: true });
  if (!preflight?.ok || preflight.superseded) {
    failWallet();
    return false;
  }
  if (preflight.replaced) {
    setElementError('Your payment total was refreshed — please tap Apple Pay or Google Pay again.');
    failWallet();
    return false;
  }
  return true;
}

function handleInvoiceExpressOutcome({ error, paymentIntent }, { token, paymentIntentId, onSuccessRef, setElementError, reportPaymentError, paymentErrorPayload, failWallet }) {
  if (error) {
    setElementError(error.message);
    failWallet();
    reportPaymentError(token, paymentErrorPayload(error, {
      phase: 'express_confirm',
      methodCategory: 'express_checkout',
      paymentIntentId,
    }));
    return false;
  }
  if (paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing') {
    onSuccessRef.current?.(paymentIntent, 'express_checkout');
    return true;
  }
  setElementError(
    paymentIntent?.status === 'requires_action'
      ? 'Additional verification required. Please follow the prompts.'
      : 'Payment could not be completed. Please try again.',
  );
  failWallet();
  return false;
}

export async function runInvoiceExpressConfirm(event, ctx) {
  const failWallet = () => event?.paymentFailed?.({ reason: 'fail' });
  if (ctx.processingRef.current || !ctx.stripeRef.current || !ctx.elementsRef.current) {
    failWallet();
    return;
  }
  ctx.setProcessingSync(true);
  ctx.setElementError(null);
  ctx.setAwaitingConfirm(false);
  ctx.setQuoteData(null);

  try {
    const ok = await runInvoiceExpressPreflight({ ...ctx, failWallet });
    if (!ok) {
      ctx.setProcessingSync(false);
      return;
    }
    const outcome = await ctx.stripeRef.current.confirmPayment({
      elements: ctx.elementsRef.current,
      confirmParams: { return_url: ctx.redirectReturnUrl() },
      redirect: 'if_required',
    });
    if (!handleInvoiceExpressOutcome(outcome, { ...ctx, failWallet })) {
      ctx.setProcessingSync(false);
    }
  } catch (err) {
    ctx.setElementError(err.message || 'Payment failed');
    failWallet();
    ctx.reportPaymentError(ctx.token, ctx.paymentErrorPayload(err, {
      phase: 'express_confirm',
      methodCategory: 'express_checkout',
      paymentIntentId: ctx.paymentIntentId,
    }));
    ctx.setProcessingSync(false);
  }
}

export async function runDepositExpressConfirm({ event, apiBase, token, paymentIntentId, stripe, elements, onSuccessRef, setError, setSubmitting, resetLock, processingMsg }) {
  const failWallet = (msg) => {
    event?.paymentFailed?.({ reason: 'fail' });
    if (msg) setError(msg);
    resetLock();
    setSubmitting(false);
  };
  try {
    const pre = await fetch(`${apiBase}/public/estimates/${token}/deposit-reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentIntentId }),
    });
    const preData = await pre.json().catch(() => ({}));
    if (pre.status === 409 && preData.exemptReason) {
      onSuccessRef.current(null);
      return;
    }
    if (!pre.ok || preData.ok !== true) {
      failWallet(preData.error || 'A card verification is still pending on this deposit — finish it, or wait a moment and try again.');
      return;
    }
    const { error: payErr, paymentIntent: pi } = await stripe.confirmPayment({
      elements,
      confirmParams: { return_url: window.location.href },
      redirect: 'if_required',
    });
    if (payErr) {
      failWallet(payErr.message || 'Payment did not go through. Try another card.');
      return;
    }
    if (pi?.status === 'succeeded') {
      onSuccessRef.current(pi.id);
      return;
    }
    failWallet(pi?.status === 'processing' ? processingMsg : 'Payment is still pending. Try again in a moment.');
  } catch {
    failWallet('Payment did not go through. Try again.');
  }
}
