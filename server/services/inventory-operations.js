/**
 * Manual stock/restock operations shared by the inventory UI and Intelligence
 * Bar. These record staff actions; vendor checkout remains in order-dispatch.
 * Product locks serialize adjustments/creation. Request actions retain the
 * dispatcher's ledger -> request -> product lock order.
 *
 * options.extraMetadata (adjustStock only): merged onto the written
 * product_inventory_movements.metadata, after the fields this module always
 * sets — an automated writer's own provenance (e.g. the Amazon delivery
 * auto-restock lane's { source: 'amazon_delivery', orderNumber, emailId,
 * rawTitle }) without inventing a second movement-writing path.
 *
 * options.trx (adjustStock only): an already-open knex transaction to run
 * on, instead of opening a new one — lets a caller that itself needs to be
 * atomic with the movement (e.g. the Amazon delivery lane's claim-insert ->
 * movement -> claim-update) wrap both in ONE db.transaction. Omitted (every
 * other caller), behavior is byte-for-byte unchanged: a fresh db.transaction
 * is opened here exactly as before.
 *
 * options.idempotencyKey (adjustStock only): the portal's Manual Adjustment
 * form sends one key per draft. A repeat send of the same draft (a double tap,
 * or a retry after a lost reply) returns the movement that draft already saved
 * and changes no stock; the same key with other values is refused (409). It is
 * checked under the product lock, so two sends at once run one after the
 * other and the second sees the first. Omitted, nothing changes.
 */
const crypto = require('crypto');
const Joi = require('joi');
const db = require('../models/db');
const { describeInventoryConversion, isValidRateUnit, normalizeInventoryUnit, unitDefinition } = require('./inventory-units');
const { findLiveRestockRequest } = require('./procurement/live-restock-request');
const { AUTO_REORDER_SOURCE } = require('./procurement/auto-reorder');
const { validCalendarDate } = require('../utils/datetime-et');
const { restockMeta } = require('./inventory-restock-queue');
const { TRAPS_RETURNED_SOURCE } = require('./trap-stock-usage');

// The office alert a pest, lawn or tree & shrub visit raises for a product it took below zero
// (complete-scheduled-service.js notifyOfficeOfStockShortfalls) is keyed by product.
const stockShortfallKey = (productId) => `stock-shortfall:${productId}`;
const unverifiedArrivalKey = (productId) => `unverified-stock-arrival:${productId}`;
const techRestockAskKey = (requestId) => `tech-restock-ask:${requestId}`;
const NON_CHEMICAL_CATEGORIES = new Set(['equipment', 'supply', 'supplies', 'trap', 'monitoring', 'ppe', 'tool', 'rodent_trap', 'termite monitoring']);

function cleanAlertWord(value, fallback = '') {
  return String(value || fallback)
    .replace(/_/g, ' ')
    .replace(/!/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/([.?!])\s+(?=[A-Z])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstNameOf(value, fallback = 'A tech') {
  const first = cleanAlertWord(value).split(/\s+/).filter(Boolean)[0];
  return first || fallback;
}

// One in-app admin bell notice per new technician ask on the Order screen.
// Runs in a savepoint on the caller's transaction so it commits atomically with
// the request row (link never 404s) and never rolls back the ask if the alert fails.
// No SMS, no email, no phone banner.
async function notifyTechRestockAsk(trx, request, product, { actorName } = {}) {
  if (!request?.id || !product?.id) return null;
  const dedupeKey = techRestockAskKey(request.id);
  const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');
  const who = firstNameOf(actorName || request.created_by_name);
  const prodName = cleanAlertWord(product.display_name || product.name, 'a product');
  const amount = cleanAlertWord(require('./inventory-order-sizes').orderAmountText(request.requested_quantity, request.unit, product), 'more');
  const action = cutAtWord(`${who} asked for ${prodName}`, MAX_HEADLINE_CHARS - 'Inventory — '.length);
  const why = cutAtWord(`${who} asked for ${amount} of ${prodName}.`, MAX_WHY_CHARS);
  try {
    return await trx.transaction((sp) => raiseAdminAlert('alert', {
      area: 'Inventory',
      action,
      why,
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'check', id: dedupeKey },
      link: `/admin/inventory?tab=restock&requestId=${request.id}`,
      doneWhen: 'restock_request_closed',
    }, {
      bell: true,
      dedupeKey,
      trx: sp,
      metadata: { productId: product.id, restockRequestId: request.id, dedupeKey },
    }));
  } catch (err) {
    require('./logger').error(`[inventory] tech restock ask bell failed (non-blocking): ${err.message}`);
    return null;
  }
}

async function closeTechRestockAskBell(trx, requestId, resolution = 'Restock request handled') {
  if (!requestId) return;
  try {
    await trx.transaction(async (sp) => {
      await require('./admin-alert-episodes').closeAdminAlertKeys(sp, [techRestockAskKey(requestId)], 'restock_request_closed', { resolution });
      await require('./procurement/cart-stop').closeStoppedAlerts(sp, [requestId]);
    });
  } catch (err) {
    require('./logger').error(`[inventory] tech restock ask bell close failed (non-blocking): ${err.message}`);
  }
}

// Warning-only admin alert when an unverified chemical moves from <=0/untracked to >0 stock (owner ruling 2026-12-19).
// Runs inside a savepoint so a failed notification never rolls back the inventory movement.
async function notifyUnverifiedStockArrival(trx, product, stockBefore, stockAfter, unit) {
  const prev = stockBefore == null ? 0 : Number(stockBefore);
  const next = Number(stockAfter);
  if (!product?.id || !(next > 0) || prev > 0 || product.label_verified_at) return null;
  if (NON_CHEMICAL_CATEGORIES.has(String(product.category || '').toLowerCase().trim())) return null;
  const dedupeKey = unverifiedArrivalKey(product.id);
  const name = product.name || 'An unverified chemical';
  const cleanUnit = String(unit || product.inventory_unit || '').replace(/_/g, ' ').trim();
  const warnNote = product.burn_or_site_warning ? ` Note: ${product.burn_or_site_warning}` : '';
  try {
    return await trx.transaction((sp) => require('./admin-alert-compose').raiseAdminAlert('alert', {
      area: 'Inventory',
      action: `verify ${name} label rates`,
      why: `${name} arrived in stock (${next}${cleanUnit ? ` ${cleanUnit}` : ''}) with an unverified label.`,
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'check', id: dedupeKey },
      link: `/admin/inventory?tab=products&search=${encodeURIComponent(name)}&productId=${product.id}`,
      doneWhen: 'label_verified',
    }, {
      bell: true,
      dedupeKey,
      dedupeOpenOnly: true,
      trx: sp,
      detail: `${name} moved from ${prev} to ${next}${cleanUnit ? ` ${cleanUnit}` : ''} on hand without verified catalog label rates.${warnNote} Verify rates, PPE, and mixing rules before techs apply it.`,
      metadata: { productId: product.id, stockBefore: prev, stockAfter: next, unit: cleanUnit || null, dedupeKey },
    }));
  } catch (err) {
    require('./logger').error(`[inventory] unverified stock arrival alert failed (non-blocking): ${err.message}`);
    return null;
  }
}

