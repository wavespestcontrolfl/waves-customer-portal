'use strict';

/**
 * Products added to, corrected on or taken off a pest, bee and wasp or lawn visit after it was finished (owner 2026-12-30, "build it";
 * bee and wasp 2027-01-01).
 *
 * A line is written by the completion's own steps (complete-scheduled-service.js recordProductLine, compliance.js, nutrient-ledger.js,
 * lawn-protocol-completion.js) and counts on the VISIT's day. Nothing here texts, emails, bills, or changes the visit's status or times.
 *
 * Stock: a corrected or removed line's own movement is undone and its replacement written, so the shelf moves by the difference only.
 * A product counted after the visit keeps its count (inventory-count-guard.js).
 *
 * A report the customer already has does not list a product added later (structured_notes.lateProductIds: product ids, lawn-weed-mix.js withoutLateLines).
 * The visit in their portal does. A correction to a product that was on the report shows on both.
 */
const { createHash } = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { convertInventoryQuantity, isValidRateUnit } = require('./inventory-units');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { visitWasPerformed } = require('./visit-outcomes');
const { sprayedGallonsFreeze, sprayEntriesFreeze, sprayedGallonsOf, sprayEntryOf } = require('./lawn-weed-mix');

const FIRST_DAY = '2026-10-01';
const CATEGORIES = { pest: 'pest_control', lawn: 'lawn_care' };
// Pest and lawn services whose form has no product step.
const NO_PRODUCT_STEP = /inspection|assessment|appointment|estimate|web sweep|soil test|aeration|dethatch|top dress|plugging/i;
// The one specialty service with products to record here, by its catalog name: it is a pest visit (owner 2027-01-01).
const BEE_WASP = /^bee\s*\/\s*wasp nest removal( service)?$/i;
const REMOVED = 'late_product_removed';
const MAX_LINES = 40;

const completion = () => require('./complete-scheduled-service');
const sameId = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const numberOrNull = (value) => (value == null ? null : Number(value));

class LateProductsError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}

// 'pest', 'lawn', or null when the visit has no products to record here.
function lineOf(svc, record, category) {
  const line = detectServiceLine(svc.service_type);
  const finished = svc.status === 'completed' && record && [null, 'completed'].includes(record.status ?? null)
    && visitWasPerformed(record.structured_notes?.visitOutcome);
  if (!finished || !CATEGORIES[line] || NO_PRODUCT_STEP.test(svc.service_type || '')) return null;
  if (BEE_WASP.test(String(svc.service_type).trim())) category = 'pest_control';
  if (category ? category !== CATEGORIES[line] : !new RegExp(`\\b${line}\\b`, 'i').test(svc.service_type || '')) return null;
  return dateOnlyString(record.service_date) >= FIRST_DAY ? line : null;
}

// The visit's lines. A pest recap rewrites its lines without their amounts and leaves those on the application history: read back here,
// so a correction to anything else keeps them.
async function linesOf(conn, recordId) {
  const rows = await conn('service_products').where({ service_record_id: recordId }).orderBy(['created_at', 'id']);
  const bare = rows.filter((row) => row.product_id && row.total_amount == null).map((row) => row.product_id);
  if (!bare.length) return rows;
  const ledger = await conn('property_application_history').where({ service_record_id: recordId }).whereIn('product_id', bare)
    .whereNull('retracted_at').whereNotNull('quantity_applied').select('product_id', 'area_addon_key', 'quantity_applied', 'quantity_unit');
  return rows.map((row) => {
    const kept = row.total_amount == null && ledger.find((entry) => entry.product_id === row.product_id && (entry.area_addon_key || '') === (row.area_addon_key || ''));
    return kept ? { ...row, total_amount: kept.quantity_applied, amount_unit: kept.quantity_unit } : row;
  });
}

// The finished visit, its own record (one found by customer and day could be another visit's) and its lines. `lock` takes the rows in the house order (docs/lock-order.md).
async function loadVisit(conn, serviceId, { lock = false } = {}) {
  const found = await conn('scheduled_services').where({ id: serviceId }).first('customer_id');
  if (!found) throw new LateProductsError(404, 'not_found', 'Visit not found');
  const customer = conn('customers').where({ id: found.customer_id });
  if (lock) await customer.clone().forKeyShare().first('id');
  const visit = conn('scheduled_services').where({ id: serviceId });
  const svc = await (lock ? visit.forUpdate() : visit).first();
  const own = conn('service_records').where({ scheduled_service_id: svc.id }).orderBy('created_at', 'desc');
  const record = await (lock ? own.forUpdate() : own).first();
  const service = svc.service_id ? await conn('services').where({ id: svc.service_id }).first('category') : null;
  const line = lineOf(svc, record, service?.category);
  const rows = line ? await linesOf(conn, record.id) : [];
  const names = await customer.first('first_name', 'last_name');
  return { svc, record, line, rows, customerName: [names?.first_name, names?.last_name].filter(Boolean).join(' ') };
}

