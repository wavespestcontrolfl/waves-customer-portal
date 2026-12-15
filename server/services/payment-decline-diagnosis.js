'use strict';

/**
 * Three-Class Stripe Payment Decline Diagnosis & Deterministic Reply Builder.
 *
 * Implements the 2026-12-15 owner-approved rules (Fable 5.2 reviewed):
 *   - Class A (safe exact cause): expired_card, incorrect_cvc, incorrect_number,
 *     incorrect_zip, authentication_required, and digital wallet token
 *     (apple_pay / google_pay) + closed/invalid account. Shows physical
 *     card_last4 only (NEVER wallet dynamic_last4) and states facts without
 *     guessing ("saved through Apple Pay in August 2026; wallet cards stop
 *     working when a phone or card is replaced").
 *   - Class B (generic fallback): do_not_honor, generic_decline, limits, and
 *     EVERY unknown or unmapped decline code -> "Your bank declined it. Banks
 *     do not tell us why."
 *   - Class C (NEVER reveal — Stripe merchant rule): fraudulent, lost_card,
 *     stolen_card, pickup_card, merchant_blacklist, restricted_card,
 *     security_violation, fraud_block, radar_block, revocation_of_authorization,
 *     stop_payment_order, revocation_of_all_authorizations -> byte-identical to
 *     Class B + `raiseAdminAlert: true`.
 *   - `insufficient_funds` (owner pick `funds staff only`): stated ONLY in a
 *     staff-approved reply (`channel === 'staff_reply'`) to a verified Bill-To
 *     payer who asked why; automated notices and unverified/unasked contexts
 *     return byte-identical Class B.
 *   - Identity isolation: only verified Bill-To payer (`contactRole === 'payer'`
 *     AND `payerVerified === true`) gets billing details (amount, date, card
 *     last4, wallet diagnosis); email additionally requires
 *     `spfDkimPass && senderMatchesPayer` or falls back to generic portal-only
 *     copy with no amount, date, or card details.
 */

const GENERIC_DECLINE_COPY = 'Your bank declined it. Banks do not tell us why.';

const CLASS_C_CODES = Object.freeze(new Set([
  'fraudulent',
  'lost_card',
  'stolen_card',
  'pickup_card',
  'merchant_blacklist',
  'restricted_card',
  'security_violation',
  'fraud_block',
  'radar_block',
  'revocation_of_authorization',
  'stop_payment_order',
  'revocation_of_all_authorizations',
]));

const WALLET_CLOSED_DECLINE_CODES = Object.freeze(new Set([
  'closed_account',
  'account_closed',
  'invalid_account',
]));

const WALLET_CLOSED_NETWORK_CODES = Object.freeze(new Set(['46', '14', '78']));

const WALLET_LABELS = Object.freeze({
  apple_pay: 'Apple Pay',
  google_pay: 'Google Pay',
});
const STAFF_REPLY_CHANNELS = Object.freeze(new Set(['staff_reply', 'email_staff_reply']));

const SIMPLE_CLASS_A_COPY = Object.freeze({
  incorrect_cvc: "The security code on the card didn't match. Re-entering it on your pay link should go through.",
  incorrect_number: "The card number didn't match. Re-entering it on your pay link should go through.",
  incorrect_zip: "The billing ZIP code didn't match what your bank has on file. Re-entering your card with the matching ZIP should go through.",
  authentication_required: 'Your bank asked for extra card verification before approving it. Completing it through your pay link will let it go through.',
});

function normCode(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function cleanCardLast4(value) {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D/g, '');
  return digits.length === 4 ? digits : null;
}

function formatMonthYearET(iso) {
  if (!iso) return null;
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'America/New_York',
  }).format(d);
}

function unwrapDecline(input) {
  if (!input || typeof input !== 'object') return {};
  if (input.stripe_decline && typeof input.stripe_decline === 'object') return input.stripe_decline;
  return input;
}

