/**
 * Atomic two-day commit writer for the 4:10 AM full-day cascading repack pass
 * (GATE_AUTO_DISPATCH_FULL_DAY_REPACK, owner 2026-11-29 /grill-me).
 *
 * Moves ONE visit onto a destination day AND shifts any number of unlocked
 * same-day neighbors on that destination day inside ONE PostgreSQL transaction
 * under the scheduling ordering contract (date occupancy lock -> tech-day locks
 * -> row locks FOR UPDATE in id order).
 *
 * Guarantees:
 *   - Both days are verified unchanged under the locks before any write.
 *   - Every shifted destination neighbor passes day-replan's recheckVisit
 *     (24.25h lock, 24h reminder sent/off, unified nightly locks, +0..+2h told
 *     window cap, staff locks, holds, grouped visits, other-tech same-customer).
 *   - Shifted same-day neighbors log `initiated_by: 'day_replan'`,
 *     `reason_code: 'auto_dispatch_repack'` and NEVER increment
 *     `auto_dispatch_change_count`.
 *   - The day-moved visit goes through SmartRebooker.reschedule with every
 *     standard auto-dispatch guard (`makeMoveGuard`, `makeMemberGuard`, CAS).
 *   - Post-write occupancy + shared-arrival-window invariants are verified
 *     before commit (`assertNoClash`), and clean `route_order` is persisted
 *     inside the 14-day ET horizon (`NULL` on days 15+ or lone stops).
 *   - Zero customer texts/emails: post-commit runs silent reminder sync only.
 */
const db = require('../../models/db');
const logger = require('../logger');
const SmartRebooker = require('../rebooker');
const visitHold = require('../visit-hold');
const rainTerm = require('./rain-term');
const { toDateStr } = require('./dates');
const flexTier = require('./flex-tier');
const { getCustomerSchedulingPreferences } = require('./preferences');
const { checkPackageFollowupGuard, isPackageFollowupVisit } = require('./package-followup-guard');
const autoDispatchApply = require('./apply');
const dayReplan = require('../day-replan/index');
const dayReplanApply = require('../day-replan/apply');
const { coVisitGroups } = require('../day-replan/app-sim');
const { promisedWindowOrder, effectiveDayOrder } = require('../route-reorder-window-fit');
const { isBeyondRouteOrderHorizon } = require('../scheduling/route-order-horizon');
const { blocksFingerprint } = require('../scheduling/day-blocks');
const { bookedVisitOrLiveHold } = require('../scheduling/reservation-occupancy');
const { packingPolicyForTech } = require('../scheduling/shared-arrival-windows');
const techStartPoint = require('../scheduling/tech-start-point');
const departureTime = require('../scheduling/departure-time');
const { autoDispatchDayRulesLive } = require('../../config/feature-gates');
const techEligibility = require('../technician-eligibility');

const REPACK_INITIATOR = 'day_replan';
const REPACK_REASON_CODE = 'auto_dispatch_repack';

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

function sortedBlocksKey(blocks) {
  return blocksFingerprint(blocks);
}

function groupMembershipKey(groups) {
  return JSON.stringify((groups || []).map((g) => g.map((r) => String(r.id)).sort()).sort((a, b) => a[0].localeCompare(b[0])));
}

function sharesCustomerOrSeries(a, b) {
  if (a.customer_id != null && b.customer_id != null && String(a.customer_id) === String(b.customer_id)) return true;
  const keyA = flexTier.seriesKeyOf(a);
  const keyB = flexTier.seriesKeyOf(b);
  return Boolean(keyA && keyB && String(keyA) === String(keyB));
}

async function lockRepackDays(trx, deps, { techId, origDate, destDate }) {
  const dates = [...new Set([origDate, destDate].filter(Boolean))].sort();
  for (const date of dates) await deps.acquireOccupancyLock(trx, date);
  const techDays = dates.flatMap((date) => [{ techId, date }, { techId: null, date }]);
  await deps.lockTechDays(trx, techDays);
  for (const date of dates) await deps.lockDayRows(trx, date, true);
}

function assertDestStopsMatch(destRows, plan, deps) {
  const byId = new Map((destRows || []).map((r) => [String(r.id), r]));
  const wantIds = new Set((plan.destBeforeRows || []).map((r) => String(r.id)));
  for (const before of plan.destBeforeRows || []) {
    const current = byId.get(String(before.id));
    if (!current || dayReplanApply._internals.stopSignature(current, deps) !== dayReplanApply._internals.stopSignature(before, deps)) {
      throw coded('CHANGED_SINCE_PLAN', `destination stop ${before.id} changed since repack plan`);
    }
  }
  const lockedTechRows = (destRows || []).filter((r) => wantIds.has(String(r.id)));
  if (groupMembershipKey(coVisitGroups(promisedWindowOrder(lockedTechRows))) !== groupMembershipKey(plan.destBeforeGroups)) {
    throw coded('CHANGED_SINCE_PLAN', 'destination co-visit membership changed since repack plan');
  }
}

