'use strict';

/**
 * County wall lengths for a new termite bait quote (owner ruling 2026-12-23), left on the profile (`enriched.termiteBaitWalls`)
 * for the callers that declare them in lookup-callers.js. Manatee behind GATE_TERMITE_COUNTY_WALLS; Sarasota behind
 * GATE_TERMITE_SARASOTA_WALLS (owner 2026-12-28).
 *
 * The same drawing gives the first floor's size (`enriched.firstFloor`, owner 2027-01-01, GATE_COUNTY_FIRST_FLOOR; county-first-floor.js).
 * Beside it, `firstFloor.underRoofSqFt` is the county's own ground area with the garage and covered porches, for pest prices
 * (owner 2027-01-01, GATE_PEST_GARAGE_PORCH). It comes with the parcel: no drawing, no request.
 *
 * Free sources only: the county's drawing and one roof outline per home, both kept on the cached lookup row by
 * parcel. A measurement that outlasts its caller's deadline still finishes, for the home's next lookup.
 * Any failure leaves the profile without a stamp, so the quote keeps the formula.
 */

const logger = require('../logger');
const { measureCountyDrawing } = require('./county-wall-sketch');
const { manateeFirstFloor, sarasotaFirstFloor } = require('./county-first-floor');
const { measureSarasotaDrawing, readBuildingPage, readPicture } = require('./sarasota-wall-sketch');

const SKETCH_URL = 'https://www.manateepao.gov/wp-content/themes/frontier-child/models/pao-model-sketches.php';
const SARASOTA_URL = 'https://www.sarasotapropertyappraiser.gov';
const REQUEST_TIMEOUT_MS = 4000;
const PHOTO_CROP_METERS = 60;
const EARTH_RADIUS_M = 6378137;
const DEGREES = 180 / Math.PI;
const DETACHED_HOME = /^(?!.*(?:condo|town|duplex|semi|attached|multi|villa|apartment)).*(?:single.?family|detached)/i;

