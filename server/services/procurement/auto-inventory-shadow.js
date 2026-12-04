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
const { withCompletionKind } = require('./weekly-buy-list');
const { RECEIVED_SETTLES_SQL, liveOrderSql } = require('./order-dispatch');
const { UNKNOWN_ORDER } = require('../purchase-receipts/receipt-processor');
const { extractStoreNumbersFromText } = require('../purchase-receipts/siteone-tech-attribution');
const { breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { raiserFor } = require('../admin-alert-injected');

const STREAM_BASE_PEST = 'base_pest';
const STREAM_TERMITE_JOB = 'termite_job';
const COMPLETION_RATE = 0.7;
const HORIZON_DAYS = 10;
const SPARE_FLOOR_CONTAINERS = 1.0;
const CONTAINER_CEILING = 3.0;
const CLAMP_MULTIPLIER = 1.3;
const CLAMP_WINDOW_DAYS = 56;
const FINISHED_STATUSES = ['completed', 'cancelled', 'canceled', 'void', 'rescheduled', 'skipped', 'no_show'];
const TERMITE_JOB_RE = /termite|pre-?treat/i;
const INSPECTION_RE = /wdo|inspection|consult|assessment|bond/i;
const STATE_MERGE_COLS = ['pack_size_units', 'pack_unit', 'protocol_rate_per_unit', 'calibrated_rate_per_unit', 'estimated_containers', 'clamp_paused', 'clamp_reason', 'last_receipt_at', 'last_evaluated_at', 'updated_at'];
const TRACKED_BASE_SKUS = Object.freeze([
  { key: 'taurus_sc', pattern: /^taurus\s*sc\b/i, packSize: 78, packUnit: 'fl_oz', protocolDose: 1.6, labelMaxDose: 6.4, fallbackUnitPriceCents: 8663, splitTermiteStream: true },
  { key: 'crosscheck_plus', pattern: /^lesco\s*cross-?check\s*plus\b/i, packSize: 128, packUnit: 'fl_oz', protocolDose: 2.5, labelMaxDose: 6.0, fallbackUnitPriceCents: 3090, splitTermiteStream: false },
]);
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const dayDiff = (a, b) => Math.round((new Date(`${a}T12:00:00Z`) - new Date(`${b}T12:00:00Z`)) / 86400000);
const isTermiteTreatment = (v) => TERMITE_JOB_RE.test(String(v?.service_type || '')) && !INSPECTION_RE.test(String(v?.service_type || ''));
const isBasePestVisit = (v) => !INSPECTION_RE.test(String(v?.service_type || '')) && isPestHouseMixVisit(v);
const toValidMs = (ts) => (ts && Number.isFinite(new Date(ts).getTime()) ? new Date(ts).getTime() : null);
const sameId = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
const asObj = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v) || {}; } catch { return {}; } })() : (v || {}));
const realOrderToken = (val) => { const s = String(val || '').trim(); return s && s.toLowerCase() !== UNKNOWN_ORDER ? s : null; };

function parseYmd(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const iso = value.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) return iso[1];
    const us = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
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
  const containers = Number.isFinite(Number(receipt.containers))
    ? Number(receipt.containers)
    : quantityToContainers(receipt.quantity, receipt.unit, spec);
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

function groupDistinctPurchases(actualReceipts) {
  const skuMap = new Map();
  for (const r of actualReceipts || []) {
    if (r.isTermiteJob || !(r.containers > 0) || !r.date) continue;
    const purchaseKey = r.purchaseKey || r.date;
    const skuKey = `${String(r.technicianId || '').toLowerCase()}|${String(r.productId)}|${purchaseKey}`;
    const lineCents = Number.isFinite(Number(r.actualLineCents)) && Number(r.actualLineCents) > 0 ? Math.round(Number(r.actualLineCents)) : null;
    const prev = skuMap.get(skuKey);
    if (!prev) {
      skuMap.set(skuKey, { technicianId: r.technicianId, productId: r.productId, purchaseKey, date: r.date, actualCents: lineCents });
    } else {
      if (r.date < prev.date) prev.date = r.date;
      prev.actualCents = prev.actualCents != null && lineCents != null ? prev.actualCents + lineCents : null;
    }
  }
  const purchases = new Map();
  for (const sku of skuMap.values()) {
    const buyKey = `${String(sku.technicianId || '').toLowerCase()}|${sku.purchaseKey}`;
    const existing = purchases.get(buyKey);
    if (!existing) purchases.set(buyKey, { skus: [sku], actualCents: sku.actualCents });
    else {
      existing.skus.push(sku);
      existing.actualCents = existing.actualCents != null && sku.actualCents != null ? existing.actualCents + sku.actualCents : null;
    }
  }
  return [...purchases.values()];
}

