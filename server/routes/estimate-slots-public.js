/**
 * Public slot-availability + reservation routes for the estimate view.
 *
 * GET /api/public/estimates/:token/available-slots
 *   Returns the soonest customer-facing time slots over the next 14 days,
 *   with route-optimal slots labeled in the payload. No auth — token is
 *   the only gate. Rate-limited at 30/min per IP.
 *
 * POST /api/public/estimates/:token/reserve
 *   Body: { slotId }. Creates a 15-minute hold on the chosen slot as a
 *   scheduled_services row with reservation_expires_at set. Rate-limited
 *   at 10/min (tighter than GET — actual writes). Subsequent accept call
 *   commits the reservation; abandoned reservations get reclaimed.
 *
 * POST /api/public/estimates/:token/reserve/:scheduledServiceId/extend
 *   Pushes a live hold's expiry out by another DEFAULT_HOLD_MINUTES, capped
 *   at MAX_HOLD_MINUTES total lifetime since the hold's created_at (see
 *   services/slot-reservation.js's extendReservation). Same 10/min budget as
 *   /reserve.
 *
 * POST /api/public/estimates/:token/ask
 *   Body: { question, selectedFrequency?, serviceMode?, askToken? }.
 *   Answers questions for the public estimate ask bar. Token link + askToken
 *   are the public gate; rate-limited at 20/min.
 *
 * Query params on GET:
 *   ?windowDays=14    override lookahead window
 *   ?expand=true      include full expander list (default true anyway)
 *   ?serviceMode=recurring|one_time
 *   ?selectedFrequency=quarterly|bi_monthly|monthly
 *
 * Errors:
 *   404 — token not found, or estimate expired (expires_at in past)
 *   409 — estimate in terminal state, or slot no longer available
 *   429 — rate limited
 *   5xx — sanitized; logged with full context server-side.
 */
const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const db = require('../models/db');
const logger = require('../services/logger');
const StripeService = require('../services/stripe');
const { getAvailableSlots, findEstimateSlots, invalidateEstimate, MAX_SLOT_HORIZON_DAYS } = require('../services/estimate-slot-availability');
const { addETDays, etDateString } = require('../utils/datetime-et');
const slotReservation = require('../services/slot-reservation');
// Office alert when a customer gets stuck booking, plus the search and hold records (fire-and-forget, never throws).
const stuckAlert = require('../services/estimate-stuck-alert');
const { isCommercialAutoAcceptEstimate } = require('../services/estimate-commercial-identity');
const {
  annualPrepayEligibleForEstimateData,
  buildPricingBundle,
  commercialAcceptDepositExempt,
  isPestServiceName,
  shouldPersistPestOnlyRecurringChoice,
  estimateTrenchingReviewRequired,
  handleEstimateAsk,
  isEstimateAcceptActive,
  matchAcceptCustomerByPhone,
  estimatePublicBlockingState,
  acceptOfficeReviewBody,
  ACCEPT_OFFICE_REVIEW_MESSAGE,
  retireOrDenyDroppedCapture,
  refuseParkedWrite,
  isEstimateCustomerViewable,
  isRodentGuaranteeOnlyEstimate,
  isStructuralOneTimeOnlyEstimate,
  reconcileFrozenMembershipSnapshot,
  resolveAcceptOneTimeTotal,
  resolveEstimateInvoiceMode,
  resolveEstimateQuoteRequirement,
  resolveEstimateAcceptance,
  findLinkedUpcomingAppointment,
  adoptionServiceModesForContract,
  estimateRendersMonthlyBilling,
  verifyEstimateAskToken,
} = require('./estimate-public');

// Termite trenching review-before-booking 409 — mirrors the accept-time gate so a
// slot hold or Stripe intent is never created for a priced trenching-only quote
// that /accept would reject (money-gate mirroring per AGENTS.md).
const TRENCHING_REVIEW_409 = {
  error: 'A Waves specialist will confirm your termite trenching treatment path and schedule your visit — this quote can’t be booked online.',
  reviewBeforeBooking: true,
  reason: 'termite_trenching_review',
};
const { buildEstimateMembershipContext } = require('../services/estimate-membership-context');
const { savepointScope } = require('../utils/savepoint-read');
const { commercialLowConfidenceRange } = require('../services/estimate-delivery-options');
const {
  createCardHoldSetupIntentForEstimate,
  resolveCardHoldPolicy,
} = require('../services/estimate-card-holds');
const {
  createRecurringCardSetupIntentForEstimate,
  replaceRecurringCardIntent,
  resolveRecurringCardPolicyForEstimate,
  markAfterVisitCaptureIntent,
  payAfterFirstVisitSetupFeeRail,
} = require('../services/recurring-card-on-file');
const { recordCheckoutStepReached, CHECKOUT_KIND } = require('../services/estimate-checkout-events');

const TOKEN_RE = /^[a-f0-9]{64}$|^[a-z0-9-]{3,80}$/i;
// The ?timeOfDay= values available-slots passes on (estimate-slot-availability filterTimeOfDay;
// same names as scheduling/parse-when.js VALID_TIME_OF_DAY, where 'any' means no filter).
const SLOT_TIME_OF_DAY = new Set(['morning', 'afternoon', 'evening']);
// Accept both the legacy admin slug tokens (nameSlug-8hex) AND the new
// 64-char hex format. Post-estimate-versions PR every new token will be
// 64-char hex; existing slug tokens remain valid for historical estimates
// and their customer links shouldn't break.

function parseEstimateData(estimate = {}) {
  if (!estimate.estimate_data) return {};
  if (typeof estimate.estimate_data !== 'string') return estimate.estimate_data || {};
  try {
    return JSON.parse(estimate.estimate_data);
  } catch {
    return {};
  }
}

function parseFirstVisitServiceField(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return clean ? { firstVisitService: clean } : {};
}

function resolveSlotServiceMode(estimate = {}, requestedMode = '') {
  if (isStructuralOneTimeOnlyEstimate(parseEstimateData(estimate), estimate)) {
    return 'one_time';
  }
  return requestedMode === 'one_time' ? 'one_time' : 'recurring';
}

// Cache/privacy parity with GET /:token/data (estimate-public.js): these
// responses are tokenized and can carry availability tied to a customer's
// address — no shared-browser or intermediary retention, no referrer leak of
// the tokenized URL. Stamped before any branch so every response path
// (including 4xx/429) carries them.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many requests. Please try again in a minute.' },
}));

// Commercial auto-priced estimates are NOT customer self-schedulable — the team
// sets up the (longer, route-sensitive) commercial visit schedule. Detect them
// so the slots lookup + reservation are blocked: a residential-length 45/60-min
// slot must never be reserved for a commercial job priced from tens of thousands
// of sqft. (The slot profiler falls back to service_interest and can't size the
// commercial visit; per the owner directive, commercial schedules manually.)
// Mirror the slot service's terminal/expired gate (estimate-slot-availability.js
// BLOCKED_STATES_FOR_SLOTS + expires_at) so the commercial manual-scheduling
// short-circuit can't return a 200 for an accepted/declined/expired estimate.
// Returns a sent response (caller must `return` it) or null when eligible.
// 'void' matches the services' terminal set (reserveSlot's ESTIMATE_TERMINAL
// list) so the router and service layers reject the same states.
const SLOT_BLOCKED_STATES = new Set(['accepted', 'declined', 'expired', 'void']);

// A persisted bermuda-suppression estimate takes NO money, holds, or slot
// reservations while GATE_BERMUDA_SUPPRESSION is off — the money-boundary
// mirror of the accept/send/manual-accept gates (codex #3272 r5 P0: a
// PaymentIntent minted gate-on must never finalize gate-off). Returns a
// sent 409 (caller must `return` it) or null when unaffected. Callers'
// row loads all carry estimate_data (`.first()` or an explicit column).
// A persisted area add-on treatment (GATE_AREA_ADDONS off) rides the same rail: same helper, same 409, its own
// code (AREA_ADDONS_GATED), and like the Bermuda shape it is never priced (its replay would throw).
// The 409 body ({ error, code }) or null.
function gatedAddOnRefusal(estimate = {}) {
  return require('../services/pricing-engine/v1-legacy-mapper').gatedAddOnCustomerRefusal(estimate.estimate_data, { pricingAuthority: estimate.pricing_authority });
}
function isSuppressionGatedEstimate(estimate = {}) {
  return !!gatedAddOnRefusal(estimate);
}
// Area add-ons are booked only by a one-time accept: a recurring-mode reserve of an estimate that carries
// one holds nothing (the accept would refuse it). `serviceMode` is passed by the reserve route only.
function recurringAreaAddOnRefusalBody(estimate = {}, serviceMode) {
  const mapper = require('../services/pricing-engine/v1-legacy-mapper');
  return serviceMode && serviceMode !== 'one_time' && mapper.estimateDataCarriesAreaAddOns(estimate.estimate_data, { pricingAuthority: estimate.pricing_authority })
    ? { error: mapper.AREA_ADDONS_ONE_TIME_ONLY_CUSTOMER_MESSAGE, code: mapper.AREA_ADDONS_ONE_TIME_ONLY_CODE } : null;
}
function rejectGatedSuppressionEstimate(res, estimate = {}, { serviceMode } = {}) {
  const body = gatedAddOnRefusal(estimate) || recurringAreaAddOnRefusalBody(estimate, serviceMode);
  return body ? res.status(409).json(body) : null;
}

// The DURABLE call-side verdict (codex P1, PR #3304 GH r10): when a
// quarantine could not write its estimate-side marker, the block lives on
// the CALL — and every route in this router (slots, holds, card intents,
// deposit finalize) reads the estimate only, so a quarantined wrong-lead
// estimate could still expose availability, reserve a scheduled service,
// mint a payment intent, and take money. Same generic 404 as an
// unviewable estimate.
async function rejectCallSideBlockedEstimate(res, estimate = {}) {
  const { callSideBlockForEstimateData } = require('../utils/estimate-claim-sql');
  let data = estimate?.estimate_data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  if (!data || typeof data !== 'object') return null;
  if (await callSideBlockForEstimateData(db, data, { estimateStatus: estimate?.status })) {
    return res.status(404).json({ error: 'Not found' });
  }
  return null;
}

// `deferSuppressionGate`: the four slot routes judge the blocking state BEFORE any no-booking / alternative-payload
// refusal (this Bermuda gate included), so they run the gate themselves right after it (see slotBrowseRefusal).
function rejectIneligibleEstimate(res, estimate = {}, { deferSuppressionGate = false } = {}) {
  // Parity with GET /:token/data's exposure gate (isEstimateCustomerViewable,
  // estimate-public.js): archived, unpublished (draft/scheduled), send_failed,
  // and past-expiry estimates must not expose availability or take holds —
  // same 404 shape /data uses. Callers must SELECT archived_at/status/
  // expires_at for this check to see them. This check runs FIRST: an archived
  // estimate whose status is also terminal (accepted/declined/…) must return
  // the same generic 404 as a missing token — a 409 here would make archived
  // tokens distinguishable from nonexistent ones.
  if (!isEstimateCustomerViewable(estimate)) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (SLOT_BLOCKED_STATES.has(estimate.status)) {
    return res.status(409).json({ error: 'Estimate is no longer active' });
  }
  if (deferSuppressionGate) return null;
  const gated = rejectGatedSuppressionEstimate(res, estimate);
  if (gated) return gated;
  return null;
}

