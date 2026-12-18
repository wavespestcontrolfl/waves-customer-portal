'use strict';

/**
 * Phase 1 audit visibility helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { toDateStr } = require('./dates');
const { _internals: { formatUnreadEvidence } } = require('./proofreader/nightly');

const UNPLANNABLE_REPLAN_REASONS = new Set(['no_feasible_order', 'search_budget_exceeded']);
const HIGH_WASTE_MIN_STOPS = 4;
const HIGH_WASTE_MIN_PER_STOP = 22;
const fmtDate = (val) => toDateStr(val) || '?';
const finiteNum = (val) => (val != null && val !== '' && Number.isFinite(Number(val)) ? Number(val) : null);
const defaultLabel = (r) => [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';

function fmtShortDate(val) {
  const iso = toDateStr(val);
  const d = iso ? new Date(`${iso}T12:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime())) return iso || '?';
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(d).replace(',', '');
}

function parseJsonObj(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val !== 'string') return null;
  try {
    const p = JSON.parse(val);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch { return null; }
}

function formatHoursMins(min) {
  const m = Math.round(Number(min) || 0);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function formatPackGainTag(plan) {
  if (plan?.reason !== 'packed') return null;
  const p1 = parseJsonObj(plan.close_gaps)?.p1;
  if (!p1) return null;
  const bits = [];
  const endSaved = finiteNum(p1.endSavedMin);
  if (endSaved > 0) bits.push(`finishes ${formatHoursMins(endSaved)} earlier`);
  const biggest = finiteNum(p1.packed?.biggestMin);
  const slots = finiteNum(p1.packed?.slots);
  if (biggest > 0) {
    const slotText = slots > 0 ? ` / ${slots} ${slots === 1 ? 'slot' : 'slots'}` : '';
    bits.push(`opens ${Math.round(biggest)}-min block${slotText}`);
  }
  return bits.length ? ` (${bits.join(', ')})` : null;
}

function newestPlanByTechDate(plans = []) {
  const latest = new Map();
  for (const p of plans) {
    const key = `${fmtDate(p.service_date)}|${p.technician_id || ''}`;
    const prev = latest.get(key);
    const pAt = p.created_at ? new Date(p.created_at).getTime() : 0;
    const prevAt = prev?.created_at ? new Date(prev.created_at).getTime() : -1;
    if (!prev || pAt >= prevAt) latest.set(key, p);
  }
  return [...latest.values()].sort((a, b) => fmtDate(a.service_date).localeCompare(fmtDate(b.service_date)));
}

function extractUnplannablePlans(allPlans = []) {
  return newestPlanByTechDate(allPlans).filter((p) => (
    p.accepted === false && UNPLANNABLE_REPLAN_REASONS.has(p.reason) && Number(p.stop_count || 0) >= 2
  ));
}

function extractHighWasteDays(allPlans = []) {
  const rows = [];
  for (const p of newestPlanByTechDate(allPlans)) {
    const stops = Number(p.stop_count || 0);
    const drive = finiteNum(p.current_drive_min);
    if (stops < HIGH_WASTE_MIN_STOPS || drive == null || drive / stops <= HIGH_WASTE_MIN_PER_STOP) continue;
    rows.push({ date: fmtDate(p.service_date), stops, driveMin: Math.round(drive), perStop: Math.round(drive / stops) });
  }
  return rows.sort((a, b) => b.perStop - a.perStop).slice(0, 5);
}

function daysBetweenDates(fromStr, toStr) {
  if (!fromStr || !toStr) return null;
  const a = Date.parse(`${fmtDate(fromStr)}T12:00:00Z`);
  const b = Date.parse(`${fmtDate(toStr)}T12:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? null : Math.round((b - a) / 86400000);
}

function buildUnplannableDayIssues(dayReplan, todayEt) {
  return (dayReplan?.unplannablePlans || []).map((p) => {
    const dateStr = fmtDate(p.service_date);
    const lead = daysBetweenDates(todayEt, dateStr);
    const severity = lead != null && lead <= 3 ? 'high' : 'medium';
    const stops = Number(p.stop_count || 0);
    const drive = finiteNum(p.current_drive_min);
    const driveTag = drive != null ? `, ~${Math.round(drive)} est. drive min` : '';
    const msg = p.reason === 'search_budget_exceeded'
      ? `Overnight route re-plan hit its search cap on ${fmtShortDate(dateStr)} (${stops} stops${driveTag}) — review route order.`
      : `Overnight route re-plan found no feasible order on ${fmtShortDate(dateStr)} (${stops} stops${driveTag}) — check fixed windows or day load.`;
    return { severity, text: msg };
  });
}

function buildDoubleMoveIssues(moves = [], dayReplan = null, customerLabelFn = null) {
  const replanIds = new Set((dayReplan?.appliedServiceIds || []).map(String));
  if (!replanIds.size) return [];
  const labelOf = customerLabelFn || defaultLabel;
  const seen = new Set();
  const out = [];
  for (const m of moves) {
    const id = m?.scheduled_service_id != null ? String(m.scheduled_service_id) : '';
    if (!id || seen.has(id) || !replanIds.has(id)) continue;
    seen.add(id);
    out.push({
      severity: 'medium',
      text: `Same-night double-move: ${labelOf(m)} (${fmtDate(m.new_scheduled_date || m.old_scheduled_date)}) was moved by both auto-dispatch and overnight route re-plan.`,
    });
  }
  return out;
}

function mergeUnsureGroup(groups, row, labelOf, saved) {
  const pr = row.constraints_checked?.proofreader || {};
  const evidence = formatUnreadEvidence(pr.unread);
  const why = pr.why || row.reason_description || 'record incomplete';
  const key = `${labelOf(row)}|${why}|${evidence || pr.entry_id || fmtDate(row.old_scheduled_date)}`;
  const prev = groups.get(key);
  if (!prev) {
    groups.set(key, { row, why, evidence, entryId: pr.entry_id || null, bestSave: saved, extraCount: 0 });
    return;
  }
  prev.extraCount += 1;
  if (saved != null && (prev.bestSave == null || saved > prev.bestSave)) {
    prev.bestSave = saved;
    prev.row = row;
  }
}

function formatUnsureGroupIssue({ row, why, evidence, entryId, bestSave, extraCount }, labelOf) {
  const saveTag = bestSave > 0 ? `, ~${Math.round(bestSave)} min` : '';
  const extraTag = extraCount > 0 ? ` (+${extraCount} paired ${extraCount === 1 ? 'visit' : 'visits'})` : '';
  const detail = evidence ? `${why} (${evidence})` : (entryId ? `${why} (entry ${entryId})` : why);
  return {
    severity: 'low',
    text: `Proofreader held (unsure) ${labelOf(row)} (${fmtDate(row.old_scheduled_date)}${saveTag})${extraTag}: ${detail}.`,
  };
}

function buildUnsureHoldIssues(holds = [], { customerLabel, driveSavedMinutes } = {}) {
  const labelOf = customerLabel || defaultLabel;
  const groups = new Map();
  for (const row of holds) {
    if (row.reason_code === 'PROOFREADER_HOLD') continue;
    mergeUnsureGroup(groups, row, labelOf, driveSavedMinutes ? driveSavedMinutes(row).minutes : null);
  }
  return [...groups.values()].map((g) => formatUnsureGroupIssue(g, labelOf));
}

async function loadYesterdayGpsSummary(conn, nowDate) {
  try {
    const yesterdayEt = etDateString(addETDays(nowDate, -1));
    const res = await conn.raw(`
      SELECT count(*) FILTER (WHERE drive_minutes IS NOT NULL)::int AS matched,
             coalesce(sum(drive_minutes), 0)::float AS drive_min,
             coalesce(sum(drive_miles), 0)::float AS drive_miles,
             coalesce(sum(gps_on_site_minutes), 0)::float AS onsite_min
      FROM visit_gps_legs WHERE service_date = ?`, [yesterdayEt]);
    const row = res?.rows?.[0];
    if (!row || Number(row.matched || 0) <= 0) return null;
    return {
      date: yesterdayEt,
      matched: Number(row.matched),
      driveMin: Math.round(Number(row.drive_min || 0)),
      driveMiles: Math.round(Number(row.drive_miles || 0) * 10) / 10,
      onsiteMin: Math.round(Number(row.onsite_min || 0)),
    };
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] yesterday GPS summary skipped (${err.code || err.name || 'error'})`);
    return null;
  }
}

function formatGpsRealityLine(gps) {
  if (!gps || !(gps.matched > 0)) return null;
  const total = gps.driveMin + gps.onsiteMin;
  const pctTag = total > 0 ? ` · ${Math.round((gps.driveMin / total) * 100)}% windshield` : '';
  return `Yesterday's truck GPS (${fmtShortDate(gps.date)}): ${gps.matched} matched stops · ${gps.driveMin} min driving (${gps.driveMiles} mi) · ${gps.onsiteMin} min on-site${pctTag}.`;
}

const formatHighWasteLines = (dayReplan) => (dayReplan?.highWasteDays || []).map((d) => (
  `${fmtShortDate(d.date)}: ${d.stops} stops, ~${d.driveMin} est. drive min (~${d.perStop} min/stop).`
));

module.exports = {
  formatPackGainTag, extractUnplannablePlans, extractHighWasteDays,
  buildUnplannableDayIssues, buildDoubleMoveIssues, buildUnsureHoldIssues,
  loadYesterdayGpsSummary, formatGpsRealityLine, formatHighWasteLines,
};
