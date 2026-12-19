/**
 * Estimate engagement engine (PR 2 of the engagement-drip lane).
 *
 * Turns estimate page-visit SESSIONS (estimate-engagement-sessions.js) into
 * follow-up emails, keyed to behavior instead of the clock:
 *   - view-event rules (return_visit_hot / multi_view_high_intent /
 *     dark_then_return) enqueue a durable job when a qualifying session
 *     boundary lands, due after the rule's fire delay;
 *   - time-sweep rules (delivery_unopened_24h / viewed_gone_quiet_72h /
 *     expiring_engaged / expiring_never_viewed) enqueue due-now jobs from a
 *     bounded window scan.
 * A 5-minute cron processes due jobs, RE-VALIDATING everything at send
 * time. Every timing knob lives in estimate_followup_rules.params (merged
 * over the code defaults below) so cadence tunes without a deploy.
 *
 * Sends claim through the estimate_followup_sends ledger (#2729): the
 * archive-gated INSERT ... SELECT in estimate-follow-up.js is the atomic
 * claim, one send per (estimate, rule), released on send failure. The
 * shared helpers are imported via that module's _private surface — one
 * implementation of send/claim/gate mechanics across the whole lane.
 *
 * CATEGORY SCOPE (owner 2026-11-29): non-termite residential categories
 * (pest, lawn, mosquito, tree_shrub, palm_injection, rodent). Termite,
 * commercial, and unknown estimates are strictly excluded — per-rule
 * params.eligibleCategories still lets the office tune scope without a deploy.
 *
 * Dark ship: GATE_ESTIMATE_ENGAGEMENT_FOLLOWUP off = shadow mode — jobs
 * are scheduled and consumed (marked 'shadow') and the would-send is
 * logged, so volume can be judged with zero risk of a post-flip backlog
 * burst. Email-only: the estimate follow-up SMS lane is owner-paused.
 */

const db = require('../models/db');
const { estimateGreetingFirstName } = require('../utils/greeting-first-name');
const logger = require('./logger');
const { isEnabled, estimateEmailConsultationOfferLive } = require('../config/feature-gates');
const featureGates = require('../config/feature-gates');
const { estimateDeliverableUnderGate } = require('./pricing-authority-gate');
// A pricing-authority block is TEMPORARY (the operator re-saves the row
// through the engine), so the job is deferred — never made terminal — and
// re-judged on this cadence without burning its attempts (uncapped codex P1
// r16: a 'skipped' job is one lifecycle per estimate/rule and the promised
// re-evaluation would never come).
const PRICING_AUTHORITY_RECHECK_MS = 6 * 60 * 60 * 1000;
const { sessionsForEstimate, SESSION_GAP_MINUTES } = require('./estimate-engagement-sessions');
const serviceLines = require('./estimate-service-lines');
const { isCommercialEstimateData } = require('./estimate-delivery-options');
const { customerConvertedSince } = require('./estimate-conversion-guard');
const { followupEmailVars } = require('./estimate-followup-copy');
// gone_quiet's own "Rather have us come look first?" link (owner ruling
// 2026-09-26) — the ONLY rule whose payload calls this; every other rule's
// payload never references it.
const {
  probeGoneQuietConsultation, mintGoneQuietConsultationUrl, goneQuietConsultationStillValid, PROBE_BUDGET_MS,
  FINAL_CHECK_SNAPSHOT,
} = require('./estimate-email-consultation-offer');
// Shared lane mechanics from the stage engine (see module doc above).
const followupShared = require('./estimate-follow-up')._private;

const GONE_QUIET_RULE_KEY = 'viewed_gone_quiet_72h';
const UNOPENED_24H_RULE_KEY = 'delivery_unopened_24h';
// Rules carrying the optional "Rather have us come look first? Book a Waves Assessment →"
// link under their primary CTA. Owner-approved 2026-12-18 ("go all", Phase 1b):
// adds delivery_unopened_24h alongside viewed_gone_quiet_72h.
// Spend math (verified prod 30d volume = 7 delivery_unopened_24h jobs = 0.23/day):
// email send is existing ($0); consultation slot probe reuses stored customer lat/lng
// when present, and even at 100% cache-miss Google Geocoding list price ($0.005/call)
// 7/mo is $0.001/day ($0.035/mo ceiling), $0.00/mo inside Google's $200/mo free credit.
const CONSULTATION_OFFER_RULE_KEYS = new Set([GONE_QUIET_RULE_KEY, UNOPENED_24H_RULE_KEY]);
// Templates whose body carries an optional {{estimate_not_ready_url}} link
// opening the "Not ready yet?" soft-exit sheet (owner 2026-11-29). Other rules
// never mint a short code or include the variable.
const NOT_READY_LINK_TEMPLATES = new Set([
  'estimate.engage_gone_quiet',
  'estimate.engage_expiring',
]);
// The one estimate column the last read before an offer-carrying send
// ignores: updated_at moves with any write, and a real change shows in its
// own column. The follow-up counters are NOT ignored — the job's own heal
// is already overlaid on the in-memory row, so a counter that differs there
// is a concurrent send (Codex #4918 r16), and the job goes back through the
// cap and spacing checks.
const IGNORED_ESTIMATE_COLUMNS = new Set(['updated_at']);

const ACTIVE_STATUSES = ['sent', 'viewed'];
const TERMINAL_STATUSES = new Set(['declined', 'accepted', 'expired', 'void']);

// Engine-wide guardrails. Env-overridable; the per-rule knobs live in the
// rules table. maxSendsPerEstimate counts EVERY estimate_followup_sends row
// (payment_step_abandoned included) — the cap protects the customer's
// inbox, not one rule's budget.
const ENGINE_LIMITS = {
  maxSendsPerEstimate: parseInt(process.env.ESTIMATE_ENGAGEMENT_MAX_SENDS, 10) || 4,
  minSpacingHours: parseFloat(process.env.ESTIMATE_ENGAGEMENT_MIN_SPACING_HOURS) || 12,
  // "They're on the page right now" — defer, don't send mid-read.
  activeViewHoldMinutes: 10,
  maxSendAttempts: 5,
  retryDelayMinutes: 30,
  deferDelayMinutes: 15,
  upcomingAssessmentDeferHours: 6,
  jobBatchSize: 50,
  // Wall-clock a batch may spend on gone-quiet consultation-offer slot
  // probes while it holds the follow-up lock. A probe starts only if the
  // budget still covers its full ceiling (PROBE_BUDGET_MS, 3 s), so the
  // batch never runs past it (Codex #4918 r16); the rest of the batch's
  // gone-quiet sends go out without the offer.
  offerProbeBatchBudgetMs: 10000,
};

// Non-termite residential service lines eligible for engagement follow-ups
// (owner 2026-11-29). Termite, commercial, and unknown stay excluded even if
// a DB rule row widens params.eligibleCategories.
const NON_TERMITE_RESIDENTIAL_CATEGORIES = Object.freeze([
  'pest',
  'lawn',
  'mosquito',
  'tree_shrub',
  'palm_injection',
  'rodent',
]);
const ALLOWED_RESIDENTIAL_CATEGORIES = new Set(NON_TERMITE_RESIDENTIAL_CATEGORIES);