function isCommercialAutoEstimate(estimate = {}) {
  let data = estimate.estimate_data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = {}; } }
  data = data || {};
  if (data.commercialEstimatedPricing === true) return true;
  const isCommercialSvc = (s) => {
    const k = String(s?.service || s?.serviceKey || s?.name || '').toLowerCase();
    return k.includes('commercial_lawn') || k.includes('commercial_tree') || k.includes('commercial_pest')
      || k.includes('commercial_mosquito') || k.includes('commercial_termite') || k.includes('commercial_rodent');
  };
  // Quote-wizard/engine save → engineResult.lineItems; admin save → the mapped
  // result.recurring.services (v1-legacy-mapper). Check both shapes.
  const lineItems = Array.isArray(data.engineResult?.lineItems) ? data.engineResult.lineItems : [];
  if (lineItems.some((li) => li && li.estimatedPricing === true && isCommercialSvc(li) && Number(li.annual) > 0)) {
    return true;
  }
  const recurringRows = [
    ...(Array.isArray(data.result?.recurring?.services) ? data.result.recurring.services : []),
    ...(Array.isArray(data.recurring?.services) ? data.recurring.services : []),
  ];
  return recurringRows.some(isCommercialSvc);
}

// The estimate columns the page's slot gate reads (slotBrowseRefusal).
// The estimate columns the park verdict (contact_review) reads: an unlinked estimate's phone / email / address.
// (+ estimate_group_id: a grouped sibling the accept resolves through its accepted sibling is never parked.)
// (+ customer_phone_typed: a phone the customer typed on the accept card never resolves to an existing customer.)
const ESTIMATE_PARK_COLUMNS = ['customer_id', 'customer_name', 'customer_phone', 'customer_email', 'address', 'estimate_group_id', 'customer_phone_typed'];
// `pricing_authority` rides every projected read: the add-on gates read the AUTHORITATIVE result container (a SERVER reprice
// can leave an empty `result` beside a stale `engineResult` that still lists an add-on).
// (+ source, bill_by_invoice, show_one_time_option: the fields staffChangedQuoteSlotRefusal reads.)
const SLOT_ESTIMATE_COLUMNS = ['id', 'status', 'expires_at', 'archived_at', 'estimate_data', 'pricing_authority', 'monthly_total', 'annual_total', 'onetime_total', 'service_interest', 'source', 'bill_by_invoice', 'show_one_time_option', ...ESTIMATE_PARK_COLUMNS];

// B18 park: the estimate's phone belongs to another customer, so it cannot self-book (contact_review, decided by
// the ONE precedence helper in estimate-public.js - the existing quote-required / trenching refusals each caller
// already makes come first). The same shapes the trenching refusals answer on each path.
async function contactReviewState(estimate, opts) {
  const state = await blockingStateFor(estimate, opts);
  return state?.state === 'contact_review' ? state : null;
}
// What a slot route answers for each state the ONE blocking-state helper reports - never "unblocked" for a state it
// reports (the helper puts quote_required first, so a quote-required estimate whose phone is also contradicted is
// answered as quote_required, not parked and not bookable). The bodies are the ones the other surfaces already use for
// that state: the intent routes' 'Estimate is no longer active' 409 for quote_required (main's slot routes had no
// quote-required refusal of their own: the helper only reports that state when a review state would otherwise apply,
// so a quote-required estimate alone is answered exactly as on main), the trenching 409 / browse shape, and the
// office-review 409 / browse shape. Only contact_review carries `park` (the office alert and hold release).
// The blocking state every route here judges, through the ONE helper. A Bermuda-suppression estimate (refused with its own
// gated 409 by every route here) is never priced for it, so the quote requirement is unresolvable and only the state the
// matcher alone can establish counts: contact_review (the park). For such an estimate any other reported state is ignored,
// so its answer stays main's gated 409 byte-identical when it is not parked.
async function blockingStateFor(estimate, opts = {}) {
  if (!isSuppressionGatedEstimate(estimate)) return estimatePublicBlockingState(estimate, opts);
  const state = await estimatePublicBlockingState(estimate, { ...opts, suppressionGated: true });
  return state?.state === 'contact_review' ? state : null;
}
const ESTIMATE_INACTIVE_409 = { error: 'Estimate is no longer active' };
const TRENCHING_BROWSE_BODY = {
  primary: [], expander: [], availableSlots: [], summary: null,
  reviewBeforeBooking: true,
  message: 'A Waves specialist will confirm your termite trenching treatment path and schedule your visit.',
};
function blockingStateRefusal(state, { browse = false } = {}) {
  if (!state) return null;
  if (state.state === 'quote_required') return { status: 409, body: ESTIMATE_INACTIVE_409 };
  if (state.state === 'termite_trenching_review') {
    return browse ? { status: 200, body: TRENCHING_BROWSE_BODY } : { status: 409, body: TRENCHING_REVIEW_409 };
  }
  return browse
    ? { status: 200, body: parkedSlotBrowseBody() }
    : { status: 409, body: acceptOfficeReviewBody(), park: { rejectedCustomerId: state.rejectedCustomerId } };
}
// A customer's own plan quote that staff changed (the one-time option or invoice billing on): its accept refuses it
// (estimate-public.js, staffChangedQuoteRefusal), so every route here answers that same 409, the slot reads too. It is
// judged after the blocking state (the park comes first, as in the accept) and before every shortcut, inside the two
// shared checks: slotBlockingRefusal (each route's first read, and the card steps' post-Stripe re-read) and
// lockedContactReviewRefusal (the locked reserve and extend rows). The page shows its refused-quote banner (codex
// pre-push P1 x2: a tab opened before the change could hold a time, and a change during the Stripe mint passed).
function staffChangedQuoteSlotRefusal(row) {
  const refusal = require('../services/cancellation-resolution/restart').staffChangedQuoteRefusal(row);
  return refusal ? { status: 409, body: { error: refusal.message, code: refusal.code } } : null;
}
async function slotBlockingRefusal(estimate, opts, shape) {
  return blockingStateRefusal(await blockingStateFor(estimate, opts), shape) || staffChangedQuoteSlotRefusal(estimate);
}
// The re-check a card-intent route runs AFTER its Stripe mint, before a client secret leaves the server: the
// ESTIMATE row is re-read (staff can edit its phone, email or address, or deactivate it, during the mint) and judged
// by the same helper with the candidate cache bypassed. An estimate that is no longer active is withheld too.
// The add-on gate (both intent routes) and the one-time-only rule (the recurring intent passes `requestedServiceMode`) are
// re-judged on the reloaded row as well: an add-on added, or the gate turned off, while Stripe minted the intent. So is a
// plan quote staff changed meanwhile (slotBlockingRefusal).
async function postMintRefusal(estimate, { requestedServiceMode } = {}) {
  const row = await db('estimates').where({ id: estimate.id }).first();
  if (!row || !isEstimateAcceptActive(row)) return { status: 409, body: ESTIMATE_INACTIVE_409 };
  return (await slotBlockingRefusal(row, { fresh: true })) || lockedAreaAddOnRuleRefusal(row, requestedServiceMode);
}
// The ONE exit of both card-intent routes for every response that carries customer-derived content (the success body with
// its client secret, and every exemption answer - saved method, Auto Pay, plan member, payer-billed, ... - which can
// reveal the matched profile's payment state). It re-checks on the reloaded estimate row (postMintRefusal) immediately
// before sending, with or without a minted intent: a candidate that turned contradictory since the early cached check
// gets the park (alert, hold release, review transition) instead. `retireSetupIntentId`: an intent this request minted
// or was asked to replace is retired with the accept's own helper first (503 if Stripe cannot confirm); a card-hold
// intent's pending row is never exposed and is simply withheld. No route may answer with such content any other way
// (pinned by a source-level test).
// The recurring intent's park answer: a replace-payment-method request names an already-succeeded capture
// (`replaceSetupIntentId`) the client drops on this 409, so it is retired with the accept's own helper BEFORE the 409, or
// the abandoned intent stays eligible for later recovery (Stripe unable to confirm = the existing 503).
async function refuseParkedRecurringIntent(res, estimate, parkState, replaceSetupIntentId) {
  if (replaceSetupIntentId) {
    try {
      await retireOrDenyDroppedCapture(estimate, replaceSetupIntentId);
    } catch (retireErr) {
      return res.status(503).json({ error: retireErr.message, code: retireErr.code || 'RECURRING_CARD_RETIRE_FAILED' });
    }
  }
  return res.status(409).json(await refuseParkedWrite(estimate, parkState.rejectedCustomerId));
}
// The card-intent routes answer a staff-changed plan quote (staffChangedQuoteSlotRefusal) after the park decision and
// before any policy answer or Stripe work (codex pre-push P1). A replace request's named capture is retired first, as the
// park does (503 when Stripe cannot confirm).
async function refuseStaffChangedQuoteIntent(res, estimate, replaceSetupIntentId = '') {
  const refusal = staffChangedQuoteSlotRefusal(estimate);
  if (!refusal) return null;
  if (replaceSetupIntentId) {
    try {
      await retireOrDenyDroppedCapture(estimate, replaceSetupIntentId);
    } catch (retireErr) {
      return res.status(503).json({ error: retireErr.message, code: retireErr.code || 'RECURRING_CARD_RETIRE_FAILED' });
    }
  }
  return res.status(refusal.status).json(refusal.body);
}
async function sendRecheckedIntentResponse(res, estimate, status, body, { retireSetupIntentId = null, requestedServiceMode } = {}) {
  const blocked = await postMintRefusal(estimate, { requestedServiceMode });
  if (blocked) {
    if (retireSetupIntentId) {
      try {
        await retireOrDenyDroppedCapture(estimate, retireSetupIntentId);
      } catch (retireErr) {
        return res.status(503).json({ error: retireErr.message, code: retireErr.code || 'RECURRING_CARD_RETIRE_FAILED' });
      }
    }
    return respondNoBookingRefusal(res, estimate, blocked);
  }
  return res.status(status).json(body);
}