function walletClosedCopy(decline) {
  const walletLabel = WALLET_LABELS[normCode(decline.wallet_type)];
  if (!walletLabel) return null;
  const code = normCode(decline.decline_code);
  const netCode = normCode(decline.network_decline_code);
  if (!WALLET_CLOSED_DECLINE_CODES.has(code) && !WALLET_CLOSED_NETWORK_CODES.has(netCode)) return null;
  const last4 = cleanCardLast4(decline.card_last4);
  const savedMonth = formatMonthYearET(decline.pm_created_at);
  const cardRef = last4 ? `The card ending in ${last4}` : 'The card on file';
  const when = savedMonth ? ` in ${savedMonth}` : '';
  return `${cardRef} was saved through ${walletLabel}${when}; wallet cards stop working when a phone or card is replaced. Re-entering your card on your pay link fixes it.`;
}

function expiredCardCopy(decline) {
  const last4 = cleanCardLast4(decline.card_last4);
  const cardRef = last4 ? `The card ending in ${last4}` : 'The card on file';
  return `${cardRef} is expired. Updating it on your pay link will take care of it.`;
}

function classifyClassA(decline, declineCode, topCode, reasonCode) {
  const walletCopy = walletClosedCopy(decline);
  if (walletCopy) {
    return { declineClass: 'A', customerCopy: walletCopy, raiseAdminAlert: false, reasonCode: reasonCode || 'wallet_closed' };
  }
  if (declineCode === 'expired_card' || topCode === 'expired_card') {
    return { declineClass: 'A', customerCopy: expiredCardCopy(decline), raiseAdminAlert: false, reasonCode: 'expired_card' };
  }
  const simpleA = SIMPLE_CLASS_A_COPY[declineCode] || SIMPLE_CLASS_A_COPY[topCode];
  if (simpleA) {
    return { declineClass: 'A', customerCopy: simpleA, raiseAdminAlert: false, reasonCode };
  }
  return null;
}

function classifyStripeDecline(rawDecline, {
  channel = 'auto_notice',
  payerVerified = false,
  customerAskedWhy = false,
} = {}) {
  const decline = unwrapDecline(rawDecline);
  const declineCode = normCode(decline.decline_code);
  const topCode = normCode(decline.code);
  const reasonCode = declineCode || topCode || null;

  // Class C checked FIRST — Stripe merchant rule: NEVER reveal, byte-identical to Class B.
  if (CLASS_C_CODES.has(declineCode) || CLASS_C_CODES.has(topCode)) {
    return { declineClass: 'C', customerCopy: GENERIC_DECLINE_COPY, raiseAdminAlert: true, reasonCode };
  }

  // Owner Pick 1 (`funds staff only`): reveal ONLY in staff replies when verified payer asked why.
  if (declineCode === 'insufficient_funds') {
    const allowFunds = STAFF_REPLY_CHANNELS.has(channel) && payerVerified === true && customerAskedWhy === true;
    return {
      declineClass: allowFunds ? 'insufficient_funds' : 'B',
      customerCopy: allowFunds ? 'The bank returned insufficient funds for this charge.' : GENERIC_DECLINE_COPY,
      raiseAdminAlert: false,
      reasonCode: 'insufficient_funds',
    };
  }

  return classifyClassA(decline, declineCode, topCode, reasonCode)
    || { declineClass: 'B', customerCopy: GENERIC_DECLINE_COPY, raiseAdminAlert: false, reasonCode };
}

function canShareBillingDiagnosis({
  contactRole = 'unknown',
  payerVerified = false,
  channel = 'sms',
  spfDkimPass = false,
  senderMatchesPayer = false,
} = {}) {
  if (contactRole !== 'payer') {
    return { allowed: false, scope: 'visit_only' };
  }
  if (payerVerified !== true) {
    return { allowed: true, scope: 'generic_portal_only' };
  }
  const isEmailChannel = channel === 'email' || channel === 'email_staff_reply';
  if (isEmailChannel && !(spfDkimPass === true && senderMatchesPayer === true)) {
    return { allowed: true, scope: 'generic_portal_only' };
  }
  return { allowed: true, scope: 'full' };
}

