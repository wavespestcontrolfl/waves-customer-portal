/**
 * procurement/stock-shortfall-alert.js — the one office alert for a product below zero. It says more is on its way while an order is
 * out (owner 2027-01-01), else to restock. A visit raises it (complete-scheduled-service.js); the five-minute pass keeps its words true:
 * an order placed since makes it "on the way", and one that came and was not enough makes it "restock" again, which rings.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { incomingOrders } = require('./late-orders');

// The alert words with the product named, or plain words when the alert rules refuse the name (a code, a bracket, a
// second sentence). The headline and the one-sentence why carry a short name; the detail keeps it whole.
function stockAlertWords(fullName, wordsFor, plain) {
  const { breaksAlertRules, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const named = wordsFor(require('../ops-digest').truncateAtWord(fullName, 24));
  return breaksAlertRules(named.action) || breaksAlertRules(named.why) || named.why.length > MAX_WHY_CHARS ? plain : named;
}

function shortfallWords(fullName, visitLabel, store) {
  const from = store && require('../ops-digest').truncateAtWord(store, 24);
  const why = (n) => (store ? `${n} went below zero after a ${visitLabel} visit, and more is coming from ${from}.` : `${n} went below zero in stock after a ${visitLabel} visit.`);
  const words = (n) => ({ action: store ? `${n} is on the way` : `restock ${n}`, why: why(n) });
  return { ...stockAlertWords(fullName, words, { ...words('A product'), ...(!store && { action: 'restock a product' }) }), next: store ? `More is coming from ${store}. Fix the count if the shelf has more.` : 'Restock it, or fix the count if the shelf has more.' };
}

/** Raises it for a visit, or changes its words (`opts`). `store`: where more is coming from (incomingOrders), or null. `about`: { productId, productName, visitLabel, stockAfter, deductedAmount, inventoryUnit, scheduledServiceId, serviceRecordId }, kept on the alert. Call it under the product's row lock. */
async function raiseShortfall(trx, about, store, opts = {}) {
  const { raiseAdminAlert } = require('../admin-alert-compose');
  const { productId, productName, visitLabel, stockAfter, deductedAmount, inventoryUnit } = about;
  const words = shortfallWords(productName, visitLabel, store);
  const unit = String(inventoryUnit || '').replace(/_/g, ' ');
  const dedupeKey = require('../inventory-operations').stockShortfallKey(productId);
  return raiseAdminAlert('inventory', {
    area: 'Inventory', action: words.action, why: words.why, severity: 'needs-you', who: 'person', subject: { type: 'check', id: dedupeKey },
    link: `/admin/inventory?tab=products&search=${encodeURIComponent(productName)}&productId=${productId}`, doneWhen: 'stock_restocked',
  }, {
    ...opts, bell: true, dedupeKey, dedupeOpenOnly: true, trx,
    detail: `${productName} went to ${stockAfter} ${unit} on hand after a ${visitLabel} visit used ${deductedAmount} ${unit}. ${words.next}`,
    metadata: { ...about, comingFrom: store, dedupeKey },
  });
}

const ABOUT = ['productId', 'productName', 'visitLabel', 'stockAfter', 'deductedAmount', 'inventoryUnit', 'scheduledServiceId', 'serviceRecordId'];

async function refreshOne(id, { conn, comingFrom }) {
  await conn.transaction(async (trx) => {
    const standing = () => trx('notifications').where({ id }).whereNull('done_at').first('metadata');
    const { productId } = (await standing())?.metadata || {};
    if (!productId) return;
    const product = await trx('products_catalog').where({ id: productId }).forUpdate().first('inventory_on_hand');
    // Read again under the lock a restock takes before it closes the alert.
    const row = await standing();
    if (!row || !(Number(product?.inventory_on_hand) < 0)) return;
    const store = await comingFrom(trx, productId); // not read: it throws, and the alert stays as it is
    if (store === row.metadata.comingFrom) return;
    const about = Object.fromEntries(ABOUT.map((key) => [key, row.metadata[key]]));
    await raiseShortfall(trx, about, store, { refreshOnDedupe: true, refreshOnlyOpen: true, ringOnRefresh: !store });
  });
}

/** Keeps each standing one true to what is ordered now. One raised before it kept its visit's words is left as it is. Never throws. */
async function refreshShortfalls({ conn = db } = {}) {
  try {
    const ids = await conn('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
      .whereRaw("starts_with(metadata->>'dedupeKey', 'stock-shortfall:')").whereRaw("metadata->>'visitLabel' IS NOT NULL").pluck('id');
    const comingFrom = incomingOrders();
    for (const id of ids) await refreshOne(id, { conn, comingFrom }).catch((err) => logger.error(`[stock-shortfall] alert ${id} not refreshed: ${err.message}`));
  } catch (err) {
    logger.warn(`[stock-shortfall] standing alerts not read: ${err.message}`);
  }
}

module.exports = { stockAlertWords, raiseShortfall, refreshShortfalls };
