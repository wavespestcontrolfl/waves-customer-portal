/**
 * Admin alert retention: an admin alert expires instead of piling up forever
 * (owner approved 2026-10-26, "ok go"). Two rules, one nightly sweep
 * (runAdminAlertRetention, scheduler.js 1:32 AM ET):
 *   - age30: an admin row not done whose last activity is older than 30 days
 *     is marked done, read or unread. Bell rows only: a row that lives in the
 *     Activity feed (metadata.feed = 'activity') has no bell to leave. A money
 *     row (KEEP_UNTIL_SETTLED_CATEGORIES) is never aged out by this rule.
 *   - fyi7: an FYI row (metadata.severity = 'fyi', and an ops_digest row of
 *     audience 'fyi') not done and idle for 7 days is marked done. This is the
 *     09-30 rule (docs/admin-notifications.md section 4 item 4), Activity rows
 *     included.
 * A row is MARKED done, never deleted. Read state is not touched: read_at stays
 * as it was, so an undo puts the row back exactly as it stood. done_by is
 * 'retention', the resolution says why in plain words, and metadata.retention
 * holds {run, rule, at} so one run can be undone (server/scripts/
 * undo-admin-alert-retention.js).
 *
 * A second policy, the quiet one (runAdminAlertQuietPolicy, below the undo section), shares this module's
 * candidates, stamps, registry, writer and cursors: an open bell alert with no new activity for 72 hours is
 * marked done every 10 minutes (own cron, own cursor key).
 *
 * Each run expires the rows it judges due and records one audit_log row
 * (admin_alert_retention.expire).
 *
 * LAST ACTIVITY. A refresh of a standing row does not always move created_at.
 * What the code leaves behind (notification-service.js notifyAdmin):
 *   - a refresh that RINGS stamps metadata.rungAt = now (and moves created_at
 *     with bumpOnRefresh);
 *   - an ops-crons digest repeat stamps metadata.observedAt;
 *   - the Intelligence Bar model-failure bell stamps metadata.lastFailureAt on
 *     every failure;
 *   - a Reopen of a done row stamps metadata.quietHoldFrom (notification-service
 *     reopenAdminDone), so the row is not expired again by the next nightly sweep.
 * Last activity = the latest of created_at and those four stamps (a stamp that
 * does not parse, or lies more than a day ahead, is ignored). NO signal exists
 * for a refresh that does not ring: a quiet refresh (ringOnRefresh false) or a
 * repeat with identical content writes nothing, and a plain deduped repeat
 * (no refreshOnDedupe) writes nothing. A row whose emitter only does that
 * ages from its last ringing refresh, or from created_at. Read it as a known
 * limit: such a row is a standing condition, which docs section 1 says belongs
 * on a page, not in the bell.
 *
 * RE-RING RISK. Closing a row can let its emitter raise it again:
 *   - dedupeOpenOnly emitters ignore a done row, so the next emission while
 *     their condition holds is a FRESH row (a ring). RERING below lists each of
 *     them and the decision; a test fails when a new dedupeOpenOnly emitter is
 *     added without one.
 *   - refreshOnDedupe emitters find the done row; a refresh whose content
 *     changed and rings clears done and reopens the SAME row (notifyAdmin
 *     DONE_CLEARED). Identical content leaves it done. That is the doc's
 *     "a comeback rings again" and needs no list.
 *   - an emitter with a dedupeKey and neither option finds the done row and
 *     stays silent, as it does for a person's Done.
 * Per emitter: 'event' (a new event is needed to raise it again: expire, the
 * fresh ring is news), 'periodic' (a sweep re-raises it while the condition
 * holds: a ring with no new event). A periodic row with a live check is SKIPPED
 * while it is live (promises). A periodic row without one is expired at most
 * RING_RISK_CAP per run (the doc's 10 rings a day), oldest first, so the first
 * run cannot burst.
 *
 * SCAN BUDGET. A run reads at most MAX_BATCHES x BATCH_SIZE candidates. The query
 * never returns a row that can never expire (a non-FYI Activity-feed row). A row kept
 * only for now (a recent activity stamp, a held promise, a periodic row past the cap, a
 * fence miss) is returned, so a run that stops on its budget saves a continuation
 * cursor (system_settings admin_alert_retention_cursor_true) and the next run resumes
 * behind it; a run that reaches the end clears it and the next starts at the oldest row.
 *
 * Writes: batches of BATCH_SIZE, one short UPDATE each, fenced on the content
 * version the row was judged at (a refresh that landed since is left alone) and
 * on done_at IS NULL. No FOR UPDATE / FOR SHARE: the sweep is advisory and must
 * never block an emitter or a money path. A batch that cannot get its row locks
 * within LOCK_TIMEOUT_MS is skipped and the next run takes it.
 */

const db = require('../models/db');
const logger = require('./logger');

const DAY_MS = 24 * 60 * 60 * 1000;
const AGE_DAYS = 30;
const FYI_DAYS = 7;
const RETENTION_BY = 'retention';
const STAMP_KEY = 'retention';
const UNDONE_KEY = 'retentionUndone';
const BATCH_SIZE = 500;
const MAX_BATCHES = 40;
const RING_RISK_CAP = 10;
const LOCK_TIMEOUT_MS = 2000;
const STATEMENT_TIMEOUT_MS = 20000;
const FUTURE_SLACK_MS = DAY_MS;
// The one list of what counts as a sign of life, for both policies (the nightly one and the quiet one below).
// quietHoldFrom is a Reopen's stamp (notification-service QUIET_HOLD_KEY): a reopened row is news, so neither
// policy may close it again at once.
// laterUntil: an alert somebody put off (bell-inbox.js) gets its three days from when it comes back.
const ACTIVITY_STAMP_KEYS = ['rungAt', 'observedAt', 'lastFailureAt', 'quietHoldFrom', 'laterUntil'];
const RESOLUTIONS = {
  age30: 'Expired: no action in 30 days',
  fyi7: 'FYI expired after 7 days',
};
const HOUR_MS = 60 * 60 * 1000;
const QUIET_HOURS = 72;
const QUIET_TICK_CAP = 200;
// Must equal notification-service QUIET_FALL_OFF_DONE_BY (a test pins it).
const QUIET_BY = 'quiet-72h';
const QUIET_RESOLUTION = 'No new activity for 3 days';
// Money alerts stay until a person marks them done (owner ruling 2026-11-05, "A": money alerts stay until
// settled). Nothing here closes them on a settlement event: a dispute alert stays until a person marks it done, which
// covers "until the dispute closes". One entry per line, so a category leaves the list with a one-line change.
const KEEP_UNTIL_SETTLED_CATEGORIES = [
  'billing', // money owed: invoice and billing alerts
  'payment', // money owed: failed payments (payment_failed) and bill payment errors (bill_payment_error)
  'dispute', // money at risk: a chargeback with an evidence deadline that Stripe's handler states in the alert
  'refund', // money at risk: refunds on combined charges that need a manual reconcile (stripe-webhook.js)
  'tax', // money owed: tax deadlines and filings
  'payout', // money at risk: a Stripe payout that failed or was held
  'payroll', // money at risk: a failed Mercury paycheck (payroll-mercury-alerts.js)
  'llm_cost', // spend: an AI spend spike must reach the owner
];
// Unanswered customer texts, emails, and unworked new leads stay open past 72 quiet hours
// (owner rulings 2026-12-04 "fast path" + Dec 4 notification audit "ok go"): they clear when
// answered/worked (admin-alert-relevance.js), marked Done/Handled by a person, or at the 30-day age30 ceiling.
const KEEP_OPEN_CONTACT_CATEGORIES = [
  'inbound_sms',
  'inbound_email',
  'new_lead',
  'voicemail_callback', // owner 2026-12-24: an unreturned voicemail no longer closes itself after 3 days
];
// Pre-deploy unpriced-series rows stored under 'alert' stay protected from both quiet-72h and age30
// alongside new rows filed under 'billing' (owner ruling 2026-12-06).
// So is "call <customer> to rebook" for a visit on hold (visit-hold.js): it stays until the hold ends (owner 2026-12-28).
// And the Approvals bell (approvals-bell.js): it stays until every request is decided (owner 2026-12-28).
// And a late order (procurement/late-orders.js): it stays until the order is settled or no longer followed (owner 2027-01-01).
// And a customer's note the reader could not save (sms- and email-operational-actions.js): it stays until somebody saves
// the note or says it was for one visit (owner 2027-01-01).
const KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES = ['unpriced-series:', 'visit-hold-day14:', 'approvals:', 'order-late:',
  'sms-property-instructions:', 'email-property-instructions:'];
