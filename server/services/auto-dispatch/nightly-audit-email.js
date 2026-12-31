'use strict';

/**
 * Nightly Auto-Dispatch Audit Email & Non-Silent Failure Alert (owner 2026-12-04).
 *
 * Chains right after the 4:40 AM ET day-replan finishes (with a 5:15 AM ET
 * catch-up tick after the 5:00 AM auto-dispatch catch-up). Reads today's
 * auto-dispatch run, moves, errors, overnight route re-plan status/moves,
 * 30-day schedule overlaps, split same-customer visits, and proofreader holds,
 * then emails one plain-English summary directly to the owner (contact@) and
 * raises an in-app admin notification whenever high-severity issues exist.
 *
 * Idempotent per ET calendar day via ops_email_send_state ('auto-dispatch-audit-email').
 * Kill switch: AUTO_DISPATCH_AUDIT_EMAIL_DISABLED=1. $0 extra API spend.
 */
const db = require('../../models/db');
const logger = require('../logger');
const sendgrid = require('../sendgrid-mail');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { etDateString, addETDays, parseETDateTime, formatETTime } = require('../../utils/datetime-et');
const { toDateStr, shiftDateStr } = require('./dates');
const { loadLightDayLines, lightDaysTextSection, lightDaysHtmlSection } = require('./light-days-ahead');
const { heldSqlGuard } = require('../visit-hold');
const { stampedDivergesSql } = require('../stamped-address');
const {
  sharedArrivalWindowsLive, isHardConflictRow, canShareHour, sharedPairWithinDistance, MAX_STOPS_PER_SHARED_HOUR,
} = require('../scheduling/shared-arrival-windows');
const {
  findScheduledOverlaps, verifyDbSharedOverlapCandidates,
  exceedsSharedDuration, toSharedOverlapStop, dedupeOverlaps,
} = require('./nightly-audit-overlaps');
const { dayReplanMode, dayReplanJoinSameHomeLive } = require('../../config/feature-gates');
const {
  formatPackGainTag,
  extractUnplannablePlans,
  extractHighWasteDays,
  buildUnplannableDayIssues,
  buildDoubleMoveIssues: buildDoubleMoveIssuesHelper,
  buildUnsureHoldIssues: buildUnsureHoldIssuesHelper,
  loadYesterdayGpsSummary,
  formatGpsRealityLine,
  formatHighWasteLines,
  computeProjectedLateDays,
  formatProjectedLateLine,
  buildUnnumberedStopIssues,
  extractRefusedPlans,
  buildRefusedPlanIssues,
  formatRefusedPlanTag,
  splitRepackMoves,
} = require('./nightly-audit-phase1');
const { summarizeJoins, formatJoinLine, splitJoinNote, buildJoinFailureIssues } = require('./same-home-audit');
const { loadSharedHours, loadSplitDays, buildSharedHourIssues, pairsTextSection, pairsHtmlSection } = require('./schedule-pairs-audit');
const { loadSkipReasons, formatSkipLine, logSkipReasons } = require('./skip-reasons-audit');
const { loadStayReasons, formatStayLine, logStayReasons, runPlannerPreview, formatPlannerLine } = require('./stay-reasons-audit');
const { loadMovePayoff, formatPayoffLine, logMovePayoff } = require('./move-payoff-audit');
const { pickLines, picksTextSection, picksHtmlSection } = require('./planner-picks');
const { runPickerCheck, formatPickerLines, logPickerCheck } = require('./picker-audit');
const {
  detectProtectedMoves,
  buildProtectedMoveIssues,
  loadRepackNeighborMoves,
  detectProofreaderHoldBypassMoves,
} = require('./protected-move-audit');

const SEND_MARKER_KEY = 'auto-dispatch-audit-email';
const DRIVE_DOLLARS_PER_MIN = 0.85;
const FINISHED_STATUSES = ['completed', 'completed_with_errors'];
const PROOFREADER_HOLD_CODES = ['PROOFREADER_HOLD', 'PROOFREADER_UNSURE'];

const auditDisabled = () => ['1', 'true', 'on']
  .includes(String(process.env.AUTO_DISPATCH_AUDIT_EMAIL_DISABLED || '').toLowerCase());
const auditEmail = () => process.env.AUTO_DISPATCH_AUDIT_EMAIL || 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';
const adminPortalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate(val) {
  return toDateStr(val) || '?';
}

function fmtShortDate(val) {
  const iso = toDateStr(val);
  const d = iso ? new Date(`${iso}T12:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime())) return iso || '?';
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d).replace(',', '');
}

function fmtTime(val) {
  if (!val) return '?';
  const m = String(val).match(/^(\d{2}):(\d{2})/);
  if (!m) return String(val);
  const h = Number(m[1]);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return m[2] === '00' ? `${h12} ${suffix}` : `${h12}:${m[2]} ${suffix}`;
}

function finiteNum(val) {
  return val != null && val !== '' && Number.isFinite(Number(val)) ? Number(val) : null;
}

function pairMoveMeta(row) {
  const c = row.constraints_checked || {};
  const swap = c.two_way_swap;
  if (swap && swap.partner_id) {
    const roadMin = finiteNum(swap.road_saving_minutes);
    const estMin = finiteNum(swap.net_saving_minutes);
    const key = [String(row.scheduled_service_id || ''), String(swap.partner_id)].sort().join(':');
    const minutes = roadMin != null ? roadMin : estMin;
    const source = roadMin != null ? 'road' : (estMin != null ? 'est' : null);
    return { key: `swap:${key}`, minutes, source };
  }
  const clear = c.two_stop_pair_clear;
  if (clear && clear.partner_service_id) {
    const min = finiteNum(clear.pair_drive_saving_minutes);
    const key = [String(row.scheduled_service_id || ''), String(clear.partner_service_id)].sort().join(':');
    const source = min == null ? null : (clear.road_source === 'google' ? 'road' : 'est');
    return { key: `clear:${key}`, minutes: min, source };
  }
  return null;
}

function driveSavedMinutes(row) {
  const pair = pairMoveMeta(row);
  if (pair) return { minutes: pair.minutes, source: pair.source, pairKey: pair.key };
  const snap = row.route_metrics_snapshot || {};
  const road = snap.road ? finiteNum(snap.road.saving_minutes) : null;
  if (road != null) return { minutes: road, source: 'road', pairKey: null };
  const repack = row.constraints_checked?.full_day_repack;
  const repackRoad = repack ? finiteNum(repack.road_saving_minutes) : null;
  if (repackRoad != null) return { minutes: repackRoad, source: 'road', pairKey: null };
  const repackEst = repack ? finiteNum(repack.net_saving_minutes) : null;
  if (repackEst != null) return { minutes: repackEst, source: 'est', pairKey: null };
  const model = finiteNum(snap.drive_saving_minutes);
  if (model != null) return { minutes: model, source: 'est', pairKey: null };
  return { minutes: null, source: null, pairKey: null };
}

function summarizeDriveSavings(moves = []) {
  const seenPairs = new Set();
  let netMin = 0;
  let measuredCount = 0;
  for (const m of moves) {
    const saved = driveSavedMinutes(m);
    if (saved.minutes == null) continue;
    measuredCount += 1;
    if (saved.pairKey) {
      if (seenPairs.has(saved.pairKey)) continue;
      seenPairs.add(saved.pairKey);
    }
    netMin += saved.minutes;
  }
  return { netMin, measuredCount, totalCount: moves.length };
}

function sumNetDriveMinutes(moves) {
  return summarizeDriveSavings(moves).netMin;
}

function formatMoveDetail(m) {
  const saved = driveSavedMinutes(m);
  const deltaText = saved.minutes == null
    ? null
    : (saved.minutes >= 0 ? `saves ${saved.minutes} ${saved.source} min` : `adds ${Math.abs(saved.minutes)} ${saved.source} min`);
  if (m.reason_code === 'RAIN_TERM_MOVED') {
    const wetDate = fmtDate(m.constraints_checked?.rain_term?.wet_date || m.old_scheduled_date);
    return deltaText ? `rain move off wet ${wetDate}; ${deltaText}` : `rain move off wet ${wetDate}`;
  }
  const loneClear = m.constraints_checked?.lone_stop_clear;
  if (loneClear) {
    const srcDate = fmtDate(loneClear.source_date || m.old_scheduled_date);
    return deltaText ? `1-stop day clear off ${srcDate}; ${deltaText}` : `1-stop day clear off ${srcDate}`;
  }
  if (!m.old_window_start) {
    return deltaText ? `untimed visit placed; ${deltaText}` : 'untimed visit placed';
  }
  return deltaText || 'no drive figure';
}

function customerLabel(row) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
  return row.city ? `${name} (${row.city})` : name;
}

function hourStopCountFor(row, hourStopCounts) {
  if (!hourStopCounts) return Number(row.hour_stop_count || 2);
  const hourKey = `${fmtDate(row.scheduled_date)}|${row.technician_id}|${String(row.start_a).slice(0, 5)}`;
  return hourStopCounts.get(hourKey)?.size || 2;
}

function overlapCoordsWithinCap(row) {
  if (row.lat_a == null || row.lng_a == null || row.lat_b == null || row.lng_b == null) return true;
  return sharedPairWithinDistance({ lat: row.lat_a, lng: row.lng_a }, { lat: row.lat_b, lng: row.lng_b });
}

function isApprovedSharedOverlap(row, hourStopCounts = null) {
  if (!sharedArrivalWindowsLive() || !row.start_a || !row.start_b) return false;
  if (String(row.start_a) !== String(row.start_b) || exceedsSharedDuration(row)) return false;
  if (typeof row.physical_hour_ok === 'boolean') return row.physical_hour_ok;
  if (hourStopCountFor(row, hourStopCounts) > MAX_STOPS_PER_SHARED_HOUR || !overlapCoordsWithinCap(row)) return false;
  const rowA = toSharedOverlapStop(row, 'a');
  const rowB = toSharedOverlapStop(row, 'b');
  return !isHardConflictRow(rowA, row.technician_id)
    && !isHardConflictRow(rowB, row.technician_id)
    && canShareHour(rowA)
    && canShareHour(rowB);
}

function buildHourStopCounts(rows) {
  const counts = new Map();
  for (const r of rows) {
    if (!r.start_a || !r.start_b || String(r.start_a) !== String(r.start_b)) continue;
    const key = `${fmtDate(r.scheduled_date)}|${r.technician_id}|${String(r.start_a).slice(0, 5)}`;
    if (!counts.has(key)) counts.set(key, new Set());
    counts.get(key).add(String(r.id_a));
    counts.get(key).add(String(r.id_b));
  }
  return counts;
}

async function alreadySentToday(conn, todayEt) {
  try {
    const row = await conn('ops_email_send_state').where({ email_key: SEND_MARKER_KEY }).first('last_sent_at');
    if (!row?.last_sent_at) return false;
    return etDateString(new Date(row.last_sent_at)) === todayEt;
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] marker read failed (${err.code || err.name || 'error'})`);
    return false;
  }
}