// A movement that brings the count back to zero or above closes that alert (docs/admin-notifications.md, "Clear
// yourself"); with none open it updates nothing. In a savepoint, so a failed close is logged and never rolls back
// the stock it follows. Every write that can raise a count calls it: adjustStock, a restock request's receive, and
// the Products table's inline stock edit (routes/admin-inventory.js PUT /:id).
async function checkUnverifiedArrivalAfterMovement(trx, productId, stockAfter, unit, opts = {}) {
  if (!(Number(stockAfter) > 0)) return null;
  if (opts.product && opts.stockBefore !== undefined) {
    return notifyUnverifiedStockArrival(trx, opts.product, opts.stockBefore, stockAfter, unit);
  }
  try {
    const { product, stockBefore } = await trx.transaction(async (sp) => {
      const p = opts.product || await sp('products_catalog').where({ id: productId }).first();
      if (!p || p.label_verified_at) return { product: null, stockBefore: null };
      if (opts.stockBefore !== undefined) return { product: p, stockBefore: opts.stockBefore };
      const latest = await sp('product_inventory_movements')
        .where({ product_id: productId, stock_after: stockAfter })
        .whereRaw('xmin::text = (txid_current() % 4294967296)::text')
        .orderBy('id', 'desc')
        .first('stock_before');
      return { product: p, stockBefore: latest ? latest.stock_before : 1 };
    });
    if (!product) return null;
    return await notifyUnverifiedStockArrival(trx, product, stockBefore, stockAfter, unit);
  } catch (err) {
    require('./logger').error(`[inventory] unverified stock arrival lookup failed (non-blocking): ${err.message}`);
    return null;
  }
}

async function clearStockShortfallAlert(trx, productId, stockAfter, unit, opts = {}) {
  if (!(Number(stockAfter) >= 0)) return;
  try {
    await trx.transaction((sp) => require('./admin-alert-episodes').closeAdminAlertKeys(sp, [stockShortfallKey(productId)],
      'stock_restocked', { resolution: `Stock is back to ${stockAfter} ${unit}` }));
  } catch (err) {
    require('./logger').error(`[inventory] stock shortfall alert close failed (non-blocking): ${err.message}`);
  }
  await checkUnverifiedArrivalAfterMovement(trx, productId, stockAfter, unit, opts);
}

// A movement that a later one reversed (metadata.undoOfMovementId) never happened. `alias`: the movement table's name in the query.
const notUndoneSql = (alias) => `NOT EXISTS (SELECT 1 FROM product_inventory_movements undo WHERE undo.product_id = ${alias}.product_id AND undo.metadata->>'undoOfMovementId' = ${alias}.id::text)`;

const optionalText = Joi.string().allow('', null);
// The portal's receive composer sends numeric text. Joi converts that text
// while rejecting booleans, arrays, blanks and non-finite/malformed amounts.
const numeric = Joi.number().prefs({ convert: true });
const calendarDate = Joi.string().isoDate().custom((value, helpers) =>
  validCalendarDate(value, { allowTimeSuffix: true }) || helpers.error('string.isoDate')).allow(null);
const adjustmentSchema = Joi.object({
  movementType: Joi.string().valid('restock', 'correction', 'damaged_lost').required(),
  quantity: numeric.invalid(0).when('movementType', { is: 'correction', then: Joi.number(), otherwise: Joi.number().positive() }),
  setTotal: numeric.min(0).when('movementType', { is: 'correction', then: Joi.number(), otherwise: Joi.forbidden() }),
  unit: Joi.string().trim().max(50), lotNumber: optionalText.max(80), reason: optionalText, note: optionalText,
}).xor('quantity', 'setTotal');
const requestSchema = Joi.object({
  requestedQuantity: numeric.positive().required(), unit: Joi.string().trim().max(50),
  priority: Joi.string().valid('low', 'normal', 'high', 'urgent').required(),
  vendor: optionalText.max(160), neededBy: calendarDate, reason: optionalText,
  allowDuplicate: Joi.boolean(), targetStock: numeric.allow(null),
  forecastDays: numeric.allow(null), committedDemand: numeric.allow(null),
  projectedRemaining: numeric.allow(null), firstShortDate: calendarDate,
});
const actionSchema = Joi.object({
  action: Joi.string().valid('mark_ordered', 'receive', 'cancel', 'close_counted').required(),
  // Receive only: the operator saw "an invoice already added this" and receives again anyway.
  // The fingerprint of the receipts the warning listed: confirm counts only while that set is unchanged.
  confirm: Joi.boolean().when('action', { is: 'receive', then: Joi.boolean(), otherwise: Joi.forbidden() }),
  // Close, already counted from that dialog sends the same fingerprint, so a changed set is refused too.
  confirmFingerprint: Joi.string().max(100).when('action', { is: Joi.valid('receive', 'close_counted'), then: Joi.string(), otherwise: Joi.forbidden() }),
  quantity: numeric.positive().when('action', { is: 'receive', then: Joi.number(), otherwise: Joi.forbidden() }),
  unit: Joi.string().trim().max(50).when('action', { is: 'receive', then: Joi.string(), otherwise: Joi.forbidden() }),
  note: optionalText,
  // The schedule's minus at one: cancel only the request as that screen showed it.
  expectedQuantity: Joi.when('action', { is: 'cancel', then: numeric.positive(), otherwise: Joi.forbidden() }),
});

function inventoryError(message, statusCode = 400, code = 'invalid_input') {
  return Object.assign(new Error(message), { statusCode, code, isOperational: true });
}

