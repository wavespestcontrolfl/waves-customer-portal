/** procurement/red-tags.js — Red-Tag Two-Bin whole-container truck replenishment. */
const db = require('../../models/db');
const logger = require('../logger');
const { describeInventoryConversion, normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { LIVE_RESTOCK_STATUSES, findLiveRestockRequest } = require('./live-restock-request');
const { fitAction } = require('../admin-alert-names');
const { breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { restockMeta } = require('../inventory-restock-queue');
const { raiseOn } = require('./weekly-buy-alert');

const { raiserFor } = require('../admin-alert-injected');

const RED_TAG_SOURCE = 'red_tag';
const COOLDOWN_DAYS = 5;
const COOLDOWN_MS = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
const TAG_CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function opError(statusCode, code, message) {
  return Object.assign(new Error(message), { status: statusCode, statusCode, code, isOperational: true });
}

function normalizeTagCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!TAG_CODE_RE.test(code)) {
    throw opError(400, 'invalid_tag_code', 'Tag code must be 3-64 letters, digits, or hyphens.');
  }
  return code;
}

function parsePositiveNumber(raw, field) {
  const n = Number(raw);
  const rounded = Number.isFinite(n) ? Number(n.toFixed(4)) : NaN;
  if (!Number.isFinite(rounded) || rounded <= 0 || rounded >= 1e8) {
    throw opError(400, `invalid_${field}`, `${field} must be a positive number.`);
  }
  return rounded;
}

function parseOptionalCents(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw opError(400, 'invalid_max_unit_price', 'Max unit price must be a whole number of cents.');
  }
  return n;
}

function parseStrictBoolean(raw, field) {
  if (typeof raw !== 'boolean') {
    throw opError(400, `invalid_${field}`, `${field} must be a true or false boolean.`);
  }
  return raw;
}

function validatePackUnit(rawUnit, packQuantity, catalogUnit) {
  const unit = normalizeInventoryUnit(rawUnit || '');
  if (!unit || !unitDefinition(unit)) {
    throw opError(400, 'invalid_pack_unit', 'Pack unit must be a supported inventory unit.');
  }
  if (catalogUnit) {
    const check = describeInventoryConversion(packQuantity, unit, catalogUnit);
    if (!check.convertible) {
      throw opError(400, 'invalid_pack_unit', `Pack unit ${unit} cannot convert to product stock unit ${catalogUnit}.`);
    }
  }
  return unit;
}

function isAdminActor(actor) {
  return actor?.techRole === 'admin';
}

function assertTagAccess(tag, actor) {
  if (isAdminActor(actor)) return;
  if (!actor?.technicianId || String(tag.technician_id) !== String(actor.technicianId)) {
    throw opError(403, 'forbidden', 'You can only view or pull red tags assigned to your truck.');
  }
}

function effectiveTagState(row) {
  if (row.active_request_status === 'ordered') return 'ordered';
  if (row.active_request_status === 'open') return 'pulled';
  return 'on_bottle';
}

function projectTag(row, { isAdmin }) {
  if (!row) return null;
  const base = {
    id: row.id,
    tagCode: row.tag_code,
    technicianId: row.technician_id,
    technicianName: row.technician_name || null,
    productId: row.product_id,
    productName: row.product_name || null,
    packQuantity: Number(row.pack_quantity),
    packUnit: row.pack_unit,
    packLabel: row.pack_label || null,
    state: effectiveTagState(row),
    active: row.active !== false,
    lastPulledAt: row.last_pulled_at || null,
    lastRearmedAt: row.last_rearmed_at || null,
    notes: row.notes || null,
    activeRequestId: row.active_request_id || null,
    activeRequestStatus: row.active_request_status || null,
  };
  if (isAdmin) {
    base.vendorId = row.vendor_id || null;
    base.vendorName = row.vendor_name || null;
    base.branchStoreId = row.branch_store_id || null;
    base.branchLabel = row.branch_label || null;
    base.maxUnitPriceCents = row.max_unit_price_cents != null ? Number(row.max_unit_price_cents) : null;
    base.autoOrderEligible = Boolean(row.auto_order_eligible);
  }
  return base;
}