const isKeptMoneyDedupeKey = (meta) => KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES
  .some((prefix) => String(meta?.dedupeKey || '').startsWith(prefix));
const KEPT_MONEY_DEDUPE_SQL = KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES
  .map(() => "starts_with(COALESCE(metadata->>'dedupeKey', ''), ?)").join(' OR ');
// Unworked quote-asked / quote-promised / quote-form bells (category 'lead') stay open past 72 quiet
// hours without exempting unrelated 'lead' alerts such as Bid Desk addenda (owner ruling 2026-12-06).
const KEEP_OPEN_QUOTE_LEAD_SOURCES = ['customer_quote_form', 'lead_repeat_form'];
const KEEP_OPEN_QUOTE_LEAD_SQL = "(COALESCE(category, '') = 'lead' AND ("
  + "COALESCE(metadata->>'estimator_engine', '') = 'true'"
  + " OR COALESCE(metadata->>'quote_promised', '') = 'true'"
  + " OR COALESCE(metadata->>'source', '') IN ('customer_quote_form', 'lead_repeat_form')"
  + '))';
const isKeptOpenQuoteLead = (row, meta) => row.category === 'lead'
  && (meta?.estimator_engine === true
    || meta?.quote_promised === true
    || KEEP_OPEN_QUOTE_LEAD_SOURCES.includes(meta?.source));
// Accepted-but-unbooked estimate bells and active schedule overlap bells stay open past 72 quiet
// hours until a visit is booked, the overlap clears, or the 30-day age30 ceiling (owner ruling 2026-12-07).
const KEEP_OPEN_ACCEPTED_UNBOOKED_SQL = "(COALESCE(category, '') = 'estimate' AND COALESCE(metadata->>'doneWhen', '') IN ('visit_booked', 'multihour_visit_booked'))";
const isKeptAcceptedUnbooked = (row, meta) => row.category === 'estimate' && (meta?.doneWhen === 'visit_booked' || meta?.doneWhen === 'multihour_visit_booked');
const KEEP_OPEN_ACTIVE_OVERLAP_SQL = "COALESCE(COALESCE(category, '') = 'schedule_conflict'"
  + " OR (COALESCE(category, '') = 'schedule' AND CASE WHEN jsonb_typeof(metadata->'conflicting_visit_ids') = 'array' THEN jsonb_array_length(metadata->'conflicting_visit_ids') > 0 ELSE FALSE END)"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'same-start-visits:'), FALSE)";
const isKeptActiveOverlap = (row, meta) => row.category === 'schedule_conflict'
  || (row.category === 'schedule' && Array.isArray(meta?.conflicting_visit_ids) && meta.conflicting_visit_ids.length > 0)
  || String(meta?.dedupeKey || '').startsWith('same-start-visits:');
// Regulatory emails, security alerts, accepted recurring plan schedule reviews, unanswered
// missed calls, low-rating reviews, re-service requests, stuck bookings, and new commercial
// bid invites stay open past 72 quiet hours up to the 30-day age30 ceiling (owner 2026-12-19, 2026-12-20).
// So does a customer's call request on an estimate (owner 2026-12-22): its bell is where the office works it.
// It shares its category with the change requests, which still fall off; the Call button tells them apart.
const CALL_REQUEST_BELL_SQL = "(COALESCE(category, '') = 'estimate_change_request' AND COALESCE(metadata->'buttons'->>'kind', '') = 'call_back')";
const isCallRequestBell = (row, meta) => row.category === 'estimate_change_request' && meta?.buttons?.kind === 'call_back';
const KEEP_OPEN_CRITICAL_OPS_SQL = "COALESCE(COALESCE(category, '') IN ('missed_call', 'review_low_rating', 'estimate_stuck')"
  + " OR (COALESCE(category, '') = 'email_alert' AND (COALESCE(metadata->>'triggerKey', '') = 'regulatory_email_alert' OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'email-regulatory:')))"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'api-alert-email-')"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'content-approval-unauth')"
  + " OR COALESCE(metadata->>'doneWhen', '') = 'security_alert_reviewed'"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'accepted-schedule:')"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'reservice-booked:')"
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'bid-desk:new:')"
  // A missed callback stays until someone reaches the person (owner 2026-12-27); its watcher closes it.
  + " OR starts_with(COALESCE(metadata->>'dedupeKey', ''), 'followup-sla-rolling:')"
  + ` OR ${CALL_REQUEST_BELL_SQL}, FALSE)`;
const CRITICAL_OPS_CATEGORIES = new Set(['missed_call', 'review_low_rating', 'estimate_stuck']);
const CRITICAL_OPS_PREFIXES = [
  'api-alert-email-',
  'content-approval-unauth',
  'accepted-schedule:',
  'reservice-booked:',
  'bid-desk:new:',
  'followup-sla-rolling:',
];
const isKeptCriticalOps = (row, meta) => {
  const dedupeKey = String(meta?.dedupeKey || '');
  if (isCallRequestBell(row, meta)) return true;
  if (CRITICAL_OPS_CATEGORIES.has(row.category) || meta?.doneWhen === 'security_alert_reviewed') return true;
  if (row.category === 'email_alert' && (meta?.triggerKey === 'regulatory_email_alert' || dedupeKey.startsWith('email-regulatory:'))) return true;
  return CRITICAL_OPS_PREFIXES.some((prefix) => dedupeKey.startsWith(prefix));
};
// Who closes, and in what words, by rule: expireBatch is the one writer for both policies.
const DONE_BY = { age30: RETENTION_BY, fyi7: RETENTION_BY, quiet72: QUIET_BY };
const RESOLUTION_OF = { ...RESOLUTIONS, quiet72: QUIET_RESOLUTION };