// Street, city, state (a lead's line leaves it out) and ZIP, nothing more: any other piece, or a "city" like 2B, may be a unit.
const WHOLE_ADDRESS = /^[^,]+,\s*[a-z][a-z .'-]{2,}?,?\s+(?:(?:FL|Florida),?\s+)?(\d{5})(?:-\d{4})?(?:,\s*(?:USA|United States))?$/i;

const positive = (value) => (Number(value) > 0 ? Number(value) : null);

// The lookup is sure of the address and saw a detached home there.
function isTrustedDetachedHome(enriched) {
  const { lookupPropertyTypeIsTrustworthy } = require('../lookup-confidence');
  return lookupPropertyTypeIsTrustworthy(enriched) && enriched._observed?.propertyType !== false
    && !enriched.isCommercial && !enriched.residentialUnitLookup && !enriched.multiSitusMasterParcel && DETACHED_HOME.test(enriched.propertyType);
}

// Any photo reader that saw a shared wall. "Unknown" from one reader does not contradict "detached" from another.
function showsSharedWall(aiAnalysis) {
  const listed = aiAnalysis?.aiDivergences;
  const disputes = (Array.isArray(listed) ? listed : []).filter((entry) => entry?.field === 'structureAttachment');
  const reads = [aiAnalysis?.structureAttachment, ...disputes.flatMap((entry) => Object.values(entry))];
  // The merged count is one reader's; `_sharedWallCounts` has them all. A row cached before those were kept is judged on
  // the merged count and every reader's attachment answer, beside the county's own unit count and home type.
  const counts = [aiAnalysis?.sharedWallCount].concat(aiAnalysis?._sharedWallCounts);
  return counts.some((count) => positive(count)) || reads.some((read) => /^(ATTACHED|STACKED)/i.test(read));
}

// The lot the drawing is of has the typed street and ZIP (the county's city is not always the mailing one); neither has a unit.
function isTypedLot(address, { situsAddress: line, situsCity, situsZip }) {
  const { wholeHomeAddress } = require('../lead-draft-measurements')._private;
  const { samePremiseDisplay } = require('../lead-address-unverified');
  // Sarasota's line carries its own city, state and ZIP ("1 TEST ST SARASOTA FL, 34237"); Manatee's is the street alone.
  const situsAddress = String(line || '').replace(new RegExp(`\\s+${situsCity} FL,? ${situsZip}$`, 'i'), '');
  const typedZip = WHOLE_ADDRESS.exec(String(address).trim())?.[1];
  return Boolean(situsZip) && typedZip === String(situsZip).slice(0, 5) && [address, situsAddress].every(wholeHomeAddress) && samePremiseDisplay(address, `${situsAddress}, FL ${situsZip}`);
}

// One detached home on one lot, or null. Any doubt keeps the formula.
function eligibleHome(address, { propertyRecord: record, enriched, satellite, aiAnalysis }) {
  const parcel = record?._parcel;
  if (showsSharedWall(aiAnalysis)) return null;
  if (!COUNTIES[parcel?.county] || !parcel.paoParcelId || !isTypedLot(address, parcel) || !isTrustedDetachedHome(enriched)) return null;
  if (parcel.residentialUnits !== 1 || parcel.buildingCount > 1 || record.unitCount > 1) return null;
  const livingSqFt = positive(parcel.livingAreaSqft);
  return livingSqFt && { county: parcel.county, parcelId: String(parcel.paoParcelId), livingSqFt, firstFloorUnderRoofSqFt: positive(parcel.firstFloorUnderRoofSqft), polygon: parcel.polygon, point: satellite || {} };
}

async function measureManatee({ parcelId, livingSqFt, firstFloorUnderRoofSqFt }) {
  const res = await fetch(`${SKETCH_URL}?parid=${encodeURIComponent(parcelId)}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`county drawing ${res.status}`);
  const body = await res.json();
  const { cols, rows } = typeof body === 'string' ? JSON.parse(body) : body;
  if (!Array.isArray(rows)) throw new Error('county drawing has no rows');
  const names = (cols || []).map((col) => String(col?.title || col?.data || col)); // for rows that answer as arrays
  const read = rows.map((row) => (Array.isArray(row) ? Object.fromEntries(names.map((name, i) => [name, row[i]])) : row));
  if (read.some((row) => String(row?.PARID ?? '') !== parcelId)) throw new Error('county drawing is for another parcel');
  return { ...measureCountyDrawing(read), firstFloorSqFt: manateeFirstFloor(read, livingSqFt, firstFloorUnderRoofSqFt) };
}

async function fetchSarasota(path) {
  const res = await fetch(`${SARASOTA_URL}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`county drawing ${res.status}`);
  return res;
}

async function measureSarasota(home) {
  const page = await fetchSarasota(`/propertysearch/Building/Show?strap=${encodeURIComponent(home.parcelId)}&num=1`);
  const { rows, picture, reason } = readBuildingPage(await page.text(), home);
  if (reason) return { ok: false, reason };
  const image = await fetchSarasota(picture);
  const walls = measureSarasotaDrawing(await readPicture(Buffer.from(await image.arrayBuffer())), rows);
  return { ...walls, firstFloorSqFt: sarasotaFirstFloor(rows, home.livingSqFt) };
}

// No Sarasota home goes to the office (owner 2026-12-28). The county draws no pool cages, so a home with one keeps the
// formula, and so does a home whose roof outline is missing or gives another station count (`needsRoof`).
const COUNTIES = {
  Manatee: { measure: measureManatee, canQuote: () => require('../../config/feature-gates').termiteCountyWallsLive() },
  Sarasota: {
    measure: measureSarasota,
    needsRoof: true,
    canQuote: (result) => require('../../config/feature-gates').termiteSarasotaWallsLive()
      && !cageSeenInPhoto(result) && result.propertyRecord._parcel.openPoolPermit !== true,
  },
};

// The nearest roof can be a neighbor's: it counts only when most of the ground it covers, read every meter, is on this
// parcel. No more than most: the roof map and the parcel map can sit a few meters apart.
function roofIsOnParcel(ring, { xmin, ymin, xmax, ymax }, polygon) {
  const { pointInsidePolygon } = require('./parcel-gis');
  const roof = [ring.map(({ x, y }) => [x, y])];
  const steps = Array.from({ length: PHOTO_CROP_METERS * 1.5 }, (_, i) => (i + 0.5) / PHOTO_CROP_METERS - 0.25); // -0.25 to 1.25, as far as an outline runs
  const spots = steps.flatMap((x) => steps.map((y) => ({ x, y }))).filter(({ x, y }) => pointInsidePolygon(roof, x, y));
  const inside = spots.filter(({ x, y }) => {
    const lng = ((xmin + x * (xmax - xmin)) / EARTH_RADIUS_M) * DEGREES;
    const lat = Math.atan(Math.sinh((ymax - y * (ymax - ymin)) / EARTH_RADIUS_M)) * DEGREES;
    return pointInsidePolygon(polygon, lng, lat);
  });
  return inside.length > spots.length / 2;
}

async function fetchRoofOutlineFt({ county, point: { lat, lng }, polygon }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !polygon?.length) return null;
  const { cropBounds, buildMetricFrame } = require('../roof-imagery-geometry');
  const [xmin, ymin, xmax, ymax] = cropBounds(lat, lng, PHOTO_CROP_METERS);
  const extent = { xmin, ymin, xmax, ymax };
  const outline = await shareRequest(`roof|${lat}|${lng}`, () => require('../exclusion-starter-footprint')
    .fetchStarterFootprint(lat, lng, county, buildMetricFrame(extent, 512, 512, lat)));
  return outline && roofIsOnParcel(outline.points, extent, polygon) ? positive(outline.perimeterFt) : null;
}

