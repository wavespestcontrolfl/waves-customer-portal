const express = require('express');
const { parse: parseCsvSync } = require('csv-parse/sync');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { categoryGroup } = require('../services/product-category-groups');
const { MISSING_DOCUMENTS_SQL, missingDocuments, documentLink } = require('../services/product-missing-documents');
const productPhotos = require('../services/product-photos');
const { largeProductPicture, productThumb } = require('../services/product-thumbs');
const { eligibleVendorPricing } = require('../services/vendor-pricing-eligibility');
const inventoryOperations = require('../services/inventory-operations');
const { countActiveRestockRequests, restockMeta } = require('../services/inventory-restock-queue');
const itemAsks = require('../services/item-asks');
const itemLookups = require('../services/item-lookups');
const itemFinds = require('../services/item-lookup-finds');
const logger = require('../services/logger');
const MODELS = require('../config/models');
const { anthropicMaxTokens, anthropicEffortConfig } = require('../services/llm/anthropic-wire');
const { buildWaveGuardInventoryForecast, forecastForTechnician, DEFAULT_FORECAST_DAYS } = require('../services/waveguard-inventory-forecast');
const { passwordWriteAction, vendorCredentialKey, encryptedPasswordRaw, getVendorLoginCredentials } = require('../services/vendor-credentials');
const { auditVendorPasswordView } = require('../services/audit-log');
const { ibFullAccess, requireFullAccess } = require('../services/intelligence-bar/ib-access');
const { noStore } = require('../middleware/no-store');
const {
  normalizeInventoryUnit,
  productRateUnit,
  unitDefinition,
} = require('../services/inventory-units');
const { applyInventoryUnitFix, looksLiquidProduct } = require('../services/inventory-unit-review');
const {
  calcLandedCost,
  convertToOz,
  costLineWithBlockWeight,
  countUnitsCompatible,
  normalizeQuantityToOz,
  packPriceChange,
  parsePackCount,
  parsePackSize,
  unitPriceBreakdown,
} = require('../services/product-costing');
const { shippingFor } = require('../services/price-scan/shipping-rules');
const { syncPricesToEstimator } = require('../services/price-sync');
const { manualCostsEnabled, manualPrice, manualDelivery, manualTotal, vendorTotal, catalogAmount } = require('../services/inventory-manual-price');
const protocols = require('../config/protocols.json');
const { lawnProtocols } = require('../services/lawn-program');
const { validateRule } = require('../services/service-report/lawn-watering-rule');

router.use(adminAuthenticate, requireTechOrAdmin);
// The writes below save who made a change from req.adminUser. Sign-in names that
// person req.technician, so without this every one of them saved "admin" or nobody.
router.use((req, _res, next) => {
  req.adminUser = { id: req.technicianId, name: req.technician?.name };
  next();
});
// 2026-08-25 role lockdown: technicians keep DAY-TO-DAY stock operations —
// product list, movements, stock adjustments, service-usage logging, and
// the planning reads (forecast / unit review / restock). Everything touching
// vendors (encrypted credentials), pricing, approvals, price history,
// scrape/system sync, aliases, AI price lookups, and product create/edit/
// delete is owner-only. Fail closed: any path not explicitly staff-allowed
// requires the admin role.
const STAFF_INVENTORY_REQUEST = (req) => {
  const p = req.path;
  if (req.method === 'GET') {
    // NOTE: /protocol-health, /service-usage, and /:id/movements carry
    // per-product cost/COGS fields — owner-only, like the pricing
    // projection on GET / (codex P0). Techs use /tech/protocols for
    // protocol reference.
    return p === '/' || p === '/stats' || p === '/waveguard-forecast'
      || p === '/unit-review' || p === '/restock-requests' || p === '/order-catalog' || p === '/photos' || p === '/tech-cart';
    // NOTE: /restock-requests/:id/order-evidence (adapter checkout
    // screenshots — billing account, totals) is owner-only, like every
    // other cost-bearing read here; the tab shows its button to admins only.
  }
  // NOTE: /service-usage MUTATIONS are protocol CONFIG (products +
  // application rates that drive COGS/pricing) — owner-only. Per-job usage
  // is logged by the dispatch completion flow, not these endpoints.
  // NOTE: POST /restock-requests/:id/action is admin-only (enforced here AND
  // on the route handler itself so technicians cannot act on requests even
  // when GATE_STAFF_DEFAULT_DENY is off).
  if (req.method === 'POST' && (['/restock-requests', '/item-asks', '/tech-cart/lines', '/tech-cart/order'].includes(p) || /^\/tech-cart\/[^/]+\/count$/.test(p))) return true;
  return /^\/[^/]+\/adjust$/.test(p)
    || /^\/waveguard-forecast\/[^/]+\/restock-request$/.test(p)
    || /^\/unit-review\/[^/]+\/fix$/.test(p);
};
router.use((req, res, next) => (
  STAFF_INVENTORY_REQUEST(req) ? next() : requireAdmin(req, res, next)
));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Label review remains owner-only under STAFF_INVENTORY_REQUEST above.
// Opening a product validates any active EPA source; only explicit extract calls AI.
const featureGates = require('../config/feature-gates');

const { gateEnvValue } = featureGates;
const labelReview = require('../services/product-label-review');
const labelExtractLimiter = require('express-rate-limit')({
  windowMs: 10 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => String(req.technicianId),
  message: { error: 'Too many label reads. Try again in ten minutes.' },
});
const { ledgerCall, ledgerCallRejected } = require('../services/llm-dispatch-metrics');
const { rateGateOn } = require('../services/product-label-rates');
const { validEpaRegNumber } = require('../services/epa-reg-number');
router.get('/label-pipeline', (req, res) => res.json({ enabled: gateEnvValue('GATE_LABEL_PIPELINE'), rates: rateGateOn() }));
// One handler set per kind of label evidence; the service holds the shared
// flow. Paths stay literal below so the staff route census can read them.
// The use() guards are inline so the public-route scanner can prove they are
// not routers.
function labelReviewHandlers(kind, enabled) {
  return {
    guard: (req, res, next) => {
      if (!enabled()) return res.status(404).json({ enabled: false, error: 'Label pipeline is unavailable.' });
      if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid product id.' });
      next();
    },
    get: async (req, res, next) => {
      try { res.json(await labelReview.getLabelReview(req.params.id, kind)); } catch (err) { next(err); }
    },
    extract: async (req, res, next) => {
      try { res.json(await labelReview.extractLabelReview(req.params.id, req.technicianId, kind)); } catch (err) { next(err); }
    },
    decision: async (req, res, next) => {
      try {
        if (!UUID_RE.test(req.body.candidateId || '') || !['approve', 'reject'].includes(req.body.decision)) {
          return res.status(400).json({ error: 'A candidate id and review decision are required.' });
        }
        res.json(await labelReview.decideLabelReview(req.params.id, req.technicianId, req.body, kind));
      } catch (err) { next(err); }
    },
    revoke: async (req, res, next) => {
      try {
        if (!UUID_RE.test(req.body.reviewId || '')) return res.status(400).json({ error: 'A review id is required.' });
        res.json(await labelReview.revokeLabelReview(req.params.id, req.technicianId, req.body.reviewId, kind));
      } catch (err) { next(err); }
    },
  };
}
const weatherReview = labelReviewHandlers('weather', () => gateEnvValue('GATE_LABEL_PIPELINE'));
router.use('/:id/label-review', (req, res, next) => weatherReview.guard(req, res, next));
router.get('/:id/label-review', weatherReview.get);
router.post('/:id/label-review/extract', labelExtractLimiter, weatherReview.extract);
router.post('/:id/label-review/decision', weatherReview.decision);
router.post('/:id/label-review/revoke', weatherReview.revoke);
const rateReview = labelReviewHandlers('rates', rateGateOn);
router.use('/:id/label-rate-review', (req, res, next) => rateReview.guard(req, res, next));
router.get('/:id/label-rate-review', rateReview.get);
router.post('/:id/label-rate-review/extract', labelExtractLimiter, rateReview.extract);
router.post('/:id/label-rate-review/decision', rateReview.decision);
router.post('/:id/label-rate-review/revoke', rateReview.revoke);

// Robust quantity → total oz: normalizeQuantityToOz handles simple "128 oz"
// forms; parsePackSize additionally handles supported multipack/fraction
// forms ("4 x 30g tubes", "2 1/2 gal") so approvals don't drop sizes the
// costing pipeline can parse (codex r3).
function quantityToOz(quantity) {
  const direct = normalizeQuantityToOz(quantity);
  if (direct && direct > 0) return direct;
  const parsed = parsePackSize(quantity);
  if (!parsed) return null;
  const oz = convertToOz(parsed.amount, parsed.unit);
  return oz && oz > 0 ? Math.round(oz * 100) / 100 : null;
}

// Approvals change price/quantity, so the stored per-oz unit costs must be
// refreshed in the same write — otherwise best-price scoring and the per-unit
// price display keep computing against the pre-approval pack size (codex r1).
function approvedPerOzFields(price, quantity) {
  const oz = quantityToOz(quantity);
  const priceNum = numberOrNull(price);
  const perOz = oz && oz > 0 && priceNum != null
    ? Math.round((priceNum / oz) * 10000) / 10000
    : null;
  return {
    unit_normalized: perOz != null ? 'oz' : null,
    price_per_oz: perOz,
    normalized_unit_price: perOz,
    // Control-layer readers prefer price_amount — keep it in lockstep with
    // the approved price (codex #3465 r2-push P1).
    price_amount: priceNum,
    // The approved price/pack invalidates any landed cost derived from the
    // OLD price — and landed_unit_price now DRIVES best-price ordering, so
    // a stale value would select the wrong vendor. No shipping info rides
    // an approval, so clear it; ranking falls back to the fresh sticker
    // per-oz until a price-sync snapshot re-supplies the landed cost.
    landed_unit_price: null,
    // …and the pack-level landed total for the same reason (Codex #3974 r2
    // P1): count-based ranking must never read a total built on the OLD price.
    landed_cost: null,
    // …and the shipping / tax INPUTS themselves (Codex #3974 r3 P1): the
    // count-based ranking rebuilds its landed total from them against the
    // current price, so an obsolete $20 shipping charge left beside a newly
    // approved price would still decide the vendor. An approval carries no
    // shipping data; a later manual entry or price-sync snapshot re-supplies it.
    shipping_cost: null,
    tax_rate: null,
    shipping_estimate: null,
    // These writes ARE approvals; without this a new insert keeps the
    // column default approval_status='pending' and recalcBestPrice
    // (which only trusts approved rows) would never see it.
    approval_status: 'approved',
    is_active: true,
    // A freshly approved price is CURRENT — clear any scrape expiry left on
    // the row (codex GH r3 P1): the eligibility predicate excludes expired
    // rows, so a stale expires_at would make the just-approved price
    // invisible to the recalculation (or invalidate the whole catalog
    // entry when it was the only vendor).
    expires_at: null,
  };
}

// The vendor_pricing fields an APPLIED price snapshot replaces, verbatim —
// INCLUDING clearing them when the snapshot has none — so a price-only report
// can't leave a stale unit cost behind that then wins best-price ordering
// (COALESCE landed → normalized → price), or a stale quantity that makes the
// per-unit price display recompute the new price against the old pack size.
// The unit the normalized/landed figures are DENOMINATED in moves with them
// (r23-push P1): the scorer divides through unit_normalized, so an 'oz'
// snapshot over a row previously normalized in pounds would rank ~16x cheap.
// Expiry follows the applied snapshot (codex GH r3 P1). The shipping / tax
// INPUTS are cleared too (Codex #3974 r4 P1): a snapshot carries no
// shipping_cost / tax_rate / landed_cost, and the count-based ranking rebuilds
// its landed total from them, so an obsolete charge left beside the new
// price would still decide the vendor; shipping_estimate follows the snapshot.
const snapshotCountUnit = (uom) => (uom && parsePackCount(`1 ${String(uom).trim()}`) ? String(uom).trim().toLowerCase() : null);
function snapshotPricingFields(snapshot) {
  return {
    normalized_unit_price: snapshot.normalized_unit_price ?? null,
    landed_unit_price: snapshot.landed_unit_price ?? null,
    // price_per_oz is the last per-oz fallback vendorRowPricePerOz reads
    // (Codex #3974 r5 P1): left over from a measured pack, it would keep a
    // row that the snapshot moved to a count pack in 'oz' mode.
    price_per_oz: null,
    quantity: snapshot.quantity ?? null,
    // The price-sync worker stores a COUNT offer's unit in price_snapshots.uom
    // ("each"), not normalized_unit (Codex #3974 r6 P1): a count uom is
    // carried into unit_normalized so scoreVendorRows can honor the row's
    // per-item landed_unit_price; a measured uom stays with normalized_unit.
    unit_normalized: snapshot.normalized_unit ?? snapshotCountUnit(snapshot.uom),
    expires_at: snapshot.expires_at ?? null,
    shipping_cost: null,
    tax_rate: null,
    landed_cost: null,
    shipping_estimate: snapshot.shipping_estimate ?? null,
  };
}

