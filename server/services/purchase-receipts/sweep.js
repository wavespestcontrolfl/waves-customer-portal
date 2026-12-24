/**
 * purchase-receipts/sweep.js — purchase receipts → stock: Amazon "Delivered"
 * emails and SiteOne invoices.
 *
 * Gate: GATE_PURCHASE_RECEIPT_RESTOCK, read at call time (gateEnvValue) —
 * unset or any non-truthy value is the live kill switch.
 *
 * PURCHASE_RECEIPT_SINCE is a second, independent kill: an ISO-8601
 * timestamp WITH an explicit offset (`2026-09-26T05:49:45Z`), read by the
 * strict gateEnvTimestamp parser. Unset, offset-less (Railway would read it
 * as UTC), a bare date or unparseable all count as unset, and every entry
 * point does nothing. Set it to the last physical count so no purchase that
 * count already includes is replayed as a fresh restock.
 *
 * Authentication is a third, non-optional gate: from_address and subject
 * are attacker-typed text, so an email is only acted on when Gmail's
 * Authentication-Results show it authenticated as its sender's domain
 * (hasAlignedAuth — the same DKIM/SPF-alignment check auto-unsubscribe.js
 * and email-sync.js's customer bell use; see inbox-hygiene.js). A spoofed
 * receipt is refused before any purchase_receipt_lines row is written.
 *
 * Bells: a logged line rings only when an open restock request may cover it
 * ("Inventory — check the restock request for ..."); otherwise the stock
 * change is on its line and movement alone, and closeLoggedDeliveryBells
 * closes the plain "logged" rows an earlier version wrote. A line held for
 * a person — possible_duplicate, size_mismatch, needs_size,
 * no_order_number, returned, unverified, or a no_items / unreadable
 * placeholder — rings one saying why; that bell is the office's to-do.
 * unmatched lines (personal purchases, equipment) ring nothing. Each bell
 * is written on its line's own transaction
 * (receipt-processor.js), so a bell that can't be saved rolls the line back
 * and the next sweep retries it — never a silent stock change.
 *
 * Entry points:
 *   - processReceiptEmail(email): an Amazon Delivered email, called right
 *     after email-sync inserts a brand-new row (best-effort, fire-and-forget
 *     — see email-sync.js).
 *   - runPurchaseReceiptRestockSweep(): the scheduler's ~15-minute pass,
 *     scanning `emails` directly by from_address + subject (never by LLM
 *     classification, which can lag or misfire). It re-offers recent Amazon
 *     Delivered emails the hook missed (a restart mid-sync, the hook's own
 *     error swallow, a backfill), then flags Amazon shipments whose
 *     Delivered email never came (undelivered-shipments.js), then records
 *     SiteOne invoices (siteone-invoices.js; only here, since their lines
 *     come from the invoice pipeline's PDF read, after sync). It looks back
 *     at most SWEEP_LOOKBACK_MS (never before PURCHASE_RECEIPT_SINCE).
 */
const db = require('../../models/db');
const logger = require('../logger');
const { gateEnvValue, gateEnvTimestamp } = require('../../config/feature-gates');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { parseAmazonDeliveredEmail, isAmazonDeliveredEmail, AMAZON_DELIVERY_FROM } = require('./amazon-delivery-parser');
const {
  EXTRA_VENDOR_FROMS, EXTRA_VENDOR_CUTOFF, findExtraVendorSpec, isExtraVendorReceiptEmail,
} = require('./vendor-parsers');

