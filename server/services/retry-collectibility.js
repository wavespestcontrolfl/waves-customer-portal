/**
 * Retry-sweep collectibility verdict — the ONE implementation of "would the
 * failed-payment retry sweep charge this armed row?".
 *
 * Extracted from processPaymentRetries (billing-cron.js) so that the sweep,
 * the card-expiry exemption (annual-prepay-renewals.js), and any future
 * surface share a single, side-effect-free classifier. Everything here is
 * READ-ONLY: no payment writes, no autopay log, no alerts, no Stripe. The
 * sweep keeps every side effect and switches on `disposition`.
 *
 * Guard ORDER is load-bearing and mirrors the sweep exactly: RESOLUTION
 * guards (the obligation no longer exists — supersede the row) run before
 * STATE guards (autopay disabled/paused — exit without superseding). A state
 * guard firing first would strand an already-satisfied row unsuperseded, and
 * billing-v2 /balance sums unsuperseded failed rows into the customer
 * balance.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { resolveBillingLane, findLiveStampedDuesInvoice } = require('./billing-lane');

// Lazy: annual-prepay-renewals consumes this module for the card-expiry
// exemption, so a top-level require would be circular. Resolved through the
// module object (not destructured) so callers' jest spies keep applying.
function prepay() {
  return require('./annual-prepay-renewals');
}

const REASONS = Object.freeze({
  COLLECTIBLE: 'collectible',
  CUSTOMER_MISSING: 'customer_missing',
  CUSTOMER_DELETED: 'customer_deleted',
  ALREADY_COLLECTED: 'already_collected',
  ABSORBED_ANNUAL_PREPAY: 'absorbed_annual_prepay',
  LANE_NOT_MONTHLY: 'lane_not_monthly',
  AUTOPAY_DISABLED: 'autopay_disabled',
  AUTOPAY_PAUSED: 'autopay_paused',
  PENDING_PREPAY_HOLD: 'pending_prepay_hold',
  AMBIGUOUS_OUTCOME_PARKED: 'ambiguous_outcome_parked',
  SIBLING_ORPHAN_UNRESOLVED: 'sibling_orphan_unresolved',
  DUES_INVOICE_OPEN: 'dues_invoice_open',
});

/**
 * Codex round-2 P0: does an attempt for this SAME customer+month have an
 * unresolved Stripe outcome? Two shapes:
 *   - an unresolved, invoice-less stripe_orphan_charges row (Stripe
 *     accepted a charge but the payments-ledger write failed —
 *     STRIPE_CHARGED_DB_FAILED) — customer-scoped: money may already be
 *     moving for this customer, and the row cannot name its month;
 *   - a 'failed' payments row for this exact obligation month stamped
 *     metadata.ambiguous_outcome (a no-PI connection failure that may or
 *     may not have reached Stripe). The row being classified by the retry
 *     sweep matches here too when it is itself ambiguous — same verdict
 *     as its own no-PI guard, so nothing is lost.
 * A collector that charges again here — a fresh idempotency key, since this
 * is a distinct attempt — risks a genuine double collection while the
 * FIRST outcome is still unverified. Every monthly collector (charge-now,
 * the monthly cron, and this module's own classifier for the retry sweep)
 * must check this before charging, not just before superseding.
 *
 * RESOLUTION (pre-push fallback audit P1): the orphan shape clears through
 * stripe_orphan_charges.resolved. The ambiguous shape clears exactly the
 * way the invoice-level fence in services/stripe.js already documents —
 * a reconciler either links the attempt to a DIFFERENT superseding payment
 * (superseded_by_payment_id pointing at another row) or corrects its
 * metadata.ambiguous_outcome after verifying Stripe. A self-superseded
 * row (superseded_by_payment_id = its own id — the sweep's/charge-now's
 * "parked" marker) is still unresolved and still fences.
 */