function skuPrecededByShadow(sku, shadowRows, windowDays) {
  return (shadowRows || []).some((s) => {
    if (!sameId(s.technician_id, sku.technicianId) || String(s.product_id) !== String(sku.productId)) return false;
    if (Number(s.recommended_containers) <= 0) return false;
    const runYmd = dateOnlyString(s.run_date);
    const diff = runYmd ? dayDiff(sku.date, runYmd) : -1;
    return diff >= 1 && diff <= windowDays;
  });
}

function scoreShadowAgainstReceipts({ shadowRows, actualReceipts, windowDays = 7, spendFromDate = null, spendBeforeDate = null }) {
  const purchases = groupDistinctPurchases(actualReceipts);
  let preceded = 0;
  let actualCents = purchases.length > 0 ? 0 : null;
  for (const p of purchases) {
    if (actualCents != null) actualCents = p.actualCents != null ? actualCents + p.actualCents : null;
    if (p.skus.every((sku) => skuPrecededByShadow(sku, shadowRows, windowDays))) preceded += 1;
  }
  const shadowCents = (shadowRows || []).filter((s) => {
    const runYmd = dateOnlyString(s.run_date);
    return Boolean(runYmd) && (!spendFromDate || runYmd >= spendFromDate) && (!spendBeforeDate || runYmd < spendBeforeDate);
  }).reduce((sum, s) => sum + Number(s.estimated_spend_cents || 0), 0);
  const precededPct = purchases.length ? Math.round((preceded / purchases.length) * 100) : null;
  const spendRatio = actualCents != null && actualCents > 0 ? round4(shadowCents / actualCents) : null;
  return {
    actualBaseBuys: purchases.length, precededCount: preceded, precededPct,
    shadowSpendCents: shadowCents, actualSpendCents: actualCents, spendRatio,
    readyForLive: purchases.length >= 4 && precededPct >= 80 && spendRatio != null && spendRatio <= 1.15,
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
    if (String(req.product_id) !== String(productId)) continue;
    const reqTech = restockMeta(req.metadata).technicianId;
    if (reqTech ? !sameId(reqTech, technicianId) : !soleActiveTech) continue;
    const held = Number(asObj(req.request_payload).orderedQuantity);
    const qty = held > 0 ? held : Number(req.requested_quantity);
    total += quantityToContainers(qty, req.unit || fallbackUnit, spec);
  }
  return round4(total);
}

async function loadOpenOrders(conn, productIds) {
  if (!productIds.length) return [];
  return conn('product_restock_requests as prr')
    .leftJoin('vendor_orders as vo', function liveOrder() {
      this.on('vo.restock_request_id', 'prr.id').andOn(conn.raw(liveOrderSql('vo')));
    })
    .whereIn('prr.product_id', productIds)
    .where((q) => q.where('prr.status', 'ordered').orWhere((live) => live.whereNotNull('vo.id').whereRaw(RECEIVED_SETTLES_SQL)))
    .select('prr.id', 'prr.product_id', 'prr.requested_quantity', 'prr.unit', 'prr.metadata', 'vo.request_payload', 'vo.status as order_status');
}