const isReceiptTriggerEmail = (email) => isAmazonDeliveredEmail(email) || isExtraVendorReceiptEmail(email);
const { processReceiptLine, parseMultipack, PACK_CLAIM_RE } = require('./receipt-processor');
const { alertUndeliveredShipments, closeDeliveredUndeliveredBells } = require('./undelivered-shipments');
const siteOne = require('./siteone-invoices');
const { reconcileFailedLineAlert, failedLineEntry, failedEmailEntry, lineKey, emailKey } = require('./failed-lines-alert');
const { LIVE_RESTOCK_STATUSES, exceptDrafts } = require('../procurement/live-restock-request');
const { raiseAdminAlert, breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { raiserFor } = require('../admin-alert-injected');

const GATE = 'GATE_PURCHASE_RECEIPT_RESTOCK';
const SINCE_ENV = 'PURCHASE_RECEIPT_SINCE';
const INVENTORY_LINK = '/admin/inventory?tab=products';
const SWEEP_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const AMAZON = { vendor: 'amazon', noun: 'Amazon delivery', label: 'Amazon delivery' };

// Line status -> summary bucket. A result with no status (already
// processed, handed to a person) lands in alreadyProcessed.
const SUMMARY_BUCKETS = {
  logged: 'logged', possible_duplicate: 'possibleDuplicate', unmatched: 'unmatched',
  size_mismatch: 'sizeMismatch', needs_size: 'needsSize', no_items: 'noItems', no_order_number: 'noOrderNumber',
  returned: 'returned', unverified: 'unverified', unreadable: 'unreadable',
  // GATE_INVENTORY_AGENT hand-off (receipt-processor.js): queued for the
  // agent, not held for a person — no bell (not in HELD_REASONS below), so
  // it's its own bucket rather than counted as "held for a person" in
  // summarize()'s one log line.
  agent_pending: 'agentPending',
};

// Why a held line wasn't added — the second sentence of its bell.
const HELD_REASONS = {
  possible_duplicate: 'A manual restock or count was logged around the same time, so check the count.',
  size_mismatch: "The listing's size or pack count doesn't match the catalog container size, so log it by hand.",
  needs_size: 'The product has no container size in the catalog, so log it by hand.',
  no_items: "The email doesn't name the item. If it's stock, log it by hand.",
  no_order_number: "The email's order number couldn't be read, so log it by hand.",
  returned: "It's a return, so take it out of stock by hand.",
  unverified: "Its quantity, numbers or unit of measure couldn't be checked, so log it by hand.",
  unreadable: "The invoice couldn't be read. If it has stock, log it by hand.",
};

// The same reasons as one short sentence each: the bell's why (a headline's second line).
// HELD_REASONS stays the full text, carried in the bell's detail.
const HELD_WHY = {
  possible_duplicate: 'A manual restock or count was logged around then, so check the count.',
  size_mismatch: 'The listing size or pack count does not match the catalog, so log it by hand.',
  needs_size: 'The product has no container size in the catalog, so log it by hand.',
  no_items: 'The email does not name the item; if it is stock, log it by hand.',
  no_order_number: 'The order number could not be read, so log it by hand.',
  returned: 'It is a return, so take it out of stock by hand.',
  unverified: 'Its quantity or unit could not be checked, so log it by hand.',
  unreadable: 'The invoice could not be read; if it has stock, log it by hand.',
};

// What a person does for a held line, named for the receipt ("Amazon delivery", "SiteOne invoice").
function heldAction(status, noun) {
  if (status === 'possible_duplicate') return `check the count for the ${noun}`;
  if (status === 'returned') return `take the returned ${noun} out of stock`;
  return `log the ${noun} by hand`;
}
const HELD_DONE_WHEN = { possible_duplicate: 'count_checked', returned: 'stock_removed_by_hand' };
const heldDoneWhen = (status) => HELD_DONE_WHEN[status] || 'line_logged_by_hand';

// NOTE: the bucket is `alreadyProcessed`, never `skipped` — the whole-email
// early returns use `{ skipped: '<reason>' }` as their sentinel, and an
// array is always truthy, so runPurchaseReceiptRestockSweep's
// `if (result.skipped)` would swallow every processed email.
function emptySummary() {
  // failedLines: the lines in `errors` that threw, with what the failed-lines alert needs to carry them past the lookback.
  // settledLines: keys that got an outcome without throwing, the alert's only evidence that a failed one is resolved.
  const summary = { alreadyProcessed: [], errors: [], failedLines: [], settledLines: [] };
  for (const bucket of Object.values(SUMMARY_BUCKETS)) summary[bucket] = [];
  return summary;
}

// Counts for the scheduler's one log line.
function summarize(result) {
  const held = Object.values(SUMMARY_BUCKETS).filter((bucket) => !['logged', 'unmatched', 'agentPending'].includes(bucket))
    .reduce((sum, bucket) => sum + result[bucket].length, result.undelivered.length);
  return {
    logged: result.logged.length, held, errors: result.errors.length, agentPending: result.agentPending.length,
    unappliedFailedLines: result.unappliedFailedLines || 0,
  };
}

function displayUnit(unit) {
  return String(unit || '').replace(/_/g, ' ');
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

// The logged bell's warning when a live restock request may cover the
// delivery (shared with inventory-agent.js): "Close, already counted" is the
// stock-neutral close, since receiving the request would add this stock again.
// Cancel stays for an order the vendor really cancelled.
function openRestockRequestNote(productName) {
  return `A restock request for ${productName} is still open. If this delivery covers it, choose Close, already counted on the Order tab (or ask the Intelligence Bar to close it as already counted); receiving it would add the stock again. Cancel it only if the vendor cancelled the order.`;
}

// A logged line is information only: the stock change lives in
// purchase_receipt_lines and the stock movement, so it writes nothing (the
// FYI rule, docs/admin-notifications.md). Only a live restock request makes
// it actionable: close that request as already counted or the stock is added twice. Read-only
// note: this lane never writes a restock request (see receipt-processor.js's
// header); a person decides whether this delivery covers it.
const RESTOCK_HEADLINE_NAME_CHARS = 18;
const RESTOCK_WHY_NAME_CHARS = 30;

async function ringLoggedBell({ receipt, email, item, outcome, trx }) {
  if (!outcome.hasOpenRestockRequest) return;
  const unit = displayUnit(outcome.receivedUnit);
  const body = `${receipt.label} logged: ${outcome.product.name} +${outcome.receivedQty} ${unit} `
    + `(${item.quantity} × ${round(outcome.receivedQty / item.quantity)} ${unit}) ${openRestockRequestNote(outcome.product.name)}`;
  const named = `${receipt.noun} added ${cutAtWord(outcome.product.name, RESTOCK_WHY_NAME_CHARS)}; an open restock request may cover it.`;
  await raiseAdminAlert('inventory', {
    area: 'Inventory', action: `check the restock request for ${cutAtWord(outcome.product.name, RESTOCK_HEADLINE_NAME_CHARS)}`,
    // A product name can end a sentence or run long: name the delivery alone instead.
    why: named.length > MAX_WHY_CHARS || breaksAlertRules(named) ? `${receipt.noun} added stock; an open restock request may cover it.` : named,
    severity: 'needs-you', who: 'person', link: INVENTORY_LINK,
    subject: { type: 'check', id: `purchase-receipt:${outcome.lineId}` }, doneWhen: 'restock_request_closed',
  }, {
    bell: true,
    dedupeKey: `purchase-receipt:${outcome.lineId}`,
    trx,
    detail: body,
    metadata: { emailId: email.id, productId: outcome.product.id, receivedQty: outcome.receivedQty, receivedUnit: outcome.receivedUnit },
  });
}

// "SiteOne invoice N: Taurus SC ×1", an itemless Amazon email's subject
// ("Delivered: 1 Lawn & Garden item"), or the receipt alone.
function heldSubject({ receipt, item, outcome }) {
  if (outcome.product) return `${receipt.label}: ${outcome.product.name}${item.quantity ? ` ×${Math.abs(item.quantity)}` : ''}`;
  if (outcome.status === 'no_items') return `${receipt.label} "${item.title.replace(/^delivered:\s*/i, '')}"`;
  return receipt.label;
}

// A SiteOne line no catalog product matched AND whose quantity or unit
// couldn't be checked: it is neither held under a product nor handed to the
// inventory agent, so without this bell nobody hears of it (three bags of a
// stocked herbicide, a real SiteOne invoice). Raised through raiseAdminAlert
// (docs/admin-notifications.md); the whole title rides in `detail`.
const UNMATCHED_WHY_TAIL = 'matched no catalog product and its unit could not be checked.';
const UNMATCHED_TITLE_CHARS = 44;

function unmatchedUnverifiedWhy(receipt, item) {
  const quantity = item.quantity ? `${Math.abs(item.quantity)} × ` : '';
  const named = `${quantity}${cutAtWord(String(item.title || '').trim(), UNMATCHED_TITLE_CHARS)} ${UNMATCHED_WHY_TAIL}`;
  // A title can end a sentence ("50 LB. BAG") or run long: name the invoice instead.
  return named.length > MAX_WHY_CHARS || breaksAlertRules(named) ? `A line on ${receipt.label} ${UNMATCHED_WHY_TAIL}` : named;
}

async function ringUnmatchedUnverifiedBell({ receipt, email, item, outcome, trx }) {
  const quantity = item.quantity ? ` ×${Math.abs(item.quantity)}` : '';
  await raiseAdminAlert('inventory', {
    area: 'Inventory', action: `log a ${receipt.noun} line by hand`, why: unmatchedUnverifiedWhy(receipt, item),
    severity: 'needs-you', who: 'person', link: INVENTORY_LINK,
    subject: { type: 'check', id: `purchase-receipt:${outcome.lineId}` }, doneWhen: 'line_logged_by_hand',
  }, {
    bell: true,
    dedupeKey: `purchase-receipt:${outcome.lineId}`,
    trx,
    detail: `${receipt.label}: "${item.title}"${quantity} wasn't added. No catalog product matches it, and its quantity, numbers or unit of measure couldn't be checked. If it's stock, log it by hand.`,
    metadata: { emailId: email.id, productId: null, status: outcome.status, unmatchedHold: outcome.unmatchedHold },
  });
}

async function ringHeldBell(notifyAdmin, { receipt, email, item, outcome, trx }) {
  // Raised through raiseAdminAlert (alert step E2): same category, bell tag, dedupe key and link as before.
  // `notifyAdmin` is the injected old-shape notifier (tests); none means the real one.
  await raiserFor(notifyAdmin)('inventory', {
    area: 'Inventory',
    action: heldAction(outcome.status, receipt.noun),
    why: HELD_WHY[outcome.status],
    severity: 'needs-you',
    link: INVENTORY_LINK,
    subject: { type: 'check', id: `purchase-receipt:${outcome.lineId}` },
    doneWhen: heldDoneWhen(outcome.status),
    who: 'person',
  }, {
    bell: true,
    dedupeKey: `purchase-receipt:${outcome.lineId}`,
    trx,
    detail: `${heldSubject({ receipt, item, outcome })} wasn't added. ${HELD_REASONS[outcome.status]}`,
    metadata: { emailId: email.id, productId: outcome.product?.id || null, status: outcome.status },
  });
}

// The bell for one recorded line, on that line's transaction (notifyAdmin's
// trx option): a bell that can't be saved throws, rolling the line back.
function lineBell(notifyAdmin, receipt, email, item) {
  return async (outcome, trx) => {
    if (outcome.status === 'logged') await ringLoggedBell({ receipt, email, item, outcome, trx });
    else if (HELD_REASONS[outcome.status]) await ringHeldBell(notifyAdmin, { receipt, email, item, outcome, trx });
    // Non-Amazon vendors: an Amazon order is mostly not stock, so an unmatched
    // Amazon item stays silent; SiteOne and extra vendors ring for manual review.
    else if (receipt.vendor !== AMAZON.vendor && outcome.status === 'unmatched' && outcome.unmatchedHold === 'unverified') {
      await ringUnmatchedUnverifiedBell({ receipt, email, item, outcome, trx });
    }
  };
}

// One line -> one purchase_receipt_lines outcome (with its bell), filed into
// its summary bucket. A failure here is recorded and never stops the
// email's other lines; nothing of the failed line was committed, so the
// next sweep retries it.
async function recordLineOutcome({ receipt, email, orderNumber, shipmentKey, item, lineNo, forcedStatus, holdAs, purchaseOrder, purchasedOn, branchName, branchNumber, technicianId, notifyAdmin, summary }) {
  let outcome;
  try {
    outcome = await processReceiptLine({
      vendor: receipt.vendor, email, orderNumber, shipmentKey, item, lineNo, forcedStatus, holdAs, purchaseOrder, purchasedOn,
      ...(branchName !== undefined ? { branchName } : {}),
      ...(branchNumber !== undefined ? { branchNumber } : {}),
      ...(technicianId !== undefined ? { technicianId } : {}),
      ringBell: lineBell(notifyAdmin, receipt, email, item),
    });
  } catch (err) {
    logger.error(`[purchase-receipts] item "${item.title}" on email ${email.id} failed: ${err.message}`);
    summary.errors.push({ title: item.title, message: err.message });
    summary.failedLines.push(failedLineEntry({ receipt, email, orderNumber, shipmentKey, lineNo, item, err }));
    return;
  }
  summary.settledLines.push({ key: lineKey({ vendor: receipt.vendor, orderNumber, shipmentKey, lineNo }) });
  const bucket = SUMMARY_BUCKETS[outcome.status];
  if (!bucket) {
    summary.alreadyProcessed.push({ title: item.title, reason: outcome.reason || null });
    return;
  }
  summary[bucket].push({ title: item.title, productId: outcome.product?.id || null, receivedQty: outcome.receivedQty ?? null, receivedUnit: outcome.receivedUnit ?? null });
}

function authenticated(email, opts) {
  return hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address), opts);
}

