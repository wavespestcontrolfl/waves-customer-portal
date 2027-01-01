/**
 * Office alert when a customer gets stuck on the estimate page (owner 2026-11-05, "1, 2 and 3": the estimate page
 * audit's fix 3, with fix 1's second step, the expired-return alert).
 *
 * One standing bell per estimate (category estimate_stuck, dedupeKey estimate_stuck:<id>), rung at most once per
 * Eastern day and sent to the admin phones with a sound (bell-banners.js kind estimate_stuck, 7 AM to 9 PM). A second
 * reason on the same day rewrites the row without ringing it. The headline names the customer; the why is the reason:
 *   "No open times in 90 days."          the page's 90-day look-ahead (client slotLookahead.js) came back empty
 *   "Searched 5 dates, all empty."       five date or Waves AI searches in a row found nothing
 *   "Picked Tue 9 AM, did not finish."   a hold the customer started expired with no booking (the 15-minute sweep)
 *   "The time list did not load."        the time list answered an error
 *   "Approve was refused: <reason>."     Approve was refused for a reason the page does not walk them through
 * and "<name> came back to an expired estimate", with when it expired and what the page offers them.
 *
 * The same bell carries "<name> is still deciding" (owner 2026-11-21, estimate page changes, change 1): the customer
 * tapped "I'm still deciding" and picked what would help. The why is that reason, in the office's words. It keeps
 * its own day (metadata.decidingDay): it rings once per Eastern day, also over a row a booking problem already rang
 * today. The first request that day to talk to a person rings too, so a customer the page promised a call is never
 * hidden behind an earlier alert or one the office already marked done.
 *
 * Each search, hold start and hold end is a row in audit_log (audit-log.js auditEstimateBookingStep), so the next
 * booking audit can see this step; the empty-search count reads the same rows.
 *
 * Nothing here reaches the customer: every route answers exactly as before. Bots, staff browsers and the office
 * network are skipped (customer-page-views.js shouldRecord), and so is an estimate never sent. An accepted, declined
 * or archived estimate never raises, and its standing bell closes on the 5-minute pass (closeSettledStuckAlerts).
 * Every entry point resolves and never throws. A failure logs its error code alone: a query error's text carries
 * its bound values, and on these routes those can include the link token.
 */
const db = require('../models/db');
const logger = require('./logger');
const { alertEpisodesLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { composeAdminAlert, raiseAdminAlert, firstSentence, cutAtWord, breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { fitAction, shortDateET } = require('./admin-alert-names');
const { isInternalTestContact } = require('./internal-test-customers');
const episodes = require('./admin-alert-episodes');

const STUCK_CATEGORY = 'estimate_stuck';
const KEY_PREFIX = `${STUCK_CATEGORY}:`;
const UNSENT_DRAFT_KEY_PREFIX = 'unsent-estimate-drafts:';
const OWN_DRAFT_KEY_PREFIX = 'estimate-unsent:';
const UNSENT_DRAFT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const UNSENT_DRAFT_OVERDUE_AGE_MS = 72 * 60 * 60 * 1000;
const UNSENT_DRAFT_LOOKBACK_DAYS = 14;
const UNSENT_DRAFT_EXCLUDED_SOURCES = ['one_tap_purchase', 'booking_assessment'];
// The page's look-ahead window (client slotLookahead.js LOOKAHEAD_DAYS, the 90-day booking horizon).
const LOOKAHEAD_DAYS = 90;
const EMPTY_SEARCHES = 5;
const SEARCH_TRAIL_ROWS = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
// Answers that book nothing by design (client slotLookahead.js NO_BOOKING_FLAGS): an empty list is expected there.
const NO_BOOKING_FLAGS = ['reviewBeforeBooking', 'commercialManualScheduling', 'invoiceOnlyAcceptance'];
// Approve refusals the page walks the customer through (EstimateViewPage performAccept): one more tap on refreshed
// terms, a busy retry with the time still held, a time to pick again, or a reload into the estimate's no-booking path
// (the Bermuda gate, the area add-on and misting codes of isAreaAddOnNoBookingCode). The office-review park raises
// its own alert. The page's "call the office" billing refusals are not here: the office has to act on those.
// Statuses: 402 is the card, deposit and charge steps, 404 the generic not-found answer, 429 the rate limit.
const ROUTINE_ACCEPT_CODES = new Set([
  'TERMS_VERSION_STALE', 'CONSENT_VARIANT_STALE', 'CONSENT_VERSION_STALE', 'ACCEPT_BILLING_CHANGED',
  'PAYMENT_TIMING_REFRESH', 'SETUP_FEE_TERMS_REFRESH', 'PREPAY_QUOTE_STALE', 'consumer_notice_required',
  'ACCEPT_INVOICE_BUSY_RETRY', 'DEPOSIT_LEDGER_BUSY_RETRY',
  'SLOT_UNAVAILABLE', 'RESERVATION_EXPIRED', 'ACCEPT_NEEDS_OFFICE_REVIEW',
  'BERMUDA_SUPPRESSION_GATED', 'AREA_ADDONS_GATED', 'AREA_ADDON_YEARLY_LIMIT_REACHED', 'AREA_ADDON_HISTORY_UNAVAILABLE',
  'AREA_ADDONS_ONE_TIME_ACCEPT_ONLY', 'MOSQUITO_MISTING_GATED', 'MOSQUITO_MISTING_ACCEPT_PENDING',
  'MOSQUITO_MISTING_INSTALL_UNRESOLVED',
  // A refused plan quote: the page's banner sends the customer back to the portal for a current quote.
  'RESTART_STATE_CHANGED', 'PLAN_START_STATE_CHANGED',
]);
const ROUTINE_ACCEPT_STATUSES = new Set([402, 404, 429]);
// The page's own reads of a refusal's words: these two reload the estimate whatever the code, and an uncoded body
// (an older shape) that names a taken time or a lapsed hold goes back to the time picker.
const ROUTINE_REFUSAL_WORDS = /existing appointment is no longer available|estimate is no longer active/i;
const ROUTINE_UNCODED_WORDS = /slot no longer available|expired|no active reservation/i;
const ACTIONS = {
  stuck: [(who) => `${who} is stuck booking a visit`, (who) => `${who} is stuck booking`],
  expired: [(who) => `${who} came back to an expired estimate`, (who) => `${who} came back, estimate expired`],
  deciding: [(who) => `${who} is still deciding`, (who) => `${who}: still deciding`],
};
// What the customer picked under "What would help you decide?" (estimate-change-request.js STILL_DECIDING_REASONS),
// as the office reads it after "<name> is still deciding". The page tells a customer who picks "Talking to a person
// first" that we will call only when noteStillDeciding answers callPromised: this bell was raised, on an estimate
// with a phone.
const DECIDING_WHY = {
  price: () => 'Wants a lower price.',
  person: (row) => (String(row.customer_phone || '').trim()
    ? 'Wants to talk to a person first; the page said we will call.'
    : 'Wants to talk to a person first; the estimate has no phone number.'),
  quotes: () => 'Is comparing other quotes.',
  timing: () => 'Says it is not the right time yet.',
  other: () => 'Picked Something else and gave no detail.',
};
// The why when the reason's own words break the alert rules.
const PLAIN_WHY = {
  stuck: 'The estimate page could not get them to a booking.',
  expired: 'Their estimate expired before they booked.',
  deciding: 'They said what would help them decide.',
};
const REFUSED = 'Approve was refused';

const metaOf = (value) => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value) || {}; } catch { return {}; }
};