function validated(schema, input) {
  const { value, error } = schema.validate(input, { convert: false, abortEarly: true });
  if (error) throw inventoryError(error.details[0].message);
  return value;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
const round4 = value => Number(value.toFixed(4));

function supportedUnit(unit) {
  if (!unitDefinition(unit)) throw inventoryError(`Unsupported inventory unit "${unit || ''}"`);
  return unit;
}

function convertedQuantity(amount, from, to) {
  supportedUnit(from); supportedUnit(to);
  // Validate the dimension even for an absolute zero count. Count/weight/volume
  // remain separate; an unknown equal-unit label cannot initialize tracking.
  const converted = describeInventoryConversion(amount === 0 ? 1 : amount, from, to);
  if (!converted.convertible || converted.amount == null) throw inventoryError(`Cannot convert ${from} to inventory unit ${to}`);
  return { ...converted, amount: amount === 0 ? 0 : converted.amount };
}

async function loadProduct(productId, conn = db, lock = false) {
  let query = conn('products_catalog').where({ id: productId }).select('*', conn.raw('updated_at::text as row_version'));
  if (lock) query = query.forUpdate();
  const product = await query.first();
  if (!product) throw inventoryError('Product not found', 404, 'product_not_found');
  return product;
}

function productIdentity(product) {
  return { id: product.id, name: product.name, category: product.category,
    formulation: product.formulation || null, sku: product.sku || product.siteone_sku || null,
    container_size: product.container_size || null };
}

function versionFor(product, details, request = null) {
  return crypto.createHash('sha256').update(JSON.stringify([
    productIdentity(product), product.row_version, product.inventory_on_hand,
    product.inventory_unit, product.best_vendor, request, details,
  ])).digest('base64url');
}

function assertVersion(actual, expected) {
  if (expected && expected !== actual) throw inventoryError('The product or request changed after the preview. Request a fresh confirmation.', 409, 'preview_changed');
}

function adjustmentPlan(product, input, { allowConversion = true } = {}) {
  const enteredUnit = supportedUnit(input.unit || product.inventory_unit);
  const inventoryUnit = supportedUnit(product.inventory_unit || enteredUnit);
  if (!allowConversion && normalizeInventoryUnit(enteredUnit) !== normalizeInventoryUnit(inventoryUnit)) {
    throw inventoryError(`Adjustment unit must match current inventory unit (${inventoryUnit})`);
  }
  const stockBefore = numberOrNull(product.inventory_on_hand) ?? 0;
  const isCount = input.setTotal !== undefined;
  const amount = isCount ? input.setTotal : Math.abs(input.quantity);
  const converted = convertedQuantity(amount, enteredUnit, inventoryUnit);
  const signedDelta = input.movementType === 'damaged_lost' || input.quantity < 0 ? -converted.amount : converted.amount;
  const delta = round4(isCount ? converted.amount - stockBefore : signedDelta);
  return { stockBefore, stockAfter: round4(stockBefore + delta), delta, enteredUnit, inventoryUnit,
    conversionConfidence: converted.confidence, enteredQuantity: isCount ? input.setTotal : input.quantity };
}

function adjustmentPreview(product, input, options) {
  const plan = adjustmentPlan(product, input, options);
  const preview = { preview: true, tool: 'adjust_stock', product: productIdentity(product),
    movement_type: input.movementType, was_untracked: product.inventory_on_hand == null,
    stock_before: plan.stockBefore, change: plan.delta, stock_after: plan.stockAfter, unit: plan.inventoryUnit,
    entered_quantity: plan.enteredQuantity, entered_unit: plan.enteredUnit,
    conversion_confidence: plan.conversionConfidence,
    lot_number: input.lotNumber || null, reason: input.reason || null, note: input.note || null,
    effects: 'Records physical stock and its movement ledger. A first count enables stock tracking. Does not place an order.',
    ...(product.low_stock_threshold != null && plan.stockAfter <= Number(product.low_stock_threshold)
      ? { low_stock_after: true, warning: 'Stock will be at or below the low-stock threshold.' } : {}),
    ...(plan.stockAfter < 0 ? { warning: 'This takes stock negative. Verify the physical count.' } : {}),
  };
  return { ...preview, _version: versionFor(product, preview) };
}

// With two trucks in use a count, a loss or a correction is for one of them (truck-split-changes.js names it), whoever sends it.
// A restock may come first and be asked about after. A visit putting traps back is never held up, and an undone restock never was on a truck.
async function refuseCompanyWide(conn, { movementType }, { technicianId, source, extraMetadata }) {
  if (movementType === 'restock' || technicianId || source === TRAPS_RETURNED_SOURCE || extraMetadata?.undoOfMovementId) return;
  await require('./truck-split').refuseTotal(conn);
}

const movementHolder = (conn, { movementType }, technicianId) => (movementType === 'restock' ? require('./truck-split').deliveredTo(technicianId, conn) : technicianId);

// Refuses what adjustStock would, for a change that may not reach it (truck-split-changes.js).
const checkAdjustment = (product, raw, options) => adjustmentPlan(product, validated(adjustmentSchema, raw), options);

async function previewStockAdjustment(productId, raw, options = {}) {
  const input = validated(adjustmentSchema, raw);
  await refuseCompanyWide(db, input, options);
  return adjustmentPreview(await loadProduct(productId), input, options);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;

function requireUuid(value, label, code = 'invalid_input') {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!UUID_RE.test(s)) throw inventoryError(`${label} must be a valid uuid`, 400, code);
  return s;
}

function optionalUuid(value, label, code = 'invalid_input') {
  if (value === undefined || value === null || value === '') return null;
  return requireUuid(value, label, code);
}

function safeAuditUuid(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return UUID_RE.test(s) ? s : null;
}

function isActiveTechnicianRow(tech) {
  if (!tech) return false;
  if (tech.employment_status !== undefined && tech.employment_status !== null && tech.employment_status !== 'active') return false;
  if (tech.active !== undefined && tech.active !== null && tech.active === false) return false;
  return true;
}

const garageTransferSchema = Joi.object({
  toTechnicianId: Joi.string().required(),
  fromTechnicianId: Joi.string().allow(null, ''),
  quantity: numeric.positive().required(),
  unit: Joi.string().trim().max(50).allow(null, ''),
  note: optionalText.max(500),
});

function idempotencyKeyFrom(options) {
  const key = options.idempotencyKey;
  if (key === undefined || key === null) return null;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) throw inventoryError('Invalid idempotency key');
  return key;
}

function adjustmentDigest(input) {
  return crypto.createHash('sha256').update(JSON.stringify([input.movementType, input.quantity ?? null,
    input.setTotal ?? null, input.unit ?? null, input.lotNumber || null, input.reason || null, input.note || null]))
    .digest('base64url');
}

const adjustmentHref = product => `/admin/inventory?tab=products&search=${encodeURIComponent(product.name)}&productId=${product.id}`;

// One draft's key and what it asked for, as saved on the movement; null when the caller sent no key. truck-split.js uses
// it for a truck's count and a move, whose saved numbers are not the ones typed.
function idempotencyOf(input, options) {
  const idempotencyKey = idempotencyKeyFrom(options);
  return idempotencyKey && { idempotencyKey, idempotencyDigest: crypto.createHash('sha256').update(JSON.stringify(input)).digest('base64url') };
}

// An earlier send of the same draft already saved this movement: answer with it and change nothing.
async function savedAdjustment(trx, product, draft) {
  if (!draft) return null;
  const { idempotencyKey: key, idempotencyDigest: digest } = draft;
  const movement = await trx('product_inventory_movements').where({ product_id: product.id })
    .whereRaw("metadata->>'idempotencyKey' = ?", [key]).first();
  if (!movement) return null;
  if (movement.metadata?.idempotencyDigest !== digest) {
    throw inventoryError('This adjustment was already saved with other values. Check Movement History before you adjust again.', 409, 'idempotency_key_mismatch');
  }
  return { success: true, replayed: true, product, movement,
    verification: { persisted: true, product_id: product.id, movement_id: movement.id, replayed: true }, href: adjustmentHref(product) };
}

async function adjustStock(productId, raw, options = {}) {
  const input = validated(adjustmentSchema, raw);
  const idempotencyKey = idempotencyKeyFrom(options);
  const technicianId = optionalUuid(options.technicianId, 'technicianId', 'invalid_technician_id');
  const digest = idempotencyKey && adjustmentDigest(input);
  const run = async (trx) => {
    const product = await loadProduct(productId, trx, true);
    const replay = await savedAdjustment(trx, product, idempotencyKey && { idempotencyKey, idempotencyDigest: digest });
    if (replay) return replay;
    await refuseCompanyWide(trx, input, options);
    const preview = adjustmentPreview(product, input, options);
    assertVersion(preview._version, options.expectedVersion);
    const plan = adjustmentPlan(product, input, options);
    const [updated] = await trx('products_catalog').where({ id: productId }).update({
      inventory_on_hand: plan.stockAfter, inventory_unit: plan.inventoryUnit, updated_at: new Date(),
    }).returning('*');
    const holder = await movementHolder(trx, input, technicianId);
    const [movement] = await trx('product_inventory_movements').insert({
      product_id: productId, movement_type: input.movementType, technician_id: holder,
      quantity: input.movementType === 'correction' ? plan.delta : Math.abs(plan.delta),
      unit: plan.inventoryUnit, stock_before: plan.stockBefore, stock_after: plan.stockAfter,
      lot_number: input.lotNumber || null,
      metadata: { source: options.source || 'admin_manual_adjustment', adjustedBy: options.actorId || null,
        reason: input.reason || null, note: input.note || null, delta: plan.delta, setTotal: input.setTotal ?? null,
        enteredQuantity: plan.enteredQuantity, enteredUnit: plan.enteredUnit, conversionConfidence: plan.conversionConfidence,
        ...(options.extraMetadata || {}),
        ...(idempotencyKey ? { idempotencyKey, idempotencyDigest: digest } : {}) },
    }).returning('*');
    const saved = await trx('products_catalog').where({ id: productId }).first();
    if (!movement?.id || numberOrNull(saved?.inventory_on_hand) !== plan.stockAfter || saved.inventory_unit !== plan.inventoryUnit) {
      throw inventoryError('Saved stock did not match the adjustment', 409, 'verification_failed');
    }
    await clearStockShortfallAlert(trx, productId, plan.stockAfter, plan.inventoryUnit, { stockBefore: plan.stockBefore, product: updated });
    return { success: true, product: updated, movement,
      verification: { persisted: true, product_id: productId, movement_id: movement.id, stock_match: true }, href: adjustmentHref(product) };
  };
  return options.trx ? run(options.trx) : db.transaction(run);
}

