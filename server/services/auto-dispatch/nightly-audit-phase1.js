'use strict';

/**
 * Phase 1 audit visibility helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString, diffDateOnlyDays } = require('../../utils/date-only');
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

function formatBlockTag(p1, baseNow) {
  const gainMin = finiteNum(p1.gainMin);
  const biggest = finiteNum(p1.packed?.biggestMin);
  if (!(biggest > 0)) return null;
  const slots = finiteNum(p1.packed?.slots);
  const nowSlots = finiteNum(baseNow?.slots ?? p1.now?.slots);
  if (gainMin > 0) {
    const delta = slots != null && nowSlots != null ? slots - nowSlots : 0;
    const deltaTag = delta > 0 ? `, +${delta} ${delta === 1 ? 'slot' : 'slots'}` : '';
    return `widens open block +${Math.round(gainMin)}m to ${Math.round(biggest)}m${deltaTag}`;
  }
  const slotTag = slots > 0 ? ` / ${slots} ${slots === 1 ? 'slot' : 'slots'}` : '';
  return `leaves ${Math.round(biggest)}-min open block${slotTag}`;
}

function formatPackGainTag(plan) {
  if (plan?.reason !== 'packed') return null;
  const cg = parseJsonObj(plan.close_gaps);
  const p1 = cg?.p1;
  if (!p1) return null;
  const bits = [];
  const endSaved = finiteNum(p1.endSavedMin);
  if (endSaved > 0) bits.push(`finishes ${formatHoursMins(endSaved)} earlier`);
  const blockTag = formatBlockTag(p1, cg.now);
  if (blockTag) bits.push(blockTag);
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

/** Accepted plans the writer refused to save. Double-booking repairs are listed in their own section. */
function extractRefusedPlans(allPlans = []) {
  return newestPlanByTechDate(allPlans).filter((p) => (
    p.accepted === true && p.mode === 'apply' && p.reason !== 'overlap_cleared'
      && !['applied', 'failed', 'rolled_back'].includes(p.apply_status)
  ));
}