async function verifyLockedRepackDays(trx, deps, { service, techId, origDate, destDate, plan }) {
  const origRows = await deps.loadDayRows(trx, origDate, true);
  if (deps.versionHash(origRows) !== plan.origHash) {
    throw coded('CHANGED_SINCE_PLAN', 'origin day changed since repack plan');
  }
  const destRows = await deps.loadDayRows(trx, destDate, true);
  if (deps.versionHash(destRows) !== plan.destHash) {
    throw coded('CHANGED_SINCE_PLAN', 'destination day changed since repack plan');
  }
  if (destRows.some((r) => String(r.id) !== String(service.id) && sharesCustomerOrSeries(service, r))) {
    throw coded('CHANGED_SINCE_PLAN', 'destination day now holds a visit for the same customer or series');
  }
  assertDestStopsMatch(destRows, plan, deps);
  const liveBlocks = await deps.loadBlocks(trx, destDate, techId);
  if (sortedBlocksKey(liveBlocks) !== sortedBlocksKey(plan.destBlocks)) {
    throw coded('CHANGED_SINCE_PLAN', 'destination schedule blocks changed since repack plan');
  }
  return destRows;
}

async function enforceNeighborPackageGuard(trx, row, move, explicitWin) {
  if (!isPackageFollowupVisit(row)) return;
  const pkgGuard = await checkPackageFollowupGuard(row, trx);
  if (pkgGuard.skip) {
    throw coded('CHANGED_SINCE_PLAN', `destination neighbor ${move.id} package follow-up blocked (${pkgGuard.skip.reason_code})`);
  }
  const half = !explicitWin && pkgGuard.halfDayWindow;
  if (half && (move.toStart < half.startMin || move.toStart >= half.endMin)) {
    throw coded('CHANGED_SINCE_PLAN', `destination neighbor ${move.id} package follow-up would cross half-day boundary`);
  }
}

async function recheckNeighborTimePrefs(trx, deps, { destRows, neighborMoves }) {
  if (!neighborMoves || !neighborMoves.length) return;
  const byId = new Map((destRows || []).map((r) => [String(r.id), r]));
  const readPrefs = typeof deps.getCustomerSchedulingPreferences === 'function'
    ? deps.getCustomerSchedulingPreferences
    : getCustomerSchedulingPreferences;
  for (const move of neighborMoves) {
    const row = byId.get(String(move.id));
    if (!row) throw coded('CHANGED_SINCE_PLAN', `destination neighbor ${move.id} missing under lock`);
    if (row.customer_id == null) continue;
    let prefs;
    try {
      prefs = await readPrefs(row.customer_id, row.service_type, trx, {
        serviceId: row.service_id,
        serviceKey: row.service_key_snapshot,
      });
    } catch (err) {
      throw coded('CHANGED_SINCE_PLAN', `destination neighbor ${move.id} time preferences unreadable (${err.message})`);
    }
    const win = prefs && prefs.preferred_time_window;
    if (win && (move.toStart < win.startMin || move.toStart >= win.endMin)) {
      throw coded('CHANGED_SINCE_PLAN', `destination neighbor ${move.id} would move outside saved preferred time window`);
    }
    await enforceNeighborPackageGuard(trx, row, move, win);
  }
}

async function persistDestRouteOrder(trx, deps, { destDate, techId, destRoute, runNow }) {
  const order = (destRoute && destRoute.order) || [];
  if (!order.length) return;
  if (order.length <= 1 || isBeyondRouteOrderHorizon(destDate, runNow)) {
    await trx('scheduled_services').whereIn('id', order).whereNotNull('route_order').update({ route_order: null });
    return;
  }
  await dayReplanApply._internals.writeRouteOrder(trx, deps, {
    dateStr: destDate,
    techId,
    order,
    finalStarts: destRoute.finalStarts,
    now: runNow,
    includeBookedExpiredHolds: true,
  });
}

async function tidyOriginRouteOrder(trx, deps, { origDate, techId, runNow }) {
  const rows = await visitHold.excludeHeld(
    trx('scheduled_services')
      .where({ scheduled_date: origDate, technician_id: techId })
      .whereNotIn('status', deps.excludedStatuses),
    'scheduled_services',
  )
    .where(bookedVisitOrLiveHold)
    .select('id', 'window_start', 'route_order');
  if (!rows.length) return;
  if (rows.length <= 1 || isBeyondRouteOrderHorizon(origDate, runNow)) {
    await trx('scheduled_services')
      .whereIn('id', rows.map((r) => r.id))
      .whereNotNull('route_order')
      .update({ route_order: null });
    return;
  }
  const ordered = effectiveDayOrder(rows);
  for (let i = 0; i < ordered.length; i += 1) {
    await trx('scheduled_services')
      .where({ id: ordered[i].id })
      .whereRaw('route_order IS DISTINCT FROM ?', [i + 1])
      .update({ route_order: i + 1 });
  }
}