async function loadReceiptEvidence(conn, movementRows) {
  const restockIds = movementRows.filter((m) => m.movement_type === 'restock' && m.id).map((m) => m.id);
  const prlByMovement = new Map();
  const emailIds = new Set();
  for (const m of movementRows) if (asObj(m.metadata).emailId) emailIds.add(String(asObj(m.metadata).emailId));
  if (restockIds.length && await conn.schema.hasTable('purchase_receipt_lines')) {
    const prls = await conn('purchase_receipt_lines').whereIn('movement_id', restockIds)
      .select('id', 'movement_id', 'email_id', 'vendor', 'order_number', 'shipment_key', 'line_no');
    for (const prl of prls) {
      prlByMovement.set(String(prl.movement_id), prl);
      if (prl.email_id) emailIds.add(String(prl.email_id));
    }
  }
  const emailMap = new Map();
  const invoiceMap = new Map();
  const ids = [...emailIds];
  if (ids.length && await conn.schema.hasTable('emails')) {
    for (const e of await conn('emails').whereIn('id', ids).select('id', 'received_at')) emailMap.set(String(e.id), e);
  }
  if (ids.length && await conn.schema.hasTable('email_attachments')) {
    const atts = await conn('email_attachments').whereIn('email_id', ids).where({ is_invoice: true }).whereNotNull('extracted_data').select('email_id', 'extracted_data');
    for (const a of atts) if (!invoiceMap.has(String(a.email_id))) invoiceMap.set(String(a.email_id), asObj(a.extracted_data));
  }
  return { prlByMovement, emailMap, invoiceMap };
}

async function loadMovementsAndUndos(conn, now) {
  const since = new Date(now.getTime() - (CLAMP_WINDOW_DAYS + 1) * 86400000);
  const cols = ['id', 'product_id', 'technician_id', 'movement_type', 'quantity', 'unit', 'unit_cost', 'cost_used', 'created_at', 'metadata'];
  const rows = await conn('product_inventory_movements').whereIn('movement_type', ['restock', 'tech_transfer', 'correction'])
    .where('created_at', '>=', since).orderBy('created_at', 'asc').select(cols);
  const undoByTargetId = new Map();
  const loadedIds = new Set(rows.map((r) => r.id && String(r.id)).filter(Boolean));
  const missingTargets = [];
  for (const r of rows) {
    const targetId = asObj(r.metadata).undoOfMovementId;
    const undoMs = toValidMs(r.created_at);
    if (!targetId || undoMs == null || undoMs > now.getTime()) continue;
    const key = `${r.product_id}:${targetId}`;
    if (!undoByTargetId.has(key) || undoMs < undoByTargetId.get(key)) undoByTargetId.set(key, undoMs);
    if (!loadedIds.has(String(targetId))) missingTargets.push(String(targetId));
  }
  const extra = missingTargets.length ? await conn('product_inventory_movements').whereIn('id', missingTargets).select(cols) : [];
  const movementRows = [...extra, ...rows];
  return { movementRows, undoByTargetId, evidence: await loadReceiptEvidence(conn, movementRows) };
}

async function loadShadowInputs(conn, now) {
  const today = etDateString(now);
  const lookback56 = etDateString(addETDays(now, -CLAMP_WINDOW_DAYS));
  const lookback30 = etDateString(addETDays(now, -30));
  const horizonEnd = etDateString(addETDays(now, HORIZON_DAYS));
  const [techs, catalog, rawCompleted, rawUpcoming, moveBundle, stateRows] = await Promise.all([
    conn('technicians').where({ active: true }).select('id', 'name', 'supply_store'),
    conn('products_catalog').where({ active: true }).orderBy('category').orderBy('name').orderBy('id').select('id', 'name', 'inventory_unit', 'best_price'),
    conn('scheduled_services').where('status', 'completed').where('scheduled_date', '>=', lookback56).where('scheduled_date', '<=', today)
      .select('id', 'technician_id', 'scheduled_date', 'completed_at', 'service_type', 'is_callback', 'service_key_snapshot', 'service_id', 'is_recurring'),
    conn('scheduled_services').whereNotIn('status', FINISHED_STATUSES).whereNotNull('customer_id').where('scheduled_date', '>=', today).where('scheduled_date', '<=', horizonEnd)
      .select('id', 'technician_id', 'scheduled_date', 'service_type', 'is_callback', 'service_key_snapshot', 'service_id', 'is_recurring'),
    loadMovementsAndUndos(conn, now),
    conn('auto_inventory_truck_sku_state').select('*'),
  ]);
  const matchedSkus = TRACKED_BASE_SKUS.map((spec) => ({ spec, product: catalog.find((p) => spec.pattern.test(String(p.name || '').trim())) || null })).filter((x) => x.product);
  const [completedRows, upcomingRows, openOrders] = await Promise.all([
    withCompletionKind(rawCompleted, conn),
    withCompletionKind(rawUpcoming, conn),
    loadOpenOrders(conn, matchedSkus.map((x) => x.product.id)),
  ]);
  return { today, lookback56, lookback30, nowMs: now.getTime(), techs, matchedSkus, completedRows, upcomingRows, ...moveBundle, openOrders, stateRows };
}

