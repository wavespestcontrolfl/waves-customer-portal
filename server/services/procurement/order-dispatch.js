/**
 * procurement/order-dispatch.js — places the orders the auto-reorder sweep
 * raised, hands-off under spend caps (owner ruling 2026-09-03, rule 14).
 *
 * Runs right after runSuppliesAutoReorderSweep in the same 6:10 ET tick.
 * For each OPEN `auto_reorder` restock request whose vendor has an adapter
 * (SiteOne → browser bot, Sticker Mule → reorder API) and no ledger row:
 *
 *   1. Gates, at CALL time: GATE_AUTO_ORDER AND the vendor's gate
 *      (GATE_AUTO_ORDER_STICKERMULE / GATE_AUTO_ORDER_SITEONE). Unset = kill
 *      for NEW orders only: reconciliation (stale 'placing' claims, bells
 *      that never landed) runs on every tick regardless, because an order
 *      that may already have been submitted does not stop existing when the
 *      switch is flipped (pre-push P0).
 *   2. CLAIM: insert vendor_orders (status 'placing') BEFORE any outbound
 *      call. restock_request_id is UNIQUE, so a request is dispatched at most
 *      once ever — a deploy overlap sees the row and skips. The claim
 *      re-reads the product under its row lock and re-checks what the sweep
 *      checked when it raised the request — active, auto_reorder_enabled,
 *      stock still at or under the threshold. A request the current catalog
 *      no longer authorizes (a receive landed, automation was turned off, the
 *      product was retired) is CANCELLED with the reason in its metadata and
 *      never claimed (Codex r1 P1): the need is gone, no bell. The same
 *      goes for a request whose vendor or quantity/unit no longer match the
 *      product's auto_reorder_vendor_id / reorder_quantity / inventory_unit
 *      (pre-push P0): money is never spent on a superseded configuration —
 *      the request is cancelled and the next sweep raises a current one.
 *   3. Binding total BEFORE anything is sent. The eligible vendor_pricing
 *      row (active, approved, unexpired) supplies the vendor SKU for EVERY
 *      adapter — SiteOne included, even though its money comes from checkout
 *      (none → needs_review 'no_price'; Codex r1 P1). Its `quantity` (pack
 *      size) converts the request's inventory-unit amount into the vendor's
 *      order unit: SiteOne's cart quantity is PACKAGES (ceil(requested /
 *      pack size), same dimension only — 256 fl oz of a "1 gal" jug = 2);
 *      Sticker Mule's is the item COUNT (the request must be in 'each').
 *      Unreadable or mismatched pack size → needs_review 'no_pack_size',
 *      never a quantity typed into the vendor's field (Codex r1 P1). The
 *      amount comes from the VENDOR, never a local estimate: Sticker Mule =
 *      the account's most recent order of the identical item at the identical
 *      quantity (its reorder API has no quote endpoint; same item + same count
 *      + same account = same charge) — no such order → needs_review
 *      'no_binding_total'; SiteOne = the CHECKOUT total (tax + shipping) the
 *      bot reads immediately before the place-order click (the cart total is
 *      only a screen + dry-run stop). The vendor's read-back total is
 *      re-checked after placement as a detector: over cap → needs_review
 *      'over_cap_after_placement' + bell, request ordered, counted.
 *   4. Caps (a cart order keeps a weekly one instead: cart-order-dispatch.js):
 *      AUTO_ORDER_MAX_PER_ORDER_CENTS and AUTO_ORDER_MAX_MONTHLY_CENTS
 *      — BOTH required (unset = no order ever fires, needs_review
 *      'caps_unconfigured'). The check is an atomic RESERVATION: one
 *      transaction takes pg_advisory_xact_lock(CAPS_LOCK_KEY), sums this ET
 *      calendar month over the rows whose money is live — placing
 *      reservations and every row whose vendor call was dispatched
 *      (placed_at set: placed + post-submit parks); a pre-submit park keeps
 *      its amount for the tab but frees the headroom — compares, and writes
 *      amount_cents on this row before the vendor call, so two dispatchers
 *      cannot both see the same headroom. Over → needs_review, request
 *      stays open, bell.
 *   5. Place. Success → ledger 'placed' + request 'ordered' (the same
 *      transition the Restock tab's mark_ordered takes, re-checked under
 *      FOR UPDATE) + critical audit row, NO bell (green path is silent).
 *      Refusal / ambiguous outcome → 'needs_review' + bell. Definite
 *      pre-submit failure → 'failed' + bell + the sweep's job_health goes
 *      red (rethrown at the end). Run-level error (no browser, login
 *      failed) → the claim is RELEASED (row deleted, nothing was sent) and
 *      the batch aborts so tomorrow's tick retries.
 *   6. Bells are durable. The bell's title/body are written into the ledger
 *      row's evidence (`evidence.bell`) in the same transaction as the park,
 *      and `evidence.bellAt` is stamped only after notifyAdmin returned. A
 *      bell that failed to send leaves bellAt null: the run reports it (the
 *      job goes red) and every later run re-rings pending bells first
 *      (dedupeKey = the ledger id, so a landed bell is never doubled). A
 *      parked order — above all a post-submit one whose money may have
 *      moved — therefore never sits silent (Codex r1 P1).
 *
 * Only an adapter whose pre-submit total is VENDOR-CONFIRMED (preSubmitTotal
 * 'vendor': SiteOne reads the checkout total live) auto-places by default.
 * Sticker Mule ('history') parks needs_review 'no_vendor_confirmed_total'
 * with the last identical charge in the bell unless the DB-backed policy in
 * system_settings (`procurement.history_total_auto_order`, owner ruling
 * 2026-11-28 "move the switch") is enabled and lists `stickermule:<sku>` with
 * per-order and monthly caps. When enabled for a listed item, the claim holds
 * the full DB per-order cap until Sticker Mule confirms a paid charge, re-locks
 * the policy FOR SHARE inside the cap-lock transaction right before POST, and
 * retries unreadable charges for 35 ET days (history-order-settlement.js).
 *
 * The sweep consults canAutoOrder() and skips its "order manually" bell for
 * a vendor this module will order from, so every request ends either
 * silently ordered or with exactly one bell naming why it parked.
 * Revoke = the Restock tab's Record vendor cancellation, or
 * ops/agents/auto-order-revoke.js (both procurement/order-revoke.js: ledger →
 * needs_review, request → cancelled; the unique claim keeps it from ever
 * re-dispatching — a fresh request is the way back in).
 */
