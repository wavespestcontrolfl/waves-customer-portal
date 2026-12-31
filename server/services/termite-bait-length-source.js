'use strict';

/**
 * Which county wall length a staff quote may count termite bait stations on
 * (owner ruling 2026-12-23 "exact station count"). The preview and the save
 * both ask here, so they answer alike. What a browser posts is never priced
 * on: it only says a measurement exists.
 *
 *   - a revision keeps the length its saved bait line was priced on, or keeps
 *     the formula when it was priced on that; staff can type a length to change it
 *   - a new quote, a new address or a bait line the revision adds takes the
 *     server's own cached measurement (GATE_TERMITE_COUNTY_WALLS)
 *
 * A save the server cannot re-price keeps the browser's result, so a length
 * stamped on that result is replaced by the one the server counts on here, or
 * dropped. Every stored length, and why it needs a check, is the server's own.
 */

const logger = require('./logger');
const { vouchForBaitWalls } = require('./pricing-engine/termite-bait-length');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function cachedWalls(address) {
  if (!address) return null;
  try {
    const { lookupOptionsFor } = require('./property-lookup/lookup-callers');
    const { performPropertyLookup } = require('../routes/property-lookup-v2');
    const lookup = await performPropertyLookup(address, lookupOptionsFor('staff_bait_length', { cacheOnly: true, persist: false }));
    return lookup?.enriched?.termiteBaitWalls || null;
  } catch (err) {
    logger.warn(`[termite-bait-length] formula kept, cached lookup failed: ${err.message}`);
    return null;
  }
}

// An address the request leaves out is unchanged; one added or cleared is another home.
function sameHome(savedAddress, address) {
  const [saved, next] = [savedAddress, address].map((value) => String(value || '').trim());
  if (address === undefined || saved === next) return true;
  if (!saved || !next) return false;
  // One unit of a building is not the building, nor another unit.
  const { addressUnitKey } = require('./estimator-engine/address-compare');
  return require('./lead-address-unverified').samePremiseDisplay(saved, next) && addressUnitKey(saved) === addressUnitKey(next);
}

/** The length a saved quote's bait line was priced on, as engine input, or undefined. */
function savedBaitWalls(estimateData) {
  const kept = require('./estimate-tree-shrub-knob-replay').savedBaitLine(estimateData)?.baitLength;
  return kept && vouchForBaitWalls({ kept });
}

/** Sets or clears `termiteBaitWalls` on every target. `saved`: the row being revised, or null. */
async function setBaitLength(targets, { address, saved = null }) {
  const inputs = targets.filter((target) => target && typeof target === 'object');
  const measured = inputs.some((input) => input.termiteBaitWalls);
  for (const input of inputs) delete input.termiteBaitWalls;
  const savedLine = saved && sameHome(saved.address, address)
    ? require('./estimate-tree-shrub-knob-replay').savedBaitLine(saved.estimateData) : null;
  const fresh = !savedLine && measured ? await cachedWalls(address === undefined ? saved?.address : address) : null;
  const walls = vouchForBaitWalls(savedLine?.baitLength ? { kept: savedLine.baitLength } : fresh);
  if (walls) for (const input of inputs) input.termiteBaitWalls = walls;
  return walls;
}

// The stored form of the length these inputs count on, with its reasons for a check, or null.
function lengthPricedOn({ engineRequest, engineInputs }) {
  const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
  const { sanitizeClientIdentityFields } = require('./estimate-client-identity-fields');
  try {
    const input = engineRequest?.profile
      ? translateV2CallToV1Input(engineRequest.profile, engineRequest.selectedServices || [], engineRequest.options || {}) : engineInputs;
    const { lineItems } = require('./pricing-engine').generateEstimate({
      ...sanitizeClientIdentityFields({ ...input }), services: { termite: input.services.termite },
    });
    return lineItems.find((line) => line.service === 'termite_bait')?.pricingKnobs.baitLength || null;
  } catch (err) {
    logger.warn(`[termite-bait-length] posted length dropped: ${err.message}`);
    return null;
  }
}