const authenticatedStrict = (email) => authenticated(email, { strict: true });

async function fetchCompanionEmails(spec, email) {
  if (!spec.companion) return [];
  const receivedMs = new Date(email.received_at).getTime();
  const start = new Date(receivedMs - spec.companion.lookbackDays * 24 * 60 * 60 * 1000);
  const end = new Date(receivedMs + 5 * 60 * 1000);
  let q = db('emails')
    .select('id', 'gmail_id', 'from_address', 'subject', 'body_text', 'body_html', 'received_at', 'authentication_results')
    .whereIn(db.raw('LOWER(from_address)'), spec.companion.froms)
    .whereRaw('subject ILIKE ?', [spec.companion.subjectLike])
    .where('received_at', '>=', start)
    .where('received_at', '<=', end);
  const orderToken = spec.companion.extractOrderToken?.(email);
  if (orderToken) q = q.whereRaw('subject ILIKE ?', [`%${orderToken}%`]);
  const rows = await q.orderBy('received_at', 'desc').limit(200);
  return rows.filter(authenticatedStrict);
}

const BACKFILL_SKIPPED_ACTIONS = new Set(['backfill_skipped', 'stale_email_skipped']);
function checkReceiptPreflight(email) {
  if (!gateEnvValue(GATE)) return { skipped: 'gated' };
  if (BACKFILL_SKIPPED_ACTIONS.has(email?.auto_action)) return { skipped: 'backfill' };
  const since = gateEnvTimestamp(SINCE_ENV);
  if (!since) return { skipped: 'no_since' };
  const receivedAt = new Date(email.received_at);
  return receivedAt >= since ? { skipped: null, receivedAt } : { skipped: 'before_since' };
}
async function processReceiptEmail(email, { notify: notifyAdmin, companions } = {}) {
  const pre = checkReceiptPreflight(email);
  if (pre.skipped) return { skipped: pre.skipped };
  const { receivedAt } = pre;

  const amazonParsed = parseAmazonDeliveredEmail(email);
  const extraSpec = amazonParsed ? null : findExtraVendorSpec(email);
  if (!amazonParsed && !extraSpec) return { skipped: 'not_a_delivery_email' };

  if (extraSpec && !(receivedAt >= EXTRA_VENDOR_CUTOFF)) return { skipped: 'before_since' };

  // From/subject are spoofable; only an aligned SPF/DKIM pass for the
  // sender's domain earns any inventory write. Extra vendors always enforce
  // strict Authentication-Results parsing regardless of GATE_EMAIL_AUTH_STRICT.
  const isAuthed = extraSpec ? authenticatedStrict(email) : authenticated(email);
  if (!isAuthed) {
    logger.warn(`[purchase-receipts] email ${email.id} claims to be from ${email.from_address} but failed sender authentication — refusing to process`);
    return { skipped: 'unauthenticated' };
  }

  let receipt = AMAZON;
  let parsed = amazonParsed;
  if (extraSpec) {
    receipt = { vendor: extraSpec.vendor, noun: extraSpec.noun, label: extraSpec.label };
    const paired = companions !== undefined ? companions.filter(authenticatedStrict) : await fetchCompanionEmails(extraSpec, email);
    parsed = extraSpec.parse(email, paired);
  }

  const summary = emptySummary();
  const lines = amazonEmailLines(email, parsed);
  for (const [index, line] of lines.entries()) {
    await recordLineOutcome({
      ...line, receipt, email, orderNumber: parsed.orderNumber, shipmentKey: parsed.shipmentKey, lineNo: index + 1, notifyAdmin, summary,
    });
  }
  return summary;
}

