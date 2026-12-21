/**
 * Server-owned size options and quantity resolution for the Inventory "Order" screen.
 * Computes container/pack options strictly from catalog + verified distributor pack sizes
 * (never exposing vendor names or SKUs) and validates user-selected count + sizeKey.
 */
const { parsePackSize } = require('./product-costing');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('./inventory-units');

const TECH_RESTOCK_MAX_PACKS = 20;
const ADMIN_RESTOCK_MAX_UNITS = 10000;

const DIMENSION_UNITS = {
  volume: ['fl_oz', 'pt', 'qt', 'gal'],
  weight: ['g', 'oz', 'lb'],
  count: ['each'],
};

const UNIT_LABELS = {
  fl_oz: 'fl oz',
  gal: 'gal',
  qt: 'qt',
  pt: 'pt',
  ml: 'ml',
  l: 'L',
  oz: 'oz',
  lb: 'lb',
  g: 'g',
  kg: 'kg',
  each: 'each',
};

const round4 = (value) => Number(Number(value).toFixed(4));
const fmtNum = (value) => String(Math.round(Number(value) * 100) / 100);

function unitLabel(unit) {
  const norm = normalizeInventoryUnit(unit);
  return UNIT_LABELS[norm] || String(unit || '').replace(/_/g, ' ').trim();
}

function parsePackIntoUnit(rawSize, targetUnit) {
  const text = String(rawSize || '').trim();
  if (!text || !targetUnit) return null;
  const parsed = parsePackSize(text.replace(/_/g, ' '));
  if (parsed) {
    const converted = convertInventoryQuantity(parsed.amount, parsed.unit, targetUnit);
    return converted > 0 ? { amount: round4(converted), parsedAmount: parsed.amount, parsedUnit: parsed.unit } : null;
  }
  const count = /^\s*(\d+(?:\.\d+)?)\s*(?:each|ea|ct|count)\b/i.exec(text);
  const n = count ? Number(count[1]) : NaN;
  if (normalizeInventoryUnit(targetUnit) === 'each' && Number.isFinite(n) && n > 0) {
    return { amount: round4(n), parsedAmount: n, parsedUnit: 'each' };
  }
  return null;
}

