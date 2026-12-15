/**
 * Recurring card-on-file: Auto Pay by default at accept.
 *
 * Owner decision 2026-07-12: the $49 recurring acceptance deposit under-protects
 * downside (exposure = every visit's invoice minus one first-visit credit), so
 * NEW recurring customers save a card at accept — ALONGSIDE the deposit, which
 * stays exactly as it is — and are enrolled in Auto Pay by default. Each
 * completed application then auto-charges the saved method through the existing
 * per-application completion collection (admin-dispatch) / monthly billing
 * rails; nothing here charges money itself.
 *
 * Deliberately mirrors the one-time card-hold pattern (estimate-card-holds.js):
 * a CUSTOMERLESS SetupIntent (the estimate may have no customer row until
 * acceptance creates one) captured in the accept UI, verified LIVE against
 * Stripe at accept — never trusted from the client — then attached post-commit.
 * Unlike the hold, there is no fee schedule and no hold row to freeze: the
 * saved card is a payment method, not a commitment device, so this module is
 * stateless — verification re-derives everything from the SetupIntent, and
 * enrollment runs the same save → consent → enroll sequence as the pay page's
 * /setup-complete (payment_method_consents row = the authorization artifact,
 * enrollConsentedMethod = the single enrollment semantics).
 *
 * DARK BY DEFAULT: enforced only when RECURRING_CARD_ON_FILE=true (rollout:
 * ship dark → land the capture UI → flip). Exemptions fail toward REQUIRING
 * the card (a card wrongly captured is harmless; a wrongly granted exemption
 * silently loses the protection) — EXCEPT the payer check, which fails toward
 * EXEMPT (Codex #2668 round-4 P1): a payer lookup outage must never conclude
 * "self-pay" and enroll the homeowner's card for invoices that route to a
 * third-party payer. A missed capture is a recoverable protection gap; a
 * wrong enrollment charges the wrong party.
 */

const db = require('../models/db');
const {
  isRetiredSetupIntent,
  isStripeResourceMissing,
  followReplacementChain: followSetupIntentReplacementChain,
} = require('./setup-intent-replacement');
const logger = require('./logger');
const { isCollectionHoldRefusal } = require('./collections/collection-hold');
const StripeService = require('./stripe');

function isRecurringCardOnFileEnabled() {
  const flag = process.env.RECURRING_CARD_ON_FILE;
  return flag === '1' || flag === 'true' || flag === 'on';
}

// Codex round-8 audit P1 (#4131): sendViaSMSAndEmail resolves
// { ok: true, settled_zero_due: true } (or covered_by_credit) for an
// invoice fully offset by deposit/account credit — genuine success, but
// NOTHING was texted or emailed. `!!result.ok` alone reads that as
// "delivered", which both sweep call sites below used to tell the office
// to "follow up if it goes unpaid" on an invoice that already has nothing
// due. Shared so both sites classify a send result the same way.
// Codex round-8 audit P2 (#4131 slice 4, this round — "Keep generic
// zero-balance settlement copy credit-neutral"): `settled` alone does NOT
// prove deposit/account credit caused the zero balance — settleZeroBalance
// (the generic settled_zero_due path) also closes an invoice retotaled or
// discounted to a literal $0 with credit_applied = 0, no credit involved at
// all. Only the SPECIFIC covered_by_credit reason may say the customer's
// credit covered it; creditCovered distinguishes that from the generic case
// so a caller's alert copy never invents a credit transaction that never
// happened (both call sites below read it).
function classifyDeliveryOutcome(result) {
  const creditCovered = !!result?.covered_by_credit;
  const settled = creditCovered || !!result?.settled_zero_due;
  return { settled, creditCovered, delivered: !settled && !!result?.ok };
}

// Prepay-annual joins the card lane (owner ruling 2026-08-25, superseding
// the 2026-07-12 "prepay stays an optional upsell, never the gate" carve-out).
// The carve-out's premise — "the year is paid up front at accept" — was never
// true: a prepay accept only minted a draft invoice and emailed a pay link,
// so a customer who ignored the email was serviced with no card and no
// payment (two real accepts, 2026-08). While ON, a prepay accept requires
// the same live-verified SetupIntent capture as per-application, and the
// accept route auto-charges the prepay invoice on the just-enrolled method
// post-commit. Kill = unset GATE_PREPAY_CARD_AND_CHARGE.
// CONJUNCTION with the master gate (pre-push Codex P1): with only the
// prepay gate set, the resolver returns feature_disabled and captures no
// card — /data must not advertise prepayInLane and the accept must not run
// a charge the UI never disclosed. The prepay lane exists only inside the
// recurring card lane.
// CONJUNCTION with GATE_AUTO_APPLY_ACCOUNT_CREDIT too (Codex #3492 r11
// P0): the quote projects balance + promised inspection credit and the
// post-commit charge relies on chargeInvoiceWithSavedCard's in-lock
// auto-apply to consume them — both are dark when the credit gate is off,
// so an in-lane accept would quote and charge the GROSS annual amount
// while the customer's promised credit sat unused. The prepay lane
// therefore requires the credit gate; with it off, prepay accepts keep
// the legacy carve-out (invoice + pay link) and committed jobs drain via
// the sweep's pay-link fallback exactly like the kill switch.
function isPrepayCardAndChargeEnabled() {
  const flag = process.env.GATE_PREPAY_CARD_AND_CHARGE;
  return isRecurringCardOnFileEnabled()
    && (flag === '1' || flag === 'true' || flag === 'on')
    && require('../config/feature-gates').gates.autoApplyAccountCredit === true;
}

// GATE_PAY_AFTER_FIRST_VISIT (owner ruling 2026-09-30, "customers should save
// card, and then pay after first visit, throughout"): may the estimate page
// tell THIS customer that nothing is charged before the first visit? Only a
// customer on the card rail — a card the accept will capture (policy.required)
// or one already enrolled (saved_method_consented / autopay_already_active) —
// qualifies, and only while the recurring card lane itself is on (without
// it no card is ever saved, so the sentence would be untrue). Every exempt
// customer (plan member, payer-billed, invoice-mode, commercial manual
// billing, autopay-paused, one-time, prepay legacy carve-out) keeps today's
// wording: their accept still follows today's billing path. Copy only — this
// moves no money. The SETUP-ONLY accept shape and annual prepay keep today's
// behavior inside the rail and are handled by the callers, not here.
function payAfterFirstVisitCardRail(policy) {
  if (!require('../config/feature-gates').payAfterFirstVisitLive()) return false;
  if (!isRecurringCardOnFileEnabled()) return false;
  if (!policy || policy.enforced !== true) return false;
  return payAfterFirstVisitInvoiceRail(policy);
}

// GATE_PAF_SETUP_FEE: the setup-fee "billed with your first visit" promise
// rides only a FRESH capture (policy.required) — the one surface that renders
// the after_visit_card authorization. A customer satisfied by a saved or
// enrolled method (saved_method_consented / autopay_already_active) sees no
// capture and so never that text: the fee keeps today's payable invoice.
// A held cohort (Auto Pay paused or turned off, PR-B) is never auto-charged,
// so it is never promised that either.
function payAfterFirstVisitSetupFeeRail(policy) {
  return payAfterFirstVisitCardRail(policy) && policy.required === true && !afterVisitHeld(policy);
}

// The ONE predicate for "this accept's invoice rides the card lane": the
// policy either captures a card at accept (required) or the customer already
// has an enrolled/consented method (saved_method_consented /
// autopay_already_active). In-lane, the accept's first-visit invoice is
// attached to the first visit with no pay link and charged at completion.
// estimate-public.js's three consumers (the accept's recurringCardLaneActive,
// the legacy-vs-React renderer pick, and the /data lane flag) all call this so
// they cannot drift. Deliberately NOT gated on GATE_PAY_AFTER_FIRST_VISIT or
// the card lane's own flag and does not read `enforced`: it is exactly the
// inline predicate those three sites used before, so it changes nothing by
// itself. payAfterFirstVisitCardRail() layers the gate on top for copy.
// PR-B (existing customers adding a service) widens the policy resolver, not
// this predicate.
function payAfterFirstVisitInvoiceRail(policy) {
  if (!policy) return false;
  return !!policy.required
    || ['saved_method_consented', 'autopay_already_active'].includes(policy.exemptReason || '');
}

// Grouped multi-property owner (Codex #3492 r25): the accept transaction
// resolves an unlinked grouped estimate's customer through an accepted
// SIBLING before any phone matching (a second property's address
// deliberately fails the phone-match disambiguation), so every read-only
// approximation of "the customer this accept will land on" must try the
// sibling FIRST too — otherwise the policy computes its plan-member /
// payer / autopay / saved-card exemptions against no customer (or a
// different shared-phone profile) and either demands a SetupIntent the
// standing exemption waives or quotes a saved method the ownership check
// then rejects on every retry. Read-only approximation of the trx's
// sibling pick (same query shape, minus the advisory lock); the trx
// re-resolves authoritatively under its lock. Lookup failure returns null
// — callers fall through to the phone match, exactly like the trx.
async function resolveGroupedEstimateOwnerId(estimate, database = db, { throwOnError = false } = {}) {
  if (!estimate?.estimate_group_id) return null;
  try {
    const sibling = await database('estimates')
      .where({ estimate_group_id: estimate.estimate_group_id })
      .whereNot({ id: estimate.id })
      .whereNotNull('customer_id')
      .orderBy('accepted_at', 'asc')
      .first('customer_id');
    if (!sibling?.customer_id) return null;
    const live = await database('customers')
      .where({ id: sibling.customer_id })
      .whereNull('deleted_at')
      .first('id');
    return live?.id || null;
  } catch (err) {
    // throwOnError: callers that must fail CLOSED on an unreadable owner
    // (the bank tender gate) get the error; the policy resolver keeps the
    // fall-through-to-phone-match posture.
    if (throwOnError) throw err;
    logger.warn('[recurring-cof] grouped-sibling owner lookup failed — falling through to the phone match', { error: err.message });
    return null;
  }
}

// Batch form of resolveGroupedEstimateOwnerId for LIST views (the admin
// Pipeline cards): one estimates query for every group's linked siblings and
// one customers query for their liveness, then each row gets the per-row
// pick: the first linked sibling other than itself in accepted_at order,
// kept only while that customer is live. Returns Map(estimate.id -> owner
// customer id); a row with no group or no live owner is absent (the caller
// phone-matches it, like the accept). A failed read throws (callers decide).
async function resolveGroupedEstimateOwnerIds(estimates, database = db) {
  const owners = new Map();
  const grouped = (Array.isArray(estimates) ? estimates : []).filter((e) => e?.id && e.estimate_group_id);
  if (!grouped.length) return owners;
  const siblings = await database('estimates')
    .whereIn('estimate_group_id', [...new Set(grouped.map((e) => e.estimate_group_id))])
    .whereNotNull('customer_id')
    .orderBy('accepted_at', 'asc')
    .select('id', 'estimate_group_id', 'customer_id');
  const picks = new Map();
  for (const e of grouped) {
    const sibling = siblings.find((s) => s.estimate_group_id === e.estimate_group_id && s.id !== e.id);
    if (sibling) picks.set(e.id, sibling.customer_id);
  }
  if (!picks.size) return owners;
  const live = await database('customers')
    .whereIn('id', [...new Set(picks.values())])
    .whereNull('deleted_at')
    .select('id');
  const liveIds = new Set(live.map((c) => c.id));
  for (const [estimateId, customerId] of picks) {
    if (liveIds.has(customerId)) owners.set(estimateId, customerId);
  }
  return owners;
}

// What a recurring accept requires. Exempt lanes:
//  - one-time accepts (the card-hold lane owns those),
//  - invoice-mode (admin opted into manual/auto invoicing — its own billing
//    path, and commercial accepts live here),
//  - prepay-annual ONLY while GATE_PREPAY_CARD_AND_CHARGE is off (legacy
//    carve-out — see isPrepayCardAndChargeEnabled; with the gate on, prepay
//    accepts require the card like any other recurring accept),
//  - existing plan customers (mirrors the deposit exemption: this protection
//    is for NEW recurring signups; members' billing behavior is established
//    — and many are already enrolled),
//  - payer-billed customers (invoices route to the third-party payer's AP
//    inbox; auto-charging the HOMEOWNER's card would collect from the wrong
//    party),
//  - customers already on Auto Pay with a chargeable method (nothing to add).

// The customer the accept transaction will actually land on. Sent estimates
// often carry only customer_phone — the accept phone-matches an existing
// profile — so every read-only policy decision runs the SAME unambiguous
// match (Codex #2680 r3), grouped sibling BEFORE the phone match to mirror
// the transaction's resolution order (see resolveGroupedEstimateOwnerId).
// `lookupFailed` lets fail-closed callers refuse rather than assume "new
// customer" when the match itself errored.
// `authoritative` bypasses the phone matcher's read cache (the service
// opt-out write and the tier picker judge a member on a fresh read).
async function resolveProspectiveAcceptCustomer(estimate, database = db, { authoritative = false } = {}) {
  let customerId = estimate?.customer_id || null;
  let lookupFailed = false;
  if (!customerId) {
    // A failed sibling lookup is a FAILED lookup (Codex #3723 r2 P1) —
    // the phone match still runs (unchanged policy posture), but the
    // fail-closed tender gate sees the signal and offers card only.
    try {
      customerId = await resolveGroupedEstimateOwnerId(estimate, database, { throwOnError: true });
    } catch (err) {
      lookupFailed = true;
      logger.warn('[recurring-cof] grouped-sibling owner lookup failed — falling through to the phone match', { error: err.message });
    }
  }
  if (!customerId && estimate?.customer_phone) {
    try {
      const gates = require('../routes/estimate-public');
      if (typeof gates.matchAcceptCustomerByPhone === 'function') {
        // Same handle as the caller (GitHub Codex #4144 r4 P2): under the
        // replacement's row lock this must not wait on the pool.
        const { match } = authoritative
          ? await gates.matchAcceptCustomerByPhone(estimate, database, { authoritative: true })
          : await gates.matchAcceptCustomerByPhone(estimate, database);
        customerId = match?.id || null;
      }
    } catch (err) {
      lookupFailed = true;
      logger.warn('[recurring-cof] phone-match customer lookup failed — card stays required', { error: err.message });
    }
  }
  return { customerId, lookupFailed };
}

// PR-B (GATE_PAF_EXISTING_CUSTOMERS): which existing customers the sub-gate may
// move onto the pay-after-first-visit card rail. Deliberately narrow:
//  - monthly-membership-lane customers (billing_mode monthly_membership, or
//    NULL with a real rate — customerPreservesMonthlyMembership, the same
//    predicate the converter uses) stay exempt: their add-on joins
//    customers.monthly_rate and the monthly cron can bill it on the next
//    billing_day, so a card-rail accept would neither delay that charge (owner
//    R4, NOT built — see PR notes) nor be how those customers pay, and
//    capturing + enrolling a card would switch the monthly cron ON for a
//    member who pays dues another way;
//  - annual_prepay-lane customers stay exempt: their visits are covered by the
//    prepay term, not billed per application.
// Everything else (per_application, per_visit, one_time, non-member profiles)
// moves. A missing row never moves (caller passes null -> not eligible).
function pafExistingCustomerEligible(customerRow) {
  if (!customerRow) return false;
  const { customerPreservesMonthlyMembership } = require('./billing-cadence');
  if (customerPreservesMonthlyMembership(customerRow)) return false;
  if (customerRow.billing_mode === 'annual_prepay') return false;
  return true;
}

// PR-B: "explicit Auto Pay disable" (owner R5 sibling): the customer turned
// Auto Pay OFF on purpose. Detected exactly the way autopay-setup-link.js does
// (`optedOut`): customers.autopay_enabled is not true AND the LATEST
// autopay_log toggle row (event_type autopay_enabled | autopay_disabled) is
// `autopay_disabled`. customer-autopay.js (PUT /billing/autopay), billing-v2,
// the card-detach webhook and contract cancel all commit that row with the
// state change, so it is the one durable record. A customer who never
// toggled (no rows) or who re-enabled since (latest row is autopay_enabled) is
// NOT a disabler. Throws on a lookup failure — callers fail toward today's
// exempt behavior (no enrollment).
async function explicitAutopayDisable(customerRow, database = db) {
  if (!customerRow || customerRow.autopay_enabled === true) return false;
  const lastToggle = await database('autopay_log')
    .where({ customer_id: customerRow.id })
    .whereIn('event_type', ['autopay_enabled', 'autopay_disabled'])
    .orderBy('created_at', 'desc')
    .first('event_type');
  return lastToggle?.event_type === 'autopay_disabled';
}