// The lines one parsed Amazon Delivered email records, in order (line N is
// index N-1): each item through amazonLine, or — for an itemless "Delivered:
// N Lawn & Garden item(s)" email (see the parser's header) — one no_items
// placeholder titled with its subject. Shared with the read-only replay
// tool so it sees exactly these lines.
function amazonEmailLines(email, parsed) {
  return parsed.items.length
    ? parsed.items.map((item) => amazonLine(item, parsed.orderNumber))
    : [{ item: { title: email.subject, quantity: 1 }, forcedStatus: 'no_items' }];
}

// A stocked Amazon item is held rather than logged when its quantity was
// unreadable (recorded as 0, never guessed) or its email has no Order #.
function amazonLine(item, orderNumber) {
  if (item.quantity == null) return { item: { ...item, quantity: 0 }, holdAs: 'unverified' };
  return { item, holdAs: orderNumber ? undefined : 'no_order_number' };
}

// The invoices one SiteOne email records this pass, each with its lines: one,
// or every invoice of a combined billing email.
async function siteOneInvoiceLines(email, { now, since }) {
  if (!siteOne.isSiteOneInvoiceEmail(email) || !authenticated(email)) return [];
  const named = siteOne.emailInvoices(email);
  // An email that says it holds several invoices but names fewer than two was cut short: the ones it lost can't be
  // named, so it gets one bell of its own, even when the invoice it does name is already recorded.
  if (named.length < 2 && siteOne.isCombinedInvoiceEmail(email)) {
    return [{ invoice: { number: null, shipmentKey: email.gmail_id, problem: 'unreadable' }, lines: unreadableLines(email) }];
  }
  const found = [];
  for (const { number } of named) {
    const invoice = await oneInvoiceLines(email, number, { now, since });
    if (invoice) found.push(invoice);
  }
  return found;
}

