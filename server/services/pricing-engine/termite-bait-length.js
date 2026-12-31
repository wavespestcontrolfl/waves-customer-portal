'use strict';

/**
 * The length a termite bait quote counts stations on, when the county's wall
 * drawing measured the home (owner ruling 2026-12-23 "exact station count").
 *
 * `property.termiteBaitWalls` is the stamp a property lookup leaves on the
 * quote's own inputs (services/property-lookup/termite-bait-walls.js, behind
 * GATE_TERMITE_COUNTY_WALLS). This module only reads it: no gate, no I/O, so a
 * saved quote replays the same way whatever the gate says today. It counts on a
 * stamp only when server code vouched for that very object (vouchForBaitWalls):
 * one that came in with a request, an agent draft or stored inputs is ignored.
 *
 * A replayed quote (options.knobs) keeps the length it was sold on and ignores
 * any stamp: a newer lookup saved beside an older quote never re-prices it.
 */

const COUNTY_WALLS_SOURCE = 'county_walls';
// The stamp measured the home being quoted only while the two living areas agree.
const LIVING_AREA_TOLERANCE = 0.10;
// The formula itself is often wrong, so only a wide miss is worth a look.
const FORMULA_BAND = 0.40;
// A roof outline runs past the walls: 1.5 ft of eave around a rectangle adds 12 ft.
const EAVE_ALLOWANCE_FT = 12;
const NOT_A_DETACHED_HOME = /condo|town|duplex|triplex|quad|attached|multi|villa|apartment|commercial/i;

const REASONS = Object.freeze({
  PHOTO: 'termite_bait_county_photo_disagree',
  NO_PHOTO: 'termite_bait_photo_unavailable',
  CAGE: 'termite_bait_cage_unconfirmed',
  FORMULA: 'termite_bait_length_unusual',
});
const REASON_SET = new Set(Object.values(REASONS));

const vouched = new WeakSet();
/** Call only on walls the server measured or read back from its own saved quote. */
function vouchForBaitWalls(walls) {
  if (walls && typeof walls === 'object') vouched.add(walls);
  return walls;
}

const feet = (value) => {
  const n = Math.round(Number(value));
  return n > 0 ? n : null;
};

const isCountyBaitReview = (line) => Array.isArray(line?.manualReviewReasons)
  && line.manualReviewReasons.some((reason) => REASON_SET.has(reason));

// The stored form: { source, feet, reviewReasons }. Anything else reads as null.
function keptBaitLength(value) {
  const length = feet(value?.feet);
  if (!length || value.source !== COUNTY_WALLS_SOURCE) return null;
  const reviewReasons = (Array.isArray(value.reviewReasons) ? value.reviewReasons : []).filter((r) => REASON_SET.has(r));
  return { source: COUNTY_WALLS_SOURCE, feet: length, reviewReasons };
}

function photoReason({ wallsFt, aroundCageFt, photoFt }, stationsFor) {
  if (!feet(photoFt)) return REASONS.NO_PHOTO;
  const photo = stationsFor(Math.max(1, photoFt - EAVE_ALLOWANCE_FT));
  // The photo outline may or may not take in the cage roof, so it may agree with either count, not land between them.
  const counts = [stationsFor(wallsFt), stationsFor(feet(aroundCageFt) || wallsFt)];
  return counts.some((count) => Math.abs(photo - count) <= 1) ? null : REASONS.PHOTO;
}

/** Does the roof outline give the walls' own station count, one either way? */
const roofConfirmsWalls = (walls, stationsFor) => photoReason(walls, stationsFor) === null;

// A whole home's walls never count stations for a unit, an attached home or a business.
const isDetachedHome = (property) => property.isCommercial !== true && property.unitScoped !== true
  && !NOT_A_DETACHED_HOME.test(String(property.propertyType || ''));

function stampFitsHome(stamp, property) {
  const county = Number(stamp.livingSqFt);
  const quoted = Number(property.homeSqFt);
  return county > 0 && quoted > 0 && Math.abs(county - quoted) <= county * LIVING_AREA_TOLERANCE;
}

/**
 * → { source, feet, reviewReasons } or null (the caller keeps today's order).
 * `formulaFt` is today's formula for the same home; `stationsFor(ft)` the
 * quote's own station count.
 */
function resolveCountyBaitLength({ property = {}, knobs = null, formulaFt = null, stationsFor }) {
  if (!isDetachedHome(property)) return null;
  if (knobs) return keptBaitLength(knobs.baitLength);
  const stamp = property.termiteBaitWalls;
  if (!vouched.has(stamp)) return null;
  // A revision hands back the length the saved quote was priced on.
  if (stamp.kept) return keptBaitLength(stamp.kept);
  const wallsFt = feet(stamp.wallsFt);
  if (!wallsFt || !stampFitsHome(stamp, property)) return null;
  const cageFt = feet(stamp.aroundCageFt);
  const length = cageFt || wallsFt;
  const formula = Number(formulaFt);
  return {
    source: COUNTY_WALLS_SOURCE,
    feet: length,
    // Settled at the lookup, where the roof outline agreed (Sarasota, owner 2026-12-28): nothing is left for the office.
    reviewReasons: stamp.roofConfirmed === true ? [] : [
      photoReason({ ...stamp, wallsFt }, stationsFor),
      // Only one of the two has a cage: the office settles which way around the stations go.
      Boolean(cageFt) !== (stamp.cageSeen === true) ? REASONS.CAGE : null,
      formula > 0 && Math.abs(length - formula) > formula * FORMULA_BAND ? REASONS.FORMULA : null,
    ].filter(Boolean),
  };
}

module.exports = { vouchForBaitWalls, roofConfirmsWalls, resolveCountyBaitLength, keptBaitLength, isCountyBaitReview, COUNTY_WALLS_SOURCE, REASONS };
