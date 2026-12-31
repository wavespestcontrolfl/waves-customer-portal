// Keeps every price the daily check proves, for a known size (ours and every other pack on the page), with whether it can be bought now (owner plan 2026-12-23), so it can be looked up later instead of being lost with
// the run. Each one is a price_snapshots row that still needs approval, and nothing else: no price list row, no approval card,
// no best price. So it can change no cost and no customer price, and a day's 100 or so prices are not 100 cards to decide.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { addETDays } = require('../../utils/datetime-et');
const { shippingOfCandidate, isUnavailable } = require('./compare');
const { buildReportItem } = require('./scanner');

const SOURCE = 'weekly_price_check';
const REASON = 'Found by the price check. Not used for any cost until a person approves it.';

function rowOf(product, candidate, now) {
  const item = buildReportItem(product, { ...candidate, availability: 'in_stock' }); // sold out is kept too: it ends the earlier price
  if (!item || !item.product_id) return null;
  const { amount, basis } = shippingOfCandidate(candidate);
  return {
    product_id: item.product_id, vendor_id: item.vendor_id, price: item.price, price_amount: item.price, currency: item.currency,
    quantity: item.quantity.slice(0, 50), normalized_unit_price: item.normalized_unit_price, price_type: item.price_type,
    availability_status: candidate.availability || candidate.availability_status || 'unknown', source_type: SOURCE, source_url: item.source_url.slice(0, 700),
    // A guessed delivery cost is not a number: it stays empty, the basis says why, and the guess is kept beside it.
    shipping_estimate: basis === 'estimated' ? null : amount,
    metadata: JSON.stringify({ name: candidate.name || null, seller: candidate.seller_name || null, shipping: basis, guess: basis === 'estimated' ? amount : null }),
    requires_approval: true, approval_reason: REASON, fetched_at: now, captured_at: now,
  };
}

// The delivery cost is part of the offer: the same price with another one, or with one that was a guess before, is news.
const deliveryOf = (row) => (row.shipping_estimate == null ? 'unknown' : Number(row.shipping_estimate));
const detailsOf = ({ metadata }) => (typeof metadata === 'string' ? JSON.parse(metadata) : metadata) || {};
const listingOf = (row) => [row.product_id, row.vendor_id, row.quantity, row.source_url, detailsOf(row).seller].join('|');
const sameOffer = (row) => [listingOf(row), Number(row.price), row.availability_status, deliveryOf(row), detailsOf(row).guess].join('|');

/** Saves a run's proven prices. The same offer read again within two days is not added again. Never throws: returns how many. */
async function keepPrices(results, { conn = dbModule, now = new Date() } = {}) {
  try {
    const rows = (results || []).flatMap(({ product, scan }) => [...(scan?.verified || []), ...(scan?.otherPacks || [])].map((c) => rowOf(product, c, now))).filter(Boolean);
    if (!rows.length) return 0;
    const recent = await conn('price_snapshots').where({ source_type: SOURCE }).where('captured_at', '>', addETDays(now, -2)).orderBy('captured_at')
      .select('product_id', 'vendor_id', 'price', 'quantity', 'source_url', 'availability_status', 'shipping_estimate', 'metadata');
    // Against the last state of each listing only: back in stock, or back to an earlier price, is news again.
    const known = new Set([...new Map(recent.map((row) => [listingOf(row), row])).values()].map(sameOffer));
    const fresh = [...new Map(rows.map((row) => [sameOffer(row), row])).values()].filter((row) => !known.has(sameOffer(row)));
    if (fresh.length) await conn('price_snapshots').insert(fresh);
    return fresh.filter((row) => !isUnavailable(row)).length;
  } catch (err) {
    logger.error(`[price-scan] the prices found could not be kept: ${err.message}`);
    return 0;
  }
}

module.exports = { keepPrices, SOURCE };
