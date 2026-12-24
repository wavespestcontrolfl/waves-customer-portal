/**
 * purchase-receipts/receipt-processor.js — turns one purchase line (an
 * Amazon delivery item, a SiteOne invoice line) into a purchase_receipt_lines
 * row and, when it resolves cleanly, a stock movement through the EXISTING
 * adjustStock path (inventory-operations.js), never raw SQL. Each vendor
 * writes under its own movement source (SOURCES).
 *
 * Stock only, with ONE narrow exception. This lane does not close, receive
 * or otherwise write a product_restock_requests row: three audit rounds each
 * found a new way an automatic close could pick the wrong request (vendor
 * guess, then order number, then a lock race with a manual receipt), so it
 * was removed. When the product has a live (open|ordered) request, the
 * logged bell says so and a person decides.
 * The exception (siteone-request-close.js): a logged SiteOne line closes the
 * request the auto-order robot itself placed from SiteOne, and only when the
 * invoice's printed PO equals the PO the robot typed into that order, the
 * product has exactly one live request, that request is 'ordered' from the
 * auto-reorder sweep with a placed SiteOne ledger row dated before the
 * invoice email, and the line covers the quantity the ledger recorded as
 * dispatched. It is safe because no guess is left: the PO names the order,
 * so an unrelated invoice of the same product never closes it. The close
 * adds no second stock movement (this line's movement already did). When a
 * manual action holds that request, the line's transaction rolls back and
 * the next sweep retries it, so the same delivery is never added twice.
 * Without the exception the request would stay live forever and block every
 * later automatic request for the product.
 * The second exception (order-list-close.js, owner 2026-12-21): a line on
 * the shared order list comes off when SiteOne invoices dated since the ask
 * cover the amount asked for. It guesses no order either: the list is by
 * product, so any purchase of the product is the purchase asked for.
 * Everything else stays with a person.
 *
 * Title sizing is exception-based. A line auto-logs only when its title
 * carries exactly one readable size that agrees with the catalog container,
 * plus at most one recognized pack marker ("2 x 78 oz", "(Pack of 2)",
 * "2-Pack", "Case of 2", "Set of 2"). A title with no readable size logs
 * from container_size alone only on an exact product_aliases match (the
 * owner vetted that exact title); on a name-containment match it is held,
 * so a size spelled in a unit this parser doesn't know is never read as
 * "no size". Any other pack or count wording, two different sizes, or a
 * size that disagrees with the container is 'size_mismatch' — held for a
 * person (sweep.js rings a bell), never a guessed amount.
 *
 * A SiteOne line whose title names no product is matched by the item number
 * its invoice prints (product-matcher.js matchSiteOneItemNumber). Its size
 * must still agree with the catalog; a product counted in pieces takes one
 * piece per unit invoiced, only when the container is one piece or the title
 * says "each" (countPerItem). A size that doesn't check out is held for a
 * person, never handed to the inventory agent, which reads titles alone.
 *
 * Idempotency: purchase_receipt_lines is UNIQUE (vendor, order_number,
 * shipment_key, line_no) — shipment_key because one order can arrive as
 * several Delivered emails with the same Order #. Every line runs in ONE
 * transaction: the product-row lock and a second classification under it
 * (so a catalog edit that committed meanwhile is what counts), the claim
 * insert, the duplicate check, adjustStock (options.trx), the movement_id
 * update and the line's bell (the caller's ringBell, which writes the
 * notification on the same transaction). A failure anywhere — a bell that
 * can't be saved included — rolls it all back, and the next sweep retries
 * the line from scratch. The claim's ON CONFLICT DO NOTHING is the
 * at-most-once guard against a concurrent run.
 *
 * A caller can hold every line matched to a product under another status
 * (holdAs) — an Amazon email with no readable "Order #" ('no_order_number',
 * keyed under order_number 'unknown'), a SiteOne return ('returned') or an
 * invoice line that can't be trusted ('unverified') — so its bell carries
 * the right instruction even when sizing failed too, and it never moves
 * stock. Unmatched lines stay 'unmatched'.
 *
 * A shipment or invoice already handed to a person is never auto-logged
 * afterwards, or the box would be counted twice: an itemless Delivered email
 * ('no_items') or one with no readable Order # ('no_order_number') followed
 * by a readable email for the same shipment, a shipment whose Delivered
 * email never came ('no_delivery_email', undelivered-shipments.js), or a
 * SiteOne invoice with an 'unreadable' placeholder whose lines were read
 * later. Every writer of a shipment's lines takes the same per-shipment
 * advisory lock (lockShipment), and the hand-off is checked under it.
 *
 * Duplicate-receipt guard: the claim only catches the SAME email twice. If
 * staff already put the box on the shelf by hand, the line is held as
 * 'possible_duplicate' (no movement) when the product has, since 48h before
 * the email's received_at, a 'restock' movement from any other source or a
 * 'correction' that raised the count; or any 'correction' at or after
 * received_at (a count taken once the box had landed already includes it).
 * A raised count before the email is a purchase entered by hand ahead of
 * it: SiteOne emails its invoice minutes after checkout, so a bottle set on
 * the shelf at the counter is on the ledger first. A count that lowered
 * stock before received_at never holds: routine counts that settle usage
 * precede that day's deliveries.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { gateEnvValue } = require('../../config/feature-gates');
const { matchTitleToProduct, matchTitleInCatalog, matchSiteOneItemNumber } = require('./product-matcher');
const { parsePackSize, parsePackCount, countUnitsCompatible } = require('../product-costing');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('../inventory-units');
const { LIVE_RESTOCK_STATUSES, exceptDrafts } = require('../procurement/live-restock-request');
const { adjustStock } = require('../inventory-operations');
const { closeRequestCoveredByLine } = require('./siteone-request-close');
const { settleOrderListLine } = require('./order-list-close');
const { VENDOR: SITEONE_VENDOR, queuedLineAttribution } = require('./siteone-invoices');
const { resolveSiteOneTechnician } = require('./siteone-tech-attribution');

// GATE_INVENTORY_AGENT (inventory-agent.js): read at call time here too, so
// a flip needs no redeploy. Off, these three statuses are held for a
// person exactly as before this lane existed.
const AGENT_GATE = 'GATE_INVENTORY_AGENT';
const AGENT_HANDOFF_STATUSES = ['unmatched', 'needs_size', 'size_mismatch'];
// Only Amazon and SiteOne hand unresolved lines to the paid inventory agent;
// additional vendors stay deterministic + manual review ($0 extra API spend).
const AGENT_HANDOFF_VENDORS = new Set(['amazon', 'siteone']);

// Vendor -> the product_inventory_movements.metadata.source its restocks carry.
const SOURCES = {
  amazon: 'amazon_delivery',
  siteone: 'siteone_invoice',
  domyown: 'domyown_shipment',
  gemplers: 'gemplers_shipment',
  homedepot: 'homedepot_delivery',
  sprayerdepot: 'sprayerdepot_shipment',
  stickermule: 'stickermule_delivery',
  tipco: 'tipco_delivery',
};
const DUPLICATE_RESTOCK_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const UNKNOWN_ORDER = 'unknown';
const HANDED_TO_PERSON = Object.freeze({ skipped: true, reason: 'asked_to_log_by_hand' });
// Rows that asked a person to log a whole shipment or invoice by hand (see
// the header). A placeholder stands in for every line of its email, so it
// stops that email's own later lines too; the others stop only other emails
// for the shipment, so the rest of their own email is still recorded.
const PLACEHOLDER_HAND_OFFS = ['no_items', 'unreadable'];
const HANDED_OFF_STATUSES = [...PLACEHOLDER_HAND_OFFS, 'no_order_number', 'no_delivery_email'];
const ALREADY_PROCESSED = Object.freeze({ skipped: true, reason: 'already_processed' });

// Within 1% (min 0.01 unit) counts as agreement — the rounding slack the
// pack-size text elsewhere in this codebase already tolerates.
function sizesAgree(amount, reference) {
  return Math.abs(amount - reference) <= Math.max(0.01, Math.abs(reference) * 0.01);
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

// The pack markers this lane counts, found anywhere in the title.
// parsePackSize (product-costing.js) reads a multiplier only at the very
// START of its input, because its callers pass bare pack-size text; an
// Amazon title leads with the product name. The matched marker is stripped
// before sizing, so its count is applied exactly once.
const MULTIPACK_PATTERNS = [
  /(\d+)\s*[x×]\s*(?=\d)/i, // "2 x 78 oz", "2×78 oz"
  /pack\s+of\s+(\d+)/i, // "(Pack of 2)"
  /(\d+)\s*-?\s*pack\b/i, // "2-Pack", "2 Pack"
  /case\s+of\s+(\d+)/i, // "Case of 12"
  /set\s+of\s+(\d+)/i, // "Set of 4"
];

// Pack or count wording left over once a recognized marker (if any) is
// stripped: "Twin Pack", "Pack of Two", "2 Count", "2ct", "78 oz x 2",
// "(2) jugs", a second marker. The title claims a unit count this lane
// can't read, so the line goes to a person.
// A SiteOne line's unit of measure other than EA (each) — "UOM:CS" is a
// case — is the same kind of claim. BG (bag) is not one: sweep.js's
// siteOneHold lets a BG line through only when its title names one bag, and
// holds every other, so a "UOM:BG" that reaches sizing counts containers.
const PACK_CLAIM_RE = /(?:\b|(?<=\d))(?:packs?|pks?|count|ct|qty|twin|bundle|cases?|sets?)\b|(?:^|[^a-z])[x×]\s*\d|\d\s*[x×](?![a-z])|\(\s*\d+\s*\)|\buom:\s*(?!(?:ea|bg)\b)[a-z]+/i;

// Plural containers with no recognized marker ("2 Bottles", "4 tubes / 30
// g"): more than one unit, in a form this lane doesn't count.
const PLURAL_CONTAINER_RE = /(?:\b|(?<=\d))(?:bottles|jugs|tubes|bags|cans|pails|pouches|cartridges|pcs|pieces)\b/i;

// One "<number> <unit>" size claim: mixed number (1 1/2), fraction (1/2),
// decimal or integer, with the unit adjacent ("96oz"), spaced ("96 oz") or
// hyphenated ("2.5-Gallon"); an optional second word covers "fl oz". A
// number glued to a word on its left ("EC3") is part of a name, not a size.
const TITLE_SIZE_RE = /(?<![a-z\d./])(\d+\s+\d+\/\d+|\d+\/\d+|\d*\.\d+|\d+)[\s-]*([a-z]+)\.?(?:[\s.-]*([a-z]+)\.?)?/gi;

// Title unit spellings -> inventory-units.js units.
const SIZE_UNITS = [
  [/^(?:fl ?oz|fluid ?ounces?)$/, 'fl_oz'],
  [/^(?:oz|ozs|ounces?)$/, 'oz'],
  [/^(?:gal|gals|gallons?)$/, 'gal'],
  [/^(?:qt|qts|quarts?)$/, 'qt'],
  [/^(?:pt|pts|pints?)$/, 'pt'],
  [/^(?:lbs?|pounds?)$/, 'lb'],
  [/^(?:g|gm|gms|grams?)$/, 'g'], // SiteOne prints grams as "500 GM."
  [/^(?:kg|kilograms?)$/, 'kg'],
  [/^(?:ml|cc|millilit(?:er|re)s?)$/, 'ml'],
  [/^(?:l|ltrs?|lit(?:er|re)s?)$/, 'l'],
];

function sizeUnit(words) {
  const text = words.toLowerCase();
  return SIZE_UNITS.find(([pattern]) => pattern.test(text))?.[1] || null;
}

// "1 1/2" -> 1.5, "1/2" -> 0.5, "2.5" -> 2.5. A zero denominator yields a
// non-finite number, which convertInventoryQuantity rejects.
function parseSizeNumber(text) {
  const parts = text.trim().split(/\s+/);
  const [numerator, denominator] = parts.pop().split('/');
  const value = denominator === undefined ? Number(numerator) : Number(numerator) / Number(denominator);
  return parts.length ? Number(parts[0]) + value : value;
}

// A granular product's formulation code ("Dylox 6.2 G", "Merit 0.5 G": the
// percent of active ingredient, then G for granular) reads like a size in
// grams, and beside the real size ("30 LB. BAG") it made every such title
// two conflicting sizes. A bare
// "<number> G" is that code, not a size, only when all of these hold: the
// title says granular/granules, the number is under 100 (a percentage), and
// a LATER weight claim is at least 100 times bigger. "30 g ... 5 lb" (75x)
// and anything spelled "grams"/"gm" stay real sizes.
const GRANULAR_WORD_RE = /\bgranul(?:ar|es?)\b/i;
const FORMULATION_CODE_MIN_RATIO = 100;

function claimUnit(first, second) {
  return (second && sizeUnit(`${first} ${second}`)) || sizeUnit(first);
}

function isFormulationCode([, number, first, second], laterMatches) {
  if (first.toLowerCase() !== 'g' || claimUnit(first, second) !== 'g') return false;
  const percent = parseSizeNumber(number);
  if (!(percent > 0 && percent < 100)) return false;
  return laterMatches.some(([, laterNumber, laterFirst, laterSecond]) => {
    const unit = claimUnit(laterFirst, laterSecond);
    const grams = unit ? convertInventoryQuantity(parseSizeNumber(laterNumber), unit, 'g') : null;
    return grams != null && grams >= percent * FORMULATION_CODE_MIN_RATIO;
  });
}

// Every TITLE_SIZE_RE match in `text` that can be a size claim: all of them,
// minus a granular formulation code (above). The one list both this lane's
// titleSizes and inventory-agent.js's parsedSizeClaims read sizes from.
function sizeClaimMatches(text) {
  const title = String(text || '');
  const matches = [...title.matchAll(TITLE_SIZE_RE)];
  if (!GRANULAR_WORD_RE.test(title)) return matches;
  return matches.filter((match, index) => !isFormulationCode(match, matches.slice(index + 1)));
}

// Every size claim in `text`, converted to the container's unit and
// de-duplicated ("1 Gallon (128 fl oz)" is one size). null when a claim
// can't be converted to that unit, so it can't be checked at all.
function titleSizes(text, containerUnit) {
  const sizes = [];
  for (const [, number, first, second] of sizeClaimMatches(text)) {
    const unit = claimUnit(first, second);
    if (!unit) continue;
    const amount = convertInventoryQuantity(parseSizeNumber(number), unit, containerUnit);
    if (amount == null) return null;
    if (!sizes.some((size) => sizesAgree(amount, size))) sizes.push(amount);
  }
  return sizes;
}

function parseMultipack(title) {
  for (const pattern of MULTIPACK_PATTERNS) {
    const match = title.match(pattern);
    if (match && Number(match[1]) > 0) return { count: Number(match[1]), rest: title.replace(pattern, ' ') };
  }
  return null;
}

// How much product one ordered item carries, in the container's unit, or
// null when the title's own size/pack wording can't be squared with the
// catalog container. aliasMatch: the title is an owner-vetted alias, the
// one case where a title with no readable size may lean on container_size.
function amountPerItem(title, container, aliasMatch) {
  const multipack = parseMultipack(title);
  const rest = multipack ? multipack.rest : title;
  if (PACK_CLAIM_RE.test(rest) || (!multipack && PLURAL_CONTAINER_RE.test(rest))) return null;
  const sizes = titleSizes(rest, container.unit);
  if (!sizes || sizes.length > 1) return null;
  const [size] = sizes;
  if (size === undefined) return aliasMatch && !multipack ? container.amount : null;
  const count = multipack ? multipack.count : 1;
  // The title's per-unit size is one catalog container: the pack multiplies containers.
  if (sizesAgree(size, container.amount)) return count * container.amount;
  // The catalog container is already the whole pack.
  return multipack && sizesAgree(size * count, container.amount) ? container.amount : null;
}

// A title word that may hold several pieces, whatever unit the line is sold in.
const HOLDS_PIECES_RE = /\b(?:box|case|pack|bag|kit|carton|bundle|sleeve|tray|pail|bucket|set|pair|dozen)\b/i;

// How many pieces one invoiced unit of a counted product is: 1, or null when
// the title could mean a pack (any number of its own, or pack wording) or the
// catalog container is one (a box, a case).
function countPerItem(title, product) {
  if (normalizeInventoryUnit(product.inventory_unit) !== 'each') return null;
  if (PACK_CLAIM_RE.test(title) || PLURAL_CONTAINER_RE.test(title) || HOLDS_PIECES_RE.test(title) || /(?<![a-z\d])\d/i.test(title)) return null;
  const pack = parsePackCount(product.container_size);
  if (!pack || !countUnitsCompatible(pack.unit, 'each')) return null;
  return pack.count === 1 || /\beach\b/i.test(title) ? 1 : null;
}

async function matchItem(item, conn, catalog) {
  const byTitle = catalog ? matchTitleInCatalog(item.title, catalog) : await matchTitleToProduct(item.title, conn);
  if (byTitle.matched || byTitle.reason !== 'unmatched' || !item.itemNumber) return byTitle;
  const product = await matchSiteOneItemNumber(item, conn);
  return product ? { matched: true, product, matchType: 'item_number' } : byTitle;
}

// A line only its item number could match (matchItem), sized.
function classifyByItemNumber(item, product) {
  const title = String(item.title);
  const container = parsePackSize(product.container_size);
  const perItem = container ? amountPerItem(title, container, false) : countPerItem(title, product);
  if (perItem == null) return { status: 'size_mismatch', productId: product.id, product, byItemNumber: true };
  return { status: 'logged', productId: product.id, product, receivedQty: round4(item.quantity * perItem), receivedUnit: container ? container.unit : 'each' };
}

// Pure classification (match + sizing, no writes). Exported for unit tests.
// `catalog` (optional, a loadMatchCatalog snapshot): match against it
// instead of reading the database — the read-only replay passes the catalog
// plus the changes it has proposed so far.
async function classifyItem(item, conn = db, catalog = null) {
  const match = await matchItem(item, conn, catalog);
  if (!match.matched) return { status: 'unmatched', productId: null };
  const { product } = match;
  if (match.matchType === 'item_number') return classifyByItemNumber(item, product);
  const container = parsePackSize(product.container_size);
  if (!container) return { status: 'needs_size', productId: product.id, product };
  const perItem = amountPerItem(String(item.title), container, match.matchType === 'alias');
  if (perItem == null) return { status: 'size_mismatch', productId: product.id, product };
  return { status: 'logged', productId: product.id, product, receivedQty: round4(item.quantity * perItem), receivedUnit: container.unit };
}

// Insert-and-claim: the saved row, or null when a concurrent run already
// claimed this (vendor, order_number, shipment_key, line_no).
async function claimLine(conn, row) {
  const inserted = await conn('purchase_receipt_lines').insert(row)
    .onConflict(['vendor', 'order_number', 'shipment_key', 'line_no']).ignore().returning('*');
  return inserted?.length ? inserted[0] : null;
}

// Serializes every writer of one shipment's lines (a Delivered line, the
// undelivered alert, one invoice's lines) for the rest of the transaction.
function lockShipment(trx, vendor, shipmentKey) {
  return trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`purchase-receipt-shipment:${vendor}:${shipmentKey}`]);
}

// Has this shipment been handed to a person (see the header)? Call it under
// lockShipment. A placeholder hand-off stops every line of the shipment;
// the others stop only lines that came from a different email.
async function shipmentHandedOff(trx, vendor, shipmentKey, emailId) {
  const handOffs = await trx('purchase_receipt_lines').where({ vendor, shipment_key: shipmentKey })
    .whereIn('status', HANDED_OFF_STATUSES).select('status', 'email_id');
  return handedOffBy(handOffs, emailId);
}

// The rule itself, over a shipment's recorded { status, email_id } rows —
// shared with the read-only replay, which applies it to the lines it has
// recorded so far rather than to today's table.
function handedOffBy(rows, emailId) {
  return rows.some((row) => HANDED_OFF_STATUSES.includes(row.status)
    && (PLACEHOLDER_HAND_OFFS.includes(row.status) || row.email_id !== emailId));
}

// Classify, and for a line that would move stock, lock its product row and
// classify again under the lock: a container_size edit or a deactivation
// that committed after the first read is what counts.
async function classifyUnderLock(item, trx) {
  const first = await classifyItem(item, trx);
  if (first.status !== 'logged') return first;
  await trx('products_catalog').where({ id: first.productId }).forUpdate().first('id');
  const locked = await classifyItem(item, trx);
  // A different product matches now; its row isn't locked, so start over next sweep.
  if (locked.status === 'logged' && locked.productId !== first.productId) {
    throw new Error(`matched product changed while processing "${item.title}"; retrying next sweep`);
  }
  return locked;
}

// What a recorded line becomes, given its classification — the one
// decision processReceiptLine makes, pulled out so the read-only replay tool
// (ops/agents/inventory-agent-replay.js) hands the agent exactly the lines
// this lane would:
//   - a person-facing hold (holdAs: a return, an unverified invoice, …)
//     applies once a product matched; an unmatched held line keeps its own
//     classification, and carries the hold it would have had as
//     unmatchedHold so sweep.js can still ring for an unverified one (it
//     never reaches the agent, so nothing else would name it);
//   - otherwise, with the agent on, one of the three statuses it resolves
//     is handed off instead of held for a person: no bell (agent_pending
//     isn't in sweep.js's HELD_REASONS), no movement, product_id kept when
//     the matcher already found one (needs_size/size_mismatch). A holdAs or
//     forcedStatus line never is, even when its classification landed on
//     one of those three — those callers asked for a specific person-facing
//     hold, and the agent never overrides that. handoffFrom (the status the
//     line would have held under) rides along in agent_decision so a later
//     gate-off never strands it: inventory-agent.js's drainAgentQueue reads
//     it back, or restores 'unmatched' when it's missing (a defensive
//     default; every hand-off sets it);
//   - otherwise the classification itself.
function lineDisposition(found, { forcedStatus, holdAs } = {}, { agentOn = false } = {}) {
  if (holdAs && found.productId) return { status: holdAs, productId: found.productId, product: found.product };
  if (!forcedStatus && !holdAs && !found.byItemNumber && AGENT_HANDOFF_STATUSES.includes(found.status) && agentOn) {
    return { status: 'agent_pending', productId: found.productId, product: found.product, handoffFrom: found.status };
  }
  if (holdAs && !forcedStatus && found.status === 'unmatched') return { ...found, unmatchedHold: holdAs };
  return found;
}

/**
 * @param {{vendor, email, orderNumber, shipmentKey, item, lineNo, forcedStatus, holdAs, purchaseOrder, ringBell}} params
 *   vendor: a SOURCES key ('amazon' | 'siteone').
 *   orderNumber: may be null (no readable Order #) — keyed as 'unknown'.
 *   shipmentKey: Amazon's shipmentId (else the email's gmail_id / id), or
 *   the SiteOne invoice number.
 *   forcedStatus: a placeholder line with no matching or sizing at all —
 *   'no_items' (an itemless Delivered email), 'unreadable' (a SiteOne
 *   invoice never read into lines).
 *   holdAs: the status a line matched to a product is held under instead.
 *   purchaseOrder, purchasedOn: a SiteOne invoice's printed PO (siteone-request-close.js) and day (order-list-close.js); absent for every other caller.
 *   ringBell(outcome, trx): writes the line's bell on its transaction.
 * @returns one of (every recorded outcome carries lineId):
 *   { skipped: true, reason }                                    — nothing written
 *     (reason 'asked_to_log_by_hand': the shipment was handed to a person)
 *   { status: 'unmatched'|'size_mismatch'|'needs_size'|forcedStatus|holdAs, inserted: true, product }
 *   { status: 'possible_duplicate', product, receivedQty, receivedUnit }  — held, no movement
 *   { status: 'logged', product, receivedQty, receivedUnit, movement, hasOpenRestockRequest, closedRestockRequestId? }
 */
