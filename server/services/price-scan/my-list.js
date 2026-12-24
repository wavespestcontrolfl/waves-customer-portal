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
    wantedPrice: number(row.wanted_price), wantedFrom: row.wanted_from, note: row.note, decidedAt: row.decided_at,
  };
}

// A decision keeps its finding off the week: a live one because it is on the list, a bought or skipped one for
// SKIP_DAYS, unless we now pay more than we did then.
function isSettled(finding, decision, since) {
  if (!decision || decision.status === 'cleared') return false;
  if (LIVE.includes(decision.status)) return true;
  const paidMore = decision.seenPrice != null && finding.latest.price > decision.seenPrice;
  return new Date(decision.decidedAt) >= since && !paidMore;
}

// SiteOne Partners points, with the day the monthly check read them.
const pointsOf = (snapshot) => (snapshot?.points?.available == null ? null
  : { available: snapshot.points.available, readOn: snapshot.takenAt ? etDateString(new Date(snapshot.takenAt)) : null });

/** Everything the Price Match page and the Monday note show. */
async function loadWeek({ conn = dbModule, now = new Date(), days, scoreVendorRows } = {}) {
  const [check, watch, rows, history] = await Promise.all([
    runInvoiceCheck({ conn, now, days, scoreVendorRows }), runPriceWatch({ conn, now }), conn(TABLE).orderBy('decided_at', 'desc').select('*'),
    loadProgramHistory(conn, { months: 1 }),
  ]);
  const { top, rest, checkItems, savedByItem, ...totals } = check;
  const decisions = new Map(rows.map((row) => [row.item_key, toRow(row)]));
  const since = addETDays(now, -SKIP_DAYS);
  const findings = [...top, ...rest].filter((finding) => !isSettled(finding, decisions.get(finding.key), since));
  const week = findings.filter((finding) => finding.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  // Only what he acted on counts as saved by the list, and only from invoices.
  const acted = (key) => ['asked', 'bought', 'cleared'].includes(decisions.get(key)?.status);
  const savedFromList = [...savedByItem].reduce((sum, [key, saved]) => sum + (acted(key) ? saved : 0), 0);
  const priceNow = new Map(watch.lines.map((line) => [line.itemNumber, line]));
  const myList = [...decisions.values()].filter((row) => LIVE.includes(row.status))
    .map((row) => ({ ...row, priceNow: priceNow.get(row.itemNumber)?.price ?? null, readOn: priceNow.get(row.itemNumber)?.readOn ?? null }));
  // What went up and is not said already: neither one of this week's items nor one he decided about.
  const said = new Set([...week.map((finding) => finding.key), ...myList.map((row) => `item:${row.itemNumber}`)]);
  const isNews = (line) => {
    const keys = [line.productId, `item:${line.itemNumber}`].filter(Boolean).map(String);
    return !keys.some((key) => said.has(key) || isSettled({ latest: { price: line.price } }, decisions.get(key), since));
  };
  return {
    ...totals, savedFromList: Math.round(savedFromList * 100) / 100, week, rest: findings.filter((finding) => !week.includes(finding)), checkItems, myList,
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
  };
  const [saved] = await conn(TABLE).insert(row).onConflict('item_key').merge().returning('*');
  return toRow(saved);
}

/** Clears what is on the list for a price SiteOne shows again. Returns the names cleared. */
async function clearMatched(week, { conn = dbModule, now = new Date() } = {}) {
  const matched = week.myList.filter((row) => row.wantedPrice != null && row.priceNow != null && row.priceNow <= row.wantedPrice
    && row.readOn >= etDateString(new Date(row.decidedAt)));
  if (matched.length) {
    await conn(TABLE).whereIn('item_key', matched.map((row) => row.key)).whereIn('status', LIVE).update({ status: 'cleared', decided_at: now, updated_at: now });
  }
  return matched.map((row) => row.name);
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

module.exports = { loadWeek, decide, mondayNote, noteLines, STATUSES };