/**
 * Codex round-1 P1: charge-now and the daily monthly cron both charge this
 * SAME obligation and must derive the SAME idempotency key from the SAME
 * canonical source, regardless of which one attempted (and possibly
 * declined) FIRST that day — otherwise whichever goes second reuses a key
 * whose recorded parameters (description/metadata) belong to the OTHER
 * caller and Stripe rejects it as a mismatch instead of attempting a fresh
 * charge. The bare `autopay_monthly_<cid>_<ET date>` key (chargeMonthly()'s
 * own default) is used for a customer's FIRST attempt today — a genuine
 * simultaneous race between the two callers still collapses under Stripe
 * idempotency in that case. Once a failed attempt exists for this
 * obligation month (from EITHER caller), every later attempt derives the
 * next `_r<n>` suffix from THAT row's own recorded key, so it is always a
 * key Stripe has never seen and a real charge is attempted.
 */
async function deriveMonthlyChargeIdempotencyKey(customerId, monthKey, conn = db) {
  const [obYear, obMonth] = monthKey.split('-').map(Number);
  const monthStart = `${monthKey}-01`;
  const monthEnd = `${monthKey}-${String(new Date(Date.UTC(obYear, obMonth, 0)).getUTCDate()).padStart(2, '0')}`;
  const todayEt = etDateString();
  const obligationScope = function () {
    this.whereRaw("metadata->>'billed_month' = ?", [monthKey])
      .orWhere(function () {
        this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
          .andWhere('payment_date', '>=', monthStart)
          .andWhere('payment_date', '<=', monthEnd)
          .andWhere('description', 'like', `%${MONTHLY_MARKER}%`);
      });
  };
  // Codex round-3 P1 (second one on this function): the key sequence must
  // advance past EVERY consumed monthly-family key, not only the ones that
  // failed — a charge that SUCCEEDED and was then fully refunded the same
  // ET day still consumed its key at Stripe. Deriving from failures alone
  // handed a deliberate same-day recollection that consumed bare/_r<n> key
  // back, and Stripe replays the original (refunded) PaymentIntent instead
  // of moving new funds. So: no status filter — the most-recently-created
  // row that recorded a key in the SHARED monthly family, whatever its
  // status, is the one to advance from.
  const latestKeyedAttempt = await conn('payments')
    .where({ customer_id: customerId })
    .where(obligationScope)
    // Codex round-2 + round-3 P1: only consider rows that actually
    // recorded a key in the SHARED monthly family (charge-now /
    // chargeMonthly's own bare/_r<n> keys) — POSITIVE match, not "exclude
    // the one bad shape I thought of": a retry-sweep attempt for this same
    // obligation writes its own per-payment-id key
    // (autopay_retry_<paymentId>_<rung>), and the lock-contention deferred
    // row (billing-cron.js) has NO idempotency_key at all — either one
    // being the most-recently-created row must not be mistaken for "no
    // monthly attempt yet, start at 1", which would silently REUSE
    // whatever _r<n> key a genuine monthly attempt already consumed,
    // regardless of insertion order between the families.
    .whereRaw("metadata->>'idempotency_key' LIKE 'autopay_monthly_%'")
    .orderBy('created_at', 'desc')
    .first('metadata');
  let attemptNumber = 0;
  if (latestKeyedAttempt) {
    let priorMeta = {};
    try {
      const raw = latestKeyedAttempt.metadata;
      priorMeta = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
    } catch (_) { /* unparseable legacy metadata — treat as attempt 0 */ }
    const match = /_r(\d+)$/.exec(String(priorMeta.idempotency_key || ''));
    attemptNumber = match ? parseInt(match[1], 10) + 1 : 1;
  }
  // Legacy shape: a collected/refunded monthly row written BEFORE paid rows
  // recorded their key (services/stripe.js now stamps
  // metadata.idempotency_key on success rows too). Such a row dated TODAY
  // consumed one monthly-family key we cannot name — so advance one more
  // step past whatever the keyed rows show rather than risk handing that
  // key out again. Only today matters: the key embeds the ET date, so a
  // key consumed on another day can never collide.
  const keylessConsumedToday = await conn('payments')
    .where({ customer_id: customerId })
    .whereIn('status', ['paid', 'processing', 'refunded'])
    .where('payment_date', '=', todayEt)
    .where(obligationScope)
    .whereRaw("(metadata IS NULL OR metadata->>'idempotency_key' IS NULL)")
    .first('id');
  if (keylessConsumedToday) attemptNumber += 1;
  // An EARLIER month collected today (Charge now with a month picked) carries that month in its
  // key: the bare key is today's, so a never-attempted earlier month would otherwise hand out the
  // same key as today's own dues charge (or another earlier month's), and Stripe would replay one
  // PaymentIntent for both. The current month's key is unchanged (chargeMonthly's own default).
  const monthPart = monthKey === todayEt.slice(0, 7) ? '' : `_${monthKey}`;
  const base = `autopay_monthly_${customerId}_${todayEt}${monthPart}`;
  return attemptNumber > 0 ? `${base}_r${attemptNumber}` : base;
}