async function loadLiveDestMeta(trx, deps, { techId, destDate, fallbackOrigin = null }) {
  if (typeof deps.loadLiveDestMeta === 'function') {
    return deps.loadLiveDestMeta(trx, { techId, destDate, fallbackOrigin });
  }
  try {
    const techRow = await trx('technicians').where({ id: techId }).first('role');
    if (!techRow) throw new Error(`technician ${techId} not found`);
    const shiftOf = await techEligibility.loadTechShifts(trx, { technicianIds: [techId] });
    const shift = shiftOf(techId, destDate);
    const departureMin = autoDispatchDayRulesLive()
      ? departureTime.effectiveDepartureMinutes(await departureTime.readDepartureSetting(trx))
      : departureTime.LEGACY_DEPARTURE_MINUTES;
    const techHomes = await techStartPoint.loadTechStartPoints(trx, [techId]);
    return {
      origin: techStartPoint.homeFromMap(techHomes, techId) || fallbackOrigin,
      departureMin,
      returnByMin: packingPolicyForTech({ role: techRow.role, shift }).returnByMin,
      shift,
    };
  } catch (err) {
    throw coded('SLOT_TAKEN', `live technician day settings unreadable during repack commit (${err.message})`);
  }
}

function assertNeighborsInsideLiveShift(shift, writtenNeighbors, destRows) {
  if (!shift || !writtenNeighbors?.length) return;
  const { shiftBlockMinutes } = require('../scheduling/window-rules');
  const byId = new Map((destRows || []).map((r) => [String(r.id), r]));
  for (const w of writtenNeighbors) {
    const base = byId.get(String(w.id)) || {};
    const landing = shiftBlockMinutes({ ...base, window_start: w.start, window_end: w.end });
    if (landing.startMin == null || landing.endMin == null || landing.startMin < shift.startMin || landing.endMin > shift.endMin) {
      throw coded('SLOT_TAKEN', `shifted neighbor ${w.id} falls outside technician live shift`);
    }
  }
}

async function verifyRepackDestPostWrite(trx, deps, { destDate, techId, written, writtenNeighbors, destRows, plan, env, runNow }) {
  const liveMeta = await loadLiveDestMeta(trx, deps, {
    techId, destDate, fallbackOrigin: plan.destFreshMeta?.origin ?? null,
  });
  assertNeighborsInsideLiveShift(liveMeta.shift, writtenNeighbors, destRows);
  await dayReplanApply._internals.assertNoClash(trx, deps, {
    dateStr: destDate,
    techId,
    written,
    route: plan.destRoute,
    fresh: { ...(plan.destFreshMeta || {}), origin: liveMeta.origin, returnByMin: liveMeta.returnByMin },
    env: { ...(env || {}), departureMin: liveMeta.departureMin },
    now: runNow,
    verifyReturnCutoff: true,
    includeBookedExpiredHolds: true,
    includeInterviews: true,
  });
}