const inFlight = new Map(); // lookups at the same moment share each request; each judges the answer on its own parcel
function shareRequest(key, ask) {
  if (!inFlight.has(key)) inFlight.set(key, ask().finally(() => inFlight.delete(key)));
  return inFlight.get(key);
}

// What the county says now. A drawing kept before first floors were read keeps its walls and gains only the floor, and a county
// that is down never costs the caller the walls it already had.
async function askCounty(home, known) {
  try {
    const measured = await shareRequest(`drawing|${home.parcelId}`, () => COUNTIES[home.county].measure(home));
    const firstFloorSqFt = measured.firstFloorSqFt ?? null;
    return known ? { ...known, firstFloorSqFt } : { parcelId: home.parcelId, ...measured, firstFloorSqFt, photoFt: null };
  } catch (err) {
    if (known) return known;
    throw err;
  }
}

// A drawing we cannot trust is kept too, so it is asked for once. It is kept before the photo is in, then completed.
async function measureAndKeep(address, home, known, { mayKeep, rowVersion, needsFloor = false, needsRoof = true }, soFar) {
  const keep = async (walls, replaces) => {
    if (mayKeep) await require('./lookup-cache').attachCountyWallsToCachedLookup(address, walls, { replaces, ...rowVersion });
    return walls;
  };
  const photo = needsRoof && !known?.photoFt ? fetchRoofOutlineFt(home).catch(() => null) : null;
  let walls = known;
  if (!walls || (needsFloor && walls.firstFloorSqFt === undefined)) {
    walls = await askCounty(home, known);
    soFar.walls = walls; // before the write: a slow save never costs the caller its drawing
    if (walls !== known && walls.reason !== 'no_drawing') await keep(walls, known);
  }
  const photoFt = walls.ok ? await photo : null;
  if (!photoFt) return walls;
  soFar.walls = { ...walls, photoFt };
  return keep(soFar.walls, walls);
}

// Out of time: the drawing alone when it is in (the quote then asks for a check, for want of a photo), else an error.
function waitAtMost(run, ms, soFar) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => (soFar.walls ? resolve(soFar.walls) : reject(new Error('lookup time is up'))), ms);
  });
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

async function readOrMeasure(address, result, home, { options, wantsBait, wantsFloor }, deadline) {
  const kept = result.propertyRecord._countyWalls;
  const known = kept?.parcelId === home.parcelId ? kept : null;
  const backfill = options.termiteBaitBackfill === true;
  const has = known || { ok: true };
  const needsFloor = wantsFloor && has.firstFloorSqFt === undefined;
  const needsRoof = wantsBait && has.ok && !has.photoFt;
  if ((options.cacheOnly === true && !backfill) || !(needsFloor || needsRoof)) return known;
  const soFar = { walls: known };
  const meta = result.meta || {};
  const run = measureAndKeep(address, home, known, {
    mayKeep: options.persist !== false || backfill,
    rowVersion: { attemptId: meta.attemptId, dataSavedAt: meta.cachedAt },
    needsFloor, needsRoof,
  }, soFar);
  return deadline ? waitAtMost(run, Math.max(0, deadline - Date.now()), soFar) : run;
}

