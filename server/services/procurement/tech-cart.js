/**
 * procurement/tech-cart.js — what the taps in the carts do (owner 2026-12-23): two taps, then one store order.
 *   1. Order (the office) or Ask (a technician) prices the lines on our numbers and asks the store for its own total
 *      (cart-quote.js). Nothing is bought. From a store the portal cannot order from there is no such check: the office buys by hand.
 *   2. Buy, always the office's, approves exactly that total: the lines go to order-dispatch.js (source `cart_order`) as
 *      one order (cart-order-dispatch.js). A technician sees no prices, so cannot give this tap.
 *
 * A line is a product_restock_requests row. metadata.cart carries what was decided:
 *   (none)                still in the cart
 *   state 'asked'         a technician's, waiting for the office, with `why`
 *   state 'approved'      counts toward the technician's week from `at`; `maxCents` is its share of the approved total
 * Approved from a store the portal cannot order from: the line joins the office's own cart, to be bought there.
 * `office: true` is the office's own order: never part of a technician's week.
 */
const db = require('../../models/db');
const { techCartOrdersLive, officeCartOrdersLive } = require('../../config/feature-gates');
const { etWeekStart } = require('../../utils/datetime-et');
const { restockMeta } = require('../inventory-restock-queue');
const { SOURCE_CART_ORDER, CART_APPROVAL_MS, canAutoOrder, cartAdapters, isMaybePlaced, orderStillLiveSql, caps, monthlySpentCents } = require('./order-dispatch');
const { LIVE_RESTOCK_STATUSES, SOURCE_TECH_CART, exceptDrafts } = require('./live-restock-request');
const { readCartLines, siteLink, officeOpen } = require('./order-cart');
const { siteoneBranches, branchName, usualBranch } = require('./siteone-branches');
const { newOrder, shareOut, isTestRun } = require('./cart-order-dispatch');
const { whyWords, closeStoppedAlerts } = require('./cart-stop');
const { askedQuote, liveQuote, quoteView } = require('./cart-quote');
const { MAX_LINES } = require('./adapters/siteone-cdp-args');

const WEEK_LIMIT_CENTS = 50000; // owner 2026-12-23: "do the limit of 500"

// A tap tells the Mac at once (scripts/siteone-mac-listener.js), which stamps LISTENER_JOB in job_health every minute.
const ORDER_CHANNEL = 'siteone_cart_order';
const LISTENER_JOB = 'siteone-mac-listener';
const LISTENER_LATE_MS = 5 * 60 * 1000;

const refuse = (message, code, statusCode = 409) => Object.assign(new Error(message), { statusCode, code, isOperational: true });
const requests = (conn) => conn('product_restock_requests as prr');
const inCart = (query) => query.where({ 'prr.status': 'open', 'prr.source': SOURCE_TECH_CART });
const asked = (query) => query.whereRaw("prr.metadata->'cart'->>'state' = 'asked'");
const notOffice = (query) => query.whereRaw("prr.metadata->'cart'->>'office' IS NULL");
const notAsked = (query) => query.whereRaw("prr.metadata->'cart'->>'state' IS NULL");

/**
 * What each technician has committed this week (Monday to Sunday, Eastern): the store's total once placed, until then what
 * the office approved.
 */
async function spentThisWeek(conn, { techId = null, now = new Date() } = {}) {
  const query = notOffice(requests(conn)).leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id')
    .whereRaw(`(prr.status <> 'cancelled' OR ${orderStillLiveSql('vo')})`)
    .whereRaw("prr.metadata->'cart'->>'state' = 'approved'")
    .whereRaw("(prr.metadata->'cart'->>'at')::timestamptz >= (?::date)::timestamp at time zone 'America/New_York'", [etWeekStart(now)])
    .groupBy('prr.created_by')
    .select('prr.created_by as techId', conn.raw("sum(case when vo.placed_at is not null and vo.amount_cents is not null then vo.amount_cents else (prr.metadata->'cart'->>'maxCents')::int end)::int as cents"));
  if (techId) query.where('prr.created_by', techId);
  return new Map((await query).map(({ techId: id, cents }) => [String(id), cents]));
}