async function processReceiptLine({ vendor, email, orderNumber, shipmentKey, item, lineNo, forcedStatus, holdAs, purchaseOrder, purchasedOn, branchName, branchNumber, technicianId, ringBell = async () => {} }, conn = db) {
  if (!shipmentKey) {
    logger.warn(`[purchase-receipts] email ${email.id} line ${lineNo}: no shipment key, skipped`);
    return { skipped: true, reason: 'no_shipment_key' };
  }
  const key = { vendor, order_number: orderNumber || UNKNOWN_ORDER, shipment_key: shipmentKey, line_no: lineNo };
  if (await conn('purchase_receipt_lines').where(key).first('id')) return { ...ALREADY_PROCESSED };

  return conn.transaction(async (trx) => {
    await lockShipment(trx, vendor, shipmentKey);
    if (await shipmentHandedOff(trx, vendor, shipmentKey, email.id)) return { ...HANDED_TO_PERSON };
    const found = forcedStatus ? { status: forcedStatus, productId: null, product: null } : await classifyUnderLock(item, trx);
    const classified = lineDisposition(found, { forcedStatus, holdAs }, {
      agentOn: gateEnvValue(AGENT_GATE) && AGENT_HANDOFF_VENDORS.has(vendor),
    });
    const claim = await claimLine(trx, {
      ...key, email_id: email.id, raw_title: item.title, quantity: item.quantity, product_id: classified.productId,
      received_qty: classified.receivedQty ?? null, received_unit: classified.receivedUnit ?? null, status: classified.status,
      ...(classified.handoffFrom ? { agent_decision: { handoffFrom: classified.handoffFrom } } : {}),
    });
    if (!claim) return { ...ALREADY_PROCESSED };
    const outcome = classified.status === 'logged'
      ? await performLoggedMovement(trx, { vendor, claim, classified, orderNumber, email, item, purchaseOrder, purchasedOn, branchName, branchNumber, technicianId })
      : {
        status: classified.status, inserted: true, product: classified.product || null,
        ...(classified.unmatchedHold ? { unmatchedHold: classified.unmatchedHold } : {}),
      };
    await ringBell({ ...outcome, lineId: claim.id }, trx);
    return { ...outcome, lineId: claim.id };
  });
}