// A moved existing customer whose card is KEPT but never auto-charged: Auto Pay
// paused (R5) and/or explicitly turned off (both can hold at once). Same accept shape for both: no
// auto-enroll beyond today's pause semantics, no auto-charge, no pay link at
// accept, pay link after the visit, base consent text.
function afterVisitHeld(policy) {
  return !!policy && (policy.autopayPaused === true || policy.autopayDisabled === true);
}

// Under the accept transaction's customer lock (GitHub Codex #5481 r1 P1): the
// resolver judged eligibility from an UNLOCKED snapshot, and billing_mode / the
// pause / an Auto Pay opt-out can move before the converter takes its customer
// lock. Returns true when the LOCKED row no longer matches the cohort the
// preflight policy promised (not eligible, or pause / disable state changed,
// or the accept landed on no existing customer) — the caller aborts the accept
// with a refresh-required 409 so nothing is suppressed, charged or enrolled on
// a stale decision. Fail closed: a lookup error counts as drift.
async function pafExistingDriftUnderLock(trx, { customerId, policy }) {
  if (!policy || policy.afterVisitCard !== true) return false;
  if (!customerId) return true;
  // GitHub Codex #5481 r2 P1: the preflight resolver judged ONE customer
  // (phone-matched / grouped-sibling). The accept transaction re-resolves
  // authoritatively under its own lock and can land on a different profile,
  // whose eligibility / pause / opt-out the booleans below would then be
  // compared against the WRONG policy. The resolver stamps policy.customerId
  // on every after-visit policy; a missing stamp or any mismatch is drift.
  if (!policy.customerId || String(policy.customerId) !== String(customerId)) return true;
  try {
    const row = await trx('customers').where({ id: customerId }).forUpdate().first();
    if (!row) return true;
    if (!pafExistingCustomerEligible(row)) return true;
    const { isPaused } = require('./autopay-eligibility');
    if (isPaused(row) !== (policy.autopayPaused === true)) return true;
    const disabled = await explicitAutopayDisable(row, trx);
    if (disabled !== (policy.autopayDisabled === true)) return true;
    // GitHub Codex #5481 r5 P1: this policy was resolved with NO active Auto
    // Pay (an active one is exempt as autopay_already_active). If another tab
    // turned it on since, the post-commit enrollment would keep THAT method in
    // charge and the first invoice would be charged to a method other than the
    // one this accept authorizes — drift. Fail closed on an unreadable method.
    if (policy.autopayPaused !== true && policy.autopayDisabled !== true) {
      const { customerOnAutopay } = require('./autopay-eligibility');
      if (await customerOnAutopay(row, { db: trx, failClosed: true })) return true;
    }
    // GitHub Codex #5481 r8 P1: a saved-method policy suppresses the first
    // invoice's pay link on the promise that THIS consented card is billed
    // after the visit. Re-run the same lookup under the lock (it must still be
    // the method the policy chose) and row-lock it until commit, so a portal
    // removal cannot take it out from under the accept.
    if (policy.exemptReason === 'saved_method_consented' && policy.savedMethodRowId) {
      const ConsentService = require('./payment-method-consents');
      const live = await ConsentService.findConsentedChargeableCard(customerId, { dbh: trx });
      if (!live || String(live.id) !== String(policy.savedMethodRowId)) return true;
      const reserved = await trx('payment_methods').where({ id: live.id, customer_id: customerId }).forUpdate().first('id');
      if (!reserved) return true;
    }
    return false;
  } catch (err) {
    logger.warn(`[recurring-cof] locked eligibility recheck failed for customer ${customerId} — treating as drift: ${err.message}`);
    return true;
  }
}

// Commercial manual-billing accepts collect nothing at accept, so a policy
// that would capture OR reuse a card for the pay-after-first-visit existing-
// customer cohort is cleared back to the commercial exemption: required:false,
// no saved-method auto-enroll, no consent variant. Required-only policies
// (every other cohort) keep exactly today's behavior. One helper so /data and
// the accept (the only two consumers that apply it) cannot drift (GitHub
// Codex #5481 r1 P1: the saved_method_consented shape escaped the exemption).
function applyCommercialManualBillingExemption(policy, { commercialManualBilling = false } = {}) {
  if (!policy || commercialManualBilling !== true) return policy;
  if (!(policy.required === true || policy.afterVisitCard === true)) return policy;
  policy.required = false;
  policy.exemptReason = 'commercial_manual_billing';
  delete policy.savedMethodRowId;
  delete policy.customerId;
  delete policy.afterVisitCard;
  delete policy.autopayPaused;
  delete policy.autopayDisabled;
  delete policy.silverPlusAutopayRequired;
  return policy;
}

function applyMultiHourOfficeScheduleExemption(policy, { multiHourOfficeSchedule = false } = {}) {
  if (!policy || multiHourOfficeSchedule !== true) return policy;
  if (!(policy.required === true || policy.afterVisitCard === true)) return policy;
  policy.required = false;
  policy.exemptReason = 'multi_hour_office_schedule';
  delete policy.savedMethodRowId;
  delete policy.customerId;
  delete policy.afterVisitCard;
  delete policy.autopayPaused;
  delete policy.autopayDisabled;
  delete policy.silverPlusAutopayRequired;
  return policy;
}

const SILVER_PLUS_TIERS = new Set(['silver', 'gold', 'platinum']);

function parseEstimateDataSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return {};
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

// New Silver (10%), Gold (15%), and Platinum (20%) discounts require AutoPay
// enrollment (owner 2026-12-01). Inspects the combined/quoted tier in strict
// precedence so an explicit lower tier (e.g. Bronze) is not overridden by stale
// nested estimate_data.
function estimateHasSilverPlusDiscount(estimate = {}, membership = null) {
  const est = estimate || {};
  const mem = membership || {};
  const estData = parseEstimateDataSafe(est.estimate_data);
  const snapshot = estData.membershipSnapshot || {};
  const result = estData.result || {};
  const recurring = result.recurring || {};
  const bundle = estData.pricingBundle || {};
  const candidates = [
    mem.tierLabel,
    mem.combinedTier,
    mem.tier,
    est.waveguard_tier,
    est.waveGuardTier,
    snapshot.tierLabel,
    recurring.tier,
    recurring.waveGuardTier,
    bundle.waveGuardTier,
  ];
  for (const raw of candidates) {
    const normalized = String(raw || '').trim().toLowerCase();
    if (normalized) return SILVER_PLUS_TIERS.has(normalized);
  }
  return false;
}

async function resolveSilverPlusExplicitOptOut({
  silverPlusAutopayRequired,
  pausedKept,
  resolvedCustomerId,
  existingCustomerRow,
  disabledKept,
  explicitDisableCheckFailed,
  customerLookupFailed,
  pafExisting,
  isPlanMember,
}) {
  if (!silverPlusAutopayRequired || pausedKept || !resolvedCustomerId) return false;
  if (customerLookupFailed || explicitDisableCheckFailed) return true;
  if (disabledKept) return true;
  if (!existingCustomerRow) return false;
  if (pafExisting && (isPlanMember || pausedKept) && pafExistingCustomerEligible(existingCustomerRow)) {
    return false;
  }
  try {
    return await explicitAutopayDisable(existingCustomerRow);
  } catch (err) {
    logger.warn('[recurring-cof] explicit Auto Pay disable lookup failed for Silver+ guard — demanding fresh consent', { error: err.message });
    return true;
  }
}

async function resolveRecurringCardPolicyForEstimate({
  estimate,
  membership = null,
  treatAsOneTime = false,
  billByInvoice = false,
  paymentMethodPreference = null,
  scheduledServiceId = null,
  useLinkedFallback = true,
} = {}) {
  if (!isRecurringCardOnFileEnabled()) {
    return { enforced: false, required: false, exemptReason: 'feature_disabled' };
  }
  if (treatAsOneTime) {
    return { enforced: true, required: false, exemptReason: 'one_time_card_hold_lane' };
  }
  if (billByInvoice) {
    return { enforced: true, required: false, exemptReason: 'invoice_mode' };
  }
  if (paymentMethodPreference === 'prepay_annual' && !isPrepayCardAndChargeEnabled()) {
    // Legacy carve-out only — see isPrepayCardAndChargeEnabled. With the
    // gate ON, prepay continues into the customer-dependent exemptions
    // below (plan member / payer-billed / autopay-active / saved-method)
    // exactly like a per-application accept.
    return { enforced: true, required: false, exemptReason: 'prepay_annual' };
  }

  // Customer-dependent exemptions need the customer accept will actually
  // land on. Sent estimates often carry only customer_phone — the accept
  // transaction phone-matches an existing profile — so run the SAME
  // unambiguous match here (Codex #2680 r3): an existing customer with an
  // enrollment-qualified saved card or active Auto Pay must not be forced
  // through a fresh SetupIntent (auto-satisfy contract, spec §3.2). A
  // failed lookup keeps the card required (fail toward protection).
  const { customerId: resolvedCustomerId } = await resolveProspectiveAcceptCustomer(estimate);

  // Existing plan customer — snapshot first, then the LIVE fallback the
  // deposit resolver uses (legacy customer-linked estimates have no
  // membershipSnapshot). A failed live check keeps the card required.
  let isPlanMember = !!membership?.isExistingCustomer;
  if (resolvedCustomerId) {
    try {
      // An auto-derived tier LABEL (waveguard_tier_source = 'auto') has no
      // established membership billing or saved-card protection — it must
      // not waive the card-on-file capture gate (Codex #3011 r8 P1). Live
      // provenance overrides the frozen membershipSnapshot too (Codex r9):
      // an estimate saved after the auto-stamp freezes
      // isExistingCustomer: true, and that snapshot must not skip the
      // SetupIntent for a label-only customer.
      // Fail-CLOSED (Codex r10 P1): anything except a verified 'not_label'
      // — including 'unknown' from a lookup error or a pre-migration schema
      // — keeps the SetupIntent required.
      const { tierLabelStatus } = require('./self-booking-plan-sync');
      const labelOnly = (await tierLabelStatus(resolvedCustomerId)) !== 'not_label';
      if (labelOnly) {
        isPlanMember = false;
      } else if (!isPlanMember) {
        const { loadExistingRecurringQualifyingRows } = require('./waveguard-existing-services');
        const rows = await loadExistingRecurringQualifyingRows(db, resolvedCustomerId);
        isPlanMember = Array.isArray(rows) && rows.length > 0;
      }
    } catch (err) {
      logger.warn('[recurring-cof] live plan-customer check failed — card stays required', { error: err.message });
    }
  }
  // The plan-member exemption is decided AFTER the payer and Auto Pay checks
  // below: an existing member already on Auto Pay must classify as
  // `autopay_already_active` (the completion auto-charge lane) — returning
  // `existing_plan_customer` first put every member's second accept on the
  // pay-link path, so a per-application member with a card on file got a
  // due-today invoice texted and emailed instead of the visit charging their
  // card after the tech completed it (prod incident 2026-09-18). The payer
  // check stays ahead of the Auto Pay check for the same reason it does for
  // non-members: a payer-billed invoice is never auto-charged at completion,
  // so it must not be held from delivery either.

  // PR-B (GATE_PAF_EXISTING_CUSTOMERS, owner ruling 2026-09-30/10-01): an
  // existing customer adding a service saves/uses a card and pays AFTER the
  // visit, so the two exemptions that put them on the pay-link-at-accept path
  // (`autopay_paused`, `existing_plan_customer`) are skipped below. Read at
  // call time. `existingCustomerRow` is the live customers row the Auto Pay
  // check loads; null (lookup failed / customer unresolved) keeps today's
  // exemptions — the sub-gate only ever moves a customer we positively
  // classified as eligible (see pafExistingCustomerEligible).
  // A prepay_annual accept is never moved (GitHub Codex #5481 r1 P1/P2): with
  // GATE_PREPAY_CARD_AND_CHARGE on, a prepay preference reaches this point and
  // widening it would put an existing member into the in-lane prepay
  // charge-at-accept plan (immediate 12-month charge, refused for paused
  // customers). Prepay resolves exactly as today.
  const silverPlusAutopayRequired = estimateHasSilverPlusDiscount(estimate, membership);
  const pafExisting = require('../config/feature-gates').pafExistingCustomersLive()
    && paymentMethodPreference !== 'prepay_annual';
  let existingCustomerRow = null;

  let pausedKept = false;
  let disabledKept = false;
  let explicitDisableCheckFailed = false;
  let customerLookupFailed = false;
  if (resolvedCustomerId) {
    // Payer-billed: match the eventual invoice's payer precedence
    // (scheduled_services.payer_id ?? customers.payer_id), scoped to the
    // appointment actually being accepted when the caller resolved one.
    // throwOnError — resolveForInvoice is fail-soft by default (returns
    // self-pay on a lookup outage), which would require + capture + enroll
    // the homeowner's card for a payer-billed account. An uncertain payer
    // state EXEMPTS the card instead (Codex #2668 round-4 P1).
    try {
      const PayerService = require('./payer');
      let linkedSsId = scheduledServiceId ? String(scheduledServiceId) : null;
      if (!linkedSsId && useLinkedFallback) {
        try {
          const gates = require('../routes/estimate-public');
          const appt = typeof gates.findLinkedUpcomingAppointment === 'function'
            ? await gates.findLinkedUpcomingAppointment(estimate)
            : null;
          linkedSsId = appt?.id ? String(appt.id) : null;
        } catch { /* scope narrowing only — customer-default still checked below */ }
      }
      const resolved = await PayerService.resolveForInvoice({ customerId: resolvedCustomerId, scheduledServiceId: linkedSsId, throwOnError: true });
      if (resolved?.payerId) {
        return { enforced: true, required: false, exemptReason: 'payer_billed' };
      }
    } catch (err) {
      logger.warn('[recurring-cof] payer check failed — exempting card capture (never risk enrolling the wrong party)', { error: err.message });
      return { enforced: true, required: false, exemptReason: 'payer_check_uncertain' };
    }

    // Already protected: enrolled AND a chargeable method in charge.
    try {
      const { customerOnAutopay, isPaused } = require('./autopay-eligibility');
      const customer = await db('customers').where({ id: resolvedCustomerId }).first();
      existingCustomerRow = customer || null;
      // An ACTIVE autopay pause is the customer's explicit "don't
      // auto-charge" (Codex #3492 r12): without this check the paused
      // cohort fell through to saved_method_consented, the UI promised a
      // charge-at-confirm, and the in-lock Auto Pay guard then
      // deterministically refused AFTER the acceptance committed —
      // reverting every such accept to the pay-link fallback it was never
      // told about. Classify them OUT of the auto-satisfy lane entirely:
      // no capture demanded (asking a paused customer to save a card for
      // auto-charging contradicts the pause), invoices stay on the normal
      // payable path.
      // PR-B owner ruling R5 (paused Auto Pay): an eligible paused customer
      // is NOT classified out of the lane — they fall through to the
      // saved-method / capture checks below so the accept KEEPS a card on
      // file, with the invoice attached to the visit and no pay link at
      // accept. The pause itself is never lifted: enrollConsentedMethod does
      // not touch autopay_paused_until, and customerOnAutopay() stays false
      // while it stands, so the completion auto-charge rail
      // (complete-scheduled-service.js `customerAutopayActive` + the
      // charge-boundary re-check) does not charge and the completion SMS
      // carries the normal pay link.
      if (customer && isPaused(customer)) {
        if (!(pafExisting && pafExistingCustomerEligible(customer))) {
          return { enforced: true, required: false, exemptReason: 'autopay_paused' };
        }
        pausedKept = true;
      }
      // PR-B: an eligible plan member who explicitly turned Auto Pay OFF is held
      // exactly like the paused cohort — the card is kept/captured but NEVER
      // enrolled (autopay_enabled stays false: the opt-out is not undone by an
      // add-on accept) and never auto-charged. A failed read keeps today's
      // exemption (existingCustomerRow cleared below).
      // Independent of the pause (pre-push audit P1): a customer can be BOTH
      // paused and opted out (the in-charge card detached during a pause
      // disables Auto Pay without clearing the pause), and enrolling the
      // replacement card would re-arm automatic charges when the pause ends.
      // Both markers are kept.
      if (pafExisting && (isPlanMember || pausedKept) && customer && pafExistingCustomerEligible(customer)) {
        try {
          disabledKept = await explicitAutopayDisable(customer);
        } catch (err) {
          explicitDisableCheckFailed = true;
          logger.warn('[recurring-cof] explicit Auto Pay disable lookup failed — keeping today\'s exemption', { error: err.message });
          // Fail closed to today's behavior: a paused customer keeps the
          // autopay_paused exemption (a paused NON-member has no plan-member
          // exemption below to fall back on, and would otherwise reach capture
          // with no held marker), a plan member keeps existing_plan_customer.
          if (pausedKept) return { enforced: true, required: false, exemptReason: 'autopay_paused' };
          existingCustomerRow = null;
        }
      }
      if (!pausedKept && !disabledKept && customer && await customerOnAutopay(customer)) {
        return { enforced: true, required: false, exemptReason: 'autopay_already_active' };
      }
    } catch (err) {
      customerLookupFailed = true;
      logger.warn('[recurring-cof] autopay-active check failed — card stays required', { error: err.message });
    }
  }

  const silverPlusExplicitOptOut = await resolveSilverPlusExplicitOptOut({
    silverPlusAutopayRequired,
    pausedKept,
    resolvedCustomerId,
    existingCustomerRow,
    disabledKept,
    explicitDisableCheckFailed,
    customerLookupFailed,
    pafExisting,
    isPlanMember,
  });

  // Existing plan member NOT on Auto Pay: no capture demanded, invoices stay
  // on the normal payable path unless a Silver+ discount requires AutoPay.
  // Deliberately ahead of the saved-method auto-satisfy below — a member who
  // saved a card without enrolling is not enrolled into Auto Pay by a later
  // Bronze accept.
  // PR-B: under the sub-gate an ELIGIBLE existing plan customer is not exempt
  // — they fall into the card-required lane (saved-method auto-satisfy, else
  // capture) exactly like a new self-pay accept: invoice attached to the
  // visit, no pay link at accept, charged after the visit.
  const convertedExisting = pafExisting && existingCustomerRow
    && (isPlanMember || pausedKept) && pafExistingCustomerEligible(existingCustomerRow)
    && !silverPlusExplicitOptOut;
  if (isPlanMember && !convertedExisting && !silverPlusAutopayRequired) {
    return { enforced: true, required: false, exemptReason: 'existing_plan_customer' };
  }
  // Marker the accept / data route read: consent variant after_visit_card and
  // the "billed after your first visit" copy apply to exactly this cohort.
  const convertedMarker = convertedExisting
    ? {
      afterVisitCard: true,
      // The customer these eligibility booleans were judged against — the
      // accept transaction's locked recheck must land on the SAME profile.
      customerId: resolvedCustomerId,
      ...(pausedKept ? { autopayPaused: true } : {}),
      ...(disabledKept ? { autopayDisabled: true } : {}),
    }
    : {};
  const silverPlusMarker = silverPlusAutopayRequired ? { silverPlusAutopayRequired: true } : {};

  if (resolvedCustomerId && !silverPlusExplicitOptOut) {
    // Auto-satisfy (spec §3.2: existing customers with a saved card are
    // never re-asked): a saved CARD carrying an enrollment-qualifying v8+
    // consent skips capture, and the accept enrolls THAT method post-commit
    // (savedMethodRowId) — identical protection to a fresh capture. Lookup
    // failure keeps the card required (fail toward protection).
    try {
      const ConsentService = require('./payment-method-consents');
      const savedCard = await ConsentService.findConsentedChargeableCard(resolvedCustomerId);
      if (savedCard) {
        return {
          enforced: true,
          required: false,
          exemptReason: 'saved_method_consented',
          savedMethodRowId: savedCard.id,
          // The method belongs to THIS customer; the accept honors it only
          // when its own resolved customer is the same one.
          customerId: resolvedCustomerId,
          ...convertedMarker,
          ...silverPlusMarker,
        };
      }
    } catch (err) {
      logger.warn('[recurring-cof] saved-method check failed — card stays required', { error: err.message });
    }
  }

  return { enforced: true, required: true, exemptReason: null, ...convertedMarker, ...silverPlusMarker };
}