const db = require('../../models/db');
const logger = require('../logger');
const { gateEnvValue, fullAutoInventoryLive, techCartOrdersLive, officeCartOrdersLive } = require('../../config/feature-gates');
const { startOfETMonth, startOfETDay, etWeekStart, addETDays, etDateString } = require('../../utils/datetime-et');
const { getVendorLoginCredentials } = require('../vendor-credentials');
const { auditVendorOrder } = require('../audit-log');
const { parsePackSize, parsePackCount, countUnitsCompatible, convertToOz } = require('../product-costing');
const { normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { fitAction } = require('../admin-alert-names');
const { raiserFor, ringOnRefreshAfterConversion } = require('../admin-alert-injected');
const {
  POLICY_KEY,
  CAPS_LOCK_KEY,
  isItemApproved,
  readHistoryOrderPolicy,
  findDuplicateSkuProducts,
} = require('./history-order-policy');
const {
  CAP_ALERT_SQL,
  capAlert,
  alsoCheck,
  historyTotalCheck,
  heldCheck,
  withHistoryTotal,
  rewriteCapAlertForReceipt,
  savedOrderPark,
  bellStillOpen,
  settleHoldLocked,
  settleHistoryHolds: settleHistoryHoldsCore,
} = require('./history-order-settlement');

const GATE = 'GATE_AUTO_ORDER';
const SOURCE_AUTO_INVENTORY = 'auto_inventory';
// A cart line: a technician's, inside the weekly limit or approved by the office, or the office's own (tech-cart.js).
const SOURCE_CART_ORDER = 'cart_order';
const { exceptDrafts } = require('./live-restock-request');
const DISPATCHABLE_SOURCES = ['auto_reorder', SOURCE_AUTO_INVENTORY, SOURCE_CART_ORDER];
const RESTOCK_TAB = '/admin/inventory?tab=restock';
// The DB policy key: an injected test env may override it; prod always reads POLICY_KEY.
const policyKey = (env) => (env && env !== process.env && env.AUTO_ORDER_HISTORY_POLICY_KEY) || POLICY_KEY;
// Ledger outcomes AFTER the vendor call was dispatched: the order may or does
// exist, so the bell must never say "order manually".
// Every reason a row can park AFTER the vendor call went out: placed_at is
// stamped, the bell says do-not-reorder, the spend and duplicate-order
// guards cover it. no_final_total = placed, no positive total anywhere
// (pre-push P0).
// placed_on_received_request = the order landed after an OLDER pod (pre-guard,
// rolling deploy) received the request by hand: the ledger carries
// evidence.landedAfterReceive, which keeps the live-order guards closed on a
// received request until the revoke CLI records a revoke or the request is
// received once more — its own receipt (Codex r27 P1, owner ruling).
const POST_SUBMIT_REASONS = new Set(['ambiguous_after_submit', 'persist_after_placement', 'over_cap_after_placement', 'stale_placing', 'no_final_total', 'placed_on_received_request', 'history_total_check']);
// A park BEFORE the buy click (needs_review, a reason that is neither post-submit nor a dry run) gets its own alert
// wording: the robot stopped, staff buy it and press Mark Ordered, or press Cancel and the next morning check
// opens a fresh request. (Cancel is open on such a park: assertManualActionAllowed refuses it only for an order out.)
const STOPPED_PHRASE = 'The robot stopped before buying';
const isPreClickPark = ({ status, reason }) => status === 'needs_review' && !!reason && reason !== 'dry_run' && !POST_SUBMIT_REASONS.has(reason);
// ONE outstanding-order rule: a ledger row is an outstanding (maybe-placed) order when it is unrevoked AND (placed_at is
// set OR its error is a post-submit reason). The reason counts as well as the timestamp, so a post-submit park whose
// placed_at is missing is still an order that may exist. Every guard reads it here: findLiveAutoOrder (the sweep's
// hand-off after a gate closes, the watchdog), the product-level claim guards, Mark Ordered and Cancel
// (assertManualActionAllowed), the cap's spend, the on-order list, bell re-rings, and the revoke service and its tab.
const POST_SUBMIT_REASONS_SQL = [...POST_SUBMIT_REASONS].map((r) => `'${r}'`).join(', ');
const maybePlacedSql = (alias = 'vo') => `(${alias}.placed_at IS NOT NULL OR split_part(COALESCE(${alias}.error, ''), ':', 1) IN (${POST_SUBMIT_REASONS_SQL}))`;
const liveOrderSql = (alias = 'vo') => `(NULLIF(${alias}.evidence->>'revokedAt', '') IS NULL AND (${alias}.status = 'placing' OR ${maybePlacedSql(alias)}))`;
const isMaybePlaced = (row) => !!row?.placed_at || POST_SUBMIT_REASONS.has(String(row?.error || '').split(':')[0]);
const isOutstandingOrder = (row) => isMaybePlaced(row) && !meta(row.evidence).revokedAt;
// A received request settles its ledger row — unless the order landed after
// that receipt (evidence.landedAfterReceive), or the claim is still
// 'placing' (an older pod received while the call is out: the marker is
// stamped only when the call returns, and the claim must stay live until
// then — Codex r29 P1): those rows stay live.
const RECEIVED_SETTLES_SQL = "(vo.status = 'placing' OR prr.status <> 'received' OR NULLIF(vo.evidence->>'landedAfterReceive', '') IS NOT NULL)";

// vendors.code → adapter (.claude/vendor-codes.md). Name is the fallback for
// a row that predates the code column.
const ADAPTER_BY_CODE = { 1: 'siteone', 25: 'stickermule' };
const ADAPTER_BY_NAME = { siteone: 'siteone', 'sticker mule': 'stickermule' };
const VENDOR_GATE = { siteone: 'GATE_AUTO_ORDER_SITEONE', stickermule: 'GATE_AUTO_ORDER_STICKERMULE' };

// SiteOne blocks every server-side browser (ERR_HTTP2_PROTOCOL_ERROR) and takes no email orders, so its
// orders are placed by a job on the owner's Mac that drives his own signed-in Chrome
// (scripts/siteone-mac-order-run.js + adapters/siteone-cdp.js). With SITEONE_ORDER_RUNNER=mac the
// server's registry holds a marker in SiteOne's place: canAutoOrder still reads the vendor as
// automatic (gate + marker; no stored login is needed), so the sweep stands down its manual bell, but
// the server never claims a SiteOne request (resolveClaimVendor → remote_runner). The Mac passes its
// own registry, so this marker is never loaded there. A request the Mac has not touched for
// SITEONE_MAC_STALE_HOURS goes to the office (macWatchdog).
const REMOTE_RUNNER = 'mac';
const siteoneRunsOnMac = (env = process.env) => String(env.SITEONE_ORDER_RUNNER || '').trim().toLowerCase() === REMOTE_RUNNER;
const MAC_RUNNER_MARKER = Object.freeze({ remoteRunner: REMOTE_RUNNER });
// Any value but 'mac' (unset, empty, a typo) is never the server's own SiteOne adapter, which signs in
// with the stored login, empties the cart and submits for real from a server SiteOne blocks (owner
// 2026-11-27): its SiteOne requests go to the office with the "order manually" bell.
const INVALID_RUNNER_MARKER = Object.freeze({ invalidRunner: true, configured: () => false }); // never configured: canAutoOrder reads it as manual
const siteoneSlot = (env) => (siteoneRunsOnMac(env) ? MAC_RUNNER_MARKER : INVALID_RUNNER_MARKER);

function loadAdapters(env = process.env) {
  return {
    siteone: siteoneSlot(env),
    stickermule: require('./adapters/stickermule'),
  };
}

function adapterKeyFor(vendor) {
  if (!vendor) return null;
  if (vendor.code != null && ADAPTER_BY_CODE[Number(vendor.code)]) return ADAPTER_BY_CODE[Number(vendor.code)];
  return ADAPTER_BY_NAME[String(vendor.name || '').trim().toLowerCase()] || null;
}

function parseCents(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  return Number.isInteger(n) && n >= 0 ? n : null;
}
function caps(env = process.env) {
  return { perOrder: parseCents(env.AUTO_ORDER_MAX_PER_ORDER_CENTS), weekly: parseCents(env.AUTO_ORDER_MAX_WEEKLY_CENTS), monthly: parseCents(env.AUTO_ORDER_MAX_MONTHLY_CENTS) };
}

function meta(raw) {
  if (!raw) return {};
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}
// Every bell carries a version (`v`): the dedupe key and the delivery stamp
// are bound to it, so an obsolete in-flight delivery (a stale-park bell
// re-ringing while the delayed vendor call replaces it) can neither refresh
// the admin notification back to old copy nor acknowledge its replacement
// (Codex r3 P1).
const versioned = (bell) => ({ ...bell, v: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` });
const dollars = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const bellKey = (ledgerId, v = null) => (v ? `auto-order:${ledgerId}:${v}` : `auto-order:${ledgerId}`);
const num = (v) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? null : n; };

// A technician's cart line may cost no more than was approved. Only a store whose own checkout total is checked before the
// order is sent can hold that (the Mac runs such an adapter); a total read from past orders has its own limits.
const capsAtCheckout = (adapter) => Boolean(adapter.quotesAtPlace || adapter.remoteRunner);
const cartAdapters = () => Object.fromEntries(Object.entries(loadAdapters()).filter(([, adapter]) => capsAtCheckout(adapter)));

/**
 * true when the dispatcher WILL try to order from this vendor (gates +
 * adapter + the vendor row is active). Mirrors dispatchRestockOrder's own
 * vendor check so the sweep never suppresses its manual bell for a request
 * the dispatcher will then refuse (Codex r1 P2).
 */
async function canAutoOrder({ conn = db, vendorId, vendor = null, adapters = null } = {}) {
  if (!gateEnvValue(GATE)) return false;
  const row = vendor || (vendorId ? await conn('vendors').where({ id: vendorId }).first('id', 'name', 'code', 'active') : null);
  if (!row || row.active === false) return false;
  const key = adapterKeyFor(row);
  const adapter = key ? (adapters || loadAdapters())[key] : null;
  // An adapter without its credential must not own requests: the sweep would
  // stand down its manual bell and the dispatcher would park every claim as
  // "no prior order" — a misleading, non-reclaimable needs_review (Codex r20
  // P2). Unconfigured = not auto-orderable = the sweep bells the office.
  const configured = !!adapter && (typeof adapter.configured !== 'function' || adapter.configured() === true);
  if (!configured || !gateEnvValue(VENDOR_GATE[key])) return false;
  if (!adapter.loginRequired) return true;
  // Configured by the vendor row (the SiteOne login + account number): a row
  // without it is not auto-orderable — the sweep bells the office rather
  // than standing down (Codex #3853 r12 P2). A lookup that THROWS (the
  // infrastructure failures vendor-credentials distinguishes from a wrong
  // key) is NOT "unconfigured": read as such, the sweep would ring "order
  // manually" while the dispatcher's next lookup may succeed and place the
  // same order (Codex #3853 r17 P1). It propagates — the sweep records the
  // product as an error and bells nothing.
  try { return adapter.loginConfigured(await getVendorLoginCredentials(conn, row.id)) === true; }
  catch (e) { const err = new Error(`canAutoOrder: credential lookup for ${row.name || row.id} failed: ${e.message}`); err.cause = e; throw err; }
}

// Pack-size count for count-based stock: "100", "100 each", "50 ct", "1 pc".

/**
 * The quantity typed into the VENDOR's order field, derived from the request
 * (inventory unit) and the eligible price row's pack size.
 *   adapter.packagedQuantity = true  (SiteOne: cart qty = packages) →
 *     ceil(requested / pack size), pack size from vendor_pricing.quantity in
 *     the same dimension as the inventory unit.
 *   adapter.packagedQuantity = false (Sticker Mule: item count) → the
 *     request count itself; the request must be in 'each'.
 * Returns { quantity, packSize } or { error, message } — an unreadable or
 * cross-dimension pack size never becomes a number in a cart (Codex r1 P1).
 */
const measurable = (d) => d === 'volume' || d === 'weight';

// Count-ordering vendors (Sticker Mule): the vendor quantity IS the item
// count, so the request must be stocked in each.
function countOrderQuantity({ adapter, requested, unit, requestUnit }) {
  if (unit !== 'each') return { error: 'count_unit_required', message: `${adapter.key || 'this vendor'} orders by item count, but the request is in ${requestUnit}; set the product's inventory unit to each` };
  const quantity = Math.ceil(requested);
  return { quantity, packSize: null, orderedQuantity: quantity };
}

// Package-ordering vendors (SiteOne): packages = ceil(requested / pack size),
// same dimension only. orderedQuantity is what those packages hold in the
// request's unit — the receive default (Codex r2 P1: 130 fl oz asked of a
// 128 fl oz jug orders 2 jugs = 256 fl oz, and THAT is what arrives).
function packagedOrderQuantity({ requested, unit, requestUnit, packRaw }) {
  if (unit === 'each') {
    // The ONE count-pack parser (product-costing.parsePackCount — the same
    // one the best-price recalculation scales by, Codex #3974 r6 P1): a
    // pack the catalog prices as "10 stations" or "20 tablets" is orderable
    // as that many items. A container noun ("1 case") is not a count of
    // items — countUnitsCompatible('each', …) refuses it — so it still
    // parks no_pack_size rather than ordering one item per case.
    const pack = parsePackCount(packRaw);
    const per = pack && countUnitsCompatible('each', pack.unit) ? pack.count : null;
    if (!per || per <= 0) return { error: 'no_pack_size', message: `price row pack size "${packRaw || '—'}" is not a count for a product stocked in each` };
    const quantity = Math.ceil(requested / per - 1e-9);
    return { quantity, packSize: `${per} each`, orderedQuantity: quantity * per };
  }
  const pack = parsePackSize(packRaw);
  const requestedOz = convertToOz(requested, unit);
  const packOz = pack ? convertToOz(pack.amount, pack.unit) : null;
  if (!requestedOz || !packOz) return { error: 'no_pack_size', message: `price row pack size "${packRaw || '—'}" cannot be read against a request in ${requestUnit}` };
  const reqDim = unitDefinition(unit)?.dimension;
  const packDim = unitDefinition(pack.unit)?.dimension;
  // The bare ounce family (oz / ounce) is deliberately unresolved — weight or
  // volume is a human's call (inventory-unit-review.js) — so it never
  // becomes a package count sent to a vendor (Codex r4 P1).
  if (reqDim === 'ambiguous' || packDim === 'ambiguous') return { error: 'ambiguous_unit', message: `${reqDim === 'ambiguous' ? `request unit ${requestUnit}` : `price row pack size "${packRaw}"`} is an unresolved ounce (weight or volume?) — resolve it in Unit Review first` };
  if (measurable(reqDim) && measurable(packDim) && reqDim !== packDim) return { error: 'pack_unit_mismatch', message: `price row pack size "${packRaw}" (${packDim}) does not match a request in ${requestUnit} (${reqDim})` };
  // The request is saved with four decimals, so one 78 fl oz bottle reads 0.6094 gal, a hair more than a bottle. A pack rounded
  // the same way (by 1% at most) keeps that one bottle, not two.
  const pack4 = Number((packOz / convertToOz(1, unit)).toFixed(4));
  const quantity = Math.ceil(requestedOz / Math.min(Math.max(packOz, convertToOz(pack4, unit)), packOz * 1.01) - 1e-9);
  const orderedQuantity = Number(((quantity * packOz) / convertToOz(1, unit)).toFixed(4));
  return { quantity, packSize: `${pack.amount} ${pack.unit}`, orderedQuantity };
}

/**
 * The quantity typed into the VENDOR's order field, derived from the request
 * (inventory unit) and the eligible price row's pack size — see
 * countOrderQuantity / packagedOrderQuantity. Returns { quantity, packSize,
 * orderedQuantity } or { error, message }: an unreadable or cross-dimension
 * pack size never becomes a number in a cart (Codex r1 P1).
 */
function vendorOrderQuantity({ adapter, request, pricing }) {
  const requested = num(request.requested_quantity);
  const unit = normalizeInventoryUnit(request.unit);
  if (!requested || requested <= 0 || !unit) return { error: 'no_quantity', message: `request has no positive quantity/unit (${request.requested_quantity} ${request.unit || ''})` };
  const args = { adapter, requested, unit, requestUnit: request.unit, packRaw: String(pricing?.quantity || '').trim() };
  return adapter.packagedQuantity ? packagedOrderQuantity(args) : countOrderQuantity(args);
}

/**
 * Refuse a staff / forecast / Intelligence Bar restock request while an
 * AUTOMATIC order for the product is live: a vendor_orders row that is
 * 'placing' or was dispatched (placed_at set — placed, and the post-submit
 * parks whose money may have moved) and is neither received nor revoked —
 * whatever the request's status now says: an order that landed after its
 * request was cancelled is still coming (Codex r22 P1; mirrors
 * lockedProductGuards). Call under
 * the products_catalog row lock, in the same transaction as the insert. The
 * dispatcher's own lock is released when its claim commits, BEFORE the vendor
 * call, so the claim row — not the lock — is what carries the exclusion
 * through dispatch (pre-push P0). Throws { statusCode: 409, code:
 * 'auto_order_live' } with a message that points at the Restock tab.
 */
// The product's unreconciled automatic order, if any: a claim being placed,
// or a dispatched order (placed_at set — placed, or any post-submit park)
// not yet received or revoked. The one read behind the manual-action guard
// below and the sweep's stand-down (hook r27 P0: a gate closing must not
// turn an outstanding order into an "order manually" bell).
function findLiveAutoOrder(conn, productId) {
  return conn('product_restock_requests as prr')
    .join('vendor_orders as vo', 'vo.restock_request_id', 'prr.id')
    .leftJoin('vendors as v', 'v.id', 'vo.vendor_id')
    .where('prr.product_id', productId)
    .whereRaw(RECEIVED_SETTLES_SQL)
    .whereRaw(liveOrderSql('vo'))
    .first('vo.status', 'vo.external_order_number', 'v.name as vendor_name');
}

async function assertNoLiveAutoOrder(trx, productId) {
  const live = await findLiveAutoOrder(trx, productId);
  if (!live) return;
  const vendor = live.vendor_name || 'vendor';
  const err = new Error(live.status === 'placing'
    ? `An automatic ${vendor} order for this product is being placed right now — check the Restock tab before ordering more.`
    : `An automatic ${vendor} order${live.external_order_number ? ` (${live.external_order_number})` : ''} for this product is already out — receive it or revoke it on the Restock tab before requesting more.`);
  err.statusCode = 409;
  err.code = 'auto_order_live';
  throw err;
}

/**
 * Manual transitions (mark ordered / cancel / receive) against a request's
 * automatic order (pre-push P0s):
 *   - 'placing' → every action refuses: marking ordered would double the
 *     purchase, cancelling would hide the in-flight order, receiving is
 *     premature. Placed / parked claims are what the actions reconcile.
 *   - dispatched (placed_at set: placed, or a post-submit park whose money
 *     may have moved) → 'cancel' refuses until the operator has RECORDED a
 *     revoke (evidence.revokedAt: Record vendor cancellation on the Restock
 *     tab, or ops/agents/auto-order-revoke.js; procurement/order-revoke.js). A
 *     cancelled request drops out of the sweep's dedupe and the next tick
 *     would raise a fresh request and order AGAIN on top of an order that
 *     may already be on its way. Receive stays open (the stock arrived);
 *     mark ordered stays open (it is already ordered).
 * Call under the request row lock. Throws { statusCode: 409, code:
 * 'auto_order_placing' | 'auto_order_out' }.
 */
async function assertManualActionAllowed(trx, requestId, action) {
  const row = await trx('vendor_orders').where({ restock_request_id: requestId }).first('id', 'status', 'error', 'placed_at', 'external_order_number', 'evidence');
  const refuse = (code, message) => { const err = new Error(message); err.statusCode = 409; err.code = code; throw err; };
  if (!row) return {};
  if (row.status === 'placing') refuse('auto_order_placing', 'An automatic order for this request is being placed right now — wait for it to place or park (Restock tab), then act.');
  // Mark Ordered too: a post-submit park (an ambiguous submit above all) means an order may exist at the vendor, so
  // the request is reconciled (receive it, or cancel with the vendor and record that), never marked ordered by hand.
  // Judged by the ledger's post-submit reason as well as placed_at, so a row missing its timestamp still blocks.
  if (['cancel', 'mark_ordered'].includes(action) && isOutstandingOrder(row)) {
    refuse('auto_order_out', `An automatic order for this request${row.external_order_number ? ` (#${row.external_order_number})` : ''} may already have gone out. Receive it when it arrives, or cancel it with the vendor and then use Record vendor cancellation on the Restock tab, which closes the request.`);
  }
  // Returned so both receive paths can admit ONE more receive on a received
  // request whose automatic order landed after that receipt (Codex r27 P1).
  return { landedAfterReceive: !!meta(row.evidence).landedAfterReceive, outstanding: isOutstandingOrder(row) };
}

// A manual transition the guard admitted (mark ordered / cancel / receive)
// resolves whatever the request's ledger bell asked for — a pre-submit
// park's "order manually", a post-submit park's "receive or revoke" — so
// the delivered, unread bell is retired in the same transaction; another
// admin must not follow it into a duplicate purchase (Codex r28 P2). The
// revoke CLI retires the same keys on a revoke.
// The persisted copy (evidence.bell / bellAt) goes too, as the revoke CLI
// strips it: a delivery in flight (park / re-ring) that lands afterwards
// fails deliverBell's version check instead of resurrecting the
// instruction (hook P1).
// The ledger row is LOCKED before its notifications — the order deliverBell
// and the manual restock actions take, so a caller that holds no ledger lock
// yet (the sweep's hand-off) cannot deadlock against them (hook r31 P1).
const isPreSubmitParkRow = (row) => (
  !!row
  && !row.placed_at
  && ['needs_review', 'failed'].includes(row.status)
);
const isOutstandingParkRow = (row) => (
  isPreSubmitParkRow(row)
  && meta(row.evidence).outstandingOrder != null
);
async function skuMappingStillDuplicated(trx, row) {
  const payload = meta(row.request_payload);
  const vendorSku = payload.vendorSku ? String(payload.vendorSku).trim() : null;
  if (!row.vendor_id || !vendorSku || !payload.productId) return true;
  const self = await trx('products_catalog')
    .where({ id: payload.productId, active: true, auto_reorder_enabled: true, auto_reorder_vendor_id: row.vendor_id })
    .first('id');
  if (!self) return false;
  const selfPricing = await require('./auto-reorder').vendorPricingFor(trx, payload.productId, row.vendor_id);
  if (String(selfPricing?.vendor_sku || '').trim() !== vendorSku) return false;
  const conflicts = await findDuplicateSkuProducts(trx, {
    vendorId: row.vendor_id,
    vendorSku,
    excludeProductId: payload.productId,
  });
  return conflicts.length > 0;
}
async function competingLedgerStillLive(trx, ledgerId) {
  if (!ledgerId) return false;
  const row = await trx('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .where('vo.id', ledgerId)
    .whereRaw("NULLIF(vo.evidence->>'revokedAt', '') IS NULL")
    .whereRaw(RECEIVED_SETTLES_SQL)
    .whereRaw(`(${maybePlacedSql('vo')} OR (vo.status = 'placing' AND NULLIF(vo.evidence->>'postAuthorizedAt', '') IS NOT NULL))`)
    .first('vo.id');
  return !!row;
}
async function preservedPreSubmitWarning(trx, row, ev) {
  if (!isPreSubmitParkRow(row)) return null;
  if (ev.competingOrder?.ledgerId) {
    if (await competingLedgerStillLive(trx, ev.competingOrder.ledgerId)) return 'vendor_sku_order_live';
    return (await skuMappingStillDuplicated(trx, row)) ? 'duplicate_sku_mapping' : null;
  }
  if (isOutstandingParkRow(row)) return 'vendor_order_outstanding';
  if (Array.isArray(ev.duplicateSkuProducts) && ev.duplicateSkuProducts.length > 0 && await skuMappingStillDuplicated(trx, row)) {
    return 'duplicate_sku_mapping';
  }
  return null;
}

async function rewriteCapAlertOnReceipt(trx, { row, requestId, ev }) {
  if (ev.landedAfterReceive || !ev.bell?.body) return;
  const req = await trx('product_restock_requests').where({ id: requestId }).first('status');
  if (req?.status !== 'received') return;
  if (ev.bellAt && !(await bellStillOpen(trx, row.id, ev, bellKey))) return;
  const vendor = row.vendor_id ? await trx('vendors').where({ id: row.vendor_id }).first('name') : null;
  const updatedBell = rewriteCapAlertForReceipt(ev.bell, {
    vendorName: vendor?.name || row.adapter || null,
    orderNumber: row.external_order_number || null,
    versioned,
  });
  if (!updatedBell) return;
  // Close the previously delivered alert right away so staff never see stale
  // "receive the stock / record vendor cancellation" instructions while the
  // rewritten received-state charge-review alert waits for delivery.
  await retireLedgerBells(trx, row.id, 'Stock received — charge review alert updated');
  await trx('vendor_orders').where({ id: row.id }).update({
    evidence: trx.raw("(COALESCE(evidence, '{}'::jsonb) - 'bellAt') || ?::jsonb", [JSON.stringify({ bell: updatedBell })]),
    updated_at: new Date(),
  });
}

async function hasLiveSkuOrderForRequest(conn, requestId, requestRow = null) {
  const req = requestRow || await conn('product_restock_requests').where({ id: requestId }).first('product_id', 'metadata');
  if (!req?.product_id) return false;
  const m = meta(req.metadata);
  if (!m.vendorId) return false;
  const vendor = await conn('vendors').where({ id: m.vendorId }).first('id', 'name', 'code');
  const adapterKey = adapterKeyFor(vendor);
  if (adapterKey !== 'stickermule') return false;
  const pricing = await require('./auto-reorder').vendorPricingFor(conn, req.product_id, vendor.id);
  const skus = [...new Set([pricing?.vendor_sku, m.vendorSku].map((s) => String(s || '').trim()).filter(Boolean))];
  for (const vendorSku of skus) {
    if (await liveSkuOrderRefusal(conn, { adapterKey, vendorSku, vendorName: vendor.name, excludeLedgerId: null })) return true;
  }
  return false;
}

async function settleRequestLedgerBells(trx, requestId, { preserveOutstanding = false } = {}) {
  const row = await trx('vendor_orders')
    .where({ restock_request_id: requestId })
    .forUpdate()
    .first('id', 'status', 'placed_at', 'evidence', 'vendor_id', 'external_order_number', 'adapter', 'request_payload');
  if (!row) {
    if (preserveOutstanding && await hasLiveSkuOrderForRequest(trx, requestId)) return { preserved: 'vendor_sku_order_live' };
    return { settled: false };
  }
  const ev = meta(row.evidence);
  const preserved = preserveOutstanding ? await preservedPreSubmitWarning(trx, row, ev) : null;
  if (preserved) return { preserved };
  if (preserveOutstanding && await hasLiveSkuOrderForRequest(trx, requestId)) return { preserved: 'vendor_sku_order_live' };
  if (capAlert(ev)) {
    await rewriteCapAlertOnReceipt(trx, { row, requestId, ev });
    return { preserved: 'cap_alert' };
  }
  await retireLedgerBells(trx, row.id);
  await trx('vendor_orders').where({ id: row.id }).update({ evidence: trx.raw("COALESCE(evidence, '{}'::jsonb) - 'bell' - 'bellAt'"), updated_at: new Date() });
  return { settled: true };
}

// A request parked because a vendor order may already cover it (evidence.outstandingOrder), or
// because the history lookup failed before ruling one out: its alert names the account check.
// The sweep never rings a plain "order by hand" hand-off beside it, whatever gate or vendor changed
// since; receiving or cancelling the request is what ends it.
async function outstandingVendorOrder(conn, requestId) {
  const row = await conn('vendor_orders')
    .where({ restock_request_id: requestId })
    .whereIn('status', ['needs_review', 'failed'])
    .whereNull('placed_at')
    .whereRaw("evidence->'outstandingOrder' IS NOT NULL")
    .first('id');
  return !!row;
}

// Unlocked read for a pre-check (the IB tool's confirmation card); the
// locked guard above is what a receive transaction relies on.
async function landedAfterReceiveFor(conn, requestId) {
  const row = await conn('vendor_orders').where({ restock_request_id: requestId }).first('evidence');
  return !!(row && meta(row.evidence).landedAfterReceive);
}

// The second receive is the late order's own receipt: the marker that kept
// the guards closed comes off in the receive transaction.
function settleLandedAfterReceive(trx, requestId) {
  return trx('vendor_orders').where({ restock_request_id: requestId }).update({
    evidence: trx.raw("(COALESCE(evidence, '{}'::jsonb) - 'landedAfterReceive') || ?::jsonb", [JSON.stringify({ secondReceiveAt: new Date().toISOString() })]),
    updated_at: new Date(),
  });
}

/**
 * The inventory quantity the automatic order actually bought, in the
 * request's unit — the receive default (Codex r2 P1). Packages round UP, so
 * what arrives can exceed requested_quantity (130 fl oz asked of a 128 fl oz
 * jug = 2 jugs = 256 fl oz); receiving the requested figure would understate
 * stock and could trigger another order. null when there is no dispatched
 * automatic order for the request, or its claim recorded no conversion.
 */
async function orderedQuantityFor(conn, requestId) {
  // A REVOKED order (cancelled with the vendor) is not what arrives — the
  // manual replacement is; its packaged figure must not become the default.
  const row = await conn('vendor_orders').where({ restock_request_id: requestId }).whereRaw(maybePlacedSql('vendor_orders')).whereRaw("NULLIF(evidence->>'revokedAt', '') IS NULL").first('request_payload');
  const q = num(meta(row?.request_payload).orderedQuantity);
  return q && q > 0 ? q : null;
}

// Month-to-date money that is spent OR may be: live reservations (placing)
// and every row whose vendor call was dispatched (placed_at set — placed,
// and the post-submit needs_review parks). A row parked BEFORE submission
// (over cap, no binding total, dry run, refusal) keeps its amount for the
// tab but has no placed_at and must not consume headroom (Codex hook P1).
// The accounting month is FIXED at reservation: reserveUnderCaps re-stamps
// the row's created_at when it reserves headroom, and that stamp — never
// placed_at — is the bucket. A reservation made just before ET midnight
// stays in the old month even when the vendor call lands after it, so the
// in-flight amount cannot vacate one month and land in the next on top of
// headroom another dispatcher reserved there meanwhile (pre-push P0, Codex
// r14 P1).
// Spend of ONE ET accounting month: [start of the month `now` is in, start
// of the next). Bounded above so an anchored re-check of an earlier month
// (a placement that crossed the boundary) never sums later months' rows
// (pre-push P1).
// The lines of one cart order split the store's total by our own prices, so one line's share is not what the store gives back
// for it: a canceled line keeps counting, here and in the technician's week, until every line of its order is canceled.
const orderStillLiveSql = (alias) => `EXISTS (SELECT 1 FROM vendor_orders sib WHERE sib.request_payload->>'orderId' = ${alias}.request_payload->>'orderId' AND NULLIF(sib.evidence->>'revokedAt', '') IS NULL)`;

const ALL_SOURCES = 'all';
async function monthlySpentCents(conn, { now = new Date(), excludeId = null, sourceFilter = null } = {}) {
  const monthStart = startOfETMonth(now);
  return spentBetweenCents(conn, { from: monthStart, until: startOfETMonth(addETDays(monthStart, 32)), excludeId, sourceFilter });
}

/**
 * The one weekly limit (owner 2026-12-26: "ok 500 ac week to start"): the whole company's orders together, Monday to Sunday
 * Eastern, whoever or whatever sent them (full-auto inventory too) and whether or not a restock request is behind them. Null when `cents` more still fits, else a
 * refusal. It holds cart orders only: automatic reorders and full-auto inventory have limits of their own from the owner, so
 * they count here but are not stopped by it. No limit set = no order. Only reads: to spend, call it inside the CAPS_LOCK_KEY transaction that writes the amount.
 */
async function weeklyCapRefusal(conn, { cents, now = new Date(), excludeId = null, env = process.env }) {
  const { weekly } = caps(env);
  if (weekly == null) return { ok: false, reason: 'caps_unconfigured', message: 'AUTO_ORDER_MAX_WEEKLY_CENTS must be set' };
  const from = startOfETDay(etWeekStart(now));
  const spent = await spentBetweenCents(conn, { from, until: startOfETDay(addETDays(from, 7)), excludeId, sourceFilter: ALL_SOURCES });
  return spent + cents > weekly ? { ok: false, reason: 'over_weekly_cap', message: `${dollars(cents)} would take this week to ${dollars(spent + cents)}, over the weekly limit ${dollars(weekly)}` } : null;
}

async function spentBetweenCents(conn, { from, until, excludeId, sourceFilter = null }) {
  // A revoked order (evidence.revokedAt — cancelled with the vendor) no longer
  // consumes headroom, matching the live-order guards: its replacement must
  // be able to dispatch (pre-push P1).
  let q = conn('vendor_orders')
    .whereNot('status', 'failed')
    .whereRaw(`(NULLIF(evidence->>'revokedAt', '') IS NULL OR ${orderStillLiveSql('vendor_orders')})`)
    .where('created_at', '>=', from)
    .where('created_at', '<', until)
    .where(function dispatched() { this.where('status', 'placing').orWhereRaw(maybePlacedSql('vendor_orders')); });
  // The month keeps full-auto inventory apart, under its own limit; the week counts everything.
  if (sourceFilter !== ALL_SOURCES) {
    q = q.whereRaw(`${sourceFilter === SOURCE_AUTO_INVENTORY ? '' : 'NOT '}EXISTS (SELECT 1 FROM product_restock_requests prr_cap WHERE prr_cap.id = vendor_orders.restock_request_id AND prr_cap.source = ?)`, [SOURCE_AUTO_INVENTORY]);
  }
  if (excludeId) q = q.whereNotIn('id', [].concat(excludeId)); // one row, or every row of one cart order
  const row = await q.sum({ total: 'amount_cents' }).first();
  return Number(row?.total || 0);
}

/**
 * Atomic cap check + reservation for ONE ledger row: under a transaction-
 * scoped advisory lock, sum the month (every non-failed row except this one,
 * reserved `placing` amounts included), compare, and on success write this
 * row's amount_cents in the same transaction — so the next reservation, in
 * any process, sees it. The write is conditional on the row still being
 * 'placing': a claim recoverStalePlacing has already parked is no longer
 * this worker's to spend on, so the reservation REFUSES (claim_lost) and the
 * adapter — which only ever submits on { ok: true } — never clicks after
 * ownership is gone (pre-push P0). Returns { ok } | { ok:false, reason,
 * message }.
 */
// `now` is evaluated HERE, per reservation — never a run-start clock passed
// through: a run that crosses the ET month boundary reserves against the
// month it is in (pre-push P0). The reservation re-stamps the row's
// created_at (its cap-accounting month) at the same instant. A post-placement
// re-check of a higher confirmed total passes `accountingAt` — the month the
// order was reserved in stays its month (the documented fixed-at-reservation
// policy): the increase is checked against THAT month's headroom and
// created_at is left alone (Codex r19 P2).
// `authorize` (a history-total order's last check, authorizeHistoryOrder) runs inside the same
// transaction, right after the cap lock: what it checks cannot change before the hold is granted.
// `capsOverride` lets DB-backed history-total orders use their DB limits instead of Railway env vars.
function capInputError({ perOrder, monthly, cents }) {
  if (perOrder == null || monthly == null) return { ok: false, reason: 'caps_unconfigured', message: 'AUTO_ORDER_MAX_PER_ORDER_CENTS and AUTO_ORDER_MAX_MONTHLY_CENTS must both be set' };
  if (!Number.isFinite(cents) || cents <= 0) return { ok: false, reason: 'no_binding_total', message: 'no positive vendor total to reserve' };
  return null;
}

async function reserveUnderCaps(conn, ledgerId, cents, { env = process.env, accountingAt = null, postPlacement = false, authorize = null, capsOverride = null, sourceFilter = null, markPostAuthorized = false } = {}) {
  const now = new Date();
  const monthAnchor = accountingAt || now;
  const limits = capsOverride || caps(env);
  const effectiveSource = sourceFilter || capsOverride?.sourceFilter || null;
  const inputErr = capInputError({ ...limits, cents });
  const overPerOrder = !inputErr && cents > limits.perOrder ? { ok: false, reason: 'over_per_order_cap', message: `${dollars(cents)} exceeds the per-order cap ${dollars(limits.perOrder)}` } : null;
  // Before the vendor call an over-cap figure is simply refused (unless an
  // authorize hook must run under CAPS_LOCK_KEY first, e.g. competing SKU check).
  // After it (postPlacement) the money has MOVED: the actual charge is written
  // under the cap lock whatever the verdict, so no concurrent reservation can
  // read the stale lower amount in the gap before the park (pre-push P0).
  if (!authorize) {
    if (inputErr) return inputErr;
    if (overPerOrder && !postPlacement) return overPerOrder;
  }
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CAPS_LOCK_KEY]);
    const refusal = authorize ? await authorize(trx) : null;
    if (refusal) return refusal;
    if (inputErr) return inputErr;
    if (overPerOrder && !postPlacement) return overPerOrder;
    const spent = await monthlySpentCents(trx, { now: monthAnchor, excludeId: ledgerId, sourceFilter: effectiveSource });
    const overMonthly = spent + cents > limits.monthly ? { ok: false, reason: 'over_monthly_cap', message: `${dollars(cents)} would take this month to ${dollars(spent + cents)}, over the monthly cap ${dollars(limits.monthly)}` } : null;
    if (overMonthly && !postPlacement) return overMonthly;
    const patch = {
      amount_cents: cents,
      ...(accountingAt ? {} : { created_at: now }),
      ...(markPostAuthorized ? { evidence: trx.raw("COALESCE(evidence, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ postAuthorizedAt: now.toISOString() })]) } : {}),
      updated_at: now,
    };
    const n = await trx('vendor_orders').where({ id: ledgerId, status: 'placing' }).update(patch);
    if (n !== 1) return { ok: false, reason: 'claim_lost', message: 'this order\'s claim was parked by stale recovery while the vendor call ran — nothing submitted; see the Restock tab' };
    return overPerOrder || overMonthly || { ok: true };
  });
}

// Open auto requests with no claim — or whose only claim is an adapter DRY
// RUN park (needs_review, error 'dry_run:…'): nothing was submitted, and the
// bell says "turn dry run off to order for real", so the request
// stays eligible and insertClaim re-arms that row (Codex r4 P1).
const DRY_RUN_RECLAIMABLE_SQL = "(vendor_orders.status = 'needs_review' AND vendor_orders.error LIKE 'dry_run:%')";
async function findDispatchable(conn = db) {
  return conn('product_restock_requests as prr')
    .leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id')
    .where('prr.status', 'open')
    .whereIn('prr.source', DISPATCHABLE_SOURCES)
    .whereNot('prr.source', SOURCE_CART_ORDER) // bought as whole orders (cart-order-dispatch.js)
    .where((q) => q.whereNull('vo.id').orWhereRaw("(vo.status = 'needs_review' AND vo.error LIKE 'dry_run:%')"))
    .whereRaw("NULLIF(prr.metadata->>'vendorId', '') IS NOT NULL")
    .select('prr.id')
    .orderBy('prr.created_at');
}

// The headline, why and done-when for a persisted bell. The title and body are written into the ledger row
// (evidence.bell) and re-rung from it, so they keep their text and ride in the alert's detail; the
// headline and why are one short line each, chosen from the kind of bell the title and body name.
// The words of parkBellText's account check, read back out of a persisted bell's body by
// bellAlertParts (as 'Do NOT re-order' is), so the headline carries the check too.
const ACCOUNT_CHECK = 'account first: if an order already in covers this request in full';
const WAIT_CONFLICT_PHRASE = 'Do NOT order by hand — wait for';
const DUPLICATE_SKU_PHRASE = 'Fix the duplicate SKU mapping before buying';
function bellAlertParts({ title, body, productName }) {
  const named = (templates) => fitAction('Inventory', productName, templates);
  const text = String(title || '');
  if (/^Auto-order dry run/.test(text)) {
    return {
      action: named([(n) => `check the ${n} auto-order dry run`, (n) => `check the ${n} dry run`]),
      why: 'A dry run filled the cart and submitted nothing; turn the dry run off to order for real.',
      doneWhen: 'auto_order_reviewed',
    };
  }
  if (/^Auto-order (?:failed|needs review)/.test(text) && !String(body || '').includes('Do NOT re-order')) {
    if (String(body || '').includes(WAIT_CONFLICT_PHRASE)) {
      return {
        action: named([(n) => `wait on competing ${n} auto-order`, (n) => `wait on ${n} auto-order`]),
        why: 'Another automatic order for this SKU is already live; wait for it to settle before buying.',
        doneWhen: 'order_reconciled',
      };
    }
    if (String(body || '').includes(DUPLICATE_SKU_PHRASE)) {
      return {
        action: named([(n) => `fix duplicate vendor SKU on ${n}`, (n) => `fix duplicate SKU on ${n}`]),
        why: 'Nothing was sent because multiple products share this SKU; fix the mapping before buying.',
        doneWhen: 'auto_order_reviewed',
      };
    }
    if (String(body || '').includes(STOPPED_PHRASE)) {
      return {
        action: named([(n) => `${n} auto-order stopped, buy it or cancel`, (n) => `${n} auto-order stopped`]),
        why: 'No order was sent; buy it and press Mark Ordered, or press Cancel for a fresh check.',
        doneWhen: 'restock_request_ordered',
      };
    }
    // A vendor the dispatcher never places for: an order placed by hand may already be in. The
    // check leads the alert itself — the detail alone would leave the headline at "order by hand".
    if (String(body || '').includes(ACCOUNT_CHECK)) {
      return {
        action: named([(n) => `order ${n} by hand if not yet on order`, (n) => `order ${n} if not yet on order`]),
        why: 'No order was sent; check the vendor account first, then order by hand only what is not already on order.',
        doneWhen: 'restock_request_ordered',
      };
    }
    return {
      action: named([(n) => `order ${n} by hand, the auto-order failed`, (n) => `order ${n} by hand`]),
      why: 'The auto-order did not go through; order it manually, then mark the restock request ordered.',
      doneWhen: 'restock_request_ordered',
    };
  }
  return {
    action: named([(n) => `reconcile the ${n} vendor order`, (n) => `reconcile the ${n} order`]),
    why: 'The vendor may hold an order for this request, so do not re-order; check the account and reconcile by hand.',
    doneWhen: 'order_reconciled',
  };
}

/**
 * Ring the ledger row's bell and stamp evidence.bellAt on success. The
 * title/body were persisted as evidence.bell by the caller's transaction, so
 * a failed send (bellAt stays null) is re-rung by reringPendingBells on the
 * next run. Returns true when the bell landed.
 */
async function deliverBell(conn, { notify, ledgerId, requestId, productName, vendorName, title, body, v = null }) {
  // notifyAdmin swallows its own insert/dedupe failures and returns null
  // (notification-service.js) — a resolved promise is not a landed bell,
  // only a truthy notification row is (Codex r2 P1).
  let landed = null;
  try {
    landed = await raiserFor(notify)('system', {
      area: 'Inventory',
      ...bellAlertParts({ title, body, productName }),
      severity: 'needs-you',
      link: RESTOCK_TAB,
      subject: { type: 'check', id: `auto-order:${ledgerId}` },
      who: 'person',
    }, {
      bell: true,
      dedupeKey: bellKey(ledgerId, v),
      refreshOnDedupe: true,
      ringOnRefresh: ringOnRefreshAfterConversion({ category: 'system', title, body, link: RESTOCK_TAB }),
      detail: `${title}\n${body}`,
      metadata: { vendorOrderId: ledgerId, restockRequestId: requestId, productName, vendorName },
    });
  } catch (err) {
    logger.warn(`[order-dispatch] bell failed for ledger ${ledgerId} (re-rung next run): ${err.message}`);
    return false;
  }
  if (!landed) {
    logger.warn(`[order-dispatch] bell for ledger ${ledgerId} was not persisted (re-rung next run)`);
    return false;
  }
  // Retire-and-stamp is ONE transaction under the ledger row lock, and the
  // delivered version is verified against the row FIRST (hook r31 P1): a
  // delayed delivery of an earlier version resuming after its replacement
  // was delivered and stamped must retire only ITSELF, never the current
  // bell — a current bell already stamped would otherwise never re-ring.
  //   current  → every OTHER version of this row's bell (an earlier park's
  //              copy, the unversioned key) is retired, then bellAt lands:
  //              an obsolete reconcile / dry-run instruction is never left
  //              unread beside its replacement (Codex r31 P1);
  //   replaced → the notification just inserted (the stale copy) is
  //              retired; the replacement stays pending for the re-ring
  //              (Codex r23 P1, hook P1).
  // A failed transaction leaves bellAt null: the next run re-rings this
  // version (a dedupe refresh, never a double) and retries the retire.
  const key = (ver) => bellKey(ledgerId, ver);
  let outcome;
  try {
    outcome = await conn.transaction(async (trx) => {
      const row = await trx('vendor_orders').where({ id: ledgerId }).forUpdate().first('id', 'evidence');
      const current = meta(row?.evidence).bell?.v || null;
      if (!row || current !== (v || null)) {
        await require('../notification-service')._private.openToCloser(trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key(v)]), 'procurement').update(require('../notification-service')._private.doneColumns({ by: 'procurement', resolution: 'Replaced by a newer order alert', keepExisting: true, conn: trx }));
        return 'superseded';
      }
      await require('../notification-service')._private.openToCloser(trx('notifications')
        .whereRaw("(metadata->>'dedupeKey' = ? OR metadata->>'dedupeKey' LIKE ?)", [key(null), `${key(null)}:%`])
        .whereRaw("metadata->>'dedupeKey' <> ?", [key(v)]), 'procurement')
        .update(require('../notification-service')._private.doneColumns({ by: 'procurement', resolution: 'Replaced by a newer order alert', keepExisting: true, conn: trx }));
      await trx('vendor_orders').where({ id: ledgerId }).update({
        evidence: trx.raw("COALESCE(evidence, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ bellAt: new Date().toISOString() })]),
        updated_at: new Date(),
      });
      return 'stamped';
    });
  } catch (err) {
    logger.warn(`[order-dispatch] bell v${v || '?'} for ledger ${ledgerId} landed but could not be stamped (re-rung next run): ${err.message}`);
    return false;
  }
  if (outcome === 'stamped') return true;
  logger.warn(`[order-dispatch] bell v${v || '?'} for ledger ${ledgerId} was superseded before its stamp — retired; replacement re-rung next run`);
  return false;
}

/** Re-ring every terminal ledger row whose persisted bell never landed. */
async function reringPendingBells({ conn = db, notify = null, now = new Date() } = {}) {
  const { FERTILIZER_COLUMNS } = require('./fertilizer-blackout');
  const rows = await conn('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .leftJoin('products_catalog as pc', 'pc.id', 'prr.product_id')
    .leftJoin('vendors as v', 'v.id', 'vo.vendor_id')
    .whereIn('vo.status', ['needs_review', 'failed', 'placed'])
    // A request received meanwhile settled the order — unless the order
    // landed AFTER that receipt (landedAfterReceive: still to reconcile) —
    // and one staff cancelled after a pre-submit park withdrew the need:
    // either way the stored instruction is obsolete, never re-rung (Codex
    // r24 P2, r25 P2, hook r27 P1). jsonb_exists, not the ? operator: Knex
    // reads a bare ? as a binding placeholder (hook r27 P1).
    // A cancelled request still owes its reconciliation alert while its order may be out (the one outstanding-order rule).
    // A history-total cap alert (overHoldAt / holdExpiredAt) keeps re-ringing regardless of request status unless revoked.
    .whereRaw(`(((prr.status <> 'cancelled' OR (NULLIF(vo.evidence->>'revokedAt', '') IS NULL AND ${maybePlacedSql('vo')})) AND ${RECEIVED_SETTLES_SQL}) OR (NULLIF(vo.evidence->>'revokedAt', '') IS NULL AND ${CAP_ALERT_SQL}))`)
    // A pre-submit park's bell ("order manually") is re-rung only while the
    // request is still open: staff who ordered by hand and marked it ordered
    // must not be told again (hook r27 P1). Dispatched rows (placed_at set)
    // carry reconciliation bells, re-rung in any live state.
    .whereRaw(`(${maybePlacedSql('vo')} OR prr.status = 'open')`)
    .whereRaw("jsonb_exists(vo.evidence, 'bell')")
    .whereRaw("NULLIF(vo.evidence->>'bellAt', '') IS NULL")
    .select('vo.id', 'vo.evidence', 'vo.placed_at', 'vo.error', 'prr.id as request_id', 'prr.source', 'pc.name as product_name', 'v.name as vendor_name', ...FERTILIZER_COLUMNS.map((c) => `pc.${c}`));
  const rung = [];
  const pending = [];
  const held = [];
  for (const row of rows) {
    const bell = meta(row.evidence).bell;
    if (!bell?.title) continue;
    // June 1 - Sept 30: a pre-submit park's "order manually" for N/P
    // fertilizer waits (unsent) for the first run after Sept 30. A dispatched
    // order's reconciliation bell (placed_at set) still goes out.
    if (!isMaybePlaced(row) && heldForBlackout(row, { name: row.product_name, ...row }, now)) { held.push(row.id); continue; }
    const ok = await deliverBell(conn, { notify, ledgerId: row.id, requestId: row.request_id, productName: row.product_name || '?', vendorName: row.vendor_name || '?', title: bell.title, body: bell.body || '', v: bell.v || null });
    (ok ? rung : pending).push(row.id);
  }
  return { rung, pending, held };
}

// The bell a park rings — persisted with the outcome (evidence.bell) so a
// failed send is re-rung, never lost. Post-submit reasons say do-NOT-re-order.
function parkBell(args) { return versioned(parkBellText(args)); }
function parkBellText({ reason, status, product, vendor, request, amountCents, message, placed, checkAccountFirst = false }) {
  if (reason === 'dry_run') {
    return {
      title: `Auto-order dry run: ${product.name} (${vendor.name})`,
      body: `${vendor.name} dry run filled the cart for ${request.requested_quantity} ${request.unit || ''} — total ${dollars(amountCents)}. Nothing was submitted; turn the adapter's dry run off to order for real.`,
    };
  }
  const title = `Auto-order ${status === 'failed' ? 'failed' : 'needs review'}: ${product.name} (${vendor.name})`;
  if (POST_SUBMIT_REASONS.has(reason)) {
    return { title, body: `${message} Do NOT re-order: check the ${vendor.name} account${placed?.externalOrderNumber ? ` (order ${placed.externalOrderNumber})` : ''} and reconcile by hand — receive the stock, or cancel with the vendor and then use Record vendor cancellation on the Restock tab.` };
  }
  if (reason === 'vendor_sku_order_live') {
    return { title, body: `${message} ${WAIT_CONFLICT_PHRASE} that competing restock request to settle on the Restock tab and reconcile the duplicate SKU mapping before buying.` };
  }
  if (reason === 'duplicate_sku_mapping') {
    return { title, body: `${message} ${DUPLICATE_SKU_PHRASE} — do NOT order by hand until only one active auto-reorder product maps to that ${vendor.name} SKU.` };
  }
  // A pre-submit park: no order was sent, so the next step is an order placed by hand. A vendor the
  // dispatcher never places for (checkAccountFirst) gets ALL its orders by hand, on an account the
  // portal does not read: one may already be in (in production, or not paid yet), and "order
  // manually" alone could buy it twice. Every pre-submit park of such a vendor says so, whatever
  // its reason — a failed lookup included. The request's own quantity is named: an order already
  // in for fewer does not cover it.
  // A park before the click on a vendor the robot places for: buy it and press Mark Ordered, or press Cancel.
  if (!checkAccountFirst && isPreClickPark({ status, reason })) {
    return { title, body: `${STOPPED_PHRASE}: ${String(message).replace(/[.\s]+$/, '')}. Buy it yourself and press Mark Ordered, or press Cancel and the next morning check opens a fresh request.` };
  }
  const needed = [request?.requested_quantity, request?.unit].filter((part) => part != null && part !== '').join(' ');
  const next = checkAccountFirst
    ? `check the ${vendor.name} ${ACCOUNT_CHECK}${needed ? ` (${needed})` : ''}, mark the request ordered; if not, order what is missing by hand, then mark it ordered.`
    : 'order manually, then mark it ordered.';
  return { title, body: `${message} The restock request stays open — ${next}` };
}

// The ledger row's parked state. placed_at = when the vendor call was
// DISPATCHED (every post-submit park): the marker monthlySpentCents counts.
// A placed order's number/total stay on the row even though it needs a human.
function parkPatch({ status, reason, message, evidence, bell, amountCents, postSubmit, placed }) {
  const patch = { status, error: `${reason}: ${message}`.slice(0, 400), evidence: JSON.stringify({ ...(evidence || {}), bell }), updated_at: new Date() };
  if (amountCents != null) patch.amount_cents = amountCents;
  if (postSubmit) patch.placed_at = new Date();
  if (placed) {
    patch.external_order_number = placed.externalOrderNumber || null;
    if (placed.response) patch.response_payload = JSON.stringify(placed.response);
  }
  return patch;
}

/**
 * Park a live claim as needs_review / failed: ledger, request transition
 * (when the order exists) and the critical audit row commit together — the
 * green path's shape; a crash leaves either all three or none. The ledger
 * write is CONDITIONAL on the row still being 'placing': a row another
 * dispatcher or pod already settled keeps that outcome — no overwrite, no
 * second audit (pre-push P1). Then the bell.
 */
async function park(conn, { ledger, request, product, vendor, adapterKey, reason, message, amountCents = null, evidence = null, status = 'needs_review', notify, placed = null, markRequestOrdered = false, staleBefore = null, checkAccountFirst = false }) {
  const postSubmit = POST_SUBMIT_REASONS.has(reason);
  if (postSubmit && status !== 'needs_review') throw new Error(`post-submit reason ${reason} must park as needs_review`);
  const bell = parkBell({ reason, status, product, vendor, request, amountCents, message, placed, checkAccountFirst });
  const patch = parkPatch({ status, reason, message, evidence, bell, amountCents, postSubmit, placed });
  const transitioned = await conn.transaction(async (trx) => {
    let rowPatch = patch;
    let reopen = false;
    if (postSubmit) {
      // Every post-submit park (stale recovery, an ambiguous submit, a placed
      // order whose record failed): the order exists or may, so the request's
      // status is read HERE, under the ledger → request locks (the claim's
      // and the scan's snapshots are unlocked): received by an older pod
      // meanwhile ⇒ the park carries landedAfterReceive so every live-order
      // guard keeps the possibly-placed order live (Codex r30 P1).
      await trx('vendor_orders').where({ id: ledger.id }).forUpdate().first('id');
      const fresh = await trx('product_restock_requests').where({ id: request.id }).forUpdate().first('status');
      if (fresh?.status === 'received') rowPatch = { ...patch, evidence: JSON.stringify({ ...JSON.parse(patch.evidence), landedAfterReceive: new Date().toISOString() }) };
      // Cancelled by an older pod while the claim was placing: the order may
      // have gone out, and a cancelled request can be neither received nor
      // revoked (both refuse) while the live-order guard blocks a
      // replacement — restore it to ordered, as a late placement does
      // (Codex r31 P1). A pre-submit park leaves the request alone: no order.
      if (fresh?.status === 'cancelled') { reopen = true; rowPatch = { ...rowPatch, evidence: JSON.stringify({ ...JSON.parse(rowPatch.evidence), reopenedFromCancelledAt: new Date().toISOString() }) }; }
    }
    const transition = trx('vendor_orders').where({ id: ledger.id, status: 'placing' });
    // Stale recovery: the heartbeat observed at scan time must STILL be old —
    // a run that resumed beating between the scan and this write keeps its
    // claim (Codex r5 P1).
    if (staleBefore) transition.where('updated_at', '<', staleBefore);
    const n = await transition.update(rowPatch);
    if (!n) return false;
    if (markRequestOrdered || reopen) await requestToOrdered(trx, request.id);
    // The vendor order number rides into the audit row when the park knows it (Codex r30 P2).
    await auditVendorOrder({ vendor_order_id: ledger.id, restock_request_id: request.id, vendor_id: vendor.id, adapter: adapterKey, outcome: status, amount_cents: amountCents, external_order_number: placed?.externalOrderNumber || null, reason: `${reason}: ${message}`.slice(0, 400), trx });
    return true;
  });
  if (!transitioned) {
    logger.warn(`[order-dispatch] ledger ${ledger.id} already left 'placing' — ${reason} park skipped, the settled outcome stands`);
    return { requestId: request.id, ledgerId: ledger.id, skipped: 'already_settled' };
  }
  const bellDelivered = !bell || await deliverBell(conn, { notify, ledgerId: ledger.id, requestId: request.id, productName: product.name, vendorName: vendor.name, ...bell });
  return { requestId: request.id, ledgerId: ledger.id, status, reason, ...(bellDelivered ? {} : { bellPending: true }) };
}

// Why the sweep's own request is no longer authorized NOW, or null. The
// request may be days old (a gated run raised it); since then a receive may
// have landed, automation may be off, the product retired, or its vendor /
// reorder quantity / unit edited — money is never spent on a superseded
// configuration (Codex r1 P1 + pre-push P0).
function autoInventoryIneligibility({ product, request, vendor, env = process.env }) {
  const { isTrackedBaseSku } = require('./auto-inventory-shadow');
  if (!fullAutoInventoryLive(env)) return 'auto_inventory_gated';
  if (product.active === false) return 'product_inactive';
  if (!vendor || vendor.active === false || adapterKeyFor(vendor) !== 'siteone') return 'vendor_changed';
  if (!isTrackedBaseSku(product.name)) return 'sku_not_allowlisted';
  const containers = Number(meta(request.metadata).containers);
  if (!Number.isInteger(containers) || containers < 1 || containers > 3) return 'quantity_changed';
  return null;
}
function claimIneligibility({ product, request, vendor, env = process.env }) {
  if (request.source === SOURCE_AUTO_INVENTORY) return autoInventoryIneligibility({ product, request, vendor, env });
  // A person asked for this one: the stock count and the reorder settings do not decide it.
  if (request.source === SOURCE_CART_ORDER) return product.active === false ? 'product_inactive' : null;
  const onHand = num(product.inventory_on_hand);
  const threshold = num(product.low_stock_threshold);
  if (product.active === false) return 'product_inactive';
  if (product.auto_reorder_enabled !== true) return 'auto_reorder_disabled';
  if (onHand == null || threshold == null) return 'stock_untracked';
  if (onHand > threshold) return 'stock_no_longer_low';
  if ((product.auto_reorder_vendor_id || null) !== vendor.id) return 'vendor_changed';
  if (num(product.reorder_quantity) !== num(request.requested_quantity) || normalizeInventoryUnit(product.inventory_unit) !== normalizeInventoryUnit(request.unit)) return 'quantity_changed';
  return null;
}

/**
 * CLAIM under the request lock + the product row lock: state re-checked,
 * ledger row inserted 'placing', commit. Returns { skipped[, cancelled] } or
 * the claim ({ request, vendor, adapterKey, product, ledger, pricing, order }).
 */
// The Mac runner's two claim rules (SITEONE_ORDER_RUNNER=mac). The server's marker slot places
// nothing: the Mac claims this vendor (no ledger row, no bell here). And a request the watchdog
// handed to the office is never claimed by the Mac too — a person orders it now; a claim would buy
// it twice. (Its vendor scope, onlyAdapters, is checked on the LOCKED vendor row in the caller: a
// vendor edit after the unlocked pre-filter makes a request out of scope, never a "no adapter"
// hand-off.)
function macRunnerSkip(adapter, m) {
  if (adapter.invalidRunner) return 'adapter_unconfigured';
  if (adapter.remoteRunner) return 'remote_runner';
  if (m.macHandedOffAt) return 'handed_to_office';
  return null;
}

// A tap is good for two hours. Switched off, or older than that, its lines go back to the cart (cart-order-dispatch.js).
const CART_APPROVAL_MS = 2 * 3600 * 1000;
function cartOrderSkip(request, now, env) {
  const cart = meta(request.metadata).cart || {};
  if (!(cart.office ? officeCartOrdersLive(env) : techCartOrdersLive(env))) return 'vendor_gated';
  return now.getTime() - new Date(cart.at).getTime() <= CART_APPROVAL_MS ? null : 'approval_expired';
}

function autoInventoryVendorSkip({ request, adapterKey, registry, env, now }) {
  if (request.source === SOURCE_CART_ORDER) return cartOrderSkip(request, now, env);
  if (request.source !== SOURCE_AUTO_INVENTORY) return adapterKey === 'siteone' && fullAutoInventoryLive(env) ? 'siteone_full_auto_only' : null;
  if (!fullAutoInventoryLive(env)) return 'auto_inventory_gated';
  if (adapterKey !== 'siteone' || !siteoneRunsOnMac(env) || !registry[adapterKey] || registry[adapterKey].remoteRunner) return 'auto_inventory_mac_only';
  if (String(meta(request.metadata).branchStoreId || '').trim() !== '238' || String(env.SITEONE_APPROVED_STORE_ID || '').trim() !== '238') return 'auto_inventory_branch_mismatch';
  return null;
}

// The summer hold is for automatic buying; what a technician ordered is not held (owner 2026-12-23: skip it for now).
const heldForBlackout = (request, product, now) => request.source !== SOURCE_CART_ORDER
  && require('./fertilizer-blackout').fertilizerBlackoutHold(product, now);

// The Mac's run (onlyAdapters) takes one SiteOne branch at a time (siteone-branches.js).
const forOtherBranch = ({ request, onlyAdapters, env }) => Boolean(onlyAdapters)
  && require('./siteone-branches').isOtherBranch(meta(request.metadata).branchStoreId, env);

function claimVendorSkip({ request, vendor, adapterKey, registry, deadAdapters, onlyAdapters, env, now }) {
  if (onlyAdapters && !onlyAdapters.includes(adapterKey)) return 'out_of_scope';
  const autoSkip = autoInventoryVendorSkip({ request, adapterKey, registry, env, now });
  if (autoSkip) return autoSkip;
  if (forOtherBranch({ request, onlyAdapters, env })) return 'out_of_scope';
  if (!vendor || vendor.active === false || !adapterKey || !registry[adapterKey]) return 'no_adapter';
  if (!gateEnvValue(VENDOR_GATE[adapterKey])) return 'vendor_gated';
  if (request.source === SOURCE_CART_ORDER && !capsAtCheckout(registry[adapterKey])) return 'vendor_gated'; // the office orders it
  if (deadAdapters && deadAdapters.has(adapterKey)) return 'adapter_down';
  return null;
}

// The request's vendor must be active, have an adapter, and be gated on.
async function resolveClaimVendor(trx, { request, registry, deadAdapters = null, login = null, onlyAdapters, env = process.env, now = new Date() }) {
  const m = meta(request.metadata);
  if (!m.vendorId) return { skipped: 'no_vendor' };
  // Locked: a vendor edit (password rotation, account change) between the
  // login prefetch and this claim commits after it, and the version check
  // below sees the prefetch's row (Codex #3853 r15 P1).
  const vendor = await trx('vendors').where({ id: m.vendorId }).forUpdate().first('id', 'name', 'code', 'active', 'updated_at');
  const adapterKey = adapterKeyFor(vendor);
  const skip = claimVendorSkip({ request, vendor, adapterKey, registry, deadAdapters, onlyAdapters, env, now });
  if (skip) return { skipped: skip };
  const macSkip = macRunnerSkip(registry[adapterKey], m);
  if (macSkip) return { skipped: macSkip };
  // The same credential check canAutoOrder makes: an adapter without its key
  // must not claim (and retire the manual bell) only to park every request as
  // "no prior order" — hand it back instead (Codex r21 P2).
  const adapter = registry[adapterKey];
  if (typeof adapter.configured === 'function' && adapter.configured() !== true) return { skipped: 'adapter_unconfigured' };
  // A login-driven adapter (the SiteOne bot) is configured by the vendor row,
  // not env: its stored login is read HERE, before the one-shot ledger claim,
  // so a missing login hands the request back (retryable once the owner
  // stores it) instead of parking a claim as no_credentials (Codex #3853 r12
  // P2). The login was read by prefetchVendorLogin BEFORE this transaction
  // opened (see there); a login read for another vendor OR an older version
  // of this row (its password / account changed in between) is not claimed
  // on — skipped without a bell, the next run re-reads it.
  if (!adapter.loginRequired) return { vendor, adapterKey, m };
  if (!login || login.vendorId !== vendor.id || login.version !== rowVersion(vendor)) return { skipped: 'vendor_changed_at_claim' };
  if (adapter.loginConfigured(login.credentials) !== true) return { skipped: 'adapter_unconfigured' };
  return { vendor, adapterKey, m, credentials: login.credentials };
}

// The stored login of a login-driven vendor, read BEFORE the claim
// transaction opens and on the POOL connection: (1) the decrypt tries the
// promoted key first and a wrong-key failure would abort a transaction
// (39000 → 25P02), stranding every row still under the fallback key (Codex
// #3853 r13 P0); (2) the scheduled path already holds the lease connection
// plus the claim transaction's, and the pool floor is 2 — a third connection
// from inside the transaction would wait forever (pre-push P1). A lookup that
// THROWS is run-level for this adapter: nothing written. Null when the
// request's vendor needs no login (the claim re-resolves the vendor under
// lock) — or when the adapter is already dead this run: the claim will skip
// it adapter_down, and a credential store that IS the failure must not be
// hit again once per remaining request (Codex #3853 r24 P2).
const rowVersion = (row) => (row && row.updated_at != null ? new Date(row.updated_at).toISOString() : null);

async function prefetchVendorLogin(conn, requestId, registry, deadAdapters = null) {
  const request = await conn('product_restock_requests').where({ id: requestId }).first('metadata');
  const vendorId = request ? meta(request.metadata).vendorId : null;
  const vendor = vendorId ? await conn('vendors').where({ id: vendorId }).first('id', 'name', 'code', 'active', 'updated_at') : null;
  const adapterKey = adapterKeyFor(vendor);
  const adapter = adapterKey ? registry[adapterKey] : null;
  if (!adapter || !adapter.loginRequired || (deadAdapters && deadAdapters.has(adapterKey))) return null;
  // version = the vendor row's updated_at at read time: the claim re-reads it
  // under lock and refuses a login read from an older row (Codex #3853 r15 P1).
  try { return { vendorId: vendor.id, version: rowVersion(vendor), credentials: await getVendorLoginCredentials(conn, vendor.id) }; }
  catch (e) { const err = new Error(`vendor credential lookup failed: ${e.message}`); err.runLevel = true; err.adapterKey = adapterKey; throw err; }
}

// Withdraw a request the catalog no longer authorizes — the owner's own
// action or a receive made it moot, no bell. closed_by stays null: a system
// cancel, not a technician's (the FK is technicians.id).
// The sweep's own manual-order bell for a request (auto-reorder:<request>,
// rung by a gated sweep) — retired in the claim transaction, and when the
// claim CANCELS the request: a bell telling staff to buy a need that is gone
// is an unnecessary purchase (Codex r20 P1, r24 P1).
function retireRequestBell(trx, requestId) {
  return require('../notification-service')._private.openToCloser(trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`auto-reorder:${requestId}`]), 'procurement').update(require('../notification-service')._private.doneColumns({ by: 'procurement', resolution: 'The reorder request was handled by the system', keepExisting: true, conn: trx }));
}

async function cancelAtClaim(trx, { request, product, m, ineligible }) {
  await retireRequestBell(trx, request.id);
  // A re-claimable dry-run row's own versioned bell ("turn dry run off to
  // order for real") is withdrawn with the need (Codex r30 P1).
  await settleRequestLedgerBells(trx, request.id);
  await trx('product_restock_requests').where({ id: request.id, status: 'open' }).update({
    status: 'cancelled',
    closed_at: new Date(),
    metadata: JSON.stringify({ ...m, autoOrderCancelled: ineligible, autoOrderCancelledAt: new Date().toISOString() }),
    updated_at: new Date(),
  });
  logger.info(`[order-dispatch] ${product.name}: request ${request.id} cancelled at claim (${ineligible})`);
  return { skipped: ineligible, cancelled: true };
}

/**
 * Under the product row lock: no other live request for the product, and no
 * prior dispatched order that is neither received nor revoked.
 *
 * Sibling check: a manual / forecast request for the same product raised
 * alongside the auto row (the partial unique index only spans auto rows)
 * means staff are ordering — never auto-order on top of it (pre-push
 * audit P0). CONTRACT: every path that creates a restock request (the
 * readiness exception in admin-protocols.js, the WaveGuard forecast in
 * admin-inventory.js, the Intelligence Bar tool, the sweep) inserts
 * inside a transaction that first locks this products_catalog row FOR
 * UPDATE, so a staff request either commits before this read or waits
 * for this claim to commit — the read is serialized, not advisory
 * (pre-push P0). And once this claim commits, those same paths call
 * assertNoLiveAutoOrder under that lock and REFUSE (409) while the claim
 * row is placing or dispatched: the lock covers the read, the claim row
 * covers the vendor call — never both orders.
 *
 * Prior-order belt (pre-push P0): a PRIOR automatic order for this product
 * that was dispatched (placed_at set) and is neither received nor revoked is
 * stock that may be on its way — never claim a second order on top of it,
 * however the earlier request was closed. Its park's bell already asked for
 * the reconciliation.
 */
async function lockedProductGuards(trx, { request }) {
  const siblings = exceptDrafts(trx('product_restock_requests').where({ product_id: request.product_id }).whereIn('status', ['open', 'ordered'])).whereNot('id', request.id);
  // A second technician asking for the product, before or after the office decides, does not stop the order already approved:
  // that one never goes through the portal beside this one (tech-cart.js comingFrom).
  if (request.source === SOURCE_CART_ORDER) siblings.whereRaw("metadata->'cart' IS NULL");
  const sibling = await siblings.first('id', 'source', 'status');
  if (sibling) return { skipped: 'sibling_live_request', sibling };
  const unreconciled = await trx('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .where('prr.product_id', request.product_id)
    .whereNot('prr.id', request.id)
    // A sibling claim still placing counts too (its request may already be received — Codex r29 P1).
    .whereRaw(liveOrderSql('vo'))
    .whereRaw(RECEIVED_SETTLES_SQL)
    .first('vo.id');
  if (unreconciled) return { skipped: 'prior_order_unreconciled', ledgerId: unreconciled.id };
  return null;
}

// A re-armed dry-run row still has its "nothing was submitted — turn dry run
// off to order for real" bell out: retire it in the claim's own transaction,
// before this claim can submit, or staff act on it beside a real order
// (pre-push P0). The versioned key is auto-order:<ledger>[:<v>]. A revoke
// (procurement/order-revoke.js) retires the same bells with its own resolution.
function retireLedgerBells(trx, ledgerId, resolution = 'The order is being placed for real, so the dry-run note no longer applies') {
  return require('../notification-service')._private.openToCloser(trx('notifications').whereRaw("(metadata->>'dedupeKey' = ? OR metadata->>'dedupeKey' LIKE ?)", [`auto-order:${ledgerId}`, `auto-order:${ledgerId}:%`]), 'procurement').update(require('../notification-service')._private.doneColumns({ by: 'procurement', resolution, keepExisting: true, conn: trx }));
}

// The Restock tab renders the request's OWN vendorSku / vendorProductUrl as
// the order link: when the eligible price row changed between the request
// and the claim, stamp what the claim actually authorized so the tab (and a
// pre-submit park's "order by hand" link) shows the SKU being bought
// (Codex r21 P2). The link is the CURRENT row's — null included: a row with
// no URL must not keep sending staff to the previous SKU's page (Codex r22
// P2). Unchanged = no write.
async function stampAuthorizedSku(trx, { request, pricing }) {
  if (!pricing?.vendor_sku) return;
  const m = meta(request.metadata);
  const learned = { vendorSku: pricing.vendor_sku, vendorProductUrl: pricing.vendor_product_url || null };
  if (m.vendorSku === learned.vendorSku && (m.vendorProductUrl || null) === learned.vendorProductUrl) return;
  await trx('product_restock_requests').where({ id: request.id, status: 'open' }).update({ metadata: JSON.stringify({ ...m, ...learned }), updated_at: new Date() });
}

// The eligible price row is read under the same lock so the claim's payload
// records the SKU + vendor quantity the order will carry.
async function insertClaim(trx, { request, product, vendor, adapterKey, registry, quantity }) {
  const { vendorPricingFor } = require('./auto-reorder');
  const pricing = await vendorPricingFor(trx, product.id, vendor.id);
  const order = pricing?.vendor_sku ? vendorOrderQuantity({ adapter: registry[adapterKey], request, pricing }) : null;
  const payload = { productId: product.id, quantity, unit: request.unit || null, vendorSku: pricing?.vendor_sku || null, vendorQuantity: order?.quantity ?? null, packSize: order?.packSize ?? null, orderedQuantity: order?.orderedQuantity ?? null };
  const claimRow = { restock_request_id: request.id, vendor_id: vendor.id, adapter: adapterKey, status: 'placing', request_payload: JSON.stringify(payload) };
  // The unique claim is re-armed ONLY over a dry-run park (nothing was ever
  // submitted); every other existing row wins the conflict (at-most-once).
  const inserted = await trx('vendor_orders').insert(claimRow)
    .onConflict('restock_request_id')
    // evidence is NOT NULL: reset to {}. created_at is the cap-accounting
    // month (monthlySpentCents): a re-armed claim counts against THIS month.
    .merge({ ...claimRow, error: null, evidence: JSON.stringify({}), amount_cents: null, placed_at: null, external_order_number: null, response_payload: null, created_at: new Date(), updated_at: new Date() })
    .whereRaw(DRY_RUN_RECLAIMABLE_SQL)
    .returning('*');
  const ledger = inserted && inserted[0];
  if (ledger) {
    await retireLedgerBells(trx, ledger.id);
    await stampAuthorizedSku(trx, { request, pricing });
  }
  return { ledger, pricing, order };
}

function sourceClaimSkip(request, { now, env, cartOrder }) {
  // A cart line is only ever claimed with the rest of its order (cart-order-dispatch.js).
  if ((request.source === SOURCE_CART_ORDER) !== Boolean(cartOrder)) return 'cart_order';
  if (request.source !== SOURCE_AUTO_INVENTORY) return null;
  if (!fullAutoInventoryLive(env)) return 'auto_inventory_gated';
  return String(meta(request.metadata).shadowRunDate || '') === etDateString(now) ? null : 'auto_inventory_stale_date';
}

async function claimRequest(trx, { requestId, registry, deadAdapters = null, login = null, now = new Date(), onlyAdapters = null, env = process.env, cartOrder }) {
  // The product's pricing advisory lock FIRST — the lock every
  // vendor_pricing writer holds to commit — then the request row, then the
  // product row: the sweep's order (auto-reorder.js lockProductPricing), so
  // insertClaim reads one committed pricing configuration and no inverse
  // order can deadlock (Codex r10 P1). The product id is peeked unlocked
  // only to name the lock; the row itself is read again FOR UPDATE.
  const peek = await trx('product_restock_requests').where({ id: requestId }).first('product_id');
  if (!peek) return { skipped: 'not_found' };
  await require('./auto-reorder').lockProductPricing(trx, peek.product_id);
  // LOCK ORDER: any existing ledger row (a re-claimable dry-run park) BEFORE
  // the request — the order every manual action and the revoke CLI use, so a
  // reclaim racing a manual action waits instead of deadlocking (hook P1).
  await trx('vendor_orders').where({ restock_request_id: requestId }).forUpdate().first('id');
  const request = await trx('product_restock_requests').where({ id: requestId }).forUpdate().first();
  if (!request) return { skipped: 'not_found' };
  if (request.status !== 'open' || !DISPATCHABLE_SOURCES.includes(request.source)) return { skipped: 'not_open_auto_request' };
  const autoSkip = sourceClaimSkip(request, { now, env, cartOrder });
  if (autoSkip) return { skipped: autoSkip };
  const resolved = await resolveClaimVendor(trx, { request, registry, deadAdapters, login, onlyAdapters, env, now });
  if (resolved.skipped) return resolved;
  const { vendor, adapterKey, m, credentials = null } = resolved;
  const { FERTILIZER_COLUMNS } = require('./fertilizer-blackout');
  const product = await trx('products_catalog').where({ id: request.product_id }).forUpdate().first('id', 'name', 'active', 'auto_reorder_enabled', 'inventory_on_hand', 'low_stock_threshold', 'auto_reorder_vendor_id', 'reorder_quantity', 'inventory_unit', ...FERTILIZER_COLUMNS);
  if (!product) return { skipped: 'no_product' };
  const ineligible = claimIneligibility({ product, request, vendor, env });
  if (ineligible) return cancelAtClaim(trx, { request, product, m, ineligible });
  const guarded = await lockedProductGuards(trx, { request });
  if (guarded) return guarded;
  // June 1 - Sept 30: order no N/P fertilizer. Checked after the cancel
  // checks, so only a still-valid request waits (open, unclaimed, no hand-off
  // bell) for the first run after Sept 30.
  if (heldForBlackout(request, product, now)) return { skipped: 'fertilizer_blackout' };
  const quantity = Number(request.requested_quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return { skipped: 'no_quantity' };
  // A manual-order bell an earlier (gated) sweep rang for this request is
  // retired IN the claim transaction: the claim exists only if the bell is
  // gone, so staff are never told to buy what the dispatcher is ordering. A
  // failed retire aborts the claim — nothing is ordered (Codex r20 P1).
  await retireRequestBell(trx, request.id);
  const { ledger, pricing, order } = await insertClaim(trx, { request, product, vendor, adapterKey, registry, quantity });
  if (!ledger) return { skipped: 'already_claimed' };
  return { request, vendor, adapterKey, product, quantity, ledger, pricing, order, credentials };
}

/**
 * Binding total BEFORE anything is sent, for adapters that do not quote at
 * placement (Sticker Mule): the vendor's own figure for this exact order
 * from history, cap-reserved atomically. Returns { quoteCents } to proceed or
 * { parked } — the park result to return as this request's outcome.
 */
// An adapter whose API confirms no current total before an order (Sticker Mule: 'history').
// resolveBindingTotal parks its request with the last identical order's figure unless the DB
// policy (`procurement.history_total_auto_order`) is enabled and lists `<adapter>:<vendorSku>`.
const noTotalBeforeOrder = (adapter) => adapter?.preSubmitTotal !== 'vendor';
// What proves a delivered vendor order is already in the product's stock count. countedAt: the
// product's last PHYSICAL count (inventory-count-guard's own classification and effective time),
// ISO text or null. receivedOrders: the numbers of this vendor's portal-placed orders (placed_at +
// external_order_number, unrevoked, not awaiting a second receipt via landedAfterReceive) whose
// request was received. A manual receipt on a parked request records no vendor order number, so an
// unlinked candidate named in evidence.outstandingOrder is NEVER treated as received here.
async function deliveryEvidence(conn, { productId, vendorId }) {
  const count = await require('../inventory-count-guard').latestCount(conn, productId);
  const placedNumbers = await conn('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .where({ 'prr.product_id': productId, 'prr.status': 'received', 'vo.vendor_id': vendorId })
    .whereNotNull('vo.placed_at')
    .whereNotNull('vo.external_order_number')
    .whereRaw("NULLIF(vo.evidence->>'revokedAt', '') IS NULL")
    .whereRaw("NULLIF(vo.evidence->>'landedAfterReceive', '') IS NULL")
    .pluck('vo.external_order_number');
  const receivedOrders = (placedNumbers || []).filter((n) => n != null).map(String);
  return { countedAt: count?.countedAt ? new Date(count.countedAt).toISOString() : null, receivedOrders };
}
const requestSince = (request) => (request?.created_at ? new Date(request.created_at).toISOString() : null);

function outstandingMessage(vendorName, vendorSku, { number, why }) {
  const order = `${vendorName} order ${number || '(no number)'}`;
  const check = `Check the ${vendorName} account before any reorder.`;
  const text = {
    coming: `${order} holds item ${vendorSku} and is not complete and delivered yet, so it may already cover this request. ${check} If it covers the need, receive this request when it arrives, then record a stock count so the robot knows that order is counted.`,
    since: `${order} holds item ${vendorSku}, was placed after this request was raised and shows delivered: it may be this request's stock, bought by hand. ${check} If it is, receive this request now, then record a stock count so the robot knows that order is counted.`,
    arrived: `${order} holds item ${vendorSku} and was delivered after the last stock count, or at a time ${vendorName} does not show: it may not be in the stock count yet. ${check} If it covers this request, receive this request now, then record a stock count. If it was already counted and stock is still low, record a stock count, order by hand on ${vendorName}, then mark this request ordered.`,
    conflict: `${order} holds item ${vendorSku}, and ${vendorName}'s order list and the order itself disagree on its state, so it may still be open. ${check} Reorder by hand only if it has arrived and was received.`,
    unreadable: `${order} could not be read in full, so it may hold item ${vendorSku}. ${check} Reorder by hand only if no order of the item is open or arrived unreceived.`,
    unchecked: `${vendorName} has more orders than the newest 50 the robot reads, so an older order of item ${vendorSku} may still be open. ${check} Reorder by hand only if none is.`,
  };
  return text[why] || text.unreadable;
}

async function historyPolicyFor(conn, { adapter, adapterKey, vendorSku, env }) {
  if (adapter.preSubmitTotal !== 'history') return { policy: null, history: false, policyCaps: null };
  const policy = await readHistoryOrderPolicy(conn, { key: policyKey(env) });
  const history = isItemApproved(policy, adapterKey, vendorSku);
  const policyCaps = !policy.invalid && policy.maxPerOrderCents != null && policy.maxMonthlyCents != null
    ? { perOrder: policy.maxPerOrderCents, monthly: policy.maxMonthlyCents }
    : null;
  return { policy, history, policyCaps };
}

function unapprovedHistoryNote(policy, vendorSku) {
  if (policy?.invalid) return ' Saved Sticker Mule auto-reorder settings are invalid, so auto-reorder is off.';
  if (policy?.enabled) return ` Item ${vendorSku} is not approved for automatic reorder on the Inventory page.`;
  return '';
}

const SKU_CONFLICT_REASONS = new Set(['vendor_sku_order_live', 'duplicate_sku_mapping']);

async function historySkuConflictRefusal(trx, { ctx, vendor, vendorSku }) {
  const live = await liveSkuOrderRefusal(trx, { adapterKey: ctx.adapterKey, vendorSku, vendorName: vendor.name, excludeLedgerId: ctx.ledger.id });
  if (live) return live;
  return duplicateSkuMappingRefusal(trx, { product: ctx.product, vendor, vendorSku });
}

async function parkHistoryConflict(conn, { adapter, ctx, vendor, vendorSku, extraEvidence = null }) {
  if (!noTotalBeforeOrder(adapter)) return null;
  const conflict = await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CAPS_LOCK_KEY]);
    return historySkuConflictRefusal(trx, { ctx, vendor, vendorSku });
  });
  if (!conflict) return null;
  const evidence = extraEvidence ? { ...extraEvidence, ...(conflict.evidence || {}) } : conflict.evidence;
  return { parked: await park(conn, { ...ctx, reason: conflict.reason, message: conflict.message, evidence }) };
}

function capRefusalParkArgs(cap, { vendor, bq, holdCents, quoteCents }) {
  if (SKU_CONFLICT_REASONS.has(cap.reason)) {
    return { reason: cap.reason, message: cap.message, amountCents: quoteCents, evidence: cap.evidence };
  }
  const lastOrder = `the last identical order${bq.source ? `, ${bq.source}` : ''}`;
  const refused = holdCents === quoteCents
    ? `${vendor.name} total for ${lastOrder}`
    : `the amount held for a ${vendor.name} order with no price shown first; ${lastOrder}, was ${dollars(quoteCents)}`;
  return { reason: cap.reason, message: `${cap.message} (${refused})`, amountCents: quoteCents };
}

async function resolveBindingTotal(conn, { adapter, ctx, vendor, vendorSku, quantity, env }) {
  let bq;
  let delivery = { countedAt: null, receivedOrders: [] };
  try {
    delivery = await deliveryEvidence(conn, { productId: ctx.request.product_id, vendorId: vendor.id });
    bq = await adapter.bindingQuote({ vendorSku, quantity, since: requestSince(ctx.request), ...delivery });
  } catch (err) {
    const conflict = await parkHistoryConflict(conn, { adapter, ctx, vendor, vendorSku });
    if (conflict) return conflict;
    return {
      parked: await park(conn, {
        ...ctx,
        status: 'failed',
        reason: 'adapter_error',
        message: `binding total lookup failed: ${err.message}`,
        ...(noTotalBeforeOrder(adapter) ? { evidence: { outstandingOrder: { number: null, why: 'unreadable' } } } : {}),
      }),
    };
  }
  if (bq?.outstanding) {
    const outstandingEvidence = { outstandingOrder: { number: bq.outstanding.number ?? null, why: bq.outstanding.why } };
    const conflict = await parkHistoryConflict(conn, { adapter, ctx, vendor, vendorSku, extraEvidence: outstandingEvidence });
    if (conflict) return conflict;
    return {
      parked: await park(conn, {
        ...ctx,
        reason: 'vendor_order_outstanding',
        message: outstandingMessage(vendor.name, vendorSku, bq.outstanding),
        amountCents: positiveCents(bq.cents),
        evidence: outstandingEvidence,
      }),
    };
  }
  if (!bq || !Number.isFinite(bq.cents) || bq.cents <= 0) {
    const conflict = await parkHistoryConflict(conn, { adapter, ctx, vendor, vendorSku });
    if (conflict) return conflict;
    return { parked: await park(conn, { ...ctx, reason: 'no_binding_total', message: `${vendor.name} has no usable prior order of item ${vendorSku} at ${quantity}: there is none among its newest orders, or the latest one is not paid yet, was canceled, or cannot be read. So there is no binding total to cap.` }) };
  }
  const quoteCents = bq.cents;
  const { policy, history, policyCaps } = await historyPolicyFor(conn, { adapter, adapterKey: ctx.adapterKey, vendorSku, env });
  // A history-total order approved in the DB policy HOLDS the full DB per-order cap, never the old
  // quote: until Sticker Mule confirms the paid charge, every fallback counts the order at that hold.
  // Check competing live/in-flight SKU orders and duplicate SKU mappings under CAPS_LOCK_KEY BEFORE
  // any cap refusal so a request blocked by a sibling never gets a "buy by hand" cap-refusal bell.
  const holdCents = history ? Math.max(quoteCents, policyCaps.perOrder) : quoteCents;
  const checkCompeting = noTotalBeforeOrder(adapter)
    ? (trx) => historySkuConflictRefusal(trx, { ctx, vendor, vendorSku })
    : null;
  const cap = await reserveUnderCaps(conn, ctx.ledger.id, holdCents, { env, capsOverride: policyCaps, authorize: checkCompeting });
  if (!cap.ok) return { parked: await park(conn, { ...ctx, ...capRefusalParkArgs(cap, { vendor, bq, holdCents, quoteCents }) }) };
  if (noTotalBeforeOrder(adapter) && !history) {
    return { parked: await park(conn, { ...ctx, reason: 'no_vendor_confirmed_total', message: `${vendor.name}'s API confirms no current total before ordering; the last identical order (${bq.source || 'history'}) was ${dollars(quoteCents)}, which fits the caps. A reorder by hand is item ${vendorSku} × ${quantity}.${unapprovedHistoryNote(policy, vendorSku)}`, amountCents: quoteCents }) };
  }
  return { quoteCents: holdCents, historyCents: history ? quoteCents : null, orderCaps: history ? policyCaps : null, delivery };
}

// What an adapter.place() rejection means. Run-level errors are the caller's
// (claim released, batch aborts); everything else is this request's park.
// A post-submit park with NO positive total anywhere (nothing confirmed, no
// quote, nothing reserved) is counted at the per-order cap: a placed_at row
// with a null amount would count as $0 against the monthly cap while the
// money may have moved (pre-push P0 / P1, Codex r23 P1). Fail closed; the
// receive or revoke corrects the figure.
function unconfirmedAmount(env, orderCaps = null) {
  const amountCents = (orderCaps || caps(env)).perOrder ?? null;
  return { amountCents, counted: amountCents != null ? ` No total was confirmed or reserved, so it is counted against the monthly cap at the per-order cap (${dollars(amountCents)}) until received or revoked.` : '' };
}
// EVERY post-submit figure — the vendor's, a quote, or that fallback —
// reaches the row UNDER the cap lock before the park: the park itself holds
// no lock, and a concurrent dispatcher summing the month in the gap would
// read this placing row at its stale or null amount (Codex r24 P1, hook P0).
// The row's cap-accounting month is kept. claim_lost = the row already left
// placing; the caller settles that as a late placement.
async function reservePostSubmitAmount(conn, ledger, cents, env, orderCaps = null) {
  if (cents == null) return { ok: false, reason: 'caps_unconfigured' };
  const reservation = await ledgerReservation(conn, ledger);
  return reserveUnderCaps(conn, ledger.id, cents, { env, capsOverride: orderCaps, accountingAt: reservation.createdAt, postPlacement: true });
}

// An ambiguous submit (the click happened) parks with the best figure known:
// the total the adapter had at the click, else the binding quote/hold, else
// what beforeSubmit reserved on the ledger — else the per-order cap.
async function parkAmbiguousSubmit(conn, err, { ctx, vendor, quoteCents, historyCents, orderCaps, env }) {
  const known = positiveCents(err.cents) ?? positiveCents(quoteCents) ?? (await ledgerReservation(conn, ctx.ledger)).cents;
  const { amountCents, counted } = known == null ? unconfirmedAmount(env, orderCaps) : { amountCents: known, counted: '' };
  const reserved = await reservePostSubmitAmount(conn, ctx.ledger, amountCents, env, orderCaps);
  const held = heldCheck(historyCents, amountCents);
  if (reserved.reason === 'claim_lost') return recordPlaced(conn, { ctx, placed: { externalOrderNumber: err.externalOrderNumber || null, amountCents, response: err.body || null, evidence: err.evidence || null, ambiguous: true }, finalCents: amountCents, quoteCents, check: held });
  const placed = err.body || err.externalOrderNumber ? { ...(err.body ? { response: err.body } : {}), externalOrderNumber: err.externalOrderNumber || null } : null;
  return park(conn, { ...ctx, reason: 'ambiguous_after_submit', message: `${err.message} — the order MAY exist at ${vendor.name}.${counted}${held ? ` ${held.message}` : ''}`, amountCents, evidence: err.evidence || null, placed });
}

async function parkForPlaceError(conn, err, { ctx, vendor, quoteCents, historyCents = null, orderCaps = null, env }) {
  // The need ended at the last check (authorizeHistoryOrder): the request is cancelled or closed
  // and the claim released in that transaction. Nothing was sent and nothing is parked.
  if (err.refuse === 'need_ended') return { requestId: ctx.request.id, skipped: 'need_ended' };
  // DB spend limits changed while preparing the order (authorizeHistoryOrder): the unsent claim was
  // released, the request stays open, and the next run re-evaluates under the new limits.
  if (err.refuse === 'approval_changed') { logger.warn(`[order-dispatch] request ${ctx.request.id}: ${err.message}`); return { requestId: ctx.request.id, skipped: 'approval_changed' }; }
  // A refusal that names the vendor total it was decided on (SiteOne's cap refusal) parks with THAT
  // amount; an unsent history-total order shows the last identical order's total, not its cap hold.
  if (err.refuse) return park(conn, { ...ctx, reason: err.refuse, message: err.message, amountCents: err.cents ?? historyCents ?? quoteCents, evidence: err.evidence || null });
  if (err.ambiguous) return parkAmbiguousSubmit(conn, err, { ctx, vendor, quoteCents, historyCents, orderCaps, env });
  const failEvidence = err.evidence || (historyCents ? { outstandingOrder: { number: null, why: 'unreadable' } } : null);
  return park(conn, { ...ctx, status: 'failed', reason: 'adapter_error', message: err.message, amountCents: historyCents ?? quoteCents, evidence: failEvidence });
}

/**
 * A vendor call that finished AFTER stale recovery parked its row — and
 * possibly after the operator revoked that park and cancelled the request.
 * The order EXISTS now, so (pre-push P0): the revoke marker is REPLACED by a
 * distinct late-placement state (a revoked marker would let the prior-order
 * guard wave a fresh request through — a second purchase), the request goes
 * back to 'ordered' from open OR cancelled (stock is coming; receive is the
 * way to close it), the earlier park's bell is superseded by one saying so,
 * and the outcome is audited placed_after_stale_park. Status stays
 * needs_review: a human still has to look.
 */
// The order exists now: the request goes to 'ordered' from open — and from
// cancelled, when it was closed while the vendor call was in flight (stock is
// coming; receive or revoke is the way to close it — a cancelled request with
// an unreceived, unrevoked ledger row could be reconciled by neither: both
// receive endpoints and the revoke CLI refuse it while the live-order guard
// blocks a replacement, Codex r23 P1). Any other status is left alone.
function requestToOrdered(trx, requestId) {
  return trx('product_restock_requests').where({ id: requestId }).whereIn('status', ['open', 'cancelled']).update({ status: 'ordered', closed_at: null, updated_at: new Date() });
}

const settlementHelpers = () => ({ parkBell, versioned, retireLedgerBells, bellKey });

function latePlacementBell({ placed, product, vendor, orderFacts, quoteCents, wasRevoked, fresh, check }) {
  const after = wasRevoked ? 'the operator revoked it' : `it was parked and the request marked ${fresh?.status || 'missing'}`;
  const receivedMeanwhile = fresh?.status === 'received';
  const landed = placed.ambiguous ? 'MAY have been placed (the submit outcome is unknown — check the account)' : 'was confirmed';
  const next = receivedMeanwhile
    ? 'The stock counted at that receipt was not this order: receive the request once more when it arrives (the tab allows it for this order), or cancel with the vendor and then use Record vendor cancellation on the Restock tab; new requests for the product are blocked until then.'
    : 'The request is back to ordered — receive the stock when it arrives, or cancel with the vendor and then use Record vendor cancellation on the Restock tab again.';
  return versioned({
    title: `Auto-order ${placed.ambiguous ? 'may have landed' : 'landed'} after ${wasRevoked ? 'revoke' : 'stale recovery'}: ${product.name}`,
    body: `${vendor.name} order ${placed.externalOrderNumber || '(number unknown)'} (${dollars(orderFacts.amount_cents ?? quoteCents)}) ${landed} after ${after}. ${next}${alsoCheck(check)}`,
  });
}

async function attachLatePlacement(trx, conn, { ctx, placed, orderFacts, quoteCents, fresh, check = null }) {
  const { ledger, request, product, vendor, adapterKey } = ctx;
  const parked = await trx('vendor_orders').where({ id: ledger.id }).first('evidence');
  const wasRevoked = !!meta(parked?.evidence).revokedAt;
  const receivedMeanwhile = fresh?.status === 'received';
  const bell = latePlacementBell({ placed, product, vendor, orderFacts, quoteCents, wasRevoked, fresh, check });
  const revokeNote = wasRevoked ? ' and revoke' : '';
  const stateNote = placed.ambiguous ? 'MAY have been placed' : 'confirmed placed';
  await trx('vendor_orders').where({ id: ledger.id }).update({
    ...orderFacts,
    evidence: conn.raw("(COALESCE(evidence, '{}'::jsonb) - 'revokedAt' - 'bellAt') || ?::jsonb", [JSON.stringify({ ...(placed.evidence || {}), bell, latePlacementAt: new Date().toISOString(), latePlacementAfterRevoke: wasRevoked, ...(receivedMeanwhile ? { landedAfterReceive: new Date().toISOString() } : {}) })]),
    error: conn.raw("COALESCE(error, '') || ?", [` | order ${stateNote} after stale recovery${revokeNote}: ${placed.externalOrderNumber || '?'}`]),
  });
  if (!receivedMeanwhile) await requestToOrdered(trx, request.id);
  const auditRevoke = wasRevoked ? ' and revoked' : '';
  await auditVendorOrder({ vendor_order_id: ledger.id, restock_request_id: request.id, vendor_id: vendor.id, adapter: adapterKey, outcome: 'placed_after_stale_park', amount_cents: orderFacts.amount_cents, external_order_number: placed.externalOrderNumber || null, reason: `the row was parked by stale recovery${auditRevoke} while the vendor call ran; the order ${placed.ambiguous ? 'may exist (ambiguous submit)' : 'exists'}`, trx });
  return { bell, settledElsewhere: true };
}

// The claim left 'placing' before its order was recorded here. If stale recovery already recorded
// THIS order from its saved order number (savedOrderPark), keep that record/revoke and apply any
// charge read by this worker via settleHoldLocked; otherwise attach as a late placement.
async function settleTakenClaim(trx, conn, args) {
  const number = args.placed.externalOrderNumber || null;
  const recorded = number && await trx('vendor_orders').where({ id: args.ctx.ledger.id, external_order_number: number }).first('id');
  if (!recorded) return attachLatePlacement(trx, conn, args);
  const cents = positiveCents(args.placed.amountCents);
  const { ledger, request, product, vendor, adapterKey } = args.ctx;
  const settled = cents != null && await settleHoldLocked(
    trx,
    { id: ledger.id, adapter: adapterKey, external_order_number: number, restock_request_id: request.id, vendor_id: vendor.id, product_name: product.name, vendor_name: vendor.name },
    cents,
    settlementHelpers()
  );
  const current = await trx('vendor_orders').where({ id: ledger.id }).first('amount_cents');
  return { bell: settled?.bell || null, settledElsewhere: true, amountCents: current?.amount_cents == null ? null : Number(current.amount_cents) };
}

// The order landed on a request an older pod received by hand while the
// call ran and the row is still 'placing': park it placed_on_received_request
// inside the record transaction (cap + row locks held) with
// evidence.landedAfterReceive, which keeps every live-order guard closed
// until the revoke CLI records a revoke or the request is received once
// more — the late order's own receipt (Codex r27 P1). The request is not
// touched: its stock was counted. Returns the bell for delivery.
async function parkOnReceivedLocked(trx, { ctx, placed, finalCents, check = null }) {
  const { ledger, request, product, vendor, adapterKey } = ctx;
  const reason = 'placed_on_received_request';
  const message = `${vendor.name} order ${placed.externalOrderNumber || '?'} (${dollars(finalCents)}) landed after the restock request was received by hand — the stock counted was not this order. Receive the request once more when it arrives (the tab allows it for this order), or cancel with the vendor and then use Record vendor cancellation on the Restock tab; new requests for the product are blocked until then.${alsoCheck(check)}`;
  const bell = parkBell({ reason, status: 'needs_review', product, vendor, request, amountCents: finalCents, message, placed });
  const patch = parkPatch({ status: 'needs_review', reason, message, evidence: { ...(placed.evidence || {}), landedAfterReceive: new Date().toISOString() }, bell, amountCents: finalCents, postSubmit: true, placed });
  await trx('vendor_orders').where({ id: ledger.id, status: 'placing' }).update(patch);
  await auditVendorOrder({ vendor_order_id: ledger.id, restock_request_id: request.id, vendor_id: vendor.id, adapter: adapterKey, outcome: 'needs_review', amount_cents: finalCents, external_order_number: placed.externalOrderNumber || null, reason: `${reason}: ${message}`.slice(0, 400), trx });
  return { bell, parkedOnReceived: true };
}

function placedRowState({ check, fresh, midFlightBell, ctx, placed, finalCents }) {
  const { product, vendor, request } = ctx;
  const stillOpen = fresh?.status === 'open';
  const midFlight = stillOpen ? null : midFlightBell(fresh?.status);
  const checkBell = check ? parkBell({ reason: check.reason, status: 'needs_review', product, vendor, request, amountCents: finalCents, message: check.message, placed }) : null;
  const bell = midFlight && check ? { ...midFlight, body: `${midFlight.body}${alsoCheck(check)}` } : midFlight || checkBell;
  const changed = stillOpen ? null : `request_state_changed: request was ${fresh?.status || 'missing'} when the order landed`;
  return { bell, status: check ? 'needs_review' : 'placed', error: check ? `${check.reason}: ${check.message}`.slice(0, 400) : changed };
}

/**
 * Green path: ledger placed + request ordered + audit in ONE transaction, no
 * bell — unless the office closed the request mid-flight (back to ordered,
 * one reconcile bell), a history-total/over-cap check flagged it, or stale
 * recovery already parked the row (settleTakenClaim / attachLatePlacement).
 */
async function recordPlaced(conn, { ctx, placed, finalCents, quoteCents, check = null }) {
  const { ledger, request, product, vendor, adapterKey, notify } = ctx;
  const orderFacts = {
    external_order_number: placed.externalOrderNumber || null,
    amount_cents: finalCents,
    response_payload: placed.response ? JSON.stringify(placed.response) : null,
    placed_at: new Date(),
    updated_at: new Date(),
  };
  const closedMidFlightBell = (freshStatus) => versioned({ title: `Auto-order placed on a ${freshStatus || 'missing'} request: ${product.name}`, body: `${vendor.name} order ${placed.externalOrderNumber || ''} (${dollars(finalCents)}) landed after the restock request was marked ${freshStatus || 'missing'}. ${freshStatus === 'cancelled' ? 'The request is back to ordered — receive the stock when it arrives, or cancel with the vendor and then use Record vendor cancellation on the Restock tab.' : 'Reconcile by hand.'}` });
  const outcome = await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CAPS_LOCK_KEY]);
    const row = await trx('vendor_orders').where({ id: ledger.id }).forUpdate().first('id', 'status');
    const fresh = await trx('product_restock_requests').where({ id: request.id }).forUpdate().first('status');
    if (fresh?.status === 'received') {
      if (row?.status !== 'placing') return settleTakenClaim(trx, conn, { ctx, placed, orderFacts, quoteCents, fresh, check });
      return parkOnReceivedLocked(trx, { ctx, placed, finalCents, check });
    }
    const { bell, status, error } = placedRowState({ check, fresh, midFlightBell: closedMidFlightBell, ctx, placed, finalCents });
    const n = await trx('vendor_orders').where({ id: ledger.id, status: 'placing' }).update({
      ...orderFacts,
      status,
      evidence: JSON.stringify({ ...(placed.evidence || {}), ...(bell ? { bell } : {}) }),
      error,
    });
    if (!n) return settleTakenClaim(trx, conn, { ctx, placed, orderFacts, quoteCents, fresh, check });
    await requestToOrdered(trx, request.id);
    await auditVendorOrder({ vendor_order_id: ledger.id, restock_request_id: request.id, vendor_id: vendor.id, adapter: adapterKey, outcome: status, amount_cents: finalCents, external_order_number: placed.externalOrderNumber || null, reason: check ? error : null, trx });
    return { bell, checked: check?.reason || null };
  });
  const bellDelivered = outcome.bell ? await deliverBell(conn, { notify, ledgerId: ledger.id, requestId: request.id, productName: product.name, vendorName: vendor.name, ...outcome.bell }) : true;
  const recordedCents = outcome.amountCents !== undefined ? outcome.amountCents : finalCents;
  logger.info(`[order-dispatch] ${placed.ambiguous ? 'ambiguous submit attached for' : 'placed'} ${vendor.name} order ${placed.externalOrderNumber || '?'} for ${product.name} (${dollars(recordedCents)})`);
  return {
    requestId: request.id,
    ledgerId: ledger.id,
    status: outcome.settledElsewhere || outcome.parkedOnReceived || outcome.checked ? 'needs_review' : 'placed',
    ...(outcome.parkedOnReceived ? { reason: 'placed_on_received_request' } : outcome.settledElsewhere ? { reason: 'placed_after_stale_park' } : outcome.checked ? { reason: outcome.checked } : {}),
    externalOrderNumber: placed.externalOrderNumber || null,
    amountCents: recordedCents,
    ...(bellDelivered ? {} : { bellPending: true }),
  };
}