function resolveReceiptSpendCents(m, meta, prl, extracted) {
  if (Number.isFinite(Number(meta.lineTotalCents)) && Number(meta.lineTotalCents) > 0) return Math.round(Number(meta.lineTotalCents));
  const idx = prl && Number(prl.line_no) >= 1 ? Number(prl.line_no) - 1 : -1;
  const lineTotal = idx >= 0 && Array.isArray(extracted?.line_items) ? Number(extracted.line_items[idx]?.total) : NaN;
  if (Number.isFinite(lineTotal) && lineTotal > 0) return Math.round(lineTotal * 100);
  if (Number(m.cost_used) > 0) return Math.round(Number(m.cost_used) * 100);
  if (Number(m.unit_cost) > 0 && Number(m.quantity) > 0) return Math.round(Number(m.unit_cost) * Number(m.quantity) * 100);
  return null;
}

function resolvePurchaseIdentity({ prl, meta, email, extracted, emailId, createdAtMs }) {
  const purchaseDate = parseYmd(extracted?.invoice_date || extracted?.date || meta.invoiceDate || meta.purchaseDate)
    || (email?.received_at ? parseYmd(email.received_at) : null)
    || (!(prl || emailId) ? etDateString(new Date(createdAtMs)) : null);
  const prlOrder = realOrderToken(prl?.order_number);
  const prlShip = realOrderToken(prl?.shipment_key);
  const metaOrder = realOrderToken(meta.orderNumber);
  let purchaseKey = purchaseDate;
  if (prl) purchaseKey = `${prl.vendor}:${prlOrder || prlShip || (prl.email_id ? `email:${prl.email_id}` : `prl:${prl.id}`)}`;
  else if (metaOrder) purchaseKey = `order:${metaOrder}`;
  else if (emailId) purchaseKey = `email:${emailId}`;
  return { purchaseDate, purchaseKey };
}

function buildRestockEntry(m, { pid, product, spec, evidence, undoByTargetId }) {
  const createdAtMs = toValidMs(m.created_at);
  const unit = m.unit || product.inventory_unit;
  const containers = quantityToContainers(m.quantity, unit, spec);
  if (createdAtMs == null || !(containers > 0)) return null;
  const meta = asObj(m.metadata);
  const prl = m.id ? evidence.prlByMovement.get(String(m.id)) : null;
  const emailId = prl?.email_id || meta.emailId || null;
  const { purchaseDate, purchaseKey } = resolvePurchaseIdentity({
    prl, meta, email: emailId ? evidence.emailMap.get(String(emailId)) : null,
    extracted: emailId ? evidence.invoiceMap.get(String(emailId)) : null, emailId, createdAtMs,
  });
  return {
    id: m.id ? String(m.id) : null, productId: pid, technicianId: m.technician_id ? String(m.technician_id) : null,
    date: purchaseDate, createdDate: etDateString(new Date(createdAtMs)), createdAt: new Date(createdAtMs), createdAtMs,
    containers, actualLineCents: resolveReceiptSpendCents(m, meta, prl, emailId ? evidence.invoiceMap.get(String(emailId)) : null),
    purchaseKey, undoAtMs: m.id ? (undoByTargetId.get(`${pid}:${m.id}`) ?? null) : null,
  };
}

function classifyTermitePurchases(entries, spec, companyTermiteDates) {
  const totals = new Map();
  for (const r of entries) {
    const key = `${r.undoAtMs != null ? 'u' : 'a'}|${r.purchaseKey || r.id || r.createdDate}`;
    const prev = totals.get(key) || { containers: 0, date: r.date || r.createdDate };
    prev.containers += r.containers;
    if (r.date && (!prev.date || r.date < prev.date)) prev.date = r.date;
    totals.set(key, prev);
  }
  return entries.map((r) => {
    const agg = totals.get(`${r.undoAtMs != null ? 'u' : 'a'}|${r.purchaseKey || r.id || r.createdDate}`);
    return { ...r, isTermiteJob: isTermiteJobReceipt({ containers: agg.containers, purchaseDate: agg.date }, spec, companyTermiteDates) };
  });
}