// Mint the SetupIntent that captures the Auto Pay card for a recurring accept.
// Deterministic idempotency key per (estimate, generation), so reopening the
// capture step within Stripe's idempotency window replays the SAME intent
// instead of stacking them; a succeeded replay short-circuits in the modal
// (retrieveSetupIntent → onSuccess). This module is stateless (no hold-row
// generation counter), so a TERMINAL-without-success replay (canceled — e.g.
// abandoned and swept) self-heals by walking the generation salt forward until
// Stripe returns a confirmable or succeeded intent (Codex #2668 P2: a fixed
// key would replay the dead intent for the whole idempotency window). Returns
// { clientSecret, setupIntentId } or null when Stripe isn't configured.
const MAX_SETUP_INTENT_GENERATIONS = 5;

// Tender family for the accept capture (GATE_ACCEPT_ACH_CAPTURE, owner ruling
// 2026-09-01). card_or_bank only while the gate is on AND the estimate's
// customer (if any) has no unhealthy ACH state — the same precheck the pay
// page's capture-setup runs: enrollConsentedMethod refuses a bank target
// while customers.ach_status is needs_verification/suspended, so offering the
// bank tab there would capture a method the enrollment then rejects. A
// lookup failure fails toward card (the tender the accept gate always
// accepts). The customer is the one the accept will LAND on — an unlinked
// estimate is phone-matched exactly like the accept transaction (pre-push
// Codex P1: judging only estimate.customer_id let an existing customer with
// a suspended bank slip through as "new"). Genuinely new customer →
// card_or_bank.
// `database` lets a caller holding a transaction keep these reads on its
// pinned connection (GitHub Codex #4144 r2 P2: a replacement waiting on the
// estimate row lock must not also wait on the pool for a second
// connection), including the phone-match fallback in estimate-public.
async function resolveRecurringCaptureTender(estimate, database = db) {
  if (require('../config/feature-gates').gates.acceptAchCapture !== true) return 'card';
  const { customerId, lookupFailed } = await resolveProspectiveAcceptCustomer(estimate, database);
  if (lookupFailed) return 'card';
  if (!customerId) return 'card_or_bank';
  try {
    const row = await database('customers').where({ id: customerId }).first('ach_status');
    if (row?.ach_status && row.ach_status !== 'active') return 'card';
    return 'card_or_bank';
  } catch (err) {
    logger.warn(`[recurring-cof] ach_status precheck failed for customer ${customerId} — card-only capture: ${err.message}`);
    return 'card';
  }
}

// Live read of a minted/replayed intent (payment_method expanded so a
// succeeded replay's tender resolves without a second call). An idempotent
// replay returns the ORIGINAL create response — status and metadata as they
// were at mint, never what has happened since (pre-push Codex P1 on
// #4144) — so every judgement runs on this, never on the create body.
async function readLiveSetupIntent(setupIntentId) {
  return StripeService.retrieveSetupIntent(setupIntentId, { expand: ['payment_method'] });
}

// The capture UI's contract for one usable (non-canceled, non-retired)
// intent. A SUCCEEDED replay already holds a payment method the customer
// will not re-enter — the UI must render the consent for THAT tender
// (Codex #3723 r1 P1: a bank captured earlier must not sit under a card
// authorization), resolved here where the secret key can.
async function shapeCaptureIntent(setupIntent, paymentMethodType) {
  let capturedMethodType = null;
  if (setupIntent.status === 'succeeded' && setupIntent.payment_method) {
    const pm = setupIntent.payment_method;
    try {
      capturedMethodType = typeof pm === 'object' && pm?.type
        ? pm.type
        : (await StripeService.retrievePaymentMethod(typeof pm === 'string' ? pm : pm.id))?.type || null;
    } catch (err) {
      logger.warn(`[recurring-cof] captured method type lookup failed for replayed intent ${setupIntent.id}: ${err.message}`);
    }
  }
  const fg = require('../config/feature-gates');
  const walletCardSave = typeof fg.walletCardSaveLive === 'function' && fg.walletCardSaveLive();
  return {
    clientSecret: setupIntent.client_secret,
    setupIntentId: setupIntent.id,
    // The capture UI keys its heading/consent copy on this — the Payment
    // Element only shows a bank tab when the intent allows it.
    paymentMethodTypes: paymentMethodType === 'card_or_bank' ? ['card', 'us_bank_account'] : ['card'],
    // Non-null only for a succeeded replay: the tender already on the
    // intent, so the UI initializes its consent to it.
    capturedMethodType,
    ...(walletCardSave ? { walletCardSave: true } : {}),
  };
}

// A RETIRED intent points at its replacement (`metadata.replaced_by`, set by
// replaceRecurringCardIntent). Follow the chain to the live head so a
// deterministic replay of the first capture lands on whatever the customer
// replaced it with — unbounded replacements, no local counter. Returns the
// first non-retired intent, or null when the chain is broken (a stamp that
// never landed) or ends canceled — the caller then walks the generation
// salt as it always did.
async function followReplacementChain(setupIntent) {
  return followSetupIntentReplacementChain(setupIntent, readLiveSetupIntent);
}

async function createRecurringCardSetupIntentForEstimate(estimate, database = db) {
  const paymentMethodType = await resolveRecurringCaptureTender(estimate, database);
  for (let generation = 0; generation < MAX_SETUP_INTENT_GENERATIONS; generation += 1) {
    const created = await StripeService.createRecurringCardSetupIntent({ estimateId: estimate.id, generation, paymentMethodType });
    if (!created) return null;
    let setupIntent;
    try {
      setupIntent = await readLiveSetupIntent(created.id);
    } catch (err) {
      // Fail closed (no capture offered) rather than judge a stale body.
      logger.warn(`[recurring-cof] live SetupIntent read failed after mint ${created.id}: ${err.message}`);
      return null;
    }
    if (!setupIntent) return null;
    if (setupIntent.status === 'canceled') continue;
    // A RETIRED replay: the customer replaced that capture — hand back its
    // live replacement instead. A broken chain falls through to the next
    // generation (the pre-replacement behavior for a dead replay).
    if (isRetiredSetupIntent(setupIntent)) {
      let head = null;
      try {
        head = await followReplacementChain(setupIntent);
      } catch (err) {
        logger.warn(`[recurring-cof] replacement chain read failed from ${setupIntent.id}: ${err.message}`);
        return null;
      }
      // A replacement was minted under the tender policy of ITS moment; a
      // head whose tender family no longer matches (bank-capable after the
      // ACH gate closed, or card-only after it opened) is treated like a
      // dead replay — the next generation's key is tender-salted, so it
      // mints a compatible intent instead of advertising ['card'] over a
      // bank the accept would refuse (pre-push Codex P1 r3).
      if (!head || !intentTenderMatches(head, paymentMethodType)) continue;
      return shapeCaptureIntent(head, paymentMethodType);
    }
    return shapeCaptureIntent(setupIntent, paymentMethodType);
  }
  logger.error(`[recurring-cof] exhausted SetupIntent generations for estimate ${estimate.id} — all replays terminal`);
  return null;
}

// Does a live intent's tender family match what the current policy would
// mint? (The generation keys are salted by this, so only a replacement
// chain head can drift.)
function intentTenderMatches(setupIntent, paymentMethodType) {
  const bankAllowed = paymentMethodType === 'card_or_bank';
  // A SUCCEEDED head is judged by what it actually captured, the same way
  // the accept gate judges it (GitHub Codex #4144 r1 P2): a card saved on a
  // bank-capable intent is still a valid card after the ACH gate closes —
  // skipping it would make the customer re-enter a card already on file.
  // Only a captured bank is refused under a card-only policy.
  if (setupIntent?.status === 'succeeded' && setupIntent.payment_method) {
    const pm = setupIntent.payment_method;
    const capturedType = typeof pm === 'object' ? pm?.type : null;
    if (capturedType === 'card') return true;
    if (capturedType === 'us_bank_account') return bankAllowed;
  }
  // An unfinished intent (or a capture whose tender could not be read)
  // must match the family exactly — it still decides what can be saved.
  const bankCapable = Array.isArray(setupIntent?.payment_method_types)
    && setupIntent.payment_method_types.includes('us_bank_account');
  return bankCapable === bankAllowed;
}

// Retirement stamps (`retired` / `replaced_by`) live on the intent in Stripe
// — see ./setup-intent-replacement.js — so the accept gate and the mint
// agree without a local row.
// The intent's metadata pins it to THIS estimate as a recurring card-on-file
// capture (a one-time HOLD intent must never satisfy the accept gate —
// different consent, different semantics).
function recurringCardIntentBelongsToEstimate(setupIntent, estimateId) {
  return !!setupIntent
    && setupIntent.metadata?.purpose === 'estimate_recurring_card'
    && String(setupIntent.metadata?.estimate_id) === String(estimateId);
}

// A live-retrieved SetupIntent counts only when Stripe says it succeeded, it
// carries a saved payment_method, it belongs to this estimate, AND the
// customer has not retired it in favour of another payment method.
function recurringCardIntentMatchesEstimate(setupIntent, estimateId) {
  return recurringCardIntentBelongsToEstimate(setupIntent, estimateId)
    && setupIntent.status === 'succeeded'
    && !isRetiredSetupIntent(setupIntent)
    && !!setupIntent.payment_method;
}

// "Use a different payment method" after a capture already succeeded: the
// deterministic idempotency key replays the succeeded intent on every reopen
// and refresh, and Stripe will not cancel a succeeded SetupIntent, so without
// this the first tender saved is the only one the accept can ever enroll
// (customer report 2026-09-08: a credit card saved, then no way to switch to
// a bank account to avoid the surcharge). Order matters: the replacement is
// MINTED FIRST (keyed on the retired id — unbounded, and re-requesting the
// same replacement replays the same fresh intent), and only then is the old
// intent stamped retired + `replaced_by` in Stripe, so a mint failure leaves
// the customer's saved method untouched and usable. The accept gate refuses
// the retired id from then on; the deterministic mint follows `replaced_by`
// to the live capture. Only an intent pinned to THIS estimate can be
// replaced (an echoed foreign id is a mismatch). An intent that is not a
// succeeded capture has nothing to retire — the customer can still pick any
// tender inside it — so the ordinary mint is returned. Returns
// { ok, intent } or { ok: false, reason }.
async function replaceRecurringCardIntent({ estimate, setupIntentId }) {
  if (!setupIntentId) return { ok: false, reason: 'no_setup_intent' };
  let current = null;
  try {
    current = await readLiveSetupIntent(setupIntentId);
  } catch (err) {
    // An id Stripe has never heard of is a client error, not an outage
    // (GitHub Codex #4144 r1): keep the route's documented 400 for a
    // foreign/unknown id and reserve 503 for a genuine Stripe failure.
    if (isStripeResourceMissing(err)) return { ok: false, reason: 'intent_mismatch' };
    logger.warn('[recurring-cof] replace: live SetupIntent lookup failed', { error: err.message });
    return { ok: false, reason: 'verification_failed' };
  }
  if (!recurringCardIntentBelongsToEstimate(current, estimate.id)) {
    return { ok: false, reason: 'intent_mismatch' };
  }
  // Serialized with the accept on the estimate ROW LOCK (pre-push Codex P1
  // r3): the accept's first write is a guarded UPDATE of this row that
  // holds the lock to commit, and it re-reads the intent live under that
  // lock (verifyRecurringCardIntentUnderLock). So either the retirement
  // commits first and the accept 402s on it, or the accept commits first
  // and this sees `accepted` and retires nothing. Read-only on the row —
  // an UPDATE here would move updated_at and 409 the accept's CAS. EVERY
  // outcome takes the lock (GitHub Codex #4144 r1 P0): a stale tab
  // retrying with an already-retired or unfinished intent must not mint a
  // fresh capture — or record a checkout step — for an estimate another
  // tab has accepted in the meantime.
  return db.transaction(async (trx) => {
    // The locked read carries every column the route's accept-active gate
    // judges (GitHub Codex #4144 r2 P0): a decline, expiry, archive or
    // linkage invalidation that landed after the route's pre-read is a
    // terminal state under which nothing may be minted or retired.
    const row = await trx('estimates').where({ id: estimate.id }).forUpdate()
      .first('id', 'status', 'accepted_at', 'archived_at', 'expires_at', 'estimate_data');
    if (!row) return { ok: false, reason: 'intent_mismatch' };
    if (row.status === 'accepted' || row.accepted_at) return { ok: false, reason: 'estimate_accepted' };
    const gates = require('../routes/estimate-public');
    // Fail closed if the predicate is ever unavailable — a money path.
    if (typeof gates.isEstimateAcceptActive !== 'function' || !gates.isEstimateAcceptActive(row)) {
      return { ok: false, reason: 'estimate_inactive' };
    }
    if (current.status !== 'succeeded' || isRetiredSetupIntent(current)) {
      const intent = await createRecurringCardSetupIntentForEstimate(estimate, trx);
      return intent ? { ok: true, intent, retired: false } : { ok: false, reason: 'mint_failed' };
    }
    const paymentMethodType = await resolveRecurringCaptureTender(estimate, trx);
    let replacement = null;
    try {
      const created = await StripeService.createRecurringCardSetupIntent({ estimateId: estimate.id, paymentMethodType, replacing: current.id });
      replacement = created ? await readLiveSetupIntent(created.id) : null;
    } catch (err) {
      logger.warn(`[recurring-cof] replace: replacement mint failed for ${current.id}`, { error: err.message });
      return { ok: false, reason: 'mint_failed' };
    }
    // The replacement key is deterministic per retired id, so a replay that
    // has itself been retired or canceled cannot be offered — nothing is
    // retired in that case and the customer keeps the saved method.
    if (!replacement || replacement.status === 'canceled' || isRetiredSetupIntent(replacement)) {
      return { ok: false, reason: 'mint_failed' };
    }
    try {
      await StripeService.retireSetupIntent(current.id, { replacedBy: replacement.id });
    } catch (err) {
      logger.warn(`[recurring-cof] replace: retire stamp failed for ${current.id}`, { error: err.message });
      return { ok: false, reason: 'retire_failed' };
    }
    logger.info(`[recurring-cof] retired succeeded SetupIntent ${current.id} for estimate ${estimate.id} → replaced by ${replacement.id} (customer chose a different payment method)`);
    return { ok: true, intent: await shapeCaptureIntent(replacement, paymentMethodType), retired: true };
  });
}