function baseTagQuery(conn) {
  return conn('red_tags as rt')
    .leftJoin('products_catalog as pc', 'pc.id', 'rt.product_id')
    .leftJoin('technicians as t', 't.id', 'rt.technician_id')
    .leftJoin('vendors as v', 'v.id', 'rt.vendor_id')
    .leftJoin('product_restock_requests as prr', function liveJoin() {
      this.on('prr.red_tag_id', 'rt.id').andOnIn('prr.status', LIVE_RESTOCK_STATUSES);
    })
    .select(
      'rt.*',
      'pc.name as product_name',
      't.name as technician_name',
      'v.name as vendor_name',
      'prr.id as active_request_id',
      'prr.status as active_request_status',
    );
}

function cooldownInfo(lastDoneAt, now) {
  if (!lastDoneAt) return { cooldownActive: false, lastPickedUpAt: null };
  const ts = new Date(lastDoneAt).getTime();
  if (!Number.isFinite(ts)) return { cooldownActive: false, lastPickedUpAt: null };
  return { cooldownActive: now.getTime() - ts < COOLDOWN_MS, lastPickedUpAt: new Date(ts).toISOString() };
}

async function latestClosedRequestAt(conn, redTagId) {
  const row = await conn('product_restock_requests')
    .where({ red_tag_id: redTagId, status: 'received' })
    .orderBy('closed_at', 'desc')
    .first('closed_at');
  return row?.closed_at || null;
}

async function latestDoneAt(conn, row) {
  const closedAt = await latestClosedRequestAt(conn, row.id);
  const rearmedTs = row.last_rearmed_at ? new Date(row.last_rearmed_at).getTime() : NaN;
  const closedTs = closedAt ? new Date(closedAt).getTime() : NaN;
  if (Number.isFinite(rearmedTs) && Number.isFinite(closedTs)) {
    return rearmedTs >= closedTs ? row.last_rearmed_at : closedAt;
  }
  return Number.isFinite(rearmedTs) ? row.last_rearmed_at : (Number.isFinite(closedTs) ? closedAt : null);
}

async function listRedTags({ conn = db, actor, includeInactive = false, technicianId = null } = {}) {
  const admin = isAdminActor(actor);
  const query = baseTagQuery(conn).orderBy('t.name', 'asc').orderBy('pc.name', 'asc');
  if (!admin) {
    query.where('rt.technician_id', actor?.technicianId || null).where('rt.active', true);
  } else {
    if (!includeInactive) query.where('rt.active', true);
    if (technicianId && UUID_RE.test(String(technicianId))) query.where('rt.technician_id', technicianId);
  }
  const rows = await query;
  return rows.map((row) => projectTag(row, { isAdmin: admin }));
}

async function getRedTagByCode({ conn = db, tagCode, actor, now = new Date() } = {}) {
  const code = normalizeTagCode(tagCode);
  const row = await baseTagQuery(conn).where('rt.tag_code', code).first();
  if (!row) throw opError(404, 'tag_not_found', `Red tag ${code} was not found.`);
  assertTagAccess(row, actor);
  const lastDone = await latestDoneAt(conn, row);
  return {
    tag: projectTag(row, { isAdmin: isAdminActor(actor) }),
    ...cooldownInfo(lastDone, now),
  };
}