/**
 * Admin-only attribution of an existing restock movement to a technician (or
 * clearing to null). Locks the product, updates ONLY product_inventory_movements.technician_id;
 * NEVER mutates products_catalog.inventory_on_hand.
 */
async function attributeMovementTechnician(movementId, technicianId, options = {}) {
  const id = requireUuid(movementId, 'movementId', 'invalid_movement_id');
  if (technicianId === undefined) {
    throw inventoryError('technicianId is required (pass null to clear)', 400, 'invalid_technician_id');
  }
  const nextTechnicianId = technicianId === null
    ? null
    : requireUuid(technicianId, 'technicianId', 'invalid_technician_id');

  const run = async (trx) => {
    // The product first, as every stock change takes it: a truck's count never reads this restock half named.
    await trx('products_catalog').whereIn('id', trx('product_inventory_movements').where({ id }).select('product_id')).forUpdate().select('id');
    const movement = await trx('product_inventory_movements').where({ id }).forUpdate().first();
    if (!movement) throw inventoryError('Inventory movement not found', 404, 'movement_not_found');
    if (movement.movement_type !== 'restock') {
      throw inventoryError('Only restock movements can be attributed to a technician', 400, 'invalid_movement_type');
    }
    let resolvedTechId = null;
    if (nextTechnicianId !== null) {
      const tech = await trx('technicians').where({ id: nextTechnicianId }).first('id');
      if (!tech) throw inventoryError('Technician not found', 404, 'technician_not_found');
      if (!await require('./truck-split').deliveredTo(tech.id, trx)) throw inventoryError('That technician has no truck now. Pick another one.', 409, 'trucks_changed');
      resolvedTechId = tech.id;
    }
    const [updated] = await trx('product_inventory_movements')
      .where({ id })
      .update({ technician_id: resolvedTechId })
      .returning('*');

    const { recordAuditEvent } = require('./audit-log');
    await recordAuditEvent({
      actor_type: 'admin',
      actor_id: safeAuditUuid(options.actorId),
      action: 'inventory.movement_technician_attributed',
      resource_type: 'product_inventory_movement',
      resource_id: id,
      metadata: {
        productId: movement.product_id,
        previousTechnicianId: movement.technician_id || null,
        technicianId: resolvedTechId,
        movementType: movement.movement_type,
      },
      ip_address: typeof options.ipAddress === 'string' ? options.ipAddress.slice(0, 64) : null,
      user_agent: typeof options.userAgent === 'string' ? options.userAgent : null,
      critical: true,
      trx,
    });
    return {
      success: true,
      movement: updated,
      previousTechnicianId: movement.technician_id || null,
    };
  };
  return options.trx ? run(options.trx) : db.transaction(run);
}

/**
 * Admin-only net-zero-stock garage transfer between technicians (e.g. handing
 * jugs from Lakewood Ranch garage stock to Tech #2). Converts quantity into
 * product.inventory_unit and records movement_type = 'tech_transfer' with
 * stock_before === stock_after — ZERO change to company-wide inventory_on_hand.
 */
async function recordGarageTechTransfer(productId, raw, options = {}) {
  const prodId = requireUuid(productId, 'productId', 'invalid_product_id');
  const input = validated(garageTransferSchema, raw || {});
  const toTechnicianId = requireUuid(input.toTechnicianId, 'toTechnicianId', 'invalid_technician_id');
  const fromTechnicianId = optionalUuid(input.fromTechnicianId, 'fromTechnicianId', 'invalid_technician_id');
  if (fromTechnicianId && fromTechnicianId.toLowerCase() === toTechnicianId.toLowerCase()) {
    throw inventoryError('fromTechnicianId and toTechnicianId must be different', 400, 'same_technician');
  }

  const run = async (trx) => {
    const product = await loadProduct(prodId, trx, true);
    const enteredUnit = supportedUnit(input.unit || product.inventory_unit);
    const inventoryUnit = supportedUnit(product.inventory_unit || enteredUnit);
    const converted = convertedQuantity(input.quantity, enteredUnit, inventoryUnit);
    const convertedQty = round4(converted.amount);
    if (!(convertedQty > 0)) {
      throw inventoryError('Transfer quantity must be positive after unit conversion');
    }

    const toTech = await trx('technicians')
      .where({ id: toTechnicianId })
      .first('id', 'name', 'employment_status', 'active');
    if (!toTech) throw inventoryError('Receiving technician not found', 404, 'technician_not_found');
    if (!isActiveTechnicianRow(toTech)) {
      throw inventoryError('Receiving technician is not active', 422, 'technician_not_active');
    }

    let fromTech = null;
    if (fromTechnicianId) {
      fromTech = await trx('technicians').where({ id: fromTechnicianId }).first('id', 'name');
      if (!fromTech) throw inventoryError('Source technician not found', 404, 'technician_not_found');
    }

    const currentStock = numberOrNull(product.inventory_on_hand) ?? 0;
    const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null;
    const [movement] = await trx('product_inventory_movements').insert({
      product_id: prodId,
      technician_id: toTech.id,
      movement_type: 'tech_transfer',
      quantity: convertedQty,
      unit: inventoryUnit,
      stock_before: currentStock,
      stock_after: currentStock,
      metadata: {
        source: 'garage_transfer',
        fromTechnicianId: fromTech ? fromTech.id : null,
        adjustedBy: options.actorId || null,
        note,
        enteredQuantity: input.quantity,
        enteredUnit,
        ...options.extraMetadata,
      },
    }).returning('*');

    const { recordAuditEvent } = require('./audit-log');
    await recordAuditEvent({
      actor_type: 'admin',
      actor_id: safeAuditUuid(options.actorId),
      action: 'inventory.garage_tech_transfer',
      resource_type: 'product_inventory_movement',
      resource_id: movement.id,
      metadata: {
        productId: prodId,
        toTechnicianId: toTech.id,
        fromTechnicianId: fromTech ? fromTech.id : null,
        quantity: convertedQty,
        unit: inventoryUnit,
        enteredQuantity: input.quantity,
        enteredUnit,
        note,
      },
      ip_address: typeof options.ipAddress === 'string' ? options.ipAddress.slice(0, 64) : null,
      user_agent: typeof options.userAgent === 'string' ? options.userAgent : null,
      critical: true,
      trx,
    });
    return { success: true, product, movement };
  };
  return options.trx ? run(options.trx) : db.transaction(run);
}

