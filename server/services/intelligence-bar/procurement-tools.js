/**
 * Intelligence Bar — Procurement & Inventory Tools
 * server/services/intelligence-bar/procurement-tools.js
 *
 * Gives Claude access to the product catalog (~154 products, 23 vendors),
 * vendor pricing comparison, AI price research, approval queue,
 * margin analysis, protocol-product mappings, and physical stock tracking
 * (on-hand quantities, movement ledger, restock queue).
 *
 * Stock writes (adjust_stock, create_restock_request, update_restock_request)
 * are #1568 two-step tools: unconfirmed calls return a preview and mutate
 * nothing; only /confirm-action attaches confirmed server-side.
 */

const db = require('../../models/db');
const { matchingTotals, pageOf } = require('./matching-totals');
const logger = require('../logger');
const MODELS = require('../../config/models');
const { anthropicMaxTokens, anthropicEffortConfig } = require('../llm/anthropic-wire');
const inventory = require('../inventory-operations');
const { ledgerCall, ledgerCallRejected } = require('../llm-dispatch-metrics');
const { createIbMessage } = require('./fast-mode');
const { analysesIn } = require('../../utils/fertilizer-analysis');
const { isToolFailure } = require('./outcomes');
const { shippingLabel } = require('../price-scan/shipping-rules');
const { moneyByLine } = require('../service-charts');
const { etDateString, addETDays, etParts } = require('../../utils/datetime-et');
const { getQuoteMargin } = require('../quote-margin');

