/**
 * Results-First Check-Ins & Deterministic Reply Hold
 * (GATE_REVIEW_CHECKIN_ONETIME, GATE_REVIEW_CHECKIN_RECURRING_PEST).
 *
 * Owner ruling 2026-12-18 ("do all" + "flipoped and go", Fable 5.2 advised):
 * - GATE_REVIEW_CHECKIN_ONETIME (dark by default):
 *   One-Time Pest, Bee/Wasp Removal, and Final Visit of Multi-Visit jobs get a
 *   Day-3 10:00 AM ET no-link check-in ("All quiet, or still seeing activity?")
 *   -> Day-5 10:00 AM ET neutral review ask on silence -> Day-8 email nudge.
 * - GATE_REVIEW_CHECKIN_RECURRING_PEST (dark by default):
 *   Recurring Pest Visit 1 gets a Day-5 10:00 AM ET light check-in -> Day-8
 *   10:00 AM ET ONE neutral review ask. Visits 2+ stay quiet (0 check-ins).
 * - Wrap-up custom delay/note/channel/count or explicit customerRequested
 *   always override the automatic check-in plan.
 * - Deterministic send-time reply hold (FTC / Google fair-asking compliant):
 *   Any inbound customer text after the check-in pauses the ask without AI.
 *   An untouched praise card releases after 24h; any unresolved hold releases
 *   the normal neutral ask at 14 days max (STOP/opt-out always stops forever).
 */
const { addETDays, etDateString, parseETDateTime, etParts } = require('../utils/datetime-et');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const OUTREACH = require('./review-outreach-templates');

function isOnetimeCheckinLive(env = process.env) {
  return Boolean(require('../config/feature-gates').reviewCheckinOnetimeLive?.(env));
}

function isRecurringPestCheckinLive(env = process.env) {
  return Boolean(require('../config/feature-gates').reviewCheckinRecurringPestLive?.(env));
}

const CHECKIN_SEND_HOUR_ET = 10;
const REPLY_HOLD_STEP_HOURS = 24;
const REPLY_HOLD_MAX_DAYS = 14;
const PRAISE_CARD_FALLBACK_HOURS = 24;
const PRAISE_CARD_CATEGORY = 'review_praise_card';
const UNPERFORMED_OUTCOMES = new Set(['inspection_only', 'customer_declined', 'incomplete']);

const BEE_WASP_RE = /\b(?:bee|bees|wasp|wasps|hornet|hornets|yellow\s*jacket|mud\s*dauber|nest)\b/i;
const RODENT_RE = /\b(?:rodent|rat|rats|mice|mouse|trapping|trap)\b/i;
const SENSITIVE_PEST_RE = /\b(?:cock)?roach|bed\s*bug|flea/i;
const PEST_RE = /\b(?:pest|ant|ants|spider|spiders|mosquito|general\s*pest)\b/i;

function pickOnetimeCheckinTemplateKey({ serviceKey = '', serviceType = '', serviceName = '' } = {}) {
  const combined = `${serviceKey} ${serviceType} ${serviceName}`.replace(/_/g, ' ');
  if (BEE_WASP_RE.test(combined)) return 'checkin_bee_wasp';
  if (RODENT_RE.test(combined)) return 'checkin_rodent_final';
  if (SENSITIVE_PEST_RE.test(combined)) return 'checkin_onetime_general';
  if (PEST_RE.test(combined)) return 'checkin_onetime_pest';
  return 'checkin_onetime_general';
}

