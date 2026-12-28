/**
 * The Margins screen, saved and checked every morning inside the 5:35 AM snapshot job (scheduler.js).
 *
 * It saves the last three months of every service (service_margin_days), then looks for five things that make the screen wrong:
 *   totals    the services do not add up to the job costs
 *   no cost   a finished visit has no cost row, so it is on no service at all
 *   products  a visit of the last week that should have used products has none
 *   price     a product those visits used has an out-of-date price
 *   jump      a service's month moved by JUMP_POINTS since the last save with no visit added or removed
 *
 * One System row holds them all. It rings when a new finding joins, so at most once a day, refreshes quietly while old ones stand,
 * and closes itself when none is left. A read that fails throws: the job is marked failed and the row stays as it was.
 * Reads and one admin row only. Nothing goes to a customer, and no cost, price or visit is changed.
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { getRealMargins, finished, NO_PRODUCTS_EXPECTED } = require('./real-margins');
const { composeAdminAlert } = require('./admin-alert-compose');
const logger = require('./logger');

const DEDUPE_KEY = 'real-margin-checks';
const JUMP_POINTS = 5;
const PRODUCT_CHECK_DAYS = 7;
const LIST_LIMIT = 30;

const rowsOf = (margins) => [...margins.services, ...margins.free];
const marginPct = (billed, cost) => (Number(billed) > 0 && cost != null ? ((billed - cost) / billed) * 100 : null);

const saveRows = (margins, day) => rowsOf(margins).flatMap((service) => service.months.map((month) => ({
  day,
  month: month.month,
  service_key: service.key,
  visits: month.visits,
  billed: month.billed,
  products: month.products,
  other: month.other,
  yours_cost: month.yours?.cost ?? null,
  buyer_cost: month.buyer?.cost ?? null,
  buyer_rate: margins.buyerRate,
})));

/** Months whose Buyer margin moved with the same visits and the same rate. A visit's cost, price or bill was changed after the fact. */
async function jumps(db, rows, day, names) {
  const last = await db('service_margin_days').where('day', '<', day).max('day as day').first();
  if (!last.day) return [];
  const before = new Map((await db('service_margin_days').where({ day: last.day })).map((row) => [`${row.month}:${row.service_key}`, row]));
  return rows.flatMap((row) => {
    const id = `${row.month}:${row.service_key}`;
    const old = before.get(id);
    if (!old || old.visits !== row.visits || Number(old.buyer_rate) !== Number(row.buyer_rate)) return [];
    const [was, now] = [marginPct(old.billed, old.buyer_cost), marginPct(row.billed, row.buyer_cost)];
    if (was == null || now == null || Math.abs(now - was) < JUMP_POINTS) return [];
    return [{ key: `jump:${day}:${id}`, text: `${names.get(row.service_key)} in ${row.month} went from ${Math.round(was)}% to ${Math.round(now)}% with no visit added or removed.` }];
  });
}

/** Finished visits job costing never wrote a row for. */
const uncostedVisits = (db, from, to) => db('scheduled_services as ss').where('ss.status', 'completed').whereBetween('ss.scheduled_date', [from, to])
  .whereNotExists(db('job_costs as jc').whereRaw('jc.scheduled_service_id = ss.id')).modify(whereNotInternalTestCustomer, 'ss.customer_id')
  .orderBy('ss.scheduled_date', 'desc').select('ss.id', 'ss.scheduled_date as date', 'ss.service_type');

const visitsWithoutProducts = (db, from, to) => finished(db).whereBetween('jc.service_date', [from, to])
  .whereRaw('COALESCE(jc.products_cost, 0) = 0 AND jc.service_type !~* ?', [NO_PRODUCTS_EXPECTED.source])
  .orderBy('jc.service_date', 'desc').select('jc.id', 'jc.service_date as date', 'jc.service_type');

const stalePrices = (margins) => {
  const lines = new Map(rowsOf(margins).flatMap((service) => service.productLines).filter((line) => line.stale).map((line) => [line.id, line]));
  return [...lines.values()].map((line) => ({ key: `price:${line.id}`, text: `${line.name} has an out-of-date price.` }));
};