// Runs one entry point: resolves its value, or null after logging the error's code alone (see the header).
async function safely(what, fn) {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`[estimate-stuck] ${what} failed: ${String(err?.code || err?.name || 'error').slice(0, 40)}`);
    return null;
  }
}

// A customer's own browser: not a bot, a staff browser (the admin marker cookie) or the office network.
const customerRequest = (req) => require('./customer-page-views').shouldRecord(req) === true;

function recordStep(action, estimate, metadata) {
  return require('./audit-log').auditEstimateBookingStep({
    action, estimateId: estimate.id, customerId: estimate.customer_id || null, metadata,
  });
}

// Why an estimate's bell is done, or null while it is open: accepted, declined, archived or gone. An expired estimate
// stays open: the office can still help, and the expired-return alert is about one.
function settledReason(row) {
  if (!row) return 'estimate gone';
  const status = String(row.status || '').toLowerCase();
  if (status === 'accepted' || status === 'declined') return `estimate ${status}`;
  return row.archived_at ? 'estimate archived' : null;
}

// The estimate as an alert needs it, or null when none may raise: a bad id, never sent, or settled. `unsentToo`: the
// customer acted on a page the server showed them (a website quote has no send), so a missing send stamp is no bar.
async function openEstimate(estimateId, { unsentToo = false } = {}) {
  if (!UUID_RE.test(String(estimateId || ''))) return null;
  const row = await db('estimates').where({ id: estimateId })
    .first('id', 'status', 'sent_at', 'archived_at', 'expires_at', 'customer_id', 'customer_name', 'customer_phone');
  return row && (row.sent_at || unsentToo) && !settledReason(row) ? row : null;
}

function stuckSpec(estimate, kind, name, why) {
  return {
    area: 'Estimates',
    action: fitAction('Estimates', String(name || '').trim() || 'A customer', ACTIONS[kind]),
    why,
    severity: 'needs-you',
    // The deep link the estimate bells use (EstimatesPageV2 scrolls to ?estimateId=).
    link: `/admin/estimates?estimateId=${estimate.id}`,
    subject: { type: 'estimate', id: String(estimate.id) },
    doneWhen: 'estimate_booked_or_closed',
    who: 'person',
    ...require('./alert-call-button').callButtonField({
      customerId: estimate.customer_id,
      ...(String(estimate.customer_phone || '').trim() ? { estimateId: estimate.id } : {}),
    }),
  };
}

// A name that breaks the alert rules (an emoji, say) becomes "A customer"; a why that still does becomes the plain one.
function composeStuck(estimate, kind, why) {
  let failure;
  for (const [name, text] of [[estimate.customer_name, why], [null, why], [null, PLAIN_WHY[kind]]]) {
    const spec = stuckSpec(estimate, kind, name, text);
    try {
      return { spec, ...composeAdminAlert(spec) };
    } catch (err) {
      failure = err;
    }
  }
  throw failure;
}

// The owner silenced the category (Push Settings). notifyAdmin reads that override only on a fresh insert, so a
// refresh or a reopen of a standing row would still ring and send its banner: a silenced category raises nothing,
// and the 5-minute pass closes its open rows. Only while the bell policy itself is on, as notifyAdmin reads it (the
// rule access-code-found-bell.js and review-low-rating-alert.js follow).
async function categorySilenced() {
  const bellPolicy = require('./notification-bell-policy');
  return bellPolicy.isBellPolicyEnabled() && !(await bellPolicy.bellAllowed({ category: STUCK_CATEGORY }));
}

