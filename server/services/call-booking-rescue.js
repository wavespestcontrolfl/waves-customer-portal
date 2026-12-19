'use strict';

/**
 * 3-minute fast office rescue alerts (Phase 1, owner 2026-12-18 "go all", $0/mo).
 *
 * Complements call-booking-miss-watchdog's 10-minute escalation (HELD_GRACE_MINUTES)
 * by ringing a lock-screen-safe (zero customer PII in headline/why) office rescue
 * alert 3 minutes after a call ends for three high-value held classes:
 *   1. Commercial voice commitments (stays held from auto-book per owner ruling; 1-tap confirm on Dispatch).
 *   2. Held confirmed residential bookings (address/guard hold where time is locked).
 *   3. Third-party quote drafts (caller_not_authorized with an unsent draft estimate).
 *
 * Runs inside the existing booking-miss cron pass (zero new cron, zero SMS, $0/mo).
 * Auto-closes every open rescue alert once booked, sent/voided, dismissed, or past.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { etDateString, parseETDateTime, formatETTime } = require('../utils/datetime-et');
const { callEndedAt } = require('../utils/call-timeline');
const { runExclusive } = require('../utils/cron-lock');

const OFFICE_RESCUE_GRACE_MINUTES = 3;
const RESCUE_LOOKBACK_HOURS = 48;
const RESCUE_BOOKING_PREFIX = 'call-booking-rescue:';
const RESCUE_DRAFT_PREFIX = 'call-third-party-draft-rescue:';
const MAX_RESCUES_PER_RUN = 6;
const OPEN_DRAFT_STATUSES = ['draft'];
const LIVE_VISIT_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site', 'completed'];

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

const COMMERCIAL_PROP_TYPES = new Set(['commercial', 'hoa_common_area', 'hoa']);
const COMMERCIAL_FLAGS = new Set(['commercial_requires_quote', 'hoa_common_area_requires_approval']);

function isCommercialHeld(call, extraction) {
  const ex = extraction || {};
  const prop = ex.property || {};
  const propType = String(prop.property_type || '').trim().toLowerCase();
  if (COMMERCIAL_PROP_TYPES.has(propType) || prop.hoa_common_area_service === true) return true;
  const ld = parseJson(call && call.live_decision) || {};
  const allFlags = [
    ...(Array.isArray(ex.triage_flags) ? ex.triage_flags : []),
    ...(Array.isArray(ld.blocked_reasons) ? ld.blocked_reasons : []),
  ];
  return allFlags.some((f) => COMMERCIAL_FLAGS.has(f));
}

function isThirdPartyDraftEligible(call, extraction) {
  const flags = Array.isArray(extraction?.triage_flags) ? extraction.triage_flags : [];
  if (flags.includes('caller_not_authorized')) return true;
  const ld = parseJson(call?.live_decision);
  const blocked = Array.isArray(ld?.blocked_reasons) ? ld.blocked_reasons : [];
  return blocked.includes('caller_not_authorized');
}

// Lock-screen-safe copy: ZERO customer names, phone numbers, or street addresses
// in action/why (only in authenticated detail + deep link).
function buildHeldRescueSpec(call, slot, { commercial, holdReason, spokenSlot }) {
  const when = spokenSlot(slot.dateET, slot.minutes);
  const action = commercial
    ? 'confirm commercial call visit'
    : 'confirm held call booking';
  const why = commercial
    ? `Commercial visit discussed for ${when} needs staff confirmation.`
    : `Call promised ${when} but auto-booking held it for quick office confirmation.`;
  const detail = `${commercial ? 'Commercial call commitment' : 'Held confirmed call'} for ${slot.service || 'visit'} on ${when} ET. `
    + (holdReason ? `Hold reason: ${holdReason}. ` : '')
    + 'Open Dispatch to confirm and book, or dismiss if not booking.';
  return {
    area: 'Schedule',
    action,
    why,
    severity: 'needs-you',
    link: `/admin/dispatch?tab=schedule&date=${encodeURIComponent(slot.dateET)}`,
    subject: { type: 'call', id: call.id },
    doneWhen: 'visit_booked',
    who: 'person',
    detail,
  };
}

function buildThirdPartyDraftRescueSpec(call, estimate) {
  return {
    area: 'Estimates',
    action: 'review third-party quote draft',
    why: 'A non-owner caller triggered a draft estimate waiting for office review.',
    severity: 'needs-you',
    link: `/admin/estimates?editEstimateId=${encodeURIComponent(estimate.id)}`,
    subject: { type: 'estimate', id: estimate.id },
    doneWhen: 'estimate_sent_or_voided',
    who: 'person',
    detail: `Call ${String(call.id).slice(0, 8)} involved an unauthorized/third-party caller and left draft estimate ${estimate.estimate_number || String(estimate.id).slice(0, 8)} unsent. Review account authorization before sending or voiding.`,
  };
}

async function resolutionForBookingRescue(db, row, todayET) {
  const callRow = row.call_log_id
    ? await db('call_log').where({ id: row.call_log_id }).first('id', 'metadata')
    : null;
  const meta = parseJson(callRow && callRow.metadata);
  if (meta && meta.held_visit_dismissed) return 'Dismissed on Dispatch: not booking';
  if (row.call_log_id) {
    const linkedVisit = await db('scheduled_services')
      .whereIn('status', LIVE_VISIT_STATUSES)
      .where((qb) => {
        qb.where('source_call_log_id', row.call_log_id);
        if (row.customer_id && row.confirmed_date_et) {
          qb.orWhere((sub) => {
            sub.where({ customer_id: row.customer_id, scheduled_date: row.confirmed_date_et });
            if (row.call_created_at) sub.where('created_at', '>=', row.call_created_at);
          });
        }
      })
      .first('id');
    if (linkedVisit) return 'Appointment booked on schedule';
  }
  if (row.confirmed_date_et && row.confirmed_date_et < todayET) return 'Agreed day has passed';
  return null;
}

async function resolutionForRescueRow(db, row, todayET) {
  if (String(row.dedupe_key || '').startsWith(RESCUE_DRAFT_PREFIX)) {
    const est = row.estimate_id ? await db('estimates').where({ id: row.estimate_id }).first('status') : null;
    const status = String((est && est.status) || '').toLowerCase();
    return !est || !OPEN_DRAFT_STATUSES.includes(status) ? 'Draft estimate was sent, accepted, or closed' : null;
  }
  return resolutionForBookingRescue(db, row, todayET);
}

async function closeResolvedCallBookingRescues({ db = defaultDb, now = new Date() } = {}) {
  const openRows = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .where((qb) => qb
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${RESCUE_BOOKING_PREFIX}%`])
      .orWhereRaw("metadata->>'dedupeKey' LIKE ?", [`${RESCUE_DRAFT_PREFIX}%`]))
    .select(
      'id',
      db.raw("metadata->>'dedupeKey' AS dedupe_key"),
      db.raw("metadata->>'call_log_id' AS call_log_id"),
      db.raw("metadata->>'customer_id' AS customer_id"),
      db.raw("metadata->>'estimate_id' AS estimate_id"),
      db.raw("metadata->>'confirmed_date_et' AS confirmed_date_et"),
      db.raw("metadata->>'call_created_at' AS call_created_at"),
    );
  if (!openRows.length) return 0;

  let closed = 0;
  const todayET = etDateString(now);
  for (const row of openRows) {
    const resolution = await resolutionForRescueRow(db, row, todayET);
    if (!resolution) continue;
    await db('notifications').where({ id: row.id }).whereNull('done_at').update({
      done_at: now,
      resolution,
      updated_at: now,
    });
    closed += 1;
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
  const due = [];
  for (const call of calls) {
    if (parseJson(call?.metadata)?.voice_relay_sandbox === true) continue;
    const holdReason = deps.callHoldReason(call);
    const extraction = parseJson(call.ai_extraction_enriched);
    const commercial = isCommercialHeld(call, extraction);
    if (!holdReason && !commercial) continue;
    const createdAt = call.created_at ? new Date(call.created_at) : null;
    if (!createdAt || deps.heldWaitStart(call, createdAt) > cutoff) continue;
    const slot = deps.extractConfirmedSlot(extraction);
    if (!slot) continue;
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

async function shouldSkipHeldRescue(call, slot, bookedRows, sameName, dedupeKey, deps) {
  if (deps.clearingRow(call, slot, bookedRows, sameName)) return true;
  if (typeof deps.isCallHumanClosed === 'function' && await deps.isCallHumanClosed(call.id)) return true;
  if (await deps.alreadyAlerted(dedupeKey)) return true;
  return Boolean(await deps.alreadyAlerted(`call-booking-miss:${call.id}`));
}

async function runHeldBookingRescuePass({ calls, bookedRows = null, namesakes = null, now, budget, deps }) {
  const due = selectDueHeldRescueCandidates(calls, now, deps);
  if (!due.length) return 0;
  const loaded = await loadHeldRescueEvidence(due, bookedRows, namesakes, deps);
  let alerted = 0;
  for (const { call, slot, holdReason, commercial } of due) {
    if (alerted >= budget) break;
    const dedupeKey = `${RESCUE_BOOKING_PREFIX}${call.id}`;
    if (await shouldSkipHeldRescue(call, slot, loaded.bookedRows, loaded.namesakes.get(call.id), dedupeKey, deps)) continue;
    const spec = buildHeldRescueSpec(call, slot, { commercial, holdReason, spokenSlot: deps.spokenSlot });
    alerted += await raiseRescueAlert({
      spec,
      dedupeKey,
      metadata: {
        call_log_id: call.id,
        customer_id: call.customer_id || null,
        confirmed_date_et: slot.dateET,
        call_created_at: call.created_at || null,
        rescue_tier: 'office_3m',
        commercial,
      },
      raiseAlert: deps.raiseAdminAlert,
    });
  }
  return alerted;
}

async function runThirdPartyDraftRescuePass({ db = defaultDb, now = new Date(), budget = MAX_RESCUES_PER_RUN, deps }) {
  if (budget <= 0) return 0;
  const windowStart = new Date(now.getTime() - RESCUE_LOOKBACK_HOURS * 3600 * 1000);
  const cutoff = new Date(now.getTime() - OFFICE_RESCUE_GRACE_MINUTES * 60 * 1000);
  const rows = await db('call_log as c')
    .join('estimates as e', 'e.customer_id', 'c.customer_id')
    .modify((q) => whereNotSandboxCall(q, 'c'))
    .where('c.created_at', '>=', windowStart)
    .where('c.created_at', '<=', cutoff)
    .where('c.v2_extraction_status', 'valid')
    .whereNotNull('c.customer_id')
    .where('e.status', 'draft')
    .where('e.created_at', '>=', db.raw("c.created_at - INTERVAL '15 minutes'"))
    .where('e.created_at', '<=', db.raw("c.created_at + INTERVAL '60 minutes'"))
    .orderBy('c.created_at', 'desc')
    .limit(20)
    .select(
      'c.id', 'c.customer_id', 'c.created_at', 'c.duration_seconds', 'c.recording_duration_seconds',
      'c.bridged_at', 'c.ai_extraction_enriched',
      'e.id as estimate_id', 'e.estimate_number',
    );
  let alerted = 0;
  for (const row of rows) {
    if (alerted >= budget) break;
    const extraction = parseJson(row.ai_extraction_enriched);
    if (!isThirdPartyDraftEligible(row, extraction)) continue;
    const endAt = deps.heldWaitStart(row, new Date(row.created_at));
    if (endAt > cutoff) continue;
    const dedupeKey = `${RESCUE_DRAFT_PREFIX}${row.id}:${row.estimate_id}`;
    if (await deps.alreadyAlerted(dedupeKey)) continue;
    const spec = buildThirdPartyDraftRescueSpec(row, { id: row.estimate_id, estimate_number: row.estimate_number });
    alerted += await raiseRescueAlert({
      spec,
      dedupeKey,
      metadata: {
        call_log_id: row.id,
        customer_id: row.customer_id,
        estimate_id: row.estimate_id,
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
  const closed = await closeResolvedCallBookingRescues({ db, now });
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
    const wd = require('./call-booking-miss-watchdog');
    const windowStart = new Date(now.getTime() - RESCUE_LOOKBACK_HOURS * 3600 * 1000);
    const scanned = await db('call_log')
      .modify((q) => whereNotSandboxCall(q))
      .where('created_at', '>=', windowStart)
      .where({ v2_extraction_status: 'valid' })
      .whereRaw("processing_status IS NOT NULL AND processing_status <> 'processing'")
      .whereNotNull('ai_extraction_enriched')
      .select(
        'id', 'twilio_call_sid', 'recording_sid', 'customer_id', 'direction', 'created_at',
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
    return runCallBookingRescuePass({
      db,
      calls,
      now,
      deps: {
        callHoldReason: (call) => wd.decisionHoldReason(wd.liveDecision(call)),
        heldWaitStart: (call, fallback) => callEndedAt(call) || fallback,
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
  });
}

module.exports = {
  OFFICE_RESCUE_GRACE_MINUTES,
  RESCUE_BOOKING_PREFIX,
  RESCUE_DRAFT_PREFIX,
  isCommercialHeld,
  isThirdPartyDraftEligible,
  buildHeldRescueSpec,
  buildThirdPartyDraftRescueSpec,
  closeResolvedCallBookingRescues,
  runHeldBookingRescuePass,
  runThirdPartyDraftRescuePass,
  runCallBookingRescuePass,
  runCallBookingRescueWatchdog,
};