// A saved line in the words the completion's product rows use.
function savedLine(row, notes) {
  return {
    id: row.id,
    addOn: !!row.area_addon_key,
    productId: row.product_id,
    name: row.product_name,
    category: row.product_category,
    totalAmount: numberOrNull(row.total_amount),
    amountUnit: row.amount_unit,
    sprayedGallons: sprayedGallonsOf(notes, row.product_id),
    rate: numberOrNull(row.application_rate),
    rateUnit: row.rate_unit,
    applicationMethod: row.application_method,
    applicationArea: row.application_area,
    areaValue: numberOrNull(row.area_value),
    areaUnit: row.area_unit,
    sprayEntry: sprayEntryOf(notes, row.product_id),
    targets: row.targets || [],
    zoneIds: row.zone_ids || [],
    treatedPlaces: row.treated_places || [],
  };
}

const savedLines = ({ rows, record }) => rows.map((row) => savedLine(row, record.structured_notes));
const savesOf = ({ record }) => record.structured_notes?.lateProductsSaveKeys || [];
// Its last save counts too: lines put back to what they were are not the screen somebody opened before.
const versionOf = (visit) => createHash('sha256').update(JSON.stringify([savesOf(visit).at(-1) || null, savedLines(visit)])).digest('base64url');

function viewOf(visit) {
  const { svc, record, line, customerName } = visit;
  if (!line) return { eligible: false };
  return {
    eligible: true,
    line,
    serviceId: svc.id,
    customerName,
    serviceType: svc.service_type,
    visitDate: dateOnlyString(record.service_date),
    version: versionOf(visit),
    products: savedLines(visit),
  };
}

async function readLateProducts(serviceId, conn = db) {
  return viewOf(await loadVisit(conn, serviceId));
}

// ── Reading a save ──────────────────────────────────────────────────────────

// Missing, or a plain decimal: `true`, a list, `Infinity` and `0x10` are not gallons or an area.
const readableNumber = (value) => value == null || value === '' || (['number', 'string'].includes(typeof value) && /^\s*(\d+\.?\d*|\.\d+)\s*$/.test(value));

// What is sent reaches the customer's report as written, so its words pass the report's own screen.
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const unreadable = () => new LateProductsError(400, 'invalid_products', 'The products could not be read. Close this and try again.');

function unreadableLine(p) {
  if (!p || typeof p !== 'object' || !UUID.test(p.productId) || (p.rateUnit && !isValidRateUnit(p.rateUnit))) return true;
  if (p.areaUnit && !['sqft', 'linear_ft'].includes(p.areaUnit)) return true;
  if (p.rate != null && !(typeof p.rate === 'number' && p.rate > 0 && p.rate <= 9999)) return true;
  if (![p.sprayedGallons, p.areaValue].every(readableNumber)) return true;
  const { customerCopyViolations } = require('./service-report/technician-report-copy');
  const words = [p.applicationArea, p.area, ...[].concat(p.targets || [])].filter((word) => word != null);
  return words.some((word) => typeof word !== 'string' || word.length > 200 || customerCopyViolations(word).length > 0);
}

function readBody(body) {
  const { version, saveKey, products = [], removed = [] } = body || {};
  const lists = Array.isArray(products) && Array.isArray(removed) && products.length + removed.length <= MAX_LINES;
  const ids = lists ? [...products.map((p) => p?.id).filter(Boolean), ...removed].map((id) => String(id).toLowerCase()) : [];
  if (!lists || typeof version !== 'string' || typeof saveKey !== 'string' || !saveKey || saveKey.length > 80
    || products.some(unreadableLine) || new Set(ids).size !== ids.length) {
    throw unreadable();
  }
  return { version, saveKey, products: products.map((p) => ({ ...p })), removed: removed.map(String) };
}

const BASIS = ['totalAmount', 'amountUnit', 'sprayedGallons', 'areaValue', 'areaUnit'];
// What a correction may change. Where, how and for what it went down stay as recorded.
const EDITABLE = [...BASIS, 'rate', 'rateUnit', 'sprayEntry'];
const EDITED_COLUMNS = ['total_amount', 'amount_unit', 'application_rate', 'rate_unit', 'area_value', 'area_unit'];
const changedKeys = (before, after, keys) => keys.filter((key) => key in after && (after[key] || null) !== (before[key] || null));

// An edited line keeps what the sheet did not send. Its rate and what was typed were for the amount and the area it had: a change to
// either drops them, unless they are sent again (half the lawn at the same rate). A new amount also drops square feet nobody measured.
function mergedInput(saved, sent) {
  const given = Object.fromEntries(Object.entries(sent).filter(([key, value]) => EDITABLE.includes(key) && value !== undefined));
  const numbers = Object.fromEntries(['totalAmount', 'sprayedGallons', 'areaValue'].filter((key) => key in given).map((key) => [key, Number(given[key]) || null]));
  const changed = changedKeys(saved, { ...given, ...numbers }, BASIS);
  const amountChanged = changed.some((key) => !key.startsWith('area'));
  const area = saved.sprayEntry?.estimatedSqft ? { areaValue: null, areaUnit: null } : {};
  return {
    ...saved, ...(changed.length ? { rate: null, rateUnit: null, sprayEntry: null } : {}), ...(amountChanged ? area : {}), ...given,
  };
}