function restockPlan(product, input, { source = 'intelligence_bar' } = {}) {
  const unit = supportedUnit(input.unit || product.inventory_unit || (source === 'waveguard_inventory_forecast' ? product.rate_unit : null));
  const vendor = input.vendor || product.best_vendor || null;
  return { product_id: product.id, status: 'open', priority: input.priority, requested_quantity: input.requestedQuantity,
    unit, vendor, current_stock: numberOrNull(product.inventory_on_hand), target_stock: input.targetStock ?? null,
    needed_by: input.neededBy || null, reason: input.reason || (source === 'waveguard_inventory_forecast' ? `Forecasted WaveGuard inventory demand for ${product.name}` : null), source,
    metadata: { forecastDays: input.forecastDays ?? null, committedDemand: input.committedDemand ?? null,
      projectedRemaining: input.projectedRemaining ?? null, firstShortDate: input.firstShortDate || null },
  };
}

function requestPreview(product, input, options) {
  const plan = restockPlan(product, input, options);
  const preview = { preview: true, tool: 'create_restock_request', product: productIdentity(product),
    requested_quantity: plan.requested_quantity, unit: plan.unit, priority: plan.priority, vendor: plan.vendor,
    needed_by: plan.needed_by, current_stock: plan.current_stock, reason: plan.reason,
    allow_duplicate: input.allowDuplicate === true,
    effects: 'Saves an open restock request. Does not submit a vendor order or increase stock.',
  };
  return { ...preview, _version: versionFor(product, [preview, plan]) };
}

async function previewRestockRequest(productId, raw, options = {}) {
  const input = validated(requestSchema, raw);
  return requestPreview(await loadProduct(productId), input, options);
}

function assertSavedRestockMatches(saved, productId, plan) {
  if (!saved || saved.product_id !== productId || saved.status !== 'open'
    || numberOrNull(saved.requested_quantity) !== plan.requested_quantity || saved.unit !== plan.unit) {
    throw inventoryError('Saved restock request did not match the request', 409, 'verification_failed');
  }
}

async function createRestockRequest(productId, raw, options = {}) {
  const input = validated(requestSchema, raw);
  return db.transaction(async trx => {
    const product = await loadProduct(productId, trx, true);
    assertVersion(requestPreview(product, input, options)._version, options.expectedVersion);
    await require('./procurement/order-dispatch').assertNoLiveAutoOrder(trx, productId);
    const existing = await findLiveRestockRequest(trx, productId, {
      preferActorId: input.allowDuplicate !== true ? (options.actorId || null) : null,
    });
    if (existing && (input.allowDuplicate !== true || existing.source === AUTO_REORDER_SOURCE)) {
      return { success: true, existing: true, restockRequest: existing,
        verification: { persisted: true, request_id: existing.id, product_id: productId, existing: true }, href: `/admin/inventory?tab=restock&requestId=${existing.id}` };
    }
    const plan = restockPlan(product, input, options);
    const [request] = await trx('product_restock_requests').insert({ ...plan,
      created_by: options.actorId || null, created_by_name: options.actorName || null,
      created_at: new Date(), updated_at: new Date(),
    }).returning('*');
    const saved = request?.id && await trx('product_restock_requests').where({ id: request.id })
      .select('*', trx.raw('needed_by::text as needed_by')).first();
    assertSavedRestockMatches(saved, productId, plan);
    if (options.notifyAdminOnTechAsk === true) {
      await notifyTechRestockAsk(trx, saved, product, { actorName: options.actorName });
    }
    return { success: true, existing: false, restockRequest: saved,
      verification: { persisted: true, request_id: saved.id, product_id: productId, fields_match: true }, href: `/admin/inventory?tab=restock&requestId=${saved.id}` };
  });
}

/**
 * The ONE "add a product" write, shared by the admin "add product" route
 * (admin-inventory.js POST /) and the purchase-receipt inventory agent
 * (purchase-receipts/inventory-agent.js) — so a catalog row created from a
 * purchase line never diverges from the admin insert's defaults (unknown
 * active ingredient / EPA reg placeholder, formulation, active=true via the
 * column default). Callers validate their own inputs first (the admin
 * route's 400s stay in the route); this just performs the insert and the
 * optional initial-stock movement, unchanged from the route's prior inline
 * version. options.trx runs on an already-open transaction; options.source
 * / options.actorId label the initial movement the same way adjustStock's
 * do. Every call takes CATALOG_CREATE_LOCK; options.guard(trx), checked
 * under it, can refuse the insert (the call then returns null).
 */
// Every catalog insert takes this transaction-level lock (see
// createCatalogProduct), so one caller's duplicate check sees every product
// another caller committed before it: the admin screen and the inventory
// agent never create the same item side by side.
const CATALOG_CREATE_LOCK = 'catalog:create-product';

// The same transaction-level lock createCatalogProduct takes, exported so
// every OTHER writer of a brand-new products_catalog row (the sheet-pricing
// importer, admin-import-sheets.js) serializes against it too — one
// caller's duplicate check must see every product another caller committed
// before it, catalog insert or not. Lock order: take this BEFORE locking any
// products_catalog row in the same transaction (the inventory agent's
// applyDecision does) — an alias or pricing insert made under it takes KEY
// SHARE on its product for the foreign-key check, so the reverse order can
// deadlock.
function lockCatalogCreate(trx) {
  return trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CATALOG_CREATE_LOCK]);
}

// The same exact-active-name duplicate check createCatalogProduct runs
// under the lock above — exported so a caller that inserts its own row (the
// importer) re-checks it identically instead of drifting from this one.
async function findActiveProductByExactName(trx, name) {
  return trx('products_catalog').where({ active: true })
    .whereRaw('lower(btrim(name)) = ?', [String(name || '').trim().toLowerCase()]).first();
}

// The same case/whitespace-insensitive alias lookup BOTH catalog-identity
// alias writers — the admin alias endpoint (POST /api/admin/inventory/aliases)
// and the inventory agent's own createAgentAlias — run UNDER lockCatalogCreate
// before inserting a new alias, checked against ANY product (never scoped to
// one), so a concurrent insert from the other writer is always seen (item 2,
// 2026-09-27 round 7 review). `(alias_name, vendor_id)` uniqueness alone lets
// two products each claim the same alias text with a NULL vendor (NULL <>
// NULL in Postgres, so the constraint never fires) — this lookup is what
// actually catches that.
//
// Scoped to an ACTIVE owner only (item 3, 2026-09-27 round 10 review):
// product-matcher.js's own deterministic matcher joins active products only,
// so an alias still sitting on a RETIRED product must never read as a
// conflict here — a NEW active product (or the agent) must be free to claim
// the same exact text. The `(alias_name, vendor_id)` unique index doesn't
// know about `active` at all, though, so a real DB collision against a
// stale inactive row is still possible with a non-null vendor_id —
// findStaleInactiveAlias below is the separate lookup that catches THAT one.
async function findAliasByNormalizedName(trx, aliasName) {
  return trx('product_aliases as pa')
    .join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .where('pc.active', true)
    .whereRaw('lower(btrim(pa.alias_name)) = lower(btrim(?))', [String(aliasName || '')])
    .first('pa.*');
}