// A movement already on the ledger that may be this same box: since 48h
// before the email, a restock from any source but these automatic lanes (a
// hand entry, a received restock request) or a count that went up (a
// correction's quantity is its signed change); or any count/correction at
// or after it (see the header).
function findPossibleDuplicateMovement(trx, productId, receivedAt) {
  const received = new Date(receivedAt);
  const lookback = new Date(received.getTime() - DUPLICATE_RESTOCK_LOOKBACK_MS);
  return trx('product_inventory_movements')
    .where({ product_id: productId })
    .whereRaw("COALESCE(metadata ->> 'source', '') <> ?", [require('../trap-stock-usage').TRAPS_RETURNED_SOURCE])
    .where((either) => either
      .where((restock) => restock
        .where('movement_type', 'restock')
        .whereRaw(`COALESCE(metadata ->> 'source', '') NOT IN (${Object.values(SOURCES).map(() => '?').join(', ')})`, Object.values(SOURCES))
        .where('created_at', '>=', lookback))
      .orWhere((raised) => raised
        .where('movement_type', 'correction')
        .where('quantity', '>', 0)
        .where('created_at', '>=', lookback))
      .orWhere((correction) => correction
        .where('movement_type', 'correction')
        .where('created_at', '>=', received)))
    .first('id');
}