function cageSeenInPhoto({ aiAnalysis, enriched }) {
  const { lookupConfidenceIsAdequate, lookupDisputedPhotoFields } = require('../lookup-confidence');
  // A cage by an unconfirmed pool may be the neighbor's.
  const poolFlagged = enriched.pool !== 'YES' || (enriched.fieldVerifyFlags || []).some((flag) => /pool/i.test(flag?.field));
  const stalePhoto = enriched.turfObservation === 'unobservable'; // taken before the home was built
  return aiAnalysis?.poolCage === 'YES' && enriched._observed?.poolCage !== false && !poolFlagged && !stalePhoto
    && lookupConfidenceIsAdequate(enriched, { requireExplicitScore: true })
    && !lookupDisputedPhotoFields(aiAnalysis).has('poolCage');
}

// Why this home keeps the formula, or null when its walls set the count.
function formulaReason(walls, { needsRoof }) {
  if (!walls.ok) return walls.reason;
  const { roofConfirmsWalls } = require('../pricing-engine/termite-bait-length');
  const { countNewQuoteStations } = require('../pricing-engine/service-pricing');
  return needsRoof && !roofConfirmsWalls(walls, countNewQuoteStations) ? 'roof_not_confirmed' : null;
}

// What the profile carries for the pricer.
function stampFor(home, walls, result) {
  return {
    wallsFt: walls.wallsFt,
    aroundCageFt: walls.aroundCageFt ?? null,
    photoFt: walls.photoFt ?? null,
    // A cage the photo saw, or one an open county permit says the drawing may not have yet. A permit never confirms a
    // cage the drawing already has: only the photo does.
    cageSeen: cageSeenInPhoto(result) || (!walls.aroundCageFt && result.propertyRecord._parcel.openPoolPermit === true),
    livingSqFt: home.livingSqFt,
    ...(COUNTIES[home.county].needsRoof ? { roofConfirmed: true } : {}),
  };
}

function baitStamp(home, walls, result) {
  const reason = formulaReason(walls, COUNTIES[home.county]);
  logger.info(`[termite-bait-walls] ${home.county} ${reason ? `formula kept: ${reason}` : 'walls measured'}`);
  return reason ? {} : { termiteBaitWalls: stampFor(home, walls, result) };
}

// Only a home with living area upstairs needs it. The story count is the lookup's: a count typed over it later drops the stamp.
function floorStamp(home, walls, { enriched }) {
  const sqFt = positive(walls.firstFloorSqFt);
  const livingSqFt = positive(enriched.homeSqFt); // the size this lookup hands out, so a price can tell a typed one
  if (!sqFt || sqFt >= livingSqFt) return {};
  // The slab, attic and perimeter prefills were worked out from the even split; they stand on the same floor.
  const split = positive(enriched.estimatedSlabSqFt);
  return {
    firstFloor: { ...enriched.firstFloor, sqFt, livingSqFt, stories: positive(enriched.stories) || 1 },
    ...(split ? {
      estimatedSlabSqFt: sqFt, estimatedAtticSqFt: sqFt,
      estimatedPerimeterLF: Math.round(enriched.estimatedPerimeterLF * Math.sqrt(sqFt / split)),
    } : {}),
  };
}

// Manatee gives the first floor under roof. Sarasota gives every floor together, so only a home its record says has one floor counts.
function groundUnderRoofSqFt(home, { propertyRecord: record, enriched }) {
  if (home.county === 'Manatee') return home.firstFloorUnderRoofSqFt;
  const { storiesSourceForPricing } = require('../estimator-engine/draft-builder');
  const oneFloor = Number(enriched.stories) === 1 && enriched.storiesSource !== 'default'
    && storiesSourceForPricing({ stories: enriched.stories, storiesEvidence: record._storiesEvidence || null }) === 'lookup';
  return oneFloor ? positive(record._parcel.groundAreaSqft) : null;
}

