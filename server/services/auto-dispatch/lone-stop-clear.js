/**
 * LONE-STOP DAY CLEARING PASS (owner 2026-12-21):
 * Runs AFTER pass 2 and BEFORE two-stop-clear to clear true 1-stop tech-days onto
 * active non-Sunday workdays when real Google roads confirm >= minDayMoveDriveSavingMinutes.
 * Looks LIGHT_DAY_MAX_DAYS_OUT days ahead (two-stop-clear.js).
 * Enforces broad source check (sole live/held/unassigned/completed/live-hold row),
 * narrow destination check (>= 1 assigned active stop for destination tech, non-Sunday,
 * non-wet, <= 480 min, >= 15 min margin, no pref/tech/workload regression), real Google
 * confirmation (fail closed), max 1 lone-stop clear per visit ever, single-run swap-loop
 * guards, two-stop-clear non-churn, proofreader, and full transactional TOCTOU/promise locks.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { autoDispatchSharedModelLive } = require('../../config/feature-gates');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const dayBlocks = require('../scheduling/day-blocks');
const { recordAuditEvent } = require('../audit-log');
const { SHIFT } = require('../scheduling/policy');
const { toDateStr } = require('./dates');
const { resolveGeo } = require('./geo');
const { rampFromMap } = require('../scheduling/tech-ramp');
const scoring = require('./scoring');
const moveRules = require('./move-rules');
const { isBounceBackDate } = require('./bounce-guard');
const { chainDriveMinutes, stopPlanningMinutes } = require('./route-model');
const candidateSlots = require('./candidate-slots');
const roadCheck = require('./road-check');
const rainTerm = require('./rain-term');
const twoStopClear = require('./two-stop-clear');
const audit = require('./audit');
const { applyAutoDispatchLoneStopMove } = require('./apply');

const { scoreAppointmentPlacement } = scoring;
const hhmmToMin = (...args) => scoring._internals.hhmmToMin(...args);
const cs = () => candidateSlots._internals || {};
const ts = () => twoStopClear._internals || {};
const techRamp = (run, techId) => rampFromMap(run && run.rampMinutes, techId);
const round2 = (v) => Math.round(v * 100) / 100;

const LONE_TOP_SLOTS = 12;
const MAX_LONE_BUCKETS_SCANNED = 25;
const LONE_STOP_CLEAR_ACTION = 'auto_dispatch.lone_stop_clear';

function loneClearFloor(config) {
  const floor = Number(config && config.minDayMoveDriveSavingMinutes) || 0;
  return floor > 0 ? floor : 0;
}

function isEnabled(config) {
  return Boolean(autoDispatchSharedModelLive() && config && config.roadCheckEnabled === true
    && loneClearFloor(config) > 0 && (Number(config.loneStopClearMaxPerRun) || 0) > 0);
}

function isEligibleEntry(service, evalResult) {
  return twoStopClear.isEligibleEntry(service, evalResult) && evalResult.pairProtected !== true;
}

function hasAssignedTechStop(destStops, techId) {
  return Array.isArray(destStops) && techId != null
    && destStops.some((s) => s && s.technician_id != null && String(s.technician_id) === String(techId));
}

function loneStopSourceDrive(stop, home, sourceDate, vanDepartureMin = SHIFT.startMinutes) {
  if (!stop || !stop.geo) return null;
  const date = sourceDate ? toDateStr(sourceDate) : toDateStr(stop.scheduled_date);
  const startMin = Number.isFinite(stop.startMin) ? stop.startMin : hhmmToMin(stop.window_start);
  if (!date || !Number.isFinite(startMin)) return null;
  const firstDepMin = ts().homeDepartureMin(home, stop.geo, startMin, vanDepartureMin);
  return {
    driveMinutes: round2(chainDriveMinutes([stop.geo], home)),
    roadLegs: {
      date, firstDepMin, firstStartMin: startMin,
      firstDurationMin: stop.minutes || stopPlanningMinutes(stop), home, stop: stop.geo,
    },
  };
}

function loneCandidateNoRegression(currentScore, sc) {
  return moveRules.ownPreferenceScore(sc) >= moveRules.ownPreferenceScore(currentScore)
    && (Number(sc.technician_score) || 0) >= (Number(currentScore.technician_score) || 0)
    && (Number(sc.workload_score) || 0) >= (Number(currentScore.workload_score) || 0);
}

function loneCandidateDateTechOk({ service, cand, sourceDate, config, clearedSourceDays }) {
  const destDate = toDateStr(cand.date);
  if (!destDate || destDate === sourceDate || moveRules.isSundayDate(destDate)) return false;
  if (config.keepTech === true && String(cand.technician_id) !== String(service.technician_id || '')) return false;
  return !clearedSourceDays || !clearedSourceDays.has(ts().techDayKey(cand.technician_id, destDate));
}

function loneCandidatePlacementOk(args) {
  const { current, cand, ctx, config } = args;
  if (!cand || cand.past_cap || !cand.technician_id || !moveRules.isDayMove(current, cand)) return false;
  if (!loneCandidateDateTechOk(args)) return false;
  if (isBounceBackDate(ctx.recentLeftDates, toDateStr(cand.date)) || moveRules.arrivalMarginTooTight({ cand, forced: false })) return false;
  return config.roadCheckEnabled !== true || Boolean(cand[roadCheck.ROAD_LEGS]);
}

function loneCandidateAdmissible(args) {
  return loneCandidatePlacementOk(args) && loneCandidateNoRegression(args.currentScore, args.sc);
}

function filterLoneCandidates({ service, current, currentScore, candidates, prefs, ctx, sourceDate, config, clearedSourceDays }) {
  const scoreCtx = { currentTechnicianId: service.technician_id, changeCount: service.auto_dispatch_change_count || 0 };
  const rows = [];
  for (let i = 0; i < (candidates || []).length; i += 1) {
    const cand = candidates[i];
    const sc = scoreAppointmentPlacement(cand, prefs, scoreCtx);
    if (!loneCandidateAdmissible({ service, current, currentScore, cand, sc, sourceDate, ctx, config, clearedSourceDays })) continue;
    rows.push({ cand, sc, gain: moveRules.moveGain({ service, current, cand, currentScore, candScore: sc }), index: i, detour: Number(cand.detour_minutes) || 0 });
  }
  rows.sort((a, b) => a.detour - b.detour || b.gain - a.gain || a.index - b.index);
  return rows.slice(0, LONE_TOP_SLOTS);
}

function liveLoneRowShapeOk(row, service, techId) {
  if (!row || String(row.id) !== String(service.id)) return false;
  if (!ts().LIVE_PAIR_STATUSES.has(String(row.status)) || row.visit_id != null || !row.window_start) return false;
  return String(row.technician_id || '') === String(techId)
    && Boolean(service.customer_id) && String(row.customer_id || '') === String(service.customer_id);
}

function liveLoneRowValid(rows, service, techId, expectedRouteOrder) {
  if (!Array.isArray(rows) || rows.length !== 1 || !liveLoneRowShapeOk(rows[0], service, techId)) return null;
  const routeOrder = rows[0].route_order ?? null;
  return expectedRouteOrder !== undefined && routeOrder !== expectedRouteOrder ? null : { routeOrder };
}

async function techDayHasLocatedBlock(dbc, techId, dateStr) {
  const blocks = await dayBlocks.loadDayBlocks(dbc, { date: dateStr, technicianId: techId });
  return dayBlocks.blocksForTechDate(blocks, techId, dateStr).some(dayBlocks.hasBlockCoords);
}

async function verifyExactOneStopDay(dbc, entry, { expectedRouteOrder = undefined } = {}) {
  const service = entry && entry.service;
  const techId = service && service.technician_id;
  const sourceDate = toDateStr(service && service.scheduled_date);
  if (!techId || !sourceDate || service.visit_id != null || !service.window_start || !service.customer_id) return null;
  const rows = await dbc('scheduled_services')
    .where({ scheduled_date: sourceDate })
    .where((q) => q.where('technician_id', techId).orWhereNull('technician_id'))
    .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES)
    .where(bookedVisitOrLiveHold)
    .select('id', 'technician_id', 'customer_id', 'route_order', 'status', 'visit_id', 'window_start');
  const checked = liveLoneRowValid(rows, service, techId, expectedRouteOrder);
  if (!checked || await techDayHasLocatedBlock(dbc, techId, sourceDate)) return null;
  return { techId, sourceDate, ...checked };
}

async function recordLoneStopClearMarkerInTrx(trx, { serviceId, runId, sourceDate, newDate }) {
  await recordAuditEvent({
    actor_type: 'system', action: LONE_STOP_CLEAR_ACTION, resource_type: 'scheduled_service', resource_id: serviceId,
    metadata: { auto_dispatch_run_id: runId || null, source_date: sourceDate, new_date: newDate }, critical: true, trx,
  });
}

async function loadPriorLoneStopClearIds(dbc, serviceIds) {
  const ids = [...new Set((serviceIds || []).filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const rows = await dbc('audit_log').where({ resource_type: 'scheduled_service', action: LONE_STOP_CLEAR_ACTION })
    .whereIn('resource_id', ids).select('resource_id');
  return new Set((rows || []).map((r) => String(r.resource_id)));
}

async function verifyLoneDestInTrx(trx, destExpected, excludeIds) {
  if (!destExpected) return false;
  const rows = await cs().loadDayStopRows(trx, { technicianIds: [destExpected.techId], dates: [destExpected.date], excludeIds });
  if (!hasAssignedTechStop(rows, destExpected.techId) || ts().routeSignatureOf(rows) !== destExpected.signature) return false;
  return !(await techDayHasLocatedBlock(trx, destExpected.techId, destExpected.date));
}

function groupLoneCandidateBuckets(pairEligible, quarantinedIds, claimedIds, priorLoneStopIds, today = null) {
  const buckets = new Map();
  for (const entry of pairEligible.values()) {
    const id = String(entry.service.id);
    if ((quarantinedIds && quarantinedIds.has(id)) || (claimedIds && claimedIds.has(id))) continue;
    if (!isEligibleEntry(entry.service, entry.evalResult)) continue;
    if (!twoStopClear.inLightDayWindow(entry.service.scheduled_date, today)) continue;
    const key = ts().techDayKey(entry.service.technician_id, entry.service.scheduled_date);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(entry);
  }
  return [...buckets.entries()]
    .filter(([, list]) => list.length === 1 && (!priorLoneStopIds || !priorLoneStopIds.has(String(list[0].service.id))))
    .sort(([k1], [k2]) => k1.localeCompare(k2))
    .slice(0, MAX_LONE_BUCKETS_SCANNED);
}

async function isWetDestCached(wetCache, run, service, date) {
  if (!run.rainTerm) return false;
  if (!wetCache.has(date)) {
    wetCache.set(date, await rainTerm.isForecastWetDestination(run.rainTerm, service, date, run.today || run.nowDate));
  }
  return wetCache.get(date);
}

async function evaluateLoneCandidates({ entry, top, sourceInfo, floor, run, dryRunMovedIds }) {
  const { service } = entry;
  const geo = resolveGeo(service);
  if (!geo) return [];
  const allDestDates = [...new Set(top.map((r) => r.cand.date).filter(Boolean))];
  const allDestTechs = [...new Set(top.map((r) => r.cand.technician_id).filter(Boolean))];
  const excludeIds = new Set([String(service.id), ...(dryRunMovedIds || [])]);
  const [dayStopRows, destBlocks] = allDestDates.length
    ? await Promise.all([
      cs().loadDayStopRows(db, { technicianIds: allDestTechs, dates: allDestDates, excludeIds }),
      dayBlocks.loadDayBlocks(db, { dates: allDestDates, technicianIds: allDestTechs }),
    ])
    : [[], []];
  await cs().loadStartPoints(entry.ctx, allDestTechs);
  const stop = cs().serviceToRouteStop(service, geo, hhmmToMin(service.window_start), [], null, false, null);
  const wetCache = new Map();
  const qualifying = [];
  for (const row of top) {
    const destStops = cs().stopsForTechDay(dayStopRows, row.cand.technician_id, row.cand.date);
    if (!hasAssignedTechStop(destStops, row.cand.technician_id)) continue;
    if (dayBlocks.blocksForTechDate(destBlocks, row.cand.technician_id, row.cand.date).some(dayBlocks.hasBlockCoords)) continue;
    if (await isWetDestCached(wetCache, run, service, row.cand.date)) continue;
    const ev = ts().singleDestEvaluation(
      destStops, stop, row.cand, cs().homeFor(entry.ctx, row.cand.technician_id),
      run.config.departureMinutes, techRamp(run, row.cand.technician_id),
    );
    if (!ev) continue;
    const saving = round2(sourceInfo.driveMinutes - ev.detour);
    if (saving < floor) continue;
    qualifying.push({
      slot: row.cand, score: row.sc, gain: row.gain, sourceDrive: sourceInfo.driveMinutes,
      addedDrive: ev.detour, saving, roadSpec: ev.roadSpec, index: row.index,
      destExpected: { techId: row.cand.technician_id, date: row.cand.date, signature: ev.signature },
    });
  }
  return qualifying.sort((a, b) => b.saving - a.saving || b.gain - a.gain || a.index - b.index);
}

async function findConfirmedLoneMove(entry, verified, run, state) {
  const { config } = run;
  const floor = loneClearFloor(config);
  if (floor <= 0) return null;
  const ctx = { ...entry.ctx, roadTravel: null };
  const res = await candidateSlots.findValidCandidateSlots(entry.service, entry.prefs, ctx);
  if (!res.current || res.current.conflict || res.current.detour_group_blind || !res.candidates.length) return null;
  await cs().loadStartPoints(ctx, [verified.techId]);
  const stop = cs().serviceToRouteStop(
    entry.service, resolveGeo(entry.service), hhmmToMin(entry.service.window_start), [], verified.routeOrder, false, null,
  );
  const sourceInfo = loneStopSourceDrive(stop, cs().homeFor(ctx, verified.techId), verified.sourceDate, config.departureMinutes);
  if (!sourceInfo) return null;
  const currentScore = scoreAppointmentPlacement(res.current, entry.prefs, {
    currentTechnicianId: entry.service.technician_id, changeCount: entry.service.auto_dispatch_change_count || 0,
  });
  const top = filterLoneCandidates({
    service: entry.service, current: res.current, currentScore, candidates: res.candidates,
    prefs: entry.prefs, ctx, sourceDate: verified.sourceDate, config, clearedSourceDays: state.clearedSourceDays,
  });
  if (!top.length) return null;
  const qualifying = await evaluateLoneCandidates({ entry: { ...entry, ctx }, top, sourceInfo, floor, run, dryRunMovedIds: state.dryRunMovedIds });
  if (!qualifying.length) return null;
  const confirmed = await roadCheck.confirmLoneStopOnRoads(qualifying, { sourceLegs: sourceInfo.roadLegs, floor, config, travel: run.roadTravel });
  if (!confirmed || !confirmed.candidate.destExpected) return null;
  return { ...confirmed, floor, ctx, current: res.current, currentScore, destExpected: confirmed.candidate.destExpected };
}

function loneConstraintNote(sourceDate, candidate, floor, road) {
  return {
    lone_stop_clear: {
      source_date: sourceDate,
      source_drive_minutes: road ? road.source_drive_minutes : candidate.sourceDrive,
      added_drive_minutes: road ? road.added_drive_minutes : candidate.addedDrive,
      drive_saving_minutes: road ? road.saving_minutes : candidate.saving,
      floor_minutes: floor,
      road_source: road ? 'google' : 'estimate',
    },
  };
}

function recordClearedDay(state, run, entry, verified, destExpected, isDryRun) {
  if (run.priorLoneStopClearIds) run.priorLoneStopClearIds.add(String(entry.service.id));
  if (isDryRun) {
    run.claimedPairIds.add(String(entry.service.id));
    state.dryRunMovedIds.add(String(entry.service.id));
  }
  state.clearedSourceDays.add(ts().techDayKey(verified.techId, verified.sourceDate));
  state.touchedDestDays.add(ts().techDayKey(destExpected.techId, destExpected.date));
}

async function logCommittedLoneStopMove(entry, evalResult, checked, result, run, helpers) {
  const applied = helpers.buildAppliedPlacementAudit(evalResult, entry.service, entry.prefs, entry.ctx, run.lockBoundary, result);
  const loneMeta = evalResult.audit.constraints?.lone_stop_clear;
  const road = evalResult.audit?.routeMetrics?.road;
  const note = loneMeta ? ` (1-stop day clear, -${loneMeta.drive_saving_minutes} min drive)` : '';
  await audit.logDecision(run.runId, {
    action: 'changed', service: entry.service, reason_code: 'CHANGE_APPLIED', reason_description: `${helpers.movedDescription(applied)}${note}`,
    oldPlacement: { date: toDateStr(entry.service.scheduled_date), window_start: entry.service.window_start, window_end: entry.service.window_end, technician_id: entry.service.technician_id, status: result.pre_status },
    newPlacement: { ...applied.newPlacement, status: result.post_status },
    scores: applied.scores, prefsSnapshot: evalResult.audit.prefsSnapshot,
    routeMetrics: { ...applied.routeMetrics, ...(road ? { road } : {}), attempts: applied.attempts },
    constraints: { ...applied.constraints, ...(loneMeta ? { lone_stop_clear: loneMeta } : {}), ...(checked ? { proofreader: checked.audit } : {}) },
    appliedBy: 'auto_dispatch',
  });
}

async function recordLoneStopError(entry, err, run, helpers) {
  run.guardReadDegraded = true;
  run.totals.failed += 1;
  const id = String(entry.service.id);
  if (run.claimedPairIds.has(id)) return;
  run.claimedPairIds.add(id);
  if (typeof helpers.noteUnmoved === 'function') helpers.noteUnmoved(run, entry.service, 'ERROR');
  try {
    await audit.logDecision(run.runId, {
      action: 'failed', service: entry.service, reason_code: 'ERROR',
      reason_description: `Lone-stop day clear evaluation failed: ${err.message}`, ...entry.evalResult.audit, error: err.message,
    });
  } catch { /* swallow */ }
}