const isBuyable = (line) => line.costCents > 0 && !line.plusShipping && Boolean(line.store);
const total = (lines) => lines.reduce((sum, line) => sum + (line.costCents || 0), 0);

// What the office should know before it buys, or null when there is nothing special.
function whyAsk({ lines, spent, storeOrders, coming }) {
  if (lines.some((line) => coming.has(line.productId))) return 'on_order';
  if (!lines.every(isBuyable)) return 'no_price';
  if (spent + total(lines) > WEEK_LIMIT_CENTS) return 'over_limit';
  return storeOrders ? null : 'store_by_hand';
}

// `order` ties the lines of one tap together; `before` is where a line goes back to if the store order is stopped.
function decided(line, row, { cart, source, branchStoreId, order }) {
  const { stop: _answered, quote: _bought, ...was } = restockMeta(row.metadata);
  const sent = source === SOURCE_CART_ORDER ? { order, before: { source: row.source, cart: was.cart || null } } : {};
  const metadata = { ...was, ...(branchStoreId ? { branchStoreId } : {}), cart: { cents: line.costCents, ...cart, ...sent } };
  // `technicianId`: whose purchase the store's receipt is counted as (purchase-receipts/siteone-tech-attribution.js).
  if (source !== SOURCE_TECH_CART && !cart.office) metadata.technicianId = row.created_by;
  if (source === SOURCE_CART_ORDER) metadata.vendorId = line.store.id;
  return { metadata: JSON.stringify(metadata), source, updated_at: new Date() };
}
const approvedCart = (by, maxCents) => ({ state: 'approved', at: new Date().toISOString(), by, maxCents, testRun: isTestRun(process.env) });

// Read before the transaction too: trying a store login's older key fails inside one and would end it. The dispatcher checks
// the store again before it orders.
async function portalOrders(lines) {
  return canAutoOrder({ vendorId: lines[0].store?.id, adapters: cartAdapters() });
}
const fitsOneOrder = (lines) => { if (lines.length > MAX_LINES) throw refuse(`One order can have ${MAX_LINES} products. Take some off first.`, 'too_many'); };

/**
 * Where a store's order can be picked up, when there is a choice: `{ storeId, branches, usual }`, else null. `storeIds` are
 * the stores the portal can order from now.
 */
async function readPickup(storeIds, { supplyStore = null } = {}) {
  const branches = siteoneBranches().map(({ id, name }) => ({ id, name }));
  if (!branches.length || !storeIds.length) return null;
  const { _internals: { adapterKeyFor } } = require('./order-dispatch');
  const vendor = (await db('vendors').whereIn('id', storeIds).select('id', 'name', 'code')).find((row) => adapterKeyFor(row) === 'siteone');
  return vendor ? { storeId: String(vendor.id), branches, usual: usualBranch(supplyStore) } : null;
}
// The branch that was tapped, or null for a store without a choice. A branch or a choice that is gone, or a page opened
// before there was a choice, is refused: an order never goes to a branch nobody picked.
async function pickedBranch(lines, branchId) {
  const pickup = await readPickup([lines[0].store?.id].filter(Boolean));
  if (!pickup && !branchId) return null;
  if (!pickup?.branches.some((branch) => branch.id === branchId)) throw refuse('Pick a branch and try again.', 'branch_unknown');
  return branchId;
}

// Priced before the transaction (the reads need their own connections), on our numbers and never the screen's.
async function priceShown({ ids, scope, now }) {
  const lines = await readCartLines(scope(requests(db).whereIn('prr.id', ids)), { now });
  if (!ids.length || lines.length !== ids.length) throw refuse('The cart changed. Check it and try again.', 'cart_changed');
  if (new Set(lines.map((line) => line.store?.id || '')).size !== 1) throw refuse('Order from one store at a time.', 'one_store', 400);
  return lines;
}
// The same rows locked: still in the cart, in the amounts that were priced.
async function lockShown(trx, { lines, scope }) {
  const rows = await scope(requests(trx).whereIn('prr.id', lines.map((line) => line.requestId))).orderBy('prr.id').forUpdate('prr').select('prr.*');
  const rowOf = new Map(rows.map((row) => [row.id, row]));
  if (!lines.every((line) => Number(rowOf.get(line.requestId)?.requested_quantity) === line.quantity)) throw refuse('The cart changed. Check it and try again.', 'cart_changed');
  return { lines, rowOf };
}