function numberOrNull(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isSupportedInventoryUnit(unit) {
  return Boolean(String(unit || '').trim() && unitDefinition(unit));
}

function assertSupportedInventoryUnit(unit, field = 'Inventory unit') {
  if (!unit) return;
  if (!isSupportedInventoryUnit(unit)) {
    const err = new Error(`${field} is not supported`);
    err.statusCode = 400;
    throw err;
  }
}

// The Products table's inline editor fills its stock box from the list as it
// loaded. A visit closeout, receipt or count can move the live count after
// that, and writing the typed count over it would undo the movement (and read
// as a fresh shelf count to the count guard). So a stock change names the
// count it started from, and a start that no longer matches the live count is
// refused (daily-work audit 11-05).
function assertStockEditStart(body, stockBefore) {
  if (body.inventoryOnHandBefore === undefined) {
    const err = new Error('inventoryOnHandBefore (the count the edit started from) is required to change stock');
    err.statusCode = 400;
    throw err;
  }
  if (numberOrNull(body.inventoryOnHandBefore) !== stockBefore) {
    const err = new Error('Stock changed after this product was opened; reload and enter the count again');
    err.statusCode = 409;
    throw err;
  }
}

function unitReviewReasons(product = {}) {
  const reasons = [];
  const stock = numberOrNull(product.inventory_on_hand);
  const threshold = numberOrNull(product.low_stock_threshold);
  const unit = product.inventory_unit || null;
  if ((stock != null || threshold != null) && !unit) {
    reasons.push({ code: 'missing_inventory_unit', severity: 'block', message: 'Inventory stock or threshold is set without an inventory unit.' });
  }
  if (unit && !isSupportedInventoryUnit(unit)) {
    reasons.push({ code: 'unsupported_inventory_unit', severity: 'block', message: `${unit} is not a supported inventory unit.` });
  }
  if (unit && normalizeInventoryUnit(unit) === 'oz') {
    reasons.push({
      code: 'ambiguous_oz_unit',
      severity: looksLiquidProduct(product) ? 'warn' : 'info',
      message: looksLiquidProduct(product)
        ? 'This product looks liquid but inventory is tracked as oz; use fl_oz if it is fluid ounces.'
        : 'Inventory uses oz, which can be dry ounces or fluid ounces. Confirm this is intentional.',
    });
  }
  return reasons;
}

function mapUnitReviewProduct(product) {
  const reasons = unitReviewReasons(product);
  return {
    id: product.id,
    name: product.name,
    category: product.category || null,
    subcategory: product.subcategory || null,
    formulation: product.formulation || null,
    inventoryOnHand: product.inventory_on_hand != null ? Number(product.inventory_on_hand) : null,
    inventoryUnit: product.inventory_unit || null,
    lowStockThreshold: product.low_stock_threshold != null ? Number(product.low_stock_threshold) : null,
    rateUnit: product.rate_unit || null,
    unitSizeOz: product.unit_size_oz != null ? Number(product.unit_size_oz) : null,
    reasons,
    suggestedUnit: looksLiquidProduct(product) && normalizeInventoryUnit(product.inventory_unit) === 'oz' ? 'fl_oz' : null,
  };
}

function csvEscape(value) {
  if (value == null) return '';
  const str = String(value);
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function rowsToCsv(headers, rows) {
  return [
    headers.join(','),
    ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(',')),
  ].join('\n');
}

function truthy(value) {
  return ['true', '1', 'yes', 'y'].includes(String(value || '').trim().toLowerCase());
}

function cleanString(value) {
  const str = String(value ?? '').trim();
  return str || null;
}

function parseJsonObject(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseBoundedInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

const HERMES_LOGIN_DISCOVERY_CONNECTION_TYPES = [
  'portal_connector',
  'approved_feed',
  'api',
  'workwave_marketplace',
];
const HERMES_LOGIN_DISCOVERY_TERMINAL_STATUSES = ['completed'];
const HERMES_QUEUE_PRESERVED_VENDOR_STATUSES = [
  'configured',
  'not_required',
  'manual',
  'needs_rep_setup',
  'needs_api_key',
];

function isOpenLoginDiscoveryJob(loginDiscovery = {}) {
  if (loginDiscovery.status === 'queued') return true;
  if (loginDiscovery.status !== 'running') return false;
  const claimedUntil = Date.parse(loginDiscovery.claimedUntil || '');
  return Number.isFinite(claimedUntil) && claimedUntil > Date.now();
}

function isTerminalLoginDiscoveryJob(loginDiscovery = {}) {
  return HERMES_LOGIN_DISCOVERY_TERMINAL_STATUSES.includes(String(loginDiscovery.status || '').toLowerCase());
}

function loginDiscoveryFromConnection(connection = {}) {
  if (connection.loginDiscovery && typeof connection.loginDiscovery === 'object') return connection.loginDiscovery;
  return parseJsonObject(connection.config_json, {}).loginDiscovery || null;
}

function isLoginDiscoveryConnection(connection = {}) {
  return connection.is_active !== false
    && HERMES_LOGIN_DISCOVERY_CONNECTION_TYPES.includes(connection.connection_type);
}

function findOpenLoginDiscoveryConnection(connections = []) {
  return connections.find((connection) => (
    isLoginDiscoveryConnection(connection)
    && isOpenLoginDiscoveryJob(loginDiscoveryFromConnection(connection) || {})
  )) || null;
}

function hasTerminalLoginDiscoveryResult(connections = []) {
  return connections.some((connection) => (
    isLoginDiscoveryConnection(connection)
    && isTerminalLoginDiscoveryJob(loginDiscoveryFromConnection(connection) || {})
  ));
}

function vendorCredentialStatusWhileQueued(status) {
  const normalized = String(status || '').toLowerCase();
  return HERMES_QUEUE_PRESERVED_VENDOR_STATUSES.includes(normalized) ? status : 'needs_login';
}

function vendorHasLoginIdentity(vendor = {}) {
  return Boolean(cleanString(vendor.login_username) || cleanString(vendor.login_email) || cleanString(vendor.account_number));
}

function vendorNeedsLoginDiscovery(vendor = {}, connections = [], includePublic = false, options = {}) {
  if (vendor.active === false) return false;
  if (String(vendor.type || '') === 'competitor_reference') return false;
  if (!options.retryTerminal && hasTerminalLoginDiscoveryResult(connections)) return false;

  const hasLoginUrl = Boolean(cleanString(vendor.login_url));
  const hasLoginIdentity = vendorHasLoginIdentity(vendor);
  const credentialStatus = String(vendor.credential_status || '').toLowerCase();
  const syncMethod = String(vendor.sync_method || '').toLowerCase();
  if (['manual', 'manual_csv', 'manual_seed'].includes(credentialStatus)) return false;
  if (['manual', 'manual_csv', 'manual_seed'].includes(syncMethod)) return false;
  const accountConnection = connections.find(isLoginDiscoveryConnection);
  const configured = connections.some((connection) => (
    isLoginDiscoveryConnection(connection)
    && connection.credential_status === 'configured'
  ));

  if (configured && hasLoginUrl && hasLoginIdentity) return false;
  if (credentialStatus && ['configured', 'not_required'].includes(credentialStatus) && !includePublic) return false;
  if (syncMethod === 'public_scraper' && credentialStatus === 'not_required' && !includePublic) return false;
  if (!hasLoginUrl || !hasLoginIdentity) return true;
  if (['needs_login', 'needs_rep_setup', 'needs_api_key', 'missing', 'failed', 'expired'].includes(credentialStatus)) return true;
  return Boolean(accountConnection && accountConnection.credential_status !== 'configured');
}

async function ensureLoginDiscoveryConnection(trx, vendor) {
  const existingConnections = await trx('vendor_connections')
    .where({ vendor_id: vendor.id })
    .whereIn('connection_type', HERMES_LOGIN_DISCOVERY_CONNECTION_TYPES)
    .orderByRaw(`
      CASE connection_type
        WHEN 'portal_connector' THEN 0
        WHEN 'workwave_marketplace' THEN 1
        WHEN 'approved_feed' THEN 2
        WHEN 'api' THEN 3
        ELSE 4
      END
    `);
  const activeConnection = existingConnections.find((connection) => connection.is_active !== false);
  if (activeConnection) return activeConnection;
  if (existingConnections.length) {
    const inactiveConnection = existingConnections[0];
    const config = parseJsonObject(inactiveConnection.config_json, {});
    const [connection] = await trx('vendor_connections')
      .where({ id: inactiveConnection.id })
      .update({
        approval_status: inactiveConnection.approval_status === 'approved' ? 'approved' : 'requested',
        credential_status: inactiveConnection.credential_status === 'configured' ? 'configured' : 'missing',
        supports_account_pricing: true,
        supports_inventory: true,
        supports_branch_availability: true,
        is_active: true,
        config_json: JSON.stringify({
          ...config,
          reactivatedFrom: config.reactivatedFrom || 'hermes_login_discovery',
        }),
        failure_reason: null,
        updated_at: new Date(),
      })
      .returning('*');
    return connection;
  }

  const [connection] = await trx('vendor_connections')
    .insert({
      vendor_id: vendor.id,
      connection_type: 'portal_connector',
      approval_status: 'requested',
      credential_status: 'missing',
      supports_account_pricing: true,
      supports_public_pricing: false,
      supports_inventory: true,
      supports_branch_availability: true,
      supports_bulk_pricing: false,
      config_json: JSON.stringify({
        seededFrom: 'hermes_login_discovery',
      }),
      is_active: true,
      created_at: new Date(),
      updated_at: new Date(),
    })
    .returning('*');
  return connection;
}

function parseDecimalOrNull(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseMappingRows(body = {}) {
  if (Array.isArray(body.rows)) return body.rows;
  if (typeof body.csv === 'string' && body.csv.trim()) {
    return parseCsvSync(body.csv, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  }
  return [];
}

function calculateMappingConfidenceCap(row, verified) {
  const hasIdentifier = Boolean(
    cleanString(row.vendor_sku)
    || cleanString(row.product_url)
    || cleanString(row.manufacturer_sku)
    || cleanString(row.upc)
    || cleanString(row.asin)
  );
  const hasPackage = Boolean(
    parseDecimalOrNull(row.package_size_value) != null
    && cleanString(row.package_size_unit)
    && cleanString(row.purchase_uom)
  );

  if (!hasIdentifier) return 0.50;
  if (!hasPackage) return 0.70;
  if (!verified) return 0.80;
  return 1.00;
}

// Validate + upsert a single distributor_product_map row. Shared by the CSV mapping
// import endpoint and the AI bulk auto-mapper so both write through one gated path.
// Returns { ok: true, id, action, confidence, status } or { ok: false, errors: [] }.
async function applyMappingRow(row, adminId) {
  const productId = cleanString(row.internal_product_id || row.product_id);
  const vendorId = cleanString(row.vendor_id);
  const vendorConnectionId = cleanString(row.vendor_connection_id);
  const verified = truthy(row.verified) || cleanString(row.mapping_status) === 'verified';
  const requestedStatus = cleanString(row.mapping_status) || (verified ? 'verified' : 'mapped_unverified');
  const mappingStatus = verified ? 'verified' : requestedStatus;
  const errors = [];

  if (!productId) errors.push('internal_product_id is required');
  if (!vendorId) errors.push('vendor_id is required');
  if (verified && !vendorConnectionId) errors.push('vendor_connection_id is required for verified mappings');

  const identifiers = [
    cleanString(row.vendor_sku),
    cleanString(row.product_url),
    cleanString(row.manufacturer_sku),
    cleanString(row.upc),
    cleanString(row.asin),
  ].filter(Boolean);
  if (!identifiers.length) errors.push('At least one identifier is required: vendor_sku, product_url, manufacturer_sku, upc, or asin');

  const packageSize = parseDecimalOrNull(row.package_size_value);
  const packageSizeUnit = cleanString(row.package_size_unit);
  const purchaseUom = cleanString(row.purchase_uom);
  if (verified) {
    if (packageSize == null) errors.push('package_size_value is required for verified mappings');
    if (!packageSizeUnit) errors.push('package_size_unit is required for verified mappings');
    if (!purchaseUom) errors.push('purchase_uom is required for verified mappings');
  }

  const requestedConfidence = parseDecimalOrNull(row.mapping_confidence);
  const confidenceCap = calculateMappingConfidenceCap(row, verified);
  const mappingConfidence = Math.min(
    requestedConfidence == null ? (verified ? 0.90 : 0.50) : requestedConfidence,
    confidenceCap,
  );

  if (mappingConfidence < 0 || mappingConfidence > 1) errors.push('mapping_confidence must be between 0 and 1');
  if (verified && mappingConfidence < 0.80) errors.push('verified mappings require confidence >= 0.80 after server-side caps');
  if (!['needs_mapping', 'mapped_unverified', 'verified', 'rejected', 'inactive'].includes(mappingStatus)) {
    errors.push(`Invalid mapping_status: ${mappingStatus}`);
  }

  if (errors.length) return { ok: false, errors };

  const [product, vendor, connection] = await Promise.all([
    db('products_catalog').where({ id: productId }).first(),
    db('vendors').where({ id: vendorId }).first(),
    vendorConnectionId ? db('vendor_connections').where({ id: vendorConnectionId, vendor_id: vendorId }).first() : null,
  ]);
  if (!product) errors.push('Product not found');
  if (!vendor) errors.push('Vendor not found');
  if (vendorConnectionId && !connection) errors.push('Vendor connection not found for vendor');
  if (verified && !connection) errors.push('Verified mapping requires a valid vendor connection');
  if (errors.length) return { ok: false, errors };

  const data = {
    product_id: productId,
    vendor_id: vendorId,
    vendor_connection_id: vendorConnectionId || null,
    distributor_sku: cleanString(row.vendor_sku),
    product_url: cleanString(row.product_url),
    source_url: cleanString(row.product_url),
    vendor_product_name: cleanString(row.vendor_product_name),
    manufacturer_sku: cleanString(row.manufacturer_sku),
    upc: cleanString(row.upc),
    asin: cleanString(row.asin),
    epa_registration_number: cleanString(row.epa_registration_number),
    package_size_value: packageSize,
    package_size_unit: packageSizeUnit,
    purchase_uom: purchaseUom,
    content_quantity: parseDecimalOrNull(row.content_quantity),
    content_uom: cleanString(row.content_uom),
    case_quantity: parseDecimalOrNull(row.case_quantity) ?? 1,
    pack_count: parseDecimalOrNull(row.pack_count) ?? 1,
    branch_id: cleanString(row.branch_id),
    branch_name: cleanString(row.branch_name),
    mapping_status: mappingStatus,
    mapping_confidence: mappingConfidence,
    verified_by: verified ? adminId : null,
    verified_at: verified ? new Date() : null,
    notes: cleanString(row.notes),
    active: mappingStatus !== 'inactive',
    updated_at: new Date(),
  };

  const existingQuery = db('distributor_product_map')
    .where({ product_id: productId, vendor_id: vendorId })
    .modify((query) => {
      if (data.distributor_sku) query.where({ distributor_sku: data.distributor_sku });
      else if (data.product_url) query.where(function byUrl() {
        this.where({ product_url: data.product_url }).orWhere({ source_url: data.product_url });
      });
      else if (data.manufacturer_sku) query.where({ manufacturer_sku: data.manufacturer_sku });
      else if (data.upc) query.where({ upc: data.upc });
      else if (data.asin) query.where({ asin: data.asin });
    });
  const existing = await existingQuery.first();

  if (existing) {
    await db('distributor_product_map').where({ id: existing.id }).update(data);
    return { ok: true, id: existing.id, action: 'updated', confidence: mappingConfidence, status: mappingStatus };
  }
  const [inserted] = await db('distributor_product_map').insert({
    ...data,
    created_at: new Date(),
  }).returning('id');
  return { ok: true, id: inserted?.id || inserted, action: 'created', confidence: mappingConfidence, status: mappingStatus };
}

function normalizeAvailabilityStatus(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['in_stock', 'limited', 'out_of_stock', 'backorder', 'unknown'].includes(normalized)) {
    return normalized;
  }
  return value ? 'unknown' : null;
}

// Technician projection for the product list: stock/agronomic/registry
// fields only. Vendor pricing rows, catalog costs, and cached best-price
// data are owner-only (2026-08-25 role lockdown) — hiding the Vendors &
// Pricing tabs means nothing here may leak the same data (codex P1).
// needsPricing, the vendor SKU, the auto-reorder vendor and the reorder
// quantity are vendor and pricing state too (technician visibility audit
// A17, 2026-11-04); this list matches admin-dispatch.js
// CATALOG_OWNER_ONLY_FIELDS. Read only: the owner's edit forms are untouched.
const OWNER_ONLY_PRODUCT_FIELDS = [
  'bestPrice', 'bestVendor', 'bestVendorPricingId', 'bestPriceAmountCached',
  'bestPriceVendorIdCached', 'bestPriceUpdatedAt', 'bestPriceStatus',
  'costPerUnit', 'costUnit', 'monthlyCost',
  'needsPricing', 'sku', 'autoReorderVendorId', 'reorderQuantity',
];
function stripOwnerPricing(mapped) {
  const safe = { ...mapped, vendorPricing: [], unitPrices: null };
  for (const field of OWNER_ONLY_PRODUCT_FIELDS) delete safe[field];
  return safe;
}

function mapProduct(product, vendorPricing = []) {
  const inventoryOnHand = numberOrNull(product.inventory_on_hand);
  const lowStockThreshold = numberOrNull(product.low_stock_threshold);
  const lowStock = inventoryOnHand != null
    && lowStockThreshold != null
    && inventoryOnHand <= lowStockThreshold;
  // Per-unit price breakdown ($/g · $/oz · $/lb, or $/fl-oz · $/qt · $/gal).
  const isLiquid = looksLiquidProduct(product);
  const enrichedPricing = vendorPricing.map((vp) => ({
    ...vp,
    unitPrices: unitPriceBreakdown(vp.price, vp.quantity, {
      isLiquid,
      referencePerOz: vp.normalizedUnitPrice,
    })?.units || null,
  }));
  const bestRow = enrichedPricing.find((vp) => vp.isBest) || enrichedPricing[0] || null;
  // Fall back to the catalog pack size only under the same authoritative-price
  // guard, so a rejected (stale-quantity) best row isn't re-derived unguarded.
  const unitPrices = bestRow?.unitPrices
    || unitPriceBreakdown(product.best_price, product.container_size, {
      isLiquid,
      referencePerOz: bestRow?.normalizedUnitPrice,
    })?.units
    || null;
  return {
    id: product.id,
    // displayName is what staff read; name is the identity that protocols and records match on.
    name: product.name, displayName: product.display_name,
    active: product.active !== false,
    category: product.category, categoryGroup: categoryGroup(product),
    subcategory: product.subcategory || null,
    activeIngredient: product.active_ingredient,
    moaGroup: product.moa_group,
    containerSize: product.container_size,
    formulation: product.formulation,
    sku: product.sku,
    bestPrice: product.best_price ? parseFloat(product.best_price) : null,
    bestVendor: product.best_vendor,
    needsPricing: product.needs_pricing,
    bestPriceStatus: product.best_price_status || null,
    costPerUnit: product.cost_per_unit != null ? parseFloat(product.cost_per_unit) : null,
    costUnit: product.cost_unit || null,
    unitSizeOz: product.unit_size_oz || null, unitWeightOz: numberOrNull(product.unit_weight_oz),
    unitType: product.unit_type || null, rateUnit: productRateUnit(product),
    monthlyCost: product.monthly_cost_estimate || null,
    inventoryOnHand,
    inventoryUnit: product.inventory_unit || null,
    lowStockThreshold,
    lowStock,
    autoReorderEnabled: product.auto_reorder_enabled === true,
    autoReorderVendorId: product.auto_reorder_vendor_id || null,
    reorderQuantity: numberOrNull(product.reorder_quantity),
    perCompletionUsage: numberOrNull(product.per_completion_usage),
    perCompletionServiceLines: Array.isArray(product.per_completion_service_lines) ? product.per_completion_service_lines : null,
    // The lines this product is applied on (the tech sheets list by it); null = not tagged.
    serviceLines: Array.isArray(product.service_lines) ? product.service_lines : null,
    vendorPricing: enrichedPricing,
    unitPrices,
    // Product Registry fields
    customerVisibility: product.customer_visibility || 'internal_only',
    contentStatus: product.content_status || 'draft',
    commonName: product.common_name || null,
    publicSummary: product.public_summary || null,
    portalSummary: product.portal_summary || null,
    customerSafetySummary: product.customer_safety_summary || null,
    petKidGuidanceText: product.pet_kid_guidance_text || null,
    targetPests: product.target_pests || null,
    applicationZones: product.application_zones || null,
    epaRegNumber: product.epa_reg_number || null,
    signalWord: product.signal_word || null,
    reentryText: product.reentry_text || null,
    rainfastMinutes: product.rainfast_minutes || null,
    labelUrl: product.label_url || null,
    sdsUrl: product.sds_url || null,
    productType: product.product_type || null,
    manufacturer: product.manufacturer || null,
    fertilizerAnalysis: product.fertilizer_analysis || null,
    labelSourceUrl: product.label_source_url || null,
    labelVerifiedAt: product.label_verified_at || null,
    labelVersion: product.label_version || null,
    approvedForPublicPage: product.approved_for_public_page === true,
    approvedForEstimatePacket: product.approved_for_estimate_packet === true,
    approvedForServiceReport: product.approved_for_service_report === true,
    customerPrecautionSummary: product.customer_precaution_summary || null,
    reentrySummary: product.reentry_summary || null,
    serviceReportSummary: product.service_report_summary || null,
    useConditions: product.use_conditions || null,
    heatRestrictions: product.heat_restrictions || null,
    irrigationNotes: product.irrigation_notes || null,
    postApplicationWatering: product.post_application_watering || null,
    mowHoldDays: product.mow_hold_days ?? null,
    bidList: product.bid_list === true, noRestock: product.no_restock === true,
    localRuleSensitivity: product.local_rule_sensitivity === true,
  };
}

const LAWN_PROTOCOL_PRODUCT_DEFINITIONS = [
  { key: 'prodiamine_65_wdg', label: 'Prodiamine 65 WDG', aliases: ['Prodiamine 65 WDG', 'Prodiamine'], type: 'pesticide', category: 'pre-emergent herbicide' },
  { key: 'celsius_wg', label: 'Celsius WG', aliases: ['Celsius WG', 'Celsius'], type: 'pesticide', category: 'post-emergent herbicide' },
  { key: 'sedgehammer_75', label: 'Sedgehammer 75%', aliases: ['Sedgehammer 75%', 'SedgeHammer 75%'], catalogNames: ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide'], type: 'pesticide', category: 'sedge herbicide' },
  { key: 'sedgehammer_plus', label: 'SedgeHammer Plus', aliases: ['Sedgehammer Plus', 'SedgeHammer Plus'], catalogNames: ['Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide'], type: 'pesticide', category: 'sedge herbicide' },
  { key: 'headway', label: 'Headway', aliases: ['Headway G', 'Headway'], type: 'pesticide', category: 'fungicide' },
  { key: 'lesco_24_0_11', label: 'LESCO 24-0-11', aliases: ['LESCO 24-0-11', '24-0-11'], type: 'fertilizer', category: 'fertilizer' },
  { key: 'lesco_24_2_11', label: 'LESCO 24-2-11', aliases: ['LESCO 24-2-11', '24-2-11'], type: 'fertilizer', category: 'fertilizer' },
  { key: 'chelated_iron', label: 'Chelated Iron Plus', aliases: ['Chelated Iron Plus', 'Chelated Iron'], type: 'fertilizer', category: 'iron and micronutrient support' },
  { key: 'high_mn_combo', label: 'High Mn Combo', aliases: ['High Mn Combo', 'High Mn'], type: 'fertilizer', category: 'micronutrient support' },
  { key: 'medallion_sc', label: 'Medallion SC', aliases: ['Medallion SC', 'Medallion'], type: 'pesticide', category: 'fungicide' },
  { key: 'acelepryn_xtra', label: 'Acelepryn Xtra', aliases: ['Acelepryn Xtra', 'Acelepryn'], type: 'pesticide', category: 'insecticide' },
  { key: 'speedzone_southern', label: 'SpeedZone Southern', aliases: ['SpeedZone Southern', 'SpeedZone'], type: 'pesticide', category: 'post-emergent herbicide' },
  { key: 'k_flow', label: 'K-Flow 0-0-25', aliases: ['K-Flow 0-0-25', 'K-Flow'], type: 'fertilizer', category: 'potassium support' },
  { key: 'primo_maxx', label: 'Primo Maxx', aliases: ['Primo Maxx', 'Primo'], type: 'pesticide', category: 'plant growth regulator' },
  { key: 'dismiss', label: 'Dismiss', aliases: ['Dismiss NXT', 'Dismiss'], type: 'pesticide', category: 'sedge herbicide' },
  { key: 'carbonpro_l', label: 'CarbonPro-L', aliases: ['CarbonPro-L', 'CarbonPro', 'LESCO CarbonPro'], type: 'biostimulant', category: 'soil amendment / biostimulant' },
  { key: 'hydretain', label: 'Hydretain', aliases: ['Hydretain'], type: 'wetting_agent', category: 'moisture manager' },
  // Owner 2026-11-18: LESCO Crosscheck Plus is the house bifenthrin. Both June lines name it, and the July "Bifen" and "bifenthrin"
  // mentions are the same product. It is looked up by its full catalog name only, so a missing row never stands in Bifen XTS or the
  // retired Talstar P and Bifen I/T rows (inactive; migration 20261119010400 moved their links to Crosscheck).
  { key: 'crosscheck', label: 'LESCO Crosscheck Plus', aliases: ['LESCO Crosscheck Plus', 'Bifen'], catalogNames: ['LESCO Crosscheck Plus'], type: 'pesticide', category: 'insecticide' },
  { key: 'arena_50_wdg', label: 'Arena 50 WDG', aliases: ['Arena 50 WDG', 'Arena'], type: 'pesticide', category: 'insecticide' },
  { key: 'atrazine_4l', label: 'Atrazine 4L', aliases: ['Atrazine 4L', 'Atrazine'], type: 'pesticide', category: 'herbicide' },
  { key: 'three_way', label: 'Three-Way', aliases: ['Three-Way', 'Three Way'], type: 'pesticide', category: 'herbicide' },
  { key: 'bio_kmag', label: 'LESCO 0-0-18 Bio KMAG', aliases: ['LESCO 0-0-18 Bio KMAG', 'Bio KMAG', 'KMAG'], type: 'fertilizer', category: 'potassium and magnesium support' },
  { key: 'lesco_elite_0_0_28', label: 'LESCO Elite 0-0-28', aliases: ['LESCO Elite 0-0-28', 'Elite 0-0-28', '0-0-28'], type: 'fertilizer', category: 'potassium support' },
  { key: 'armada_50_wdg', label: 'Armada 50 WDG', aliases: ['Armada 50 WDG', 'Armada'], type: 'pesticide', category: 'fungicide' },
  { key: 'dylox_420_sl', label: 'Dylox 420 SL', aliases: ['Dylox 420 SL', 'Dylox'], type: 'pesticide', category: 'insecticide' },
  { key: 'topchoice', label: 'Topchoice Granular Insecticide', aliases: ['Topchoice Granular Insecticide', 'Topchoice'], type: 'pesticide', category: 'fire ant insecticide' },
  { key: 'drive_xlr8', label: 'Drive XLR8', aliases: ['Drive XLR8'], type: 'pesticide', category: 'post-emergent herbicide' },
  { key: 'torque_sc', label: 'Torque SC', aliases: ['Torque SC', 'Torque'], type: 'pesticide', category: 'fungicide' },
  { key: 'dispatch', label: 'Dispatch wetting agent', aliases: ['Dispatch wetting agent', 'Dispatch'], type: 'wetting_agent', category: 'wetting agent' },
  { key: 'anuew_ez', label: 'Anuew EZ', aliases: ['Anuew EZ', 'Anuew'], type: 'pesticide', category: 'plant growth regulator' },
  { key: 'green_flo_ca', label: 'Green Flo 6-0-0 Ca', aliases: ['Green Flo 6-0-0', 'Green Flo'], type: 'fertilizer', category: 'calcium support' },
  { key: 'green_flo_phyte', label: 'Green Flo Phyte Plus 0-0-26', aliases: ['Green Flo Phyte Plus', 'Phyte Plus'], type: 'fertilizer', category: 'phosphite and potassium support' },
  { key: 'moisture_manager', label: 'Moisture Manager', aliases: ['Moisture Manager'], type: 'wetting_agent', category: 'wetting agent' },
];

// The same readiness list for the v13 lawn program (GATE_LAWN_V13): every product
// the recipe names, by its exact catalog name. The legacy aliases cannot be reused:
// 'Dylox', 'Dismiss', 'Dispatch' and 'LESCO 24-0-11' would match v13's other
// products by substring and read the wrong catalog row.
const V13_LAWN_PROTOCOL_PRODUCT_DEFINITIONS = [
  ['v13_nutra_tech', 'LESCO Nutra-TECH T&O Micronutrient Package', 'fertilizer', 'micronutrient support'],
  ['v13_stonewall_4fl', 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', 'pesticide', 'pre-emergent herbicide'],
  ['v13_dimension_2ew', 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'pesticide', 'pre-emergent herbicide'],
  ['v13_dimension_18_0_10', 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer', 'pesticide', 'pre-emergent herbicide with fertilizer'],
  ['v13_stonewall_0_37_18_0_10', 'LESCO Stonewall 0.37% 18-0-10', 'pesticide', 'pre-emergent herbicide with fertilizer'],
  ['v13_lesco_24_0_11', 'LESCO 24-0-11 with PolyPlus OPTI', 'fertilizer', 'fertilizer'],
  ['v13_lesco_10_0_22', 'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer', 'fertilizer', 'fertilizer'],
  ['v13_lesco_44_0_0', 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', 'fertilizer', 'fertilizer'],
  ['v13_lesco_0_0_24', 'LESCO Black Out 0-0-24 AM Spar-TECH', 'fertilizer', 'fertilizer'],
  ['v13_nutra_tech_k_acetate', 'LESCO Nutra-TECH 0-0-20 K-Acetate Turfgrass Liquid Fertilizer', 'fertilizer', 'potassium support'],
  ['v13_tetrino', 'Tetrino Insecticide', 'pesticide', 'insecticide'],
  ['v13_arena', 'Arena 50 WDG', 'pesticide', 'insecticide'],
  ['v13_crosscheck', 'LESCO Crosscheck Plus', 'pesticide', 'insecticide'], // owner 2026-11-18: replaced Atticus Talak 7.9 F
  ['v13_advion_insect_granule', 'Advion Insect Granule', 'pesticide', 'insecticide'],
  ['v13_suprado', 'Suprado Insecticide', 'pesticide', 'insecticide'],
  ['v13_acelepryn', 'Acelepryn Insecticide', 'pesticide', 'insecticide'],
  ['v13_dylox_6_2_g', 'Dylox 6.2 G Granular Insecticide', 'pesticide', 'insecticide'],
  ['v13_artavia', 'Artavia 2 SC (Azoxy)', 'pesticide', 'fungicide'],
  ['v13_velista', 'Velista', 'pesticide', 'fungicide'],
  ['v13_headway', 'Headway Fungicide', 'pesticide', 'fungicide'],
  ['v13_fire_ant_granule', 'Topchoice Granular Insecticide', 'pesticide', 'insecticide granule'],
  ['v13_gravex', 'Gravex 20 EW', 'pesticide', 'fungicide'],
  ['v13_celsius', 'Celsius WG', 'pesticide', 'post-emergent herbicide'],
  ['v13_certainty', 'Certainty Turf Herbicide', 'pesticide', 'post-emergent herbicide'],
  ['v13_blindside', 'Blindside Herbicide', 'pesticide', 'post-emergent herbicide'],
  ['v13_dismiss', 'Dismiss 64 oz', 'pesticide', 'sedge herbicide'],
  ['v13_nis', 'LESCO 90/10 Nonionic Surfactant', 'adjuvant', 'surfactant'],
  ['v13_dispatch', 'Dispatch Sprayable Wetting Agent', 'wetting_agent', 'wetting agent'],
].map(([key, label, type, category]) => ({ key, label, aliases: [label], type, category }));

// Gate off: the legacy list, untouched. On: the v13 list, so readiness covers
// the program the portal actually runs.
function lawnProtocolProductDefinitions() {
  return featureGates.lawnV13Live?.() === true ? V13_LAWN_PROTOCOL_PRODUCT_DEFINITIONS : LAWN_PROTOCOL_PRODUCT_DEFINITIONS;
}

function normalizeProtocolText(value) {
  return String(value || '').toLowerCase();
}

function protocolProductReferences(definition) {
  const refs = [];
  for (const [trackKey, track] of Object.entries(lawnProtocols() || {})) {
    for (const visit of track.visits || []) {
      // A cadence variant's step (v13 April on the 9x plan) is part of the visit: its
      // products are referenced by that month too.
      const variantSteps = Object.values(visit.cadenceVariants || {}).flatMap((variant) => [variant.primary, variant.secondary]);
      // A conditional swap of the visit's bag (v13 December, GATE_LAWN_DEC_LARGE_PATCH_K) is part of the visit too; lawnProtocols() hands the
      // block out only while its gate is live, so with the gate off nothing changes.
      const swapLines = Object.values(visit.swaps || {}).map((swap) => swap.primary);
      const text = normalizeProtocolText([visit.primary, visit.secondary, visit.notes, ...variantSteps, ...swapLines].filter(Boolean).join('\n'));
      if (definition.aliases.some((alias) => text.includes(normalizeProtocolText(alias)))) {
        refs.push({
          turf: trackKey,
          month: visit.month,
          visit: visit.visit,
        });
      }
    }
  }
  return refs;
}

function rowPriority(row) {
  const statusRank = {
    missing_product: 0,
    needs_facts: 1,
    ready_to_approve: 2,
    approved: 3,
  };
  return statusRank[row.readiness?.status] ?? 9;
}

function suggestedLawnFactCopy(definition, product) {
  const name = product?.name || definition.label;
  const category = definition.category || product?.category || 'lawn care product';
  const pesticideCopy = definition.type === 'pesticide'
    ? 'When this pesticide product is used, the technician follows the product label and service report instructions. People and pets should remain off treated areas until the application has dried, unless the label or technician instructions require a longer interval.'
    : 'When this product is used, follow the service report instructions for watering, access, or other customer action items.';
  return {
    productType: product?.product_type || definition.type,
    publicSummary: `${name} may be used as part of the ${category} portion of the lawn program when turf type, season, weather, site conditions, label directions, and local rules allow.`,
    customerPrecautionSummary: pesticideCopy,
    reentrySummary: definition.type === 'pesticide'
      ? 'Follow the product label and technician service report before re-entering treated areas.'
      : 'Follow the technician service report for any product-specific instructions.',
  };
}

function inferProductType(product = {}) {
  if (product.product_type) return product.product_type;
  const category = String(product.category || '').toLowerCase();
  if (/(herbicide|insecticide|fungicide|pgr|growth)/.test(category)) return 'pesticide';
  if (category.includes('fertilizer')) return 'fertilizer';
  if (category.includes('wetting')) return 'wetting_agent';
  return 'other';
}

function lawnFactReadiness(product) {
  if (!product) return {
    status: 'missing_product',
    missing: ['Product not found in catalog'],
    warnings: [],
    eligible: false,
  };
  const missing = [];
  const warnings = [];
  const productType = inferProductType(product);
  const visibility = product.customer_visibility || 'internal_only';
  const contentStatus = product.content_status || 'draft';
  if (!['public', 'portal_only'].includes(visibility)) missing.push('Customer visibility must be public or portal-only');
  if (!['approved_for_public', 'approved_for_portal', 'approved'].includes(contentStatus)) missing.push('Content status must be approved');
  if (!product.label_verified_at) missing.push('Label verification date is required');
  if (!(product.public_summary || product.portal_summary)) missing.push('Public or portal summary is required');
  if (!(product.customer_safety_summary || product.customer_precaution_summary || product.pet_kid_guidance_text)) {
    missing.push('Customer safety or precaution copy is required');
  }
  if (productType === 'pesticide' && !validEpaRegNumber(product.epa_reg_number)) {
    missing.push('EPA registration number is required for pesticide products');
  }
  if (!product.product_type) warnings.push(`Product type inferred as ${productType}`);
  return {
    status: missing.length ? 'needs_facts' : product.approved_for_estimate_packet ? 'approved' : 'ready_to_approve',
    missing,
    warnings,
    eligible: missing.length === 0,
    productType,
  };
}

function serviceLineForType(serviceType) {
  const value = String(serviceType || '').toLowerCase();
  if (/termite|bora[- ]care|termidor|foam drill/.test(value)) return 'termite';
  if (value.includes('mosquito')) return 'mosquito';
  if (value.includes('rodent') || value.includes('rat') || value.includes('mouse') || value.includes('mice')) return 'rodent';
  if (value.includes('lawn')) return 'lawn';
  if (value.includes('tree') || value.includes('shrub') || value.includes('palm')) return 'tree_shrub';
  return 'pest';
}

function protocolTemplateCounts() {
  return {
    // The pest program's two copies of the rodent and mosquito cards (old visits 5 and 6) are gone: every pest visit is a pest card.
    pest: (protocols.pest?.visits || []).length,
    termite: (protocols.termite?.visits || []).length,
    lawn: Object.keys(lawnProtocols() || {}).length,
    // Dedicated programs now exist for these — counting keyword hits inside
    // the PEST visit text predates them and returned stale zeros.
    mosquito: (protocols.mosquito?.visits || []).length,
    rodent: (protocols.rodent?.visits || []).length,
    tree_shrub: (protocols.tree_shrub?.visits || []).length,
  };
}

// Review placeholders: inactive rows with no price yet (e.g. a Hermes report
// pending or rejected in the review queue). The list never shows them, so a
// search never matches on them either.
function hidePlaceholderPrices() {
  this.where('vendor_pricing.is_active', false)
    .whereNull('vendor_pricing.price')
    .whereNull('vendor_pricing.price_amount');
}

// One search word matches any of these. SKU and vendor are the owner's
// (stripOwnerPricing hides both), so they never decide what a technician finds.
const PRODUCT_SEARCH_COLUMNS = ['name', 'display_name', 'active_ingredient', 'category', 'subcategory', 'formulation', 'moa_group', 'epa_reg_number'];
function productMatchesWord(word, isAdminRequest) {
  const like = `%${word}%`;
  return function matchesWord() {
    for (const column of PRODUCT_SEARCH_COLUMNS) this.orWhereILike(column, like);
    // The name of a duplicate merged into this product still finds it.
    this.orWhereExists(function mergedName() {
      this.select(db.raw('1')).from('products_catalog as merged')
        .whereRaw('merged.merged_into_id = products_catalog.id')
        .where((row) => row.whereILike('merged.name', like).orWhereILike('merged.display_name', like));
    });
    if (!isAdminRequest) return;
    this.orWhereILike('sku', like).orWhereExists(function soldByVendor() {
      this.select(db.raw('1')).from('vendor_pricing')
        .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
        .whereRaw('vendor_pricing.product_id = products_catalog.id')
        .whereNot(hidePlaceholderPrices)
        .where((row) => row.whereILike('vendors.name', like).orWhereILike('vendor_pricing.vendor_sku', like));
    });
  };
}

// The stock tabs and Missing Documents: each list (GET /) and its count (GET /stats) read one rule.
const STOCK_RULES = new Map([
  ['in', 'inventory_on_hand > 0'],
  ['low', 'inventory_on_hand IS NOT NULL AND low_stock_threshold IS NOT NULL AND inventory_on_hand <= low_stock_threshold'],
  ['missing_documents', MISSING_DOCUMENTS_SQL],
]);

function buildInventoryListQuery(params, isAdminRequest) {
  const { search, category, stock, sort = 'name' } = params;
  // A technician's list carries no price or pricing flag, so a sort or a
  // filter on one would give the hidden value back as an order or a subset.
  const needsPricing = isAdminRequest ? params.needsPricing : undefined;
  let query = db('products_catalog');
  // A linked product lists first, then products matched by name: a link opens
  // past page one, and a picker that shows a few rows keeps the one typed.
  if (UUID_RE.test(String(params.productId || ''))) query = query.orderByRaw('(id = ?) DESC', [params.productId]);
  if (search) query = query.orderByRaw('CASE WHEN name ILIKE ? THEN 0 ELSE 1 END', [`%${String(search).trim()}%`]);
  query = query.orderBy(isAdminRequest && sort === 'price' ? 'best_price' : 'name').orderBy('id');
  if (!isAdminRequest) query = query.where('tech_selectable', true);
  for (const word of String(search || '').split(/\s+/).filter(Boolean)) {
    query = query.where(productMatchesWord(word, isAdminRequest));
  }
  if (category) query = query.where('category', category);
  if (needsPricing === 'true') query = query.where('needs_pricing', true);
  // "Priced" is the card's rule (GET /stats): a reviewed price. A product
  // flagged for a price review lists under Needs Price, even while an older
  // best_price remains (metrics audit 2026-11-01).
  if (needsPricing === 'false') query = query.where('needs_pricing', false);
  if (STOCK_RULES.has(stock)) query = query.whereRaw(STOCK_RULES.get(stock));
  // A duplicate merged into another product is that product now, so it is not listed on its own.
  return query.whereNull('merged_into_id');
}

// =========================================================================
// GET / — Dashboard: all products with pricing
// =========================================================================
router.get('/', async (req, res, next) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const isAdminRequest = req.techRole === 'admin';
    const query = buildInventoryListQuery(req.query, isAdminRequest);

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const countQuery = query.clone().clearOrder().clearSelect().count('* as count');
    const products = await query.limit(parseInt(limit)).offset(offset);
    const [{ count: totalCount }] = await countQuery;

    // Vendor pricing for these products
    const productIds = products.map(p => p.id);
    const pricing = productIds.length ? await db('vendor_pricing')
      .whereIn('product_id', productIds)
      // Placeholders would surface here as a bogus $0 vendor price (this
      // consumer coerces p.price || 0).
      .whereNot(hidePlaceholderPrices)
      .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
      .select('vendor_pricing.*', 'vendors.name as vendor_name')
      .orderBy('vendor_pricing.price') : [];

    const pricingMap = {};
    pricing.forEach(p => {
      if (!pricingMap[p.product_id]) pricingMap[p.product_id] = [];
    pricingMap[p.product_id].push({
      id: p.id, vendorId: p.vendor_id, vendorName: p.vendor_name,
      price: parseFloat(p.price || 0), quantity: p.quantity,
      url: p.vendor_product_url, isBest: p.is_best_price,
      lastChecked: p.last_checked_at, shippingCost: p.shipping_cost,
      taxRate: p.tax_rate, landedCost: p.landed_cost,
      pricePerOz: p.price_per_oz, vendorSku: p.vendor_sku,
      sourceType: p.source_type || 'manual',
      confidenceScore: p.confidence_score != null ? parseFloat(p.confidence_score) : null,
      availability: p.availability || null,
      branchLocation: p.branch_location || null,
      expiresAt: p.expires_at || null,
      normalizedUnitPrice: p.normalized_unit_price != null ? parseFloat(p.normalized_unit_price) : null,
      normalizedUnit: p.normalized_unit || p.unit_normalized || p.unit || null,
    });
  });

    res.json({
      products: products.map((p) => {
        // Only the Products tab shows pictures; every picker reads this list too.
        const photo = req.query.photos === '1' ? { photoUrl: productThumb(p.name) } : {};
        const mapped = { ...mapProduct(p, pricingMap[p.id] || []), missingDocuments: missingDocuments(p), ...photo };
        return isAdminRequest ? mapped : stripOwnerPricing(mapped);
      }),
      total: parseInt(totalCount),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /lawn-outline-facts — protocol product fact readiness for estimate packets
// =========================================================================
router.get('/lawn-outline-facts', async (req, res, next) => {
  try {
    const rows = [];
    for (const definition of lawnProtocolProductDefinitions()) {
      const references = protocolProductReferences(definition);
      if (!references.length) continue;
      let product = null;
      for (const alias of definition.catalogNames || definition.aliases) {
        product = await db('products_catalog')
          .whereILike('name', `%${alias}%`)
          .select(
            'id',
            'name',
            'category',
            'product_type',
            'manufacturer',
            'active_ingredient',
            'epa_reg_number',
            'customer_visibility',
            'content_status',
            'public_summary',
            'portal_summary',
            'customer_safety_summary',
            'customer_precaution_summary',
            'pet_kid_guidance_text',
            'reentry_text',
            'reentry_summary',
            'label_url',
            'label_source_url',
            'label_verified_at',
            'label_version',
            'post_application_watering',
            'mow_hold_days',
            'approved_for_public_page',
            'approved_for_estimate_packet',
            'approved_for_service_report',
            'review_due_at',
            'updated_at',
          )
          .first();
        if (product) break;
      }
      const readiness = lawnFactReadiness(product);
      rows.push({
        key: definition.key,
        needle: definition.label,
        expectedType: definition.type,
        expectedCategory: definition.category,
        aliases: definition.aliases,
        references,
        referenceCount: references.length,
        turfTracks: [...new Set(references.map((ref) => ref.turf))],
        months: [...new Set(references.map((ref) => ref.month))],
        product: product ? mapProduct(product) : null,
        readiness,
        suggestedCopy: suggestedLawnFactCopy(definition, product),
      });
    }
    rows.sort((a, b) => rowPriority(a) - rowPriority(b) || b.referenceCount - a.referenceCount || a.needle.localeCompare(b.needle));
    const missingFields = {};
    for (const row of rows) {
      for (const item of row.readiness.missing || []) {
        missingFields[item] = (missingFields[item] || 0) + 1;
      }
    }
    const summary = rows.reduce((acc, row) => {
      acc.total += 1;
      acc[row.readiness.status] = (acc[row.readiness.status] || 0) + 1;
      return acc;
    }, { total: 0, approved: 0, ready_to_approve: 0, needs_facts: 0, missing_product: 0 });
    summary.missingFields = missingFields;
    res.json({ facts: rows, summary });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// PATCH /lawn-outline-facts/:id — update public fact fields and optionally approve
// =========================================================================
router.patch('/lawn-outline-facts/:id', async (req, res, next) => {
  try {
    const allowed = {
      productType: 'product_type',
      manufacturer: 'manufacturer',
      activeIngredient: 'active_ingredient',
      epaRegNumber: 'epa_reg_number',
      customerVisibility: 'customer_visibility',
      contentStatus: 'content_status',
      publicSummary: 'public_summary',
      portalSummary: 'portal_summary',
      customerSafetySummary: 'customer_safety_summary',
      customerPrecautionSummary: 'customer_precaution_summary',
      petKidGuidanceText: 'pet_kid_guidance_text',
      reentryText: 'reentry_text',
      reentrySummary: 'reentry_summary',
      labelUrl: 'label_url',
      labelSourceUrl: 'label_source_url',
      labelVerifiedAt: 'label_verified_at',
      labelVersion: 'label_version',
      serviceReportSummary: 'service_report_summary',
      heatRestrictions: 'heat_restrictions',
      irrigationNotes: 'irrigation_notes',
      localRuleSensitivity: 'local_rule_sensitivity',
    };
    const update = { updated_at: new Date() };
    for (const [camel, snake] of Object.entries(allowed)) {
      if (req.body[camel] !== undefined) update[snake] = req.body[camel] === '' ? null : req.body[camel];
    }
    const wateringPatch = postApplicationWateringPatch(
      req.body,
      req.technician?.name || req.technicianId || null,
    );
    if (wateringPatch.error) return res.status(400).json({ error: wateringPatch.error });
    if (!wateringPatch.skip) update.post_application_watering = wateringPatch.value;
    const mowHoldPatch = mowHoldDaysPatch(req.body);
    if (mowHoldPatch.error) return res.status(400).json({ error: mowHoldPatch.error });
    if (!mowHoldPatch.skip) update.mow_hold_days = mowHoldPatch.value;

    // Read, decide, update and audit on ONE locked row (the PUT's pattern), so
    // overlapping edits produce a correct old -> A -> B audit trail and the
    // readiness decision is taken on the row this write actually replaces.
    const outcome = await db.transaction(async (trx) => {
      const product = await trx('products_catalog').where({ id: req.params.id }).forUpdate().first();
      if (!product) return { status: 404, body: { error: 'Product not found' } };
      const rowUpdate = { ...update };
      if (!rowUpdate.product_type) rowUpdate.product_type = inferProductType({ ...product, ...rowUpdate });

      const readiness = lawnFactReadiness({ ...product, ...rowUpdate });
      if (req.body.approve === true) {
        if (!readiness.eligible) {
          return {
            status: 422,
            body: { error: 'Product fact is not ready for estimate-packet approval', readiness },
          };
        }
        rowUpdate.approved_for_estimate_packet = true;
        rowUpdate.approved_for_public_page = true;
        rowUpdate.approved_for_service_report = true;
        rowUpdate.approved_by = req.technicianId || null;
        rowUpdate.approved_at = new Date();
      }
      const [updated] = await trx('products_catalog')
        .where({ id: product.id })
        .update(rowUpdate)
        .returning('*');
      await auditWateringRuleChange(req, product, wateringPatch, trx);
      await auditMowHoldDaysChange(req, product, mowHoldPatch, trx);
      return { status: 200, body: { product: mapProduct(updated), readiness: lawnFactReadiness(updated) } };
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /vendors — all vendors with scrape status
// =========================================================================
router.get('/vendors', async (req, res, next) => {
  try {
    const vendors = await db('vendors')
      .select('vendors.*',
        db.raw('(SELECT COUNT(*) FROM vendor_pricing WHERE vendor_pricing.vendor_id = vendors.id) as product_count'),
        db.raw('(SELECT COUNT(*) FROM vendor_pricing WHERE vendor_pricing.vendor_id = vendors.id AND is_best_price = true) as best_price_count'),
      )
      .orderBy('name');

    res.json({
      canRevealPassword: ibFullAccess(req),
      vendors: vendors.map(v => ({
        id: v.id, name: v.name, type: v.type, website: v.website,
        notes: v.notes, active: v.active,
        scrapingEnabled: v.price_scraping_enabled, scrapingPriority: v.scraping_priority,
        scrapeSchedule: v.scrape_schedule, lastScrapeAt: v.last_scrape_at,
        lastScrapeStatus: v.last_scrape_status, scrapeProductCount: v.scrape_product_count,
        syncMethod: v.sync_method || null, credentialStatus: v.credential_status || null,
        syncMethodNotes: v.sync_method_notes || null, syncFrequencyMinutes: v.sync_frequency_minutes || null,
        manualRefreshEnabled: v.manual_refresh_enabled !== false,
        loginUsername: v.login_username, loginEmail: v.login_email,
        loginUrl: v.login_url, accountNumber: v.account_number,
        hasCredentials: !!(v.login_username || v.login_email),
        hasPassword: !!v.login_password_encrypted,
        productCount: parseInt(v.product_count || 0),
        bestPriceCount: parseInt(v.best_price_count || 0),
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// PUT /vendors/:id — update vendor info + credentials
// =========================================================================
router.put('/vendors/:id', async (req, res, next) => {
  try {
    const allowed = ['login_username', 'login_email', 'login_password_encrypted', 'account_number',
      'login_url', 'notes', 'website', 'scrape_schedule', 'price_scraping_enabled', 'scraping_priority', 'active'];
    const upd = { updated_at: new Date() };
    const body = req.body;

    // Map camelCase to snake_case. loginPassword is handled SEPARATELY below (encrypted) —
    // it must never be written to the DB in plaintext, so it's intentionally absent here.
    const keyMap = { loginUsername: 'login_username', loginEmail: 'login_email',
      accountNumber: 'account_number', loginUrl: 'login_url', scrapingEnabled: 'price_scraping_enabled',
      scrapingPriority: 'scraping_priority', scrapeSchedule: 'scrape_schedule',
      syncMethod: 'sync_method', credentialStatus: 'credential_status',
      syncMethodNotes: 'sync_method_notes', syncFrequencyMinutes: 'sync_frequency_minutes',
      manualRefreshEnabled: 'manual_refresh_enabled' };

    for (const [camel, snake] of Object.entries(keyMap)) {
      if (body[camel] !== undefined) upd[snake] = body[camel];
    }
    for (const key of ['notes', 'website', 'active']) {
      if (body[key] !== undefined) upd[key] = body[key];
    }

    // Encrypt the password at rest (PGP-armored), or clear it — never store plaintext. A
    // BLANK loginPassword means "unchanged" (the form always submits it), so clearing the
    // saved credential requires the explicit clearLoginPassword flag.
    const pwAction = passwordWriteAction(body.loginPassword, !!vendorCredentialKey(), body.clearLoginPassword === true);
    if (pwAction === 'clear') upd.login_password_encrypted = null;
    else if (pwAction === 'encrypt') upd.login_password_encrypted = encryptedPasswordRaw(db, body.loginPassword);
    else if (pwAction === 'reject') {
      return res.status(500).json({
        error: 'credential_key_missing',
        message: 'Cannot store a vendor password: set VENDOR_CREDENTIAL_KEY (or DATA_HYGIENE_VAULT_KEY) so it can be encrypted at rest.',
      });
    }

    await db('vendors').where({ id: req.params.id }).update(upd);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /vendors/:id/reveal-password — one saved password, for the owner login only
// (owner 2026-12-26). POST, so it is never cached, prefetched or kept in a URL.
// =========================================================================
const vendorPasswordLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => String(req.technicianId),
  message: { error: 'Too many password views. Try again in 15 minutes.' },
});
router.post('/vendors/:id/reveal-password', requireAdmin, requireFullAccess, noStore, vendorPasswordLimiter, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid vendor id.' });
  try {
    const login = await getVendorLoginCredentials(db, id);
    if (!login?.hasPassword) return res.status(404).json({ error: 'No password saved for this vendor.' });
    if (!login.password) return res.status(422).json({ error: 'The saved password cannot be read. Type it again in Edit login.' });
    await auditVendorPasswordView(req, id);
    return res.json({ password: login.password });
  } catch (err) {
    // A database error's text can hold the query and its values, so only its code is logged.
    logger.error(`[vendor-password] view failed for vendor ${id}: ${err.code || err.name}`);
    return res.status(500).json({ error: 'The password could not be opened.' });
  }
});

// =========================================================================
// Price Sync control layer — no connector execution in these endpoints
// =========================================================================
router.get('/price-sync/vendors', async (req, res, next) => {
  try {
    const vendors = await db('vendors as v')
      .leftJoin('vendor_connections as vc', 'vc.vendor_id', 'v.id')
      .select(
        'v.id',
        'v.name',
        'v.type',
        'v.active',
        'v.website',
        'v.login_url',
        'v.login_username',
        'v.login_email',
        'v.account_number',
        'v.credential_status as vendor_credential_status',
        'v.sync_method',
        'v.sync_method_notes',
        'vc.id as connection_id',
        'vc.connection_type',
        'vc.display_name',
        'vc.approval_status',
        'vc.credential_status',
        'vc.config_json',
        'vc.is_active',
        'vc.supports_account_pricing',
        'vc.supports_public_pricing',
        'vc.supports_inventory',
        'vc.supports_branch_availability',
        'vc.supports_bulk_pricing',
        'vc.last_success_at',
        'vc.last_failure_at',
        'vc.failure_reason',
        db.raw(`(
          SELECT COUNT(*)
          FROM distributor_product_map dpm
          WHERE dpm.vendor_id = v.id
            AND dpm.active = true
        ) as mapped_products`),
        db.raw(`(
          SELECT COUNT(*)
          FROM distributor_product_map dpm
          WHERE dpm.vendor_id = v.id
            AND dpm.active = true
            AND dpm.mapping_status = 'verified'
        ) as verified_mappings`),
        db.raw(`(
          SELECT COUNT(*)
          FROM vendor_pricing vp
          WHERE vp.vendor_id = v.id
            AND vp.is_active = true
            AND vp.approval_status IN ('approved', 'auto_approved')
        ) as current_prices`),
        db.raw(`(
          SELECT COUNT(*)
          FROM products_catalog pc
          WHERE pc.best_price_vendor_id_cached = v.id
        ) as best_prices`),
        db.raw(`(
          SELECT COUNT(*)
          FROM price_approval_events pae
          WHERE pae.vendor_id = v.id
            AND pae.approval_status = 'pending'
        ) as pending_approvals`),
      )
      .orderBy('v.name')
      .orderBy('vc.connection_type');

    const grouped = new Map();
    for (const row of vendors) {
      if (!grouped.has(row.id)) {
        grouped.set(row.id, {
          id: row.id,
          name: row.name,
          type: row.type,
          active: row.active,
          website: row.website,
          loginUrl: row.login_url,
          hasCredentials: Boolean(row.login_username || row.login_email || row.account_number),
          credentialStatus: row.vendor_credential_status || null,
          syncMethod: row.sync_method || null,
          syncMethodNotes: row.sync_method_notes || null,
          mappedProducts: Number(row.mapped_products || 0),
          verifiedMappings: Number(row.verified_mappings || 0),
          currentPrices: Number(row.current_prices || 0),
          bestPrices: Number(row.best_prices || 0),
          pendingApprovals: Number(row.pending_approvals || 0),
          nextAction: 'Needs mapping',
          loginDiscoveryNeeded: false,
          loginDiscoveryStatus: null,
          loginDiscoveryResult: null,
          connections: [],
        });
      }
      const vendor = grouped.get(row.id);
      if (row.connection_id) {
        const config = parseJsonObject(row.config_json, {});
        const loginDiscovery = config.loginDiscovery || null;
        const connection = {
          id: row.connection_id,
          type: row.connection_type,
          displayName: row.display_name || row.connection_type,
          approvalStatus: row.approval_status,
          credentialStatus: row.credential_status,
          isActive: row.is_active !== false,
          loginDiscovery,
          supportsAccountPricing: row.supports_account_pricing,
          supportsPublicPricing: row.supports_public_pricing,
          supportsInventory: row.supports_inventory,
          supportsBranchAvailability: row.supports_branch_availability,
          supportsBulkPricing: row.supports_bulk_pricing,
          lastSuccessAt: row.last_success_at,
          lastFailureAt: row.last_failure_at,
          failureReason: row.failure_reason,
        };
        vendor.connections.push(connection);
        if (connection.isActive && loginDiscovery?.status) {
          vendor.loginDiscoveryStatus = loginDiscovery.status;
          vendor.loginDiscoveryResult = loginDiscovery.outcome || loginDiscovery.result || null;
        }
      }
      // Missing feed/API/portal credentials is only the *primary* next action when the
      // vendor has nothing better to show. A vendor that is already producing prices
      // through another connection (e.g. SiteOne via manual_seed) must not be relabeled
      // "Needs credentials/feed approval" just because a secondary connector lacks creds.
      const hasMissingFeedCreds = vendor.connections.some(
        (c) => c.credentialStatus === 'missing'
          && ['api', 'approved_feed', 'portal_connector', 'workwave_marketplace'].includes(c.type),
      );
      if (vendor.verifiedMappings > 0 && vendor.currentPrices > 0) vendor.nextAction = 'Ready for manual seed review';
      else if (vendor.mappedProducts > 0 && vendor.verifiedMappings === 0) vendor.nextAction = 'Verify mappings';
      else if (hasMissingFeedCreds) vendor.nextAction = 'Needs credentials/feed approval';
    }

    for (const vendor of grouped.values()) {
      const loginDiscoveryConnections = vendor.connections.map((connection) => ({
        is_active: connection.isActive,
        connection_type: connection.type,
        credential_status: connection.credentialStatus,
        loginDiscovery: connection.loginDiscovery,
      }));
      vendor.loginDiscoveryNeeded = vendorNeedsLoginDiscovery({
        id: vendor.id,
        type: vendor.type,
        active: vendor.active,
        login_url: vendor.loginUrl,
        login_username: vendor.hasCredentials ? 'configured' : null,
        credential_status: vendor.credentialStatus,
        sync_method: vendor.syncMethod,
      }, loginDiscoveryConnections);
    }

    res.json({ vendors: Array.from(grouped.values()) });
  } catch (err) { next(err); }
});

router.post('/price-sync/hermes-login-discovery', async (req, res, next) => {
  try {
    if (!(await db.schema.hasTable('vendor_connections'))) {
      return res.status(404).json({ error: 'Vendor connection table is not available. Run database migrations first.' });
    }

    const limit = parseBoundedInt(req.body?.limit, 50, 1, 200);
    const includePublic = req.body?.includePublic === true;
    const retryTerminal = req.body?.retryTerminal === true;
    const requestedBy = req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || 'admin';

    const vendors = await db('vendors')
      .where(function activeVendors() {
        this.where('active', true).orWhereNull('active');
      })
      .where(function notCompetitorReference() {
        this.whereNull('type').orWhereNot('type', 'competitor_reference');
      })
      .orderByRaw(`
        CASE
          WHEN credential_status IN ('needs_login', 'needs_rep_setup', 'needs_api_key', 'missing', 'failed', 'expired') THEN 0
          WHEN login_url IS NULL THEN 1
          ELSE 2
        END
      `)
      .orderBy('name');

    const vendorIds = vendors.map((vendor) => vendor.id);
    const connectionRows = vendorIds.length
      ? await db('vendor_connections').whereIn('vendor_id', vendorIds)
      : [];
    const connectionsByVendor = new Map();
    for (const connection of connectionRows) {
      const key = String(connection.vendor_id);
      if (!connectionsByVendor.has(key)) connectionsByVendor.set(key, []);
      connectionsByVendor.get(key).push(connection);
    }

    let queued = 0;
    let duplicates = 0;
    const jobs = [];
    const candidates = [];
    for (const vendor of vendors) {
      const connections = connectionsByVendor.get(String(vendor.id)) || [];
      if (!vendorNeedsLoginDiscovery(vendor, connections, includePublic, { retryTerminal })) continue;
      const openConnection = findOpenLoginDiscoveryConnection(connections);
      if (openConnection) {
        const existing = loginDiscoveryFromConnection(openConnection) || {};
        duplicates += 1;
        jobs.push({
          vendorId: vendor.id,
          vendorName: vendor.name,
          connectionId: openConnection.id,
          status: existing.status,
          duplicate: true,
        });
        continue;
      }
      candidates.push(vendor);
      if (candidates.length >= limit) break;
    }

    await db.transaction(async (trx) => {
      for (const vendor of candidates) {
        const connection = await ensureLoginDiscoveryConnection(trx, vendor);
        const config = parseJsonObject(connection.config_json, {});
        const existing = config.loginDiscovery || {};
        if (isOpenLoginDiscoveryJob(existing)) {
          duplicates += 1;
          jobs.push({
            vendorId: vendor.id,
            vendorName: vendor.name,
            connectionId: connection.id,
            status: existing.status,
            duplicate: true,
          });
          continue;
        }

        const loginDiscovery = {
          status: 'queued',
          requestedAt: new Date().toISOString(),
          requestedBy,
          source: 'admin_inventory_price_sync',
        };
        await trx('vendor_connections').where({ id: connection.id }).update({
          approval_status: connection.approval_status === 'approved' ? 'approved' : 'requested',
          credential_status: connection.credential_status === 'configured' ? 'configured' : 'missing',
          config_json: JSON.stringify({
            ...config,
            loginDiscovery,
          }),
          failure_reason: null,
          updated_at: new Date(),
        });

        const nextCredentialStatus = vendorCredentialStatusWhileQueued(vendor.credential_status);
        await trx('vendors').where({ id: vendor.id }).update({
          credential_status: nextCredentialStatus,
          updated_at: new Date(),
        });

        queued += 1;
        jobs.push({
          vendorId: vendor.id,
          vendorName: vendor.name,
          connectionId: connection.id,
          connectionType: connection.connection_type,
          status: 'queued',
        });
      }
    });

    res.status(202).json({
      success: true,
      queued,
      duplicates,
      candidateCount: candidates.length,
      jobs,
      message: queued
        ? `Queued ${queued} vendor login discovery job${queued === 1 ? '' : 's'} for Hermes.`
        : 'No new vendor login discovery jobs needed.',
    });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /price-sync/run — recalculate active tank-mix costs from current
// products_catalog best_price (syncPricesToEstimator). Preview-first: defaults
// to a dry run that returns the would-be cost deltas and writes nothing. Pass
// { apply: true } (or ?apply=true) to commit the recalculated tank-mix costs.
// =========================================================================
router.post('/price-sync/run', async (req, res, next) => {
  try {
    const apply = req.body?.apply === true || req.query?.apply === 'true';
    const dryRun = !apply;
    const result = await syncPricesToEstimator({ dryRun });
    if (apply) {
      const appliedBy = req.technicianId || 'unknown';
      logger.info(`[inventory] Price sync applied by technician ${appliedBy} — ${result.mixes_updated} tank mix(es) updated`);
    }
    res.json(result);
  } catch (err) { next(err); }
});

router.get('/price-sync/needs-mapping', async (req, res, next) => {
  try {
    const rows = await db('products_catalog as pc')
      .leftJoin('distributor_product_map as dpm', function joinMaps() {
        this.on('dpm.product_id', '=', 'pc.id').andOn('dpm.active', '=', db.raw('true'));
      })
      .where(function activeProducts() {
        this.where('pc.active', true).orWhereNull('pc.active');
      })
      .groupBy('pc.id')
      .select(
        'pc.id',
        'pc.name',
        'pc.category',
        'pc.sku',
        'pc.container_size',
        'pc.epa_reg_number',
        'pc.best_price_status',
        'pc.best_price_updated_at',
        db.raw('COUNT(dpm.id) as mapped_vendors'),
        db.raw("COUNT(dpm.id) FILTER (WHERE dpm.mapping_status = 'verified') as verified_mappings"),
        db.raw("COUNT(dpm.id) FILTER (WHERE dpm.package_size_value IS NOT NULL AND dpm.package_size_unit IS NOT NULL AND dpm.purchase_uom IS NOT NULL) as complete_package_maps"),
      )
      .havingRaw("COUNT(dpm.id) FILTER (WHERE dpm.mapping_status = 'verified') = 0")
      .orderBy('pc.name');

    res.json({
      products: rows.map((row) => ({
        id: row.id,
        name: row.name,
        category: row.category,
        sku: row.sku,
        containerSize: row.container_size,
        epaRegNumber: row.epa_reg_number,
        bestPriceStatus: row.best_price_status,
        bestPriceUpdatedAt: row.best_price_updated_at,
        mappedVendors: Number(row.mapped_vendors || 0),
        verifiedMappings: Number(row.verified_mappings || 0),
        completePackageMaps: Number(row.complete_package_maps || 0),
      })),
    });
  } catch (err) { next(err); }
});

router.get('/price-sync/mappings/export', async (req, res, next) => {
  try {
    const mode = String(req.query.mode || 'needs_mapping');
    const headers = [
      'internal_product_id',
      'internal_product_name',
      'vendor_id',
      'vendor_name',
      'vendor_connection_id',
      'connection_type',
      'vendor_sku',
      'product_url',
      'vendor_product_name',
      'manufacturer',
      'manufacturer_sku',
      'upc',
      'asin',
      'epa_registration_number',
      'package_size_value',
      'package_size_unit',
      'purchase_uom',
      'content_quantity',
      'content_uom',
      'case_quantity',
      'pack_count',
      'branch_id',
      'branch_name',
      'mapping_status',
      'mapping_confidence',
      'verified',
      'notes',
    ];

    let rows = [];
    if (mode === 'existing') {
      const mappings = await db('distributor_product_map as dpm')
        .join('products_catalog as pc', 'pc.id', 'dpm.product_id')
        .join('vendors as v', 'v.id', 'dpm.vendor_id')
        .leftJoin('vendor_connections as vc', 'vc.id', 'dpm.vendor_connection_id')
        .select('dpm.*', 'pc.name as product_name', 'v.name as vendor_name', 'vc.connection_type');
      rows = mappings.map((m) => ({
        internal_product_id: m.product_id,
        internal_product_name: m.product_name,
        vendor_id: m.vendor_id,
        vendor_name: m.vendor_name,
        vendor_connection_id: m.vendor_connection_id,
        connection_type: m.connection_type,
        vendor_sku: m.distributor_sku,
        product_url: m.product_url || m.source_url,
        vendor_product_name: m.vendor_product_name,
        manufacturer: '',
        manufacturer_sku: m.manufacturer_sku,
        upc: m.upc,
        asin: m.asin,
        epa_registration_number: m.epa_registration_number,
        package_size_value: m.package_size_value,
        package_size_unit: m.package_size_unit,
        purchase_uom: m.purchase_uom,
        content_quantity: m.content_quantity,
        content_uom: m.content_uom,
        case_quantity: m.case_quantity,
        pack_count: m.pack_count,
        branch_id: m.branch_id,
        branch_name: m.branch_name,
        mapping_status: m.mapping_status,
        mapping_confidence: m.mapping_confidence,
        verified: m.mapping_status === 'verified' ? 'true' : 'false',
        notes: m.notes,
      }));
    } else {
      const vendorId = cleanString(req.query.vendorId);
      const connectionType = cleanString(req.query.connectionType);
      let defaultVendor = null;
      if (vendorId) {
        defaultVendor = await db('vendors as v')
          .leftJoin('vendor_connections as vc', function joinConnection() {
            this.on('vc.vendor_id', '=', 'v.id');
            if (connectionType) this.andOn('vc.connection_type', '=', db.raw('?', [connectionType]));
          })
          .where('v.id', vendorId)
          .select('v.id as vendor_id', 'v.name as vendor_name', 'vc.id as connection_id', 'vc.connection_type')
          .first();
      }

      const products = await db('products_catalog as pc')
        .leftJoin('distributor_product_map as dpm', function joinMaps() {
          this.on('dpm.product_id', '=', 'pc.id')
            .andOn('dpm.active', '=', db.raw('true'))
            .andOn('dpm.mapping_status', '=', db.raw('?', ['verified']));
        })
        .where(function activeProducts() {
          this.where('pc.active', true).orWhereNull('pc.active');
        })
        .whereNull('dpm.id')
        .select('pc.id', 'pc.name', 'pc.category', 'pc.sku', 'pc.container_size', 'pc.epa_reg_number')
        .orderBy('pc.name');
      rows = products.map((p) => ({
        internal_product_id: p.id,
        internal_product_name: p.name,
        vendor_id: defaultVendor?.vendor_id || '',
        vendor_name: defaultVendor?.vendor_name || '',
        vendor_connection_id: defaultVendor?.connection_id || '',
        connection_type: defaultVendor?.connection_type || '',
        vendor_sku: '',
        product_url: '',
        vendor_product_name: '',
        manufacturer: '',
        manufacturer_sku: '',
        upc: '',
        asin: '',
        epa_registration_number: p.epa_reg_number || '',
        package_size_value: '',
        package_size_unit: '',
        purchase_uom: '',
        content_quantity: '',
        content_uom: '',
        case_quantity: 1,
        pack_count: 1,
        branch_id: '',
        branch_name: '',
        mapping_status: 'needs_mapping',
        mapping_confidence: 0,
        verified: 'false',
        notes: '',
      }));
    }

    res.json({ filename: `${mode}_mappings.csv`, csv: rowsToCsv(headers, rows) });
  } catch (err) { next(err); }
});

router.post('/price-sync/mappings/import', async (req, res, next) => {
  try {
    const rows = parseMappingRows(req.body);
    const rowErrors = [];
    const imported = [];
    const skipped = [];
    const adminId = req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || 'admin';

    for (const [index, row] of rows.entries()) {
      const rowNumber = index + 1;
      const result = await applyMappingRow(row, adminId);
      if (!result.ok) {
        rowErrors.push({
          row: rowNumber,
          productId: cleanString(row.internal_product_id || row.product_id),
          vendorId: cleanString(row.vendor_id),
          errors: result.errors,
        });
        continue;
      }
      imported.push({ row: rowNumber, id: result.id, action: result.action, confidence: result.confidence });
    }

    res.json({
      accepted: rowErrors.length === 0,
      rowsReceived: rows.length,
      imported: imported.length,
      skipped: skipped.length,
      rowErrors,
      results: imported,
      message: `${imported.length} mapping row${imported.length === 1 ? '' : 's'} imported. ${rowErrors.length} row${rowErrors.length === 1 ? '' : 's'} rejected.`,
    });
  } catch (err) { next(err); }
});

// Parse the AI mapping response text into an array of proposals. Tolerates markdown
// fences / preamble. Pure + never throws (returns []) so it is unit-testable.
function parseAutoMapResponse(responseText) {
  try {
    const clean = String(responseText || '').replace(/```json|```/g, '').trim();
    const match = clean.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : clean);
    return Array.isArray(parsed.mappings) ? parsed.mappings : [];
  } catch (e) {
    return [];
  }
}

// Turn one product + its AI proposal into a distributor_product_map import row, or a
// "not matched" decision. Pure (no DB / no AI) so it is unit-testable. A proposal only
// maps when the model reported found=true AND supplied at least one identifier
// (vendor SKU or product URL); everything is written mapped_unverified downstream.
function buildAutoMapRow({ product, proposal, vendorId, vendorName, connectionId }) {
  const hasIdentifier = proposal && (cleanString(proposal.vendorSku) || cleanString(proposal.productUrl));
  // Require an explicit boolean true — a model reply of found:"false"/"no" (string) must
  // not be treated as a match just because it also carried a candidate URL/SKU.
  if (!proposal || proposal.found !== true || !hasIdentifier) {
    return { matched: false, note: cleanString(proposal?.notes) || 'No confident match found' };
  }
  const row = {
    internal_product_id: product.id,
    vendor_id: vendorId,
    vendor_connection_id: connectionId || '',
    vendor_sku: cleanString(proposal.vendorSku),
    product_url: cleanString(proposal.productUrl),
    vendor_product_name: cleanString(proposal.vendorProductName),
    epa_registration_number: product.epa_reg_number || '',
    package_size_value: proposal.packageSizeValue ?? '',
    package_size_unit: cleanString(proposal.packageSizeUnit),
    purchase_uom: cleanString(proposal.purchaseUom),
    mapping_status: 'mapped_unverified',
    mapping_confidence: proposal.confidence,
    notes: [`AI auto-map (${vendorName})`, proposal.price ? `~$${proposal.price}` : null, cleanString(proposal.notes)]
      .filter(Boolean).join(' · '),
  };
  return { matched: true, row };
}

// A proposal the route can act on: an object for a product in this batch with
// a boolean `found` — and, when found, an identifier (vendor SKU or product
// URL) buildAutoMapRow can map. found:true with neither is contradictory, not
// a "no match" decision, so it must not be persisted as one.
function isUsableAutoMapProposal(m, requestedIds) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  if (!requestedIds.has(String(m.productId))) return false;
  // Every other field the route writes must be on-contract when present:
  // `confidence: "high"` was stored as the 0.50 default and `-1` failed
  // applyMappingRow after the leg was accepted; an object name/unit/notes
  // was stored as "[object Object]" (review on #4884).
  const textOrAbsent = (v) => v == null || typeof v === 'string' || typeof v === 'number';
  if (!['notes', 'vendorProductName', 'packageSizeUnit', 'purchaseUom', 'packageSizeValue'].every((k) => textOrAbsent(m[k]))) return false;
  // distributor_product_map limits: distributor_sku varchar(100), source_url
  // varchar(700), package_size_unit / purchase_uom varchar(30),
  // package_size_value decimal(12,4) — an oversized value failed the whole
  // auto-map request after earlier products were written (Codex r20 on #4884).
  const fits = (v, max) => v == null || String(v).trim().length <= max;
  if (!fits(m.vendorSku, 100) || !fits(m.productUrl, 700) || !fits(m.packageSizeUnit, 30) || !fits(m.purchaseUom, 30)) return false;
  // A non-numeric size ("32 oz") is stored as no size (parseDecimalOrNull),
  // as before; only a number the column cannot hold is off-contract.
  const size = parseDecimalOrNull(m.packageSizeValue);
  if (size !== null && (size < 0 || size >= 1e8)) return false;
  if (m.confidence != null && !(typeof m.confidence === 'number' && m.confidence >= 0 && m.confidence <= 1)) return false;
  if (m.price != null && priceResultNumber(m.price) === null) return false;
  if (m.found === false) return true;
  if (m.found !== true) return false;
  // A real SKU (string or number, not the word "null") or an http(s) URL —
  // cleanString alone would count {} as "[object Object]" and "null" as text.
  const sku = typeof m.vendorSku === 'string' || typeof m.vendorSku === 'number' ? cleanString(m.vendorSku) : null;
  const url = typeof m.productUrl === 'string' && /^https?:\/\/\S+$/i.test(m.productUrl.trim());
  return !!(sku && sku.toLowerCase() !== 'null') || url;
}

// AI research pass: ask Claude (FLAGSHIP + web_search) to locate each internal product
// on a single vendor's website and return that vendor's catalog identity for it.
// Returns an array of proposal objects keyed by productId. Never throws — returns [] on
// parse failure. Mirrors the tool-use scaffold used by /ai-price-lookup.
async function aiProposeVendorMappings(anthropic, vendor, products) {
  const productLines = products
    .map((p) => `- id=${p.id} | name=${p.name}${p.container_size ? ` | size=${p.container_size}` : ''}${p.epa_reg_number ? ` | EPA=${p.epa_reg_number}` : ''}`)
    .join('\n');

  const prompt = `You are a procurement catalog-mapping agent for a pest control and lawn care company. For the vendor below, find each internal product on THIS VENDOR'S website and return the vendor's catalog identity for it.

VENDOR: ${vendor.name}${vendor.website ? ` (${vendor.website})` : ''}

INTERNAL PRODUCTS:
${productLines}

INSTRUCTIONS:
1. For each product, search the vendor's own website for the exact product (match brand, active ingredient, EPA reg #, and package/container size).
2. Only return found=true when you locate a specific vendor product PAGE for that exact item. Do NOT guess. A category or search-results page is NOT a match.
3. Provide the vendor's product URL and, when visible, the vendor SKU/item number, the vendor's product name, and the package size split into a numeric value + unit (e.g. "32 oz" -> value 32, unit "oz") plus the purchase unit of measure (e.g. "each", "case", "jug").
4. confidence is 0.0-1.0: how sure you are this is the exact same product (same brand, active ingredient, size). Be conservative.
5. If you find a price, include it (number only). Price is optional.

RESPOND WITH ONLY valid JSON (no markdown fences, no preamble):
{
  "mappings": [
    {
      "productId": "<echo the id from the list>",
      "found": true,
      "vendorSku": "string or null",
      "productUrl": "https://... or null",
      "vendorProductName": "string or null",
      "packageSizeValue": 32,
      "packageSizeUnit": "oz",
      "purchaseUom": "each",
      "price": 99.99,
      "confidence": 0.0,
      "notes": "brief reasoning"
    }
  ]
}`;

  const tools = [{ type: 'web_search_20250305', name: 'web_search' }];
  let responseText = '';
  let msg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => anthropic.messages.create({
    model: MODELS.FLAGSHIP,
    ...anthropicEffortConfig(MODELS.FLAGSHIP),
    max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 4000),
    tools,
    messages: [{ role: 'user', content: prompt }],
  }), { laneId: 'inventory_research' });
  for (const block of msg.content) if (block.type === 'text') responseText += block.text;

  let loops = 0;
  while (msg.stop_reason === 'tool_use' && loops < 12) {
    loops += 1;
    const toolUses = msg.content.filter((b) => b.type === 'tool_use');
    const toolResults = toolUses.map((tb) => ({
      type: 'tool_result',
      tool_use_id: tb.id,
      content: 'Search completed. Continue analyzing results and provide your final JSON response.',
    }));
    msg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => anthropic.messages.create({
      model: MODELS.FLAGSHIP,
      ...anthropicEffortConfig(MODELS.FLAGSHIP),
      max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 4000),
      tools,
      messages: [
        { role: 'user', content: prompt },
        { role: 'assistant', content: msg.content },
        { role: 'user', content: toolResults },
      ],
    }), { laneId: 'inventory_research' });
    for (const block of msg.content) if (block.type === 'text') responseText += block.text;
  }

  const mappings = parseAutoMapResponse(responseText);
  // Only a real decision for a requested product may reach the route: the
  // route persists an inactive "no match" marker for any product that has a
  // proposal, dropping it from every later batch — so a malformed member of
  // an otherwise good reply (e.g. {"productId": "<requested id>"}) must be
  // dropped here and leave its product retryable, not be returned unfiltered
  // (Codex r13 on #4884). The call itself fails unless the model finished and
  // every requested product got exactly such a decision.
  const requestedIds = new Set(products.map((p) => String(p.id)));
  const usable = mappings.filter((m) => isUsableAutoMapProposal(m, requestedIds));
  const decided = new Set(usable.map((m) => String(m.productId)));
  if (msg.stop_reason === 'tool_use') {
    ledgerCallRejected(msg, 'tool_loop_exhausted');
    logger.warn(`[auto-map] Tool loop exhausted before a final answer for ${vendor.name}`);
  } else if (!mappings.length) {
    ledgerCallRejected(msg, responseText.trim() ? 'invalid_json' : 'empty_text');
    logger.warn(`[auto-map] No parseable mappings in AI response for ${vendor.name}`);
  } else if (usable.length < mappings.length || decided.size < requestedIds.size) {
    ledgerCallRejected(msg, 'schema_invalid');
    logger.warn(`[auto-map] AI response for ${vendor.name}: ${mappings.length - usable.length} unusable entr(ies), ${requestedIds.size - decided.size} product(s) without a decision`);
  }
  return usable;
}

// Count active products that still have NO mapping row (of any status) to this vendor —
// i.e. products a subsequent auto-map batch would still attempt. Mirrors the selection
// predicate so a "loop until remaining === 0" actually terminates.
async function countUnmappedForVendor(vendorId) {
  const [row] = await db('products_catalog as pc')
    .leftJoin('distributor_product_map as dpm', function joinMaps() {
      this.on('dpm.product_id', '=', 'pc.id')
        .andOn('dpm.vendor_id', '=', db.raw('?', [vendorId]));
    })
    .where(function activeProducts() { this.where('pc.active', true).orWhereNull('pc.active'); })
    .whereNull('dpm.id')
    .count('pc.id as count');
  return Number(row?.count || 0);
}

// =========================================================================
// POST /price-sync/auto-map — AI bulk mapper for one vendor.
// Writes distributor_product_map rows as mapped_unverified ONLY (never auto-
// verified, never priced) so nothing counts toward the board until a human
// verifies it. Bounded by `limit` per call; returns `remaining` so the UI or a
// script can loop. Set dryRun to preview proposals without writing.
// =========================================================================
router.post('/price-sync/auto-map', async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'AI not configured — set ANTHROPIC_API_KEY' });
    const Anthropic = require('@anthropic-ai/sdk');

    const vendorId = cleanString(req.body?.vendorId);
    if (!vendorId) return res.status(400).json({ error: 'vendorId is required' });
    const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 8, 1), 25);
    const dryRun = truthy(req.body?.dryRun);
    const adminId = req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || 'admin';

    const vendor = await db('vendors').where({ id: vendorId }).first();
    if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

    // Prefer a credential-free public_scraper connection, then manual_seed, then anything active.
    const connections = await db('vendor_connections')
      .where({ vendor_id: vendorId })
      .andWhere(function activeConn() { this.where('is_active', true).orWhereNull('is_active'); });
    const pref = ['public_scraper', 'manual_seed', 'manual_csv', 'approved_feed', 'portal_connector', 'api', 'workwave_marketplace'];
    const rank = (t) => { const i = pref.indexOf(t); return i === -1 ? pref.length : i; };
    const connection = connections.slice().sort((a, b) => rank(a.connection_type) - rank(b.connection_type))[0] || null;

    // Products with NO mapping row to THIS vendor yet (active OR an inactive
    // "attempted, no match" marker) — so each processed product drops out of the next
    // batch instead of being re-selected forever by the ORDER BY name / limit window.
    const products = await db('products_catalog as pc')
      .leftJoin('distributor_product_map as dpm', function joinMaps() {
        this.on('dpm.product_id', '=', 'pc.id')
          .andOn('dpm.vendor_id', '=', db.raw('?', [vendorId]));
      })
      .where(function activeProducts() { this.where('pc.active', true).orWhereNull('pc.active'); })
      .whereNull('dpm.id')
      .select('pc.id', 'pc.name', 'pc.category', 'pc.sku', 'pc.container_size', 'pc.epa_reg_number')
      .orderBy('pc.name')
      .limit(limit);

    if (!products.length) {
      return res.json({ vendorId, vendorName: vendor.name, processed: 0, mapped: 0, remaining: 0, proposals: [], message: `No unmapped products for ${vendor.name}.` });
    }

    // maxRetries: 0 — an SDK retry re-runs the whole web_search budget; avoid the
    // duplicated search cost/latency on a transient 429/5xx (same rule as the other
    // web_search clients, e.g. property-lookup).
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 0 });
    const proposals = await aiProposeVendorMappings(anthropic, vendor, products);

    const results = [];
    let mapped = 0;
    for (const product of products) {
      const proposal = proposals.find((p) => String(p.productId) === String(product.id));
      const built = buildAutoMapRow({ product, proposal, vendorId, vendorName: vendor.name, connectionId: connection?.id });
      if (!built.matched) {
        // Persist an inactive "attempted, no match" marker ONLY when the model actually
        // returned a decision for this product, so it drops out of the next batch. A
        // product the model omitted entirely (e.g. a transient/truncated response) has no
        // proposal and stays retryable. Inactive => never counts toward the board.
        const recorded = Boolean(!dryRun && proposal);
        if (recorded) {
          await db('distributor_product_map').insert({
            product_id: product.id,
            vendor_id: vendorId,
            vendor_connection_id: connection?.id || null,
            mapping_status: 'rejected',
            mapping_confidence: 0,
            active: false,
            notes: `AI auto-map: no confident match — ${built.note}`,
            last_checked_at: new Date(),
            created_at: new Date(),
            updated_at: new Date(),
          });
        }
        results.push({ productId: product.id, productName: product.name, found: false, note: built.note, recorded });
        continue;
      }

      if (dryRun) {
        results.push({
          productId: product.id, productName: product.name, found: true, dryRun: true,
          vendorSku: built.row.vendor_sku, productUrl: built.row.product_url, confidence: proposal.confidence,
        });
        continue;
      }

      const applied = await applyMappingRow(built.row, adminId);
      if (applied.ok) {
        mapped += 1;
        results.push({ productId: product.id, productName: product.name, found: true, action: applied.action, confidence: applied.confidence, vendorSku: built.row.vendor_sku, productUrl: built.row.product_url });
      } else {
        results.push({ productId: product.id, productName: product.name, found: true, error: applied.errors.join('; ') });
      }
    }

    const remaining = await countUnmappedForVendor(vendorId);
    const matchedCount = results.filter((r) => r.found).length;
    res.json({
      vendorId,
      vendorName: vendor.name,
      connectionType: connection?.connection_type || null,
      processed: products.length,
      mapped,
      remaining,
      dryRun,
      proposals: results,
      message: dryRun
        ? `Dry run: ${matchedCount}/${products.length} products matched for ${vendor.name} (nothing written).`
        : `Auto-mapped ${mapped}/${products.length} products for ${vendor.name} as unverified — review + verify before pricing. ${remaining} unmapped remaining.`,
    });
  } catch (err) {
    logger.error(`[auto-map] Error: ${err.message}`);
    next(err);
  }
});

router.get('/price-sync/review-queue', async (req, res, next) => {
  try {
    const rows = await db('price_approval_events as pae')
      .join('products_catalog as pc', 'pc.id', 'pae.product_id')
      .join('vendors as v', 'v.id', 'pae.vendor_id')
      .leftJoin('price_snapshots as ps', 'ps.id', 'pae.snapshot_id')
      .leftJoin('vendor_pricing as saved', { 'saved.product_id': 'pae.product_id', 'saved.vendor_id': 'pae.vendor_id' })
      .where('pae.approval_status', req.query.status || 'pending')
      .select(
        'pae.*',
        'pc.name as product_name',
        'pc.category',
        'pc.subcategory',
        'pc.formulation',
        'v.name as vendor_name',
        SAVED_PRICE_COLUMNS,
        'ps.quantity',
        'ps.source_url',
        'ps.source_type',
        'ps.price_confidence',
        'ps.captured_at',
      )
      .orderBy('pae.created_at', 'desc')
      .limit(Number(req.query.limit || 100));

    res.json({
      approvals: rows.map((row) => ({
        id: row.id,
        productId: row.product_id,
        productName: row.product_name,
        vendorId: row.vendor_id,
        vendorName: row.vendor_name,
        oldPrice: row.old_price_amount != null ? Number(row.old_price_amount) : null,
        newPrice: row.new_price_amount != null ? Number(row.new_price_amount) : null,
        changeAmount: row.change_amount != null ? Number(row.change_amount) : null,
        changePercent: row.change_percent != null ? Number(row.change_percent) : null,
        approvalStatus: row.approval_status,
        approvalReason: row.approval_reason,
        category: row.category,
        // Approving applies the snapshot's pack too, so the person deciding sees it.
        pack: row.quantity,
        ...comparedWithSaved(row, { price: row.new_price_amount, quantity: row.quantity }, { ...row, name: row.product_name }),
        sourceUrl: row.source_url,
        sourceType: row.source_type,
        confidence: row.price_confidence != null ? Number(row.price_confidence) : null,
        capturedAt: row.captured_at,
        createdAt: row.created_at,
      })),
    });
  } catch (err) { next(err); }
});

router.post('/price-sync/review-queue/:id/approve', async (req, res, next) => {
  try {
    const approval = await db('price_approval_events').where({ id: req.params.id }).first();
    if (!approval) return res.status(404).json({ error: 'Approval event not found' });
    if (approval.approval_status !== 'pending') {
      return res.status(409).json({ error: `Approval event already ${approval.approval_status}; refresh the queue`, approvalStatus: approval.approval_status });
    }
    let stale = false;
    await db.transaction(async (trx) => {
      // Product advisory lock FIRST — same lock-order contract as
      // applyPriceApproval (r4-push P1).
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(approval.product_id)]);
      const approvedBy = req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || 'admin';
      // Claim atomically: only a still-pending event may be approved, so a
      // superseded (auto-rejected) or stale queue tab cannot re-apply an
      // outdated price over a newer one.
      const claimed = await trx('price_approval_events')
        .where({ id: req.params.id, approval_status: 'pending' })
        .update({ approval_status: 'approved', approved_by: approvedBy, approved_at: new Date() });
      if (!claimed) { stale = true; return; }

      const snapshot = approval.snapshot_id
        ? await trx('price_snapshots').where({ id: approval.snapshot_id }).first()
        : null;
      const vendorPricingId = approval.vendor_pricing_id || snapshot?.vendor_pricing_id || null;

      if (approval.snapshot_id) {
        await trx('price_snapshots').where({ id: approval.snapshot_id }).update({
          requires_approval: false,
          approval_reason: null,
        }).catch(() => {});
      }

      if (vendorPricingId) {
        const pricingUpdate = {
          approval_status: 'approved',
          is_active: true,
          last_checked_at: snapshot?.captured_at || snapshot?.fetched_at || new Date(),
        };
        if (approval.snapshot_id) pricingUpdate.latest_snapshot_id = approval.snapshot_id;
        if (snapshot?.price_amount != null) pricingUpdate.price_amount = snapshot.price_amount;
        if (snapshot?.price != null) pricingUpdate.price = snapshot.price;
        // Apply the approved snapshot's pack size + unit costs verbatim — INCLUDING
        // clearing them when the snapshot has none — so a price-only report can't
        // leave a stale unit cost behind that then wins best-price ordering (COALESCE
        // landed → normalized → price), or a stale quantity that makes the per-unit
        // price display recompute the new price against the old pack size. Only when
        // a snapshot is actually being applied.
        if (snapshot) Object.assign(pricingUpdate, snapshotPricingFields(snapshot));
        if (snapshot?.source_type) pricingUpdate.source_type = snapshot.source_type;
        if (snapshot?.price_type) pricingUpdate.price_type = snapshot.price_type;
        if (snapshot?.price_confidence != null) pricingUpdate.price_confidence = snapshot.price_confidence;
        if (snapshot?.source_confidence != null) pricingUpdate.source_confidence = snapshot.source_confidence;

        await trx('vendor_pricing').where({ id: vendorPricingId }).update(pricingUpdate);

        // Single best-price writer, in the same transaction as the approval:
        // the canonical recalculation scores per-oz and persists best_price
        // scaled to the product's own unit_size_oz. The old inline writer here
        // selected by normalized unit price but wrote the raw vendor pack
        // price, which consumers divide by unit_size_oz.
        await recalcBestPrice(approval.product_id, trx);
      }
    });
    if (stale) return res.status(409).json({ error: 'Approval event was already decided; refresh the queue' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

router.post('/price-sync/review-queue/:id/reject', async (req, res, next) => {
  try {
    const approval = await db('price_approval_events').where({ id: req.params.id }).first();
    if (!approval) return res.status(404).json({ error: 'Approval event not found' });
    if (approval.approval_status !== 'pending') {
      return res.status(409).json({ error: `Approval event already ${approval.approval_status}; refresh the queue`, approvalStatus: approval.approval_status });
    }
    const rejected = await db('price_approval_events')
      .where({ id: req.params.id, approval_status: 'pending' })
      .update({
        approval_status: 'rejected',
        rejected_by: req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || 'admin',
        rejected_at: new Date(),
        approval_reason: req.body?.reason || approval.approval_reason,
      });
    if (!rejected) return res.status(409).json({ error: 'Approval event was already decided; refresh the queue' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// PUT /:productId/pricing — add/update a vendor price (manual entry)
// =========================================================================
// A matching vendor item number establishes continuity. Without it, a
// different listing must not inherit the prior item's number, pack or costs.
async function priceListing(trx, existing, skuColumn, url, manualCosts) {
  const columns = { ...skuColumn, vendor_product_url: url };
  if (!manualCosts || !existing) return { columns, previous: null };
  const sku = skuColumn.vendor_sku;
  const link = cleanString(url);
  const priorSku = cleanString(existing.vendor_sku);
  // The first item number can identify an already priced listing by its link.
  const sameLink = link && link === cleanString(existing.vendor_product_url);
  const replaced = sku && priorSku ? sku !== priorSku : (sku || link) && !sameLink;
  // Eligibility must match the catalog and reordering. The row is locked.
  const eligible = !replaced && await eligibleVendorPricing(trx('vendor_pricing').where({ id: existing.id })).first('id');
  if (eligible) return { columns, previous: existing };
  // Expiration invalidates the charges, not the item's ordering identifiers.
  const identity = replaced ? { vendor_sku: sku || null, vendor_product_url: link } : columns;
  return { columns: { ...identity, hazmat_fee_estimate: null, rebate_estimate: null }, previous: null };
}

// Keep the observation and its timestamp together. Quantity zero and
// status-only rows are stock evidence even if the vendor supplied no text.
function hasSavedStock(row) {
  return row.availability || row.available_quantity != null
    || (row.availability_status && row.availability_status !== 'unknown');
}

function manualVendorDetails({ branchLocation, availability }, previous, now, manualCosts) {
  const branch = cleanString(branchLocation);
  const location = { branch_name: branch, branch_location: branch };
  const stock = {
    availability: availability || null,
    availability_status: normalizeAvailabilityStatus(availability) || 'unknown',
  };
  if (!manualCosts) return { location, stock, update: { ...stock, last_checked_at: now } };

  const sameBranch = previous && (branchLocation === undefined
    || (branch && branch === (cleanString(previous.branch_location) || cleanString(previous.branch_name))));
  location.branch_id = null;
  if (sameBranch) {
    location.branch_id = previous.branch_id;
    location.branch_name = previous.branch_name || branch;
    location.branch_location = previous.branch_location || branch;
  }
  // A fresh price snapshot records only submitted stock. Omitting stock on
  // the same listing leaves the existing observation untouched on the row.
  const keepStock = sameBranch && availability === undefined && hasSavedStock(previous);
  const update = keepStock ? {} : { ...stock, available_quantity: null, last_checked_at: now };
  return { location, stock, update };
}

function manualLandedPerOz(manualCosts, sizeOz, perOz, landed, shipping, tax) {
  if (!sizeOz) return null;
  // No delivery quote: keep the sticker unit price. Rounding the pack to
  // cents first could manufacture a difference that suppresses shipping.
  if (manualCosts && shipping == null && !Number(tax)) return perOz;
  return Math.round(landed / sizeOz * 10000) / 10000;
}

function manualPriceCosts(price, { shippingCost, taxRate, quantity }, manualCosts) {
  const sizeOz = quantityToOz(quantity);
  // Stated free shipping suppresses the vendor's estimated shipping rule.
  const enteredShipping = shippingCost === 0 ? 0 : shippingCost || null;
  const calculate = manualCosts ? manualTotal : calcLandedCost;
  const landed = calculate(price, shippingCost, taxRate);
  const perOz = sizeOz ? Math.round(parseFloat(price) / sizeOz * 10000) / 10000 : null;
  return {
    quantity,
    shipping_cost: enteredShipping,
    shipping_estimate: enteredShipping,
    tax_rate: manualCosts && taxRate === 0 ? 0 : taxRate || null,
    landed_cost: landed,
    unit_normalized: sizeOz ? 'oz' : null,
    price_per_oz: perOz,
    normalized_unit_price: perOz,
    landed_unit_price: manualLandedPerOz(manualCosts, sizeOz, perOz, landed, enteredShipping, taxRate),
  };
}

// Keep the optional audit snapshot on the same cost basis as the vendor row.
async function recordManualPriceSnapshot(tx, productId, vendorId, offer, costs, url, admin) {
  const current = await tx('vendor_pricing').where({ product_id: productId, vendor_id: vendorId }).first() || {};
  const actor = admin || {};
  const [snapshot] = await tx('price_snapshots').insert({
    product_id: productId,
    vendor_id: vendorId,
    vendor_pricing_id: current.id || null,
    ...offer,
    quantity: costs.quantity,
    uom: current.unit || null,
    normalized_unit_price: costs.normalized_unit_price,
    normalized_unit: costs.unit_normalized,
    shipping_estimate: costs.shipping_estimate,
    landed_unit_price: costs.landed_unit_price,
    fetched_at: tx.fn.now(),
    captured_at: tx.fn.now(),
    confidence_score: offer.confidence_score || 0.80,
    source_url: url || null,
    metadata: {
      source: 'admin_inventory_manual_price',
      enteredBy: actor.id || actor.email || actor.name || null,
    },
  }).returning('id');
  const snapshotId = snapshot?.id || snapshot;
  if (current.id && snapshotId) {
    await tx('vendor_pricing').where({ id: current.id }).update({ latest_snapshot_id: snapshotId });
  }
}

router.put('/:productId/pricing', async (req, res, next) => {
  try {
    const { vendorId, url, sourceType = 'manual', vendorSku } = req.body;
    const productId = req.params.productId;
    if (!UUID_RE.test(String(vendorId))) return res.status(400).json({ error: 'vendorId must be a uuid' });
    // The vendor's own item identifier (SiteOne item number, Sticker Mule item
    // id) — the order dispatcher never orders a row without one. Optional:
    // omitted preserves the SKU unless replacing a listing; present must fit the column.
    let skuColumn = {};
    if (vendorSku != null) {
      const sku = String(vendorSku).trim();
      if (!sku || sku.length > 50) return res.status(400).json({ error: 'vendorSku must be 1-50 characters' });
      skuColumn = { vendor_sku: sku };
    }
    const manualCosts = manualCostsEnabled(sourceType);
    const price = manualCosts ? manualPrice(req.body.price) : req.body.price;
    if (!(numberOrNull(price) > 0)) return res.status(400).json({ error: 'price must be greater than 0' });
    const confidence = numberOrNull(req.body.confidenceScore);
    const offer = {
      price,
      price_amount: price,
      price_type: 'manual',
      source_type: sourceType,
      source_confidence: 0.75,
      confidence_score: confidence,
      price_confidence: confidence ?? 0.80,
      expires_at: req.body.expiresAt || null,
    };
    const saved = await db.transaction(async (trx) => {
      // Product advisory lock FIRST (shared lock-order contract), and the
      // canonical recalculation rides THIS transaction (codex GH r3-push
      // P1): committing the vendor write before a separate recalc left a
      // changed price beside a catalog still pointing at the old winner
      // whenever the recalc failed.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(productId)]);
      const existing = await trx('vendor_pricing')
        .where({ product_id: productId, vendor_id: vendorId }).forUpdate().first();
      const { columns, previous } = await priceListing(trx, existing, skuColumn, url, manualCosts);
      const delivery = manualCosts ? manualDelivery(req.body, previous) : req.body;
      if (!delivery) return false;
      const fields = manualPriceCosts(price, delivery, manualCosts);
      const { location, stock, update } = manualVendorDetails(req.body, previous, trx.fn.now(), manualCosts);
      const priceColumns = {
        ...columns,
        ...offer,
        ...fields,
        ...location,
        ...update,
        approval_status: 'approved',
        currency: 'USD',
        is_active: true,
      };
      if (existing) {
        await trx('vendor_pricing').where({ id: existing.id }).update({ previous_price: existing.price, ...priceColumns });
        // A pending placeholder row (e.g. a Hermes report awaiting review) has no
        // prior price; price_history.price is NOT NULL, so skip the old-price row.
        if (existing.price != null) {
          await trx('price_history').insert({ product_id: productId, vendor_id: vendorId, price: existing.price, quantity: existing.quantity, source: 'manual' });
        }
      } else {
        await trx('vendor_pricing').insert({
          product_id: productId,
          vendor_id: vendorId,
          ...priceColumns,
        });
        await trx('price_history').insert({ product_id: productId, vendor_id: vendorId, price, quantity: fields.quantity, source: 'manual' });
      }
      await recalcBestPrice(productId, trx);
      // Keep the snapshot and its pointer under the product lock. A savepoint
      // isolates older installs without the optional snapshot table.
      try {
        const snapshot = { ...offer, ...location, ...stock };
        await trx.transaction((tx) => recordManualPriceSnapshot(tx, productId, vendorId, snapshot, fields, url, req.adminUser));
      } catch (err) {
        logger.warn('[inventory] manual price snapshot unavailable', { productId, vendorId, code: err.code });
      }
      return true;
    });
    if (saved === false) return res.status(400).json({ error: 'Correct the shipping cost or tax rate before saving this price.' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// The price saved now for the same product and vendor, which an approval replaces, and how the
// new one compares with it per unit. The query joins vendor_pricing as `saved`.
const SAVED_PRICE_COLUMNS = {
  saved_price: 'saved.price', saved_quantity: 'saved.quantity',
  saved_unit_price: 'saved.normalized_unit_price', saved_unit: 'saved.unit_normalized',
};
function comparedWithSaved(row, offered, product) {
  const price = numberOrNull(row.saved_price);
  if (!(price > 0)) return { savedPrice: null, savedPack: null, unitChange: null };
  return {
    savedPrice: price,
    savedPack: row.saved_quantity,
    unitChange: packPriceChange(
      { price, quantity: row.saved_quantity, referencePerOz: storedUnitCostPerOz(row.saved_unit_price, row.saved_unit) },
      offered,
      { isLiquid: looksLiquidProduct(product) },
    ),
  };
}

// =========================================================================
// GET /approvals — pending price approvals queue
// =========================================================================
router.get('/approvals', async (req, res, next) => {
  try {
    const { status = 'pending', limit = 50, page = 1 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let query = db('price_approvals')
      .join('products_catalog', 'price_approvals.product_id', 'products_catalog.id')
      .join('vendors', 'price_approvals.vendor_id', 'vendors.id')
      .leftJoin('vendor_pricing as saved', { 'saved.product_id': 'price_approvals.product_id', 'saved.vendor_id': 'price_approvals.vendor_id' })
      .select('price_approvals.*', 'products_catalog.name as product_name', 'products_catalog.category',
        'products_catalog.subcategory', 'products_catalog.formulation', 'vendors.name as vendor_name', SAVED_PRICE_COLUMNS)
      .orderBy('price_approvals.created_at', 'desc');

    if (status !== 'all') query = query.where('price_approvals.status', status);

    const approvals = await query.limit(parseInt(limit)).offset(offset);
    const [{ count: total }] = await db('price_approvals')
      .where(status !== 'all' ? { status } : {}).count('* as count');

    res.json({
      approvals: approvals.map((row) => ({
        ...row,
        ...comparedWithSaved(row, { price: row.new_price, quantity: row.new_quantity }, { ...row, name: row.product_name }),
      })),
      total: parseInt(total),
      page: parseInt(page),
    });
  } catch (err) { next(err); }
});

// One transaction per legacy approval: atomically claim the pending row,
// apply the vendor price, record history, and recalculate the catalog best
// price. A failure anywhere rolls the whole approval back (still pending, no
// partial price state), so it can simply be retried. Returns false when the
// approval was already decided by a concurrent request.
async function applyPriceApproval(approval, reviewedBy, { notes, historySource = 'scrape_approved' } = {}) {
  return db.transaction(async (trx) => {
    // Product advisory lock FIRST (r4-push P1): recalcBestPrice re-acquires
    // it (re-entrant in-session no-op), and taking it before any
    // vendor_pricing row lock keeps every writer in the same lock order —
    // the inverse order (row locks, then advisory) deadlocks against a
    // standalone recalculation holding the advisory lock.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(approval.product_id)]);
    const claimed = await trx('price_approvals')
      .where({ id: approval.id, status: 'pending' })
      .update({
        status: 'approved', reviewed_by: reviewedBy, reviewed_at: new Date(),
        ...(notes !== undefined && notes !== null ? { notes } : {}),
      });
    if (!claimed) return false;

    const existing = await trx('vendor_pricing')
      .where({ product_id: approval.product_id, vendor_id: approval.vendor_id })
      .forUpdate().first();
    if (existing) {
      const quantity = approval.new_quantity || existing.quantity;
      await trx('vendor_pricing').where({ id: existing.id }).update({
        previous_price: existing.price, price: approval.new_price,
        quantity,
        ...approvedPerOzFields(approval.new_price, quantity),
        last_checked_at: trx.fn.now(),
      });
    } else {
      await trx('vendor_pricing').insert({
        product_id: approval.product_id, vendor_id: approval.vendor_id,
        price: approval.new_price, quantity: approval.new_quantity,
        ...approvedPerOzFields(approval.new_price, approval.new_quantity),
        vendor_product_url: approval.source_url, last_checked_at: trx.fn.now(),
      });
    }

    await trx('price_history').insert({
      product_id: approval.product_id, vendor_id: approval.vendor_id,
      price: approval.new_price, quantity: approval.new_quantity,
      source: historySource,
    });

    await recalcBestPrice(approval.product_id, trx);
    return true;
  });
}

// =========================================================================
// POST /approvals/:id/approve — approve a price change
// =========================================================================
router.post('/approvals/:id/approve', async (req, res, next) => {
  try {
    const approval = await db('price_approvals').where({ id: req.params.id }).first();
    if (!approval) return res.status(404).json({ error: 'Not found' });
    if (approval.status !== 'pending') return res.status(400).json({ error: `Already ${approval.status}` });

    const applied = await applyPriceApproval(approval, req.adminUser?.name || 'admin');
    if (!applied) return res.status(409).json({ error: 'Approval was already decided; refresh the queue' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /approvals/:id/reject — reject a price change
// =========================================================================
router.post('/approvals/:id/reject', async (req, res, next) => {
  try {
    // Pending-only claim, same as approve/bulk/IB (r6-push P1): a stale
    // reject after a concurrent approval must not flip a row whose vendor
    // price and catalog winner already applied.
    const claimed = await db('price_approvals').where({ id: req.params.id, status: 'pending' }).update({
      status: 'rejected', reviewed_by: req.adminUser?.name || 'admin',
      reviewed_at: new Date(), ...(req.body?.notes ? { notes: req.body.notes } : {}),
    });
    if (!claimed) return res.status(409).json({ error: 'Approval was already decided; refresh the queue' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /approvals/bulk — bulk approve or reject
// =========================================================================
router.post('/approvals/bulk', async (req, res, next) => {
  try {
    const { ids, action } = req.body; // action: 'approve' or 'reject'
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: 'action must be approve or reject' });

    let processed = 0;
    const skipped = [];
    const failed = [];
    const reviewedBy = req.adminUser?.name || 'admin';
    for (const id of ids) {
      try {
        if (action === 'approve') {
          const approval = await db('price_approvals').where({ id, status: 'pending' }).first();
          if (!approval) { skipped.push(id); continue; }
          // Same atomic path as the single approve route (claim + price +
          // history + recalc in one transaction, same field set including
          // quantity + source url for per-oz costing).
          const applied = await applyPriceApproval(approval, reviewedBy);
          if (!applied) { skipped.push(id); continue; }
        } else {
          // Claim-guarded like approve (r5-push P1): a reject racing a
          // concurrent approval must not flip a row whose vendor price and
          // catalog winner already applied; zero rows = decided elsewhere.
          const claimed = await db('price_approvals').where({ id, status: 'pending' }).update({
            status: 'rejected', reviewed_by: reviewedBy, reviewed_at: new Date(),
          });
          if (!claimed) { skipped.push(id); continue; }
        }
        processed++;
      } catch (err) {
        logger.warn(`[admin-inventory] bulk ${action} failed for approval ${id}: ${err.message}`);
        failed.push(id);
      }
    }
    res.json({ success: failed.length === 0, processed, skipped, failed });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /price-history/:productId — price history for a product
// =========================================================================
router.get('/price-history/:productId', async (req, res, next) => {
  try {
    const history = await db('price_history')
      .where({ product_id: req.params.productId })
      .join('vendors', 'price_history.vendor_id', 'vendors.id')
      .select('price_history.*', 'vendors.name as vendor_name')
      .orderBy('recorded_at', 'desc')
      .limit(100);
    res.json({ history });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /:productId/movements — inventory movement history for a product
// =========================================================================
router.get('/:productId/movements', async (req, res, next) => {
  try {
    const product = await db('products_catalog').where({ id: req.params.productId }).first();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const rows = await db('product_inventory_movements as pim')
      .leftJoin('service_records as sr', 'pim.service_record_id', 'sr.id')
      .leftJoin('scheduled_services as ss', 'pim.scheduled_service_id', 'ss.id')
      .leftJoin('customers as c', 'pim.customer_id', 'c.id')
      .leftJoin('technicians as t', 'pim.technician_id', 't.id')
      .where('pim.product_id', req.params.productId)
      .select(
        'pim.*',
        'sr.service_date',
        'sr.service_type',
        'ss.scheduled_date',
        'c.first_name',
        'c.last_name',
        't.name as technician_name'
      )
      .orderBy('pim.created_at', 'desc')
      .limit(Math.min(parseInt(req.query.limit || '100'), 250));

    res.json({
      movements: rows.map(r => ({
        id: r.id,
        productId: r.product_id,
        serviceRecordId: r.service_record_id,
        serviceProductId: r.service_product_id,
        scheduledServiceId: r.scheduled_service_id,
        customerId: r.customer_id,
        customerName: `${r.first_name || ''} ${r.last_name || ''}`.trim() || null,
        technicianId: r.technician_id,
        technicianName: r.technician_name || null,
        movementType: r.movement_type,
        quantity: numberOrNull(r.quantity),
        unit: r.unit,
        unitCost: numberOrNull(r.unit_cost),
        costUsed: numberOrNull(r.cost_used),
        stockBefore: numberOrNull(r.stock_before),
        stockAfter: numberOrNull(r.stock_after),
        lotNumber: r.lot_number || null,
        metadata: r.metadata || null,
        serviceDate: r.service_date || r.scheduled_date || null,
        serviceType: r.service_type || null,
        createdAt: r.created_at,
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /protocol-health — protocol template + COGS coverage by service line
// =========================================================================
router.get('/protocol-health', async (req, res, next) => {
  try {
    const templateCounts = protocolTemplateCounts();
    const lines = Object.keys(templateCounts);
    const summary = {};
    lines.forEach((line) => {
      summary[line] = {
        serviceLine: line,
        templateCount: templateCounts[line],
        serviceCount: 0,
        cogsRows: 0,
        missingCostRows: 0,
        warningRows: 0,
        totalCost: 0,
        warnings: [],
      };
    });

    const usage = await db('service_product_usage')
      .join('products_catalog', 'service_product_usage.product_id', 'products_catalog.id')
      .select('service_product_usage.*', 'products_catalog.name as product_name',
        'products_catalog.best_price', 'products_catalog.cost_per_unit',
        'products_catalog.cost_unit', 'products_catalog.unit_size_oz', 'products_catalog.unit_weight_oz',
        'products_catalog.container_size', 'products_catalog.inventory_unit')
      .orderBy('service_type');

    const servicesByLine = {};
    usage.forEach((row) => {
      const line = serviceLineForType(row.service_type);
      if (!summary[line]) return;
      servicesByLine[line] = servicesByLine[line] || new Set();
      servicesByLine[line].add(row.service_type);
      const costLine = costLineWithBlockWeight(row);
      summary[line].cogsRows += 1;
      summary[line].totalCost += costLine.cost || 0;
      if (costLine.warning) {
        summary[line].warningRows += 1;
        summary[line].warnings.push({
          serviceType: row.service_type,
          productName: row.product_name,
          warning: costLine.warning,
        });
      }
      if (!costLine.source || (costLine.cost || 0) <= 0) summary[line].missingCostRows += 1;
    });

    Object.entries(servicesByLine).forEach(([line, services]) => {
      summary[line].serviceCount = services.size;
    });

    res.json({
      generatedAt: new Date().toISOString(),
      lines: lines.map((line) => ({
        ...summary[line],
        totalCost: Math.round(summary[line].totalCost * 100) / 100,
        status: summary[line].templateCount === 0 || summary[line].cogsRows === 0
          ? 'missing'
          : summary[line].missingCostRows > 0
            ? 'warning'
            : 'healthy',
        warnings: summary[line].warnings.slice(0, 5),
      })),
    });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /:productId/adjust — manual inventory stock adjustment
// =========================================================================
router.post('/:productId/adjust', async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await inventoryOperations.adjustStock(req.params.productId, {
      movementType: body.movementType || 'correction', quantity: body.quantity, setTotal: body.setTotal, unit: body.unit,
      lotNumber: body.lotNumber, reason: body.reason, note: body.note,
    }, { actorId: req.technicianId, source: 'admin_manual_adjustment', allowConversion: false, idempotencyKey: body.idempotencyKey });
    res.json({ success: true, product: mapProduct(result.product), movement: result.movement, ...(result.replayed ? { replayed: true } : {}) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// =========================================================================
// PATCH /movements/:movementId/technician — admin-only restock movement tech attribution
// =========================================================================
router.patch('/movements/:movementId/technician', requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await inventoryOperations.attributeMovementTechnician(
      req.params.movementId,
      body.technicianId,
      {
        actorId: req.technicianId || null,
        ipAddress: req.ip || null,
        userAgent: typeof req.get === 'function' ? (req.get('user-agent') || null) : null,
      },
    );
    res.json(result);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    next(err);
  }
});

// =========================================================================
// POST /:productId/tech-transfer — admin-only net-zero-stock garage transfer
// =========================================================================
router.post('/:productId/tech-transfer', requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await inventoryOperations.recordGarageTechTransfer(
      req.params.productId,
      {
        toTechnicianId: body.toTechnicianId,
        fromTechnicianId: body.fromTechnicianId,
        quantity: body.quantity,
        unit: body.unit,
        note: body.note,
      },
      {
        actorId: req.technicianId || null,
        ipAddress: req.ip || null,
        userAgent: typeof req.get === 'function' ? (req.get('user-agent') || null) : null,
      },
    );
    res.json({ success: true, product: mapProduct(result.product), movement: result.movement });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    next(err);
  }
});

// =========================================================================
// GET /service-usage — COGS mappings by service type
// =========================================================================
router.get('/service-usage', async (req, res, next) => {
  try {
    const usage = await db('service_product_usage')
      .join('products_catalog', 'service_product_usage.product_id', 'products_catalog.id')
      .select('service_product_usage.*', 'products_catalog.name as product_name',
        'products_catalog.best_price', 'products_catalog.best_vendor',
        'products_catalog.container_size', 'products_catalog.cost_per_unit',
        'products_catalog.cost_unit', 'products_catalog.unit_size_oz', 'products_catalog.unit_weight_oz', 'products_catalog.inventory_unit')
      .orderBy('service_type');

    // Group by service type
    const grouped = {};
    usage.forEach(u => {
      if (!grouped[u.service_type]) grouped[u.service_type] = { serviceType: u.service_type, products: [], totalCost: 0 };
      const costLine = costLineWithBlockWeight(u);
      const cost = costLine.cost || 0;
      grouped[u.service_type].products.push({
        id: u.id, productId: u.product_id, productName: u.product_name,
        usageAmount: u.usage_amount, usageUnit: u.usage_unit,
        usagePer1000sf: u.usage_per_1000sf, isPrimary: u.is_primary,
        // The edit form saves this back; left out, every edit erased the notes
        // and the [usage:...] costing tags in them (product-costing.js).
        notes: u.notes || null,
        bestPrice: u.best_price, bestVendor: u.best_vendor,
        costSource: costLine.source || 'missing',
        costWarning: costLine.warning || null,
        costPerApp: cost > 0 ? Math.round(cost * 100) / 100 : null,
      });
      grouped[u.service_type].totalCost += cost;
    });

    res.json({ services: Object.values(grouped) });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /service-usage — add product to service COGS
// =========================================================================
router.post('/service-usage', async (req, res, next) => {
  try {
    const { serviceType, productId, usageAmount, usageUnit, usagePer1000sf, isPrimary, notes } = req.body;
    if (!serviceType || !productId) return res.status(400).json({ error: 'serviceType and productId required' });
    await db('service_product_usage').insert({
      service_type: serviceType, product_id: productId,
      usage_amount: nonNegativeOrNull(usageAmount, 'Amount'), usage_unit: usageUnit,
      usage_per_1000sf: nonNegativeOrNull(usagePer1000sf, 'Per 1000 sf'), is_primary: isPrimary || false,
      notes: notes || null,
    });
    res.json({ success: true });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// =========================================================================
// DELETE /service-usage/:id — remove product from service COGS
// =========================================================================
router.delete('/service-usage/:id', async (req, res, next) => {
  try {
    await db('service_product_usage').where({ id: req.params.id }).del();
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /aliases — product name aliases
// =========================================================================
router.get('/aliases', async (req, res, next) => {
  try {
    const aliases = await db('product_aliases')
      .join('products_catalog', 'product_aliases.product_id', 'products_catalog.id')
      .leftJoin('vendors', 'product_aliases.vendor_id', 'vendors.id')
      .select('product_aliases.*', 'products_catalog.name as product_name', 'vendors.name as vendor_name')
      .orderBy('products_catalog.name');
    res.json({ aliases });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /aliases — create product alias
// =========================================================================
router.post('/aliases', async (req, res, next) => {
  try {
    const { productId, aliasName, vendorId } = req.body;
    if (!productId || !aliasName) return res.status(400).json({ error: 'productId and aliasName required' });
    // Serialized against the inventory agent's own createAgentAlias under the
    // SAME catalog-create lock (item 2, 2026-09-27 round 7 review) — the two
    // writers never insert the same alias side by side, and `(alias_name,
    // vendor_id)` uniqueness alone can't catch a collision when either row
    // carries a NULL vendor_id.
    const result = await inventoryOperations.createProductAlias({ productId, aliasName, vendorId });
    if (!result.success) {
      const other = await db('products_catalog').where({ id: result.conflict.product_id }).first('name');
      return res.status(409).json({ error: `"${aliasName}" is already an alias of ${other?.name || 'another product'}` });
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /stats — dashboard summary stats
// =========================================================================
router.get('/stats', async (req, res, next) => {
  try {
    const [productStats] = await db('products_catalog')
      .where(req.techRole === 'admin' ? {} : { tech_selectable: true }).whereNull('merged_into_id').select(
      db.raw('COUNT(*) as total_products'),
      db.raw("COUNT(*) FILTER (WHERE needs_pricing = false) as priced"),
      db.raw("COUNT(*) FILTER (WHERE needs_pricing = true) as needs_price"),
      db.raw(`COUNT(*) FILTER (WHERE ${STOCK_RULES.get('in')}) as in_stock`),
      db.raw(`COUNT(*) FILTER (WHERE ${STOCK_RULES.get('low')}) as low_stock`),
      db.raw(`COUNT(*) FILTER (WHERE ${MISSING_DOCUMENTS_SQL}) as missing_documents`),
      db.raw("AVG(best_price) FILTER (WHERE best_price > 0) as avg_price"),
    );

    // A count that cannot be read is null, and the page shows it as unknown:
    // a zero would read as "nothing waiting" (metrics audit 2026-11-01).
    const countOrNull = async (label, read) => {
      try {
        return await read();
      } catch (err) {
        logger.warn(`[inventory] stats: ${label} count failed: ${err.message}`);
        return null;
      }
    };
    const approvalStats = await countOrNull('approvals', async () => (await db('price_approvals').select(
      db.raw("COUNT(*) FILTER (WHERE status = 'pending') as pending"),
      db.raw("COUNT(*) FILTER (WHERE status = 'approved') as approved"),
      db.raw("COUNT(*) FILTER (WHERE status = 'rejected') as rejected"),
    ))[0]);
    // Vendor price updates wait on the same screen, from their own table. If either read
    // fails the total is unknown, never the smaller number.
    const vendorUpdates = await countOrNull('vendor price updates', async () => (
      (await db('price_approval_events').where({ approval_status: 'pending' }).count('* as count'))[0].count
    ));
    // The badge counts what the Order tab's active queue lists: admins see the
    // whole active queue; technicians see only their own active asks.
    const restockOpen = await countOrNull('restock', async () => {
      const isAdmin = req.techRole === 'admin';
      const [requests, asks] = await Promise.all([
        countActiveRestockRequests(isAdmin ? {} : { createdBy: req.technicianId || null }),
        itemAsks.countOpenAsks(isAdmin ? {} : { technicianId: req.technicianId }),
      ]);
      return requests + asks;
    });

    // Technician projection (codex P2): only what their UI renders —
    // product totals, low stock, and open restock counts. Pricing averages
    // and the approval counts belong to hidden owner-only workspaces.
    if (req.techRole !== 'admin') {
      return res.json({
        products: {
          total: parseInt(productStats.total_products),
          // The pricing flag is owner-only (A17): no priced / needs-price split.
          priced: null,
          needsPrice: null,
          inStock: parseInt(productStats.in_stock || 0),
          lowStock: parseInt(productStats.low_stock || 0),
          missingDocuments: parseInt(productStats.missing_documents),
          avgPrice: null,
        },
        approvals: null,
        restockRequests: { open: restockOpen },
      });
    }
    res.json({
      products: {
        total: parseInt(productStats.total_products),
        priced: parseInt(productStats.priced),
        needsPrice: parseInt(productStats.needs_price),
        inStock: parseInt(productStats.in_stock || 0),
        lowStock: parseInt(productStats.low_stock || 0),
        missingDocuments: parseInt(productStats.missing_documents),
        avgPrice: productStats.avg_price,
      },
      approvals: approvalStats && vendorUpdates != null ? { pending: parseInt(approvalStats.pending || 0) + parseInt(vendorUpdates), approved: parseInt(approvalStats.approved || 0), rejected: parseInt(approvalStats.rejected || 0) } : null,
      restockRequests: { open: restockOpen },
    });
  } catch (err) { next(err); }
});

// GET /reorder-suggestions — suggested low-stock threshold + reorder amount
// for every active product (procurement/reorder-limit-suggestions.js). Read
// only; the Limits tab saves an accepted pair through PUT /:id like any
// hand edit. Owner-only (not in STAFF_INVENTORY_REQUEST).
router.get('/reorder-suggestions', async (req, res, next) => {
  try {
    const { buildReorderLimitSuggestions } = require('../services/procurement/reorder-limit-suggestions');
    res.json(await buildReorderLimitSuggestions());
  } catch (err) { next(err); }
});

// GET /waveguard-forecast — projected WaveGuard product demand from upcoming lawn appointments.
router.get('/waveguard-forecast', async (req, res, next) => {
  try {
    const forecast = await buildWaveGuardInventoryForecast({
      days: req.query.days || DEFAULT_FORECAST_DAYS,
      limit: req.query.limit || 150,
    });
    // Product totals for everyone; customer names only on the technician's own visits.
    res.json({ forecast: req.techRole === 'admin' ? forecast : await forecastForTechnician(forecast, { technicianId: req.technicianId }) });
  } catch (err) { next(err); }
});

// A technician's request may ask for at most this many standard packs.
const TECH_RESTOCK_MAX_PACKS = 20;

// The vendor and order number in this refusal are the owner's (owner 2026-10-03, "narrow").
function withoutOrderDetails(err) {
  if (err.code === 'auto_order_live') err.message = 'An order for this product is already out. Tell the office if you need it sooner.';
  throw err;
}

// POST /waveguard-forecast/:productId/restock-request — save projected demand.
router.post('/waveguard-forecast/:productId/restock-request', async (req, res, next) => {
  try {
    if (!(await db.schema.hasTable('product_restock_requests'))) return res.status(404).json({ error: 'Restock requests are not available' });
    const body = req.body || {};
    const isAdminCaller = req.techRole === 'admin';
    // A technician asks from a job card: the request names one of their own
    // current visits. The planning fields are the office forecast tool's and
    // are never read, the priority is fixed, and the request always dedupes
    // against the live one (codex #5683 r3, #5733 r2).
    if (!isAdminCaller) {
      const visitId = typeof body.scheduledServiceId === 'string' ? body.scheduledServiceId.trim() : '';
      const { technicianCurrentVisitFilter } = require('../services/technician-visit-scope');
      const owned = UUID_RE.test(visitId)
        ? await technicianCurrentVisitFilter(
          { techRole: 'technician', technicianId: req.technicianId },
          db('scheduled_services').where('scheduled_services.id', visitId),
        ).first('scheduled_services.id')
        : null;
      if (!owned) return res.status(403).json({ error: 'Restock requests are sent from one of your own visits' });
      // The details are the server's, not the phone's (codex #5733 r3): the
      // unit is the product's own, the reason names the product and the
      // visit, and the quantity is bounded by the product's standard order
      // (TECH_RESTOCK_MAX_PACKS packs). The product stays the technician's
      // choice: the job card's tank helper lets them pick any stocked product.
      const standard = await require('../services/job-card').standardOrderFor(req.params.productId, { dbh: db });
      if (!standard) return res.status(404).json({ error: 'Product not found' });
      if (standard.unavailable) return res.status(409).json({ error: 'This product cannot be ordered from the job card right now. Tell the office.', code: 'order_unavailable' });
      // The card's quantity is in the unit the card showed. A unit changed
      // since (an office unit fix) makes that number stale: refuse rather
      // than save it against the new unit. No unit sent = the standard order.
      const sentUnit = typeof body.unit === 'string' ? body.unit.trim().toLowerCase() : '';
      const currentUnit = standard.unit.trim().toLowerCase();
      if (sentUnit && sentUnit !== currentUnit) {
        return res.status(409).json({ error: 'This product changed since the job card loaded. Reopen the job card and try again.', code: 'order_unit_changed' });
      }
      const asked = Number(body.requestedQuantity);
      const quantity = sentUnit && asked > 0 ? Math.min(asked, standard.quantity * TECH_RESTOCK_MAX_PACKS) : standard.quantity;
      // The same ask as the Order screen's: one list, one office notice, one reply without office details.
      const result = await inventoryOperations.createRestockRequest(req.params.productId, {
        requestedQuantity: quantity, unit: standard.unit, priority: 'high', allowDuplicate: false,
        reason: `Job card: ${standard.name} (visit ${visitId.slice(0, 8)})`,
      }, { actorId: req.technicianId, actorName: req.technician?.name, source: 'tech_order_ask', notifyAdminOnTechAsk: true })
        .catch(withoutOrderDetails);
      return res.json(require('../services/inventory-order-sizes').formatOrderRequestResponse(result, { isAdmin: false, actorId: req.technicianId, productName: standard.name }));
    }
    const result = await inventoryOperations.createRestockRequest(req.params.productId, {
      requestedQuantity: body.requestedQuantity, unit: body.unit, reason: body.reason,
      priority: String(body.priority || 'high').toLowerCase(),
      allowDuplicate: body.allowDuplicate,
      neededBy: body.neededBy, targetStock: body.targetStock,
      forecastDays: body.forecastDays, committedDemand: body.committedDemand,
      projectedRemaining: body.projectedRemaining, firstShortDate: body.firstShortDate,
    }, { actorId: req.technicianId, actorName: req.technician?.name, source: 'waveguard_inventory_forecast' });
    res.json({ success: true, existing: result.existing, restockRequest: result.restockRequest });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    if (err.code === '23514') return res.status(400).json({ error: 'Invalid priority or request status' });
    next(err);
  }
});

// GET /missed-stock — finished visits' product lines that did not come off stock. Owner-only: it names customers.
router.get('/missed-stock', async (req, res, next) => {
  try {
    res.json(await require('../services/missed-stock').listMissedStock());
  } catch (err) { next(err); }
});

// GET /unit-review — products and forecast rows with inventory unit issues.
router.get('/unit-review', async (req, res, next) => {
  try {
    // The SHARED queue predicate from inventory-unit-review.js — the same
    // filter the sweep's digest count and dashboard-alerts run. r15: the
    // inline copy here used whereNull-only for missing and an exact
    // lower(...)='oz' for ambiguous, so 'Ounces' and whitespace-only units
    // were counted by the digest but never shown on this page.
    const { applyUnitReviewQueueFilter } = require('../services/inventory-unit-review');
    const products = await applyUnitReviewQueueFilter(db('products_catalog'))
      .select(
        'id',
        'name',
        'category',
        'subcategory',
        'formulation',
        'inventory_on_hand',
        'inventory_unit',
        'low_stock_threshold',
        'rate_unit',
        'unit_size_oz',
      )
      .orderBy('name')
      .limit(250);

    const forecast = await buildWaveGuardInventoryForecast({
      days: req.query.days || DEFAULT_FORECAST_DAYS,
      limit: req.query.limit || 150,
    }).catch((err) => ({ error: err.message, products: [] }));
    const forecastRows = (forecast.products || [])
      .filter((row) => row.status === 'unit_mismatch' || row.conversionConfidence === 'needs_review')
      .map((row) => ({
        productId: row.productId,
        productName: row.productName,
        inventoryUnit: row.inventoryUnit,
        demandUnit: row.demandUnit,
        unconvertedDemand: row.unconvertedDemand,
        unitMismatchCount: row.unitMismatchCount,
        appointments: row.mismatchAppointments || [],
      }));

    res.json({
      products: products.map(mapUnitReviewProduct),
      forecastRows,
      forecastError: forecast.error || null,
      counts: {
        products: products.length,
        forecastRows: forecastRows.length,
      },
    });
  } catch (err) { next(err); }
});

// POST /unit-review/:productId/fix — normalize a product inventory unit.
// Application logic lives in inventory-unit-review.js (shared with the
// nightly alias auto-fix sweep); behavior here is unchanged.
router.post('/unit-review/:productId/fix', async (req, res, next) => {
  try {
    const nextUnit = String(req.body?.inventoryUnit || '').trim();
    const convertExistingStock = req.body?.convertExistingStock !== false;
    assertSupportedInventoryUnit(nextUnit);

    const { product: updated } = await applyInventoryUnitFix({
      productId: req.params.productId,
      nextUnit,
      convertExistingStock,
      movementSource: 'inventory_unit_review_fix',
      adjustedBy: req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || null,
    });

    res.json({ success: true, product: mapProduct(updated) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// GET /restock-requests — product restock request queue.
// GET /restock-requests/:id/order-evidence — presigned URLs for the
// screenshots an order adapter uploaded (dry run, refusal, confirmation), so
// the owner can validate a dry run and staff can diagnose a parked request
// without S3 access (Codex #3853 r3 P2). Read-only; keys never leave the row.
router.get('/restock-requests/:id/order-evidence', async (req, res, next) => {
  try {
    if (!(await db.schema.hasTable('vendor_orders'))) return res.json({ screenshots: [] });
    const order = await db('vendor_orders').where({ restock_request_id: req.params.id }).orderBy('created_at', 'desc').first('id', 'status', 'evidence');
    const shots = restockMeta(order?.evidence).screenshots || {};
    const { getEvidenceUrl } = require('../services/seo/signup-evidence');
    const screenshots = [];
    for (const [label, key] of Object.entries(shots)) {
      if (!key) continue;
      const url = await getEvidenceUrl(key, { expiresIn: 3600 }).catch(() => null);
      if (url) screenshots.push({ label, url });
    }
    res.json({ orderId: order?.id || null, orderStatus: order?.status || null, screenshots });
  } catch (err) { next(err); }
});

// GET /order-catalog — the Order screen's product search (no prices, vendor names or SKUs, for either role).
router.get('/order-catalog', async (req, res, next) => {
  try {
    res.json(await require('../services/inventory-restock-queue').searchProductsForOrder({
      search: req.query.search,
      isAdmin: req.techRole === 'admin', actorId: req.technicianId || null,
    }));
  } catch (err) { next(err); }
});

// GET /photos — product pictures by id, and nothing else about a product (both roles). ?large=<picture name>: that one picture, large.
router.get('/photos', async (req, res, next) => {
  try {
    if (req.query.large) return res.json({ photo: largeProductPicture(req.query.large) });
    res.json({ photos: await productPhotos.allProductPhotos() });
  } catch (err) { next(err); }
});

// GET /order-cart — the open order list by store, with prices; /low adds what else is low (admin-only, read-only).
router.get('/order-cart', requireAdmin, async (req, res, next) => {
  try {
    const { techCartOrdersLive, readOfficeApprovals, readOfficeOrders } = require('../services/procurement/tech-cart');
    const cart = await require('../services/procurement/order-cart').buildOrderCart();
    const amazon = await require('../services/procurement/amazon-orders').readAmazonCarts();
    res.json({ ...cart, ...(techCartOrdersLive() ? { techs: await readOfficeApprovals() } : {}), ...await readOfficeOrders({ lines: cart.lines }), amazon });
  } catch (err) { next(err); }
});
router.get('/order-cart/low', requireAdmin, async (req, res, next) => {
  try {
    res.json(await require('../services/procurement/order-cart').currentCartSuggestions());
  } catch (err) { next(err); }
});

// The technician's own cart (services/procurement/tech-cart.js), behind GATE_TECH_CART_ORDERS. Each route acts on the
// signed-in technician's lines only; Approve and Decline are the office's.
const techCartRoute = (work, live = 'techCartOrdersLive') => async (req, res, next) => {
  try {
    const techCart = require('../services/procurement/tech-cart');
    if (!techCart[live]()) return res.status(404).json({ enabled: false });
    const requestIds = Array.isArray(req.body?.requestIds) ? req.body.requestIds : [];
    if (requestIds.length > 50 || !requestIds.every((id) => UUID_RE.test(id))) return res.status(400).json({ error: 'Invalid cart' });
    return res.json(await work(techCart, req, requestIds));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    return next(err);
  }
};
// The office's own Order, behind GATE_OFFICE_CART_ORDERS: asks the store for its total on one store's lines. Buys nothing.
router.post('/order-cart/order', requireAdmin, techCartRoute((techCart, req, requestIds) => techCart.orderOfficeCart({ requestIds, shownCents: req.body.shownCents, branchId: req.body.branchId }), 'officeCartOrdersLive'));
// Buy, the second tap, for the office's lines and a technician's: the store's own total, exactly as shown (buyQuote checks each cart's switch).
router.post('/order-cart/buy', requireAdmin, techCartRoute((techCart, req) => {
  if (!UUID_RE.test(req.body?.quoteId)) throw Object.assign(new Error('Invalid cart'), { statusCode: 400 });
  return techCart.buyQuote({ quoteId: req.body.quoteId, totalCents: req.body.totalCents, payCard: req.body.payCard, adminId: req.technicianId });
}, 'anyCartOrdersLive'));
// Amazon Business (services/procurement/amazon-orders.js), office only. start: Amazon's page to shop on, buys nothing. buy: sends one
// cart once, at the total shown; needs GATE_AMAZON_PUNCHOUT. remove and answer (was the unclear order there?) work with it off too.
const amazonRoute = (work) => async (req, res, next) => {
  try {
    if (req.params.id && !UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid cart' });
    return res.json(await work(require('../services/procurement/amazon-orders'), req));
  } catch (err) {
    return err.statusCode ? res.status(err.statusCode).json({ error: err.message, code: err.code }) : next(err);
  }
};
router.post('/amazon-carts/start', requireAdmin, amazonRoute((amazon, req) => amazon.startShopping({ adminId: req.technicianId })));
router.post('/amazon-carts/:id/buy', requireAdmin, amazonRoute((amazon, req) => amazon.buyCart({ cartId: req.params.id, totalCents: req.body.totalCents, adminId: req.technicianId })));
router.post('/amazon-carts/:id/remove', requireAdmin, amazonRoute((amazon, req) => amazon.removeCart({ cartId: req.params.id })));
router.post('/amazon-carts/:id/answer', requireAdmin, amazonRoute((amazon, req) => {
  if (typeof req.body.wentThrough !== 'boolean') throw Object.assign(new Error('Say if the order is on Amazon.'), { statusCode: 400 });
  return amazon.answerUnclear({ cartId: req.params.id, wentThrough: req.body.wentThrough, adminId: req.technicianId });
}));
router.get('/tech-cart', (req, res, next) => (require('../config/feature-gates').techCartOrdersLive() ? next() : res.json({ enabled: false })), techCartRoute((techCart, req) => techCart.readTechCart({ techId: req.technicianId })));
// A line in the technician's own cart is not an ask yet, so the office hears nothing.
router.post('/tech-cart/lines', techCartRoute((techCart, req) => require('../services/inventory-order-sizes').createOrderScreenRequest({
  db, inventoryOperations, withoutOrderDetails, body: req.body, isAdmin: false,
  actorId: req.technicianId, actorName: req.technician?.name, techSource: techCart.SOURCE_TECH_CART,
})));
router.post('/tech-cart/order', techCartRoute((techCart, req, requestIds) => techCart.orderCart({ requestIds, branchId: req.body.branchId, techId: req.technicianId, techName: req.technician?.name })));
router.post('/tech-cart/decide', requireAdmin, techCartRoute((techCart, req, requestIds) => techCart.decideCart({ requestIds, approve: req.body.approve === true, adminId: req.technicianId })));
router.post('/tech-cart/:id/count', techCartRoute((techCart, req) => techCart.changeTechLine({
  requestId: req.params.id, techId: req.technicianId, count: req.body?.count, sizeKey: req.body?.sizeKey, expectedQuantity: req.body?.expectedQuantity,
})));

router.get('/restock-requests', async (req, res, next) => {
  try {
    const isAdmin = req.techRole === 'admin';
    const queue = require('../services/inventory-restock-queue');
    const data = await queue.listRestockRequests({
      status: req.query.status || 'open', limit: req.query.limit,
      showSpend: isAdmin, officeDetail: isAdmin, requestId: req.query.requestId,
      ...(isAdmin ? {} : { createdBy: req.technicianId || null }),
    });
    if (isAdmin) {
      const byPortal = new Set(await require('../services/procurement/tech-cart').portalOrderIds(data.requests));
      data.requests = data.requests.map((r) => (byPortal.has(r.id) ? { ...r, portalOrders: true } : r));
    }
    if (req.query.includeUsual === '1') {
      data.usual = await queue.listUsualForOrder({ isAdmin, actorId: req.technicianId || null });
      if (!req.query.requestId) data.itemAsks = await itemAsks.listAsks({ isAdmin, technicianId: req.technicianId, status: req.query.status, askId: req.query.ask });
    }
    res.json(data);
  } catch (err) { next(err); }
});

// POST /restock-requests — the Order screen's Add (admin) and Ask (technician, no visit needed).
router.post('/restock-requests', async (req, res, next) => {
  try {
    const { createOrderScreenRequest } = require('../services/inventory-order-sizes');
    res.json(await createOrderScreenRequest({
      db, inventoryOperations, withoutOrderDetails, body: req.body || {},
      isAdmin: req.techRole === 'admin', actorId: req.technicianId || null, actorName: req.technician?.name || null,
    }));
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.details || {}) });
    }
    if (err.code === '23514') return res.status(400).json({ error: 'Invalid priority or request status' });
    next(err);
  }
});

// POST /item-asks — a technician asks for something that is not in Inventory or Equipment (multipart, up to 4 `photos`).
// Pinned to the signed-in technician. The office adds items itself, so an admin login is refused.
const itemAskRoute = (work) => async (req, res, next) => {
  try {
    res.json(await work(req));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    return next(err);
  }
};
const technicianOnly = (req, res, next) => (req.techRole === 'technician' ? next() : res.status(403).json({ error: 'Only a technician asks here.' }));
router.post('/item-asks', technicianOnly, require('../middleware/staff-chat-upload'),
  itemAskRoute((req) => itemAsks.createAsk({ login: req.technician, body: req.body, files: req.files })));
// POST /item-asks/:id/action — { action: bought | decline } (admin-only). Buys nothing.
router.post('/item-asks/:id/action', requireAdmin,
  itemAskRoute((req) => itemAsks.closeAsk({ id: req.params.id, action: req.body?.action, adminId: req.technicianId })));
// POST /item-lookups — { name, registration? } (admin-only): EPA's record for a new product. Adds nothing to the catalog.
router.post('/item-lookups', requireAdmin,
  itemAskRoute((req) => itemLookups.startLookup({ body: req.body, adminId: req.technicianId })));
// POST /item-finds — { kind, name, size?, registration? }; GET /item-finds/:id (admin-only): web pages and store prices for a new
// item, looked up by the office Mac. They are shown and never saved.
router.post('/item-finds', requireAdmin, itemAskRoute((req) => itemFinds.askForFinds({ body: req.body, adminId: req.technicianId })));
router.get('/item-finds/:id', requireAdmin, itemAskRoute((req) => itemFinds.readFinds(req.params.id)));

// POST /restock-requests/:id/action — update request status and optionally receive stock (admin-only).
router.post('/restock-requests/:id/action', requireAdmin, async (req, res, next) => {
  try {
    if (!(await db.schema.hasTable('product_restock_requests'))) return res.status(404).json({ error: 'Restock requests are not available' });
    const body = req.body || {};
    const action = String(body.action || '').toLowerCase();
    const result = await inventoryOperations.updateRestockRequest(req.params.id, {
      action, note: body.note, expectedQuantity: body.expectedQuantity,
      ...(action === 'receive' ? { quantity: body.quantity ?? undefined, unit: body.unit ?? undefined, confirm: body.confirm === true } : {}),
      ...(['receive', 'close_counted'].includes(action) && typeof body.confirmFingerprint === 'string' ? { confirmFingerprint: body.confirmFingerprint } : {}),
    }, { actorId: req.technicianId, source: 'restock_request_receive' });
    res.json({ success: true, request: result.request, ...(result.movement ? { movement: result.movement } : {}) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.details || {}) });
    next(err);
  }
});

// POST /restock-requests/:id/count — how many containers an open request asks for (admin-only). Nothing is ordered.
router.post('/restock-requests/:id/count', requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid restock request id' });
    const { count, sizeKey, expectedQuantity } = req.body || {};
    const result = await inventoryOperations.changeRestockCount(req.params.id, { count, sizeKey, expectedQuantity }, { actorId: req.technicianId });
    res.json({ success: true, request: result.request });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.details || {}) });
    next(err);
  }
});

// POST /restock-requests/:id/vendor-cancellation — the Restock tab's "Record
// vendor cancellation": after the office has cancelled a dispatched automatic
// order with the vendor, record it, so the request closes and a replacement can
// be ordered (services/procurement/order-revoke.js, the same rules as
// ops/agents/auto-order-revoke.js). Owner-only: STAFF_INVENTORY_REQUEST above
// does not list it. The body names the order the tab showed ({ orderId,
// version }; a changed order is a 409) and carries the operator's confirmation
// that the vendor cancelled it, because the record clears the way for a
// replacement order. Nothing is sent to the vendor.
router.post('/restock-requests/:id/vendor-cancellation', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.cancelledWithVendor !== true) {
      return res.status(400).json({ error: 'Confirm that the vendor has cancelled this order first.', code: 'not_confirmed' });
    }
    const result = await require('../services/procurement/order-revoke').recordVendorCancellation(req.params.id, {
      orderId: body.orderId, version: body.version, actorId: req.technicianId || null,
    });
    logger.info('restock vendor cancellation recorded', { requestId: req.params.id, orderId: body.orderId, technicianId: req.technicianId, requestStatus: result.requestStatus });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code || null });
    next(err);
  }
});

const SOLE_BUYER_RULE = 'While auto-reorder is on for an approved Sticker Mule item, the robot is the only buyer. Do not order approved items by hand on stickermule.com unless an alert explicitly confirms no vendor order is open and asks you to buy by hand, or you turn auto-reorder off first and confirm no in-flight or open Sticker Mule order exists on the Restock tab.';

// GET /auto-order-policy — read the DB-backed switch, approved items, and
// spend caps for history-total auto-reorder (Sticker Mule). Admin-only:
// explicit requireAdmin keeps the static route census strict alongside
// STAFF_INVENTORY_REQUEST. Catalog lookup failure degrades gracefully so the
// owner can still see the live switch and turn auto-reorder OFF.
router.get('/auto-order-policy', requireAdmin, async (req, res, next) => {
  try {
    const policySvc = require('../services/procurement/history-order-policy');
    const [policy, activeOrders] = await Promise.all([
      policySvc.readHistoryOrderPolicy(db),
      policySvc.listActiveHistoryOrders(db),
    ]);
    const { inFlightOrders = [], outstandingOrders = [] } = activeOrders || {};
    let items = [];
    let itemsLoadError = false;
    try {
      items = await policySvc.listEligibleHistoryItems(db);
    } catch (itemsErr) {
      itemsLoadError = true;
      logger.warn('history-total auto-order policy GET catalog lookup failed', {
        technicianId: req.technicianId || null,
        error: itemsErr.message,
      });
    }
    res.json({
      policy,
      items,
      ...(itemsLoadError ? { itemsLoadError: true } : {}),
      inFlightOrders,
      outstandingOrders,
      canEdit: ibFullAccess(req),
      soleBuyerRule: SOLE_BUYER_RULE,
    });
  } catch (err) {
    next(err);
  }
});

// PUT /auto-order-policy — atomically save the DB-backed Sticker Mule
// auto-reorder switch, approved items, and per-order/monthly spend limits.
// Owner-only (requireFullAccess): non-owner admins cannot enable purchases or
// raise spending caps. Serialized under CAPS_LOCK_KEY with expectedRevision.
router.put('/auto-order-policy', requireAdmin, requireFullAccess, async (req, res, next) => {
  try {
    const body = req.body || {};
    const policySvc = require('../services/procurement/history-order-policy');
    const saved = await policySvc.saveHistoryOrderPolicy(
      db,
      {
        enabled: body.enabled,
        approvedItems: body.approvedItems,
        maxPerOrderCents: body.maxPerOrderCents,
        maxMonthlyCents: body.maxMonthlyCents,
      },
      {
        actorId: req.technicianId || null,
        expectedRevision: body.expectedRevision,
        ipAddress: req.ip || null,
        userAgent: typeof req.get === 'function' ? (req.get('user-agent') || null) : null,
      }
    );
    const { policy, inFlightOrders = [], outstandingOrders = [] } = saved;
    let items = null;
    let itemsRefreshError = false;
    try {
      items = await policySvc.listEligibleHistoryItems(db);
    } catch (itemsErr) {
      itemsRefreshError = true;
      logger.warn('history-total auto-order policy saved but item catalog refresh failed', {
        technicianId: req.technicianId || null,
        revision: policy.revision,
        error: itemsErr.message,
      });
    }
    logger.info('history-total auto-order policy updated', {
      technicianId: req.technicianId || null,
      enabled: policy.enabled,
      revision: policy.revision,
      approvedCount: policy.approvedItems.length,
      inFlightCount: inFlightOrders.length,
      outstandingCount: outstandingOrders.length,
      itemsRefreshError,
    });
    res.json({
      policy,
      ...(items != null ? { items } : {}),
      ...(itemsRefreshError ? { itemsRefreshError: true } : {}),
      inFlightOrders,
      outstandingOrders,
      canEdit: true,
      soleBuyerRule: SOLE_BUYER_RULE,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        code: err.code || null,
        ...(err.currentRevision != null ? { currentRevision: err.currentRevision } : {}),
        ...(Array.isArray(err.ineligibleItems) ? { ineligibleItems: err.ineligibleItems } : {}),
        ...(Array.isArray(err.duplicateItems) ? { duplicateItems: err.duplicateItems } : {}),
      });
    }
    next(err);
  }
});

// ── Helper: per-oz price of a vendor_pricing row (null when size unknown) ──
// Rederives from the CURRENT price + quantity first: legacy approval paths
// update price/quantity without refreshing normalized_unit_price/price_per_oz,
// so the stored per-oz fields can be stale. Stored values are only trusted
// when the quantity cannot be parsed (nothing to validate against).
// Stored unit-cost → per-oz, honoring the ROW's unit_normalized (codex
// r22-push P0): normalized/landed unit prices are not always $/oz — a
// canonical 'lb' row stores $/lb, and treating it as $/oz inflates the
// scaled catalog price ~16x. Unknown/unconvertible units return null
// rather than a wrong number.
function storedUnitCostPerOz(value, unitNormalized) {
  const v = numberOrNull(value);
  if (v == null || v <= 0) return null;
  const ozPerUnit = convertToOz(1, String(unitNormalized || 'oz'));
  if (!ozPerUnit || ozPerUnit <= 0) return null;
  return v / ozPerUnit;
}

function vendorRowPricePerOz(row) {
  const oz = quantityToOz(row.quantity);
  // price_amount is the control-layer's authoritative column (the worker
  // and its migration read price_amount ?? price) — prefer it (r3-push P1).
  const price = numberOrNull(row.price_amount) ?? numberOrNull(row.price);
  if (oz && oz > 0 && price != null) return price / oz;
  // price_per_oz is per-oz BY NAME; normalized_unit_price converts via the
  // row's unit_normalized (r22-push P0).
  return storedUnitCostPerOz(row.normalized_unit_price, row.unit_normalized)
    ?? (numberOrNull(row.price_per_oz) > 0 ? numberOrNull(row.price_per_oz) : null);
}

// COGS whose unit contradicts the catalog's COMMITTED size semantics is
// invalid on EVERY path out of the recalculation (Codex #3974 r5 P1), not
// only after a successful measured scoring: costLineFromUsage and the plan
// engine read cost_per_unit first without checking needs_pricing, so a
// per-station figure left on a product now measured in ounces (or an $/oz
// figure on a product now counted) would be multiplied as usage cost. The
// reset keys on what the catalog says the product IS — measured
// (unit_size_oz or a measurable container) vs counted (a count container) —
// and leaves a product whose semantics are unknown (null container) alone.
// Returns the update fragment: { cost_per_unit: null, cost_unit: null } or {}.
function cogsResetFor(product, unitSizeOz) {
  const catalogIsMeasured = unitSizeOz > 0 || (quantityToOz(product?.container_size) || 0) > 0;
  const catalogIsCount = !catalogIsMeasured && !!parsePackCount(product?.container_size);
  const costUnit = product?.cost_unit ? String(product.cost_unit) : null;
  const costUnitIsCount = !!costUnit && parsePackCount(`1 ${costUnit}`) != null;
  const costUnitIsMeasured = !!costUnit && !costUnitIsCount && convertToOz(1, costUnit) != null;
  const contradicts = (catalogIsMeasured && costUnitIsCount) || (catalogIsCount && costUnitIsMeasured);
  return contradicts ? { cost_per_unit: null, cost_unit: null } : {};
}

// ── Shared vendor-row scoring (the ONE ranking basis) ──
// Used by recalcBestPrice (the canonical writer) AND the Intelligence Bar's
// compare_vendor_pricing / find_cheapest_vendor (Codex #3974 r1 P1: the IB
// fell back to raw pack price where this writer ranked per unit, so the two
// could name different winners). Three modes, chosen for the product:
//   'oz'    — any row has a per-oz basis: rank by landed per-oz, else sticker
//             per-oz (the r22 / landed contracts unchanged); a row that gives
//             no delivered price ranks on its sticker per-oz with shipping
//             added (deliveryShape);
//   'count' — no measured row, the catalog container reads as a count, and a
//             row's count noun is compatible with it: rank by landed per-UNIT
//             (landed total rebuilt from shipping/tax on the current price,
//             else price, / pack count — a $10/10 pack with $20
//             shipping must not beat a delivered $20/10 pack; a row that gives
//             no delivered price has shipping added the same way), persist
//             the sticker per-unit;
//   'raw'   — nothing scalable: rank by raw price (the r19 guard decides).
// `ranked` = the pool first, then the unrankable rows by raw price; each entry
// carries `rank` on the mode's basis (null when unrankable) for callers that
// report spreads.
// ── Delivered basis: the shipping to count for a row that gives no delivered price ──
// Owner 2026-11-21: compare "the lower price per oz, lb, g, etc, and we always
// should include shipping". A vendor_pricing row almost never says what
// shipping costs: the manual route stores null for a blank field, and on
// 2026-11-21 no row in production carried a shipping figure, so a seller with
// a cheaper sticker price took the catalog best price even when it lost once
// delivered. Such a row is now ranked on its CURRENT price plus shipping, so
// the catalog and the weekly price scan compare on ONE basis. Ranking only:
// the persisted best price stays the winner's sticker figure.
//
// deliveryShape is an ALLOW-LIST. Two row shapes get shipping added; every
// other row carries a statement of some kind about its delivered price and
// is ranked EXACTLY as before this rule existed ('stated'), so an unknown
// shape never gets a figure added.
//   'silent'   — the row says nothing: no shipping, tax, fee or rebate
//                figure, and no landed unit price (or one the manual route /
//                a seed wrote that repeats the sticker stored beside it).
//                It takes the vendor's rule from the price scan
//                (price-scan/shipping-rules.js).
//   'estimate' — the one statement is a shipping_estimate of 0 or more with
//                no landed unit price to hold it (a price snapshot's
//                estimate). It takes that estimate.
// A landed unit price a price REPORT carries is a delivered quote by the
// reporter's contract even when it equals the sticker (the listing ships
// free), so that row is 'stated'; a report with no landed figure is silent.
// The stored pair is kept to four decimals in the row's own unit
// (unit_normalized), so it is compared as stored, with one stored step of
// slack for a writer that rounded the half the other way.
const SELF_WRITTEN_SOURCES = new Set(['manual', 'manual_seed']);
const OTHER_DELIVERY_COLUMNS = ['shipping_cost', 'hazmat_fee_estimate', 'rebate_estimate'];
const STORED_UNIT_STEP = 0.0001;
// Tax exemption alone says nothing about shipping. Preserve all other checks,
// including stated free shipping and a landed quote different from the sticker.
function manualZeroTax(row) {
  if (numberOrNull(row.tax_rate) !== 0 || row.shipping_estimate != null || !manualCostsEnabled(row.source_type)) return false;
  const sticker = numberOrNull(row.price_amount) ?? numberOrNull(row.price);
  if (sticker == null) return false;
  const stored = row.landed_cost ?? row.manual_pack_total;
  if (stored != null && numberOrNull(stored) !== Math.round(manualTotal(sticker, 0, 0) * 100) / 100) return false;
  if (row.landed_unit_price == null) return true;
  const oz = quantityToOz(row.quantity);
  return row.unit_normalized === 'oz' && oz > 0
    && numberOrNull(row.landed_unit_price) === Math.round(sticker / oz * 10000) / 10000;
}
function deliveryShape(row) {
  if (OTHER_DELIVERY_COLUMNS.some((column) => row[column] != null)) return 'stated';
  if (row.tax_rate != null) return manualZeroTax(row) ? 'silent' : 'stated';
  if (row.shipping_estimate != null) {
    const estimate = numberOrNull(row.shipping_estimate);
    return row.landed_unit_price == null && estimate != null && estimate >= 0 ? 'estimate' : 'stated';
  }
  if (row.landed_unit_price == null) return 'silent';
  if (row.source_type != null && !SELF_WRITTEN_SOURCES.has(String(row.source_type))) return 'stated';
  const landed = numberOrNull(row.landed_unit_price);
  const sticker = numberOrNull(row.normalized_unit_price);
  return landed != null && sticker != null && Math.abs(landed - sticker) <= STORED_UNIT_STEP + 1e-9 ? 'silent' : 'stated';
}

// The shipping to add to a row's current price, as { amount, basis, note },
// or null: a 'stated' row, a row with no current price, and a silent row
// with no vendor identity (no vendor name and no listing URL, so no rule).
// basis 'estimated' is a labelled guess. A vendor rule that depends on facts
// the row does not carry (a free-over-threshold or weight-table rule: the
// catalog has no listing weight and no hazardous / oversize freight tag) is
// counted at its published amount and labelled an estimate; only an
// unconditional rule ('free', 'flat') is stated as firm.
const UNCONDITIONAL_RULES = new Set(['free', 'flat']);
function shippingToCount(row, price, shape) {
  if (!(price > 0)) return null;
  if (shape === 'estimate') return { amount: numberOrNull(row.shipping_estimate), basis: 'estimated', note: 'the row\'s own shipping estimate' };
  if (shape !== 'silent') return null;
  const vendorName = row.vendor_name ? String(row.vendor_name).trim() : '';
  const url = row.vendor_product_url ? String(row.vendor_product_url).trim() : '';
  if (!vendorName && !url) return null;
  const rule = shippingFor({ vendor: url ? { url } : {}, vendorName, price, quantity: row.quantity });
  const amount = Number(rule && rule.amount);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return { amount, basis: UNCONDITIONAL_RULES.has(rule.basis) ? rule.basis : 'estimated', note: rule.note || '' };
}

// A row's delivered basis: its shape, the shipping it is ranked with, and the
// factor that shipping puts on the row's sticker unit price (null: none added).
function deliveredBasis(row, price, ranked) {
  const shape = deliveryShape(row);
  const shipping = ranked ? shippingToCount(row, price, shape) : null;
  if (!shipping) return { shape, shipping, factor: null };
  const pack = manualCostsEnabled(row.source_type) ? manualTotal(price, shipping.amount, 0) : price + shipping.amount;
  return { shape, shipping, factor: pack / price };
}
// The per-ounce price with delivery in it: the sticker with shipping added,
// else a 'stated' row's own landed figure, else null (the row gives none).
function perOzWithDelivery(perOz, landedPerOz, { shape, factor }) {
  if (perOz == null) return null;
  if (factor != null) return perOz * factor;
  return shape === 'stated' ? landedPerOz : null;
}
// A count row's per-unit rank: the sticker with shipping added, else the row's
// own landed total over its pack count, else its per-item landed figure, else
// the sticker.
function perUnitRank(perUnit, factor, landedTotal, packCount, perItemLanded) {
  if (factor != null) return perUnit * factor;
  if (landedTotal > 0) return landedTotal / packCount;
  return perItemLanded ?? perUnit;
}

function validLandedParts(row) {
  const ship = row.shipping_cost == null ? null : numberOrNull(row.shipping_cost);
  const tax = row.tax_rate == null ? null : numberOrNull(row.tax_rate);
  if (ship != null && ship < 0) return null;
  if (tax != null && tax < 0) return null;
  if (ship == null && tax == null) return null;
  return { ship: ship || 0, tax: tax || 0 };
}

function measuredLandedPerOz(row, price, perOz) {
  const parts = validLandedParts(row);
  if (parts && price > 0) {
    const landed = vendorTotal(row, price, parts);
    if (landed > 0) {
      const oz = quantityToOz(row.quantity);
      if (oz > 0) return landed / oz;
      if (perOz > 0) return perOz * (landed / price);
    }
  }
  const landedCost = numberOrNull(row.landed_cost);
  const oz = quantityToOz(row.quantity);
  if (landedCost > 0 && oz > 0) return landedCost / oz;
  return storedUnitCostPerOz(row.landed_unit_price, row.unit_normalized);
}

function countRowFields(row, price, perOz, catalog) {
  const pack = perOz == null ? parsePackCount(row.quantity) : null;
  const countable = !!(pack && catalog && price != null && countUnitsCompatible(pack.unit, catalog.unit));
  if (!countable) return { pack, countable: false, landedTotal: null, perItemLanded: null, perUnit: null };
  const parts = validLandedParts(row);
  const landedTotal = parts ? vendorTotal(row, price, parts) : null;
  const rowUnitIsCount = !!row.unit_normalized && parsePackCount(`1 ${row.unit_normalized}`) != null;
  const rawLanded = numberOrNull(row.landed_unit_price);
  const perItemLanded = rowUnitIsCount && rawLanded > 0 ? rawLanded : null;
  return { pack, countable: true, landedTotal, perItemLanded, perUnit: price / pack.count };
}

function statedDeliveredFields(row, price, count, basis, landedPerOz, perOz) {
  const stated = basis.shape === 'stated';
  const parts = validLandedParts(row);
  const rawLanded = stated && parts && price != null ? vendorTotal(row, price, parts) : null;
  const statedPerOz = stated ? (landedPerOz ?? perOz) : perOz;
  let statedPerUnit = null;
  if (count.countable) {
    const deliveredUnit = count.landedTotal > 0 ? count.landedTotal / count.pack.count : (count.perItemLanded ?? count.perUnit);
    statedPerUnit = stated ? deliveredUnit : count.perUnit;
  }
  return { statedPerOz, statedPerUnit, statedPackTotal: rawLanded > 0 ? rawLanded : price };
}

function scoreSingleVendorRow(row, catalog) {
  const price = numberOrNull(row.price_amount) ?? numberOrNull(row.price);
  const perOz = vendorRowPricePerOz(row);
  const landedPerOz = measuredLandedPerOz(row, price, perOz);
  const count = countRowFields(row, price, perOz, catalog);
  const basis = deliveredBasis(row, price, perOz != null || count.countable);
  const deliveredPerOz = perOzWithDelivery(perOz, landedPerOz, basis);
  const { statedPerOz, statedPerUnit, statedPackTotal } = statedDeliveredFields(row, price, count, basis, landedPerOz, perOz);
  return {
    row,
    perOz,
    rankPerOz: deliveredPerOz ?? landedPerOz ?? perOz,
    deliveredPerOz,
    statedPerOz,
    perUnit: count.perUnit,
    rankPerUnit: count.countable ? perUnitRank(count.perUnit, basis.factor, count.landedTotal, count.pack.count, count.perItemLanded) : null,
    statedPerUnit,
    statedPackTotal,
    price,
    shipping: basis.shipping,
  };
}

function scoreVendorRows(rows, product) {
  const unitSizeOz = numberOrNull(product?.unit_size_oz);
  const catalog = unitSizeOz > 0 ? null : parsePackCount(product?.container_size);
  const scored = rows.map((row) => scoreSingleVendorRow(row, catalog));
  const sized = scored.filter((s) => s.perOz != null);
  const counted = sized.length ? [] : scored.filter((s) => s.perUnit != null);
  const mode = sized.length ? 'oz' : counted.length ? 'count' : 'raw';
  const pool = mode === 'oz' ? sized : mode === 'count' ? counted : scored.slice();
  const basis = mode === 'oz' ? 'rankPerOz' : mode === 'count' ? 'rankPerUnit' : 'statedPackTotal';
  pool.sort((a, b) => (a[basis] - b[basis]) || (a.price - b.price));
  for (const s of scored) s.rank = mode === 'raw' ? null : s[basis];
  const rest = scored.filter((s) => !pool.includes(s)).sort((a, b) => a.price - b.price);
  return { mode, pool, ranked: [...pool, ...rest], catalogCount: catalog ? catalog.count : null, catalogUnit: catalog && catalog.unit !== 'each' ? catalog.unit : null, unitSizeOz };
}

// ── Helper: recalculate best price for a product ──
// CONTRACT: products_catalog.best_price is the price of ONE container of the
// product's own unit_size_oz. Consumers divide best_price by unit_size_oz to
// get cost/oz (admin-dispatch cost_used, product-costing costLineFromUsage,
// price-sync priceMap, admin-equipment tank-mix costing). So the cheapest
// vendor is chosen PER OZ, and the winning per-oz price is scaled to the
// product's unit_size_oz before being persisted. Rows with no size info
// (no normalized price and an unparseable quantity) only compete on raw
// price when no sized row exists, and are persisted as the raw price.
async function recalcBestPrice(productId, dbc = db) {
  // Serialized per product (r3-push P1): concurrent approvals for
  // different vendors each read candidates before the other's write
  // commits, and the LAST catalog update could persist the more expensive
  // winner. A product-scoped advisory xact lock makes candidate read +
  // winner/flag writes one critical section; callers already inside a
  // transaction (legacy approval) take the lock on their own connection.
  if (dbc !== db) {
    await dbc.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(productId)]);
    const result = await recalcBestPriceLocked(productId, dbc);
    invalidatePricingCacheAfterCommit(dbc);
    return result;
  }
  const result = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(productId)]);
    return recalcBestPriceLocked(productId, trx);
  });
  invalidatePricingCacheAfterCommit(null);
  return result;
}

// The pricing engine's DB bridge caches pricing_config + the catalog-linked
// material costs for 60 s and nothing in the inventory write paths told it a
// best price moved, so an Admin V2 quote (property-lookup-v2's conditional
// sync) or an admin save could stamp an obsolete catalog-linked station cost
// into an estimate for up to a minute after an approval (codex #4313 r5 P1).
// Every best-price recalc — the one choke point for catalog price changes —
// invalidates the cache AFTER its transaction commits (an invalidation
// before commit could be consumed by a sync that still reads the old row).
function invalidatePricingCacheAfterCommit(trx) {
  const invalidate = () => {
    try {
      require('../services/pricing-engine/db-bridge').invalidatePricingConfigCache();
    } catch (_err) { /* the bridge is optional in some test harnesses */ }
  };
  if (trx && trx.executionPromise && typeof trx.executionPromise.then === 'function') {
    trx.executionPromise.then(invalidate, () => {});
    return;
  }
  invalidate();
}

async function recalcBestPriceLocked(productId, dbc) {
  // Eligibility mirrors the control-layer contract (see the review-queue
  // approve path): only active, approved/auto-approved, unexpired rows may
  // become the catalog best price — a pending or rejected scrape must never
  // feed best_price consumers. The control-layer migration backfilled all
  // legacy rows to approved/is_active=true, so this excludes nothing valid.
  // Eligibility (positivity, active, approval, expiry) is the shared
  // vendor-pricing-eligibility predicate — the auto-reorder sweep applies the
  // same one, so both read the same set of rows.
  const rows = await eligibleVendorPricing(dbc('vendor_pricing').where({ product_id: productId }))
    .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .select('vendor_pricing.*', 'vendors.name as vendor_name');
  const product = await dbc('products_catalog')
    .where({ id: productId })
    .select('unit_size_oz', 'best_price', 'container_size', 'inventory_unit', 'cost_per_unit', 'cost_unit')
    .first();
  const unitSizeOz = numberOrNull(product?.unit_size_oz);
  const cogsReset = cogsResetFor(product, unitSizeOz);
  if (!rows || !rows.length) {
    // No eligible (active, approved, unexpired) vendor price remains — the
    // previous winner must not keep feeding costing as if it were current.
    await dbc('products_catalog').where({ id: productId }).update({
      best_price: null,
      best_vendor: null,
      best_vendor_pricing_id: null,
      best_price_amount_cached: null,
      best_price_vendor_id_cached: null,
      best_price_updated_at: new Date(),
      best_price_status: 'no_valid_price',
      needs_pricing: true,
      ...cogsReset,
    });
    await dbc('vendor_pricing').where({ product_id: productId }).update({ is_best_price: false });
    return;
  }
  const { mode, pool, catalogCount } = scoreVendorRows(rows, product);
  const best = pool[0];
  const countScalable = mode === 'count';
  const scalable = (best.perOz != null && unitSizeOz > 0) || countScalable;
  // COUNT-BASED / unscalable products (codex r19-push P0, the HexPro 10x
  // COGS bug): when neither the winner nor the product yields a per-oz
  // conversion, the raw PACK price cannot be reconciled to the catalog's
  // unit semantics — an intentional per-unit price ($8.69/station) must
  // never be overwritten by the pack price ($86.94/10). Persist the raw
  // pack price only when the catalog has NOTHING (best_price null);
  // otherwise leave the catalog row untouched and keep the winner flags
  // in place as-is.
  if (!scalable && numberOrNull(product?.best_price) != null) {
    // …but never silently: the changed vendor price means the kept catalog
    // figure may be stale (r20-push P1). Flag it 'stale' (CHECK-constraint-legal) and clear the
    // winner flags so the pricing-engine bridge stops trusting the backing
    // row — displayed price preserved, silent consumption stopped.
    await dbc('products_catalog').where({ id: productId }).update({
      best_price_status: 'stale',
      needs_pricing: true,
      best_price_updated_at: new Date(),
      ...cogsReset,
    });
    await dbc('vendor_pricing').where({ product_id: productId }).update({ is_best_price: false });
    return;
  }
  // Persist stated delivered cost (including explicit shipping_cost / tax_rate /
  // stated landed_unit_price) so job COGS reflects real delivered spend instead
  // of stripping shipping back off; unverified heuristic estimates on 'silent'
  // rows stay ranking-only, and best_price_amount_cached stays raw sticker.
  // Use the same rounded pack for the container total and per-item job cost.
  if (best.shipping && manualCostsEnabled(best.row.source_type)) {
    const field = countScalable ? 'statedPerUnit' : 'statedPerOz';
    best[field] *= manualTotal(best.price, 0, 0) / best.price;
  }
  const bestPrice = countScalable
    ? catalogAmount(best, best.statedPerUnit * catalogCount)
    : scalable
      ? catalogAmount(best, best.statedPerOz * unitSizeOz)
      : best.statedPackTotal;
  const countCost = countScalable
    ? { cost_per_unit: Math.round(best.statedPerUnit * 10000) / 10000, cost_unit: 'each' }
    : cogsReset;

  // Update the control-layer backing/cache fields atomically with the winner:
  // the pricing-engine DB bridge only trusts best_price when
  // best_vendor_pricing_id references the (active, approved) winning row, so
  // leaving it pointed at the previous row would strand or misattribute the
  // price. best_price_amount_cached mirrors the persisted best_price.
  await dbc('products_catalog').where({ id: productId }).update({
    best_price: bestPrice,
    best_vendor: best.row.vendor_name,
    best_vendor_pricing_id: best.row.id,
    // The cache column is the winning row's RAW price_amount by the
    // control-layer migration's definition (r6-push P1) — never the
    // catalog-scaled figure; best_price stays the scaled costing value.
    best_price_amount_cached: best.price,
    best_price_vendor_id_cached: best.row.vendor_id,
    best_price_updated_at: new Date(),
    best_price_status: 'current',
    needs_pricing: false,
    ...countCost,
  });
  await dbc('vendor_pricing').where({ product_id: productId }).update({ is_best_price: false });
  await dbc('vendor_pricing').where({ id: best.row.id }).update({ is_best_price: true });
}

// products_catalog.post_application_watering — validated on every admin save.
// null / '' clears the rule (falls back to the derived default). An object (or
// JSON string) must pass validateRule; a rule sent without source / verified_*
// is stamped as an owner edit by the acting admin. Returns { skip } when the
// body does not mention the field, { error } for a 400, else { value } (the
// JSON text to store, or null).

// Audit an admin edit of the product's watering rule (a compliance field that
// completion snapshots freeze). No-op when the field was not in the request or
// did not change. Never throws: the row is already saved.
async function auditWateringRuleChange(req, product, wateringPatch, trx = null) {
  if (!wateringPatch || wateringPatch.skip) return;
  const before = product?.post_application_watering ?? null;
  const beforeText = before == null ? null : (typeof before === 'string' ? before : JSON.stringify(before));
  // Compare VALUES: Postgres returns JSONB with its own key order, so a
  // resubmitted identical rule must not read as a change.
  const parse = (text) => { try { return text == null ? null : JSON.parse(text); } catch { return text; } };
  if (require('util').isDeepStrictEqual(parse(beforeText), parse(wateringPatch.value ?? null))) return;
  // Inside a transaction the audit row is critical: a swallowed insert
  // failure would abort the Postgres transaction and lose the catalog save
  // while the route still returned 200, so the audit and the update commit
  // or roll back together. Outside a transaction (PATCH) a failed audit only
  // warns; the row is already saved.
  const { recordAuditEvent } = require('../services/audit-log');
  const event = (extra) => ({
      actor_type: 'technician',
      actor_id: req.technicianId || null,
      action: 'products_catalog.post_application_watering.updated',
      resource_type: 'products_catalog',
      resource_id: String(product.id),
      metadata: {
        product: product.name || null,
        before: beforeText ? JSON.parse(beforeText) : null,
        after: wateringPatch.value ? JSON.parse(wateringPatch.value) : null,
        actor_name: req.technician?.name || null,
      },
      trx,
      ...extra,
    });
  if (trx) return recordAuditEvent(event({ critical: true }));
  try {
    await recordAuditEvent(event({}));
  } catch (err) {
    logger?.warn?.(`[admin-inventory] watering-rule audit failed: ${err.message}`);
  }
}

function postApplicationWateringPatch(body, actor) {
  const raw = body?.postApplicationWatering;
  if (raw === undefined) return { skip: true };
  if (raw === null || raw === '') return { value: null };
  let candidate = raw;
  if (typeof candidate === 'string') {
    try { candidate = JSON.parse(candidate); } catch { return { error: 'postApplicationWatering must be valid JSON' }; }
  }
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    candidate = {
      ...candidate,
      source: candidate.source == null ? 'owner' : candidate.source,
      verified_at: candidate.verified_at == null ? new Date().toISOString() : candidate.verified_at,
      verified_by: candidate.verified_by == null ? (actor || null) : candidate.verified_by,
    };
  }
  const checked = validateRule(candidate);
  if (!checked.valid) return { error: `Invalid postApplicationWatering: ${checked.errors.join('; ')}` };
  return { value: JSON.stringify(checked.rule) };
}

// products_catalog.bid_list — an admin ticks a product to print it on the Bid kit product list under "Products proposed for bid
// work" (owner 2026-10-28). products_catalog.no_restock: left out of Running low. A real true or false only: anything else is a
// 400 before any write. Returns the columns to write, only for the fields the body names.
const PRODUCT_FLAGS = [['bidList', 'bid_list'], ['noRestock', 'no_restock']];
function flagPatch(body) {
  const sent = PRODUCT_FLAGS.filter(([field]) => body[field] !== undefined);
  const wrong = sent.find(([field]) => typeof body[field] !== 'boolean');
  if (wrong) throw Object.assign(new Error(`Invalid ${wrong[0]}: must be true or false`), { statusCode: 400, isOperational: true });
  return Object.fromEntries(sent.map(([field, column]) => [column, body[field]]));
}

// products_catalog.mow_hold_days — the days the product LABEL says to hold off
// mowing after an application. Validated on every admin save: an integer 1..14
// (a whole-number string is accepted), or null / '' to clear. Anything else is a
// 400 before any write. Returns { skip } when the body does not mention the
// field, { error } for a 400, else { value } (an integer, or null).
function mowHoldDaysPatch(body) {
  const raw = body?.mowHoldDays;
  if (raw === undefined) return { skip: true };
  if (raw === null || raw === '') return { value: null };
  const n = typeof raw === 'string' && /^\d{1,3}$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 14) {
    return { error: 'Invalid mowHoldDays: must be a whole number of days from 1 to 14, or null to clear' };
  }
  return { value: n };
}

// Audit an admin edit of the product's label mow hold (a customer-facing claim
// that completion snapshots freeze), same posture as auditWateringRuleChange:
// no-op when the field was not in the request or did not change; critical
// inside a transaction so the audit and the save commit or roll back together.
async function auditMowHoldDaysChange(req, product, mowHoldPatch, trx = null) {
  if (!mowHoldPatch || mowHoldPatch.skip) return;
  const before = product?.mow_hold_days == null ? null : Number(product.mow_hold_days);
  const after = mowHoldPatch.value ?? null;
  if (before === after) return;
  const { recordAuditEvent } = require('../services/audit-log');
  const event = (extra) => ({
    actor_type: 'technician',
    actor_id: req.technicianId || null,
    action: 'products_catalog.mow_hold_days.updated',
    resource_type: 'products_catalog',
    resource_id: String(product.id),
    metadata: {
      product: product.name || null,
      before,
      after,
      actor_name: req.technician?.name || null,
    },
    trx,
    ...extra,
  });
  if (trx) return recordAuditEvent(event({ critical: true }));
  try {
    await recordAuditEvent(event({}));
  } catch (err) {
    logger?.warn?.(`[admin-inventory] mow-hold audit failed: ${err.message}`);
  }
}

// A finished visit copies the ingredient into service_products.active_ingredient, which holds this many characters.
const INGREDIENT_MAX = 100;
const TOO_LONG = `The active ingredient can be up to ${INGREDIENT_MAX} characters, so it fits on a visit record.`;
const tooLong = (body) => String(body?.activeIngredient || '').length > INGREDIENT_MAX;
const ingredientFits = (req, res, next) => (tooLong(req.body) ? res.status(400).json({ error: TOO_LONG }) : next());
router.put('/:id', ingredientFits);

// POST / — create a new product
router.post('/', async (req, res, next) => {
  if (tooLong(req.body)) return res.status(400).json({ error: TOO_LONG });
  try {
    const {
      name,
      category,
      subcategory,
      activeIngredient,
      epaRegNumber,
      formulation,
      moaGroup,
      defaultUnit,
      unitSize,
      inventoryOnHand,
      inventoryUnit,
      lowStockThreshold,
    } = req.body;
    if (!name) return res.status(400).json({ error: 'Product name is required' });
    const initialStock = numberOrNull(inventoryOnHand);
    const lowStock = numberOrNull(lowStockThreshold);
    if ((initialStock != null || lowStock != null) && !inventoryUnit) {
      return res.status(400).json({ error: 'Inventory unit is required when stock values are set' });
    }
    assertSupportedInventoryUnit(inventoryUnit);

    const found = await itemLookups.fieldsFromLookup({ lookupId: req.body.lookupId, epaUnknown: req.body.epaUnknown, name, epaRegNumber });
    const product = await itemAsks.addForAsk(req.body.itemAskId, 'product', (trx) => inventoryOperations.createCatalogProduct({
      name, category, subcategory, activeIngredient, epaRegNumber, formulation, moaGroup,
      defaultUnit, unitSize, inventoryOnHand, inventoryUnit, lowStockThreshold, ...found,
    }, { trx, actorId: req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || null }));
    if (!product) return res.status(409).json({ error: 'An active product with this name already exists' });

    res.status(201).json(product);
  } catch (err) { next(err); }
});

// Records a product delete would drop (stock movements, restock requests and
// usage lines cascade) or leave without a product (the rest are set to null).
// The opening count written with a new product is not history, so a product
// added by mistake can still go. The server sets that source on create only;
// the reason beside it can be typed by anyone who adjusts stock.
const isNotOpeningStock = (q) => q.whereRaw("COALESCE(metadata->>'source', '') <> 'admin_product_create'");
const PRODUCT_RECORDS = [
  ['product_inventory_movements', 'stock movements', isNotOpeningStock],
  ['service_products', 'service records'],
  ['lawn_protocol_product_actuals', 'service records'],
  ['property_nutrient_ledger', 'service records'],
  ['service_product_usage', 'product usage lines'],
  ['lawn_protocol_products', 'lawn protocols'],
  ['service_outline_packet_products', 'service outlines'],
  ['product_restock_requests', 'restock requests'],
  ['purchase_receipt_lines', 'purchase receipts'],
];
async function productRecordLabels(trx, productId) {
  const labels = new Set();
  for (const [table, label, only = () => {}] of PRODUCT_RECORDS) {
    if (await trx(table).where({ product_id: productId }).modify(only).first('id')) labels.add(label);
  }
  return [...labels];
}

// DELETE /:id — delete a product that has no records yet. Its vendor prices
// go with it (the foreign key cascades), in the one transaction.
router.delete('/:id', async (req, res, next) => {
  try {
    const refusal = await db.transaction(async (trx) => {
      const product = await trx('products_catalog').where({ id: req.params.id }).forUpdate().first('id', 'name');
      if (!product) return { status: 404, error: 'Product not found' };
      const labels = await productRecordLabels(trx, product.id);
      if (labels.length) {
        return { status: 409, error: `${product.name} has ${new Intl.ListFormat('en').format(labels)}. Deleting it would lose them, so it was not deleted.` };
      }
      await trx('products_catalog').where({ id: product.id }).del();
      return null;
    });
    if (refusal) return res.status(refusal.status).json({ error: refusal.error });
    res.json({ success: true });
  } catch (err) {
    // A record table that blocks the delete itself (label limits, application history).
    if (err.code === '23503') return res.status(409).json({ error: 'Other saved records use this product, so it was not deleted.' });
    next(err);
  }
});

// =========================================================================
// PUT /service-usage/:id — update a service product usage mapping
// (MUST be before PUT /:id to avoid Express param catch)
// =========================================================================
router.put('/service-usage/:id', async (req, res, next) => {
  try {
    const { productId, usageAmount, usageUnit, usagePer1000sf, isPrimary, notes } = req.body;
    const upd = { updated_at: new Date() };
    if (productId !== undefined) upd.product_id = productId;
    if (usageAmount !== undefined) upd.usage_amount = nonNegativeOrNull(usageAmount, 'Amount');
    if (usageUnit !== undefined) upd.usage_unit = usageUnit;
    if (usagePer1000sf !== undefined) upd.usage_per_1000sf = nonNegativeOrNull(usagePer1000sf, 'Per 1000 sf');
    if (isPrimary !== undefined) upd.is_primary = isPrimary;
    if (notes !== undefined) upd.notes = notes;

    const saved = await db('service_product_usage').where({ id: req.params.id }).update(upd);
    if (!saved) return res.status(404).json({ error: 'This product usage line was removed. Reload the tab.' });
    res.json({ success: true });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// =========================================================================
// PUT /:id — update product fields (inline editing)
// =========================================================================
// Auto-reorder + per-completion consumable fields of PUT /:id (supplies
// lane), validated as one stage: the vendor must exist; quantities are
// non-negative numbers or null (blank clears — a typo must never silently
// disable auto-reorder by becoming null); service lines are detectServiceLine
// ids, null = every line. Rejections throw statusCode 400.
function badRequest(message) { const err = new Error(message); err.statusCode = 400; throw err; }
function nonNegativeOrNull(raw, label) {
  if (raw == null || raw === '') return null;
  const n = numberOrNull(raw);
  if (n == null || n < 0) badRequest(`${label} must be a number zero or more`);
  return n;
}
function serviceLinesOrNull(raw) {
  if (raw == null) return null;
  const { SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');
  if (!Array.isArray(raw) || raw.some((l) => !SERVICE_LINE_IDS.includes(l))) badRequest(`Service lines must be a list of: ${SERVICE_LINE_IDS.join(', ')}`);
  return JSON.stringify([...new Set(raw)]);
}
async function existingVendorIdOrNull(raw) {
  const vendorId = raw || null;
  if (vendorId && !(await db('vendors').where({ id: vendorId }).first().catch(() => null))) badRequest('Auto-reorder vendor not found');
  return vendorId;
}
const AUTO_REORDER_FIELDS = [
  ['autoReorderEnabled', 'auto_reorder_enabled', (v) => v === true],
  ['reorderQuantity', 'reorder_quantity', (v) => nonNegativeOrNull(v, 'Reorder quantity')],
  ['perCompletionUsage', 'per_completion_usage', (v) => nonNegativeOrNull(v, 'Per-visit usage')],
  ['perCompletionServiceLines', 'per_completion_service_lines', serviceLinesOrNull],
  ['autoReorderVendorId', 'auto_reorder_vendor_id', existingVendorIdOrNull],
  // Not a reorder field, but saved the same way: checked first, blank clears.
  ['labelUrl', 'label_url', (v) => documentLink(v, 'Label')],
  ['sdsUrl', 'sds_url', (v) => documentLink(v, 'Safety sheet')],
];
async function autoReorderPatch(body) {
  const upd = {};
  for (const [field, column, parse] of AUTO_REORDER_FIELDS) {
    if (body[field] !== undefined) upd[column] = await parse(body[field]);
  }
  return upd;
}

// Limits tab: suggested limits are worked out in one stock unit. A save that
// names expectedInventoryUnit is refused (409) when the product's unit is no
// longer that unit. Returns the error to throw, or null.
function expectedUnitConflict(body, unit) {
  if (body.expectedInventoryUnit === undefined) return null;
  if (normalizeInventoryUnit(body.expectedInventoryUnit || '') === normalizeInventoryUnit(unit || '')) return null;
  const err = new Error(`Stock unit is now ${unit || 'unset'}, not ${body.expectedInventoryUnit || 'unset'}; refresh the suggested limits`);
  err.statusCode = 409;
  return err;
}

router.put('/:id', async (req, res, next) => {
  try {
    const product = await db('products_catalog').where({ id: req.params.id }).first();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const allowed = {
      name: 'name', displayName: 'display_name', category: 'category', subcategory: 'subcategory',
      activeIngredient: 'active_ingredient', moaGroup: 'moa_group',
      containerSize: 'container_size', formulation: 'formulation',
      defaultUnit: 'default_unit', defaultRate: 'default_rate', sku: 'sku',
      unitSizeOz: 'unit_size_oz', unitType: 'unit_type',
      signalWord: 'signal_word', reiHours: 'rei_hours',
      rainFreeHours: 'rain_free_hours', minTempF: 'min_temp_f', maxTempF: 'max_temp_f',
      maxWindMph: 'max_wind_mph', dilutionRate: 'dilution_rate',
      mixingInstructions: 'mixing_instructions', ppeRequired: 'ppe_required',
      restrictedUse: 'restricted_use', maximumAnnualRate: 'maximum_annual_rate',
      reapplicationIntervalDays: 'reapplication_interval_days',
      pollinatorPrecautions: 'pollinator_precautions', aquaticBufferFt: 'aquatic_buffer_ft',
      compatibilityNotes: 'compatibility_notes', epaRegNumber: 'epa_reg_number',
      monthlyUsageEstimate: 'monthly_usage_estimate',
      // Product Registry — customer-facing content + visibility
      customerVisibility: 'customer_visibility',
      contentStatus: 'content_status',
      commonName: 'common_name',
      publicSummary: 'public_summary',
      portalSummary: 'portal_summary',
      customerSafetySummary: 'customer_safety_summary',
      petKidGuidanceText: 'pet_kid_guidance_text',
      targetPests: 'target_pests',
      applicationZones: 'application_zones',
    };

    const upd = { updated_at: new Date() };
    for (const [camel, snake] of Object.entries(allowed)) {
      if (req.body[camel] !== undefined) upd[snake] = req.body[camel];
    }
    const wateringPatch = postApplicationWateringPatch(
      req.body,
      req.technician?.name || req.technicianId || null,
    );
    if (wateringPatch.error) return res.status(400).json({ error: wateringPatch.error });
    if (!wateringPatch.skip) upd.post_application_watering = wateringPatch.value;
    const mowHoldPatch = mowHoldDaysPatch(req.body);
    if (mowHoldPatch.error) return res.status(400).json({ error: mowHoldPatch.error });
    if (!mowHoldPatch.skip) upd.mow_hold_days = mowHoldPatch.value;
    Object.assign(upd, flagPatch(req.body));
    // The inline editor sends containerSize alone, and scoreVendorRows treats
    // a positive unit_size_oz as authoritative (Codex #3974 r3 P1): a
    // container edit without an explicit unitSizeOz re-derives it from the
    // new size — the ounces of a measurable size, null for a count size, so
    // "64 oz" → "32 oz" scales to 32 and "12 count" enters count mode.
    if (upd.container_size !== undefined && req.body.unitSizeOz === undefined) upd.unit_size_oz = quantityToOz(upd.container_size);
    // Checked before the unit validation below, so a unit cleared since the
    // report loaded answers 409 (reload), not 400.
    const unitConflict = expectedUnitConflict(req.body, product.inventory_unit || null);
    if (unitConflict) return res.status(409).json({ error: unitConflict.message });
    const nextStock = req.body.inventoryOnHand !== undefined
      ? numberOrNull(req.body.inventoryOnHand)
      : numberOrNull(product.inventory_on_hand);
    const nextThreshold = req.body.lowStockThreshold !== undefined
      ? numberOrNull(req.body.lowStockThreshold)
      : numberOrNull(product.low_stock_threshold);
    const nextUnit = req.body.inventoryUnit !== undefined
      ? req.body.inventoryUnit || null
      : product.inventory_unit || null;
    if ((nextStock != null || nextThreshold != null) && !nextUnit) {
      return res.status(400).json({ error: 'Inventory unit is required when stock values are set' });
    }
    assertSupportedInventoryUnit(nextUnit);

    if (req.body.inventoryUnit !== undefined) upd.inventory_unit = nextUnit;
    if (req.body.lowStockThreshold !== undefined) upd.low_stock_threshold = nextThreshold;

    Object.assign(upd, await autoReorderPatch(req.body));
    // Which service lines apply this product (null = not tagged); same ids as
    // the per-visit consumable lines.
    if (req.body.serviceLines !== undefined) upd.service_lines = serviceLinesOrNull(req.body.serviceLines);

    const sizeInPayload = upd.container_size !== undefined || upd.unit_size_oz !== undefined;
    const updated = await db.transaction(async (trx) => {
      // A size edit recalculates INSIDE this transaction (Codex #3974 r4 P1):
      // a recalculation that failed after the size committed would leave
      // best_price scaled to the old size, and a retry of the same edit sees
      // no change. The product-scoped advisory lock is taken BEFORE the row
      // lock — the same order the pricing writers use (advisory → row) — so
      // the two cannot deadlock; recalcBestPrice re-takes it on this
      // connection (xact advisory locks are re-entrant).
      if (sizeInPayload) await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(req.params.id)]);
      const locked = await trx('products_catalog').where({ id: req.params.id }).forUpdate().first();
      if (!locked) {
        const err = new Error('Product not found');
        err.statusCode = 404;
        throw err;
      }
      const stockBefore = numberOrNull(locked.inventory_on_hand);
      const stockChanged = req.body.inventoryOnHand !== undefined && stockBefore !== nextStock;
      const currentUnit = locked.inventory_unit || null;
      // Limits tab: re-checked on the locked row (see expectedUnitConflict).
      const lockedUnitConflict = expectedUnitConflict(req.body, currentUnit);
      if (lockedUnitConflict) throw lockedUnitConflict;
      if (nextStock != null && currentUnit && nextUnit && normalizeInventoryUnit(currentUnit) !== normalizeInventoryUnit(nextUnit)) {
        const err = new Error(`Inventory unit must stay ${currentUnit} when editing stock; use a manual adjustment after normalizing units`);
        err.statusCode = 400;
        throw err;
      }
      const movementUnit = nextUnit || currentUnit;
      if (stockChanged && !movementUnit) {
        const err = new Error('Inventory unit is required when stock changes');
        err.statusCode = 400;
        throw err;
      }

      if (stockChanged) {
        assertStockEditStart(req.body, stockBefore);
        upd.inventory_on_hand = nextStock;
        upd.inventory_unit = nextUnit;
      }

      // The size decision is taken on the row this write actually replaces
      // (Codex #3974 r2 P1): two overlapping edits each compared against
      // their own pre-transaction snapshot could skip the recalculation for
      // a change that did commit.
      const lockedSizeChanged = (upd.container_size !== undefined && (upd.container_size || null) !== (locked.container_size || null))
        || (upd.unit_size_oz !== undefined && numberOrNull(upd.unit_size_oz) !== numberOrNull(locked.unit_size_oz));
      await trx('products_catalog').where({ id: req.params.id }).update(upd);
      await auditWateringRuleChange(req, locked, wateringPatch, trx);
      await auditMowHoldDaysChange(req, locked, mowHoldPatch, trx);
      if (stockChanged) {
        const before = stockBefore || 0;
        const after = nextStock || 0;
        await trx('product_inventory_movements').insert({
          product_id: req.params.id,
          movement_type: 'correction',
          quantity: Number((after - before).toFixed(4)),
          unit: movementUnit,
          stock_before: before,
          stock_after: after,
          metadata: {
            source: 'admin_inline_stock_edit',
            reason: 'Inline product stock edit',
            delta: Number((after - before).toFixed(4)),
            adjustedBy: req.adminUser?.id || req.adminUser?.email || req.adminUser?.name || null,
          },
        });
        // A count back to zero or above closes the product's open shortfall alert.
        await inventoryOperations.clearStockShortfallAlert(trx, req.params.id, after, movementUnit);
      }
      // A changed catalog size changes how vendor rows scale (per-oz size or
      // count) — recalculate so the fix lands without an operator re-saving
      // a vendor price (Codex #3974 r1 P2), in this transaction (r4 P1).
      if (lockedSizeChanged) await recalcBestPrice(req.params.id, trx);
      return trx('products_catalog').where({ id: req.params.id }).first();
    });
    // Any product edit can change the catalog IDENTITY the pricing engine's
    // links match on (name, container_size, active, needs_pricing) without
    // touching best_price, so the bridge cache is invalidated here too, after
    // the transaction committed (codex #4313 r9 P1).
    invalidatePricingCacheAfterCommit(null);
    res.json({ success: true, product: updated });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A price may arrive as a number or a strictly numeric string ("42.50" —
// the old loop accepted it and Postgres coerced it); anything else is null.
// Bounded to the decimal(10,2) price columns (Codex r20 on #4884).
function priceResultNumber(price) {
  const n = typeof price === 'number' ? price
    : (typeof price === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(price) ? Number(price) : NaN);
  return Number.isFinite(n) && n > 0 && n < 1e8 ? n : null;
}

// The requested vendor a result names (trimmed, any case), or undefined. The
// prompt lists the vendors to check, and an approval needs the vendor's id.
function findPriceVendor(vendors, name) {
  if (typeof name !== 'string' || !name.trim()) return undefined;
  const key = name.trim().toLowerCase();
  return (vendors || []).find((v) => String(v.name || '').trim().toLowerCase() === key);
}

// One parse of a web-search price result, shared by both approval loops and
// their ledger checks: a requested vendor and a real price are required (an
// invented or misspelled vendor can never become an approval — Codex r14 on
// #4884); quantity, url and notes are optional and cleaned so they cannot
// fail the insert. Returns { vendor, price, quantity, url, notes } or null.
function parsePriceResult(r, vendors) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const vendor = findPriceVendor(vendors, r.vendor);
  const price = priceResultNumber(r.price);
  if (!vendor || price === null) return null;
  const quantity = typeof r.quantity === 'number' && Number.isFinite(r.quantity) ? String(r.quantity)
    : (typeof r.quantity === 'string' && r.quantity.trim() ? r.quantity.trim() : null);
  const url = typeof r.url === 'string' && /^https?:\/\/\S+$/i.test(r.url.trim()) ? r.url.trim() : null;
  // price_approvals.new_quantity is varchar(50) and source_url varchar(500):
  // a longer value failed the approval insert after the call was accepted
  // (Codex r20 on #4884), so the result is not usable as given.
  if ((quantity && quantity.length > 50) || (url && url.length > 500)) return null;
  const notes = typeof r.notes === 'string' ? r.notes.trim() : '';
  return { vendor, price, quantity, url, notes, pricePerOz: priceResultNumber(r.pricePerOz) };
}

// One read of a whole price-lookup reply, shared by both endpoints: only
// parsed, usable results are queued, returned to the caller, or named as the
// cheapest vendor — a mixed batch used to hand its invented or malformed
// members back unfiltered (Codex r15 on #4884). `complete` is false when
// `results` is missing or any member is unusable, so a partial answer fails
// the row; an explicit [] ("nothing found") is complete.
function readPriceLookupReply(parsed, vendors) {
  const raw = parsed && typeof parsed === 'object' && Array.isArray(parsed.results) ? parsed.results : null;
  const usable = (raw || []).map((r) => parsePriceResult(r, vendors)).filter(Boolean);
  const cheapest = findPriceVendor(usable.map((u) => u.vendor), parsed?.cheapest);
  return {
    complete: raw !== null && usable.length === raw.length,
    usable,
    results: usable.map((u) => ({ vendor: u.vendor.name, price: u.price, quantity: u.quantity, url: u.url, pricePerOz: u.pricePerOz, notes: u.notes || null })),
    cheapest: cheapest ? cheapest.name : null,
    summary: typeof parsed?.summary === 'string' ? parsed.summary.trim() : '',
  };
}

// =========================================================================
// POST /ai-price-lookup — AI agent: search vendor prices for a product
// =========================================================================
router.post('/ai-price-lookup', async (req, res, next) => {
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'AI not configured — set ANTHROPIC_API_KEY' });

    const { productId, productName, containerSize, vendors: vendorFilter } = req.body;
    if (!productName) return res.status(400).json({ error: 'productName required' });

    // Get active vendors
    let vendors = await db('vendors').where({ active: true }).select('id', 'name', 'website', 'type');
    if (vendorFilter && vendorFilter.length) {
      vendors = vendors.filter(v => vendorFilter.includes(v.id));
    }

    const vendorList = vendors.map(v => `${v.name} (${v.website || 'no site'})`).join(', ');

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    const prompt = `You are a procurement research agent for a pest control and lawn care company. Your task is to find the current best prices for a specific product across multiple vendors.

PRODUCT: ${productName}
CONTAINER SIZE: ${containerSize || 'standard size'}
VENDORS TO CHECK: ${vendorList}

INSTRUCTIONS:
1. Search for the exact product name on vendor websites. Include the container size in your search.
2. For each vendor where you find a price, record: vendor name, price, container size/quantity, and source URL.
3. Normalize all prices to price-per-oz for liquid products or price-per-lb for granular/dry products.
4. If you can't find an exact match, note it but don't guess prices.

RESPOND WITH ONLY valid JSON (no markdown fences, no preamble):
{
  "product": "${productName}",
  "results": [
    {
      "vendor": "Vendor Name",
      "price": 99.99,
      "quantity": "32 oz",
      "url": "https://...",
      "pricePerOz": 3.12,
      "notes": "any relevant notes"
    }
  ],
  "cheapest": "Vendor Name",
  "summary": "Brief summary of findings"
}`;

    const msg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => anthropic.messages.create({
      model: MODELS.FLAGSHIP,
      ...anthropicEffortConfig(MODELS.FLAGSHIP),
      max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 2000),
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      messages: [{ role: 'user', content: prompt }],
    }), { laneId: 'inventory_research' });

    // Extract text from response (may have multiple content blocks from tool use)
    let responseText = '';
    for (const block of msg.content) {
      if (block.type === 'text') responseText += block.text;
    }

    // Handle tool use loop — keep going until we get a final text response
    let currentMsg = msg;
    let loopCount = 0;
    while (currentMsg.stop_reason === 'tool_use' && loopCount < 10) {
      loopCount++;
      const toolUseBlocks = currentMsg.content.filter(b => b.type === 'tool_use');
      const toolResults = toolUseBlocks.map(tb => ({
        type: 'tool_result',
        tool_use_id: tb.id,
        content: 'Search completed. Continue analyzing results and provide your final JSON response.',
      }));

      currentMsg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => anthropic.messages.create({
        model: MODELS.FLAGSHIP,
        ...anthropicEffortConfig(MODELS.FLAGSHIP),
        max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 2000),
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [
          { role: 'user', content: prompt },
          { role: 'assistant', content: currentMsg.content },
          { role: 'user', content: toolResults },
        ],
      }), { laneId: 'inventory_research' });

      for (const block of currentMsg.content) {
        if (block.type === 'text') responseText += block.text;
      }
    }

    // Still asking for tools at the cap: the model never gave its answer.
    const exhausted = currentMsg.stop_reason === 'tool_use';
    if (exhausted) ledgerCallRejected(currentMsg, 'tool_loop_exhausted');

    // Parse the JSON response
    let parsed;
    try {
      const clean = responseText.replace(/```json|```/g, '').trim();
      // Find the JSON object in the response
      const jsonMatch = clean.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : clean);
    } catch (parseErr) {
      if (!exhausted) ledgerCallRejected(currentMsg, 'invalid_json');
      logger.warn(`[AI Price Lookup] Failed to parse JSON: ${parseErr.message}`);
      return res.json({ success: true, raw: responseText, results: [], summary: 'AI returned non-JSON response. See raw field.' });
    }

    // Only usable results are queued or returned; a missing, empty-shaped or
    // partially unusable `results` fails the row (Codex r8, r14, r15 on #4884).
    const reply = readPriceLookupReply(parsed, vendors);
    if (!exhausted && !reply.complete) ledgerCallRejected(currentMsg, 'schema_invalid');

    // If we have a productId, create approval queue entries for found prices
    let approvalsCreated = 0;
    if (productId) {
      for (const result of reply.usable) {
        const { vendor } = result;

        // Check existing price
        const existing = await db('vendor_pricing')
          .where({ product_id: productId, vendor_id: vendor.id }).first();

        const newPrice = result.price;
        // Create approval entry
        try {
          await db('price_approvals').insert({
            product_id: productId,
            vendor_id: vendor.id,
            old_price: existing?.price || null,
            new_price: newPrice,
            new_quantity: result.quantity,
            source_url: result.url,
            price_change_pct: existing?.price
              ? Math.round(((newPrice - existing.price) / existing.price) * 10000) / 100
              : null,
            status: 'pending',
            notes: `AI agent lookup — ${result.notes}`,
          });
          approvalsCreated += 1;
        } catch (e) {
          logger.warn(`[AI Price Lookup] Failed to create approval for ${vendor.name}: ${e.message}`);
        }
      }
    }

    res.json({
      success: true,
      product: productName,
      results: reply.results,
      cheapest: reply.cheapest,
      summary: reply.summary,
      approvalsCreated,
    });
  } catch (err) {
    logger.error(`[AI Price Lookup] Error: ${err.message}`);
    next(err);
  }
});

// =========================================================================
// POST /ai-price-lookup/bulk — AI agent: bulk price check all unpriced products
// =========================================================================
router.post('/ai-price-lookup/bulk', async (req, res, next) => {
  try {
    const unpriced = await db('products_catalog').where({ needs_pricing: true }).select('id', 'name', 'container_size');
    if (unpriced.length === 0) return res.json({ success: true, message: 'All products are priced', queued: 0 });

    // We don't actually run them all synchronously — just queue them
    // In production this would be a background job queue
    res.json({
      success: true,
      message: `${unpriced.length} products queued for AI price lookup. Use the individual lookup endpoint for each.`,
      queued: unpriced.length,
      products: unpriced.map(p => ({ id: p.id, name: p.name, containerSize: p.container_size })),
    });
  } catch (err) { next(err); }
});

router._test = {
  protocolTemplateCounts,
  parseAutoMapResponse,
  buildAutoMapRow,
  aiProposeVendorMappings,
  calculateMappingConfidenceCap,
  findOpenLoginDiscoveryConnection,
  hasTerminalLoginDiscoveryResult,
  isOpenLoginDiscoveryJob,
  isTerminalLoginDiscoveryJob,
  loginDiscoveryFromConnection,
  vendorCredentialStatusWhileQueued,
  vendorNeedsLoginDiscovery,
  recalcBestPrice,
  vendorRowPricePerOz,
  approvedPerOzFields,
  LAWN_PROTOCOL_PRODUCT_DEFINITIONS,
  protocolProductReferences,
  scoreVendorRows,
  snapshotPricingFields,
};

// The ONE best-price writer (codex #3465 r2 P1): every approval surface —
// review queue, legacy approvals, Intelligence Bar — must recalculate the
// catalog through this instead of writing best_price by hand.
router.recalcBestPrice = recalcBestPrice;
router.approvedPerOzFields = approvedPerOzFields;
// What approving a review-queue event writes onto its quote besides the
// snapshot's price, so a data fix can tell what a pending event would put
// back (migration 20261119020000).
router.snapshotPricingFields = snapshotPricingFields;
// The ONE atomic legacy-approval writer (claim pending → vendor price →
// history → canonical recalc, one transaction) — the Intelligence Bar
// approve_price tool reuses it instead of re-implementing the sequence.
router.applyPriceApproval = applyPriceApproval;
// Per-oz ranking primitives for read-side consumers (IB comparisons must
// use the same normalized/landed basis the recalculation ranks by).
router.vendorRowPricePerOz = vendorRowPricePerOz;
router.scoreVendorRows = scoreVendorRows;
router.storedUnitCostPerOz = storedUnitCostPerOz;
router.quantityToOz = quantityToOz;
// Shared web-search-result usability check (Codex r8 on #4884) —
// procurement-tools.js's own price lookup applies the same validation.
router.readPriceLookupReply = readPriceLookupReply;

module.exports = router;