/**
 * An unexpected error after the claim. After the vendor call the order
 * exists (or may): a failed ledger / request / audit write is a
 * reconciliation, NEVER a "failed — order manually" (that is the
 * double-purchase path). Before it, park as a definite failure rather than
 * leave a silent 'placing' row. If even the park fails, the outcome is
 * 'unrecorded' — the run turns red on it (Codex r2 P1) and stale recovery
 * parks the row next tick.
 */
async function settleAfterError(conn, err, { ctx, vendor, submitted, placed, quoteCents, historyCents = null, orderCaps = null, env }) {
  const { ledger, request, product } = ctx;
  logger.error(`[order-dispatch] ${product.name}: ${err.message}`);
  try {
    if (submitted) {
      const known = await settledFinalCents(conn, { ledger, placed, quoteCents });
      const { amountCents, counted } = known == null ? unconfirmedAmount(env, orderCaps) : { amountCents: known, counted: '' };
      const check = placed ? historyTotalCheck({ vendor, placed, finalCents: amountCents, historyCents }) : heldCheck(historyCents, amountCents);
      const reserved = await reservePostSubmitAmount(conn, ledger, amountCents, env, orderCaps);
      if (reserved.reason === 'claim_lost') return await recordPlaced(conn, { ctx, placed: placed || { externalOrderNumber: null, amountCents, evidence: null }, finalCents: amountCents, quoteCents, check });
      const parked = await park(conn, { ...ctx, markRequestOrdered: true, reason: 'persist_after_placement', message: `${vendor.name} order ${placed?.externalOrderNumber || '(number unknown)'}${known != null ? ` (${dollars(known)})` : ''} was placed but recording it failed: ${err.message}.${counted}${alsoCheck(check)}`, amountCents, evidence: placed?.evidence || null, placed });
      if (parked.skipped === 'already_settled') return { requestId: request.id, ledgerId: ledger.id, status: 'unrecorded', reason: 'persist_after_placement', externalOrderNumber: placed?.externalOrderNumber || null, error: `${err.message}; the row had already left placing and the late placement was not attached` };
      return parked;
    }
    return await park(conn, { ...ctx, status: 'failed', reason: 'dispatch_error', message: err.message });
  } catch (parkErr) {
    logger.error(`[order-dispatch] could not park ledger ${ledger.id}: ${parkErr.message}`);
    return { requestId: request.id, ledgerId: ledger.id, status: 'unrecorded', reason: submitted ? 'persist_after_placement' : 'dispatch_error', externalOrderNumber: placed?.externalOrderNumber || null, error: `${err.message}; park failed: ${parkErr.message}` };
  }
}