// Every emitter that passes dedupeOpenOnly: true, with the decision. `files` are
// the sources the pin test reads; `prefixes` are dedupeKey prefixes.
//   kind 'event'    : raised again only by a new event of its kind.
//   kind 'periodic' : a sweep raises it again while the condition holds.
//   live            : name of a check in LIVE_CHECKS; a row it calls live is skipped.
const RERING = [
  { emitter: 'tech-cancel', files: ['services/tech-cancel-visit.js'], prefixes: ['tech-cancel:'], kind: 'event',
    decision: 'expire: only a technician cancelling, skipping or ending that visit or plan again raises it again' },
  { emitter: 'station-placement', files: ['services/station-placement.js'], prefixes: ['station-placement:'], kind: 'event',
    decision: 'expire: only a new plan for the same visit (placed again, or blank for another reason) raises it again' },
  { emitter: 'autopay-paused', files: ['routes/customer-autopay.js'], prefixes: ['autopay-paused:'], kind: 'event',
    decision: 'expire: only a fresh customer Auto Pay pause after a prior alert was marked done raises it again' },
  { emitter: 'lead-repeat-form', files: ['routes/lead-webhook.js'], prefixes: ['lead-repeat-form:'], kind: 'event',
    decision: 'expire: only a new quote form from the same customer raises it again' },
  { emitter: 'customer-quote-form', files: ['routes/lead-webhook.js'], prefixes: ['customer-quote-form:'], kind: 'event',
    decision: 'expire: only a new quote form from the same customer raises it again' },
  { emitter: 'stock-shortfall', files: ['services/complete-scheduled-service.js', 'services/procurement/stock-shortfall-alert.js', 'services/inventory-operations.js'], prefixes: ['stock-shortfall:'], kind: 'event',
    decision: 'expire: only another visit that overdraws the same product raises it again' },
  { emitter: 'unverified-stock-arrival', files: ['services/inventory-operations.js'], prefixes: ['unverified-stock-arrival:'], kind: 'event',
    decision: 'expire: only another 0-to-positive restock while label_verified_at is still null raises it again' },
  { emitter: 'ib-model-failure', files: ['services/intelligence-bar/model-failure.js'], prefixes: ['ib:model-failure:'], kind: 'event',
    decision: 'expire: only a new failed model call raises it again (one an hour at most)' },
  { emitter: 'series-price-guard-over-last-paid', files: ['services/series-price-guards.js'], prefixes: ['series-price-guard:over-last-paid:'], kind: 'event',
    decision: 'expire: only a new plan visit added over the last paid price raises it again' },
  { emitter: 'gate-report', files: ['services/gate-report-bell.js'], prefixes: ['gate-report:'], kind: 'event',
    decision: 'expire: only a new gate report from a visit in that neighborhood raises it again' },
  { emitter: 'series-price-guard-cancelled-root', files: ['services/series-price-guards.js'], prefixes: ['series-price-guard:cancelled-root:'], kind: 'periodic',
    decision: 'expire, capped: the nightly top-up meets the cancelled first visit again and raises one fresh row' },
  { emitter: 'sms-draft-canary', files: ['services/sms-draft-canary.js'], prefixes: ['sms-draft-canary:'], kind: 'periodic',
    decision: 'expire, capped: a canary that still fails raises one fresh row (and the owner text it sends)' },
  { emitter: 'booking-funnel-canary', files: ['services/booking-funnel-canary.js'], prefixes: ['booking-funnel-canary:'], kind: 'periodic',
    decision: 'expire, capped: a funnel that is still dead raises one fresh row (and the owner text it sends)' },
  { emitter: 'promise-overdue', files: ['services/sms-operational-actions.js', 'services/email-operational-actions.js'], prefixes: ['sms-commitment-customer:', 'email-commitment:', 'email-commitment-thread:'], kind: 'periodic', live: 'promiseOpen',
    decision: 'skip while a promise it covers is still open; expire once none is' },
  // Not a dedupeOpenOnly emitter: its refresh of an identical list never rings, so a row closed here stays done
  // and the list goes unseen (the 94-call row closed by the quiet policy 2026-11-19 and never came back).
  { emitter: 'promised-estimate', files: ['services/promised-estimate-watcher.js'], prefixes: ['ops-digest:promised-estimate'], kind: 'periodic', live: 'promisedQuotesOwed',
    decision: 'hold while a promised quote is still unsent (the quiet policy never closes it, the 30-day one skips it); expire once none is' },
  { emitter: 'tech-no-show', files: ['services/tech-no-show.js'], prefixes: ['tech-no-show:'], kind: 'event',
    decision: 'expire: only the technician reporting the same visit again on its day raises it again' },
  { emitter: 'truck-kit', files: ['services/truck-kit.js'], prefixes: ['truck-kit:'], kind: 'event',
    decision: 'expire: only a new truck check that still finds tools missing raises it again' },
  { emitter: 'lead-agent-hold', files: ['services/lead-response-tools.js'], prefixes: ['lead-agent-hold:'], kind: 'event',
    decision: 'expire: only a new held draft for the same lead (a new lead agent run) raises it again' },
  { emitter: 'autopay-hold-charge', files: ['services/invoice-followups.js'], prefixes: ['autopay_hold_charge:'], kind: 'event',
    decision: 'expire: only a new Auto Pay hold charge attempt raises it again; an attempt keeps its invoice out of the charge sweep, and a review (over the agreed price, no price, not performed, a payer, a refusal) re-rings only after the bill or visit price changes' },
  { emitter: 'amazon-order', files: ['services/procurement/amazon-orders.js'], prefixes: ['amazon-order:'], kind: 'event',
    decision: 'expire: only an answer from Amazon that comes after a person settled the order raises it again; until settled the cart itself asks' },
  { emitter: 'sms-account-match', files: ['services/sms-account-match.js'], prefixes: ['sms-account-match:'], kind: 'event',
    decision: 'expire: only a new text asking for service from the same number raises it again' },
  { emitter: 'dead-number', files: ['services/dead-number-alert.js'], prefixes: ['dead-number:'], kind: 'event',
    decision: 'expire: only a failed text (30003 or 30005) to the same number sent after the row\'s newest failure (metadata.lastFailureAt) raises it again; a retried or late callback does not' },
  { emitter: 'social-post-queue', files: ['services/social-post-queue.js'], prefixes: ['social-post:'], kind: 'event',
    decision: 'expire: only the same post failing again after someone fixed it raises it again; it stays under Not posted on the Social page' },
  { emitter: 'payroll-efile', files: ['services/payroll-efile.js'], prefixes: ['tax-efile:'], kind: 'periodic',
    decision: 'expire: the daily filing job raises it again while the return needs someone, and the filing deadline has its own bells' },
  // The send key first: 'payroll-mercury-key' is a prefix of its key too, and the first match wins.
  { emitter: 'payroll-mercury-key-send', files: ['services/payroll-mercury-alerts.js'], prefixes: ['payroll-mercury-key-send'], kind: 'event',
    decision: 'expire: only a new Send to Mercury that Mercury refuses for the key raises it again' },
  { emitter: 'payroll-mercury-key', files: ['services/payroll-mercury-alerts.js'], prefixes: ['payroll-mercury-key'], kind: 'periodic',
    decision: 'expire, capped: while Mercury still refuses the key, the next status poll (every 15 minutes) raises one fresh row' },
  { emitter: 'plan-offer-price-settings', files: ['services/onetime-plan-offer.js'], prefixes: ['onetime-plan-offer:price-settings'], kind: 'periodic',
    decision: 'expire, capped: while the pest price settings still stop every plan offer price, the next morning with a one-time job to price raises one fresh row' },
  { emitter: 'estimate-first-visit-request', files: ['services/estimate-first-visit-request.js'], prefixes: ['estimate-first-visit-request:'], kind: 'event',
    decision: 'expire: only a new first-visit request from the customer on the estimate page raises it again (one open row per estimate; the settle pass closes it once the estimate is no longer open)' },
  { emitter: 'portal-message', files: ['services/portal-messages.js'], prefixes: ['portal-message:'], kind: 'event',
    decision: 'expire: only a new message the customer writes in their portal thread raises it again (one open row per thread)' },
  { emitter: 'billing-lane-review', files: ['routes/admin-customers.js'], prefixes: ['billing-lane-review:'], kind: 'event',
    decision: 'expire: only a new save that stamps monthly_membership without an explicit lane raises it again' },
  { emitter: 'inventory-margin-watchdog', files: ['services/inventory-margin-watchdog.js'], prefixes: ['inventory-margin-watchdog:'], kind: 'periodic',
    decision: 'expire, capped: while a vendor cost spike or modeled margin breach still holds, the next daily watchdog sweep raises one fresh row' },
  { emitter: 'protocol-list-watch', files: ['services/protocol-list-watch.js'], prefixes: ['protocol-list:'], kind: 'periodic',
    decision: 'expire, capped: while a service product list still differs from its protocol, the next 5:35 AM run raises one fresh row' },
  { emitter: 'family-drop-below-two', files: ['services/multi-home-family.js'], prefixes: ['family-drop-below-two:'], kind: 'event',
    decision: 'expire: only another family unlink, archive, or cancellation that drops a family below 2 active homes raises it again' },
  { emitter: 'account-self-deleted', files: ['routes/auth.js'], prefixes: ['account-self-deleted:'], kind: 'event',
    decision: 'expire: only a new customer self-deletion after an account was restored and prior offboarding alert closed raises it again' },
  { emitter: 'call-extraction-outage', files: ['services/call-hygiene-guards.js'], prefixes: ['call-extraction-outage:'], kind: 'event',
    decision: 'expire: only a new burst of 3+ call extraction failures in 60 minutes raises it again' },
  { emitter: 'postmaster-tools', files: ['services/email/postmaster-tools.js'], prefixes: ['postmaster-tools:'], kind: 'periodic',
    decision: 'expire, capped: while Gmail Postmaster compliance or spam-rate issues persist, the next daily check raises one fresh row' },
  { emitter: 'gbp-place-actions-audit', files: ['services/gbp-place-actions-audit.js'], prefixes: ['gbp-place-actions-audit:'], kind: 'periodic',
    decision: 'expire, capped: while a GBP Book Online link stays missing or drifted, the next weekly audit raises one fresh row' },
  { emitter: 'review-praise-card', files: ['services/review-praise-card.js'], prefixes: ['review_praise_card:sms:'], kind: 'event',
    decision: 'expire: only a new inbound praise text (distinct sms_log.id) raises a fresh 1-tap praise card' },
  { emitter: 'wdo-positive-finding', files: ['services/wdo-positive-finding-alert.js'], prefixes: ['wdo-positive-finding:'], kind: 'event',
    decision: 'expire: one bell per closed WDO with visible evidence (permanent per-project dedupe); closes early once a termite quote is handed off' },
  { emitter: 'assessment-unquoted-eod', files: ['services/assessment-unquoted-alarm.js'], prefixes: ['assessment-unquoted-eod:'], kind: 'periodic',
    decision: 'expire, capped: end-of-day alarm per ET date for completed Waves Assessments missing a sent quote; closes early once all are quoted' },
  { emitter: 'integrity-tier-badge', files: ['services/account-integrity-tier-button.js'], prefixes: ['integrity-tier-badge:'], kind: 'periodic',
    decision: 'expire, capped: while a customer loyalty tier label still differs from active recurring services, the next daily integrity scan raises one fresh row (capped at 6/day)' },
  { emitter: 'call-booking-crash', files: ['services/call-recording-processor.js'], prefixes: ['call-booking-crash:'], kind: 'event',
    decision: 'expire: only a new unexpected booking crash on a confirmed call raises it again' },
  { emitter: 'termite-quote-rescue', files: ['services/termite-quote-rescue-alerts.js'], prefixes: ['termite-draft-stale:', 'termite-quote-hot-unfollowed:'], kind: 'periodic',
    decision: 'expire, capped: while a stale termite draft or unfollowed multi-view termite quote stays open, the daily sweep raises one fresh row (auto-closes on send/follow-up)' },
  { emitter: 'email-sync-health', files: ['services/email/email-sync-health.js'], prefixes: ['email-sync-health:'], kind: 'periodic',
    decision: 'expire, capped: while Gmail sync cursor stays missing/stale or historical emails trigger live automation, the next hourly check raises one fresh row' },
  { emitter: 'permit-sync', files: ['services/property-lookup/permit-sync-run.js'], prefixes: ['permit_sync:'], kind: 'periodic',
    decision: 'expire, capped: while Manatee permit sync keeps failing on back-to-back runs, the next failed run raises one fresh row (auto-closes on clean sync)' },
  { emitter: 'call-booking-rescue', files: ['services/call-booking-rescue.js'], prefixes: ['call-booking-rescue:', 'call-third-party-draft-rescue:'], kind: 'event',
    decision: 'expire: permanent per-call/per-draft 3-minute office rescue alert; auto-closes once booked, sent/voided, dismissed, or past' },
  { emitter: 'unsent-estimate-drafts', files: ['services/estimate-stuck-alert.js'], prefixes: ['unsent-estimate-drafts:'], kind: 'periodic',
    decision: 'expire, capped: daily morning digest of unsent estimate drafts aged >=24h; closes automatically once all drafts are sent, superseded, or archived' },
  { emitter: 'outbound-comms-catcher', files: ['services/outbound-comms-catcher.js'], prefixes: ['outbound-comms-catcher:'], kind: 'periodic',
    decision: 'expire, capped: daytime cross-channel outbound-comms defect alert (auto-after-human clash, 5m SMS burst, or customer confusion reply); 3-week trial ends 2027-01-09 ET' },
];