// Splits a save into the lines to add, change and take off, against the lines the visit has now.
function planOf({ rows, record }, { products, removed }) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const missing = [...products.map((p) => p.id).filter(Boolean), ...removed].some((id) => !byId.has(id));
  const swapped = products.some((p) => p.id && byId.get(p.id) && !sameId(p.productId, byId.get(p.id).product_id));
  if (missing || swapped) throw new LateProductsError(409, 'products_changed', 'The products on this visit changed. Check them and save again.');
  // An add-on is billed on its product being recorded (area-addon-governed-rate.js), with
  // the amounts its own rules work out: that line stays as the visit recorded it.
  if ([...products.map((p) => p.id).filter(Boolean), ...removed].some((id) => byId.get(id).area_addon_key)) {
    throw new LateProductsError(409, 'add_on_product', 'This product belongs to an add-on on this visit. It cannot be changed here.');
  }
  const taken = new Set(rows.filter((row) => !row.area_addon_key && !removed.includes(row.id)).map((row) => String(row.product_id)));
  const added = products.filter((p) => !p.id);
  for (const p of added) {
    if (taken.has(p.productId)) throw new LateProductsError(400, 'product_twice', 'A product is on this visit twice. Change its amount instead.');
    taken.add(p.productId);
  }
  return {
    added,
    edited: products.filter((p) => p.id).map((p) => ({ row: byId.get(p.id), input: mergedInput(savedLine(byId.get(p.id), record.structured_notes), p), measured: Number(p.areaValue) > 0 && Number(p.areaValue) !== Number(byId.get(p.id).area_value) })),
    removed: removed.map((id) => byId.get(id)),
  };
}

// The amount column keeps three decimals: anything under half of the last one would be saved as nothing.
const SMALLEST = 0.0005;

// A lawn product needs its amount, and any amount its unit: without one neither stock nor nutrients could be counted.
function requireAmounts(line, inputs) {
  const empty = inputs.find((p) => (Number(p.totalAmount) > 0 ? !p.amountUnit || Number(p.totalAmount) < SMALLEST : line === 'lawn'));
  if (empty) throw new LateProductsError(400, 'amount_required', 'Enter an amount for each product.', { productId: empty.productId });
}

// ── Stock ───────────────────────────────────────────────────────────────────

// What a closeout takes by itself for a visit (supplies-consumption.js): somebody's own entry of that product replaces it.
const AUTOMATIC = 'completion_consumable';

// The movements a line took stock with that still stand. A recap rewrote its lines with no movement of their own, so the one its
// product had (no line left on it) is this line's.
async function standingMovements(trx, row, replacing) {
  const { notUndoneSql } = require('./inventory-operations');
  const usage = () => trx('product_inventory_movements as m')
    .where({ 'm.service_record_id': row.service_record_id, 'm.product_id': row.product_id, 'm.movement_type': 'usage' })
    .whereRaw(notUndoneSql('m')).orderBy('m.created_at').select('m.*');
  const own = row.id ? await usage().where({ 'm.service_product_id': row.id }) : [];
  if (own.length || row.area_addon_key) return own;
  return (await usage().whereNull('m.service_product_id')).filter(({ metadata }) => !metadata?.source || (replacing && row.total_amount == null && metadata.source === AUTOMATIC));
}

// The count this product was already in, or null. Beside the completion's own rule (the visit began before it): it was taken off the
// shelf before it, or the visit was finished before it, so a visit with no start time and a count later that day keeps its count too.
async function countedSince(trx, { svc, record }, productId, movements) {
  const { stockHoldFor, recentCounts, countFor } = require('./inventory-count-guard');
  const hold = await stockHoldFor(trx, productId, { scheduledService: svc, serviceRecord: record });
  const count = hold ? null : countFor(await recentCounts(trx, productId), svc.technician_id);
  const usedBy = movements.length ? movements.map((movement) => movement.created_at) : [svc.completed_at || svc.actual_end_time || record.ended_at];
  if (!count || !usedBy.every((time) => time && new Date(time) < count.countedAt)) return hold;
  return { stockUnchanged: 'used_before_latest_count', countMovementId: count.id, countedAt: count.countedAt.toISOString() };
}

const RECOUNTED = { stockUnchanged: 'unit_changed_since' };