// Products someone else already asked for or ordered: a second order is the office's call. `decidedOnly`: leaves out what
// still waits for the office, so one approval is not held up by another question about the same product.
async function comingFrom(conn, lines, { decidedOnly = false } = {}) {
  const query = conn('product_restock_requests').whereIn('product_id', lines.map((line) => line.productId)).whereIn('status', LIVE_RESTOCK_STATUSES);
  if (decidedOnly) query.whereRaw('source IS DISTINCT FROM ?', [SOURCE_TECH_CART]);
  return new Set((await exceptDrafts(query).whereNotIn('id', lines.map((line) => line.requestId)).pluck('product_id')).map(String));
}
// Two people sending the same product are judged one at a time. Taken after the request rows, the order a count change and
// the dispatcher take them in, so none of these ever waits on another in a circle.
const lockProducts = (trx, lines) => trx('products_catalog').whereIn('id', lines.map((line) => line.productId)).orderBy('id').forUpdate().select('id');

async function save(trx, { lines, rowOf }, cartFor, source, branchStoreId = null) {
  await closeStoppedAlerts(trx, lines.map((line) => line.requestId));
  const order = newOrder(lines);
  for (const line of lines) await trx('product_restock_requests').where({ id: line.requestId }).update(decided(line, rowOf.get(line.requestId), { cart: cartFor(line), source, branchStoreId, order }));
}
const tellMac = (trx) => trx.raw('SELECT pg_notify(?, ?)', [ORDER_CHANNEL, '']); // sent when the tap commits

// The first tap: the store is asked for its total for exactly these lines, and nothing else about them changes.
async function askStore(trx, { lines }, branchStoreId) {
  fitsOneOrder(lines);
  const ids = lines.map((line) => line.requestId);
  const rows = await trx('product_restock_requests').whereIn('id', ids).orderBy('id').select('id', 'requested_quantity', 'metadata');
  const quote = askedQuote(rows, { vendorId: lines[0].store.id, branchStoreId });
  for (const row of rows) {
    const { stop: _answered, ...metadata } = restockMeta(row.metadata);
    await trx('product_restock_requests').where({ id: row.id }).update({ metadata: JSON.stringify({ ...metadata, quote: quote(row) }), updated_at: new Date() });
  }
  await closeStoppedAlerts(trx, ids);
  await tellMac(trx);
}

/** Cart lines for SiteOne that nobody has claimed yet. */
async function waitingCartOrders(conn) {
  const { _internals: { adapterKeyFor } } = require('./order-dispatch');
  const rows = await requests(conn).join('vendors as v', conn.raw("v.id::text = prr.metadata->>'vendorId'"))
    .where({ 'prr.status': 'open', 'prr.source': SOURCE_CART_ORDER })
    .whereNotExists(conn('vendor_orders as vo').whereRaw('vo.restock_request_id = prr.id').select(conn.raw('1')))
    .select('prr.id', 'v.name', 'v.code');
  return rows.filter((row) => adapterKeyFor(row) === 'siteone').map((row) => row.id);
}

// Why a tap will not be bought in the next minutes: null, 'offline' (the Mac is not listening) or 'failing' (its last run did not order).
async function macTrouble(now) {
  const job = await db('job_health').where({ job_name: LISTENER_JOB }).first('updated_at', 'last_status');
  if (!job || now.getTime() - new Date(job.updated_at).getTime() > LISTENER_LATE_MS) return 'offline';
  return job.last_status === 'failed' ? 'failing' : null;
}

