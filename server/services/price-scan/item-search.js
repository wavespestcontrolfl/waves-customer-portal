// One item, every store we can read: what each store sells it for, delivered. Used by the new-item lookup (owner 2026-12-23)
// and meant for any other screen that needs the same answer. It returns data and writes nothing.
//
//   searchStores({ name, epaReg, quantity? }, vendors) ->
//     { stores: [{ store, status, detail, offer, url }], best }
//
// - status: found | unproven | not_found | blocked | error. One per store, so a store that turned us away never reads as "not
//   sold there". `unproven` is a page with the item's name that nothing else confirms: a link to open, with no price.
// - An offer counts only when verifyMatch proves it: the name and the pack size, or the EPA number. Most store pages do not
//   print the EPA number, so give the pack size whenever it is known. `epaOnPage` says which offers did print it.
// - A guessed delivery cost is never a number: shippingUsd and deliveredUsd are null, shippingEstimated says so, and that offer
//   is never `best`. Neither is one that cannot be bought now.
const { rankCandidates, isUnavailable, shippingOfCandidate } = require('./compare');
const { packOfProduct, quantityToOz } = require('./extract');
const { runScan } = require('./scanner');

const STATUS_OF_SKIP = { blocked: 'blocked', shape_changed: 'error', fetch_error: 'error' };
const DETAIL_MAX = 160;

function statusOf({ reason, signals }) {
  if (reason === 'unverified' && signals?.name) return 'unproven';
  return STATUS_OF_SKIP[reason] || 'not_found';
}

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
    epaOnPage: Boolean(candidate.verdict?.signals?.epa),
    shippingUsd: estimated ? null : shipping.amount,
    shippingEstimated: estimated,
    deliveredUsd: delivered,
    deliveredPerOz: delivered != null && ounces ? delivered / ounces : null,
  };
}

const canWin = (candidate) => !isUnavailable(candidate) && shippingOfCandidate(candidate).basis !== 'estimated';

async function searchStores(item, vendors, { scan = runScan } = {}) {
  const { verified, skipped } = await scan(item, vendors);
  const [best] = rankCandidates(verified.filter(canWin), { per: packOfProduct(item)?.per });
  const stores = [
    ...verified.map((candidate) => ({ store: candidate.vendor, status: 'found', detail: null, offer: offerOf(candidate), url: candidate.source_url })),
    ...skipped.map((skip) => {
      const status = statusOf(skip);
      const url = (status === 'unproven' && skip.source_url) || null;
      return { store: skip.vendor, status, detail: String(skip.detail || skip.reason).slice(0, DETAIL_MAX), offer: null, url };
    }),
  ];
  return { stores, best: best ? best.vendor : null };
}

module.exports = { searchStores };