function prepareSkuContext({ spec, product, completedRows, movementRows, undoByTargetId, evidence, lookback56, today, nowMs }) {
  const pid = String(product.id);
  const unitPriceCents = Number(product.best_price) > 0 ? Math.round(Number(product.best_price) * 100) : spec.fallbackUnitPriceCents;
  const companyTermiteDates = completedRows.filter(isTermiteTreatment).map((v) => dateOnlyString(v.scheduled_date)).filter(Boolean);
  const rawRestocks = movementRows.filter((m) => String(m.product_id) === pid && m.movement_type === 'restock')
    .map((m) => buildRestockEntry(m, { pid, product, spec, evidence, undoByTargetId })).filter((r) => r && r.createdAtMs <= nowMs);
  const restocks = classifyTermitePurchases(rawRestocks, spec, companyTermiteDates).filter((r) => !r.isTermiteJob);
  const activeRestocks = restocks.filter((r) => r.undoAtMs == null);
  const windowBaseReceipts = activeRestocks.filter((r) => (r.date ? (r.date >= lookback56 && r.date <= today) : (r.createdDate >= lookback56 && r.createdDate <= today)));
  const undoneRestocks = restocks.filter((r) => r.undoAtMs != null);
  const transfers = movementRows.filter((m) => String(m.product_id) === pid && m.movement_type === 'tech_transfer').map((m) => {
    const createdAtMs = toValidMs(m.created_at);
    const meta = asObj(m.metadata);
    const containers = quantityToContainers(m.quantity, m.unit || product.inventory_unit, spec);
    if (createdAtMs == null || createdAtMs > nowMs || !(containers > 0) || meta.source !== 'garage_transfer') return null;
    return { toTechId: m.technician_id ? String(m.technician_id) : null, fromTechId: meta.fromTechnicianId ? String(meta.fromTechnicianId) : null, createdAtMs, createdDate: etDateString(new Date(createdAtMs)), containers, undoAtMs: m.id ? (undoByTargetId.get(`${pid}:${m.id}`) ?? null) : null };
  }).filter(Boolean);
  const companyClamp = evaluatePhysicsClamp({
    trailing56dReceiptContainers: windowBaseReceipts.reduce((s, r) => s + r.containers, 0),
    trailing56dCompletedUnits: completedRows.filter(isBasePestVisit).length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize,
  });
  return { pid, unitPriceCents, activeRestocks, windowBaseReceipts, undoneRestocks, transfers, companyClamp };
}

function stockDeltaForTech({ tid, soleActiveTech, skuCtx, lastEvalMs, baselineStart, lookback30, nowMs }) {
  const inWindow = (ms, ymd) => (lastEvalMs != null ? (ms > lastEvalMs && ms <= nowMs) : (ymd >= lookback30 && ms <= nowMs));
  const isPostEvalUndo = (origMs, origDate, undoMs) => (
    lastEvalMs != null && origMs <= lastEvalMs && origDate >= baselineStart && undoMs != null && undoMs > lastEvalMs && undoMs <= nowMs
  );
  const belongsToTech = (r) => sameId(r.technicianId, tid) || (soleActiveTech && !r.technicianId);
  let delta = skuCtx.activeRestocks.filter((r) => belongsToTech(r) && inWindow(r.createdAtMs, r.createdDate)).reduce((s, r) => s + r.containers, 0);
  for (const u of skuCtx.undoneRestocks) {
    if (belongsToTech(u) && isPostEvalUndo(u.createdAtMs, u.createdDate, u.undoAtMs)) delta -= u.containers;
  }
  for (const t of skuCtx.transfers) {
    if ((soleActiveTech && !t.fromTechId) || sameId(t.toTechId, t.fromTechId)) continue;
    const sign = sameId(t.toTechId, tid) ? 1 : (sameId(t.fromTechId, tid) ? -1 : 0);
    if (!sign) continue;
    if (t.undoAtMs == null && inWindow(t.createdAtMs, t.createdDate)) delta += sign * t.containers;
    if (isPostEvalUndo(t.createdAtMs, t.createdDate, t.undoAtMs)) delta -= sign * t.containers;
  }
  return delta;
}