/**
 * Dispatch ONE open auto_reorder request. Returns { requestId, status,
 * reason } and never throws for a per-request outcome; throws only a
 * run-level error (err.runLevel) after releasing the claim.
 */
// Every adapter needs the eligible price row: it is the vendor/SKU
// authorization the sweep used, and the pack size the quantity needs. A
// catalog siteone_sku or the request's cached SKU is not eligibility. Returns
// the park result, or null when the order is priced and sized.
function autoInventoryPackMismatch(request, order) {
  const m = meta(request.metadata);
  const expected = Number(m.containers);
  if (!Number.isInteger(expected) || order.quantity !== expected) {
    return { reason: 'container_pack_mismatch', detail: `requested ${expected} container(s) but pack size computed ${order.quantity}` };
  }
  const expectedOz = m.packSizeUnits && m.packUnit ? convertToOz(Number(m.packSizeUnits), normalizeInventoryUnit(m.packUnit)) : null;
  const parsedPack = parsePackSize(String(order.packSize || '').replace(/_/g, ' '));
  const actualOz = parsedPack ? convertToOz(parsedPack.amount, parsedPack.unit) : null;
  if (!expectedOz || !actualOz || Math.abs(actualOz - expectedOz) > 0.01) {
    return { reason: 'pack_volume_mismatch', detail: `approved ${m.packSizeUnits || '?'} ${m.packUnit || ''} per container but vendor SKU pack is ${order.packSize || 'unknown'}` };
  }
  return null;
}