function fmtClockMin(min) {
  const h = Math.floor(min / 60) % 24;
  const mm = Math.round(min % 60);
  return `${h % 12 || 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

function refusedPlanFigures(p) {
  const bits = [];
  const [driveNow, drivePlan] = [finiteNum(p.current_drive_min), finiteNum(p.planned_drive_min)];
  if (driveNow != null && drivePlan != null) bits.push(`~${Math.round(driveNow)} to ~${Math.round(drivePlan)} est. drive min`);
  const [endNow, endPlan] = [finiteNum(p.current_end_min), finiteNum(p.planned_end_min)];
  if (endNow != null && endPlan != null && endPlan < endNow) bits.push(`done by ${fmtClockMin(endPlan)} instead of ${fmtClockMin(endNow)}`);
  return bits.length ? ` (${bits.join(', ')})` : '';
}

const REFUSED_PLAN_WHAT = { packed: 'tighter schedule', same_home_joined: 'plan to put same-home visits back to back' };
const refusedPlanWhat = (p) => REFUSED_PLAN_WHAT[p.reason] || 'shorter route';

function buildRefusedPlanIssues(dayReplan, formatReason) {
  return (dayReplan?.refusedPlans || []).map((p) => ({
    type: 'plan_not_saved',
    date: fmtDate(p.service_date),
    severity: 'medium',
    text: `${fmtShortDate(p.service_date)}: a ${refusedPlanWhat(p)} was found but not saved${refusedPlanFigures(p)}. Reason: ${formatReason(p.apply_reason)}.`,
  }));
}

/** ", 1 shorter route not saved" for the status line, or '' when every plan was saved. */
function formatRefusedPlanTag(dayReplan) {
  const refused = dayReplan?.refusedPlans || [];
  if (!refused.length) return '';
  const kinds = new Set(refused.map((p) => p.reason));
  const plural = refused.length === 1 ? '' : 's';
  if (kinds.size === 1 && kinds.has('same_home_joined')) return `, ${refused.length} same-home plan${plural} not saved`;
  const what = kinds.size === 1 && kinds.has('packed') ? 'tighter schedule' : 'shorter route';
  return `, ${refused.length} ${what}${plural} not saved`;
}

const timeMs = (val) => (val == null ? NaN : new Date(val).getTime());

/** A move's audit row lands seconds after the re-times it wrote; an office-started run the same day has no move here. */
const REPACK_AUDIT_LAG_MS = 10 * 60 * 1000;
function wroteRepackRow(move, row) {
  const lag = timeMs(move.created_at) - timeMs(row.pre_move_at);
  return lag >= 0 && lag <= REPACK_AUDIT_LAG_MS
    && fmtDate(move.new_scheduled_date) === fmtDate(row.new_scheduled_date)
    && (move.constraints_checked?.full_day_repack?.shifted_neighbor_ids || []).map(String).includes(String(row.scheduled_service_id));
}

/**
 * Splits the same-night hour changes written on a landing day: one for a visit this run moved there becomes that move's
 * final hour; the rest are the other stops those moves re-timed (wroteRepackRow), one entry per customer and span.
 */
function splitRepackMoves(moves = [], repackMoves = [], customerLabelFn = defaultLabel) {
  const finalStarts = new Map();
  const others = new Map();
  const rows = repackMoves.filter((r) => moves.some((m) => wroteRepackRow(m, r))).sort((a, b) => timeMs(a.pre_move_at) - timeMs(b.pre_move_at));
  for (const r of rows) {
    const id = String(r.scheduled_service_id);
    const date = fmtDate(r.new_scheduled_date);
    const own = moves.filter((m) => String(m.scheduled_service_id) === id && fmtDate(m.new_scheduled_date) === date
      && timeMs(m.created_at) <= timeMs(r.pre_move_at)).pop();
    if (own) {
      if (r.new_window_start) finalStarts.set(own, r.new_window_start);
      continue;
    }
    const key = `${id}|${date}`;
    others.set(key, { ...r, old_window_start: others.has(key) ? others.get(key).old_window_start : r.old_window_start });
  }
  const retimed = new Map();
  for (const r of others.values()) {
    if (r.old_window_start === r.new_window_start) continue;
    const span = `${fmtDate(r.new_scheduled_date)}|${r.old_window_start}|${r.new_window_start}`;
    const key = `${r.customer_id ?? r.scheduled_service_id}|${span}`;
    if (!retimed.has(key)) retimed.set(key, { ...r, label: customerLabelFn(r) });
  }
  return { finalStarts, retimed: [...retimed.values()] };
}

function extractHighWasteDays(allPlans = []) {
  const rows = [];
  for (const p of newestPlanByTechDate(allPlans)) {
    const stops = Number(p.stop_count || 0);
    const effectiveDrive = p.apply_status === 'applied' && finiteNum(p.planned_drive_min) != null
      ? finiteNum(p.planned_drive_min)
      : finiteNum(p.current_drive_min);
    if (stops < HIGH_WASTE_MIN_STOPS || effectiveDrive == null || effectiveDrive / stops <= HIGH_WASTE_MIN_PER_STOP) continue;
    rows.push({ date: fmtDate(p.service_date), stops, driveMin: Math.round(effectiveDrive), perStop: Math.round(effectiveDrive / stops) });
  }
  return rows.sort((a, b) => b.perStop - a.perStop).slice(0, 5);
}

function buildUnplannableDayIssues(dayReplan, todayEt) {
  return (dayReplan?.unplannablePlans || []).map((p) => {
    const dateStr = fmtDate(p.service_date);
    const lead = diffDateOnlyDays(todayEt, dateStr);
    const severity = lead != null && lead <= 3 ? 'high' : 'medium';
    const stops = Number(p.stop_count || 0);
    const drive = finiteNum(p.current_drive_min);
    const driveTag = drive != null ? `, ~${Math.round(drive)} est. drive min` : '';
    const msg = p.reason === 'search_budget_exceeded'
      ? `Overnight route re-plan hit its search cap on ${fmtShortDate(dateStr)} (${stops} stops${driveTag}) — review route order.`
      : `Overnight route re-plan found no feasible order on ${fmtShortDate(dateStr)} (${stops} stops${driveTag}) — check fixed windows or day load.`;
    return { type: 'day_not_plannable', date: dateStr, severity, text: msg };
  });
}

const moveDateOf = (m) => fmtDate(m.new_scheduled_date || m.new_date || m.old_scheduled_date || m.original_date);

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
      type: 'double_move',
      date: moveDateOf(m),
      severity: 'medium',
      text: `Same-night double-move: ${labelOf(m)} (${moveDateOf(m)}) was moved by both auto-dispatch and overnight route re-plan.`,
    });
  }
  return out;
}

const PAIRING_SAME_HOUSE_CODE = 'PAIRED_SAME_TECH_CO_VISIT';
const CACHEABLE_OR_KEPT_UNSURE = new Set(['model_unsure', 'record_incomplete', 'kept_unsure']);

function pairingKindOf(row) {
  const snap = parseJsonObj(row?.route_metrics_snapshot);
  const codes = snap?.candidate_score_breakdown?.reason_codes;
  return Array.isArray(codes) && codes.includes(PAIRING_SAME_HOUSE_CODE) ? 'same_house' : null;
}

function unreadItemKey(u) {
  if (!u || typeof u !== 'object') return String(u ?? '').trim().toLowerCase();
  return `${String(u.channel || '').trim().toLowerCase()}:${String(u.reason || '').trim().toLowerCase()}:${dateOnlyString(u.at) || ''}`;
}

function sortedUnreadItems(unread) {
  if (!Array.isArray(unread) || !unread.length) return [];
  return [...unread].sort((a, b) => unreadItemKey(a).localeCompare(unreadItemKey(b)));
}

function fullUnreadEvidenceKey(unread) {
  const parts = sortedUnreadItems(unread).map(unreadItemKey).filter(Boolean);
  return [...new Set(parts)].join(';');
}

const unsureCauseKey = (why, fullEvidence, entryId) => `${why}|ev:${fullEvidence}|en:${entryId || ''}`;

function baseUnsureGroupKey(entry, svcKey, multiQuestionSvcs = null) {
  if (entry.cust && entry.visitId != null && !multiQuestionSvcs?.has(svcKey)) {
    return `visit|${entry.cust}|${entry.oldDate}|${entry.visitId}|${entry.causeKey}`;
  }
  return `single|${svcKey}|${entry.newDate}|${entry.oldTechId || ''}|${entry.newTechId || ''}|${entry.pairKind || ''}|q:${entry.question || ''}|${entry.causeKey}`;
}

const strId = (v) => (v != null ? String(v) : null);

function toUnsureEntry(row, saved, idx) {
  const pr = parseJsonObj(row?.constraints_checked)?.proofreader || {};
  const sortedUnread = sortedUnreadItems(pr.unread);
  const evidence = formatUnreadEvidence(sortedUnread);
  const fullEvidence = fullUnreadEvidenceKey(sortedUnread);
  const why = pr.why || row.reason_description || 'record incomplete';
  const entryId = pr.entry_id || null;
  const question = pr.question ? String(pr.question).trim() : null;
  const reason = String(pr.reason || '').trim().replace(/\.$/, '');
  const svcKey = strId(row.scheduled_service_id) || `idx:${idx}`;
  return {
    row, why, rowWhy: why, evidence, fullEvidence, entryId, question, reason,
    causeKey: unsureCauseKey(why, fullEvidence, entryId),
    bestSave: saved,
    cust: strId(row.customer_id),
    visitId: strId(row.visit_id),
    propertyId: strId(row.property_id),
    oldDate: fmtDate(row.old_scheduled_date),
    newDate: fmtDate(row.new_scheduled_date),
    oldTechId: strId(row.old_technician_id),
    newTechId: strId(row.new_technician_id),
    pairKind: pairingKindOf(row),
    seenIds: new Set([svcKey]),
    svcKey,
    paired: false,
  };
}

const whyRank = (w) => (w === 'kept_unsure' ? 0 : 1);
const tieKey = (e) => `${e.svcKey}|${e.oldDate}|${e.newDate}|${e.oldTechId || ''}|${e.newTechId || ''}|${e.pairKind || ''}|${e.rowWhy}`;

function incomingBeatsTarget(target, incoming) {
  if (incoming.bestSave != null && target.bestSave == null) return true;
  if (incoming.bestSave == null && target.bestSave != null) return false;
  if (incoming.bestSave != null && incoming.bestSave !== target.bestSave) return incoming.bestSave > target.bestSave;
  if (whyRank(incoming.rowWhy) !== whyRank(target.rowWhy)) return whyRank(incoming.rowWhy) > whyRank(target.rowWhy);
  return tieKey(incoming) < tieKey(target);
}

function mergeEntryInto(target, incoming) {
  incoming.seenIds.forEach((id) => target.seenIds.add(id));
  const keepTargetCause = whyRank(target.why) > whyRank(incoming.why);
  const causeFields = {
    why: incoming.why, evidence: incoming.evidence, fullEvidence: incoming.fullEvidence,
    entryId: incoming.entryId, question: incoming.question, reason: incoming.reason, causeKey: incoming.causeKey,
  };
  if (incomingBeatsTarget(target, incoming)) {
    Object.assign(target, {
      bestSave: incoming.bestSave, row: incoming.row, rowWhy: incoming.rowWhy, svcKey: incoming.svcKey,
      oldDate: incoming.oldDate, newDate: incoming.newDate,
      oldTechId: incoming.oldTechId, newTechId: incoming.newTechId,
      pairKind: incoming.pairKind, propertyId: incoming.propertyId,
      ...(keepTargetCause ? {} : causeFields),
    });
  } else if (whyRank(incoming.why) > whyRank(target.why)) {
    Object.assign(target, causeFields);
  }
}

function retryQuestionKey(entry) {
  if (!entry.question || !CACHEABLE_OR_KEPT_UNSURE.has(entry.why)) return null;
  return `retry|${entry.svcKey}|q:${entry.question}|ev:${entry.fullEvidence}|en:${entry.entryId || ''}`;
}

function directedPairingKey(entry, reverse = false) {
  if (entry.entryId || !entry.cust || entry.pairKind !== 'same_house' || !entry.propertyId || !entry.oldTechId || !entry.newTechId) return null;
  if (entry.oldDate === '?' || entry.newDate === '?' || entry.oldDate === entry.newDate) return null;
  const [fromDate, toDate, fromTech, toTech] = reverse
    ? [entry.newDate, entry.oldDate, entry.newTechId, entry.oldTechId]
    : [entry.oldDate, entry.newDate, entry.oldTechId, entry.newTechId];
  return `same_house|${entry.cust}|${entry.propertyId}|${fromDate}|${toDate}|${fromTech}|${toTech}|${entry.causeKey}`;
}

function findUniqueReciprocalPartner(entry, byDir, consumed) {
  const dk = directedPairingKey(entry, false);
  const rk = directedPairingKey(entry, true);
  const fwd = dk ? byDir.get(dk) : null;
  const rev = rk ? byDir.get(rk) : null;
  if (fwd?.length !== 1 || rev?.length !== 1) return null;
  const partner = rev[0];
  const sharesService = [...entry.seenIds].some((id) => partner.seenIds.has(id));
  if (partner === entry || consumed.has(partner) || sharesService) return null;
  return partner;
}

function formatUnsureGroupIssue({ row, why, evidence, entryId, reason, bestSave, seenIds }, labelOf) {
  const extraCount = Math.max(0, (seenIds?.size || 1) - 1);
  const saveTag = bestSave > 0 ? `, ~${Math.round(bestSave)} min` : '';
  const extraTag = extraCount > 0 ? ` (+${extraCount} paired ${extraCount === 1 ? 'visit' : 'visits'})` : '';
  const detail = evidence ? `${why} (${evidence})` : (entryId ? `${why} (entry ${entryId})` : why);
  return {
    type: 'proofreader_unsure',
    date: fmtDate(row.old_scheduled_date),
    severity: 'low',
    text: `Proofreader held (unsure) ${labelOf(row)} (${fmtDate(row.old_scheduled_date)}${saveTag})${extraTag}: ${detail}${reason ? `. ${reason}` : ''}.`,
  };
}

function mergeUnambiguousReciprocalPairs(entries) {
  const byDir = new Map();
  for (const e of entries) {
    const dk = directedPairingKey(e, false);
    if (!dk) continue;
    if (!byDir.has(dk)) byDir.set(dk, []);
    byDir.get(dk).push(e);
  }
  const merged = [];
  const consumed = new Set();
  for (const e of entries) {
    if (consumed.has(e)) continue;
    const partner = findUniqueReciprocalPartner(e, byDir, consumed);
    if (partner) {
      mergeEntryInto(e, partner);
      consumed.add(partner);
    }
    consumed.add(e);
    merged.push(e);
  }
  return merged;
}

function findMultiQuestionServices(entries) {
  const qsBySvc = new Map();
  for (const e of entries) {
    if (!e.question) continue;
    if (!qsBySvc.has(e.svcKey)) qsBySvc.set(e.svcKey, new Set());
    qsBySvc.get(e.svcKey).add(e.question);
  }
  return new Set([...qsBySvc.entries()].filter(([, set]) => set.size > 1).map(([k]) => k));
}

function mergeEntryList(list) {
  const out = list[0];
  for (let i = 1; i < list.length; i += 1) mergeEntryInto(out, list[i]);
  return out;
}

function dedupeCachedRetries(entries) {
  const buckets = new Map();
  const passthrough = [];
  for (const e of entries) {
    const rk = retryQuestionKey(e);
    if (!rk) { passthrough.push(e); continue; }
    if (!buckets.has(rk)) buckets.set(rk, []);
    buckets.get(rk).push(e);
  }
  const out = [...passthrough];
  for (const list of buckets.values()) {
    const concrete = new Set(list.filter((e) => e.why !== 'kept_unsure').map((e) => e.why));
    if (concrete.size <= 1) {
      out.push(mergeEntryList(list));
      continue;
    }
    const byWhy = new Map();
    for (const e of list) {
      if (!byWhy.has(e.why)) byWhy.set(e.why, []);
      byWhy.get(e.why).push(e);
    }
    for (const sub of byWhy.values()) out.push(mergeEntryList(sub));
  }
  return out;
}

function buildUnsureHoldIssues(holds = [], { customerLabel, driveSavedMinutes } = {}) {
  const labelOf = customerLabel || defaultLabel;
  const rawEntries = [];
  holds.forEach((row, idx) => {
    if (row.reason_code === 'PROOFREADER_HOLD') return;
    rawEntries.push(toUnsureEntry(row, driveSavedMinutes ? driveSavedMinutes(row).minutes : null, idx));
  });
  const dedupedRetries = dedupeCachedRetries(rawEntries);
  const multiQuestionSvcs = findMultiQuestionServices(dedupedRetries);
  const baseGroups = new Map();
  for (const entry of dedupedRetries) {
    const key = baseUnsureGroupKey(entry, entry.svcKey, multiQuestionSvcs);
    const prev = baseGroups.get(key);
    if (prev) mergeEntryInto(prev, entry);
    else baseGroups.set(key, entry);
  }
  return mergeUnambiguousReciprocalPairs([...baseGroups.values()]).map((g) => formatUnsureGroupIssue(g, labelOf));
}

function physicalGpsKey(row) {
  const arrivalMs = row.gps_arrived_at ? new Date(row.gps_arrived_at).getTime() : NaN;
  const stop = Number.isFinite(arrivalMs) ? String(arrivalMs) : `group:${row.leg_group_key || row.scheduled_service_id || ''}`;
  return `${row.technician_id || ''}|${fmtDate(row.service_date)}|${stop}`;
}

function summarizePhysicalGpsRows(rows = [], dateStr) {
  const seenArrivals = new Set();
  const seenGroups = new Set();
  let matched = 0;
  let driveMin = 0;
  let driveMiles = 0;
  let milesKnown = 0;
  let missingMiles = 0;
  let onsiteMin = 0;
  for (const row of rows) {
    const arrivalKey = physicalGpsKey(row);
    if (!seenArrivals.has(arrivalKey)) {
      seenArrivals.add(arrivalKey);
      matched += 1;
      driveMin += Number(row.drive_minutes || 0);
      const miles = finiteNum(row.drive_miles);
      if (miles != null) { driveMiles += miles; milesKnown += 1; } else { missingMiles += 1; }
    }
    const groupKey = `${row.technician_id || ''}|${fmtDate(row.service_date)}|${row.leg_group_key || row.scheduled_service_id || arrivalKey}`;
    if (!seenGroups.has(groupKey)) {
      seenGroups.add(groupKey);
      onsiteMin += Number(row.gps_on_site_minutes || 0);
    }
  }
  if (matched <= 0) return null;
  return {
    date: dateStr,
    matched,
    driveMin: Math.round(driveMin),
    driveMiles: milesKnown > 0 ? Math.round(driveMiles * 10) / 10 : null,
    milesIncomplete: missingMiles > 0,
    onsiteMin: Math.round(onsiteMin),
  };
}

async function loadYesterdayGpsSummary(conn, nowDate) {
  try {
    const yesterdayEt = etDateString(addETDays(nowDate, -1));
    const rows = await conn('visit_gps_legs')
      .where('service_date', yesterdayEt)
      .whereNotNull('drive_minutes')
      .orderBy([{ column: 'gps_arrived_at', order: 'asc' }, { column: 'scheduled_service_id', order: 'asc' }])
      .select('scheduled_service_id', 'technician_id', 'service_date', 'gps_arrived_at', 'leg_group_key', 'drive_minutes', 'drive_miles', 'gps_on_site_minutes');
    return summarizePhysicalGpsRows(rows || [], yesterdayEt);
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] yesterday GPS summary skipped (${err.code || err.name || 'error'})`);
    return null;
  }
}