async function defaultCommitLoneStopClear({ entry, evalResult, checked, sourceTechId, sourceDate, verifySourceInTrx, run }, helpers) {
  let result;
  try {
    const moveCfg = { ...helpers.pairMoveConfig(entry, evalResult, checked, run), rejectGrouped: true };
    const onCommittedInTrx = (trx) => recordLoneStopClearMarkerInTrx(trx, {
      serviceId: entry.service.id, runId: run.runId, sourceDate, newDate: evalResult.best.date,
    });
    result = await applyAutoDispatchLoneStopMove(
      { service: entry.service, best: evalResult.best, config: moveCfg }, run.runId,
      { sourceTechId, sourceDate, verifySourceInTrx, onCommittedInTrx },
    );
  } catch (applyErr) {
    const attempt = { fresh: evalResult, checked };
    const refusal = helpers.pairMoveRefusal(attempt, applyErr);
    run.claimedPairIds.add(String(entry.service.id));
    if (refusal) await helpers.logOrdinaryRefusal(entry, attempt, run, refusal);
    else await helpers.recordApplyFailure(entry, evalResult, applyErr, run);
    return false;
  }
  run.totals.changed += result.movedCount || 1;
  run.southDays.invalidate();
  run.claimedPairIds.add(String(entry.service.id));
  if (result.postCommitError) run.guardReadDegraded = true;
  try { await logCommittedLoneStopMove(entry, evalResult, checked, result, run, helpers); } catch (auditErr) {
    run.guardReadDegraded = true;
    logger.error(`[auto-dispatch] lone-stop post-commit audit failed for ${entry.service.id}: ${auditErr.message}`);
  }
  return true;
}