// The contact_review check on the LOCKED estimate row, inside the reservation transaction (reserve and extend): the
// phone candidate is read on THAT transaction FOR SHARE NOWAIT, held to its end, so a staff edit of the lone
// candidate cannot land between this read and the hold insert. NOWAIT, not a blocking lock: the transaction already
// holds the estimate row and a customer edit's fan-out locks customer THEN estimate, so waiting could cycle. A row
// someone else holds right now: RESERVE answers the accept's existing retryable refusal (nothing was reserved, the
// client re-tries with the server's sentence); EXTEND skips the lock and extends (`skipOnBusy`) - an extension adds
// no new capacity claim and the accept remains the gate, so a brief customer edit must never discard a valid hold.
// A park refusal carries `park` so the ROUTE can run the park side effects after the transaction (alert + hold release).
const CUSTOMER_BUSY_REFUSAL = {
  status: 409,
  // The sentence and code the accept already answers a busy customer with (no new wording).
  body: { error: 'This account is being updated right now \u2014 please retry your acceptance in a moment.', code: 'CUSTOMER_BUSY_RETRY' },
};
//
// A failed FOR SHARE NOWAIT (55P03) ABORTS the whole PostgreSQL transaction (waves-db 5b: catching the JS error does
// not restore it - the next statement would fail 25P02). So the locked read runs inside a SAVEPOINT on the
// reservation transaction (savepointScope): a 55P03 rolls back ONLY the savepoint, the error is caught after that
// rollback, and the outer transaction stays usable (extend goes on to extend; reserve returns its refusal and the
// route rolls back or continues cleanly). On success the savepoint is RELEASED, not rolled back, so the share lock
// is kept to the outer commit.
// Contention can only cost the contact_review verdict: estimatePublicBlockingState establishes trenching (estimate data) and a
// quote requirement (resolved when the estimate looks parked, via a plain read) BEFORE it ever attempts the NOWAIT candidate
// lock, so by the time a 55P03 can be raised nothing of higher priority is outstanding, and skipping on busy (extend) or
// answering the retryable refusal (reserve) loses nothing but the park decision itself.
// The plan-quote rule (staffChangedQuoteSlotRefusal) reads the row alone, so it is judged after the blocking state, and on
// an extend's busy skip as well.
async function lockedContactReviewRefusal(row, trx, { skipOnBusy = false } = {}) {
  let blocked = null;
  try {
    blocked = blockingStateRefusal(trx
      ? await savepointScope(trx, async (scoped) => blockingStateFor(row, { database: scoped, lock: true }))
      : await blockingStateFor(row, {}));
  } catch (err) {
    if (err?.code !== '55P03') throw err;
    if (!skipOnBusy) return CUSTOMER_BUSY_REFUSAL;
  }
  return blocked || staffChangedQuoteSlotRefusal(row);
}
// The customer an unowned estimate's phone matches - the one its accept will land on - for the add-ons' yearly-limit
// recheck at reserve (area-addon-limits.js limitSubject: a customer known by then has their history read).
async function phoneMatchedCustomerId(row, trx) {
  return (await matchAcceptCustomerByPhone(row, trx)).match?.id || null;
}
// The add-ons' yearly limits on the LOCKED estimate row, for the reserve. The transaction holds the estimate row and nothing else,
// while every staff booking, Mark Won and accept of a customer serializes on that customer's booking fence, so the customer
// whose history is read (the estimate's own, or the phone match of an unowned one) is fenced here BEFORE the read and to the end of
// the reservation: a reserve and a booking of one customer cannot both pass the same allowance. The take is non-blocking
// (the estimate row is held): a busy account is the existing retryable 409, with nothing reserved.
async function lockedAreaAddOnLimitRefusal(row, trx, date) {
  const limits = require('../services/area-addon-limits');
  try {
    return await limits.areaAddOnLimitRefusal(trx, {
      estimate: row,
      appliedOn: date,
      resolveCustomer: () => phoneMatchedCustomerId(row, trx),
      fenceCustomer: (id) => limits.fenceCustomerBookings(trx, id),
      fenceNamed: true,
    });
  } catch (err) {
    if (err?.code === 'CUSTOMER_BUSY_RETRY') return CUSTOMER_BUSY_REFUSAL;
    throw err;
  }
}
// The add-on refusals that need no query, on a freshly read estimate row: the gate (a persisted add-on with the gate off)
// and, when the route passes the requested mode, the one-time-only rule. { status, body } or null.
function lockedAreaAddOnRuleRefusal(row, requestedServiceMode) {
  const body = gatedAddOnRefusal(row)
    || (requestedServiceMode === undefined ? null : recurringAreaAddOnRefusalBody(row, resolveSlotServiceMode(row, requestedServiceMode)));
  return body ? { status: 409, body } : null;
}
// Answer a no-booking refusal; a park refusal first runs the park side effects (deduped office alert, hold release).
async function respondNoBookingRefusal(res, estimate, refusal) {
  if (refusal.park) await refuseParkedWrite(estimate, refusal.park.rejectedCustomerId);
  return res.status(refusal.status).json(refusal.body);
}
function parkedSlotBrowseBody() {
  return {
    primary: [], expander: [], availableSlots: [], summary: null,
    reviewBeforeBooking: true, reason: 'contact_review', message: ACCEPT_OFFICE_REVIEW_MESSAGE,
  };
}

// Everything GET /:token/available-slots can answer with INSTEAD of slots —
// the estimate is refused, terminal, or not self-schedulable (commercial,
// invoice-only renewal, trenching review). null = the page browses slots.
// Also the texting AI's gate (offerableEstimateSlots): it offers an estimate
// time only when this page would.
async function slotBrowseRefusal(estimate) {
  let refusal = null;
  const sink = { status(status) { return { json(body) { refusal = { status, body }; return refusal; } }; } };
  // Fail closed: a helper that refuses without the status().json() chain the
  // sink captures still refuses (generic 404, never a browsable estimate).
  if (await rejectCallSideBlockedEstimate(sink, estimate) || rejectIneligibleEstimate(sink, estimate, { deferSuppressionGate: true })) {
    return refusal || { status: 404, body: { error: 'Not found' } };
  }
  // ORDER (a class of review findings): only true viewability refusals (above: not found, not customer-viewable,
  // terminal) stay ahead of the shared blocking-state check - a parked state must not leak to someone who cannot view the
  // estimate. Every no-booking / alternative-payload shortcut below (Bermuda gate, commercial, guarantee-only) runs
  // AFTER it, so a stale client of a parked commercial or guarantee-only estimate still gets the park (alert, hold
  // release, review transition). The ONE call decides quote_required, trenching and contact_review.
  const blockedState = await slotBlockingRefusal(estimate, {}, { browse: true });
  if (blockedState) return blockedState;
  if (rejectGatedSuppressionEstimate(sink, estimate)) {
    return refusal || { status: 409, body: { error: 'Estimate is no longer active' } };
  }
  if (isCommercialAutoEstimate(estimate)) {
    return {
      status: 200,
      body: {
        primary: [], expander: [], availableSlots: [], summary: null,
        commercialManualScheduling: true,
        message: 'A Waves team member will reach out to schedule your commercial service.',
      },
    };
  }
  // A guarantee-only renewal accepts through the payment-only invoice path —
  // there is NO visit to book, so the slot picker never renders. Return the
  // empty no-booking shape (mirroring the accept-time gate) so a crafted or
  // stale client can't browse slots for an estimate whose accept takes none.
  if (isRodentGuaranteeOnlyEstimate(estimate, parseEstimateData(estimate))) {
    return {
      status: 200,
      body: {
        primary: [], expander: [], availableSlots: [], summary: null,
        invoiceOnlyAcceptance: true,
        message: 'No appointment is needed — this renewal is accepted with an invoice.',
      },
    };
  }
  return null;
}

const MULTI_HOUR_MANUAL_SCHEDULE_MESSAGE = 'Because this service takes over 2 hours, approve online and our office will call to schedule your dedicated time block.';

async function hasLinkedUpcomingAppointmentForEstimate(estimate, estData) {
  if (typeof findLinkedUpcomingAppointment !== 'function') return false;
  const serviceModes = typeof adoptionServiceModesForContract === 'function'
    ? adoptionServiceModesForContract(estimate, estData)
    : undefined;
  return !!(await findLinkedUpcomingAppointment(estimate, estData, serviceModes ? { serviceModes } : {}));
}

function multiHourScheduleRefusal(estimate, { serviceMode = 'recurring', selectedFrequency = '', serviceCadences = undefined, firstVisitService = undefined, browse = false } = {}) {
  const estData = parseEstimateData(estimate);
  if (isCommercialAutoEstimate(estimate) || isRodentGuaranteeOnlyEstimate(estimate, estData)) return null;
  const { evaluateMultiHourOfficeSchedule } = require('../services/pricing-engine/service-duration');
  const check = evaluateMultiHourOfficeSchedule(estimate, estData, {
    serviceMode,
    selectedFrequency,
    serviceCadences,
    ...(firstVisitService ? { firstVisitService } : {}),
  });
  if (!check.multiHourOfficeSchedule) return null;
  const durationFields = {
    ...(check.slotMinutes || check.onSiteMinutes ? { estimatedMinutes: check.slotMinutes || check.onSiteMinutes } : {}),
    ...(check.multiDay ? { multiDay: true } : {}),
  };
  if (browse) {
    let chooserMeta = {};
    try {
      const slotAvail = require('../services/estimate-slot-availability');
      const p = slotAvail.resolveEstimateSlotProfile(estimate, { serviceMode, selectedFrequency, serviceCadences, firstVisitService });
      if (p?.firstVisitChoices?.length > 1) {
        chooserMeta = { metadata: { serviceProfile: { firstVisitChoices: p.firstVisitChoices, selectedFirstService: p.selectedFirstService } } };
      }
    } catch { /* fail-open on mocked unit suites */ }
    return {
      status: 200,
      body: {
        primary: [], expander: [], availableSlots: [], summary: null,
        multiHourManualScheduling: true,
        ...durationFields,
        ...chooserMeta,
        message: MULTI_HOUR_MANUAL_SCHEDULE_MESSAGE,
      },
    };
  }
  return {
    status: 409,
    body: {
      error: MULTI_HOUR_MANUAL_SCHEDULE_MESSAGE,
      multiHourManualScheduling: true,
      ...durationFields,
    },
  };
}