function formatGpsMilesTag(gps) {
  if (gps.driveMiles == null) return '';
  return gps.milesIncomplete ? ` (${gps.driveMiles}+ mi partial)` : ` (${gps.driveMiles} mi)`;
}

function formatGpsRealityLine(gps) {
  if (!gps || !(gps.matched > 0)) return null;
  const total = gps.driveMin + gps.onsiteMin;
  const pctTag = total > 0 ? ` · ${Math.round((gps.driveMin / total) * 100)}% windshield` : '';
  return `Yesterday's truck GPS (${fmtShortDate(gps.date)}): ${gps.matched} matched stops · ${gps.driveMin} min driving${formatGpsMilesTag(gps)} · ${gps.onsiteMin} min on-site${pctTag}.`;
}

const formatHighWasteLines = (dayReplan) => (dayReplan?.highWasteDays || []).map((d) => (
  `${fmtShortDate(d.date)}: ${d.stops} stops, ~${d.driveMin} est. drive min (~${d.perStop} min/stop).`
));

function groupMultiStopDays(scheduledStops, todayEt) {
  const byTechDate = new Map();
  for (const s of scheduledStops) {
    const dateStr = fmtDate(s?.scheduled_date);
    if (dateStr === '?' || (todayEt && dateStr < todayEt) || s.technician_id == null || !s.window_start) continue;
    const key = `${dateStr}|${s.technician_id}`;
    if (!byTechDate.has(key)) byTechDate.set(key, { date: dateStr, techId: s.technician_id, tech: s.tech || 'Tech', role: s.tech_role || null, stops: [] });
    byTechDate.get(key).stops.push(s);
  }
  return [...byTechDate.values()].filter((d) => d.stops.length >= 2);
}

