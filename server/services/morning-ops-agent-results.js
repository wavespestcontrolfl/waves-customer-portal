'use strict';

/**
 * Two agents that can run on time and still get nowhere (owner 2026-12-29: "look at other audits we have set up for emails.
 * The ad picker, the price match agent"). morning-ops-agent-audit.js says when one did not run; this says when it ran
 * for nothing. Read-only, $0: no ad, store or price is touched.
 */
const gates = require('../config/feature-gates');
const { addETDays } = require('../utils/datetime-et');
const { scrapableVendors } = require('./price-scan/weekly-scan');
const { SOURCE } = require('./price-scan/keep-prices');
const { plural, groupOf } = require('./morning-ops-audit-list-checks');

const PRICE_DAYS = 7;
const item = (group, title, detail, link) => ({ ...group, bucket: 'adam', title, detail, dollarImpact: 0, urgent48h: false, link });

// The Ad Filler only decides about a paused campaign: it can never start one, so "run" on a paused one shows no ad.
async function checkAdFillerRunning(conn) {
  const row = await conn('system_settings').where({ key: 'ads.route_fill.last' }).first('value');
  const run = typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value;
  const idle = (Array.isArray(run?.campaigns) ? run.campaigns : []).filter((c) => c.action === 'base' && c.status === 'paused');
  if (!idle.length) return { items: [] };
  const names = idle.map((c) => `${c.campaign_name} (${plural(c.open_stops, 'open stop')} in 14 days)`).join(', ');
  return { items: [item(
    groupOf('ad-filler-paused', idle.map((c) => c.campaign_id)),
    `Ad Filler says run, but ${plural(idle.length, 'campaign is', 'campaigns are')} paused in Google`,
    `${names}. No ads show until you turn them on in Google Ads. Ignore this if you paused them on purpose`,
    '/admin/ads',
  )] };
}

// Every store price the daily check proves is kept (keep-prices.js), the same one again after two days. So a store with none
// all week is blocking us, or its pages no longer read.
async function checkPriceMatchStores(conn, nowDate) {
  if (!gates.isEnabled('priceScanWeekly')) return { items: [] };
  const stores = await scrapableVendors(conn);
  const answered = new Set(await conn('price_snapshots').where({ source_type: SOURCE })
    .where('captured_at', '>=', addETDays(nowDate, -PRICE_DAYS)).distinct().pluck('vendor_id'));
  const silent = stores.filter((store) => !answered.has(store.id));
  if (!silent.length) return { items: [] };
  return { items: [item(
    groupOf('price-match-silent', silent.map((store) => store.id)),
    `Price Match got no price from ${silent.length} of ${plural(stores.length, 'store')} in ${PRICE_DAYS} days`,
    `${silent.map((store) => store.name).sort().join(', ')}. A cheaper price there would be missed`,
    '/admin/price-match',
  )] };
}

module.exports = { checkAdFillerRunning, checkPriceMatchStores };