// Code defaults per rule — the DB row's params override key-by-key, so an
// admin edit can never leave a rule missing a knob.
const DEFAULT_RULE_PARAMS = {
  delivery_unopened_24h: { minAgeHours: 24, maxAgeHours: 48, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
  // Engaged-moment rules fire ~1 minute after the triggering click and are
  // EXEMPT from the mid-read hold (owner 2026-07-21: "send them 1 minute
  // after they click, for someone that is engaged") — the email lands
  // while the estimate is still open in front of them, deliberately.
  // Effective latency is fire delay + the 5-minute cron tick.
  return_visit_hot: {
    minReturnGapMinutes: 15,
    maxSinceFirstSessionHours: 48,
    fireDelayMinutes: 1,
    activeViewHoldExempt: true,
    // Owner 2026-07-21: 12h minimum spacing applies to EVERY send, hot
    // included — the fast fire above governs latency from the click, but
    // never lets two emails land close together (the spacing defer just
    // reschedules the hot job to the 12h boundary).
    spacingExempt: false,
    eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES],
  },
  multi_view_high_intent: { minSessions: 3, windowHours: 72, fireDelayMinutes: 1, activeViewHoldExempt: true, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
  dark_then_return: { minDarkDays: 3, fireDelayMinutes: 1, activeViewHoldExempt: true, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
  viewed_gone_quiet_72h: { minQuietHours: 72, maxQuietHours: 96, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
  expiring_engaged: { expiresWithinDays: 2, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
  expiring_never_viewed: { expiresWithinDays: 2, eligibleCategories: [...NON_TERMITE_RESIDENTIAL_CATEGORIES] },
};

function parseParams(row) {
  let stored = {};
  try {
    stored = typeof row.params === 'string' ? JSON.parse(row.params) : (row.params || {});
  } catch {
    stored = {};
  }
  return { ...(DEFAULT_RULE_PARAMS[row.rule_key] || {}), ...stored };
}

async function loadRules(triggerType = null) {
  const q = db('estimate_followup_rules').where({ enabled: true });
  if (triggerType) q.where({ trigger_type: triggerType });
  const rows = await q.orderBy('priority', 'asc');
  return rows.map((row) => ({ ...row, params: parseParams(row) }));
}

function parseEstimateDataSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return typeof raw === 'object' ? raw : null;
}

function isCommercialEstimate(est, data) {
  if (String(est?.category || '').trim().toLowerCase() === 'commercial') return true;
  if (est?.commercial_flag === true) return true;
  return !!(data && isCommercialEstimateData(data));
}

function extraOneTimeLines(data) {
  if (!data) return [];
  const oneTime = typeof serviceLines.oneTimeServicesFromData === 'function'
    ? (serviceLines.oneTimeServicesFromData(data) || [])
    : [];
  const quoteItems = [
    ...(Array.isArray(data?.result?.quoteRequiredItems) ? data.result.quoteRequiredItems : []),
    ...(Array.isArray(data?.engineResult?.quoteRequiredItems) ? data.engineResult.quoteRequiredItems : []),
  ];
  if (!quoteItems.length || typeof serviceLines.serviceKeysFromText !== 'function') return oneTime;
  const quoteLines = quoteItems.map((item) => {
    const keys = serviceLines.serviceKeysFromText(item?.service, item?.name, item?.label, item?.detail);
    return { key: keys[0] || 'unknown' };
  });
  return [...oneTime, ...quoteLines];
}

function isAllowedResidentialKey(key, ruleAllowed) {
  return typeof key === 'string'
    && key !== 'unknown'
    && !key.startsWith('commercial_')
    && ALLOWED_RESIDENTIAL_CATEGORIES.has(key)
    && ruleAllowed.has(key);
}

// Category filter (owner 2026-11-29): fails closed on row-level and nested
// commercial markers, inspects BOTH inferred lines AND one-time/quote-required
// items (so a recurring residential quote paired with one-time termite/WDO or
// an unclassifiable item is never admitted), and caps every key to BOTH
// NON_TERMITE_RESIDENTIAL_CATEGORIES and rule.params.eligibleCategories.
function categoryEligible(est, rule) {
  if (!est) return false;
  const data = parseEstimateDataSafe(est.estimate_data ?? est.estimateData);
  if (isCommercialEstimate(est, data)) return false;
  const ruleAllowed = new Set(rule?.params?.eligibleCategories || []);
  if (!ruleAllowed.size) return false;
  let lines = [];
  let oneTimeLines = [];
  try {
    lines = serviceLines.inferEstimateServiceLines(est) || [];
    oneTimeLines = extraOneTimeLines(data);
  } catch {
    return false;
  }
  if (!lines.length) return false;
  return [...lines, ...oneTimeLines].every((line) => isAllowedResidentialKey(line?.key, ruleAllowed));
}

// Soft-exit ("Not ready yet?") link variant (owner 2026-11-29): minted and
// passed ONLY when GATE_ESTIMATE_SOFT_EXIT is live AND the rule's template
// carries the optional {{estimate_not_ready_url}} link block. When off or on
// other rules, omit the variable so no unused short code is minted and the
// optional link block drops cleanly.
async function notReadyLinkPayloadOverride(est, rule) {
  if (!NOT_READY_LINK_TEMPLATES.has(rule?.template_key)) return {};
  if (typeof isEnabled !== 'function' || !isEnabled('estimateSoftExit')) return {};
  const { emailUrl } = await followupShared.mintStageLinks(
    est, `estimate_engage_${rule.rule_key}_not_ready`, { query: 'action=not-ready', emailOnly: true },
  );
  return { estimate_not_ready_url: emailUrl };
}

// Durable per-estimate opt-out from ALL engagement automation. Set at mint
// time by publish-without-delivery lanes (report click-to-estimate,
// GATE_REPORT_CLICK_TO_ESTIMATE): those estimates are published 'sent' with
// no delivery channel under an AGENTS.md ZERO-comms exception, and the four
// legacy followup_* flags only cover the follow-up engine — view-event and
// quiet-sweep rules here would still email the customer (#3391 audit P1).
// Enforced at BOTH engine entries (the view hook's enqueue and the runner,
// which re-reads fresh state before every send), so the marker holds even
// for jobs enqueued before it existed. The ONE shared rule lives in
// estimate-comms-eligibility.js (a dependency-free leaf every automated
// estimate sender imports).
const { estimateOptedOutOfEngagement } = require('./estimate-comms-eligibility');

// Rules that share a send budget: the two expiring variants are ONE expiry
// reminder per estimate (codex 2736 r3 — a never-viewed send followed by an
// open must not let the engaged variant re-nudge the same deadline).
function dedupeGroup(ruleKey) {
  if (ruleKey === 'expiring_engaged' || ruleKey === 'expiring_never_viewed') {
    return ['expiring_engaged', 'expiring_never_viewed'];
  }
  return [ruleKey];
}

// Legacy 2h-cron claim columns that must also block the engine's claim —
// checked atomically inside claimFollowupSend (codex 2736 r3).
function legacyFlagsFor(ruleKey) {
  if (ruleKey === 'delivery_unopened_24h') return ['followup_unviewed_sent'];
  if (ruleKey === 'expiring_engaged' || ruleKey === 'expiring_never_viewed') return ['followup_expiring_sent'];
  return [];
}

// Idempotent enqueue: the partial unique index (one pending job per
// estimate+rule) absorbs duplicate triggers; a rule already SENT for this
// estimate never re-enqueues; neither does one whose job already reached a
// TERMINAL state (done/shadow/skipped/failed) — one job lifecycle per
// (estimate, rule), so shadow mode consumes candidates exactly once
// (codex 2736 r1: without this, every sweep tick re-shadowed the same
// candidate, inflating volume counts and letting a shadow-consumed
// candidate send after a mid-window gate flip).
async function enqueueJob(estimateId, rule, dueAt, trigger) {
  // Single statement (codex 2736 r2): the NOT EXISTS guards evaluate in the
  // same snapshot as the insert, so a processor flipping the prior row from
  // pending → shadow/done between a separate lookup and the insert can't
  // resurrect a consumed lifecycle. The pending partial-unique conflict
  // clause still backstops two concurrent view hooks racing each other.
  // Jobs guard is PER-RULE (a sibling's stale-skipped lifecycle must not
  // block this rule from queuing — e.g. never-viewed goes stale on open,
  // the engaged variant still owes the deadline reminder); the SENDS guard
  // is per dedupe GROUP — one actual send covers the whole concept.
  const group = dedupeGroup(rule.rule_key);
  const groupIn = group.map(() => '?').join(', ');
  // Stamp jobs born while dark (codex 2736 r9): a view-event job's fire
  // delay outlives a gate flip — the processor shadows stamped jobs even if
  // the gate is on by the time they fire, so a session that happened while
  // dark never becomes a live send.
  const fullTrigger = { ...(trigger || {}) };
  if (!isEnabled('estimateEngagementFollowup')) fullTrigger.enqueued_dark = true;
  const result = await db.raw(
    `INSERT INTO estimate_followup_jobs (estimate_id, rule_key, due_at, trigger)
     SELECT ?, ?, ?, ?::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM estimate_followup_jobs
       WHERE estimate_id = ? AND rule_key = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM estimate_followup_sends
       WHERE estimate_id = ? AND rule_key IN (${groupIn})
     )
     ON CONFLICT (estimate_id, rule_key) WHERE status = 'pending' DO NOTHING
     RETURNING id`,
    [
      estimateId, rule.rule_key, dueAt, JSON.stringify(fullTrigger),
      estimateId, rule.rule_key,
      estimateId, ...group,
    ],
  );
  return (result?.rows?.length || 0) === 1;
}

// ── View hook ────────────────────────────────────────────────────────────
// Called fire-and-forget from estimate-public's view-tracking sites, AFTER
// the estimate_views insert. Guaranteed non-throwing; must never slow the
// public estimate page.
async function onEstimateViewed(estimate, nowDate = new Date()) {
  try {
    if (!estimate || !ACTIVE_STATUSES.includes(estimate.status) || estimate.archived_at) return;
    if (estimateOptedOutOfEngagement(estimate)) return;
    // The customer follow-up jobs below need an email; the owner-side
    // hot-view bell does not (it is admin-only), so the email requirement
    // gates the enqueue, not the whole evaluation (pre-push codex P1).
    const customerEmailable = !!estimate.customer_email;
    const rules = await loadRules('view_event');
    if (!rules.length) return;
    const sessions = await sessionsForEstimate(estimate.id);
    if (!sessions.length) return;
    const now = nowDate.getTime();
    const latest = sessions[sessions.length - 1];
    const prev = sessions[sessions.length - 2] || null;

    for (const rule of rules) {
      const p = rule.params;
      let matches = false;
      let matchSessions = sessions;
      if (rule.rule_key === 'return_visit_hot') {
        // Exactly the SECOND visit, soon after the first: a later return
        // is dark_then_return's job (the 48h ceiling keeps them disjoint).
        // Sessionized AT the rule's own return threshold (codex 2736 r7):
        // with the fixed 30-min gap, a 15–29-min return folded into the
        // first session and the advertised minReturnGapMinutes window was
        // unreachable. Using the knob as the gap keeps the session boundary
        // and the rule agreeing in BOTH directions — clicks inside the
        // threshold still fold into one sitting (owner: multi-clicks never
        // double-fire), and tuning the knob past 30 coarsens the fold too.
        const hot = p.minReturnGapMinutes === SESSION_GAP_MINUTES
          ? sessions
          : await sessionsForEstimate(estimate.id, { gapMinutes: p.minReturnGapMinutes });
        const hotLatest = hot[hot.length - 1];
        const hotPrev = hot[hot.length - 2] || null;
        matches = hot.length === 2
          && hotPrev
          && hotLatest.startedAt - hotPrev.endedAt >= p.minReturnGapMinutes * 60000
          && hotLatest.startedAt - hot[0].startedAt <= p.maxSinceFirstSessionHours * 3600000;
        matchSessions = hot;
      } else if (rule.rule_key === 'multi_view_high_intent') {
        const windowStart = now - p.windowHours * 3600000;
        matches = sessions.filter((s) => s.startedAt.getTime() >= windowStart).length >= p.minSessions;
        // Owner-side bell on the SAME match: one admin notification per
        // estimate per 24h so the owner can call while the page is open.
        // Independent of the customer email job below — it never touches the
        // queue, the send ledger, or shadow accounting, and it never throws.
        if (matches) {
          await require('./estimate-hot-view-alert').maybeRaiseHotViewAlert({
            estimate, sessions, rule, now: nowDate,
          });
        }
      } else if (rule.rule_key === 'dark_then_return') {
        matches = !!prev && latest.startedAt - prev.endedAt >= p.minDarkDays * 86400000;
      }
      if (!matches || !customerEmailable) continue;
      const dueAt = new Date(now + (p.fireDelayMinutes || 15) * 60000);
      const queued = await enqueueJob(estimate.id, rule, dueAt, {
        sessions: matchSessions.length,
        latest_session_start: matchSessions[matchSessions.length - 1].startedAt.toISOString(),
      });
      if (queued) {
        logger.info(`[est-engage] queued ${rule.rule_key} for estimate ${estimate.id} (due ${dueAt.toISOString()})`);
      }
    }
  } catch (err) {
    logger.warn(`[est-engage] view hook failed for estimate ${estimate?.id}: ${err.message}`);
  }
}

// ── Time sweeps ──────────────────────────────────────────────────────────
// Bounded-window scans; each candidate becomes a due-now job so ALL
// validation and shadow accounting flows through one place (the processor).
async function sweepTimeRules(now = new Date()) {
  const nowMs = now.getTime();
  // Complete any extension re-arm the in-flight window escaped (codex 2736
  // r16): a claim that finished its send ACROSS an extension leaves a
  // counted expiring row stamped with the OLD deadline. It already counted
  // toward cap/spacing — its only remaining effect is wrongly blocking the
  // re-armed reminder (enqueue sends-guard, the claim's unique slot, and
  // the legacy cross-lane claim). Counted, deadline-stamped rows whose
  // deadline no longer matches are safe to clear; uncounted rows wait for
  // the heal to count them first, and unstamped rows are never touched.
  try {
    await db.raw(
      `DELETE FROM estimate_followup_sends s
       USING estimates e
       WHERE s.estimate_id = e.id
         AND s.rule_key IN ('expiring_engaged', 'expiring_never_viewed')
         AND s.counted_at IS NOT NULL
         AND s.trigger->>'deadline' IS NOT NULL
         AND e.expires_at IS NOT NULL
         AND (s.trigger->>'deadline')::timestamptz <> date_trunc('milliseconds', e.expires_at)`,
    );
  } catch (err) {
    logger.warn(`[est-engage] stale-deadline ledger cleanup failed (continuing): ${err.message}`);
  }
  const rules = await loadRules('time_sweep');
  let queued = 0;
  for (const rule of rules) {
    const p = rule.params;
    try {
      let q = db('estimates')
        .whereNull('archived_at')
        .whereNotNull('customer_email')
        .whereNotExists(function excludeSent() {
          this.select(db.raw('1'))
            .from('estimate_followup_sends')
            .whereRaw('estimate_followup_sends.estimate_id = estimates.id')
            .where('estimate_followup_sends.rule_key', rule.rule_key);
        })
        .select('estimates.id');
      if (rule.rule_key === 'delivery_unopened_24h') {
        // Legacy-lane dedupe: skip estimates the 2h cron's unviewed stage
        // already claimed (followup_unviewed_sent) — see the predicate.
        q = q.where({ status: 'sent' })
          .whereNull('viewed_at')
          .where('sent_at', '<', new Date(nowMs - p.minAgeHours * 3600000))
          .where('sent_at', '>', new Date(nowMs - p.maxAgeHours * 3600000))
          .where((sub) => sub.where('followup_unviewed_sent', false).orWhereNull('followup_unviewed_sent'));
      } else if (rule.rule_key === 'viewed_gone_quiet_72h') {
        // Quiet from the latest TOUCH: a resend (sent_at bump) resets the
        // window, so require sent_at outside it too (null sent_at passes —
        // the view timestamps carry the window alone).
        // Window on the LATEST touch — view or (re)send (codex 2736 r3):
        // keying on last_viewed_at alone both fired minutes after a resend
        // AND silently missed the resend-aged case (old view past the max
        // bound, fresh send inside the window).
        q = q.where({ status: 'viewed' })
          .whereNotNull('last_viewed_at')
          .whereRaw('GREATEST(last_viewed_at, COALESCE(sent_at, last_viewed_at)) < ?', [new Date(nowMs - p.minQuietHours * 3600000)])
          .whereRaw('GREATEST(last_viewed_at, COALESCE(sent_at, last_viewed_at)) > ?', [new Date(nowMs - p.maxQuietHours * 3600000)]);
      } else if (rule.rule_key === 'expiring_engaged') {
        // expires_at is this row's own offer deadline and is never widened
        // by a grouped sibling (#4309 round 7), so the plain window bound is
        // correct again and the blanket fixed-validity OR is gone.
        q = q.select('estimates.expires_at', 'estimates.estimate_data')
          .whereIn('status', ACTIVE_STATUSES)
          .whereNotNull('viewed_at')
          .whereNotNull('expires_at')
          .where((sub) => sub
            .where((b) => b.where('expires_at', '>', now).where('expires_at', '<', new Date(nowMs + p.expiresWithinDays * 86400000))))
          .where((sub) => sub.where('followup_expiring_sent', false).orWhereNull('followup_expiring_sent'));
      } else if (rule.rule_key === 'expiring_never_viewed') {
        q = q.select('estimates.expires_at', 'estimates.estimate_data')
          .whereIn('status', ACTIVE_STATUSES)
          .whereNull('viewed_at')
          .whereNotNull('expires_at')
          .where((sub) => sub
            .where((b) => b.where('expires_at', '>', now).where('expires_at', '<', new Date(nowMs + p.expiresWithinDays * 86400000))))
          .where((sub) => sub.where('followup_expiring_sent', false).orWhereNull('followup_expiring_sent'));
      } else {
        continue; // unknown sweep rule — nothing to scan
      }
      const candidates = await q;
      for (const row of candidates) {
        if (await enqueueJob(row.id, rule, now, { sweep: rule.rule_key })) queued++;
      }
    } catch (err) {
      logger.error(`[est-engage] sweep ${rule.rule_key} failed: ${err.message}`);
    }
  }
  if (queued > 0) logger.info(`[est-engage] sweep queued ${queued} job(s)`);
  return queued;
}

// ── Job processor ────────────────────────────────────────────────────────

// Time-sweep predicates re-checked at PROCESS time (codex 2736 r1): a job
// queued in-window can go stale before it fires — the customer opens the
// "unopened" estimate, returns to the "gone quiet" one, or the expiry date
// moves. Judge the CURRENT row; a stale job skips instead of sending copy
// that's no longer true. View-event rules need no re-check here — their
// trigger is a historical fact (the return visit happened) and the generic
// gates cover everything current. Only the wrong-copy bound is enforced
// (e.g. gone-quiet's min bound, not its sweep-window max — a late-processed
// job's copy is still true).
function rulePredicateStillHolds(est, rule, nowMs) {
  const p = rule.params;
  if (rule.trigger_type !== 'time_sweep') return true;
  if (rule.rule_key === 'delivery_unopened_24h') {
    // sent_at age re-checked (codex 2736 r2): a resend stamps sent_at=now,
    // so a job queued from the OLD delivery must not fire minutes into the
    // new one. Legacy-lane dedupe: the 2h cron's unviewed stage claims
    // followup_unviewed_sent — one unopened nudge per estimate across lanes.
    if (est.followup_unviewed_sent) return false;
    const sentAt = est.sent_at ? new Date(est.sent_at).getTime() : 0;
    if (!sentAt || nowMs - sentAt < p.minAgeHours * 3600000) return false;
    return est.status === 'sent' && !est.viewed_at;
  }
  if (rule.rule_key === 'viewed_gone_quiet_72h') {
    // Quiet is measured from the latest TOUCH — view or (re)send. A resend
    // resets the clock (codex 2736 r2): the customer gets the full quiet
    // window to react to the fresh delivery.
    const lastView = est.last_viewed_at ? new Date(est.last_viewed_at).getTime() : 0;
    const sentAt = est.sent_at ? new Date(est.sent_at).getTime() : 0;
    const lastTouch = Math.max(lastView, sentAt);
    return !!lastView && !!lastTouch && nowMs - lastTouch >= p.minQuietHours * 3600000;
  }
  if (rule.rule_key === 'expiring_engaged' || rule.rule_key === 'expiring_never_viewed') {
    // Legacy-lane dedupe: the 2h cron's expiring stage claims
    // followup_expiring_sent — one expiry reminder per deadline across lanes.
    if (est.followup_expiring_sent) return false;
    const expires = est.expires_at ? new Date(est.expires_at).getTime() : 0;
    if (!expires || expires <= nowMs || expires >= nowMs + p.expiresWithinDays * 86400000) return false;
    return rule.rule_key === 'expiring_engaged' ? !!est.viewed_at : !est.viewed_at;
  }
  return true;
}

async function markJob(jobId, status, reason, extra = {}) {
  await db('estimate_followup_jobs')
    .where({ id: jobId })
    .update({ status, outcome_reason: reason || null, updated_at: db.fn.now(), ...extra });
}

async function resolveConvertedJob(live, job, conv, nowMs, deferOrShadow) {
  if (conv.reason === 'guard-error') {
    // A transient lookup failure fails CLOSED for this tick, not
    // forever (codex 2736 r13): a terminal skip here would drop the
    // durable job over a DB hiccup — retry like any plumbing error,
    // BOUNDED like every other retry (codex 2736 r14: a persistent
    // guard failure must fail closed, not defer indefinitely).
    if ((job.attempts || 0) + 1 >= ENGINE_LIMITS.maxSendAttempts) {
      await markJob(job.id, 'failed', 'conversion-unverifiable', { attempts: db.raw('attempts + 1') });
    } else {
      await deferOrShadow(live, job, new Date(nowMs + ENGINE_LIMITS.retryDelayMinutes * 60000), 'conversion-unverifiable', { countAttempt: true });
    }
    return;
  }
  if (conv.reason === 'upcoming-assessment') {
    // Free Waves Assessment is still scheduled ahead: pause without
    // permanently consuming the job so follow-ups resume once the
    // consultation finishes (owner 2026-12-04).
    await deferOrShadow(
      live,
      job,
      new Date(nowMs + ENGINE_LIMITS.upcomingAssessmentDeferHours * 3600000),
      'upcoming-assessment',
    );
    return;
  }
  await markJob(job.id, 'skipped', `converted:${conv.reason}`);
}

async function deferJob(jobId, dueAt, { countAttempt = false } = {}) {
  await db('estimate_followup_jobs')
    .where({ id: jobId })
    .update({
      due_at: dueAt,
      updated_at: db.fn.now(),
      ...(countAttempt ? { attempts: db.raw('attempts + 1') } : {}),
    });
}

// Runaway backstop for the dark drain loop below — 100 passes × batch size
// covers any plausible backlog; leftovers stay pending for the next 5-min
// tick, still dark.
const MAX_DARK_DRAIN_PASSES = 100;

async function processDueJobs(now = new Date()) {
  // Gate off ⇒ drain the ENTIRE due backlog this tick (codex 2736 r9): a
  // single LIMITed batch would leave overflow pending, and a mid-window
  // gate flip would send that overflow live. Gate on keeps the one-batch
  // behavior — the cap is deliberate throttling there.
  const totals = { sent: 0, shadow: 0 };
  for (let pass = 0; pass < MAX_DARK_DRAIN_PASSES; pass++) {
    const batch = await processDueBatch(now);
    totals.sent += batch.sent;
    totals.shadow += batch.shadow;
    if (!batch.drainMore) break;
  }
  return totals;
}

async function processDueBatch(now = new Date()) {
  const nowMs = now.getTime();
  // Priority joins the SQL ordering (codex 2736 r5): the LIMIT applies in
  // the database, so a same-due_at overflow (a sweep queues everything at
  // now) must rank urgent rules INTO the batch — an in-memory sort after
  // the limit can't rescue a job Postgres never returned.
  const jobs = await db('estimate_followup_jobs as j')
    .leftJoin('estimate_followup_rules as r', 'r.rule_key', 'j.rule_key')
    .where('j.status', 'pending')
    .where('j.due_at', '<=', now)
    .orderByRaw('j.due_at asc, COALESCE(r.priority, 100) asc')
    .limit(ENGINE_LIMITS.jobBatchSize)
    .select('j.*');
  if (!jobs.length) return { sent: 0, shadow: 0, drainMore: false };

  const rules = await loadRules();
  const rulesByKey = new Map(rules.map((r) => [r.rule_key, r]));
  // Belt over the SQL order: re-assert (due_at, priority) in memory so the
  // processing order never depends on the driver preserving it (codex 2736
  // r4/r5 — urgent rules win the spacing/cap budget).
  jobs.sort((a, b) => {
    const t = new Date(a.due_at).getTime() - new Date(b.due_at).getTime();
    if (t) return t;
    return (rulesByKey.get(a.rule_key)?.priority ?? 100) - (rulesByKey.get(b.rule_key)?.priority ?? 100);
  });
  let sent = 0;
  let shadow = 0;

  // One gate read per batch (codex 2736 r8): defers must be gate-aware — a
  // spacing/hold/retry defer taken while the gate is OFF leaves the job
  // pending across a mid-window flip, so a candidate that became due while
  // dark would send after rollout (exactly the backlog burst shadow mode
  // promises away). Gate off ⇒ every defer point CONSUMES the job as shadow
  // instead, keeping the would-defer reason for volume judgment. Per-job
  // `live` additionally honors the enqueued_dark stamp (r9): a job whose
  // qualifying event happened while dark stays shadow even after a flip.
  const gateOn = isEnabled('estimateEngagementFollowup');
  const shadowPrefix = (live) => (gateOn && !live ? 'enqueued-dark' : 'gate-off');
  const deferOrShadow = async (live, job, dueAt, reason, opts) => {
    if (live) {
      await deferJob(job.id, dueAt, opts);
    } else {
      logger.info(`[est-engage] shadow: would defer ${job.rule_key} for estimate ${job.estimate_id} (${reason})`);
      await markJob(job.id, 'shadow', `${shadowPrefix(live)}:${reason}`);
      shadow++;
    }
  };

  // Gone-quiet jobs whose consultation-offer slot probe already ran this
  // batch (Codex #4918 r14): a job is probed only after it passes every
  // check in the loop, then judged once more from the top on state read
  // after the probe — the second pass reuses the result, never re-probes.
  const probedOffers = new Map();
  let offerProbeMs = 0;
  const queue = [...jobs];
  while (queue.length) {
    const job = queue.shift();
    let claimed = false;
    let trig = {};
    try {
      trig = typeof job.trigger === 'string' ? JSON.parse(job.trigger) : (job.trigger || {});
    } catch {
      trig = {};
    }
    const live = gateOn && !trig.enqueued_dark;
    try {
      const rule = rulesByKey.get(job.rule_key);
      if (!rule) {
        await markJob(job.id, 'skipped', 'rule-disabled');
        continue;
      }
      // Re-read the estimate fresh — everything below judges CURRENT state,
      // not what was true at enqueue time.
      const est = await db('estimates').where({ id: job.estimate_id }).first();
      if (!est || est.archived_at || !ACTIVE_STATUSES.includes(est.status) || TERMINAL_STATUSES.has(est.status)) {
        await markJob(job.id, 'skipped', 'estimate-inactive');
        continue;
      }
      // The runner is the SEND choke point — enforcing the opt-out here
      // covers jobs enqueued before the marker existed and every sweep rule.
      if (estimateOptedOutOfEngagement(est)) {
        await markJob(job.id, 'skipped', 'engagement-opted-out');
        continue;
      }
      // expires_at can lapse HOURS before the daily expiration sweep flips
      // status to 'expired', and the public route already renders those
      // links as expired (codex 2736 r2) — never email a link that dead-ends.
      // expires_at is the row's own offer deadline (#4309 round 7), which is
      // exactly what the public page and CTA enforce.
      if (est.expires_at && new Date(est.expires_at).getTime() <= nowMs) {
        await markJob(job.id, 'skipped', 'link-expired');
        continue;
      }
      if (!est.customer_email) {
        await markJob(job.id, 'skipped', 'no-email');
        continue;
      }
      if (!categoryEligible(est, rule)) {
        await markJob(job.id, 'skipped', 'category-ineligible');
        continue;
      }
      // A resend restarts the unopened timer (codex 2736 r3): the one-
      // lifecycle enqueue guard means a terminal skip here would permanently
      // lose the fresh delivery's nudge — defer to sent_at + minAge instead.
      if (rule.rule_key === 'delivery_unopened_24h'
        && est.status === 'sent' && !est.viewed_at && !est.followup_unviewed_sent) {
        const sentAtMs = est.sent_at ? new Date(est.sent_at).getTime() : 0;
        if (sentAtMs && nowMs - sentAtMs < rule.params.minAgeHours * 3600000) {
          await deferOrShadow(live, job, new Date(sentAtMs + rule.params.minAgeHours * 3600000), 'resend-restart');
          continue;
        }
      }
      // A fresh touch RESTARTS the gone-quiet clock rather than consuming
      // the rule (codex 2736 r9): a terminal 'stale-condition' skip here
      // plus the one-lifecycle enqueue guard would permanently lose the
      // gone-quiet reminder after any mid-window view or resend. Same shape
      // as the unopened resend defer above; the missing-lastView case still
      // falls through to the terminal skip.
      if (rule.rule_key === 'viewed_gone_quiet_72h') {
        const quietView = est.last_viewed_at ? new Date(est.last_viewed_at).getTime() : 0;
        const quietSent = est.sent_at ? new Date(est.sent_at).getTime() : 0;
        const lastTouch = Math.max(quietView, quietSent);
        if (quietView && lastTouch && nowMs - lastTouch < rule.params.minQuietHours * 3600000) {
          await deferOrShadow(live, job, new Date(lastTouch + rule.params.minQuietHours * 3600000), 'quiet-restart');
          continue;
        }
      }
      if (!rulePredicateStillHolds(est, rule, nowMs)) {
        await markJob(job.id, 'skipped', 'stale-condition');
        continue;
      }
      // Mid-read hold: they're literally on the page — try again shortly.
      // Engaged-moment rules opt OUT via activeViewHoldExempt (owner
      // 2026-07-21): for those, landing while they're still reading is the
      // point — strike while the estimate is open.
      const lastView = est.last_viewed_at ? new Date(est.last_viewed_at).getTime() : 0;
      if (rule.params.activeViewHoldExempt !== true
        && lastView && nowMs - lastView < ENGINE_LIMITS.activeViewHoldMinutes * 60000) {
        await deferOrShadow(live, job, new Date(nowMs + ENGINE_LIMITS.deferDelayMinutes * 60000), 'active-view-hold');
        continue;
      }
      let conv = await customerConvertedSince(est);
      if (!conv.converted && !est.customer_id) {
        // Lead-only estimates (codex 2736 r13): conversion marks the lead
        // won or creates the customer WITHOUT backfilling the estimate, so
        // the customer-guard alone never sees it — so run the lead evidence
        // chain too (lead stamp/status, then phone-matched customer/booking).
        // Lazy requires keep the module graphs apart.
        const { leadIdForEstimate } = require('./estimate-lead-linkage');
        const gate = require('./estimate-conversion-since');
        const leadId = await leadIdForEstimate(est);
        if (leadId) conv = await gate.leadConvertedSince(leadId, est);
        if (!conv.converted && est.customer_phone) {
          conv = await gate.phoneConvertedSince(est.customer_phone, est.created_at, est);
        }
      }
      if (conv.converted) {
        await resolveConvertedJob(live, job, conv, nowMs, deferOrShadow);
        continue;
      }
      if (await followupShared.hasRepliedRecently(est, 14, { sinceEstimate: true })) {
        await markJob(job.id, 'skipped', 'customer-replied');
        continue;
      }
      // Signing up right now (a live visit-time hold, or the card step touched
      // in the last 20 minutes): hold the email and look again. Applies to the
      // engaged-moment rules too, whose point is a customer who is reading but
      // has not decided; a customer who is booking has. Once they accept, the
      // estimate-inactive check above ends the job; if they walk away, the
      // email goes after the hold lapses.
      if (await followupShared.estimateMidCheckout(est.id, { groupId: est.estimate_group_id })) {
        await deferOrShadow(live, job, new Date(nowMs + ENGINE_LIMITS.deferDelayMinutes * 60000), 'mid-checkout');
        continue;
      }
      // Sibling budget: an engine send from the same dedupe group already
      // covered this concept (the atomic claim re-checks this too).
      const siblings = dedupeGroup(rule.rule_key).filter((k) => k !== rule.rule_key);
      if (siblings.length) {
        const siblingSend = await db('estimate_followup_sends')
          .where({ estimate_id: est.id })
          .whereIn('rule_key', siblings)
          .first('id');
        if (siblingSend) {
          await markJob(job.id, 'skipped', 'sibling-sent');
          continue;
        }
      }
      // Heal the counters BEFORE judging them (codex 2736 r5/r6): any
      // ledger row whose post-send bump failed — engine rules AND
      // payment_step_abandoned — is applied now, atomically and exactly,
      // and the fresh values overlay the stale in-memory row.
      const healed = await followupShared.repairFollowupCounters(est.id);
      if (healed) {
        est.follow_up_count = healed.follow_up_count;
        est.last_follow_up_at = healed.last_follow_up_at;
      }
      // Inbox guardrails from the estimate's OWN counters (codex 2736 r3):
      // follow_up_count / last_follow_up_at are bumped by BOTH lanes, so
      // legacy sends count toward the cap and the spacing window — the
      // ledger alone misses legacy stages, which never write it.
      if (Number(est.follow_up_count || 0) >= ENGINE_LIMITS.maxSendsPerEstimate) {
        await markJob(job.id, 'skipped', 'max-sends-cap');
        continue;
      }
      const lastSendMs = est.last_follow_up_at ? new Date(est.last_follow_up_at).getTime() : 0;
      const spacingMs = ENGINE_LIMITS.minSpacingHours * 3600000;
      if (lastSendMs && !rule.params.spacingExempt && nowMs - lastSendMs < spacingMs) {
        await deferOrShadow(live, job, new Date(lastSendMs + spacingMs), 'spacing');
        continue;
      }
      // Portal-wide email opt-out — same gate the stage engine applies.
      // Fails CLOSED (unreadable prefs = defer, email is the only leg).
      if (est.customer_id) {
        try {
          const prefs = await db('notification_prefs')
            .where({ customer_id: est.customer_id })
            .first('email_enabled');
          if (prefs?.email_enabled === false) {
            await markJob(job.id, 'skipped', 'email-prefs-off');
            continue;
          }
        } catch {
          // Bounded like the guard-error retry above (r14).
          if ((job.attempts || 0) + 1 >= ENGINE_LIMITS.maxSendAttempts) {
            await markJob(job.id, 'failed', 'prefs-unverifiable', { attempts: db.raw('attempts + 1') });
          } else {
            await deferOrShadow(live, job, new Date(nowMs + ENGINE_LIMITS.retryDelayMinutes * 60000), 'prefs-unverifiable', { countAttempt: true });
          }
          continue;
        }
      }
      if (!live) {
        logger.info(`[est-engage] shadow: would send ${rule.rule_key} for estimate ${est.id}`);
        await markJob(job.id, 'shadow', shadowPrefix(live));
        shadow++;
        continue;
      }
      // Expiring reminders are ONE lifecycle per deadline: pin the claim to
      // the deadline this job was validated against (codex 2736 r12 — an
      // extension moving expires_at mid-flight makes this a lost-claim skip
      // instead of a wrong-deadline email) and scope the email idempotency
      // key to it (codex 2736 r10 — a re-armed deadline must not dedupe
      // against the OLD deadline's email; mirrors estimate-extension's
      // per-grant key).
      const expiringLifecycle = dedupeGroup(rule.rule_key).length > 1 && est.expires_at
        ? new Date(est.expires_at)
        : null;
      // Engine-authoritative pricing gate (#3750, GH codex P1 r13): this
      // runner nudges customers straight through sendDualChannel, never
      // through safetyGate — the shared verdict applies HERE, before the
      // claim, so a delivered row the engine never verified is not prompted
      // while the gate is on. The operator re-saves it; the job is skipped.
      if (!(await estimateDeliverableUnderGate(db, est))) {
        await deferOrShadow(live, job, new Date(nowMs + PRICING_AUTHORITY_RECHECK_MS), 'pricing-authority-not-server');
        continue;
      }
      // ONE new variable, ONE rule (owner ruling 2026-09-26): only the
      // gone-quiet email carries the consultation-offer link; every other
      // rule's payload is byte-identical and never calls either step.
      const hasConsultationOffer = CONSULTATION_OFFER_RULE_KEYS.has(rule.rule_key);
      if (hasConsultationOffer && estimateEmailConsultationOfferLive() && !probedOffers.has(job.id)) {
        if (offerProbeMs + PROBE_BUDGET_MS > ENGINE_LIMITS.offerProbeBatchBudgetMs) {
          probedOffers.set(job.id, null);
        } else {
          const probeStartedMs = Date.now();
          probedOffers.set(job.id, await probeGoneQuietConsultation(job.estimate_id));
          offerProbeMs += Date.now() - probeStartedMs;
          queue.unshift(job);
          continue;
        }
      }
      const consultationContext = probedOffers.get(job.id) || null;
      if (!(await followupShared.claimFollowupSend(est.id, rule.rule_key, rule.template_key, {
        job_id: job.id,
        trigger: job.trigger,
        // Deadline stamp (codex 2736 r16): lets the sweep recognize this
        // row as belonging to a SPECIFIC deadline, so an extension's
        // re-arm can clear it once counted instead of it blocking the new
        // deadline's reminder forever.
        ...(expiringLifecycle ? { deadline: expiringLifecycle.toISOString() } : {}),
      }, {
        blockLegacyFlags: legacyFlagsFor(rule.rule_key),
        blockRuleKeys: siblings,
        ...(expiringLifecycle ? { requireExpiresAt: expiringLifecycle } : {}),
      }))) {
        await markJob(job.id, 'skipped', 'lost-claim');
        continue;
      }
      claimed = true;
      if (expiringLifecycle) {
        // Re-read the deadline AFTER winning the claim (codex 2736 r13): an
        // extension landing between the pinned claim and the send moves
        // expires_at and deletes the expiring rows for its re-arm — the
        // copy below would describe the OLD deadline. A changed deadline
        // aborts; the re-armed sweep owns the new one. The residual window
        // is the ms between this read and the provider call.
        const fresh = await db('estimates').where({ id: est.id }).first('expires_at');
        const freshMs = fresh?.expires_at ? new Date(fresh.expires_at).getTime() : 0;
        if (!freshMs || freshMs !== expiringLifecycle.getTime()) {
          await followupShared.releaseFollowupSend(est.id, rule.rule_key); // no-op if the re-arm already deleted it
          claimed = false;
          await markJob(job.id, 'skipped', 'deadline-moved'); // no-op if the re-arm deleted the job
          continue;
        }
      }
      // GATE_ESTIMATE_FOLLOWUP_SERVICE_NAME: the service the delivery email named
      // (owner 2026-11-21), in place of the two generic labels only. Gate off = no read; no proof = today's label.
      // Read here, before the links and the final checks, so nothing awaits between those checks and the send.
      const emailedName = typeof featureGates.estimateFollowupServiceNameLive === 'function'
        && featureGates.estimateFollowupServiceNameLive()
        ? await require('./estimate-emailed-service-name').emailedServiceName(est, followupEmailVars(est).service_label)
        : null;
      const firstName = await estimateGreetingFirstName(db, est);
      const { emailUrl } = await followupShared.mintStageLinks(est, `estimate_engage_${rule.rule_key}`);
      // Accept-intent variant (owner 2026-07-15: as few clicks as possible)
      // — the engaged-moment templates' CTA rides this: same tokened page
      // with ?intent=accept, which scrolls straight to the accept step.
      // Separate tracked link, so accept-intent clicks attribute distinctly.
      const { emailUrl: acceptUrl } = await followupShared.mintStageLinks(
        est, `estimate_engage_${rule.rule_key}_accept`, { query: 'intent=accept', emailOnly: true },
      );
      const notReadyOverride = await notReadyLinkPayloadOverride(est, rule);
      // After the claim: mint the link (the one write this offer adds), then
      // judge everything the send depends on as the last step before sending
      // — the estimate row, the customer's email opt-out, and the offer's
      // shared eligibility and own-inbox rule — from ONE read-only
      // REPEATABLE READ snapshot (Codex #4918 r9–r21): every guard reads the
      // same instant, so none can go stale while another is still reading.
      // If the row changed (anything but updated_at) or the customer opted
      // out, give the claim back and retry the whole job on fresh state,
      // where the checks at the top decide it; a failed offer check drops
      // only the link. A read error throws to the loop's catch: claim
      // released, bounded retry. Nothing awaits after the snapshot but the
      // send.
      let consultationUrl = '';
      if (consultationContext) {
        const minted = await mintGoneQuietConsultationUrl(consultationContext);
        const { current, prefs, offerStillValid, midCheckout } = await db.transaction(async (trx) => ({
          current: await trx('estimates').where({ id: est.id }).first(),
          prefs: est.customer_id
            ? await trx('notification_prefs').where({ customer_id: est.customer_id }).first('email_enabled')
            : null,
          offerStillValid: minted
            ? await goneQuietConsultationStillValid(consultationContext, est.customer_email, trx)
            : false,
          // Checkout is judged from the same snapshot as the rest: a hold or
          // card step committed after it cannot be seen, and one committed
          // before it cannot be missed.
          midCheckout: await followupShared.estimateMidCheckout(est.id, { conn: trx, groupId: est.estimate_group_id }),
        }), FINAL_CHECK_SNAPSHOT);
        const changed = !current || Object.keys(current).some((col) => !IGNORED_ESTIMATE_COLUMNS.has(col)
          && JSON.stringify(current[col]) !== JSON.stringify(est[col]));
        if (changed || prefs?.email_enabled === false || midCheckout) {
          await followupShared.releaseFollowupSend(est.id, rule.rule_key);
          claimed = false;
          await deferJob(job.id, new Date(nowMs + ENGINE_LIMITS.deferDelayMinutes * 60000));
          continue;
        }
        consultationUrl = offerStillValid ? minted : '';
      }
      // Last look before dispatch: the customer can reserve a visit time or
      // open the card step while the claim is held and the links are minted,
      // and neither write touches the estimate row the snapshot compares.
      // The consultation path already read it inside that snapshot (nothing
      // awaits after it but the send); every other path looks here. Give the
      // claim back and look again later, as the checks above do.
      if (!consultationContext
        && await followupShared.estimateMidCheckout(est.id, { groupId: est.estimate_group_id })) {
        await followupShared.releaseFollowupSend(est.id, rule.rule_key);
        claimed = false;
        await deferJob(job.id, new Date(nowMs + ENGINE_LIMITS.deferDelayMinutes * 60000));
        continue;
      }
      const sendOutcome = {};
      const ok = await followupShared.sendDualChannel(est, {
        email: {
          templateKey: rule.template_key,
          stage: `engage_${rule.rule_key}`,
          ...(expiringLifecycle ? { idempotencySuffix: expiringLifecycle.toISOString() } : {}),
          // Per-category copy slots (PR 3): the estimate.engage_* templates
          // render {{service_label}}/{{category_*}} from the copy packs —
          // truth-scope demotion rules live in estimate-followup-copy.js.
          // Expiring rules additionally carry the deadline for the copy
          // (same ET formatting as the extension email).
          payload: followupShared.estimateEmailPayload(est, firstName, emailUrl, {
            ...followupEmailVars(est),
            ...(typeof emailedName === 'string' ? { service_label: emailedName } : {}),
            estimate_accept_url: acceptUrl,
            ...notReadyOverride,
            ...(hasConsultationOffer ? { consultation_url: consultationUrl } : {}),
            ...(expiringLifecycle ? {
              expires_date: expiringLifecycle.toLocaleDateString('en-US', {
                month: 'long', day: 'numeric', timeZone: 'America/New_York',
              }),
            } : {}),
          }),
        },
      }, sendOutcome);
      if (ok) {
        // The email is SENT — the ledger row must survive any bookkeeping
        // failure below (codex 2736 r4: releasing it would let a retry
        // re-email the customer). A failed bump/markJob falls to the poison
        // guard; the retry then loses the claim and marks the job skipped.
        claimed = false;
        await followupShared.bumpFollowupCounters(est.id, rule.rule_key);
        await markJob(job.id, 'done', null);
        sent++;
      } else if (sendOutcome.finalReason) {
        // The final-send predicate said no at the provider boundary: the estimate
        // was accepted, archived, expired or its deadline moved while the email
        // was prepared. Nothing was sent; give the claim back and end the job.
        await followupShared.releaseFollowupSend(est.id, rule.rule_key);
        claimed = false;
        await markJob(job.id, 'skipped', `boundary:${sendOutcome.finalReason}`);
      } else if (sendOutcome.midCheckout) {
        // The customer started checkout while the email was being prepared;
        // the provider-boundary check refused before any request. Not a failed
        // send: give the claim back and look again later, uncounted.
        await followupShared.releaseFollowupSend(est.id, rule.rule_key);
        claimed = false;
        await deferJob(job.id, new Date(nowMs + ENGINE_LIMITS.deferDelayMinutes * 60000));
      } else {
        await followupShared.releaseFollowupSend(est.id, rule.rule_key);
        claimed = false;
        if ((job.attempts || 0) + 1 >= ENGINE_LIMITS.maxSendAttempts) {
          await markJob(job.id, 'failed', 'send-failed', { attempts: db.raw('attempts + 1') });
        } else {
          await deferJob(job.id, new Date(nowMs + ENGINE_LIMITS.retryDelayMinutes * 60000), { countAttempt: true });
        }
      }
    } catch (err) {
      logger.error(`[est-engage] job ${job.id} (${job.rule_key}) failed: ${err.message}`);
      if (claimed) {
        try {
          await followupShared.releaseFollowupSend(job.estimate_id, job.rule_key);
        } catch (releaseErr) {
          logger.error(`[est-engage] claim release failed for job ${job.id}: ${releaseErr.message}`);
        }
      }
      // Poison-job guard (codex 2736 r1): an unexpected error must not leave
      // the row pending with an elapsed due_at — it would head the
      // due_at-ordered batch every tick and eventually starve valid jobs.
      // Count the attempt and defer; give up after the bounded retries.
      // Gate-aware like the defers (r8): an error retry can outlive the
      // gate state too — while dark, consume instead of leaving pending.
      try {
        if (!live) {
          await markJob(job.id, 'shadow', `${shadowPrefix(live)}:error:${err.message}`.slice(0, 128));
          shadow++;
        } else if ((job.attempts || 0) + 1 >= ENGINE_LIMITS.maxSendAttempts) {
          await markJob(job.id, 'failed', `error:${err.message}`.slice(0, 128), { attempts: db.raw('attempts + 1') });
        } else {
          await deferJob(job.id, new Date(nowMs + ENGINE_LIMITS.retryDelayMinutes * 60000), { countAttempt: true });
        }
      } catch (markErr) {
        logger.error(`[est-engage] poison-guard update failed for job ${job.id}: ${markErr.message}`);
      }
    }
  }
  if (sent > 0 || shadow > 0) {
    logger.info(`[est-engage] processed: ${sent} sent, ${shadow} shadow`);
  }
  // Dark + a full batch ⇒ more due work may remain — keep draining.
  return { sent, shadow, drainMore: !gateOn && jobs.length === ENGINE_LIMITS.jobBatchSize };
}

module.exports = {
  onEstimateViewed,
  sweepTimeRules,
  processDueJobs,
};
module.exports._private = {
  loadRules,
  categoryEligible,
  estimateOptedOutOfEngagement,
  enqueueJob,
  parseParams,
  rulePredicateStillHolds,
  dedupeGroup,
  legacyFlagsFor,
  ENGINE_LIMITS,
  DEFAULT_RULE_PARAMS,
  NON_TERMITE_RESIDENTIAL_CATEGORIES,
};
