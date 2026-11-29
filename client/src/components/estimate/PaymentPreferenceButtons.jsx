import React from 'react';
import { estimateCard } from './cardStyles';
import { fmtMoney, fmtMoneySigned } from '../../lib/money';
import { CARD_CONSENT_TEXT } from '../../lib/paymentMethodConsentText';
import { W } from './tokens';

/**
 * Payment preference picker. Rendered after a slot is selected. Clicking
 * any button triggers the /reserve -> confirm -> /accept flow.
 *
 * Copy shifts when serviceMode='one_time' - the customer is booking a
 * single visit, so framing changes.
 *
 * Third annual prepay button renders when the server marks the
 * recurring service mix as annual-prepay eligible. Older pricing bundles can
 * still surface it through a waivable setupFee.
 * Selection encodes as 'pay_at_visit' or 'prepay_annual'. After confirmation
 * the server creates/sends the matching invoice and returns a pay link.
 */

const ACTION_BG = W.blueDeeper;

// Quantified card-fee disclosure for every point where the customer consents
// to a card on file. The "up to X%" phrase is extracted VERBATIM from the
// canonical, versioned consent copy (lib/paymentMethodConsentText.js — the
// client mirror of server/services/payment-method-consent-text.js, which is
// version-locked to the server surcharge policy in
// server/services/stripe-pricing.js / computeChargeAmount). Never hardcode a
// percentage here and never derive one from a second client-side rate
// constant (lib/cardSurcharge.js is charge-preview MATH, not disclosure
// copy): AGENTS.md classifies a disclosure figure drifting from the server
// policy as a P0. When the rate changes, the consent module bumps its
// version and this copy follows automatically.
const SURCHARGE_RATE_PHRASE = (CARD_CONSENT_TEXT.match(/up to \d+(?:\.\d+)?%/) || [])[0];
export const CARD_SURCHARGE_DISCLOSURE = SURCHARGE_RATE_PHRASE
  ? `A credit card surcharge of ${SURCHARGE_RATE_PHRASE} may apply; debit cards, prepaid cards, and bank transfers have no added card surcharge.`
  // Fail-safe: if the consent copy is ever reworded so the phrase can't be
  // extracted, disclose unquantified rather than a possibly-stale number.
  // (The unit test asserts extraction works, so CI catches the rewording.)
  : 'A credit card surcharge may apply; debit cards, prepaid cards, and bank transfers have no added card surcharge.';