const PROCUREMENT_TOOLS = [
  {
    name: 'query_products',
    description: `Search the product catalog. Filter by name, category, active ingredient, pricing status. 
Categories: insecticide, herbicide, fungicide, fertilizer, IGR, bait, rodenticide, adjuvant, surfactant, equipment.
Use for: "what does a jug of this cost us?", "what products do we have?", "show me all herbicides", "which products need pricing?"`,
    input_schema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by name or active ingredient' },
        category: { type: 'string', description: 'Filter by product category' },
        needs_pricing: { type: 'boolean', description: 'true = only unpriced products' },
        has_best_price: { type: 'boolean', description: 'true = only products with a best price set' },
        sort: { type: 'string', enum: ['name', 'price', 'category'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'query_vendors',
    description: `List vendors with their product counts, pricing coverage, and scrape status.
Use for: "which vendors do we use?", "how many products does SiteOne carry?", "which vendors need scraping?"`,
    input_schema: {
      type: 'object',
      properties: {
        active_only: { type: 'boolean', description: 'Only active vendors (default true)' },
        type: { type: 'string', description: 'Filter by vendor type: primary, online, distributor, regional, manufacturer_direct' },
      },
    },
  },
  {
    name: 'compare_vendor_pricing',
    description: `Compare prices for a specific product across all vendors. Shows each vendor's price, price per oz (per unit for count-based products such as stations or traps), and identifies the cheapest.
Use for: "compare SiteOne vs LESCO on Bifen IT", "where's the cheapest Demand CS?", "pricing breakdown for Prodiamine"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'Product name to compare (partial match OK)' },
        product_id: { type: 'string', format: 'uuid', description: 'Or use exact product UUID' },
      },
      // Server-side only: tool-definition.js strips top-level combinators from
      // the copy sent to Anthropic (the API rejects them); the registry's
      // validator still enforces it.
      anyOf: [{ required: ['product_name'] }, { required: ['product_id'] }],
    },
  },
  {
    name: 'find_cheapest_vendor',
    description: `Find the cheapest vendor for one or more products. Returns best price and savings vs. next cheapest.
Use for: "cheapest source for pre-emergent?", "best deal on all our herbicides?"`,
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Find cheapest across an entire category' },
        product_names: { type: 'array', items: { type: 'string' }, description: 'Specific product names' },
      },
    },
  },
  {
    name: 'run_price_lookup',
    description: `Trigger the AI Price Research Agent to search the web for current vendor prices on a product. Uses Claude + web search to find real prices, then routes results through the approval queue.
This is an async operation — results go to the approval queue for review.
Use for: "find current prices for Demand CS", "price check Bifen IT across all vendors", "research prices on Celsius WG"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'Product to price-check' },
        vendor_names: { type: 'array', items: { type: 'string' }, description: 'Optional: only check these vendors' },
      },
      required: ['product_name'],
    },
  },
  {
    name: 'get_approval_queue',
    description: `Get the price approval queue. Shows pending, approved, and rejected price changes.
Use for: "any pending approvals?", "what's in the approval queue?", "show me rejected prices"`,
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'all'], description: 'Filter by status (default: pending)' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'approve_price',
    description: `Approve or reject a price from the approval queue. ALWAYS ask for confirmation before executing.
Use for: "approve that SiteOne price", "reject the Amazon price for Demand CS"`,
    input_schema: {
      type: 'object',
      properties: {
        approval_id: { type: 'string', description: 'Price approval UUID' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        notes: { type: 'string' },
      },
      required: ['approval_id', 'action'],
    },
  },
  {
    name: 'analyze_margins',
    description: `Margins by service line from the completed visits of a period: revenue, visits, and the margin over the visits that have a cost on record (null when none do), as the Services dashboard shows them. Also lists the product catalog's prices by category.
Use for: "what are our margins?", "cost breakdown for pest control service", "which services have the best margins?"`,
    input_schema: {
      type: 'object',
      properties: {
        service_type: { type: 'string', description: 'Filter by service type: pest, lawn, mosquito, termite, tree_shrub' },
        days_back: { type: 'number', description: 'How many days of visits (default 90)' },
      },
    },
  },
  {
    name: 'quote_margin',
    description: `The margin a proposed price would leave, before it is sold: labor, drive, products for the chosen months, office fee and free return visits, each with where it comes from and its date. Read-only: it changes no price. Give what the home has (home, lawn, lot or bed size). Pass on its notes, and say what is not known.
Use for: "what would we make at $89 a visit?", "margin on a proposed quote", "is this price high enough?" For visits already done use analyze_margins.`,
    input_schema: {
      type: 'object',
      properties: {
        service_type: { type: 'string', description: 'The service as it is booked, e.g. "Quarterly Pest Control", "Lawn Care"' },
        price_per_visit: { type: 'number', exclusiveMinimum: 0, description: 'Dollars for one visit, after discounts, before tax' },
        visits_per_year: { type: 'integer', minimum: 1, maximum: 52, description: '1 for a one-time job. Lawn plans are 6, 9 or 12' },
        months: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 12 }, description: 'Months of the visits, 1 to 12. For a year give every visit month; for a nine-visit lawn 1, 2, 3, 5, 6, 7, 9, 10, 11, one in each round. Default: this month' },
        home_sqft: { type: 'number' },
        ground_floor_sqft: { type: 'number', description: 'Only when the home has more than one floor' },
        lawn_sqft: { type: 'number' },
        lot_sqft: { type: 'number' },
        bed_sqft: { type: 'number' },
        grass: { type: 'string', description: 'e.g. st_augustine, bahia' },
        minutes_on_job: { type: 'number', description: 'Only when the service has no standard time' },
      },
      required: ['service_type', 'price_per_visit', 'visits_per_year'],
    },
  },
  {
    name: 'get_price_trends',
    description: `Show price history and trends for a product. Tracks how vendor prices have changed over time.
Use for: "has Bifen IT gotten more expensive?", "price trend for Demand CS", "any prices went up recently?"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string' },
        days_back: { type: 'number', description: 'How far back to look (default 90)' },
      },
    },
  },
  {
    name: 'get_unpriced_summary',
    description: `Get a summary of all products that still need pricing: count by category, estimated impact, priority recommendations.
Use for: "what still needs pricing?", "how many products are unpriced?", "what should we price next?"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'query_stock',
    description: `Check physical stock on hand. Shows on-hand quantity, inventory unit, low-stock threshold, and whether the product is stock-tracked. Products with no on-hand value are UNTRACKED — completion-flow deduction skips them until a first count is logged with adjust_stock.
Use for: "how much Bifen do we have?", "what's low on stock?", "which products aren't stock-tracked yet?"`,
    input_schema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by product name or active ingredient' },
        category: { type: 'string', description: 'Filter by product category' },
        low_stock_only: { type: 'boolean', description: 'true = only tracked products at or below their low-stock threshold' },
        untracked_only: { type: 'boolean', description: 'true = only products with no on-hand value (not stock-tracked yet)' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_stock_movements',
    description: `Show the stock movement ledger for one product: usage deducted at service completion, restocks received, manual corrections, damaged/lost write-offs. Each entry has quantity, before/after stock, cost, and service/customer context.
Use for: "where did the Talstar go?", "when did we last restock Prodiamine?", "show stock history for Demand CS"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'Product name (partial match OK)' },
        product_id: { type: 'string', format: 'uuid', description: 'Or exact product UUID' },
        days_back: { type: 'number', description: 'Only movements from the last N days' },
        limit: { type: 'number', description: 'Max entries (default 20, max 100)' },
      },
    },
  },
  {
    name: 'get_restock_queue',
    description: `List restock requests (the shopping/purchase queue). Default shows active requests (open + ordered).
Use for: "what do we need to reorder?", "what's on the restock list?", "anything ordered but not received?", "show cancelled restock requests"`,
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'ordered', 'active', 'received', 'cancelled', 'all'], description: 'Filter by status (default: active = open + ordered)' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        request_id: { type: 'string', format: 'uuid', description: 'Optional exact request ID. Use status all to recover a closed request.' },
      },
    },
  },
  {
    name: 'adjust_stock',
    description: `Record a physical stock change: a restock (adds), a correction (physical count — use set_total to log "we have X on the shelf"), or damaged/lost stock (removes). Your call returns a preview; the operator confirms in the UI before anything is written. Logging a first count for an untracked product turns stock tracking ON for it — completion flows then deduct and can block on insufficient stock, so counts must be real.
Counts for two or more products at once: use save_shelf_counts instead when it is in your tools (one card for all).
Use for: "we have 64 oz of Bifen on the shelf", "add the 2 gallons I bought today", "write off the spilled bag of Prodiamine"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'Product name (partial match OK)' },
        product_id: { type: 'string', format: 'uuid', description: 'Or exact product UUID' },
        movement_type: { type: 'string', enum: ['restock', 'correction', 'damaged_lost'], description: 'restock = stock purchased/added; correction = physical count fix (signed quantity or set_total); damaged_lost = write-off' },
        quantity: { type: 'number', description: 'Amount to add (restock), remove (damaged_lost), or signed delta (correction)' },
        set_total: { type: 'number', description: 'Correction only: set the absolute on-hand amount (what is physically on the shelf). Pass this OR quantity, not both.' },
        unit: { type: 'string', description: 'Unit of the entered amount (fl_oz, gal, qt, oz, lb, g, kg...). Required: pass the unit the operator actually said and never invent or default one. If the operator gave an amount with no unit, ask them which unit before calling.' },
        lot_number: { type: 'string' },
        reason: { type: 'string', description: 'Why the physical stock count changed' },
        note: { type: 'string' },
      },
      required: ['movement_type'],
    },
  },
  {
    name: 'create_restock_request',
    description: `Save an open restock request. This does not place a vendor order or increase stock. Resolve the exact product/formulation and inventory unit first; use saved catalog fields and the stock/forecast readers. Include a requested deadline as needed_by in YYYY-MM-DD form. Your call returns a preview; the operator confirms in the UI.
Use for: "put Bifen on the restock list", "request 2 lb of Prodiamine before Tuesday"`,
    input_schema: {
      type: 'object',
      properties: {
        product_name: { type: 'string', description: 'Product name (partial match OK)' },
        product_id: { type: 'string', format: 'uuid', description: 'Or exact product UUID' },
        quantity: { type: 'number', description: 'How much to order' },
        unit: { type: 'string', description: 'Unit of the requested amount. Defaults to the product inventory unit.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        vendor: { type: 'string', description: 'Where to buy. Defaults to the product best-price vendor.' },
        needed_by: { type: 'string', format: 'date', description: 'YYYY-MM-DD deadline' },
        allow_duplicate: { type: 'boolean', description: 'Only true when staff explicitly request another manual request for this same product; never duplicates an automatic reorder.' },
        reason: { type: 'string' },
      },
      required: ['quantity'],
    },
  },
  {
    name: 'update_restock_request',
    description: `Record a staff action on a restock request: mark_ordered (staff already placed the order; this tool does not buy), receive (arrived — ADDS the stock and logs a restock movement), close_counted (an invoice or hand entry already added this stock: closes the request and changes NO stock; use it, never receive, when an invoice or delivery already counted the order), or cancel (only when the order was cancelled or is no longer needed). Your call returns a preview; the operator confirms in the UI. Use get_restock_queue first to find the request id.
Use for: "I ordered the Bifen", "the SiteOne order arrived", "cancel that Prodiamine request"`,
    input_schema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', format: 'uuid', description: 'Restock request UUID (from get_restock_queue)' },
        action: { type: 'string', enum: ['mark_ordered', 'receive', 'cancel', 'close_counted'] },
        quantity: { type: 'number', description: 'Receive only: actual amount received, if different from requested' },
        unit: { type: 'string', description: 'Receive only: unit of the received amount' },
        note: { type: 'string' },
      },
      required: ['request_id', 'action'],
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

const EXECUTORS = new Map([
  ['query_products', queryProducts],
  ['query_vendors', queryVendors],
  ['compare_vendor_pricing', compareVendorPricing],
  ['find_cheapest_vendor', findCheapestVendor],
  ['run_price_lookup', runPriceLookup],
  ['get_approval_queue', getApprovalQueue],
  ['approve_price', approvePrice],
  ['analyze_margins', analyzeMargins],
  ['quote_margin', quoteMargin],
  ['get_price_trends', getPriceTrends],
  ['get_unpriced_summary', getUnpricedSummary],
  ['query_stock', queryStock],
  ['get_stock_movements', getStockMovements],
  ['get_restock_queue', getRestockQueue],
  ['adjust_stock', adjustStock],
  ['create_restock_request', createRestockRequest],
  ['update_restock_request', updateRestockRequest],
]);

async function executeProcurementTool(toolName, input, actionContext = {}) {
  const execute = EXECUTORS.get(toolName);
  if (!execute) return { error: `Unknown procurement tool: ${toolName}` };
  try {
    return await execute(input, actionContext);
  } catch (err) {
    logger.error(`[intelligence-bar:procurement] Tool ${toolName} failed:`, err);
    return { error: err.message, code: err.code, preview_changed: err.code === 'preview_changed' };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function queryProducts(input) {
  const { search, category, needs_pricing, has_best_price, sort = 'name', limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 50, 200);

  let query = db('products_catalog');
  if (search) query = query.where(function () {
    this.whereILike('name', `%${search}%`).orWhereILike('active_ingredient', `%${search}%`);
  });
  if (category) query = query.whereILike('category', `%${category}%`);
  if (needs_pricing === true) query = query.where('needs_pricing', true);
  if (has_best_price === true) query = query.where('best_price', '>', 0);

  const products = await query.orderBy(sort === 'price' ? 'best_price' : 'name').limit(limit);

  return {
    products: products.map(p => ({
      id: p.id,
      name: p.name,
      category: p.category,
      active_ingredient: p.active_ingredient,
      moa_group: p.moa_group,
      container_size: p.container_size,
      formulation: p.formulation,
      best_price: p.best_price ? parseFloat(p.best_price) : null,
      best_vendor: p.best_vendor,
      needs_pricing: p.needs_pricing,
      cost_per_unit: p.cost_per_unit ? parseFloat(p.cost_per_unit) : null,
    })),
    ...await matchingTotals(query, { returned: products.length, limit }),
  };
}


async function queryVendors(input) {
  const { active_only = true, type } = input;

  let query = db('vendors')
    .select('vendors.*',
      db.raw('(SELECT COUNT(*) FROM vendor_pricing WHERE vendor_pricing.vendor_id = vendors.id) as product_count'),
      db.raw('(SELECT COUNT(*) FROM vendor_pricing WHERE vendor_pricing.vendor_id = vendors.id AND is_best_price = true) as best_price_count'),
    );
  if (active_only) query = query.where('vendors.active', true);
  if (type) query = query.where('vendors.type', type);

  const vendors = await query.orderByRaw('(SELECT COUNT(*) FROM vendor_pricing WHERE vendor_pricing.vendor_id = vendors.id) DESC');

  return {
    vendors: vendors.map(v => ({
      id: v.id,
      name: v.name,
      type: v.type,
      website: v.website,
      product_count: parseInt(v.product_count || 0),
      best_price_wins: parseInt(v.best_price_count || 0),
      scraping_enabled: v.price_scraping_enabled,
      last_scrape: v.last_scrape_at,
      last_scrape_status: v.last_scrape_status,
      active: v.active,
    })),
    total: vendors.length,
  };
}


// Per-oz comparison basis (codex GH r3 P1): raw pack prices mislead when
// pack sizes differ — rank vendor rows exactly like recalcBestPrice
// (DELIVERED per-oz: the row's own landed figure, else the sticker per-oz
// with the vendor's shipping rule added — owner 2026-11-21, "we always
// should include shipping"; unrankable rows last, ties by raw price). Uses
// the router's exported primitives so the comparison can never drift from
// the canonical writer.
// Eligibility mirror of recalcBestPrice (r3-push P1): recommendations must
// never surface pending/rejected/inactive/expired or unpriced rows.
function eligibleVendorRows(qb) {
  return qb
    .whereRaw('COALESCE(vendor_pricing.price_amount, vendor_pricing.price) > 0')
    .where('vendor_pricing.is_active', true)
    .whereIn('vendor_pricing.approval_status', ['approved', 'auto_approved'])
    .where(function unexpired() {
      this.whereNull('vendor_pricing.expires_at').orWhere('vendor_pricing.expires_at', '>', new Date());
    });
}

function rankVendorRows(rows, product) {
  // The canonical writer's scoring, verbatim (Codex #3974 r1 P1): per-oz when
  // a measured row exists, per-UNIT for count-based products, raw price only
  // when nothing scales — so the IB can never name a different winner than
  // the catalog. Entries keep { row, perOz, rank, price }; rank is on the
  // chosen basis (null when unrankable) and unrankable rows sort last.
  const adminInventoryRoute = require('../../routes/admin-inventory');
  return adminInventoryRoute.scoreVendorRows(rows, product);
}

// The basis a ranking was decided on, in words the model can repeat (Codex
// #3974 r2 P2): a count-based product's spread is dollars per UNIT, not per oz.
const BASIS_TEXT = {
  oz: 'delivered per-oz unit cost (shipping counted: the row\'s own landed figure or shipping estimate, else the vendor\'s shipping rule; a row with no delivered_price_per_oz gave none and is ranked on its sticker price)',
  count: 'delivered per-unit cost for a count-based product (shipping and tax counted: the row\'s own, else the vendor\'s shipping rule)',
  raw: 'delivered pack price (no comparable size on the rows; stated shipping and tax counted)',
};
const basisUnit = (mode) => (mode === 'count' ? 'unit' : 'oz');
const round4 = (n) => Math.round(n * 10000) / 10000;
const round2 = (n) => Math.round(n * 100) / 100;
// What a ranked row says about its delivered price (owner 2026-11-21: state the
// price per unit with shipping in it). `delivered_price_per_oz` is a measured
// row's per-ounce price WITH delivery in it, or null when the row gives no
// delivered figure and no shipping could be added (never a sticker price
// under a delivered name). `shipping` names the shipping that was added
// ("free shipping", "incl. ~$15.00 est. shipping" — an estimate is a labelled
// guess, not a quote), or null when nothing was added.
const deliveredFields = (mode, r) => ({
  delivered_price_per_oz: mode === 'oz' && r.deliveredPerOz != null ? round4(r.deliveredPerOz) : null,
  ...(mode === 'raw' ? { delivered_pack_total: r.statedPackTotal != null ? round2(r.statedPackTotal) : null } : {}),
  shipping: r.shipping ? shippingLabel(r.shipping) : null,
});

function formatCompareVendorRow(mode, entry) {
  const { row: p, perOz, perUnit, rankPerUnit, deliveredPerOz, statedPackTotal, shipping } = entry;
  const adminInventoryRoute2 = require('../../routes/admin-inventory');
  return {
    vendor: p.vendor_name,
    price: parseFloat(p.price_amount ?? p.price ?? 0),
    quantity: p.quantity,
    price_per_oz: perOz != null ? round4(perOz) : null,
    price_per_unit: perUnit != null ? round4(perUnit) : null,
    ...deliveredFields(mode, { deliveredPerOz, statedPackTotal, shipping }),
    // Landed per-unit (shipping / tax on the current price) is what a
    // count-mode winner was chosen on (Codex #3974 r3 P2).
    landed_price_per_unit: rankPerUnit != null ? round4(rankPerUnit) : null,
    landed_price_per_oz: adminInventoryRoute2.storedUnitCostPerOz(p.landed_unit_price, p.unit_normalized),
    is_best: p.is_best_price,
    url: p.vendor_product_url,
    last_checked: p.last_checked_at,
  };
}

function cheapestCompareSummary(mode, cheapest) {
  const rawPrice = cheapest ? parseFloat(cheapest.row.price_amount ?? cheapest.row.price ?? 0) : null;
  const rawDelivered = mode === 'raw' && cheapest?.statedPackTotal != null ? round2(cheapest.statedPackTotal) : null;
  return {
    cheapest_vendor: cheapest?.row.vendor_name,
    cheapest_price: rawPrice,
    ...(mode === 'raw' ? { cheapest_delivered_pack_total: rawDelivered } : {}),
    cheapest_price_per_oz: cheapest?.perOz != null ? round4(cheapest.perOz) : null,
    cheapest_price_per_unit: cheapest?.perUnit != null ? round4(cheapest.perUnit) : null,
    cheapest_landed_price_per_unit: cheapest?.rankPerUnit != null ? round4(cheapest.rankPerUnit) : null,
  };
}

async function compareVendorPricing(input) {
  const { product_name, product_id } = input;

  let product;
  if (product_id) {
    product = await db('products_catalog').where('id', product_id).first();
  } else {
    product = await db('products_catalog').whereILike('name', `%${product_name}%`).first();
  }
  if (!product) return { error: `Product "${product_name}" not found` };

  const rows = await eligibleVendorRows(db('vendor_pricing').where('product_id', product.id))
    .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .select('vendor_pricing.*', 'vendors.name as vendor_name', 'vendors.website');

  // Ordered by UNIT cost, not raw pack price — a $40/32 oz offer must not
  // present as "cheaper" than a $50/64 oz one.
  const { mode, ranked } = rankVendorRows(rows, product);
  const cheapest = ranked.length > 0 ? ranked[0] : null;
  // The spread runs to the last COMPARABLE vendor (Codex #3974 r3 P2): an
  // incompatible row (rank null) sits last by design and must not null it.
  const comparable = ranked.filter((r) => r.rank != null);
  const dearest = comparable.length > 1 ? comparable[comparable.length - 1] : null;
  const spread = cheapest?.rank != null && dearest ? dearest.rank - cheapest.rank : 0;

  return {
    product: {
      id: product.id, name: product.name, category: product.category,
      container_size: product.container_size, active_ingredient: product.active_ingredient,
      current_best_price: product.best_price ? parseFloat(product.best_price) : null,
      current_best_vendor: product.best_vendor,
    },
    vendor_prices: ranked.map((entry) => formatCompareVendorRow(mode, entry)),
    ...cheapestCompareSummary(mode, cheapest),
    price_range: spread > 0 ? `$${spread.toFixed(4)}/${basisUnit(mode)} spread across ${ranked.length} vendors` : null,
    vendor_count: ranked.length,
    comparison_basis: BASIS_TEXT[mode],
  };
}


async function findCheapestVendor(input) {
  const { category, product_names } = input;

  let products;
  if (product_names && product_names.length) {
    products = await db('products_catalog').where(function () {
      for (const name of product_names) {
        this.orWhereILike('name', `%${name}%`);
      }
    });
  } else if (category) {
    products = await db('products_catalog').whereILike('category', `%${category}%`).where('best_price', '>', 0);
  } else {
    products = await db('products_catalog').where('best_price', '>', 0).orderBy('best_price', 'desc').limit(20);
  }

  const results = [];
  for (const p of products) {
    const rows = await eligibleVendorRows(db('vendor_pricing').where('product_id', p.id))
      .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
      .select('vendor_pricing.*', 'vendors.name as vendor_name');

    // Same basis as compareVendorPricing (GH r3 P1) — per oz, or per unit
    // for a count-based product (Codex #3974 r2 P2).
    const scored = rankVendorRows(rows, p);
    const ranked = scored.ranked.slice(0, 3);
    const savingsKey = scored.mode === 'count' ? 'savings_per_unit_vs_next' : 'savings_per_oz_vs_next';
    const asEntry = (r) => (r ? {
      vendor: r.row.vendor_name,
      price: parseFloat(r.row.price_amount ?? r.row.price ?? 0),
      price_per_oz: r.perOz != null ? Math.round(r.perOz * 10000) / 10000 : null,
      price_per_unit: r.perUnit != null ? Math.round(r.perUnit * 10000) / 10000 : null,
      landed_price_per_unit: r.rankPerUnit != null ? Math.round(r.rankPerUnit * 10000) / 10000 : null,
      ...deliveredFields(scored.mode, r),
    } : null);
    results.push({
      product: p.name,
      category: p.category,
      container_size: p.container_size,
      cheapest: asEntry(ranked[0]),
      runner_up: asEntry(ranked[1]),
      // Savings on the SAME basis the ranking used (r16-push P1): rank is the
      // delivered per-oz — sticker deltas could go negative under heavy
      // shipping despite a correct winner.
      comparison_basis: BASIS_TEXT[scored.mode],
      [savingsKey]: ranked.length >= 2 && ranked[0].rank != null && ranked[1].rank != null
        ? Math.round((ranked[1].rank - ranked[0].rank) * 10000) / 10000
        : null,
    });
  }

  return { results, total: results.length, comparison_basis: 'delivered per-oz unit cost (shipping counted); delivered per-unit for count-based products — see each result' };
}


async function runPriceLookup(input) {
  const { product_name, vendor_names } = input;

  // Find the product
  const product = await db('products_catalog').whereILike('name', `%${product_name}%`).first();
  if (!product) return { error: `Product "${product_name}" not found in catalog` };

  // Find vendor IDs if names specified
  let vendorIds;
  if (vendor_names && vendor_names.length) {
    const vendors = await db('vendors').where(function () {
      for (const name of vendor_names) {
        this.orWhereILike('name', `%${name}%`);
      }
    });
    vendorIds = vendors.map(v => v.id);
  }

  // Call the existing AI price lookup endpoint internally
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    if (!process.env.ANTHROPIC_API_KEY) {
      return { error: 'ANTHROPIC_API_KEY not set — cannot run price research' };
    }

    const vendors = vendorIds
      ? await db('vendors').whereIn('id', vendorIds).where({ active: true })
      : await db('vendors').where({ active: true });

    const vendorList = vendors.map(v => `${v.name} (${v.website || 'no site'})`).join(', ');

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    const prompt = `You are a procurement research agent. Find current prices for:
PRODUCT: ${product.name}
CONTAINER SIZE: ${product.container_size || 'standard'}
VENDORS: ${vendorList}

Search vendor websites for exact prices. Return JSON only:
{"product":"${product.name}","results":[{"vendor":"Name","price":99.99,"quantity":"32 oz","url":"https://...","pricePerOz":3.12}],"cheapest":"Vendor","summary":"Brief findings"}`;

    const msg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => createIbMessage(anthropic, {
      model: MODELS.FLAGSHIP,
      ...anthropicEffortConfig(MODELS.FLAGSHIP),
      max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 2000),
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      messages: [{ role: 'user', content: prompt }],
    }), { laneId: 'ib_tools' });

    // Handle tool use loop. Every fetched turn's text is read before the cap
    // is checked — the old `while (loops < 8)` exited right after fetching
    // the 9th turn, so a final answer arriving there was never read and the
    // valid call was failed as invalid_json (Codex r15 on #4884).
    let currentMsg = msg;
    let responseText = '';
    let loops = 0;
    for (;;) {
      for (const block of currentMsg.content) {
        if (block.type === 'text') responseText += block.text;
      }
      if (currentMsg.stop_reason !== 'tool_use' || loops >= 8) break;
      loops++;
      const toolUseBlocks = currentMsg.content.filter(b => b.type === 'tool_use');
      const toolResults = toolUseBlocks.map(tb => ({
        type: 'tool_result', tool_use_id: tb.id,
        content: 'Search completed. Provide final JSON response.',
      }));
      currentMsg = await ledgerCall('anthropic', MODELS.FLAGSHIP, () => createIbMessage(anthropic, {
        model: MODELS.FLAGSHIP,
        ...anthropicEffortConfig(MODELS.FLAGSHIP),
        max_tokens: anthropicMaxTokens(MODELS.FLAGSHIP, 2000),
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [
          { role: 'user', content: prompt },
          { role: 'assistant', content: currentMsg.content },
          { role: 'user', content: toolResults },
        ],
      }), { laneId: 'ib_tools' });
    }

    // Still asking for tools at the cap: the model never gave its answer.
    const exhausted = currentMsg.stop_reason === 'tool_use';
    if (exhausted) ledgerCallRejected(currentMsg, 'tool_loop_exhausted');

    // Parse JSON
    let parsed;
    try {
      const clean = responseText.replace(/```json|```/g, '').trim();
      const jsonMatch = clean.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : clean);
    } catch {
      if (!exhausted) ledgerCallRejected(currentMsg, 'invalid_json');
      return { success: true, raw_response: responseText, note: 'AI returned non-JSON. See raw_response.' };
    }

    // Only usable results are queued or handed back to the Intelligence Bar
    // (which would otherwise present an invented vendor's price); a missing
    // or partially unusable `results` fails the row (Codex r8, r14, r15 on
    // #4884). readPriceLookupReply is admin-inventory.js's ai-price-lookup
    // route's own read of the identical reply shape; shared, not duplicated.
    const { readPriceLookupReply } = require('../../routes/admin-inventory');
    const reply = readPriceLookupReply(parsed, vendors);
    if (!exhausted && !reply.complete) ledgerCallRejected(currentMsg, 'schema_invalid');

    // Create approval queue entries
    let approvalsCreated = 0;
    for (const result of reply.usable) {
      try {
        await db('price_approvals').insert({
          product_id: product.id, vendor_id: result.vendor.id,
          new_price: result.price, new_quantity: result.quantity || product.container_size,
          source_url: result.url, status: 'pending',
        });
        approvalsCreated++;
      } catch (insertErr) {
        if (!insertErr.message?.includes('duplicate') && !insertErr.message?.includes('unique')) {
          logger.warn(`[intelligence-bar:procurement] Price approval insert failed: ${insertErr.message}`);
        }
      }
    }

    logger.info(`[intelligence-bar:procurement] Price lookup for ${product.name}: ${reply.results.length} results, ${approvalsCreated} approvals created`);

    return {
      success: true,
      product: product.name,
      results: reply.results,
      cheapest: reply.cheapest,
      summary: reply.summary,
      approvals_created: approvalsCreated,
      note: approvalsCreated > 0 ? `${approvalsCreated} prices sent to approval queue` : 'No prices found to queue',
    };
  } catch (err) {
    return { error: `Price lookup failed: ${err.message}` };
  }
}