router.get('/:token/available-slots', async (req, res) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }

  // The estimate a failure below is about, for the office's stuck alert.
  let listed = null;
  try {
    const estimate = await db('estimates')
      .where({ token })
      .first(...SLOT_ESTIMATE_COLUMNS);
    if (!estimate) {
      return res.status(404).json({ error: 'Not found' });
    }
    listed = estimate;
    const refusal = await slotBrowseRefusal(estimate);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const windowDays = Number.parseInt(req.query.windowDays, 10);
    const opts = {};
    if (Number.isFinite(windowDays) && windowDays > 0 && windowDays <= MAX_SLOT_HORIZON_DAYS) {
      opts.windowDays = windowDays;
    }
    // Only a known value reaches the lookup: the slot cache key carries opts.timeOfDay, so any other
    // string forced a cache miss (a fresh list build per request) and filtered like 'afternoon'.
    // An unknown value, 'any' or none = no filter. The page itself sends no timeOfDay.
    const timeOfDay = typeof req.query.timeOfDay === 'string' ? req.query.timeOfDay.trim().toLowerCase() : '';
    if (SLOT_TIME_OF_DAY.has(timeOfDay)) opts.timeOfDay = timeOfDay;
    opts.serviceMode = resolveSlotServiceMode(estimate, req.query.serviceMode);
    if (typeof req.query.selectedFrequency === 'string' && req.query.selectedFrequency.trim()) {
      opts.selectedFrequency = req.query.selectedFrequency.trim();
    }
    Object.assign(opts, parseFirstVisitServiceField(req.query.firstVisitService));
    // Bundle combo axes arrive JSON-encoded (?serviceCadences={"mosquito":
    // "seasonal9"}): the mosquito tier changes the seasonal filter/horizon
    // while selectedFrequency stays the pest cadence (codex r14 P1).
    if (typeof req.query.serviceCadences === 'string' && req.query.serviceCadences.trim()) {
      try {
        const parsed = JSON.parse(req.query.serviceCadences);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          opts.serviceCadences = parsed;
        }
      } catch { /* malformed axis param — ignore, stored-row profile applies */ }
    }
    const multiHourBrowse = multiHourScheduleRefusal(estimate, {
      serviceMode: opts.serviceMode,
      selectedFrequency: opts.selectedFrequency,
      serviceCadences: opts.serviceCadences,
      firstVisitService: opts.firstVisitService,
      browse: true,
    });
    if (multiHourBrowse) return res.status(multiHourBrowse.status).json(multiHourBrowse.body);
    // Specific-date browse: ?date=YYYY-MM-DD pins the lookup to a single day.
    // Horizon parity with reserveSlot (slot-reservation.js): the reserve path
    // rejects any slot past the horizon in ET, so browsing must not display
    // far-future days whose every slot would 409 on the first tap. Same ET
    // day-string compare, same strict `>` so the boundary day both displays
    // and reserves. Seasonal selections use the extended winter-gap horizon
    // (their default window opens at the next Feb 1, which can sit past the
    // standard 90 days on Nov 1–2 — codex r10 P2); resolved AFTER
    // serviceMode/selectedFrequency parse so the profile matches reserve's.
    // Silently substituting the default window (the windowDays treatment)
    // would mislead here — the customer asked for a specific day — so an
    // out-of-horizon date is a 400 like find-slots' out-of-bound query.
    const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const slotAvailability = require('../services/estimate-slot-availability');
      // Guarded like slot-reservation's profile resolution — suites mock this
      // module down to the functions they assert on.
      const seasonalBrowse = typeof slotAvailability.resolveEstimateSlotProfile === 'function'
        && typeof slotAvailability.seasonalSelectionProfile === 'function'
        && slotAvailability.seasonalSelectionProfile(
          slotAvailability.resolveEstimateSlotProfile(estimate, opts),
        );
      const browseHorizonDays = seasonalBrowse && typeof slotAvailability.seasonalMaxHorizonDays === 'function'
        ? slotAvailability.seasonalMaxHorizonDays()
        : MAX_SLOT_HORIZON_DAYS;
      const lastBookableDate = etDateString(addETDays(new Date(), browseHorizonDays));
      if (date > lastBookableDate) {
        // The page words this for the customer from the two fields below, so
        // the limit has one source: the horizon this route just compared against.
        return res.status(400).json({
          error: 'date is beyond the booking horizon',
          lastBookableDate,
          horizonDays: browseHorizonDays,
        });
      }
      opts.dateFrom = date;
      opts.dateTo = date;
    }

    try {
      // Offer list: the route check applies (GATE_CUSTOMER_ROUTE_CHECK). The reserve
      // refresh and the text-offer reads below omit `offer` and see the unfiltered list.
      const result = await getAvailableSlots(estimate.id, { ...opts, offer: true });
      stuckAlert.noteSlotAnswer(req, estimate, { windowDays: opts.windowDays, date: opts.dateFrom }, result);
      return res.json(result);
    } catch (svcErr) {
      if (svcErr.code === 'ESTIMATE_NOT_FOUND' || svcErr.code === 'ESTIMATE_EXPIRED') {
        return res.status(404).json({ error: 'Not found' });
      }
      if (svcErr.code === 'ESTIMATE_TERMINAL') {
        return res.status(409).json({ error: 'Estimate is no longer active' });
      }
      throw svcErr;
    }
  } catch (err) {
    stuckAlert.noteSlotListFailed(req, listed, err);
    if (err.code === 'COMBINED_VISIT_UNAVAILABLE') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    if (err.code === 'SLOT_UNAVAILABLE') {
      const unavailable = require('../services/scheduling/arrival-route').capacityError();
      return res.status(409).json({ error: unavailable.message, code: unavailable.code, retry: true });
    }
    logger.error(`[estimate-slots-public] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'unable to load availability', retry: true });
  }
});

// Tighter per-route limiter for POST /reserve (actual writes — 10/min
// stacks below the router-level 30/min GET limiter).
const reserveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many reservation attempts. Please try again in a minute.' },
});

const askLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many questions. Please try again in a minute.' },
});

// Deposit PaymentIntent creation — writes + a Stripe call per request, so
// it rides the same tight 10/min budget as /reserve.
const depositLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many requests. Please try again in a minute.' },
});

// Bound the Waves AI date/time search (each call spends one cheap model call).
const findSlotsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: unauthenticatedAuthLimitKey,
  message: { error: 'Too many searches. Please try again in a minute.' },
});

// POST /:token/find-slots — Waves AI date/time search for the estimate page.
//   Body: { query, serviceMode?, selectedFrequency? }. Returns the same
//   primary/expander slot shape as /available-slots, plus a summary + nearby
//   flag. Token in the URL is the only gate (read-only, like /available-slots).
router.post('/:token/find-slots', findSlotsLimiter, async (req, res) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
  if (!query) return res.status(400).json({ error: 'query required' });
  if (query.length > 500) return res.status(400).json({ error: 'query too long' });

  try {
    const estimate = await db('estimates')
      .where({ token })
      .first(...SLOT_ESTIMATE_COLUMNS);
    if (!estimate) {
      return res.status(404).json({ error: 'Not found' });
    }
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    if (!isEstimateCustomerViewable(estimate)) {
      return res.status(404).json({ error: 'Not found' });
    }
    // Model-backed endpoint — same gate as /ask: require the short-lived signed
    // askToken bound to this estimate, on top of the URL token + rate limit.
    // Unviewable / call-blocked quotes 404 before this check (no existence oracle);
    // terminal states and commercial/invoice short-circuits run AFTER this gate
    // so a bare URL-token holder cannot probe them without a signed askToken.
    if (!verifyEstimateAskToken(req, estimate)) {
      return res.status(403).json({ error: 'estimate_ask_forbidden' });
    }
    const ineligible = rejectIneligibleEstimate(res, estimate, { deferSuppressionGate: true });
    if (ineligible) return ineligible;
    {
      // The shared blocking-state check FIRST (see slotBrowseRefusal): before the Bermuda gate and the no-booking shortcuts.
      const blocked = await slotBlockingRefusal(estimate, {}, { browse: true });
      if (blocked) return res.status(blocked.status).json(blocked.body);
    }
    const gatedFind = rejectGatedSuppressionEstimate(res, estimate);
    if (gatedFind) return gatedFind;
    if (isCommercialAutoEstimate(estimate)) {
      return res.json({
        primary: [], expander: [], availableSlots: [], summary: null,
        commercialManualScheduling: true,
        message: 'A Waves team member will reach out to schedule your commercial service.',
      });
    }
    // No-visit guarantee-only renewal: same no-booking shape as
    // /available-slots — the AI date search must not surface bookable slots
    // for an estimate whose accept takes none.
    if (isRodentGuaranteeOnlyEstimate(estimate, parseEstimateData(estimate))) {
      return res.json({
        primary: [], expander: [], availableSlots: [], summary: null,
        invoiceOnlyAcceptance: true,
        message: 'No appointment is needed — this renewal is accepted with an invoice.',
      });
    }
    const serviceMode = resolveSlotServiceMode(estimate, req.body?.serviceMode);
    const selectedFrequency = typeof req.body?.selectedFrequency === 'string'
      ? req.body.selectedFrequency.trim()
      : '';
    const findServiceCadences = req.body?.serviceCadences && typeof req.body.serviceCadences === 'object'
      && !Array.isArray(req.body.serviceCadences)
      ? req.body.serviceCadences
      : undefined;
    const multiHourFind = multiHourScheduleRefusal(estimate, {
      serviceMode,
      selectedFrequency,
      serviceCadences: findServiceCadences,
      ...parseFirstVisitServiceField(req.body && req.body.firstVisitService),
      browse: true,
    });
    if (multiHourFind) return res.status(multiHourFind.status).json(multiHourFind.body);
    const result = await findEstimateSlots(estimate.id, {
      ...parseFirstVisitServiceField(req.body && req.body.firstVisitService),
      query, serviceMode, selectedFrequency, serviceCadences: findServiceCadences, offer: true,
    });
    stuckAlert.noteSlotAnswer(req, estimate, { search: 'ai' }, result);
    return res.json(result);
  } catch (err) {
    const mapped = {
      ESTIMATE_NOT_FOUND: [404, { error: 'Not found' }],
      ESTIMATE_EXPIRED: [404, { error: 'Not found' }],
      ESTIMATE_TERMINAL: [409, { error: 'Estimate is no longer active' }],
      COMBINED_VISIT_UNAVAILABLE: [409, { error: err.message, code: err.code }],
    }[err.code];
    if (mapped) return res.status(mapped[0]).json(mapped[1]);
    if (err.code === 'SLOT_UNAVAILABLE') {
      const unavailable = require('../services/scheduling/arrival-route').capacityError();
      return res.status(409).json({ error: unavailable.message, code: unavailable.code, retry: true });
    }
    logger.error(`[estimate-slots-public:find-slots] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'unable to search availability', retry: true });
  }
});

router.post('/:token/ask', askLimiter, (req, res, next) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  return handleEstimateAsk(req, res, next);
});

// Anti-loop defense on 409 SLOT_UNAVAILABLE: strip the exact refused (date, windowStart, techId)
// tuple from the refreshed slot lists so a customer can never loop on the same unbookable time.
function parseRefusedSlot(refusedSlotId) {
  const parse = slotReservation._internals?.parseSlotId;
  const parsed = typeof parse === 'function' ? parse(refusedSlotId) : null;
  return parsed ? {
    date: parsed.date, windowStart: String(parsed.windowStart || '').slice(0, 5),
    techId: parsed.techId || null, offerExp: parsed.offerExp ?? null,
  } : null;
}
function slotMatchesRefused(slot, refusedSlotId, parsed) {
  if (!slot) return false;
  if (slot.slotId === refusedSlotId) return true;
  return Boolean(parsed && slot.date === parsed.date && String(slot.windowStart || '').slice(0, 5) === parsed.windowStart && (slot.techId || null) === parsed.techId);
}
function stripRefusedSlotFromRefresh(fresh, refusedSlotId, estimateId) {
  if (!fresh || !refusedSlotId) return fresh;
  const parsed = parseRefusedSlot(refusedSlotId);
  let stripped = 0;
  const drop = (list) => (Array.isArray(list) ? list.filter((s) => (!slotMatchesRefused(s, refusedSlotId, parsed) ? true : ((stripped += 1), false))) : list);
  let primary = drop(fresh.primary);
  let expander = drop(fresh.expander);
  const calendarSlots = drop(fresh.calendarSlots);
  if (stripped > 0) {
    if (Array.isArray(primary) && !primary.length && Array.isArray(expander) && expander.length) [primary, expander] = [[expander[0]], expander.slice(1)];
    logger.warn('[estimate-slots-public] stripped refused slot from 409 refresh', { estimateId, date: parsed?.date || null, windowStart: parsed?.windowStart || null, techId: parsed?.techId || null, stripped });
  }
  return { ...fresh, primary, expander, calendarSlots };
}