// The (alias_name, vendor_id) unique index's own exact match, owner's
// `active` flag ignored — the one case findAliasByNormalizedName's
// active-only join can't see: a RETIRED product's alias row with the SAME
// text and the SAME non-null vendor_id would otherwise throw a unique
// violation on insert. Never reachable with a NULL vendor_id (NULL <> NULL
// never collides at the index), so the agent's own createAgentAlias —
// vendor_id always null — never needs this lookup at all.
async function findStaleInactiveAlias(trx, aliasName, vendorId) {
  if (!vendorId) return null;
  return trx('product_aliases').where({ vendor_id: vendorId })
    .whereRaw('lower(btrim(alias_name)) = lower(btrim(?))', [String(aliasName || '')]).first();
}

// The admin alias endpoint's own writer (POST /api/admin/inventory/aliases),
// pulled out here so the same lock + lookup it shares with the inventory
// agent's createAgentAlias is exercised from one place, testable without a
// live HTTP layer. An existing alias with the same normalized name on THIS
// product is a quiet no-op success (the prior onConflict-ignore behavior,
// preserved); on a DIFFERENT product it's a conflict the route turns into a
// 409, never a silently-created duplicate.
async function createProductAlias(fields, options = {}) {
  const { productId, aliasName, vendorId } = fields;
  const run = async (trx) => {
    await lockCatalogCreate(trx);
    const existing = await findAliasByNormalizedName(trx, aliasName);
    if (existing) return existing.product_id === productId ? { success: true } : { success: false, conflict: existing };
    // No ACTIVE owner conflicts — but a stale row still sitting on a RETIRED
    // product, with the SAME exact alias_name and the SAME non-null
    // vendor_id, would still throw a unique-violation on a plain insert
    // (the index doesn't know about `active`). Transfer that row to the
    // active product instead of colliding (item 3, 2026-09-27 round 10).
    const stale = await findStaleInactiveAlias(trx, aliasName, vendorId || null);
    if (stale) {
      const [transferred] = await trx('product_aliases').where({ id: stale.id }).update({ product_id: productId }).returning('*');
      return { success: true, transferred };
    }
    await trx('product_aliases').insert({ product_id: productId, alias_name: aliasName, vendor_id: vendorId || null });
    return { success: true };
  };
  return options.trx ? run(options.trx) : db.transaction(run);
}

// A new product's EPA column: the given number, else "N/A", except leaveEpaBlank (the inventory agent, a pesticide with no proven
// EPA number) stores NULL so a real number is never mistaken for a settled "none".
function catalogEpaNumber(epaRegNumber, leaveEpaBlank) {
  return epaRegNumber || (leaveEpaBlank ? null : 'N/A');
}

// The job form opens in default_unit. With none given that is the stock unit, not a guessed oz; a visit can't record in these
// four, so they open in the nearest unit it can.
const VISIT_UNIT = { qt: 'fl_oz', pt: 'fl_oz', l: 'fl_oz', kg: 'lb' };

async function createCatalogProduct(fields, options = {}) {
  const {
    name, category, subcategory, activeIngredient, epaRegNumber, formulation, moaGroup,
    defaultUnit, unitSize, inventoryOnHand, inventoryUnit, lowStockThreshold, bestVendor, autoReorderEnabled,
    labelUrl, leaveEpaBlank,
  } = fields;
  const initialStock = numberOrNull(inventoryOnHand);
  const stockUnit = normalizeInventoryUnit(inventoryUnit);
  const run = async (trx) => {
    await lockCatalogCreate(trx);
    // Under the lock, for every caller: an active product with the same
    // name (trimmed, case-insensitive) means this item already exists, so
    // nothing is inserted and the call returns null. options.guard(trx) adds
    // a caller's own refusal the same way (the agent's stricter check).
    const sameName = await findActiveProductByExactName(trx, name);
    if (sameName) return null;
    if (options.guard && await options.guard(trx)) return null;
    const [inserted] = await trx('products_catalog').insert({
      name, category: category || null, subcategory: subcategory || null,
      active_ingredient: activeIngredient || 'Unknown - pending SDS',
      epa_reg_number: catalogEpaNumber(epaRegNumber, leaveEpaBlank),
      ...(labelUrl ? { label_url: labelUrl } : {}),
      moa_group: moaGroup || null,
      default_unit: defaultUnit || [VISIT_UNIT[stockUnit], stockUnit, 'oz'].find(isValidRateUnit),
      container_size: unitSize || null,
      formulation: formulation || 'unspecified',
      inventory_on_hand: initialStock,
      inventory_unit: inventoryUnit || null,
      low_stock_threshold: numberOrNull(lowStockThreshold),
      ...(bestVendor !== undefined ? { best_vendor: bestVendor || null } : {}),
      ...(autoReorderEnabled !== undefined ? { auto_reorder_enabled: Boolean(autoReorderEnabled) } : {}),
    }).returning('*');

    if (initialStock != null) {
      await require('./truck-split').refuseTotal(trx);
      await trx('product_inventory_movements').insert({
        product_id: inserted.id,
        movement_type: 'correction',
        quantity: initialStock,
        unit: inventoryUnit,
        stock_before: 0,
        stock_after: initialStock,
        metadata: {
          source: options.source || 'admin_product_create',
          reason: 'Initial stock',
          delta: initialStock,
          adjustedBy: options.actorId || null,
        },
      });
      await notifyUnverifiedStockArrival(trx, inserted, 0, initialStock, inventoryUnit);
    }
    return inserted;
  };
  return options.trx ? run(options.trx) : db.transaction(run);
}

// `assertRequest`: a caller's own check, made on the row this returns (locked, when it locks).
async function loadRequest(requestId, conn = db, lock = false, assertRequest = null) {
  let query = conn('product_restock_requests').where({ id: requestId }).select('*', conn.raw('updated_at::text as row_version'));
  if (lock) query = query.forUpdate();
  const request = await query.first();
  if (!request) throw inventoryError('Restock request not found', 404, 'request_not_found');
  assertRequest?.(request);
  return request;
}

function validateTransition(request, action, guard) {
  const status = String(request.status || '').toLowerCase();
  // A received request whose automatic order landed after that receipt admits ONE more receive, or a
  // no-stock close when an invoice already counted that late order.
  const secondReceive = ['receive', 'close_counted'].includes(action) && status === 'received' && !!guard.landedAfterReceive;
  // A CANCELLED request whose automatic order may be out (the one outstanding-order rule): when the goods arrive staff
  // receive them, or close it as already counted. The request becomes received, which settles the order.
  const cancelledOrderArrived = ['receive', 'close_counted'].includes(action) && status === 'cancelled' && !!guard.outstanding;
  if (!['open', 'ordered'].includes(status) && !secondReceive && !cancelledOrderArrived) throw inventoryError(`Restock request is already ${status}; refresh the list`, 409, 'request_closed');
  if (action === 'mark_ordered' && status !== 'open') throw inventoryError(`Only an open request can be marked ordered (this one is ${status})`, 409, 'request_not_open');
  return secondReceive;
}

// Stock the invoice / delivery-email lane (purchase-receipts) already added for this product since the request
// existed. The window opens at the request's creation (or its ledger row's, if that is earlier), never at the
// ledger's placed_at: the vendor's confirmation can arrive after the invoice has posted, and that invoice is the
// very delivery the request is waiting for. Receiving the request then would count the delivery twice. A receipt
// the inventory-agent undo reversed (a correction carrying undoOfMovementId) no longer counts. Oldest first.
// A movement written before 2026-12-31 is stamped with its transaction's start, so a receipt whose transaction began just
// before the request was created can have posted after it and still be stamped earlier. The window opens this long before the earliest
// creation to catch that interleave; the warning only asks, and Receive anyway stays.
const RECEIPT_WINDOW_MARGIN_MS = 60 * 60 * 1000;