function packLabelFor(rawSize, parsed, targetUnit) {
  const cleanRaw = String(rawSize || '').toLowerCase();
  const containerMatch = /\b(bottle|jug|bag|pail|tub|bucket|case|box|can|tube|packet|jar|drum|pouch)\b/.exec(cleanRaw);
  const amountText = `${fmtNum(parsed.parsedAmount)} ${unitLabel(parsed.parsedUnit || targetUnit)}`;
  if (containerMatch) return `${containerMatch[1]}, ${amountText}`;
  const dim = unitDefinition(targetUnit)?.dimension;
  if (dim === 'volume') return `bottle, ${amountText}`;
  if (dim === 'weight') return `bag, ${amountText}`;
  return amountText;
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

function buildPackOption(packSource, baseUnit) {
  const parsed = parsePackIntoUnit(packSource, baseUnit);
  if (!parsed) return null;
  if (parsed.amount === 1 && normalizeInventoryUnit(parsed.parsedUnit) === baseUnit) return null;
  return {
    key: `pack:${parsed.amount}:${baseUnit}`,
    label: packLabelFor(packSource, parsed, baseUnit),
    unit: baseUnit,
    amountPerUnit: parsed.amount,
    isPack: true,
  };
}

function buildSizeOptions(product, verifiedPackSize = null) {
  const rawUnit = product?.inventory_unit ? String(product.inventory_unit).trim() : '';
  const unitDef = unitDefinition(rawUnit || 'each');
  if (!unitDef) return [];
  const baseUnit = normalizeInventoryUnit(rawUnit || 'each');
  const packOpt = buildPackOption(verifiedPackSize || product?.container_size || null, baseUnit);
  const sameDim = DIMENSION_UNITS[unitDef.dimension] || [baseUnit];
  const uniqueUnits = [baseUnit, ...sameDim.filter((u) => u !== baseUnit)];
  const unitOpts = uniqueUnits.map((unit) => ({
    key: `unit:${unit}`,
    label: unitLabel(unit),
    unit,
    amountPerUnit: 1,
    isPack: false,
  }));
  return packOpt ? [packOpt, ...unitOpts] : unitOpts;
}

function orderValidationError(message, statusCode = 400, code = 'invalid_input', details = null) {
  return Object.assign(new Error(message), { statusCode, code, isOperational: true, ...(details ? { details } : {}) });
}

function parseOrderCount(count) {
  const raw = typeof count === 'string' ? count.trim() : count;
  if (raw === '' || raw == null || typeof raw === 'boolean') throw orderValidationError('Enter how many you need.');
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw orderValidationError('Enter a positive number.');
  return n;
}

function pickSizeOption(sizeOptions, sizeKey) {
  const key = typeof sizeKey === 'string' ? sizeKey.trim() : '';
  const option = key ? sizeOptions.find((o) => o.key === key) : sizeOptions[0];
  if (option) return option;
  if (key.startsWith('pack:')) {
    throw orderValidationError(
      'This product size changed since the screen loaded. Pick a size and try again.',
      409,
      'size_options_changed',
      { sizeOptions },
    );
  }
  throw orderValidationError('Choose a valid size for this product.');
}

function assertQuantityWithinBounds(convertedToBase, sizeOptions, isAdmin) {
  const packOption = sizeOptions.find((o) => o.isPack);
  const onePackBase = packOption ? packOption.amountPerUnit : 1;
  if (!isAdmin) {
    if (convertedToBase > round4(onePackBase * TECH_RESTOCK_MAX_PACKS)) {
      throw orderValidationError(
        `Technicians can ask for at most ${TECH_RESTOCK_MAX_PACKS} packs at once. Ask the office for larger orders.`,
        400,
        'tech_quantity_limit',
      );
    }
    return;
  }
  if (convertedToBase > Math.max(ADMIN_RESTOCK_MAX_UNITS, onePackBase * 500)) {
    throw orderValidationError('That amount looks too large. Double-check the number and size.');
  }
}

function resolveOrderSelection(product, verifiedPackSize, { count, sizeKey, isAdmin = false } = {}) {
  const sizeOptions = buildSizeOptions(product, verifiedPackSize);
  if (!sizeOptions.length) {
    throw orderValidationError('This product needs an inventory unit before it can be ordered. Tell the office.', 409, 'order_unit_unsupported');
  }
  const numericCount = parseOrderCount(count);
  const option = pickSizeOption(sizeOptions, sizeKey);
  if (option.isPack && !Number.isInteger(numericCount)) {
    throw orderValidationError('Enter a whole number for packs or containers.');
  }
  const requestedQuantity = round4(numericCount * option.amountPerUnit);
  if (!(requestedQuantity > 0)) throw orderValidationError('Requested amount is too small.');
  const convertedToBase = convertInventoryQuantity(requestedQuantity, option.unit, sizeOptions[0].unit);
  if (!(convertedToBase > 0)) throw orderValidationError('Choose a compatible size for this product.');
  assertQuantityWithinBounds(convertedToBase, sizeOptions, isAdmin);
  return { requestedQuantity, unit: option.unit, count: numericCount, option, sizeOptions };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

async function createOrderScreenRequest({ db, inventoryOperations, withoutOrderDetails, body, isAdmin, actorId, actorName }) {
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
    reason: isAdmin ? 'Added on Order screen' : 'Requested on Order screen',
  }, {
    actorId: actorId || null,
    actorName: actorName || null,
    source: isAdmin ? 'admin_order_screen' : 'tech_order_ask',
    notifyAdminOnTechAsk: !isAdmin,
  }).catch((err) => (isAdmin ? Promise.reject(err) : withoutOrderDetails(err)));
  return formatOrderRequestResponse(result, { isAdmin, actorId: actorId || null, productName: product.name });
}

module.exports = {
  TECH_RESTOCK_MAX_PACKS,
  loadVerifiedPackSizes,
  buildSizeOptions,
  resolveOrderSelection,
  formatOrderRequestResponse,
  createOrderScreenRequest,
  unitLabel,
};