// Provenance for a capture minted under the PR-B after-visit flow (r3 pre-push
// P0): an abandoned / orphaned intent must never be recovered as a legacy
// capture once the sub-gate (or the policy) moves, whatever the next accept
// carries. The stamp rides the intent's Stripe metadata; the recovery refuses
// an UNBOUND intent that carries it. ok:false = Stripe could not confirm, and
// the mint route then offers no capture (fail closed).
async function markAfterVisitCaptureIntent(setupIntentId) {
  if (!setupIntentId) return { ok: false, reason: 'no_setup_intent' };
  try {
    await StripeService.markSetupIntentAfterVisit(setupIntentId);
  } catch (err) {
    logger.warn(`[recurring-cof] after-visit provenance stamp failed for ${setupIntentId}`, { error: err.message });
    return { ok: false, reason: 'stamp_failed' };
  }
  return { ok: true };
}

// An accept refused because the live policy no longer expects the capture the
// tab made (CONSENT_VARIANT_STALE) leaves that SetupIntent succeeded in Stripe
// and unbound. Retire it so no later recovery can treat it as a legacy capture
// (the setup_intent.succeeded recovery live-reads an unbound intent and skips a
// retired one) — durable whichever way the policy moved (gate off, saved method
// landed, exemption). Only an intent that belongs to THIS estimate is touched
// (a crafted id must not retire another estimate's capture); an unknown /
// foreign / already-retired / canceled intent needs nothing. ok:false only when
// Stripe could not confirm — the caller fails closed.
async function retireOrphanedCaptureIntent({ estimate, setupIntentId }) {
  if (!setupIntentId) return { ok: true, retired: false };
  let current = null;
  try {
    current = await readLiveSetupIntent(setupIntentId);
  } catch (err) {
    if (isStripeResourceMissing(err)) return { ok: true, retired: false };
    logger.warn('[recurring-cof] orphaned-capture lookup failed', { error: err.message });
    return { ok: false, reason: 'verification_failed' };
  }
  if (!current) return { ok: false, reason: 'verification_failed' };
  if (!recurringCardIntentBelongsToEstimate(current, estimate.id)
    || current.status === 'canceled'
    || isRetiredSetupIntent(current)) {
    return { ok: true, retired: false };
  }
  try {
    await StripeService.retireSetupIntent(current.id);
  } catch (err) {
    logger.warn(`[recurring-cof] orphaned-capture retire failed for ${current.id}`, { error: err.message });
    return { ok: false, reason: 'retire_failed' };
  }
  logger.info(`[recurring-cof] retired orphaned SetupIntent ${current.id} for estimate ${estimate.id} — accept refused it (policy no longer expects a capture)`);
  return { ok: true, retired: true };
}

// In-transaction re-check of the verified intent under the accept's row lock
// (pre-push Codex P1 r3): the pre-transaction verify can be a moment stale —
// a replacement from another tab/request retires the intent between that
// verify and the commit, and the enrollment would save the retired method.
// Same lock the replacement takes, so the two are serialized. True when the
// intent is still a live succeeded capture; a read failure fails closed.
async function verifyRecurringCardIntentUnderLock({ setupIntentId }) {
  if (!setupIntentId) return false;
  try {
    const setupIntent = await StripeService.retrieveSetupIntent(setupIntentId);
    return !!setupIntent && setupIntent.status === 'succeeded' && !isRetiredSetupIntent(setupIntent);
  } catch (err) {
    logger.warn('[recurring-cof] in-lock SetupIntent re-check failed — refusing', { error: err.message });
    return false;
  }
}

// Accept GATE (pre-commit): live-verify the named SetupIntent WITHOUT writing.
// Trust is re-derived from Stripe, never the client. Stateless — the client
// echoes the id (or the 3DS redirect param restores it); there is no pending
// row to fall back on, and a lost id simply re-opens the capture modal, where
// the deterministic idempotency key replays the already-succeeded intent.
async function verifyRecurringCardIntent({ estimate, setupIntentId }) {
  if (!setupIntentId) return { ok: false, reason: 'no_setup_intent' };
  let setupIntent = null;
  try {
    setupIntent = await StripeService.retrieveSetupIntent(setupIntentId);
  } catch (err) {
    logger.warn('[recurring-cof] live SetupIntent verification failed', { error: err.message });
    return { ok: false, reason: 'verification_failed' };
  }
  if (!recurringCardIntentMatchesEstimate(setupIntent, estimate.id)) {
    return { ok: false, reason: 'intent_mismatch' };
  }
  const pm = setupIntent.payment_method;
  const paymentMethodId = typeof pm === 'string' ? pm : pm.id;
  // Kill-switch at the trust boundary (pre-push Codex P1): an intent minted
  // card_or_bank while GATE_ACCEPT_ACH_CAPTURE was on stays confirmable
  // after the gate flips off, and a customer's ACH state can turn unhealthy
  // between mint and accept. Re-resolve the tender NOW and refuse a bank
  // method the current policy would not have offered — the accept then 402s
  // RECURRING_CARD_REQUIRED and the client re-mints a card-only intent.
  const bankPossible = Array.isArray(setupIntent.payment_method_types)
    && setupIntent.payment_method_types.includes('us_bank_account');
  // The captured tender rides the verification result so the accept
  // transaction can re-judge a bank under its customer lock (Codex #3723
  // r3 P1). Card-only intents can only hold a card.
  let methodType = 'card';
  if (bankPossible) {
    methodType = typeof pm === 'string' ? null : pm.type;
    if (!methodType) {
      try {
        methodType = (await StripeService.retrievePaymentMethod(paymentMethodId))?.type || null;
      } catch (err) {
        logger.warn('[recurring-cof] captured payment method lookup failed', { error: err.message });
        return { ok: false, reason: 'verification_failed' };
      }
    }
    // Unknown type on a bank-capable intent fails closed too.
    if (methodType !== 'card' && (await resolveRecurringCaptureTender(estimate)) !== 'card_or_bank') {
      logger.warn(`[recurring-cof] bank method refused at accept for estimate ${estimate.id} — tender no longer offered`);
      return { ok: false, reason: 'bank_not_allowed' };
    }
  }
  return {
    ok: true,
    paymentMethodId,
    setupIntentId: setupIntent.id,
    methodType: methodType || 'unknown',
  };
}

// In-transaction re-judgement of a captured BANK tender against the customer
// the accept actually landed on, under that customer's lock (Codex #3723 r3
// P1): the pre-transaction verify judged a prospective customer, and the
// ACH state (or the resolved customer itself, via a grouped sibling) can
// move before commit. Returns true when the bank may proceed; a lookup
// failure fails closed (false). Card tenders are always allowed.
async function bankTenderAllowedUnderLock(trx, { customerId, methodType }) {
  if (methodType === 'card') return true;
  // Anything that is not provably a card (a bank, or an unresolved type on a
  // bank-capable intent) is judged as a bank — fail closed.
  if (methodType !== 'us_bank_account') return false;
  if (require('../config/feature-gates').gates.acceptAchCapture !== true) return false;
  if (!customerId) return false;
  try {
    // FOR UPDATE (Codex #3723 r4 P1): the ACH-failure webhook writes
    // ach_status in its own transaction — a plain read could see the
    // pre-failure value and commit a bank the post-commit enrollment then
    // refuses. The row lock serializes this judgement behind that write.
    const row = await trx('customers').where({ id: customerId }).forUpdate().first('ach_status');
    return !(row?.ach_status && row.ach_status !== 'active');
  } catch (err) {
    logger.warn(`[recurring-cof] in-lock ach_status recheck failed for customer ${customerId} — refusing bank: ${err.message}`);
    return false;
  }
}

// Post-commit: attach the captured card + record consent + enroll in Auto Pay.
// Runs the same idempotent save → consent → enrollment sequence as the pay
// page's /setup-complete, so the enrollment semantics can't drift between
// save surfaces. Best-effort by design: the accept (and its verified deposit)
// stands either way — a failure here parks an exception for the office
// (hands-off, exception-based) instead of blocking the booking.
async function completeRecurringCardEnrollment({
  customerId,
  stripePaymentMethodId,
  setupIntentId,
  estimateId,
  ip = null,
  userAgent = null,
  // Visit scope for the enrollment's in-lock payer check (Codex #3395
  // r13 P1): the accept-path policy resolver admits self_pay_override
  // visits on payer-billed accounts — the enrollment must judge at the
  // same scope or it refuses on the account payer.
  scheduledServiceId = null,
  // 'prepay_card' for in-lane annual-prepay accepts: the capture UI rendered
  // the prepay authorization (immediate 12-month charge), so the recorded
  // snapshot must be that same variant.
  consentVariant = null,
  // When the customer actually authorized (recovery paths pass the job's
  // acceptance timestamp — Codex r16): enrollConsentedMethod refuses with
  // opted_out_after_authorization when the customer disabled Auto Pay
  // AFTER this moment, so a delayed recovery never silently re-enables a
  // revoked authorization.
  authorizedAt = null,
  // PR-B: an eligible member who explicitly turned Auto Pay off keeps the
  // card on file (saved + base consent recorded) but is NOT enrolled — the
  // opt-out stands, nothing auto-charges.
  skipEnrollment = false,
  // { text, version } — the exact authorization the accept recorded as shown
  // (estimate_data.acceptedRecurringCardConsent). When present it is recorded
  // verbatim instead of re-deriving today's copy, so a recovery that runs
  // after a copy change never records wording the customer did not see.
  renderedConsent = null,
}) {
  if (!customerId || !stripePaymentMethodId) return { enrolled: false, reason: 'missing_args' };
  try {
    // Idempotent save: stripe_payment_method_id is unique — a retry after a
    // partial first attempt must continue with the existing row.
    let saved = await db('payment_methods').where({ stripe_payment_method_id: stripePaymentMethodId }).first();
    if (saved && String(saved.customer_id) !== String(customerId)) {
      logger.warn(`[recurring-cof] pm ownership mismatch: pm ${stripePaymentMethodId} belongs to ${saved.customer_id}, accept customer ${customerId}`);
      await alertEnrollmentNeedsReview({ customerId, estimateId, reason: 'pm_ownership_mismatch' });
      return { enrolled: false, reason: 'pm_ownership_mismatch' };
    }
    if (!saved) {
      saved = await StripeService.savePaymentMethod(customerId, stripePaymentMethodId, {
        enableAutopay: false,
        // enrollConsentedMethod owns the default decision (claims it only
        // when no healthy method is already in charge).
        makeDefault: false,
      });
    }
    const ConsentService = require('./payment-method-consents');
    // ENROLLMENT-scoped check (Codex #2680 r6 P1): a hold-only
    // estimate_card_hold row on this pm passes the plain version check but
    // only ever authorized that visit's charges — the estimate_accept row
    // IS the audit artifact for recurring Auto Pay, so it must be recorded
    // unless a real save-and-charge consent already exists. A VARIANT
    // consent (prepay immediate charge) is checked against its own snapshot
    // (Codex r5 P1): an older future-invoice consent must not suppress the
    // immediate-charge authorization the prepay checkbox rendered.
    const rendered = renderedConsent?.text && renderedConsent?.version ? renderedConsent : null;
    const consentAlreadyRecorded = (consentVariant || rendered)
      ? await ConsentService.hasConsentSnapshotForVariant(customerId, stripePaymentMethodId, { methodType: saved?.method_type || 'card', variant: consentVariant, ...(rendered ? { text: rendered.text } : {}), ...(authorizedAt ? { since: authorizedAt } : {}) })
      : await ConsentService.hasEnrollmentScopedConsent(customerId, stripePaymentMethodId);
    if (!consentAlreadyRecorded) {
      // The capture modal rendered the locked v8 card consent verbatim
      // (checkbox-gated) before confirmSetup — this row is the faithful
      // record of what the customer agreed to.
      await ConsentService.recordConsent({
        customerId,
        paymentMethodId: saved?.id || null,
        stripePaymentMethodId,
        source: 'estimate_accept',
        methodType: saved?.method_type || 'card',
        ip,
        userAgent,
        consentVariant,
        ...(rendered ? { renderedConsent: rendered } : {}),
      });
    }
    if (saved?.id) {
      await ConsentService.linkPaymentMethodId(stripePaymentMethodId, saved.id);
    }
    if (skipEnrollment) {
      logger.info(`[recurring-cof] customer ${customerId} card saved at accept, Auto Pay NOT enrolled (explicit opt-out stands; estimate ${estimateId})`);
      return { enrolled: false, reason: 'autopay_opt_out_kept', paymentMethodRowId: saved?.id || null };
    }
    const { enrollConsentedMethod } = require('./autopay-enrollment');
    const enrollment = await enrollConsentedMethod({
      customerId,
      paymentMethodId: saved?.id,
      source: 'estimate_accept',
      details: { via: 'recurring_card_on_file', estimate_id: estimateId, setup_intent_id: setupIntentId },
      scheduledServiceId,
      ...(authorizedAt ? { authorizedAt } : {}),
    });
    if (!enrollment.enrolled && enrollment.reason !== 'already_enrolled') {
      logger.warn(`[recurring-cof] enrollment refused (${enrollment.reason}) for customer ${customerId} pm ${saved?.id}`);
      await alertEnrollmentNeedsReview({ customerId, estimateId, reason: enrollment.reason });
      return { enrolled: false, reason: enrollment.reason };
    }
    logger.info(`[recurring-cof] customer ${customerId} card saved + Auto Pay enrolled at accept (estimate ${estimateId})`);
    return { enrolled: true, paymentMethodRowId: saved?.id || null };
  } catch (err) {
    logger.error(`[recurring-cof] enrollment failed post-accept for customer ${customerId}: ${err.message}`);
    await alertEnrollmentNeedsReview({ customerId, estimateId, reason: err.message });
    // transient: a thrown error (Stripe/DB hiccup) is retryable — the
    // webhook backstop rethrows on it so Stripe's retry schedule re-runs
    // the idempotent enrollment; policy refusals above are not.
    return { enrolled: false, reason: err.message, transient: true };
  }
}

