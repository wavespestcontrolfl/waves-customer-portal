'use strict';

// Plain-English decline reason for internal admin payment_failed alerts only.
// Customer-facing copy stays in services/stripe.js friendlyStripeError (owner ruling 2026-12-06).
const ADMIN_STRIPE_REASON_MAP = Object.freeze({
  insufficient_funds: 'Card declined for insufficient funds.',
  expired_card: 'Card is expired.',
  do_not_honor: 'Bank declined the card (do not honor). Ask customer to call their bank or use another card.',
  generic_decline: 'Bank gave a generic decline. Ask customer to check with their bank or use another card.',
  lost_card: 'Card reported lost. Ask customer for a new card.',
  stolen_card: 'Card reported stolen. Ask customer for a new card.',
  fraudulent: 'Bank flagged the charge as suspected fraud.',
  transaction_not_allowed: 'Card does not allow this type of charge.',
  card_not_supported: 'Card type is not supported for this charge.',
  revocation_of_authorization: 'Bank blocked recurring charges on this card (authorization revoked).',
  stop_payment_order: 'Customer placed a stop-payment order on this card.',
  restricted_card: 'Card is restricted by the issuer.',
  pickup_card: 'Bank refused the card (pickup card). Ask customer for a new card.',
  invalid_account: 'Card or bank account is closed or invalid.',
  account_closed: 'Bank account is closed.',
  no_account: 'Bank account could not be found.',
  debit_not_authorized: 'Bank rejected ACH debit as unauthorized.',
  withdrawal_count_limit_exceeded: 'Card exceeded its daily or credit limit.',
  try_again_later: 'Bank temporarily declined the charge; retry later or try another card.',
  incorrect_cvc: 'Incorrect card security code (CVC).',
  incorrect_number: 'Invalid card number.',
  incorrect_zip: 'Card billing ZIP code failed verification.',
  invalid_expiry_month: 'Card expiration month is invalid.',
  invalid_expiry_year: 'Card expiration year is invalid.',
  processing_error: 'Card network processing error; retry the charge.',
  authentication_required: 'Bank requires 3D Secure authentication from the customer.',
  payment_intent_authentication_failure: 'Card authentication (3D Secure) failed.',
  card_declined: 'Card was declined by the issuer.',
});

function adminStripeFailureReason(err) {
  const declineCode = String(err?.decline_code || err?.raw?.decline_code || '').trim().toLowerCase();
  const code = String(err?.code || err?.raw?.code || '').trim().toLowerCase();
  if (declineCode) {
    if (Object.hasOwn(ADMIN_STRIPE_REASON_MAP, declineCode)) return ADMIN_STRIPE_REASON_MAP[declineCode];
    return `Card declined (${declineCode.replace(/_/g, ' ')}).`;
  }
  if (code) {
    if (Object.hasOwn(ADMIN_STRIPE_REASON_MAP, code)) return ADMIN_STRIPE_REASON_MAP[code];
    return `Payment declined (${code.replace(/_/g, ' ')}).`;
  }
  return 'Payment could not be completed.';
}

module.exports = { adminStripeFailureReason, ADMIN_STRIPE_REASON_MAP };
