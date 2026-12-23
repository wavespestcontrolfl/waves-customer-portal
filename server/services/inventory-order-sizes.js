/**
 * The Inventory "Order" screen's sizes and its one write: what a product is bought in (from the catalog and the
 * verified distributor pack size, never a vendor name or SKU), an amount in plain words, and the request itself.
 */
const { parsePackSize } = require('./product-costing');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('./inventory-units');

const TECH_RESTOCK_MAX_PACKS = 20;
const ADMIN_ORDER_MAX_COUNT = 500;

const UNIT_LABELS = { fl_oz: 'fl oz', l: 'L' };

const round4 = (value) => Number(Number(value).toFixed(4));
const fmtNum = (value) => String(Math.round(Number(value) * 100) / 100);

function unitLabel(unit) {
  return UNIT_LABELS[normalizeInventoryUnit(unit)] || String(unit || '').replace(/_/g, ' ').trim();
}

// "78 fl oz", "25 gm" or "25 sachets" from the catalog, as an amount in the product's stock unit; null when it
// cannot be read. A pack counted in pieces ("25 sachets") reads only for a product stocked by the piece.
function parsePackIntoUnit(rawSize, targetUnit) {
  const text = String(rawSize || '').replace(/_/g, ' ').replace(/\bgms?\b/i, 'g').trim();
  const parsed = parsePackSize(text);
  if (parsed) {
    const converted = convertInventoryQuantity(parsed.amount, parsed.unit, targetUnit);
    return converted > 0 ? { amount: round4(converted), label: `${fmtNum(parsed.amount)} ${unitLabel(parsed.unit)}` } : null;
  }
  const pieces = targetUnit === 'each' ? Number(/^(\d+)\s*[a-z]/i.exec(text)?.[1]) : NaN;
  return pieces > 0 ? { amount: pieces, label: pieces > 1 ? `pack of ${pieces}` : unitLabel('each') } : null;
}

async function loadVerifiedPackSizes(dbh, productIds) {
  if (!Array.isArray(productIds) || !productIds.length) return {};
  const rows = await dbh('distributor_product_map')
    .whereIn('product_id', productIds)
    .where({ active: true, mapping_status: 'verified' })
    .whereNotNull('pack_size')
    .orderBy('mapping_confidence', 'desc')
    .orderBy('updated_at', 'desc')
    .select('product_id', 'pack_size')
    .catch(() => []);
  return (rows || []).reduce((acc, row) => {
    if (!acc[row.product_id] && row.pack_size) acc[row.product_id] = row.pack_size;
    return acc;
  }, {});
}

// The one size a product is bought in: its container, else (size not on file) its own stock unit. null when the
// product has no usable stock unit: a guessed unit would make later measured use impossible to compare, so the
// screen says "Tell the office" and the write refuses.
function buildOrderSize(product, verifiedPackSize = null) {
  if (!unitDefinition(product?.inventory_unit)) return null;
  const unit = normalizeInventoryUnit(product.inventory_unit);
  const pack = parsePackIntoUnit(verifiedPackSize || product.container_size, unit);
  // One piece is the stock unit itself, not a container of it.
  if (!pack || pack.label === unitLabel(unit)) return { key: `unit:${unit}`, label: unitLabel(unit), unit, amountPerUnit: 1, isPack: false };
  return { key: `pack:${pack.amount}:${unit}`, label: pack.label, unit, amountPerUnit: pack.amount, isPack: true };
}

// "2 \u00d7 78 fl oz" when the amount is whole containers, else the amount itself ("12 fl oz").
function orderAmountText(quantity, unit, product) {
  const amount = Number(quantity);
  if (!(amount > 0)) return null;
  const size = buildOrderSize(product);
  const inStockUnit = size?.isPack ? convertInventoryQuantity(amount, unit || size.unit, size.unit) : null;
  const count = inStockUnit ? inStockUnit / size.amountPerUnit : 0;
  if (count >= 1 && Math.abs(count - Math.round(count)) < 0.001) return `${Math.round(count)} \u00d7 ${size.label}`;
  return `${fmtNum(amount)} ${unitLabel(unit)}`.trim();
}