async function refreshSlotsAfterConflict(estimate, slotOpts, refusedSlotId) {
  if (typeof invalidateEstimate === 'function') invalidateEstimate(estimate.id);
  const parsed = parseRefusedSlot(refusedSlotId);
  const offerExpired = Number.isFinite(parsed?.offerExp) && parsed.offerExp <= Date.now();
  let fresh = null;
  try {
    fresh = await getAvailableSlots(estimate.id, slotOpts);
    if (!offerExpired) fresh = stripRefusedSlotFromRefresh(fresh, refusedSlotId, estimate.id);
  } catch (freshErr) {
    logger.warn(`[estimate-slots-public] fresh slots lookup failed: ${freshErr.message}`);
  }
  return { fresh, offerExpired, nextBest: fresh?.primary?.[0] || fresh?.expander?.[0] || null };
}

// POST /:token/reserve — create a 15-min hold on a slot
router.post('/:token/reserve', reserveLimiter, async (req, res) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }

  const slotId = req.body && typeof req.body.slotId === 'string' ? req.body.slotId.trim() : '';
  if (!slotId) {
    return res.status(400).json({ error: 'slotId required' });
  }
  const requestedServiceMode = req.body?.serviceMode === 'one_time' ? 'one_time' : 'recurring';
  const selectedFrequency = typeof req.body?.selectedFrequency === 'string'
    ? req.body.selectedFrequency.trim()
    : '';
  const slotOpts = parseFirstVisitServiceField(req.body && req.body.firstVisitService);
  if (selectedFrequency) slotOpts.selectedFrequency = selectedFrequency;
  // Bundle combo axes (codex r14 P1): the mosquito tier can travel as
  // serviceCadences.mosquito while selectedFrequency stays the pest cadence —
  // the reserve-side seasonal redemption check needs it.
  if (req.body?.serviceCadences && typeof req.body.serviceCadences === 'object'
    && !Array.isArray(req.body.serviceCadences)) {
    slotOpts.serviceCadences = req.body.serviceCadences;
  }

  try {
    const estimate = await db('estimates')
      .where({ token })
      .first(...SLOT_ESTIMATE_COLUMNS);
    if (!estimate) {
      return res.status(404).json({ error: 'Not found' });
    }
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    const ineligible = rejectIneligibleEstimate(res, estimate, { deferSuppressionGate: true });
    if (ineligible) return ineligible;
    {
      // The shared blocking-state check FIRST (see slotBrowseRefusal): before the Bermuda gate and the no-booking shortcuts.
      const blocked = await slotBlockingRefusal(estimate, {});
      if (blocked) return respondNoBookingRefusal(res, estimate, blocked);
    }
    slotOpts.serviceMode = resolveSlotServiceMode(estimate, requestedServiceMode);
    const gatedReserve = rejectGatedSuppressionEstimate(res, estimate, { serviceMode: slotOpts.serviceMode });
    if (gatedReserve) return gatedReserve;
    if (isCommercialAutoEstimate(estimate)) {
      return res.status(409).json({
        error: 'Commercial service is scheduled by our team — no self-booking.',
        commercialManualScheduling: true,
      });
    }
    // A guarantee-only renewal has no visit: reserving would mint a
    // scheduled_services hold that accept could then commit — a phantom
    // Rodent Control appointment for a warranty that books nothing. Reject
    // here AND at accept (both halves of the gate, per the half-gate lesson).
    if (isRodentGuaranteeOnlyEstimate(estimate, parseEstimateData(estimate))) {
      return res.status(409).json({
        error: 'No appointment is needed for this renewal — accept without booking.',
        invoiceOnlyAcceptance: true,
      });
    }
    const multiHourReserve = multiHourScheduleRefusal(estimate, {
      serviceMode: slotOpts.serviceMode,
      selectedFrequency: slotOpts.selectedFrequency,
      serviceCadences: slotOpts.serviceCadences,
      firstVisitService: slotOpts.firstVisitService,
      browse: false,
    });
    if (multiHourReserve) return res.status(multiHourReserve.status).json(multiHourReserve.body);

    try {
      const { scheduledServiceId, expiresAt } = await slotReservation.reserveSlot({
        estimateId: estimate.id,
        slotId,
        ...slotOpts,
        // The same blocking states the checks above refuse, re-judged on the LOCKED row inside the service
        // (an estimate that turned trenching-review or contact_review after the pre-transaction read must
        // not consume capacity).
        // The add-on yearly limits are judged on the SELECTED slot's day (`date`), not on today.
        revalidateEstimate: async (row, trx, { date } = {}) => {
          // The add-on gate and the one-time-only rule are re-judged on the LOCKED row too: an estimate revised to carry an
          // add-on (or a gate turned off) after the pre-transaction read must not take a hold the accept would refuse.
          return (await lockedContactReviewRefusal(row, trx))
            || lockedAreaAddOnRuleRefusal(row, requestedServiceMode)
            || (await lockedAreaAddOnLimitRefusal(row, trx, date))
            || multiHourScheduleRefusal(row, {
              serviceMode: resolveSlotServiceMode(row, requestedServiceMode),
              selectedFrequency: slotOpts.selectedFrequency,
              serviceCadences: slotOpts.serviceCadences,
              firstVisitService: slotOpts.firstVisitService,
              browse: false,
            });
        },
      });
      stuckAlert.noteHoldStarted(req, estimate, { scheduledServiceId, expiresAt });
      return res.status(201).json({
        scheduledServiceId,
        expiresAt,
        slotConfirmed: { slotId },
      });
    } catch (svcErr) {
      if (svcErr.code === 'INVALID_SLOT_ID') {
        return res.status(400).json({ error: 'invalid slotId format' });
      }
      if (svcErr.code === 'ESTIMATE_NOT_FOUND' || svcErr.code === 'ESTIMATE_EXPIRED') {
        return res.status(404).json({ error: 'Not found' });
      }
      if (svcErr.code === 'ESTIMATE_TERMINAL') {
        return res.status(409).json({ error: 'Estimate is no longer active' });
      }
      if (svcErr.code === 'ESTIMATE_NO_BOOKING' && svcErr.response) {
        // The locked revalidation refused: the same status and body the route's own checks above return.
        return respondNoBookingRefusal(res, estimate, svcErr.response);
      }
      if (svcErr.code === 'SLOT_UNAVAILABLE') {
        const { fresh, nextBest, offerExpired } = await refreshSlotsAfterConflict(estimate, slotOpts, svcErr.slotId || slotId);
        return res.status(409).json({
          error: 'slot no longer available',
          slotId: svcErr.slotId,
          ...(offerExpired ? { offerExpired: true } : {}),
          nextBest,
          availableSlots: fresh,
        });
      }
      throw svcErr;
    }
  } catch (err) {
    if (err.code === 'COMBINED_VISIT_UNAVAILABLE') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    logger.error(`[estimate-slots-public:reserve] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'unable to reserve slot', retry: true });
  }
});


// POST /:token/deposit-intent — RETIRED VERDICT STUB (owner ruling
// 2026-08-10). Acceptance deposits are permanently not-enforced and the
// mint/quote/finalize/reset machinery was removed — but the accept flow's
// client still consults this endpoint after a non-superseding card/hold
// 409 (its "is a deposit owed after all?" re-check) and treats any 409
// with an exemptReason as "nothing owed — proceed to accept". A 404 here
// would read as a failure and BLOCK those accepts. No PI is minted; no
// Stripe code exists behind this route.
// The quote/finalize/reset legs get the SAME verdict (pre-push P1): they
// were only reachable from inside an open deposit modal — impossible in
// live prod since the flag went dark 2026-07-10 — but a 409 here is also
// exactly what the kill-switch check returned when the flag was off, so
// the stubs preserve the live contract instead of swapping it for 404s.
for (const retiredDepositLeg of ['deposit-intent', 'deposit-quote', 'deposit-finalize', 'deposit-reset']) {
  router.post(`/:token/${retiredDepositLeg}`, depositLimiter, async (req, res) => {
    const token = req.params.token;
    if (!token || !TOKEN_RE.test(token)) {
      return res.status(404).json({ error: 'Not found' });
    }
    return res.status(409).json({ error: 'No deposit is required for this estimate', exemptReason: 'deposits_retired' });
  });
}

// POST /:token/card-hold-intent — Stripe SetupIntent to capture the card that
// HOLDS a one-time visit (dark until ONE_TIME_CARD_HOLD). No money is taken:
// the saved card is charged the final total on completion, and a flat no-show
// fee only if the customer cancels inside the window or isn't home. Gates
// mirror accept: token format, terminal/expired rejection, the quote gate, the
// one-time availability gate, and the card-hold policy (recurring / invoice-
// mode / prepay owe no hold). The client confirms the SetupIntent, then calls
// accept with cardHoldSetupIntentId.
router.post('/:token/card-hold-intent', depositLimiter, async (req, res) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const estimate = await db('estimates').where({ token }).first();
    if (!estimate) return res.status(404).json({ error: 'Not found' });
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    if (estimate.status === 'accepted') return res.status(409).json({ error: 'Estimate already accepted' });
    if (!isEstimateAcceptActive(estimate)) return res.status(409).json({ error: 'Estimate is no longer active' });
    // ORDER (same as the slot routes): the blocking-state decision comes BEFORE the Bermuda gate. A suppression-shaped
    // estimate is never priced here (its quote requirement cannot be resolved), so only the state the matcher alone can
    // establish - contact_review - is judged for it (`suppressionGated`): parked -> the park (alert, hold release,
    // coded 409); not parked -> main's gated 409, byte-identical.
    if (isSuppressionGatedEstimate(estimate)) {
      const gatedPark = await contactReviewState(estimate, {});
      if (gatedPark) return res.status(409).json(await refuseParkedWrite(estimate, gatedPark.rejectedCustomerId));
      return rejectGatedSuppressionEstimate(res, estimate);
    }
    await reconcileFrozenMembershipSnapshot(estimate);

    const estData = parseEstimateData(estimate);
    const pricingBundle = await buildPricingBundle(estimate);
    const quoteRequirement = resolveEstimateQuoteRequirement(pricingBundle, estData);
    if (quoteRequirement.quoteRequired) {
      return res.status(409).json({ error: 'Estimate is no longer active' });
    }
    if (estimateTrenchingReviewRequired(estData)) {
      return res.status(409).json(TRENCHING_REVIEW_409);
    }
    // B18 park: no card is captured for an estimate whose phone belongs to another customer (the accept
    // refuses it; the office has been told). A failed lookup fails closed (the route's own 500).
    {
      const parkState = await contactReviewState(estimate, { estData, quoteRequirement });
      if (parkState) return res.status(409).json(await refuseParkedWrite(estimate, parkState.rejectedCustomerId));
    }
    const changedHoldQuote = await refuseStaffChangedQuoteIntent(res, estimate);
    if (changedHoldQuote) return changedHoldQuote;

    // The hold only applies to a one-time booking — mirror accept's one-time
    // availability gate before minting the intent so a one_time request on an
    // estimate whose accept would reject one-time mode never captures a card.
    const isOneTimeOnly = isStructuralOneTimeOnlyEstimate(estData, estimate);
    if (req.body?.serviceMode === 'one_time' && !isOneTimeOnly) {
      const oneTimeChoicePrice = resolveAcceptOneTimeTotal(estimate, pricingBundle);
      const canChooseOneTime = !!estimate.show_one_time_option && oneTimeChoicePrice > 0;
      if (!canChooseOneTime) {
        return res.status(400).json({ error: 'one-time option is not available for this estimate' });
      }
    }
    const treatAsOneTime = req.body?.serviceMode === 'one_time' || isOneTimeOnly;
    if (treatAsOneTime
      && multiHourScheduleRefusal(estimate, { serviceMode: 'one_time', browse: false })
      && !(await hasLinkedUpcomingAppointmentForEstimate(estimate, estData))) {
      return await sendRecheckedIntentResponse(res, estimate, 409, {
        error: 'No card hold is required for this estimate',
        exemptReason: 'multi_hour_office_schedule',
      });
    }

    const policy = resolveCardHoldPolicy({
      treatAsOneTime,
      // Effective invoice mode (admin flag OR derived guarantee-only renewal)
      // — mirrors accept's card-hold gate: invoice-mode accepts owe no hold.
      billByInvoice: resolveEstimateInvoiceMode(estimate, estData),
      paymentMethodPreference: req.body?.paymentMethodPreference === 'prepay_annual' ? 'prepay_annual' : null,
    });
    if (!policy.required) {
      return await sendRecheckedIntentResponse(res, estimate, 409, { error: 'No card hold is required for this estimate', exemptReason: policy.exemptReason || null });
    }

    // Auto-satisfy (spec §3.2: existing customers with a saved card are
    // never re-asked): a saved consented card backs the hold at accept, so
    // no capture modal — the 409 exemptReason makes the client fall through
    // to accept, where the gate resolves the same saved method. Lookup
    // failure mints normally (fail toward asking).
    let savedMethodCovers = false;
    try {
      // Phone-only estimates: resolve the same unambiguous customer match
      // the accept gate + transaction use, or an existing customer's saved
      // card is invisible here and they get re-asked (r4 P2).
      let holdCustomerId = estimate.customer_id || null;
      if (!holdCustomerId && estimate.customer_phone) {
        const { match } = await matchAcceptCustomerByPhone(estimate);
        holdCustomerId = match?.id || null;
      }
      const savedCard = holdCustomerId
        ? await require('../services/payment-method-consents').findConsentedChargeableCard(holdCustomerId)
        : null;
      savedMethodCovers = !!savedCard?.stripe_payment_method_id;
    } catch (err) {
      logger.warn(`[estimate-slots-public:card-hold-intent] saved-method check failed — minting capture intent: ${err.message}`);
    }
    // Outside the try above: a failure of the exit's own re-check must not be read as "the saved-method lookup failed".
    if (savedMethodCovers) {
      return await sendRecheckedIntentResponse(res, estimate, 409, { error: 'A saved card already covers this booking', exemptReason: 'saved_method' });
    }

    const intent = await createCardHoldSetupIntentForEstimate(estimate);
    if (!intent) {
      return res.status(503).json({ error: 'Payments are temporarily unavailable. Please call us to confirm your service.' });
    }
    // B18: the park check above ran BEFORE the DB and Stripe work that minted this intent, and the response leaves
    // through sendRecheckedIntentResponse, which re-judges the reloaded estimate row first: a candidate edited in
    // between parks the estimate, and no secret is returned. The pending hold row was never exposed (nothing can
    // confirm it); main has no "abandoned" state for it and the next mint reuses it, so it is left as is.
    // The customer reached the save-a-card step — the only local evidence of
    // it (the SetupIntent lives in Stripe). Non-throwing; feeds the
    // payment-step-abandoned follow-up stage.
    await recordCheckoutStepReached(estimate.id, CHECKOUT_KIND.CARD_HOLD, intent.setupIntentId);
    return await sendRecheckedIntentResponse(res, estimate, 200, {
      success: true,
      clientSecret: intent.clientSecret,
      setupIntentId: intent.setupIntentId,
      noShowFeeAmount: intent.noShowFeeAmount,
      cancelWindowHours: intent.cancelWindowHours,
      // Both estimate UIs bootstrap Stripe Elements from this response — the
      // public estimate pages have no other authenticated key source.
      publishableKey: require('../config/stripe-config').publishableKey,
      // The mode is judged again on the reloaded row: an estimate revised into a recurring plan with an area add-on while
      // the intent was minted answers the one-time-only refusal, and no secret is returned.
    }, { requestedServiceMode: req.body?.serviceMode ?? '' });
  } catch (err) {
    logger.error(`[estimate-slots-public:card-hold-intent] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// POST /:token/recurring-card-intent — Stripe SetupIntent that saves the card
// powering Auto Pay on a RECURRING accept (dark until RECURRING_CARD_ON_FILE).
// No money is taken: the deposit is charged separately through /deposit-intent
// exactly as before, and completed applications later auto-charge the enrolled
// method. Gates mirror accept: token format, terminal/expired rejection, the
// quote gate, and the recurring card policy (one-time / invoice-mode / prepay /
// plan-member / payer-billed / already-on-Auto-Pay owe no card here). The
// client confirms the SetupIntent, then calls accept with
// recurringCardSetupIntentId.
router.post('/:token/recurring-card-intent', depositLimiter, async (req, res) => {
  const token = req.params.token;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const estimate = await db('estimates').where({ token }).first();
    if (!estimate) return res.status(404).json({ error: 'Not found' });
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    if (estimate.status === 'accepted') return res.status(409).json({ error: 'Estimate already accepted' });
    if (!isEstimateAcceptActive(estimate)) return res.status(409).json({ error: 'Estimate is no longer active' });
    // "Use a different payment method" names an already-succeeded capture to replace (handled after the policy checks); it
    // is also what a park (early or late) retires.
    const replaceSetupIntentId = typeof req.body?.replaceSetupIntentId === 'string'
      ? req.body.replaceSetupIntentId.trim()
      : '';
    // ORDER (same as the slot routes and card-hold-intent): the blocking-state decision comes BEFORE the Bermuda gate,
    // and a suppression-shaped estimate is never priced here, so only contact_review is judged for it (see card-hold-intent).
    if (isSuppressionGatedEstimate(estimate)) {
      const gatedPark = await contactReviewState(estimate, {});
      if (gatedPark) return refuseParkedRecurringIntent(res, estimate, gatedPark, replaceSetupIntentId);
      return rejectGatedSuppressionEstimate(res, estimate);
    }
    await reconcileFrozenMembershipSnapshot(estimate);

    const estData = parseEstimateData(estimate);
    const pricingBundle = await buildPricingBundle(estimate);
    const quoteRequirement = resolveEstimateQuoteRequirement(pricingBundle, estData);
    if (quoteRequirement.quoteRequired) {
      return res.status(409).json({ error: 'Estimate is no longer active' });
    }
    if (estimateTrenchingReviewRequired(estData)) {
      return res.status(409).json(TRENCHING_REVIEW_409);
    }
    // B18 park: no card is captured for an estimate whose phone belongs to another customer (see card-hold-intent).
    const recurringParkState = await contactReviewState(estimate, { estData, quoteRequirement });
    if (recurringParkState) return refuseParkedRecurringIntent(res, estimate, recurringParkState, replaceSetupIntentId);
    const changedRecurringQuote = await refuseStaffChangedQuoteIntent(res, estimate, replaceSetupIntentId);
    if (changedRecurringQuote) return changedRecurringQuote;

    // The Auto Pay card only applies to the recurring lane — a one-time
    // request keeps its own card-hold intent endpoint.
    // (The reserve's own resolver: structurally one-time, or the customer asked for one-time.)
    const serviceMode = resolveSlotServiceMode(estimate, req.body?.serviceMode);
    const treatAsOneTime = serviceMode === 'one_time';
    // Area add-ons are booked by the one-time accept only: a recurring-mode request for an estimate that carries one can
    // never be accepted, so no SetupIntent is minted and no payment method is saved for it (a submitted stale intent is
    // retired like every other exempt answer). Same refusal as the reserve and the accept, before any Stripe work.
    const recurringAddOnRefusal = recurringAreaAddOnRefusalBody(estimate, serviceMode);
    if (recurringAddOnRefusal) {
      return await sendRecheckedIntentResponse(res, estimate, 409, recurringAddOnRefusal, { retireSetupIntentId: replaceSetupIntentId });
    }
    // Mirror accept's contact gate BEFORE capturing a card: a recurring accept
    // with no linked customer and no phone is rejected pre-commit
    // (CUSTOMER_CONTACT_REQUIRED — accept-time customer creation is
    // phone-keyed), so letting an email-only estimate confirm a SetupIntent
    // here would strand a captured payment method on an acceptance the server
    // will refuse (Codex #2668 P2). Same shape as /deposit-intent's
    // invoice-mode contact mirror.
    if (!treatAsOneTime && !estimate.customer_id && !estimate.customer_phone) {
      return res.status(400).json({ error: 'Please call Waves to complete this estimate.' });
    }
    // Commercial manual-billing accepts collect nothing at accept — the SAME
    // commercialAcceptDepositExempt predicate the accept gate and
    // /deposit-intent run. Without it, a commercial auto-priced recurring
    // estimate could capture a card the accept-side exemption never enrolls.
    {
      const lc = commercialLowConfidenceRange(estData);
      if (commercialAcceptDepositExempt({
        isCommercialAccept: isCommercialAutoAcceptEstimate(estimate),
        siteConfirmationHold: !treatAsOneTime && lc.hasLowConfidence && !lc.forceSiteQuote,
        treatAsOneTime,
        billByInvoice: resolveEstimateInvoiceMode(estimate, estData),
      })) {
        return await sendRecheckedIntentResponse(res, estimate, 409, { error: 'No card on file is required for this estimate', exemptReason: 'commercial_manual_billing' }, { retireSetupIntentId: replaceSetupIntentId || null });
      }
      if (!treatAsOneTime
        && multiHourScheduleRefusal(estimate, { serviceMode: 'recurring', browse: false })
        && !(await hasLinkedUpcomingAppointmentForEstimate(estimate, estData))) {
        return await sendRecheckedIntentResponse(res, estimate, 409, { error: 'No card on file is required for this estimate', exemptReason: 'multi_hour_office_schedule' }, { retireSetupIntentId: replaceSetupIntentId || null });
      }
    }
    const membership = await buildEstimateMembershipContext(estimate);
    const policy = await resolveRecurringCardPolicyForEstimate({
      estimate,
      membership,
      treatAsOneTime,
      billByInvoice: resolveEstimateInvoiceMode(estimate, estData),
      paymentMethodPreference: req.body?.paymentMethodPreference === 'prepay_annual' ? 'prepay_annual' : null,
    });
    if (!policy.required) {
      return await sendRecheckedIntentResponse(res, estimate, 409, { error: 'No card on file is required for this estimate', exemptReason: policy.exemptReason || null }, { retireSetupIntentId: replaceSetupIntentId || null });
    }

    // "Use a different payment method": the customer already saved one on
    // this estimate's succeeded intent and wants to replace it. The service
    // mints the replacement first, then retires the old intent in Stripe
    // (the accept gate refuses it from here on; the deterministic mint
    // follows it to the replacement). Fails closed on an id that is not
    // this estimate's own capture.
    let intent = null;
    if (replaceSetupIntentId) {
      const replaced = await replaceRecurringCardIntent({ estimate, setupIntentId: replaceSetupIntentId });
      if (!replaced.ok) {
        if (replaced.reason === 'estimate_accepted') return res.status(409).json({ error: 'Estimate already accepted' });
        if (replaced.reason === 'estimate_inactive') return res.status(409).json({ error: 'Estimate is no longer active' });
        return res.status(replaced.reason === 'intent_mismatch' ? 400 : 503).json({
          error: 'We could not switch your payment method. Please refresh this page and try again.',
        });
      }
      intent = replaced.intent;
    } else {
      intent = await createRecurringCardSetupIntentForEstimate(estimate);
    }
    if (!intent) {
      return res.status(503).json({ error: 'Payments are temporarily unavailable. Please call us to confirm your service.' });
    }
    // PR-B (GATE_PAF_EXISTING_CUSTOMERS): stamp the intent's provenance BEFORE
    // the client can confirm it, so a capture this flow produced can only ever
    // enroll through an explicit accept bind — an abandoned one (tab closed,
    // accept later on a no-capture path after the gate moved) is refused by the
    // setup_intent.succeeded recovery instead of read as a legacy capture that
    // would undo an Auto Pay opt-out. Fail closed: no capture without the stamp.
    // GATE_PAF_SETUP_FEE: a fresh capture on the setup-fee rail may render the
    // after-visit authorization too (the setup-fee promise), for a customer
    // with no afterVisitCard marker — stamped the same way, so an abandoned
    // capture is never recovered under the base consent. (Over-stamping a
    // capture whose plan has no setup fee only refuses legacy recovery of an
    // UNBOUND intent: the customer saves the card again.)
    const setupFeeCapture = req.body?.paymentMethodPreference !== 'prepay_annual'
      && require('../config/feature-gates').pafSetupFeeLive()
      && payAfterFirstVisitSetupFeeRail(policy);
    if (policy.afterVisitCard === true || setupFeeCapture) {
      const stamped = await markAfterVisitCaptureIntent(intent.setupIntentId);
      if (!stamped.ok) {
        return res.status(503).json({ error: 'Payments are temporarily unavailable. Please call us to confirm your service.' });
      }
    }
    // B18: the response leaves through sendRecheckedIntentResponse, which re-judges the reloaded estimate row before a
    // client secret leaves the server - the checks above ran before the DB and Stripe work that minted (or replaced) this
    // intent. A candidate edited in between parks the estimate: the minted intent is retired with the accept's own
    // helper (503 if Stripe cannot confirm) and no secret is returned.
    // The customer reached the save-a-card step — the only local evidence of
    // it (the SetupIntent lives in Stripe). Non-throwing; feeds the
    // payment-step-abandoned follow-up stage.
    await recordCheckoutStepReached(estimate.id, CHECKOUT_KIND.RECURRING_CARD, intent.setupIntentId);
    return await sendRecheckedIntentResponse(res, estimate, 200, {
      success: true,
      ...intent,
      capturedMethodType: intent.capturedMethodType || null,
      // Both estimate UIs bootstrap Stripe Elements from this response — the
      // public estimate pages have no other authenticated key source.
      publishableKey: require('../config/stripe-config').publishableKey,
    }, { retireSetupIntentId: intent.setupIntentId, requestedServiceMode: req.body?.serviceMode ?? '' });
  } catch (err) {
    logger.error(`[estimate-slots-public:recurring-card-intent] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'Something went wrong' });
  }
});

// DELETE /:token/reserve/:scheduledServiceId — release a live hold
// when the customer taps "Change my pick" or closes the tab. Narrow —
// only deletes rows still in reservation state (no customer_id). Safe
// to spam; always returns 200 so the client never has to special-case
// "already released."
const HOLD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.delete('/:token/reserve/:scheduledServiceId', reserveLimiter, async (req, res) => {
  const token = req.params.token;
  const scheduledServiceId = req.params.scheduledServiceId;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (!HOLD_ID_RE.test(String(scheduledServiceId || ''))) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const estimate = await db('estimates').where({ token }).first(...SLOT_ESTIMATE_COLUMNS);
    if (!estimate) return res.status(404).json({ error: 'Not found' });
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    if (!isEstimateCustomerViewable(estimate)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const result = await slotReservation.releaseReservation({
      scheduledServiceId,
      estimateId: estimate.id,
    });
    stuckAlert.noteHoldReleased(req, estimate, { scheduledServiceId, released: result.released });
    return res.json({ ok: true, released: result.released });
  } catch (err) {
    logger.error(`[estimate-slots-public:release] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'unable to release reservation' });
  }
});