const parseMeta = (metadata) => {
  if (metadata && typeof metadata === 'object') return metadata;
  if (typeof metadata !== 'string') return {};
  try { const m = JSON.parse(metadata); return m && typeof m === 'object' ? m : {}; } catch { return {}; }
};

const stampMs = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

// The latest sign of life in the row, in ms. A stamp that does not parse, or lies
// more than a day past `nowMs`, is junk and does not keep a row alive.
function lastActivityMs(row, meta, nowMs) {
  let latest = new Date(row.created_at).getTime();
  for (const key of ACTIVITY_STAMP_KEYS) {
    const ms = stampMs(meta[key]);
    if (ms != null && ms <= nowMs + FUTURE_SLACK_MS && ms > latest) latest = ms;
  }
  return latest;
}

const isFyiRow = (row, meta) => meta.severity === 'fyi' || (row.category === 'ops_digest' && meta.audience === 'fyi');
const isActivityOnly = (meta) => meta.feed === 'activity';

// The rule a row falls under at `ageMs` of idleness, or null. Strictly older than
// the limit: a row exactly 30 days idle stays.
// A money row (KEEP_UNTIL_SETTLED_CATEGORIES) never ages out under age30: it stays until a person marks it done or its
// own closer settles it (owner ruling 2026-11-05 "A"). Before this, only the quiet policy honoured the list, so the
// nightly sweep closed unworked billing rows at 30 days. An FYI money row still follows fyi7: it asks for no action.
// A registry trigger declared fyi (payment_succeeded, payment_refunded) is news, not money owed: an older row of it
// without the fyi label still ages out at 30 days.
const fyiTriggerKeys = () => {
  const { TRIGGER_REGISTRY } = require('./notification-triggers');
  return Object.keys(TRIGGER_REGISTRY).filter((k) => TRIGGER_REGISTRY[k]?.rule?.severity === 'fyi');
};
// Finished-outcome notices are news too (stripe-webhook.js, no metadata): a deposited payout, and a plain dispute that
// closed won, lost or warning_closed. A failed payout, an open dispute and any "needs reconciliation" or combined-payment dispute stay.
// One SQL LIKE per prefix; the JS check reads the same list.
const SETTLED_NOTICE_PREFIXES = [['payout', 'Payout deposited'], ['dispute', 'Dispute won:'], ['dispute', 'Dispute lost:'],
  ['dispute', 'Dispute warning_closed:']];
const isSettledNotice = (row) => SETTLED_NOTICE_PREFIXES
  .some(([category, prefix]) => row.category === category && String(row.title || '').startsWith(prefix));
const isKeptMoneyRow = (row, meta) => (KEEP_UNTIL_SETTLED_CATEGORIES.includes(row.category || '') || isKeptMoneyDedupeKey(meta))
  && !fyiTriggerKeys().includes(String(meta.triggerKey || '')) && !isSettledNotice(row);
const SETTLED_NOTICE_SQL = SETTLED_NOTICE_PREFIXES.map(() => '(category = ? AND title LIKE ?)').join(' OR ');
const settledNoticeBindings = () => SETTLED_NOTICE_PREFIXES.flatMap(([category, prefix]) => [category, `${prefix}%`]);