function parkIfUnpriced(conn, { ctx, pricing, order, vendor, product }) {
  if (!pricing?.vendor_sku) return park(conn, { ...ctx, reason: 'no_price', message: `${vendor.name} has no eligible price row (vendor SKU) for ${product.name}; the dispatcher never orders blind.` });
  if (order.error) return park(conn, { ...ctx, reason: order.error, message: `${order.message}; fix the ${vendor.name} price row's pack size.` });
  if (ctx.request?.source === SOURCE_AUTO_INVENTORY) {
    const mismatch = autoInventoryPackMismatch(ctx.request, order);
    if (mismatch) return park(conn, { ...ctx, reason: mismatch.reason, message: `${product.name} ${mismatch.detail}; nothing was sent.` });
  }
  return null;
}

// Detector: the vendor's read-back total should equal the reserved one. If it
// came out higher and breaks a cap, the order exists but parks for the owner
// (cancel with the vendor / revoke); the request is ordered. Returns the park
// result, or null when the final total fits.
// The baseline is whatever the caps already admitted: the pre-submit binding
// quote, or — for a quotesAtPlace adapter — the amount beforeSubmit reserved
// on the ledger row. A checkout-quoting vendor whose confirmation comes back
// higher than the reserved checkout figure is re-checked exactly like a
// quoted one (pre-push P0): no adapter kind skips the detector.
async function parkIfOverCapAfterPlacement(conn, { ctx, vendor, ledger, placed, finalCents, quoteCents, orderCaps = null, env, check = null }) {
  if (finalCents == null) return null;
  const reservation = await ledgerReservation(conn, ledger);
  const admitted = positiveCents(quoteCents) ?? reservation.cents;
  if (finalCents <= (admitted ?? 0)) return null;
  const finalCap = await reserveUnderCaps(conn, ledger.id, finalCents, { env, capsOverride: orderCaps, accountingAt: reservation.createdAt, postPlacement: true });
  if (finalCap.ok) return null;
  if (finalCap.reason === 'claim_lost') return recordPlaced(conn, { ctx, placed, finalCents, quoteCents, check });
  const message = `${vendor.name} charged ${dollars(finalCents)} for order ${placed.externalOrderNumber || '?'}: ${finalCap.message}.${check ? ` ${check.message}` : ''}`;
  return recordPlaced(conn, { ctx, placed, finalCents, quoteCents, check: { reason: 'over_cap_after_placement', message } });
}