// The result with the garage and covered porches on its profile, or the result as it was.
function withUnderRoof(home, result) {
  const underRoofSqFt = groundUnderRoofSqFt(home, result);
  if (!underRoofSqFt) return result;
  const { enriched } = result;
  const firstFloor = { livingSqFt: positive(enriched.homeSqFt), stories: positive(enriched.stories) || 1, underRoofSqFt };
  return { ...result, enriched: { ...enriched, firstFloor } };
}

// What this caller declared, with the gates as they are now.
function wantedFrom(options, home, result) {
  const gates = require('../../config/feature-gates');
  // A home sized from anything but the county's living area keeps the split: the county's sizes add up to another home.
  const countySized = options.countyFirstFloor === true
    && Math.abs(Number(result.enriched.homeSqFt) - home.livingSqFt) <= home.livingSqFt * 0.02;
  return {
    wantsFloor: countySized && gates.countyFirstFloorLive(),
    wantsRoof: countySized && gates.pestGaragePorchLive(),
    wantsBait: options.termiteBaitWalls === true && COUNTIES[home.county].canQuote(result),
  };
}

/** The lookup result with the stamps its caller declared on its profile, or the result untouched. Never throws. `deadline`: epoch ms, or null for no limit. */
async function withCountyDrawing(address, lookup, options = {}, deadline = null) {
  let result = lookup;
  if (options.termiteBaitWalls !== true && options.countyFirstFloor !== true) return result;
  try {
    const home = eligibleHome(address, result || {});
    if (!home) return result;
    const { wantsFloor, wantsBait, wantsRoof } = wantedFrom(options, home, result);
    if (wantsRoof) result = withUnderRoof(home, result); // before the drawing: a county that is down never costs it
    if (!wantsBait && !wantsFloor) return result;
    const walls = await readOrMeasure(address, result, home, { options, wantsBait, wantsFloor }, deadline);
    if (!walls) return result;
    const stamps = { ...(wantsFloor ? floorStamp(home, walls, result) : {}), ...(wantsBait ? baitStamp(home, walls, result) : {}) };
    return Object.keys(stamps).length ? { ...result, enriched: { ...result.enriched, ...stamps } } : result;
  } catch (err) {
    logger.warn(`[termite-bait-walls] formula and even split kept: ${err.message}`);
    return result;
  }
}

// Parcels this process already asked about for a visit: a card opened again does not ask twice for a drawing the county does not have.
const askedForVisits = new Set();

/**
 * The county drawing for a pest visit's outside sprays (owner 2026-12-24, Manatee only), or null. Reads the home's cached lookup row and starts no
 * lookup. A home with no kept drawing has it asked for once, in the background: the card never waits, and the next one has it.
 * No gate: the feet go on a technician's form, and a termite quote reads a kept drawing only through withCountyDrawing above.
 */
function countyWallsForVisit(address, row) {
  try {
    const record = row?.property_record;
    const coordinate = (value) => (value == null ? null : Number(value));
    const home = record && eligibleHome(address, {
      propertyRecord: record, enriched: row.enriched_snapshot, aiAnalysis: row.ai_analysis, satellite: { lat: coordinate(row.lat), lng: coordinate(row.lng) },
    });
    if (home?.county !== 'Manatee') return null;
    const kept = record._countyWalls;
    if (kept?.parcelId === home.parcelId) return kept.ok ? kept : null;
    if (!askedForVisits.has(home.parcelId)) {
      askedForVisits.add(home.parcelId);
      const rowVersion = { attemptId: row.payload_attempt_id, dataSavedAt: row.data_saved_at };
      measureAndKeep(address, home, null, { mayKeep: true, rowVersion }, {})
        .catch((err) => logger.warn(`[termite-bait-walls] no county drawing for a visit: ${err.message}`));
    }
  } catch (err) {
    logger.warn(`[termite-bait-walls] county drawing not read for a visit: ${err.message}`);
  }
  return null;
}

module.exports = { withCountyDrawing, countyWallsForVisit };