/**
 * Late stops with no route number on a numbered day. The projection drives such a stop last, so its delay is replaced
 * by whatever is late with the day in the board's own order (effectiveDayOrder). Other late stops stay listed.
 */
function splitUnnumberedLate(dayStops, late, projectLate) {
  if (!dayStops.some((s) => s.route_order != null)) return { late, unnumbered: [] };
  const byId = new Map(dayStops.map((s) => [String(s.id), s]));
  const unnumberedIds = new Set(late.map((x) => String(x.id)).filter((id) => byId.get(id)?.route_order == null));
  if (!unnumberedIds.size) return { late, unnumbered: [] };
  const { effectiveDayOrder } = require('../route-reorder-window-fit');
  const reordered = effectiveDayOrder(dayStops).map((s, i) => ({ ...s, route_order: i + 1 }));
  const lateOnBoard = projectLate(reordered);
  const onBoard = new Set(lateOnBoard.map((x) => String(x.id)));
  const numberedLate = late.filter((x) => !unnumberedIds.has(String(x.id)) && !onBoard.has(String(x.id)));
  const unnumbered = new Map();
  for (const id of unnumberedIds) {
    const s = byId.get(id);
    unnumbered.set(`${s.customer_id ?? id}|${s.window_start}`, {
      customer: s.customer_name || 'Unknown customer', city: s.customer_city || null, windowStart: s.window_start,
    });
  }
  return { late: [...numberedLate, ...lateOnBoard], unnumbered: [...unnumbered.values()] };
}