function formatLiveCardFeeNote(cardFunding) {
  if (normCode(cardFunding) !== 'credit') return '';
  return 'Credit cards include a fee of up to 2.9%; debit cards and bank accounts have no fee.';
}

function formatMoneyAmount(amount) {
  const n = Number(amount);
  return Number.isFinite(n) && n > 0 ? `$${n.toFixed(2)}` : null;
}

function buildDeclineLead(amount, paymentDate) {
  const amtStr = formatMoneyAmount(amount);
  return amtStr && paymentDate
    ? `A ${amtStr} payment attempt on ${paymentDate} did not go through.`
    : 'Your recent payment attempt did not go through.';
}

function renderPaymentDeclineReply({
  amount,
  paymentDate,
  decline,
  payLink = null,
  cardFunding = null,
  channel = 'auto_notice',
  contactRole = 'unknown',
  payerVerified = false,
  customerAskedWhy = false,
  spfDkimPass = false,
  senderMatchesPayer = false,
} = {}) {
  const access = canShareBillingDiagnosis({ contactRole, payerVerified, channel, spfDkimPass, senderMatchesPayer });
  if (!access.allowed) {
    return { allowed: false, scope: access.scope, declineClass: null, raiseAdminAlert: false, text: null };
  }
  if (access.scope === 'generic_portal_only') {
    const parts = [
      'Your recent payment attempt did not go through.',
      GENERIC_DECLINE_COPY,
      payLink ? `You can update your card or pay here: ${payLink}` : '',
    ].filter(Boolean);
    return { allowed: true, scope: access.scope, declineClass: 'B', raiseAdminAlert: false, text: parts.join(' ') };
  }
  const lead = buildDeclineLead(amount, paymentDate);
  const diagnosis = classifyStripeDecline(decline, { channel, payerVerified: true, customerAskedWhy });
  const feeNote = formatLiveCardFeeNote(cardFunding || unwrapDecline(decline).card_funding);
  const linkNote = payLink ? `Pay link: ${payLink}` : '';
  return {
    allowed: true,
    scope: access.scope,
    declineClass: diagnosis.declineClass,
    raiseAdminAlert: diagnosis.raiseAdminAlert,
    text: [lead, diagnosis.customerCopy, feeNote, linkNote].filter(Boolean).join(' '),
  };
}

async function notifyClassCDeclineAlert({
  customerId,
  paymentId = null,
  declineCode = null,
  raiseAlert = null,
} = {}) {
  if (!customerId && !paymentId) return false;
  try {
    const emit = raiseAlert || require('./admin-alert-compose').raiseAdminAlert;
    const dedupeId = paymentId ? String(paymentId) : `cust:${customerId}:${normCode(declineCode) || 'restricted'}`;
    const subjectId = String(customerId || paymentId);
    const link = customerId
      ? `/admin/customers?customerId=${encodeURIComponent(String(customerId))}&tab=billing`
      : '/admin/invoices';
    await emit(
      'payment',
      {
        area: 'Billing',
        action: 'Review restricted bank decline',
        why: 'Stripe returned a restricted bank code, so customer copy stayed generic until staff reviews the account.',
        severity: 'needs-you',
        who: 'person',
        subject: { type: 'customer', id: subjectId },
        doneWhen: 'staff_reviewed',
        link,
      },
      {
        customerId: customerId || null,
        dedupeKey: `stripe-class-c-decline:${dedupeId}`,
        metadata: {
          paymentId: paymentId ? String(paymentId) : null,
          declineClass: 'C',
          declineCode: normCode(declineCode) || null,
        },
      },
    );
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  GENERIC_DECLINE_COPY,
  CLASS_C_CODES,
  WALLET_CLOSED_DECLINE_CODES,
  WALLET_CLOSED_NETWORK_CODES,
  classifyStripeDecline,
  canShareBillingDiagnosis,
  renderPaymentDeclineReply,
  notifyClassCDeclineAlert,
};
