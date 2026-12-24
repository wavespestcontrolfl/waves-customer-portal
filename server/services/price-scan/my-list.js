// The Price Match week: what we overpay or pay more for, what the owner decided about it, and the Monday note that
// carries it. Reads invoices and saved prices; writes only the owner's own decisions. Sends nothing by itself.
const dbModule = require('../../models/db');
const { runInvoiceCheck } = require('./invoice-check');
const { runPriceWatch } = require('./price-watch');
const { loadProgramHistory } = require('../procurement/siteone-programs-check');
const { addETDays, etDateString } = require('../../utils/datetime-et');

const TABLE = 'price_match_list';
const STATUSES = ['open', 'asked', 'bought', 'skipped', 'cleared'];
const LIVE = ['open', 'asked'];
const TOP_LINES = 5;
const TOP_MIN_YEARLY = 50;
const SKIP_DAYS = 90;

const number = (value) => (value == null ? null : Number(value));
const money = (value) => `$${Number(value).toFixed(2)}`;

function toRow(row) {
  return {
    key: row.item_key, name: row.name, itemNumber: row.item_number, status: row.status, seenPrice: number(row.seen_price),
    wantedPrice: number(row.wanted_price), wantedFrom: row.wanted_from, note: row.note, decidedAt: row.decided_at, actedAt: row.acted_at,
  };
}

// A decision keeps its finding off the week: a live one because it is on the list, a bought or skipped one for
// SKIP_DAYS, unless we now pay more than we did then. A cleared one is back at the wanted price: it stays off the same
// way, until a later price is above that. `seen` is the price of today: { price, on }.
function isSettled(seen, decision, since) {
  if (!decision) return false;
  if (LIVE.includes(decision.status)) return true;
  const cleared = decision.status === 'cleared';
  if (cleared && decision.wantedPrice == null) return false;
  const later = !cleared || seen.on > etDateString(new Date(decision.decidedAt));
  const limit = cleared ? decision.wantedPrice : decision.seenPrice;
  return new Date(decision.decidedAt) >= since && !(later && limit != null && seen.price > limit);
}

// The decision about an item: by its key or by SiteOne's item number, never one about another size of it.
function decisionFinder(rows) {
  return (key, itemNumber) => rows.find((row) => (key && row.key === key && (!row.itemNumber || !itemNumber || row.itemNumber === itemNumber))
    || (itemNumber && row.itemNumber === itemNumber));
}

const only = (list) => (list.length === 1 ? list[0] : null);

// SiteOne Partners points, with the day the monthly check read them (null when it kept an earlier reading).
const pointsOf = (snapshot) => (snapshot?.points?.available == null ? null
  : { available: snapshot.points.available, readOn: snapshot.takenAt && !snapshot.points.carriedForward ? etDateString(new Date(snapshot.takenAt)) : null });

// Saved by the list: only purchases since he acted on the item, only from invoices, and each one once.
function savedByList(decisions, { savedByItem, familyOf, lineOf }) {
  const actedOn = new Map(); // family -> the first day he acted on the brand or its generic
  for (const row of decisions.filter((r) => r.actedAt)) {
    const family = familyOf.get(row.key) ?? familyOf.get(lineOf(row)?.key);
    const day = etDateString(new Date(row.actedAt));
    if (!(actedOn.get(family) <= day)) actedOn.set(family, day);
  }
  const saved = [...actedOn].flatMap(([family, day]) => (savedByItem.get(family) || []).filter((purchase) => purchase.on >= day));
  return Math.round(saved.reduce((sum, purchase) => sum + purchase.dollars, 0) * 100) / 100;
}