// Puts back exactly what the line's movements took, and marks them undone, so their cost goes too. A product counted in another kind of
// unit now was counted again since: its shelf is left alone, for the line's new movement too (`stockHold`).
async function undoStock(trx, { svc, record, actor }, row, { replacing = true } = {}) {
  const movements = await standingMovements(trx, row, replacing);
  // Once held for a count, held for good, taken off and put back included: what this visit used was in that count.
  const undo = await trx('product_inventory_movements').where({ service_record_id: record.id, product_id: row.product_id, movement_type: 'correction' })
    .whereRaw("metadata->>'stockUnchanged' IS NOT NULL").first('metadata');
  const before = (undo ? [undo] : movements).find(({ metadata }) => metadata?.stockUnchanged)?.metadata;
  const held = before ? { stockUnchanged: before.stockUnchanged, countMovementId: before.countMovementId, countedAt: before.countedAt } : null;
  const product = await trx('products_catalog').where({ id: row.product_id }).forUpdate().first();
  // A count made after the visit already has the right total: nothing goes back.
  const hold = held || await countedSince(trx, { svc, record }, product.id, movements);
  let stock = numberOrNull(product.inventory_on_hand);
  const each = movements.map((movement) => {
    const took = Number(movement.stock_before) - Number(movement.stock_after);
    return hold || stock == null || !took ? 0 : convertInventoryQuantity(took, movement.unit, product.inventory_unit || movement.unit, { unitWeightOz: product.unit_weight_oz });
  });
  const stockHold = each.includes(null) ? RECOUNTED : hold;
  const backs = stockHold ? each.map(() => 0) : each;
  for (const [index, movement] of movements.entries()) {
    const back = backs[index];
    const before = stock;
    if (back) stock = Number((stock + back).toFixed(4));
    await trx('product_inventory_movements').insert({
      product_id: product.id, service_record_id: record.id, service_product_id: row.id || null, scheduled_service_id: svc.id,
      customer_id: svc.customer_id, technician_id: movement.technician_id, movement_type: 'correction',
      quantity: back, unit: product.inventory_unit || movement.unit, stock_before: before, stock_after: stock,
      metadata: { source: 'late_products', undoOfMovementId: movement.id, reason: 'Product line corrected', enteredBy: actor.id, ...(stockHold || {}) },
    });
  }
  if (stock !== numberOrNull(product.inventory_on_hand)) {
    await trx('products_catalog').where({ id: product.id }).update({ inventory_on_hand: stock, updated_at: new Date() });
  }
  return { ids: movements.map((movement) => movement.id), stockHold };
}

// Stock that ended higher than it was closes its shortage alert: judged once, on what the whole save left.
async function settleShelf(trx, ctx) {
  const { clearStockShortfallAlert } = require('./inventory-operations');
  const now = await trx('products_catalog').whereIn('id', [...ctx.catalogById.keys()]).select('*');
  for (const product of now) {
    const before = numberOrNull(ctx.catalogById.get(String(product.id).toLowerCase()).inventory_on_hand);
    const after = numberOrNull(product.inventory_on_hand);
    if (after > before) await clearStockShortfallAlert(trx, product.id, after, product.inventory_unit, { stockBefore: before, product });
  }
}

// A line's nutrient rows. The table has no retraction, so a corrected line's row is replaced; the audit row keeps the old one.
async function takeNutrients(trx, row) {
  const mine = trx('property_nutrient_ledger').where({ service_record_id: row.service_record_id, product_id: row.product_id })
    .where((q) => q.where({ service_product_id: row.id }).orWhereNull('service_product_id'));
  const rows = await mine.clone();
  if (rows.length) await mine.clone().del();
  return rows;
}

// ── Writing ─────────────────────────────────────────────────────────────────

// What each line is written with: the completion's context for a finished visit.
async function writeContext(trx, visit, productIds) {
  const { svc, record, line } = visit;
  const { lawnCompletionDefaultsEnabled } = require('./lawn-completion-defaults');
  const { nutrientTreatedSqft } = require('./nutrient-ledger');
  const ids = [...new Set(productIds)].sort();
  const catalog = ids.length ? await trx('products_catalog').whereIn('id', ids).orderBy('id').forUpdate().select('*') : [];
  const profile = await trx('customer_turf_profiles').where({ customer_id: svc.customer_id, active: true }).first();
  // The square feet recorded for the visit come before the lawn's own.
  const visitArea = line === 'lawn' ? await trx('lawn_protocol_service_completions').where({ service_record_id: record.id }).first('treated_sqft') : null;
  const turfProfile = Number(visitArea?.treated_sqft) > 0 ? { ...profile, lawn_sqft: Number(visitArea.treated_sqft) } : profile;
  const findings = [];
  return {
    catalogById: new Map(catalog.map((row) => [String(row.id).toLowerCase(), row])),
    cols: await trx('service_products').columnInfo(),
    serviceLine: line,
    isIncompleteVisit: false,
    addOnTags: new Map(),
    placesOn: !!(await require('./lawn-trouble-areas').propertyOf(trx, svc)),
    record,
    svc,
    // The visit's day, never today.
    applicationDate: dateOnlyString(record.service_date),
    targetsOf: (p) => (Array.isArray(p.targets) ? p.targets.filter((target) => typeof target === 'string' && target.trim()) : []),
    findings,
    onFinding: (finding) => findings.push(finding),
    turfProfileFor: (p) => (lawnCompletionDefaultsEnabled()
      ? { ...turfProfile, lawn_sqft: nutrientTreatedSqft(p.areaValue, p.areaUnit || null, turfProfile?.lawn_sqft) } : turfProfile),
  };
}