async function validateTagRefs(conn, { technicianId, productId, vendorId }) {
  if (!UUID_RE.test(String(technicianId || ''))) throw opError(400, 'invalid_technician', 'Valid technicianId is required.');
  if (!UUID_RE.test(String(productId || ''))) throw opError(400, 'invalid_product', 'Valid productId is required.');
  const [tech, prod] = await Promise.all([
    conn('technicians').where({ id: technicianId }).first('id', 'name'),
    conn('products_catalog').where({ id: productId }).first('id', 'name', 'active', 'inventory_unit'),
  ]);
  if (!tech) throw opError(404, 'technician_not_found', 'Technician not found.');
  if (!prod || prod.active === false) throw opError(400, 'product_inactive', 'Active catalog product is required.');
  if (vendorId) {
    if (!UUID_RE.test(String(vendorId))) throw opError(400, 'invalid_vendor', 'Invalid vendorId.');
    const vendor = await conn('vendors').where({ id: vendorId }).first('id', 'active');
    if (!vendor || vendor.active === false) throw opError(400, 'vendor_inactive', 'Active vendor is required.');
  }
  return { tech, prod };
}

async function createRedTag({ conn = db, input = {} } = {}) {
  const tagCode = normalizeTagCode(input.tagCode);
  const packQuantity = parsePositiveNumber(input.packQuantity, 'packQuantity');
  const maxUnitPriceCents = parseOptionalCents(input.maxUnitPriceCents);
  const autoOrderEligible = input.autoOrderEligible === undefined
    ? false
    : parseStrictBoolean(input.autoOrderEligible, 'autoOrderEligible');
  const vendorId = input.vendorId || null;
  const { prod } = await validateTagRefs(conn, { technicianId: input.technicianId, productId: input.productId, vendorId });
  const packUnit = validatePackUnit(input.packUnit, packQuantity, prod.inventory_unit);

  try {
    const [inserted] = await conn('red_tags').insert({
      tag_code: tagCode,
      technician_id: input.technicianId,
      product_id: input.productId,
      vendor_id: vendorId,
      branch_store_id: input.branchStoreId ? String(input.branchStoreId).trim().slice(0, 32) : null,
      branch_label: input.branchLabel ? String(input.branchLabel).trim().slice(0, 120) : null,
      pack_quantity: packQuantity,
      pack_unit: packUnit,
      pack_label: input.packLabel ? String(input.packLabel).trim().slice(0, 80) : null,
      max_unit_price_cents: maxUnitPriceCents,
      auto_order_eligible: autoOrderEligible,
      notes: input.notes ? String(input.notes).trim() : null,
    }).returning('id');
    const row = await baseTagQuery(conn).where('rt.id', inserted.id).first();
    return projectTag(row, { isAdmin: true });
  } catch (err) {
    if (err?.code === '23505') throw opError(409, 'tag_code_taken', `Red tag code ${tagCode} already exists.`);
    throw err;
  }
}

function trimField(value, maxLen) {
  if (!value) return null;
  const s = String(value).trim();
  return s ? (maxLen ? s.slice(0, maxLen) : s) : null;
}

function buildTextPatch(input) {
  const patch = {};
  if (input.branchStoreId !== undefined) patch.branch_store_id = trimField(input.branchStoreId, 32);
  if (input.branchLabel !== undefined) patch.branch_label = trimField(input.branchLabel, 120);
  if (input.packLabel !== undefined) patch.pack_label = trimField(input.packLabel, 80);
  if (input.notes !== undefined) patch.notes = trimField(input.notes);
  if (input.autoOrderEligible !== undefined) patch.auto_order_eligible = parseStrictBoolean(input.autoOrderEligible, 'autoOrderEligible');
  if (input.active !== undefined) patch.active = parseStrictBoolean(input.active, 'active');
  return patch;
}

function buildNumericPatch(input, existing, catalogUnit) {
  const patch = {};
  const nextQty = input.packQuantity !== undefined
    ? parsePositiveNumber(input.packQuantity, 'packQuantity')
    : Number(existing.pack_quantity);
  if (input.packQuantity !== undefined) patch.pack_quantity = nextQty;
  if (input.packUnit !== undefined || input.packQuantity !== undefined) {
    const rawUnit = input.packUnit !== undefined ? input.packUnit : existing.pack_unit;
    patch.pack_unit = validatePackUnit(rawUnit, nextQty, catalogUnit);
  }
  if (input.maxUnitPriceCents !== undefined) patch.max_unit_price_cents = parseOptionalCents(input.maxUnitPriceCents);
  return patch;
}