function replaceStampedLengths(node, own) {
  if (!node || typeof node !== 'object') return;
  if (node.baitLength && own && node.baitLength.feet === own.feet) node.baitLength = own;
  else delete node.baitLength;
  for (const child of Object.values(node)) replaceStampedLengths(child, own);
}

// The row being revised: the walk-up intake's own estimate, or the one an admin names.
async function rowBeingRevised(req) {
  const id = req._intakeEstimateId || (req.techRole === 'admin' && req.body?.options?.reviseEstimateId);
  if (!UUID.test(String(id || ''))) return null;
  const row = await require('../models/db')('estimates').where({ id: String(id) }).first('address', 'estimate_data');
  if (!row) return null;
  return { address: row.address, estimateData: require('./estimate-service-lines').parseEstimateData(row.estimate_data) };
}

async function setPreviewBaitLength(v1Input, req) {
  if (!v1Input?.services?.termite) return setBaitLength([v1Input], { address: null });
  return setBaitLength([v1Input], { address: req.body?.options?.address, saved: await rowBeingRevised(req) });
}

async function setSavedBaitLength(estimateData, { address, storedEstimateData, storedEstimateRow }) {
  const walls = await setBaitLength([estimateData?.engineRequest?.profile, estimateData?.engineInputs], {
    address, saved: storedEstimateData ? { address: storedEstimateRow?.address, estimateData: storedEstimateData } : null,
  });
  replaceStampedLengths(estimateData, walls && (walls.kept || lengthPricedOn(estimateData)));
}

const BAIT_CHECK = 'The county walls and the roof photo do not settle the termite station count. Check it on the photo, then confirm the send. To change it, type the length in the termite bait "Perimeter LF Override" box and save.';

// The saved bait count the county and the photo do not settle, or null.
function uncheckedBaitLength(estimateData) {
  const kept = require('./estimate-tree-shrub-knob-replay').savedBaitLine(estimateData)?.baitLength;
  return kept?.reviewReasons.length ? kept : null;
}

// An earlier check covers the same length with no new reason.
const checkCovers = (before, next) => !next
  || Boolean(before && before.feet === next.feet && next.reviewReasons.every((reason) => before.reviewReasons.includes(reason)));

/** The row about to be scheduled still holds the count staff looked at. */
function assertBaitReviewUnchanged(reviewedRow, lockedRow) {
  const { parseEstimateData } = require('./estimate-service-lines');
  const [before, next] = [reviewedRow, lockedRow].map((row) => uncheckedBaitLength(parseEstimateData(row?.estimate_data)));
  if (checkCovers(before, next)) return;
  throw Object.assign(new Error('The termite station count changed while you were scheduling this estimate and needs a new check. Open it again, check the count, then schedule it.'), { statusCode: 409 });
}

/** A property in the group that was never sent or scheduled still needs its own check. */
function siblingBaitUnchecked(sibling, estimateData) {
  return !sibling.sent_at && sibling.status !== 'scheduled' && uncheckedBaitLength(estimateData) !== null;
}

/** An estimate customers can already open never takes on a count the office has not checked. */
function assertLiveEstimateBaitChecked(row, writeFields) {
  const live = row && (row.sent_at || row.viewed_at || row.status === 'scheduled');
  if (!live || !writeFields?.estimate_data) return;
  const { parseEstimateData } = require('./estimate-service-lines');
  const next = uncheckedBaitLength(parseEstimateData(writeFields.estimate_data));
  const before = sameHome(row.address, writeFields.address) && uncheckedBaitLength(parseEstimateData(row.estimate_data));
  if (checkCovers(before, next)) return;
  throw Object.assign(new Error('The county and the roof photo do not settle the termite station count, and this estimate is already with the customer or scheduled to send. Nothing was saved. Measure the home, type its length in the termite bait "Perimeter LF Override" box and save again.'), { statusCode: 409 });
}

module.exports = {
  setPreviewBaitLength, setSavedBaitLength, savedBaitWalls, BAIT_CHECK, uncheckedBaitLength, assertLiveEstimateBaitChecked, assertBaitReviewUnchanged, siblingBaitUnchecked,
};