const ESTIMATE_BOOKING_BELL_LOCK = (estimateId) => `estimate-booking-bell:${estimateId}`;

async function closeSupersededCheckoutBell(trx, estimateId, now) {
  const { openToCloser, doneColumns } = require('./notification-service')._private;
  await openToCloser(
    trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [`portal-unfinished-checkout:${estimateId}`]),
    STUCK_CATEGORY,
  ).update(doneColumns({ by: STUCK_CATEGORY, resolution: 'Superseded by estimate booking alert', at: now, keepExisting: true, conn: trx }));
}

async function raiseStuckCoordinated(estimate, composed, opts, now) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [ESTIMATE_BOOKING_BELL_LOCK(estimate.id)]);
    const callOpts = { ...opts, trx };
    const result = alertEpisodesLive()
      ? await episodes.raiseAdminAlertWithReopen(STUCK_CATEGORY, composed.headline, composed.why, {
        ...callOpts, link: composed.link, metadata: { ...composed.metadata, ...opts.metadata },
      })
      : await raiseAdminAlert(STUCK_CATEGORY, composed.spec, callOpts);
    if (result && !result.suppressed && result.done_at == null) {
      await closeSupersededCheckoutBell(trx, estimate.id, now);
    }
    return result;
  });
}

// Raise, or refresh, the estimate's one bell. `whyFor(row)` words the reason from the estimate read here.
async function raiseStuck(estimateId, kind, whyFor, { now = new Date(), decidingReason = null } = {}) {
  const estimate = await openEstimate(estimateId, { unsentToo: kind === 'deciding' });
  if (!estimate) return { raised: false, reason: 'not_open' };
  if (await categorySilenced()) return { raised: false, reason: 'silenced' };
  const composed = composeStuck(estimate, kind, whyFor(estimate));
  const day = etDateString(now);
  const asksForCall = kind === 'deciding' && decidingReason === 'person';
  const opts = {
    dedupeKey: `${KEY_PREFIX}${estimate.id}`,
    // The day is the version: the first reason of a new Eastern day refreshes the row even in the same words, and
    // rings it; a later reason the same day rewrites it without a ring. One alert per estimate per day.
    dedupeVersion: day,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    // A still-deciding reason keeps its own day (decidingDay): it rings over a row that already rang for a booking
    // problem today, and once a day itself, whatever the row was rewritten with in between. One more ring, with its
    // own day (decidingCallDay): the first request that day to talk to a person. The page promises that customer a
    // call (noteStillDeciding), and a ring reopens a row the office had marked done.
    ringOnRefresh: (existing, existingMeta) => (kind === 'deciding'
      ? existingMeta?.decidingDay !== day || (asksForCall && existingMeta?.decidingCallDay !== day)
      : existingMeta?.stuckDay !== day),
    // triggerKey names the phone banner (bell-banners.js); customerId sits at the top level, where
    // notification-service's test-customer suppression reads it.
    metadata: {
      triggerKey: STUCK_CATEGORY, estimateId: estimate.id, customerId: estimate.customer_id || null,
      stuckDay: day, stuckReason: kind,
      ...(kind === 'deciding' ? { decidingDay: day } : {}), ...(asksForCall ? { decidingCallDay: day } : {}),
    },
  };
  const result = await raiseStuckCoordinated(estimate, composed, opts, now);
  if (!result || result.suppressed) return { raised: false, reason: result ? 'suppressed' : 'notify_failed' };
  logger.info(`[estimate-stuck] ${kind} alert for estimate ${estimate.id}${result.deduped ? ' (standing row)' : ''}`);
  return { raised: true, reason: result.deduped ? 'refreshed' : 'sent' };
}

const slotsIn = (result) => ['primary', 'expander', 'availableSlots']
  .some((list) => Array.isArray(result?.[list]) && result[list].length > 0);

// Five searches in a row that found nothing, counted back from the newest of the estimate's search and hold-start
// rows of the last 24 hours. A search that found times, or a hold the customer started, ends the run.
async function raiseOnEmptyRun(estimate) {
  const trail = await db('audit_log')
    .where({ resource_type: 'estimate', resource_id: estimate.id })
    .whereIn('action', ['estimate_slot_search', 'estimate_hold_started'])
    .whereRaw("created_at > NOW() - interval '24 hours'")
    .orderBy('created_at', 'desc')
    .limit(SEARCH_TRAIL_ROWS)
    .select('action', 'metadata');
  const broken = trail.findIndex((row) => row.action !== 'estimate_slot_search' || metaOf(row.metadata).empty !== true);
  const run = broken === -1 ? trail.length : broken;
  return run >= EMPTY_SEARCHES ? raiseStuck(estimate.id, 'stuck', () => `Searched ${run} dates, all empty.`) : null;
}

// GET available-slots and POST find-slots answered (estimate-slots-public.js). `ask` says which read it was: the
// 14-day list (nothing set), the page's look-ahead ({ windowDays: 90 }), a date browse ({ date }) or a Waves AI
// search ({ search: 'ai' }). The look-ahead's own read of the first open day counts as a date browse that found times.
function noteSlotAnswer(req, estimate, { windowDays = null, date = null, search = null } = {}, result = {}) {
  return safely('slot answer', async () => {
    if (!estimate?.id || NO_BOOKING_FLAGS.some((flag) => result?.[flag]) || !customerRequest(req)) return null;
    const empty = !slotsIn(result);
    const via = search || (date ? 'date' : null);
    if (via) {
      await recordStep('estimate_slot_search', estimate, { via, date: date || null, empty });
      return empty ? raiseOnEmptyRun(estimate) : null;
    }
    // The 90-day list is capped and route-ordered: metadata.firstDayAvailability can name an opening the list left
    // out, and the page reads that day next (client slotLookahead.js fetchLookaheadSlots).
    if (!empty || result?.metadata?.firstDayAvailability?.date || !(Number(windowDays) >= LOOKAHEAD_DAYS)) return null;
    return raiseStuck(estimate.id, 'stuck', () => 'No open times in 90 days.');
  });
}