// POST /:token/reserve/:scheduledServiceId/extend — "extend my hold"
// (2026-09-11 incident: a customer whose 15-min hold ticked over while she
// was still entering payment believed she'd booked and paid). Pushes the
// hold's expiry out by another DEFAULT_HOLD_MINUTES, capped at
// MAX_HOLD_MINUTES total lifetime since the hold was created — same rate
// budget as /reserve since it's a write. Same token/estimate gates as
// /reserve; the underlying grace + cap contract lives in
// slot-reservation.js's extendReservation.
router.post('/:token/reserve/:scheduledServiceId/extend', reserveLimiter, async (req, res) => {
  const token = req.params.token;
  const scheduledServiceId = req.params.scheduledServiceId;
  if (!token || !TOKEN_RE.test(token)) {
    return res.status(404).json({ error: 'Not found' });
  }
  // UUID gate BEFORE any query (hold-grace self-audit): scheduled_services.id is a
  // uuid column, so a malformed id would raise 22P02 and surface as a 500 —
  // an error log, and a distinguishable response for what must be the same
  // generic 404 an unknown hold gets.
  if (!HOLD_ID_RE.test(String(scheduledServiceId || ''))) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const estimate = await db('estimates')
      .where({ token })
      .first(...SLOT_ESTIMATE_COLUMNS);
    if (!estimate) {
      return res.status(404).json({ error: 'Not found' });
    }
    const callBlocked = await rejectCallSideBlockedEstimate(res, estimate);
    if (callBlocked) return callBlocked;
    // (The Bermuda gate is in noBookingRefusal below, AFTER the blocking-state check, on the pre-txn and the locked read.)
    const ineligible = rejectIneligibleEstimate(res, estimate, { deferSuppressionGate: true });
    if (ineligible) return ineligible;
    // The SAME specialized no-booking guards /reserve applies (codex r5 P1),
    // as ONE predicate used twice: here on the pre-txn read, and again inside
    // the service under the estimate's row lock (codex r6 P1) — the route's
    // read can go stale while the txn waits, and these shapes live in
    // estimate_data, which the locked viewability check does not re-derive.
    const noBookingRefusal = async (row, trx, { holdRow = null } = {}) => {
      // The shared blocking-state check FIRST (see slotBrowseRefusal), on the locked row inside the service as well:
      // the locked read of the phone candidate is FOR SHARE NOWAIT in a savepoint, and a briefly held customer row
      // skips it (`skipOnBusy`) rather than failing the extension.
      const blockedRefusal = await lockedContactReviewRefusal(row, trx, { skipOnBusy: true });
      if (blockedRefusal) return blockedRefusal;
      // The suppression gate belongs in the locked recheck too (codex r8 P2):
      // staff can reshape an estimate into a Bermuda-suppression shape after
      // the pre-txn rejectIneligibleEstimate passed, and extending then
      // answers 200 for a quote the customer is refused everywhere else,
      // holding capacity until the next refusal. Same body the pre-txn path
      // returns. The area add-on (GATE_AREA_ADDONS off) is rechecked here too, with its own code.
      const gatedAddOn = gatedAddOnRefusal(row);
      if (gatedAddOn) return { status: 409, body: gatedAddOn };
      if (isCommercialAutoEstimate(row)) {
        return {
          status: 409,
          body: {
            error: 'Commercial service is scheduled by our team — no self-booking.',
            commercialManualScheduling: true,
          },
        };
      }
      if (isRodentGuaranteeOnlyEstimate(row, parseEstimateData(row))) {
        return {
          status: 409,
          body: {
            error: 'No appointment is needed for this renewal — accept without booking.',
            invoiceOnlyAcceptance: true,
          },
        };
      }
      const { inferHeldReservationServiceMode } = require('../services/pricing-engine/service-duration');
      let resolvedHold = holdRow;
      let extendMode = inferHeldReservationServiceMode(resolvedHold);
      if (!extendMode) {
        const defaultMode = resolveSlotServiceMode(row, req.body?.serviceMode || '');
        const defaultRefusal = multiHourScheduleRefusal(row, { serviceMode: defaultMode, browse: false });
        if (!defaultRefusal) return null;
        if (row.show_one_time_option && !resolvedHold) {
          const altMode = defaultMode === 'one_time' ? 'recurring' : 'one_time';
          const altRefusal = multiHourScheduleRefusal(row, { serviceMode: altMode, browse: false });
          if (!altRefusal) {
            resolvedHold = await (trx || db)('scheduled_services')
              .where({ id: scheduledServiceId, source_estimate_id: row.id })
              .whereNull('customer_id')
              .whereNotNull('reservation_expires_at')
              .first('id', 'service_type', 'service_key_snapshot', 'notes', 'reservation_service_mix');
            extendMode = inferHeldReservationServiceMode(resolvedHold);
          }
        }
        if (!extendMode) return defaultRefusal;
      }
      const multiHourExtend = multiHourScheduleRefusal(row, { serviceMode: extendMode, browse: false });
      if (multiHourExtend) return multiHourExtend;
      return null;
    };
    const preTxnRefusal = await noBookingRefusal(estimate);
    if (preTxnRefusal) return respondNoBookingRefusal(res, estimate, preTxnRefusal);

    try {
      const { scheduledServiceId: extendedId, expiresAt } = await slotReservation.extendReservation({
        estimateId: estimate.id,
        scheduledServiceId,
        // Re-run under the estimate's row lock with the LOCKED row.
        revalidateEstimate: noBookingRefusal,
      });
      return res.json({
        scheduledServiceId: extendedId,
        expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt,
      });
    } catch (svcErr) {
      if (svcErr.code === 'RESERVATION_NOT_FOUND' || svcErr.code === 'ESTIMATE_NOT_FOUND' || svcErr.code === 'ESTIMATE_EXPIRED') {
        return res.status(404).json({ error: 'Not found' });
      }
      if (svcErr.code === 'ESTIMATE_NO_BOOKING' && svcErr.response) {
        // The locked revalidation refused — same body the pre-txn guard
        // uses, so the client's existing handling applies unchanged.
        return respondNoBookingRefusal(res, estimate, svcErr.response);
      }
      if (svcErr.code === 'ESTIMATE_TERMINAL') {
        return res.status(409).json({ error: 'Estimate is no longer active' });
      }
      if (svcErr.code === 'HOLD_LIMIT_REACHED') {
        return res.status(409).json({
          error: 'Your time-slot hold has reached its limit — pick a time again',
          code: 'HOLD_LIMIT_REACHED',
          expiresAt: svcErr.expiresAt instanceof Date ? svcErr.expiresAt.toISOString() : svcErr.expiresAt,
        });
      }
      if (svcErr.code === 'SLOT_UNAVAILABLE') {
        return res.status(409).json({
          error: 'slot no longer available',
          code: 'SLOT_UNAVAILABLE',
          slotId: svcErr.slotId,
        });
      }
      if (svcErr.code === 'RESERVATION_EXPIRED') {
        // The blackout recheck's verdict (codex r10 P1): DEFINITIVE, not
        // retryable. Unmapped it fell through to the catch-all 500, which the
        // client treats as "no verdict" and keeps an unusable hold alive.
        return res.status(409).json({
          error: 'Your time-slot hold expired — pick a time again to finish signing up',
          code: 'RESERVATION_EXPIRED',
        });
      }
      throw svcErr;
    }
  } catch (err) {
    logger.error(`[estimate-slots-public:extend] ${err.message}`, { stack: err.stack });
    return res.status(500).json({ error: 'unable to extend hold', retry: true });
  }
});