function ruleFor(row, meta, ageMs) {
  if (isFyiRow(row, meta) && ageMs > FYI_DAYS * DAY_MS) return 'fyi7';
  if (!isActivityOnly(meta) && !isKeptMoneyRow(row, meta) && ageMs > AGE_DAYS * DAY_MS) return 'age30';
  return null;
}

// -> { expire: true, rule } | { expire: false, reason }
//   reason 'refreshed' : created_at alone would have expired it; a later stamp keeps it
//   reason 'young'     : not idle long enough
//   reason 'activity_only' : older than 30 days but in the Activity feed, not the bell
function judgeRow(row, now = new Date()) {
  const meta = parseMeta(row.metadata);
  const nowMs = now.getTime();
  const rule = ruleFor(row, meta, nowMs - lastActivityMs(row, meta, nowMs));
  if (rule) return { expire: true, rule };
  if (ruleFor(row, meta, nowMs - new Date(row.created_at).getTime())) return { expire: false, reason: 'refreshed' };
  if (isActivityOnly(meta) && nowMs - lastActivityMs(row, meta, nowMs) > AGE_DAYS * DAY_MS) return { expire: false, reason: 'activity_only' };
  return { expire: false, reason: 'young' };
}

// The RERING entry for a row's dedupeKey, or null.
function ringRiskFor(row) {
  const key = String(parseMeta(row.metadata).dedupeKey || '');
  if (!key) return null;
  return RERING.find((entry) => entry.prefixes.some((prefix) => key.startsWith(prefix))) || null;
}

async function markLiveCommitments(conn, map, live, filter) {
  if (!map.size) return;
  const q = conn('call_commitments').whereRaw('id::text = ANY(?::text[])', [[...map.keys()]]).where(filter.where);
  if (filter.nullHumanState) q.whereNull('human_state');
  const open = await q.select(conn.raw('id::text AS ref'));
  for (const { ref } of open) (map.get(ref) || []).forEach((id) => live.add(id));
}

const listedPromiseRefs = (meta) => [...(Array.isArray(meta.commitment_ids) ? meta.commitment_ids : []), meta.commitment_id].filter(Boolean).map(String);

// Live checks: (conn, rows) -> Set of row ids that are live. Fail safe: a check that
// cannot run calls every row live, so the sweep leaves it alone.
const LIVE_CHECKS = {
  async promiseOpen(conn, rows) {
    const byCommitment = new Map();
    const byListed = new Map();
    const byEmailThreadListed = new Map();
    const note = (map, ref, rowId) => map.set(ref, [...(map.get(ref) || []), rowId]);
    const listMapByPrefix = { 'sms-commitment-customer:': byListed, 'email-commitment-thread:': byEmailThreadListed };
    for (const row of rows) {
      const meta = parseMeta(row.metadata);
      const key = String(meta.dedupeKey || '');
      const sep = key.indexOf(':');
      const [prefix, id] = [key.slice(0, sep + 1), key.slice(sep + 1)];
      if (!id) continue;
      const targetMap = listMapByPrefix[prefix];
      if (targetMap) listedPromiseRefs(meta).forEach((listed) => note(targetMap, listed, row.id));
      else note(byCommitment, id, row.id);
    }
    const live = new Set();
    await markLiveCommitments(conn, byListed, live, { where: { status: 'open', party: 'waves' }, nullHumanState: true });
    await markLiveCommitments(conn, byEmailThreadListed, live, { where: { status: 'open', party: 'waves' }, nullHumanState: false });
    await markLiveCommitments(conn, byCommitment, live, { where: { status: 'open' }, nullHumanState: false });
    return live;
  },
  // The promised-estimate row speaks for the watcher's whole list: live while that list is not empty. Only the
  // standing row (the newest row with the key, open or closed: the one notifyAdmin refreshes) is held; an older
  // duplicate carries a stale list and expires.
  async promisedQuotesOwed(conn, rows) {
    try {
      const { _private } = require('./promised-estimate-watcher');
      if (!(await _private.loadUnkeptPromises(conn)).length) return new Set();
      // Same pick as notifyAdmin's dedupe probe: the newest keyed row, open or closed.
      const standing = conn ? await conn('notifications').where({ recipient_type: 'admin' })
        .whereRaw("metadata->>'dedupeKey' = ?", ['ops-digest:promised-estimate'])
        .orderBy('created_at', 'desc').first('id') : null;
      // No connection (a unit call): hold every candidate, as before the standing-row pick.
      return new Set(rows.filter((r) => !conn || (standing && r.id === standing.id)).map((r) => r.id));
    } catch (err) {
      logger.warn(`[alert-retention] promisedQuotesOwed live check failed (${err.message}) — treating the row as live`);
      return new Set(rows.map((r) => r.id));
    }
  },
};

// judgeRow's isActivityOnly in SQL. A non-FYI Activity-feed row can never expire
// (it is not in the bell), so the query never returns it and it cannot eat the scan
// budget. Every other row the query returns can expire once its stamps age.
const NOT_ACTIVITY_SQL = "COALESCE(metadata->>'feed', '') <> 'activity'";
const FYI_SQL = "(metadata->>'severity' = 'fyi' OR (category = 'ops_digest' AND metadata->>'audience' = 'fyi'))";

// One page of candidates, oldest first, keyset on (created_at, id) over the open
// admin rows (notifications_admin_open_keyset_idx order). A row is only a
// candidate when created_at alone is past a cutoff (last activity is never
// earlier than created_at) and it is not a permanently ineligible row (a
// non-FYI Activity-feed row). Rows kept only for now (a recent stamp, a held
// promise, a capped periodic row) are returned; the continuation cursor
// (below) keeps them from starving the rows behind them.
// The one candidate page for both policies: open admin rows `narrow` keeps, oldest first, keyset on (created_at, id).
function pageQuery(conn, { cursor, limit, scope = null }, narrow) {
  const { NOTIFICATION_VERSION_SQL } = require('./notification-service')._private;
  const query = conn('notifications').where({ recipient_type: 'admin' }).whereNull('done_at');
  narrow(query);
  if (cursor) query.whereRaw('(created_at, id) > (?::timestamptz, ?::uuid)', [cursor.at, cursor.id]);
  if (scope) scope(query);
  return query
    .select('id', 'category', 'title', 'created_at', 'read_at', 'metadata',
      conn.raw(`${NOTIFICATION_VERSION_SQL} AS version`), conn.raw('created_at::text AS created_at_cursor'))
    .orderByRaw('created_at ASC, id ASC')
    .limit(limit);
}

async function loadPage(conn, { now, cursor, limit, scope = null }) {
  const ageCutoff = new Date(now.getTime() - AGE_DAYS * DAY_MS);
  const fyiCutoff = new Date(now.getTime() - FYI_DAYS * DAY_MS);
  return pageQuery(conn, { cursor, limit, scope }, (query) => query
    .where((q) => q.where((a) => a.where('created_at', '<', ageCutoff).whereRaw(NOT_ACTIVITY_SQL)
      .whereRaw(`(NOT (COALESCE(category, '') = ANY(?::text[]) OR ${KEPT_MONEY_DEDUPE_SQL}) OR COALESCE(metadata->>'triggerKey', '') = ANY(?::text[]) OR ${SETTLED_NOTICE_SQL})`,
        [KEEP_UNTIL_SETTLED_CATEGORIES, ...KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES, fyiTriggerKeys(), ...settledNoticeBindings()]))
      .orWhere((f) => f.where('created_at', '<', fyiCutoff).whereRaw(FYI_SQL))));
}

// Continuation cursor (the payment_failed_alert_sweep_cursor pattern): a run that
// stops on its scan budget saves where it stopped, so the next run resumes there
// instead of re-reading the same oldest rows; a run that reaches the end clears it,
// so the next one starts from the oldest row again.
const CURSOR_KEY = 'admin_alert_retention_cursor_true';
const CURSOR_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCursor(value) {
  try {
    const c = JSON.parse(value);
    return c && typeof c.at === 'string' && Number.isFinite(Date.parse(c.at)) && CURSOR_ID_RE.test(c.id || '')
      ? { at: c.at, id: c.id } : null;
  } catch { return null; }
}