// Low-key office alert: the accept committed but the Auto Pay card didn't
// land — a human re-adds it (portal/admin) or calls the customer. Without
// this the gap would be silent until the first uncollected invoice.
async function alertEnrollmentNeedsReview({ customerId, estimateId, reason }) {
  try {
    await require('./notification-service').notifyAdmin(
      'billing',
      'Recurring accept: Auto Pay card not enrolled',
      `A recurring accept completed but the saved card could not be enrolled (${reason}) — re-add a payment method or the visits will invoice unprotected.`,
      { link: customerId ? `/admin/customers?customerId=${customerId}` : '/admin/dashboard', metadata: { customerId, estimateId, reason } },
    );
  } catch (e) { logger.warn('[recurring-cof] enrollment review alert failed', { error: e.message }); }
}

// In-lane prepay (GATE_PREPAY_CARD_AND_CHARGE): resolve which method the
// accept will charge, plus the funding needed to quote the EXACT surcharged
// total BEFORE the customer authorizes the charge. Sources, in the same
// precedence the enrollment paths use:
//   1. the live-verified SetupIntent's payment method (fresh capture — no
//      payment_methods row exists yet; funding comes from Stripe),
//   2. the policy's auto-satisfy saved method (savedMethodRowId),
//   3. the customer's active Auto Pay method (autopay_already_active —
//      pre-push Codex P0: these customers previously resolved NO method and
//      every such prepay accept skipped the charge).
// Returns { stripePaymentMethodId, paymentMethodRowId, methodType, funding,
// last4 } or null when no chargeable source resolves. Read-only; never
// throws (a resolution failure quotes/charges nothing — the pay-link
// fallback owns the miss).
async function resolvePrepayChargeMethod({ policy = {}, verification = null, customerId = null }) {
  try {
    if (verification?.ok && verification.paymentMethodId) {
      const pm = await StripeService.retrievePaymentMethod(verification.paymentMethodId);
      if (pm) {
        // CARD funding is load-bearing for the quote (Codex r19): with
        // funding unknown, computeChargeAmount quotes NO surcharge, and
        // the charge-time lookup can then classify credit — the exact-total
        // check would refuse only AFTER acceptance committed. No resolvable
        // funding = no quote (retryable), same fail-closed direction.
        if ((pm.type || 'card') === 'card' && !pm.card?.funding) return null;
        return {
          stripePaymentMethodId: pm.id,
          paymentMethodRowId: null, // saved at enrollment, post-commit
          methodType: pm.type || 'card',
          funding: pm.card?.funding || null,
          // A bank capture (GATE_ACCEPT_ACH_CAPTURE) carries its last4 on
          // us_bank_account — the quote copy names the debited account.
          last4: pm.card?.last4 || pm.us_bank_account?.last4 || null,
          // The quoted method IS the one this accept just captured (Codex
          // r30 P1): only then may the client reuse the capture checkbox
          // as the prepay authorization — a saved-method quote must render
          // its own quote-step consent.
          source: 'fresh_capture',
        };
      }
      return null;
    }
    let rowId = policy.savedMethodRowId || null;
    if (!rowId && policy.exemptReason === 'autopay_already_active' && customerId) {
      // CANONICAL resolver (Codex r15): customers.autopay_payment_method_id
      // can be null or stale for a legacy Auto Pay customer whose default
      // payment_methods row is perfectly chargeable — the same
      // getChargeableAutopayMethod that customerOnAutopay used to admit the
      // policy must pick the method here, or a null pointer 503s every
      // retry and a stale one quotes a tender the final canonical-method
      // guard then refuses post-commit.
      const customer = await db('customers').where({ id: customerId }).first();
      const canonicalPm = customer
        ? await require('./autopay-eligibility').getChargeableAutopayMethod(customer, db)
        : null;
      rowId = canonicalPm?.id || null;
    }
    if (!rowId) return null;
    const row = await db('payment_methods').where({ id: rowId }).first();
    if (!row || String(row.customer_id) !== String(customerId || row.customer_id) || !row.stripe_payment_method_id) return null;
    let funding = row.card_funding || null;
    if (row.method_type === 'card' && !funding) {
      const pm = await StripeService.retrievePaymentMethod(row.stripe_payment_method_id).catch(() => null);
      funding = pm?.card?.funding || null;
    }
    // Same funding guard as the fresh-capture branch (Codex r19): a legacy
    // card row whose funding cannot be resolved must not quote surcharge-free
    // and then mismatch at charge time — refuse the quote retryably instead.
    if (row.method_type === 'card' && !funding) return null;
    return {
      stripePaymentMethodId: row.stripe_payment_method_id,
      paymentMethodRowId: row.id,
      methodType: row.method_type || 'card',
      funding,
      last4: row.last_four || null,
      source: 'saved',
    };
  } catch (err) {
    logger.warn(`[recurring-cof] prepay charge-method resolution failed: ${err.message}`);
    return null;
  }
}

// Opaque binding of a prepay charge quote to the method it was quoted for
// (pre-push Codex P0 r3): the client echoes this key with its
// acknowledgement, and the accept re-derives it from the CURRENT method —
// a default-method switch between quote and resubmit changes the key even
// when the total happens to match, forcing a fresh quote instead of
// charging a card the customer never saw. Truncated digest, never the raw
// Stripe id, so the public page learns nothing about the stored method.
function prepayChargeMethodKey(stripePaymentMethodId) {
  if (!stripePaymentMethodId) return null;
  return require('crypto').createHash('sha256').update(String(stripePaymentMethodId)).digest('hex').slice(0, 16);
}

// Shared reading of a committed saved-method charge — the estimate accept
// route's in-flow annual prepay charge and the termite annual plan's
// signature-time charge (termite-annual-signature-charge.js) classify the
// same two signals the same way, so neither can drift into opening a pay
// link beside money that may be moving.
// An attempt that may have reached Stripe (in progress, outcome unknown,
// or charged-but-unrecorded) is AMBIGUOUS: no pay link, no retry.
const AMBIGUOUS_SAVED_METHOD_CHARGE_CODES = ['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'];
function isAmbiguousSavedMethodChargeError(err) {
  return AMBIGUOUS_SAVED_METHOD_CHARGE_CODES.includes(err?.code) || !!err?.reconciliationRequired;
}
// Post-charge verification from a fresh invoice read: 'paid' (paid, or
// 'prepaid' when account credit covered it), 'bank_processing' (an
// initiated ACH debit — the webhook rails own the outcome), 'card_incomplete'
// (a non-bank 'processing' is an unfinished CARD intent, never collected
// money), or 'unexpected' (anything else — treated as a decline).
function classifySavedMethodChargeInvoice(freshInvoice) {
  const status = String(freshInvoice?.status || '').toLowerCase();
  if (['paid', 'prepaid'].includes(status)) return 'paid';
  if (status === 'processing' && String(freshInvoice?.payment_method || '') === 'us_bank_account') return 'bank_processing';
  if (status === 'processing') return 'card_incomplete';
  return 'unexpected';
}

// Crash-recovery sweep (pre-push Codex P0 r3): the accept transaction
// stamps a durable prepayAutoChargeJob (invoice, bound method, the exact
// acknowledged cents) BEFORE it commits; the in-flow executor resolves the
// stamp in the same request. A process restart in the commit→charge gap
// leaves the stamp 'pending' — this sweep (billing-cron) resumes it:
// re-charge under the FROZEN authorization (expectedTotal equality on the
// acknowledged cents, bound method row, live Auto Pay re-check in-lock —
// never a fresh eligibility guess), or, when the charge can't complete,
// deliver the pay link + office alert so an accepted prepay booking can
// never sit silently unpaid. Idempotent: the charge service's durable
// claim fences a concurrent in-flow executor, and every outcome resolves
// the stamp.
// The authorization evidence a stranded prepay job may recover under
// (codex #5434 r1 P1): `recordable` — the job's attested consent text
// version is still the current text, so the sweep may (re)record the prepay
// authorization from the current copy (the accept's idempotent no-op path).
// Otherwise (a deploy landed between the accept and this recovery, or the
// job predates persisted versions) the sweep must never manufacture a
// current-version consent the customer never read: it proceeds only on the
// customer's own authorization row — recorded by the accept under THAT
// version (looked up by version; by any version for an unstamped job) since
// the authorization moment — and otherwise throws into the sweep's
// deterministic pay-link fallback + office alert, where the customer
// authorizes on-session.
async function resolvePrepayRecoveryAuthorization(job, customerId) {
  const { renderedConsentVersionIsCurrent } = require('./payment-method-consent-text');
  const version = typeof job?.consent_text_version === 'string' && job.consent_text_version ? job.consent_text_version : null;
  // A deferred job was authorized under the after-visit text, whose own
  // version label it stamps (consent_variant_version): recordable only while
  // THAT text is current, whatever the bundle version (GitHub Codex #5567 r11).
  const deferredJob = job?.deferred_to_first_visit === true;
  const variantVersion = typeof job?.consent_variant_version === 'string' && job.consent_variant_version ? job.consent_variant_version : null;
  const recordable = deferredJob
    ? (renderedConsentVersionIsCurrent(version)
      && variantVersion === require('./payment-method-consent-text').consentVersionForVariant('after_visit_prepay', 'card'))
    : renderedConsentVersionIsCurrent(version);
  if (recordable) return { recordable: true, version };
  const since = (job?.authorized_at || job?.created_at) ? new Date(job.authorized_at || job.created_at) : null;
  // A job deferred to the first visit (GATE_PAF_PREPAY) was authorized under
  // the after_visit_prepay text, recorded under that variant's own version
  // label (consentVersionForVariant), not the bundle version the job stamps:
  // look for the customer's own after-visit row since the authorization.
  const deferred = job?.deferred_to_first_visit === true;
  const onRecord = job?.stripe_payment_method_id
    ? await require('./payment-method-consents').hasConsentSnapshotForVariant(customerId, job.stripe_payment_method_id, {
      source: 'estimate_accept',
      // The PREPAY authorization specifically (codex #5434 r3 P1) — never a
      // base consent the recurring-card backstop recorded for the method.
      variant: deferred ? 'after_visit_prepay' : 'prepay_card',
      ...(deferred
        ? (variantVersion ? { version: variantVersion } : { anyVersion: true })
        : (version ? { version } : { anyVersion: true })),
      ...(since && !Number.isNaN(since.getTime()) ? { since } : {}),
    })
    : false;
  if (!onRecord) {
    throw new Error(`consent text version ${version || 'unstamped'} is no longer current and no authorization row exists for this acceptance — delivering pay link`);
  }
  return { recordable: false, version };
}