// The slots the estimate page would show for one estimate, for the texting
// AI's OPEN TIMES (sms-shadow-drafter): the SAME gate (slotBrowseRefusal) and
// the same getAvailableSlots the page's GET runs (default window, the page's
// default service mode), so an offered time is one /reserve would take. null
// when the estimate is not this customer's, or the page would show none.
//
// `fresh` (the send-time recheck only): the same picker read UNCACHED and
// UNCAPPED. The page's default read serves a 5-minute cache other estimates'
// bookings never invalidate, and returns a curated cut (day rotation, scarce
// day pin, route order) in which one unrelated hold change can drop a still-
// bookable quoted slot — so the recheck asks for every slot the page's
// filters allow, straight from the calendar. The draft keeps the default cut.
const FRESH_MAX_SLOTS = 10000;

// Bundle combo axes (the page's serviceCadences memo): each non-pest axis'
// section default, skipping an axis with no rendered section exactly as the
// page does. null = the page sends none (not a bundle, or the bundle fell back
// to one synthetic section); false = cannot be reconstructed reliably (only
// some axes rendered, or no combo priced for the default selection).
function defaultComboCadences(pricing, sections, selectedFrequency, sectionDefault) {
  const combos = Array.isArray(pricing.serviceCadenceCombos) ? pricing.serviceCadenceCombos : [];
  if (!combos.length) return null;
  const axisKeys = Object.keys(combos[0]?.selection || {}).filter((k) => k !== 'pest_control');
  if (!axisKeys.length) return null;
  const cadences = {};
  for (const axis of axisKeys) {
    const section = sections.find((s) => s.key === axis);
    const key = section ? sectionDefault(section) : null;
    if (key) cadences[axis] = String(key);
  }
  const found = Object.keys(cadences).length;
  if (!found) return null;
  if (found !== axisKeys.length) return false;
  const priced = combos.some((combo) => {
    const sel = combo?.selection || {};
    const nonPest = Object.keys(sel).filter((k) => k !== 'pest_control');
    if (nonPest.length !== axisKeys.length || !axisKeys.every((k) => sel[k] === cadences[k])) return false;
    return sel.pest_control ? sel.pest_control === selectedFrequency : true;
  });
  return priced ? cadences : false;
}