async function tellOffice(trx, { lines, techName, why }) {
  const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const who = String(techName || '').trim().split(/\s+/)[0] || 'A tech';
  const amount = `$${Math.round(total(lines) / 100)}`;
  const key = `tech-cart:${lines.map((line) => line.requestId).sort()[0]}`;
  const reason = { over_limit: 'over the weekly limit', no_price: 'a product has no price', on_order: 'someone already asked for one of these', store_by_hand: 'the portal cannot order from this store' }[why] || 'the cart shows the store total to buy at';
  await raiseAdminAlert('alert', {
    area: 'Inventory', action: cutAtWord(`${who} asked to buy ${lines.length === 1 ? lines[0].name : `${lines.length} products`}`, MAX_HEADLINE_CHARS - 'Inventory — '.length),
    why: cutAtWord(`${amount} from ${lines[0].store?.name || 'no store'}, ${reason}.`, MAX_WHY_CHARS), severity: 'needs-you', who: 'person',
    subject: { type: 'check', id: key }, link: '/admin/schedule?cart=1', doneWhen: 'restock_request_closed',
  }, { bell: true, dedupeKey: key, trx, metadata: { dedupeKey: key, restockRequestIds: lines.map((line) => line.requestId) } });
}

/** The technician's Ask: the office is told, and where the portal can order, the store is asked for its total. Returns { state, why }. */
async function orderCart({ requestIds, techId, techName, branchId = null, now = new Date() }) {
  const scope = (query) => notAsked(inCart(query)).where('prr.created_by', techId);
  const lines = await priceShown({ ids: [...new Set(requestIds)], scope, now });
  const storeOrders = await portalOrders(lines);
  const branch = storeOrders || branchId ? await pickedBranch(lines, branchId) : null;
  return db.transaction(async (trx) => {
    const shown = await lockShown(trx, { lines, scope });
    await lockProducts(trx, lines);
    const spent = (await spentThisWeek(trx, { techId, now })).get(String(techId)) || 0;
    const why = whyAsk({ lines: shown.lines, spent, storeOrders, coming: await comingFrom(trx, shown.lines) });
    await save(trx, shown, () => ({ state: 'asked', at: now.toISOString(), why }), SOURCE_TECH_CART, branch);
    if (storeOrders && lines.every(isBuyable)) await askStore(trx, shown, branch);
    await tellOffice(trx, { lines: shown.lines, techName, why });
    return { state: 'asked', why };
  });
}

/** The office's Order for one store's lines: asks the store. `shownCents` is the total on the button, so a price that moved since is seen first. */
async function orderOfficeCart({ requestIds, shownCents, branchId = null, now = new Date() }) {
  const lines = await priceShown({ ids: [...new Set(requestIds)], scope: officeOpen, now });
  if (!lines.every(isBuyable)) throw refuse('A product has no price. Buy it at the store.', 'no_price');
  if (total(lines) !== shownCents) throw refuse('The price changed. Check it and try again.', 'cart_changed');
  if (!(await portalOrders(lines))) throw refuse('The portal cannot order from this store. Buy it at the store.', 'store_by_hand');
  const branch = await pickedBranch(lines, branchId);
  return db.transaction(async (trx) => {
    const shown = await lockShown(trx, { lines, scope: officeOpen });
    await lockProducts(trx, lines);
    if ((await comingFrom(trx, shown.lines, { decidedOnly: true })).size) throw refuse('One of these is already on order.', 'on_order');
    await askStore(trx, shown, branch);
    return { state: 'checking' };
  });
}

/** Of the Inventory list's requests, the ones Order in the office's cart would send to the store: it says Order on them. Never what an invoice already brought. */
async function portalOrderIds(listed, { now = new Date() } = {}) {
  const ids = listed.filter((request) => request.status === 'open' && !request.cameIn?.enough).map((request) => request.id);
  if (!ids.length || !officeCartOrdersLive()) return [];
  const lines = (await readCartLines(officeOpen(requests(db)).whereIn('prr.id', ids), { now })).filter(isBuyable);
  const storeIds = [...new Set(lines.map((line) => line.store.id))];
  const able = await Promise.all(storeIds.map((id) => canAutoOrder({ vendorId: id, adapters: cartAdapters() })));
  return lines.filter((line) => able[storeIds.indexOf(line.store.id)]).map((line) => line.requestId);
}

// The lines one quote covers, still in the office's cart or still asked for by a technician.
const quotedLines = (quoteId) => (query) => query.whereRaw("prr.metadata->'quote'->>'id' = ?", [quoteId])
  .where((q) => q.where((own) => officeOpen(own)).orWhere((theirs) => asked(inCart(theirs))));