// The monthly already-collected predicate, ONE definition shared by the cron's
// locked read and post-contention recheck and by the Intelligence Bar billing
// type card (which asks for the still-`processing` dues alone). Metadata-first
// (billed_month stamp), payment_date window + description marker as the legacy
// fallback; exactly the dedupe charge-now and the retry classifier apply.
// `statuses` narrows the payment statuses; `withDuesInvoice: false` leaves out
// the completion-minted dues invoice fallback (it names no payment row);
// `excludePaymentId` leaves out one row (a caller asking whether ANOTHER row
// collected the month). `onOrAfter` ('YYYY-MM-DD') keeps only rows dated that
// ET day or later: the monthly catch-up asks it with the failed/refunded
// statuses, "did a run on or after this billing date already try this month?".
function monthlyObligationPayments(customerId, { monthKey, monthStart, monthEnd }, { conn = db, statuses, excludePaymentId = null, onOrAfter = null }) {
  let query = conn('payments')
    .where({ customer_id: customerId })
    .whereIn('status', statuses);
  if (excludePaymentId) query = query.whereNot({ id: excludePaymentId });
  if (onOrAfter) query = query.where('payment_date', '>=', onOrAfter);
  return query
    .where(function () {
      this.whereRaw("metadata->>'billed_month' = ?", [monthKey])
        .orWhere(function () {
          this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
            .andWhere('payment_date', '>=', monthStart)
            .andWhere('payment_date', '<=', monthEnd)
            .andWhere('description', 'like', '%WaveGuard Monthly%');
        });
    });
}

async function findCollectedMonthlyPayment(customerId, period, { conn = db, statuses = ['paid', 'processing'], withDuesInvoice = true, excludePaymentId = null, onOrAfter = null } = {}) {
  const { monthKey } = period;
  const payment = await monthlyObligationPayments(customerId, period, { conn, statuses, excludePaymentId, onOrAfter }).first();
  if (payment || !withDuesInvoice) return payment;
  // A live completion-minted dues invoice (paid, processing or still open)
  // IS this month's bill — an unpaid one is collected by the invoice
  // follow-up ladder, never by a second charge. No payment row to name.
  const duesInvoice = await findLiveStampedDuesInvoice(conn, customerId, monthKey);
  return duesInvoice ? { id: null, dues_invoice_id: duesInvoice.id } : undefined;
}

// The retry ladder's length: a failed monthly row is retried while retry_count is below it.
const MAX_RETRY_RUNGS = 3;

// What became of one failed or refunded attempt row for a month (the monthly catch-up asks
// this about the attempt its fence found; billing-cron, GATE_BILLING_MONTHLY_CATCHUP).
//   ARMED: the retry sweep will retry it (armedRetryQuery's rules).
//   ENDED: a path ended it on purpose and told a person or settled it.
//   NONE:  a bare failed row nothing armed or parked: a run died between charge()
//          inserting the row and billing-cron arming it (or the arming write failed).
const ATTEMPT_RECOVERY = Object.freeze({ ARMED: 'armed', ENDED: 'ended', NONE: 'none' });
// The note processPaymentRetries appends when it disarms a row without superseding it
// (lane not monthly, autopay disabled).
const LADDER_STOPPED_NOTE = 'retry ladder stopped';
// Retries are over and the payment is still owed: all of them were used, or the sweep ended them early (a card refused for
// good, or AutoPay switched off).
const retriesOverSql = (table) => `(${table}.retry_count >= ${MAX_RETRY_RUNGS} OR ${table}.failure_reason LIKE 'Final retry failed%'
  OR ${table}.failure_reason LIKE '%${LADDER_STOPPED_NOTE}: autopay disabled%')`;