/** Everything the Price Match page and the Monday note show. */
async function loadWeek({ conn = dbModule, now = new Date(), days, scoreVendorRows } = {}) {
  const [check, watch, rows, history] = await Promise.all([
    runInvoiceCheck({ conn, now, days, scoreVendorRows }), runPriceWatch({ conn, now }), conn(TABLE).orderBy('decided_at', 'desc').select('*'),
    loadProgramHistory(conn, { months: 1 }),
  ]);
  const { top, rest, checkItems, savedByItem, familyOf, ...totals } = check;
  const decisions = rows.map(toRow);
  const decisionOf = decisionFinder(decisions);
  const since = addETDays(now, -SKIP_DAYS);
  // SiteOne's item number of a finding: the one listing whose last purchase is the finding's.
  const numberOf = ({ key, latest }) => only(watch.lines.filter((line) => line.key === key && line.last?.on === latest.on && line.last.price === latest.price))?.itemNumber ?? null;
  const all = [...top, ...rest].map((finding) => ({ ...finding, itemNumber: numberOf(finding) }));
  const findings = all.filter((finding) => !isSettled(finding.latest, decisionOf(finding.key, finding.itemNumber), since));
  const week = findings.filter((finding) => finding.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  // SiteOne's price of today for a decision. One saved without an item number takes it from the same finding, so another
  // size of the product never clears it.
  const lineOf = (row) => {
    const number = row.itemNumber ?? all.find((finding) => finding.key === row.key && finding.latest.price === row.seenPrice)?.itemNumber;
    return number ? watch.lines.find((line) => line.itemNumber === number && !line.byRequest) : null;
  };
  const myList = decisions.filter((row) => LIVE.includes(row.status))
    .map((row) => ({ ...row, priceNow: lineOf(row)?.price ?? null, readOn: lineOf(row)?.readOn ?? null }));
  // What went up and is not said already: neither one of this week's items nor one he decided about.
  const said = (line) => week.some((finding) => finding.key === line.key && (!finding.itemNumber || finding.itemNumber === line.itemNumber));
  const isNews = (line) => !said(line) && !isSettled({ price: line.price, on: line.readOn }, decisionOf(line.key, line.itemNumber), since);
  return {
    ...totals, savedFromList: savedByList(decisions, { savedByItem, familyOf, lineOf }), week, rest: findings.filter((finding) => !week.includes(finding)), checkItems, myList,
    points: pointsOf(history[0]),
    watch: {
      readOn: watch.readOn, read: watch.read, notRead: watch.notRead, endingSoon: watch.endingSoon,
      wentUp: watch.wentUp.filter(isNews),
    },
  };
}

/** Saves what the owner decided about one item. Returns the saved row, or null when the request names no item or status. */
async function decide({ key, name, itemNumber, status, seenPrice, wantedPrice, wantedFrom, note }, { conn = dbModule, by = null, now = new Date() } = {}) {
  if (!key || !name || !STATUSES.includes(status)) return null;
  const price = (value) => (Number(value) > 0 ? Number(value) : null);
  const row = {
    item_key: String(key).slice(0, 300), name: String(name).slice(0, 300), item_number: itemNumber ? String(itemNumber).slice(0, 60) : null, status,
    seen_price: price(seenPrice), wanted_price: price(wantedPrice), wanted_from: wantedFrom ? String(wantedFrom).slice(0, 200) : null,
    note: note ? String(note).slice(0, 1000) : null, decided_by: by, decided_at: now, updated_at: now,
    acted_at: ['asked', 'bought'].includes(status) ? now : null,
  };
  const [saved] = await conn(TABLE).insert(row).onConflict('item_key')
    .merge({ ...row, acted_at: conn.raw('COALESCE(??, EXCLUDED.acted_at)', [`${TABLE}.acted_at`]) }).returning('*'); // the first time he acted
  return toRow(saved);
}

/** Clears what is on the list for a price SiteOne shows again. Returns the names cleared. */
async function clearMatched(week, { conn = dbModule, now = new Date() } = {}) {
  const matched = week.myList.filter((row) => row.wantedPrice != null && row.priceNow != null && row.priceNow <= row.wantedPrice
    && row.readOn >= etDateString(new Date(row.decidedAt)));
  const cleared = [];
  for (const row of matched) { // only the decision that was read: he may have changed it since
    const [name] = await conn(TABLE).where({ item_key: row.key, status: row.status, wanted_price: row.wantedPrice, decided_at: row.decidedAt })
      .update({ status: 'cleared', decided_at: now, updated_at: now }).returning('name');
    if (name) cleared.push(row.name);
  }
  return cleared;
}

const DO = { ask_match: 'Ask Mark to match it', check_item: 'Check that it is the same item' };
function findingText(finding) {
  const { best, latest, lowest, risePerUnit, overpaidPerUnit, yearlySaving } = finding;
  const parts = [`paid ${money(latest.price)}`];
  if (risePerUnit > 0) parts.push(`up from ${money(lowest.price)}`);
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

/** The Monday note, as plain lines. Empty when there is nothing to say. */
function noteLines(week, cleared = []) {
  const bought = (line) => line.boughtInYear > 0;
  const sections = [
    ['This week:', week.week.map(findingText)],
    ['Went up at SiteOne:', week.watch.wentUp.filter(bought).map(watchText)],
    ["Mark's price ends soon:", week.watch.endingSoon.map(watchText)],
    ['On your list:', week.myList.filter((row) => !cleared.includes(row.name)).map(listText)],
    ['Back to the price you wanted:', cleared],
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
  return noteLines(week, await clearMatched(week, { conn, now }));
}

module.exports = { loadWeek, decide, clearMatched, mondayNote, noteLines, STATUSES };