// `limits` and `spentCents`: the caps the dispatcher itself checks again before the click.
const overLimit = ({ perOrder, monthly }, spentCents) => (cents) => {
  if (perOrder == null || monthly == null) return 'caps_unconfigured';
  if (cents > perOrder) return 'over_per_order_cap';
  return spentCents + cents > monthly ? 'over_monthly_cap' : null;
};

// Another product of this store came into the office's cart since the price: the screen shows no Buy, and an old tab gets none.
async function joinedSince(lines, now) {
  const ids = new Set(lines.map((line) => line.requestId));
  const cart = (await readCartLines(officeOpen(requests(db)), { now })).filter((line) => isBuyable(line) && line.store.id === lines[0].store.id);
  return cart.some((line) => ids.has(line.requestId)) && cart.length !== lines.length;
}

/** Buy, the second tap and the office's only: approves the store's own total and `payCard`, the way to pay, exactly as they were shown. */
async function buyQuote({ quoteId, totalCents, payCard = null, adminId, now = new Date() }) {
  const scope = quotedLines(quoteId);
  const lines = await priceShown({ ids: await scope(requests(db)).pluck('prr.id'), scope, now });
  if (!lines.every(isBuyable) || !(await portalOrders(lines))) throw refuse('The portal cannot order this now. Buy it at the store.', 'store_by_hand');
  if (await joinedSince(lines, now)) throw refuse('The cart changed. Tap Order again.', 'quote_changed');
  return db.transaction(async (trx) => {
    const shown = await lockShown(trx, { lines, scope });
    const rows = [...shown.rowOf.values()];
    const quote = liveQuote(rows, now);
    if (quote?.state !== 'ready' || quote.totalCents !== totalCents || String(quote.vendorId) !== lines[0].store.id) throw refuse('The price is too old or changed. Tap Order again.', 'quote_changed');
    // A page from before cards were shown sends none: it said Pay at Branch.
    if ((quote.payCard || null) !== (payCard || null)) throw refuse('The way to pay changed. Reload and check the cart.', 'quote_changed');
    const theirs = rows.some((row) => row.source === SOURCE_TECH_CART);
    if (!(theirs ? techCartOrdersLive() : officeCartOrdersLive())) throw refuse('Ordering is switched off.', 'switched_off');
    const over = overLimit(caps(), await monthlySpentCents(trx, { now }))(totalCents);
    if (over) throw refuse(`${whyWords(over)}. Buy it at the store.`, over);
    await lockProducts(trx, lines);
    if ((await comingFrom(trx, shown.lines, { decidedOnly: true })).size) throw refuse('One of these is already on order.', 'on_order');
    const shares = new Map(shareOut(totalCents, lines.map((line) => line.costCents)).map((cents, i) => [lines[i].requestId, cents]));
    // A line approved for a technician stays in their week.
    const ofTech = (line) => theirs || restockMeta(shown.rowOf.get(line.requestId).metadata).cart?.state === 'approved';
    await save(trx, shown, (line) => ({ ...approvedCart(adminId, shares.get(line.requestId)), item: restockMeta(shown.rowOf.get(line.requestId).metadata).quote.item, payCard: quote.payCard || null, ...(ofTech(line) ? {} : { office: true }) }), SOURCE_CART_ORDER, quote.branchStoreId);
    const ids = lines.map((line) => line.requestId);
    await closeDecidedAlerts(trx, ids, 'Approved');
    await tellMac(trx);
    return { state: 'approved' };
  });
}

// The store may have it, so nobody buys it again before looking.
const mayHaveIt = (row) => row.vo_status === 'needs_review' && isMaybePlaced({ placed_at: row.placed_at, error: row.vo_error });
// Where a line the office sent stands.
function sentState(row, now) {
  const reason = String(row.vo_error || '').split(':')[0];
  if (mayHaveIt(row)) return { state: 'check' };
  if (row.status === 'ordered') return { state: 'ordered' };
  if (row.vo_status === 'placing') return { state: 'ordering' };
  // Nobody took it in time, and nobody will now: the next run puts it back in the cart.
  if (!row.vo_status && now.getTime() - new Date(restockMeta(row.metadata).cart.at).getTime() > CART_APPROVAL_MS) return { state: 'stopped', why: 'Not ordered in time' };
  return row.vo_status ? { state: 'stopped', why: whyWords(reason) } : { state: 'ordering' };
}