const metaFlag = (value) => value === true || value === 'true';

function monthlyAttemptRecovery(row) {
  // Refunded: the money went back by a person's decision.
  if (row.status === 'refunded') return ATTEMPT_RECOVERY.ENDED;
  // Superseded: a collector resolved it (another door, Charge now, the sweep's
  // already-collected branch), a retry rung's own row was folded into its original, or a
  // park superseded it by its own id (ambiguous outcome, orphan charge, prepay absorbed).
  if (row.superseded_by_payment_id != null) return ATTEMPT_RECOVERY.ENDED;
  const meta = parseMeta(row);
  // Ambiguous Stripe outcome: charge() stamps it on the row it inserts. Stripe may hold the
  // money, so this row is never one to "charge by hand", even before billing-cron parks it.
  if (metaFlag(meta.ambiguous_outcome)) return ATTEMPT_RECOVERY.ENDED;
  // SCA park: charge() stamps requires_action; billing-cron leaves the row failed and unarmed
  // on purpose and alerts the office (autopay-sca-parked.js).
  if (metaFlag(meta.requires_action)) return ATTEMPT_RECOVERY.ENDED;
  // Ladder exhausted: the last rung disarms the row, pauses service and alerts.
  if (Number(row.retry_count || 0) >= MAX_RETRY_RUNGS) return ATTEMPT_RECOVERY.ENDED;
  // Ladder stopped by the sweep (DISARM), with its note on the row.
  if (String(row.failure_reason || '').includes(LADDER_STOPPED_NOTE)) return ATTEMPT_RECOVERY.ENDED;
  if (row.status === 'failed' && row.next_retry_at != null) return ATTEMPT_RECOVERY.ARMED;
  return ATTEMPT_RECOVERY.NONE;
}

// True when some failed or refunded attempt row for this month, dated `onOrAfter` or later,
// is armed or ended on purpose. False means every such row is a bare failed row: the month
// has no recovery path. Throws on a failed read.
async function monthlyAttemptHasRecovery(customerId, period, { conn = db, onOrAfter = null } = {}) {
  const rows = await monthlyObligationPayments(customerId, period, { conn, statuses: ['failed', 'refunded'], onOrAfter })
    .select('id', 'status', 'superseded_by_payment_id', 'next_retry_at', 'retry_count', 'failure_reason', 'metadata');
  return rows.some((row) => monthlyAttemptRecovery(row) !== ATTEMPT_RECOVERY.NONE);
}

async function hasUnresolvedSiblingStripeOutcome(customerId, monthKey, conn = db) {
  // Codex round-3 P1: an orphan that belongs to an INVOICE (the
  // invoice_card_on_file path and the webhook's invoice fences stamp
  // invoice_id) is provably not a monthly-dues attempt — monthly dues
  // never have an invoice — so it must not fence monthly collection. The
  // remaining invoice-less orphans (charge()'s own autopay_charge /
  // manual_charge shapes) cannot be tied to one obligation month from
  // the row alone, so they still fence — but the sweep treats that fence
  // as "stay armed", never as a self-supersede (see
  // classifyFailedPaymentRetry).
  const orphan = await conn('stripe_orphan_charges')
    .where({ customer_id: customerId, resolved: false })
    .whereNull('invoice_id')
    .first('id', 'stripe_payment_intent_id');
  if (orphan) return { blocked: true, reason: 'unresolved_orphan_charge', detail: orphan };
  const ambiguous = await conn('payments')
    .where({ customer_id: customerId })
    .whereIn('status', ['failed'])
    .whereRaw("metadata->>'billed_month' = ?", [monthKey])
    .whereRaw("COALESCE((metadata->>'ambiguous_outcome')::boolean, false) = true")
    // Reconciled = linked to a DIFFERENT superseding payment (see the
    // RESOLUTION note above); parked = self-superseded, still fences.
    .whereRaw('(superseded_by_payment_id IS NULL OR superseded_by_payment_id = payments.id)')
    .first('id');
  if (ambiguous) return { blocked: true, reason: 'ambiguous_stripe_outcome', detail: ambiguous };
  return { blocked: false };
}