const notesFor = (input) => ({ ...sprayedGallonsFreeze([input]), ...sprayEntriesFreeze([input]) });
const productOf = (ctx, input) => ctx.catalogById.get(String(input.productId).toLowerCase());

// When the visit was finished, for a wait worked out from it; noon when that was not on the visit's day, or never recorded.
function finishedTime({ svc, record }, day) {
  const ended = [svc.actual_end_time, record.ended_at, svc.completed_at].find((time) => time && etDateString(new Date(time)) === day);
  return ended ? new Date(ended) : parseETDateTime(`${day}T12:00`);
}

const holding = (ctx, stockHold) => (stockHold ? { ...ctx, svc: { ...ctx.svc, stockHold } } : ctx);

// A pest recap that dropped a product left the stock it took standing: that is undone first, so adding it back takes it once.
async function addLine(trx, visit, ctx, input) {
  // With no amount said, what was already taken for it stands.
  const { ids: undone, stockHold } = input.totalAmount > 0 ? await undoStock(trx, visit, { service_record_id: visit.record.id, product_id: input.productId }) : { ids: [] };
  const appliedAt = finishedTime(visit, ctx.applicationDate);
  const { serviceProduct, deduction } = await completion().recordProductLine(trx, holding(ctx, stockHold), input, { applied_at: appliedAt });
  const ledgerBefore = await require('./compliance').syncComplianceRecord(serviceProduct, { trx });
  return { saved: serviceProduct, deduction, input, undone, audit: { change: 'added', ledgerBefore } };
}

// A line whose nutrients were already counted is counted again from the same facts: the label and the lawn as they were that day.
function sameDayFacts(ctx, product, input, counted, areaChanged) {
  if (!counted) return { ctx, product, input };
  const [n, p, k] = String(counted.analysis).split('-');
  const lawn = { id: counted.turf_profile_id, municipality: counted.municipality, county: counted.county, lawn_sqft: counted.lawn_sqft };
  return {
    ctx: { ...ctx, turfProfileFor: (line) => (areaChanged ? { ...lawn, lawn_sqft: ctx.turfProfileFor(line)?.lawn_sqft || lawn.lawn_sqft } : lawn) },
    product: { ...product, name: counted.product_name, analysis_n: n, analysis_p: p, analysis_k: k, slow_release_n_pct: counted.slow_release_n_pct },
    input: { ...input, blackoutStatus: counted.blackout_status },
  };
}

async function editLine(trx, visit, ctx, { row, input, wasOver, measured }) {
  const line = completion().productLineRow(ctx, input, productOf(ctx, input));
  const changes = Object.fromEntries(EDITED_COLUMNS.map((column) => [column, line.row[column]]));
  const before = savedLine(row, visit.record.structured_notes);
  const after = savedLine({ ...row, ...changes }, notesFor(input));
  const moveStock = before.totalAmount !== after.totalAmount || before.amountUnit !== after.amountUnit || wasOver !== line.overCeiling;
  if (!moveStock && JSON.stringify(before) === JSON.stringify(after)) return null;
  const { ids: undone, stockHold } = moveStock ? await undoStock(trx, visit, row) : { ids: [] };
  const recount = moveStock || changedKeys(before, after, [...BASIS, 'rate', 'rateUnit']).length > 0;
  const nutrientsBefore = recount ? await takeNutrients(trx, row) : [];
  const [saved] = await trx('service_products').where({ id: row.id }).update({ ...changes, updated_at: new Date() }).returning('*');
  const facts = sameDayFacts(ctx, line.product, input, nutrientsBefore[0], changedKeys(before, after, ['areaValue', 'areaUnit']).length > 0);
  const deduction = recount
    ? await completion().applyProductLine(trx, holding(facts.ctx, stockHold), facts.input, { ...line, product: facts.product, serviceProduct: saved, moveStock }) : null;
  const ledgerBefore = await require('./compliance').syncComplianceRecord(saved, { trx, was: row });
  return { saved, deduction, input, undone, measured, edited: true, audit: { change: 'edited', before, ledgerBefore, nutrientsBefore } };
}

async function removeLine(trx, visit, row) {
  const { ids: undone } = row.product_id ? await undoStock(trx, visit, row, { replacing: false }) : { ids: [] };
  const nutrientsBefore = row.product_id ? await takeNutrients(trx, row) : [];
  const ledgerBefore = await require('./compliance').retractComplianceRecord(row, { trx, reason: REMOVED });
  return { removedRow: row, undone, audit: { change: 'removed', before: savedLine(row, visit.record.structured_notes), ledgerBefore, nutrientsBefore } };
}