async function stampSentToday(conn, nowDate) {
  try {
    await conn('ops_email_send_state')
      .insert({ email_key: SEND_MARKER_KEY, last_sent_at: nowDate, updated_at: nowDate })
      .onConflict('email_key')
      .merge({ last_sent_at: nowDate, updated_at: nowDate });
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] marker write failed (${err.code || err.name || 'error'})`);
  }
}

const REPLAN_REASON_LABELS = { overlap_cleared: 'Fixed a double-booking', accepted: 'Shorter route', packed: 'Tighter schedule', same_home_joined: 'Same-home visits put back to back' };
const UNAPPLIED_REASON_LABELS = {
  changed_since_plan: 'schedule changed before save — not applied',
  slot_taken: 'target time was taken — not applied',
  blackout_date: 'company closed that day — not applied',
  route_order_not_coherent: 'the planned route failed its final check',
  'visit_not_movable:reminder_24h_sent': 'a visit on that day already had its day-before reminder',
};
const parsePlanChanges = (changes) => {
  if (Array.isArray(changes)) return changes;
  if (typeof changes !== 'string') return [];
  try { const p = JSON.parse(changes); return Array.isArray(p) ? p : []; } catch { return []; }
};
const formatReplanDriveTag = (savedMin) => {
  const saved = finiteNum(savedMin);
  if (saved == null) return null;
  const rounded = Math.round(saved);
  return rounded > 0 ? `Saved ${rounded} min (est.)` : `Drive +${Math.abs(rounded)} min (est.)`;
};
function formatUnappliedReason(applyReason) {
  const raw = String(applyReason || '');
  if (/cap|limit|overflow/i.test(raw)) return 'nightly cap reached — not applied';
  if (UNAPPLIED_REASON_LABELS[raw]) return UNAPPLIED_REASON_LABELS[raw];
  return raw.startsWith('visit_not_movable') ? 'visit became locked — not applied' : 'not applied — needs person';
}
function isUnappliedOverlapPlan(plan) {
  if (!plan || plan.accepted !== true || plan.reason !== 'overlap_cleared') return false;
  if (['applied', 'failed', 'rolled_back'].includes(plan.apply_status)) return false;
  return plan.mode === 'apply' || plan.apply_status === 'skipped' || /cap|limit|overflow/i.test(String(plan.apply_reason || ''));
}
function moveCustomerKey(change, svc) {
  if (svc?.customer_id != null) return `cust:${svc.customer_id}`;
  const name = [svc?.first_name, svc?.last_name].filter(Boolean).join(' ').trim();
  return name ? `name:${name}|${svc?.city || ''}` : `svc:${change.id}`;
}
function buildPlanMoveEntries(plan, svcById) {
  const seen = new Set(); const customerKeys = new Set(); const entries = [];
  for (const c of parsePlanChanges(plan.changes)) {
    const svc = svcById.get(String(c.id)) || {};
    const key = moveCustomerKey(c, svc);
    const sig = `${key}|${c.from || ''}|${c.to || ''}`;
    customerKeys.add(key);
    if (seen.has(sig)) continue;
    seen.add(sig);
    entries.push({ label: customerLabel(svc), span: `${fmtTime(c.from)} → ${fmtTime(c.to)}` });
  }
  return { entries, customerKeys: [...customerKeys] };
}
function formatAppliedPlanLine(plan, svcById) {
  const d = fmtShortDate(plan.service_date);
  const { entries, customerKeys } = buildPlanMoveEntries(plan, svcById);
  const reason = `${REPLAN_REASON_LABELS[plan.reason] || 'Adjusted route'}${formatPackGainTag(plan) || ''}`;
  const drive = formatReplanDriveTag(plan.saved_min);
  const head = entries.length === 1
    ? `${d}, ${entries[0].label}: ${entries[0].span}.`
    : (entries.length > 1 ? `${d}: ${entries.map((e) => `${e.label} ${e.span}`).join('; ')}.` : `${d}: route updated.`);
  return { line: `${head} ${reason}.${drive ? ` ${drive}.` : ''}`, customerKeys };
}
function formatUnappliedOverlapLine(plan, svcById) {
  const { entries } = buildPlanMoveEntries(plan, svcById);
  const drive = formatReplanDriveTag(plan.saved_min);
  const move = entries.length ? entries.map((e) => `${e.label} (${e.span})`).join('; ') : 'double-booking repair';
  return `${fmtShortDate(plan.service_date)}: ${move} — ${formatUnappliedReason(plan.apply_reason)}.${drive ? ` ${drive}.` : ''}`;
}
function tallyPlanImpact(s, plan, idx) {
  const delta = finiteNum(plan.saved_min);
  const r = delta == null ? 0 : Math.round(delta);
  const dateKey = toDateStr(plan.service_date) || `plan:${plan.id || idx}`;
  if (plan.reason === 'overlap_cleared') {
    if (r < 0) { s.overlapCostDays += 1; s.overlapExtraMin += Math.abs(r); }
    else if (r > 0) { s.overlapSaveDays += 1; s.overlapSavedMin += r; }
    else { s.overlapZeroDays += 1; }
  } else if (plan.reason === 'same_home_joined' && r < 0) { s.joinCostDays += 1; s.joinExtraMin += Math.abs(r); }
  else if (r > 0) { s.savedDates.add(dateKey); s.savedMin += r; }
  else if (r < 0) { s.routeExtraDates.add(dateKey); s.routeExtraMin += Math.abs(r); }
}
function summarizeDayReplanImpact(appliedPlans = []) {
  const s = { savedDates: new Set(), savedMin: 0, routeExtraDates: new Set(), routeExtraMin: 0, overlapCostDays: 0, overlapExtraMin: 0, overlapZeroDays: 0, overlapSaveDays: 0, overlapSavedMin: 0, joinCostDays: 0, joinExtraMin: 0 };
  appliedPlans.forEach((plan, idx) => tallyPlanImpact(s, plan, idx));
  const savedDays = s.savedDates.size;
  const routeExtraDays = s.routeExtraDates.size;
  const $ = (min) => Math.round(min * DRIVE_DOLLARS_PER_MIN);
  const u = (n, one, many) => (n === 1 ? one : many);
  const lines = [];
  if (savedDays > 0) lines.push(`Saved ~$${$(s.savedMin)} (~${s.savedMin} min estimated) on ${savedDays} ${u(savedDays, 'day', 'days')}.`);
  if (routeExtraDays > 0) lines.push(`Added ~$${$(s.routeExtraMin)} (+${s.routeExtraMin} min estimated) on ${routeExtraDays} ${u(routeExtraDays, 'day', 'days')}.`);
  if (s.joinCostDays > 0) lines.push(`Spent ~$${$(s.joinExtraMin)} (+${s.joinExtraMin} min estimated) putting same-home visits back to back on ${s.joinCostDays} ${u(s.joinCostDays, 'day', 'days')}.`);
  if (s.overlapCostDays > 0) lines.push(`Spent ~$${$(s.overlapExtraMin)} (+${s.overlapExtraMin} min estimated) fixing ${s.overlapCostDays} ${u(s.overlapCostDays, 'double-booking', 'double-bookings')}.`);
  if (s.overlapZeroDays > 0) lines.push(`Fixed ${s.overlapZeroDays} ${u(s.overlapZeroDays, 'double-booking', 'double-bookings')} with $0 extra drive (+0 min estimated).`);
  if (s.overlapSaveDays > 0) lines.push(`Saved ~$${$(s.overlapSavedMin)} (~${s.overlapSavedMin} min estimated) while fixing ${s.overlapSaveDays} ${u(s.overlapSaveDays, 'double-booking', 'double-bookings')}.`);
  return {
    savedDays, savedMin: s.savedMin, routeExtraDays, routeExtraMin: s.routeExtraMin,
    overlapCostDays: s.overlapCostDays, overlapExtraMin: s.overlapExtraMin,
    overlapZeroDays: s.overlapZeroDays, overlapSaveDays: s.overlapSaveDays, overlapSavedMin: s.overlapSavedMin,
    savedDollars: $(s.savedMin), overlapExtraDollars: $(s.overlapExtraMin), lines,
  };
}
const isEtToday = (ts, todayEt) => Boolean(ts && etDateString(new Date(ts)) === todayEt);
const STARTED_HEALTH_STATUS = { failed: 'failed', deploy_interrupted: 'interrupted', running: 'did_not_finish' };
const parseHealthFailedCount = (err) => Number((/failed=(\d+)/.exec(String(err || '')) || [])[1] || 0);
function resolveDayReplanStatus({ mode, plans, failedPlans, jobHealth, todayEt }) {
  const h = jobHealth || {};
  const startedToday = isEtToday(h.last_started_at, todayEt);
  const lastError = h.last_error || null;
  const startedStatus = startedToday ? STARTED_HEALTH_STATUS[h.last_status] : null;
  const totalFailed = failedPlans.length + (startedStatus === 'failed' ? parseHealthFailedCount(lastError) : 0);
  if (totalFailed > 0) return { status: 'plans_failed', failedPlanCount: totalFailed, lastError };
  if (startedStatus) return { status: startedStatus, failedPlanCount: 0, lastError };
  if (plans.length > 0 || isEtToday(h.last_success_at, todayEt) || (startedToday && h.last_status === 'success')) {
    return { status: 'ran', failedPlanCount: 0, lastError: null };
  }
  return { status: mode === 'off' && !startedToday ? 'off' : 'did_not_run', failedPlanCount: 0, lastError: null };
}
async function loadReplanServicesById(conn, plans) {
  const ids = [...new Set(plans.flatMap((p) => parsePlanChanges(p.changes).map((c) => c.id)).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await conn('scheduled_services as ss').leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .whereIn('ss.id', ids).select(
      'ss.id', 'ss.customer_id', 'ss.is_recurring', 'ss.recurring_parent_id', 'ss.source_estimate_id',
      'c.first_name', 'c.last_name', 'c.city',
    );
  return new Map((rows || []).map((r) => [String(r.id), r]));
}
async function loadDayReplanAuditData(conn, dayStart, dayEnd, todayEt, modeOverride = null) {
  const mode = modeOverride || dayReplanMode();
  const [plans, healthRows] = await Promise.all([
    conn('day_replan_plans').where('created_at', '>=', dayStart).where('created_at', '<', dayEnd)
      .select(
        'id', 'mode', 'service_date', 'technician_id', 'stop_count', 'current_drive_min', 'planned_drive_min', 'current_end_min', 'planned_end_min',
        'accepted', 'reason', 'saved_min', 'changes', 'close_gaps', 'apply_status', 'apply_reason', 'created_at', 'applied_at',
      ),
    conn('job_health').where({ job_name: 'day-replan-nightly' })
      .select('last_started_at', 'last_finished_at', 'last_success_at', 'last_status', 'last_error'),
  ]);
  const allPlans = plans || [];
  const appliedPlans = allPlans.filter((p) => p.apply_status === 'applied');
  const failedPlans = allPlans.filter((p) => p.apply_status === 'failed' || p.apply_status === 'rolled_back');
  const unappliedOverlapPlans = allPlans.filter(isUnappliedOverlapPlan);
  const unplannablePlans = extractUnplannablePlans(allPlans);
  const highWasteDays = extractHighWasteDays(allPlans);
  const svcById = await loadReplanServicesById(conn, [...appliedPlans, ...unappliedOverlapPlans]);
  const customerKeys = new Set();
  const appliedLines = appliedPlans.map((p) => {
    const f = formatAppliedPlanLine(p, svcById);
    f.customerKeys.forEach((k) => customerKeys.add(k));
    return f.line;
  });
  const recordedMode = appliedPlans.length > 0 || allPlans.some((p) => p.mode === 'apply')
    ? 'apply'
    : (allPlans.find((p) => p.mode)?.mode || mode);
  const appliedMoveRows = appliedPlans.flatMap((p) => parsePlanChanges(p.changes).map((c) => ({
    ...(svcById.get(String(c.id)) || { id: c.id }),
    service_date: p.service_date,
    old_scheduled_date: p.service_date,
    new_scheduled_date: p.service_date,
    old_window_start: c.from || null,
    pre_move_at: p.applied_at || p.created_at || null,
    move_source: 'day_replan',
  })));
  const appliedServiceIds = [...new Set(appliedMoveRows.map((r) => String(r.id)).filter(Boolean))];
  const protectedMoves = await detectProtectedMoves(conn, appliedMoveRows, 'Overnight route re-plan', dayStart);
  return {
    ...resolveDayReplanStatus({ mode: recordedMode, plans: allPlans, failedPlans, jobHealth: healthRows?.[0] || null, todayEt }),
    mode: recordedMode, plannedCount: allPlans.length, appliedPlanCount: appliedPlans.length,
    appliedCustomerCount: customerKeys.size, appliedLines, appliedServiceIds,
    unappliedOverlapCount: unappliedOverlapPlans.length,
    unappliedOverlapLines: unappliedOverlapPlans.map((p) => formatUnappliedOverlapLine(p, svcById)),
    unplannablePlans, highWasteDays, refusedPlans: extractRefusedPlans(allPlans),
    impact: summarizeDayReplanImpact(appliedPlans),
    joins: summarizeJoins(allPlans, dayReplanJoinSameHomeLive()),
    protectedMoves,
  };
}

async function loadRunAuditActivity(conn, runIds, applyRunIds, earliestStart, runStartById = new Map(), dayEnd = null) {
  if (!runIds.length) {
    return { moves: [], repackMoves: [], failures: [], proofreaderHolds: [], rainBlocks: [], unexpectedSms: [], protectedMoves: [] };
  }
  const applyIdList = applyRunIds || [];
  const auditRows = await conn('auto_dispatch_audit_logs as l')
    .leftJoin('customers as c', 'c.id', 'l.customer_id')
    .leftJoin('scheduled_services as ss', 'ss.id', 'l.scheduled_service_id')
    .whereIn('l.auto_dispatch_run_id', runIds)
    .where(function () {
      this.whereIn('l.action', ['changed', 'failed'])
        .orWhereIn('l.reason_code', PROOFREADER_HOLD_CODES);
      if (applyIdList.length > 0) {
        this.orWhere(function () {
          this.whereIn('l.auto_dispatch_run_id', applyIdList)
            .whereRaw(
              "l.constraints_checked->'rain_term'->>'mode' = 'true' AND (l.constraints_checked->'rain_term'->>'apply_status' IS NOT NULL OR l.constraints_checked->'rain_term'->>'reason' = 'search_budget' OR (l.constraints_checked->'rain_term'->>'reason' = 'no_drier_date' AND l.constraints_checked->'rain_term'->>'lead_days' = '3'))",
            );
        });
      }
    })
    .select(
      'l.auto_dispatch_run_id', 'l.scheduled_service_id', 'l.customer_id', 'l.action', 'l.reason_code', 'l.reason_description',
      'l.old_scheduled_date', 'l.old_window_start', 'l.new_scheduled_date', 'l.new_window_start',
      'l.old_technician_id', 'l.new_technician_id',
      'l.created_at', 'l.route_metrics_snapshot', 'l.constraints_checked', 'l.error_message',
      'c.first_name', 'c.last_name', 'c.city', 'ss.service_type', 'ss.visit_id', 'ss.property_id',
      'ss.is_recurring', 'ss.recurring_parent_id', 'ss.source_estimate_id',
    )
    .orderBy('l.created_at', 'asc');

  const moves = auditRows.filter((r) => r.action === 'changed');
  const failures = auditRows.filter((r) => r.action === 'failed');
  const proofreaderHolds = auditRows.filter((r) => PROOFREADER_HOLD_CODES.includes(r.reason_code));
  const applyIdSet = new Set(applyIdList.map(String));
  const rainBlocks = extractRainBlocks(auditRows, moves, failures, proofreaderHolds, applyIdSet);

  const unexpectedSms = await conn('reschedule_log as rl')
    .leftJoin('customers as c', 'c.id', 'rl.customer_id')
    .where('rl.created_at', '>=', earliestStart)
    .whereIn('rl.reason_code', ['auto_dispatch', 'auto_dispatch_repack'])
    .whereNotNull('rl.sms_sent_at')
    .select('rl.scheduled_service_id', 'rl.sms_sent_at', 'c.first_name', 'c.last_name');

  const movesWithCutoff = moves.map((m) => ({
    ...m,
    pre_move_at: m.created_at || runStartById.get(String(m.auto_dispatch_run_id)) || earliestStart || null,
    move_source: 'auto_dispatch',
  }));
  const repackMoves = await loadRepackNeighborMoves(conn, earliestStart, dayEnd);
  const protectedMoves = await detectProtectedMoves(conn, [...movesWithCutoff, ...repackMoves], 'Auto-dispatch', earliestStart);

  return { moves, repackMoves, failures, proofreaderHolds, rainBlocks, unexpectedSms, protectedMoves };
}

async function queryScheduledOverlaps(conn, todayEt, horizonEnd) {
  const res = await conn.raw(`
    SELECT s.id, s.scheduled_date, s.technician_id, t.name AS tech, t.role AS tech_role, t.ramp_extra_minutes,
           s.customer_id, s.property_id, s.visit_id, s.status, s.route_order, s.created_at,
           s.window_start, s.window_end, s.estimated_duration_minutes, s.service_type,
           s.is_recurring, s.is_callback, s.followup_included, s.notes,
           s.reservation_policy_version, s.reservation_service_mix, s.held_at, s.auto_dispatch_locked,
           COALESCE(s.lat, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.latitude END) AS lat,
           COALESCE(s.lng, CASE WHEN NOT ${stampedDivergesSql('s', 'c')} THEN c.longitude END) AS lng,
           s.service_address_line1, s.service_address_line2, s.service_address_city, s.service_address_zip,
           c.address_line1 AS customer_address_line1, c.address_line2 AS customer_address_line2,
           c.city AS customer_city, c.state AS customer_state, c.zip AS customer_zip,
           c.first_name || ' ' || c.last_name AS customer_name
    FROM scheduled_services s
    LEFT JOIN customers c ON c.id = s.customer_id
    LEFT JOIN technicians t ON t.id = s.technician_id
    WHERE s.scheduled_date <= ?
      AND (
        s.scheduled_date >= ?
        OR (
          s.scheduled_date < ?
          AND (
            (s.scheduled_date::date + COALESCE(s.window_start, TIME '23:59'))
            + make_interval(mins => LEAST(GREATEST(COALESCE(s.estimated_duration_minutes, 60), 60)::int + COALESCE(t.ramp_extra_minutes, 0)::int, 525600))
          ) > ?::timestamp
        )
      )
      AND s.customer_id IS NOT NULL
      AND (s.window_start IS NOT NULL OR s.visit_id IS NOT NULL)
      AND s.status IN ('pending', 'confirmed')
      ${heldSqlGuard('s')}
    ORDER BY s.scheduled_date, s.window_start, s.id
  `, [horizonEnd, shiftDateStr(todayEt, -1), shiftDateStr(todayEt, -1), todayEt]);
  const scheduledStops = res?.rows || [];
  const candidates = findScheduledOverlaps(scheduledStops, { deferRouteCheck: true, minDate: todayEt, maxDate: horizonEnd });
  return { rows: await verifyDbSharedOverlapCandidates(conn, candidates), scheduledStops };
}

function querySplitSameHouseVisits(conn, todayEt, horizonEnd) {
  return conn.raw(`
    SELECT a.scheduled_date, a.technician_id, t.name AS tech,
           c.first_name || ' ' || c.last_name AS customer, c.city,
           a.window_start AS start_a, b.window_start AS start_b
    FROM scheduled_services a
    JOIN scheduled_services b
      ON a.scheduled_date = b.scheduled_date
     AND a.technician_id = b.technician_id
     AND a.customer_id = b.customer_id
     AND a.id < b.id
     AND (
       (a.property_id IS NOT NULL AND a.property_id = b.property_id)
       OR (
         (a.property_id IS NULL OR b.property_id IS NULL)
         AND (
           a.lat IS NULL OR a.lng IS NULL OR b.lat IS NULL OR b.lng IS NULL
           OR (ABS(a.lat::float - b.lat::float) < 1e-5 AND ABS(a.lng::float - b.lng::float) < 1e-5)
         )
       )
     )
     AND a.window_start IS NOT NULL AND b.window_start IS NOT NULL
     AND ABS(EXTRACT(EPOCH FROM (b.window_start - a.window_start))) >= 7200
     AND EXISTS (
       SELECT 1 FROM scheduled_services mid
       WHERE mid.scheduled_date = a.scheduled_date
         AND mid.technician_id = a.technician_id
         AND (
           mid.customer_id <> a.customer_id
           OR (a.property_id IS NOT NULL AND mid.property_id IS NOT NULL AND mid.property_id <> a.property_id)
           OR (b.property_id IS NOT NULL AND mid.property_id IS NOT NULL AND mid.property_id <> b.property_id)
           OR (
             (a.property_id IS NULL OR mid.property_id IS NULL)
             AND a.lat IS NOT NULL AND a.lng IS NOT NULL AND mid.lat IS NOT NULL AND mid.lng IS NOT NULL
             AND (ABS(a.lat::float - mid.lat::float) >= 1e-5 OR ABS(a.lng::float - mid.lng::float) >= 1e-5)
           )
           OR (
             (b.property_id IS NULL OR mid.property_id IS NULL)
             AND b.lat IS NOT NULL AND b.lng IS NOT NULL AND mid.lat IS NOT NULL AND mid.lng IS NOT NULL
             AND (ABS(b.lat::float - mid.lat::float) >= 1e-5 OR ABS(b.lng::float - mid.lng::float) >= 1e-5)
           )
         )
         AND mid.status IN ('pending', 'confirmed')
         ${heldSqlGuard('mid')}
         AND mid.window_start > LEAST(a.window_start, b.window_start)
         AND mid.window_start < GREATEST(a.window_start, b.window_start)
     )
    LEFT JOIN customers c ON c.id = a.customer_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.scheduled_date BETWEEN ? AND ?
      AND a.status IN ('pending', 'confirmed')
      AND b.status IN ('pending', 'confirmed')
      ${heldSqlGuard('a')}
      ${heldSqlGuard('b')}
    ORDER BY a.scheduled_date
    LIMIT 15
  `, [todayEt, horizonEnd]);
}

async function loadProofreaderBypassAudit(conn, nowDate) {
  const bypassWindowEnd = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const bypassWindowStart = new Date(bypassWindowEnd.getTime() - 48 * 60 * 60 * 1000);
  const audit = await detectProofreaderHoldBypassMoves(conn, bypassWindowStart, bypassWindowEnd);
  return { holdBypasses: audit.holdBypasses || [], unsureMoves: audit.unsureMoves || [] };
}

async function loadMorningOpsCrossCheck(conn, nowDate) {
  try {
    const yesterdayEt = etDateString(addETDays(nowDate, -1));
    const row = await conn('ops_email_send_state')
      .where({ email_key: 'morning-ops-audit-email' })
      .first('last_sent_at');
    if (!row?.last_sent_at) return 'Morning Ops email yesterday: not sent yet';
    const dt = new Date(row.last_sent_at);
    return etDateString(dt) >= yesterdayEt
      ? `Morning Ops email yesterday: sent ${formatETTime(dt)} ET`
      : 'Morning Ops email yesterday: MISSING';
  } catch {
    return null;
  }
}

async function loadNightAuditData(conn, nowDate) {
  const todayEt = etDateString(nowDate);
  const tomorrowEt = etDateString(addETDays(nowDate, 1));
  const horizonEnd = etDateString(addETDays(nowDate, 30));
  const dayStart = parseETDateTime(`${todayEt}T00:00`);
  const dayEnd = parseETDateTime(`${tomorrowEt}T00:00`);

  const runs = await conn('auto_dispatch_runs')
    .whereIn('triggered_by', ['cron', 'catch_up'])
    .where('started_at', '>=', dayStart)
    .where('started_at', '<', dayEnd)
    .orderBy('started_at', 'desc');
  const run = runs[0] || null;
  const runIds = runs.map((r) => r.id);
  const applyRunIds = runs.filter((r) => r.mode === 'apply').map((r) => r.id);
  const earliestStart = runs.length ? runs[runs.length - 1].started_at : null;
  const runStartById = new Map(runs.map((r) => [String(r.id), r.started_at]));

  const { moves, repackMoves, failures, proofreaderHolds, rainBlocks, unexpectedSms, protectedMoves } = await loadRunAuditActivity(conn, runIds, applyRunIds, earliestStart, runStartById, dayEnd);
  const skipReasons = await loadSkipReasons(conn, run);
  const stayReasons = await loadStayReasons(conn, run);
  const overlapsRes = await queryScheduledOverlaps(conn, todayEt, horizonEnd);
  const splitVisitsRes = await querySplitSameHouseVisits(conn, todayEt, horizonEnd);
  const dayReplan = await loadDayReplanAuditData(conn, dayStart, dayEnd, todayEt);
  const { holdBypasses: proofreaderHoldBypasses, unsureMoves: proofreaderUnsureMoves } = await loadProofreaderBypassAudit(conn, nowDate);
  const yesterdayGps = await loadYesterdayGpsSummary(conn, nowDate);
  const projectedLateDays = await computeProjectedLateDays(conn, overlapsRes.scheduledStops || [], todayEt);
  const morningOpsNote = await loadMorningOpsCrossCheck(conn, nowDate);
  const lightDayLines = await loadLightDayLines(conn, { scheduledStops: overlapsRes.scheduledStops || [], runIds, todayEt });

  const sharedHours = await loadSharedHours(conn, overlapsRes.scheduledStops, todayEt);
  const splitDays = await loadSplitDays(conn, nowDate);

  const rawOverlaps = overlapsRes.rows || [];
  const hourStopCounts = buildHourStopCounts(rawOverlaps);
  const overlaps = dedupeOverlaps(
    rawOverlaps.filter((r) => !isApprovedSharedOverlap(r, hourStopCounts)),
  );

  return {
    todayEt,
    run,
    skipReasons,
    stayReasons,
    moves,
    repackMoves,
    failures,
    proofreaderHolds,
    rainBlocks,
    unexpectedSms,
    protectedMoves: [...(protectedMoves || []), ...(dayReplan?.protectedMoves || []), ...proofreaderHoldBypasses],
    proofreaderUnsureMoves,
    overlaps,
    projectedLateDays,
    splitVisits: splitVisitsRes.rows || [],
    dayReplan,
    yesterdayGps,
    morningOpsNote,
    lightDayLines,
    sharedHours,
    splitDays,
  };
}

const RAIN_CODE_KIND = {
  SUPERSEDED_DURING_RUN: 'benign',
  SLOT_TAKEN: 'capacity',
  PROOFREADER_NOT_ASKED: 'capacity',
  ROUTE_ORDER_CHANGED: 'defect',
  APPROVED_SLOT_TAKEN: 'defect',
  STALE_PLACEMENT: 'defect',
  RAIN_TERM_ERROR: 'defect',
};
const RAIN_CAPACITY_STATUSES = new Set([
  'slot_taken', 'cap_held', 'sunday_cap_held', 'move_limit', 'search_budget',
  'occupancy_unverified', 'uncertain_capped', 'uncertain_forecast',
]);
const RAIN_BENIGN_STATUSES = new Set(['superseded', 'grouped', 'window_changed', 'guard_skip', 'preferences_changed']);
const RAIN_REASON_TEXT = {
  ROUTE_ORDER_CHANGED: 'destination route order changed before save',
  APPROVED_SLOT_TAKEN: 'approved dry slot was taken before save',
  SLOT_TAKEN: 'no open dry slot left',
  STALE_PLACEMENT: 'visit changed during the run',
  MAX_CHANGES_REACHED: 'nightly move cap reached',
  SUNDAY_CAP_REACHED: 'Sunday move cap reached',
  RAIN_TERM_SEARCH_BUDGET: 'nightly rain search budget reached',
  RAIN_TERM_OCCUPANCY_UNVERIFIED: 'could not verify destination slot occupancy',
  RAIN_TERM_UNCERTAIN_CAPPED: 'candidate search cap reached without an open dry slot',
  RAIN_TERM_UNCERTAIN_FORECAST: 'remaining open dates had incomplete weather forecasts',
  PROOFREADER_NOT_ASKED: 'move check ran out of time or calls',
  cap_held: 'nightly move cap reached',
  sunday_cap_held: 'Sunday move cap reached',
  slot_taken: 'no open dry slot left',
  move_limit: 'visit reached its auto-move limit',
  search_budget: 'nightly rain search budget reached',
  occupancy_unverified: 'could not verify destination slot occupancy',
  uncertain_capped: 'candidate search cap reached without an open dry slot',
  uncertain_forecast: 'remaining open dates had incomplete weather forecasts',
};

function isLiveRainBlockRow(row) {
  const rt = row?.constraints_checked?.rain_term;
  if (!rt || rt.mode !== 'true') return false;
  if (row.action === 'changed' || row.action === 'failed') return false;
  if (PROOFREADER_HOLD_CODES.includes(row.reason_code)) return false;
  if (rt.apply_status) {
    if (rt.apply_status === 'proofreader_blocked') return row.reason_code === 'PROOFREADER_NOT_ASKED';
    return rt.apply_status !== 'applied' && rt.apply_status !== 'error';
  }
  return rt.reason === 'search_budget' || (rt.reason === 'no_drier_date' && Number(rt.lead_days) === 3);
}

function shouldReplaceRainRow(prev, next) {
  if (!prev) return true;
  if (prev.auto_dispatch_run_id !== next.auto_dispatch_run_id) return true;
  return Boolean(next.constraints_checked?.rain_term?.apply_status)
    || !prev.constraints_checked?.rain_term?.apply_status;
}

function isApplyRunRow(row, applyRunIds) {
  if (!applyRunIds) return true;
  if (applyRunIds.size === 0) return false;
  return row.auto_dispatch_run_id != null && applyRunIds.has(String(row.auto_dispatch_run_id));
}

function runVisitKey(row) {
  return `${row.auto_dispatch_run_id != null ? String(row.auto_dispatch_run_id) : ''}:${String(row.scheduled_service_id)}`;
}

function noteRunDefect(defectsPerRun, row, key) {
  if (classifyRainBlock(row) !== 'defect') return;
  const rk = rainRunKey(row);
  const set = defectsPerRun.get(rk) || new Set();
  set.add(key);
  defectsPerRun.set(rk, set);
}

function extractRainBlocks(auditRows = [], moves = [], failures = [], proofreaderHolds = [], applyRunIds = null) {
  const handledInRun = new Set(
    [...moves, ...failures, ...proofreaderHolds].filter((r) => r.scheduled_service_id != null).map(runVisitKey),
  );
  const byVisit = new Map();
  const defectsPerRun = new Map();
  let anonIdx = 0;
  for (const row of auditRows) {
    const hasId = row.scheduled_service_id != null;
    const key = hasId ? String(row.scheduled_service_id) : `anon:${anonIdx++}`;
    if (hasId && row.action === 'changed') { byVisit.delete(key); continue; }
    if (!isApplyRunRow(row, applyRunIds) || !isLiveRainBlockRow(row)) continue;
    if (hasId && handledInRun.has(runVisitKey(row))) continue;
    noteRunDefect(defectsPerRun, row, key);
    if (shouldReplaceRainRow(byVisit.get(key), row)) byVisit.set(key, row);
  }
  return [...byVisit.values()].map((row) => {
    const count = defectsPerRun.get(rainRunKey(row))?.size || 0;
    return count >= 2 ? { ...row, _runDefectCount: count } : row;
  });
}

function classifyRainBlock(row) {
  if (RAIN_CODE_KIND[row?.reason_code]) return RAIN_CODE_KIND[row.reason_code];
  const rt = row?.constraints_checked?.rain_term || {};
  if (rt.apply_status === 'refused') return 'defect';
  if (RAIN_CAPACITY_STATUSES.has(rt.apply_status)) return 'capacity';
  if (RAIN_BENIGN_STATUSES.has(rt.apply_status)) return 'benign';
  if (rt.apply_status) return 'ignore';
  if (rt.reason === 'search_budget') return 'capacity';
  return (rt.reason === 'no_drier_date' && Number(rt.lead_days) === 3) ? 'last_night_no_dry' : 'ignore';
}

function rainBlockReason(row) {
  const rt = row?.constraints_checked?.rain_term || {};
  return RAIN_REASON_TEXT[row.reason_code]
    || RAIN_REASON_TEXT[rt.apply_status]
    || RAIN_REASON_TEXT[rt.reason]
    || row.reason_description
    || 'blocked before save';
}

function rainRunKey(row) {
  return row.auto_dispatch_run_id != null ? String(row.auto_dispatch_run_id) : '__default__';
}

function rainIssueFor(row, kind, defectsByRun) {
  const rt = row?.constraints_checked?.rain_term || {};
  const wetDate = fmtDate(rt.wet_date || rt.current?.date || row.old_scheduled_date);
  if (kind === 'defect') {
    const dest = row.new_scheduled_date ? ` → ${fmtDate(row.new_scheduled_date)}` : '';
    const runDefects = Math.max(defectsByRun.get(rainRunKey(row)) || 0, Number(row._runDefectCount) || 0);
    const severity = (runDefects >= 2 || Number(rt.lead_days) === 3) ? 'high' : 'medium';
    return { type: 'rain_move_blocked', date: wetDate, severity, text: `Rain move blocked for ${customerLabel(row)} (wet ${wetDate}${dest}): ${rainBlockReason(row)}.` };
  }
  if (kind === 'last_night_no_dry') {
    return { type: 'rain_no_dry_day', date: wetDate, severity: 'medium', text: `Wet outdoor stop stayed on ${wetDate} (final automatic rain check) for ${customerLabel(row)}: no dry date inside flex window.` };
  }
  if (kind === 'capacity') {
    return { type: 'rain_move_held', date: wetDate, severity: 'medium', text: `Rain move held for ${customerLabel(row)} (wet ${wetDate}): ${rainBlockReason(row)}.` };
  }
  return null;
}

function buildRainIssues(rainBlocks = []) {
  const items = rainBlocks.map((row) => ({ row, kind: classifyRainBlock(row) }));
  const defectsByRun = new Map();
  for (const { row, kind } of items) {
    if (kind !== 'defect') continue;
    const rk = rainRunKey(row);
    defectsByRun.set(rk, (defectsByRun.get(rk) || 0) + 1);
  }
  return items.map(({ row, kind }) => rainIssueFor(row, kind, defectsByRun)).filter(Boolean);
}

function isTodayOrLockedOverlap(o, todayEt) {
  return Boolean(todayEt && fmtDate(o.scheduled_date) === todayEt) || (o.locked_a === true && o.locked_b === true);
}

function overlapSideLabel(cust, start, sideDate, showDates, unassigned) {
  return `${cust} (${showDates ? `${sideDate} ` : ''}${fmtTime(start)}${unassigned ? ', unassigned' : ''})`;
}

function overlapLineText(o, tag = null) {
  const unassignedA = o.tech_id_a === null;
  const unassignedB = o.tech_id_b === null;
  const crossTech = o.tech_id_a != null && o.tech_id_b != null && String(o.tech_id_a) !== String(o.tech_id_b);
  const collisionDate = fmtDate(o.scheduled_date);
  const dateA = o.date_a ? fmtDate(o.date_a) : collisionDate;
  const dateB = o.date_b ? fmtDate(o.date_b) : collisionDate;
  const showDates = dateA !== dateB || dateA !== collisionDate;
  const labelA = overlapSideLabel(o.cust_a, o.start_a, dateA, showDates, unassignedA);
  const labelB = overlapSideLabel(o.cust_b, o.start_b, dateB, showDates, unassignedB);
  const kind = (unassignedA || unassignedB) ? 'Unassigned overlap' : (crossTech ? 'Cross-tech overlap' : 'Same-tech overlap');
  const base = `${kind} on ${collisionDate} (${o.tech || 'Tech'}): ${labelA} vs ${labelB}`;
  return tag ? `${base} (${tag}).` : `${base}.`;
}

function runStatusIssues(data) {
  if (!data.run) return [{ type: 'run_missing', date: data.todayEt, severity: 'high', text: `No auto-dispatch run recorded for ${data.todayEt}.` }];
  return data.run.status !== 'completed'
    ? [{ type: 'run_unhealthy', date: data.todayEt, severity: 'high', text: `Run finished with status "${data.run.status}" (${data.run.total_failed || 0} failed).` }]
    : [];
}

const buildFailureIssues = (failures = []) => failures.map((f) => ({
  type: 'move_failed',
  date: fmtDate(f.old_scheduled_date),
  severity: 'high',
  text: `Move failed for ${customerLabel(f)} (${fmtDate(f.old_scheduled_date)} → ${fmtDate(f.new_scheduled_date)}): ${f.error_message || f.reason_description || 'unknown error'}`,
}));

const buildSplitIssues = (splitVisits = [], joins = null) => splitVisits.map((sp) => ({ sp, join: splitJoinNote(joins, sp) })).map(({ sp, join }) => ({
  type: 'split_same_home',
  date: fmtDate(sp.scheduled_date),
  severity: 'medium',
  text: `Split same-house visits on ${fmtDate(sp.scheduled_date)} (${sp.tech || 'Tech'}): ${sp.customer}${sp.city ? ` (${sp.city})` : ''} at ${fmtTime(sp.start_a)} and ${fmtTime(sp.start_b)} with another stop in between.${join?.note || ''}`,
  ...(join ? { why: join.why } : {}),
}));

const buildUnsureHoldIssues = (holds = []) => buildUnsureHoldIssuesHelper(holds, { customerLabel, driveSavedMinutes });
const buildDoubleMoveIssues = (moves = [], dayReplan = null) => buildDoubleMoveIssuesHelper(moves, dayReplan, customerLabel);

const REPLAN_STATUS_TEXT = {
  off: 'Overnight route re-plan: off.',
  interrupted: 'Overnight route re-plan: interrupted by a server restart.',
  did_not_finish: 'Overnight route re-plan: did not finish.',
  failed: 'Overnight route re-plan: failed to run.',
  did_not_run: 'Overnight route re-plan: did not run.',
};

function formatDayReplanStatusLine(dayReplan) {
  if (!dayReplan) return null;
  if (dayReplan.status === 'ran') {
    return dayReplan.mode === 'shadow'
      ? `Overnight route re-plan: ran (shadow only — no visits moved).${formatJoinLine(dayReplan.joins)}`
      : `Overnight route re-plan: ran${formatRefusedPlanTag(dayReplan)}.${formatJoinLine(dayReplan.joins)}`;
  }
  if (dayReplan.status === 'plans_failed') {
    const n = Number(dayReplan.failedPlanCount || 0);
    return `Overnight route re-plan: ${n} ${n === 1 ? 'plan' : 'plans'} failed.`;
  }
  return REPLAN_STATUS_TEXT[dayReplan.status] || REPLAN_STATUS_TEXT.did_not_run;
}

function buildDayReplanIssues(dayReplan, todayEt) {
  if (!dayReplan || dayReplan.status === 'ran' || dayReplan.status === 'off') return [];
  const n = Number(dayReplan.failedPlanCount || 0);
  const lockNote = /lock was held|lease_held/i.test(String(dayReplan.lastError || '')) ? ' (previous overnight job still running)' : '';
  const textByStatus = {
    plans_failed: `Overnight route re-plan had ${n} failed ${n === 1 ? 'plan' : 'plans'} on ${todayEt}.`,
    interrupted: `Overnight route re-plan was interrupted by a server restart on ${todayEt}.`,
    did_not_finish: `Overnight route re-plan did not finish on ${todayEt}.`,
    failed: `Overnight route re-plan failed on ${todayEt}${lockNote}.`,
    did_not_run: `Overnight route re-plan did not run on ${todayEt}.`,
  };
  return [{ type: `replan_${dayReplan.status}`, date: todayEt, severity: 'high', text: textByStatus[dayReplan.status] || textByStatus.did_not_run }];
}

function buildIssuesList(data) {
  const smsIssues = (data.unexpectedSms || []).map((s) => ({
    type: 'unexpected_sms',
    date: data.todayEt,
    severity: 'high',
    text: `Unexpected customer SMS sent during auto-dispatch for ${customerLabel(s)}.`,
  }));
  const overlapIssues = dedupeOverlaps(data.overlaps || [])
    .filter((o) => !isTodayOrLockedOverlap(o, data.todayEt))
    .map((o) => ({ type: 'double_booking', date: fmtDate(o.scheduled_date), severity: 'high', text: overlapLineText(o, 'unresolved — needs person') }));
  return [
    ...runStatusIssues(data), ...buildDayReplanIssues(data.dayReplan, data.todayEt),
    ...buildUnplannableDayIssues(data.dayReplan, data.todayEt),
    ...buildRefusedPlanIssues(data.dayReplan, formatUnappliedReason),
    ...buildUnnumberedStopIssues(data.projectedLateDays, fmtTime),
    ...buildDoubleMoveIssues([...(data.moves || []), ...(data.repackMoves || [])], data.dayReplan),
    ...buildProtectedMoveIssues(data.protectedMoves),
    ...buildFailureIssues(data.failures), ...smsIssues,
    ...overlapIssues, ...buildSharedHourIssues(data.sharedHours), ...buildSplitIssues(data.splitVisits, data.dayReplan?.joins), ...buildJoinFailureIssues(data.dayReplan?.joins), ...buildRainIssues(data.rainBlocks),
    ...buildUnsureHoldIssues(data.proofreaderHolds),
  ];
}

function buildInformationalSections(data) {
  const manualOverlaps = dedupeOverlaps(data.overlaps || [])
    .filter((o) => isTodayOrLockedOverlap(o, data.todayEt))
    .slice(0, 20)
    .map((o) => overlapLineText(o, (data.todayEt && fmtDate(o.scheduled_date) === data.todayEt) ? 'today — needs person' : 'staff-locked — needs person'));
  const protectedHolds = (data.proofreaderHolds || [])
    .filter((h) => h.reason_code === 'PROOFREADER_HOLD')
    .map((h) => `Proofreader held (rule) ${customerLabel(h)} (${fmtDate(h.old_scheduled_date)}): ${h.constraints_checked?.proofreader?.why || h.reason_description || 'customer promise protected'}.`);
  const rainSkippedCount = (data.rainBlocks || []).filter((r) => classifyRainBlock(r) === 'benign').length;
  const unsureMovedCount = (data.proofreaderUnsureMoves || []).length;
  const rainParts = [];
  if (rainSkippedCount > 0) rainParts.push(`Rain moves skipped (schedule changed / grouped / guard): ${rainSkippedCount}.`);
  if (unsureMovedCount > 0) rainParts.push(`Moves after proofreader unsure (last 48h): ${unsureMovedCount}.`);
  const rainSkippedNote = rainParts.length ? rainParts.join(' ') : null;
  return { manualOverlaps, protectedHolds, rainSkippedNote };
}

function formatSavings({ netMin, estDollars, measuredCount, totalCount }, forSubject) {
  if (totalCount === 0) return forSubject ? '~0 min (~$0) saved' : '~0 min (~$0)';
  if (measuredCount === 0) return forSubject ? 'drive savings unmeasured' : `n/a (${totalCount} unmeasured)`;
  const partial = measuredCount < totalCount;
  if (netMin < 0) {
    const tag = partial ? (forSubject ? ` (${measuredCount}/${totalCount} measured)` : `; ${measuredCount}/${totalCount} measured`) : '';
    const body = `+${Math.abs(netMin)} min (~$${Math.abs(estDollars)}`;
    return forSubject ? `${body}) added${tag}` : `${body}${tag})`;
  }
  const base = `~${netMin} min (~$${estDollars})`;
  if (partial) {
    return forSubject
      ? `${base} saved (${measuredCount}/${totalCount} measured)`
      : `~${netMin} min (~$${estDollars}; ${measuredCount}/${totalCount} measured)`;
  }
  return forSubject ? `${base} saved` : base;
}

function formatAuditSubject({ todayEt, issueCount, highCount, moveCount, netMin, estDollars, measuredCount, totalCount }) {
  const pluralIssues = `${issueCount} issue${issueCount === 1 ? '' : 's'}`;
  const pluralMoves = `${moveCount} move${moveCount === 1 ? '' : 's'}`;
  if (highCount > 0) return `FIX: Auto-Dispatch Audit (${todayEt}) — ${pluralIssues}, ${pluralMoves}`;
  const savings = formatSavings({ netMin, estDollars, measuredCount, totalCount }, true);
  if (issueCount > 0) return `Auto-Dispatch Audit (${todayEt}) — ${pluralIssues}, ${pluralMoves}, ${savings}`;
  return `Auto-Dispatch Audit (${todayEt}) — ${pluralMoves}, ${savings}`;
}

function formatSummaryLine(data, { moveCount, retimedCount, netMin, estDollars, measuredCount, totalCount }) {
  if (!data.run) return `No auto-dispatch run found for ${data.todayEt}.`;
  const durationSec = data.run.started_at && data.run.completed_at
    ? Math.round((new Date(data.run.completed_at) - new Date(data.run.started_at)) / 1000)
    : null;
  const durTag = durationSec != null ? ` (${durationSec}s)` : '';
  const savings = formatSavings({ netMin, estDollars, measuredCount, totalCount }, false);
  const driveLabel = measuredCount > 0 && netMin < 0 ? 'Net drive added' : 'Net drive saved';
  return `Run status: ${data.run.status}${durTag} · Evaluated: ${data.run.total_evaluated || 0} · Skipped: ${data.run.total_skipped || 0} · Moved: ${moveCount}${retimedCount ? ` · Re-timed to fit: ${retimedCount}` : ''} · Failed: ${data.run.total_failed || 0} · ${driveLabel}: ${savings}.`;
}

function dayReplanEmptyText(dayReplan, dayReplanStatusLine) {
  if (dayReplan && dayReplan.status !== 'ran' && dayReplanStatusLine) {
    const detail = dayReplanStatusLine.replace(/^Overnight route re-plan:\s*/i, '').replace(/\.$/, '');
    return `None (overnight route re-plan: ${detail}).`;
  }
  return 'No visits moved overnight.';
}

const retimedHeading = (lines) => `Other stops re-timed to fit those moves (${lines.length})`;
const retimedTextSection = (lines) => (lines.length ? ['', `${retimedHeading(lines)}:`, ...lines.map((l) => `- ${l}`)] : []);
const retimedHtmlSection = (lines) => (lines.length
  ? [`<h3>${retimedHeading(lines)}</h3>`, `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
  : []);