// What the sweep DOES with a row of each reason. `charge` is the only
// disposition that moves money; the others map 1:1 to the sweep's existing
// write/log blocks.
const DISPOSITIONS = Object.freeze({
  CHARGE: 'charge',
  SKIP_SILENT: 'skip_silent',            // no write, no event (customer missing/deleted)
  SUPERSEDE_BY_COLLECTOR: 'supersede_by_collector',
  SELF_SUPERSEDE: 'self_supersede',
  DISARM: 'disarm',                      // next_retry_at cleared, row stays visible
  SKIP_ARMED: 'skip_armed',              // event only, row stays armed
  PARK: 'park',                          // self-supersede + health alert
});

const MONTHLY_MARKER = 'WaveGuard Monthly';
const NON_MONTHLY_MODES = ['per_application', 'per_visit', 'one_time'];

// 'YYYY-MM' / 'YYYY-MM-DD' keys from a payments.payment_date value (DATE
// column — arrives as a Date at UTC midnight or as a 'YYYY-MM-DD' string
// depending on driver config; both slice safely via ISO).
function monthKeyOf(paymentDate) {
  if (!paymentDate) return null;
  if (paymentDate instanceof Date) {
    return Number.isNaN(paymentDate.getTime()) ? null : paymentDate.toISOString().slice(0, 7);
  }
  const s = String(paymentDate);
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : null;
}

function dateKeyOf(paymentDate) {
  if (!paymentDate) return null;
  if (paymentDate instanceof Date) {
    return Number.isNaN(paymentDate.getTime()) ? null : paymentDate.toISOString().slice(0, 10);
  }
  const s = String(paymentDate);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function parseMeta(payment) {
  try {
    return payment.metadata
      ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata)
      : {};
  } catch {
    return {}; // unparseable legacy metadata — treat as unstamped/unclassified
  }
}

function isMonthlyObligationRow(payment) {
  return String(payment?.description || '').includes(MONTHLY_MARKER);
}

// Date-INCLUSIVE pause (autopay-eligibility.isPaused semantics): paused while
// autopay_paused_until >= asOf, resumes the day after. Evaluated against an
// arbitrary ET day so a horizon caller can ask "paused through <horizon>?".
function pausedOn(customer, asOfYmd) {
  if (!customer?.autopay_paused_until) return false;
  const pausedUntil = String(
    customer.autopay_paused_until instanceof Date
      ? customer.autopay_paused_until.toISOString()
      : customer.autopay_paused_until,
  ).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(pausedUntil) && pausedUntil >= asOfYmd;
}

/**
 * Per-run context shared by every row: memoized prepay coverage by
 * obligation date and the pending-prepay hold set, both as of `asOf`.
 *
 * - The sweep calls with no `asOf` (today) and the default connection — the
 *   prepay lookups are then invoked with their bare defaults, exactly as
 *   before.
 * - A horizon caller passes `asOf` (and optionally `conn`).
 *
 * Lookup failures FAIL OPEN (no suppression) so a transient blip cannot
 * stall legitimate collection; a covered customer double-billed in that
 * window is refundable and alarmed by the prepay lane. Each failure is
 * recorded in `lookupWarnings` for callers that need to fail the other way
 * (the card-expiry exemption exempts nobody on a lookup failure).
 */
