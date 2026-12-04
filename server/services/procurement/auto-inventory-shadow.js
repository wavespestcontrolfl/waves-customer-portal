/**
 * procurement/auto-inventory-shadow.js — Zero-tech-work Shadow Mode estimator
 * (owner 2026-12-03 "build full auto"; Fable Candidate D).
 * Strictly $0 / shadow-only: never places orders, never writes to
 * products_catalog.inventory_on_hand or legal FDACS records, and requires zero tech work.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { convertInventoryQuantity } = require('../inventory-units');
const { restockMeta } = require('../inventory-restock-queue');
const { isPestHouseMixVisit } = require('./pest-house-mix');
const { extractStoreNumbersFromText } = require('../purchase-receipts/siteone-tech-attribution');
const { breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { raiserFor } = require('../admin-alert-injected');

const STREAM_BASE_PEST = 'base_pest';
const STREAM_TERMITE_JOB = 'termite_job';
const COMPLETION_RATE = 0.7;
const HORIZON_DAYS = 10; // 7-day review + 3-day pickup lead time
const SPARE_FLOOR_CONTAINERS = 1.0;
const CONTAINER_CEILING = 3.0;
const CLAMP_MULTIPLIER = 1.3;
const CLAMP_WINDOW_DAYS = 56;
const FINISHED_STATUSES = ['completed', 'cancelled', 'canceled', 'void', 'rescheduled', 'skipped', 'no_show'];
const TERMITE_JOB_RE = /termite|pre-?treat/i;
const INSPECTION_RE = /wdo|inspection|consult|assessment|bond/i;

const TRACKED_BASE_SKUS = Object.freeze([
  { key: 'taurus_sc', pattern: /^taurus\s*sc\b/i, packSize: 78, packUnit: 'fl_oz', protocolDose: 1.6, labelMaxDose: 6.4, fallbackUnitPriceCents: 8663, splitTermiteStream: true },
  { key: 'crosscheck_plus', pattern: /^lesco\s*cross-?check\s*plus\b/i, packSize: 128, packUnit: 'fl_oz', protocolDose: 2.5, labelMaxDose: 6.0, fallbackUnitPriceCents: 3090, splitTermiteStream: false },
]);

const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const dayDiff = (a, b) => Math.round((new Date(`${a}T12:00:00Z`) - new Date(`${b}T12:00:00Z`)) / 86400000);
const isTermiteTreatment = (v) => TERMITE_JOB_RE.test(String(v?.service_type || '')) && !INSPECTION_RE.test(String(v?.service_type || ''));
const isBasePestVisit = (v) => !INSPECTION_RE.test(String(v?.service_type || '')) && isPestHouseMixVisit(v);
const toValidMs = (ts) => (ts && Number.isFinite(new Date(ts).getTime()) ? new Date(ts).getTime() : null);

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantityToContainers(qty, unit, spec) {
  const converted = convertInventoryQuantity(Number(qty), unit, spec.packUnit);
  return converted != null && converted > 0 ? converted / spec.packSize : 0;
}

function isTermiteJobReceipt(receipt, spec, termiteDates) {
  if (!spec.splitTermiteStream || quantityToContainers(receipt.quantity, receipt.unit, spec) < 1.5) return false;
  const ms = toValidMs(receipt.created_at);
  if (ms == null) return false;
  const rDate = etDateString(new Date(ms));
  return termiteDates.some((td) => Math.abs(dayDiff(rDate, td)) <= 2);
}

function calibrateRate({ priorRate, currentRate, observedRates }) {
  const valid = (observedRates || []).filter((r) => Number.isFinite(r) && r > 0);
  const base = Number.isFinite(currentRate) && currentRate > 0 ? currentRate : priorRate;
  const clamp = (v) => round4(Math.min(priorRate * 2.0, Math.max(priorRate * 0.5, v)));
  if (valid.length < 2) return clamp(base);
  const maxDelta = base * 0.1;
  return clamp(base + Math.max(-maxDelta, Math.min(maxDelta, median(valid) - base)));
}

function evaluatePhysicsClamp({ trailing56dReceiptContainers, trailing56dCompletedUnits, labelMaxDose, packSize }) {
  const ceiling = CLAMP_MULTIPLIER * ((Math.max(0, trailing56dCompletedUnits) * labelMaxDose) / packSize) + SPARE_FLOOR_CONTAINERS;
  const tripped = trailing56dReceiptContainers > ceiling;
  return {
    tripped, ceiling: round4(ceiling),
    reason: tripped ? `56d receipts (${round4(trailing56dReceiptContainers)}) exceeded physics clamp (${round4(ceiling)} containers)` : null,
  };
}

function recommendShadowOrder({
  estimatedContainers, openOrderContainers = 0, upcoming10dWeightedVisits,
  calibratedRate, packSize, clampTripped, clampReason = null, trailing8wReceiptCents = 0, unitPriceCents = 0,
}) {
  const projectedDemandContainers = round4((Math.max(0, upcoming10dWeightedVisits) * COMPLETION_RATE * calibratedRate) / packSize);
  const reorderPoint = projectedDemandContainers + SPARE_FLOOR_CONTAINERS;
  const position = Math.max(0, estimatedContainers) + Math.max(0, openOrderContainers);
  const reasons = [];
  let recommendedContainers = 0;
  let ceilingCapped = false;
  if (clampTripped) {
    reasons.push(clampReason || 'physics_clamp_paused');
  } else if (position < reorderPoint) {
    const rawNeed = Math.ceil(reorderPoint - position);
    const maxByCeiling = Math.max(0, Math.floor(CONTAINER_CEILING - position));
    recommendedContainers = Math.min(rawNeed, maxByCeiling);
    ceilingCapped = rawNeed > maxByCeiling;
    if (recommendedContainers > 0) reasons.push('below_reorder_point');
    if (ceilingCapped) reasons.push('capped_at_3_containers');
  }
  return {
    projectedDemandContainers, recommendedContainers, ceilingCapped, clampTripped: Boolean(clampTripped),
    estimatedSpendCents: recommendedContainers * Math.max(0, Math.round(unitPriceCents)),
    suggestedWeeklyCapCents: Math.round((Math.max(0, trailing8wReceiptCents) / 8) * CLAMP_MULTIPLIER),
    reasons,
  };
}

function scoreShadowAgainstReceipts({ shadowRows, actualReceipts, windowDays = 7, spendFromDate = null, spendBeforeDate = null }) {
  const baseReceipts = (actualReceipts || []).filter((r) => !r.isTermiteJob && r.containers > 0 && r.date);
  let preceded = 0;
  let actualCents = 0;
  for (const r of baseReceipts) {
    actualCents += Math.round(r.containers * (r.unitPriceCents || 0));
    const hit = (shadowRows || []).some((s) => {
      if (String(s.technician_id) !== String(r.technicianId) || String(s.product_id) !== String(r.productId)) return false;
      if (Number(s.recommended_containers) <= 0) return false;
      const runYmd = dateOnlyString(s.run_date);
      const diff = runYmd ? dayDiff(r.date, runYmd) : -1;
      return diff >= 1 && diff <= windowDays;
    });
    if (hit) preceded += 1;
  }
  const shadowCents = (shadowRows || []).filter((s) => {
    const runYmd = dateOnlyString(s.run_date);
    return Boolean(runYmd) && (!spendFromDate || runYmd >= spendFromDate) && (!spendBeforeDate || runYmd < spendBeforeDate);
  }).reduce((sum, s) => sum + Number(s.estimated_spend_cents || 0), 0);
  const precededPct = baseReceipts.length ? Math.round((preceded / baseReceipts.length) * 100) : null;
  const spendRatio = actualCents > 0 ? round4(shadowCents / actualCents) : null;
  return {
    actualBaseBuys: baseReceipts.length, precededCount: preceded, precededPct,
    shadowSpendCents: shadowCents, actualSpendCents: actualCents, spendRatio,
    readyForLive: baseReceipts.length >= 4 && precededPct >= 80 && spendRatio != null && spendRatio <= 1.15,
  };
}

function buildObservedIntervalRates(baseReceipts, completedVisits, spec) {
  const byDate = new Map();
  for (const r of baseReceipts || []) if (r.date && r.containers > 0) byDate.set(r.date, (byDate.get(r.date) || 0) + r.containers);
  const dates = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
  const rates = [];
  for (let i = 1; i < dates.length; i += 1) {
    const visits = completedVisits.filter((v) => v.d > dates[i - 1] && v.d <= dates[i]).length;
    if (visits > 0) rates.push((byDate.get(dates[i - 1]) * spec.packSize) / visits);
  }
  return rates;
}

function openOrderContainersFor({ openOrders, productId, fallbackUnit, technicianId, soleActiveTech, spec }) {
  let total = 0;
  for (const req of openOrders || []) {
    if (String(req.product_id) !== String(productId) || req.status !== 'ordered') continue;
    const reqTech = restockMeta(req.metadata).technicianId;
    if (reqTech ? String(reqTech) !== String(technicianId) : !soleActiveTech) continue;
    total += quantityToContainers(req.requested_quantity, req.unit || fallbackUnit, spec);
  }
  return round4(total);
}

async function loadShadowInputs(conn, now) {
  const today = etDateString(now);
  const lookback56 = etDateString(addETDays(now, -CLAMP_WINDOW_DAYS));
  const lookback30 = etDateString(addETDays(now, -30));
  const horizonEnd = etDateString(addETDays(now, HORIZON_DAYS));
  const [techs, catalog, completedRows, upcomingRows, movementRows, openOrders, stateRows] = await Promise.all([
    conn('technicians').where({ active: true }).select('id', 'name', 'supply_store'),
    conn('products_catalog').where({ active: true }).orderBy('category').orderBy('name').orderBy('id').select('id', 'name', 'inventory_unit', 'best_price'),
    conn('scheduled_services').where('status', 'completed').where('scheduled_date', '>=', lookback56).where('scheduled_date', '<=', today)
      .select('id', 'technician_id', 'scheduled_date', 'completed_at', 'service_type', 'is_callback', 'service_key_snapshot'),
    conn('scheduled_services').whereNotIn('status', FINISHED_STATUSES).whereNotNull('customer_id').where('scheduled_date', '>=', today).where('scheduled_date', '<=', horizonEnd)
      .select('id', 'technician_id', 'scheduled_date', 'service_type', 'is_callback', 'service_key_snapshot'),
    conn('product_inventory_movements').where('movement_type', 'restock')
      .where('created_at', '>=', new Date(now.getTime() - (CLAMP_WINDOW_DAYS + 1) * 86400000)).orderBy('created_at', 'asc')
      .select('product_id', 'technician_id', 'quantity', 'unit', 'created_at', 'metadata'),
    conn('product_restock_requests').where({ status: 'ordered' }).select('product_id', 'status', 'requested_quantity', 'unit', 'metadata'),
    conn('auto_inventory_truck_sku_state').select('*'),
  ]);
  const matchedSkus = TRACKED_BASE_SKUS.map((spec) => ({ spec, product: catalog.find((p) => spec.pattern.test(String(p.name || '').trim())) || null })).filter((x) => x.product);
  return { today, lookback56, lookback30, nowMs: now.getTime(), techs, matchedSkus, completedRows, upcomingRows, movementRows, openOrders, stateRows };
}

function estimateTruckContainers({ priorState, sameDayRerun, receiptsSinceEval, completedSinceEval, calibratedRate, packSize }) {
  if (sameDayRerun && priorState) return Number(priorState.estimated_containers);
  const start = priorState ? Number(priorState.estimated_containers) : SPARE_FLOOR_CONTAINERS;
  const next = Math.max(0, start + receiptsSinceEval.reduce((s, r) => s + r.containers, 0) - (completedSinceEval * calibratedRate) / packSize);
  return round4(priorState ? next : Math.min(CONTAINER_CEILING, next));
}

async function ringShadowAlert({ notify, runDate, recommendations, clampedCount, scorecard }) {
  const orderCount = recommendations.filter((r) => r.recommendedContainers > 0).length;
  const totalDollars = (recommendations.reduce((s, r) => s + r.estimatedSpendCents, 0) / 100).toFixed(2);
  const rawAction = clampedCount > 0 ? `review shadow clamp (${clampedCount} paused)` : `shadow buy check (${orderCount} would order)`;
  const scorePart = scorecard.actualBaseBuys > 0
    ? `4-wk hit ${scorecard.precededPct}% (${scorecard.precededCount}/${scorecard.actualBaseBuys}), zero orders placed.`
    : 'zero orders placed while shadow tracks receipts.';
  const rawWhy = cutAtWord(`Would order ${orderCount} item(s) (~$${totalDollars}); ${scorePart}`, MAX_WHY_CHARS);
  const action = cutAtWord(breaksAlertRules(rawAction) ? 'review Friday shadow report' : rawAction, 48);
  const why = breaksAlertRules(rawWhy) ? 'Weekly shadow comparison logged; zero orders were placed.' : rawWhy;
  return raiserFor(notify)('system', {
    area: 'Inventory', action, why, severity: clampedCount > 0 ? 'needs-you' : 'fyi', link: '/admin/inventory?tab=restock',
    subject: { type: 'check', id: `auto-inv-shadow:${runDate}` }, doneWhen: 'reviewed', who: 'person',
  }, { bell: clampedCount > 0, fyiRow: true, dedupeKey: `auto-inv-shadow:${runDate}`, metadata: { runDate, orderCount, clampedCount, scorecard } });
}

function prepareSkuContext({ spec, product, completedRows, movementRows, lookback56, today, nowMs }) {
  const pid = String(product.id);
  const unitPriceCents = Number(product.best_price) > 0 ? Math.round(Number(product.best_price) * 100) : spec.fallbackUnitPriceCents;
  const companyTermiteDates = completedRows.filter(isTermiteTreatment).map((v) => dateOnlyString(v.scheduled_date)).filter(Boolean);
  const companyBaseReceipts = movementRows.filter((m) => String(m.product_id) === pid).map((m) => {
    const createdAtMs = toValidMs(m.created_at);
    if (createdAtMs == null || createdAtMs > nowMs) return null;
    const unit = m.unit || product.inventory_unit;
    const createdAt = new Date(createdAtMs);
    return {
      productId: pid, technicianId: m.technician_id ? String(m.technician_id) : null, date: etDateString(createdAt),
      containers: quantityToContainers(m.quantity, unit, spec), unitPriceCents,
      isTermiteJob: isTermiteJobReceipt({ ...m, unit }, spec, companyTermiteDates), createdAt, createdAtMs,
    };
  }).filter((r) => r && r.date >= lookback56 && r.date <= today && r.containers > 0 && !r.isTermiteJob);
  const companyClamp = evaluatePhysicsClamp({
    trailing56dReceiptContainers: companyBaseReceipts.reduce((s, r) => s + r.containers, 0),
    trailing56dCompletedUnits: completedRows.filter(isBasePestVisit).length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize,
  });
  return { pid, unitPriceCents, companyBaseReceipts, companyClamp };
}

function countCompletedSinceEval(techCompleted, { lastEvalMs, lastEvalDate, lookback30, today, nowMs }) {
  return techCompleted.filter((v) => {
    if (v.completedAtMs != null) return lastEvalMs != null ? (v.completedAtMs > lastEvalMs && v.completedAtMs <= nowMs) : (v.d >= lookback30 && v.completedAtMs <= nowMs);
    return lastEvalDate ? (v.d >= lastEvalDate && v.d < today) : (v.d >= lookback30 && v.d < today);
  }).length;
}

async function persistEvaluation(conn, { runDate, tech, spec, pid, branchStoreId, statePatch, decision, now }) {
  await conn.transaction(async (trx) => {
    await trx('auto_inventory_truck_sku_state').insert({
      technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, pack_size_units: spec.packSize, pack_unit: spec.packUnit,
      protocol_rate_per_unit: spec.protocolDose, calibrated_rate_per_unit: statePatch.calibratedRate, estimated_containers: statePatch.estimatedContainers,
      clamp_paused: decision.clampTripped, clamp_reason: decision.clampTripped ? (decision.reasons[0] || 'physics_clamp_paused') : null,
      last_receipt_at: statePatch.lastReceiptAt, last_evaluated_at: statePatch.lastEvaluatedAt, updated_at: now,
    }).onConflict(['technician_id', 'product_id', 'stream']).merge();
    await trx('auto_inventory_shadow_runs').insert({
      run_date: runDate, technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, estimated_containers: statePatch.estimatedContainers,
      projected_demand_containers: decision.projectedDemandContainers, recommended_containers: decision.recommendedContainers,
      ceiling_capped: decision.ceilingCapped, clamp_tripped: decision.clampTripped, estimated_spend_cents: decision.estimatedSpendCents,
      suggested_weekly_cap_cents: decision.suggestedWeeklyCapCents, branch_store_id: branchStoreId, reasons: JSON.stringify(decision.reasons), created_at: now,
    }).onConflict(['run_date', 'technician_id', 'product_id', 'stream']).merge();
  });
}

function nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted }) {
  const baseRate = prior ? Number(prior.calibrated_rate_per_unit) : spec.protocolDose;
  const priorReceiptMs = toValidMs(prior?.last_receipt_at);
  const hasNew = Boolean(latestReceipt && (priorReceiptMs == null || latestReceipt.getTime() > priorReceiptMs));
  return (!sameDayRerun && hasNew)
    ? calibrateRate({ priorRate: spec.protocolDose, currentRate: baseRate, observedRates: buildObservedIntervalRates(techReceipts, techCompleted, spec) })
    : baseRate;
}

function evaluateTechSku({ tech, spec, product, skuCtx, input, soleActiveTech, techCompleted, techUpcoming, now }) {
  const tid = String(tech.id);
  const techReceipts = skuCtx.companyBaseReceipts
    .filter((r) => r.technicianId === tid || (soleActiveTech && !r.technicianId))
    .map((r) => (r.technicianId ? r : { ...r, technicianId: tid }));
  const prior = input.stateRows.find((s) => String(s.technician_id) === tid && String(s.product_id) === skuCtx.pid && s.stream === STREAM_BASE_PEST) || null;
  const lastEvalMs = toValidMs(prior?.last_evaluated_at);
  const lastEvalDate = lastEvalMs != null ? etDateString(new Date(lastEvalMs)) : null;
  const sameDayRerun = lastEvalDate === input.today;
  const latestReceipt = techReceipts.reduce((max, r) => (!max || r.createdAtMs > max.getTime() ? r.createdAt : max), null);
  const calibratedRate = nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted });
  const receiptsSinceEval = lastEvalMs != null ? techReceipts.filter((r) => r.createdAtMs > lastEvalMs && r.createdAtMs <= input.nowMs) : techReceipts.filter((r) => r.date >= input.lookback30);
  const completedSinceEval = countCompletedSinceEval(techCompleted, { lastEvalMs, lastEvalDate, lookback30: input.lookback30, today: input.today, nowMs: input.nowMs });
  const estimatedContainers = estimateTruckContainers({ priorState: prior, sameDayRerun, receiptsSinceEval, completedSinceEval, calibratedRate, packSize: spec.packSize });
  const techClamp = evaluatePhysicsClamp({ trailing56dReceiptContainers: techReceipts.reduce((s, r) => s + r.containers, 0), trailing56dCompletedUnits: techCompleted.length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize });
  const openOrderContainers = openOrderContainersFor({ openOrders: input.openOrders, productId: skuCtx.pid, fallbackUnit: product.inventory_unit, technicianId: tid, soleActiveTech, spec });
  const decision = recommendShadowOrder({
    estimatedContainers, openOrderContainers, upcoming10dWeightedVisits: techUpcoming, calibratedRate, packSize: spec.packSize,
    clampTripped: techClamp.tripped || skuCtx.companyClamp.tripped, clampReason: techClamp.reason || skuCtx.companyClamp.reason,
    trailing8wReceiptCents: Math.round(techReceipts.reduce((s, r) => s + r.containers * skuCtx.unitPriceCents, 0)), unitPriceCents: skuCtx.unitPriceCents,
  });
  const branchStoreId = [...extractStoreNumbersFromText(tech?.supply_store || '')][0] || null;
  return {
    techReceipts, decision,
    statePatch: {
      calibratedRate, estimatedContainers,
      lastReceiptAt: sameDayRerun ? (prior?.last_receipt_at || null) : (latestReceipt || prior?.last_receipt_at || null),
      lastEvaluatedAt: sameDayRerun ? prior.last_evaluated_at : now,
    },
    summary: { technicianId: tid, technicianName: tech.name, productId: skuCtx.pid, productName: product.name, branchStoreId, estimatedContainers, calibratedRate, ...decision },
  };
}

async function runAutoInventoryShadowSweep({ conn = db, now = new Date(), notify = null } = {}) {
  if (!(await conn.schema.hasTable('auto_inventory_shadow_runs'))) return { skipped: 'no_table', evaluated: 0, recommendations: [] };
  const input = await loadShadowInputs(conn, now);
  const activeTechMeta = input.techs.map((tech) => {
    const tid = String(tech.id);
    const techCompleted = input.completedRows.filter((v) => String(v.technician_id) === tid && isBasePestVisit(v))
      .map((v) => ({ d: dateOnlyString(v.scheduled_date), completedAtMs: toValidMs(v.completed_at) })).filter((v) => Boolean(v.d));
    const techUpcoming = input.upcomingRows.filter((v) => String(v.technician_id) === tid && isBasePestVisit(v)).length;
    return { tech, techCompleted, techUpcoming, recent30dCompleted: techCompleted.filter((v) => v.d >= input.lookback30).length };
  }).filter((t) => t.recent30dCompleted > 0 || t.techUpcoming > 0);
  const soleActiveTech = activeTechMeta.length === 1;
  const recommendations = [];
  const scoredReceipts = [];
  for (const { spec, product } of input.matchedSkus) {
    const skuCtx = prepareSkuContext({ spec, product, completedRows: input.completedRows, movementRows: input.movementRows, lookback56: input.lookback56, today: input.today, nowMs: input.nowMs });
    for (const meta of activeTechMeta) {
      const evaluated = evaluateTechSku({ ...meta, spec, product, skuCtx, input, soleActiveTech, now });
      scoredReceipts.push(...evaluated.techReceipts);
      await persistEvaluation(conn, { runDate: input.today, tech: meta.tech, spec, pid: skuCtx.pid, branchStoreId: evaluated.summary.branchStoreId, statePatch: evaluated.statePatch, decision: evaluated.decision, now });
      recommendations.push(evaluated.summary);
    }
  }
  const lookback28 = etDateString(addETDays(now, -28));
  const lookback35 = etDateString(addETDays(now, -35));
  const recentShadowRows = await conn('auto_inventory_shadow_runs').where({ stream: STREAM_BASE_PEST }).where('run_date', '>=', lookback35).where('run_date', '<=', input.today).select('*');
  const scorecard = scoreShadowAgainstReceipts({ shadowRows: recentShadowRows, actualReceipts: scoredReceipts.filter((r) => r.date >= lookback28), spendFromDate: lookback28, spendBeforeDate: input.today });
  const clampedCount = recommendations.filter((r) => r.clampTripped).length;
  if (recommendations.length > 0) {
    try { await ringShadowAlert({ notify, runDate: input.today, recommendations, clampedCount, scorecard }); }
    catch (err) { logger.error(`[auto-inventory-shadow] alert failed: ${err.message}`); }
  }
  return { runDate: input.today, evaluated: recommendations.length, clampedCount, recommendations, scorecard };
}

module.exports = {
  STREAM_BASE_PEST, STREAM_TERMITE_JOB, TRACKED_BASE_SKUS,
  calibrateRate, evaluatePhysicsClamp, isTermiteJobReceipt,
  recommendShadowOrder, scoreShadowAgainstReceipts, buildObservedIntervalRates, runAutoInventoryShadowSweep,
};