function billingIntervalMonths(frequency = {}) {
  const key = frequency.billingFrequencyKey || frequency.key;
  if (key === 'quarterly') return 3;
  if (key === 'bi_monthly' || key === 'bimonthly') return 2;
  return 1;
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function treatmentRowAmount(row = {}) {
  return firstPositiveNumber(
    row.displayPrice,
    row.priceAfterDiscount,
    row.netPerTreatment,
    row.price,
    row.perTreatment,
    row.perApp,
    row.perVisit,
    row.pa,
  );
}

function firstVisitAmount(frequency = {}) {
  const monthly = Number(frequency.monthly);
  if (frequency.billingFrequencyKey === 'monthly') {
    return null;
  }
  const treatments = Array.isArray(frequency.perServiceTreatments) ? frequency.perServiceTreatments : [];
  const treatmentAmounts = treatments.map(treatmentRowAmount);
  const treatmentTotal = treatmentAmounts.length > 0 && treatmentAmounts.every((amount) => amount > 0)
    ? treatmentAmounts.reduce((sum, amount) => sum + amount, 0)
    : 0;
  if (treatmentTotal > 0) return Math.round(treatmentTotal * 100) / 100;
  const sameDayTreatmentTotal = Number(frequency.sameDayTreatmentTotal);
  if (Number.isFinite(sameDayTreatmentTotal) && sameDayTreatmentTotal > 0) {
    return Math.round(sameDayTreatmentTotal * 100) / 100;
  }
  const perVisit = firstPositiveNumber(frequency.perVisit, frequency.perApp, frequency.pa);
  if (perVisit) return Math.round(perVisit * 100) / 100;
  if (Number.isFinite(monthly) && monthly > 0) {
    return Math.round(monthly * billingIntervalMonths(frequency) * 100) / 100;
  }
  return null;
}

// GATE_PAF_SETUP_FEE (pay-after-first-visit): does THIS selection resolve to
// the setup-only shape whose fee the accept stamps on the first visit rather
// than invoicing it (monthly-tier plan: a WaveGuard setup row, no first-visit
// amount, no bait-station setup row)? `enabled` is the server's
// recurringCardPolicy.setupFeeAfterFirstVisit (gate + card rail). Shared with
// EstimateViewPage so the capture consent text and this preview never drift.
export function setupFeeBilledWithFirstVisit({
  enabled = false,
  serviceMode,
  invoiceMode = false,
  siteConfirmationHold = false,
  setupFee = null,
  extraInvoiceRows = [],
  selectedFrequency = null,
} = {}) {
  if (!enabled || serviceMode === 'one_time' || invoiceMode || siteConfirmationHold) return false;
  const setupAmount = Number(setupFee?.amount);
  if (!(Number.isFinite(setupAmount) && setupAmount > 0)) return false;
  const hasExtraRows = (Array.isArray(extraInvoiceRows) ? extraInvoiceRows : [])
    .some((row) => Number(row?.amount) > 0);
  if (hasExtraRows) return false;
  return !firstVisitAmount(selectedFrequency || {});
}

// The standard setup / first-application invoice shape for the selected plan,
// from the SAME rows the invoice box above the CTA renders. The after-visit
// card promise ("billed after your first visit") holds only when a first-
// application invoice exists to attach to the visit: a SETUP-ONLY invoice is
// minted unattached and its pay link goes out at accept (GitHub Codex #5481
// r3), so the capture UI must not render — or attest — that promise for it.
export function standardInvoiceShape({ setupFee = null, extraInvoiceRows = [], selectedFrequency = null } = {}) {
  const setupAmount = Number(setupFee?.amount);
  const hasSetupInvoice = (Number.isFinite(setupAmount) && setupAmount > 0)
    || (Array.isArray(extraInvoiceRows) ? extraInvoiceRows : []).some((row) => Number(row?.amount) > 0);
  const hasFirstVisitInvoice = Number(firstVisitAmount(selectedFrequency || {}) || 0) > 0;
  return { hasSetupInvoice, hasFirstVisitInvoice, setupOnly: hasSetupInvoice && !hasFirstVisitInvoice };
}

// The up-front rows and the first application's bill of the pay-per-application invoice:
// the rows the invoice box above the CTA lists. One place, so that box and the page's
// first-visit line (firstVisitTotalPreview) cannot disagree.
function payPerApplicationInvoiceParts({ setupFee = null, extraInvoiceRows = [], selectedFrequency = null } = {}) {
  const setupAmount = Number(setupFee?.amount);
  const hasWaveGuardSetupRow = Number.isFinite(setupAmount) && setupAmount > 0;
  const upFrontRows = [
    ...(hasWaveGuardSetupRow ? [{ label: 'WaveGuard Membership Setup', amount: setupAmount }] : []),
    ...(Array.isArray(extraInvoiceRows) ? extraInvoiceRows : [])
      .filter((row) => Number(row?.amount) > 0)
      .map((row) => ({ label: row.label || 'Setup', amount: Math.round(Number(row.amount) * 100) / 100 })),
  ];
  return { setupAmount, hasWaveGuardSetupRow, upFrontRows, firstVisit: firstVisitAmount(selectedFrequency || {}) };
}

// The first visit's bill as one number, for the line under the price (owner 2026-11-21):
// the WaveGuard setup fee plus the first application, the two rows and the "Invoice total"
// the box above the CTA shows once a time is picked. Null unless that box would show exactly
// those two rows, nothing is billed beside them, and the first application is proven:
// - a one-time visit, an invoice-mode or site-priced plan, the annual prepay (setup waived),
//   a setup fee with no first-application amount: no such bill;
// - another up-front row (bait stations, a misting installation), another first-visit fee
//   (`firstVisitFees`: the initial cockroach treatment, which the box does not list) or
//   one-time services billed after completion: "application + one-time setup" is not all of it;
// - `creditApplies`: the page knows of a credit the accept takes off this bill (a required
//   booking deposit, an applied promo or referral code, a declared plan credit, a pest
//   service the customer turned off);
// - `cardPerApplicationTotal` is the proof. The accept bills the selected plan's rows less a
//   service-preference credit and a plan-credit slice, and reads a partly priced bundle
//   another way, so the box's first application can sit above the real invoice. The page
//   passes the price card's per-application price only for a one-service plan whose monthly
//   average reconciles it with the plan's own monthly, credit-free (null otherwise). The
//   line shows only when that price is the box's first application to the cent.
const sameCents = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.round(a * 100) === Math.round(b * 100);

// Anything that makes "application + one-time setup" not the whole first bill.
function firstBillHasOtherLines({ oneTimeExtrasTotal = 0, firstVisitFees = [], creditApplies = false }) {
  if (creditApplies || Number(oneTimeExtrasTotal) > 0) return true;
  // The page's own first-visit fee list. With a one-time option on the estimate the breakdown
  // is the alternate price and oneTimeExtrasTotal reads 0, so this list is checked by itself.
  return (Array.isArray(firstVisitFees) ? firstVisitFees : [])
    .some((fee) => fee?.service !== 'waveguard_setup' && Number(fee?.amount) > 0);
}

export function firstVisitTotalPreview({
  serviceMode,
  paymentPreference,
  invoiceMode,
  siteConfirmationHold,
  setupFee,
  extraInvoiceRows,
  selectedFrequency,
  oneTimeExtrasTotal,
  firstVisitFees,
  creditApplies,
  cardPerApplicationTotal,
} = {}) {
  if (serviceMode === 'one_time' || paymentPreference === 'prepay_annual' || invoiceMode || siteConfirmationHold) return null;
  if (firstBillHasOtherLines({ oneTimeExtrasTotal, firstVisitFees, creditApplies })) return null;
  const { setupAmount, hasWaveGuardSetupRow, upFrontRows, firstVisit } = payPerApplicationInvoiceParts({ setupFee, extraInvoiceRows, selectedFrequency });
  if (!hasWaveGuardSetupRow || upFrontRows.length !== 1 || !(firstVisit > 0)) return null;
  if (cardPerApplicationTotal == null || !sameCents(Number(cardPerApplicationTotal), firstVisit)) return null;
  return {
    firstApplication: firstVisit,
    setup: setupAmount,
    total: Math.round((setupAmount + firstVisit) * 100) / 100,
  };
}

// The first application's bill the confirm step repeats under the visit line, so
// "at the price shown" has a price on the same screen. It is the figure the invoice
// box above the CTA already shows (firstVisitAmount of the selected plan), never
// a new computation. No amount for a one-time visit, the annual prepay (the confirm
// step quotes its own charge) or a plan the account manager prices on site.
export function confirmStepFirstVisitAmount({ serviceMode, paymentPreference, siteConfirmationHold, selectedFrequency }) {
  if (serviceMode === 'one_time' || paymentPreference === 'prepay_annual' || siteConfirmationHold) return null;
  return firstVisitAmount(selectedFrequency || {});
}

export default function PaymentPreferenceButtons({
  onSelect,
  disabled,
  serviceMode,
  setupFee,
  invoiceMode = false,
  // Payment-only accept (guarantee-only renewal): invoice mode with NO visit
  // to book — the one-time copy must not say "Book".
  invoiceOnly = false,
  annualPrepayEligible = false,
  selectedFrequency = null,
  cardHold = null,
  siteConfirmationHold = false,
  // Total of one-time services on the estimate that are NOT part of the
  // setup + first-application invoice (they're billed after completion).
  // Without this note, the invoice preview reads as the whole cost.
  oneTimeExtrasTotal = 0,
  // Up-front rows beyond the membership setup — the rodent bait-station
  // setup (codex #3591 r33 P1): invoiced WITH the first application by both
  // accept paths, never deferred to "after completion". [{ label, amount }]
  extraInvoiceRows = [],
  // GATE_PREPAY_CARD_AND_CHARGE (server /data recurringCardPolicy.prepayInLane):
  // prepay rides the card lane — the customer saves a card at checkout and
  // the 12-month total is charged on confirmation, so the copy must not
  // promise an invoice pay link that never comes.
  prepayInLane = false,
  // Whether an in-lane prepay accept actually CAPTURES a card at checkout
  // (server recurringCardPolicy.required). False for auto-satisfy accepts
  // (saved card / Auto Pay already active) — the saved method, which may be
  // a BANK account, is charged directly with no save step, so the copy must
  // stay tender-neutral and not instruct a card save (Codex #3492 r10).
  prepayCardCapture = false,
  // GATE_PAF_PREPAY (server /data recurringCardPolicy.prepayAfterFirstVisit):
  // the in-lane prepay is charged AFTER the first visit, not at approval.
  prepayAfterFirstVisit = false,
  // GATE_PAF_EXISTING_CUSTOMERS: the ONE payment-timing answer for this
  // selection (lib/paymentTiming.js resolvePaymentTiming), null outside the
  // existing-customer cohort. Every timing sentence below reads it, never a
  // flag of its own: `firstInvoice` 'after_visit' (no invoice or pay link at
  // accept, billed after the first visit), 'at_confirm' (the first invoice goes
  // out when the customer confirms) or 'none'; `held` 'paused' | 'off' (the
  // method is kept but never auto-charged; a pay link follows the visit).
  paymentTiming = null,
  // Server recurringCardPolicy.setupFeeAfterFirstVisit (GATE_PAF_SETUP_FEE).
  setupFeeAfterFirstVisit = false,
  // First-visit-only discount ({ amount, label }) — reduces only the first bill
  // (pay-per-application first invoice or Year-1 prepay), leaving ongoing rates unchanged.
  firstVisitDiscount = null,
}) {
  const isOneTime = serviceMode === 'one_time';
  const oneTimeBooking = isOneTime && !invoiceOnly;
  // A narrow low-confidence commercial estimate is approved online but its exact
  // price is confirmed on site before any invoice — so the recurring flow must
  // NOT promise (or preview) an invoice, whatever the billing mode: the server
  // skips the first-invoice mint / first-application invoice / auto-send for
  // these accepts.
  const heldRecurring = siteConfirmationHold && !isOneTime;
  const heldForSiteConfirmation = invoiceMode && heldRecurring;
  const waivableSetupFee = setupFee && setupFee.waivedWithPrepay ? setupFee : null;
  // A ranged (site-confirmation) price must never be prepaid — the annual prepay
  // invoice is an exact 12-month amount, minted before the on-site confirmation.
  // The accept handler rejects it too (fail-closed); hiding it here keeps the
  // customer from selecting a dead-end option.
  const offerPrepay = !invoiceMode && !isOneTime && !siteConfirmationHold && (annualPrepayEligible || !!waivableSetupFee);
  const { upFrontRows, firstVisit } = payPerApplicationInvoiceParts({ setupFee, extraInvoiceRows, selectedFrequency });
  const hasSetupInvoice = upFrontRows.length > 0;

  const btnBase = {
    padding: '16px 20px', borderRadius: 12,
    fontSize: 15, fontWeight: 600,
    cursor: disabled ? 'wait' : 'pointer',
    border: 'none', textAlign: 'center', width: '100%',
    opacity: disabled ? 0.65 : 1,
    // Both option buttons share one height so the two columns line up even
    // when one label wraps.
    minHeight: 54,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  };
  const optionNote = {
    fontSize: 14,
    color: W.textCaption,
    lineHeight: 1.5,
    marginTop: 8,
    padding: '0 2px',
    textAlign: 'center',
  };
  const optionWrap = { textAlign: 'center' };
  // Held estimates preview NO exact invoice rows — a "First service visit $X"
  // figure would contradict the "$X–$Y, confirmed on site" range, and the
  // accept intentionally creates no invoice to open.
  const baseInvoiceRows = heldRecurring ? [] : [
    ...upFrontRows,
    // The page states what each month bills (monthly average), so this row names the
    // FIRST application's bill rather than the price of every application (EST-2026-1185).
    ...(firstVisit ? [{ label: 'First application', amount: firstVisit }] : []),
  ];
  const activeFirstVisitDiscount = !isOneTime && !heldRecurring
    && firstVisitDiscount && Number(firstVisitDiscount.amount) > 0
    ? {
      amount: Math.round(Number(firstVisitDiscount.amount) * 100) / 100,
      label: String(firstVisitDiscount.label || '').trim() || 'First-visit discount',
    }
    : null;
  const invoiceSubtotal = Math.round(baseInvoiceRows.reduce((sum, row) => sum + Number(row.amount || 0), 0) * 100) / 100;
  const appliedFirstVisitDiscount = activeFirstVisitDiscount && invoiceSubtotal > 0
    ? Math.round(Math.min(activeFirstVisitDiscount.amount, invoiceSubtotal) * 100) / 100
    : 0;
  const invoiceRows = appliedFirstVisitDiscount > 0
    ? [...baseInvoiceRows, { label: activeFirstVisitDiscount.label, amount: -appliedFirstVisitDiscount, isDiscount: true }]
    : baseInvoiceRows;
  const invoiceTotal = Math.max(0, Math.round((invoiceSubtotal - appliedFirstVisitDiscount) * 100) / 100);
  // Setup-only shape on the card rail: no invoice is minted at accept — the
  // fee is billed with the first visit — so no "Invoice total" row and no
  // "we send the invoice" fine print.
  const setupBilledWithFirstVisit = !heldRecurring && setupFeeBilledWithFirstVisit({
    enabled: setupFeeAfterFirstVisit, serviceMode, invoiceMode, siteConfirmationHold, setupFee, extraInvoiceRows, selectedFrequency,
  });
  // Prepay preview mirrors the per-application invoice box, but shows only
  // the plan's LIST annual — never a "total" row: the invoiced amount is
  // resolved server-side (prepay discount, margin floor, commercial tax) and
  // can differ in either direction. The exact charge is quoted at the
  // confirm step (prepayChargeQuote / the minted invoice).
  const annualAmount = firstPositiveNumber(selectedFrequency?.annual);
  const prepayExtraTotal = (Array.isArray(extraInvoiceRows) ? extraInvoiceRows : [])
    .filter((row) => Number(row?.amount) > 0)
    .reduce((sum, row) => sum + Math.round(Number(row.amount) * 100) / 100, 0);
  const prepayBaseForDiscount = Math.round(((annualAmount || 0) + prepayExtraTotal) * 100) / 100;
  const appliedPrepayFirstVisitDiscount = activeFirstVisitDiscount && prepayBaseForDiscount > 0
    ? Math.round(Math.min(activeFirstVisitDiscount.amount, prepayBaseForDiscount) * 100) / 100
    : 0;
  const prepayRows = !heldRecurring && annualAmount ? [
    ...(hasSetupInvoice && waivableSetupFee ? [{ label: 'WaveGuard Membership Setup', amountText: 'Waived' }] : []),
    // The rodent bait-station setup is NOT prepay-waived — the converter
    // adds it to the annual prepay invoice as its own collectible line
    // (codex #3591 r80 P2), so the preview must show it too or the
    // customer approves a prepay $99 under the minted invoice.
    ...(Array.isArray(extraInvoiceRows) ? extraInvoiceRows : [])
      .filter((row) => Number(row?.amount) > 0)
      .map((row) => ({ label: row.label || 'Setup', amountText: fmtMoney(Math.round(Number(row.amount) * 100) / 100) })),
    { label: '12-month plan', amountText: fmtMoney(annualAmount) },
    ...(appliedPrepayFirstVisitDiscount > 0
      ? [{ label: `${activeFirstVisitDiscount.label} (Year 1)`, amountText: fmtMoneySigned(-appliedPrepayFirstVisitDiscount), isDiscount: true }]
      : []),
  ] : [];
  const invoiceBox = {
    // Fill the shared box row so both boxes match top AND bottom.
    alignSelf: 'stretch',
    marginTop: 16,
    border: `1px solid ${W.border}`,
    borderRadius: 12,
    padding: 16,
    background: '#F8FAFC',
    textAlign: 'left',
  };
  const invoiceRowStyle = {
    display: 'flex',
    justifyContent: 'space-between',
    gap: 12,
    alignItems: 'baseline',
    fontSize: 14,
    color: W.navy,
    lineHeight: 1.35,
    marginBottom: 8,
  };
  const invoiceTotalStyle = {
    borderTop: `1px solid ${W.border}`,
    paddingTop: 12,
    marginTop: 2,
    display: 'flex',
    justifyContent: 'space-between',
    gap: 12,
    alignItems: 'baseline',
    fontSize: 14,
    fontWeight: 700,
    color: W.blueDeeper,
  };
  const hasFirstVisitInvoice = Number(firstVisit || 0) > 0;
  const payPerApplicationInvoiceLabel = hasSetupInvoice && hasFirstVisitInvoice
    ? 'setup + first application invoice'
    : hasSetupInvoice
      ? 'setup invoice'
      : hasFirstVisitInvoice
        ? 'first application invoice'
        : 'invoice';
  const payPerApplicationLabel = isOneTime ? 'Book visit' : 'Pay per application';
  // No combined fineprint when both breakdown boxes render (owner
  // 2026-08-30) — the offerPrepay branch below never shows it.
  const fineprint = invoiceMode
      ? 'No card setup here. Once you accept, we send an invoice pay link due immediately.'
      : isOneTime
        ? 'This books a single visit. We do not charge you now.'
        : heldRecurring
          ? 'No payment now — we confirm your exact price on a quick site visit, then bill each application after service.'
          : setupBilledWithFirstVisit
            ? 'Choose pay per application. Nothing is charged today — your setup fee is billed with your first visit.'
          : invoiceRows.length > 0
            ? (paymentTiming?.firstInvoice === 'after_visit'
              // Only a first-application invoice rides the card rail: a
              // setup-only invoice is unattached and its pay link goes out at
              // accept, so it keeps the existing disclosure.
              ? (paymentTiming.held
                // The invoice box above carries the held cohort's pay-link
                // sentence (and survives the prepay-offered layout, which hides
                // this line) — don't repeat it here.
                ? 'Choose pay per application.'
                : 'Choose pay per application. Nothing is charged today — your saved payment method is billed for your first visit after it is completed.')
              : `Choose pay per application and we will send the ${payPerApplicationInvoiceLabel} after confirmation.`)
            : 'Choose pay per application. Your first service visit will be billed after completion.';
  // The invoice box's when-money-moves sentence (it also survives the
  // prepay-offered layout, where the combined fineprint above is hidden). For
  // the existing-customer cohort it is read from the one timing answer: held
  // customers are told a pay link follows the visit, a saved method or a fresh
  // card capture is billed after the first application, and a first invoice
  // that goes out at confirm gets no "nothing due" claim. Outside the cohort
  // the new-customer card lane keeps its line exactly.
  // A setup fee stamped on the first visit (GATE_PAF_SETUP_FEE) says so first.
  const invoiceBoxNote = setupBilledWithFirstVisit
    ? 'Nothing due today — your setup fee is billed with your first visit.'
    : paymentTiming
    ? (paymentTiming.firstInvoice !== 'after_visit'
      ? ''
      : (paymentTiming.held === 'paused'
        ? 'Nothing due today. Your Auto Pay is paused, so we send you a pay link after your first visit.'
        : paymentTiming.held === 'off'
          ? 'Nothing due today. We send you a link to pay after your first visit.'
          : (prepayCardCapture
            ? 'Nothing due today — Auto Pay bills your card after your first application.'
            : 'Nothing due today — your saved payment method is charged after your first application.')))
    : (prepayCardCapture ? 'Nothing due today — Auto Pay bills your card after your first application.' : '');
  const payPerApplicationOptionNote = heldRecurring
    ? 'Approve now — no payment today. We confirm your exact price on site before your first invoice.'
    : setupBilledWithFirstVisit
      ? 'Approve now — nothing is charged today. Your setup fee is billed with your first visit.'
    : invoiceRows.length > 0
      ? 'Approve now — invoice and secure payment after you approve.'
      : 'Approve now — your first application is billed after completion.';

  if (invoiceMode) {
    return (
      <div style={estimateCard()}>
        <div style={{ fontSize: 14, fontWeight: 600, color: W.textCaption,
          textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 16 }}>
          {oneTimeBooking ? 'Book your visit' : 'Accept your estimate'}
        </div>

        {activeFirstVisitDiscount ? (
          <div style={{ fontSize: 14, color: '#15803D', marginBottom: 12, lineHeight: 1.45 }}>
            Includes <strong>{activeFirstVisitDiscount.label}</strong> ({fmtMoneySigned(-activeFirstVisitDiscount.amount)}) on your first invoice only; ongoing visits are at the regular rate.
          </div>
        ) : null}

        <button
          type="button"
          disabled={disabled}
          onClick={() => onSelect('pay_at_visit')}
          style={{ ...btnBase, background: ACTION_BG, color: W.white }}
        >
          {heldForSiteConfirmation
            ? 'Accept your estimate'
            : oneTimeBooking ? 'Book + send invoice' : 'Accept + send invoice'}
        </button>

        <div style={{ fontSize: 14, color: W.textCaption, marginTop: 12, lineHeight: 1.5 }}>
          {heldForSiteConfirmation
            ? 'No payment now — your Waves account manager confirms the exact price on a quick site visit, then sends your first invoice.'
            : fineprint}
        </div>
      </div>
    );
  }

  if (isOneTime) {
    // Card-on-file hold (dark until ONE_TIME_CARD_HOLD). When required, the
    // customer saves a card to reserve the visit — NOT charged today. The card
    // is charged the final total on completion; a flat fee applies only on a
    // no-show / late cancel. The selection stays 'pay_at_visit' — the hold is
    // an orthogonal saved card, captured at confirm time, not a new payment
    // method preference.
    const holdRequired = !!cardHold?.requiredForOneTime;
    const feeText = fmtMoney(cardHold?.noShowFeeAmount != null ? cardHold.noShowFeeAmount : 75);
    const windowText = `${cardHold?.cancelWindowHours != null ? cardHold.cancelWindowHours : 24} hours`;
    return (
      <div style={estimateCard()}>
        <div style={{ fontSize: 14, fontWeight: 600, color: W.textCaption,
          textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 16 }}>
          {holdRequired ? 'Hold your appointment' : 'Book your visit'}
        </div>

        <button
          type="button"
          disabled={disabled}
          onClick={() => onSelect('pay_at_visit')}
          style={{ ...btnBase, background: ACTION_BG, color: W.white }}
        >
          {holdRequired ? 'Add a card to hold your appointment' : 'Book + pay on service day'}
        </button>

        <div style={{ fontSize: 14, color: W.textCaption, marginTop: 12, lineHeight: 1.5 }}>
          {holdRequired
            ? `We don't charge you today. Your card is charged the final total after your visit is completed. A ${feeText} fee applies only if you cancel within ${windowText} or aren't home. Rescheduling is free but doesn't reset the cancellation window. ${CARD_SURCHARGE_DISCLOSURE}`
            : fineprint}
        </div>
      </div>
    );
  }

  return (
    <div style={estimateCard()}>
      <div style={{ fontSize: 14, fontWeight: 600, color: W.textCaption,
        textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 16 }}>
        {isOneTime ? 'Book your visit' : 'Reserve your spot'}
      </div>

      {/* Stacked (owner 2026-08-30): prepay sits BELOW the full pay-per-application
          block — button, note, breakdown — never beside it. */}
      <div style={{ display: 'grid', gap: 20, gridTemplateColumns: '1fr' }}>
        <div style={optionWrap}>
          {invoiceRows.length > 0 ? (
            <div style={invoiceBox}>
              {invoiceRows.map((row) => (
                <div key={row.label} style={row.isDiscount ? { ...invoiceRowStyle, color: '#15803D' } : invoiceRowStyle}>
                  <span>{row.label}</span>
                  <strong style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{fmtMoneySigned(row.amount)}</strong>
                </div>
              ))}
              {(invoiceTotal > 0 || appliedFirstVisitDiscount > 0) && !setupBilledWithFirstVisit ? (
                <div style={invoiceTotalStyle}>
                  <span>Invoice total</span>
                  <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(invoiceTotal)}</strong>
                </div>
              ) : null}
              {appliedFirstVisitDiscount > 0 ? (
                <div style={{ fontSize: 14, color: '#15803D', lineHeight: 1.45, marginTop: 8 }}>
                  Applies to your first bill only; ongoing visits are at the regular rate.
                </div>
              ) : null}
              {invoiceBoxNote || Number(oneTimeExtrasTotal) > 0 ? (
                <div style={{ fontSize: 14, color: W.textCaption, lineHeight: 1.5, marginTop: 12 }}>
                  {invoiceBoxNote}
                  {Number(oneTimeExtrasTotal) > 0
                    ? ` One-time services (${fmtMoney(oneTimeExtrasTotal)}) are billed after completion.`
                    : ''}
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelect('pay_at_visit')}
            style={{ ...btnBase, background: ACTION_BG, color: W.white, marginTop: invoiceRows.length > 0 ? 16 : 0 }}
          >{payPerApplicationLabel}</button>
          {invoiceRows.length === 0 ? <div style={optionNote}>{payPerApplicationOptionNote}</div> : null}
        </div>
        {offerPrepay && (
          <div style={optionWrap}>
            {prepayRows.length > 0 ? (
              <div style={invoiceBox}>
                {prepayRows.map((row) => (
                  <div key={row.label} style={row.isDiscount ? { ...invoiceRowStyle, color: '#15803D' } : invoiceRowStyle}>
                    <span>{row.label}</span>
                    <strong style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{row.amountText}</strong>
                  </div>
                ))}
                {appliedPrepayFirstVisitDiscount > 0 ? (
                  <div style={{ fontSize: 14, color: '#15803D', lineHeight: 1.45, marginTop: 8 }}>
                    Applies to Year 1 only; renewal is at the regular rate.
                  </div>
                ) : null}
                {prepayInLane ? (
                  <div style={{ fontSize: 14, color: W.textCaption, lineHeight: 1.5, marginTop: 12 }}>
                    {prepayAfterFirstVisit
                      ? 'One payment covers the year — charged after your first visit.'
                      : 'One payment covers the year — charged when you approve.'}
                  </div>
                ) : null}
              </div>
            ) : null}
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelect('prepay_annual')}
              style={{ ...btnBase, background: ACTION_BG, color: W.white, position: 'relative', marginTop: prepayRows.length > 0 ? 16 : 0 }}
            >
              Prepay 12 months
            </button>
            {prepayRows.length === 0 ? <div style={optionNote}>
              {(() => {
                // Tender-accurate in-lane copy (Codex #3492 r10): a card
                // capture instructs the save step; an auto-satisfy accept
                // charges the SAVED method (card or bank) with no save step.
                const inLaneNote = prepayAfterFirstVisit
                  ? (prepayCardCapture
                    ? 'Save your card at checkout; the 12-month total is charged after your first visit.'
                    : 'Your saved payment method on file is charged the 12-month total after your first visit.')
                  : prepayCardCapture
                    ? 'Save your card at checkout; the 12-month total is charged when you confirm.'
                    : 'Your saved payment method on file is charged the 12-month total when you confirm.';
                return waivableSetupFee
                  ? `Approve the year up front — setup fee waived.${prepayInLane ? ` ${inLaneNote}` : ''}`
                  : prepayInLane
                    ? inLaneNote
                    : '12-month invoice opens after you approve.';
              })()}
            </div> : null}
          </div>
        )}
      </div>

      {/* With both breakdown boxes on screen the combined summary line is
          redundant (owner 2026-08-30) — the boxes each carry their own
          when-money-moves sentence. Other branches keep their fineprint. */}
      {!offerPrepay ? (
        <div style={{ fontSize: 14, color: W.textCaption, marginTop: 12, lineHeight: 1.5 }}>
          {fineprint}
        </div>
      ) : null}
    </div>
  );
}