function loadRetryContext({ asOf = null, conn = db } = {}) {
  const explicit = asOf != null || conn !== db;
  const asOfKey = asOf != null ? asOf : etDateString();
  const coveredByDate = new Map();
  const lookupWarnings = [];
  let pendingPromise = null;

  const coveredIdsOn = async (dateKey) => {
    if (!coveredByDate.has(dateKey)) {
      let ids = new Set();
      try {
        ids = explicit
          ? await prepay().getActivelyCoveredCustomerIds(dateKey, conn)
          : await prepay().getActivelyCoveredCustomerIds(dateKey);
      } catch (err) {
        lookupWarnings.push({ lookup: 'coverage', dateKey, message: err.message });
        logger.warn(`[retry-collectibility] prepay coverage lookup failed for ${dateKey} — proceeding unguarded: ${err.message}`);
      }
      coveredByDate.set(dateKey, ids);
    }
    return coveredByDate.get(dateKey);
  };

  const pendingPrepayIds = () => {
    if (!pendingPromise) {
      pendingPromise = (async () => {
        try {
          return explicit
            ? await prepay().getPaymentPendingCustomerIds(asOfKey, conn)
            : await prepay().getPaymentPendingCustomerIds();
        } catch (err) {
          lookupWarnings.push({ lookup: 'pending_prepay', message: err.message });
          logger.warn(`[retry-collectibility] pending-prepay lookup failed — proceeding unguarded: ${err.message}`);
          return new Set();
        }
      })();
    }
    return pendingPromise;
  };

  return { asOf: asOfKey, conn, coveredIdsOn, pendingPrepayIds, lookupWarnings };
}

/**
 * The sweep's armed-row selector. `dueBy` (inclusive, the sweep's `<= now`)
 * or `dueBefore` (exclusive — a horizon caller's next-midnight bound).
 * Returns the builder so the caller chooses its projection.
 */
function armedRetryQuery(conn = db, { dueBy = null, dueBefore = null, customerIds = null } = {}) {
  const q = conn('payments')
    .where({ status: 'failed' })
    .whereNull('superseded_by_payment_id')
    .where('retry_count', '<', MAX_RETRY_RUNGS)
    .whereNotNull('next_retry_at');
  if (dueBy != null) q.where('next_retry_at', '<=', dueBy);
  if (dueBefore != null) q.where('next_retry_at', '<', dueBefore);
  if (Array.isArray(customerIds)) q.whereIn('customer_id', customerIds);
  return q;
}

/**
 * Classify ONE armed row. Pure: reads `payments` (already-collected sibling,
 * paid-monthly history) and the context's prepay sets; writes nothing.
 *
 * @returns {{ collectible:boolean, reason:string, disposition:string,
 *   isMonthlyObligation:boolean, obligationMonth:string|null,
 *   obligationDateKey:string|null, collectedByPaymentId:*|null,
 *   resolvedLaneMode:string|null }}
 */