function orderValidationError(message, statusCode = 400, code = 'invalid_input', details = null) {
  return Object.assign(new Error(message), { statusCode, code, isOperational: true, ...(details ? { details } : {}) });
}

function resolveOrderSelection(product, verifiedPackSize, { count, sizeKey, isAdmin = false } = {}) {
  const size = buildOrderSize(product, verifiedPackSize);
  if (!size) {
    throw orderValidationError('This product needs an inventory unit before it can be ordered. Tell the office.', 409, 'order_unit_unsupported');
  }
  // The size on the phone is not the size on file any more: refuse, and send the current one.
  if (sizeKey !== size.key) {
    throw orderValidationError('The size of this product changed. Check it and try again.', 409, 'order_size_changed', { orderSize: size });
  }
  const max = isAdmin ? ADMIN_ORDER_MAX_COUNT : TECH_RESTOCK_MAX_PACKS;
  if (!Number.isInteger(count) || count < 1 || count > max) {
    throw orderValidationError(`Pick a number from 1 to ${max}.`);
  }
  return { requestedQuantity: round4(count * size.amountPerUnit), unit: size.unit };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What the phone gets back. A technician sees their own request only, without the vendor or anyone else's row.
function formatOrderRequestResponse(result, { isAdmin, actorId, productName }) {
  const row = result.restockRequest || null;
  const isOwn = Boolean(actorId) && row?.created_by === actorId;
  const alreadyOnList = Boolean(result.existing && !isOwn);
  if (isAdmin) {
    return { success: true, existing: Boolean(result.existing), alreadyOnList, restockRequest: row };
  }
  if (alreadyOnList || !row) {
    return { success: true, existing: true, alreadyOnList: true, restockRequest: null };
  }
  return {
    success: true,
    existing: Boolean(result.existing),
    alreadyOnList: false,
    restockRequest: {
      id: row.id,
      productId: row.product_id,
      productName: productName || null,
      status: row.status,
      requestedQuantity: row.requested_quantity != null ? Number(row.requested_quantity) : null,
      unit: row.unit || null,
      createdAt: row.created_at || null,
    },
  };
}

async function createOrderScreenRequest({ db, inventoryOperations, withoutOrderDetails, body, isAdmin, actorId, actorName, techSource = 'tech_order_ask' }) {
  if (!(await db.schema.hasTable('product_restock_requests'))) {
    throw orderValidationError('Restock requests are not available', 404, 'unavailable');
  }
  const productId = typeof body?.productId === 'string' ? body.productId.trim() : '';
  if (!UUID_RE.test(productId)) throw orderValidationError('Invalid product id', 400);
  let productQuery = db('products_catalog')
    .where({ id: productId })
    .where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); });
  if (!isAdmin) productQuery = productQuery.where('tech_selectable', true);
  const product = await productQuery.first('id', 'name', 'inventory_unit', 'container_size');
  if (!product) throw orderValidationError('Product not found', 404, 'product_not_found');

  const packSizes = await loadVerifiedPackSizes(db, [product.id]);
  const selection = resolveOrderSelection(product, packSizes[product.id] || null, {
    count: body?.count,
    sizeKey: body?.sizeKey,
    isAdmin,
  });
  const result = await inventoryOperations.createRestockRequest(product.id, {
    requestedQuantity: selection.requestedQuantity,
    unit: selection.unit,
    priority: 'normal',
    allowDuplicate: false,
  }, {
    actorId,
    actorName,
    source: isAdmin ? 'admin_order_screen' : techSource,
    notifyAdminOnTechAsk: !isAdmin && techSource === 'tech_order_ask',
  }).catch((err) => (isAdmin ? Promise.reject(err) : withoutOrderDetails(err)));
  return formatOrderRequestResponse(result, { isAdmin, actorId, productName: product.name });
}

module.exports = {
  unitLabel,
  TECH_RESTOCK_MAX_PACKS,
  loadVerifiedPackSizes,
  parsePackIntoUnit,
  buildOrderSize,
  orderAmountText,
  resolveOrderSelection,
  formatOrderRequestResponse,
  createOrderScreenRequest,
};