function renderAuditText({
  summaryLine, reasonLines, planLines, dayReplanStatusLine, gpsRealityLine, projectedLateLine, dayReplan, issues, issueCount, manualOverlaps,
  unappliedOverlapLines, protectedHolds, rainSkippedNote, moveCount, moveLines, retimedLines,
  showDayReplanSection, dayReplanCustomerCount, dayReplanImpactLines, dayReplanLines, highWasteLines, morningOpsNote, lightDayLines, sharedHours, splitDays, plannerPicks,
}) {
  const custWord = dayReplanCustomerCount === 1 ? 'customer' : 'customers';
  return [
    summaryLine,
    ...[...reasonLines, dayReplanStatusLine, gpsRealityLine, projectedLateLine, ...planLines].filter(Boolean),
    '',
    `Bugs & Issues (${issueCount}):`,
    ...(issues.length ? issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.text}`) : ['- None found.']),
    ...(manualOverlaps.length ? ['', `Today / Staff-Locked Overlaps — Needs Person (${manualOverlaps.length}):`, ...manualOverlaps.map((l) => `- ${l}`)] : []),
    ...(unappliedOverlapLines.length ? ['', `Double-Booking Fixes Not Applied — Needs Person (${unappliedOverlapLines.length}):`, ...unappliedOverlapLines.map((l) => `- ${l}`)] : []),
    ...(protectedHolds.length ? ['', `Protected / Held by Proofreader (${protectedHolds.length}):`, ...protectedHolds.map((l) => `- ${l}`)] : []),
    ...(rainSkippedNote ? ['', rainSkippedNote] : []),
    '',
    `Moves Applied (${moveCount}):`,
    ...(moveLines.length ? moveLines.map((l) => `- ${l}`) : ['- No moves applied.']),
    ...retimedTextSection(retimedLines),
    ...(showDayReplanSection ? [
      '', `Visits moved overnight (${dayReplanCustomerCount} ${custWord}):`, ...dayReplanImpactLines,
      ...(dayReplanLines.length ? dayReplanLines.map((l) => `- ${l}`) : [`- ${dayReplanEmptyText(dayReplan, dayReplanStatusLine)}`]),
    ] : []),
    ...(highWasteLines.length ? ['', `High-Drive Upcoming Days (${highWasteLines.length}):`, ...highWasteLines.map((l) => `- ${l}`)] : []),
    ...picksTextSection(plannerPicks),
    ...lightDaysTextSection(lightDayLines),
    ...pairsTextSection({ sharedHours, splitDays }),
    ...(morningOpsNote ? ['', morningOpsNote] : []),
    '',
    `Dispatch board: ${adminPortalUrl()}/admin/dispatch`,
  ].join('\n');
}

function renderAuditHtml({
  summaryLine, reasonLines, planLines, dayReplanStatusLine, gpsRealityLine, projectedLateLine, dayReplan, issues, issueCount, manualOverlaps,
  unappliedOverlapLines, protectedHolds, rainSkippedNote, moveCount, moveLines, retimedLines,
  showDayReplanSection, dayReplanCustomerCount, dayReplanImpactLines, dayReplanLines, highWasteLines, morningOpsNote, lightDayLines, sharedHours, splitDays, plannerPicks,
}) {
  const issueList = issues.length
    ? `<ul>${issues.map((i) => `<li style="${i.severity === 'high' ? 'color:#b91c1c;font-weight:600;' : ''}">[${esc(i.severity.toUpperCase())}] ${esc(i.text)}</li>`).join('')}</ul>`
    : '<p>None found.</p>';
  const overlapSection = manualOverlaps.length
    ? [`<h3>Today / Staff-Locked Overlaps — Needs Person (${manualOverlaps.length})</h3>`, `<ul>${manualOverlaps.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  const unappliedSection = unappliedOverlapLines.length
    ? [`<h3>Double-Booking Fixes Not Applied — Needs Person (${unappliedOverlapLines.length})</h3>`, `<ul>${unappliedOverlapLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  const holdSection = protectedHolds.length
    ? [`<h3>Protected / Held by Proofreader (${protectedHolds.length})</h3>`, `<ul>${protectedHolds.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  const rainSkippedSection = rainSkippedNote ? [`<p>${esc(rainSkippedNote)}</p>`] : [];
  const moveList = moveLines.length
    ? `<ul>${moveLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
    : '<p>No moves applied.</p>';
  const custWord = dayReplanCustomerCount === 1 ? 'customer' : 'customers';
  const replanSection = showDayReplanSection ? [
    `<h3>Visits moved overnight (${dayReplanCustomerCount} ${custWord})</h3>`,
    ...dayReplanImpactLines.map((l) => `<p>${esc(l)}</p>`),
    dayReplanLines.length ? `<ul>${dayReplanLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : `<p>${esc(dayReplanEmptyText(dayReplan, dayReplanStatusLine))}</p>`,
  ] : [];
  const highWasteSection = highWasteLines.length
    ? [`<h3>High-Drive Upcoming Days (${highWasteLines.length})</h3>`, `<ul>${highWasteLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  return [
    `<p><strong>${esc(summaryLine)}</strong></p>`,
    ...reasonLines.map((line) => `<p>${esc(line)}</p>`),
    ...(dayReplanStatusLine ? [`<p><strong>${esc(dayReplanStatusLine)}</strong></p>`] : []),
    ...[gpsRealityLine, projectedLateLine, ...planLines].filter(Boolean).map((line) => `<p>${esc(line)}</p>`),
    `<h3>Bugs &amp; Issues (${issueCount})</h3>`,
    issueList,
    ...overlapSection,
    ...unappliedSection,
    ...holdSection,
    ...rainSkippedSection,
    `<h3>Moves Applied (${moveCount})</h3>`,
    moveList,
    ...retimedHtmlSection(retimedLines),
    ...replanSection,
    ...highWasteSection,
    ...picksHtmlSection(plannerPicks, esc),
    ...lightDaysHtmlSection(lightDayLines, esc),
    ...pairsHtmlSection({ sharedHours, splitDays }, esc),
    ...(morningOpsNote ? [`<p style="font-size:13px;color:#475569;">${esc(morningOpsNote)}</p>`] : []),
    `<p><a href="${esc(adminPortalUrl())}/admin/dispatch">Open Dispatch Board</a></p>`,
  ].join('\n');
}

function composeNightlyAuditEmail(data) {
  const normalizedData = { ...data, overlaps: dedupeOverlaps(data.overlaps) };
  const issues = buildIssuesList(normalizedData);
  const issueCount = issues.length;
  const highCount = issues.filter((i) => i.severity === 'high').length;
  const { manualOverlaps, protectedHolds, rainSkippedNote } = buildInformationalSections(normalizedData);
  const moves = data.moves || [];
  const { netMin, measuredCount, totalCount } = summarizeDriveSavings(moves);
  const estDollars = Math.round(netMin * DRIVE_DOLLARS_PER_MIN);
  const moveCount = moves.length;
  const { finalStarts, retimed } = splitRepackMoves(moves, data.repackMoves, customerLabel);
  const retimedLines = retimed.map((r) => `${r.label}: ${fmtShortDate(r.new_scheduled_date)}, ${fmtTime(r.old_window_start)} → ${fmtTime(r.new_window_start)}.`);
  const subject = formatAuditSubject({ todayEt: data.todayEt, issueCount, highCount, moveCount, netMin, estDollars, measuredCount, totalCount });
  const summaryLine = formatSummaryLine(data, { moveCount, retimedCount: retimed.length, netMin, estDollars, measuredCount, totalCount });
  const moveLines = moves.map((m) => (
    `${customerLabel(m)} (${m.service_type || 'Visit'}): ${fmtDate(m.old_scheduled_date)} ${fmtTime(m.old_window_start)} → ${fmtDate(m.new_scheduled_date)} ${fmtTime(finalStarts.get(m) || m.new_window_start)} (${formatMoveDetail(m)}).`
  ));
  const dayReplan = data.dayReplan || null;
  const dayReplanStatusLine = formatDayReplanStatusLine(dayReplan);
  const gpsRealityLine = formatGpsRealityLine(data.yesterdayGps);
  const projectedLateLine = formatProjectedLateLine(data.projectedLateDays);
  const dayReplanLines = dayReplan?.appliedLines || data.dayReplanLines || [];
  const dayReplanCustomerCount = dayReplan?.appliedCustomerCount ?? dayReplanLines.length;
  const dayReplanImpactLines = dayReplan?.impact?.lines || [];
  const unappliedOverlapLines = dayReplan?.unappliedOverlapLines || [];
  const highWasteLines = formatHighWasteLines(dayReplan);
  const showDayReplanSection = Boolean(dayReplanLines.length > 0 || (dayReplan && dayReplan.status !== 'off'));
  const sections = {
    summaryLine, reasonLines: [formatSkipLine(data), formatStayLine(data)].filter(Boolean), planLines: [...formatPickerLines(data.pickerCheck, { label: customerLabel, day: fmtShortDate, time: fmtTime }), formatPlannerLine(data.planner), formatPayoffLine(data.movePayoff, { label: customerLabel, day: fmtShortDate })], dayReplanStatusLine, gpsRealityLine, projectedLateLine, dayReplan, issues, issueCount, manualOverlaps,
    unappliedOverlapLines, protectedHolds, rainSkippedNote, moveCount, moveLines, retimedLines,
    showDayReplanSection, dayReplanCustomerCount, dayReplanImpactLines, dayReplanLines, highWasteLines,
    morningOpsNote: data.morningOpsNote, lightDayLines: data.lightDayLines,
    sharedHours: data.sharedHours, splitDays: data.splitDays, plannerPicks: pickLines(data.planner, { label: customerLabel, day: fmtShortDate }),
  };
  return {
    subject, text: renderAuditText(sections), html: renderAuditHtml(sections),
    issues, issueCount, highCount, manualOverlaps, protectedHolds, rainSkippedNote, moveCount,
    dayReplanStatusLine, gpsRealityLine, projectedLateLine, dayReplanLines, dayReplanCustomerCount, dayReplanImpactLines,
    unappliedOverlapLines, highWasteLines,
    measuredMoveCount: measuredCount, netMin, estDollars,
  };
}

const AUDIT_ISSUES_DEDUPE_PREFIX = 'auto-dispatch-audit-issues:';

function isPersistedBell(created) {
  const row = created && created.notification ? created.notification : created;
  return Boolean(row && !row.suppressed && row.id && !row.done_at);
}

async function notifyOnHighIssues(composed, todayEt, raiseAlertFn, opts) {
  let raisedToday = false;
  if (composed.highCount > 0) {
    const raise = raiseAlertFn || require('../admin-alert-compose').raiseAdminAlert;
    try {
      const created = await raise(
        'ops_digest',
        {
          area: 'Schedule',
          action: 'Auto-dispatch found issues',
          why: `${composed.highCount} high-severity issue${composed.highCount === 1 ? '' : 's'} found in the nightly dispatch run.`,
          severity: 'needs-you',
          who: 'either',
          subject: { type: 'check', id: `auto-dispatch-audit:${todayEt}` },
          doneWhen: 'issues_reviewed',
          link: '/admin/dispatch',
        },
        {
          bell: true,
          detail: composed.text,
          dedupeKey: `${AUDIT_ISSUES_DEDUPE_PREFIX}${todayEt}`,
          refreshOnDedupe: true,
        },
      );
      if (!isPersistedBell(created)) return false;
      raisedToday = true;
    } catch (err) {
      logger.warn(`[auto-dispatch-audit] admin alert failed (${err.code || 'error'})`);
      return false;
    }
  }
  const o = opts || {};
  const conn = o.conn || db;
  const keepToday = composed.highCount > 0;
  if (o.supersedePriorAlerts) {
    await o.supersedePriorAlerts(conn, todayEt, { keepToday });
  } else if (!raiseAlertFn || o.hasExplicitDb) {
    await supersedePriorAuditIssueBells(conn, todayEt, { keepToday });
  }
  return raisedToday;
}

// Supersede older open auto-dispatch-audit-issues:* bells so nightly runs never
// stack duplicate issue cards (on issue runs, closes strictly earlier dates; on
// clean runs, closes today and earlier dates). Lexicographic date fence prevents
// a delayed rerun from closing a newer day's bell.
async function supersedePriorAuditIssueBells(conn, todayEt, { keepToday = false } = {}) {
  try {
    const { doneColumns, openToCloser } = require('../notification-service')._private;
    const todayKey = `${AUDIT_ISSUES_DEDUPE_PREFIX}${todayEt}`;
    const cmp = keepToday ? '<' : '<=';
    const resolution = keepToday
      ? 'Superseded by a newer nightly auto-dispatch audit alert'
      : 'Nightly auto-dispatch audit ran clean';
    return await openToCloser(conn('notifications')
      .where({ recipient_type: 'admin', category: 'ops_digest' })
      .whereRaw("starts_with(COALESCE(metadata->>'dedupeKey', ''), ?)", [AUDIT_ISSUES_DEDUPE_PREFIX])
      .whereRaw(`COALESCE(metadata->>'dedupeKey', '') ${cmp} ?`, [todayKey]), 'auto-dispatch')
      .update(doneColumns({ by: 'auto-dispatch', resolution, keepExisting: true, conn }));
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] prior alert supersede failed (${err.code || err.name || 'error'})`);
    return 0;
  }
}

/**
 * One log line with each issue's type, severity and date (and, for a split pair, why bunching left it), so an audit can be read from the logs. Never the issue's
 * text: it names the customer.
 */
function logIssueTypes({ issues }, todayEt) {
  if (!issues.length) return;
  const items = issues.map((i) => ({ type: i.type || 'other', severity: i.severity, date: i.date || null, ...(i.why ? { why: i.why } : {}) }));
  logger.info(`[auto-dispatch-audit] issues ${todayEt}: ${items.length} ${JSON.stringify(items)}`);
}

async function deliverAuditEmail({ composed, to, mailer }) {
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.warn('[auto-dispatch-audit] mailer not configured — skipping email send');
    return { skipped: 'unconfigured', ...composed };
  }
  if (!isInternalEmailRecipient(to)) {
    logger.warn('[auto-dispatch-audit] recipient is not an internal address — skipping send');
    return { skipped: 'recipient', ...composed };
  }
  try {
    await mailer.sendOne({
      to,
      fromEmail: fromEmail(),
      fromName: FROM_NAME,
      subject: composed.subject,
      html: composed.html,
      text: composed.text,
      categories: ['ops', 'auto-dispatch-audit'],
      suppressErrorLog: true,
    });
    return { sent: true, ...composed };
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 'network';
    const category = err?.code || err?.name || 'send_error';
    logger.error(`[auto-dispatch-audit] send failed (status ${status}, ${category})`);
    return { sent: false, error: true, ...composed };
  }
}

async function runAutoDispatchAuditEmail(opts = {}) {
  const conn = opts.db || db;
  const nowDate = opts.nowDate || new Date();
  const todayEt = etDateString(nowDate);

  if (!opts.force && await (opts.alreadySentToday || alreadySentToday)(conn, todayEt)) {
    return { skipped: 'already_sent', todayEt };
  }

  let data;
  try {
    data = await (opts.loadData || loadNightAuditData)(conn, nowDate);
  } catch (err) {
    logger.error(`[auto-dispatch-audit] query failed (${err.code || err.name || 'error'})`);
    return { skipped: 'query_failed', error: true };
  }

  // Match catch-up.js FINISHED_STATUSES: if the 4:10 AM run is missing,
  // still running, or hard-failed, the 5:00 AM catch-up will retry it — defer
  // the 4:40 AM chained audit email so the 5:15 AM tick sends the definitive report.
  if (!opts.isCatchUpTick && (!data.run || !FINISHED_STATUSES.includes(data.run.status))) {
    logger.info(`[auto-dispatch-audit] deferring to catch-up tick (run ${data.run ? data.run.status : 'missing'})`);
    return { skipped: 'waiting_for_catchup', todayEt };
  }

  // The night's moves are saved by now, so the picker check and the planner look at the final schedule.
  data.pickerCheck = await runPickerCheck(conn, nowDate, opts.pickerCheck);
  data.planner = await runPlannerPreview(nowDate, { run: opts.runPlanner });
  data.movePayoff = await loadMovePayoff(conn, nowDate, { savedMinutes: driveSavedMinutes });
  const composed = composeNightlyAuditEmail(data);
  logIssueTypes(composed, todayEt);
  logSkipReasons(data, todayEt);
  logStayReasons(data, todayEt);
  logPickerCheck(data.pickerCheck, todayEt);
  logMovePayoff(data.movePayoff, todayEt);

  if (auditDisabled()) {
    logger.info(`[auto-dispatch-audit] disabled — would send "${composed.subject}"`);
    return { skipped: 'disabled', ...composed };
  }

  await notifyOnHighIssues(composed, todayEt, opts.raiseAdminAlert, {
    conn,
    hasExplicitDb: Boolean(opts.db),
    supersedePriorAlerts: opts.supersedePriorAlerts,
  });

  const delivery = await deliverAuditEmail({
    composed,
    to: opts.to || auditEmail(),
    mailer: opts.sendgrid || sendgrid,
  });
  if (!delivery.sent) return delivery;

  await (opts.stampSentToday || stampSentToday)(conn, nowDate);
  logger.info(`[auto-dispatch-audit] sent: ${composed.subject}`);
  return delivery;
}

module.exports = {
  SEND_MARKER_KEY,
  runAutoDispatchAuditEmail,
  isApprovedSharedOverlap,
  _private: {
    composeNightlyAuditEmail,
    buildIssuesList,
    buildProtectedMoveIssues,
    detectProtectedMoves,
    buildInformationalSections,
    buildRainIssues,
    extractRainBlocks,
    classifyRainBlock,
    isTodayOrLockedOverlap,
    formatMoveDetail,
    driveSavedMinutes,
    summarizeDriveSavings,
    sumNetDriveMinutes,
    isApprovedSharedOverlap,
    dedupeOverlaps,
    findScheduledOverlaps,
    queryScheduledOverlaps,
    loadDayReplanAuditData,
    loadYesterdayGpsSummary,
    formatGpsRealityLine,
    computeProjectedLateDays,
    formatProjectedLateLine,
    formatPackGainTag,
    buildUnplannableDayIssues,
    buildDoubleMoveIssues,
    buildUnsureHoldIssues,
    extractUnplannablePlans,
    extractHighWasteDays,
    summarizeDayReplanImpact,
    formatDayReplanStatusLine,
    loadNightAuditData,
    notifyOnHighIssues,
    supersedePriorAuditIssueBells,
  },
};
