// The Price Match week: what we overpay or pay more for, what the owner decided about it, and the Monday note that
// carries it. Reads invoices and saved prices; writes only the owner's own decisions. Sends nothing by itself.
const dbModule = require('../../models/db');
const { runInvoiceCheck } = require('./invoice-check');
const { runPriceWatch } = require('./price-watch');
const { latestStores } = require('./scan-runs');
const { loadProgramHistory } = require('../procurement/siteone-programs-check');
const { addETDays, etDateString } = require('../../utils/datetime-et');

const TABLE = 'price_match_list';
const LISTING = "(item_key, COALESCE(item_number, ''), COALESCE(size, ''))"; // one row each
const STATUSES = ['open', 'asked', 'bought', 'skipped', 'cleared'];
const LIVE = ['open', 'asked'];
const TOP_LINES = 5;
const TOP_MIN_YEARLY = 50;
const SKIP_DAYS = 90;

const number = (value) => (value == null ? null : Number(value));
const money = (value) => `$${Number(value).toFixed(2)}`;

function toRow(row) {
  return {
    id: row.id, key: row.item_key, name: row.name, itemNumber: row.item_number, size: row.size, status: row.status, seenPrice: number(row.seen_price),
    wantedPrice: number(row.wanted_price), wantedFrom: row.wanted_from, note: row.note, decidedAt: row.decided_at, actedAt: row.acted_at,
  };
}

// A decision keeps its finding off the week: a live one because it is on the list, a bought or skipped one for
// SKIP_DAYS, unless a later price is above the one of then. A cleared one is back at the wanted price: it stays off the
// same way, until a later price is above that. `seen` is the price of today: { price, on }.
function isSettled(seen, decision, since) {
  if (!decision) return false;
  if (LIVE.includes(decision.status)) return true;
  const cleared = decision.status === 'cleared';
  if (cleared && decision.wantedPrice == null) return false;
  const later = seen.on > etDateString(new Date(decision.decidedAt));
  const limit = cleared ? decision.wantedPrice : decision.seenPrice;
  return new Date(decision.decidedAt) >= since && !(later && limit != null && seen.price > limit);
}

// The container in a size (`generic|container`): a brand and its generic share it.
const containerIn = (size) => (size ? size.slice(size.indexOf('|') + 1) : null);

// Whether a row (a decision, a finding) is about an item: by SiteOne's number when both have it, else by product and size.
// One product has several sizes, and one number can be sold two ways (a single and a case), each with its own price. A row
// with a number and no size is about whatever has that number.
const sameItem = (row, item) => (row.itemNumber && item.itemNumber
  ? row.itemNumber === item.itemNumber && (!row.size || containerIn(row.size) === containerIn(item.size))
  : Boolean(row.key) && row.key === item.key && (row.size ?? null) === (item.size ?? null));
const findSame = (rows, item) => rows.find((row) => sameItem(row, item) && containerIn(row.size) === containerIn(item.size));
const findItem = (rows, item) => findSame(rows, item) || rows.find((row) => sameItem(row, item));

// SiteOne's price of today: not one read before we last bought the item.
const priceToday = (line) => (line && !(line.last?.on > line.readOn) ? line.price : null);

const only = (list) => (list.length === 1 ? list[0] : null);

// The listing of a bought item at SiteOne: the one whose last purchase is the item's.
const listingOf = (lines, { key, size, latest }) => only(lines.filter((line) => line.key === key && line.size === size && line.last?.on === latest.on && line.last.price === latest.price));

// SiteOne Partners points, with the day the monthly check read them (null when it kept an earlier reading).
const pointsOf = (snapshot) => (snapshot?.points?.available == null ? null
  : { available: snapshot.points.available, readOn: snapshot.takenAt && !snapshot.points.carriedForward ? etDateString(new Date(snapshot.takenAt)) : null });

// Saved by the list: only purchases of that size since he acted on the item, only from invoices, and each one once. The
// brand and its generic are one family. An item we never bought (`item:<number>`) has no earlier price to save on.
function savedByList(decisions, { savedByItem, familyOf }) {
  const acted = decisions.filter((row) => row.actedAt && familyOf.has(row.key))
    .map((row) => ({ family: familyOf.get(row.key), day: etDateString(new Date(row.actedAt)), size: containerIn(row.size) }));
  const counts = (family, bought) => acted.some((a) => a.family === family && a.day <= bought.on && (!a.size || a.size === bought.size));
  const saved = [...savedByItem].flatMap(([family, purchases]) => purchases.filter((bought) => counts(family, bought)));
  return Math.round(saved.reduce((sum, bought) => sum + bought.dollars, 0) * 100) / 100;
}