// A spot treatment's own line on the lawn report ("Spot treatment, about 250 sq ft") is frozen by product line: a corrected line's is
// made again from what it says now.
function spotTextNotes(notes, changes) {
  const frozen = notes.lawnReportFacts;
  const edited = changes.filter((change) => change.edited);
  if (!frozen?.productUse || !edited.length) return {};
  const { productUseEntries, recordedSpotAreas } = require('./service-report/lawn-report-facts');
  const productId = ({ saved }) => String(saved.product_id).toLowerCase();
  const estimated = new Set(edited.filter(({ input }) => input.sprayEntry?.estimatedSqft).map(productId));
  const measured = edited.filter((change) => change.measured).map(productId);
  const asRecorded = recordedSpotAreas(notes);
  const recorded = asRecorded && [...new Set([...asRecorded, ...measured])].filter((id) => !estimated.has(id));
  const ids = new Set(edited.map(({ saved }) => saved.id));
  const kept = Object.fromEntries(Object.entries(frozen.productUse).filter(([id]) => !ids.has(id)));
  const made = productUseEntries(edited.map(({ saved }) => saved), recorded && new Set(recorded));
  return {
    lawnReportFacts: { ...frozen, productUse: { ...kept, ...made } },
    ...(recorded ? { lawnSpotAreaRecorded: { v: 1, productIds: recorded } } : {}),
  };
}

// The visit's saved notes after the changes: gallons and entries by product, one deduction line for each product line.
function nextNotes(visit, changes, saveKey) {
  const notes = visit.record.structured_notes || {};
  const touched = new Set(changes.map(({ saved, removedRow }) => String((saved || removedRow).product_id).toLowerCase()));
  const lineIds = new Set(changes.filter(({ deduction, removedRow }) => deduction || removedRow).map(({ saved, removedRow }) => (saved || removedRow).id));
  const undone = new Set(changes.flatMap((change) => change.undone || []));
  // A recap gives its lines new ids: what an old one says of a product corrected here is over too.
  const current = new Set(visit.rows.map((row) => row.id));
  const redone = new Set(changes.filter(({ deduction, removedRow }) => deduction || removedRow).map(({ saved, removedRow }) => String((saved || removedRow).product_id).toLowerCase()));
  const over = (entry) => lineIds.has(entry?.serviceProductId) || undone.has(entry?.movementId)
    || (!current.has(entry?.serviceProductId) && redone.has(String(entry?.productId).toLowerCase()));
  const inputs = changes.filter(({ saved }) => saved).map(({ input }) => input);
  const merged = (key, frozen) => {
    const rows = [...(notes[key]?.rows || []).filter((row) => !touched.has(String(row?.productId).toLowerCase())), ...(frozen[key]?.rows || [])];
    return rows.length || notes[key] ? { [key]: { v: 1, rows } } : {};
  };
  const productIds = (list) => list.map(({ saved, removedRow }) => (saved || removedRow)).filter((row) => !row.area_addon_key).map((row) => row.product_id);
  // Taken off and recorded again in one save (it went down another way), it is the product the report had.
  const again = new Set(productIds(changes.filter(({ removedRow }) => removedRow)));
  const addedIds = productIds(changes.filter(({ saved, edited }) => saved && !edited)).filter((id) => !again.has(id));
  // One taken off again stays named: a report being read right then may still hold its line.
  const lateIds = [...new Set([...(notes.lateProductIds || []), ...(visit.reported ? addedIds : [])])];
  return {
    ...notes,
    ...merged('lawnSprayedGallons', sprayedGallonsFreeze(inputs)),
    ...merged('lawnSprayEntries', sprayEntriesFreeze(inputs)),
    inventoryDeductions: [
      ...(notes.inventoryDeductions || []).filter((entry) => !over(entry)),
      ...changes.map(({ deduction }) => deduction).filter(Boolean),
    ],
    ...(lateIds.length || notes.lateProductIds ? { lateProductIds: lateIds } : {}),
    ...spotTextNotes(notes, changes),
    lateProductsSaveKeys: [...savesOf(visit), saveKey].slice(-50),
  };
}

// The report the customer has shows a change only to a product that was on it: its saved PDF is made again then.
function touchesReport(visit, changes) {
  const late = new Set(visit.record.structured_notes?.lateProductIds || []);
  const onReport = (row) => !!row.area_addon_key || !late.has(row.product_id);
  return visit.reported && changes.some(({ edited, saved, removedRow }) => (edited || removedRow) && onReport(saved || removedRow));
}