async function readCursorAt(conn, key) {
  try {
    const row = await conn('system_settings').where({ key }).first('value');
    return row?.value ? parseCursor(row.value) : null;
  } catch (err) {
    logger.warn(`[alert-retention] cursor not read, starting from the oldest row: ${err.message}`);
    return null;
  }
}

async function writeCursorAt(conn, key, cursor) {
  const value = cursor ? JSON.stringify({ at: cursor.at, id: cursor.id }) : null;
  try {
    await conn('system_settings').insert({ key, value, category: 'notifications' })
      .onConflict('key').merge({ value, updated_at: conn.fn.now() });
  } catch (err) {
    logger.warn(`[alert-retention] cursor not saved, the next run starts from the oldest row: ${err.message}`);
  }
}

const readCursor = (conn) => readCursorAt(conn, CURSOR_KEY);
const writeCursor = (conn, cursor) => writeCursorAt(conn, CURSOR_KEY, cursor);

// One short UPDATE per rule group. Fenced on done_at IS NULL and on the content
// version each row was judged at. Read state is not touched. Returns the number
// of rows marked; a lock timeout skips the batch (the next run takes it).
async function expireBatch(conn, rows, rule, { runId, now }) {
  if (!rows.length) return 0;
  const { NOTIFICATION_VERSION_SQL, doneColumns } = require('./notification-service')._private;
  const stamp = JSON.stringify({ [STAMP_KEY]: { run: runId, rule, at: now.toISOString() } });
  try {
    return await conn.transaction(async (trx) => {
      await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      await trx.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
      return trx('notifications')
        .whereIn('id', rows.map((r) => r.id))
        .where({ recipient_type: 'admin' }).whereNull('done_at')
        .whereRaw(`(id::text || ':' || ${NOTIFICATION_VERSION_SQL}) = ANY(?::text[])`, [rows.map((r) => `${r.id}:${r.version}`)])
        .update({
          ...doneColumns({ by: DONE_BY[rule], resolution: RESOLUTION_OF[rule], at: now, conn: trx }),
          metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [stamp]),
        });
    });
  } catch (err) {
    if (err?.code === '55P03' || err?.code === '57014') {
      logger.warn(`[alert-retention] batch of ${rows.length} skipped (${err.code}); the next run takes it`);
      return 0;
    }
    throw err;
  }
}

async function recordAudit(action, summary) {
  const { recordAuditEvent } = require('./audit-log');
  await recordAuditEvent({ actor_type: 'system', action, resource_type: 'notifications', metadata: summary });
}

const recordSummary = (summary) => recordAudit('admin_alert_retention.expire', summary);

const bump = (map, key, by = 1) => { map[key] = (map[key] || 0) + by; };

function newSummary({ runId, now }) {
  return {
    runId,
    cutoffs: {
      age30: new Date(now.getTime() - AGE_DAYS * DAY_MS).toISOString(),
      fyi7: new Date(now.getTime() - FYI_DAYS * DAY_MS).toISOString(),
    },
    scanned: 0,
    expire: { total: 0, unread: 0, byRule: {}, byCategory: {} },
    kept: { refreshed: 0 },
    held: { livePromise: 0 },
    deferred: { ringRiskCap: 0 },
    written: 0,
    keyed: { registry: 0, other: 0, none: 0 },
    ringRisk: { cap: RING_RISK_CAP, couldRingAgain: 0, ringsWithoutNewEvent: 0, emitters: {} },
    batches: 0,
  };
}

function tally(summary, row, judged, risk) {
  bump(summary.expire.byRule, judged.rule);
  bump(summary.expire.byCategory, row.category || 'unknown');
  summary.expire.total += 1;
  if (!row.read_at) summary.expire.unread += 1;
  const key = String(parseMeta(row.metadata).dedupeKey || '');
  if (risk) summary.keyed.registry += 1; else if (key) summary.keyed.other += 1; else summary.keyed.none += 1;
  if (!risk) return;
  const e = emitterStats(summary, risk);
  e.expire += 1;
  e.couldRingAgain += 1;
  summary.ringRisk.couldRingAgain += 1;
  if (risk.kind === 'periodic') { e.ringsWithoutNewEvent += 1; summary.ringRisk.ringsWithoutNewEvent += 1; }
}

const emitterStats = (summary, risk) => (summary.ringRisk.emitters[risk.emitter] ||= {
  kind: risk.kind, decision: risk.decision, expire: 0, couldRingAgain: 0, ringsWithoutNewEvent: 0, held: 0, deferred: 0,
});

// Judge one page: tally the summary and return the rows to write, by rule.
async function planPage({ rows, now, summary, io, ringRiskCap, state }) {
  const due = [];
  for (const row of rows) {
    const judged = judgeRow(row, now);
    if (!judged.expire) { if (judged.reason === 'refreshed') summary.kept.refreshed += 1; continue; }
    due.push({ row, judged, risk: ringRiskFor(row) });
  }
  // Live checks, one query per check per page.
  const liveIds = new Set();
  for (const name of new Set(due.map((d) => d.risk?.live).filter(Boolean))) {
    const subset = due.filter((d) => d.risk?.live === name).map((d) => d.row);
    for (const id of await io.live(name, subset)) liveIds.add(id);
  }
  const toWrite = { age30: [], fyi7: [] };
  for (const { row, judged, risk } of due) {
    if (risk?.live && liveIds.has(row.id)) {
      summary.held.livePromise += 1;
      emitterStats(summary, risk).held += 1;
      continue;
    }
    if (risk?.kind === 'periodic') {
      if (state.periodicExpired >= ringRiskCap) {
        summary.deferred.ringRiskCap += 1;
        emitterStats(summary, risk).deferred += 1;
        continue;
      }
      state.periodicExpired += 1;
    }
    tally(summary, row, judged, risk);
    toWrite[judged.rule].push(row);
  }
  return toWrite;
}

// `scope` (tests only): a function that narrows the candidate query to a fixture's rows.
const defaultIo = (conn, scope = null) => ({
  page: (args) => loadPage(conn, { ...args, scope }),
  live: (name, rows) => LIVE_CHECKS[name](conn, rows),
  expire: (rows, rule, ctx) => expireBatch(conn, rows, rule, ctx),
  loadCursor: () => readCursor(conn),
  saveCursor: (cursor) => writeCursor(conn, cursor),
  record: recordSummary,
});

async function writePage(io, toWrite, ctx) {
  let written = 0;
  for (const rule of Object.keys(toWrite)) {
    if (toWrite[rule].length) written += await io.expire(toWrite[rule], rule, ctx);
  }
  return written;
}

function logSummary(summary) {
  const { expire, kept, held, deferred } = summary;
  logger.info(`[alert-retention] scanned ${summary.scanned}, expired ${summary.written} of ${expire.total} (age30 ${expire.byRule.age30 || 0}, fyi7 ${expire.byRule.fyi7 || 0}), kept refreshed ${kept.refreshed}, held ${held.livePromise}, deferred ${deferred.ringRiskCap}`);
}

/**
 * One sweep. Returns the summary.
 * `io` swaps the database edges (unit tests).
 */
