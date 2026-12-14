'use strict';

/**
 * Nightly Auto-Dispatch Audit Email & Non-Silent Failure Alert (owner 2026-12-04).
 *
 * Runs at 4:25 AM ET (with a 5:15 AM ET catch-up tick after the 5:00 AM
 * auto-dispatch catch-up). Reads today's auto-dispatch run, moves, errors,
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
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { toDateStr } = require('./dates');
const { heldSqlGuard } = require('../visit-hold');
const {
  sharedArrivalWindowsLive, isHardConflictRow, canShareHour, MAX_STOPS_PER_SHARED_HOUR,
} = require('../scheduling/shared-arrival-windows');
const { loadOwnerExceptionBrief, renderOwnerExceptionSection } = require('../owner-exception-brief');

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
  if (!m.old_window_start) {
    return deltaText ? `untimed visit placed; ${deltaText}` : 'untimed visit placed';
  }
  return deltaText || 'no drive figure';
}

function customerLabel(row) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
  return row.city ? `${name} (${row.city})` : name;
}

function isApprovedSharedOverlap(row, hourStopCounts = null) {
  if (!sharedArrivalWindowsLive()) return false;
  if (!row.start_a || !row.start_b || String(row.start_a) !== String(row.start_b)) return false;
  const hourKey = `${fmtDate(row.scheduled_date)}|${row.technician_id}|${String(row.start_a).slice(0, 5)}`;
  const hourCount = hourStopCounts ? (hourStopCounts.get(hourKey)?.size || 2) : Number(row.hour_stop_count || 2);
  if (hourCount > MAX_STOPS_PER_SHARED_HOUR) return false;
  const rowA = {
    id: row.id_a, technician_id: row.technician_id, visit_id: row.visit_id_a, status: row.status_a,
    window_start: row.start_a, window_end: row.end_a, estimated_duration_minutes: row.dur_a,
    service_type: row.svc_a, reservation_policy_version: row.rpv_a, held_at: row.held_a,
  };
  const rowB = {
    id: row.id_b, technician_id: row.technician_id, visit_id: row.visit_id_b, status: row.status_b,
    window_start: row.start_b, window_end: row.end_b, estimated_duration_minutes: row.dur_b,
    service_type: row.svc_b, reservation_policy_version: row.rpv_b, held_at: row.held_b,
  };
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

async function loadRunAuditActivity(conn, runIds, applyRunIds, earliestStart) {
  if (!runIds.length) {
    return { moves: [], failures: [], proofreaderHolds: [], rainBlocks: [], unexpectedSms: [] };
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
      'l.auto_dispatch_run_id', 'l.scheduled_service_id', 'l.action', 'l.reason_code', 'l.reason_description',
      'l.old_scheduled_date', 'l.old_window_start', 'l.new_scheduled_date', 'l.new_window_start',
      'l.route_metrics_snapshot', 'l.constraints_checked', 'l.error_message',
      'c.first_name', 'c.last_name', 'c.city', 'ss.service_type',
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

  return { moves, failures, proofreaderHolds, rainBlocks, unexpectedSms };
}

function queryScheduledOverlaps(conn, todayEt, horizonEnd) {
  return conn.raw(`
    SELECT a.scheduled_date, a.technician_id, t.name AS tech,
           a.id AS id_a, a.visit_id AS visit_id_a, a.status AS status_a,
           a.window_start AS start_a, a.window_end AS end_a, a.estimated_duration_minutes AS dur_a,
           a.service_type AS svc_a, a.reservation_policy_version AS rpv_a, a.held_at AS held_a, a.auto_dispatch_locked AS locked_a,
           ca.first_name || ' ' || ca.last_name AS cust_a,
           b.id AS id_b, b.visit_id AS visit_id_b, b.status AS status_b,
           b.window_start AS start_b, b.window_end AS end_b, b.estimated_duration_minutes AS dur_b,
           b.service_type AS svc_b, b.reservation_policy_version AS rpv_b, b.held_at AS held_b, b.auto_dispatch_locked AS locked_b,
           cb.first_name || ' ' || cb.last_name AS cust_b
    FROM scheduled_services a
    JOIN scheduled_services b
      ON a.scheduled_date = b.scheduled_date
     AND a.technician_id = b.technician_id
     AND a.id < b.id
     AND a.customer_id <> b.customer_id
     AND a.window_start IS NOT NULL AND b.window_start IS NOT NULL
     AND a.window_start < b.window_end AND b.window_start < a.window_end
    LEFT JOIN customers ca ON ca.id = a.customer_id
    LEFT JOIN customers cb ON cb.id = b.customer_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.scheduled_date BETWEEN ? AND ?
      AND a.status IN ('pending', 'confirmed')
      AND b.status IN ('pending', 'confirmed')
      ${heldSqlGuard('a')}
      ${heldSqlGuard('b')}
    ORDER BY a.scheduled_date, a.window_start
  `, [todayEt, horizonEnd]);
}

function querySplitSameHouseVisits(conn, todayEt, horizonEnd) {
  return conn.raw(`
    SELECT a.scheduled_date, t.name AS tech,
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

  const { moves, failures, proofreaderHolds, rainBlocks, unexpectedSms } = await loadRunAuditActivity(conn, runIds, applyRunIds, earliestStart);
  const overlapsRes = await queryScheduledOverlaps(conn, todayEt, horizonEnd);
  const splitVisitsRes = await querySplitSameHouseVisits(conn, todayEt, horizonEnd);

  const rawOverlaps = overlapsRes.rows || [];
  const hourStopCounts = buildHourStopCounts(rawOverlaps);
  const overlaps = rawOverlaps.filter((r) => !isApprovedSharedOverlap(r, hourStopCounts)).slice(0, 20);

  let ownerBrief = null;
  try {
    ownerBrief = await loadOwnerExceptionBrief(conn, nowDate);
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] owner exception brief query failed (${err.code || err.name || 'error'})`);
  }

  return {
    todayEt,
    run,
    moves,
    failures,
    proofreaderHolds,
    rainBlocks,
    unexpectedSms,
    overlaps,
    splitVisits: splitVisitsRes.rows || [],
    ownerBrief,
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
    return { severity, text: `Rain move blocked for ${customerLabel(row)} (wet ${wetDate}${dest}): ${rainBlockReason(row)}.` };
  }
  if (kind === 'last_night_no_dry') {
    return { severity: 'medium', text: `Wet outdoor stop stayed on ${wetDate} (final automatic rain check) for ${customerLabel(row)}: no dry date inside flex window.` };
  }
  if (kind === 'capacity') {
    return { severity: 'medium', text: `Rain move held for ${customerLabel(row)} (wet ${wetDate}): ${rainBlockReason(row)}.` };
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

function overlapLineText(o, tag = null) {
  const base = `Same-tech overlap on ${fmtDate(o.scheduled_date)} (${o.tech || 'Tech'}): ${o.cust_a} (${fmtTime(o.start_a)}) vs ${o.cust_b} (${fmtTime(o.start_b)})`;
  return tag ? `${base} (${tag}).` : `${base}.`;
}

function runStatusIssues(data) {
  if (!data.run) return [{ severity: 'high', text: `No auto-dispatch run recorded for ${data.todayEt}.` }];
  return data.run.status !== 'completed'
    ? [{ severity: 'high', text: `Run finished with status "${data.run.status}" (${data.run.total_failed || 0} failed).` }]
    : [];
}

const buildFailureIssues = (failures = []) => failures.map((f) => ({
  severity: 'high',
  text: `Move failed for ${customerLabel(f)} (${fmtDate(f.old_scheduled_date)} → ${fmtDate(f.new_scheduled_date)}): ${f.error_message || f.reason_description || 'unknown error'}`,
}));

const buildSplitIssues = (splitVisits = []) => splitVisits.map((sp) => ({
  severity: 'medium',
  text: `Split same-house visits on ${fmtDate(sp.scheduled_date)} (${sp.tech || 'Tech'}): ${sp.customer}${sp.city ? ` (${sp.city})` : ''} at ${fmtTime(sp.start_a)} and ${fmtTime(sp.start_b)} with another stop in between.`,
}));

const buildUnsureHoldIssues = (holds = []) => holds
  .filter((h) => h.reason_code !== 'PROOFREADER_HOLD')
  .map((h) => ({
    severity: 'low',
    text: `Proofreader held (unsure) ${customerLabel(h)} (${fmtDate(h.old_scheduled_date)}): ${h.constraints_checked?.proofreader?.why || h.reason_description || 'record incomplete'}.`,
  }));

function buildIssuesList(data) {
  const smsIssues = (data.unexpectedSms || []).map((s) => ({
    severity: 'high',
    text: `Unexpected customer SMS sent during auto-dispatch for ${customerLabel(s)}.`,
  }));
  const overlapIssues = (data.overlaps || [])
    .filter((o) => !isTodayOrLockedOverlap(o, data.todayEt))
    .map((o) => ({ severity: 'high', text: overlapLineText(o) }));
  return [
    ...runStatusIssues(data), ...buildFailureIssues(data.failures), ...smsIssues,
    ...overlapIssues, ...buildSplitIssues(data.splitVisits), ...buildRainIssues(data.rainBlocks),
    ...buildUnsureHoldIssues(data.proofreaderHolds),
  ];
}

function buildInformationalSections(data) {
  const manualOverlaps = (data.overlaps || [])
    .filter((o) => isTodayOrLockedOverlap(o, data.todayEt))
    .map((o) => overlapLineText(o, (data.todayEt && fmtDate(o.scheduled_date) === data.todayEt) ? 'today — needs person' : 'staff-locked — needs person'));
  const protectedHolds = (data.proofreaderHolds || [])
    .filter((h) => h.reason_code === 'PROOFREADER_HOLD')
    .map((h) => `Proofreader held (rule) ${customerLabel(h)} (${fmtDate(h.old_scheduled_date)}): ${h.constraints_checked?.proofreader?.why || h.reason_description || 'customer promise protected'}.`);
  const rainSkippedCount = (data.rainBlocks || []).filter((r) => classifyRainBlock(r) === 'benign').length;
  const rainSkippedNote = rainSkippedCount > 0
    ? `Rain moves skipped (schedule changed / grouped / guard): ${rainSkippedCount}.`
    : null;
  return { manualOverlaps, protectedHolds, rainSkippedNote };
}

function formatSavings({ netMin, estDollars, measuredCount, totalCount }, forSubject) {
  const base = `~${netMin} min (~$${estDollars})`;
  if (totalCount === 0) return forSubject ? `${base} saved` : base;
  if (measuredCount === 0) return forSubject ? 'drive savings unmeasured' : `n/a (${totalCount} unmeasured)`;
  if (measuredCount < totalCount) {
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

function formatSummaryLine(data, { moveCount, netMin, estDollars, measuredCount, totalCount }) {
  if (!data.run) return `No auto-dispatch run found for ${data.todayEt}.`;
  const durationSec = data.run.started_at && data.run.completed_at
    ? Math.round((new Date(data.run.completed_at) - new Date(data.run.started_at)) / 1000)
    : null;
  const durTag = durationSec != null ? ` (${durationSec}s)` : '';
  const savings = formatSavings({ netMin, estDollars, measuredCount, totalCount }, false);
  return `Run status: ${data.run.status}${durTag} · Evaluated: ${data.run.total_evaluated || 0} · Skipped: ${data.run.total_skipped || 0} · Moved: ${moveCount} · Failed: ${data.run.total_failed || 0} · Net drive saved: ${savings}.`;
}

function renderAuditText({ summaryLine, issues, issueCount, manualOverlaps, protectedHolds, rainSkippedNote, moveCount, moveLines, ownerSection }) {
  return [
    summaryLine,
    '',
    `Bugs & Issues (${issueCount}):`,
    ...(issues.length ? issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.text}`) : ['- None found.']),
    ...(manualOverlaps.length ? ['', `Today / Staff-Locked Overlaps — Needs Person (${manualOverlaps.length}):`, ...manualOverlaps.map((l) => `- ${l}`)] : []),
    ...(protectedHolds.length ? ['', `Protected / Held by Proofreader (${protectedHolds.length}):`, ...protectedHolds.map((l) => `- ${l}`)] : []),
    ...(rainSkippedNote ? ['', rainSkippedNote] : []),
    '',
    `Moves Applied (${moveCount}):`,
    ...(moveLines.length ? moveLines.map((l) => `- ${l}`) : ['- No moves applied.']),
    ...(ownerSection ? ['', ownerSection.text] : []),
    '',
    `Dispatch board: ${adminPortalUrl()}/admin/dispatch`,
  ].join('\n');
}

function renderAuditHtml({ summaryLine, issues, issueCount, manualOverlaps, protectedHolds, rainSkippedNote, moveCount, moveLines, ownerSection }) {
  const issueList = issues.length
    ? `<ul>${issues.map((i) => `<li style="${i.severity === 'high' ? 'color:#b91c1c;font-weight:600;' : ''}">[${esc(i.severity.toUpperCase())}] ${esc(i.text)}</li>`).join('')}</ul>`
    : '<p>None found.</p>';
  const overlapSection = manualOverlaps.length
    ? [`<h3>Today / Staff-Locked Overlaps — Needs Person (${manualOverlaps.length})</h3>`, `<ul>${manualOverlaps.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  const holdSection = protectedHolds.length
    ? [`<h3>Protected / Held by Proofreader (${protectedHolds.length})</h3>`, `<ul>${protectedHolds.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`]
    : [];
  const rainSkippedSection = rainSkippedNote ? [`<p>${esc(rainSkippedNote)}</p>`] : [];
  const moveList = moveLines.length
    ? `<ul>${moveLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
    : '<p>No moves applied.</p>';
  return [
    `<p><strong>${esc(summaryLine)}</strong></p>`,
    `<h3>Bugs &amp; Issues (${issueCount})</h3>`,
    issueList,
    ...overlapSection,
    ...holdSection,
    ...rainSkippedSection,
    `<h3>Moves Applied (${moveCount})</h3>`,
    moveList,
    ...(ownerSection ? [ownerSection.html] : []),
    `<p><a href="${esc(adminPortalUrl())}/admin/dispatch">Open Dispatch Board</a></p>`,
  ].join('\n');
}

function composeNightlyAuditEmail(data) {
  const issues = buildIssuesList(data);
  const issueCount = issues.length;
  const highCount = issues.filter((i) => i.severity === 'high').length;
  const { manualOverlaps, protectedHolds, rainSkippedNote } = buildInformationalSections(data);
  const moves = data.moves || [];
  const { netMin, measuredCount, totalCount } = summarizeDriveSavings(moves);
  const estDollars = Math.round(netMin * DRIVE_DOLLARS_PER_MIN);
  const moveCount = moves.length;
  const subject = formatAuditSubject({ todayEt: data.todayEt, issueCount, highCount, moveCount, netMin, estDollars, measuredCount, totalCount });
  const summaryLine = formatSummaryLine(data, { moveCount, netMin, estDollars, measuredCount, totalCount });
  const moveLines = moves.map((m) => (
    `${customerLabel(m)} (${m.service_type || 'Visit'}): ${fmtDate(m.old_scheduled_date)} ${fmtTime(m.old_window_start)} → ${fmtDate(m.new_scheduled_date)} ${fmtTime(m.new_window_start)} (${formatMoveDetail(m)}).`
  ));
  const ownerSection = renderOwnerExceptionSection(data.ownerBrief, adminPortalUrl());
  const sections = { summaryLine, issues, issueCount, manualOverlaps, protectedHolds, rainSkippedNote, moveCount, moveLines, ownerSection };
  return {
    subject, text: renderAuditText(sections), html: renderAuditHtml(sections),
    issues, issueCount, highCount, manualOverlaps, protectedHolds, rainSkippedNote, moveCount,
    measuredMoveCount: measuredCount, netMin, estDollars,
  };
}

async function notifyOnHighIssues(composed, todayEt, raiseAlertFn) {
  if (composed.highCount <= 0) return;
  const raise = raiseAlertFn || require('../admin-alert-compose').raiseAdminAlert;
  if (typeof raise !== 'function') return;
  try {
    await raise(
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
        dedupeKey: `auto-dispatch-audit-issues:${todayEt}`,
      },
    );
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] admin alert failed (${err.code || err.name || 'error'})`);
  }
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
  // the 4:25 AM audit email so the 5:15 AM tick sends the definitive report.
  if (!opts.isCatchUpTick && (!data.run || !FINISHED_STATUSES.includes(data.run.status))) {
    logger.info(`[auto-dispatch-audit] deferring to catch-up tick (run ${data.run ? data.run.status : 'missing'})`);
    return { skipped: 'waiting_for_catchup', todayEt };
  }

  const composed = composeNightlyAuditEmail(data);

  if (auditDisabled()) {
    logger.info(`[auto-dispatch-audit] disabled — would send "${composed.subject}"`);
    return { skipped: 'disabled', ...composed };
  }

  await notifyOnHighIssues(composed, todayEt, opts.raiseAdminAlert);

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
    loadNightAuditData,
    notifyOnHighIssues,
  },
};