const unreadableLines = (email) => [{ item: { title: email.subject, quantity: 1 }, lineNo: 1, forcedStatus: 'unreadable' }];

// One invoice's lines, or null for none this pass: still being read, already
// in the physical count (another copy came before the cutoff), or the other
// copy of an invoice already recorded.
async function oneInvoiceLines(email, number, { now, since }) {
  const invoice = await siteOne.readSiteOneInvoice(email, now, undefined, number);
  if (!invoice || invoice.pending) return null;
  if (await siteOne.copyReceivedBefore(invoice.number, since)) return null;
  // The store and billing emails carry the same invoice: the first handled
  // owns it. (A hand-off placeholder also stops this email's own later lines,
  // under the shipment lock in receipt-processor.js.)
  const otherCopy = await db('purchase_receipt_lines')
    .where({ vendor: siteOne.VENDOR, shipment_key: invoice.number }).whereNot({ email_id: email.id }).first('id');
  if (otherCopy) return null;
  if (invoice.problem === 'unreadable') {
    return { invoice, lines: unreadableLines(email) };
  }
  // A zero line (backordered, nothing shipped) has nothing to record — on an
  // invoice that reconciles. On one that doesn't, a 0 may be the misread, so
  // every line is recorded and a stocked one still gets its bell.
  const lines = invoice.lines.filter((line) => invoice.problem || line.quantity !== 0).map(({ title, quantity, lineNo, uom, itemNumber, unitPrice }) => ({
    item: { title, quantity, ...(itemNumber ? { itemNumber } : {}) },
    lineNo,
    holdAs: siteOneHold(invoice.problem, { quantity, uom, title, unitPrice }),
    purchaseOrder: invoice.purchaseOrder,
    purchasedOn: invoice.purchasedOn,
    branchName: invoice.branchName ?? null,
    branchNumber: invoice.branchNumber ?? null,
  }));
  return { invoice, lines };
}