async function getApprovalQueue(input) {
  const { status = 'pending', limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 30, 100);

  let query = db('price_approvals')
    .join('products_catalog', 'price_approvals.product_id', 'products_catalog.id')
    .join('vendors', 'price_approvals.vendor_id', 'vendors.id')
    .select('price_approvals.*', 'products_catalog.name as product_name',
      'products_catalog.category', 'products_catalog.best_price as current_best',
      'products_catalog.unit_size_oz as catalog_unit_size_oz',
      'vendors.name as vendor_name')
    .orderBy('price_approvals.created_at', 'desc');

  if (status !== 'all') query = query.where('price_approvals.status', status);

  const approvals = await query.limit(limit);

  return {
    approvals: approvals.map(a => ({
      id: a.id,
      product: a.product_name,
      category: a.category,
      vendor: a.vendor_name,
      new_price: parseFloat(a.new_price || 0),
      old_price: a.old_price ? parseFloat(a.old_price) : null,
      current_best: a.current_best ? parseFloat(a.current_best) : null,
      change_pct: a.price_change_pct ? parseFloat(a.price_change_pct) : null,
      // Per-oz basis (GH r3 P1): best_price is now scaled to the catalog
      // container, so a raw comparison against a differently sized pack
      // lies. null = not derivable (unknown), never a raw-price guess.
      is_better_than_current: (() => {
        if (!a.current_best) return true;
        const adminInventoryRoute = require('../../routes/admin-inventory');
        const newOz = adminInventoryRoute.quantityToOz(a.new_quantity);
        const unitOz = parseFloat(a.catalog_unit_size_oz);
        if (!newOz || !(unitOz > 0)) return null;
        return (parseFloat(a.new_price) / newOz) < (parseFloat(a.current_best) / unitOz);
      })(),
      quantity: a.new_quantity,
      source_url: a.source_url,
      status: a.status,
      created: a.created_at,
    })),
    ...await matchingTotals(query, { returned: approvals.length, limit }),
    status_filter: status,
  };
}


async function approvePrice(input) {
  const { approval_id, action, notes } = input;

  const approval = await db('price_approvals').where('id', approval_id).first();
  if (!approval) return { error: 'Approval not found' };
  // W0B pin (codex r4): the card's fingerprint is asserted on the SAME row
  // this executor hands to applyPriceApproval — an edited/re-vendored
  // approval refuses here instead of applying values the card never showed.
  if (input._approval_fingerprint) {
    const { priceApprovalFingerprint } = require('./proposal-pins');
    if (priceApprovalFingerprint(approval) !== String(input._approval_fingerprint)) {
      return {
        error: 'This price approval changed after the card was shown — nothing was applied. Ask again for a fresh confirmation card.',
        preview_changed: true,
      };
    }
  }

  if (action === 'approve') {
    // ONE atomic approval writer (codex r4-push P1): the shared
    // applyPriceApproval claims the still-pending row, applies the vendor
    // price with the approved-field refresh, records history, and runs the
    // canonical best-price recalculation in a single transaction — the old
    // inline sequence here decided the approval BEFORE the pricing writes,
    // so a failure left a decided approval with partial state, and a stale
    // AI action could overwrite a concurrently rejected approval.
    const adminInventoryRoute = require('../../routes/admin-inventory');
    const applied = await adminInventoryRoute.applyPriceApproval(approval, 'intelligence_bar', {
      notes, historySource: 'ai_approved',
    });
    if (!applied) {
      return { error: 'Approval was already decided by another reviewer — refresh the queue' };
    }

    const product = await db('products_catalog').where('id', approval.product_id).first();
    return { success: true, action: 'approved', product: product?.name, price: parseFloat(approval.new_price) };
  }

  if (action === 'reject') {
    const claimed = await db('price_approvals').where({ id: approval_id, status: 'pending' }).update({
      status: 'rejected', reviewed_by: 'intelligence_bar', reviewed_at: new Date(), notes,
    });
    if (!claimed) return { error: 'Approval was already decided by another reviewer — refresh the queue' };
    return { success: true, action: 'rejected', approval_id };
  }

  return { error: 'Invalid action' };
}


async function analyzeMargins(input) {
  const { service_type, days_back = 90 } = input;
  const [from, to] = [etDateString(addETDays(new Date(), -days_back)), etDateString()];
  const [lines, categories] = await Promise.all([
    moneyByLine(from, to),
    db('products_catalog').where('best_price', '>', 0)
      .select(db.raw("COALESCE(category, 'uncategorized') as category, COUNT(*) as product_count, SUM(best_price) as total_catalog_cost"))
      .groupByRaw('1').orderByRaw('1'),
  ]);
  const asked = String(service_type || '').split('_')[0].toLowerCase();

  return {
    period: { from, to },
    margins: lines.filter(({ line }) => line.toLowerCase().includes(asked)).map(({ line, revenue, visits, costed, margin }) => ({
      service_line: line, revenue: Math.round(revenue * 100) / 100, visits, visits_with_cost: costed,
      margin_pct: margin == null ? null : Math.round(margin),
    })),
    by_category: categories.map((c) => ({ category: c.category, product_count: parseInt(c.product_count), total_catalog_cost: parseFloat(c.total_catalog_cost) })),
  };
}


function quoteMargin(input) {
  const months = [...new Set(input.months || [])];
  return getQuoteMargin(db, {
    serviceType: input.service_type,
    price: Number(input.price_per_visit),
    visitsPerYear: Number(input.visits_per_year),
    months: months.length ? months : [etParts(new Date()).month],
    grass: input.grass,
    minutesOnJob: Number(input.minutes_on_job) || null,
    sizes: { home: input.home_sqft, ground: input.ground_floor_sqft, lawn: input.lawn_sqft, lot: input.lot_sqft, beds: input.bed_sqft },
  });
}

async function getPriceTrends(input) {
  const { product_name, days_back = 90 } = input;

  const product = await db('products_catalog').whereILike('name', `%${product_name}%`).first();
  if (!product) return { error: `Product "${product_name}" not found` };

  const since = new Date(Date.now() - days_back * 86400000).toISOString();

  // Check approved price changes
  const priceChanges = await db('price_approvals')
    .where('price_approvals.product_id', product.id)
    .where('price_approvals.status', 'approved')
    .where('price_approvals.created_at', '>=', since)
    .join('vendors', 'price_approvals.vendor_id', 'vendors.id')
    .select('price_approvals.*', 'vendors.name as vendor_name')
    .orderBy('price_approvals.created_at');

  // Current pricing across vendors
  const currentPrices = await db('vendor_pricing')
    .where('product_id', product.id)
    .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .select('vendors.name as vendor', 'vendor_pricing.price', 'vendor_pricing.previous_price', 'vendor_pricing.last_checked_at')
    .orderBy('vendor_pricing.price');

  return {
    product: product.name,
    current_best: product.best_price ? parseFloat(product.best_price) : null,
    current_vendor: product.best_vendor,
    current_prices: currentPrices.map(p => ({
      vendor: p.vendor,
      price: parseFloat(p.price || 0),
      previous: p.previous_price ? parseFloat(p.previous_price) : null,
      change: p.previous_price ? parseFloat(p.price) - parseFloat(p.previous_price) : null,
      last_checked: p.last_checked_at,
    })),
    price_history: priceChanges.map(c => ({
      vendor: c.vendor_name,
      old_price: c.old_price ? parseFloat(c.old_price) : null,
      new_price: parseFloat(c.new_price),
      change_pct: c.price_change_pct ? parseFloat(c.price_change_pct) : null,
      date: c.created_at,
    })),
    days_analyzed: days_back,
  };
}


async function getUnpricedSummary() {
  const unpriced = await db('products_catalog')
    .where('needs_pricing', true)
    .select('name', 'category', 'active_ingredient', 'container_size')
    .orderBy('category');

  const byCategory = {};
  unpriced.forEach(p => {
    const cat = p.category || 'uncategorized';
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(p.name);
  });

  const totalProducts = await db('products_catalog').count('* as c').first();
  const pricedCount = await db('products_catalog').where('needs_pricing', false).count('* as c').first();

  return {
    total_unpriced: unpriced.length,
    total_products: parseInt(totalProducts?.c || 0),
    priced: parseInt(pricedCount?.c || 0),
    coverage_pct: parseInt(totalProducts?.c || 0) > 0
      ? Math.round(parseInt(pricedCount?.c || 0) / parseInt(totalProducts?.c || 0) * 100) : 0,
    by_category: Object.entries(byCategory).map(([cat, products]) => ({
      category: cat, count: products.length, products,
    })),
    recommendation: unpriced.length > 20
      ? 'High number of unpriced products. Consider running a bulk price check on the highest-priority categories first.'
      : unpriced.length > 0
        ? `${unpriced.length} products need pricing. Run individual lookups or a targeted bulk check.`
        : 'All products are priced!',
  };
}


// ─── STOCK TRACKING ─────────────────────────────────────────────

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stockFields(p) {
  const onHand = toNumber(p.inventory_on_hand);
  const threshold = toNumber(p.low_stock_threshold);
  return {
    on_hand: onHand,
    unit: p.inventory_unit || null,
    low_stock_threshold: threshold,
    tracked: onHand != null,
    // Zero/negative on-hand is low even without a threshold — products
    // seeded via adjust_stock start with no threshold set, and completion
    // deduction can still block them as out of stock.
    low_stock: onHand != null && (onHand <= 0 || (threshold != null && onHand <= threshold)),
  };
}

// Resolve product_id / product_name input to exactly one catalog row.
// Ambiguous names return the candidates instead of guessing.
async function resolveProduct(input) {
  if (input.product_id) {
    const product = await db('products_catalog').where('id', input.product_id).first();
    return product ? { product } : { error: 'Product not found', code: 'product_not_found' };
  }
  const name = String(input.product_name || '').trim();
  if (!name) return { error: 'product_name or product_id is required', code: 'product_unspecified' };
  const exact = await db('products_catalog').whereRaw('lower(btrim(name)) = ?', [name.toLowerCase()]).limit(2);
  if (exact.length === 1) return { product: exact[0] };
  const literal = name.replace(/[\\%_]/g, '\\$&');
  const matches = exact.length ? exact : await db('products_catalog').whereILike('name', `%${literal}%`).limit(6);
  if (!matches.length) return { error: `Product "${name}" not found in catalog`, code: 'product_not_found' };
  if (matches.length > 1) {
    return {
      error: `Multiple products match "${name}" — retry with product_id`,
      code: 'product_ambiguous',
      candidates: matches.map(inventory.productIdentity),
    };
  }
  return { product: matches[0] };
}

// ─── OPERATOR-NAMED PRODUCT FALLBACK ────────────────────────────
//
// The rigid grammar below only recognizes a handful of phrasings ("add <qty>
// <unit> of <name>", "restock <name>", ...). Real voice-typed operator
// prompts routinely miss it ("we just bought a thing of Taurus... I think
// it's 78 ounces"). When the grammar can't extract a target at all, this
// fallback still requires the OPERATOR's own words (this turn, or their own
// recent prior turns on the same thread — never an assistant turn, tool
// result, attachment, or note) to name exactly the product already sitting
// in the preview. It never widens WHO can name a target, only HOW casually
// they can say it.
//
// Generic catalog vocabulary is never distinctive enough, alone, to ground a
// target — "lesco" and "control" show up in dozens of active product names,
// so a bare mention proves nothing about which one an operator meant. Real
// product identity words (Taurus, Alpine, Bifen, ...) are never on this list.
const GENERIC_PRODUCT_WORDS = new Set([
  'insecticide', 'insecticides', 'termiticide', 'termiticides', 'fungicide', 'fungicides',
  'herbicide', 'herbicides', 'fertilizer', 'fertilizers', 'granular', 'granules', 'liquid',
  'liquids', 'concentrate', 'concentrated', 'professional', 'control', 'bait', 'baits',
  'gel', 'station', 'stations', 'spray', 'sprays', 'pest', 'lawn', 'turf', 'plus', 'with',
  'and', 'bottle', 'bottles', 'jug', 'jugs', 'bag', 'bags', 'gallon', 'gallons', 'ounce',
  'ounces', 'lesco', 'product', 'products', 'inventory', 'stock', 'shelf', 'purchase',
  'purchased', 'chemical', 'chemicals', 'vendor', 'restock', 'reorder', 'order', 'shipment',
]);

// A name token can ground a target only when it is long enough to be a real
// identity word, not a bare number, and not generic catalog vocabulary.
// Whether it is actually distinctive (unique to one active product) is
// decided fresh per call in productsNamedIn — a later catalog addition can
// only ever remove a token's distinctiveness, never silently invent one.
function isCandidateToken(token) {
  return token.length >= 4 && !/^[0-9]+$/.test(token) && !GENERIC_PRODUCT_WORDS.has(token);
}


// Spoken percent (Codex round-2 P2): "20 percent"/"per cent"/"pct" is the
// same concentration qualifier as "20%" — a voice-typed "We bought Southern
// Ag Copper 20 percent" must conflict with a "27.15%" catalog row exactly
// like "20%" would. Spelled-out numbers ("twenty percent", "twenty seven
// percent") count too; percentWordsToValue converts the ones this regex can
// capture (one..twenty, thirty..ninety, and a tens+ones compound).
const PERCENT_WORD_RE = '(?:%|percent\\b|per\\s+cent\\b|pct\\b)';
const NUMBER_WORD_ONES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const NUMBER_WORD_TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const PERCENT_NUMBER_WORD_ALT = `(?:${NUMBER_WORD_TENS.join('|')})(?:[\\s-]+(?:${NUMBER_WORD_ONES.slice(0, 9).join('|')}))?|${NUMBER_WORD_ONES.join('|')}`;
const PERCENT_NUMBER_WORDS_TO_VALUE = Object.fromEntries([
  ...NUMBER_WORD_ONES.map((word, i) => [word, i + 1]),
  ...NUMBER_WORD_TENS.map((word, i) => [word, (i + 2) * 10]),
]);
// "twenty seven" → 27; a lone tens or ones word converts directly; anything
// else (a malformed compound the regex still matched loosely) yields null —
// never counted as a concentration rather than guessed at.
function percentWordsToValue(phrase) {
  const words = phrase.toLowerCase().trim().split(/[\s-]+/);
  if (words.length === 1) return PERCENT_NUMBER_WORDS_TO_VALUE[words[0]] ?? null;
  const [tens, ones] = words;
  const tensValue = PERCENT_NUMBER_WORDS_TO_VALUE[tens];
  const onesValue = PERCENT_NUMBER_WORDS_TO_VALUE[ones];
  return tensValue != null && tensValue >= 20 && tensValue % 10 === 0 && onesValue != null && onesValue < 10
    ? tensValue + onesValue : null;
}