// The time list answered an error (available-slots' catch). A capacity miss asks the page to retry
// (SLOT_UNAVAILABLE, retry: true), so it is not a dead end.
function noteSlotListFailed(req, estimate, err) {
  return safely('slot list failure', async () => {
    if (!estimate?.id || err?.code === 'SLOT_UNAVAILABLE' || !customerRequest(req)) return null;
    return raiseStuck(estimate.id, 'stuck', () => 'The time list did not load.');
  });
}

// POST reserve took a hold. Its day and start come from the row itself.
function noteHoldStarted(req, estimate, { scheduledServiceId, expiresAt = null } = {}) {
  return safely('hold start', async () => {
    if (!estimate?.id || !scheduledServiceId || !customerRequest(req)) return null;
    const hold = await db('scheduled_services').where({ id: scheduledServiceId }).first('scheduled_date', 'window_start');
    return recordStep('estimate_hold_started', estimate, {
      scheduled_service_id: String(scheduledServiceId),
      date: hold ? dateOnlyString(hold.scheduled_date) || null : null,
      window_start: hold?.window_start || null,
      expires_at: expiresAt || null,
    });
  });
}

// DELETE reserve/:id let a hold go (the page drops a time it no longer shows). The start row has its day and time.
function noteHoldReleased(req, estimate, { scheduledServiceId, released } = {}) {
  return safely('hold release', async () => {
    if (!estimate?.id || !released || !customerRequest(req)) return null;
    return recordStep('estimate_hold_ended', estimate, { scheduled_service_id: String(scheduledServiceId), how: 'released' });
  });
}

// "Tue 9 AM", "Sat 11:30 AM": the hold's own calendar day and Eastern wall-clock start.
function holdLabel(date, windowStart) {
  const ymd = dateOnlyString(date);
  const clock = /^(\d{2}):(\d{2})/.exec(String(windowStart || ''));
  if (!YMD_RE.test(String(ymd || '')) || !clock) return null;
  const h = Number(clock[1]);
  const day = new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return `${day} ${h % 12 || 12}${clock[2] === '00' ? '' : `:${clock[2]}`} ${h < 12 ? 'AM' : 'PM'}`;
}

const startedByCustomer = async (estimateId, holdId) => Boolean(await db('audit_log')
  .where({ resource_type: 'estimate', resource_id: estimateId, action: 'estimate_hold_started' })
  .whereRaw("metadata->>'scheduled_service_id' = ?", [String(holdId)])
  .first('id'));

const liveHoldOf = async (estimateId) => Boolean(await db('scheduled_services')
  .where({ source_estimate_id: estimateId })
  .whereNull('customer_id')
  .whereRaw('reservation_expires_at > NOW()')
  .first('id'));

// The expiry sweep deleted these holds (slot-reservation.js releaseExpiredReservations, DELETE ... RETURNING). Each
// estimate hold's end is recorded. The newest one per estimate raises "Picked <day time>, did not finish." when a
// customer started it (its start was recorded, so never a staff or bot hold), the estimate is still open, and no
// newer hold of it is live (they are still picking).
function noteExpiredHolds(rows) {
  return safely('expired holds', async () => {
    const newest = new Map();
    for (const hold of (rows || []).filter((row) => UUID_RE.test(String(row?.source_estimate_id || '')))) {
      const estimateId = String(hold.source_estimate_id);
      await recordStep('estimate_hold_ended', { id: estimateId }, {
        scheduled_service_id: String(hold.id), how: 'expired',
        date: dateOnlyString(hold.scheduled_date) || null, window_start: hold.window_start || null,
      });
      const seen = newest.get(estimateId);
      if (!seen || new Date(hold.created_at) > new Date(seen.created_at)) newest.set(estimateId, hold);
    }
    for (const [estimateId, hold] of newest) {
      await safely('expired hold', async () => {
        if (!(await startedByCustomer(estimateId, hold.id)) || await liveHoldOf(estimateId)) return null;
        const picked = holdLabel(hold.scheduled_date, hold.window_start) || 'a time';
        return raiseStuck(estimateId, 'stuck', () => `Picked ${picked}, did not finish.`);
      });
    }
    return newest.size;
  });
}

// "Approve was refused: <the server's first sentence>." Underscores read as spaces (a field name in the words); words
// that still break the alert rules give the plain line.
function refusalWhy(said) {
  const words = firstSentence((typeof said === 'string' ? said : '').replace(/_+/g, ' ')).replace(/[.\s]+$/u, '');
  const cut = words ? cutAtWord(words, MAX_WHY_CHARS - REFUSED.length - 3) : '';
  const why = cut ? `${REFUSED}: ${cut}${cut.endsWith('…') ? '' : '.'}` : '';
  return why && !breaksAlertRules(why) ? why : `${REFUSED}; the page showed them why.`;
}