// What a stocked SiteOne line is held as instead of moving stock, if
// anything: a return, or a line whose totals or unit (only EA — each — is a
// container count) can't be trusted. BG (bag) counts containers too, but
// only when the title itself names one bag ("... 50 LB. BAG") and carries no
// pack or count wording at all: the size it states is then that bag's. A
// "2-Pack 50 LB BAG" sold by the bag could be one bag or two per unit, so it
// is held like any other unit.
// A credit prints as a negative quantity, or as a positive one at a negative price
// (believed only when the invoice adds up).
function siteOneHold(problem, { quantity, uom, title, unitPrice }) {
  if (quantity < 0 || (!problem && unitPrice < 0)) return 'returned';
  return problem || !countsContainers(uom, title) ? 'unverified' : undefined;
}

function countsContainers(uom, title) {
  if (uom === 'EA') return true;
  const text = String(title || '');
  // A number right before the word ("2 BAG 50 LB BAG") is a bag count in a
  // form no parser here reads, singular or not.
  if (/\bbags\b/i.test(text) || /\d[\s-]*bag\b/i.test(text)) return false;
  return uom === 'BG' && /\bbag\b/i.test(text) && !parseMultipack(text) && !PACK_CLAIM_RE.test(text);
}

async function processSiteOneInvoices({ floor, since, now, notifyAdmin, totals }) {
  for (const email of await siteOne.findSiteOneInvoiceEmails(floor)) {
    let found;
    try {
      found = await siteOneInvoiceLines(email, { now, since });
    } catch (err) {
      // One invoice that can't be read never stops the others.
      logger.error(`[purchase-receipts] SiteOne invoice email ${email.id} failed: ${err.message}`);
      totals.errors.push({ title: email.subject, message: err.message, emailId: email.id });
      totals.failedLines.push({ ...failedEmailEntry({ vendor: siteOne.VENDOR, email }), emailId: email.id });
      continue;
    }
    // Read without throwing (even to "pending" or "another copy owns it"): an earlier failed read of this email is over.
    totals.settledLines.push({ key: emailKey(siteOne.VENDOR, email.id), emailId: email.id });
    for (const invoice of found) await recordInvoice(email, invoice, { notifyAdmin, totals });
  }
}