async function verifyLoneCommitInTrx(trx, { entry, verified, destExpected, run }) {
  const excludeIds = new Set([String(entry.service.id)]);
  if (!(await verifyExactOneStopDay(trx, entry, { expectedRouteOrder: verified.routeOrder }))) return false;
  if (!(await verifyLoneDestInTrx(trx, destExpected, excludeIds))) return false;
  if ((await loadPriorLoneStopClearIds(trx, [entry.service.id])).size > 0) return false;
  return !(run.rainTerm && await rainTerm.isForecastWetDestination(run.rainTerm, entry.service, destExpected.date, run.today || run.nowDate, trx));
}

async function tryClearOneLoneStopDay(entry, run, helpers, state) {
  const { config } = run;
  const verified = await verifyExactOneStopDay(db, entry);
  if (!verified || !(await helpers.recheckPairEntry(entry, run))) return false;
  const found = await findConfirmedLoneMove(entry, verified, run, state);
  if (!found) return false;
  const { candidate, road, floor, ctx, current, currentScore, destExpected } = found;
  const evalResult = ts().buildPairEval({
    service: entry.service, current, currentScore, best: candidate.slot, bestScore: candidate.score,
    threshold: ts().thresholdFor(entry.service, config), prefs: entry.prefs, ctx, lockBoundary: run.lockBoundary,
    helpers, pairNote: loneConstraintNote(verified.sourceDate, candidate, floor, road),
  });
  if (road) evalResult.audit.routeMetrics = { ...evalResult.audit.routeMetrics, road };
  if (config.mode === 'dry_run') {
    recordClearedDay(state, run, entry, verified, destExpected, true);
    await helpers.logDryRunLoneStop(entry.service, evalResult, candidate, road, run);
    return true;
  }
  const checked = await helpers.checkProofreader(entry, candidate.slot, evalResult.audit, run);
  if (checked && !checked.ok) return false;
  const checkedAudit = checked ? checked.checked : null;
  if (await helpers.preferencesChanged(entry)) {
    if (typeof helpers.logPairSuperseded === 'function') await helpers.logPairSuperseded(entry, evalResult.audit, checkedAudit, run);
    return false;
  }
  const commitArgs = {
    entry, evalResult, checked: checkedAudit, sourceTechId: verified.techId, sourceDate: verified.sourceDate, run,
    verifySourceInTrx: (trx) => verifyLoneCommitInTrx(trx, { entry, verified, destExpected, run }),
  };
  const commitFn = helpers.commitLoneStopClear || ((args) => defaultCommitLoneStopClear(args, helpers));
  const ok = await commitFn(commitArgs);
  if (ok) recordClearedDay(state, run, entry, verified, destExpected, false);
  return ok;
}