// True when the page recovers from this refusal by itself (see ROUTINE_ACCEPT_CODES): the customer is not stuck.
function pageRecovers(status, payload) {
  const code = payload?.code || null;
  const said = typeof payload?.error === 'string' ? payload.error : '';
  return ROUTINE_ACCEPT_STATUSES.has(status) || ROUTINE_ACCEPT_CODES.has(code)
    || NO_BOOKING_FLAGS.some((flag) => payload?.[flag])
    || ROUTINE_REFUSAL_WORDS.test(said) || (!code && ROUTINE_UNCODED_WORDS.test(said));
}

// PUT accept answered a refusal (estimate-public.js logAcceptRefusals). One the page recovers from never raises.
function noteAcceptRefused(req, estimateId, status, payload) {
  return safely('accept refusal', async () => {
    if (!estimateId || pageRecovers(status, payload) || !customerRequest(req)) return null;
    return raiseStuck(estimateId, 'stuck', () => refusalWhy(payload?.error));
  });
}

function expiredWhy(expiresAt, offered) {
  const day = expiresAt ? shortDateET(expiresAt) : '';
  const when = day ? ` on ${day}` : '';
  return offered
    ? `It expired${when}; they can reopen it for 7 days.`
    : `It expired${when} and the page shows it as not found.`;
}

// GET data answered an expired estimate's return (estimate-public.js recordExpiredOpen, which already skips staff,
// bots, the office network, PDF renders and the page's own refresh). `offered`: the page showed the reopen
// button, which reopens it at once.
function noteExpiredReturn(estimate, { offered = false } = {}) {
  return safely('expired return', async () => {
    if (!estimate?.id) return null;
    return raiseStuck(estimate.id, 'expired', (row) => expiredWhy(row.expires_at, offered === true));
  });
}

// POST change-request recorded a still-deciding reason (estimate-change-request.js recordEstimateStillDeciding, after
// its commit). The sheet is only on a live estimate the customer can accept, so a quote with no send stamp counts.
function noteStillDeciding(req, estimateId, reason) {
  return safely('still deciding', async () => {
    const whyFor = Object.hasOwn(DECIDING_WHY, String(reason)) ? DECIDING_WHY[reason] : null;
    if (!estimateId || !whyFor || !customerRequest(req)) return null;
    let hasPhone = false;
    const result = await raiseStuck(estimateId, 'deciding', (row) => {
      hasPhone = Boolean(String(row.customer_phone || '').trim());
      return whyFor(row);
    }, { decidingReason: String(reason) });
    // The page may say "We will call you" only when this is true: the customer asked for a person, the office bell
    // was raised for it, and the row the bell was worded from has a phone.
    return { ...result, callPromised: reason === 'person' && result.raised === true && hasPhone };
  });
}

const SILENCED = 'silenced in Push Settings';
const idOf = (key) => String(key).slice(KEY_PREFIX.length);
const ESTIMATE_STATE = ['id', 'status', 'archived_at', 'expires_at'];

function expiredExtendedReason(row, stuckReason, now) {
  if (stuckReason !== 'expired' || !row) return null;
  if (String(row.status || '').toLowerCase() === 'expired') return null;
  const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
  return Number.isFinite(expiresMs) && expiresMs > now.getTime() ? 'estimate extended' : null;
}

async function openStuckReasons(conn, keys) {
  const reasons = new Map();
  if (!keys.length) return reasons;
  const query = conn('notifications');
  if (!query || typeof query.where !== 'function' || typeof query.whereNull !== 'function' || typeof query.whereRaw !== 'function') {
    return reasons;
  }
  const rows = await query
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' = ANY(?)", [keys])
    .select(conn.raw("metadata->>'dedupeKey' as dedupe_key"), conn.raw("metadata->>'stuckReason' as stuck_reason"));
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.dedupe_key) reasons.set(String(row.dedupe_key), row.stuck_reason || null);
  }
  return reasons;
}

// The keys whose estimate settled (or whose expired-return alert was extended), from one read of open keys' estimates.
async function settledKeys(conn, keys, now) {
  const ids = [...new Set(keys.map(idOf).filter((id) => UUID_RE.test(id)))];
  const [rows, stuckReasons] = await Promise.all([
    ids.length ? conn('estimates').whereIn('id', ids).select(...ESTIMATE_STATE) : [],
    openStuckReasons(conn, keys),
  ]);
  const byId = new Map(rows.map((row) => [String(row.id).toLowerCase(), row]));
  return new Set(keys.filter((key) => {
    const row = byId.get(idOf(key).toLowerCase());
    return Boolean(settledReason(row) || expiredExtendedReason(row, stuckReasons.get(key), now));
  }));
}

// Why the key's bell is done, read again under its lock, or null when it stands.
async function closeReason(trx, key, silenced, now) {
  if (silenced) return SILENCED;
  const id = idOf(key);
  const row = UUID_RE.test(id) ? await trx('estimates').where({ id }).first(...ESTIMATE_STATE) : null;
  const settled = settledReason(row);
  if (settled) return settled;
  const stuckReasons = await openStuckReasons(trx, [key]);
  return expiredExtendedReason(row, stuckReasons.get(key), now);
}

/**
 * Close every open stuck bell whose estimate settled (accepted, declined, archived or gone), whose expired-return
 * estimate was extended back into the future, or while the owner has the category silenced. Each close runs under the
 * per-key lock raiseAdminAlertWithReopen takes, after reading the estimate again: a raise that wins the lock first is
 * seen open here, and one after the close rings a fresh episode. Runs only while alert episodes are live
 * (closeAdminAlertKeys stamps autoCleared, which only the reopen wrapper reads). Called from the scheduler's 5-minute
 * estimate tick; never throws.
 */