// Two lines of one product (its own, and an add-on's) share that product's limit for the visit, so a change to one judges both again.
async function withSharedLimits(trx, visit, ctx, plan) {
  const { canonicalizeProductLines, vetProductAmounts, productLineRow } = completion();
  // A line saved with no amount at all has no limit to be over.
  const before = savedLines(visit).filter((p) => p.totalAmount !== 0);
  canonicalizeProductLines(before);
  await vetProductAmounts(trx, { products: before, rowIdentity: (p) => p.id });
  const quiet = { ...ctx, onFinding: () => {} };
  const over = new Map(before.map((p) => [p.id, !!productOf(ctx, p) && productLineRow(quiet, p, productOf(ctx, p)).overCeiling]));
  const touched = new Set([...plan.added, ...plan.edited.map(({ input }) => input)].map((p) => p.productId).concat(plan.removed.map((row) => row.product_id)));
  const named = new Set([...plan.edited.map(({ row }) => row), ...plan.removed].map((row) => row.id));
  const siblings = visit.rows.filter((row) => touched.has(row.product_id) && !named.has(row.id) && over.has(row.id))
    .map((row) => ({ row, input: savedLine(row, visit.record.structured_notes) }));
  return { ...plan, edited: [...plan.edited, ...siblings].map((edit) => ({ ...edit, wasOver: over.get(edit.row.id) })) };
}

// The closeout's own warnings (the bermuda removal step's on any visit), judged on every line the visit has now. They go to the office and stop nothing.
async function closeoutFindings(trx, { svc, line }, lines) {
  const removal = require('./lawn-bermuda-removal');
  const office = completion();
  const kinds = { pair: office.bermudaPairFinding, config: office.bermudaConfigFinding, limit: office.bermudaStepFinding };
  const area = await removal.bermudaAreaViolation(trx, lines, { serviceId: svc.id });
  const found = await removal.enforceStepLimitsInTransaction(trx, lines, { serviceId: svc.id });
  const prohibited = require('./lawn-prohibited-products');
  const blocks = line === 'lawn' ? await prohibited.lawnCloseoutProhibitedBlocks(trx, svc, lines) : [];
  return [...blocks.map(prohibited.lawnProhibitedProductFinding), ...(area ? [office.bermudaAreaFinding(area)] : []), ...(found || []).map(({ kind, message }) => kinds[kind](message))];
}

async function writeChanges(trx, visit, sent, saveKey) {
  const { record, actor } = visit;
  requireAmounts(visit.line, [...sent.added, ...sent.edited.map(({ input }) => input)]);
  const ctx = await writeContext(trx, visit, [...sent.added.map((p) => p.productId), ...visit.rows.map((row) => row.product_id).filter(Boolean)]);
  if (sent.added.some((p) => !productOf(ctx, p))) throw unreadable();
  const plan = await withSharedLimits(trx, visit, ctx, sent);
  const inputs = [...plan.added, ...plan.edited.map(({ input }) => input)];
  const { vetProductAmounts, canonicalizeProductLines } = completion();
  canonicalizeProductLines(inputs);
  // As the column keeps it, so the limits, stock, nutrients and the record judge and count one amount.
  for (const p of inputs) if (p.totalAmount > 0 && readableNumber(p.totalAmount)) p.totalAmount = Number(Number(p.totalAmount).toFixed(3));
  const refusal = await vetProductAmounts(trx, { products: inputs, rowIdentity: (p) => p.id || p.productId });
  if (refusal) throw new LateProductsError(refusal.status, refusal.body.code, refusal.body.error, { productId: refusal.body.productId });
  const changes = [];
  for (const row of plan.removed) changes.push(await removeLine(trx, visit, row));
  const removedIds = plan.removed.map((row) => row.id);
  if (removedIds.length) {
    await require('./lawn-protocol-completion').dropLateProductActuals(trx, { serviceRecord: record, removedIds });
    await trx('service_products').whereIn('id', removedIds).del();
  }
  for (const edit of plan.edited) changes.push(await editLine(trx, visit, ctx, edit));
  for (const input of plan.added) changes.push(await addLine(trx, visit, ctx, input));
  const made = changes.filter(Boolean);
  await settleShelf(trx, ctx);
  if (made.length) await saveRecord(trx, { ...visit, actor }, made, saveKey);
  const now = savedLines({ rows: await linesOf(trx, record.id), record });
  return { changes: made, findings: [...ctx.findings, ...(made.length ? await closeoutFindings(trx, visit, now) : [])] };
}

// With no product recorded yet: the lawn and the address the visit was finished at, as its completion and its report keep them.
async function finishedAt(trx, record) {
  const { address } = require('./service-report/report-identity-snapshot').readReportIdentitySnapshot(record) || {};
  const text = address?.line1 && [[address.line1, address.line2].filter(Boolean).join(' '), address.city, address.state, address.zip].filter(Boolean).join(', ');
  const lawn = await trx('lawn_protocol_service_completions').where({ service_record_id: record.id }).whereNotNull('property_id').first('property_id');
  return text || lawn ? { ...(text ? { site_address_snapshot: text } : {}), ...lawn } : null;
}