async function resolveVendorUpdate(trx, vendorId) {
  if (!vendorId) return null;
  if (!UUID_RE.test(String(vendorId))) throw opError(400, 'invalid_vendor', 'Invalid vendorId.');
  const vendor = await trx('vendors').where({ id: vendorId }).first('id', 'active');
  if (!vendor || vendor.active === false) throw opError(400, 'vendor_inactive', 'Active vendor is required.');
  return vendorId;
}

async function updateRedTag({ conn = db, id, input = {}, now = new Date() } = {}) {
  if (!UUID_RE.test(String(id || ''))) throw opError(400, 'invalid_id', 'Invalid red tag id.');
  await conn.transaction(async (trx) => {
    const existing = await trx('red_tags').where({ id }).forUpdate().first();
    if (!existing) throw opError(404, 'tag_not_found', 'Red tag not found.');
    const prod = (input.packUnit !== undefined || input.packQuantity !== undefined)
      ? await trx('products_catalog').where({ id: existing.product_id }).first('inventory_unit')
      : null;
    const patch = { updated_at: now, ...buildTextPatch(input), ...buildNumericPatch(input, existing, prod?.inventory_unit) };
    if (input.vendorId !== undefined) patch.vendor_id = await resolveVendorUpdate(trx, input.vendorId);
    if (input.rearm === true) {
      const live = await trx('product_restock_requests').where({ red_tag_id: id }).whereIn('status', LIVE_RESTOCK_STATUSES).first('id');
      if (live) throw opError(409, 'live_request_open', 'Close or receive the open restock request before re-arming this tag.');
      patch.state = 'on_bottle';
      patch.last_rearmed_at = now;
    }
    await trx('red_tags').where({ id }).update(patch);
  });
  const row = await baseTagQuery(conn).where('rt.id', id).first();
  return projectTag(row, { isAdmin: true });
}

async function ringPullBell({ notify, request, productName }) {
  const m = restockMeta(request.metadata);
  const unitText = String(request.unit || '').replace(/_/g, ' ');
  const pack = (m.packLabel || `${Number(request.requested_quantity)} ${unitText}`).replace(/_/g, ' ');
  const where = (m.branchLabel || request.vendor || 'preferred supplier').replace(/_/g, ' ');
  const detail = `Red tag ${m.tagCode || request.red_tag_id} pulled for ${m.technicianName || 'truck'}: reorder 1 x ${pack} of ${productName} from ${where}.`;
  const rawAction = fitAction('Inventory', productName, [(n) => `restock ${n} (red tag)`, (n) => `restock ${n}`]);
  const action = breaksAlertRules(rawAction) ? 'restock red-tag item' : rawAction;
  const rawWhy = cutAtWord(`${m.technicianName || 'Tech'} opened the spare (${pack}); order from ${where}.`, MAX_WHY_CHARS);
  const why = breaksAlertRules(rawWhy) ? 'Spare container opened on truck; check the Restock tab to order.' : rawWhy;
  return raiserFor(notify)('system', {
    area: 'Inventory', action, why, severity: 'needs-you', link: '/admin/inventory?tab=restock',
    subject: { type: 'check', id: `red-tag-pull:${request.id}` }, doneWhen: 'restock_request_ordered', who: 'person',
  }, {
    bell: true, dedupeKey: `red-tag-pull:${request.id}`, detail,
    metadata: { restockRequestId: request.id, redTagId: request.red_tag_id || m.redTagId || null, tagCode: m.tagCode || null, productId: request.product_id, technicianId: m.technicianId || null },
  });
}