// Persists the confirmed external order number + cap hold BEFORE asking Sticker Mule for the paid
// charge so a crash during readCharge leaves a recoverable order number on the row.
async function historyOrderWithCharge(conn, { adapter, ledger, placed, historyCents, holdCents }) {
  if (!historyCents) return placed;
  const evidence = { ...(placed.evidence || {}), historyCents, holdCents, totalSource: 'none' };
  const number = placed.externalOrderNumber || null;
  let saved = false;
  try {
    if (number) {
      saved = (await conn('vendor_orders').where({ id: ledger.id, status: 'placing' }).update({
        external_order_number: number,
        evidence: conn.raw("COALESCE(evidence, '{}'::jsonb) || ?::jsonb", [JSON.stringify(evidence)]),
        updated_at: new Date(),
      })) > 0;
    }
  } catch (err) { logger.warn(`[order-dispatch] order ${number} was not saved on ledger ${ledger.id} before its charge read: ${err.message}`); }
  if (number && !saved) logger.warn(`[order-dispatch] order ${number} is not on ledger ${ledger.id}: its charge is left to a later run`);
  let cents = null;
  try { cents = positiveCents(saved && typeof adapter.readCharge === 'function' ? await adapter.readCharge(number) : null); }
  catch (err) { logger.warn(`[order-dispatch] charge read failed for ledger ${ledger.id} (order ${number}): ${err.message}`); }
  return withHistoryTotal({ ...placed, amountCents: cents, evidence: { ...evidence, totalSource: cents != null ? 'vendor' : 'none' } }, historyCents, holdCents);
}

async function endedNeed(trx, { ledger, fresh, product, vendor }) {
  const why = fresh?.status !== 'open' || !product ? null : claimIneligibility({ product, request: fresh, vendor });
  if (fresh?.status === 'open' && product && !why) return null;
  await trx('vendor_orders').where({ id: ledger.id, status: 'placing' }).delete();
  if (why) await cancelAtClaim(trx, { request: fresh, product, m: meta(fresh.metadata), ineligible: why });
  return { ok: false, reason: 'need_ended', message: why ? `the restock need ended (${why}): the request was cancelled and nothing was sent` : `the restock request is ${fresh?.status || 'gone'}: nothing was sent` };
}