function normalizeAnchorDate(raw) {
  if (!raw) return null;
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return parseETDateTime(`${raw.trim()}T12:00:00`);
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function buildOnetimeCheckinPlan(visit = {}, { anchorAt = null } = {}) {
  const templateKey = pickOnetimeCheckinTemplateKey({
    serviceKey: visit?.service_key,
    serviceType: visit?.service_type,
    serviceName: visit?.service_name,
  });
  const anchorDate = normalizeAnchorDate(anchorAt);
  const anchor = anchorDate ? anchorDate.toISOString() : null;
  return [
    { day: 3, channel: 'sms', templateKey, sendHourET: CHECKIN_SEND_HOUR_ET, ...(anchor ? { anchorAt: anchor } : {}) },
    { day: 5, channel: 'sms', templateKey: OUTREACH.DAY0_ASK_TEMPLATE_KEY, sendHourET: CHECKIN_SEND_HOUR_ET, ...(anchor ? { anchorAt: anchor } : {}) },
    { day: 8, channel: 'email', templateKey: 'final_nudge', ...(anchor ? { anchorAt: anchor } : {}) },
  ];
}

function buildRecurringPestV1CheckinPlan({ anchorAt = null } = {}) {
  const anchorDate = normalizeAnchorDate(anchorAt);
  const anchor = anchorDate ? anchorDate.toISOString() : null;
  return [
    { day: 5, channel: 'sms', templateKey: 'checkin_recurring_pest_v1', sendHourET: CHECKIN_SEND_HOUR_ET, ...(anchor ? { anchorAt: anchor } : {}) },
    { day: 8, channel: 'sms', templateKey: OUTREACH.DAY0_ASK_TEMPLATE_KEY, sendHourET: CHECKIN_SEND_HOUR_ET, ...(anchor ? { anchorAt: anchor } : {}) },
  ];
}

function hasCustomComposerOverride(askContext) {
  if (!askContext) return false;
  let parsed = askContext;
  if (typeof askContext === 'string') {
    try { parsed = JSON.parse(askContext); } catch { return false; }
  }
  if (!parsed || typeof parsed !== 'object') return false;
  return Boolean(
    parsed.customTimingOverride
    || parsed.customReviewNote
    || parsed.reviewCustomNote
    || Number.isInteger(parsed.customReviewDelayDays)
    || Number.isInteger(parsed.reviewDelayDays)
    || parsed.reviewChannel
    || Number.isInteger(parsed.reviewFollowupCount),
  );
}

function computeCheckinStepSendAtET({ baseDate, dayOffset = 0, sendHourET = CHECKIN_SEND_HOUR_ET, now = new Date() } = {}) {
  const anchor = baseDate ? new Date(baseDate) : new Date(now);
  const targetDay = etDateString(addETDays(anchor, Math.max(0, Number(dayOffset) || 0)));
  const hh = String(Math.max(9, Math.min(16, Number(sendHourET) || CHECKIN_SEND_HOUR_ET))).padStart(2, '0');
  const candidate = parseETDateTime(`${targetDay}T${hh}:00:00`);
  if (candidate.getTime() > now.getTime()) return candidate;
  const nowParts = etParts(now);
  if (nowParts.hour >= 9 && nowParts.hour < 17) return new Date(now.getTime() + 60000);
  const nextDay = nowParts.hour < 9 ? etDateString(now) : etDateString(addETDays(now, 1));
  return parseETDateTime(`${nextDay}T${hh}:00:00`);
}

function parseNotes(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function isPerformedVisitNotes(notesList) {
  return !notesList.length || notesList.some((n) => !UNPERFORMED_OUTCOMES.has(n.visitOutcome));
}

async function loadVisitForCheckin(db, { scheduledServiceId = null, serviceRecordId = null } = {}) {
  let visitId = scheduledServiceId || null;
  if (!visitId && serviceRecordId) {
    const sr = await db('service_records').where({ id: serviceRecordId }).first('scheduled_service_id').catch(() => null);
    visitId = sr?.scheduled_service_id || null;
  }
  if (!visitId) return null;
  return db('scheduled_services as s')
    .leftJoin('services as sv', 's.service_id', 'sv.id')
    .where('s.id', visitId)
    .select('s.id', 's.customer_id', 's.is_recurring', 's.is_callback', 's.scheduled_date', 's.service_type', 'sv.service_key', 'sv.name as service_name')
    .first()
    .catch(() => null);
}

async function isRecurringPestVisit1({ db, customerId, visit }) {
  if (!visit || visit.is_recurring !== true || visit.is_callback === true || !visit.scheduled_date) return false;
  const { qualifyingKeysForRow } = require('./waveguard-existing-services');
  const { isCommercialServiceRow } = require('./self-booking-plan-sync');
  if (isCommercialServiceRow(visit)) return false;
  const keys = qualifyingKeysForRow(visit);
  if (!keys.includes('pest_control')) return false;
  const visitDay = typeof visit.scheduled_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(visit.scheduled_date)
    ? visit.scheduled_date.slice(0, 10)
    : etDateString(new Date(visit.scheduled_date));
  const priorRows = await db('scheduled_services as s')
    .leftJoin('services as sv', 's.service_id', 'sv.id')
    .where({ 's.customer_id': customerId, 's.status': 'completed', 's.is_recurring': true })
    .where('s.id', '!=', visit.id)
    .whereRaw('s.is_callback IS DISTINCT FROM true')
    .where('s.scheduled_date', '<=', visitDay)
    .select('s.id', 's.service_type', 's.scheduled_date', 'sv.service_key', 'sv.name as service_name');
  const pestPriors = priorRows.filter((r) => !isCommercialServiceRow(r) && qualifyingKeysForRow(r).includes('pest_control'));
  if (!pestPriors.length) return true;
  const recs = await db('service_records').whereIn('scheduled_service_id', pestPriors.map((r) => r.id)).select('scheduled_service_id', 'structured_notes');
  const byVisit = new Map();
  for (const r of recs) {
    const list = byVisit.get(r.scheduled_service_id) || [];
    list.push(parseNotes(r.structured_notes));
    byVisit.set(r.scheduled_service_id, list);
  }
  const performedPriorCount = pestPriors.filter((r) => isPerformedVisitNotes(byVisit.get(r.id) || [])).length;
  return performedPriorCount === 0;
}

function checkinPlanBypassed({ resolved, customerRequested, customOverride, askContext }) {
  return !resolved?.plan || Boolean(customerRequested) || Boolean(customOverride) || hasCustomComposerOverride(askContext);
}

async function customerCannotReceiveSmsCheckin(db, customerId) {
  const customer = await db('customers').where({ id: customerId }).first('phone', 'email').catch(() => null);
  const prefs = await db('notification_prefs').where({ customer_id: customerId }).first('sms_enabled', 'email_enabled', 'review_request_channel').catch(() => null);
  const smsUnavailable = (customer && !customer.phone) || prefs?.sms_enabled === false || prefs?.review_request_channel === 'email';
  const emailAvailable = Boolean(customer?.email) && prefs?.email_enabled !== false;
  return Boolean(smsUnavailable && emailAvailable);
}

async function applyResultsCheckinPlan(opts) {
  const args = opts || {};
  const env = args.env || process.env;
  const onetimeOn = isOnetimeCheckinLive(env);
  const recurringPestOn = isRecurringPestCheckinLive(env);
  if ((!onetimeOn && !recurringPestOn) || checkinPlanBypassed(args)) return args.resolved;
  if (await customerCannotReceiveSmsCheckin(args.db, args.customerId)) return args.resolved;

  const visit = await loadVisitForCheckin(args.db, args);
  const anchorAt = args.completedAt || visit?.scheduled_date || null;
  if (onetimeOn && args.resolved.plan === OUTREACH.DEFAULT_SEQUENCE_PLAN) {
    return { ...args.resolved, plan: buildOnetimeCheckinPlan(visit, { anchorAt }) };
  }
  if (recurringPestOn && args.resolved.plan === OUTREACH.RECURRING_SEQUENCE_PLAN) {
    return (await isRecurringPestVisit1({ db: args.db, customerId: args.customerId, visit }))
      ? { ...args.resolved, plan: buildRecurringPestV1CheckinPlan({ anchorAt }) }
      : args.resolved;
  }
  return args.resolved;
}

async function resolveCheckinSentAt(db, seq) {
  const row = await db('review_requests')
    .where({ sequence_id: seq.id })
    .whereIn('template_key', OUTREACH.CHECKIN_TEMPLATE_KEYS)
    .whereNotNull('sent_at')
    .orderBy('sent_at', 'desc')
    .first('sent_at')
    .catch(() => null);
  if (row?.sent_at) return new Date(row.sent_at);
  return seq.last_touch_at ? new Date(seq.last_touch_at) : new Date(seq.started_at || Date.now());
}

const NOTIF_CUSTOMER_MATCH_SQL = "COALESCE(metadata->>'customerId', metadata->>'customer_id', metadata->'payload'->>'customerId', metadata->'payload'->>'threadId', metadata->'subject'->>'id') = ?";

async function isPraiseCardUntouchedPastFallback(db, customerId, checkinSentAt, replyAt, now) {
  const card = await db('notifications')
    .where({ recipient_type: 'admin', category: PRAISE_CARD_CATEGORY })
    .whereNull('done_at')
    .whereRaw(NOTIF_CUSTOMER_MATCH_SQL, [String(customerId)])
    .where('created_at', '>=', checkinSentAt)
    .orderBy('created_at', 'desc')
    .first('id', 'created_at')
    .catch(() => null);
  if (!card?.created_at) return false;
  const cardAt = new Date(card.created_at);
  if (replyAt.getTime() > cardAt.getTime() + 60000) return false;
  return now.getTime() - cardAt.getTime() >= PRAISE_CARD_FALLBACK_HOURS * 3600000;
}

async function isCheckinIssueResolved(db, customerId, replyAt) {
  const closedAlert = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereIn('category', ['inbound_sms', PRAISE_CARD_CATEGORY])
    .whereRaw(NOTIF_CUSTOMER_MATCH_SQL, [String(customerId)])
    .whereNotNull('done_at')
    .where('done_at', '>=', replyAt)
    .orderBy('done_at', 'desc')
    .first('id', 'done_by', 'resolution')
    .catch(() => null);
  if (closedAlert && closedAlert.done_by !== 'quiet_policy') return true;
  const interaction = await db('customer_interactions')
    .where({ customer_id: customerId, interaction_type: 'checkin_resolved' })
    .where('created_at', '>=', replyAt)
    .first('id')
    .catch(() => null);
  return Boolean(interaction);
}

/**
 * Deterministic send-time reply hold for any ask step following a results check-in.
 * Returns null to send normally, or { hold: true, retryAt, detail } to defer.
 */
async function evaluateCheckinReplyHold({ db, seq, plan, now = new Date() } = {}) {
  const stepIdx = Number(seq?.current_step || 0);
  if (!Array.isArray(plan) || stepIdx <= 0) return null;
  const priorSteps = plan.slice(0, stepIdx);
  if (!priorSteps.some((s) => OUTREACH.isCheckinTemplate(s?.templateKey))) return null;

  const checkinSentAt = await resolveCheckinSentAt(db, seq);
  const maxHoldAt = new Date(checkinSentAt.getTime() + REPLY_HOLD_MAX_DAYS * 86400000);
  if (now.getTime() >= maxHoldAt.getTime()) return null;

  let inbound;
  try {
    inbound = await db('sms_log')
      .where({ customer_id: seq.customer_id, direction: 'inbound' })
      .where('created_at', '>=', checkinSentAt)
      .modify(excludeUnresolvedSendReservations)
      .orderBy('created_at', 'desc')
      .first('id', 'created_at');
  } catch {
    return {
      hold: true,
      retryAt: new Date(Math.min(now.getTime() + 30 * 60000, maxHoldAt.getTime())),
      detail: { reason: 'inbound_lookup_unavailable', maxHoldAt: maxHoldAt.toISOString() },
    };
  }
  if (!inbound?.created_at) return null;

  const replyAt = new Date(inbound.created_at);
  if (await isPraiseCardUntouchedPastFallback(db, seq.customer_id, checkinSentAt, replyAt, now)) return null;
  if (await isCheckinIssueResolved(db, seq.customer_id, replyAt)) return null;

  const retryMs = Math.min(now.getTime() + REPLY_HOLD_STEP_HOURS * 3600000, maxHoldAt.getTime());
  return {
    hold: true,
    retryAt: new Date(retryMs),
    detail: {
      checkinSentAt: checkinSentAt.toISOString(),
      replyAt: replyAt.toISOString(),
      maxHoldAt: maxHoldAt.toISOString(),
      inboundSmsId: inbound.id || null,
    },
  };
}

module.exports = {
  CHECKIN_SEND_HOUR_ET,
  REPLY_HOLD_MAX_DAYS,
  PRAISE_CARD_FALLBACK_HOURS,
  PRAISE_CARD_CATEGORY,
  pickOnetimeCheckinTemplateKey,
  buildOnetimeCheckinPlan,
  buildRecurringPestV1CheckinPlan,
  hasCustomComposerOverride,
  computeCheckinStepSendAtET,
  isRecurringPestVisit1,
  applyResultsCheckinPlan,
  evaluateCheckinReplyHold,
};