async function recordInvoice(email, { invoice, lines }, { notifyAdmin, totals }) {
  const receipt = { vendor: siteOne.VENDOR, noun: 'SiteOne invoice', label: `SiteOne invoice ${invoice.number || '(number not read)'}` };
  const summary = emptySummary();
  for (const line of lines) {
    await recordLineOutcome({ ...line, receipt, email, orderNumber: invoice.number, shipmentKey: invoice.number || invoice.shipmentKey, notifyAdmin, summary });
  }
  for (const [bucket, rows] of Object.entries(summary)) totals[bucket].push(...rows.map((row) => ({ ...row, emailId: email.id })));
}

// The emitter clears its own rows (docs/admin-notifications.md): the logged
// bells an earlier version rang for every restock ("Amazon delivery logged:
// ...") are information only and never closed. Of the open ones, only a row
// that warns about a restock request stays, and only while that product still
// has a live request (the warning is in `detail` once the brevity guard cut
// the body). `receivedQty` in metadata marks this bell: no held, unmatched or
// inventory-agent bell writes it. Failure is logged and never fails the sweep.
const RESTOCK_WARNING_RE = /A restock request for /;
const LOGGED_CLOSER = 'purchase-receipts';

async function closeLoggedDeliveryBells() {
  const { openToCloser, doneColumns } = require('../notification-service')._private;
  const open = await db('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", ['purchase-receipt:%'])
    .whereRaw("metadata->>'receivedQty' IS NOT NULL")
    .select('id', 'body', 'detail', db.raw("metadata->>'productId' AS product_id"), db.raw("metadata->>'doneWhen' AS done_when"));
  const warned = open.filter((row) => row.done_when === 'restock_request_closed' || RESTOCK_WARNING_RE.test(`${row.body} ${row.detail}`));
  const live = warned.length
    ? await exceptDrafts(db('product_restock_requests').whereIn('product_id', warned.map((row) => row.product_id)).whereIn('status', LIVE_RESTOCK_STATUSES)).distinct('product_id')
    : [];
  const stillLive = new Set(live.map((row) => String(row.product_id)));
  const groups = [
    ['Stock added automatically; nothing to do', open.filter((row) => !warned.includes(row))],
    ['The restock request is closed', warned.filter((row) => !stillLive.has(String(row.product_id)))],
  ];
  for (const [resolution, rows] of groups) {
    if (!rows.length) continue;
    await openToCloser(db('notifications').where({ recipient_type: 'admin' }).whereIn('id', rows.map((row) => row.id)), LOGGED_CLOSER)
      .update(doneColumns({ by: LOGGED_CLOSER, resolution, keepExisting: true, conn: db }));
  }
}

/**
 * The ~15-minute scheduler sweep (see the header). Idempotent: anything
 * already recorded contributes nothing new.
 */
async function runPurchaseReceiptRestockSweep({ notify: notifyAdmin } = {}) {
  if (!gateEnvValue(GATE)) return { skipped: 'gated' };
  const since = gateEnvTimestamp(SINCE_ENV);
  if (!since) return { skipped: 'no_since' };
  const now = Date.now();
  const floor = new Date(Math.max(since.getTime(), now - SWEEP_LOOKBACK_MS));

  const extraFloor = new Date(Math.max(floor.getTime(), EXTRA_VENDOR_CUTOFF.getTime()));
  const emails = await db('emails')
    .select('id', 'gmail_id', 'from_address', 'subject', 'body_text', 'body_html', 'received_at', 'authentication_results', 'auto_action')
    .where('received_at', '>=', floor)
    .whereRaw("COALESCE(auto_action, '') NOT IN ('backfill_skipped', 'stale_email_skipped')")
    .where((qb) => {
      qb.where((amazonQb) => {
        amazonQb.whereRaw('LOWER(from_address) = ?', [AMAZON_DELIVERY_FROM])
          .whereRaw('subject ILIKE ?', ['Delivered:%']);
      }).orWhere((extraQb) => {
        extraQb.whereIn(db.raw('LOWER(from_address)'), EXTRA_VENDOR_FROMS)
          .where('received_at', '>=', extraFloor);
      });
    })
    .orderBy('received_at', 'asc');

  const totals = { emailsScanned: emails.length, ...emptySummary() };
  for (const email of emails) {
    const result = await processReceiptEmail(email, { notify: notifyAdmin });
    // Only a whole-email string sentinel ('not_a_delivery_email' /
    // 'unauthenticated' / 'before_since') reaches here; a processed email's
    // summary has no `skipped` key.
    if (result.skipped) continue;
    for (const [bucket, rows] of Object.entries(result)) totals[bucket].push(...rows.map((row) => ({ ...row, emailId: email.id })));
  }
  // After the Delivered pass, so a delivery whose email did come is settled first.
  const { undelivered, errors } = await alertUndeliveredShipments({ since, now, notifyAdmin });
  totals.undelivered = undelivered;
  totals.errors.push(...errors);
  await processSiteOneInvoices({ floor, since, now, notifyAdmin, totals });
  await closeLoggedDeliveryBells().catch((err) => logger.warn(`[purchase-receipts] close pass failed: ${err.message}`));
  await closeDeliveredUndeliveredBells().catch((err) => logger.warn(`[purchase-receipts] undelivered close pass failed: ${err.message}`));
  // Last, after every line was recorded. job_health stays 'success' when single lines fail (the run worked), so the
  // alert carries them; if the alert cannot be saved the failures would be lost, so the error fails the run
  // (job_health 'failed' with last_error) and the next tick retries the lines and rewrites the alert.
  totals.unappliedFailedLines = await reconcileFailedLineAlert({ failed: totals.failedLines, settled: totals.settledLines, since });
  return totals;
}

module.exports = {
  processReceiptEmail, runPurchaseReceiptRestockSweep, summarize, openRestockRequestNote, isReceiptTriggerEmail,
  // Reused by inventory-agent.js's drainAgentQueue (never duplicated) — a
  // line the agent gate stranded is restored to the status it would have
  // held under without the agent, and rings the SAME "not added" bell text.
  HELD_REASONS, HELD_WHY, heldAction, heldDoneWhen,
  // The live lanes' own line builders, reused by the read-only replay tool
  // (ops/agents/inventory-agent-replay.js) so it replays exactly the lines
  // this sweep records — authentication, copy ownership, placeholders and
  // holds included — never a re-implementation of them.
  amazonEmailLines, siteOneInvoiceLines, authenticated,
  // The SiteOne line hold, reused by siteone-invoices.js queuedLineAttribution (a queued line's PO & branch).
  siteOneHold,
  // Whether one invoiced unit is one container, reused by price-scan/invoice-check.js.
  countsContainers,
};