// The selection the estimate page opens with — what SlotPicker.jsx sends as
// ?selectedFrequency= / ?serviceCadences= on its first fetch, before the
// customer touches anything. The page derives it from the /data `pricing`
// payload (EstimateViewPage.jsx pricingServices / defaultSelectedForServices /
// selectedPricingFrequencyKey / the serviceCadences memo); the server has no
// helper for it, so this mirrors that derivation over the SAME bundle /data
// serves (buildPricingBundle), keeping every axis the page sends:
//   selectedFrequency — the pest (else first recurring, else first) section's
//     default key (its `selected` / `recommended` frequency, else the first),
//     kept only when pricing.frequencies offers it, else frequencies[0];
//   serviceCadences   — bundles only: each non-pest combo axis' section
//     default key.
// Returns { selectedFrequency, serviceCadences } (either may be null, exactly
// as the page omits them), or null when the default cannot be reconstructed
// reliably (a combo axis with no section or default, or no combo priced for
// the default selection — accept would refuse it too): the caller withholds.
function pageDefaultSlotSelection(pricing) {
  if (!pricing || typeof pricing !== 'object') return null;
  const frequencies = Array.isArray(pricing.frequencies) ? pricing.frequencies : [];
  let sections = Array.isArray(pricing.services) ? pricing.services.filter(Boolean) : [];
  if (!sections.length && frequencies.length) {
    sections = [{ key: 'pest_control', isRecurring: true, frequencies, defaultFrequencyKey: frequencies[0]?.key || null }];
  }
  const sectionDefault = (section) => {
    const own = Array.isArray(section?.frequencies) ? section.frequencies : [];
    return section?.defaultFrequencyKey || own[0]?.key || null;
  };
  const primary = sections.find((s) => s.key === 'pest_control')
    || sections.find((s) => s.isRecurring)
    || sections[0];
  const primaryKey = primary ? sectionDefault(primary) : null;
  const selectedFrequency = frequencies.length
    ? (frequencies.some((f) => f?.key === primaryKey) ? primaryKey : (frequencies[0]?.key || null))
    : primaryKey;

  const cadences = defaultComboCadences(pricing, sections, selectedFrequency, sectionDefault);
  if (cadences === false) return null;
  const serviceCadences = cadences;
  return {
    selectedFrequency: selectedFrequency ? String(selectedFrequency) : null,
    serviceCadences,
  };
}

// A customer selection already saved on the estimate (accept writes it) is
// what resolveEstimateSlotProfile falls back to when no selectedFrequency is
// passed — that path stays exactly as it was.
function hasSavedCustomerSelection(estimate) {
  const selection = parseEstimateData(estimate).customerSelection;
  return !!(selection && (selection.serviceTierKey || selection.frequencyKey || selection.frequency));
}

// The texting AI's estimate for this customer, by the resolver's own two
// rules (estimate-conversion-agent resolveEstimateContext): the estimate is on
// the customer's record, or its customer_phone is the customer's own number —
// the phone fallback the resolver uses for an estimate with no (or another)
// customer_id. Both live drafters run only for a webhook-matched customer, so
// the customer's phone on file stands in for the texting number; a customer
// texting from some other number is offered nothing (fail closed).
function last10Digits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}
async function estimateBelongsToCustomer(estimate, customerId) {
  if (!customerId) return false;
  if (estimate.customer_id && String(estimate.customer_id) === String(customerId)) return true;
  const estimatePhone = last10Digits(estimate.customer_phone);
  if (!estimatePhone) return false;
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('phone');
  return last10Digits(customer?.phone) === estimatePhone;
}

// getAvailableSlots codes for an estimate that is gone or settled: no time to offer, not a failure.
const SETTLED_SLOT_CODES = ['ESTIMATE_NOT_FOUND', 'ESTIMATE_EXPIRED', 'ESTIMATE_TERMINAL'];

// The page's slot picker for an estimate, as its /data resolution decides it: { serviceMode, selection } when the
// picker renders (acceptance contract standard_slot_pick), with the default selection its first fetch sends; null
// when the page shows no picker (quote-required, a linked existing appointment, invoice-only, commercial
// site-confirmation) or cannot rebuild that default (accept would refuse it too). A lookup that fails throws.
// /data reconciles a stale frozen membership snapshot (in memory, never persisted) before building either, so this
// does too: a lapsed plan can reprice the default selection or make the estimate quote-required.
// Shared by the texting AI (offerableEstimateSlots) and the daily no-time-soon check.
// `row`: the caller's own read of this estimate (the 07:05 fill list), so every check it makes reads one revision. The
// picker works on a copy: the snapshot step below may rewrite the row's estimate_data in place.
async function pageSlotPicker(estimateId, { row = null } = {}) {
  const full = row ? structuredClone(row) : await db('estimates').where({ id: estimateId }).first();
  if (!full) return null;
  await reconcileFrozenMembershipSnapshot(full);
  const pricing = await buildPricingBundle(full, { monthlyBilled: await estimateRendersMonthlyBilling(full) });
  const { acceptance } = await resolveEstimateAcceptance(full, parseEstimateData(full), pricing);
  if (acceptance?.mode !== 'standard_slot_pick') return null;
  const serviceMode = resolveSlotServiceMode(full, '');
  // The page's own first fetch (SlotPicker.jsx) always carries the default
  // selectedFrequency / serviceCadences of a recurring estimate — without them
  // the picker sizes the visit from frequencies[0] and unmodified companion
  // rows, a different duration / service mix than the customer's default.
  if (serviceMode === 'one_time' || hasSavedCustomerSelection(full)) return { serviceMode, selection: {} };
  const derived = pageDefaultSlotSelection(pricing);
  if (!derived) return null;
  return {
    serviceMode,
    selection: {
      ...(derived.selectedFrequency ? { selectedFrequency: derived.selectedFrequency } : {}),
      ...(derived.serviceCadences ? { serviceCadences: derived.serviceCadences } : {}),
    },
  };
}

async function offerableEstimateSlots(estimateId, customerId, { fresh = false } = {}) {
  const estimate = await db('estimates').where({ id: estimateId }).first(...SLOT_ESTIMATE_COLUMNS);
  if (!estimate || !(await estimateBelongsToCustomer(estimate, customerId))) return null;
  // Fail closed: a refusal, or a verdict that cannot be read (the park lookup), offers no times.
  if (await slotBrowseRefusal(estimate).catch(() => true)) return null;
  // No picker on the page, so no time the customer could pick; a lookup that fails withholds too.
  let picker;
  try {
    picker = await pageSlotPicker(estimate.id);
  } catch (err) {
    logger.warn(`[estimate-slots-public:offerable] page contract lookup failed (${err.message}); estimate times withheld`);
    return null;
  }
  if (!picker) return null;
  try {
    return await getAvailableSlots(estimate.id, {
      serviceMode: picker.serviceMode,
      ...picker.selection,
      ...(fresh ? { bypassCache: true, maxResults: FRESH_MAX_SLOTS, expanderMaxResults: 0 } : {}),
    });
  } catch (err) {
    if (SETTLED_SLOT_CODES.includes(err.code)) return null;
    throw err;
  }
}

module.exports = router;
module.exports._internals = { SLOT_ESTIMATE_COLUMNS, SETTLED_SLOT_CODES, slotBrowseRefusal, pageSlotPicker, offerableEstimateSlots, pageDefaultSlotSelection, lockedContactReviewRefusal, lockedAreaAddOnLimitRefusal, lockedAreaAddOnRuleRefusal, slotBlockingRefusal, postMintRefusal, stripRefusedSlotFromRefresh };