// The claimed 'logged' line's write, on the claim's own transaction. The
// product row is already locked (classifyUnderLock), so no manual
// adjustment commits between the duplicate check and the movement;
// adjustStock locks the same row again, which Postgres treats as a no-op.
async function performLoggedMovement(trx, { vendor, claim, classified, orderNumber, email, item, purchaseOrder, purchasedOn, branchName, branchNumber, technicianId }) {
  const { product, receivedQty, receivedUnit } = classified;
  if (await findPossibleDuplicateMovement(trx, classified.productId, email.received_at)) {
    await trx('purchase_receipt_lines').where({ id: claim.id }).update({ status: 'possible_duplicate' });
    return { status: 'possible_duplicate', product, receivedQty, receivedUnit };
  }

  let resolvedTechnicianId = technicianId ?? null;
  if (technicianId === undefined && vendor === SITEONE_VENDOR && (purchaseOrder || branchName || branchNumber)) {
    resolvedTechnicianId = await resolveSiteOneTechnician(
      { purchaseOrder, branchName, branchNumber, productId: classified.productId, email },
      trx,
    );
  }

  const result = await adjustStock(classified.productId, { movementType: 'restock', quantity: receivedQty, unit: receivedUnit },
    {
      source: SOURCES[vendor],
      extraMetadata: { orderNumber, emailId: email.id, rawTitle: item.title, ...(purchasedOn ? { purchasedOn } : {}) },
      trx,
      ...(resolvedTechnicianId ? { technicianId: resolvedTechnicianId } : {}),
    });
  await trx('purchase_receipt_lines').where({ id: claim.id }).update({ movement_id: result.movement.id });
  // The only request writes in this lane: the robot's own SiteOne request this line covers, else the order list's line.
  const closedRequestId = await closeRequestCoveredByLine(trx, {
    vendor, productId: classified.productId, product, email, orderNumber, lineNo: claim.line_no, movementId: result.movement.id, receivedQty, receivedUnit, purchaseOrder,
  });
  const settled = closedRequestId || (purchasedOn && await settleOrderListLine(trx, {
    productId: classified.productId, product, email, orderNumber, movementId: result.movement.id,
  }));
  // Otherwise read-only: the bell mentions a live request a person decides on.
  const liveRequest = settled ? null : await exceptDrafts(trx('product_restock_requests')
    .where({ product_id: classified.productId }).whereIn('status', LIVE_RESTOCK_STATUSES)).first('id');
  return {
    status: 'logged', product, receivedQty, receivedUnit, movement: result.movement, hasOpenRestockRequest: Boolean(liveRequest),
    ...(closedRequestId ? { closedRestockRequestId: closedRequestId } : {}),
  };
}