function buildRestockMetadata({ tag, tech, activeVendor }) {
  return {
    redTagId: tag.id,
    tagCode: tag.tag_code,
    technicianId: tag.technician_id,
    technicianName: tech?.name || null,
    vendorId: activeVendor?.id || null,
    branchStoreId: tag.branch_store_id || null,
    branchLabel: tag.branch_label || tech?.supply_store || null,
    packLabel: tag.pack_label || null,
  };
}

function buildRestockPayload({ tag, product, tech, activeVendor, actor, now }) {
  return {
    product_id: tag.product_id, red_tag_id: tag.id, status: 'open', priority: 'normal',
    requested_quantity: Number(tag.pack_quantity), unit: tag.pack_unit,
    current_stock: product.inventory_on_hand != null ? Number(product.inventory_on_hand) : null,
    vendor: activeVendor?.name || null,
    reason: 'Red-tag spare container opened — restock queued',
    source: RED_TAG_SOURCE,
    created_by: actor?.technicianId || null, created_by_name: actor?.name || 'Red Tag',
    metadata: buildRestockMetadata({ tag, tech, activeVendor }),
    created_at: now, updated_at: now,
  };
}

async function loadPullContext(trx, tag) {
  const product = await trx('products_catalog').where({ id: tag.product_id }).forUpdate().first('id', 'name', 'active', 'inventory_on_hand', 'inventory_unit');
  if (!product || product.active === false) throw opError(400, 'product_inactive', 'Product is inactive and cannot be restocked.');
  validatePackUnit(tag.pack_unit, Number(tag.pack_quantity), product.inventory_unit);
  const [tech, vendor] = await Promise.all([
    trx('technicians').where({ id: tag.technician_id }).first('id', 'name', 'supply_store'),
    tag.vendor_id ? trx('vendors').where({ id: tag.vendor_id }).first('id', 'name', 'active') : Promise.resolve(null),
  ]);
  return { product, tech, activeVendor: vendor && vendor.active !== false ? vendor : null };
}

async function handleLiveTagRequest(trx, tag, live, now) {
  const syncedState = live.status === 'ordered' ? 'ordered' : 'pulled';
  if (tag.state !== syncedState) await trx('red_tags').where({ id: tag.id }).update({ state: syncedState, updated_at: now });
  return { status: 'already_queued', retryBell: live.status === 'open', tagId: tag.id, request: live };
}

async function deliverOpenRedTagBell({ conn = db, requestId, notify = null }) {
  return conn.transaction(async (trx) => {
    const req = await trx('product_restock_requests').where({ id: requestId }).forUpdate().first();
    if (!req || req.status !== 'open' || req.source !== RED_TAG_SOURCE) return false;
    const prod = await trx('products_catalog').where({ id: req.product_id }).first('name');
    await ringPullBell({ notify: notify || raiseOn(trx), request: req, productName: prod?.name || 'Product' });
    return true;
  });
}

async function assertProductClearToBuy(trx, tag, checkLiveAutoOrder) {
  try {
    await checkLiveAutoOrder(trx, tag.product_id);
  } catch (err) {
    if (err?.code === 'auto_order_live') {
      throw opError(409, 'auto_order_live', 'An order for this product is already in progress — check the Restock tab before ordering more.');
    }
    throw err;
  }
  const existingProductReq = await findLiveRestockRequest(trx, tag.product_id);
  if (existingProductReq && existingProductReq.red_tag_id !== tag.id) {
    throw opError(409, 'live_request_exists', 'A restock request for this product is already open or ordered — check the Restock tab before ordering more.');
  }
}