// Cross-product SKU exclusion inside CAPS_LOCK_KEY: if another product mapped to the same
// (adapter, vendorSku) already holds a post-authorized placing claim or unreconciled order,
// refuse unsent so two catalog rows sharing one Sticker Mule SKU can never double-order it.
async function liveSkuOrderRefusal(trx, { adapterKey, vendorSku, vendorName, excludeLedgerId = null }) {
  const q = trx('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .leftJoin('products_catalog as pc', 'pc.id', 'prr.product_id')
    .where('vo.adapter', adapterKey)
    .whereRaw("vo.request_payload->>'vendorSku' = ?", [String(vendorSku)])
    .whereRaw("NULLIF(vo.evidence->>'revokedAt', '') IS NULL")
    .whereRaw(RECEIVED_SETTLES_SQL)
    .whereRaw(`(${maybePlacedSql('vo')} OR (vo.status = 'placing' AND NULLIF(vo.evidence->>'postAuthorizedAt', '') IS NOT NULL))`);
  if (excludeLedgerId) q.whereNot('vo.id', excludeLedgerId);
  const skuLive = await q.first('vo.id', 'vo.restock_request_id', 'vo.status', 'vo.external_order_number', 'pc.name as product_name');
  if (!skuLive) return null;
  const num = skuLive.external_order_number ? String(skuLive.external_order_number) : null;
  const other = skuLive.product_name ? `${skuLive.product_name} (request ${skuLive.restock_request_id})` : `request ${skuLive.restock_request_id}`;
  return {
    ok: false,
    reason: 'vendor_sku_order_live',
    message: `${vendorName} already has a live automatic order${num ? ` (${num})` : ''} for item ${vendorSku} on ${other}; nothing was sent.`,
    evidence: {
      outstandingOrder: { number: num, why: 'coming' },
      competingOrder: { ledgerId: skuLive.id, requestId: skuLive.restock_request_id, status: skuLive.status, productName: skuLive.product_name || null, externalOrderNumber: num },
    },
  };
}

async function livePolicyAuthRefusal(trx, { ledger, adapterKey, vendorSku, historyCents, expectedCaps, env, withdrawn }) {
  const livePolicy = await readHistoryOrderPolicy(trx, { forShare: true, key: policyKey(env) });
  if (!isItemApproved(livePolicy, adapterKey, vendorSku)) {
    return withdrawn(livePolicy.invalid ? 'saved auto-reorder settings are invalid' : 'the Sticker Mule switch or approved item list changed on the Inventory page');
  }
  if (livePolicy.maxPerOrderCents === expectedCaps.perOrder && livePolicy.maxMonthlyCents === expectedCaps.monthly) return null;
  if (historyCents > livePolicy.maxPerOrderCents) {
    return withdrawn(`the per-order limit was lowered to ${dollars(livePolicy.maxPerOrderCents)}, below the last identical order (${dollars(historyCents)})`);
  }
  await trx('vendor_orders').where({ id: ledger.id, status: 'placing' }).delete();
  return { ok: false, reason: 'approval_changed', message: 'Sticker Mule spend limits changed on the Inventory page while preparing the order; the claim was released and nothing was sent' };
}

async function duplicateSkuMappingRefusal(trx, { product, vendor, vendorSku }) {
  const conflicts = await findDuplicateSkuProducts(trx, { vendorId: vendor.id, vendorSku, excludeProductId: product.id });
  if (conflicts.length === 0) return null;
  const names = conflicts.map((c) => c.name || c.productId).join(', ');
  return {
    ok: false,
    reason: 'duplicate_sku_mapping',
    message: `Multiple active auto-reorder products share ${vendor.name} SKU ${vendorSku} (${names}); nothing was sent.`,
    evidence: { duplicateSkuProducts: conflicts },
  };
}

// Re-checks live DB policy (FOR SHARE inside CAPS_LOCK_KEY), vendor/catalog state, winning SKU,
// cross-product SKU exclusivity, and SKU mapping uniqueness right before POST. Lock order:
// CAPS_LOCK_KEY (already held) -> pricing -> ledger -> request -> vendor (FOR SHARE) ->
// product -> system_settings (FOR SHARE).
async function authorizeHistoryOrder(trx, { request, vendor, ledger, adapterKey, vendorSku, historyCents, expectedCaps, env }) {
  const withdrawn = (why) => ({ ok: false, reason: 'approval_withdrawn', message: `the automatic order of item ${vendorSku} is no longer authorized (${why}); nothing was sent` });
  if (!gateEnvValue(GATE) || !gateEnvValue(VENDOR_GATE[adapterKey])) return withdrawn('an auto-order gate was turned off');
  const { lockProductPricing, vendorPricingFor } = require('./auto-reorder');
  await lockProductPricing(trx, request.product_id);
  const row = await trx('vendor_orders').where({ id: ledger.id }).forUpdate().first('id', 'status');
  if (row?.status !== 'placing') return null;
  const fresh = await trx('product_restock_requests').where({ id: request.id }).forUpdate().first();
  const liveVendor = await trx('vendors').where({ id: vendor.id }).forShare().first('active');
  const product = await trx('products_catalog').where({ id: request.product_id }).forUpdate().first('id', 'name', 'active', 'auto_reorder_enabled', 'inventory_on_hand', 'low_stock_threshold', 'auto_reorder_vendor_id', 'reorder_quantity', 'inventory_unit');
  const ended = await endedNeed(trx, { ledger, fresh, product, vendor });
  if (ended) return ended;
  const policyRefusal = await livePolicyAuthRefusal(trx, { ledger, adapterKey, vendorSku, historyCents, expectedCaps, env, withdrawn });
  if (policyRefusal) return policyRefusal;
  if (liveVendor?.active !== true) return withdrawn(`${vendor.name} is no longer an active vendor`);
  const pricing = await vendorPricingFor(trx, product.id, vendor.id);
  if (String(pricing?.vendor_sku ?? '') !== String(vendorSku)) {
    await trx('product_restock_requests').where({ id: fresh.id }).update({ metadata: JSON.stringify({ ...meta(fresh.metadata), vendorSku: pricing?.vendor_sku ?? null, vendorProductUrl: pricing?.vendor_product_url ?? null }), updated_at: new Date() });
    return withdrawn(`the eligible ${vendor.name} price row no longer names item ${vendorSku}`);
  }
  const live = await liveSkuOrderRefusal(trx, { adapterKey, vendorSku, vendorName: vendor.name, excludeLedgerId: ledger.id });
  if (live) return live;
  return duplicateSkuMappingRefusal(trx, { product, vendor, vendorSku });
}

function placeArgsFor({ adapter, base, beforeSubmit, holdCheck, request, delivery }) {
  if (adapter.quotesAtPlace) return { ...base, beforeSubmit };
  return holdCheck ? { ...base, beforeSubmit: holdCheck, since: requestSince(request), ...(delivery || {}) } : base;
}

// The amount a PLACED order is recorded and cap-counted at: the vendor's
// confirmed total, else the pre-submit quote, else the amount beforeSubmit
// reserved on the ledger row — never null or non-positive, which would
// overwrite the reservation and drop the order from the monthly cap
// (pre-push P0). null = nothing positive anywhere: the caller parks.
const positiveCents = (v) => (Number.isInteger(v) && v > 0 ? v : null);
// What the ledger row holds from the reservation: the amount beforeSubmit
// reserved (null = nothing reserved) and the cap-accounting month stamp.
async function ledgerReservation(conn, ledger) {
  const row = await conn('vendor_orders').where({ id: ledger.id }).first('amount_cents', 'created_at');
  return { cents: positiveCents(row?.amount_cents == null ? null : Number(row.amount_cents)), createdAt: row?.created_at ? new Date(row.created_at) : null };
}
async function settledFinalCents(conn, { ledger, placed, quoteCents }) {
  return positiveCents(placed?.amountCents) ?? positiveCents(quoteCents) ?? (await ledgerReservation(conn, ledger)).cents;
}

// Stages after a committed claim: price → binding total → vendor call →
// post-submit detector → record. Every exit is a park, a record, or a
// run-level throw after releasing the claim.
// The eligible price row's price per package in millionths of a dollar (its column has 4 decimals, so this is exact):
// the adapter compares totals against it without rounding the price to cents first. A price above 0 is never 0 here,
// so it can never switch the check off; null = none on file (the adapter then skips its check).
const priceMicros = (price) => { const n = Number(price); return Number.isFinite(n) && n > 0 ? Math.max(1, Math.round(n * 1e6)) : null; };
const priceArgs = (adapter, pricing) => (adapter.checksPrice ? { priceOnFileMicros: priceMicros(pricing.price_amount ?? pricing.price) } : {});
// The lines of one cart order share the PO it was placed with.
const poNumberFor = (ledger) => meta(ledger.request_payload).poNumber || `WAVES-${String(ledger.id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase()}`;

async function parkMissingFinalTotal(conn, { ctx, vendor, ledger, placed, quoteCents, orderCaps, env }) {
  const { amountCents, counted } = unconfirmedAmount(env, orderCaps);
  const reserved = await reservePostSubmitAmount(conn, ledger, amountCents, env, orderCaps);
  if (reserved.reason === 'claim_lost') return recordPlaced(conn, { ctx, placed, finalCents: amountCents, quoteCents });
  return park(conn, { ...ctx, markRequestOrdered: true, reason: 'no_final_total', message: `${vendor.name} order ${placed.externalOrderNumber || '?'} was placed but no positive total was confirmed or reserved — verify the charge with the vendor and record it.${counted}`, amountCents, evidence: placed.evidence || null, placed });
}

function defaultOrderCaps(request) {
  return request.source === SOURCE_AUTO_INVENTORY ? require('./auto-inventory-shadow').AUTO_INVENTORY_CAPS : null;
}

async function dispatchClaimed(conn, claim, { registry, notify, now, env }) {
  const { request, vendor, adapterKey, product, ledger, pricing, order, credentials } = claim;
  const adapter = registry[adapterKey];
  // Each pre-submit park of a history-total adapter's request sends staff to the vendor
  // account first (parkBellText) because manual orders may already exist there.
  const ctx = { ledger, request, product, vendor, adapterKey, notify, checkAccountFirst: noTotalBeforeOrder(adapter) };
  const releaseClaim = () => conn('vendor_orders').where({ id: ledger.id, status: 'placing' }).delete();
  let submitted = false; // true once the vendor call left the process
  let placed = null;
  let quoteCents = null;
  let historyCents = null; // last identical order's total (history adapters); quoteCents is then the cap hold
  let orderCaps = defaultOrderCaps(request);
  let delivery = null;
  try {
    const unpriced = await parkIfUnpriced(conn, { ctx, pricing, order, vendor, product });
    if (unpriced) return unpriced;
    const vendorSku = pricing.vendor_sku;
    const quantity = order.quantity;
    if (!adapter.quotesAtPlace) {
      const binding = await resolveBindingTotal(conn, { adapter, ctx, vendor, vendorSku, quantity, now, env });
      if (binding.parked) return binding.parked;
      quoteCents = binding.quoteCents;
      historyCents = binding.historyCents || null;
      orderCaps = binding.orderCaps || null;
      delivery = binding.delivery || null;
    }
    const base = { vendorSku, quantity, quoteCents, credentials, ...(adapter.acceptsPoNumber ? { poNumber: poNumberFor(ledger) } : {}), ...priceArgs(adapter, pricing) };
    let accountingAt = null;
    const beforeSubmit = async (cents) => {
      const verdict = await reserveUnderCaps(conn, ledger.id, cents, { env, accountingAt, capsOverride: orderCaps });
      if (verdict.ok === true && !accountingAt) accountingAt = (await ledgerReservation(conn, ledger)).createdAt;
      return verdict;
    };
    const holdCheck = async () => reserveUnderCaps(conn, ledger.id, quoteCents, {
      env,
      capsOverride: orderCaps,
      markPostAuthorized: true,
      accountingAt: (await ledgerReservation(conn, ledger)).createdAt,
      authorize: (trx) => authorizeHistoryOrder(trx, { request, vendor, ledger, adapterKey, vendorSku, historyCents, expectedCaps: orderCaps, env }),
    });
    const placeArgs = placeArgsFor({ adapter, base, beforeSubmit, holdCheck: historyCents ? holdCheck : null, request, delivery });
    const stopHeartbeat = startClaimHeartbeat(conn, ledger.id);
    try {
      placed = await adapter.place(placeArgs);
    } catch (err) {
      if (err.runLevel) { await releaseClaim(); throw err; }
      if (err.ambiguous) submitted = true;
      if (err.adapterDown) err.adapterDown = adapterKey;
      let parked;
      try { parked = await parkForPlaceError(conn, err, { ctx, vendor, quoteCents, historyCents, orderCaps, env }); }
      catch (parkErr) { parkErr.adapterDown = err.adapterDown; throw parkErr; }
      return withAdapterDown(parked, err);
    } finally { stopHeartbeat(); }
    if (placed.dryRun) return await park(conn, { ...ctx, reason: 'dry_run', message: 'dry run', amountCents: placed.amountCents, evidence: placed.evidence || null });
    submitted = true; // from here every failure is post-placement: needs_review, never "order manually"
    placed = await historyOrderWithCharge(conn, { adapter, ledger, placed, historyCents, holdCents: quoteCents });
    const finalCents = await settledFinalCents(conn, { ledger, placed, quoteCents });
    if (finalCents == null) return await parkMissingFinalTotal(conn, { ctx, vendor, ledger, placed, quoteCents, orderCaps, env });
    const check = historyTotalCheck({ vendor, placed, finalCents, historyCents });
    const overCap = await parkIfOverCapAfterPlacement(conn, { ctx, vendor, ledger, placed, finalCents, quoteCents, orderCaps, env, check });
    if (overCap) return overCap;
    return await recordPlaced(conn, { ctx, placed, finalCents, quoteCents, check });
  } catch (err) {
    if (err.runLevel) { err.adapterKey = adapterKey; throw err; }
    return withAdapterDown(await settleAfterError(conn, err, { ctx, vendor, submitted, placed, quoteCents, historyCents, orderCaps, env }), err);
  }
}
// The per-request result carries the adapter-down marker (the adapter key)
// when the error that settled it did — the batch loop reads it once.
const withAdapterDown = (result, err) => (err.adapterDown ? { ...result, adapterDown: err.adapterDown } : result);

// A request the sweep left to the dispatcher (its vendor auto-ordered at
// sweep time) that the claim now finds undispatchable — vendor deactivated
// or its gate flipped in between — would otherwise have neither bell: hand
// it to the office with the sweep's own request-id-deduped bell (Codex r12
// P2). Idempotent: a bell the sweep already rang is a no-op. Returns the
// run's bell state: { belled } (delivered), { bellLost } (not persisted —
// the run goes red, re-rung next run), or { requestClosed } — the request
// was received or cancelled since it was scanned / claimed, so no bell:
// staff must never be told to buy a closed need (Codex r26 P2).
const HANDOFF_SOURCES = ['auto_reorder'];
const handsOff = (request) => request?.status === 'open' && HANDOFF_SOURCES.includes(request.source);
const HANDOFF_SKIPS = new Set(['no_adapter', 'vendor_gated', 'adapter_unconfigured']);
async function bellUndispatchable(conn, requestId, notify, now = new Date()) {
  const request = await conn('product_restock_requests').where({ id: requestId }).first();
  if (!handsOff(request)) return { requestClosed: true };
  // An automatic order already out for the product (this request's own
  // ambiguous / stale park, or a late order on a received sibling): the
  // ledger bell says do-not-reorder; a gate closed since must not hand the
  // office an "order manually" bell beside it (hook r27 P0/P1).
  if (await findLiveAutoOrder(conn, request.product_id) || await hasLiveSkuOrderForRequest(conn, requestId, request)) return { autoOrderLive: true };
  const { FERTILIZER_COLUMNS } = require('./fertilizer-blackout');
  const product = await conn('products_catalog').where({ id: request.product_id }).first('id', 'name', 'inventory_unit', 'inventory_on_hand', ...FERTILIZER_COLUMNS);
  if (!product) return { bellLost: true };
  // June 1 - Sept 30: no "order manually" hand-off for N/P fertilizer (owner 2026-11-24).
  if (heldForBlackout(request, product, now)) return { held: 'fertilizer_blackout' };
  // notifyAdmin resolves null when it could not persist the row: a null
  // hand-off is NOT a delivered bell (Codex r17 P2).
  const rung = await require('./auto-reorder').ringRestockBell({ notify, product, request });
  if (!rung) return { bellLost: true };
  // The request-id dedupe returns the EXISTING row unchanged when the text
  // is the same — and the dispatcher's claim marked that row read on the
  // hand-off. A handback must be visible again: reopen it (Codex r20 P2).
  await conn('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`auto-reorder:${requestId}`]).whereNotNull('read_at').update({ read_at: null, done_at: null, done_by: null, resolution: null }); // notifications has no updated_at (hook r27 P1)
  // Closed while the bell was being written (received / cancelled): retire
  // what was just rung — staff must not be told to buy it (Codex r27 P2).
  const after = await conn('product_restock_requests').where({ id: requestId }).first('status', 'source');
  if (!handsOff(after)) {
    await retireRequestBell(conn, requestId);
    return { requestClosed: true };
  }
  // Another pod claimed it meanwhile (rolling gate change): its claim
  // retired a bell that did not exist yet — retire this one (Codex r29 P1).
  if (await findLiveAutoOrder(conn, request.product_id) || await hasLiveSkuOrderForRequest(conn, requestId, request)) {
    await retireRequestBell(conn, requestId);
    return { autoOrderLive: true };
  }
  return { belled: true };
}

// The Mac runner's watchdog (server side). The Mac job runs every morning after the sweep and touches
// each SiteOne request it sees: a claim, a dry-run park, a placed order. A request with no such touch
// for SITEONE_MAC_STALE_HOURS (default 30: the Mac's daily run lands ~24 h apart, so a healthy dry-run
// park is ~23.7 h old at the next 6:10 server run; 30 h means one whole Mac morning was missed) means
// the Mac, its Chrome or its login is down. The Mac job's own failures ring at once from its wrapper;
// this catches a Mac that never ran at all. The check runs under the claim's own lock order (pricing
// advisory lock, ledger row, request row, vendor, product) so it cannot race a Mac claim, and it
// re-applies the claim's eligibility check: a need that is gone is cancelled, never belled. A live
// request is then marked macHandedOffAt — the Mac never claims it after that — and the office gets
// the sweep's own "order manually" bell (request-id deduped, so a lost bell is re-rung next run).
const DEFAULT_MAC_STALE_HOURS = 30;
function macStaleMs(env = process.env) {
  const h = Number(env.SITEONE_MAC_STALE_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : DEFAULT_MAC_STALE_HOURS) * 3600 * 1000;
}
const isDryRunPark = (ledger) => !!ledger && ledger.status === 'needs_review' && String(ledger.error || '').startsWith('dry_run:');

// Everything the claim would refuse on, checked under the claim's locks, in its order: a gone need is
// cancelled (its bells retired); a sibling request (a manual or forecast order of the same product),
// an unreconciled order, a fertilizer blackout or an order already out are holds — no bell,
// no stamp (bellUndispatchable would ring nothing for them, and a stamp would keep the Mac off the
// request after the hold ends). Runs on every pass, a request already handed off included.
async function macHandOffBlocker(trx, { request, m, now }) {
  const vendor = m.vendorId ? await trx('vendors').where({ id: m.vendorId }).forUpdate().first('id', 'name', 'code', 'active', 'updated_at') : null;
  const { FERTILIZER_COLUMNS } = require('./fertilizer-blackout');
  const product = await trx('products_catalog').where({ id: request.product_id }).forUpdate().first('id', 'name', 'active', 'auto_reorder_enabled', 'inventory_on_hand', 'low_stock_threshold', 'auto_reorder_vendor_id', 'reorder_quantity', 'inventory_unit', ...FERTILIZER_COLUMNS);
  if (!product || !vendor) return { hold: {} };
  const ineligible = claimIneligibility({ product, request, vendor });
  if (ineligible) return { hold: await cancelAtClaim(trx, { request, product, m, ineligible }) };
  const guarded = await lockedProductGuards(trx, { request });
  if (guarded) return { hold: guarded };
  if (heldForBlackout(request, product, now)) return { hold: { held: 'fertilizer_blackout' } };
  if (await findLiveAutoOrder(trx, request.product_id)) return { hold: { autoOrderLive: true } };
  return null;
}

async function macWatchdogLocked(trx, requestId, now, env, { forceHandOff }) {
  const peek = await trx('product_restock_requests').where({ id: requestId }).first('product_id');
  if (!peek) return {};
  await require('./auto-reorder').lockProductPricing(trx, peek.product_id);
  const ledger = await trx('vendor_orders').where({ restock_request_id: requestId }).forUpdate().first('id', 'status', 'error', 'updated_at');
  const request = await trx('product_restock_requests').where({ id: requestId }).forUpdate().first();
  if (!handsOff(request)) return {};
  const m = meta(request.metadata);
  let lastTouch = null;
  if (!m.macHandedOffAt) {
    // Any ledger row but a dry-run park = an order is out or parked with its own bell: never the office's.
    if (ledger && !isDryRunPark(ledger)) return {};
    lastTouch = Math.max(...[request.created_at, ledger?.updated_at].filter(Boolean).map((at) => new Date(at).getTime()));
    if (!forceHandOff && now.getTime() - lastTouch < macStaleMs(env)) return {};
  }
  const blocker = await macHandOffBlocker(trx, { request, m, now });
  if (blocker) {
    // A request already handed to the office whose hand-off is now blocked (another order for the
    // product opened, a hold, a gone need): its standing "order manually" bell is withdrawn under the
    // same locks, so nobody orders a second time from it. The stamp stays; a later eligible pass
    // re-rings it through bellUndispatchable.
    if (m.macHandedOffAt) await retireRequestBell(trx, requestId);
    return { result: { ...blocker.hold, ...(m.macHandedOffAt ? { handOffBellWithdrawn: true } : {}) } };
  }
  if (m.macHandedOffAt) return { handOff: true };
  // A stale dry-run park's own bell ("turn dry run off to order for real") and any pending copy of it
  // are withdrawn with the hand-off: the office gets one instruction, order it by hand.
  await settleRequestLedgerBells(trx, requestId);
  await trx('product_restock_requests').where({ id: requestId, status: 'open' })
    .update({ metadata: JSON.stringify({ ...m, macHandedOffAt: now.toISOString() }), updated_at: now });
  logger.warn(`[order-dispatch] SiteOne request ${requestId} not touched by the Mac runner for ${Math.round((now.getTime() - lastTouch) / 3600000)} h — handed to the office`);
  return { handOff: true };
}

async function macWatchdog(conn, requestId, notify, now = new Date(), env = process.env, opts = {}) {
  const verdict = await conn.transaction((trx) => macWatchdogLocked(trx, requestId, now, env, opts));
  if (!verdict.handOff) return verdict.result || {};
  return { macHandedOff: true, ...(await bellUndispatchable(conn, requestId, notify, now)) };
}

async function alertMissedAutoInventory(conn, requestId, notify) {
  const req = await conn('product_restock_requests as prr')
    .leftJoin('products_catalog as pc', 'pc.id', 'prr.product_id')
    .where('prr.id', requestId)
    .first('prr.id', 'prr.status', 'prr.source', 'prr.metadata', 'pc.name as product_name');
  if (!req || req.status !== 'open' || req.source !== SOURCE_AUTO_INVENTORY) return {};
  const live = await conn('vendor_orders').where({ restock_request_id: requestId }).first('id');
  if (live) return {};
  const runDate = String(meta(req.metadata).shadowRunDate || '');
  const productName = req.product_name || 'chemical';
  await raiserFor(notify)('system', {
    area: 'Inventory',
    action: fitAction('Inventory', productName, [(n) => `${n} Friday auto-order missed Mac run`, (n) => `${n} missed Mac run`]),
    why: 'The Friday SiteOne auto-order did not run on the Mac; check Chrome or order by hand.',
    severity: 'needs-you',
    link: RESTOCK_TAB,
    subject: { type: 'check', id: `auto-inv-missed:${requestId}` },
    doneWhen: 'reviewed',
    who: 'person',
  }, { bell: true, fyiRow: true, dedupeKey: `auto-reorder:${requestId}`, metadata: { requestId, runDate } });
  return { missedAlerted: true };
}

// The "order manually" hand-off for a request the dispatcher will not place. A request the Mac
// watchdog already handed to the office goes back through the watchdog, so a sibling order or hold
// that blocked its hand-off keeps the bell withdrawn even when a gate closes meanwhile.
async function handOffBell(conn, requestId, notify, now, env) {
  const request = await conn('product_restock_requests').where({ id: requestId }).first('metadata');
  if (request && meta(request.metadata).macHandedOffAt) return macWatchdog(conn, requestId, notify, now, env);
  return bellUndispatchable(conn, requestId, notify, now);
}

async function dispatchRestockOrder(requestId, { conn = db, notify = null, adapters = null, now = new Date(), env = process.env, deadAdapters = null, onlyAdapters = null } = {}) {
  // The master gate closing between the 6:10 sweep (which stood down its own
  // bell because this lane would order) and the dispatch is the same
  // hand-off as a vendor gate: the request gets the sweep's deduped bell
  // now, not after another silent day (Codex r18 P2).
  if (!gateEnvValue(GATE)) return { requestId, skipped: 'gated', ...(await handOffBell(conn, requestId, notify, now, env)) };
  const registry = adapters || loadAdapters();
  const login = await prefetchVendorLogin(conn, requestId, registry, deadAdapters);
  const claim = await conn.transaction((trx) => claimRequest(trx, { requestId, registry, deadAdapters, login, now, onlyAdapters, env }));
  // A request the watchdog handed to the office keeps going through the watchdog's locked, eligibility-
  // checked hand-off under EITHER runner (the server after SITEONE_ORDER_RUNNER is unset, or the Mac): a
  // hand-off bell that failed to land is re-rung, and a need that is gone is cancelled.
  if (claim.skipped === 'remote_runner' || claim.skipped === 'handed_to_office') return { requestId, skipped: claim.skipped, ...(await macWatchdog(conn, requestId, notify, now, env)) };
  if (claim.skipped === 'siteone_full_auto_only') return { requestId, skipped: claim.skipped, ...(await macWatchdog(conn, requestId, notify, now, env, { forceHandOff: true })) };
  if (claim.skipped === 'auto_inventory_stale_date') return { requestId, skipped: claim.skipped, ...(await alertMissedAutoInventory(conn, requestId, notify)) };
  if (claim.skipped) {
    // A lost hand-off bell is reported, not swallowed: the request stays open
    // and unclaimed, so the next run re-rings it — and this run goes red.
    const bellState = HANDOFF_SKIPS.has(claim.skipped) ? await handOffBell(conn, requestId, notify, now, env) : {};
    return { requestId, skipped: claim.skipped, ...(claim.cancelled ? { cancelled: true } : {}), ...bellState };
  }
  return dispatchClaimed(conn, claim, { registry, notify, now, env });
}

// Ownership lease (pre-push P0): while the vendor call is out, the owning
// dispatcher touches the claim's updated_at every HEARTBEAT_MS. Stale
// recovery parks a `placing` row only when its LAST heartbeat is older than
// STALE_PLACING_MS — a slow but live SiteOne run (still able to click) is
// never parked out from under itself, so the prior-order exclusion its claim
// row provides cannot be released (revoked, cancelled) while it can still
// submit. A dead process stops heartbeating and is parked after 30 minutes
// of silence, post-submit wording (never re-order), never retried.
const STALE_PLACING_MS = 30 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;

function startClaimHeartbeat(conn, ledgerId) {
  const beat = () => conn('vendor_orders').whereIn('id', [].concat(ledgerId)).where({ status: 'placing' }).update({ updated_at: new Date() }).catch((err) => logger.warn(`[order-dispatch] heartbeat for ledger ${ledgerId} failed: ${err.message}`));
  const timer = setInterval(beat, HEARTBEAT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

async function recoverStalePlacing({ conn = db, notify = null, now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - STALE_PLACING_MS);
  const stale = await conn('vendor_orders as vo')
    .join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id')
    .leftJoin('products_catalog as pc', 'pc.id', 'prr.product_id')
    .leftJoin('vendors as v', 'v.id', 'vo.vendor_id')
    .where('vo.status', 'placing')
    .where('vo.updated_at', '<', cutoff) // last heartbeat, not creation time
    .whereRaw("(vo.request_payload->>'orderId' IS NULL OR vo.evidence->>'armedAt' IS NOT NULL)") // a cart order that never reached its last check was not sent: returnDeadOrders
    .select('vo.id', 'vo.adapter', 'vo.amount_cents', 'vo.created_at', 'vo.updated_at', 'vo.external_order_number', 'vo.evidence', 'prr.id as request_id', 'pc.name as product_name', 'v.id as vendor_id', 'v.name as vendor_name');
  const recovered = [];
  const bellPending = [];
  const unrecovered = [];
  for (const row of stale) {
    try {
      const parked = await park(conn, {
        ledger: { id: row.id }, request: { id: row.request_id }, product: { name: row.product_name || '?' }, vendor: { id: row.vendor_id, name: row.vendor_name || '?' }, adapterKey: row.adapter, notify,
        staleBefore: cutoff,
        reason: 'stale_placing', message: `the dispatcher died mid-order (claimed ${new Date(row.created_at).toISOString()}, last heartbeat ${new Date(row.updated_at || row.created_at).toISOString()}); the ${row.vendor_name || 'vendor'} call may or may not have gone out.`, amountCents: row.amount_cents,
        ...savedOrderPark(row),
      });
      if (parked.skipped) continue; // settled by its own dispatcher between the scan and the park
      recovered.push(row.id);
      if (parked.bellPending) bellPending.push(row.id);
    } catch (err) {
      // A possibly-submitted order still sitting 'placing' with no bell: the
      // run must go red on it, not report success (Codex r2 P1).
      logger.error(`[order-dispatch] stale placing ${row.id} not recovered: ${err.message}`);
      unrecovered.push(row.id);
    }
  }
  return { recovered, bellPending, unrecovered };
}

function settleHistoryHolds({ conn = db, registry = loadAdapters(), now = new Date() } = {}) {
  return settleHistoryHoldsCore({ conn, registry, now }, settlementHelpers());
}

function reconcileBells(first, recovered, second) {
  const earlier = [...first.pending, ...recovered.bellPending];
  if (!second) return { rung: first.rung, pending: earlier };
  return { rung: [...new Set([...first.rung, ...second.rung])], pending: [...earlier.filter((id) => !second.rung.includes(id)), ...second.pending] };
}

// The bounded dispatch passes (Codex r3 P2): a request another replica's
// sweep raised while a slow vendor order was in flight is picked up now, not
// tomorrow; a pass that finds nothing new ends. A run-level error (the
// environment is broken for every remaining request) stops the batch with
// its claims released — job_health records it, tomorrow retries.
// The vendor adapter a request would dispatch through (null = none): the Mac runner's onlyAdapters
// filter, so a SiteOne-only registry never reaches a Sticker Mule request (it would read no_adapter
// and hand the request to the office while the server's own run would order it).
async function requestAdapterKey(conn, requestId) {
  const request = await conn('product_restock_requests').where({ id: requestId }).first('metadata');
  const vendorId = request ? meta(request.metadata).vendorId : null;
  return vendorId ? adapterKeyFor(await conn('vendors').where({ id: vendorId }).first('id', 'name', 'code')) : null;
}

async function dispatchPasses({ conn, notify, adapters, now, env, onlyAdapters = null }) {
  const seen = new Set();
  const results = [];
  let runLevelError = null;
  // A run-level failure is scoped to the adapter that raised it (err.adapterKey
  // — SiteOne's DNS / Chromium / credential store): that adapter gets no more
  // claims this run, the OTHER vendors' requests still dispatch, and the run
  // still goes red at the end (Codex #3853 r8 P1). A run-level error with no
  // adapter (the registry itself) aborts the batch as before.
  const deadAdapters = new Set();
  // Rescan before releasing the lease (Codex r3 P2): a request another
  // replica's sweep raised while a slow vendor order was in flight is
  // picked up now, not tomorrow. Bounded; a pass that finds nothing new ends.
  for (let pass = 0; pass < 3 && !(runLevelError && !runLevelError.adapterKey); pass += 1) {
    const rows = (await findDispatchable(conn)).filter((r) => !seen.has(r.id));
    if (!rows.length) break;
    for (const row of rows) {
      seen.add(row.id);
      if (onlyAdapters && !onlyAdapters.includes(await requestAdapterKey(conn, row.id))) continue;
      try {
        const result = await dispatchRestockOrder(row.id, { conn, notify, adapters, now, env, deadAdapters, onlyAdapters });
        results.push(result);
        // Not a run-level error — the request parked with its bell — but the
        // adapter is done for this run (a rejected login: Codex #3853 r21 P1).
        if (result && result.adapterDown) { deadAdapters.add(result.adapterDown); logger.warn(`[order-dispatch] ${result.adapterDown} is down for this run after request ${row.id} (${result.reason}); its remaining requests wait for the next run`); }
      } catch (err) {
        // An unscoped error (the registry, a transaction) is batch-wide and must
        // not be masked by an earlier adapter-scoped one still held in
        // runLevelError — the outer loop would see an adapterKey and keep
        // dispatching (Codex #3853 r11 P2).
        if (!err.adapterKey) { runLevelError = err; logger.error(`[order-dispatch] run-level failure, batch aborted: ${err.message}`); break; }
        runLevelError = runLevelError || err;
        deadAdapters.add(err.adapterKey);
        logger.error(`[order-dispatch] run-level failure for ${err.adapterKey}, its remaining requests wait for the next run: ${err.message}`);
      }
    }
    if (runLevelError && !runLevelError.adapterKey) break;
  }
  return { results, seen, runLevelError };
}

// Cart orders after the morning's own. A store that already failed this run is not asked again for them.
const automaticPasses = async (cartOnly, args) => (cartOnly ? { results: [], seen: new Set(), runLevelError: null } : dispatchPasses(args));

async function withCartOrders(passes, { adapters, conn, notify, env, onlyAdapters }) {
  if (passes.runLevelError) return passes;
  try {
    passes.results.push(...await require('./cart-order-dispatch').dispatchCartOrders({ conn, notify, env, onlyAdapters, registry: adapters || loadAdapters(env) }));
    return passes;
  } catch (err) {
    logger.error(`[order-dispatch] cart orders: ${err.message}`);
    return { ...passes, runLevelError: err };
  }
}

// What turns the run red after every request settled: failures, outcomes a
// vendor call left unrecorded (Codex r2 P1), stale rows that could not be
// parked, and bells — a parked order or a hand-off nobody was told about.
function runProblems({ results, recovered, bellsPending, staleAlertError = null, unreturned = [] }) {
  const problems = [];
  if (unreturned.length) problems.push(`${unreturned.length} stopped cart order(s) not returned to the cart, retried next run (${unreturned.map((r) => r.orderId).join(', ')})`);
  if (staleAlertError) problems.push(`open-request alerts failed: ${staleAlertError}`);
  const failed = results.filter((r) => r.status === 'failed');
  if (failed.length) problems.push(`${failed.length} order(s) failed (${failed.map((f) => f.reason).join(', ')})`);
  const unrecorded = results.filter((r) => r.status === 'unrecorded');
  if (unrecorded.length) problems.push(`${unrecorded.length} outcome(s) UNRECORDED — reconcile by hand (ledger ${unrecorded.map((r) => r.ledgerId).join(', ')})`);
  if (recovered.unrecovered.length) problems.push(`${recovered.unrecovered.length} stale placing row(s) could not be parked (ledger ${recovered.unrecovered.join(', ')})`);
  if (bellsPending.length) problems.push(`${bellsPending.length} bell(s) not delivered, re-rung next run (ledger ${bellsPending.join(', ')})`);
  const bellLost = results.filter((r) => r.bellLost);
  if (bellLost.length) problems.push(`${bellLost.length} hand-off bell(s) not persisted, re-rung next run (request ${bellLost.map((r) => r.requestId).join(', ')})`);
  return problems;
}

// onlyAdapters + reconcile:false = the Mac runner (scripts/siteone-mac-order-run.js): it dispatches
// only its own vendor's requests and leaves reconciliation (stale claims, bells that never landed) to
// the server's 6:10 run, which owns it for every vendor. cartOnly: what nobody tapped is not even looked at.
async function runVendorOrderDispatch({ conn = db, notify = null, adapters = null, now = new Date(), env = process.env, onlyAdapters = null, reconcile = true, cartOnly } = {}) {
  // Reconciliation runs BEFORE and REGARDLESS of the gate: a 'placing' claim
  // the dispatcher died on, or a park whose bell never sent, is an order that
  // may already exist at the vendor — killing the lane must surface it, not
  // bury it (pre-push P0). Bells first: the one outcome that must not wait
  // another day. A gated run still walks the dispatchable requests: each is
  // handed off with its bell instead of ordered (Codex r18 P2).
  const firstBells = reconcile ? await reringPendingBells({ conn, notify, now }) : { rung: [], pending: [] };
  const dead = await require('./cart-order-dispatch').returnDeadOrders({ conn, staleBefore: new Date(now.getTime() - STALE_PLACING_MS) }); // any run: nothing went out, and the office waits to order again
  const recovered = reconcile ? await recoverStalePlacing({ conn, notify, now }) : { recovered: [], unrecovered: [], bellPending: [] };
  // A DB failure here stops the run before any new order.
  const settled = reconcile ? await settleHistoryHolds({ conn, now, registry: adapters || loadAdapters(env) }) : [];
  // A confirmed late charge or 35-day expiry may have written or rewritten a row's bell: re-ring delivers it.
  const bells = { ...firstBells, ...reconcileBells(firstBells, recovered, settled.length ? await reringPendingBells({ conn, notify, now }) : null) };
  // One alert per automatic request open over 7 days (stale-request-alert.js); the server's run owns it.
  let staleAlertError = null;
  if (reconcile) {
    try { await require('./stale-request-alert').syncStaleRequestAlerts({ knex: conn, now }); }
    catch (err) { staleAlertError = err.message; logger.error(`[order-dispatch] open-request alerts: ${err.message}`); }
  }
  const gated = !gateEnvValue(GATE);
  const automatic = await automaticPasses(cartOnly, { conn, notify, adapters, now, env, onlyAdapters });
  const { results, seen, runLevelError } = await withCartOrders(automatic, { conn, notify, adapters, env, onlyAdapters });
  const bellsPending = [...new Set([...bells.pending, ...results.flatMap((r) => r.bellsPending || (r.bellPending ? [r.ledgerId] : []))])];
  logger.info(`[order-dispatch] ${results.filter((r) => r.status === 'placed').length} placed, ${results.filter((r) => r.status === 'needs_review').length} parked, ${results.filter((r) => r.status === 'failed').length} failed, ${results.filter((r) => r.skipped).length} skipped of ${seen.size}; ${bells.rung.length} bells re-rung, ${bellsPending.length} pending`);
  if (runLevelError) throw runLevelError;
  const problems = runProblems({ results, recovered, bellsPending, staleAlertError, unreturned: dead.filter((r) => r.unreturned) });
  if (problems.length) throw new Error(`vendor order dispatch: ${problems.join('; ')}`);
  return { ...(gated ? { skipped: 'gated' } : {}), results, recovered: recovered.recovered, settled, bells };
}

module.exports = {
  RECEIVED_SETTLES_SQL,
  settleRequestLedgerBells,
  retireLedgerBells,
  retireRequestBell,
  cancelAtClaim,
  findLiveAutoOrder,
  hasLiveSkuOrderForRequest,
  maybePlacedSql,
  liveOrderSql,
  isMaybePlaced,
  isOutstandingOrder,
  priceMicros,
  landedAfterReceiveFor,
  settleLandedAfterReceive,
  runVendorOrderDispatch,
  settleHistoryHolds,
  recoverStalePlacing,
  reringPendingBells,
  dispatchRestockOrder,
  canAutoOrder,
  cartAdapters,
  outstandingVendorOrder,
  reserveUnderCaps,
  monthlySpentCents,
  weeklyCapRefusal,
  orderStillLiveSql,
  caps,
  capInputError,
  CAPS_LOCK_KEY,
  CART_APPROVAL_MS,
  claimRequest,
  recordPlaced,
  parkAmbiguousSubmit,
  settleAfterError,
  startClaimHeartbeat,
  findDispatchable,
  vendorOrderQuantity,
  assertNoLiveAutoOrder,
  assertManualActionAllowed,
  orderedQuantityFor,
  DISPATCHABLE_SOURCES,
  SOURCE_CART_ORDER,
  AUTO_ORDER_GATE: GATE,
  _internals: { siteoneRunsOnMac, macWatchdog, macStaleMs, poNumberFor, requestAdapterKey, adapterKeyFor, parseCents, VENDOR_GATE, ADAPTER_BY_CODE, POLICY_KEY, POST_SUBMIT_REASONS, STALE_PLACING_MS, HEARTBEAT_MS, bellAlertParts, deliveryEvidence, autoInventoryPackMismatch },
};
