/**
 * procurement/late-orders.js — an order that is not here yet (owner 2027-01-01): one notice to the office when it is late, and what the
 * below-zero alert says when more of a product is on its way.
 */
const db = require('../../models/db');
const { accountOrders } = require('./siteone-account-orders');
const { openOrders } = require('./siteone-ready');
const { lateAmazonOrders } = require('./amazon-order-emails');
const { shortDay } = require('../truck-stops');
const { addDateOnlyDays } = require('../../utils/date-only');
const { addETDays, etDateString } = require('../../utils/datetime-et');

const USUAL_DAYS = 3; // the slowest SiteOne order in a year was ready on the third day, over a weekend
const PICKUP_WITHIN_DAYS = 30; // a pick-up day is typed on SiteOne's page, and one order had the wrong year
const COMING_DAYS = 30; // one ordered longer ago than this is no longer counted on

// Past the day it was asked for, and past the days any order has taken.
function isLate({ placedOn, pickupOn }, today) {
  const usual = addDateOnlyDays(placedOn, USUAL_DAYS);
  const asked = pickupOn && pickupOn <= addDateOnlyDays(placedOn, PICKUP_WITHIN_DAYS) ? pickupOn : usual;
  return today > usual && today > asked;
}

function notice({ id, store, number, why, link }) {
  return {
    id, metadata: {},
    spec: { area: 'Inventory', severity: 'needs-you', who: 'person', action: `${store} order ${number} is late`, why, link, subject: { type: 'check', id: `order-late:${id}` }, doneWhen: 'order_arrived' },
  };
}

async function loadLate({ conn = db, now = new Date() } = {}) {
  const { cutAtWord } = require('../admin-alert-compose');
  const what = (names) => (names.length === 1 ? cutAtWord(names[0], 40) : `${names.length || 'Its'} products`);
  const today = etDateString(now);
  const siteOne = (await openOrders({ conn, now })).filter((order) => isLate(order, today)).map(({ number, placedOn, branch, products }) => notice({
    id: `siteone-${number}`, store: 'SiteOne', number, link: '/admin/dispatch?tab=truck',
    why: `${what(products.map(({ name }) => name))} ordered ${shortDay(placedOn)}, still not ready${branch ? ` at ${branch}` : ''}.`,
  }));
  const amazon = (await lateAmazonOrders({ conn, now })).map(({ number, by, names }) => notice({
    id: `amazon-${number}`, store: 'Amazon', number, link: '/admin/inventory?tab=products',
    why: by ? `${what(names)} should now come by ${shortDay(by)}.` : `${what(names)} ${names.length === 1 ? 'has' : 'have'} no new date yet.`,
  }));
  return [...siteOne, ...amazon];
}

// `refresh`: a new date changes the words of the notice that stands, and does not ring again.
const ORDER_LATE_KIND = { prefix: 'order-late:', category: 'inventory', load: () => loadLate(), done: 'It came, it is ready, it was canceled, or it is too old to follow', refresh: true };

const openAtSiteOne = async (conn, now) => new Set([...(await accountOrders(conn, now)).values()].filter((order) => order.open).flatMap((order) => order.items.map(({ productId }) => productId)));

/**
 * For one visit or one pass, which reads the SiteOne account at most once: an async (conn, productId) => the store more of it is coming
 * from, or null. It throws when that could not be read, and leaves its caller's transaction usable.
 */
function incomingOrders(now = new Date()) {
  let atSiteOne;
  return async (conn, productId) => conn.transaction(async (sp) => {
    const ordered = await sp('product_restock_requests as prr').leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id').leftJoin('vendors as v', 'v.id', 'vo.vendor_id')
      .where({ 'prr.product_id': productId, 'prr.status': 'ordered' }).where('prr.updated_at', '>=', addETDays(now, -COMING_DAYS))
      // Marked as bought by hand: not from the store an automatic order failed at before it.
      .first(sp.raw("coalesce(CASE WHEN prr.metadata->'lastManualAction'->>'action' = 'mark_ordered' THEN NULL ELSE v.name END, nullif(prr.vendor, ''), 'the store') as store"));
    if (ordered) return ordered.store;
    atSiteOne = atSiteOne || await openAtSiteOne(sp, now);
    return atSiteOne.has(String(productId)) ? 'SiteOne' : null;
  });
}

module.exports = { loadLate, ORDER_LATE_KIND, incomingOrders };