async function saveRecord(trx, visit, changes, saveKey) {
  const { svc, record, actor } = visit;
  const history = () => trx('property_application_history').where({ service_record_id: record.id });
  // Where the visit's other products are recorded is where a new one is: the customer may have moved since.
  const [first] = await history().orderBy('created_at').limit(1).select('property_id', 'site_address_snapshot');
  const site = { ...await finishedAt(trx, record), ...Object.fromEntries(Object.entries(first || {}).filter(([, value]) => value != null)) };
  await require('./compliance').createComplianceRecords(record.id, { trx });
  const added = changes.filter(({ saved, edited }) => saved && !edited).map(({ saved }) => saved.id);
  if (added.length && Object.keys(site).length) await history().whereIn('service_product_id', added).update(site);
  const structuredNotes = nextNotes(visit, changes, saveKey);
  const reprint = touchesReport(visit, changes);
  // The count is in the PDF's key (pdf-storage.js), so a render that began before this save cannot put the old one back.
  if (reprint) structuredNotes.lateProductsRev = (Number(structuredNotes.lateProductsRev) || 0) + 1;
  await trx('service_records').where({ id: record.id }).update({
    structured_notes: JSON.stringify(structuredNotes), ...(reprint ? { pdf_storage_key: null } : {}),
  });
  record.structured_notes = structuredNotes;
  // The lawn report counts what came off the shelf from its own copy, which never holds a product added later (an add-on's line of it stays).
  const late = new Set(structuredNotes.lateProductIds || []);
  const addOns = new Set((await linesOf(trx, record.id)).filter((row) => row.area_addon_key).map((row) => row.id));
  await trx('lawn_protocol_service_completions').where({ service_record_id: record.id }).whereRaw("metadata->'inventoryDeductions' IS NOT NULL").update({
    metadata: trx.raw("jsonb_set(metadata, '{inventoryDeductions}', ?::jsonb)", [JSON.stringify(structuredNotes.inventoryDeductions.filter((entry) => !late.has(entry?.productId) || addOns.has(entry?.serviceProductId)))]),
  });
  await require('./lawn-protocol-completion').syncLateProductActuals(trx, { serviceRecord: record, saved: changes.map(({ saved }) => saved).filter(Boolean) });
  await require('./audit-log').recordAuditEvent({
    actor_type: actor.role === 'admin' ? 'admin' : 'technician', actor_id: actor.id, action: 'visit.late_products_saved',
    resource_type: 'service_record', resource_id: record.id, critical: true, trx,
    metadata: { scheduledServiceId: svc.id, saveKey, changes: changes.map(({ audit, saved, removedRow }) => ({ lineId: (saved || removedRow).id, ...audit, ...(saved ? { after: savedLine(saved, structuredNotes) } : {}) })) },
  });
}

// The visit's product cost, worked out holding the visit as a save does: of two at once, the later one reads both. Its revenue stays.
const recost = (serviceId) => db.transaction(async (trx) => {
  await loadVisit(trx, serviceId, { lock: true });
  await require('./job-costing').calculateJobCost(serviceId, trx, { keepRecordedRevenue: 'exact' });
});

// After the save: the job's cost, then what the office is told. Never the customer. Never fails the save.
async function afterSave({ svc, record, line }, { changes, findings }) {
  const office = require('./visit-late-products-office');
  for (const step of [() => recost(svc.id), () => office.stockAlerts({ svc, record }, changes), () => office.ruleAlerts({ svc, record, line }, changes, findings)]) {
    try { await step(); } catch (err) { logger.error(`[late-products] a step after the save failed for ${svc.id}: ${err.message}`); }
  }
}

/**
 * Saves the products of a finished visit. `body`: { version, saveKey, products: [{ id?, productId, ... }], removed: [id] }; a line named
 * in neither list is left as it is. `mayWrite(svc)` judges the locked visit row (the caller's ownership rule).
 * A saveKey the visit already has is that save again: nothing is written; a version older than the visit's lines is refused with the lines as they are now.
 */
async function saveLateProducts({ serviceId, body, actor, mayWrite = () => true }) {
  const request = readBody(body);
  const outcome = await db.transaction(async (trx) => {
    const visit = { ...await loadVisit(trx, serviceId, { lock: true }), actor };
    visit.reported = !!visit.record?.report_view_token
      || !!(visit.record && await trx('document_share_links').where({ service_record_id: visit.record.id }).first('id'));
    if (!mayWrite(visit.svc)) throw new LateProductsError(403, 'service_not_assigned', 'Not assigned to this service');
    if (!visit.line) throw new LateProductsError(409, 'not_available', 'Products cannot be added to this visit.');
    if (savesOf(visit).includes(request.saveKey)) return { visit, changes: [], findings: [] };
    if (versionOf(visit) !== request.version) {
      throw new LateProductsError(409, 'products_changed', 'The products on this visit changed. Check them and save again.', { current: viewOf(visit) });
    }
    completion().canonicalizeProductLines(request.products);
    return { visit, ...await writeChanges(trx, visit, planOf(visit, request), request.saveKey) };
  });
  if (outcome.changes.length) await afterSave(outcome.visit, outcome);
  return readLateProducts(serviceId);
}

module.exports = { LateProductsError, readLateProducts, saveLateProducts };