// The codebase treats "10% SC" and "20% SC" as different products — ANY
// match (full catalog name, alias, or distinctive token) must not ignore a
// concentration or formulation qualifier that sits immediately BEFORE or
// AFTER the matched span in the operator's RAW text (a qualifier INSIDE the
// span is already accounted for — matching the name/alias string at all
// proves it's consistent). This is the ONE place that check happens —
// qualifierConflict, called from every match branch in productsNamedIn.
//
// Closed formulation-code set; single letters (F, G, L) are too ambiguous in
// free text to trust. "AS" (aqueous suspension) is deliberately left out —
// it's an ordinary English word ("Taurus AS to add...", a real production
// prompt) and a code this collision-prone is not worth the false positives.
// "FL" is left out for the same reason: "fl oz" (fluid ounces) is the most
// common unit phrase in these prompts, and "fl" sitting right next to a
// match would otherwise misread as the FL code every time. "ME" is left out
// too: "get me Taurus SC" puts the word "me" right before the name. Sorted
// longest-first so "WDG"/"WSG" are never shadowed by the shorter "WG".
const FORMULATION_CODES = ['SC', 'SE', 'EC', 'EW', 'CS', 'WG', 'WDG', 'WSG', 'WP', 'WSP',
  'SG', 'SL', 'SP', 'DF', 'DG', 'GR', 'TC', 'RTU']
  .sort((a, b) => b.length - a.length);
const FORMULATION_CODE_ALT = FORMULATION_CODES.join('|');
// A qualifier is adjacent to a match when only punctuation or whitespace
// (any non-alphanumeric run: commas, colons, quotes, parentheses, ...) sits
// between them, checked in both directions (qualifiersFollowing /
// qualifiersPreceding). "Taurus SC: 20%" and "Taurus SC (20%)" both carry
// the qualifier. A bare number with no '%'/"percent" is still not a
// concentration on its own ("Taurus 78 ounces") — but a bare STRENGTH number
// immediately followed by a formulation code IS a qualifier ("Armada 20 WDG"
// against a "Armada 50 WDG" catalog row): the middle alternative below
// captures the number and the code as one pair, checked together in
// qualifierConflict. Groups: 1 = digit concentration, 2 = spelled-out
// concentration (converted via percentWordsToValue), 3+4 = a bare strength
// number + formulation code pair, 5 = a bare formulation code alone.
const QUALIFIER_AFTER_RE = new RegExp(
  `^[^a-zA-Z0-9]*(?:(\\d+(?:\\.\\d+)?)\\s*${PERCENT_WORD_RE}|(${PERCENT_NUMBER_WORD_ALT})\\s*(?:percent\\b|per\\s+cent\\b|pct\\b)|(\\d+(?:\\.\\d+)?)\\s*(${FORMULATION_CODE_ALT})\\b|(${FORMULATION_CODE_ALT})\\b)`, 'i',
);
// Reading backward, a qualifier must also START on a word boundary: the
// code "SE" must not be read out of "Please", nor "1.5%" out of "21.5%".
// Same group layout as QUALIFIER_AFTER_RE.
const QUALIFIER_BEFORE_RE = new RegExp(
  `(?:(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*${PERCENT_WORD_RE}|\\b(${PERCENT_NUMBER_WORD_ALT})\\s*(?:percent\\b|per\\s+cent\\b|pct\\b)|(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*(${FORMULATION_CODE_ALT})\\b|\\b(${FORMULATION_CODE_ALT})\\b)[^a-zA-Z0-9]*$`, 'i',
);

function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Every place in the RAW operator text where this whole-word phrase (the full
// catalog name's words, an alias's own words, or a single distinctive token)
// occurs. Punctuation/whitespace may separate the phrase's own words,
// mirroring containsWholeWords' tolerance. Returns [{ start, end }, ...].
// Between a digit and a letter (either order, inside a word or between two
// words) a separator is optional, so a catalog "Barricade 65WG" matches a
// spoken "65 WG" and an "Armada 50 WDG" matches "50WDG". So is it between
// two single letters ("Bifen I/T" matches "Bifen IT"). Elsewhere words still
// need a separator between them.
const DIGIT_LETTER_BOUNDARY = /(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/i;
function phrasePattern(words) {
  return words.map((word, i) => {
    const inner = word.split(DIGIT_LETTER_BOUNDARY).map(escapeRegExpLiteral).join('[^a-zA-Z0-9]*');
    if (i === 0) return inner;
    // Two single letters in a row ("I/T") also match spoken compact ("IT").
    const boundary = /\d$/.test(words[i - 1]) !== /^\d/.test(word) || (words[i - 1].length === 1 && word.length === 1);
    return `${boundary ? '[^a-zA-Z0-9]*' : '[^a-zA-Z0-9]+'}${inner}`;
  }).join('');
}
function findPhraseSpansInRawText(rawText, words) {
  const pattern = phrasePattern(words);
  return [...rawText.matchAll(new RegExp(`\\b${pattern}\\b`, 'gi'))]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
}

// The concentration(s)/formulation code(s)/number+code pair(s) immediately
// trailing `fromIndex`, reading forward. Raw text, so '%' survives
// (normalizeForMatch drops it).
function qualifiersFollowing(rawText, fromIndex) {
  let rest = rawText.slice(fromIndex);
  const concentrations = [];
  const formulations = [];
  const numberCodes = [];
  let step = QUALIFIER_AFTER_RE.exec(rest);
  while (step) {
    if (step[1] !== undefined) concentrations.push(Number(step[1]));
    else if (step[2] !== undefined) { const value = percentWordsToValue(step[2]); if (value != null) concentrations.push(value); }
    else if (step[3] !== undefined) numberCodes.push({ number: Number(step[3]), code: step[4].toUpperCase() });
    else formulations.push(step[5].toUpperCase());
    rest = rest.slice(step[0].length);
    step = QUALIFIER_AFTER_RE.exec(rest);
  }
  return { concentrations, formulations, numberCodes };
}

// The concentration(s)/formulation code(s)/number+code pair(s) immediately
// preceding `toIndex`, reading backward (each found qualifier must reach
// all the way to `toIndex` through only separator characters — mirrors
// qualifiersFollowing).
function qualifiersPreceding(rawText, toIndex) {
  let rest = rawText.slice(0, toIndex);
  const concentrations = [];
  const formulations = [];
  const numberCodes = [];
  let step = QUALIFIER_BEFORE_RE.exec(rest);
  while (step) {
    if (step[1] !== undefined) concentrations.push(Number(step[1]));
    else if (step[2] !== undefined) { const value = percentWordsToValue(step[2]); if (value != null) concentrations.push(value); }
    else if (step[3] !== undefined) numberCodes.push({ number: Number(step[3]), code: step[4].toUpperCase() });
    else formulations.push(step[5].toUpperCase());
    rest = rest.slice(0, step.index);
    step = QUALIFIER_BEFORE_RE.exec(rest);
  }
  return { concentrations, formulations, numberCodes };
}

// Does a match of `words` (any match type — full name, alias, or a single
// distinctive token) conflict with `productNameRaw`, given qualifiers found
// immediately before or after the matched span in the RAW text? No qualifier
// captured at all ⇒ never a conflict (e.g. "Taurus" alone, or "Taurus 78
// ounces" — a bare number is not a concentration). Any qualifier captured
// must ALL appear in the product's own catalog name — a formulation code as
// a normalized whole token, a concentration as an exact numeric match against
// the percent numbers in the name's raw text — or it's a conflict. The ONE
// chokepoint for this check; every productsNamedIn match branch calls it.
// `phrases` is every phrase the text names this product by (see
// productsNamedIn), each already carrying its own body-region-filtered
// `spans` (a note/message body mention was never "named" in the first place,
// so it's never checked for a qualifier either). Every surviving occurrence
// of each phrase is checked: "We have Taurus SC on the shelf. We bought
// Taurus SC 20%" conflicts on its second mention even though the first is
// clean.
// `identityNames` are the product's catalog name and its registered aliases:
// a qualifier in any of them is part of the product's identity ("Velista
// WDG" is a registered alias of "Velista").
//
// N-P-K analysis parsing (separators, mixed dashes, cued dates) lives in utils/fertilizer-analysis.js.
function qualifierConflict(rawText, phrases, identityNames) {
  const { normalizeForMatch } = require('../purchase-receipts/product-matcher');
  const nameTokens = new Set(identityNames.flatMap((name) => normalizeForMatch(name).split(' ')));
  const nameConcentrations = identityNames.flatMap((name) => [...String(name).matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1])));
  const nameAnalyses = new Set(identityNames.flatMap((name) => analysesIn(name)));
  // An analysis only matters for a product whose OWN identity (catalog name
  // or a registered alias) names one (Codex round-13 P2): with no analysis
  // anywhere in its identity, nameAnalyses is empty and no analysis-shaped
  // text in the operator's words can ever conflict with it — a plain
  // "Taurus SC" (no analysis) is never refused by a date, a mixed number,
  // or anything else analysis-shaped sitting anywhere in the sentence.
  const analysisConflict = nameAnalyses.size > 0 && analysesIn(rawText).some((analysis) => !nameAnalyses.has(analysis));
  return analysisConflict || phrases.some((phrase) => phrase.spans.some((span) => {
    const before = qualifiersPreceding(rawText, span.start);
    const after = qualifiersFollowing(rawText, span.end);
    const formulations = [...before.formulations, ...after.formulations];
    const concentrations = [...before.concentrations, ...after.concentrations];
    const numberCodes = [...before.numberCodes, ...after.numberCodes];
    return !formulations.every((code) => nameTokens.has(code.toLowerCase()))
      || !concentrations.every((n) => nameConcentrations.includes(n))
      // "65 WG" or "65WG" in the text agrees with either "65 WG" or "65WG" in
      // the catalog name.
      || !numberCodes.every((nc) => (nameTokens.has(String(nc.number)) && nameTokens.has(nc.code.toLowerCase()))
        || nameTokens.has(`${nc.number}${nc.code.toLowerCase()}`));
  }));
}

// ─── CLOSED-VOCABULARY RESIDUAL RULE ────────────────────────────
//
// Every prose heuristic tried here — proximity/capitalization, a purchase-
// cue-word regex, a note/message-body detector, a negation detector — chased
// one more failing pre-push-audit prompt without ever converging. Replaced
// with ONE structural rule: a text grounds product P only when, after
// removing every RAW occurrence of P's own name/alias/distinctive-token
// mentions from the text, EVERY remaining word is a number or belongs to a
// small, closed, documented vocabulary (CLOSED_VOCAB). A leftover word
// outside that vocabulary — "used", "unlisted", "chemical", "adjustments",
// "instead", "not", "notes", "customer" — is content the fallback can't
// read, so the text grounds nothing rather than guess at what it means.
// This is what isBareFollowUp ("1 bottle", "78 ounces", "Yes") and
// productsNamedIn's naming check both reduce to; see isClosedVocabResidual.
//
// Deliberately NOT in the vocabulary: not, no, instead, rather, except, but,
// used, before, notes, note, text, message, saying, customer, and every
// other content word — a leftover instance of any of these already refuses
// the text, with no need for its own special-cased detector ("We used
// Taurus SC before, but bought Unlisted Chemical today; add 2 jugs of that
// to inventory" refuses because "used"/"but"/"unlisted"/"chemical" all
// survive removing the one genuine "Taurus SC" mention).
// The one closed, documented list of discourse/politeness filler words —
// spread into CLOSED_VOCAB below (so a leftover filler word never blocks
// the residual rule) AND used to build LEADING_FILLER_RE further down (see
// isQuestion), so the two can never drift apart again. Codex round-11 P2:
// "please" was in CLOSED_VOCAB but missing from the old hand-maintained
// LEADING_FILLER_RE, so "Please, did we receive..." read as a statement.
// Deliberately excludes modal/auxiliary verbs (can, could, would, will, do,
// did, have, has, had, is, are, was, were) — those carry real grammatical
// signal for REQUEST_START_RE / QUESTION_START_RE / the aux-inversion check
// and must never be stripped as if they were content-free filler.
// "question" is NOT here: announcing one ("Quick question, we received two
// bottles of Taurus SC") makes the whole prompt a question (see
// QUESTION_WORD_RE), and it must never count as a neutral closed-vocabulary
// word either.
const FILLER_WORDS = [
  'please', 'pls', 'plz', 'kindly', 'hey', 'hi', 'hello', 'ok', 'okay',
  'so', 'and', 'also', 'um', 'uh', 'well', 'oh', 'yeah', 'yes', 'alright',
  'now', 'just', 'quick',
];
const CLOSED_VOCAB = new Set([
  // pronouns/determiners
  'i', 'we', 'you', 'it', 'its', 's', 'this', 'that', 'these', 'those',
  // contraction fragments once the apostrophe is dropped ("we've", "we're",
  // "we'll", "I'm", "we'd"); "n't" leaves "didn"/"don", which stay outside
  're', 've', 'll', 'm', 'd',
  'a', 'an', 'the', 'some', 'more', 'another', 'our', 'your', 'my', 'me', 'us', 'them', 'they',
  // discourse/politeness filler (the shared FILLER_WORDS list above)
  ...FILLER_WORDS,
  // auxiliaries (grammatical, never filler — kept out of FILLER_WORDS)
  'can', 'could', 'would', 'will', 'go', 'ahead', 'do', 'did',
  'is', 'was', 'are', 'were', 'be', 'been', 'have', 'has', 'had', 'got', 'get', 'think', 'guess',
  // prepositions/conjunctions
  'of', 'to', 'in', 'into', 'for', 'on', 'at', 'as', 'and', 'with', 'from', 'by', 'up',
  // purchase/stock words
  'add', 'added', 'adding', 'bought', 'buy', 'purchase', 'purchased', 'picked', 'pick',
  'received', 'receive', 'restock', 'restocked', 'reorder', 'reordered', 'order', 'ordered',
  'log', 'logged', 'record', 'recorded', 'put', 'count', 'stock', 'inventory', 'shelf',
  'delivered', 'arrived', 'came',
  // quantity words
  ...NUMBER_WORD_ONES, ...NUMBER_WORD_TENS, 'hundred', 'dozen', 'half', 'quarter', 'couple', 'few', 'several',
  // units/containers
  'oz', 'ounce', 'ounces', 'fl', 'fluid', 'gal', 'gallon', 'gallons', 'qt', 'quart', 'quarts',
  'pt', 'pint', 'pints', 'lb', 'lbs', 'pound', 'pounds', 'g', 'gram', 'grams', 'kg', 'ml', 'l',
  'liter', 'liters', 'each', 'item', 'items', 'bottle', 'bottles', 'jug', 'jugs', 'bag', 'bags',
  'case', 'cases', 'box', 'boxes', 'pail', 'pails', 'can', 'cans', 'container', 'containers',
  'tube', 'tubes', 'pack', 'packs', 'thing', 'things', 'unit', 'units', 'bucket', 'buckets',
  // spoken concentration (a percent is a unit for a number, same as "oz" —
  // needed alongside qualifierConflict's own spoken-percent support so a
  // clean "20 percent" mention doesn't strand "percent" as content)
  'percent', 'pct', 'per', 'cent',
  // time
  'today', 'yesterday', 'tonight', 'morning',
]);