/** Everything the Price Match page and the Monday note show. */
async function loadWeek({ conn = dbModule, now = new Date(), days, scoreVendorRows } = {}) {
  const [check, watch, rows, history, stores] = await Promise.all([
    runInvoiceCheck({ conn, now, days, scoreVendorRows }), runPriceWatch({ conn, now }), conn(TABLE).orderBy('decided_at', 'desc').select('*'),
    loadProgramHistory(conn, { months: 1 }), latestStores({ conn, now }),
  ]);
  const { top, rest, checkItems, savedByItem, familyOf, items, ...totals } = check;
  const generics = await require('./generic-check').checkGenerics({ conn, now, items, scoreVendorRows }); // here: find-prices.js, which it asks, reads this file
  const decisions = rows.map(toRow);
  const since = addETDays(now, -SKIP_DAYS);
  // "Buy the generic" only for the very offer the check calls cheaper than its brand; else it is only a price to ask Mark for.
  const beatsBrand = ({ productId, best }) => generics.pairs.filter((pair) => pair.on && pair.generic === best.generic && [pair.brandId, pair.genericId].includes(productId))
    .flatMap((pair) => pair.cheaperOffers).some((offer) => offer.store === best.vendor && offer.url === best.url && offer.per === best.per && Math.abs(offer.rate - best.rate) < 1e-6);
  const isUnproven = (finding) => finding.best?.action === 'buy' && Boolean(finding.best.generic) && !beatsBrand(finding);
  const withListing = (found) => {
    const finding = isUnproven(found) ? { ...found, best: { ...found.best, action: 'ask_match' } } : found;
    const line = listingOf(watch.lines, finding);
    const priceNow = priceToday(line);
    return { ...finding, itemNumber: line?.itemNumber ?? null, priceNow, readOn: priceNow == null ? null : line.readOn, overQuote: priceNow != null && line.up.quote > 0 ? line.quote : null };
  };
  // Settled at what we last paid, and at what SiteOne asks since.
  const isDone = (finding) => [finding.latest, ...(finding.priceNow == null ? [] : [{ price: finding.priceNow, on: finding.readOn }])]
    .every((seen) => isSettled(seen, findItem(decisions, finding), since));
  const findings = [...top, ...rest].map(withListing).filter((finding) => !isDone(finding));
  const week = findings.filter((finding) => finding.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  // SiteOne's price of today for a decision: never one of another size, sold another way, or only on request.
  const lineOf = (row) => only(watch.lines.filter((line) => !line.byRequest && sameItem(row, line)));
  // The catalog product behind a list row, for its picture. One we have not bought in the last year has none.
  const productOf = new Map(items.map((item) => [item.key, item.productId]));
  const myList = decisions.filter((row) => LIVE.includes(row.status))
    .map((row) => ({ ...row, productId: productOf.get(row.key) ?? null, priceNow: priceToday(lineOf(row)), readOn: lineOf(row)?.readOn ?? null }));
  // What went up and is not said already: neither one of this week's items (which say a rise over Mark's price when they know
  // the listing) nor one he decided about.
  const said = (line) => week.some((finding) => sameItem(finding, line) && (finding.overQuote || !(line.up.quote > 0)));
  const isNews = (line) => !said(line) && !isSettled({ price: line.price, on: line.readOn }, findItem(decisions, line), since);
  return {
    ...totals, savedFromList: savedByList(decisions, { savedByItem, familyOf }), week, rest: findings.filter((finding) => !week.includes(finding)), checkItems, myList, generics,
    points: pointsOf(history[0]), stores,
    watch: {
      readOn: watch.readOn, read: watch.read, notRead: watch.notRead, endingSoon: watch.endingSoon,
      wentUp: watch.wentUp.filter(isNews),
    },
  };
}

/** One bought item as the list names it, with SiteOne's number and the higher of its price now and the last one paid. */
async function listEntry(item, items, { conn = dbModule, now = new Date() } = {}) {
  const line = listingOf((await runPriceWatch({ conn, now, items })).lines, item);
  return { key: item.key, size: item.size, itemNumber: line?.itemNumber ?? null, seenPrice: Math.max(item.latest.price, priceToday(line) ?? 0) };
}

const text = (value, max) => (value ? String(value).slice(0, max) : null);
const positive = (value) => (Number(value) > 0 ? Number(value) : null);

/** Saves what the owner decided about one item. Returns the saved row, or null when the request names no item or status. */
async function decide({ key, name, itemNumber, size, status, seenPrice, wantedPrice, wantedFrom, note }, { conn = dbModule, by = null, now = new Date() } = {}) {
  if (!key || !name || !STATUSES.includes(status)) return null;
  const row = {
    item_key: text(key, 300), name: text(name, 300), item_number: text(itemNumber, 60), size: text(size, 300), status,
    seen_price: positive(seenPrice), wanted_price: positive(wantedPrice), wanted_from: text(wantedFrom, 200),
    note: text(note, 1000), decided_by: by, decided_at: now, updated_at: now, acted_at: ['asked', 'bought'].includes(status) ? now : null,
  };
  const before = findSame((await conn(TABLE).orderBy('decided_at', 'desc').select('*')).map(toRow), toRow(row));
  const [saved] = before ? await replace(conn, before, row)
    : await conn(TABLE).insert(row).onConflict(conn.raw(LISTING)) // two taps at once are one row, with the first time he acted
      .merge({ ...row, acted_at: conn.raw('COALESCE(??, ?)', [`${TABLE}.acted_at`, row.acted_at]) }).returning('*');
  return toRow(saved);
}

// The new decision takes the old one's place, and keeps what it knew of the listing and the first time he acted.
function replace(conn, before, row) {
  return conn(TABLE).where({ id: before.id }).update({
    ...row, item_number: row.item_number ?? before.itemNumber, acted_at: conn.raw('COALESCE(acted_at, ?)', [row.acted_at]),
  }).returning('*');
}

/** Clears what is on the list for a price SiteOne shows again. Returns the rows cleared. */
async function clearMatched(week, { conn = dbModule, now = new Date() } = {}) {
  const matched = week.myList.filter((row) => row.wantedPrice != null && row.priceNow != null && row.priceNow <= row.wantedPrice
    && row.readOn >= etDateString(new Date(row.decidedAt)));
  const cleared = [];
  for (const row of matched) { // only the decision that was read: he may have changed it since
    const [name] = await conn(TABLE).where({ id: row.id, status: row.status, wanted_price: row.wantedPrice, decided_at: row.decidedAt })
      .update({ status: 'cleared', decided_at: now, updated_at: now }).returning('name');
    if (name) cleared.push(row);
  }
  return cleared;
}

const DO = { ask_match: 'Ask Mark to match it', check_item: 'Check that it is the same item' };
function findingText(finding) {
  const { best, latest, lowest, risePerUnit, overpaidPerUnit, yearlySaving } = finding;
  const parts = [`paid ${money(latest.price)}`];
  if (risePerUnit > 0) parts.push(`up from ${money(lowest.price)}`);
  if (finding.priceNow > latest.price || finding.overQuote) parts.push(`SiteOne asks ${money(finding.priceNow)} now${finding.overQuote ? `, over Mark's ${money(finding.overQuote.price)}` : ''}`);
  if (best && overpaidPerUnit > 0) {
    parts.push(`${best.generic || 'the same'} is ${money(best.price)} at ${best.vendor}${/estimate/i.test(best.shipping?.basis || '') ? ' (shipping is an estimate)' : ''}`);
  }
  return `${finding.name}: ${parts.join(', ')}. ${DO[best?.action] ? `${DO[best.action]}. ` : ''}About $${Math.round(yearlySaving)} a year`;
}

function watchText(line) {
  const parts = line.price == null ? [] : [`${money(line.price)} now`];
  if (line.last) parts.push(`last paid ${money(line.last.price)}`);
  if (line.up.first) parts.push(`first paid ${money(line.first.price)}`);
  if (line.quote) parts.push(`Mark's sheet ${money(line.quote.price)}${line.quote.expiresOn ? `, ${line.quote.ended ? 'ended' : 'ends'} ${line.quote.expiresOn}` : ''}`);
  return `${line.name}: ${parts.join(', ')}`;
}

function listText(row) {
  const wanted = row.wantedPrice != null ? `, wanted ${money(row.wantedPrice)}` : '';
  return `${row.name}: ${row.status === 'asked' ? 'asking Mark' : 'on your list'}${wanted}${row.priceNow != null ? `, SiteOne shows ${money(row.priceNow)}` : ''}`;
}

const priceText = ({ delivered, pack, store, rate, per }) => `${money(delivered)} for ${pack} at ${store} (${money(rate)} ${per === 'oz' ? 'an ounce' : 'each'})`;
const percent = (share) => `${Math.max(1, Math.round(Math.abs(share) * 100))}%`;

// Both answers (owner 2026-12-28), for what we bought. A pair the price speaks against is told whether we bought it or not.
function genericText({ brand, generic, on, verdict, brandPrice, genericPrice, lessPct }) {
  if (verdict === 'no_price') return `${generic}: not proven cheaper than ${brand}, no ${genericPrice ? `price for ${brand}` : 'price for it'}. Do not use it yet`;
  const prices = `${priceText(genericPrice)}, against ${priceText(brandPrice)}`;
  if (verdict === 'cheaper') return `${generic} is ${percent(lessPct)} cheaper than ${brand}: ${prices}${on ? '' : '. It is switched off: you can switch it back on'}`;
  return `${generic} is not cheaper than ${brand}: ${prices}. Do not use it`;
}
const isToTell = ({ bought, on, verdict }) => bought || (verdict !== 'no_price' && on !== (verdict === 'cheaper'));
const possibleText = ({ product, possible, price, possiblePrice, lessPct }) => `${possible} could stand in for ${product}, ${percent(lessPct)} less: ${priceText(possiblePrice)}, against ${priceText(price)}. Not approved`;
// A product we do not carry (new-products.js): what is the same, what EPA's record says of its label, and what nobody checked.
const foundText = ({ product, found, registration, price, foundPrice, lessPct, same, form, pests, places }) => `${found} (EPA ${registration}), which we do not carry, could stand in for ${product}, ${percent(lessPct)} less an ounce: `
  + `${priceText(foundPrice)}${foundPrice.estimated ? ', shipping is an estimate' : ''}, against ${priceText(price)}. Same ${same.toLowerCase()}, ${form}. `
  + `Its label names ${pests[0]} of the ${pests[1]} pests and ${places[0]} of the ${places[1]} places on ours. ${foundPrice.checkSeller ? 'We do not know this seller: check it first. ' : ''}The price is a lead, not proof. Florida registration not checked. Read its label rates first. Not approved`;

/** The Monday note, as plain lines. Empty when there is nothing to say. */
function noteLines(week, cleared = []) {
  const bought = (line) => line.boughtInYear > 0;
  const sections = [
    ['This week:', week.week.map(findingText)],
    ['Went up at SiteOne:', week.watch.wentUp.filter(bought).map(watchText)],
    ["Mark's price ends soon:", week.watch.endingSoon.map(watchText)],
    ['On your list:', week.myList.filter((row) => !cleared.some(({ id }) => id === row.id)).map(listText)],
    ['Back to the price you wanted:', cleared.map((row) => row.name)],
    ['Generics:', (week.generics?.pairs || []).filter(isToTell).map(genericText)],
    ['Possible new generics, for you to approve:', [...(week.generics?.possible || []).map(possibleText), ...(week.generics?.found || []).map(foundText)]],
  ].filter(([, lines]) => lines.length);
  if (!sections.length) return [];
  const share = week.overpaidPct == null ? '' : ` (${(week.overpaidPct * 100).toFixed(1)}%)`;
  return [
    `SiteOne invoices since ${week.from}: ${money(week.spent)} before tax, ${money(week.overpaid)}${share} over the best price we know.`,
    ...sections.flatMap(([title, lines]) => ['', title, ...lines]),
  ];
}

/** Clears matched items and returns the Monday note's lines. */
async function mondayNote({ conn = dbModule, now = new Date() } = {}) {
  const week = await loadWeek({ conn, now });
  return [...noteLines(week, await clearMatched(week, { conn, now })), ...await require('./saved-prices').savedPriceLines({ conn, now })];
}

module.exports = { loadWeek, listEntry, decide, clearMatched, mondayNote, noteLines, STATUSES };
