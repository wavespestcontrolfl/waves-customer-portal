/**
 * procurement/auto-inventory-shadow.js — Zero-tech-work Shadow Mode estimator
 * (owner 2026-12-03 "build full auto"; Fable Candidate D).
 * Strictly $0 / shadow-only: never places orders, never writes to
 * products_catalog.inventory_on_hand or legal FDACS records, and requires zero tech work.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, etWeekStart, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../../utils/date-only');
const { convertInventoryQuantity } = require('../inventory-units');
const { restockMeta } = require('../inventory-restock-queue');
const { isPestHouseMixVisit } = require('./pest-house-mix');
const { withCompletionKind } = require('./weekly-buy-list');
const { projectTaurusEligibility } = require('../taurus-yearly-count');
const { fullAutoInventoryLive } = require('../../config/feature-gates');
const { findLiveRestockRequest } = require('./live-restock-request');
const { RECEIVED_SETTLES_SQL, liveOrderSql } = require('./order-dispatch');
const { UNKNOWN_ORDER } = require('../purchase-receipts/receipt-processor');
const { extractStoreNumbersFromText } = require('../purchase-receipts/siteone-tech-attribution');
const { breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { raiserFor } = require('../admin-alert-injected');

const STREAM_BASE_PEST = 'base_pest';
const STREAM_TERMITE_JOB = 'termite_job';
const SOURCE_AUTO_INVENTORY = 'auto_inventory';
const APPROVED_LIVE_BRANCH = '238';
const AUTO_INVENTORY_CAPS = Object.freeze({ perOrder: 20000, monthly: 45000, sourceFilter: SOURCE_AUTO_INVENTORY });
const PER_ORDER_TAX_BUFFER = 1.1;
const CFG = { completionRate: 0.7, horizonDays: 10, spareFloor: 1.0, ceiling: 3.0, clampMult: 1.3, clampDays: 56 };
const FINISHED_STATUSES = ['completed', 'cancelled', 'canceled', 'void', 'rescheduled', 'skipped', 'no_show'];
const TERMITE_JOB_RE = /termite|termiticide|termidor|pre-?treat|pre-?slab|subterranean|soil\s*treat/i;
const INSPECTION_RE = /wdo|inspection|consult|assessment|bond/i;
const STATE_MERGE_COLS = ['pack_size_units', 'pack_unit', 'protocol_rate_per_unit', 'calibrated_rate_per_unit', 'estimated_containers', 'clamp_paused', 'clamp_reason', 'last_receipt_at', 'last_evaluated_at', 'updated_at'];
const TRACKED_BASE_SKUS = Object.freeze([
  { key: 'taurus_sc', pattern: /^taurus\s*sc\b/i, packSize: 78, packUnit: 'fl_oz', protocolDose: 1.6, labelMaxDose: 6.4, fallbackUnitPriceCents: 8663, splitTermiteStream: true },
  { key: 'crosscheck_plus', pattern: /^lesco\s*cross-?check\s*plus\b/i, packSize: 128, packUnit: 'fl_oz', protocolDose: 2.5, labelMaxDose: 6.0, fallbackUnitPriceCents: 3090, splitTermiteStream: true },
]);

const isTrackedBaseSku = (name) => TRACKED_BASE_SKUS.some((s) => s.pattern.test(String(name || '').trim()));
function maxContainersUnderPerOrderCap(unitPriceCents, perOrderCents = AUTO_INVENTORY_CAPS.perOrder) {
  const bufferedUnit = Math.round(Number(unitPriceCents) * PER_ORDER_TAX_BUFFER);
  if (!Number.isFinite(bufferedUnit) || bufferedUnit <= 0 || !Number.isFinite(perOrderCents) || perOrderCents <= 0) return 0;
  return Math.max(0, Math.min(CFG.ceiling, Math.floor(perOrderCents / bufferedUnit)));
}
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const dayDiff = (a, b) => Math.round((new Date(`${a}T12:00:00Z`) - new Date(`${b}T12:00:00Z`)) / 86400000);
const isTermiteTreatment = (v) => (TERMITE_JOB_RE.test(String(v?.service_type || '')) || /termite|pre_?slab|pre_?treat/i.test(String(v?.profile_service_key || v?.service_key_snapshot || ''))) && !INSPECTION_RE.test(String(v?.service_type || ''));
const isBasePestVisit = (v) => !INSPECTION_RE.test(String(v?.service_type || '')) && isPestHouseMixVisit(v);
const toValidMs = (ts) => (ts && Number.isFinite(new Date(ts).getTime()) ? new Date(ts).getTime() : null);
const sameId = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
const asObj = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v) || {}; } catch { return {}; } })() : (v || {}));
const realOrderToken = (val) => { const s = String(val || '').trim(); return s && s.toLowerCase() !== UNKNOWN_ORDER ? s : null; };

function parseYmd(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (validDateOnly(trimmed)) return trimmed;
    const us = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) { const c = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`; return validDateOnly(c) ? c : null; }
  }
  const ms = toValidMs(value);
  return ms != null ? etDateString(new Date(ms)) : null;
}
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
  if (!spec.splitTermiteStream) return false;
  const containers = Number.isFinite(Number(receipt.containers)) ? Number(receipt.containers) : quantityToContainers(receipt.quantity, receipt.unit, spec);
  if (containers < 1.5) return false;
  const rDate = receipt.purchaseDate || parseYmd(receipt.created_at);
  return Boolean(rDate) && termiteDates.some((td) => Math.abs(dayDiff(rDate, td)) <= 2);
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
  const ceiling = CFG.clampMult * ((Math.max(0, trailing56dCompletedUnits) * labelMaxDose) / packSize) + CFG.spareFloor;
  const tripped = trailing56dReceiptContainers > ceiling;
  return { tripped, ceiling: round4(ceiling), reason: tripped ? `56d receipts (${round4(trailing56dReceiptContainers)}) exceeded physics clamp (${round4(ceiling)} containers)` : null };
}
function recommendShadowOrder({ estimatedContainers, openOrderContainers = 0, upcoming10dWeightedVisits, calibratedRate, packSize, clampTripped, clampReason = null, trailing8wReceiptCents = 0, unitPriceCents = 0 }) {
  const projectedDemandContainers = round4((Math.max(0, upcoming10dWeightedVisits) * CFG.completionRate * calibratedRate) / packSize);
  const reorderPoint = projectedDemandContainers + CFG.spareFloor;
  const position = Math.max(0, estimatedContainers) + Math.max(0, openOrderContainers);
  const reasons = [];
  let recommendedContainers = 0;
  let ceilingCapped = false;
  if (clampTripped) reasons.push(clampReason || 'physics_clamp_paused');
  else if (position < reorderPoint) {
    const rawNeed = Math.ceil(reorderPoint - position);
    const maxByCeiling = Math.max(0, Math.floor(CFG.ceiling - position));
    recommendedContainers = Math.min(rawNeed, maxByCeiling);
    ceilingCapped = rawNeed > maxByCeiling;
    if (recommendedContainers > 0) reasons.push('below_reorder_point');
    if (ceilingCapped) reasons.push('capped_at_3_containers');
  }
  return { projectedDemandContainers, recommendedContainers, ceilingCapped, clampTripped: Boolean(clampTripped), estimatedSpendCents: recommendedContainers * Math.max(0, Math.round(unitPriceCents)), suggestedWeeklyCapCents: Math.round((Math.max(0, trailing8wReceiptCents) / 8) * CFG.clampMult), reasons };
}
function mergeSkuLines(actualReceipts) {
  const skuMap = new Map();
  for (const r of actualReceipts || []) {
    if (r.isTermiteJob || !(r.containers > 0) || !r.date) continue;
    const purchaseKey = r.purchaseKey || r.date;
    const techKey = r.technicianId ? String(r.technicianId).toLowerCase() : '__unassigned__';
    const skuKey = `${techKey}|${String(r.productId)}|${purchaseKey}`;
    const lineCents = Number(r.actualLineCents) > 0 ? Math.round(Number(r.actualLineCents)) : null;
    const prev = skuMap.get(skuKey);
    if (!prev) skuMap.set(skuKey, { technicianId: r.technicianId || null, productId: r.productId, purchaseKey, date: r.date, containers: r.containers, actualCents: lineCents });
    else { if (r.date < prev.date) prev.date = r.date; prev.containers += r.containers; prev.actualCents = prev.actualCents != null && lineCents != null ? prev.actualCents + lineCents : null; }
  }
  return [...skuMap.values()];
}
function groupDistinctPurchases(actualReceipts) {
  const purchases = new Map();
  for (const sku of mergeSkuLines(actualReceipts)) {
    const existing = purchases.get(sku.purchaseKey);
    if (!existing) purchases.set(sku.purchaseKey, { date: sku.date, skus: [sku], actualCents: sku.actualCents });
    else { if (sku.date < existing.date) existing.date = sku.date; existing.skus.push(sku); existing.actualCents = existing.actualCents != null && sku.actualCents != null ? existing.actualCents + sku.actualCents : null; }
  }
  return [...purchases.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function allocateShadowForPurchase(skus, pool, windowDays) {
  const scratch = pool.map((s) => s.remaining);
  for (const sku of skus) {
    if (!sku.technicianId) return false;
    const idxs = [];
    for (let i = 0; i < pool.length; i += 1) {
      const s = pool[i];
      if (scratch[i] > 1e-6 && sameId(s.technician_id, sku.technicianId) && String(s.product_id) === String(sku.productId)
        && dayDiff(sku.date, s.runYmd) >= 1 && dayDiff(sku.date, s.runYmd) <= windowDays) idxs.push(i);
    }
    if (idxs.reduce((sum, i) => sum + scratch[i], 0) + 1e-6 < sku.containers) return false;
    let need = sku.containers;
    for (const i of idxs) { const take = Math.min(need, scratch[i]); scratch[i] -= take; need -= take; if (need <= 1e-6) break; }
  }
  for (let i = 0; i < pool.length; i += 1) pool[i].remaining = scratch[i];
  return true;
}
function dedupeWeeklyShadowRows(shadowRows, spendFromDate, spendBeforeDate) {
  const byCycle = new Map();
  for (const s of shadowRows || []) {
    const runYmd = dateOnlyString(s.run_date);
    if (!runYmd || (spendFromDate && runYmd < spendFromDate) || (spendBeforeDate && runYmd >= spendBeforeDate)) continue;
    const etWeek = etWeekStart(new Date(`${runYmd}T12:00:00Z`));
    const key = `${etWeek}|${String(s.technician_id || '').toLowerCase()}|${String(s.product_id)}`;
    const prev = byCycle.get(key);
    if (!prev || runYmd > prev.runYmd) byCycle.set(key, { ...s, runYmd, etWeek, remaining: Number(s.recommended_containers) || 0 });
  }
  return [...byCycle.values()];
}
function scoreShadowAgainstReceipts({ shadowRows, actualReceipts, windowDays = 7, spendFromDate = null, spendBeforeDate = null, unresolvedTimingCount = 0 }) {
  const purchases = groupDistinctPurchases(actualReceipts);
  const alignedShadow = dedupeWeeklyShadowRows(shadowRows, spendFromDate, spendBeforeDate);
  const pool = alignedShadow.filter((s) => s.remaining > 0).sort((a, b) => a.runYmd.localeCompare(b.runYmd));
  let preceded = 0;
  let actualCents = purchases.length > 0 ? 0 : null;
  for (const p of purchases) {
    if (actualCents != null) actualCents = p.actualCents != null ? actualCents + p.actualCents : null;
    if (allocateShadowForPurchase(p.skus, pool, windowDays)) preceded += 1;
  }
  const shadowCents = alignedShadow.reduce((sum, s) => sum + Number(s.estimated_spend_cents || 0), 0);
  const observedWeeks = new Set(alignedShadow.map((s) => s.etWeek)).size;
  const precededPct = purchases.length ? Math.round((preceded / purchases.length) * 100) : null;
  const spendRatio = actualCents != null && actualCents > 0 ? round4(shadowCents / actualCents) : null;
  const ready = unresolvedTimingCount === 0 && observedWeeks >= 4 && purchases.length >= 4 && preceded * 5 >= purchases.length * 4 && actualCents > 0 && shadowCents * 100 <= actualCents * 115;
  return { actualBaseBuys: purchases.length, precededCount: preceded, precededPct, observedWeeks, unresolvedTimingCount, shadowSpendCents: shadowCents, actualSpendCents: actualCents, spendRatio, readyForLive: ready };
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
    if (String(req.product_id) !== String(productId)) continue;
    const rawMeta = asObj(req.metadata);
    if (Array.isArray(rawMeta.allocations) && rawMeta.allocations.length) {
      const alloc = rawMeta.allocations.find((a) => sameId(a.technicianId, technicianId));
      if (alloc && Number(alloc.containers) > 0) total += Number(alloc.containers);
      continue;
    }
    const reqTech = restockMeta(req.metadata).technicianId;
    if (reqTech ? !sameId(reqTech, technicianId) : !soleActiveTech) continue;
    const held = Number(asObj(req.request_payload).orderedQuantity);
    total += quantityToContainers(held > 0 ? held : Number(req.requested_quantity), req.unit || fallbackUnit, spec);
  }
  return round4(total);
}
async function loadOpenOrders(conn, productIds) {
  if (!productIds.length) return [];
  return conn('product_restock_requests as prr')
    .leftJoin('vendor_orders as vo', function liveOrder() { this.on('vo.restock_request_id', 'prr.id').andOn(conn.raw(liveOrderSql('vo'))); })
    .whereIn('prr.product_id', productIds)
    .where((q) => q.where('prr.status', 'ordered').orWhere((live) => live.whereNotNull('vo.id').whereRaw(RECEIVED_SETTLES_SQL)))
    .select('prr.id', 'prr.product_id', 'prr.requested_quantity', 'prr.unit', 'prr.metadata', 'vo.request_payload', 'vo.status as order_status');
}

async function inChunks(ids, fn) { for (let i = 0; i < ids.length; i += 200) await fn(ids.slice(i, i + 200)); }
async function loadEmailMaps(conn, ids) {
  const emailMap = new Map();
  const invoiceMap = new Map();
  if (!ids.length) return { emailMap, invoiceMap };
  const [hasEmails, hasAtts] = await Promise.all([conn.schema.hasTable('emails'), conn.schema.hasTable('email_attachments')]);
  await inChunks(ids, async (chunk) => {
    if (hasEmails) for (const e of await conn('emails').whereIn('id', chunk).select('id', 'received_at')) emailMap.set(String(e.id), e);
    if (hasAtts) for (const a of await conn('email_attachments').whereIn('email_id', chunk).where({ is_invoice: true }).whereNotNull('extracted_data').select('email_id', 'extracted_data')) { const k = String(a.email_id); const data = asObj(a.extracted_data); invoiceMap.set(k, [...(invoiceMap.get(k) || []), ...(Array.isArray(data.invoices) ? data.invoices : [data])]); } // one PDF can hold several invoices
  });
  return { emailMap, invoiceMap };
}
async function loadReceiptEvidence(conn, movementRows) {
  const restockIds = []; const requestIds = new Set(); const emailIds = new Set();
  for (const m of movementRows) {
    const meta = asObj(m.metadata);
    if (m.movement_type === 'restock' && m.id) restockIds.push(m.id);
    if (meta.emailId) emailIds.add(String(meta.emailId));
    if (meta.restockRequestId) requestIds.add(String(meta.restockRequestId));
  }
  const prlByMovement = new Map(); const reqTechMap = new Map(); const reqAllocMap = new Map(); const reqOrderDateMap = new Map();
  if (restockIds.length && await conn.schema.hasTable('purchase_receipt_lines')) {
    await inChunks(restockIds, async (chunk) => {
      for (const prl of await conn('purchase_receipt_lines').whereIn('movement_id', chunk).select('id', 'movement_id', 'email_id', 'vendor', 'order_number', 'shipment_key', 'line_no', 'raw_title', 'quantity')) {
        prlByMovement.set(String(prl.movement_id), prl); if (prl.email_id) emailIds.add(String(prl.email_id));
      }
    });
  }
  if (requestIds.size && await conn.schema.hasTable('product_restock_requests')) {
    const hasVo = await conn.schema.hasTable('vendor_orders');
    await inChunks([...requestIds], async (chunk) => {
      for (const r of await conn('product_restock_requests').whereIn('id', chunk).select('id', 'metadata')) {
        const rawMeta = asObj(r.metadata);
        const tid = restockMeta(r.metadata).technicianId;
        if (tid) reqTechMap.set(String(r.id), String(tid));
        if (Array.isArray(rawMeta.allocations) && rawMeta.allocations.length) reqAllocMap.set(String(r.id), rawMeta.allocations);
      }
      if (hasVo) for (const vo of await conn('vendor_orders').whereIn('restock_request_id', chunk).whereNotNull('placed_at').select('restock_request_id', 'placed_at', 'evidence')) { const ymd = !asObj(vo.evidence).revokedAt ? parseYmd(vo.placed_at) : null; if (ymd && !reqOrderDateMap.has(String(vo.restock_request_id))) reqOrderDateMap.set(String(vo.restock_request_id), ymd); }
    });
  }
  return { prlByMovement, reqTechMap, reqAllocMap, reqOrderDateMap, ...(await loadEmailMaps(conn, [...emailIds])) };
}
async function loadMovementsAndUndos(conn, now, replayFloorYmd, productIds) {
  if (!productIds.length) return { movementRows: [], undoneKeys: new Set(), evidence: { prlByMovement: new Map(), reqTechMap: new Map(), reqAllocMap: new Map(), reqOrderDateMap: new Map(), emailMap: new Map(), invoiceMap: new Map() } };
  const since = new Date(`${replayFloorYmd}T00:00:00Z`);
  const cols = ['id', 'product_id', 'technician_id', 'movement_type', 'quantity', 'unit', 'unit_cost', 'cost_used', 'created_at', 'metadata'];
  const movementRows = await conn('product_inventory_movements').whereIn('product_id', productIds).whereIn('movement_type', ['restock', 'tech_transfer', 'damaged_lost', 'correction'])
    .where('created_at', '>=', new Date(since.getTime() - 86400000)).orderBy('created_at', 'asc').select(cols);
  const undoneKeys = new Set();
  for (const r of movementRows) { const targetId = asObj(r.metadata).undoOfMovementId; const undoMs = toValidMs(r.created_at); if (targetId && undoMs != null && undoMs <= now.getTime()) undoneKeys.add(`${r.product_id}:${targetId}`); }
  return { movementRows, undoneKeys, evidence: await loadReceiptEvidence(conn, movementRows) };
}
function baselineStartFor(stateRow, lookback56) {
  const anchorMs = toValidMs(stateRow?.created_at) ?? toValidMs(stateRow?.last_evaluated_at);
  return anchorMs != null ? etDateString(addETDays(new Date(anchorMs), -CFG.clampDays)) : lookback56;
}
async function loadShadowInputs(conn, now) {
  const today = etDateString(now);
  const lookback56 = etDateString(addETDays(now, -CFG.clampDays));
  const lookback30 = etDateString(addETDays(now, -30));
  const horizonEnd = etDateString(addETDays(now, CFG.horizonDays));
  const stateRows = await conn('auto_inventory_truck_sku_state').select('*');
  const replayFloor = stateRows.reduce((min, s) => { const b = baselineStartFor(s, lookback56); return b < min ? b : min; }, lookback56);
  const completedFloor = etDateString(addETDays(new Date(`${replayFloor}T12:00:00Z`), -30));
  const [techs, catalog, rawCompleted, rawUpcoming] = await Promise.all([
    conn('technicians').where({ active: true }).select('id', 'name', 'supply_store'),
    conn('products_catalog').where({ active: true }).orderBy('category').orderBy('name').orderBy('id').select('id', 'name', 'inventory_unit', 'best_price', 'unit_size_oz'),
    conn('scheduled_services').where('status', 'completed').where('scheduled_date', '>=', completedFloor).where('scheduled_date', '<=', today)
      .select('id', 'technician_id', 'scheduled_date', 'completed_at', 'service_type', 'is_callback', 'service_key_snapshot', 'service_id', 'is_recurring'),
    conn('scheduled_services').where('scheduled_date', '>=', today).where('scheduled_date', '<', horizonEnd)
      .where((q) => q.whereNull('status').orWhereNotIn('status', FINISHED_STATUSES))
      .where((q) => q.whereNotNull('customer_id').orWhereNull('reservation_expires_at'))
      .select('id', 'technician_id', 'scheduled_date', 'service_type', 'is_callback', 'service_key_snapshot', 'service_id', 'is_recurring', 'customer_id', 'property_id', 'window_start'),
  ]);
  const matchedSkus = TRACKED_BASE_SKUS.map((spec) => ({ spec, product: catalog.find((p) => spec.pattern.test(String(p.name || '').trim())) || null })).filter((x) => x.product);
  const trackedIds = matchedSkus.map((x) => x.product.id);
  const [completedRows, rawUpcomingWithKind, moveBundle, openOrders] = await Promise.all([withCompletionKind(rawCompleted, conn), withCompletionKind(rawUpcoming, conn), loadMovementsAndUndos(conn, now, replayFloor, trackedIds), loadOpenOrders(conn, trackedIds)]);
  let upcomingRows = rawUpcomingWithKind;
  if (matchedSkus.some((x) => x.spec.key === 'taurus_sc')) {
    const mixVisits = rawUpcomingWithKind.filter(isBasePestVisit);
    const { fits } = mixVisits.length ? await projectTaurusEligibility(mixVisits, { knex: conn, now }) : { fits: new Map() };
    upcomingRows = rawUpcomingWithKind.map((v) => (fits.has(v.id) ? { ...v, taurus_ok: fits.get(v.id) } : v));
  }
  return { today, lookback56, lookback30, nowMs: now.getTime(), techs, matchedSkus, completedRows, upcomingRows, ...moveBundle, openOrders, stateRows };
}
const moneyClose = (a, b) => a != null && b != null && Math.abs(a - b) <= 0.02;
const strictNum = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : null);
function matchInvoiceExtraction(prl, meta, attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  const expected = realOrderToken(prl?.order_number) || realOrderToken(meta?.orderNumber);
  return expected ? (attachments.find((ex) => String(ex?.invoice_number || '').trim() === expected) || null) : (attachments.length === 1 ? attachments[0] : null);
}
function invoiceReconciles(extracted) {
  if (!extracted || !Array.isArray(extracted.line_items) || !extracted.line_items.length) return false;
  const sub = strictNum(extracted.subtotal); const tot = strictNum(extracted.total); const tax = extracted.tax == null ? 0 : strictNum(extracted.tax);
  if (sub == null || tot == null || tax == null) return false;
  let lineSum = 0;
  for (const l of extracted.line_items) { const q = strictNum(l?.quantity); const u = strictNum(l?.unit_price); const t = strictNum(l?.total); if (q == null || u == null || t == null || !moneyClose(q * u, t)) return false; lineSum += t; }
  return moneyClose(lineSum, sub) && moneyClose(sub + tax, tot);
}
function verifiedExtractedLineTotalCents(prl, extracted) {
  if (!prl || !invoiceReconciles(extracted)) return null;
  const prlOrder = realOrderToken(prl.order_number);
  if (prlOrder && String(extracted.invoice_number || '').trim() !== prlOrder) return null;
  const line = extracted.line_items[Number(prl.line_no) - 1];
  if (!line || (prl.raw_title != null && String(line.description || '').trim() !== String(prl.raw_title).trim()) || (prl.quantity != null && Number(line.quantity) !== Number(prl.quantity))) return null;
  return Number(line.total) > 0 ? Math.round(Number(line.total) * 100) : null;
}
function resolveReceiptSpendCents(m, meta, prl, extracted) {
  if (Number(meta.lineTotalCents) > 0) return Math.round(Number(meta.lineTotalCents));
  const verified = verifiedExtractedLineTotalCents(prl, extracted);
  if (verified != null) return verified;
  if (Number(m.cost_used) > 0) return Math.round(Number(m.cost_used) * 100);
  if (Number(m.unit_cost) > 0 && Number(m.quantity) > 0) return Math.round(Number(m.unit_cost) * Number(m.quantity) * 100);
  return null;
}
function resolvePurchaseDate({ prl, meta, email, extracted, emailId, linkedOrderDate, createdAtMs }) {
  if (String(prl?.vendor || '').toLowerCase() === 'amazon' || meta.source === 'amazon_receipt') {
    return parseYmd(extracted?.order_date || meta.orderDate || meta.purchaseDate);
  }
  const fromDoc = parseYmd(extracted?.invoice_date || extracted?.date || meta.invoiceDate || meta.purchaseDate);
  if (fromDoc) return fromDoc;
  if (meta.restockRequestId) return linkedOrderDate || null;
  if (email?.received_at) return parseYmd(email.received_at);
  return !(prl || emailId) ? etDateString(new Date(createdAtMs)) : null;
}
function resolvePurchaseIdentity(ctx) {
  const { prl, meta, emailId } = ctx;
  const purchaseDate = resolvePurchaseDate(ctx);
  const prlToken = realOrderToken(prl?.order_number) || realOrderToken(prl?.shipment_key) || (prl?.email_id ? `email:${prl.email_id}` : (prl ? `prl:${prl.id}` : null));
  const metaOrder = realOrderToken(meta.orderNumber);
  const purchaseKey = prl ? `${prl.vendor}:${prlToken}` : (metaOrder ? `order:${metaOrder}` : (emailId ? `email:${emailId}` : purchaseDate));
  return { purchaseDate, purchaseKey };
}
function soleTechAtDate(ymd, completedBaseVisits) {
  if (!ymd) return null;
  const start = etDateString(addETDays(new Date(`${ymd}T12:00:00Z`), -30));
  const active = new Set();
  for (const v of completedBaseVisits) {
    if (v.techId && v.d >= start && v.d <= ymd) active.add(v.techId);
    if (active.size > 1) return null;
  }
  return active.size === 1 ? [...active][0] : null;
}
function resolveRestockTechnician(m, meta, evidence, ymd, completedBaseVisits) {
  if (m.technician_id) return String(m.technician_id);
  const linked = meta.restockRequestId ? evidence.reqTechMap.get(String(meta.restockRequestId)) : null;
  return linked || soleTechAtDate(ymd, completedBaseVisits) || null;
}
function splitAllocatedRestock(entry, allocations) {
  const valid = (allocations || []).filter((a) => a && a.technicianId && Number(a.containers) > 0);
  const totalAlloc = valid.reduce((s, a) => s + Number(a.containers), 0);
  if (!valid.length || !(totalAlloc > 0)) return [entry];
  let remCents = entry.actualLineCents;
  return valid.map((a, idx) => {
    const share = Number(a.containers) / totalAlloc;
    const lineCents = remCents == null ? null : (idx === valid.length - 1 ? remCents : Math.round(entry.actualLineCents * share));
    if (remCents != null) remCents -= lineCents;
    return { ...entry, technicianId: String(a.technicianId), containers: round4(entry.containers * share), actualLineCents: lineCents };
  });
}
function buildRestockEntries(m, { pid, product, spec, evidence, completedBaseVisits }) {
  const createdAtMs = toValidMs(m.created_at);
  const containers = quantityToContainers(m.quantity, m.unit || product.inventory_unit, spec);
  if (createdAtMs == null || !(containers > 0)) return [];
  const meta = asObj(m.metadata);
  const prl = m.id ? evidence.prlByMovement.get(String(m.id)) : null;
  const emailId = prl?.email_id || meta.emailId || null;
  const extracted = emailId ? matchInvoiceExtraction(prl, meta, evidence.invoiceMap.get(String(emailId))) : null;
  const linkedOrderDate = meta.restockRequestId ? evidence.reqOrderDateMap?.get(String(meta.restockRequestId)) || null : null;
  const { purchaseDate, purchaseKey } = resolvePurchaseIdentity({ prl, meta, email: emailId ? evidence.emailMap.get(String(emailId)) : null, extracted, emailId, linkedOrderDate, createdAtMs });
  const createdDate = etDateString(new Date(createdAtMs));
  const technicianId = resolveRestockTechnician(m, meta, evidence, purchaseDate || createdDate, completedBaseVisits);
  const base = { id: m.id ? String(m.id) : null, productId: pid, technicianId, date: purchaseDate, createdDate, createdAt: new Date(createdAtMs), createdAtMs, containers, actualLineCents: resolveReceiptSpendCents(m, meta, prl, extracted), purchaseKey };
  const allocs = !m.technician_id && meta.restockRequestId ? evidence.reqAllocMap?.get(String(meta.restockRequestId)) : null;
  return allocs && allocs.length > 1 ? splitAllocatedRestock(base, allocs) : [base];
}
function classifyTermitePurchases(entries, spec, companyTermiteDates) {
  const totals = new Map();
  for (const r of entries) {
    const key = r.purchaseKey || r.id || r.createdDate;
    const prev = totals.get(key) || { containers: 0, date: r.date || r.createdDate };
    prev.containers += r.containers;
    if (r.date && (!prev.date || r.date < prev.date)) prev.date = r.date;
    totals.set(key, prev);
  }
  return entries.map((r) => { const agg = totals.get(r.purchaseKey || r.id || r.createdDate); return { ...r, isTermiteJob: isTermiteJobReceipt({ containers: agg.containers, purchaseDate: agg.date }, spec, companyTermiteDates) }; });
}
function scaledContainerPriceCents(product, spec) {
  const rawPrice = Number(product.best_price);
  if (!(rawPrice > 0)) return spec.fallbackUnitPriceCents;
  const catalogOz = Number(product.unit_size_oz);
  return Math.round((catalogOz > 0 ? rawPrice * (spec.packSize / catalogOz) : rawPrice) * 100);
}

function creditRank(c, toTechId) {
  if (c.techId && sameId(c.techId, toTechId)) return 0;
  return !c.techId ? 1 : 2;
}
function reconcileGarageTransfers(classifiedRestocks, rawTransfers) {
  const credits = classifiedRestocks.map((r) => ({ createdAtMs: r.createdAtMs, techId: r.technicianId, isTermiteJob: r.isTermiteJob, remaining: r.containers })).sort((a, b) => a.createdAtMs - b.createdAtMs);
  const resolved = [];
  for (const t of [...rawTransfers].sort((a, b) => a.createdAtMs - b.createdAtMs)) {
    if (t.fromTechId || !t.toTechId) { resolved.push(t); continue; }
    let need = t.containers;
    const candidates = credits.filter((c) => c.createdAtMs <= t.createdAtMs && c.remaining > 1e-6).sort((a, b) => creditRank(a, t.toTechId) - creditRank(b, t.toTechId) || (a.createdAtMs - b.createdAtMs));
    for (const c of candidates) {
      if (need <= 1e-6) break;
      const take = Math.min(need, c.remaining);
      c.remaining -= take; need -= take;
      if (c.isTermiteJob) continue;
      if (!c.techId || !sameId(c.techId, t.toTechId)) resolved.push({ toTechId: t.toTechId, fromTechId: c.techId || null, createdDate: t.createdDate, containers: take });
    }
    if (need > 1e-6) resolved.push({ toTechId: t.toTechId, fromTechId: null, createdDate: t.createdDate, containers: need });
  }
  return resolved;
}
function prepareSkuContext({ spec, product, completedRows, movementRows, undoneKeys, evidence, lookback56, today, nowMs }) {
  const pid = String(product.id);
  const unitPriceCents = scaledContainerPriceCents(product, spec);
  const companyTermiteDates = completedRows.filter(isTermiteTreatment).map((v) => dateOnlyString(v.scheduled_date)).filter(Boolean);
  const completedBaseVisits = completedRows.filter(isBasePestVisit).map((v) => ({ techId: v.technician_id ? String(v.technician_id) : null, d: dateOnlyString(v.scheduled_date) })).filter((v) => Boolean(v.d));
  const activeMoves = movementRows.filter((m) => String(m.product_id) === pid && !(m.id && undoneKeys.has(`${pid}:${m.id}`)));
  const rawRestocks = activeMoves.filter((m) => m.movement_type === 'restock')
    .flatMap((m) => buildRestockEntries(m, { pid, product, spec, evidence, completedBaseVisits })).filter((r) => r && r.createdAtMs <= nowMs);
  const classifiedRestocks = classifyTermitePurchases(rawRestocks, spec, companyTermiteDates);
  const activeRestocks = classifiedRestocks.filter((r) => !r.isTermiteJob);
  const windowBaseReceipts = activeRestocks.filter((r) => (r.date ? (r.date >= lookback56 && r.date <= today) : (r.createdDate >= lookback56 && r.createdDate <= today)));
  const rawTransfers = activeMoves.filter((m) => m.movement_type === 'tech_transfer').map((m) => {
    const createdAtMs = toValidMs(m.created_at);
    const meta = asObj(m.metadata);
    const containers = quantityToContainers(m.quantity, m.unit || product.inventory_unit, spec);
    if (createdAtMs == null || createdAtMs > nowMs || !(containers > 0) || meta.source !== 'garage_transfer') return null;
    return { toTechId: m.technician_id ? String(m.technician_id) : null, fromTechId: meta.fromTechnicianId ? String(meta.fromTechnicianId) : null, createdAtMs, createdDate: etDateString(new Date(createdAtMs)), containers };
  }).filter((t) => t && t.createdDate <= today);
  const transfers = reconcileGarageTransfers(classifiedRestocks, rawTransfers);
  const losses = activeMoves.filter((m) => m.movement_type === 'damaged_lost' && m.technician_id).map((m) => {
    const createdAtMs = toValidMs(m.created_at);
    const containers = quantityToContainers(Math.abs(Number(m.quantity)), m.unit || product.inventory_unit, spec);
    return createdAtMs != null && createdAtMs <= nowMs && containers > 0 ? { techId: String(m.technician_id), createdDate: etDateString(new Date(createdAtMs)), containers } : null;
  }).filter((l) => l && l.createdDate <= today);
  const companyClamp = evaluatePhysicsClamp({ trailing56dReceiptContainers: windowBaseReceipts.reduce((s, r) => s + r.containers, 0), trailing56dCompletedUnits: completedBaseVisits.filter((v) => v.d >= lookback56).length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize });
  return { pid, unitPriceCents, activeRestocks, windowBaseReceipts, transfers, losses, companyClamp };
}
function replayTruckContainers({ tid, skuCtx, techCompleted, calibratedRate, packSize, baselineStart, today, nowMs }) {
  const inRange = (d) => d >= baselineStart && d <= today;
  const events = [];
  for (const r of skuCtx.activeRestocks) if (sameId(r.technicianId, tid) && inRange(r.createdDate)) events.push({ day: r.createdDate, order: 0, delta: r.containers });
  for (const t of skuCtx.transfers) {
    if (sameId(t.toTechId, t.fromTechId) || !inRange(t.createdDate)) continue;
    const sign = sameId(t.toTechId, tid) ? 1 : (sameId(t.fromTechId, tid) ? -1 : 0);
    if (sign) events.push({ day: t.createdDate, order: 1, delta: sign * t.containers });
  }
  for (const l of skuCtx.losses || []) if (sameId(l.techId, tid) && inRange(l.createdDate)) events.push({ day: l.createdDate, order: 1, delta: -l.containers });
  for (const v of techCompleted) if (inRange(v.d) && (v.completedAtMs == null || v.completedAtMs <= nowMs)) events.push({ day: v.d, order: 2, delta: -(calibratedRate / packSize) });
  events.sort((a, b) => a.day.localeCompare(b.day) || (a.order - b.order));
  let balance = CFG.spareFloor;
  for (const ev of events) balance = Math.max(0, balance + ev.delta);
  return round4(balance);
}
function nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted }) {
  const baseRate = prior ? Number(prior.calibrated_rate_per_unit) : spec.protocolDose;
  const priorReceiptMs = toValidMs(prior?.last_receipt_at);
  const hasNew = Boolean(latestReceipt && (priorReceiptMs == null || latestReceipt.getTime() > priorReceiptMs));
  return (!sameDayRerun && hasNew) ? calibrateRate({ priorRate: spec.protocolDose, currentRate: baseRate, observedRates: buildObservedIntervalRates(techReceipts, techCompleted, spec) }) : baseRate;
}

function evaluateTechSku({ tech, spec, product, skuCtx, input, soleActiveTech, techCompleted, techUpcoming, now }) {
  const tid = String(tech.id);
  const techReceipts = skuCtx.windowBaseReceipts.filter((r) => sameId(r.technicianId, tid));
  const prior = input.stateRows.find((s) => sameId(s.technician_id, tid) && String(s.product_id) === skuCtx.pid && s.stream === STREAM_BASE_PEST) || null;
  const lastEvalMs = toValidMs(prior?.last_evaluated_at);
  const sameDayRerun = lastEvalMs != null && etDateString(new Date(lastEvalMs)) === input.today;
  const baselineStart = baselineStartFor(prior, input.lookback56);
  const completed56 = techCompleted.filter((v) => v.d >= input.lookback56);
  const latestReceipt = techReceipts.reduce((max, r) => (!max || r.createdAtMs > max.getTime() ? r.createdAt : max), null);
  const calibratedRate = nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted: completed56 });
  const estimatedContainers = replayTruckContainers({ tid, skuCtx, techCompleted, calibratedRate, packSize: spec.packSize, baselineStart, today: input.today, nowMs: input.nowMs });
  const techClamp = evaluatePhysicsClamp({ trailing56dReceiptContainers: techReceipts.reduce((s, r) => s + r.containers, 0), trailing56dCompletedUnits: completed56.length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize });
  const openOrderContainers = openOrderContainersFor({ openOrders: input.openOrders, productId: skuCtx.pid, fallbackUnit: product.inventory_unit, technicianId: tid, soleActiveTech, spec });
  const trailing8wReceiptCents = Math.round(techReceipts.reduce((s, r) => s + (r.actualLineCents ?? r.containers * skuCtx.unitPriceCents), 0));
  const decision = recommendShadowOrder({ estimatedContainers, openOrderContainers, upcoming10dWeightedVisits: techUpcoming, calibratedRate, packSize: spec.packSize, clampTripped: techClamp.tripped || skuCtx.companyClamp.tripped, clampReason: techClamp.reason || skuCtx.companyClamp.reason, trailing8wReceiptCents, unitPriceCents: skuCtx.unitPriceCents });
  const branchStoreId = [...extractStoreNumbersFromText(tech?.supply_store || '')][0] || null;
  const lastReceiptAt = sameDayRerun ? (prior?.last_receipt_at || null) : (latestReceipt || prior?.last_receipt_at || null);
  return {
    decision,
    statePatch: { calibratedRate, estimatedContainers, lastReceiptAt, lastEvaluatedAt: sameDayRerun ? prior.last_evaluated_at : now },
    summary: { technicianId: tid, technicianName: tech.name, productId: skuCtx.pid, productName: product.name, branchStoreId, estimatedContainers, calibratedRate, ...decision },
  };
}
async function persistEvaluation(conn, { runDate, tech, spec, pid, branchStoreId, statePatch, decision, now }) {
  await conn.transaction(async (trx) => {
    await trx('auto_inventory_truck_sku_state').insert({ technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, pack_size_units: spec.packSize, pack_unit: spec.packUnit, protocol_rate_per_unit: spec.protocolDose, calibrated_rate_per_unit: statePatch.calibratedRate, estimated_containers: statePatch.estimatedContainers, clamp_paused: decision.clampTripped, clamp_reason: decision.clampTripped ? (decision.reasons[0] || 'physics_clamp_paused') : null, last_receipt_at: statePatch.lastReceiptAt, last_evaluated_at: statePatch.lastEvaluatedAt, created_at: now, updated_at: now }).onConflict(['technician_id', 'product_id', 'stream']).merge(STATE_MERGE_COLS);
    await trx('auto_inventory_shadow_runs').insert({ run_date: runDate, technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, estimated_containers: statePatch.estimatedContainers, projected_demand_containers: decision.projectedDemandContainers, recommended_containers: decision.recommendedContainers, ceiling_capped: decision.ceilingCapped, clamp_tripped: decision.clampTripped, estimated_spend_cents: decision.estimatedSpendCents, suggested_weekly_cap_cents: decision.suggestedWeeklyCapCents, branch_store_id: branchStoreId, reasons: JSON.stringify(decision.reasons), created_at: now }).onConflict(['run_date', 'technician_id', 'product_id', 'stream']).merge();
  });
}
async function expireStaleAutoInventoryRequests(conn, today) {
  if (!(await conn.schema.hasTable('product_restock_requests'))) return 0;
  const staleRows = await conn('product_restock_requests')
    .where({ status: 'open', source: SOURCE_AUTO_INVENTORY })
    .whereRaw("COALESCE(metadata->>'shadowRunDate', '') < ?", [today])
    .whereRaw("NOT EXISTS (SELECT 1 FROM vendor_orders WHERE vendor_orders.restock_request_id = product_restock_requests.id AND NOT (vendor_orders.status = 'needs_review' AND vendor_orders.error LIKE 'dry_run:%' AND vendor_orders.placed_at IS NULL))")
    .select('id', 'metadata');
  if (!staleRows.length) return 0;
  const { retireRequestBell } = require('./order-dispatch');
  let cancelled = 0;
  for (const row of staleRows) {
    const nextMeta = { ...asObj(row.metadata), expiredBefore: today };
    const n = await conn('product_restock_requests').where({ id: row.id, status: 'open' }).update({
      status: 'cancelled',
      updated_at: new Date(),
      metadata: JSON.stringify(nextMeta),
    });
    if (n) {
      cancelled += n;
      if (await conn.schema.hasTable('notifications')) {
        try { await retireRequestBell(conn, row.id); } catch { /* best-effort bell cleanup */ }
      }
    }
  }
  return cancelled;
}
function allocateContainers(demands, cap) {
  let remaining = cap;
  const out = [];
  for (const d of demands || []) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(d.containers) || 0);
    if (take > 0) { out.push({ technicianId: String(d.tech.id), containers: take }); remaining -= take; }
  }
  return out;
}
async function enqueueAutoInventoryOrder(conn, { spec, product, tech, demands = null, branchStoreId, containers, unitPriceCents, today, now }) {
  if (String(branchStoreId || '').trim() !== APPROVED_LIVE_BRANCH) return { skipped: 'unapproved_branch' };
  const cappedContainers = Math.min(Number(containers) || 0, maxContainersUnderPerOrderCap(unitPriceCents));
  if (!Number.isInteger(cappedContainers) || cappedContainers < 1) return { skipped: 'over_per_order_cap' };
  const exactPackQty = cappedContainers * spec.packSize;
  const allocations = allocateContainers(demands || (tech ? [{ tech, containers: cappedContainers }] : []), cappedContainers);
  const singleTechId = allocations.length === 1 ? allocations[0].technicianId : null;
  const techLabel = demands && demands.length > 1 ? `${demands.length} Branch #${APPROVED_LIVE_BRANCH} techs` : (tech?.name || `Branch #${APPROVED_LIVE_BRANCH}`);
  const { lockProductPricing, vendorPricingFor } = require('./auto-reorder');
  const { findLiveAutoOrder, _internals: { adapterKeyFor } } = require('./order-dispatch');
  return conn.transaction(async (trx) => {
    await lockProductPricing(trx, product.id);
    const fresh = await trx('products_catalog').where({ id: product.id }).forUpdate().first('id', 'name', 'active', 'inventory_unit', 'inventory_on_hand');
    if (!fresh || fresh.active === false || !isTrackedBaseSku(fresh.name)) return { skipped: 'product_ineligible' };
    if (await findLiveRestockRequest(trx, product.id)) return { skipped: 'existing_live_request' };
    if (await findLiveAutoOrder(trx, product.id)) return { skipped: 'existing_live_order' };
    const vendors = await trx('vendors').where({ active: true }).select('id', 'name', 'code');
    const siteone = vendors.find((v) => adapterKeyFor(v) === 'siteone');
    if (!siteone) return { skipped: 'no_siteone_vendor' };
    const pricing = await vendorPricingFor(trx, product.id, siteone.id, now);
    if (!pricing?.vendor_sku) return { skipped: 'no_siteone_pricing' };
    const onHand = Number.isFinite(Number(fresh.inventory_on_hand)) ? Number(fresh.inventory_on_hand) : null;
    const stockDelta = fresh.inventory_unit ? convertInventoryQuantity(exactPackQty, spec.packUnit, fresh.inventory_unit) : null;
    const inserted = await trx('product_restock_requests').insert({
      product_id: product.id,
      status: 'open',
      priority: 'normal',
      requested_quantity: exactPackQty,
      unit: spec.packUnit,
      current_stock: onHand,
      target_stock: onHand != null && stockDelta != null ? round4(onHand + stockDelta) : exactPackQty,
      vendor: siteone.name,
      reason: `Full-auto inventory: ${cappedContainers} container(s) of ${product.name} for ${techLabel} (Branch #${APPROVED_LIVE_BRANCH})`,
      source: SOURCE_AUTO_INVENTORY,
      created_by_name: 'Full-auto inventory',
      metadata: {
        vendorId: siteone.id,
        vendorSku: pricing.vendor_sku,
        vendorProductUrl: pricing.vendor_product_url || null,
        technicianId: singleTechId,
        allocations,
        branchStoreId: APPROVED_LIVE_BRANCH,
        shadowRunDate: today,
        skuKey: spec.key,
        containers: cappedContainers,
        packSizeUnits: spec.packSize,
        packUnit: spec.packUnit,
      },
      created_at: now,
      updated_at: now,
    })
      .onConflict(trx.raw("(product_id) WHERE status NOT IN ('received', 'cancelled') AND source = 'auto_inventory'"))
      .ignore()
      .returning('*');
    const request = inserted?.[0];
    const unfilledContainers = Math.max(0, (Number(containers) || 0) - cappedContainers);
    return request ? { queued: true, requestId: request.id, containers: cappedContainers, unfilledContainers, estimatedSpendCents: cappedContainers * Math.max(0, Math.round(unitPriceCents)), productId: String(product.id), productName: product.name } : { skipped: 'concurrent_request' };
  });
}
const SKIP_REASON_LABELS = Object.freeze({
  missing_supply_store: 'missing store',
  unapproved_branch: 'unapproved branch',
  open_request_exists: 'open request',
  cap_exceeded: 'cap reached',
  concurrent_request: 'already queued',
});
const formatSkipReason = (code) => SKIP_REASON_LABELS[code] || String(code || 'other').replace(/_/g, ' ');