// Every RAW word (lowercased, non-alphanumeric runs collapsed to a
// separator) in `rawText`, once the character ranges in `spans` are blanked
// out. `spans` are exactly the matched occurrences of the product mention(s)
// under test — nothing else is ever removed.
function residualWords(rawText, spans) {
  // UTF-16 code units, the same units the regex span offsets count in (an
  // emoji before the name would otherwise shift every blanked position).
  const chars = rawText.split('');
  for (const span of spans) {
    for (let i = span.start; i < span.end; i++) chars[i] = ' ';
  }
  return chars.join('').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

// Every leftover word must be a number or in CLOSED_VOCAB. An empty residual
// (the whole text was the removed span(s), or nothing was removed and the
// text was already all-vocabulary) trivially passes.
function isClosedVocabResidual(rawText, spans = []) {
  return residualWords(rawText, spans).every((word) => /^[0-9]+(?:\.[0-9]+)?$/.test(word) || CLOSED_VOCAB.has(word));
}

// A prior operator turn — or the current prompt — may only stand in for
// naming a product when it names NONE of them (checked by the caller via
// productsNamedIn before calling this) and every one of its own words is a
// number or in CLOSED_VOCAB: a genuine bare follow-up ("1 bottle", "78
// ounces", "Yes", "add it"). "we got a new jug of Unlisted Chemical" is NOT
// bare — "unlisted"/"chemical" survive — so it must stand on its own, never
// borrowing a name from an earlier turn.
// A strength or formulation in a follow-up ("20%", "20 percent", "SC") is
// about WHICH product, so it can't borrow one from an earlier turn: the
// borrowed product's own qualifiers were never checked against it.
const FOLLOW_UP_QUALIFIER_RE = new RegExp(`%|\\b(?:percent|pct|per\\s+cent)\\b|(?:\\b|\\d)(?:${FORMULATION_CODE_ALT})\\b`, 'i');
function isBareFollowUp(text) {
  // At least one word: a reply of only punctuation ("?", "...") says nothing
  // and never borrows a product from an earlier turn. An N-P-K analysis is
  // an identity qualifier like a percent or a formulation code: "0-0-20"
  // after "K-Flow 0-0-25" corrects the product, so it never borrows it — and
  // as a turn the look-back meets, it stops the look-back instead of being
  // skipped (2026-09-27 pre-push audit). A cued date isn't an analysis.
  return residualWords(text, []).length > 0 && isClosedVocabResidual(text)
    && !FOLLOW_UP_QUALIFIER_RE.test(text) && analysesIn(text).length === 0;
}

// Which ACTIVE catalog products does operator text name? A product is named
// by its full catalog name, one of its product_aliases, or a name token that
// belongs to it ALONE across the active catalog — each matched as whole
// words (never a substring of a longer word), searched over the FULL raw
// text. A product is actually NAMED only when, after every one of its own
// mention spans is removed, the CLOSED_VOCAB residual rule passes (see
// above) — this is what replaces targetClause (which stripped a real catalog
// name's own punctuation, e.g. an alias like "Premium: Dispatch wetting
// agent" or 'We bought "Taurus SC"') and every prior prose heuristic.
// Returns { named, conflict }: `named` is a Set of product ids (0 = nothing
// named, 1 = grounded, 2+ = ambiguous — the caller refuses rather than
// guessing); `conflict` is true when a match (of ANY type — full name,
// alias, or token) was disqualified by a concentration/formulation qualifier
// sitting immediately before or after the matched span that doesn't match
// that product's own catalog name (e.g. "Taurus SC 20%" or "20% Taurus SC"
// naming only a plain "Taurus SC" catalog row, or "Taurus 20% SC" naming
// only a "Taurus 10% SC" row) — a conflict never grounds, on this text or
// any other (see resolveByOperatorGrounding). See qualifierConflict for the
// one check every match type routes through.
const NOUN_POSITION_UNITS = 'fl\\s*oz|oz|ounces?|gal(?:lons?)?|gals|qts?|quarts?|pts?|pints?|lbs?|pounds?|g|grams?|kg|ml|l|liters?'
  + '|each|items?|bottles?|jugs?|bags?|cases?|box(?:es)?|pails?|cans?|containers?|tubes?|packs?|things?|units?|buckets?';
// A spoken quantity: a/an, hundred, dozen, or a number word including tens+ones
// compounds ("twenty one"), the same forms the percent parser reads.
const NOUN_POSITION_NUMBER_WORDS = `a|an|hundred|dozen|${PERCENT_NUMBER_WORD_ALT}`;
const NOUN_POSITION_BEFORE_RE = new RegExp('(?:\\bof'
  + `|(?:\\b\\d+(?:\\.\\d+)?|\\b(?:${NOUN_POSITION_NUMBER_WORDS}))\\s*(?:${NOUN_POSITION_UNITS})(?:\\s+of)?`
  + ')[^a-zA-Z0-9]*$', 'i');
// Also a noun position: right after a purchase word when a quantity follows
// ("we bought Taurus, eleven ounces"). "We received the dispatch today" has
// no quantity after it, so the shipment reading wins and it names nothing.
const PURCHASE_BEFORE_RE = /\b(?:bought|purchased|got|received|restocked|reordered|ordered|add|added|picked\s+up)(?:\s+(?:a|an|the|some|more|another))?[^a-zA-Z0-9]*$/i;
const QUANTITY_AFTER_RE = new RegExp(`^[^a-zA-Z0-9]*(?:\\d+(?:\\.\\d+)?|(?:${NOUN_POSITION_NUMBER_WORDS}))\\s*(?:${NOUN_POSITION_UNITS})\\b`, 'i');
function inNounPosition(rawText, start, end) {
  const before = rawText.slice(Math.max(0, start - 40), start);
  if (NOUN_POSITION_BEFORE_RE.test(before)) return true;
  return PURCHASE_BEFORE_RE.test(before) && QUANTITY_AFTER_RE.test(rawText.slice(end, end + 40));
}

async function productsNamedIn(rawText) {
  const named = new Set();
  let conflict = false;
  if (!rawText) return { named, conflict };
  const { normalizeForMatch } = require('../purchase-receipts/product-matcher');
  const products = await db('products_catalog').where({ active: true }).select('id', 'name');
  const aliasRows = await db('product_aliases as pa')
    .join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .where('pc.active', true)
    .select('pa.alias_name', 'pa.product_id');

  // A token shared by 2+ active products' names proves nothing on its own.
  const tokenOwners = new Map(); // normalized token -> Set(productId)
  for (const p of products) {
    for (const token of normalizeForMatch(p.name).split(' ')) {
      if (!isCandidateToken(token)) continue;
      if (!tokenOwners.has(token)) tokenOwners.set(token, new Set());
      tokenOwners.get(token).add(p.id);
    }
  }

  for (const p of products) {
    const nameNorm = normalizeForMatch(p.name);
    // Every match type routes through the same qualifierConflict chokepoint
    // — a full-name match is NOT exempt: "Taurus SC 20%" matches the full
    // name "Taurus SC", but the trailing "20%" still has to agree with the
    // catalog row (see qualifierConflict's own doc for why a qualifier
    // INSIDE the matched span needs no separate check).
    // Every phrase that could name this product (full name, each alias,
    // each distinctive token) is checked for its RAW occurrences.
    // A name or alias that normalizes to nothing (whitespace or punctuation
    // only) would build an empty pattern matching every word boundary.
    const phraseWords = [
      nameNorm.split(' '),
      ...aliasRows.filter((a) => a.product_id === p.id).map((a) => normalizeForMatch(a.alias_name).split(' ')),
      ...nameNorm.split(' ').filter((token) => isCandidateToken(token) && tokenOwners.get(token)?.size === 1).map((token) => [token]),
    ].filter((words) => words.join('') !== '');
    const phrases = phraseWords
      .map((words) => ({ single: words.length === 1, spans: findPhraseSpansInRawText(rawText, words) }))
      .filter((phrase) => phrase.spans.length > 0);
    if (!phrases.length) continue;
    // Named only by a lone word (a distinctive token or a one-word alias):
    // that word must stand where a product name stands (inNounPosition): after
    // "of" or a quantity ("a jug of Taurus", "78 oz Taurus"), or after a
    // purchase word with a quantity following ("bought Taurus, eleven
    // ounces"). A verb use ("Can you dispatch this order?") or a common noun
    // ("We received the dispatch today") names nothing.
    if (phrases.every((phrase) => phrase.single)
      && !phrases.some((phrase) => phrase.spans.some((span) => inNounPosition(rawText, span.start, span.end)))) continue;
    // The residual rule: remove every one of THIS product's own mention
    // spans (every match type combined — a full-name match and its own
    // token match cover the same ground) and require the rest of the text
    // to be closed-vocabulary. Not naming (continue, no conflict) when it
    // fails — insufficient/unreadable evidence, never a reason to block a
    // prior-turn fallback the way a genuine qualifier conflict does.
    const allSpans = phrases.flatMap((phrase) => phrase.spans);
    if (!isClosedVocabResidual(rawText, allSpans)) continue;
    const identityNames = [p.name, ...aliasRows.filter((a) => a.product_id === p.id).map((a) => a.alias_name)];
    if (qualifierConflict(rawText, phrases, identityNames)) { conflict = true; continue; }
    named.add(p.id);
  }
  return { named, conflict };
}

// Does the operator's own text (this prompt, or — only when this prompt
// names nothing AND is a bare follow-up — their own recent prior turns)
// ground the preview's product? Returns { productId } (allow),
// { mismatch: true } (a different single product was named —
// target_relationship_mismatch), or null (no grounding found; the caller
// keeps its original clarification refusal, which also covers "named 2+
// products"). Called only where the grammar found no target at all.
// The fallback's words must ask for the tool's own operation. Each text
// reads as ONE operation, in this order of precedence:
// - arrival or completed-purchase words (bought, received, arrived...) mean
//   a receipt, even beside the noun "order" ("The Taurus SC order arrived;
//   add two bottles");
// - otherwise ordering words (order, reorder, restock, buy) mean an order
//   ("please buy Taurus SC", "add Taurus to the reorder list");
// - otherwise recording words (add, log, record, put) mean a receipt.
// adjust_stock needs a receipt and grounds only a restock preview (never a
// count or a write-off); create_restock_request needs an order.
const ARRIVAL_WORDS = new Set(['bought', 'purchased', 'picked', 'received', 'restocked', 'delivered', 'arrived', 'came', 'got']);
const ORDER_WORDS = new Set(['order', 'ordered', 'reorder', 'reordered', 'restock', 'buy']);
const RECORDING_WORDS = new Set(['receive', 'add', 'added', 'adding', 'put', 'log', 'logged', 'record', 'recorded']);
// The verb "purchase" asks for an order ("please purchase two bottles"); the
// noun after a determiner ("we added your purchase") names nothing.
const PURCHASE_VERB_RE = /(?<!\b(?:your|our|the|a|this|that|my|their)\s)\bpurchase\b/;
function textOperation(text) {
  const { normalizeForMatch } = require('../purchase-receipts/product-matcher');
  const normalized = normalizeForMatch(text);
  const words = normalized.split(' ');
  if (words.some((word) => ARRIVAL_WORDS.has(word))) return 'receipt';
  if (words.some((word) => ORDER_WORDS.has(word)) || PURCHASE_VERB_RE.test(normalized)) return 'order';
  return words.some((word) => RECORDING_WORDS.has(word)) ? 'receipt' : null;
}

// A question asks to read, never to write: "Did we receive two bottles of
// Taurus SC?" grounds nothing. Polite requests ("Can you add...", "Could
// you add...?") are not questions.
const QUESTION_START_RE = /^\s*(?:did|do|does|have|has|had|is|are|was|were|how|what|when|where|why|who|which|any)\b/i;
const REQUEST_START_RE = /^\s*(?:please\s+)?(?:can|could|would|will)\s+you\b/i;
// Leading greetings and fillers ("Hey, did we receive...", "Please, did we
// receive...") are skipped before the question-start check. Built from the
// single shared FILLER_WORDS list (see its own doc comment above
// CLOSED_VOCAB) so a word added there is automatically stripped here too —
// any punctuation/whitespace may separate a run of several filler words
// ("um so please, have we received...").
const LEADING_FILLER_RE = new RegExp(`^\\s*(?:(?:${FILLER_WORDS.join('|')})\\b[\\s,.:;!-]*)+`, 'i');
// A clause boundary a question can start fresh after ("Taurus SC — did we
// receive two bottles" is a question even though it doesn't start with
// one). Also used to re-run the filler strip + question-start check at the
// head of every clause, not just the whole text's own head.
const CLAUSE_SPLIT_RE = /[,;:.!?]+|[-–—]+/;
// A non-modal auxiliary immediately followed by its subject, ANYWHERE in
// the text — not just at a clause head — is a spoken-question inversion
// regardless of where it lands ("two bottles of Taurus SC did we receive
// them"). Modals (can/could/would/will) are deliberately excluded: "can
// you"/"could you" stay requests, never questions (REQUEST_START_RE).
const AUX_INVERSION_RE = /\b(?:did|do|does|have|has|had)(?:n['’]?t)?\s+(?:we|you|they|i)\b/i;
// The operator announcing a question anywhere ("quick question", "I have a
// question") makes the prompt a question, whatever its grammar.
const QUESTION_WORD_RE = /\bquestions?\b/i;
function isQuestion(text) {
  const raw = String(text || '');
  // A polite REQUEST ("Can you add...", "Could you add...?") is never a
  // question even when it ends with '?' or contains an aux-inversion
  // elsewhere — checked once against the whole text (after its own leading
  // filler is stripped), exactly as before.
  if (REQUEST_START_RE.test(raw.replace(LEADING_FILLER_RE, ''))) return false;
  const clauses = raw.split(CLAUSE_SPLIT_RE)
    .map((clause) => clause.replace(LEADING_FILLER_RE, '').trim())
    .filter(Boolean);
  if (clauses.some((clause) => QUESTION_START_RE.test(clause))) return true;
  if (AUX_INVERSION_RE.test(raw) || QUESTION_WORD_RE.test(raw)) return true;
  return /\?\s*$/.test(raw);
}

// A statement about the FUTURE, ability, or obligation is not a write
// instruction — exactly like a question, it describes something rather
// than asking for it to be done now (Codex round-13 P2: "We will receive
// two bottles of Taurus SC today" and "We can receive two bottles of
// Taurus SC" both grounded a restock card for a shipment that hasn't
// arrived; base-form "receive" reads as a receipt with no tense check at
// all). A subject pronoun immediately followed by a modal verb, or its
// contraction, is a modal statement: "we will", "we can", "we'll" (curly
// or straight apostrophe), and the apostrophe-less "we ll" normalizeForMatch
// leaves once it collapses "we'll" to two words. The pronoun must come
// FIRST — "Can you ...?"/"Could you ...?" are requests (REQUEST_START_RE
// already reads them as non-questions) and must keep grounding, and this
// order requirement is exactly why they never match here either. A bare
// "can"/"cans" naming a container unit ("two cans of Taurus SC") never
// matches: nothing here reads "can" unless a subject pronoun sits directly
// before it.
const MODAL_WORD_ALT = 'can|could|would|will|shall|should|may|might|must';
const MODAL_STATEMENT_RE = new RegExp(
  `\\b(?:i|we|you|they|he|she|it)\\b(?:['’]?\\s*(?:ll|d)\\b|\\s+(?:${MODAL_WORD_ALT})\\b)`,
  'i',
);
// An infinitive write ("have to receive", "are to receive", "got to
// receive") is the same future/obligation statement spelled without a
// modal verb: an obligation-carrying verb (have/has/had/am/is/are/was/
// were/got) immediately before "to <write verb>". Requiring that lead-in —
// never a bare "to <verb>" anywhere in the text — matters: real
// ungrammatical voice-typed prompts routinely drop an ordinary "to add"
// into a sentence with no obligation sense at all ("...a thing of Taurus
// as to add this to your inventory..." must still ground).
const INFINITIVE_OBLIGATION_LEAD_ALT = 'have|has|had|am|is|are|was|were|got';
const INFINITIVE_WRITE_VERB_ALT = 'receive|add|put|log|record|restock|buy|order|reorder|purchase';
const INFINITIVE_WRITE_RE = new RegExp(
  `\\b(?:${INFINITIVE_OBLIGATION_LEAD_ALT})\\s+to\\s+(?:${INFINITIVE_WRITE_VERB_ALT})\\b`,
  'i',
);
// The one check every operator-grounding gate uses in place of a bare
// isQuestion: a question, a modal statement, or an infinitive write are all
// read-only or future/hypothetical, never a write instruction right now.
function isNotAnInstruction(text) {
  const raw = String(text || '');
  return isQuestion(raw) || MODAL_STATEMENT_RE.test(raw) || INFINITIVE_WRITE_RE.test(raw);
}
// `texts` run newest first: the current prompt, any bare turns the look-back
// skipped, then the turn that named the product. The newest text with an
// operation decides, so "It arrived, one bottle" after "Order Taurus SC" is
// a receipt, and so is "1 bottle" after "We ordered Taurus SC" then "It
// arrived".
function operationMatches(toolName, texts, preview) {
  // A correction after a receipt ("that was 2 gallons, not 2 quarts") asks for no operation of its own: it corrects the
  // receipt an EARLIER operator turn described, so that turn must read as a receipt.
  if (toolName === 'adjust_stock' && preview.movement_type === 'correction' && CORRECTION_FOLLOW_UP_RE.test(texts[0] || '')) {
    return texts.slice(1).map(textOperation).find(Boolean) === 'receipt';
  }
  const operation = texts.map(textOperation).find(Boolean) || null;
  if (toolName === 'adjust_stock') {
    return operation === 'receipt' && (preview.movement_type == null || preview.movement_type === 'restock');
  }
  // Receiving a restock request is a receipt of the request's own product.
  if (toolName === 'update_restock_request') return operation === 'receipt' && preview.action === 'receive';
  return toolName === 'create_restock_request' && operation === 'order';
}

// A read request the operator may add after the receipt ("..., show me what we have now"). A CLOSED grammar: show or tell
// me, then one of a few fixed read-only asks for the count, then end of text. Anything else after "show/tell me" ("the
// balance but do not record this again", "what we have instead") is not a read tail, so it is never stripped: the prompt
// stays whole, the leftover words fail the closed-vocabulary rule, nothing grounds, and the bar asks. A negation or a
// conflicting instruction can only ever sit outside this grammar, so none is dropped. A bare "Show me ..." has nothing
// before it and is not stripped either.
const READ_TAIL_ASK = '(?:what we have(?: now| left| on hand)?|how much we have(?: now| left| on hand)?|the (?:new )?(?:on[- ]hand(?: count| amount| total)?|total|count|stock|amount|balance))';
const READ_TAIL_RE = new RegExp(`^(.+?)\\s*[,;]?\\s*(?:and\\s+)?(?:then\\s+)?(?:please\\s+)?(?:show|tell)\\s+me\\s+${READ_TAIL_ASK}\\s*[.!?]*\\s*$`, 'i');
const RECEIPT_TOOL_NAMES = new Set(['adjust_stock', 'update_restock_request']);
function withoutReadTail(toolName, prompt) {
  if (!RECEIPT_TOOL_NAMES.has(toolName)) return prompt;
  const match = String(prompt || '').match(READ_TAIL_RE);
  return match && match[1].trim() ? match[1].trim() : prompt;
}

// "Reorder four more jugs of Talak from the vendor and record the three that just came in": the first clause asks for an
// order the bar cannot place, the second records a receipt. The receipt clause names no product, so it takes the one the
// order clause names. Both clauses must read cleanly (a closed vocabulary around exactly one product), else nothing grounds.
const ORDER_THEN_RECEIPT_RE = /^\s*(?:please\s+)?(?:re)?order\s+(.+?)(?:\s+from\s+(?:the|our)\s+(?:vendor|supplier))?\s*(?:,|;|\band\b)\s*(?:then\s+)?((?:record|log|add)\s+.+?)[.!]?\s*$/i;
function orderThenReceiptClauses(text) {
  const match = String(text || '').match(ORDER_THEN_RECEIPT_RE);
  return match ? { orderPart: match[1], receiptPart: match[2] } : null;
}

// "that was 2 gallons, not 2 quarts": a stated correction of the amount just recorded. A closed grammar (amounts only).
const CORRECTION_AMOUNT = '(?:[0-9]+(?:\\.[0-9]+)?|one|two|three|four|five|six|seven|eight|nine|ten)\\s*(?:fl\\s*oz|oz|ounces?|gal(?:lons?)?|qts?|quarts?|pts?|pints?|lbs?|pounds?|liters?|ml|grams?|kg|bottles?|jugs?|bags?|cases?|cans?|containers?)';
const CORRECTION_FOLLOW_UP_RE = new RegExp(`^\\s*(?:(?:no|sorry|oops|actually)\\b[\\s,.:;!-]*)*(?:that|it|this)\\s+(?:was|is)\\s+${CORRECTION_AMOUNT}\\s*[,;]?\\s*(?:and\\s+)?not\\s+${CORRECTION_AMOUNT}\\s*[.!]?\\s*$`, 'i');

const TARGET_UNAVAILABLE = Object.freeze({ error: 'Choose the exact product or restock request for this action.', code: 'target_clarification_required' });

async function resolveByOperatorGrounding(prompt, preview, actorId, threadId, { observedSeq = null, toolName = null } = {}) {
  const grounded = await groundOperatorNamedProduct(prompt, preview, actorId, threadId, { observedSeq, toolName });
  if (grounded?.productId) return { productId: grounded.productId };
  return grounded?.mismatch ? { ...TARGET_UNAVAILABLE, code: 'target_relationship_mismatch' } : TARGET_UNAVAILABLE;
}

// "We received 2 gallons of Taurus SC": the operator named exactly the product the receive preview acts on, and that product
// has exactly one active restock request (the one being received). Anything else asks, as before.
async function resolveReceiptByNamedProduct(prompt, preview, actorId, threadId, threadSeq) {
  const grounded = await resolveByOperatorGrounding(prompt, preview, actorId, threadId, { observedSeq: threadSeq, toolName: 'update_restock_request' });
  if (grounded.error) return grounded;
  const { requests } = await require('../inventory-restock-queue').listRestockRequests({
    productId: grounded.productId, status: 'active', limit: 2,
  });
  if (requests.length !== 1 || requests[0].id !== preview.request?.id) return TARGET_UNAVAILABLE;
  return { productId: grounded.productId, requestId: preview.request.id };
}

async function groundOperatorNamedProduct(rawPrompt, preview, actorId, threadId, { observedSeq, toolName }) {
  const prompt = withoutReadTail(toolName, rawPrompt);
  if (!preview?.product?.id || isNotAnInstruction(prompt)) return null;
  // `texts` are the operator's words the grounding rests on (this prompt,
  // plus the prior turn that named the product): they must also ask for the
  // same operation as the tool (operationMatches).
  // `result` is productsNamedIn's { named, conflict } for one text. A
  // conflict or 2+ products refuses; exactly one grounds when it is the
  // preview's product and the words ask for this tool's operation.
  const decide = (result, texts) => {
    if (result.conflict || result.named.size !== 1) return null;
    const [id] = result.named;
    if (id !== preview.product.id) return { mismatch: true };
    return operationMatches(toolName, texts, preview) ? { productId: id } : null;
  };
  // Naming comes from the operator's FULL raw text via the closed-vocabulary
  // residual rule (productsNamedIn) — never targetClause, which also strips
  // identity punctuation from a real catalog name/alias ("We bought Premium:
  // Dispatch wetting agent", a seeded alias; 'We bought "Taurus SC"').
  // "Add notes for this customer: Request 2 lb of Taurus SC" still names
  // nothing ("notes"/"customer" are leftover content words, outside
  // CLOSED_VOCAB). Qualifier conflicts are checked across the same spans, so
  // a concentration after a colon ("Taurus SC: 20%") still refuses.
  const current = await productsNamedIn(prompt);
  // A prompt that names anything (or carries a conflict) stands on its own.
  if (current.conflict || current.named.size) return decide(current, [prompt]);
  // An order clause plus a receipt clause: the order clause names the product, the receipt clause only records it.
  const compound = toolName === 'adjust_stock' ? orderThenReceiptClauses(prompt) : null;
  if (compound) {
    const ordered = await productsNamedIn(compound.orderPart);
    if (!isBareFollowUp(compound.receiptPart) || ordered.conflict || ordered.named.size !== 1) return null;
    const [orderedId] = ordered.named;
    if (orderedId !== preview.product.id) return { mismatch: true };
    return operationMatches(toolName, [compound.receiptPart], preview) ? { productId: orderedId } : null;
  }
  // A stale tab never grounds off turns it never saw (two tabs on one
  // thread): observedSeq is the requesting tab's own tail seq, from the
  // route's thread_seq. Without one there is no prior-turn grounding at all.
  // A stated correction ("that was 2 gallons, not 2 quarts") reads the same earlier turns as a bare reply does.
  // Only a correction movement answers it: a restock or a write-off built on "that was 2 gallons, not 2 quarts" would add
  // the amount a second time.
  const correction = CORRECTION_FOLLOW_UP_RE.test(prompt);
  if (correction && !(toolName === 'adjust_stock' && preview.movement_type === 'correction')) return null;
  if (!(isBareFollowUp(prompt) || correction) || !Number.isInteger(observedSeq)) return null;
  const IbThreads = require('./threads');
  // Newest first and resolved ONE AT A TIME, never concatenated: a turn
  // ending "...Demand" and the next-older turn beginning "CS..." must never
  // combine into a phantom "Demand CS".
  const turns = await IbThreads.recentOperatorTurns(actorId, threadId, { limit: 3, maxAgeMinutes: 30, maxSeq: observedSeq });
  const skipped = [];
  for (const rawTurn of turns) {
    // An earlier receipt may end in the same closed read tail as the current prompt ("We received 2 quarts of Taurus SC,
    // show me what we have now"): it is read the same way, so a correction can still find its product.
    const turn = withoutReadTail(toolName, rawTurn);
    // A question, modal statement, or infinitive write never authorizes a
    // write, even as the turn a "Yes" answers: the look-back stops at it.
    if (isNotAnInstruction(turn)) return null;
    const turnResult = await productsNamedIn(turn);
    if (turnResult.conflict || turnResult.named.size) return decide(turnResult, [prompt, ...skipped, turn]);
    // Named nothing. Only a bare reply ("yes", "1 bottle") has no opinion
    // and may be skipped; any other turn ("Actually use Unlisted Chemical
    // instead") may be a correction this catalog can't read, so the scan
    // stops rather than reach past it to an older product.
    if (!isBareFollowUp(turn)) return null;
    skipped.push(turn);
  }
  return null;
}

// "Close, already counted" names its request the way the other restock actions do (this open request, or its id), but the
// words must say the stock is already counted: a bare "close it" could mean cancel, so it never grounds this action.
const COUNTED_PHRASE = '(?:already\\s+counted|counted|(?:since\\s+|because\\s+)?the\\s+invoice\\s+(?:already\\s+)?added\\s+it)';
const CLOSE_REFERENCE = '(?:(this|that|current|selected|viewed|open|the)\\s+(?:restock\\s+)?request|(it)|(?:restock\\s+)?request)(?:\\s+([0-9a-f-]{36}))?';
const CLOSE_COUNTED_RE = new RegExp(`^(?:close|mark|record)\\s+${CLOSE_REFERENCE}\\s*[,-]?\\s*(?:as\\s+)?${COUNTED_PHRASE}[.!]?$`, 'i');
const COUNTED_THEN_CLOSE_RE = new RegExp(`^${COUNTED_PHRASE}\\s*[,-]?\\s*(?:so\\s+)?close\\s+${CLOSE_REFERENCE}[.!]?$`, 'i');

function resolveCloseCountedTarget({ prompt, pageData = {}, preview }) {
  const { targetClause, UUID_RE } = require('./task-context');
  const clause = String(targetClause(prompt, true)).trim().replace(/^(?:(?:please|can you|could you|would you)\s+)+/i, '');
  const match = clause.match(CLOSE_COUNTED_RE) || clause.match(COUNTED_THEN_CLOSE_RE);
  // Groups: 1 = this/that/the..., 2 = it, 3 = a request id. A page word resolves only on the Restock tab (?tab=restock) with a selected request; anywhere else it asks.
  const pageWord = match?.[2] || (match?.[1] && match[1].toLowerCase() !== 'the');
  const query = new URLSearchParams(typeof pageData.search === 'string' ? pageData.search : '');
  const onPage = pageWord && /^\/admin\/inventory(?:[/?]|$)/.test(pageData.route || '') && query.get('tab') === 'restock';
  const reference = match?.[3] || (onPage ? pageData.requestId || pageData.request_id || query.get('requestId') : null);
  if (!UUID_RE.test(String(reference || '')) || reference.toLowerCase() !== preview.request?.id) return TARGET_UNAVAILABLE;
  return { productId: preview.product.id, requestId: preview.request.id };
}

// The one entry for write-target resolution: close_counted has its own grammar, every other action the original one.
function resolveStockWriteTarget(args) {
  return args.preview?.action === 'close_counted' ? resolveCloseCountedTarget(args) : resolveInventoryWriteTarget(args);
}

// Inventory noun slots come from the current operator request, never a model
// selector, note body, attachment, or transcript. Keep formulation punctuation
// intact: `10% SC` and `20% SC` are different products.
async function resolveInventoryWriteTarget({ toolName, prompt: operatorPrompt, pageData = {}, preview, actorId, threadId, threadSeq }) {
  const { targetClause, UUID_RE } = require('./task-context');
  // A read request after the receipt ("..., show me what we have now") is not part of the target the receipt names.
  const prompt = withoutReadTail(toolName, operatorPrompt);
  // Two clauses (an order the bar cannot place, then a receipt) never read as one target phrase.
  const orderThenReceipt = toolName === 'adjust_stock' && orderThenReceiptClauses(prompt);
  // A colon/quote can be part of a catalog identity. Never turn a qualified
  // product into the shorter base product by applying the contact-body split.
  // The anchored inventory grammar below excludes communication/note intents.
  const clause = String(toolName === 'update_restock_request' ? targetClause(prompt, true) : prompt)
    .trim().replace(/^(?:(?:please|can you|could you|would you)\s+)+/i, '');
  const unavailable = TARGET_UNAVAILABLE;
  const inventoryPage = /^\/admin\/inventory(?:[/?]|$)/.test(pageData.route || '');
  const query = new URLSearchParams(typeof pageData.search === 'string' ? pageData.search : '');
  const quantity = '(?:[0-9]+(?:\\.[0-9]+)?|one|two|three|four|five|six|seven|eight|nine|ten|zero)';
  const unit = '(?:lb|lbs|pounds?|oz|ounces?|fl_oz|fluid ounces?|gal|gallons?|liters?|ml|grams?|kg|each|items?|bottles?|bags?|containers?|cases?|jugs?)';
  if (toolName === 'update_restock_request') {
    const requestClause = clause.replace(new RegExp(`^receive\\s+(?:the\\s+)?(?:${quantity}\\s+${unit}(?:\\s+that arrived)?|(?:actual\\s+)?(?:packaged\\s+)?shipment)\\s+for\\s+`, 'i'), 'receive ');
    const referenceMatch = requestClause.match(/^(?:mark|record|cancel|receive)\s+(?:(this|that|current|selected|viewed|open|the)\s+)?(?:restock\s+)?request(?:\s+([0-9a-f-]{36}))?(?:\s+as\s+(?:ordered|received|cancelled))?[.!]?$/i);
    if (referenceMatch) {
      const reference = referenceMatch[2] || (referenceMatch[1] && referenceMatch[1].toLowerCase() !== 'the' && inventoryPage
        ? pageData.requestId || pageData.request_id || query.get('requestId') : null);
      if (!UUID_RE.test(String(reference || '')) || reference.toLowerCase() !== preview.request?.id) return unavailable;
      return { productId: preview.product.id, requestId: preview.request.id };
    }
    // Named request selectors also retain the complete product identity.
    const namedClause = String(prompt).trim().replace(/^(?:(?:please|can you|could you|would you)\s+)+/i, '');
    const productName = namedClause.match(/^(?:mark|record|cancel|receive)\s+(?:the\s+)?restock request for\s+(.+?)(?:\s+as\s+(?:ordered|received|cancelled))?$/i)?.[1]
      || namedClause.match(/^I ordered (?:the\s+)?(.+)$/i)?.[1]
      || namedClause.match(/^cancel (?:that|the)\s+(.+?)\s+request$/i)?.[1];
    if (!productName) return resolveReceiptByNamedProduct(prompt, preview, actorId, threadId, threadSeq);
    const resolved = await resolveProduct({ product_name: productName });
    if (resolved.error) return { ...resolved, code: 'target_clarification_required' };
    const { requests } = await require('../inventory-restock-queue').listRestockRequests({
      productId: resolved.product.id, status: 'active', limit: 2,
    });
    if (requests.length !== 1 || requests[0].id !== preview.request?.id || resolved.product.id !== preview.product?.id) return unavailable;
    return { productId: preview.product.id, requestId: preview.request.id };
  }
  if (toolName === 'create_restock_request' && preview.allow_duplicate === true
    && !/^(?:save|create)\s+another\s+(?:(?:restock|reorder)\s+)?request\s+for\s+/i.test(clause)) {
    return { error: 'Explicitly request another restock request to create a duplicate.', code: 'duplicate_intent_required' };
  }
  // Grammar found no interpretable product reference at all: fall back to
  // whether the OPERATOR's own words name exactly the product already
  // sitting in the preview. Each call site states its own policy on prior
  // turns — see resolveByOperatorGrounding. `threadSeq` (the caller's
  // observed thread tail) rides along on every call so a stale tab never
  // reads prior turns it never saw.
  const amount = `(?:the\\s+)?${quantity}\\s+${unit}\\s+of\\s+`;
  const patterns = [
    /^write off the (?:spilled|damaged) (?:bag|bottle|container|case|jug) of\s+(.+)$/i,
    new RegExp(`^(?:add|record|request|receive|write off)\\s+${amount}(.+)$`, 'i'),
    new RegExp(`^(?:save|create)\\s+(?:a|an|another|the)\\s+(?:(?:restock|reorder)\\s+)?request\\s+for\\s+${amount}(.+)$`, 'i'),
    /^(?:set\s+)?(?:the\s+)?(?:physical\s+)?shelf count for\s+(.+?)\s+(?:is|to)\s+.+$/i,
    new RegExp(`^we have\\s+${amount}(.+?)\\s+on the shelf$`, 'i'),
    /^(?:put|add)\s+(.+?)\s+(?:on|to)\s+(?:the\s+)?(?:restock|reorder)\s+list$/i,
    /^(?:restock|reorder)\s+(.+)$/i,
  ];
  const selected = orderThenReceipt ? null : patterns.map(pattern => clause.match(pattern)?.[1]).find(Boolean);
  // No pattern matched at all, so the operator named no target the grammar
  // can read: this is the one place the free-phrasing fallback runs (and,
  // for a bare follow-up like "1 bottle", recent operator turns).
  if (!selected) return resolveByOperatorGrounding(prompt, preview, actorId, threadId, { observedSeq: threadSeq, toolName });
  // A trailing destination ("… to inventory", "… into our stock") names
  // where the stock goes, not the product: "add two bottles of Taurus SC to
  // inventory" must look up "Taurus SC" (the grammar captured the whole
  // remainder, so the lookup failed and asked the operator to clarify).
  let name = selected.replace(/\s+(?:to\s+(?:the\s+)?(?:restock|reorder)\s+list|(?:to|into)\s+(?:the\s+|our\s+)?(?:inventory|stock)|that\s+(?:physically\s+)?arrived|on the shelf)[.!]?$/i, '').trim();
  let literal = null;
  const deadline = toolName === 'create_restock_request' && name.match(/^(.+?)\s+(?:before|by)\s+(?:(?:this|next)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|\d{4}-\d{2}-\d{2})[.!]?$/i);
  if (deadline) {
    // A deadline-looking suffix can still belong to a complete catalog name.
    // Only split it after that lookup misses, and never drop the preview date.
    literal = await resolveProduct({ product_name: name });
    if (!literal.product && !literal.candidates) {
      // A missing/unresolvable deadline is not a product-identity problem —
      // no grounding fallback here at all, operator-named or otherwise.
      if (!preview.needed_by) return unavailable;
      name = deadline[1].trim();
      literal = null;
    }
  }
  const deictic = /^(?:this|that|current|selected|viewed|open)\s+product$/i.test(name);
  const productId = deictic && inventoryPage ? pageData.productId || pageData.product_id || query.get('productId')
    : name.replace(/^product\s+/i, '');
  const selector = UUID_RE.test(String(productId || '')) ? { product_id: productId } : { product_name: name };
  // The grammar found an explicit target here (a page deictic, or a named
  // selector below). When that target can't be resolved, the operator asked
  // for something specific the catalog doesn't show, so they are asked to
  // clarify; the free-phrasing fallback never substitutes another mention
  // ("Restock Unlisted Chemical instead of Taurus SC").
  if (deictic && !selector.product_id) return unavailable;
  const resolved = literal || await resolveProduct(selector);
  if (resolved.error) return { ...resolved, code: 'target_clarification_required' };
  if (resolved.product.id !== preview.product?.id) return { ...unavailable, code: 'target_relationship_mismatch' };
  return { productId: resolved.product.id };
}

// ─── PRODUCT PICKER (owner 2026-10-07) ─────────────────────────
//
// When adjust_stock cannot tell which product the operator meant, the bar
// never guesses: it shows a card that lists the possible products and the
// operator picks one. Free-text guessing did not converge (#6097, four Codex
// rounds), so this list is only a SHORTLIST. The operator's click is what
// names the product, and the server accepts only an id it listed here.
//
// WHETHER a picker is offered depends only on the OPERATOR's text, never on
// model-supplied words (Codex #6111 r1; #5941 and #6097 showed that letting
// model text steer the grounding never converges):
//   - the text is an instruction, not a question (isNotAnInstruction);
//   - it asks for a receipt of a restock, the same operationMatches check the
//     exact-name grounding uses ("Order 78 oz of X" gets no picker);
//   - once every word that belongs to an ACTIVE catalog product name or alias
//     is removed, the rest is stock vocabulary (CLOSED_VOCAB). The removed
//     words come from the server's catalog, not the model, so a note or
//     message body ("Add notes for this customer: ...") still refuses.
// The SEARCH may use the model's product_name too: the operator picks from
// the list and then confirms a second card that names one exact product.
const PRODUCT_CHOICE_LIMIT = 8;

function adjustmentFields(input) {
  return { movementType: input.movement_type, quantity: input.quantity, setTotal: input.set_total,
    unit: input.unit, lotNumber: input.lot_number, reason: input.reason, note: input.note };
}

// Active catalog identity words (product names and aliases), normalized.
async function catalogIdentityWords() {
  const { normalizeForMatch } = require('../purchase-receipts/product-matcher');
  const products = await db('products_catalog').where({ active: true }).select('id', 'name');
  const aliases = await db('product_aliases as pa').join('products_catalog as pc', 'pc.id', 'pa.product_id')
    .where('pc.active', true).select('pa.alias_name');
  const words = new Set([...products.map((p) => p.name), ...aliases.map((a) => a.alias_name)]
    .flatMap((name) => normalizeForMatch(name).split(' ')).filter(Boolean));
  return { products, words };
}

// Spans of the operator's words that are catalog identity words.
function identitySpans(text, words) {
  return [...text.matchAll(/[A-Za-z0-9]+/g)].filter((m) => words.has(m[0].toLowerCase()))
    .map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

// The product ids to list, best first, or null when the operator's text does
// not qualify for a picker (see the note above). Products the text names
// outright come first, then active products ranked by how many distinctive
// operator-typed catalog words (x2) and model phrase words they share.
async function operatorShortlist(prompt, input, phraseSource) {
  const { normalizeForMatch } = require('../purchase-receipts/product-matcher');
  const text = String(prompt);
  if (!text.trim() || isNotAnInstruction(text)) return null;
  if (!operationMatches('adjust_stock', [text], { movement_type: input.movement_type ?? null })) return null;
  const { products, words } = await catalogIdentityWords();
  if (!isClosedVocabResidual(text, identitySpans(text, words))) return null;
  const operatorTokens = [...new Set(normalizeForMatch(text).split(' '))].filter((w) => words.has(w) && isCandidateToken(w));
  const modelTokens = [...new Set(normalizeForMatch(phraseSource).split(' '))].filter(isCandidateToken);
  const ids = [...(await productsNamedIn(text)).named].map((id) => String(id).toLowerCase());
  products
    .map((p) => {
      const nameWords = new Set(normalizeForMatch(p.name).split(' '));
      const score = 2 * operatorTokens.filter((t) => nameWords.has(t)).length + modelTokens.filter((t) => nameWords.has(t)).length;
      return { id: String(p.id).toLowerCase(), name: p.name, score };
    })
    .filter((p) => p.score > 0)
    .sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name))
    .forEach((p) => ids.push(p.id));
  return { phrase: phraseSource || operatorTokens.join(' '), ids };
}

// One shortlist row with this amount's fresh before -> after. A product the
// amount cannot fit (a unit it cannot convert, an unchanged count) is shown
// with the reason and cannot be picked.
async function productChoiceRow(row, fields) {
  const base = { product_id: String(row.id).toLowerCase(), name: row.name, container_size: row.container_size || null };
  try {
    const preview = await inventory.previewStockAdjustment(row.id, fields);
    return { ...base, unit: preview.unit || null, on_hand: preview.was_untracked ? null : toNumber(preview.stock_before),
      stock_after: toNumber(preview.stock_after), selectable: true };
  } catch (err) {
    if (!err.isOperational) throw err;
    return { ...base, unit: row.inventory_unit || null, on_hand: toNumber(row.inventory_on_hand),
      stock_after: null, selectable: false, reason: String(err.message || 'This amount does not fit this product.') };
  }
}

const MISSING_AMOUNT_REFUSAL = Object.freeze({ success: false, code: 'unit_required',
  error: 'The amount or the unit is missing, so no stock was changed and no card was made. Ask the operator one short question for the amount and its unit, then call again with what they say. Never guess either.' });

// Returns null (no picker: the caller keeps its refusal), { error, code } (a
// refusal that names what is missing), or { phrase, choices }. `seedIds` are
// ids a previous card already listed (Show again re-lists them with fresh
// on-hand numbers); with seeds and no prompt, no new products are searched.
async function productChoicesFor({ input = {}, prompt = null, previewProductName = null, seedIds = [] } = {}) {
  let phrase = String(input.product_name || previewProductName || '').trim();
  const ids = seedIds.map((id) => String(id).toLowerCase());
  if (prompt != null) {
    const found = await operatorShortlist(prompt, input, phrase);
    if (!found) return null;
    phrase = found.phrase;
    ids.push(...found.ids);
  }
  const shortlist = [...new Set(ids)].slice(0, PRODUCT_CHOICE_LIMIT);
  if (!shortlist.length) return null;
  // The picker never builds on an assumed amount or unit (the same rule as adjustStock's own refusal).
  if (!String(input.unit ?? '').trim() || (input.quantity == null && input.set_total == null)) return { ...MISSING_AMOUNT_REFUSAL };
  const rows = await db('products_catalog').whereIn('id', shortlist).where({ active: true });
  const byId = new Map(rows.map((row) => [String(row.id).toLowerCase(), row]));
  const fields = adjustmentFields(input);
  const choices = [];
  for (const id of shortlist.filter((candidate) => byId.has(candidate))) choices.push(await productChoiceRow(byId.get(id), fields));
  return choices.some((choice) => choice.selectable) ? { phrase, choices } : null;
}

// ─── STOCK PROPOSAL TARGET (the route's one call per stock card) ───

const NOT_WRITTEN = ' Nothing was written and no confirmation card was created.';
// Refusals that mean "which product?" — the only ones the picker replaces.
const PRODUCT_IDENTITY_REFUSALS = new Set(['product_ambiguous', 'product_not_found', 'product_unspecified',
  'target_clarification_required', 'target_relationship_mismatch']);
const PICKER_NOTE = 'Nothing was written. The card lists the products that could match and the operator picks one, then confirms a second card that shows the exact before and after. Do NOT retry this tool, do NOT pick a product yourself, and do NOT claim stock changed; tell the operator to pick the product on the card.';

// The "choose the product" card body: its stored params (the shortlist is
// pinned in _ib_product_choices), its preview, its display line and the
// model note. null when the operator's words give no shortlist (the caller
// keeps its refusal), or a { failed } refusal.
async function productChoiceCard({ params, prompt = null, previewProductName = null, seedIds = [] }) {
  const picked = await productChoicesFor({ input: params, prompt, previewProductName, seedIds });
  if (!picked) return null;
  if (picked.error) return { failed: true, modelResult: picked };
  const stored = {};
  for (const key of ['product_name', 'movement_type', 'quantity', 'set_total', 'unit', 'lot_number', 'reason', 'note']) {
    if (params[key] !== undefined) stored[key] = params[key];
  }
  if (!stored.product_name && picked.phrase) stored.product_name = picked.phrase;
  // Only the products the card lets the operator pick can ever be chosen.
  stored._ib_product_choices = picked.choices.filter((choice) => choice.selectable).map((choice) => choice.product_id);
  return {
    params: stored,
    preview: { preview: true, choose_product: true, tool: 'adjust_stock', movement_type: params.movement_type || null,
      entered_quantity: params.set_total ?? params.quantity ?? null, entered_unit: params.unit || null,
      product_choices: picked.choices },
    displayParams: { product_words: picked.phrase || '(not stated)' },
    note: PICKER_NOTE,
  };
}

// Whether a product may still be picked: the same active filter the
// shortlist is built with, read again at the moment of the choice.
async function productIsActive(productId, q = db) {
  return !!(await q('products_catalog').where({ id: productId, active: true }).first('id'));
}

// A product-identity refusal of adjust_stock becomes a picker card when the
// operator's words qualify (productChoicesFor); otherwise null.
async function offerProductChoice(toolName, refusal, params, prompt, previewProductName = null) {
  if (toolName !== 'adjust_stock' || !PRODUCT_IDENTITY_REFUSALS.has(refusal.code)) return null;
  const card = await productChoiceCard({ params, prompt, previewProductName });
  if (!card) return null;
  return card.failed ? card : { productChoice: card };
}

// A re-proposed adjust_stock card's product is the one the server stored or
// listed (a picked product, a Show again card): the fresh preview must
// resolve to exactly that product.
function groundedStockTarget(preview, grounded) {
  const previewId = preview?.product?.id;
  if (previewId && grounded.productId && String(previewId).toLowerCase() === String(grounded.productId).toLowerCase()) return { productId: previewId };
  return { failed: true, modelResult: { error: `This product no longer matches the earlier card.${NOT_WRITTEN}`, code: 'target_relationship_mismatch' } };
}

// What a stock write proposal acts on, from its (possibly failed) preview:
//   { productId, requestId? }  the target to pin;
//   { productChoice }          a "choose the product" card instead (adjust_stock);
//   { failed, modelResult }    a refusal: no card, nothing written.
// `grounded` (a re-proposal) skips every reading of operator text.
async function stockProposalTarget({ toolName, params, preview, prompt, pageData, actorId, threadId, threadSeq, grounded = null }) {
  if (toolName === 'save_shelf_counts' && !isToolFailure(preview)) {
    if (!grounded && isNotAnInstruction(prompt)) return { failed: true, modelResult: { error: `That is a question or a plan, not a count.${NOT_WRITTEN} Answer it with query_stock.`, code: 'target_clarification_required' } };
    return require('./shelf-count-tools').groundedInWords({ preview, prompt, grounded });
  }
  if (grounded) return isToolFailure(preview) ? { failed: true, modelResult: preview } : groundedStockTarget(preview, grounded);
  if (isToolFailure(preview)) return (await offerProductChoice(toolName, preview, params, prompt)) || { failed: true, modelResult: preview };
  const target = await resolveStockWriteTarget({ toolName, prompt, pageData, preview, actorId, threadId, threadSeq });
  if (!target.error) return target;
  // A refused target leaves no card and writes nothing; the model is told so
  // in plain words, so its reply can never read as a recorded change.
  return (await offerProductChoice(toolName, target, params, prompt, preview?.product?.name || null))
    || { failed: true, modelResult: { ...target, error: `${target.error}${NOT_WRITTEN}` } };
}

async function queryStock(input) {
  const { search, category, low_stock_only, untracked_only, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 50, 200);

  let query = db('products_catalog');
  if (search) {
    query = query.where(function () {
      this.whereILike('name', `%${search}%`).orWhereILike('active_ingredient', `%${search}%`);
    });
  }
  if (category) query = query.whereILike('category', `%${category}%`);
  if (low_stock_only === true) {
    query = query.whereNotNull('inventory_on_hand').where(function () {
      this.where('inventory_on_hand', '<=', 0)
        .orWhereRaw('(low_stock_threshold is not null and inventory_on_hand <= low_stock_threshold)');
    });
  }
  if (untracked_only === true) query = query.whereNull('inventory_on_hand');

  const products = await query.orderBy('name').limit(limit);

  let totals = null;
  try {
    const row = await db('products_catalog')
      .select(
        db.raw('count(*) as total'),
        db.raw('count(inventory_on_hand) as tracked'),
        db.raw('count(*) filter (where inventory_on_hand is not null and (inventory_on_hand <= 0 or (low_stock_threshold is not null and inventory_on_hand <= low_stock_threshold))) as low_stock'),
      )
      .first();
    totals = {
      total_products: parseInt(row?.total || 0),
      tracked: parseInt(row?.tracked || 0),
      untracked: parseInt(row?.total || 0) - parseInt(row?.tracked || 0),
      low_stock: parseInt(row?.low_stock || 0),
    };
  } catch (err) {
    logger.warn(`[intelligence-bar:procurement] stock totals query failed: ${err.message}`);
  }

  return {
    products: products.map(p => ({
      id: p.id,
      name: p.name,
      category: p.category,
      container_size: p.container_size,
      ...stockFields(p),
    })),
    ...await matchingTotals(query, { returned: products.length, limit }),
    catalog_summary: totals,
    note: 'Untracked products (on_hand null) are invisible to completion-flow deduction until a first count is logged with adjust_stock.',
  };
}

async function getStockMovements(input) {
  const resolved = await resolveProduct(input);
  if (resolved.error) return resolved;
  const { product } = resolved;
  const limit = Math.min(input.limit || 20, 100);

  let query = db('product_inventory_movements as pim')
    .leftJoin('customers as c', 'pim.customer_id', 'c.id')
    .leftJoin('service_records as sr', 'pim.service_record_id', 'sr.id')
    .where('pim.product_id', product.id)
    .select('pim.*', 'c.first_name', 'c.last_name', 'sr.service_type', 'sr.service_date')
    .orderBy('pim.created_at', 'desc')
    .limit(limit);
  if (input.days_back) {
    query = query.where('pim.created_at', '>=', new Date(Date.now() - input.days_back * 86400000));
  }
  const rows = await query;

  return {
    product: { id: product.id, name: product.name, ...stockFields(product) },
    movements: rows.map(r => ({
      id: r.id,
      type: r.movement_type,
      quantity: toNumber(r.quantity),
      unit: r.unit,
      stock_before: toNumber(r.stock_before),
      stock_after: toNumber(r.stock_after),
      cost_used: toNumber(r.cost_used),
      customer: `${r.first_name || ''} ${r.last_name || ''}`.trim() || null,
      service_type: r.service_type || null,
      service_date: r.service_date || null,
      lot_number: r.lot_number || null,
      date: r.created_at,
    })),
    ...await matchingTotals(query, { returned: rows.length, limit }),
  };
}

// The most listRestockRequests reads at once.
const RESTOCK_READ_MAX = 200;

async function getRestockQueue(input, actionContext) {
  const status = input.status || 'active';
  const limit = Math.min(input.limit || 50, RESTOCK_READ_MAX);
  const { requests } = await require('../inventory-restock-queue').listRestockRequests({
    status, limit: RESTOCK_READ_MAX, showSpend: actionContext.isAdmin === true, officeDetail: actionContext.isAdmin === true, requestId: input.request_id,
  });
  // The Order screen lists these too: things a technician asked for that are not in Inventory or Equipment.
  const asks = actionContext.isAdmin === true && !input.request_id
    ? await require('../item-asks').listAsks({ isAdmin: true, status }) : [];
  return { asks_not_listed_total: asks.length, asks_not_listed: asks.slice(0, limit).map((ask) => ({ name: ask.name, kind: ask.kind, quantity: ask.quantity, reason: ask.reason,
    status: ask.status, still_deciding: ask.deciding, price_each: ask.priceCents == null ? null : ask.priceCents / 100, asked_by: ask.askedBy, similar_on_file: ask.onFile?.name || null, created: ask.createdAt })),
  requests: requests.slice(0, limit).map(row => ({
    id: row.id, product_id: row.productId, product: row.productName, category: row.productCategory,
    status: row.status, priority: row.priority, requested_quantity: row.requestedQuantity, unit: row.unit,
    current_stock: row.liveStock, inventory_unit: row.inventoryUnit, vendor: row.vendor,
    vendor_sku: row.vendorSku, vendor_product_url: row.vendorProductUrl, order: row.order,
    needed_by: row.neededBy, reason: row.reason, source: row.source, created: row.createdAt,
  })), ...pageOf(requests.length, Math.min(requests.length, limit)), status_filter: status,
  note: 'Request status records staff workflow. The separate order field is the actual known vendor-order state. total counts requests only; asks_not_listed (counted in asks_not_listed_total) are things to buy that have no catalog product, asked for by a technician or added by the office; still_deciding means the office has not said yes to buying it. The office answers them on the Buy screen, not with a tool.' };
}

// The only approval authority is the server execution context and its fresh
// preview version. Model fields cannot supply actor or approval credentials.
function inventoryWriteOptions(input, actionContext, source) {
  if (!actionContext.isAdmin || !input._verified_inventory_version) {
    throw Object.assign(new Error('A fresh administrator confirmation is required'), { code: 'approval_required' });
  }
  return { actorId: actionContext.technicianId, expectedVersion: input._verified_inventory_version, source };
}

async function adjustStock(input, actionContext) {
  const resolved = await resolveProduct(input);
  if (resolved.error) return resolved;
  // A quantity with no stated unit never changes stock: the writer would read it in the product's own inventory unit
  // (fl oz), so "2 jugs" became 2 fl oz. Refused at the preview too, so no card and no owner-direct write is ever built
  // on an assumed unit; the model asks the operator one short question and calls again with the unit they said.
  if (!String(input.unit ?? '').trim()) {
    const { name, inventory_unit: inventoryUnit, container_size: containerSize } = resolved.product;
    const unitFact = inventoryUnit
      ? ` ${name} is counted in ${inventoryUnit}${containerSize ? ` (container size ${containerSize})` : ''}.`
      : containerSize ? ` ${name} has a container size of ${containerSize}.` : '';
    // A call missing the amount as well asks for both in one refusal, so the operator is not asked twice.
    if (input.quantity == null && input.set_total == null) {
      return { success: false, code: 'unit_and_amount_required',
        error: `The amount and the unit are missing, so no stock was changed.${unitFact} Ask the operator one short question for both the amount and its unit (for example "how much, and in what unit: gallons, fl oz?"), then call again with what they say. Never guess either.` };
    }
    return { success: false, code: 'unit_required',
      error: `The unit is missing, so no stock was changed.${unitFact} Ask the operator one short question about the unit of the amount (for example "2 what: gallons, fl oz?"), then call again with the unit they say. Never guess the unit.` };
  }
  const fields = { movementType: input.movement_type, quantity: input.quantity, setTotal: input.set_total,
    unit: input.unit, lotNumber: input.lot_number, reason: input.reason, note: input.note };
  if (!actionContext.confirmed) return inventory.previewStockAdjustment(resolved.product.id, fields);
  let result;
  try {
    result = await inventory.adjustStock(resolved.product.id, fields,
      inventoryWriteOptions(input, actionContext, 'intelligence_bar_adjust_stock'));
  } catch (err) {
    // A refusal the writer raised itself (stale preview, missing approval,
    // bad unit, saved count mismatch) rolled its transaction back, so the
    // receipt says the stock was not written: a confirmed card that changed
    // nothing must never read as done. Any other error keeps the generic path.
    if (!err.isOperational && err.code !== 'approval_required') throw err;
    return { success: false, written: false, code: err.code, preview_changed: err.code === 'preview_changed',
      error: `${err.message} Stock was not written.` };
  }
  return { success: true, state: 'completed', product: inventory.productIdentity(result.product),
    movement_type: result.movement.movement_type, stock_before: toNumber(result.movement.stock_before),
    stock_after: toNumber(result.movement.stock_after), change: toNumber(result.movement.metadata.delta),
    unit: result.movement.unit, movement_id: result.movement.id, verification: result.verification,
    receipt: { label: 'Stock updated', summary: `${result.product.name}: ${toNumber(result.movement.stock_after)} ${result.movement.unit} on hand.`, href: result.href } };
}

async function createRestockRequest(input, actionContext) {
  const resolved = await resolveProduct(input);
  if (resolved.error) return resolved;
  const fields = { requestedQuantity: input.quantity, unit: input.unit, priority: input.priority || 'normal',
    vendor: input.vendor, neededBy: input.needed_by, reason: input.reason, allowDuplicate: input.allow_duplicate };
  if (!actionContext.confirmed) return inventory.previewRestockRequest(resolved.product.id, fields);
  const result = await inventory.createRestockRequest(resolved.product.id, fields,
    inventoryWriteOptions(input, actionContext, 'intelligence_bar'));
  const row = result.restockRequest;
  if (result.existing) return { success: false, blocked: true, code: 'request_exists',
    error: 'An active restock request already exists. Review that request before continuing.',
    existing_request: { id: row.id, product_id: row.product_id, status: row.status, source: row.source, requested_quantity: toNumber(row.requested_quantity), unit: row.unit } };
  return { success: true, state: 'completed', existing: result.existing,
    request: { id: row.id, product_id: row.product_id, product: resolved.product.name, status: row.status,
      requested_quantity: toNumber(row.requested_quantity), unit: row.unit, priority: row.priority, vendor: row.vendor, needed_by: row.needed_by },
    verification: result.verification,
    receipt: { label: 'Restock request saved',
      summary: `${resolved.product.name}: ${toNumber(row.requested_quantity)} ${row.unit}; request ${row.status}. No vendor order was submitted.`, href: result.href } };
}

async function updateRestockRequest(input, actionContext) {
  // A received amount with no stated unit never changes stock: the writer would read it in the request's saved unit
  // (or the product's inventory unit), so "received 3" became 3 of whatever the request said. Refused at the preview too,
  // so no card and no owner-direct write is built on an assumed unit; the model asks the operator one short question and
  // calls again with the unit they said. Receive with NO amount stays as it is: it takes the ordered or requested amount
  // in the request's own unit, which is the recorded fact and not a guess.
  if (input.action === 'receive' && input.quantity != null && !String(input.unit ?? '').trim()) {
    const request = await db('product_restock_requests').where({ id: input.request_id }).first('requested_quantity', 'unit');
    // No request found: let the writer report the normal request_not_found error.
    if (request) {
      const requested = toNumber(request.requested_quantity);
      const requestFact = requested != null && requested > 0
        ? ` The request is for ${requested}${request.unit ? ` ${request.unit}` : ''}.`
        : request.unit ? ` The request is in ${request.unit}.` : '';
      return { success: false, code: 'unit_required',
        error: `The unit is missing, so no stock was changed.${requestFact} Ask the operator one short question about the unit of the amount received (for example "received 2 what: gallons, fl oz?"), then call again with the unit they say. Never guess the unit.` };
    }
  }
  const fields = { action: input.action, quantity: input.quantity, unit: input.unit, note: input.note };
  if (!actionContext.confirmed) return inventory.previewRestockAction(input.request_id, fields);
  const result = await inventory.updateRestockRequest(input.request_id, fields,
    inventoryWriteOptions(input, actionContext, 'intelligence_bar_restock_receive'));
  // Marked ordered after its invoice had already added the stock: the writer closed it as counted.
  const done = input.action === 'mark_ordered' && result.request.status === 'received' ? 'close_counted' : input.action;
  const labels = { mark_ordered: 'Recorded as ordered', receive: 'Stock received', cancel: 'Request canceled', close_counted: 'Closed, already counted' };
  const summary = result.movement
    ? `${toNumber(result.movement.quantity)} ${result.movement.unit} received; ${toNumber(result.movement.stock_after)} ${result.movement.unit} on hand.`
    : { mark_ordered: 'Recorded the staff-placed order. Stock is unchanged.', cancel: 'The restock request is closed. No vendor order was canceled.', close_counted: 'The restock request is closed as received. Stock is unchanged: it was already counted.' }[done];
  return { success: true, state: 'completed', request_id: result.request.id, product_id: result.request.product_id,
    status: result.request.status, verification: result.verification,
    ...(result.movement ? { movement_id: result.movement.id, stock_before: toNumber(result.movement.stock_before),
      added: toNumber(result.movement.quantity), stock_after: toNumber(result.movement.stock_after), unit: result.movement.unit } : {}),
    receipt: { label: labels[done], summary, href: result.href } };
}

module.exports = { PROCUREMENT_TOOLS, executeProcurementTool, resolveInventoryWriteTarget, resolveStockWriteTarget, productChoicesFor, PRODUCT_CHOICE_LIMIT,
  productChoiceCard, stockProposalTarget, productIsActive, GENERIC_PRODUCT_WORDS };