async function classifyFailedPaymentRetry({
  payment, customer, ctx, conn = ctx?.conn || db,
  // A surface that could not read the customer row and fails toward "the
  // sweep might charge" (the card-expiry exemption) passes true: the
  // customer-level STATE guards (lane, disabled, paused) are skipped and
  // only the row-level guards decide. The sweep itself never sets this —
  // a missing/deleted customer is a silent skip there.
  allowMissingCustomer = false,
}) {
  const isMonthlyObligation = isMonthlyObligationRow(payment);
  const meta = parseMeta(payment);
  const obligationMonth = meta.billed_month || monthKeyOf(payment.payment_date);
  const obligationDateKey = (obligationMonth && monthKeyOf(payment.payment_date) === obligationMonth)
    ? dateKeyOf(payment.payment_date)
    : (obligationMonth ? `${obligationMonth}-01` : null);
  const base = {
    collectible: false,
    isMonthlyObligation,
    obligationMonth,
    obligationDateKey,
    collectedByPaymentId: null,
    resolvedLaneMode: null,
  };
  const verdict = (reason, disposition, extra = {}) => ({ ...base, reason, disposition, ...extra });

  if (!customer && !allowMissingCustomer) return verdict(REASONS.CUSTOMER_MISSING, DISPOSITIONS.SKIP_SILENT);
  if (customer?.deleted_at) return verdict(REASONS.CUSTOMER_DELETED, DISPOSITIONS.SKIP_SILENT);
  const stateKnown = !!customer;

  // RESOLUTION GUARD: obligation month already collected through another
  // door (admin charge-now, self-pay, an overlapping collection path).
  // Metadata-first (billed_month stamp), payment_date window + description
  // marker as the legacy fallback — exactly the monthly dedupe.
  if (isMonthlyObligation && obligationMonth) {
    const [obYear, obMonth] = obligationMonth.split('-').map(Number);
    const obStart = `${obligationMonth}-01`;
    const obLastDay = new Date(Date.UTC(obYear, obMonth, 0)).getUTCDate();
    const obEnd = `${obligationMonth}-${String(obLastDay).padStart(2, '0')}`;
    const collected = await conn('payments')
      .where({ customer_id: payment.customer_id })
      .whereNot({ id: payment.id })
      .whereIn('status', ['paid', 'processing'])
      .where(function alreadyCollected() {
        this.whereRaw("metadata->>'billed_month' = ?", [obligationMonth])
          .orWhere(function legacyRow() {
            this.whereRaw("(metadata IS NULL OR metadata->>'billed_month' IS NULL)")
              .andWhere('payment_date', '>=', obStart)
              .andWhere('payment_date', '<=', obEnd)
              .andWhere('description', 'like', `%${MONTHLY_MARKER}%`);
          });
      })
      .first();
    if (collected) {
      return verdict(REASONS.ALREADY_COLLECTED, DISPOSITIONS.SUPERSEDE_BY_COLLECTOR, {
        collectedByPaymentId: collected.id,
      });
    }
    // A live completion-minted membership-dues invoice for the obligation
    // month (paid, processing or still open) IS that month's bill — same
    // resolution, one shared lookup with completion and the monthly cron. A
    // paid one names its payment row when there is one; an open one has none
    // (collectedByPaymentId null when the paid invoice left no payment row: the
    // sweep resolves the row against itself).
    const duesInvoice = await findLiveStampedDuesInvoice(conn, payment.customer_id, obligationMonth);
    // An OPEN (unpaid) stamped invoice only defers: the row stays armed and is
    // re-read each sweep (SKIP_ARMED: no charge, no write, no retry_count or
    // ladder movement). Paid → resolved below as already collected; voided or
    // refunded → the invoice stops matching and the row is collectible again.
    if (duesInvoice && !['paid', 'prepaid', 'processing'].includes(String(duesInvoice.status))) {
      return verdict(REASONS.DUES_INVOICE_OPEN, DISPOSITIONS.SKIP_ARMED, { collectedByInvoiceId: duesInvoice.id });
    }
    if (duesInvoice) {
      const duesPayment = await conn('payments')
        .where({ customer_id: payment.customer_id })
        .whereNot({ id: payment.id })
        .whereIn('status', ['paid', 'processing'])
        .whereRaw("metadata->>'invoice_id' = ?", [String(duesInvoice.id)])
        .first('id');
      return verdict(REASONS.ALREADY_COLLECTED, DISPOSITIONS.SUPERSEDE_BY_COLLECTOR, {
        collectedByPaymentId: duesPayment?.id || null,
        collectedByInvoiceId: duesInvoice.id,
      });
    }
    // RESOLUTION GUARD (Codex round-2 P0): a SIBLING attempt for this SAME
    // obligation — a different row than this one — left an unresolved
    // Stripe outcome. Checked here because an orphan/ambiguous row is
    // never 'paid' or 'processing', so the ALREADY_COLLECTED scan above
    // never sees it; parked exactly like this row's OWN ambiguous-outcome
    // guard below (same reason/disposition) so the sweep's existing
    // handling (self-supersede + health alert) applies unchanged.
    const siblingOutcome = await hasUnresolvedSiblingStripeOutcome(payment.customer_id, obligationMonth, conn);
    if (siblingOutcome.blocked) {
      // Codex round-3 P1: an unresolved ORPHAN is customer-scoped, not
      // obligation-scoped (the orphan row carries no billed_month), so it
      // may belong to a different charge entirely — a one-time charge-now,
      // another month. Parking (self-supersede) on it would write this
      // debt off for good and resolving the unrelated orphan later would
      // never resume collection. Fence it as SKIP_ARMED instead: no
      // charge, no write, reclassified from scratch next tick — once the
      // orphan reconciles, the row either supersedes against the
      // collector (if it WAS this obligation) or collects normally. The
      // month-stamped ambiguous-sibling shape below is provably this
      // obligation and keeps the park.
      if (siblingOutcome.reason === 'unresolved_orphan_charge') {
        return verdict(REASONS.SIBLING_ORPHAN_UNRESOLVED, DISPOSITIONS.SKIP_ARMED, {
          unresolvedSibling: siblingOutcome,
        });
      }
      return verdict(REASONS.AMBIGUOUS_OUTCOME_PARKED, DISPOSITIONS.PARK, {
        unresolvedSibling: siblingOutcome,
      });
    }
  }

  // RESOLUTION GUARD: an annual prepay covering the OBLIGATION date absorbs
  // it. Coverage-as-of-today would wrongly write off debt from before the
  // term started; no resolvable obligation date → no absorb (keep
  // collecting).
  if (isMonthlyObligation && obligationDateKey) {
    const coveredIds = await ctx.coveredIdsOn(obligationDateKey);
    if (coveredIds.has(String(payment.customer_id))) {
      return verdict(REASONS.ABSORBED_ANNUAL_PREPAY, DISPOSITIONS.SELF_SUPERSEDE);
    }
  }

  // STATE GUARD (monthly GUARD 3b/3c parity): a monthly obligation row for a
  // customer whose lane is not monthly — explicit non-monthly modes AND NULL
  // rows the resolver classifies non-monthly — with NO successfully paid
  // monthly charge on file is disarmed (likely mis-created; manual triage),
  // deliberately NOT superseded.
  if (isMonthlyObligation && stateKnown) {
    const laneNotMonthly = NON_MONTHLY_MODES.includes(customer.billing_mode)
      || (!customer.billing_mode && resolveBillingLane(customer).mode !== 'monthly_membership');
    if (laneNotMonthly) {
      const paidMonthly = await conn('payments')
        .where({ customer_id: payment.customer_id, status: 'paid' })
        .where('description', 'like', `%${MONTHLY_MARKER}%`)
        .whereNot({ id: payment.id })
        .first();
      if (!paidMonthly) {
        return verdict(REASONS.LANE_NOT_MONTHLY, DISPOSITIONS.DISARM, {
          resolvedLaneMode: resolveBillingLane(customer).mode,
        });
      }
    }
  }

  // STATE GUARD (monthly GUARD 1): autopay disabled — disarm, no supersede.
  if (stateKnown && customer.autopay_enabled === false) {
    return verdict(REASONS.AUTOPAY_DISABLED, DISPOSITIONS.DISARM);
  }

  // STATE GUARD (monthly GUARD 2): paused — skip without disarming.
  if (stateKnown && pausedOn(customer, ctx.asOf)) {
    return verdict(REASONS.AUTOPAY_PAUSED, DISPOSITIONS.SKIP_ARMED);
  }

  // STATE GUARD (monthly GUARD 5): a pending prepay commitment holds a
  // monthly ladder (skip, stay armed) until it activates or cancels.
  if (isMonthlyObligation) {
    const pendingIds = await ctx.pendingPrepayIds();
    if (pendingIds.has(String(payment.customer_id))) {
      return verdict(REASONS.PENDING_PREPAY_HOLD, DISPOSITIONS.SKIP_ARMED);
    }
  }

  // Ambiguous no-PI failure: Stripe may have accepted the charge even though
  // no PaymentIntent came back — re-charging could double-charge, so the
  // sweep parks the row for manual reconciliation. Deterministic no-PI
  // failures (classified at record time) moved no money and keep retrying.
  if (!payment.stripe_payment_intent_id && meta.ambiguous_outcome) {
    return verdict(REASONS.AMBIGUOUS_OUTCOME_PARKED, DISPOSITIONS.PARK);
  }

  return verdict(REASONS.COLLECTIBLE, DISPOSITIONS.CHARGE, { collectible: true });
}

module.exports = {
  MAX_RETRY_RUNGS,
  REASONS,
  DISPOSITIONS,
  loadRetryContext,
  armedRetryQuery,
  isMonthlyObligationRow,
  classifyFailedPaymentRetry,
  hasUnresolvedSiblingStripeOutcome,
  findCollectedMonthlyPayment,
  ATTEMPT_RECOVERY,
  retriesOverSql,
  monthlyAttemptRecovery,
  monthlyAttemptHasRecovery,
  deriveMonthlyChargeIdempotencyKey,
  monthKeyOf,
  _private: { monthKeyOf, dateKeyOf, pausedOn, isMonthlyObligationRow, parseMeta },
};