function buildUnnumberedStopIssues(projectedLateDays = [], formatTime = String) {
  return (projectedLateDays || []).flatMap((d) => (d.unnumberedStops || []).map((s) => ({
    type: 'stop_without_route_number',
    date: fmtDate(d.date),
    severity: 'medium',
    text: `${fmtShortDate(d.date)} (${String(d.tech).split(' ')[0]}): the ${formatTime(s.windowStart)} stop for ${s.customer}${s.city ? ` (${s.city})` : ''} has no place in the route order, so some lists show it last.`,
  })));
}

async function computeProjectedLateDays(conn, scheduledStops = [], todayEt = null) {
  if (!Array.isArray(scheduledStops) || scheduledStops.length < 2) return [];
  const multiStopDays = groupMultiStopDays(scheduledStops, todayEt);
  if (!multiStopDays.length) return [];
  const { findProjectedLateStops } = require('../scheduling/shared-arrival-windows');
  const { loadTechStartPoints, homeFromMap } = require('../scheduling/tech-start-point');
  const { dayDepartureMinutes } = require('../scheduling/departure-time');
  const { loadDayBlocks, blocksForTechDate, toSimBlock } = require('../scheduling/day-blocks');
  try {
    const [techHomes, departureMin, blocks] = await Promise.all([
      loadTechStartPoints(conn, [...new Set(multiStopDays.map((d) => d.techId))]).catch(() => new Map()),
      dayDepartureMinutes(conn).catch(() => 8 * 60),
      loadDayBlocks(conn, { dates: [...new Set(multiStopDays.map((d) => d.date))] }).catch(() => []),
    ]);
    const out = [];
    for (const day of multiStopDays) {
      const origin = homeFromMap(techHomes, day.techId);
      const blockedIntervals = blocksForTechDate(blocks, day.techId, day.date).map(toSimBlock);
      const projectLate = (stops) => findProjectedLateStops(stops, { origin, departureMin, blockedIntervals, role: day.role });
      const allLate = projectLate(day.stops);
      if (!allLate.length) continue;
      const { late, unnumbered } = splitUnnumberedLate(day.stops, allLate, projectLate);
      out.push({
        date: day.date,
        techId: day.techId,
        tech: day.tech,
        lateCount: late.length,
        maxLateMin: Math.max(0, ...late.map((x) => x.lateMinutes)),
        unnumberedStops: unnumbered,
      });
    }
    return out.sort((a, b) => a.date.localeCompare(b.date) || String(a.tech).localeCompare(String(b.tech)));
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] projected late days skipped (${err.code || err.name || 'error'})`);
    return [];
  }
}

function formatProjectedLateLine(projectedLateDays = []) {
  const daysWithLateStops = Array.isArray(projectedLateDays) ? projectedLateDays.filter((d) => d.lateCount > 0) : [];
  if (!daysWithLateStops.length) return null;
  const shown = daysWithLateStops.slice(0, 5).map((d) => {
    const stopWord = d.lateCount === 1 ? 'stop' : 'stops';
    return `${fmtShortDate(d.date)} (${d.tech}: ${d.lateCount} ${stopWord} late, up to ${d.maxLateMin}m)`;
  });
  const extra = daysWithLateStops.length > 5 ? ` · +${daysWithLateStops.length - 5} more` : '';
  return `Projected late days (${daysWithLateStops.length}): ${shown.join(' · ')}${extra}.`;
}

module.exports = {
  fmtDate,
  fmtShortDate, formatPackGainTag, extractUnplannablePlans, extractHighWasteDays,
  buildUnplannableDayIssues, buildDoubleMoveIssues, buildUnsureHoldIssues,
  summarizePhysicalGpsRows, loadYesterdayGpsSummary, formatGpsRealityLine, formatHighWasteLines,
  computeProjectedLateDays, formatProjectedLateLine, buildUnnumberedStopIssues,
  newestPlanByTechDate, extractRefusedPlans, buildRefusedPlanIssues, formatRefusedPlanTag, splitRepackMoves,
};
