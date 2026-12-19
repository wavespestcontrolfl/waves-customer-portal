'use strict';

/**
 * 3-minute fast office rescue alerts (Phase 1a, owner 2026-12-18 "go all", $0/mo).
 *
 * Complements call-booking-miss-watchdog's 10-minute escalation by ringing a
 * lock-screen-safe (zero customer PII in headline/why) office rescue alert 3
 * minutes after a call ends for three high-value held classes:
 *   1. Commercial voice commitments (stays held from auto-book; 1-tap confirm on Dispatch).
 *   2. Held confirmed residential bookings (address/guard hold where time is locked).
 *   3. Third-party quote drafts (enforce decision blocked caller_not_authorized with an unsent draft).
 *
 * Runs inside the existing 3-minute scheduler tick (zero new cron, zero SMS, $0/mo).
 * Auto-closes via NotificationService openToCloser + doneColumns using the watchdog's
 * own booking-clearing evidence rules.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert } = require('./admin-alert-compose');
const NotificationService = require('./notification-service');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { etDateString, parseETDateTime, formatETTime } = require('../utils/datetime-et');
const { callEndedAt } = require('../utils/call-timeline');
const { runExclusive } = require('../utils/cron-lock');

const { isRealConversation } = require('./call-held-visits');
const { AGREED_ONE_TIME_JOB_ALERT_PREFIX } = require('./call-one-time-job');

const OFFICE_RESCUE_GRACE_MINUTES = 3;
const RESCUE_LOOKBACK_HOURS = 48;
const RESCUE_BOOKING_PREFIX = 'call-booking-rescue:';
const RESCUE_DRAFT_PREFIX = 'call-third-party-draft-rescue:';
const CLOSER_TAG = 'call-booking-rescue';
const MAX_RESCUES_PER_RUN = 6;
const OPEN_DRAFT_STATUSES = ['draft', 'sending', 'scheduled', 'send_failed', 'pending_send'];
const COMMERCIAL_PROP_TYPES = new Set(['commercial', 'hoa_common_area', 'hoa']);
const COMMERCIAL_FLAGS = new Set(['commercial_requires_quote', 'hoa_common_area_requires_approval']);

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// Mirrors call-booking-miss-watchdog's heldWaitStart (Twilio & bridge customer-leg
// end receipts always outrank duration/created_at estimates).
function rescueWaitStart(call, createdAt) {
  const { callEndFor } = require('./call-booking-link-text');
  const latest = (dates) => {
    const times = dates.map((d) => (d ? d.getTime() : NaN)).filter((t) => !Number.isNaN(t));
    return times.length ? new Date(Math.max(...times)) : null;
  };
  const receiptsOnly = { direction: call.direction, metadata: call.metadata };
  return latest([callEndedAt(receiptsOnly), callEndFor(receiptsOnly)])
    || latest([callEndFor(call), callEndedAt(call)])
    || createdAt;
}

function liveDecisionBlockedReasons(call, wd) {
  const decision = wd.liveDecision(call);
  if (!decision) return null;
  const listed = parseJson(decision.blocked_reasons);
  return Array.isArray(listed) ? listed : [];
}

function isCommercialHeld(call, extraction, wd = null) {
  const ex = extraction || {};
  const prop = ex.property || {};
  const propType = String(prop.property_type || '').trim().toLowerCase();
  if (COMMERCIAL_PROP_TYPES.has(propType) || prop.hoa_common_area_service === true) return true;
  const blocked = wd ? (liveDecisionBlockedReasons(call, wd) || []) : (parseJson(call && call.live_decision)?.blocked_reasons || []);
  const allFlags = [...(Array.isArray(ex.triage_flags) ? ex.triage_flags : []), ...(Array.isArray(blocked) ? blocked : [])];
  return allFlags.some((f) => COMMERCIAL_FLAGS.has(f));
}

// Third-party draft eligibility relies on the enforce decision's blocked_reasons
// (not ungrounded model flags alone) so pipeline authorization exceptions are honored.
function isThirdPartyDraftEligible(call, wd) {
  const blocked = liveDecisionBlockedReasons(call, wd);
  return Boolean(blocked && blocked.includes('caller_not_authorized'));
}

// Lock-screen-safe copy: ZERO customer names, phone numbers, or street addresses
// in action/why (only in authenticated detail + deep link).
function buildHeldRescueSpec(
  call,
  slot,
  { commercial, holdReason, spokenSlot, heldVisitStripEnabled = process.env.GATE_CALL_HELD_VISIT === 'true' },
) {
  const when = spokenSlot(slot.dateET, slot.minutes);
  const action = commercial ? 'confirm commercial call visit' : 'confirm held call booking';
  const why = commercial
    ? `Commercial visit discussed for ${when} needs staff confirmation.`
    : `Call promised ${when} but auto-booking held it for quick office confirmation.`;
  const nextStep = heldVisitStripEnabled
    ? 'Open Dispatch to confirm and book, or dismiss if not booking.'
    : 'Open Communications > Calls to review the call and book the visit on Dispatch if still needed.';
  const detail = `${commercial ? 'Commercial call commitment' : 'Held confirmed call'} for ${slot.service || 'visit'} on ${when} ET. `
    + (holdReason ? `Hold reason: ${holdReason}. ` : '')
    + nextStep;
  const link = heldVisitStripEnabled
    ? `/admin/dispatch?tab=schedule&date=${encodeURIComponent(slot.dateET)}`
    : `/admin/communications#tab=calls&call=${encodeURIComponent(call.id)}`;
  return {
    area: 'Schedule',
    action,
    why,
    severity: 'needs-you',
    link,
    subject: { type: 'call', id: call.id },
    doneWhen: 'visit_booked',
    who: 'person',
    detail,
  };
}

function buildThirdPartyDraftRescueSpec(call, estimate) {
  const label = estimate.estimate_slug || estimate.estimate_number || String(estimate.id).slice(0, 8);
  return {
    area: 'Estimates',
    action: 'review third-party quote draft',
    why: 'A non-owner caller triggered a draft estimate waiting for office review.',
    severity: 'needs-you',
    link: `/admin/estimates?editEstimateId=${encodeURIComponent(estimate.id)}`,
    subject: { type: 'estimate', id: estimate.id },
    doneWhen: 'estimate_sent_or_voided',
    who: 'person',
    detail: `Call ${String(call.id).slice(0, 8)} involved an unauthorized/third-party caller and left draft estimate ${label} unsent. Review account authorization before sending or voiding.`,
  };
}

async function closeNotificationRow(db, id, resolution) {
  const openQuery = NotificationService._private.openToCloser(
    db('notifications').where({ recipient_type: 'admin', id }),
    CLOSER_TAG,
  );
  const cols = NotificationService._private.doneColumns({
    by: CLOSER_TAG,
    resolution,
    keepExisting: true,
    conn: db,
  });
  return openQuery.update(cols);
}

function slotFromNotificationRow(row, callRow, wd) {
  const extraction = parseJson(callRow && callRow.ai_extraction_enriched);
  const parsed = extraction ? wd.extractConfirmedSlot(extraction) : null;
  if (parsed) return parsed;
  if (!row.confirmed_date_et) return null;
  const minutes = row.confirmed_minutes != null && row.confirmed_minutes !== '' ? Number(row.confirmed_minutes) : null;
  return { dateET: row.confirmed_date_et, minutes: Number.isFinite(minutes) ? minutes : null, name: null, service: null };
}

function sameMismatchKey(a, b) {
  if (!a || !b) return false;
  return String(a.visit_id || '') === String(b.visit_id || '')
    && String(a.date || '') === String(b.date || '')
    && String(a.time ?? '') === String(b.time ?? '');
}

async function loadOpenWatchdogBells(db, callIds) {
  const rows = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereIn(db.raw("metadata->>'call_log_id'"), callIds.map(String))
    .where((qb) => qb
      .whereRaw("metadata->>'dedupeKey' LIKE 'call-booking-miss:%'")
      .orWhereRaw("metadata->>'dedupeKey' LIKE 'call-booking-miss-date:%'")
      .orWhereRaw("metadata->>'dedupeKey' LIKE ?", [`${AGREED_ONE_TIME_JOB_ALERT_PREFIX}%`]))
    .select(
      db.raw("metadata->>'call_log_id' AS call_log_id"),
      db.raw("metadata->>'dedupeKey' AS dedupe_key"),
      db.raw("metadata->'mismatch'->>'visit_id' AS mismatch_visit_id"),
      db.raw("metadata->'mismatch'->>'date' AS mismatch_date"),
      db.raw("metadata->'mismatch'->>'time' AS mismatch_time"),
    );
  const byCall = new Map();
  for (const r of (rows || [])) {
    const k = String(r.call_log_id);
    if (!byCall.has(k)) byCall.set(k, []);
    byCall.get(k).push(r);
  }
  return byCall;
}

async function loadTriageByCall(db, callIds) {
  const rows = await db('triage_items')
    .whereIn('call_log_id', callIds)
    .select('id', 'call_log_id', 'reason_code', 'created_at', 'status', 'resolution_source', 'resolution_rule');
  const byCall = new Map();
  for (const r of (rows || [])) {
    const k = String(r.call_log_id);
    if (!byCall.has(k)) byCall.set(k, []);
    byCall.get(k).push(r);
  }
  return byCall;
}

async function loadBookingCloseEvidence(db, bookingRows, wd) {
  const callIds = [...new Set(bookingRows.map((r) => r.call_log_id).filter(Boolean))];
  if (!callIds.length) {
    return { callMap: new Map(), bookedRows: [], namesakes: new Map(), openBellsByCall: new Map(), triageByCall: new Map() };
  }
  const calls = await db('call_log').whereIn('id', callIds).select(
    'id', 'twilio_call_sid', 'recording_sid', 'customer_id', 'direction', 'created_at',
    'from_phone', 'to_phone', 'ai_extraction_enriched', 'metadata',
  );
  const callMap = new Map(calls.map((c) => [String(c.id), c]));
  const items = [];
  for (const row of bookingRows) {
    const call = callMap.get(String(row.call_log_id));
    if (!call) continue;
    const slot = slotFromNotificationRow(row, call, wd);
    if (slot) items.push({ call, slot });
  }
  const { namesakes } = items.length ? await wd.loadNamesakeAccounts(items) : { namesakes: new Map() };
  const bookedRows = items.length ? await wd.loadBookingRows(items, namesakes) : [];
  const [openBellsByCall, triageByCall] = await Promise.all([
    loadOpenWatchdogBells(db, callIds),
    loadTriageByCall(db, callIds),
  ]);
  return { callMap, bookedRows, namesakes: namesakes || new Map(), openBellsByCall, triageByCall };
}

function matchingDateCheckOpen(openBells, mismatch) {
  return Boolean(mismatch && (openBells || []).some((b) => sameMismatchKey(
    { visit_id: b.mismatch_visit_id, date: b.mismatch_date, time: b.mismatch_time },
    mismatch,
  )));
}

function escalationSupersedesRescue(openBells) {
  return (openBells || []).some((b) => {
    const key = String(b.dedupe_key || '');
    return (key.startsWith('call-booking-miss:') && !b.mismatch_visit_id)
      || key.startsWith(AGREED_ONE_TIME_JOB_ALERT_PREFIX);
  });
}

function verdictResolution(cls, openBells) {
  if (cls.verdict === 'still_missed') {
    return escalationSupersedesRescue(openBells) ? 'Replaced by the 10-minute booking-miss alert' : null;
  }
  const text = cls.closes?.[0]?.resolution;
  if (cls.verdict === 'booked_other_day') {
    return matchingDateCheckOpen(openBells, cls.mismatch) ? (text || 'Replaced by a date check') : null;
  }
  return text || 'Appointment booked or closed';
}

function resolveBookingRow(row, evidence, now, wd) {
  const callId = String(row.call_log_id);
  const call = evidence.callMap.get(callId);
  if (call && parseJson(call.metadata)?.held_visit_dismissed) return 'Dismissed on Dispatch: not booking';
  const triage = evidence.triageByCall.get(callId);
  if (triage && wd.officeClosedCall(triage)) return 'Call triage cards resolved by staff';
  const slot = call ? slotFromNotificationRow(row, call, wd) : null;
  if (slot) {
    const cls = wd.classifyOpenBookingMiss(call, slot, evidence.bookedRows, [{ id: row.id, created_at: row.created_at || now }], {
      now,
      namesakes: evidence.namesakes,
    });
    const res = verdictResolution(cls, evidence.openBellsByCall.get(callId));
    if (res) return res;
  }
  return row.confirmed_date_et && row.confirmed_date_et < etDateString(now) ? 'Agreed day has passed' : null;
}

async function closeDraftRescueRows(db, draftRows) {
  let closed = 0;
  for (const row of draftRows) {
    const est = row.estimate_id ? await db('estimates').where({ id: row.estimate_id }).first('status', 'archived_at') : null;
    const status = String((est && est.status) || '').toLowerCase();
    if (est && !est.archived_at && OPEN_DRAFT_STATUSES.includes(status)) continue;
    if (Number(await closeNotificationRow(db, row.id, 'Draft estimate was sent, retired, or closed')) > 0) closed += 1;
  }
  return closed;
}

async function closeResolvedCallBookingRescues({ db = defaultDb, now = new Date(), wd = null } = {}) {
  const watchdog = wd || require('./call-booking-miss-watchdog');
  const openRows = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .where((qb) => qb
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${RESCUE_BOOKING_PREFIX}%`])
      .orWhereRaw("metadata->>'dedupeKey' LIKE ?", [`${RESCUE_DRAFT_PREFIX}%`]))
    .select(
      'id',
      'created_at',
      db.raw("metadata->>'dedupeKey' AS dedupe_key"),
      db.raw("metadata->>'call_log_id' AS call_log_id"),
      db.raw("metadata->>'estimate_id' AS estimate_id"),
      db.raw("metadata->>'confirmed_date_et' AS confirmed_date_et"),
      db.raw("metadata->>'confirmed_minutes' AS confirmed_minutes"),
    );
  if (!openRows.length) return 0;

  const isDraft = (r) => String(r.dedupe_key || '').startsWith(RESCUE_DRAFT_PREFIX);
  const draftRows = openRows.filter(isDraft);
  const bookingRows = openRows.filter((r) => !isDraft(r));
  let closed = await closeDraftRescueRows(db, draftRows);
  if (!bookingRows.length) return closed;
  const bookingEvidence = await loadBookingCloseEvidence(db, bookingRows, watchdog);
  for (const row of bookingRows) {
    const resolution = resolveBookingRow(row, bookingEvidence, now, watchdog);
    if (resolution && Number(await closeNotificationRow(db, row.id, resolution)) > 0) closed += 1;
  }
  return closed;
}

async function raiseRescueAlert({ spec, dedupeKey, metadata, raiseAlert = raiseAdminAlert }) {
  const { detail, ...alertSpec } = spec;
  const created = await raiseAlert('alert', alertSpec, {
    detail,
    bell: true,
    dedupeKey,
    metadata,
  });
  if (!created || (created.id == null && !created.suppressed)) {
    throw new Error(`[call-booking-rescue] notification insert failed for ${dedupeKey}`);
  }
  return created.deduped || created.suppressed ? 0 : 1;
}

function selectDueHeldRescueCandidates(calls, now, deps) {
  const cutoff = new Date(now.getTime() - OFFICE_RESCUE_GRACE_MINUTES * 60 * 1000);
  const todayET = etDateString(now);
  const due = [];
  for (const call of calls) {
    if (parseJson(call && call.metadata)?.voice_relay_sandbox === true) continue;
    if (call.processing_status && call.processing_status !== 'processed') continue;
    const holdReason = deps.callHoldReason(call);
    if (!holdReason) continue;
    const extraction = parseJson(call.ai_extraction_enriched);
    if (!extraction || !isRealConversation(call, extraction)) continue;
    const commercial = isCommercialHeld(call, extraction, deps.wd);
    const createdAt = call.created_at ? new Date(call.created_at) : null;
    if (!createdAt || deps.heldWaitStart(call, createdAt) > cutoff) continue;
    const slot = deps.extractConfirmedSlot(extraction);
    if (!slot || slot.dateET < todayET) continue;
    due.push({ call, slot, holdReason, commercial });
  }
  return due;
}

async function loadHeldRescueEvidence(due, bookedRows, namesakes, deps) {
  let effectiveNamesakes = namesakes;
  if (!effectiveNamesakes && typeof deps.loadNamesakeAccounts === 'function') {
    ({ namesakes: effectiveNamesakes } = await deps.loadNamesakeAccounts(due));
  }
  const safeNamesakes = effectiveNamesakes || new Map();
  let effectiveBookedRows = bookedRows;
  if (!effectiveBookedRows && typeof deps.loadBookingRows === 'function') {
    effectiveBookedRows = await deps.loadBookingRows(due, safeNamesakes);
  }
  return { bookedRows: effectiveBookedRows || [], namesakes: safeNamesakes };
}

async function shouldSkipHeldRescue(call, slot, bookedRows, namesakes, dedupeKey, now, deps) {
  const safeNamesakes = namesakes || new Map();
  if (deps.wd && typeof deps.wd.classifyOpenBookingMiss === 'function') {
    const cls = deps.wd.classifyOpenBookingMiss(call, slot, bookedRows, [], { now, namesakes: safeNamesakes });
    if (cls.verdict !== 'still_missed') return true;
  } else if (deps.clearingRow(call, slot, bookedRows, safeNamesakes.get(call.id))) {
    return true;
  }
  if (typeof deps.isCallHumanClosed === 'function' && await deps.isCallHumanClosed(call.id)) return true;
  if (await deps.alreadyAlerted(dedupeKey)) return true;
  if (await deps.alreadyAlerted(`call-booking-miss:${call.id}`)) return true;
  return Boolean(await deps.alreadyAlerted(`${AGREED_ONE_TIME_JOB_ALERT_PREFIX}${call.id}`));
}

async function runHeldBookingRescuePass({ calls, bookedRows = null, namesakes = null, now, budget, deps }) {
  const due = selectDueHeldRescueCandidates(calls, now, deps);
  if (!due.length) return 0;
  const loaded = await loadHeldRescueEvidence(due, bookedRows, namesakes, deps);
  let alerted = 0;
  for (const { call, slot, holdReason, commercial } of due) {
    if (alerted >= budget) break;
    const dedupeKey = `${RESCUE_BOOKING_PREFIX}${call.id}`;
    if (await shouldSkipHeldRescue(call, slot, loaded.bookedRows, loaded.namesakes, dedupeKey, now, deps)) continue;
    const spec = buildHeldRescueSpec(call, slot, { commercial, holdReason, spokenSlot: deps.spokenSlot });
    alerted += await raiseRescueAlert({
      spec,
      dedupeKey,
      metadata: {
        call_log_id: call.id,
        customer_id: call.customer_id || null,
        confirmed_date_et: slot.dateET,
        confirmed_minutes: slot.minutes != null ? slot.minutes : null,
        rescue_tier: 'office_3m',
        commercial,
      },
      raiseAlert: deps.raiseAdminAlert,
    });
  }
  return alerted;
}

const DRAFT_LIVE_DECISION_SELECT = `(SELECT row_to_json(d) FROM (
    SELECT rd.final_action_taken, rd.blocked_reasons, rd.created_at FROM route_decisions rd
    WHERE rd.call_log_id = c.id AND rd.mode = 'enforce' AND rd.recording_sid = COALESCE(c.recording_sid, '')
    ORDER BY rd.created_at DESC LIMIT 1
  ) d) AS live_decision`;

async function queryUnalertedThirdPartyDrafts(db, windowStart, cutoff) {
  return db('estimates as e')
    .join('call_log as c', db.raw("c.id::text = e.estimate_data->'estimatorEngine'->>'callLogId'"))
    .modify((q) => whereNotSandboxCall(q, 'c.source'))
    .where('e.status', 'draft')
    .whereNull('e.archived_at')
    .where('c.created_at', '>=', windowStart)
    .where('c.created_at', '<=', cutoff)
    .where('c.v2_extraction_status', 'valid')
    .whereRaw("NOT EXISTS (SELECT 1 FROM notifications n WHERE n.recipient_type = 'admin' AND n.metadata->>'dedupeKey' = (? || c.id::text || ':' || e.id::text))", [RESCUE_DRAFT_PREFIX])
    .whereRaw("EXISTS (SELECT 1 FROM route_decisions rd WHERE rd.call_log_id = c.id AND rd.mode = 'enforce' AND rd.recording_sid = COALESCE(c.recording_sid, '') AND rd.blocked_reasons::text LIKE '%caller_not_authorized%')")
    .orderBy('c.created_at', 'asc')
    .select(
      'c.id', 'c.customer_id', 'c.direction', 'c.created_at', 'c.duration_seconds',
      'c.recording_duration_seconds', 'c.bridged_at', 'c.metadata',
      'c.processing_status', 'c.processing_started_at', 'c.recording_sid',
      db.raw(DRAFT_LIVE_DECISION_SELECT),
      'e.id as estimate_id', 'e.estimate_slug',
    );
}

async function runThirdPartyDraftRescuePass({ db = defaultDb, now = new Date(), budget = MAX_RESCUES_PER_RUN, deps }) {
  if (budget <= 0) return 0;
  const windowStart = new Date(now.getTime() - RESCUE_LOOKBACK_HOURS * 3600 * 1000);
  const cutoff = new Date(now.getTime() - OFFICE_RESCUE_GRACE_MINUTES * 60 * 1000);
  const rows = await queryUnalertedThirdPartyDrafts(db, windowStart, cutoff);
  let alerted = 0;
  for (const row of rows) {
    if (alerted >= budget) break;
    if (!isThirdPartyDraftEligible(row, deps.wd)) continue;
    const endAt = deps.heldWaitStart(row, new Date(row.created_at));
    if (endAt > cutoff) continue;
    const dedupeKey = `${RESCUE_DRAFT_PREFIX}${row.id}:${row.estimate_id}`;
    if (await deps.alreadyAlerted(dedupeKey)) continue;
    const spec = buildThirdPartyDraftRescueSpec(row, { id: row.estimate_id, estimate_slug: row.estimate_slug });
    alerted += await raiseRescueAlert({
      spec,
      dedupeKey,
      metadata: {
        call_log_id: row.id,
        customer_id: row.customer_id || null,
        estimate_id: row.estimate_id,
        estimateId: row.estimate_id,
        rescue_tier: 'office_3m',
      },
      raiseAlert: deps.raiseAdminAlert,
    });
  }
  return alerted;
}

async function runCallBookingRescuePass({
  db = defaultDb,
  calls = [],
  now = new Date(),
  remainingBudget = MAX_RESCUES_PER_RUN,
  deps,
}) {
  const closed = await closeResolvedCallBookingRescues({ db, now, wd: deps.wd });
  const budget = Math.min(MAX_RESCUES_PER_RUN, Math.max(0, remainingBudget));
  if (budget === 0) return { closed, alerted: 0 };
  const heldAlerted = await runHeldBookingRescuePass({ calls, now, budget, deps });
  const draftAlerted = await runThirdPartyDraftRescuePass({ db, now, budget: budget - heldAlerted, deps });
  const alerted = heldAlerted + draftAlerted;
  if (alerted > 0 || closed > 0) {
    logger.info(`[call-booking-rescue] closed=${closed} alerted=${alerted} (held=${heldAlerted}, draft=${draftAlerted})`);
  }
  return { closed, alerted };
}

function defaultSpokenSlot(dateET, minutes) {
  const pad = (n) => String(n).padStart(2, '0');
  const m = minutes == null ? 12 * 60 : minutes;
  const at = parseETDateTime(`${dateET}T${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
  const day = at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' }).replace(',', '');
  return minutes == null ? day : `${day} at ${formatETTime(at)}`;
}

async function runCallBookingRescueWatchdog({ db = defaultDb, now = new Date() } = {}) {
  return runExclusive('call-booking-rescue-watchdog', async () => {
    try {
      const wd = require('./call-booking-miss-watchdog');
      const windowStart = new Date(now.getTime() - RESCUE_LOOKBACK_HOURS * 3600 * 1000);
      const scanned = await db('call_log')
        .modify((q) => whereNotSandboxCall(q))
        .where('created_at', '>=', windowStart)
        .where({ v2_extraction_status: 'valid', processing_status: 'processed' })
        .whereNotNull('ai_extraction_enriched')
        .select(
          'id', 'twilio_call_sid', 'recording_sid', 'customer_id', 'direction', 'answered_by', 'created_at',
          'from_phone', 'to_phone', 'ai_extraction_enriched', 'processing_status',
          'processing_started_at', db.raw(wd.LIVE_DECISION_SELECT), 'metadata',
          'duration_seconds', 'recording_duration_seconds', 'bridged_at',
          db.raw("metadata->'held_visit_dismissed'->>'at' AS held_visit_dismissed_at"),
        );
      const calls = (scanned || []).filter((c) => !c.held_visit_dismissed_at);
      const alreadyAlerted = async (dedupeKey) => Boolean(
        await db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey]).first('id'),
      );
      const clearingRow = (call, slot, bookedRows, sameName) => (bookedRows || []).some((row) => (
        wd.rowCarriesCall(row, call)
        || (Boolean(call.customer_id) && row.customer_id === call.customer_id && wd.rowClearsSlot(row, call, slot))
        || (Boolean(sameName) && sameName.has(row.customer_id) && wd.namesakeRowClearsSlot(row, call, slot))
      ));
      return await runCallBookingRescuePass({
        db,
        calls,
        now,
        deps: {
          wd,
          callHoldReason: (call) => wd.decisionHoldReason(wd.liveDecision(call)),
          heldWaitStart: rescueWaitStart,
          extractConfirmedSlot: wd.extractConfirmedSlot,
          clearingRow,
          loadNamesakeAccounts: wd.loadNamesakeAccounts,
          loadBookingRows: wd.loadBookingRows,
          alreadyAlerted,
          spokenSlot: defaultSpokenSlot,
          raiseAdminAlert,
          isCallHumanClosed: async (callId) => wd.officeClosedCall(
            await db('triage_items').where({ call_log_id: callId }).select('id', 'reason_code', 'created_at', 'status', 'resolution_source', 'resolution_rule'),
          ),
        },
      });
    } catch (err) {
      // Never leak bound customer names from Knex errors into job-health or logs.
      const safeErr = new Error(`call-booking-rescue failed (${err?.code || err?.name || 'error'})`);
      safeErr.code = err?.code || 'RESCUE_ERROR';
      throw safeErr;
    }
  });
}

module.exports = {
  OFFICE_RESCUE_GRACE_MINUTES,
  RESCUE_BOOKING_PREFIX,
  RESCUE_DRAFT_PREFIX,
  rescueWaitStart,
  isCommercialHeld,
  isThirdPartyDraftEligible,
  buildHeldRescueSpec,
  buildThirdPartyDraftRescueSpec,
  queryUnalertedThirdPartyDrafts,
  closeResolvedCallBookingRescues,
  runHeldBookingRescuePass,
  runThirdPartyDraftRescuePass,
  runCallBookingRescuePass,
  runCallBookingRescueWatchdog,
};