// A queued agent_pending line (inventory-agent.js) that THIS lane's own
// classifier now resolves — staff filled its container size, or an earlier
// line created the product or alias it names — posts through this lane's
// own path, never through the model: classify again under the product lock,
// stamp the line with the classifier's product and quantity, then
// performLoggedMovement (the duplicate check and adjustStock). The caller
// holds the line and shipment locks. Returns performLoggedMovement's outcome
// (logged or possible_duplicate), or null when the locked classification
// no longer logs (nothing written).
async function logQueuedLine(trx, { line, email }) {
  const item = { title: line.raw_title, quantity: Number(line.quantity) };
  const classified = await classifyUnderLock(item, trx);
  if (classified.status !== 'logged') return null;
  await trx('purchase_receipt_lines').where({ id: line.id }).update({
    status: 'logged', product_id: classified.productId, received_qty: classified.receivedQty, received_unit: classified.receivedUnit,
  });
  const orderNumber = line.order_number === UNKNOWN_ORDER ? null : line.order_number;
  // A SiteOne line keeps its invoice's printed PO, day and branch info (re-verified against the stored
  // invoice and this exact line), so a queued line that posts later can still close the request it
  // covers and carry deterministic tech attribution.
  const attribution = line.vendor === SITEONE_VENDOR
    ? await queuedLineAttribution(line, trx)
    : {};
  return performLoggedMovement(trx, {
    vendor: line.vendor,
    claim: line,
    classified,
    orderNumber,
    email,
    item,
    ...attribution,
  });
}

module.exports = {
  classifyItem, processReceiptLine, lineDisposition, logQueuedLine, lockShipment, shipmentHandedOff, handedOffBy, SOURCES, UNKNOWN_ORDER,
  findPossibleDuplicateMovement,
  // Title-size-claim and pack-marker parsing primitives, reused (not
  // duplicated) by inventory-agent.js's deterministic reading validation —
  // see this module's header for what each one does.
  TITLE_SIZE_RE,
  sizeClaimMatches, SIZE_UNITS, sizeUnit, parseSizeNumber, sizesAgree, round4,
  MULTIPACK_PATTERNS, parseMultipack, PACK_CLAIM_RE, PLURAL_CONTAINER_RE,
  AGENT_HANDOFF_STATUSES,
};