async function executeRepackTrx(trx, { entry, best, spec, plan, deps, env, runNow, rainTermState = null }) {
  const techId = entry.service.technician_id;
  const origDate = toDateStr(entry.service.scheduled_date);
  const destDate = toDateStr(best.date);

  await lockRepackDays(trx, deps, { techId, origDate, destDate });
  const destRows = await verifyLockedRepackDays(trx, deps, { service: entry.service, techId, origDate, destDate, plan });
  if (typeof deps.loadManualSmsTimePromiseIds === 'function') {
    const origLocked = await deps.loadManualSmsTimePromiseIds(trx, [entry.service], origDate, typeof deps.now === 'function' ? deps.now() : runNow);
    if (origLocked.has(entry.service.id)) {
      throw Object.assign(coded('NOT_MOVABLE', 'the visit is no longer movable: manual_sms_time_promise'), { why: 'manual_sms_time_promise' });
    }
  }

  if (rainTermState
    && await rainTerm.isForecastWetDestination(rainTermState, entry.service, destDate, runNow, trx)) {
    throw coded('WET_DESTINATION', `Destination ${destDate} is forecast-wet for outdoor visit ${entry.service.id}`);
  }

  const neighborMoves = plan.neighborMoves || [];
  const preloaded = neighborMoves.length > 0 && typeof dayReplanApply._internals.preloadRecheckSets === 'function'
    ? await dayReplanApply._internals.preloadRecheckSets(trx, deps, { moveIds: neighborMoves.map((m) => m.id), dateStr: destDate })
    : {};
  for (const move of neighborMoves) {
    await dayReplanApply._internals.recheckVisit(trx, deps, {
      id: move.id,
      dateStr: destDate,
      toStart: move.toStart,
      allowSameTechSameCustomer: true,
      ...preloaded,
    });
  }
  await recheckNeighborTimePrefs(trx, deps, { destRows, neighborMoves });

  const writtenNeighbors = neighborMoves.length > 0
    ? await dayReplanApply._internals.writeMoves(trx, deps, {
      dateStr: destDate,
      moves: neighborMoves,
      initiator: REPACK_INITIATOR,
      reasonCode: REPACK_REASON_CODE,
    })
    : [];

  const moveResult = (await SmartRebooker.reschedule(
    entry.service.id,
    destDate,
    spec.newWindow,
    'auto_dispatch',
    'auto_dispatch',
    { ...spec.options, placeInRoute: false, deferSharedArrivalCheckToCaller: true, trx },
  )) || {};

  const movedEntry = {
    id: entry.service.id,
    customer_id: entry.service.customer_id ?? null,
    visit_id: null,
    start: best.start_time,
    end: best.end_time,
  };
  await verifyRepackDestPostWrite(trx, deps, {
    destDate, techId, written: [...writtenNeighbors, movedEntry], writtenNeighbors, destRows, plan, env, runNow,
  });

  await persistDestRouteOrder(trx, deps, { destDate, techId, destRoute: plan.destRoute, runNow });
  await tidyOriginRouteOrder(trx, deps, { origDate, techId, runNow });
  return { moveResult, writtenNeighbors };
}

async function runRepackTransactionWithRetry(conn, payload) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await conn.transaction((trx) => executeRepackTrx(trx, payload));
    } catch (err) {
      if (err && err.code === '40P01' && attempt < 2) continue;
      throw err;
    }
  }
}

async function applyAutoDispatchFullDayRepack({
  entry, best, plan, config, runId, runNow = new Date(), env = null, deps = null, conn = db, rainTermState = null,
}) {
  const live = await autoDispatchApply.revalidatePlacement(entry.service);
  if (!live.ok) throw coded(live.code, live.reason);

  const spec = autoDispatchApply.buildSingleMoveSpec(entry.service, best, live.fresh, { sourceCoVisitCheck: true, ...config, rejectGrouped: true });
  if (entry.service.customer_id != null) spec.options.expect.customer_id = entry.service.customer_id;
  spec.options.expect.estimated_duration_minutes = entry.service.estimated_duration_minutes ?? null;
  spec.options.placeInRoute = false;

  const activeDeps = deps || dayReplan._internals.applyDeps();
  const { moveResult, writtenNeighbors } = await runRepackTransactionWithRetry(conn, {
    entry, best, spec, plan, deps: activeDeps, env, runNow, rainTermState,
  });

  if (typeof moveResult.postCommit === 'function') {
    try {
      await moveResult.postCommit();
    } catch (err) {
      logger.warn(`[auto-dispatch] full-day repack post-commit cleanup failed for ${entry.service.id}: ${err.message}`);
    }
  }

  let result;
  try {
    result = await autoDispatchApply.finalizeCommittedSingleMove({
      service: entry.service,
      best,
      fresh: live.fresh,
      runId,
      config,
      techChanged: spec.techChanged,
      moveResult,
    });
  } catch (err) {
    logger.error(`[auto-dispatch] full-day repack post-commit finalization failed for ${entry.service.id}: ${err.message}`);
    result = {
      ok: true,
      pre_status: live.fresh.status,
      post_status: moveResult.landedStatus || live.fresh.status,
      technician_changed: spec.techChanged,
      notification: null,
      movedCount: 1,
      applied: best,
      postCommitError: err.message,
    };
  }

  if (writtenNeighbors.length > 0) {
    await dayReplanApply._internals.afterCommit(conn, activeDeps, {
      dateStr: toDateStr(best.date),
      written: writtenNeighbors,
    });
  }

  return { ok: true, result, shiftedNeighborsCount: writtenNeighbors.length };
}

module.exports = {
  REPACK_INITIATOR,
  REPACK_REASON_CODE,
  applyAutoDispatchFullDayRepack,
  sharesCustomerOrSeries,
  _internals: {
    lockRepackDays,
    verifyLockedRepackDays,
    recheckNeighborTimePrefs,
    persistDestRouteOrder,
    tidyOriginRouteOrder,
    loadLiveDestMeta,
    assertNeighborsInsideLiveShift,
    sharesCustomerOrSeries,
  },
};