async function sweepStrandedPrepayAutoCharges({ olderThanMinutes = 15, claimStaleMinutes = 60, limit = 20 } = {}) {
  // The kill switch stops NEW quoting/charging, but committed jobs must
  // still drain (pre-push Codex P0 r6): with the gate off, a stranded
  // pending job resolves through pay-link delivery + an office alert
  // instead of a charge — never a silently unpaid accepted booking, which
  // is the exact incident this lane exists to prevent.
  // Pay after the first visit (GATE_PAF_PREPAY): move deferred jobs whose
  // first visit was performed to 'pending' first, so this same pass charges
  // them. Best-effort: a failure leaves them awaiting for the next pass.
  try {
    await require('./paf-prepay-release').releaseDeferredPrepayCharges();
  } catch (releaseErr) {
    logger.warn(`[recurring-cof] deferred prepay release pass failed: ${releaseErr.message}`);
  }
  const chargingOn = isPrepayCardAndChargeEnabled();
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
  let rows = [];
  try {
    // 'pending' stamps are unstarted recoveries; a 'claimed' stamp older
    // than claimStaleMinutes is a recovery worker that died mid-flight —
    // safe to re-attempt because the charge service's durable attempt
    // claim (stripe_invoice_charge_attempts) fences any still-active or
    // ambiguous charge underneath it.
    // Age predicates live IN the query and selection is oldest-first
    // (Codex r9 P1): filtering fresh pending jobs only after the LIMIT let
    // a burst of new accepts fill every batch while older stranded jobs
    // were never selected. The in-lock re-checks below stay as the atomic
    // guard; missing timestamps coalesce to epoch (= old) exactly like the
    // in-lock logic treats them.
    rows = await db('estimates')
      .where({ status: 'accepted' })
      .whereRaw(
        "(((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'status' = 'pending'"
        + " AND COALESCE(((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'created_at')::timestamptz, 'epoch'::timestamptz) < now() - (? * interval '1 minute'))"
        + " OR ((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'status' = 'claimed'"
        + " AND COALESCE(((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'claimed_at')::timestamptz, 'epoch'::timestamptz) < now() - (? * interval '1 minute')"
        // A FRESH executing_at is a live executor mid-money-operation
        // (r24): the takeover must wait for that marker to age out too,
        // or the durable execution fence means nothing.
        + " AND COALESCE(((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'executing_at')::timestamptz, 'epoch'::timestamptz) < now() - (? * interval '1 minute')))",
        [olderThanMinutes, claimStaleMinutes, claimStaleMinutes],
      )
      .orderByRaw("COALESCE(((estimate_data)::jsonb -> 'prepayAutoChargeJob' ->> 'created_at')::timestamptz, 'epoch'::timestamptz) asc")
      .limit(limit)
      .select('id', 'estimate_data');
  } catch (err) {
    logger.warn(`[recurring-cof] prepay charge sweep query failed: ${err.message}`);
    return { scanned: 0 };
  }
  let resumed = 0;
  for (const row of rows) {
    // ATOMIC per-estimate claim (pre-push Codex P0 r4): two pods selecting
    // the same stamp must not both proceed — the second would treat the
    // first's in-flight charge (STRIPE_CHARGE_IN_PROGRESS) as a failure and
    // open a pay-link rail beside a charge that may still settle. The
    // advisory xact lock serializes claimers; the re-read inside the lock
    // makes claim-if-still-pending atomic.
    let job = null;
    try {
      await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 42))', [`prepay-job:${row.id}`]);
        const fresh = await trx('estimates').where({ id: row.id }).first('estimate_data');
        let base = fresh?.estimate_data;
        if (typeof base === 'string') { try { base = JSON.parse(base); } catch { base = null; } }
        const current = base?.prepayAutoChargeJob;
        if (!current || !current.invoice_id) return;
        const staleCutoffMs = Date.now() - claimStaleMinutes * 60 * 1000;
        const claimStale = current.status === 'claimed'
          && (!current.claimed_at || new Date(current.claimed_at) < new Date(staleCutoffMs))
          // Fresh executing marker = live executor mid-money-operation (r24).
          && (!current.executing_at || new Date(current.executing_at) < new Date(staleCutoffMs));
        if (current.status !== 'pending' && !claimStale) return; // another worker owns it / already resolved
        if (current.status === 'pending' && current.created_at && new Date(current.created_at) > cutoff) return; // in-flow executor may still be running
        // Ownership token (hook P0 r19): resolutions are conditioned on it
        // so a stalled accept executor resuming later can never retire or
        // double-collect a job this sweep pass owns (and vice versa).
        const claim = { status: 'claimed', claimed_at: new Date().toISOString(), claim_token: require('crypto').randomUUID() };
        // Atomic JSON-path merge (pre-push Codex P0 r5): the advisory lock
        // serializes SWEEP workers only — other estimate writers (linkage
        // invalidation etc.) are not under it, so the update must touch
        // ONLY the job key, never rewrite the whole blob. And COMPARE-AND-
        // SWAP on the state this pass just read (hook P0 r20): the ACCEPT
        // executor does not hold the sweep's advisory lock, so it can claim
        // between our re-read and this write — an unconditional update
        // would overwrite its token and leave two owners charging/
        // delivering independently.
        const claimedRows = await trx('estimates')
          .where({ id: row.id })
          .whereRaw("estimate_data -> 'prepayAutoChargeJob' ->> 'status' = ?", [current.status])
          .whereRaw("COALESCE(estimate_data -> 'prepayAutoChargeJob' ->> 'claim_token', '') = ?", [current.claim_token || ''])
          .update({
            estimate_data: trx.raw(
              "jsonb_set(estimate_data, '{prepayAutoChargeJob}', (estimate_data -> 'prepayAutoChargeJob') || ?::jsonb)",
              [JSON.stringify(claim)],
            ),
          });
        if (claimedRows !== 1) return; // another executor claimed in the gap
        job = { ...current, ...claim };
      });
    } catch (claimErr) {
      logger.warn(`[recurring-cof] prepay sweep claim failed for estimate ${row.id}: ${claimErr.message}`);
      continue;
    }
    if (!job) continue;
    // The authorization the customer actually gave (GATE_PAF_PREPAY): a job
    // deferred to the first visit was accepted under the after-visit prepay
    // text; every other job under the v11 charge-now prepay text.
    const deferredToFirstVisit = job.deferred_to_first_visit === true;
    const jobConsentVariant = deferredToFirstVisit ? 'after_visit_prepay' : 'prepay_card';
    // Payer scope for every payer resolution of this job: a deferred year is
    // the ACCOUNT's bill (the charge's selfPayAccountScope), so enrollment,
    // settlement checks and payer recovery resolve the account too, never one
    // visit's Bill-To (GitHub Codex #5567 r19 pre-push).
    const jobPayerScopeSsId = deferredToFirstVisit ? null : (job.payer_scope_scheduled_service_id || null);
    const resolve = async (status, extra = {}) => {
      try {
        // Atomic JSON-path merge — same rationale as the claim above.
        await db('estimates')
          .where({ id: row.id })
          .whereRaw("estimate_data -> 'prepayAutoChargeJob' IS NOT NULL")
          // Only while this pass still owns the claim (hook P0 r19).
          .whereRaw("estimate_data -> 'prepayAutoChargeJob' ->> 'claim_token' = ?", [job.claim_token])
          .update({
            estimate_data: db.raw(
              "jsonb_set(estimate_data, '{prepayAutoChargeJob}', (estimate_data -> 'prepayAutoChargeJob') || ?::jsonb)",
              [JSON.stringify({ status, resolved_at: new Date().toISOString(), resolved_by: 'sweep', ...extra })],
            ),
          });
      } catch (stampErr) {
        logger.warn(`[recurring-cof] prepay sweep stamp update failed for estimate ${row.id}: ${stampErr.message}`);
      }
    };
    // A deferred job whose first visit no longer stands goes back to wait for
    // the next release pass (GitHub Codex #5567 r13): release cleared, no
    // charge, no pay link.
    const requeueDeferred = (extra = {}) => resolve('awaiting_first_visit', {
      resolved_at: null, resolved_by: null, claim_token: null, claimed_at: null,
      released_at: null, released_for_visit_id: null,
      payer_scope_scheduled_service_id: job.scheduled_service_id || null,
      ...extra,
    });
    const alertUncollected = async (title, body) => require('./notification-service').notifyAdmin(
      'billing', title, body,
      { link: job.invoice_id ? `/admin/invoices?invoice=${job.invoice_id}` : '/admin/invoices', metadata: { estimateId: row.id, invoiceId: job.invoice_id } },
    ).catch(() => {});
    // Hoisted above the try so the catch's payer-guard handler (Codex r10
    // P0) can reach the invoice row and the shared payer-delivery helper.
    let invoice = null;
    let deliverToPayerAndResolve = async () => {};
    // Ownership fence (hook P0 r23, reworked r24): a DURABLE EXECUTION
    // MARKER instead of a held row lock — holding a pool connection through
    // Stripe/delivery calls (which check out their own connections) could
    // exhaust the pool. One atomic CAS stamps executing_at WHERE this
    // pass's claim token still stands ({ ceded: true } when superseded);
    // the stale-lease takeover refuses any job whose executing_at is
    // fresh, so a marked executor cannot be superseded mid-action.
    const withJobFence = async (fn) => {
      const marked = await db('estimates')
        .where({ id: row.id })
        .whereRaw("estimate_data -> 'prepayAutoChargeJob' ->> 'claim_token' = ?", [job.claim_token || ''])
        .update({
          estimate_data: db.raw(
            "jsonb_set(estimate_data, '{prepayAutoChargeJob}', (estimate_data -> 'prepayAutoChargeJob') || ?::jsonb)",
            [JSON.stringify({ executing_at: new Date().toISOString() })],
          ),
        });
      if (marked !== 1) return { ceded: true };
      return { ceded: false, result: await fn() };
    };
    try {
      invoice = await db('invoices').where({ id: job.invoice_id }).first('id', 'status', 'customer_id', 'payer_id', 'payment_method');
      if (!invoice) { await resolve('skipped', { reason: 'invoice_missing' }); continue; }
      const invStatus = String(invoice.status || '').toLowerCase();
      // Terminal classification (pre-push Codex P1 r4): only paid/prepaid
      // means the year was collected; 'processing' is an initiated ACH
      // debit; refunded/canceled/void mean NO collected prepay — record the
      // real outcome and hand it to the office, never mark it paid.
      if (['paid', 'prepaid'].includes(invStatus)) {
        if (invStatus === 'prepaid') {
          // Payer-ownership validation BEFORE settling credit coverage
          // (hook P0 r19): 'prepaid' means the HOMEOWNER's account credit
          // covered the year with no charge-time payer re-resolution — if
          // a payer was assigned after coverage, activating the term and
          // retiring the job would cement the homeowner funding a payer's
          // bill. Surface it for the office and stay claimed.
          try {
            const coveragePayer = await require('./payer').resolveForInvoice({
              customerId: invoice.customer_id,
              scheduledServiceId: jobPayerScopeSsId,
              throwOnError: true,
            });
            if (coveragePayer?.payerId && !invoice.payer_id) {
              await alertUncollected(
                'Annual prepay credit coverage needs review — payer assigned after coverage',
                'The prepay invoice was fully covered by the homeowner\u2019s account credit, but billing now routes this account/visit to a third-party payer. Review: reverse the applied credit and re-bill the payer, or confirm the homeowner-paid coverage stands.',
              );
              continue;
            }
          } catch (payerErr) {
            logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: payer validation failed on credit coverage (${payerErr.message})`);
            continue;
          }
          // Credit-covered inside the accept transaction with a crash
          // before the post-commit settlement (hook P0 r17): no Stripe
          // charge ran, so no webhook backstop exists — run the SAME
          // idempotent full-coverage side effects the in-request path and
          // chargeInvoiceWithSavedCard run, or the annual term stays
          // payment-pending and covered visits are never stamped prepaid
          // (per-application billing over an already-spent year).
          try {
            await require('./invoice-followups').stopOnPayment(invoice.id);
          } catch (e) { logger.warn(`[recurring-cof] sweep stopOnPayment after credit coverage failed for ${invoice.id}: ${e.message}`); }
          try {
            await require('./payment-plans').completeActivePlansForPaidInvoice(invoice.id, 'credit_coverage');
          } catch (e) { logger.warn(`[recurring-cof] sweep plan completion after credit coverage failed for ${invoice.id}: ${e.message}`); }
          try {
            const coveredRow = await db('invoices').where({ id: invoice.id }).first();
            if (coveredRow) await require('./annual-prepay-renewals').syncTermForInvoicePayment(coveredRow);
          } catch (e) {
            // Term sync is the money-critical effect (covered visits stay
            // billable without it) — keep the job claimed so the lease
            // retries the whole settlement rather than retiring it.
            logger.warn(`[recurring-cof] sweep term sync after credit coverage failed for ${invoice.id} — deferring: ${e.message}`);
            continue;
          }
        }
        await resolve('paid', { reason: 'already_settled' });
        continue;
      }
      if (invStatus === 'processing') {
        // 'processing' is ALSO how an ambiguous saved-card attempt parks an
        // invoice for reconciliation (pre-push Codex P0 r7) — that status
        // alone does not prove an initiated ACH debit. An unresolved
        // charge-attempt fence or orphan charge means reconciliation still
        // owns the outcome: leave the job claimed (retryable via the
        // stale-claim lease) so a reconciliation that reopens the invoice
        // gets re-swept instead of stranding an unpaid accepted plan.
        let reconciliationPending = false;
        try {
          const fence = await db('stripe_invoice_charge_attempts')
            .where({ invoice_id: invoice.id })
            .whereIn('status', ['claimed', 'ambiguous'])
            .whereNull('resolved_at')
            .first('id');
          const orphan = fence ? null : await db('stripe_orphan_charges')
            .where({ invoice_id: invoice.id, resolved: false })
            .first('id');
          reconciliationPending = !!(fence || orphan);
        } catch (fenceErr) {
          // Unknown fence state — err toward retryable, never retire.
          logger.warn(`[recurring-cof] prepay sweep fence check failed for invoice ${invoice.id}: ${fenceErr.message}`);
          reconciliationPending = true;
        }
        if (reconciliationPending) {
          logger.info(`[recurring-cof] prepay sweep deferring estimate ${row.id}: invoice ${invoice.id} processing with reconciliation pending`);
          continue;
        }
        // Bank tender only (Codex r9 P0): the charge service stamps every
        // non-succeeded PaymentIntent as 'processing' — a CARD intent
        // parked mid-flight is NOT an initiated collection and must stay
        // unresolved, never retired as if the money were moving. A card
        // intent parked in requires_action (3DS) can NEVER complete
        // off-session (Codex r13): cancel that definitive state — the
        // canceled-PI webhook reopens the invoice and releases the attempt
        // fence — and stamp authentication_required so the next pass skips
        // the off-session re-charge (it would 3DS-park again) and routes
        // straight to the pay-link fallback: paying on-session IS the
        // customer's authentication.
        if (String(invoice.payment_method || '') !== 'us_bank_account') {
          try {
            // Under the ownership fence (hook P0 r23): a superseded worker
            // must not cancel a successor's (or a new pay-session's) PI nor
            // mutate the successor's job — PI revalidation, cancellation,
            // and the stamp all run inside the fenced critical section
            // (stamp via fenceTrx: the fence holds the row lock).
            const fencedTriage = await withJobFence(async () => {
              const invPi = await db('invoices').where({ id: invoice.id }).first('stripe_payment_intent_id');
              const stuckPiId = invPi?.stripe_payment_intent_id;
              const stuckPi = stuckPiId ? await StripeService.retrievePaymentIntent(stuckPiId) : null;
              if (stuckPi && ['requires_action', 'requires_confirmation'].includes(stuckPi.status)) {
                await StripeService.cancelPaymentIntent(stuckPiId);
                await db('estimates').where({ id: row.id })
                  .whereRaw("estimate_data -> 'prepayAutoChargeJob' ->> 'claim_token' = ?", [job.claim_token || ''])
                  .update({
                    estimate_data: db.raw(
                      "jsonb_set(estimate_data, '{prepayAutoChargeJob}', (estimate_data -> 'prepayAutoChargeJob') || ?::jsonb)",
                      [JSON.stringify({ authentication_required: true })],
                    ),
                  });
                logger.info(`[recurring-cof] prepay sweep canceled 3DS-parked intent ${stuckPiId} for invoice ${invoice.id} — pay-link fallback after the webhook reopens it`);
              }
            });
            if (fencedTriage.ceded) {
              logger.warn(`[recurring-cof] prepay sweep ceding estimate ${row.id}: claim superseded before 3DS triage`);
            }
          } catch (stuckErr) {
            logger.warn(`[recurring-cof] prepay sweep stuck-card-intent triage failed for invoice ${invoice.id}: ${stuckErr.message}`);
          }
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: invoice ${invoice.id} processing on a non-bank tender (incomplete card intent)`);
          continue;
        }
        await resolve('processing', { reason: 'already_initiated' });
        continue;
      }
      if (['refunded', 'canceled', 'cancelled', 'void', 'voided'].includes(invStatus)) {
        await resolve('skipped', { reason: `invoice_${invStatus}` });
        await alertUncollected(
          'Annual prepay accept — invoice terminal without collection',
          `The accepted prepay invoice is ${invStatus}; the authorized auto-charge never collected the year. Review the account and re-bill if the plan stands.`,
        );
        continue;
      }
      // Payer-billed recovery must still DELIVER the invoice (Codex r9
      // P0): the in-request path reopens payer delivery when it skips the
      // charge, but a crash before that leaves this sweep as the only
      // collection path — retiring the job without a confirmed send
      // would strand an accepted annual plan unpaid with no recovery.
      // sendViaSMSAndEmail routes payer-billed invoices to the payer AP
      // inbox; resolve only on a confirmed {ok} delivery, else the
      // stale-claim lease retries. Shared with the in-charge payer-guard
      // refusal below (Codex r10 P0).
      deliverToPayerAndResolve = async () => {
        let payerDelivered = false;
        // Codex round-8 audit P1 (#4131): sendViaSMSAndEmail resolves
        // { ok: true, settled_zero_due: true } (or covered_by_credit) for
        // an invoice fully offset by deposit/account credit — genuine
        // success, but NOTHING was delivered to the payer. `!!result.ok`
        // alone read that as "delivered", telling the office to "follow
        // up if it goes unpaid" on an invoice that already has nothing due.
        let payerSettled = false;
        let payerCreditCovered = false;
        try {
          const fenced = await withJobFence(async () => require('./invoice').sendViaSMSAndEmail(job.invoice_id));
          if (fenced.ceded) {
            logger.warn(`[recurring-cof] prepay sweep ceding estimate ${row.id}: claim superseded before payer delivery`);
            return;
          }
          ({ settled: payerSettled, delivered: payerDelivered, creditCovered: payerCreditCovered } = classifyDeliveryOutcome(fenced.result));
        } catch (sendErr) {
          logger.error(`[recurring-cof] prepay sweep payer delivery failed for invoice ${job.invoice_id}: ${sendErr.message}`);
        }
        await alertUncollected(
          'Annual prepay accepted — invoice routes to a third-party payer',
          `The accepted prepay booking is payer-billed, so no card was charged. ${payerSettled
            ? (payerCreditCovered
              ? 'The invoice settled with nothing due (deposit/account credit covered it) — no payer delivery was needed.'
              : 'The invoice already had nothing due — no payer delivery was needed.')
            : payerDelivered
              ? 'The invoice was delivered to the payer — follow up if it goes unpaid.'
              : 'Payer invoice delivery FAILED — the sweep will retry; the payer currently has no copy.'}`,
        );
        if (payerDelivered || payerSettled) {
          await resolve('skipped', { reason: payerSettled ? 'settled_zero_due' : 'payer_billed', delivered: payerDelivered, settled: payerSettled });
        }
      };
      if (invoice.payer_id) {
        await deliverToPayerAndResolve();
        continue;
      }
      // Reproduce the promised inspection credit BEFORE any recovery path
      // (Codex r9 P0): the acknowledged quote projected the redeemable
      // offer, but in-flow redemption runs post-commit — a crash in the
      // gap leaves the offer unredeemed, so both the frozen-total charge
      // (expectedTotal mismatch → decline) and the fallback pay link
      // (delivers the GROSS invoice) would collect more than the customer
      // acknowledged. Redemption is idempotent (open offers only) and a
      // clean no-offer result is the normal case; an ERROR leaves the
      // credit state unknown — defer (stamp stays claimed, stale-claim
      // lease retries) rather than recover at a possibly-wrong amount.
      if (job.scheduled_service_id) {
        // The service reports most failures via { redeemed: 0, reason }
        // rather than throwing (Codex r9 P0) — an INCONCLUSIVE reason
        // (lookup/evidence/db failure) leaves the credit's fate unknown, so
        // defer exactly like a thrown error; a redeemed>0 or conclusive
        // no-offer result lets the frozen-total charge (and its equality
        // guard) proceed honestly.
        const INCONCLUSIVE_REDEMPTION = ['booking_lookup_failed', 'booking_event_lookup_failed', 'no_booking_evidence', 'redemption_incomplete', 'error'];
        let redemption = null;
        try {
          redemption = await require('./inspection-credit').redeemInspectionCreditForBooking({
            customerId: invoice.customer_id,
            scheduledServiceId: job.scheduled_service_id,
            createdBy: 'system:inspection_credit_prepay_recovery',
          });
        } catch (redeemErr) {
          redemption = { redeemed: 0, reason: 'error', error: redeemErr.message };
        }
        // A named inconclusive reason defers even beside a partial mint
        // (Codex r20): the authorized total projected the SUM of the
        // open offers.
        if (!redemption || INCONCLUSIVE_REDEMPTION.includes(redemption.reason)) {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: inspection-credit redemption inconclusive (${redemption?.reason || 'no result'}${redemption?.error ? `: ${redemption.error}` : ''})`);
          continue;
        }
      }
      // A year routed to a payer at approval, authorized for a charge only
      // AFTER the first visit (pre-push audit P0/P1): before ANY consent
      // record or enrollment, a payer that still resolves gets the bill; with
      // the payer gone, the homeowner's card is never charged (nor a
      // charge-now authorization recorded) — pay link and office alert.
      if (job.after_visit_attested === true && !deferredToFirstVisit) {
        const livePayer = await require('./payer').resolveForInvoice({
          customerId: invoice.customer_id,
          scheduledServiceId: job.payer_scope_scheduled_service_id || null,
          throwOnError: true,
        });
        if (livePayer?.payerId) {
          // The shared payer-guard handler below re-resolves, returns any
          // applied credit and STAMPS the payer before confirmed payer
          // delivery (deferring if it can't) — never a delivery by an
          // unstamped invoice (pre-push audit P0).
          throw Object.assign(new Error('payer resolves for an after-visit year — re-routing to the payer'), { code: 'PAYER_BILLED_GUARD' });
        }
        throw new Error('after-visit authorization only and no payer — delivering pay link');
      }
      // A deferred job is charged only while its first visit still stands and
      // no visit of the plan is mid-closeout (GitHub Codex #5567 r13): a visit
      // reopened / cancelled / rescheduled since the release, or a closeout
      // that started after it, sends the job back to wait for the next
      // release pass — never a charge, never a pay link.
      let deferredHeldTermId = null;
      if (deferredToFirstVisit) {
        const PafRelease = require('./paf-prepay-release');
        // Released with NO visit = the year settled before any visit; reaching
        // the charge means that payment came back (a returned debit). Never a
        // charge before a performed visit, and no automatic re-debit after it
        // (owner R2): back to wait, marked returned, so the visit's release
        // goes to the pay link (pre-push audit P0).
        if (!job.released_for_visit_id) {
          await requeueDeferred({ charge_returned: true });
          continue;
        }
        // The year must still be live: a cancelled term (e.g. the prepay flag
        // removed) goes back to wait, and the release pass hands its held
        // visit to the office as cancelled_after_visit (pre-push audit P0).
        // A failed read here leaves the job claimed for the lease to retry:
        // never the generic handler's pay link before a qualifying visit
        // (pre-push audit P1).
        let deferredEligible;
        try {
          const heldTerm = await db('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id', 'status');
          const termLive = heldTerm && (String(heldTerm.status || '') !== 'cancelled' || await PafRelease.termStillCovered(heldTerm.id));
          deferredHeldTermId = termLive ? heldTerm.id : null;
          deferredEligible = !!deferredHeldTermId
            && await PafRelease.visitStillPerformed(job.released_for_visit_id, deferredHeldTermId)
            && !(await PafRelease.planHasUnfinishedCompletion(row.id, invoice.customer_id));
        } catch (eligibilityErr) {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: deferred eligibility read failed (${eligibilityErr.message})`);
          continue;
        }
        if (!deferredEligible) {
          await requeueDeferred();
          continue;
        }
      }
      if (!chargingOn) throw new Error('gate_disabled — charging suppressed, resolving via pay link');
      let pmRow = job.payment_method_row_id
        ? await db('payment_methods').where({ id: job.payment_method_row_id }).first('id', 'customer_id', 'stripe_payment_method_id', 'method_type')
        : await db('payment_methods').where({ stripe_payment_method_id: job.stripe_payment_method_id }).first('id', 'customer_id', 'stripe_payment_method_id', 'method_type');
      // Fresh capture that crashed BEFORE enrollment (pre-push Codex P1
      // r6): no payment_methods row exists yet, and the setup_intent
      // webhook backstop skips accepted prepay terms — idempotently
      // complete the save → prepay consent → enrollment here from the
      // job's persisted SetupIntent context, then charge the enrolled row.
      // The authorization the customer actually gave (codex #5434 r1 P1): the
      // job carries the consent text version the accept attested. While that
      // is still the current text, recovery may (re)record the prepay
      // authorization from the current copy — the idempotent no-op path.
      // Under an older version (a deploy landed between the accept and this
      // recovery) — or no stamp (a job written before versions were
      // persisted) — recovery NEVER records current-version consent the
      // customer never read: it proceeds only on the customer's own
      // authorization row (recorded by the accept under that version), and
      // otherwise routes to the deterministic pay-link fallback + office
      // alert, where the customer authorizes on-session.
      const { recordable: jobConsentVersionCurrent } = await resolvePrepayRecoveryAuthorization(job, invoice.customer_id);
      if (!pmRow && job.setup_intent_id && job.stripe_payment_method_id) {
        const enrollment = await completeRecurringCardEnrollment({
          customerId: invoice.customer_id,
          stripePaymentMethodId: job.stripe_payment_method_id,
          setupIntentId: job.setup_intent_id,
          estimateId: row.id,
          // The prepay variant is (re)recorded from the current copy only
          // while the attested version is current; otherwise the customer's
          // own prior row (verified above) is the authorization of record.
          // A deferred job's variant is after_visit_prepay (GATE_PAF_PREPAY).
          consentVariant: jobConsentVersionCurrent ? jobConsentVariant : null,
          // Same stamped payer scope as the existing-row enrollment and the
          // charge guard (Codex r15): a self_pay_override visit on a
          // payer-billed account must not have this recovery enrollment
          // resolve the account-default payer, refuse, and retire the job
          // to a pay link instead of the authorized charge.
          scheduledServiceId: jobPayerScopeSsId,
          // The customer's authorization moment (Codex r16): an Auto Pay
          // opt-out AFTER acceptance must WIN — the enrollment refuses
          // opted_out_after_authorization and the sweep falls to the
          // pay-link path instead of re-enabling a revoked authorization.
          authorizedAt: (job.authorized_at || job.created_at) ? new Date(job.authorized_at || job.created_at) : null,
        });
        if (enrollment?.paymentMethodRowId) {
          pmRow = await db('payment_methods').where({ id: enrollment.paymentMethodRowId }).first('id', 'customer_id', 'stripe_payment_method_id', 'method_type');
        }
      }
      // The BOUND method only — a different row (method swapped/removed)
      // was never quoted to the customer.
      if (pmRow && (String(pmRow.customer_id) !== String(invoice.customer_id)
        || (job.stripe_payment_method_id && pmRow.stripe_payment_method_id !== job.stripe_payment_method_id))) {
        pmRow = null;
      }
      // v11 prepay authorization snapshot BEFORE any recovery collection
      // (Codex r11): the accept normally recorded it (this is the
      // idempotent no-op path); a crash in the gap re-records here with
      // the tender-correct prepay variant. FAIL CLOSED like the accept —
      // no immutable authorization row, no charge; defer and the
      // stale-claim lease retries.
      if (pmRow && jobConsentVersionCurrent) {
        try {
          const ConsentService = require('./payment-method-consents');
          const consentMethodType = require('./autopay-eligibility').isBankMethodType(pmRow.method_type) ? 'us_bank_account' : 'card';
          const jobAuthorizedAt = (job.authorized_at || job.created_at)
            ? new Date(job.authorized_at || job.created_at) : null;
          const already = await ConsentService.hasConsentSnapshotForVariant(
            invoice.customer_id,
            pmRow.stripe_payment_method_id,
            // Scoped to THIS acceptance's authorization (Codex r22) — a
            // prior plan's snapshot must not suppress this plan's row.
            { methodType: consentMethodType, variant: jobConsentVariant, ...(jobAuthorizedAt ? { since: jobAuthorizedAt } : {}) },
          );
          if (!already) {
            await ConsentService.recordConsent({
              customerId: invoice.customer_id,
              paymentMethodId: pmRow.id,
              stripePaymentMethodId: pmRow.stripe_payment_method_id,
              source: 'estimate_accept',
              methodType: consentMethodType,
              consentVariant: jobConsentVariant,
            });
          }
        } catch (consentErr) {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: consent snapshot failed (${consentErr.message})`);
          continue;
        }
      }
      // A payment_methods row alone is NOT enrollment (Codex r13): a crash
      // between the row insert and enableAutopay — or a saved-consented
      // accept that died before its post-commit enrollment — leaves the
      // bound, authorized method un-enrolled, and the charge's
      // requireAutopayForCustomerId guard would deterministically refuse
      // and retire the job to a pay link. Idempotently ensure enrollment:
      // enrollConsentedMethod defers to a healthy incumbent /
      // already_enrolled, so the common recovered case is a no-op. Errors
      // propagate to the catch (pay-link fallback + office alert), exactly
      // like a fresh-capture enrollment failure.
      if (pmRow) {
        const { enrollConsentedMethod } = require('./autopay-enrollment');
        const recoveryEnrollment = await enrollConsentedMethod({
          customerId: invoice.customer_id,
          paymentMethodId: pmRow.id,
          source: 'estimate_accept',
          details: { via: 'prepay_recovery_sweep', estimate_id: row.id, invoice_id: invoice.id },
          scheduledServiceId: jobPayerScopeSsId,
          // Post-accept Auto Pay revocations WIN (Codex r16): with the
          // job's authorization timestamp, a later autopay_disabled event
          // refuses opted_out_after_authorization instead of this sweep
          // silently re-enabling Auto Pay and charging.
          authorizedAt: (job.authorized_at || job.created_at) ? new Date(job.authorized_at || job.created_at) : null,
        });
        if (!recoveryEnrollment?.enrolled && recoveryEnrollment?.reason !== 'already_enrolled') {
          // A refused enrollment (opt-out, payer flip, method removed)
          // means the charge's Auto Pay guard would refuse anyway — throw
          // the accurate reason so the deterministic pay-link fallback +
          // office alert carry it, never a silent re-enable or a
          // misleading guard error.
          // A payer refusal goes through the payer recovery handler (reverse
          // credit, stamp the payer, deliver to the payer), never the
          // homeowner's pay link (pre-push audit P0).
          if (recoveryEnrollment?.reason === 'payer_billed') {
            throw Object.assign(new Error('enrollment refused during recovery: payer_billed'), { code: 'PAYER_BILLED_GUARD' });
          }
          throw new Error(`enrollment refused during recovery: ${recoveryEnrollment?.reason || 'unknown'}`);
        }
      }
      // ZERO acknowledged cents is a legitimate authorization (Codex r9
      // P0): projected credit fully covered the quote — the charge call
      // with expectedTotal 0 applies the credit in-lock and settles the
      // invoice 'prepaid' with no card charge; rejecting it here would
      // route a fully-covered accept to a pay link instead.
      // A stamped authentication_required means an earlier off-session
      // attempt 3DS-parked and was canceled (above) — re-charging the same
      // method off-session would park again, so route straight to the
      // deterministic pay-link fallback (the customer authenticates by
      // paying on-session).
      if (job.authentication_required === true) {
        throw new Error('authentication_required — off-session charge cannot complete; delivering pay link');
      }
      // A deferred job whose bank debit was RETURNED (paf-prepay-release.js
      // rearmReturnedDebits): no automatic re-debit (owner R2) — straight to
      // the pay link, and the office alert follows.
      if (job.charge_returned === true) {
        throw new Error('charge_returned — the bank returned the debit; delivering pay link');
      }
      if (pmRow && Number.isInteger(job.authorized_total_cents) && job.authorized_total_cents >= 0) {
        const fencedCharge = await withJobFence(async () => StripeService.chargeInvoiceWithSavedCard(invoice.id, pmRow.id, {
          // Deferred to the first visit (owner R1): account credit that
          // landed since the accept may LOWER the charge, never raise it —
          // the ceiling alone binds. Every other job keeps the exact-total
          // freeze it was acknowledged under.
          ...(deferredToFirstVisit ? {} : { expectedTotal: Number(job.authorized_total_cents) / 100 }),
          // …but the locked pre-credit bill never above what was approved, so
          // credit can't mask an increase (GitHub Codex #5567 r18).
          ...(deferredToFirstVisit && Number.isInteger(job.authorized_invoice_total_cents)
            ? { maxAuthorizedInvoiceTotalCents: job.authorized_invoice_total_cents } : {}),
          // The year is the account's bill: a visit-level Bill-To edit after
          // the held closeout never routes it to that visit's payer (GitHub
          // Codex #5567 r19).
          ...(deferredToFirstVisit ? { selfPayAccountScope: true } : {}),
          maxAuthorizedTotalCents: Number(job.authorized_total_cents),
          requireAutopayForCustomerId: invoice.customer_id,
          // Live payer re-resolve IN the charge lock (Codex r9): the
          // payer_id check above is a snapshot, and a delayed recovery is
          // exactly when billing may have assigned a customer-DEFAULT
          // payer while the invoice's payer_id stayed null — re-resolve
          // under the lock and refuse rather than charge the homeowner's
          // card for a bill that now routes to a third-party payer.
          // VISIT-SCOPED with the stamped accept scope (Codex r13) so a
          // self_pay_override visit on a payer-billed account keeps its
          // customer-paid decision through recovery.
          ...(job.payer_scope_scheduled_service_id
            ? {
              requireSelfPayScheduledServiceId: job.payer_scope_scheduled_service_id,
              // The released first visit must still be completed under the
              // charge's own visit lock (GitHub Codex #5567 r13).
              ...(deferredToFirstVisit && job.released_for_visit_id
                && String(job.released_for_visit_id) === String(job.payer_scope_scheduled_service_id)
                ? { requireCompletedVisit: true, requirePerformedVisit: true, ...(deferredHeldTermId ? { requireHeldTermId: deferredHeldTermId } : {}) } : {}),
            }
            : { requireSelfPayCustomerId: invoice.customer_id }),
        }));
        if (fencedCharge.ceded) {
          logger.warn(`[recurring-cof] prepay sweep ceding estimate ${row.id}: claim superseded before charge`);
          continue;
        }
        // The charge COMMITTED once the fenced call returned — a failed
        // status re-read must NOT fall into the deterministic-failure
        // catch (Codex r30 P1: the fallback would deliver a pay link
        // beside collected/collecting money). Leave the job claimed; the
        // next pass re-reads.
        let freshInvoice = null;
        try {
          freshInvoice = await db('invoices').where({ id: invoice.id }).first('status', 'payment_method');
        } catch (readErr) {
          logger.error(`[recurring-cof] prepay sweep post-charge invoice read failed for ${invoice.id} (estimate ${row.id}) — leaving claimed for re-read: ${readErr.message}`);
          continue;
        }
        const freshStatus = String(freshInvoice?.status || '').toLowerCase();
        if (['paid', 'prepaid'].includes(freshStatus)) { resumed += 1; await resolve('paid'); continue; }
        // Same bank-tender guard as the pre-charge classification (Codex
        // r9 P0): only a confirmed bank debit resolves as 'processing'; a
        // card intent stamped 'processing' stays unresolved for the lease.
        if (freshStatus === 'processing' && String(freshInvoice?.payment_method || '') === 'us_bank_account') { resumed += 1; await resolve('processing'); continue; }
        if (freshStatus === 'processing') {
          logger.warn(`[recurring-cof] prepay sweep leaving estimate ${row.id} claimed: post-charge invoice ${invoice.id} processing on a non-bank tender`);
          continue;
        }
        throw new Error(`post-charge status ${freshStatus || 'unknown'}`);
      }
      throw new Error(pmRow ? 'no authorized total on job' : 'bound method not found');
    } catch (err) {
      // An ACTIVE or AMBIGUOUS charge attempt means money may already be
      // moving — NEVER open the pay-link rail beside it (pre-push Codex P0
      // r4). Leave the stamp claimed; the next sweep pass re-reads the
      // invoice after the attempt/reconciliation resolves.
      if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(err.code) || err.reconciliationRequired) {
        logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id} invoice ${job.invoice_id}: ${err.code || 'reconciliation pending'}`);
        continue;
      }
      // The released first visit stopped standing between the preflight and
      // the charge's own lock: back to waiting, never a pay link.
      if (deferredToFirstVisit && err.code === 'VISIT_NOT_COMPLETED') {
        logger.warn(`[recurring-cof] prepay sweep requeueing estimate ${row.id}: the released first visit is no longer completed`);
        await requeueDeferred();
        continue;
      }
      // In-lock payer-guard refusal (Codex r10 P0): a payer was assigned
      // AFTER the mint while the invoice's frozen payer_id is still null.
      // Falling through to the generic fallback would hand the HOMEOWNER a
      // pay link for the payer's bill — instead re-resolve, STAMP the live
      // payer onto the invoice, and route through confirmed payer
      // delivery; if the payer can't be confirmed, defer (claimed, lease
      // retries) with no delivery at all.
      if (err.code === 'PAYER_BILLED_GUARD') {
        let payerStamped = false;
        try {
          const invoiceRow = await db('invoices').where({ id: job.invoice_id }).first('payer_id', 'scheduled_service_id');
          if (invoiceRow?.payer_id) {
            payerStamped = true; // another writer already stamped it
          } else {
            const resolved = await require('./payer').resolveForInvoice({
              customerId: invoice?.customer_id,
              // Same scope basis the lane was admitted with (Codex r13).
              scheduledServiceId: deferredToFirstVisit ? null : (job.payer_scope_scheduled_service_id || invoiceRow?.scheduled_service_id || null),
              throwOnError: true,
            });
            if (resolved?.payerId) {
              // Return the homeowner's applied account credit BEFORE the
              // bill becomes the payer's (Codex r17) — mirror of the
              // in-flow re-route; a failed OR refused reversal throws and
              // the job stays claimed for the lease. reverseAppliedCredit
              // returns { reversed: 0, skipped } without throwing on
              // settled/in-flight invoices (Codex r26 P1) — require the
              // FULL amount back before the stamp. Under the ownership
              // fence (hook P0 r23): payer/credit mutations only while
              // this pass still owns the job.
              const fencedStamp = await withJobFence(async () => {
                // Atomic reverse-and-stamp (Codex r29 P1, mirror of the
                // in-flow sites): one transaction locks the invoice,
                // reverses its CURRENT credit_applied in full, and stamps
                // the payer — or rolls both back. The settled/in-flight
                // refusal (Codex r26 P1) surfaces as
                // CREDIT_REVERSAL_INCOMPLETE into the payerErr catch (no
                // stamp, job stays claimed for the lease).
                await require('./customer-credit').reverseCreditAndStampPayer({
                  invoiceId: job.invoice_id,
                  payerId: resolved.payerId,
                  poNumber: resolved.poNumber || null,
                  payerSnapshot: resolved.snapshot || null,
                  createdBy: 'system:prepay_payer_reroute',
                  note: 'Account credit returned — invoice re-routed to third-party payer',
                });
              });
              payerStamped = fencedStamp.ceded !== true;
            }
          }
        } catch (payerErr) {
          logger.warn(`[recurring-cof] prepay sweep payer re-stamp failed for invoice ${job.invoice_id}: ${payerErr.message}`);
        }
        if (payerStamped) {
          await deliverToPayerAndResolve();
        } else {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: payer guard refused the charge but the payer could not be confirmed`);
        }
        continue;
      }
      // Collections DISPUTE hold (B10) — or a failed hold lookup — refused
      // the charge before Stripe. Not a decline and not a payer refusal: no
      // pay link, no office "charge failed" alert, nothing terminal. Leave
      // the job claimed so the stale-claim lease re-attempts it; once the
      // office releases the hold the very same charge goes through.
      if (isCollectionHoldRefusal(err)) {
        logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id} invoice ${job.invoice_id}: collections hold (${err.code}) — no pay link, retried after release`);
        continue;
      }
      // A DETERMINISTIC failure (decline, guard refusal, missing method) —
      // no funds moved; fall back to the delivered pay link + office alert
      // (never silent, never a different amount/method than quoted).
      logger.warn(`[recurring-cof] prepay sweep charge failed for estimate ${row.id} invoice ${job.invoice_id}: ${err.message}`);
      if (err.wavesCardDecline?.declineCode === 'authentication_required') {
        // An SCA step-up thrown as a decline leaves the off-session PI
        // alive in requires_action (Codex r28 P1, mirror of the route
        // triage): a pay link beside a completable intent is a second
        // collection rail. Verify + cancel the intent and stamp
        // authentication_required (fenced) BEFORE delivering; anything
        // short of a confirmed-terminal intent defers this pass — the job
        // stays claimed and the lease retries. (A job already stamped
        // authentication_required never reaches here — the pre-charge
        // check throws WITHOUT wavesCardDecline, its intent was already
        // canceled by whoever stamped it.)
        let scaTerminal = false;
        try {
          const fencedSca = await withJobFence(async () => {
            const scaPiId = err.stripePaymentIntentId || null;
            const scaPi = scaPiId ? await StripeService.retrievePaymentIntent(scaPiId) : null;
            if (!scaPi) return false; // no identity to verify — fail closed
            if (['succeeded', 'processing'].includes(scaPi.status)) return false; // completion raced the decline — reconcile, never a link
            if (scaPi.status !== 'canceled') await StripeService.cancelPaymentIntent(scaPiId);
            await db('estimates').where({ id: row.id })
              .whereRaw("estimate_data -> 'prepayAutoChargeJob' ->> 'claim_token' = ?", [job.claim_token || ''])
              .update({
                estimate_data: db.raw(
                  "jsonb_set(estimate_data, '{prepayAutoChargeJob}', (estimate_data -> 'prepayAutoChargeJob') || ?::jsonb)",
                  [JSON.stringify({ authentication_required: true })],
                ),
              });
            return true;
          });
          scaTerminal = fencedSca.ceded !== true && fencedSca.result === true;
        } catch (scaErr) {
          logger.warn(`[recurring-cof] prepay sweep SCA-decline triage failed for invoice ${job.invoice_id}: ${scaErr.message}`);
        }
        if (!scaTerminal) {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id}: 3DS-declined intent not confirmed terminal — no pay link this pass`);
          continue;
        }
      }
      // Collections DISPUTE hold (owner ruling 2026-09-30): the fallback pay link
      // is sent by the direct sender, which does not check the hold. A charge
      // failure that never reached the hold-aware charge guard (a missing saved
      // method, a refused enrollment, a stamped authentication_required) must not
      // deliver a pay link during a dispute - or when the hold cannot be verified.
      // Nothing terminal: the job stays claimed so the stale-claim lease retries it
      // after the office releases the hold.
      const fallbackHold = await require('./collections/collection-hold')
        .messagingHeldByCollectionHold(invoice?.customer_id || row.customer_id);
      if (fallbackHold.held) {
        logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id} invoice ${job.invoice_id}: ${fallbackHold.reason === 'lookup_failed' ? 'collections hold lookup failed' : 'collections dispute hold'} - no fallback pay link, retried after release`);
        continue;
      }
      let fallbackDelivered = false;
      // Codex round-8 audit P1 (#4131): same settled_zero_due /
      // covered_by_credit distinction as the payer branch above — a
      // fully-offset invoice resolves ok: true with no pay link ever sent.
      let fallbackSettled = false;
      let fallbackCreditCovered = false;
      try {
        // A deferred year's fallback pay link never auto-applies account
        // credit: the bill may have been raised above what the customer
        // approved, and a preflight read of it would race the edit (GitHub
        // Codex #5656 r1). The credit stays on the account; the customer pays
        // the bill as sent.
        const fallbackOptions = deferredToFirstVisit ? { skipAccountCreditAutoApply: true } : null;
        const fencedDelivery = fallbackOptions
          ? await withJobFence(async () => require('./invoice').sendViaSMSAndEmail(job.invoice_id, fallbackOptions))
          : await withJobFence(async () => require('./invoice').sendViaSMSAndEmail(job.invoice_id));
        if (fencedDelivery.ceded) {
          logger.warn(`[recurring-cof] prepay sweep ceding estimate ${row.id}: claim superseded before fallback delivery`);
          continue;
        }
        // The direct sender's own default-on hold check (backstop behind the
        // pre-check above): a hold that landed in between is a wait - no alert,
        // nothing resolved, the lease retries after the release.
        if (fencedDelivery.result?.code === 'COLLECTION_HOLD_DEFER') {
          logger.warn(`[recurring-cof] prepay sweep deferring estimate ${row.id} invoice ${job.invoice_id}: collections dispute hold at the sender - retried after release`);
          continue;
        }
        ({ settled: fallbackSettled, delivered: fallbackDelivered, creditCovered: fallbackCreditCovered } = classifyDeliveryOutcome(fencedDelivery.result));
      } catch (sendErr) {
        logger.error(`[recurring-cof] prepay sweep pay-link delivery failed for invoice ${job.invoice_id}: ${sendErr.message}`);
      }
      // Owner R2: a deferred job whose pay link went out (or settled) gets its
      // Billing alert reconciled from the job's state (paf-prepay-release.js
      // reconcileAlerts, run below and on every pass). Anything else keeps
      // the stranded-charge alert.
      if (!(deferredToFirstVisit && (fallbackDelivered || fallbackSettled))) await alertUncollected(
        'Annual prepay accepted — stranded auto-charge could not complete',
        `The accept committed but the prepay auto-charge was interrupted and the recovery charge failed (${err.message}). ${fallbackSettled
          ? (fallbackCreditCovered
            ? 'The invoice settled with nothing due (deposit/account credit covered it) — no pay link was needed.'
            : 'The invoice already had nothing due — no pay link was needed.')
          : fallbackDelivered
            ? 'The pay link was sent — follow up if it goes unpaid.'
            : 'Pay-link delivery ALSO failed — the customer currently has no payment path; the sweep will retry.'}`,
      );
      // Resolve only on CONFIRMED delivery OR a genuine settlement
      // (pre-push Codex P1 r7, extended round-8): a no-channel {ok:false}
      // send must leave the job retryable (the stale-claim lease
      // re-attempts) instead of retiring it with no collection path at all.
      if (fallbackDelivered || fallbackSettled) {
        await resolve('delivered_fallback', { reason: err.message, settled: fallbackSettled });
      }
    }
  }
  // Raise any R2 alert a deferred job's fallback just made due, now rather
  // than on the next pass.
  try {
    await require('./paf-prepay-release').reconcileAlerts();
  } catch (alertErr) {
    logger.warn(`[recurring-cof] deferred prepay alert pass failed: ${alertErr.message}`);
  }
  return { scanned: rows.length, resumed };
}