function buildShadowAlertCopy({ clampedCount, liveMode, queuedOrders, skippedOrders, orderCount, totalDollars, scorecard }) {
  const unfilledTotal = queuedOrders.reduce((s, q) => s + Number(q.unfilledContainers || 0), 0);
  const skippedCount = skippedOrders.length;
  let rawAction = liveMode ? `full-auto buy check (${queuedOrders.length} queued)` : `shadow buy check (${orderCount} would order)`;
  if (clampedCount > 0) rawAction = `review shadow clamp (${clampedCount} paused)`;
  else if (liveMode && skippedCount > 0 && queuedOrders.length === 0) rawAction = `review skipped auto-order (${skippedCount})`;
  const scorePart = scorecard.actualBaseBuys > 0
    ? `4-wk hit ${scorecard.precededPct}% (${scorecard.precededCount}/${scorecard.actualBaseBuys}), zero orders placed.`
    : 'zero orders placed while shadow tracks receipts.';
  const unfilledNote = unfilledTotal > 0 ? ` (${unfilledTotal} bottle(s) trimmed by $200 cap)` : '';
  const skipNote = skippedCount > 0 ? ` (${skippedCount} skipped: ${[...new Set(skippedOrders.map((s) => formatSkipReason(s.reason)))].join(', ')})` : '';
  const rawWhy = cutAtWord(liveMode
    ? `Queued ${queuedOrders.length} live SiteOne Will Call item(s) (~$${totalDollars})${unfilledNote}${skipNote} for 5:10 AM Mac dispatch.`
    : `Would order ${orderCount} item(s) (~$${totalDollars}); ${scorePart}`, MAX_WHY_CHARS);
  return {
    unfilledTotal,
    skippedCount,
    action: cutAtWord(breaksAlertRules(rawAction) ? 'review Friday shadow report' : rawAction, 48),
    why: breaksAlertRules(rawWhy) ? 'Weekly inventory comparison logged.' : rawWhy,
  };
}
async function ringShadowAlert({ notify, runDate, recommendations, clampedCount, scorecard, liveMode = false, queuedOrders = [], skippedOrders = [] }) {
  const orderCount = recommendations.filter((r) => r.recommendedContainers > 0).length;
  const totalCents = liveMode
    ? queuedOrders.reduce((s, q) => s + Number(q.estimatedSpendCents || 0), 0)
    : recommendations.reduce((s, r) => s + r.estimatedSpendCents, 0);
  const totalDollars = (totalCents / 100).toFixed(2);
  const { unfilledTotal, skippedCount, action, why } = buildShadowAlertCopy({ clampedCount, liveMode, queuedOrders, skippedOrders, orderCount, totalDollars, scorecard });
  const needsAttention = clampedCount > 0 || (liveMode && skippedCount > 0);
  return raiserFor(notify)('system', { area: 'Inventory', action, why, severity: needsAttention ? 'needs-you' : 'fyi', link: '/admin/inventory?tab=restock', subject: { type: 'check', id: `auto-inv-shadow:${runDate}` }, doneWhen: 'reviewed', who: 'person' }, { bell: needsAttention, fyiRow: true, dedupeKey: `auto-inv-shadow:${runDate}`, metadata: { runDate, orderCount, clampedCount, scorecard, liveMode, queuedCount: queuedOrders.length, skippedCount, skippedOrders, unfilledTotal } });
}
function branch238OrderEligible(evaluated) {
  return evaluated.decision.recommendedContainers >= 1
    && !evaluated.decision.clampTripped
    && String(evaluated.summary.branchStoreId || '').trim() === APPROVED_LIVE_BRANCH;
}
function branchSkipReason(evaluated) {
  if (evaluated.decision.recommendedContainers < 1 || evaluated.decision.clampTripped) return null;
  const branch = String(evaluated.summary.branchStoreId || '').trim();
  if (branch === APPROVED_LIVE_BRANCH) return null;
  return branch ? 'unapproved_branch' : 'missing_supply_store';
}
async function appendSkipReasonOnShadowRuns(conn, { runDate, techIds, pid, reason }) {
  if (!techIds.length || !reason) return;
  const tag = `skip:${reason}`;
  const rows = await conn('auto_inventory_shadow_runs')
    .where({ run_date: runDate, product_id: pid, stream: STREAM_BASE_PEST })
    .whereIn('technician_id', techIds)
    .select('id', 'reasons');
  for (const row of rows) {
    const existing = Array.isArray(row.reasons) ? row.reasons : (() => { try { return JSON.parse(row.reasons || '[]'); } catch { return []; } })();
    if (existing.includes(tag)) continue;
    await conn('auto_inventory_shadow_runs').where({ id: row.id }).update({ reasons: JSON.stringify([...existing, tag]) });
  }
}
function applyBranchSkipIfNeeded({ liveMode, evaluated, skuCtx, product, skippedOrders }) {
  if (!liveMode) return;
  const bSkip = branchSkipReason(evaluated);
  if (!bSkip) return;
  evaluated.decision.reasons = [...evaluated.decision.reasons, `skip:${bSkip}`];
  evaluated.summary.reasons = evaluated.decision.reasons;
  skippedOrders.push({ technicianId: evaluated.summary.technicianId, technicianName: evaluated.summary.technicianName, productId: skuCtx.pid, productName: product.name, containers: evaluated.decision.recommendedContainers, estimatedSpendCents: evaluated.decision.estimatedSpendCents, reason: bSkip });
}
async function processBranch238Demands({ conn, spec, product, skuCtx, branch238Demands, today, now, queuedOrders, skippedOrders }) {
  const branch238Containers = branch238Demands.reduce((s, d) => s + d.containers, 0);
  if (branch238Containers < 1) return;
  const enq = await enqueueAutoInventoryOrder(conn, { spec, product, tech: branch238Demands[0].tech, demands: branch238Demands, branchStoreId: APPROVED_LIVE_BRANCH, containers: branch238Containers, unitPriceCents: skuCtx.unitPriceCents, today, now });
  if (enq.queued) {
    queuedOrders.push(enq);
  } else if (enq.skipped) {
    skippedOrders.push({ productId: skuCtx.pid, productName: product.name, containers: branch238Containers, reason: enq.skipped });
    await appendSkipReasonOnShadowRuns(conn, { runDate: today, techIds: branch238Demands.map((d) => d.tech.id), pid: skuCtx.pid, reason: enq.skipped });
  }
}
async function runAutoInventoryShadowSweep({ conn = db, now = new Date(), notify = null, env = process.env } = {}) {
  if (!(await conn.schema.hasTable('auto_inventory_shadow_runs'))) return { skipped: 'no_table', evaluated: 0, recommendations: [] };
  const input = await loadShadowInputs(conn, now);
  const liveMode = fullAutoInventoryLive(env);
  await expireStaleAutoInventoryRequests(conn, input.today);
  const activeTechMeta = input.techs.map((tech) => {
    const tid = String(tech.id);
    const techCompleted = input.completedRows.filter((v) => sameId(v.technician_id, tid) && isBasePestVisit(v)).map((v) => ({ d: dateOnlyString(v.scheduled_date), completedAtMs: toValidMs(v.completed_at) })).filter((v) => Boolean(v.d));
    const techUpcomingRows = input.upcomingRows.filter((v) => sameId(v.technician_id, tid) && isBasePestVisit(v));
    const techUpcomingTaurus = techUpcomingRows.filter((v) => v.taurus_ok === true).length;
    return { tech, techCompleted, techUpcoming: techUpcomingRows.length, techUpcomingTaurus, recent30dCompleted: techCompleted.filter((v) => v.d >= input.lookback30).length };
  }).filter((t) => t.recent30dCompleted > 0 || t.techUpcoming > 0);
  const soleActiveTech = activeTechMeta.length === 1;
  const recommendations = [];
  const queuedOrders = [];
  const skippedOrders = [];
  const allWindowReceipts = [];
  for (const { spec, product } of input.matchedSkus) {
    const skuCtx = prepareSkuContext({ spec, product, completedRows: input.completedRows, movementRows: input.movementRows, undoneKeys: input.undoneKeys, evidence: input.evidence, lookback56: input.lookback56, today: input.today, nowMs: input.nowMs });
    allWindowReceipts.push(...skuCtx.windowBaseReceipts);
    const branch238Demands = [];
    for (const meta of activeTechMeta) {
      const evaluated = evaluateTechSku({ ...meta, techUpcoming: spec.key === 'taurus_sc' ? meta.techUpcomingTaurus : meta.techUpcoming, spec, product, skuCtx, input, soleActiveTech, now });
      applyBranchSkipIfNeeded({ liveMode, evaluated, skuCtx, product, skippedOrders });
      await persistEvaluation(conn, { runDate: input.today, tech: meta.tech, spec, pid: skuCtx.pid, branchStoreId: evaluated.summary.branchStoreId, statePatch: evaluated.statePatch, decision: evaluated.decision, now });
      recommendations.push(evaluated.summary);
      if (liveMode && branch238OrderEligible(evaluated)) branch238Demands.push({ tech: meta.tech, containers: evaluated.decision.recommendedContainers });
    }
    if (liveMode) await processBranch238Demands({ conn, spec, product, skuCtx, branch238Demands, today: input.today, now, queuedOrders, skippedOrders });
  }
  const lookback28 = etDateString(addETDays(now, -28));
  const recentShadowRows = await conn('auto_inventory_shadow_runs').where({ stream: STREAM_BASE_PEST }).where('run_date', '>=', lookback28).where('run_date', '<', input.today).select('*');
  const unresolvedTimingCount = allWindowReceipts.filter((r) => !r.date && r.createdDate > lookback28 && r.createdDate <= input.today).length;
  const scorecard = scoreShadowAgainstReceipts({ shadowRows: recentShadowRows, actualReceipts: allWindowReceipts.filter((r) => r.date && r.date > lookback28 && r.date <= input.today), spendFromDate: lookback28, spendBeforeDate: input.today, unresolvedTimingCount });
  const clampedCount = recommendations.filter((r) => r.clampTripped).length;
  if (recommendations.length > 0) try { await ringShadowAlert({ notify, runDate: input.today, recommendations, clampedCount, scorecard, liveMode, queuedOrders, skippedOrders }); } catch (err) { logger.error(`[auto-inventory-shadow] alert failed: ${err.message}`); }
  return { runDate: input.today, evaluated: recommendations.length, clampedCount, recommendations, scorecard, liveMode, queuedOrders, skippedOrders };
}
module.exports = { STREAM_BASE_PEST, STREAM_TERMITE_JOB, SOURCE_AUTO_INVENTORY, AUTO_INVENTORY_CAPS, TRACKED_BASE_SKUS, isTrackedBaseSku, maxContainersUnderPerOrderCap, splitAllocatedRestock, calibrateRate, evaluatePhysicsClamp, isTermiteJobReceipt, recommendShadowOrder, scoreShadowAgainstReceipts, buildObservedIntervalRates, expireStaleAutoInventoryRequests, enqueueAutoInventoryOrder, branchSkipReason, buildShadowAlertCopy, runAutoInventoryShadowSweep };