async function receiptStockAddedSince(conn, request, order) {
  const { SOURCES } = require('./purchase-receipts/receipt-processor');
  const earliest = order?.created_at && new Date(order.created_at) < new Date(request.created_at) ? order.created_at : request.created_at;
  const since = new Date(new Date(earliest).getTime() - RECEIPT_WINDOW_MARGIN_MS);
  const movements = 'product_inventory_movements';
  return conn(movements)
    .where({ [`${movements}.product_id`]: request.product_id, [`${movements}.movement_type`]: 'restock' })
    .whereIn(conn.raw(`${movements}.metadata->>'source'`), Object.values(SOURCES))
    .where(`${movements}.created_at`, '>=', since)
    .whereRaw(notUndoneSql(movements))
    .orderBy(`${movements}.created_at`, 'asc').select('id', 'quantity', 'unit', 'created_at', conn.raw(`${movements}.metadata->>'purchasedOn' as purchased_on`));
}

const MOST_LISTED_RECEIPTS = 3;

// "4 gal on November 24", or for several in one unit "2 gal on November 20, 1 gal on November 22 and 1 gal on
// November 24" (the first three, then "and N more"). One sentence part per unit: units never add together.
function describeReceiptsInUnit(rows, formatDay) {
  const each = rows.map((row) => `${round4(Number(row.quantity))} ${String(row.unit || '').replaceAll('_', ' ')} on ${formatDay(new Date(row.created_at))}`);
  if (each.length <= MOST_LISTED_RECEIPTS) return each.length === 1 ? each[0] : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`;
  const more = each.length - MOST_LISTED_RECEIPTS;
  return `${each.slice(0, MOST_LISTED_RECEIPTS).join(', ')} and ${more} more`;
}

// What the operator was shown: the receipts, the request (id and row version) and its automatic order (id, status and
// the late-order marker). A confirm from a dialog that is stale on any of these is refused with a fresh warning.
const receiptFingerprint = (rows, request, order) => crypto.createHash('sha256').update(JSON.stringify([
  rows.map((row) => row.id).sort(), request.id, request.row_version,
  order ? [order.id, order.status, !!restockMeta(order.evidence).landedAfterReceive] : null,
])).digest('base64url');

// Run under the product row lock (the receipt lane writes under the same lock), so the set cannot change
// between this read and the write that follows. Receive anyway, and Close, already counted from the warning
// dialog, pass only for the exact set the dialog listed. The plain Close button has no dialog and no list: it
// is the operator's own call and sends no fingerprint.
async function assertNotAlreadyCounted(conn, request, input) {
  const closing = input.action === 'close_counted';
  if (closing && !input.confirmFingerprint) return;
  const order = await conn('vendor_orders').where({ restock_request_id: request.id }).first('id', 'status', 'created_at', 'evidence');
  const rows = await receiptStockAddedSince(conn, request, order);
  const fingerprint = rows.length ? receiptFingerprint(rows, request, order) : null;
  if (closing ? fingerprint === input.confirmFingerprint : (!rows.length || (input.confirm && input.confirmFingerprint === fingerprint))) return;
  // The listed receipt was undone: closing "already counted" would now lose that stock.
  if (!rows.length) throw inventoryError('The receipts for this product changed while you looked. Reload the Buy tab.', 409, 'receipts_changed');
  const { formatETDate } = require('../utils/datetime-et');
  const byUnit = new Map();
  for (const row of rows) byUnit.set(row.unit, [...(byUnit.get(row.unit) || []), row]);
  const parts = [...byUnit.values()].map((group) => describeReceiptsInUnit(group, formatETDate)).join('; ');
  throw Object.assign(inventoryError(
    `${rows.length === 1 ? 'An invoice' : 'Invoices'} already added ${parts}. Receive again only if this is a second delivery.`,
    409, 'already_counted_by_receipt'), {
    details: { receiptFingerprint: fingerprint, alreadyAdded: rows.map((row) => ({ quantity: round4(Number(row.quantity)), unit: row.unit, addedAt: new Date(row.created_at).toISOString() })) },
  });
}

async function restockActionPlan(conn, request, product, input, guard) {
  const secondReceive = validateTransition(request, input.action, guard);
  if (input.action === 'mark_ordered') {
    // Bought, and the invoice got here first: nothing is on its way any more, so the line is done.
    const found = await require('./purchase-receipts/order-list-close').stockInSinceAsked(conn, { ...request, status: 'ordered' }, product);
    return { secondReceive, alreadyIn: found?.covered ? found : null };
  }
  if (['receive', 'close_counted'].includes(input.action)) await assertNotAlreadyCounted(conn, request, input);
  if (input.action !== 'receive') return { secondReceive };
  const quantity = input.quantity ?? await require('./procurement/order-dispatch').orderedQuantityFor(conn, request.id)
    ?? numberOrNull(request.requested_quantity);
  if (!(quantity > 0)) throw inventoryError('Receive quantity is required');
  const enteredUnit = supportedUnit(input.unit || request.unit || product.inventory_unit);
  const inventoryUnit = supportedUnit(product.inventory_unit || enteredUnit);
  const conversion = convertedQuantity(quantity, enteredUnit, inventoryUnit);
  const stockBefore = numberOrNull(product.inventory_on_hand) ?? 0;
  return { secondReceive, quantity, enteredUnit, inventoryUnit, conversionConfidence: conversion.confidence,
    adds: conversion.amount, stockBefore, stockAfter: round4(stockBefore + conversion.amount) };
}

function actionPreview(request, product, input, plan) {
  const preview = { preview: true, tool: 'update_restock_request',
    request: { id: request.id, product_id: product.id, product: product.name, status: request.status,
      requested_quantity: numberOrNull(request.requested_quantity), unit: request.unit },
    product: productIdentity(product), action: input.action, note: input.note || null,
    new_status: { mark_ordered: plan.alreadyIn ? 'received' : 'ordered', receive: 'received', cancel: 'cancelled', close_counted: 'received' }[input.action],
    effects: { mark_ordered: plan.alreadyIn ? 'Closes this restock request as received without changing stock: a supplier invoice already added it.'
      : 'Records that staff already placed an order. Does not submit an order or increase stock.',
      receive: 'Records physically received stock, a movement and the request receipt.',
      cancel: 'Closes this restock request. Does not cancel a vendor order.',
      close_counted: 'Closes this restock request as received without changing stock: an invoice or hand entry already counted it.' }[input.action],
    ...(input.action === 'receive' ? { stock_before: plan.stockBefore, adds: plan.adds, stock_after: plan.stockAfter,
      unit: plan.inventoryUnit, entered_quantity: plan.quantity, entered_unit: plan.enteredUnit,
      conversion_confidence: plan.conversionConfidence, second_receive: plan.secondReceive } : {}),
  };
  return { ...preview, _version: versionFor(product, preview, [request.id, request.row_version, request.product_id, request.status, request.unit, request.requested_quantity]) };
}

async function previewRestockAction(requestId, raw) {
  const input = validated(actionSchema, raw);
  const request = await loadRequest(requestId);
  const product = await loadProduct(request.product_id);
  const guard = await require('./procurement/order-dispatch').assertManualActionAllowed(db, requestId, input.action);
  const plan = await restockActionPlan(db, request, product, input, guard);
  return actionPreview(request, product, input, plan);
}

async function updateRestockRequest(requestId, raw, options = {}) {
  const input = validated(actionSchema, raw);
  return db.transaction(async trx => {
    await trx('vendor_orders').where({ restock_request_id: requestId }).forUpdate().first('id');
    const request = await loadRequest(requestId, trx, true, options.assertRequest);
    await assertAsShown(trx, request, input.expectedQuantity);
    const dispatch = require('./procurement/order-dispatch');
    const guard = await dispatch.assertManualActionAllowed(trx, requestId, input.action);
    const product = await loadProduct(request.product_id, trx, true);
    const plan = await restockActionPlan(trx, request, product, input, guard);
    const preview = actionPreview(request, product, input, plan);
    assertVersion(preview._version, options.expectedVersion);
    let movement;
    if (input.action === 'receive') {
      await trx('products_catalog').where({ id: product.id }).update({ inventory_on_hand: plan.stockAfter, inventory_unit: plan.inventoryUnit, updated_at: new Date() });
      [movement] = await trx('product_inventory_movements').insert({ product_id: product.id, movement_type: 'restock',
        quantity: plan.adds, unit: plan.inventoryUnit, stock_before: plan.stockBefore, stock_after: plan.stockAfter,
        metadata: { source: options.source || 'restock_request_receive', restockRequestId: requestId,
          adjustedBy: options.actorId || null, note: input.note || null, enteredQuantity: plan.quantity,
          enteredUnit: plan.enteredUnit, conversionConfidence: plan.conversionConfidence,
          ...(plan.secondReceive ? { secondReceive: true } : {}) },
      }).returning('*');
      const saved = await trx('products_catalog').where({ id: product.id }).first();
      if (!movement?.id || numberOrNull(saved?.inventory_on_hand) !== plan.stockAfter || saved.inventory_unit !== plan.inventoryUnit) {
        throw inventoryError('Saved stock did not match the receipt', 409, 'verification_failed');
      }
      await clearStockShortfallAlert(trx, product.id, plan.stockAfter, plan.inventoryUnit, { stockBefore: plan.stockBefore, product: saved });
    }
    if (plan.secondReceive) await dispatch.settleLandedAfterReceive(trx, requestId);
    const [updated] = await trx('product_restock_requests').where({ id: requestId }).update({
      status: preview.new_status, updated_at: new Date(),
      metadata: { ...restockMeta(request.metadata), ...options.metadataPatch, lastManualAction: {
        action: input.action, note: input.note || null, actorId: options.actorId || null, recordedAt: new Date().toISOString(),
      } },
      ...(preview.new_status !== 'ordered' ? { closed_by: options.actorId || null, closed_at: new Date() } : {}),
    }).returning('*');
    if (updated?.status !== preview.new_status) throw inventoryError('Restock status did not persist', 409, 'verification_failed');
    await dispatch.settleRequestLedgerBells(trx, requestId);
    await closeTechRestockAskBell(trx, requestId, `Request ${preview.new_status}`);
    return { success: true, request: updated, ...(movement ? { movement } : {}),
      verification: { persisted: true, request_id: requestId, product_id: product.id, status_match: true,
        ...(movement ? { movement_id: movement.id, stock_match: true } : {}) }, href: `/admin/inventory?tab=restock&requestId=${requestId}` };
  });
}

const countSchema = Joi.object({
  count: Joi.number().integer().required(), sizeKey: Joi.string().trim().max(80).required(),
  expectedQuantity: numeric.positive().required(),
});

// Only a line nobody has acted on: once it is marked ordered, or an automatic order owns it, its amount is what was bought.
async function assertCountChangeable(trx, request) {
  if (request.status !== 'open') throw inventoryError(`This request is already ${request.status}. Refresh the list.`, 409, 'request_not_open');
  const automatic = require('./procurement/order-dispatch').DISPATCHABLE_SOURCES.includes(request.source)
    || await trx('vendor_orders').where({ restock_request_id: request.id }).first('id');
  if (automatic) throw inventoryError('An automatic order handles this one. Change it on the Buy tab.', 409, 'auto_order_amount');
}

// `shownQuantity`: the amount the screen showed, so two people changing one line never overwrite each other.
// A screen that sends none (the Order tab's own buttons) is not held to it.
async function assertAsShown(trx, request, shownQuantity) {
  if (shownQuantity === undefined) return;
  await assertCountChangeable(trx, request);
  if (numberOrNull(request.requested_quantity) !== shownQuantity) {
    throw inventoryError('Someone else just changed this amount. Check it and try again.', 409, 'request_changed');
  }
}

// What an invoice brought is judged against the amount asked for (order-list-close.js), so a new amount judges it again.
async function cameInFor(trx, request, product) {
  const { cameIn } = restockMeta(request.metadata);
  if (!cameIn) return {};
  const found = await require('./purchase-receipts/order-list-close').stockInSinceAsked(trx, request, product);
  return { cameIn: { ...cameIn, enough: found?.enough === true } };
}

/**
 * Sets how many containers an open request asks for (the schedule's minus and plus).
 * Taking a product off the list is `cancel`, with the same `expectedQuantity`.
 */
async function changeRestockCount(requestId, raw, options = {}) {
  const input = validated(countSchema, raw);
  const { loadVerifiedPackSizes, resolveOrderSelection } = require('./inventory-order-sizes');
  return db.transaction(async (trx) => {
    await trx('vendor_orders').where({ restock_request_id: requestId }).forUpdate().first('id');
    const request = await loadRequest(requestId, trx, true, options.assertRequest);
    await assertAsShown(trx, request, input.expectedQuantity);
    const product = await loadProduct(request.product_id, trx, true);
    const packSizes = await loadVerifiedPackSizes(trx, [product.id]);
    const { requestedQuantity, unit } = resolveOrderSelection(product, packSizes[product.id] || null, { ...input, isAdmin: options.isAdmin !== false });
    const [updated] = await trx('product_restock_requests').where({ id: requestId }).update({
      requested_quantity: requestedQuantity, unit, updated_at: new Date(),
      metadata: { ...restockMeta(request.metadata), ...await cameInFor(trx, { ...request, requested_quantity: requestedQuantity, unit }, product), lastManualAction: {
        action: 'change_count', from: `${request.requested_quantity} ${request.unit}`, to: `${requestedQuantity} ${unit}`,
        actorId: options.actorId || null, recordedAt: new Date().toISOString(),
      } },
    }).returning('*');
    return { success: true, request: updated };
  });
}

module.exports = { previewStockAdjustment, checkAdjustment, adjustStock, idempotencyOf, savedAdjustment, attributeMovementTechnician, recordGarageTechTransfer,
  previewRestockRequest, createRestockRequest,
  previewRestockAction, updateRestockRequest, changeRestockCount, productIdentity, createCatalogProduct,
  lockCatalogCreate, findActiveProductByExactName, findAliasByNormalizedName, createProductAlias, stockShortfallKey,
  clearStockShortfallAlert, notUndoneSql, notifyUnverifiedStockArrival, unverifiedArrivalKey,
  cleanAlertWord, firstNameOf, techRestockAskKey, notifyTechRestockAsk, closeTechRestockAskBell, receiptStockAddedSince };