function countCompletedSinceEval(techCompleted, { lastEvalMs, lastEvalDate, lookback30, today, nowMs }) {
  return techCompleted.filter((v) => {
    if (v.completedAtMs != null) return lastEvalMs != null ? (v.completedAtMs > lastEvalMs && v.completedAtMs <= nowMs) : (v.d >= lookback30 && v.completedAtMs <= nowMs);
    return lastEvalDate ? (v.d >= lastEvalDate && v.d < today) : (v.d >= lookback30 && v.d < today);
  }).length;
}

function nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted }) {
  const baseRate = prior ? Number(prior.calibrated_rate_per_unit) : spec.protocolDose;
  const priorReceiptMs = toValidMs(prior?.last_receipt_at);
  const hasNew = Boolean(latestReceipt && (priorReceiptMs == null || latestReceipt.getTime() > priorReceiptMs));
  return (!sameDayRerun && hasNew)
    ? calibrateRate({ priorRate: spec.protocolDose, currentRate: baseRate, observedRates: buildObservedIntervalRates(techReceipts, techCompleted, spec) })
    : baseRate;
}

function computePriorStateMeta(prior, today, lookback30) {
  const lastEvalMs = toValidMs(prior?.last_evaluated_at);
  const lastEvalDate = lastEvalMs != null ? etDateString(new Date(lastEvalMs)) : null;
  const sameDayRerun = lastEvalDate === today;
  const priorCreatedMs = toValidMs(prior?.created_at) ?? lastEvalMs;
  const baselineStart = priorCreatedMs != null ? etDateString(addETDays(new Date(priorCreatedMs), -30)) : lookback30;
  return { lastEvalMs, lastEvalDate, sameDayRerun, baselineStart };
}

function evaluateTechSku({ tech, spec, product, skuCtx, input, soleActiveTech, techCompleted, techUpcoming, now }) {
  const tid = String(tech.id);
  const techReceipts = skuCtx.windowBaseReceipts
    .filter((r) => sameId(r.technicianId, tid) || (soleActiveTech && !r.technicianId))
    .map((r) => (r.technicianId ? r : { ...r, technicianId: tid }));
  const prior = input.stateRows.find((s) => sameId(s.technician_id, tid) && String(s.product_id) === skuCtx.pid && s.stream === STREAM_BASE_PEST) || null;
  const { lastEvalMs, lastEvalDate, sameDayRerun, baselineStart } = computePriorStateMeta(prior, input.today, input.lookback30);
  const latestReceipt = techReceipts.reduce((max, r) => (!max || r.createdAtMs > max.getTime() ? r.createdAt : max), null);
  const calibratedRate = nextCalibratedRate({ prior, spec, sameDayRerun, latestReceipt, techReceipts, techCompleted });
  const delta = stockDeltaForTech({ tid, soleActiveTech, skuCtx, lastEvalMs, baselineStart, lookback30: input.lookback30, nowMs: input.nowMs });
  const completedSinceEval = countCompletedSinceEval(techCompleted, { lastEvalMs, lastEvalDate, lookback30: input.lookback30, today: input.today, nowMs: input.nowMs });
  const start = prior ? Number(prior.estimated_containers) : SPARE_FLOOR_CONTAINERS;
  const nextEst = Math.max(0, start + delta - (completedSinceEval * calibratedRate) / spec.packSize);
  const estimatedContainers = sameDayRerun && prior ? Number(prior.estimated_containers) : round4(prior ? nextEst : Math.min(CONTAINER_CEILING, nextEst));
  const techClamp = evaluatePhysicsClamp({ trailing56dReceiptContainers: techReceipts.reduce((s, r) => s + r.containers, 0), trailing56dCompletedUnits: techCompleted.length, labelMaxDose: spec.labelMaxDose, packSize: spec.packSize });
  const openOrderContainers = openOrderContainersFor({ openOrders: input.openOrders, productId: skuCtx.pid, fallbackUnit: product.inventory_unit, technicianId: tid, soleActiveTech, spec });
  const trailing8wReceiptCents = Math.round(techReceipts.reduce((s, r) => s + (r.actualLineCents ?? r.containers * skuCtx.unitPriceCents), 0));
  const decision = recommendShadowOrder({
    estimatedContainers, openOrderContainers, upcoming10dWeightedVisits: techUpcoming, calibratedRate, packSize: spec.packSize,
    clampTripped: techClamp.tripped || skuCtx.companyClamp.tripped, clampReason: techClamp.reason || skuCtx.companyClamp.reason,
    trailing8wReceiptCents, unitPriceCents: skuCtx.unitPriceCents,
  });
  const branchStoreId = [...extractStoreNumbersFromText(tech?.supply_store || '')][0] || null;
  const lastReceiptAt = sameDayRerun ? (prior?.last_receipt_at || null) : (latestReceipt || prior?.last_receipt_at || null);
  return {
    techReceipts, decision,
    statePatch: { calibratedRate, estimatedContainers, lastReceiptAt, lastEvaluatedAt: sameDayRerun ? prior.last_evaluated_at : now },
    summary: { technicianId: tid, technicianName: tech.name, productId: skuCtx.pid, productName: product.name, branchStoreId, estimatedContainers, calibratedRate, ...decision },
  };
}