async function runAdminAlertRetention({
  now = new Date(), conn = db, scope = null, io = defaultIo(conn, scope),
  batchSize = BATCH_SIZE, maxBatches = MAX_BATCHES, ringRiskCap = RING_RISK_CAP,
} = {}) {
  const runId = now.toISOString();
  const summary = newSummary({ runId, now });
  summary.ringRisk.cap = ringRiskCap;
  const state = { periodicExpired: 0 };
  let cursor = await io.loadCursor();
  summary.resumedFrom = cursor ? cursor.id : null;
  let reachedEnd = false;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await io.page({ now, cursor, limit: batchSize });
    if (!rows.length) { reachedEnd = true; break; }
    summary.batches += 1;
    summary.scanned += rows.length;
    const last = rows[rows.length - 1];
    cursor = { at: last.created_at_cursor, id: last.id };
    reachedEnd = rows.length < batchSize;

    const toWrite = await planPage({ rows, now, summary, io, ringRiskCap, state });

    summary.written += await writePage(io, toWrite, { runId, now });
  }

  // Budget used up with rows left: resume there next run. Reached the end: start over.
  await io.saveCursor(reachedEnd ? null : cursor);
  summary.cursor = reachedEnd ? 'reset' : 'saved';
  logSummary(summary);
  await io.record(summary);
  return summary;
}

// ---------------------------------------------------------------------------
// Undo: reopen the rows one run expired. Fenced on done_by 'retention' and the
// run stamp, so a row a later closer took (episodes, a person) is left alone.
// Read state was never touched, so clearing the done fields restores the row.
// ---------------------------------------------------------------------------

async function listRetentionRuns(conn = db) {
  const rows = await conn('notifications')
    .where({ recipient_type: 'admin', done_by: RETENTION_BY })
    .whereRaw(`metadata->'${STAMP_KEY}'->>'run' IS NOT NULL`)
    .groupByRaw(`metadata->'${STAMP_KEY}'->>'run'`)
    .select(conn.raw(`metadata->'${STAMP_KEY}'->>'run' AS run`), conn.raw('count(*)::int AS rows'))
    .orderBy('run', 'desc');
  return rows.map((r) => ({ run: r.run, rows: Number(r.rows) }));
}

async function undoRetentionRun({ run, execute = false, conn = db, now = new Date(), batchSize = BATCH_SIZE } = {}) {
  if (!run || typeof run !== 'string') throw new Error('undoRetentionRun needs a run');
  const { DONE_CLEARED } = require('./notification-service')._private;
  const match = () => conn('notifications')
    .where({ recipient_type: 'admin', done_by: RETENTION_BY })
    .whereNotNull('done_at')
    .whereRaw(`metadata->'${STAMP_KEY}'->>'run' = ?`, [run]);
  const found = Number((await match().count('* as count').first())?.count) || 0;
  if (!execute) return { run, found, reopened: 0, execute: false };
  const trail = JSON.stringify({ [UNDONE_KEY]: { run, at: now.toISOString() } });
  let reopened = 0;
  for (;;) {
    const ids = await match().orderBy('id').limit(batchSize).pluck('id');
    if (!ids.length) break;
    const n = await conn.transaction(async (trx) => {
      await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      await require('./sms-operational-actions').lockOlderKeyAlertCustomers(trx, ids);
      const back = await trx('notifications')
        .whereIn('id', ids)
        .where({ recipient_type: 'admin', done_by: RETENTION_BY })
        .whereNotNull('done_at')
        .whereRaw(`metadata->'${STAMP_KEY}'->>'run' = ?`, [run])
        .update({ ...DONE_CLEARED, metadata: trx.raw(`(COALESCE(metadata, '{}'::jsonb) - '${STAMP_KEY}') || ?::jsonb`, [trail]) })
        .returning('id');
      // A text follow-up alert an older build keyed on the promise or its text takes the customer's key as it reopens.
      await require('./sms-operational-actions').adoptOlderKeyAlerts(trx, { notificationIds: back.map((r) => r.id), now });
      return back.length;
    });
    reopened += n;
    if (!n) break;
  }
  return { run, found, reopened, execute: true };
}

// ---------------------------------------------------------------------------
// Quiet policy: an open bell alert with no new activity for 72 hours is marked done (owner ruling 2026-11-04,
// verbatim: "IF THE ALERT IS OVER 3 DAYS OLD,, IT SHOULD FALL OFF"; money alerts stay, owner ruling 2026-11-05 "A").
// A second policy of this module, not a second sweep: it reads the same candidates (pageQuery), judges with the same
// lastActivityMs and ringRiskFor, writes through the same expireBatch (version fence, lock and statement timeouts),
// keeps its place with the same cursor helpers, and records and undoes like a retention run. What differs is the
// cadence (its own cron, every 10 minutes, its own runExclusive key) and the rules below.
//   - Bell rows only (NOT_ACTIVITY_SQL), never Claude's non-ops queue (metadata.claudeQueue except 'ops-job',
//     or metadata.sentToClaude; owner 2026-12-15 "OPS 72": dev/ops reminders stay in the main bell for 72h then
//     expire normally), never a KEEP_UNTIL_SETTLED_CATEGORIES or KEEP_OPEN_CONTACT_CATEGORIES row.
//   - Idle more than 72 hours by lastActivityMs: created_at, rungAt, observedAt, lastFailureAt and a Reopen's
//     quietHoldFrom (ACTIVITY_STAMP_KEYS, one list for both policies; junk and impossible times are ignored, so a
//     Reopen or a re-arm gives the row 72 more hours).
//   - A row whose FIRST RERING match is 'periodic' is HELD, never closed: its emitter would raise a fresh row (and
//     ring, or text) the minute it closed. The nightly policy caps those; this one cannot, it runs 144 times a day.
//   - done_by 'quiet-72h' (reopenable and takeable: notification-service REOPENABLE_DONE_BY_SQL), resolution "No
//     new activity for 3 days", read state untouched like every retention close. At most QUIET_TICK_CAP closes a
//     tick. A shadow pass (the dry-run script) counts and logs, writes nothing.
//   - A run is recorded (audit_log admin_alert_quiet_fall_off.close, and the metadata.retention stamp on each row)
//     only when it closed at least one row, so undo works by run or by time (reopenQuietFallOff) and the log does
//     not fill with 144 empty runs a day.
// ---------------------------------------------------------------------------


const QUIET_CURSOR_KEY = (mode) => `admin_alert_quiet_cursor_${mode}`;

// Candidates for the quiet policy: created_at alone is past the cutoff (last activity is never earlier than created_at).
const quietNarrow = (cutoff) => (query) => query.where('created_at', '<', cutoff)
  .whereRaw(NOT_ACTIVITY_SQL)
  .whereRaw("COALESCE(metadata->>'claudeQueue', '') IN ('', 'ops-job')")
  .whereRaw("metadata->'sentToClaude' IS NULL")
  .whereRaw("NOT (COALESCE(category, '') = ANY(?::text[]))", [[...KEEP_UNTIL_SETTLED_CATEGORIES, ...KEEP_OPEN_CONTACT_CATEGORIES]])
  .whereRaw(`NOT (${KEPT_MONEY_DEDUPE_SQL})`, KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES)
  .whereRaw(`NOT ${KEEP_OPEN_QUOTE_LEAD_SQL}`)
  .whereRaw(`NOT ${KEEP_OPEN_ACCEPTED_UNBOOKED_SQL}`)
  .whereRaw(`NOT ${KEEP_OPEN_ACTIVE_OVERLAP_SQL}`)
  .whereRaw(`NOT ${KEEP_OPEN_CRITICAL_OPS_SQL}`);

// Judge one page: tally the summary and return the rows to close. A row with a recent sign of life is kept for now,
// a row of a periodic emitter is held.
function planQuietPage(rows, now, summary) {
  const nowMs = now.getTime();
  const due = [];
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    if (
      isKeptMoneyDedupeKey(meta)
      || isKeptOpenQuoteLead(row, meta)
      || isKeptAcceptedUnbooked(row, meta)
      || isKeptActiveOverlap(row, meta)
      || isKeptCriticalOps(row, meta)
    ) continue;
    if (nowMs - lastActivityMs(row, meta, nowMs) <= QUIET_HOURS * HOUR_MS) summary.kept.refreshed += 1;
    else if (ringRiskFor(row)?.kind === 'periodic') summary.held.periodic += 1;
    else due.push(row);
  }
  due.forEach((row) => bump(summary.expire.byCategory, row.category || 'unknown'));
  return due;
}