async function findProblems(db, margins, rows, now) {
  const yesterday = etDateString(addETDays(now, -1));
  const weekAgo = etDateString(addETDays(now, -PRODUCT_CHECK_DAYS));
  const names = new Map(rowsOf(margins).map((service) => [service.key, service.name]));
  const visit = (kind, says) => (row) => ({ key: `${kind}:${row.id}`, text: `${row.service_type || 'Visit'} on ${dateOnlyString(row.date)} ${says}.` });
  return [
    ...(margins.reconciled ? [] : [{ key: 'totals', text: 'The services do not add up to the job costs.' }]),
    ...await jumps(db, rows, etDateString(now), names),
    ...(await uncostedVisits(db, margins.from, yesterday)).map(visit('no-cost', 'is finished but has no costs, so no service counts it')),
    ...(await visitsWithoutProducts(db, weekAgo, yesterday)).map(visit('no-products', 'has no products')),
    ...stalePrices(margins),
  ];
}

function composeProblems(problems) {
  const count = problems.length;
  const lines = problems.slice(0, LIST_LIMIT).map(({ text }) => `- ${text}`);
  if (count > LIST_LIMIT) lines.push(`- and ${count - LIST_LIMIT} more`);
  return {
    alert: composeAdminAlert({
      area: 'System',
      action: `check ${count} gap${count === 1 ? '' : 's'} in the service margins`,
      why: 'The Margins screen is missing costs or has a figure that does not hold up.',
      severity: 'needs-you',
      link: '/admin/pricing?section=margins',
      subject: { type: 'check', id: DEDUPE_KEY },
      doneWhen: 'count_zero',
      who: 'either',
    }),
    detail: lines.join('\n'),
    itemKeys: problems.map(({ key }) => key).sort(),
    count,
  };
}

const ringOnNew = (itemKeys) => (_existing, meta) => {
  const known = new Set(Array.isArray(meta?.itemKeys) ? meta.itemKeys : []);
  return itemKeys.some((key) => !known.has(key));
};

async function report(trx, problems, now) {
  const episodes = require('./admin-alert-episodes');
  if (!problems.length) return episodes.closeAdminAlertKeys(trx, [DEDUPE_KEY], 'count_zero', { now, resolution: 'Cleared: every margin check passed' });
  const { alert, detail, itemKeys, count } = composeProblems(problems);
  const written = await episodes.raiseAdminAlertWithReopen('system', alert.headline, alert.why, {
    dedupeKey: DEDUPE_KEY,
    trx,
    bell: true,
    refreshOnDedupe: true,
    ringOnRefresh: ringOnNew(itemKeys),
    bumpOnRefresh: true,
    detail,
    link: alert.link,
    metadata: { ...alert.metadata, itemKeys, count },
  });
  if (!written) throw new Error('the margin checks row was not written');
  return written;
}

/** Save today's figures and check them. A second run the same day replaces the first. */
async function runRealMarginChecks({ now = new Date(), db = require('../models/db') } = {}) {
  const margins = await getRealMargins(db, { now });
  const rows = saveRows(margins, etDateString(now));
  return db.transaction(async (trx) => {
    if (rows.length) await trx('service_margin_days').insert(rows).onConflict(['day', 'month', 'service_key']).merge();
    const problems = await findProblems(trx, margins, rows, now);
    await report(trx, problems, now);
    logger.info(`[real-margin-checks] saved ${rows.length} rows, ${problems.length} finding(s)`);
    return { saved: rows.length, problems };
  });
}

/** The 5:35 AM job: the monthly snapshots, then the margins, which run even when the snapshots failed. */
async function runMorningFinancials() {
  try {
    await require('./monthly-financial-snapshot').runDailyFinancialSnapshots();
  } finally {
    await runRealMarginChecks();
  }
}

module.exports = { DEDUPE_KEY, runMorningFinancials, runRealMarginChecks };