// Stamped into estimate_data.acceptedRecurringCardSetupIntentId by an accept
// that committed without a verified capture: no SetupIntent may ever be
// recovered/enrolled for it by the setup_intent.succeeded webhook.
const ACCEPTED_NO_CAPTURE_MARKER = 'no_capture_at_accept';

// ---------------------------------------------------------------------------
// ONE collection promise (GitHub Codex #5481 r3 — view-vs-accept consent drift,
// structural fix). What a capture's consent text PROMISES about when money
// moves is a function of: the live policy cohort (after-visit / paused /
// opted out), the tender family the customer actually used (card vs bank),
// and whether the standard first-application invoice is really deferred to
// the first visit or goes out at accept. /data, the capture UI's attestation,
// the accept's in-transaction re-check, the recorded consent snapshot and the
// webhook recovery all read THIS, never their own copies of the predicates.
//
// The after-visit authorization (v12) has card copy only: a bank method has no
// bank-specific variant (the base ACH text already covers a debit after the
// invoice is due), so a bank capture's promise is the base ACH consent.
function normalizeCollectionTender(tender) {
  return tender === 'us_bank_account' || tender === 'ach' ? 'us_bank_account' : 'card';
}

// Where the accept leaves the standard setup / first-application invoice. The
// card lane suppresses delivery ONLY for an invoice attached to the first
// visit (completion reuse finds only attached invoices); an unattached one —
// the SETUP-ONLY shape, or no first scheduled service — keeps the normal
// payable path with a pay link at accept. A lane accept that mints no invoice
// collects nothing at accept either. Shared by the accept's suppression
// branch and the promise below so they cannot drift.
function standardInvoiceDelivery({ laneActive = false, minted = false, attached = false } = {}) {
  const suppressed = !!laneActive && !!minted && !!attached;
  return { suppressed, collectsAtAccept: !!minted && !suppressed };
}