async function persistEvaluation(conn, { runDate, tech, spec, pid, branchStoreId, statePatch, decision, now }) {
  await conn.transaction(async (trx) => {
    await trx('auto_inventory_truck_sku_state').insert({
      technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, pack_size_units: spec.packSize, pack_unit: spec.packUnit,
      protocol_rate_per_unit: spec.protocolDose, calibrated_rate_per_unit: statePatch.calibratedRate, estimated_containers: statePatch.estimatedContainers,
      clamp_paused: decision.clampTripped, clamp_reason: decision.clampTripped ? (decision.reasons[0] || 'physics_clamp_paused') : null,
      last_receipt_at: statePatch.lastReceiptAt, last_evaluated_at: statePatch.lastEvaluatedAt, created_at: now, updated_at: now,
    }).onConflict(['technician_id', 'product_id', 'stream']).merge(STATE_MERGE_COLS);
    await trx('auto_inventory_shadow_runs').insert({
      run_date: runDate, technician_id: tech.id, product_id: pid, stream: STREAM_BASE_PEST, estimated_containers: statePatch.estimatedContainers,
      projected_demand_containers: decision.projectedDemandContainers, recommended_containers: decision.recommendedContainers,
      ceiling_capped: decision.ceilingCapped, clamp_tripped: decision.clampTripped, estimated_spend_cents: decision.estimatedSpendCents,
      suggested_weekly_cap_cents: decision.suggestedWeeklyCapCents, branch_store_id: branchStoreId, reasons: JSON.stringify(decision.reasons), created_at: now,
    }).onConflict(['run_date', 'technician_id', 'product_id', 'stream']).merge();
  });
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

async function runAutoInventoryShadowSweep({ conn = db, now = new Date(), notify = null } = {}) {
  if (!(await conn.schema.hasTable('auto_inventory_shadow_runs'))) return { skipped: 'no_table', evaluated: 0, recommendations: [] };
  const input = await loadShadowInputs(conn, now);
  const activeTechMeta = input.techs.map((tech) => {
    const tid = String(tech.id);
    const techCompleted = input.completedRows.filter((v) => sameId(v.technician_id, tid) && isBasePestVisit(v))
      .map((v) => ({ d: dateOnlyString(v.scheduled_date), completedAtMs: toValidMs(v.completed_at) })).filter((v) => Boolean(v.d));
    const techUpcoming = input.upcomingRows.filter((v) => sameId(v.technician_id, tid) && isBasePestVisit(v)).length;
    return { tech, techCompleted, techUpcoming, recent30dCompleted: techCompleted.filter((v) => v.d >= input.lookback30).length };
  }).filter((t) => t.recent30dCompleted > 0 || t.techUpcoming > 0);
  const soleActiveTech = activeTechMeta.length === 1;
  const recommendations = [];
  const scoredReceipts = [];
  for (const { spec, product } of input.matchedSkus) {
    const skuCtx = prepareSkuContext({
      spec, product, completedRows: input.completedRows, movementRows: input.movementRows,
      undoByTargetId: input.undoByTargetId, evidence: input.evidence, lookback56: input.lookback56, today: input.today, nowMs: input.nowMs,
    });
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
  const scorecard = scoreShadowAgainstReceipts({ shadowRows: recentShadowRows, actualReceipts: scoredReceipts.filter((r) => r.date && r.date >= lookback28), spendFromDate: lookback28, spendBeforeDate: input.today });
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