async function closeSettledStuckAlerts({ now = new Date(), conn = db } = {}) {
  const result = { ran: false, open: 0, closed: 0 };
  try {
    if (!alertEpisodesLive()) return result;
    result.ran = true;
    const keys = await episodes.openAdminAlertKeys(conn, KEY_PREFIX);
    result.open = keys.length;
    const silenced = await categorySilenced();
    const settled = silenced ? null : await settledKeys(conn, keys, now);
    for (const key of keys.filter((k) => silenced || settled.has(k))) {
      const closed = await conn.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${key}`]);
        const why = await closeReason(trx, key, silenced, now);
        if (!why) return 0;
        const resolution = `${why.charAt(0).toUpperCase()}${why.slice(1)}`;
        return Number(await episodes.closeAdminAlertKeys(trx, [key], why, { now, resolution })) || 0;
      });
      if (closed > 0) result.closed += 1;
    }
    if (result.closed) logger.info(`[estimate-stuck] closed ${result.closed} stuck alert(s)${silenced ? ' (category silenced)' : ' for settled estimates'}`);
    return result;
  } catch (err) {
    logger.warn(`[estimate-stuck] settle pass failed: ${String(err?.code || err?.name || 'error').slice(0, 40)}`);
    return result;
  }
}

const {
  buildSentByOwnerMap,
  isSupersededBySamePropertySend,
  isCustomerBookedAfterDraft,
  isDuplicateDraftForSameOwnerAndProperty,
  loadBookedVisitsForDrafts,
} = require('./lead-quote-sla-alarms');
const { firstDeliveryEvidenceMs, firstDeliveryEvidenceSql } = require('./self-serve-estimates');
const { HANDOFF_COLS, handedOffWithin } = require('./call-commitments');

function parseEstData(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function lineHasPositiveAmount(line) {
  if (!line || typeof line !== 'object') return false;
  return [line.amount, line.price, line.total, line.annual, line.monthly, line.perVisit, line.unitPrice]
    .some((v) => Number(v) > 0);
}

function hasCommercialProposalPrice(row) {
  const proposal = parseEstData(row?.estimate_data)?.proposal;
  if (!proposal || typeof proposal !== 'object') return false;
  const buildingLines = (Array.isArray(proposal.buildings) ? proposal.buildings : [])
    .flatMap((b) => (Array.isArray(b?.lineItems) ? b.lineItems : []));
  const programLines = Array.isArray(proposal.programs) ? proposal.programs : [];
  const corrective = Array.isArray(proposal.correctiveWork) ? proposal.correctiveWork : [];
  return [...buildingLines, ...programLines, ...corrective].some(lineHasPositiveAmount);
}

function hasStoredTotal(row) {
  return Number(row?.annual_total || 0) > 0 || Number(row?.onetime_total || 0) > 0 || Number(row?.monthly_total || 0) > 0;
}

function draftHasPrice(row) {
  return hasStoredTotal(row) || hasCommercialProposalPrice(row);
}

function toActionableDraft(row, nowMs) {
  const ageMs = nowMs - new Date(row.created_at).getTime();
  return {
    id: row.id,
    customerName: String(row.customer_name || 'Prospect').trim() || 'Prospect',
    serviceInterest: String(row.service_interest || 'Estimate').trim(),
    ageHours: Math.max(24, Math.floor(ageMs / (60 * 60 * 1000))),
    overdue: ageMs >= UNSENT_DRAFT_OVERDUE_AGE_MS,
    needsPrice: !draftHasPrice(row),
    annualTotal: Number(row.annual_total || 0),
    oneTimeTotal: Number(row.onetime_total || 0),
    monthlyTotal: Number(row.monthly_total || 0),
  };
}

const TERMINAL_ASSESSMENT_VISIT_STATUSES = new Set(['completed', 'cancelled', 'canceled', 'no_show', 'skipped']);

function assessmentPredraftVisitId(row) {
  const data = parseEstData(row?.estimate_data);
  const id = data?.scheduled_service_id || data?.assessment_exception?.scheduled_service_id || null;
  return id ? String(id) : null;
}

function isPendingAssessmentPredraft(row) {
  const visitId = assessmentPredraftVisitId(row);
  if (!visitId) return false;
  if (Object.prototype.hasOwnProperty.call(row, 'assessment_visit_status')) {
    const status = row.assessment_visit_status;
    if (!status) return false;
    return !TERMINAL_ASSESSMENT_VISIT_STATUSES.has(String(status).trim().toLowerCase());
  }
  return true;
}

function enrichSupersededDeliveryRows(rows) {
  return (rows || []).map((row) => {
    if (!row || row.handed_off_at || row.first_handed_off_at || row.accept_witness_at) return row;
    // Preserve call-commitments.js manual_accept exclusion: only genuine customer
    // accept_witness_at counts as acceptance delivery evidence, never bare accepted_at.
    const ms = firstDeliveryEvidenceMs({ ...row, accepted_at: row.accept_witness_at || null });
    return ms != null ? { ...row, handed_off_at: new Date(ms).toISOString() } : row;
  });
}

function isActionableDraftCandidate(row, sentByKey, kept, bookedByCustomer) {
  const phone = String(row?.customer_phone || '').trim();
  const email = String(row?.customer_email || '').trim();
  if (!phone && !email) return false;
  if (isInternalTestContact({ customerId: row?.customer_id, firstName: row?.customer_name, phone, email })) return false;
  if (isPendingAssessmentPredraft(row)) return false;
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs)) return false;
  if (isCustomerBookedAfterDraft(row, createdMs, bookedByCustomer)) return false;
  if (isSupersededBySamePropertySend(row, createdMs, sentByKey)) return false;
  return !kept.some((prev) => isDuplicateDraftForSameOwnerAndProperty(row, prev));
}

function filterActionableUnsentDrafts(rawDrafts, deliveredRows, now, bookedByCustomer = null, { pricedOnly = false } = {}) {
  const nowMs = now.getTime();
  const sentByKey = buildSentByOwnerMap(enrichSupersededDeliveryRows(deliveredRows));
  const sorted = [...(rawDrafts || [])]
    .filter((row) => !pricedOnly || hasStoredTotal(row))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const kept = [];
  for (const row of sorted) {
    if (!isActionableDraftCandidate(row, sentByKey, kept, bookedByCustomer)) continue;
    kept.push(row);
  }
  return kept.map((row) => toActionableDraft(row, nowMs));
}

function buildUnsentDraftWhy(items, overdueCount, needsPriceCount) {
  const parts = [];
  if (overdueCount > 0) parts.push(`${overdueCount} past 72h`);
  if (needsPriceCount > 0) parts.push(`${needsPriceCount} need${needsPriceCount === 1 ? 's' : ''} price`);
  const suffix = parts.length ? ` (${parts.join(', ')})` : '';
  const safeNames = items.slice(0, 4)
    .map((i) => String(i.customerName || '').replace(/[.?!]/g, '').trim())
    .filter((n) => n && !breaksAlertRules(n));
  const candidate = safeNames.length
    ? cutAtWord(`Drafts older than 24h${suffix}: ${safeNames.join(', ')}.`, MAX_WHY_CHARS)
    : '';
  if (candidate && !breaksAlertRules(candidate)) return candidate;
  return cutAtWord(`${items.length} unsent draft${items.length === 1 ? '' : 's'} older than 24h${suffix}.`, MAX_WHY_CHARS);
}

function buildUnsentDraftDigestSpec(items, dateEt) {
  const overdueCount = items.filter((i) => i.overdue).length;
  const needsPriceCount = items.filter((i) => i.needsPrice).length;
  const count = items.length;
  const detailLines = items.slice(0, 10).map((i) => {
    const tags = [i.overdue ? 'OVERDUE 72h+' : `${i.ageHours}h`, i.needsPrice ? 'needs price' : null].filter(Boolean).join(', ');
    return `- ${i.customerName} (${i.serviceInterest}) — ${tags}`;
  });
  const spec = {
    area: 'Estimates',
    severity: 'needs-you',
    action: `${count} unsent draft${count === 1 ? '' : 's'} waiting to send`,
    why: buildUnsentDraftWhy(items, overdueCount, needsPriceCount),
    link: '/admin/estimates?filter=drafts',
    subject: { type: 'check', id: 'unsent-estimate-drafts' },
    doneWhen: 'reviewed',
    who: 'person',
  };
  return {
    spec,
    ...composeAdminAlert(spec),
    detail: detailLines.join('\n'),
    meta: { as_of_date_et: dateEt, count, overdueCount, needsPriceCount, unsent_draft_ids: items.map((i) => String(i.id)) },
  };
}

async function closePriorUnsentDraftKeys(conn, now, keepKey, status, resolution) {
  const keys = (await episodes.openAdminAlertKeys(conn, UNSENT_DRAFT_KEY_PREFIX))
    .filter((k) => !keepKey || k < keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, status, { now, resolution })) || 0;
}

async function loadSupersededDeliveredEstimates(conn, since) {
  const deliverySql = firstDeliveryEvidenceSql('estimates');
  return conn('estimates')
    .whereNull('archived_at')
    .whereIn('status', ['sent', 'viewed', 'accepted'])
    .where('created_at', '>=', since)
    .where((qb) => {
      handedOffWithin(qb, since);
      qb.orWhereRaw(`${deliverySql} > ?`, [since]);
    })
    .select(
      'estimates.customer_id', 'estimates.customer_phone', 'estimates.customer_email',
      'estimates.property_id', 'estimates.address', 'estimates.archived_at',
      'estimates.created_at', 'estimates.viewed_at', 'estimates.source', 'estimates.estimate_data',
      ...HANDOFF_COLS(conn),
    );
}

// The status of the visit a draft is tied to, or NULL. Found by the visit's key: comparing it as text unpacked the draft's
// whole estimate_data once for every visit on file (seconds a run). Only a lower-case uuid matched as text, so only that is cast.
const ASSESSMENT_VISIT_STATUS_SQL = `(SELECT ss.status FROM scheduled_services ss WHERE ss.id = (
  SELECT CASE WHEN tied.id ~ '${UUID_RE.source}' THEN tied.id::uuid END
  FROM (SELECT COALESCE(estimates.estimate_data ->> 'scheduled_service_id', estimates.estimate_data -> 'assessment_exception' ->> 'scheduled_service_id') AS id OFFSET 0) tied))`;

async function loadActionableUnsentDrafts({ now = new Date(), conn = db, lookbackDays = UNSENT_DRAFT_LOOKBACK_DAYS, pricedOnly = false } = {}) {
  const cutoff24h = new Date(now.getTime() - UNSENT_DRAFT_MIN_AGE_MS);
  const lookback = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);

  const rawDrafts = await conn('estimates')
    .where({ status: 'draft' })
    .whereNull('sent_at')
    .whereNull('viewed_at')
    .whereNull('archived_at')
    .whereNull('accepted_at')
    .whereNull('declined_at')
    .where('created_at', '<=', cutoff24h)
    .where('created_at', '>=', lookback)
    .whereRaw(`NOT ${require('./customer-stages').quoteCustomerLeftSql('estimates')}`)
    .where(function () { this.whereNull('expires_at').orWhere('expires_at', '>', now); })
    .where(function () { this.whereNull('source').orWhereNotIn('source', UNSENT_DRAFT_EXCLUDED_SOURCES); })
    .whereRaw(`COALESCE(${ASSESSMENT_VISIT_STATUS_SQL}, 'completed') IN ('completed', 'cancelled', 'canceled', 'no_show', 'skipped')`)
    .select(
      'id', 'customer_id', 'customer_name', 'customer_phone', 'customer_email',
      'property_id', 'address', 'estimate_data',
      'service_interest', 'monthly_total', 'annual_total', 'onetime_total', 'created_at', 'expires_at', 'source',
      conn.raw(`${ASSESSMENT_VISIT_STATUS_SQL} AS assessment_visit_status`),
    );

  if (!Array.isArray(rawDrafts) || rawDrafts.length === 0) return [];
  const [deliveredRows, bookedByCustomer] = await Promise.all([
    loadSupersededDeliveredEstimates(conn, lookback),
    loadBookedVisitsForDrafts(conn, rawDrafts),
  ]);
  return filterActionableUnsentDrafts(rawDrafts, Array.isArray(deliveredRows) ? deliveredRows : [], now, bookedByCustomer, { pricedOnly });
}

/**
 * Daily morning admin digest of genuinely actionable unsent estimate drafts
 * aged >=24h (flagging >=72h as overdue and $0 drafts as "needs price").
 * Skips synthetic/placeholder drafts, pending call-booked assessment predrafts,
 * contactless rows, test customers, duplicates per prospect+property, booked visits,
 * and drafts superseded by a newer verified quote handoff, websiteLinkText, or view.
 * Zero customer comms; closes prior day bells automatically when cleared.
 */
async function runUnsentDraftAgingAlert({ now = new Date(), conn = db, raise = raiseAdminAlert } = {}) {
  const dateEt = etDateString(now);
  const dedupeKey = `${UNSENT_DRAFT_KEY_PREFIX}${dateEt}`;
  // A draft with an open reminder of its own (attention-bell-kinds.js) is not counted here again.
  const ownBells = await episodes.openAdminAlertMetadata(conn, OWN_DRAFT_KEY_PREFIX, { undone: true });
  const listed = new Set(ownBells.map((meta) => String(meta.dedupeKey).slice(OWN_DRAFT_KEY_PREFIX.length)));
  const items = (await loadActionableUnsentDrafts({ now, conn, lookbackDays: UNSENT_DRAFT_LOOKBACK_DAYS })).filter((i) => !listed.has(String(i.id)));
  if (items.length === 0) {
    const closed = await closePriorUnsentDraftKeys(conn, now, null, 'cleared', 'Cleared: no aged unsent draft without its own reminder');
    return { dateEt, count: 0, overdueCount: 0, needsPriceCount: 0, outcome: 'clean', closed };
  }

  const { spec, detail, meta } = buildUnsentDraftDigestSpec(items, dateEt);
  const created = await raise(STUCK_CATEGORY, spec, {
    dedupeKey,
    detail,
    bellDefault: true,
    metadata: meta,
  });
  if (!created || (created.id == null && !created.suppressed)) {
    throw new Error(`[unsent-draft-aging] notification insert failed for ${dedupeKey}`);
  }
  const closed = created.suppressed
    ? 0
    : await closePriorUnsentDraftKeys(conn, now, dedupeKey, 'replaced', "Replaced by today's unsent-draft digest");
  const outcome = created.deduped ? 'deduped' : (created.suppressed ? 'silenced' : 'raised');
  logger.info(`[unsent-draft-aging] ${dateEt}: ${items.length} draft(s) (${outcome})`);
  return { dateEt, count: items.length, overdueCount: meta.overdueCount, needsPriceCount: meta.needsPriceCount, outcome, closed };
}

// Closes the morning bell once none of the drafts it listed waits to be sent any more.
async function settleUnsentDraftDigest({ now = new Date(), conn = db } = {}) {
  const bells = (await episodes.openAdminAlertMetadata(conn, UNSENT_DRAFT_KEY_PREFIX, { undone: true })).filter((meta) => meta.unsent_draft_ids?.length);
  if (!bells.length) return;
  const waiting = new Set((await loadActionableUnsentDrafts({ now, conn, lookbackDays: 90 })).map((item) => String(item.id))); // past the bell's own 14 days: old is not sent
  const settled = bells.filter((meta) => !meta.unsent_draft_ids.some((id) => waiting.has(id))).map((meta) => meta.dedupeKey);
  await episodes.closeAdminAlertKeys(conn, settled, 'cleared', { now, resolution: 'All listed drafts were sent or cleared' });
}

module.exports = {
  STUCK_CATEGORY,
  noteSlotAnswer,
  noteSlotListFailed,
  noteHoldStarted,
  noteHoldReleased,
  noteExpiredHolds,
  noteAcceptRefused,
  noteExpiredReturn,
  noteStillDeciding,
  closeSettledStuckAlerts,
  loadActionableUnsentDrafts,
  runUnsentDraftAgingAlert,
  settleUnsentDraftDigest,
  categorySilenced,
  _private: { holdLabel, refusalWhy, expiredWhy, settledReason, ROUTINE_ACCEPT_CODES, filterActionableUnsentDrafts, buildUnsentDraftDigestSpec, UNSENT_DRAFT_KEY_PREFIX },
};