// `scope` (tests only): a function that narrows the candidate query to a fixture's rows.
const defaultQuietIo = (conn, scope = null) => ({
  page: ({ cutoff, ...args }) => pageQuery(conn, { ...args, scope }, quietNarrow(cutoff)),
  expire: (rows, ctx) => expireBatch(conn, rows, 'quiet72', ctx),
  loadCursor: (mode) => readCursorAt(conn, QUIET_CURSOR_KEY(mode)),
  saveCursor: (mode, cursor) => writeCursorAt(conn, QUIET_CURSOR_KEY(mode), cursor),
  record: (summary) => recordAudit('admin_alert_quiet_fall_off.close', summary),
});

// Per mode: what the pass does with the rows it judged due, its budget for them, and where it keeps its place. The
// per-tick cap bounds real closes only: a preview (shadow, the dry-run script) counts every due row it reads, up to
// maxBatches pages. Shadow writes nothing, not even a cursor: each shadow pass starts again at the oldest row.
const NO_PLACE = { load: async () => null, save: async () => {} };
const QUIET_MODES = {
  shadow: { verb: 'would close', budget: () => Infinity, place: () => NO_PLACE, act: async (_io, due) => due.length },
  true: {
    verb: 'closed', budget: (cap) => cap, act: (io, due, ctx) => io.expire(due, ctx),
    place: (io) => ({ load: (mode) => io.loadCursor(mode), save: (mode, cursor) => io.saveCursor(mode, cursor) }),
  },
};

/**
 * One pass of the quiet policy. Returns the summary. `mode` is 'true' (closes) or 'shadow' (the dry-run script's
 * preview). `io` swaps the database edges (tests and the dry-run script).
 */
async function runAdminAlertQuietPolicy({
  now = new Date(), mode = 'true', conn = db, scope = null, io = defaultQuietIo(conn, scope),
  batchSize = BATCH_SIZE, maxBatches = MAX_BATCHES, cap = QUIET_TICK_CAP,
} = {}) {
  const handler = QUIET_MODES[mode];
  const runId = now.toISOString();
  const budget = handler.budget(cap);
  const summary = {
    mode, runId, scanned: 0, written: 0, batches: 0,
    expire: { total: 0, byCategory: {} }, kept: { refreshed: 0 }, held: { periodic: 0 },
  };
  const cutoff = new Date(now.getTime() - QUIET_HOURS * HOUR_MS);
  const place = handler.place(io);
  let cursor = await place.load(mode);
  let reachedEnd = false;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    // Never read more rows than the tick may still close, so every row read is judged.
    const limit = Math.min(batchSize, budget - summary.written);
    const rows = limit > 0 ? await io.page({ cutoff, cursor, limit }) : [];
    reachedEnd = limit > 0 && rows.length < limit;
    if (!rows.length) break;
    summary.batches += 1;
    summary.scanned += rows.length;
    cursor = { at: rows[rows.length - 1].created_at_cursor, id: rows[rows.length - 1].id };
    const due = planQuietPage(rows, now, summary);
    summary.expire.total += due.length;
    summary.written += await handler.act(io, due, { runId, now });
    if (reachedEnd) break;
  }
  await place.save(mode, reachedEnd ? null : cursor);
  // false: the pass stopped on its cap or its page limit with rows left, so a preview's count is a floor.
  summary.complete = reachedEnd;
  logger.info(`[alert-quiet-fall-off] ${mode}: scanned ${summary.scanned}, ${handler.verb} ${summary.written}, held ${summary.held.periodic}, kept ${summary.kept.refreshed}, by category ${JSON.stringify(summary.expire.byCategory)}, complete ${summary.complete}`);
  if (mode === 'true' && summary.written > 0) await io.record(summary);
  return summary;
}

/**
 * Undo: reopens the rows the quiet policy closed since `since` (done_by 'quiet-72h' only: a row a later closer took, or
 * a person reopened and closed again, no longer matches), or the rows of one run (`run`, the metadata.retention
 * stamp). Dry run by default. Stamps quietHoldFrom like a Reopen, so the policy waits 72 more hours. Returns
 * { found, reopened, byCategory }. Counts only; never reads or returns row text.
 */
async function reopenQuietFallOff({ since = null, run = null, apply = false, now = new Date(), conn = db, scope = null } = {}) {
  const sinceDate = since == null ? null : new Date(since);
  if (!run && !(sinceDate && Number.isFinite(sinceDate.getTime()))) throw new Error('reopenQuietFallOff needs a since time or a run');
  const { DONE_CLEARED } = require('./notification-service')._private;
  const match = (query) => {
    query.where({ recipient_type: 'admin', done_by: QUIET_BY }).whereNotNull('done_at');
    if (run) query.whereRaw(`metadata->'${STAMP_KEY}'->>'run' = ?`, [run]);
    else query.where('done_at', '>=', sinceDate);
    return scope ? scope(query) : query;
  };
  const rows = await match(conn('notifications')).select('category').count('* as n').groupBy('category');
  const byCategory = Object.fromEntries(rows.map((r) => [r.category || 'unknown', Number(r.n)]));
  const found = Object.values(byCategory).reduce((a, b) => a + b, 0);
  if (!apply || !found) return { found, reopened: 0, byCategory };
  const stamp = JSON.stringify({ quietHoldFrom: now.toISOString() });
  let reopened = 0;
  for (;;) {
    const ids = await match(conn('notifications')).orderBy('id').limit(BATCH_SIZE).pluck('id');
    if (!ids.length) break;
    const n = await conn.transaction(async (trx) => {
      await trx.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
      await require('./sms-operational-actions').lockOlderKeyAlertCustomers(trx, ids);
      const back = await match(trx('notifications').whereIn('id', ids))
        .update({ ...DONE_CLEARED, metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [stamp]) })
        .returning('id');
      // A text follow-up alert an older build keyed on the promise or its text takes the customer's key as it reopens.
      await require('./sms-operational-actions').adoptOlderKeyAlerts(trx, { notificationIds: back.map((r) => r.id), now });
      return back.length;
    });
    reopened += n;
    if (!n) break;
  }
  return { found, reopened, byCategory };
}

module.exports = {
  runAdminAlertRetention,
  runAdminAlertQuietPolicy,
  reopenQuietFallOff,
  defaultQuietIo,
  planQuietPage,
  KEEP_UNTIL_SETTLED_CATEGORIES,
  KEEP_UNTIL_SETTLED_DEDUPE_PREFIXES,
  KEEP_OPEN_CONTACT_CATEGORIES,
  KEEP_OPEN_QUOTE_LEAD_SQL,
  KEEP_OPEN_ACCEPTED_UNBOOKED_SQL,
  KEEP_OPEN_ACTIVE_OVERLAP_SQL,
  KEEP_OPEN_CRITICAL_OPS_SQL,
  isKeptMoneyRow,
  isKeptOpenQuoteLead,
  isKeptAcceptedUnbooked,
  isKeptActiveOverlap,
  isKeptCriticalOps,
  CALL_REQUEST_BELL_SQL,
  isCallRequestBell,
  QUIET_HOURS,
  QUIET_RESOLUTION,
  QUIET_BY,
  QUIET_TICK_CAP,
  undoRetentionRun,
  listRetentionRuns,
  judgeRow,
  lastActivityMs,
  ACTIVITY_STAMP_KEYS,
  ringRiskFor,
  LIVE_CHECKS,
  expireBatch,
  loadPage,
  RERING,
  RESOLUTIONS,
  RETENTION_BY,
  STAMP_KEY,
  AGE_DAYS,
  FYI_DAYS,
  BATCH_SIZE,
  RING_RISK_CAP,
};