async function runPullTransaction(trx, { code, actor, confirmCooldown, now, checkLiveAutoOrder }) {
  const tag = await trx('red_tags').where({ tag_code: code }).forUpdate().first();
  if (!tag) throw opError(404, 'tag_not_found', `Red tag ${code} was not found.`);
  assertTagAccess(tag, actor);
  if (tag.active === false) throw opError(400, 'tag_inactive', 'This red tag is inactive.');

  const effectiveNow = now || new Date();
  const live = await trx('product_restock_requests').where({ red_tag_id: tag.id }).whereIn('status', LIVE_RESTOCK_STATUSES).first();
  if (live) return handleLiveTagRequest(trx, tag, live, effectiveNow);

  const cd = cooldownInfo(await latestDoneAt(trx, tag), effectiveNow);
  if (cd.cooldownActive && !confirmCooldown) {
    return { status: 'needs_cooldown_confirm', tagId: tag.id, lastPickedUpAt: cd.lastPickedUpAt };
  }

  const { product, tech, activeVendor } = await loadPullContext(trx, tag);
  await assertProductClearToBuy(trx, tag, checkLiveAutoOrder);
  const inserted = await trx('product_restock_requests')
    .insert(buildRestockPayload({ tag, product, tech, activeVendor, actor, now: effectiveNow }))
    .onConflict(trx.raw("(red_tag_id) WHERE status IN ('open', 'ordered') AND red_tag_id IS NOT NULL"))
    .ignore()
    .returning('*');

  const request = inserted?.[0];
  if (!request) {
    const concurrent = await trx('product_restock_requests').where({ red_tag_id: tag.id }).whereIn('status', LIVE_RESTOCK_STATUSES).first();
    return concurrent ? handleLiveTagRequest(trx, tag, concurrent, effectiveNow) : { status: 'already_queued', retryBell: false, tagId: tag.id, request: null };
  }

  await trx('red_tags').where({ id: tag.id }).update({ state: 'pulled', last_pulled_at: effectiveNow, updated_at: effectiveNow });
  return { status: 'pulled', retryBell: false, tagId: tag.id, request };
}

async function pullRedTag({ conn = db, tagCode, actor, confirmCooldown = false, notify = null, now = null, checkLiveAutoOrder = null } = {}) {
  const code = normalizeTagCode(tagCode);
  const admin = isAdminActor(actor);
  const liveOrderGuard = checkLiveAutoOrder || require('./order-dispatch').assertNoLiveAutoOrder;
  const txResult = await conn.transaction((trx) => runPullTransaction(trx, { code, actor, confirmCooldown, now, checkLiveAutoOrder: liveOrderGuard }));

  if ((txResult.status === 'pulled' || txResult.retryBell) && txResult.request?.id) {
    try {
      await deliverOpenRedTagBell({ conn, requestId: txResult.request.id, notify });
    } catch (err) {
      logger.error(`[red-tags] pull bell failed for ${code}: ${err.message}`);
    }
  }

  const fresh = await baseTagQuery(conn).where('rt.id', txResult.tagId).first();
  return {
    status: txResult.status, alreadyQueued: txResult.status === 'already_queued',
    needsCooldownConfirm: txResult.status === 'needs_cooldown_confirm', lastPickedUpAt: txResult.lastPickedUpAt || null,
    tag: projectTag(fresh, { isAdmin: admin }), requestId: txResult.request?.id || fresh?.active_request_id || null,
  };
}

async function retryOpenRedTagBells({ conn = db, notify = null } = {}) {
  if (typeof conn?.schema?.hasTable !== 'function' || !(await conn.schema.hasTable('red_tags'))) return { retried: 0, errors: [] };
  const rows = await conn('product_restock_requests').where({ source: RED_TAG_SOURCE, status: 'open' }).select('id');
  let retried = 0;
  const errors = [];
  for (const row of rows) {
    try {
      if (await deliverOpenRedTagBell({ conn, requestId: row.id, notify })) retried += 1;
    } catch (err) {
      logger.error(`[red-tags] retry bell failed for request ${row.id}: ${err.message}`);
      errors.push(`red-tag-pull:${row.id}: ${err.message}`);
    }
  }
  return { retried, errors };
}

module.exports = { RED_TAG_SOURCE, COOLDOWN_DAYS, normalizeTagCode, listRedTags, getRedTagByCode, createRedTag, updateRedTag, pullRedTag, retryOpenRedTagBells };