const branchOf = (row) => branchName(restockMeta(row.metadata).branchStoreId);

// The store it was sent to, which the product's best price today may no longer name; then its product link is not theirs.
function sentStore(line, row) {
  if (!row.store_id || row.store_id === line.store?.id) return {};
  return { store: { id: row.store_id, name: row.store_name, website: siteLink(row.store_website) }, url: null };
}

// The store's answer for each store's lines in the office's cart, by store: `rows` are those Order would send.
async function readQuotes({ groups, now }) {
  if (!groups.length) return [];
  const [rows, spentCents] = await Promise.all([db('product_restock_requests').whereIn('id', groups.flatMap(({ lines }) => lines.map((line) => line.requestId))).select('id', 'requested_quantity', 'metadata'), monthlySpentCents(db, { now })]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const blocked = overLimit(caps(), spentCents);
  return groups.map(({ key, lines }) => [key, quoteView(lines.map((line) => byId.get(line.requestId)).filter(Boolean), { names: new Map(lines.map((line) => [line.requestId, line.name])), blocked, now })]).filter(([, quote]) => quote);
}
const groupedBy = (lines, keyOf) => [...new Set(lines.map(keyOf))].map((key) => ({ key, lines: lines.filter((line) => keyOf(line) === key) }));

/** What the office bought from the carts, a technician's too (`forName`), and has not received (shown even when switched off), and the stores Order works for. */
async function readOfficeOrders({ lines, now = new Date() }) {
  const sent = () => requests(db).whereIn('prr.status', LIVE_RESTOCK_STATUSES).where('prr.source', SOURCE_CART_ORDER);
  const storeIds = officeCartOrdersLive() ? [...new Set(lines.map((line) => line.store?.id).filter(Boolean))] : [];
  const [sentLines, rows, able, mac] = await Promise.all([
    readCartLines(sent(), { now }),
    sent().leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id')
      .leftJoin('vendors as v', db.raw("v.id::text = coalesce(vo.vendor_id::text, prr.metadata->>'vendorId')"))
      .select(db.raw('v.id::text as store_id'), 'v.name as store_name', 'v.website as store_website', 'prr.id', 'prr.status', 'prr.metadata', 'prr.created_by_name', 'vo.status as vo_status', 'vo.error as vo_error', 'vo.placed_at', 'vo.amount_cents', 'vo.external_order_number'),
    Promise.all(storeIds.map((id) => canAutoOrder({ vendorId: id, adapters: cartAdapters() }))),
    macTrouble(now),
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const orderStores = storeIds.filter((_, i) => able[i]);
  const orderable = lines.filter((line) => isBuyable(line) && orderStores.includes(line.store.id));
  return {
    mac,
    orderStores,
    quotes: Object.fromEntries(await readQuotes({ groups: groupedBy(orderable, (line) => line.store.id), now })),
    pickup: await readPickup(orderStores),
    sent: sentLines.filter((line) => byId.has(line.requestId)).map((line) => {
      const row = byId.get(line.requestId);
      return { ...line, ...sentStore(line, row), ...sentState(row, now), branch: branchOf(row), forName: restockMeta(row.metadata).cart.office ? null : row.created_by_name, orderNumber: row.external_order_number || null, paidCents: row.placed_at ? row.amount_cents : null };
    }),
  };
}

// One alert covers everything a technician sent at once: it closes with the last of its lines. The alerts are locked first,
// so two decisions at the same time never each leave it to the other.
async function closeDecidedAlerts(trx, ids, resolution) {
  const alerts = await trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("starts_with(metadata->>'dedupeKey', 'tech-cart:')")
    .whereRaw("jsonb_exists_any(metadata->'restockRequestIds', ?::text[])", [ids])
    .orderBy('id').forUpdate().select('id', 'metadata');
  const linesOf = (alert) => restockMeta(alert.metadata).restockRequestIds;
  const others = alerts.flatMap(linesOf).filter((id) => !ids.includes(id));
  const waiting = new Set(await asked(inCart(requests(trx))).whereIn('prr.id', others).pluck('prr.id'));
  const done = alerts.filter((alert) => !linesOf(alert).some((id) => waiting.has(id))).map((alert) => alert.id);
  await require('../admin-alert-episodes').closeAdminAlertIds(trx, done, 'restock_request_closed', { resolution });
}

/** The office's answer to what a technician asked. Approve asks the store again where the portal can order, and Buy follows. */
async function decideCart({ requestIds, approve, adminId, now = new Date() }) {
  const ids = [...new Set(requestIds)];
  const scope = (query) => asked(inCart(query));
  const lines = await priceShown({ ids, scope, now });
  const storeOrders = approve && await portalOrders(lines);
  return db.transaction(async (trx) => {
    const shown = await lockShown(trx, { lines, scope });
    await lockProducts(trx, lines);
    if (!approve) {
      await closeDecidedAlerts(trx, ids, 'Declined');
      await closeStoppedAlerts(trx, ids);
      await trx('product_restock_requests').whereIn('id', ids).update({ status: 'cancelled', closed_by: adminId, closed_at: now, updated_at: now });
      return { state: 'declined' };
    }
    if (storeOrders && shown.lines.every(isBuyable) && !(await comingFrom(trx, shown.lines, { decidedOnly: true })).size) {
      const branches = [...new Set([...shown.rowOf.values()].map((row) => restockMeta(row.metadata).branchStoreId || null))];
      if (branches.length > 1) throw refuse('These are for two branches. Take them one at a time.', 'one_branch', 400);
      // The branch the technician picked is never swapped for the usual one because the list of branches changed.
      if (branches[0] && !branchName(branches[0])) throw refuse('The branch they picked is not set up now. Nothing was ordered.', 'branch_unknown');
      await askStore(trx, shown, branches[0]);
      return { state: 'checking' };
    }
    await closeDecidedAlerts(trx, ids, 'Approved');
    await save(trx, shown, (line) => approvedCart(adminId, line.costCents || 0), 'tech_order_ask');
    return { state: 'approved' };
  });
}

const withState = (lines, rows) => {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return lines.map((line) => {
    const row = byId.get(line.requestId);
    const state = (mayHaveIt(row) && 'check') || (row.status === 'ordered' && 'ordered') || restockMeta(row.metadata).cart?.state || null;
    return { ...line, state, branch: branchOf(row), techId: String(row.created_by || ''), techName: row.created_by_name, askKey: restockMeta(row.metadata).quote?.id || null, askedAt: restockMeta(row.metadata).cart?.at || null };
  });
};

// What a technician sees of a line: never a price, a total or what is left, because costs stay with the office.
const forTech = ({ requestId, productId, name, order, store, amountText, state, branch }) => ({ requestId, productId, name, order, store: store && { id: store.id, name: store.name, website: store.website }, amountText, state, branch });

/** The technician's own cart. On a line not sent yet, `why` is the reason its store's button says Ask (null: Order). */
async function readTechCart({ techId, now = new Date() }) {
  const mine = () => notOffice(requests(db)).where('prr.created_by', techId).whereIn('prr.status', LIVE_RESTOCK_STATUSES)
    // Approved and bought by the office (tech_order_ask with a cart decision) stays in view until it arrives.
    .whereRaw("(prr.source IN (?, ?) OR prr.metadata->'cart'->>'state' = 'approved')", [SOURCE_TECH_CART, SOURCE_CART_ORDER]);
  const viewer = { isAdmin: false, actorId: techId };
  const [lines, rows, spent] = await Promise.all([readCartLines(mine(), { now, viewer }), mine().leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id').select('prr.*', 'vo.status as vo_status', 'vo.error as vo_error', 'vo.placed_at'), spentThisWeek(db, { techId, now })]);
  const known = new Set(rows.map((row) => row.id));
  const mineNow = withState(lines.filter((line) => known.has(line.requestId)), rows);
  const storeIds = [...new Set(lines.map((line) => line.store?.id).filter(Boolean))];
  const orders = new Map(await Promise.all(storeIds.map(async (id) => [id, await canAutoOrder({ vendorId: id, adapters: cartAdapters() })])));
  const coming = await comingFrom(db, mineNow);
  const tech = await db('technicians').where({ id: techId }).first('supply_store');
  return {
    readAt: now.toISOString(),
    pickup: await readPickup(storeIds.filter((id) => orders.get(id)), { supplyStore: tech?.supply_store }),
    lines: mineNow.map((line) => {
      const group = mineNow.filter((other) => !other.state && other.store?.id === line.store?.id);
      return { ...forTech(line), why: line.state ? null : whyAsk({ lines: group, spent: spent.get(String(techId)) || 0, storeOrders: orders.get(line.store?.id) === true, coming }) };
    }),
  };
}

/** What waits for the office, and what each technician spent this week. `coming`: the product is already being bought for someone. */
async function readOfficeApprovals({ now = new Date() } = {}) {
  const waiting = () => asked(inCart(requests(db)));
  const [lines, rows, spent] = await Promise.all([readCartLines(waiting(), { now }), waiting().select('prr.*'), spentThisWeek(db, { now })]);
  const coming = await comingFrom(db, lines, { decidedOnly: true });
  const names = spent.size ? await db('technicians').whereIn('id', [...spent.keys()]).select('id', 'name') : [];
  const known = new Set(rows.map((row) => row.id));
  const storeIds = [...new Set(lines.map((line) => line.store?.id).filter(Boolean))];
  const able = new Map(await Promise.all(storeIds.map(async (id) => [id, await canAutoOrder({ vendorId: id, adapters: cartAdapters() })])));
  const all = withState(lines.filter((line) => known.has(line.requestId)), rows).map((line) => ({ ...line, coming: coming.has(line.productId) }));
  // Where the portal cannot order (any more), or one product of the ask is already being bought, Buy would be refused: the
  // whole ask gets Approve instead, and the office buys by hand.
  const refused = new Set(all.filter((line) => line.coming || !able.get(line.store?.id)).map((line) => line.askKey));
  const waits = all.map((line) => ({ ...line, askKey: refused.has(line.askKey) ? null : line.askKey }));
  return {
    limitCents: WEEK_LIMIT_CENTS, asked: waits,
    // By `askKey`: each Ask is its own store order.
    quotes: Object.fromEntries(await readQuotes({ groups: groupedBy(waits.filter((line) => line.askKey), (line) => line.askKey), now })),
    spent: names.map((tech) => ({ techId: String(tech.id), name: tech.name, cents: spent.get(String(tech.id)) })).sort((a, b) => b.cents - a.cents),
  };
}

/** A technician's minus and plus on a line still in their own cart. Zero takes it off. */
async function changeTechLine({ requestId, techId, count, sizeKey, expectedQuantity }) {
  // Checked on the locked row: a change that crosses their own Order never touches what the office was asked.
  const assertRequest = (row) => {
    const own = row.status === 'open' && row.source === SOURCE_TECH_CART && String(row.created_by) === String(techId) && !restockMeta(row.metadata).cart?.state;
    if (!own) throw refuse('The cart changed. Check it and try again.', 'cart_changed');
  };
  const operations = require('../inventory-operations');
  const { request } = count === 0
    ? await operations.updateRestockRequest(requestId, { action: 'cancel', expectedQuantity }, { actorId: techId, assertRequest })
    : await operations.changeRestockCount(requestId, { count, sizeKey, expectedQuantity }, { actorId: techId, isAdmin: false, assertRequest });
  const { id, status, source, unit, requested_quantity: quantity, updated_at: updatedAt } = request;
  return { request: { id, status, source, unit, requested_quantity: quantity, updated_at: updatedAt } };
}

const anyCartOrdersLive = () => officeCartOrdersLive() || techCartOrdersLive();

module.exports = { anyCartOrdersLive, SOURCE_TECH_CART, WEEK_LIMIT_CENTS, techCartOrdersLive, officeCartOrdersLive, orderCart, orderOfficeCart, buyQuote, portalOrderIds, readOfficeOrders, waitingCartOrders, ORDER_CHANNEL, LISTENER_JOB, decideCart, readTechCart, readOfficeApprovals, changeTechLine, whyAsk };
