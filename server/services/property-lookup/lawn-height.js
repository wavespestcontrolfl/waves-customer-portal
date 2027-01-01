/**
 * Lawn size for Manatee, Sarasota and Charlotte homes from the newest county photo and the free 2018 USGS height survey
 * (owner 2027-01-01 "Yes, and what about Sarasota and Charlotte County?"). No staff step, no charge.
 *
 * Two separate switches, both off by default:
 * - GATE_LAWN_HEIGHT_RECORD measures after a lookup is saved and stores the size beside today's in
 *   property_record._lawnHeight. It changes no size and no price.
 * - GATE_LAWN_HEIGHT_PRICING lets `applyLawnHeightPrice` put a size with no doubts on a Manatee or Charlotte home, and
 *   measures a lot during its first lookup. That function is the only place this size can reach a price.
 */
'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const logger = require('../logger');
const gates = require('../../config/feature-gates');
const { COUNTY_IMAGERY, countyKey } = require('../roof-imagery-geometry');
const { outerRing } = require('./parcel-gis');
const { SURVEY_YEAR } = require('./lawn-height-points');
const { frameFor, readLawnSources } = require('./lawn-height-sources');
const { applyPixelTurfToEnriched } = require('./manatee-pixel-turf');
const { polygonAreaSqFt } = require('./manatee-pixel-turf-math');
const { version: MODEL_VERSION } = require('./lawn-height-model.json');

const WORKER_PATH = path.join(__dirname, 'lawn-height-worker.js');
const SOURCES_MS = 30000;
const WORKER_MS = 20000;
const MAX_LOT_SQFT = 43560;
const CEILING_SLACK = 1.15;
const COUNTIES = new Set(['manatee', 'sarasota', 'charlotte']);
// Sarasota is measured but never priced from: on the 33 outlined homes with both sizes it was no closer than today's.
const PRICED_COUNTIES = new Set(['manatee', 'charlotte']);
const FIRST_QUOTE_WAIT_MS = 2000; // How long a first quote waits once the rest of its lookup is done.

const METHOD = 'county_photo_height';

let running = null; // The home being measured now: { parcelId, reading }.

const yearBuiltOf = (enriched) => Number(enriched?.yearBuilt) || null;
const mayPrice = (parcel) => gates.lawnHeightPricingLive() && PRICED_COUNTIES.has(countyKey(parcel?.county));

/** Why this home is not measured, or null. */
function skipReason(parcel, enriched) {
  const county = countyKey(parcel.county);
  const ring = outerRing(parcel.polygon);
  if (!COUNTIES.has(county)) return 'other_county';
  if (enriched.isCommercial || enriched.unitScopedLookup) return 'not_a_house';
  if (!/^(single[ _-]?family|sfr)$/i.test(String(enriched.propertyType || '').trim())) return 'not_a_house';
  if (!(ring?.length >= 4)) return 'no_lot_line';
  if (parcel.polygon.length > 1) return 'lot_in_parts';
  // A home finished in the photo's own year can still be dirt in it.
  return Number(enriched.yearBuilt) >= COUNTY_IMAGERY[county].year ? 'newer_than_photo' : null;
}

function measureInWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { workerData });
    const timer = setTimeout(() => {
      reject(new Error('worker_timeout'));
      worker.terminate();
    }, WORKER_MS);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker_exit_${code}`));
    });
  });
}

/** Measures one home. Always returns a reading: `status` is 'ok', or 'fallback' with the reason. Never throws. */
async function measureHome({ parcel, enriched, fetchImpl = global.fetch, runWorker = measureInWorker }) {
  const startedAt = Date.now();
  const stamp = (reading) => ({
    version: MODEL_VERSION, yearBuilt: yearBuiltOf(enriched), lookupLotSqFt: enriched.lotSqFt ?? null, ...reading, elapsedMs: Date.now() - startedAt, measuredAt: new Date().toISOString(),
  });
  try {
    const county = countyKey(parcel.county);
    const skip = skipReason(parcel, enriched);
    if (skip) return stamp({ status: 'fallback', reason: skip });
    const frame = frameFor(outerRing(parcel.polygon));
    if (!frame || polygonAreaSqFt(frame.lot) > MAX_LOT_SQFT) return stamp({ status: 'fallback', reason: 'lot_too_large' });
    const signal = AbortSignal.timeout(SOURCES_MS);
    const sources = await readLawnSources({ county, frame, fetchImpl, signal });
    const reading = await runWorker({ county, frame, ...sources, yearBuilt: yearBuiltOf(enriched) });
    return stamp({ ...reading, photoYear: COUNTY_IMAGERY[county].year });
  } catch (err) {
    return stamp({ status: 'fallback', reason: 'read_failed', detail: err?.message || 'unknown' });
  }
}

/** Measures one home unless another is being measured. Asked again for the home being measured now, waits for that reading. */
async function measureAlone(options) {
  const { parcelId } = options.parcel;
  if (running) return parcelId && running.parcelId === parcelId ? running.reading : null;
  const reading = measureHome(options);
  running = { parcelId, reading };
  try {
    return await reading;
  } finally {
    running = null;
  }
}

/**
 * Starts on a lot while the slower parts of its lookup run, so that a first quote can use the size too. Resolves to the
 * lot's saved reading, a new one, or null. Starts nothing unless quotes in this county may use the size.
 */
function startFirstQuoteLawn(propertyRecord, find, measureOptions) {
  const parcel = propertyRecord?._parcel;
  if (!mayPrice(parcel) || !parcel.parcelId) return null;
  const enriched = {
    isCommercial: propertyRecord.isCommercial,
    propertyType: propertyRecord.propertyType || 'Single Family',
    yearBuilt: propertyRecord.yearBuilt ?? parcel.yearBuilt,
  };
  const measure = () => measureAlone({ parcel, enriched, ...measureOptions });
  return find(parcel, MODEL_VERSION).then((saved) => saved || measure()).catch(() => null);
}

function atMost(ms, promise) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, null); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The house is on the same side of the height survey as when it was measured; that is all the year decides. */
const sameHouse = (reading, enriched) => (reading.yearBuilt > SURVEY_YEAR) === (yearBuiltOf(enriched) > SURVEY_YEAR);

/** A reading as it applies to this lookup of the lot, or null when a size found earlier is no longer for this house. */
function forThisLookup(reading, parcel, enriched) {
  if (reading?.status === 'ok' && (!sameHouse(reading, enriched) || skipReason(parcel, enriched))) return null;
  return reading && { ...reading, lookupLotSqFt: reading.lookupLotSqFt ?? enriched.lotSqFt ?? null };
}

/**
 * Puts this lot's reading on a fresh lookup and lets the pricing decision below see it: the one `started` above, or the
 * saved one, so a lot is measured once however often its address is looked up. A late or failed one leaves today's size.
 * `find(parcel, version)` runs only while a switch is on. A home rebuilt since then is measured again.
 */
async function carryLawnHeight({ propertyRecord, enriched }, find, started = null) {
  if (!gates.lawnHeightRecordLive() && !gates.lawnHeightPricingLive()) return;
  const parcel = propertyRecord?._parcel;
  if (!parcel?.parcelId || !enriched) return;
  const found = await atMost(FIRST_QUOTE_WAIT_MS, started || find(parcel, MODEL_VERSION).catch(() => null));
  const reading = forThisLookup(found, parcel, enriched);
  if (reading?.status !== 'ok') return;
  propertyRecord._lawnHeight = { ...todaysSize(enriched, {}), ...reading };
  applyLawnHeightPrice({ propertyRecord, enriched });
}

/** Today's size and where it came from, as the lookup has it. Kept from before when this size is already the one used. */
function todaysSize(enriched, reading) {
  if (enriched.turfMethod === METHOD) return { todaySf: reading.todaySf, todaySource: reading.todaySource };
  return { todaySf: enriched.estimatedTurfSf ?? null, todaySource: enriched.turfMethod || enriched.turfSource || null };
}

/**
 * After a lookup is saved: stores this lot's reading on it with today's size beside it, measuring only a lot that has no
 * reading yet, or waiting for the one a first quote started. Runs in the background, one home at a time, and never throws.
 */
async function recordLawnHeight({ result: { propertyRecord, enriched }, attach, ...measureOptions }) {
  const { _parcel: parcel, _lawnHeight: saved } = propertyRecord;
  if (!gates.lawnHeightRecordLive() || !parcel?.polygon || !enriched) return;
  try {
    const reading = forThisLookup(saved || await measureAlone({ parcel, enriched, ...measureOptions }), parcel, enriched);
    if (reading) await attach({ ...reading, ...todaysSize(enriched, reading) });
  } catch (err) {
    logger.warn('[lawn-height] record failed', { message: err?.message || 'unknown' });
  }
}

/**
 * The pricing decision. Puts a reading's size on the home only while GATE_LAWN_HEIGHT_PRICING is on, the county is one
 * that prices from it, the reading has no doubts, the lot is still the one measured, and no person has confirmed a size.
 * Returns whether it did; otherwise the home keeps today's size.
 */
function applyLawnHeightPrice({ propertyRecord, enriched }) {
  const { _parcel: parcel, _lawnHeight: reading } = propertyRecord || {};
  if (!mayPrice(parcel) || !enriched) return false;
  if (reading?.status !== 'ok' || reading.version !== MODEL_VERSION || reading.reasons.length) return false;
  if (enriched.measuredTurfSf != null || enriched.turfObservation === 'unobservable') return false;
  if (Math.abs((enriched.lotSqFt ?? 0) - (reading.lookupLotSqFt ?? 0)) > 1) return false;
  if (enriched.countyTurfCeilingSf != null && reading.inLotSf > enriched.countyTurfCeilingSf * CEILING_SLACK) return false;
  applyPixelTurfToEnriched(enriched, {
    version: reading.version, flightYear: reading.photoYear, imageryWindow: String(reading.photoYear),
    sourceLabel: 'County photo and height survey',
    inLotSf: reading.inLotSf, stripSf: reading.stripSf, totalSf: reading.totalSf, lookupLotSqFt: reading.lookupLotSqFt,
  }, METHOD);
  return true;
}

module.exports = { applyLawnHeightPrice, carryLawnHeight, measureHome, recordLawnHeight, startFirstQuoteLawn };