function resolveCollectionPromise({
  policy,
  tender = 'card',
  annualPrepay = false,
  collectsAtAccept = false,
  // GATE_PAF_SETUP_FEE: this accept stamped the setup fee on the first visit
  // (nothing collected at accept), so the capture rendered the after-visit
  // authorization for a fresh card capture — the PR-B cohort or not.
  setupFeeDeferred = false,
} = {}) {
  const t = normalizeCollectionTender(tender);
  const afterVisit = !annualPrepay
    && !collectsAtAccept
    && t === 'card'
    && !!policy
    && policy.required === true
    && (policy.afterVisitCard === true || setupFeeDeferred === true)
    && !afterVisitHeld(policy);
  const variant = afterVisit ? 'after_visit_card' : null;
  return {
    variant,
    version: require('./payment-method-consent-text').consentVersionForVariant(variant, t),
    tender: t,
  };
}

// Does what the capture UI attested it RENDERED equal the promise the accept
// would record? variant must match exactly (null == not attested). When the
// promise is the after-visit text, the version and tender must match too; any
// other promise still rejects a tender the client claims that differs from the
// verified one.
function collectionPromiseMatches(expected, attested = {}) {
  const variant = attested.variant || null;
  if (variant !== (expected.variant || null)) return false;
  if (attested.tender && normalizeCollectionTender(attested.tender) !== expected.tender) return false;
  // A tab that attests its tender also attests the version of the text it
  // rendered for that tender — the base card / ACH text included (GitHub
  // Codex #5481 r5 P1): during a copy rollout an older tab must not have the
  // newer wording recorded. (Older tabs send no tender and keep the legacy
  // checks below.)
  if (attested.tender && attested.version !== expected.version) return false;
  if (expected.variant) {
    if (attested.version !== expected.version) return false;
    if (normalizeCollectionTender(attested.tender) !== expected.tender) return false;
  }
  return true;
}

// True when a no-capture accept must stamp the marker above: the policy is the
// PR-B existing-customer cohort (afterVisitCard is set only while
// GATE_PAF_EXISTING_CUSTOMERS is live, never for prepay, and is cleared by the
// commercial manual-billing exemption), so a tab could have captured an intent
// under the after-visit flow that this accept did not bind. Every other policy
// (gate-off, payer_billed, autopay_already_active, commercial, one-time,
// invoice-mode) keeps estimate_data exactly as it was before PR-B.
function acceptDiscardsBindableCapture(policy) {
  return !!policy && policy.afterVisitCard === true;
}

module.exports = {
  resolvePrepayRecoveryAuthorization,
  ACCEPTED_NO_CAPTURE_MARKER,
  acceptDiscardsBindableCapture,
  normalizeCollectionTender,
  standardInvoiceDelivery,
  resolveCollectionPromise,
  collectionPromiseMatches,
  isRecurringCardOnFileEnabled,
  isPrepayCardAndChargeEnabled,
  payAfterFirstVisitCardRail,
  payAfterFirstVisitSetupFeeRail,
  payAfterFirstVisitInvoiceRail,
  afterVisitHeld,
  explicitAutopayDisable,
  pafExistingDriftUnderLock,
  applyCommercialManualBillingExemption,
  applyMultiHourOfficeScheduleExemption,
  estimateHasSilverPlusDiscount,
  resolveRecurringCardPolicyForEstimate,
  resolveGroupedEstimateOwnerId,
  resolveGroupedEstimateOwnerIds,
  resolveProspectiveAcceptCustomer,
  resolvePrepayChargeMethod,
  prepayChargeMethodKey,
  isAmbiguousSavedMethodChargeError,
  classifySavedMethodChargeInvoice,
  sweepStrandedPrepayAutoCharges,
  createRecurringCardSetupIntentForEstimate,
  replaceRecurringCardIntent,
  retireOrphanedCaptureIntent,
  markAfterVisitCaptureIntent,
  resolveRecurringCaptureTender,
  verifyRecurringCardIntent,
  verifyRecurringCardIntentUnderLock,
  bankTenderAllowedUnderLock,
  completeRecurringCardEnrollment,
  _private: {
    recurringCardIntentMatchesEstimate,
    classifyDeliveryOutcome,
  },
};