async function runLoneStopClearPass(run, helpers) {
  if (!isEnabled(run.config) || !run.pairEligible?.size || run.priorLoneStopClearFailed === true) return 0;
  const maxPerRun = Number(run.config.loneStopClearMaxPerRun) || 0;
  const buckets = groupLoneCandidateBuckets(run.pairEligible, run.quarantinedIds, run.claimedPairIds, run.priorLoneStopClearIds, run.today);
  const state = { clearedSourceDays: new Set(), touchedDestDays: new Set(), dryRunMovedIds: new Set() };
  let cleared = 0;
  for (const [bucketKey, [entry]] of buckets) {
    if (cleared >= maxPerRun) break;
    if (run.config.mode === 'apply' && run.totals.changed + 1 > run.config.maxChangesPerRun) break;
    if (state.touchedDestDays.has(bucketKey)) continue;
    try {
      if (await tryClearOneLoneStopDay(entry, run, helpers, state)) cleared += 1;
    } catch (err) {
      run.guardReadDegraded = true;
      logger.error(`[auto-dispatch] lone-stop day clear failed for ${toDateStr(entry.service.scheduled_date)}: ${err.message}`);
      if (typeof helpers.recordLoneStopError === 'function') await helpers.recordLoneStopError(entry, err, run);
      else await recordLoneStopError(entry, err, run, helpers);
    }
  }
  return cleared;
}

module.exports = {
  LONE_STOP_CLEAR_ACTION,
  isEnabled, isEligibleEntry, loneClearFloor, loadPriorLoneStopClearIds, runLoneStopClearPass,
  hasAssignedTechStop, loneStopSourceDrive, loneCandidateAdmissible, filterLoneCandidates,
  liveLoneRowValid, verifyExactOneStopDay, verifyLoneDestInTrx, groupLoneCandidateBuckets,
  evaluateLoneCandidates, loneConstraintNote, techDayHasLocatedBlock, recordLoneStopClearMarkerInTrx,
};
