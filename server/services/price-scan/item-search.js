// One item, every store we can read: what each store sells it for, delivered. Used by the new-item lookup (owner 2026-12-23)
// and meant for any other screen that needs the same answer. It returns data and writes nothing.
//
//   searchStores({ name, epaReg, quantity? }, vendors) ->
//     { stores: [{ store, status, detail, offer }], best }
//
// - status: found | not_found | blocked | error. One per store, so a store that turned us away never reads as "not sold there".
// - An offer counts only when verifyMatch proves it: with no pack size to compare, the name AND the EPA number.
// - A guessed delivery cost is never a number: shippingUsd and deliveredUsd are null, shippingEstimated says so, and that offer
//   is never `best`. Neither is one that cannot be bought now.
const { rankCandidates, isUnavailable, shippingOfCandidate } = require('./compare');
const { quantityToOz } = require('./extract');
const { runScan } = require('./scanner');

const STATUS_OF_SKIP = { blocked: 'blocked', shape_changed: 'error', fetch_error: 'error' };
const DETAIL_MAX = 160;

function offerOf(candidate) {
  const shipping = shippingOfCandidate(candidate);
  const estimated = shipping.basis === 'estimated';
  const price = Number(candidate.price);
  const delivered = estimated ? null : Math.round((price + shipping.amount) * 100) / 100;
  const ounces = quantityToOz(candidate.quantity);
  return {
    name: candidate.name || null,
    url: candidate.source_url,
    priceUsd: price,
    pack: candidate.quantity || null,
    availability: candidate.availability || 'unknown',
    shippingUsd: estimated ? null : shipping.amount,
    shippingEstimated: estimated,
    deliveredUsd: delivered,
    deliveredPerOz: delivered != null && ounces ? delivered / ounces : null,
  };
}

const canWin = (candidate) => !isUnavailable(candidate) && shippingOfCandidate(candidate).basis !== 'estimated';

async function searchStores(item, vendors, { scan = runScan } = {}) {
  const { verified, skipped } = await scan(item, vendors);
  const [best] = rankCandidates(verified.filter(canWin));
  const stores = [
    ...verified.map((candidate) => ({ store: candidate.vendor, status: 'found', detail: null, offer: offerOf(candidate) })),
    ...skipped.map(({ vendor, reason, detail }) => ({
      store: vendor, status: STATUS_OF_SKIP[reason] || 'not_found', detail: String(detail || reason).slice(0, DETAIL_MAX), offer: null,
    })),
  ];
  return { stores, best: best ? best.vendor : null };
}

module.exports = { searchStores };
