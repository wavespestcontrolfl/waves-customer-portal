'use strict';

/**
 * Route-anchored Neighbor-Parcel Pest-Only Blitz Engine (owner 2026-12-18 "ok do tehse";
 * vetted by Fable 5.2 + Astra 6.3).
 *
 * Guardrails enforced by code:
 *   1. Quarterly Pest ONLY — never prices Lawn or bundle from county parcel lot size,
 *      and requires verified living sqft, lot sqft, and story count (never defaults stories to 1).
 *   2. Deny-by-default owner-approved subdivision allowlist using exact base-plat matching
 *      (`subdivisionBaseName` — never loose prefix matching).
 *   3. Full fail-closed suppression — excludes ALL existing & former customers (`customers` +
 *      `customer_properties`), open leads (`leads`), active/recent estimates (`estimates`),
 *      and recent 90-day `neighbor_blitz` drops using canonical `streetKey` + `normalizeZip`.
 *   4. Zero county owner names stored (`recipient_names: []`, `seller_names: []`).
 *   5. Zero `source_customer_id` ever written to `mail_prospects` or exposed publicly.
 *   6. Hard pilot cap: <= 15 anchor stops per run, <= 5 same-street-first neighbors/stop.
 *   7. Anchor price parity warning printed ONLY on the internal office review sheet
 *      (never on the technician route sheet — technicians see zero prices).
 *   8. Print manifest displays primary price as "$X per application" and optional average
 *      as "$Y a month average" plus setup fee (never "$X/mo").
 */

const crypto = require('crypto');
const {
  countyUseDescToPropertyType,
  dorMajorCategory,
  subdivisionBaseName,
} = require('../property-lookup/county-parcel-gis');
const { lookupNearbyCountyParcels } = require('../property-lookup/county-parcel-nearby');
const { streetKey, normalizeZip } = require('../customer-properties');
const { parseRawAddress } = require('../../utils/address-normalizer');
const { etDateString, addETDays, dateOnlyString } = require('../../utils/datetime-et');
const { toPrice } = require('../prospects/mail-list');
const { snapshotOf, printedPriceOf, perApplicationLabel, labelPrice } = require('./mailed-record');
const { priceHome } = require('./home-quote');

const LIST_KEY = 'neighbor_blitz';
const SOURCE_KEY = 'neighbor_blitz';
const MAX_STOPS_PER_RUN = 15;
const MAX_NEIGHBORS_PER_STOP = 5;
const RECENT_DROP_COOLDOWN_DAYS = 90;
const PORTAL_BASE_URL = (process.env.PUBLIC_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

function streetPart(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parsed = parseRawAddress(s);
  if (parsed && parsed.line1) return parsed.line1;
  return s.split(',')[0].trim();
}

function normalizeStreetLine(raw) {
  return streetKey(streetPart(raw));
}

function addressMatchKey(line1, zip) {
  const street = normalizeStreetLine(line1);
  if (!street || !/^\d+/.test(street)) return null;
  const parsedZip = !zip ? parseRawAddress(String(line1 || '')).zip : null;
  const z = normalizeZip(zip || parsedZip);
  return z ? `${street}|${z}` : street;
}

function streetNameOnly(line1) {
  const withoutNum = streetPart(line1).replace(/^\s*\d+[A-Za-z]?(?:-\d+)?\s+/, '').trim();
  return streetKey(withoutNum);
}

function normalizeSubdivision(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Parses owner-approved subdivisions into `{ exact, base }`.
 * Base-plat matching is enabled ONLY when the operator explicitly approved the
 * unphased base subdivision (e.g. "SILVERLEAF"). A phase-specific approval
 * (e.g. "SILVERLEAF PHASE 1") matches ONLY that exact phase and never authorizes
 * "SILVERLEAF PHASE 2" or "SILVERLEAF".
 */
function parseApprovedSubdivisions(input) {
  const rawList = Array.isArray(input) ? input : String(input || '').split(/[,\n;]+/);
  const exactSet = new Set();
  const baseSet = new Set();
  for (const item of rawList) {
    const exact = normalizeSubdivision(item);
    const base = normalizeSubdivision(subdivisionBaseName(item));
    if (!exact) continue;
    exactSet.add(exact);
    if (base && base === exact) baseSet.add(base);
  }
  return { exact: exactSet, base: baseSet };
}

function hasApprovedSubdivisions(allow) {
  if (allow instanceof Set) return allow.size > 0;
  return Boolean(allow && allow.exact instanceof Set && allow.exact.size > 0);
}

function isApprovedSubdivision(subdivision, allow) {
  if (!hasApprovedSubdivisions(allow)) return false;
  const exact = normalizeSubdivision(subdivision);
  if (!exact) return false;
  if (allow instanceof Set) {
    if (allow.has(exact)) return true;
    const base = normalizeSubdivision(subdivisionBaseName(subdivision));
    return Boolean(base && allow.has(base));
  }
  if (allow.exact.has(exact)) return true;
  const base = normalizeSubdivision(subdivisionBaseName(subdivision));
  return Boolean(base && allow.base.has(base));
}

function isSingleFamilyResidentialParcel(parcel) {
  if (!parcel || !parcel.parcelId || !parcel.situsAddress) return false;
  if (!(Number(parcel.livingAreaSqft) > 0) || !(Number(parcel.lotSqft) > 0)) return false;
  const stories = Number(parcel.stories);
  if (!Number.isFinite(stories) || stories < 1 || stories > 4) return false;
  const units = Number(parcel.residentialUnits);
  if (Number.isFinite(units) && units > 1) return false;
  const desc = String(parcel.landUseDescription || '').trim();
  const byDesc = desc ? countyUseDescToPropertyType(desc) : null;
  if (byDesc) return byDesc === 'Single Family';
  const dor = dorMajorCategory(parcel.dorUseCode);
  return /^(?:01|001)$/.test(dor);
}

function addKeysToSet(set, rows, lineField = 'address_line1', zipField = 'zip') {
  for (const row of rows || []) {
    const key = addressMatchKey(row?.[lineField], row?.[zipField]);
    if (key) set.add(key);
    const bare = normalizeStreetLine(row?.[lineField]);
    if (bare && /^\d+/.test(bare)) set.add(bare);
  }
}

/**
 * Loads ALL addresses that must NEVER receive a neighbor door hanger.
 * Fails CLOSED on any database error (never swallows errors into empty arrays).
 */
async function loadExcludedAddressKeys(conn, { now = new Date() } = {}) {
  const excluded = new Set();
  const cooldownFloor = addETDays(now, -RECENT_DROP_COOLDOWN_DAYS);
  const cooldownDateStr = etDateString(cooldownFloor);
  const [customers, properties, leads, estimates, recentDrops] = await Promise.all([
    conn('customers').select('address_line1', 'zip'),
    conn('customer_properties').select('address_line1', 'zip'),
    conn('leads').whereNull('deleted_at').whereNotNull('address').select('address', 'zip'),
    conn('estimates').whereNull('archived_at').whereNotNull('address').select('address'),
    conn('mail_prospects')
      .where({ list_key: LIST_KEY })
      .where((qb) => qb.where('created_at', '>=', cooldownFloor)
        .orWhere('priced_at', '>=', cooldownFloor)
        .orWhere('mailed_at', '>=', cooldownFloor)
        .orWhere('recorded_date', '>=', cooldownDateStr))
      .select('address_line1', 'zip'),
  ]);
  addKeysToSet(excluded, customers, 'address_line1', 'zip');
  addKeysToSet(excluded, properties, 'address_line1', 'zip');
  addKeysToSet(excluded, leads, 'address', 'zip');
  for (const est of estimates || []) {
    const raw = String(est?.address || '');
    const zipMatch = raw.match(/\b(\d{5})(?:-\d{4})?\s*$/);
    const key = addressMatchKey(raw, zipMatch ? zipMatch[1] : null);
    if (key) excluded.add(key);
    const bare = normalizeStreetLine(raw);
    if (bare && /^\d+/.test(bare)) excluded.add(bare);
  }
  addKeysToSet(excluded, recentDrops, 'address_line1', 'zip');
  return excluded;
}

function isAddressExcluded(parcel, excludedKeys) {
  const fullKey = addressMatchKey(parcel.situsAddress, parcel.situsZip);
  const bareKey = normalizeStreetLine(parcel.situsAddress);
  return Boolean((fullKey && excludedKeys.has(fullKey)) || (bareKey && excludedKeys.has(bareKey)));
}

function selectNeighborsForAnchor({ anchor, parcels, approvedSubdivisions, excludedKeys, perStop = MAX_NEIGHBORS_PER_STOP }) {
  const limit = Math.max(1, Math.min(Number(perStop) || MAX_NEIGHBORS_PER_STOP, MAX_NEIGHBORS_PER_STOP));
  const anchorStreet = streetNameOnly(anchor.addressLine1);
  const anchorKeys = new Set([addressMatchKey(anchor.addressLine1, anchor.zip), normalizeStreetLine(anchor.addressLine1)].filter(Boolean));
  const skipped = [];
  const eligible = [];
  const seenKeys = new Set();

  for (const parcel of parcels || []) {
    const keys = [addressMatchKey(parcel.situsAddress, parcel.situsZip), normalizeStreetLine(parcel.situsAddress)].filter(Boolean);
    if (keys.some((k) => anchorKeys.has(k))) continue;
    const skipReason = keys.some((k) => seenKeys.has(k))
      ? 'duplicate_address_in_stop'
      : !isSingleFamilyResidentialParcel(parcel)
        ? 'not_single_family_or_missing_facts'
        : !isApprovedSubdivision(parcel.subdivision, approvedSubdivisions)
          ? 'subdivision_not_approved'
          : isAddressExcluded(parcel, excludedKeys)
            ? 'existing_or_excluded_contact'
            : null;
    if (skipReason) {
      skipped.push({ parcelId: parcel.parcelId, reason: skipReason });
      continue;
    }
    keys.forEach((k) => seenKeys.add(k));
    eligible.push({
      ...parcel,
      sameStreet: Boolean(anchorStreet && streetNameOnly(parcel.situsAddress) === anchorStreet),
    });
  }

  eligible.sort((a, b) => {
    if (a.sameStreet !== b.sameStreet) return a.sameStreet ? -1 : 1;
    return (a.distanceFeet ?? 1e9) - (b.distanceFeet ?? 1e9);
  });

  return { selected: eligible.slice(0, limit), skipped };
}

function roundCents(n) {
  return Math.round(Number(n) * 100) / 100;
}

function anchorPriceParityWarning(neighborAnnual, anchorMonthlyRate) {
  const anchorMo = Number(anchorMonthlyRate);
  const neighborMo = Number(neighborAnnual) / 12;
  if (!(anchorMo > 0) || !(neighborMo > 0)) return false;
  return neighborMo + 0.01 < anchorMo;
}

async function priceNeighborParcel(parcel, opts) {
  const cfg = Object.assign({ priceHomeFn: priceHome, priceDeps: {}, now: new Date() }, opts);
  const p = Object.assign({ situsCity: '', situsZip: '' }, parcel);
  const stories = Math.round(Number(p.stories) * 10) / 10;
  if (!Number.isFinite(stories) || stories < 1 || stories > 4) {
    return { ok: false, reason: 'no_stories' };
  }
  const row = { address_line1: p.situsAddress, city: p.situsCity, state: 'FL', zip: p.situsZip };
  const facts = {
    homeSqft: Math.round(Number(p.livingAreaSqft)),
    homeSqftSource: 'parcel_map',
    stories,
    lotSqft: Math.round(Number(p.lotSqft)),
  };
  const priced = Object.assign({ status: 'unpriceable', priceSetupFee: 0 }, await cfg.priceHomeFn(row, facts, cfg.priceDeps));
  if (priced.status !== 'priced') {
    return { ok: false, reason: priced.reason || priced.status };
  }
  const annualCents = Math.round(Number(priced.priceAnnual) * 100);
  const setupCents = Math.round(Number(priced.priceSetupFee) * 100);
  const canonical = toPrice({
    price_status: 'priced',
    price_annual: annualCents / 100,
    price_setup_fee: setupCents / 100,
    priced_at: cfg.now,
  });
  return {
    ok: true,
    facts,
    priceAnnual: canonical.annual,
    priceMonthly: canonical.monthly,
    pricePerApplication: Math.round(annualCents / 4) / 100,
    priceSetupFee: canonical.setupFee,
    priceDigest: priced.priceDigest,
  };
}

function dropSourceRef(parcelId, routeDate) {
  const pin = String(parcelId || '').trim();
  const suffix = `:${routeDate}`;
  if (pin.length + suffix.length <= 40) return `${pin}${suffix}`;
  const hash = crypto.createHash('sha256').update(pin).digest('hex').slice(0, 40 - suffix.length);
  return `${hash}${suffix}`;
}

function defaultBatchName(routeDate) {
  const day = String(routeDate || '').replace(/[^0-9]/g, '').slice(0, 8) || 'batch';
  return `nb-${day}-${crypto.randomBytes(3).toString('hex')}`;
}

function prospectFieldsFor(item, routeDate, now) {
  return {
    recorded_date: routeDate,
    status: 'eligible',
    reason: null,
    match_basis: 'neighbor_gis',
    parcel_pin: String(item.parcelId).slice(0, 20),
    permit_no: null,
    address_line1: item.addressLine1,
    city: item.city || null,
    state: 'FL',
    zip: item.zip || null,
    subdivision: item.subdivision || null,
    living_sqft: item.facts.homeSqft,
    stories: item.facts.stories,
    year_built: item.yearBuilt || null,
    home_sqft: item.facts.homeSqft,
    home_sqft_source: 'parcel_map',
    home_stories: item.facts.stories,
    lot_sqft: item.facts.lotSqft,
    price_status: 'priced',
    price_annual: item.priceAnnual,
    price_setup_fee: item.priceSetupFee,
    price_digest: item.priceDigest,
    priced_at: now,
  };
}

async function checkParcelEligibleInTx(trx, item, pin, now) {
  const cooldownFloor = addETDays(now, -RECENT_DROP_COOLDOWN_DAYS);
  const cooldownDateStr = etDateString(cooldownFloor);
  const recent = await trx('mail_prospects')
    .where({ list_key: LIST_KEY, parcel_pin: pin })
    .where((qb) => qb.where('created_at', '>=', cooldownFloor)
      .orWhere('priced_at', '>=', cooldownFloor)
      .orWhere('mailed_at', '>=', cooldownFloor)
      .orWhere('recorded_date', '>=', cooldownDateStr))
    .first('id');
  if (recent) return false;
  const freshExcluded = await loadExcludedAddressKeys(trx, { now });
  return !isAddressExcluded({ situsAddress: item.addressLine1, situsZip: item.zip }, freshExcluded);
}

/**
 * Persists an entire neighbor-blitz drop batch atomically in ONE transaction.
 * Deduplicates and locks all parcel pins in deterministic sorted order upfront
 * to prevent cross-batch deadlocks while preserving original route order,
 * rechecks 90-day cooldown and customer/lead/estimate suppression in-tx, never
 * mutates frozen price/mailed columns (`mail_prospects_freeze_mailed` 23514),
 * retires expired prior live rows via `status = 'not_eligible'` only, and
 * inserts fresh immutable rows with `mailed_at`, `mail_batch`, and frozen `mailed_price`.
 */
async function persistNeighborBatch(conn, items, { routeDate, batchName, now = new Date(), skipTxRecheck = false } = {}) {
  const batch = String(batchName || defaultBatchName(routeDate)).slice(0, 40);
  if (!items || !items.length) return { batchName: batch, persisted: [], skippedAtCommit: 0 };
  const runTx = (fn) => (typeof conn.transaction === 'function' ? conn.transaction(fn) : fn(conn));
  return runTx(async (trx) => {
    const persisted = [];
    let skippedAtCommit = 0;
    if (!skipTxRecheck && typeof trx.raw === 'function') {
      const sortedPins = [...new Set(items.map((it) => String(it.parcelId).slice(0, 20)))].sort();
      for (const pin of sortedPins) {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['neighbor-blitz-parcel', pin]);
      }
    }
    for (const item of items) {
      const fields = prospectFieldsFor(item, routeDate, now);
      const snap = snapshotOf(fields);
      if (!snap) throw new Error('neighbor_blitz_snapshot_invalid');
      if (!skipTxRecheck && !(await checkParcelEligibleInTx(trx, item, fields.parcel_pin, now))) {
        item.skippedAtCommit = true;
        skippedAtCommit += 1;
        continue;
      }
      // Retire any prior expired live row for this parcel without touching frozen price/mailed columns
      await trx('mail_prospects')
        .where({ list_key: LIST_KEY, parcel_pin: fields.parcel_pin })
        .whereIn('status', ['eligible', 'held_back'])
        .update({ status: 'not_eligible', reason: 'reissued_after_cooldown', updated_at: now });
      const token = crypto.randomBytes(16).toString('hex');
      const [inserted] = await trx('mail_prospects').insert({
        list_key: LIST_KEY,
        source: SOURCE_KEY,
        source_ref: dropSourceRef(item.parcelId, routeDate),
        seller_names: JSON.stringify([]),
        recipient_names: JSON.stringify([]),
        ...fields,
        page_token: token,
        mailed_at: now,
        mail_batch: batch,
        mailed_price: JSON.stringify(snap),
      }).returning(['id', 'page_token']);
      item.prospectId = inserted.id;
      item.pageToken = inserted.page_token;
      item.mailBatch = batch;
      persisted.push({ id: inserted.id, pageToken: inserted.page_token, parcelId: item.parcelId });
    }
    return { batchName: batch, persisted, skippedAtCommit };
  });
}

async function persistNeighborProspect(conn, item, opts = {}) {
  const { batchName, persisted } = await persistNeighborBatch(conn, [item], opts);
  const first = persisted[0];
  if (!first) return { id: null, pageToken: null, mailBatch: batchName, skippedAtCommit: true };
  return { id: first.id, pageToken: first.pageToken, mailBatch: batchName, reused: false };
}

/** Read-only batch loader for `--reprint-batch`: reconstructs print artifacts from live frozen DB rows only. */
async function loadBatchForReprint(conn, batchName) {
  const cleanBatch = String(batchName || '').trim();
  if (!cleanBatch) return { ok: false, error: 'batch_name_required', stops: [], totalNeighbors: 0 };
  const rows = await conn('mail_prospects')
    .where({ list_key: LIST_KEY, mail_batch: cleanBatch })
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .select(
      'id', 'status', 'parcel_pin', 'recorded_date', 'address_line1', 'city', 'zip', 'subdivision',
      'home_sqft', 'home_stories', 'lot_sqft', 'year_built', 'page_token',
      'price_status', 'price_annual', 'price_setup_fee', 'priced_at', 'mailed_at', 'mailed_price',
    );
  if (!rows || !rows.length) return { ok: false, error: 'batch_not_found', stops: [], totalNeighbors: 0 };
  const retiredCount = rows.filter((r) => r.status !== 'eligible').length;
  if (retiredCount > 0) {
    return { ok: false, error: 'batch_contains_retired_rows', retiredCount, stops: [], totalNeighbors: 0 };
  }
  const routeDate = dateOnlyString(rows[0].recorded_date) || '';
  const neighbors = rows.map((row) => {
    const printed = printedPriceOf(row) || toPrice(row);
    const annualCents = Math.round(Number(printed.annual) * 100);
    return {
      prospectId: row.id,
      parcelId: row.parcel_pin,
      addressLine1: row.address_line1,
      city: row.city || '',
      zip: row.zip || '',
      subdivision: row.subdivision || '',
      distanceFeet: null,
      sameStreet: true,
      yearBuilt: row.year_built || null,
      facts: { homeSqft: row.home_sqft, stories: row.home_stories, lotSqft: row.lot_sqft },
      priceAnnual: printed.annual,
      priceMonthly: printed.monthly,
      pricePerApplication: Math.round(annualCents / 4) / 100,
      priceSetupFee: printed.setupFee,
      anchorPriceWarning: null,
      pageToken: row.page_token,
      mailBatch: cleanBatch,
    };
  });
  return {
    ok: true,
    reprint: true,
    batchName: cleanBatch,
    routeDate,
    dryRun: false,
    stops: [{
      anchorAddress: `Batch ${cleanBatch}`,
      anchorCity: '',
      anchorZip: '',
      anchorMonthlyRate: null,
      neighbors,
      skippedCount: 0,
    }],
    totalNeighbors: neighbors.length,
  };
}

function buildNeighborItem(parcel, anchor, quoted) {
  return {
    parcelId: parcel.parcelId,
    addressLine1: parcel.situsAddress,
    city: parcel.situsCity || anchor.city || '',
    zip: parcel.situsZip || anchor.zip || '',
    subdivision: parcel.subdivision || '',
    distanceFeet: parcel.distanceFeet,
    sameStreet: parcel.sameStreet,
    yearBuilt: parcel.yearBuilt || null,
    facts: quoted.facts,
    priceAnnual: quoted.priceAnnual,
    priceMonthly: quoted.priceMonthly,
    pricePerApplication: quoted.pricePerApplication,
    priceSetupFee: quoted.priceSetupFee,
    priceDigest: quoted.priceDigest,
    anchorPriceWarning: anchorPriceParityWarning(quoted.priceAnnual, anchor.anchorMonthlyRate),
    pageToken: null,
  };
}

async function planAnchorStop(anchor, ctx) {
  const nearby = await ctx.lookupFn({
    county: anchor.county, lat: anchor.lat, lng: anchor.lng, radiusMeters: ctx.radiusMeters,
  });
  const { selected, skipped } = selectNeighborsForAnchor({
    anchor,
    parcels: nearby?.parcels || [],
    approvedSubdivisions: ctx.allowSet,
    excludedKeys: ctx.excludedKeys,
    perStop: ctx.perStop,
  });
  const pricedNeighbors = [];
  for (const parcel of selected) {
    const quoted = await priceNeighborParcel(parcel, { priceHomeFn: ctx.priceHomeFn, priceDeps: ctx.priceDeps });
    if (!quoted.ok) {
      skipped.push({ parcelId: parcel.parcelId, reason: quoted.reason });
      continue;
    }
    const key = addressMatchKey(parcel.situsAddress, parcel.situsZip);
    const bare = normalizeStreetLine(parcel.situsAddress);
    if (key) ctx.excludedKeys.add(key);
    if (bare) ctx.excludedKeys.add(bare);
    const item = buildNeighborItem(parcel, anchor, quoted);
    pricedNeighbors.push(item);
  }
  return {
    anchorAddress: anchor.addressLine1,
    anchorCity: anchor.city || '',
    anchorZip: anchor.zip || '',
    anchorMonthlyRate: Number(anchor.anchorMonthlyRate) > 0 ? roundCents(anchor.anchorMonthlyRate) : null,
    neighbors: pricedNeighbors,
    skippedCount: skipped.length,
  };
}

/**
 * Plans (and persists atomically in ONE transaction ONLY on `execute: true`) a
 * route-date neighbor blitz: strictly Quarterly Pest only, verified stories required,
 * capped at <=15 stops and <=5 neighbors/stop, deny-by-default approved subdivisions,
 * fail-closed suppression.
 */
async function buildNeighborBlitzPlan(opts) {
  const cfg = Object.assign({
    anchors: [],
    maxStops: MAX_STOPS_PER_RUN,
    perStop: MAX_NEIGHBORS_PER_STOP,
    radiusMeters: 250,
    execute: false,
    now: new Date(),
  }, opts);
  const deps = Object.assign({
    lookupNearbyCountyParcels,
    priceHome,
  }, cfg.deps);
  const allowSet = parseApprovedSubdivisions(cfg.approvedSubdivisions);
  if (!hasApprovedSubdivisions(allowSet)) {
    return { ok: false, error: 'approved_subdivisions_required', stops: [], totalNeighbors: 0 };
  }
  const stopCap = Math.max(1, Math.min(Number(cfg.maxStops) || MAX_STOPS_PER_RUN, MAX_STOPS_PER_RUN));
  const excludedKeys = deps.excludedKeys instanceof Set
    ? new Set(deps.excludedKeys)
    : await loadExcludedAddressKeys(cfg.conn, { now: cfg.now });
  const ctx = {
    conn: cfg.conn,
    allowSet,
    excludedKeys,
    perStop: cfg.perStop,
    radiusMeters: cfg.radiusMeters,
    routeDate: cfg.routeDate,
    execute: Boolean(cfg.execute),
    now: cfg.now,
    lookupFn: deps.lookupNearbyCountyParcels,
    priceHomeFn: deps.priceHome,
    priceDeps: deps.priceDeps,
  };

  const stops = [];
  const allItems = [];
  for (const anchor of cfg.anchors.slice(0, stopCap)) {
    const stop = await planAnchorStop(anchor, ctx);
    stops.push(stop);
    allItems.push(...stop.neighbors);
  }
  let batchName = null;
  if (ctx.execute && ctx.conn && allItems.length > 0) {
    const persisted = await persistNeighborBatch(ctx.conn, allItems, {
      routeDate: cfg.routeDate,
      batchName: cfg.batchName,
      now: cfg.now,
    });
    batchName = persisted.batchName;
    if (persisted.skippedAtCommit > 0) {
      for (const stop of stops) {
        stop.neighbors = stop.neighbors.filter((n) => !n.skippedAtCommit);
      }
    }
  }
  const totalNeighbors = stops.reduce((sum, s) => sum + s.neighbors.length, 0);
  return { ok: true, routeDate: cfg.routeDate, batchName, dryRun: !ctx.execute, stopCap, stops, totalNeighbors };
}

const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;

/** INTERNAL OFFICE ONLY: shows anchor current rate beside neighbor pest price & parity warning. */
function buildOfficeReviewCsv(plan) {
  const header = [
    'route_date', 'anchor_address', 'anchor_monthly_rate', 'neighbor_address', 'city', 'zip',
    'subdivision', 'same_street', 'distance_ft', 'home_sqft', 'stories',
    'pest_per_application', 'pest_monthly_average', 'setup_fee', 'price_parity_warning', 'qr_url',
  ].join(',');
  const rows = [header];
  for (const stop of plan.stops || []) {
    for (const n of stop.neighbors || []) {
      rows.push([
        plan.routeDate, stop.anchorAddress, stop.anchorMonthlyRate ?? '', n.addressLine1, n.city, n.zip,
        n.subdivision, n.sameStreet ? 'yes' : 'no', n.distanceFeet ?? '', n.facts.homeSqft, n.facts.stories,
        n.pricePerApplication.toFixed(2), n.priceMonthly.toFixed(2), n.priceSetupFee.toFixed(2),
        n.anchorPriceWarning === null ? 'REPRINT_REVIEW_REQUIRED' : (n.anchorPriceWarning ? 'REVIEW_BELOW_ANCHOR' : 'ok'),
        n.pageToken ? `${PORTAL_BASE_URL}/h/${n.pageToken}` : 'DRY_RUN',
      ].map(csvCell).join(','));
    }
  }
  return rows.join('\n');
}

/** TECHNICIAN ROUTE SHEET: zero prices, doors-only / no-mailbox / HOA reminder. */
function buildTechRouteSheetMarkdown(plan) {
  const lines = [
    `# Neighbor Door-Hanger Route Sheet (${plan.routeDate})`,
    '',
    '- Place hangers on front doors ONLY. Never place anything in or on a mailbox.',
    '- Drop ONLY at the approved addresses listed below.',
    '',
  ];
  for (const stop of plan.stops || []) {
    if (!stop.neighbors.length) continue;
    lines.push(`## Near ${stop.anchorAddress}${stop.anchorCity ? `, ${stop.anchorCity}` : ''}`);
    for (const n of stop.neighbors) {
      const dist = n.distanceFeet != null ? ` (${n.distanceFeet} ft)` : '';
      lines.push(`- [ ] ${n.addressLine1}, ${n.city} ${n.zip}${dist}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Avery 22805 (1.5" x 1.5" 24-up) QR sticker manifest CSV.
 * Compliant Waves pricing copy: primary "$X per application", optional "$Y a month average", plus setup fee.
 */
function buildAvery22805ManifestCsv(plan, baseUrl = PORTAL_BASE_URL) {
  const cleanBase = String(baseUrl || PORTAL_BASE_URL).replace(/\/+$/, '');
  const header = [
    'address', 'city', 'zip', 'subdivision',
    'price_per_application', 'monthly_average', 'setup_fee', 'qr_url',
  ].join(',');
  const rows = [header];
  for (const stop of plan.stops || []) {
    for (const n of stop.neighbors || []) {
      rows.push([
        n.addressLine1, n.city, n.zip, n.subdivision,
        `$${perApplicationLabel(n.priceAnnual)} per application`,
        `$${labelPrice(n.priceMonthly)} a month average`,
        n.priceSetupFee > 0 ? `$${labelPrice(n.priceSetupFee)} setup fee` : '$0 setup fee',
        n.pageToken ? `${cleanBase}/h/${n.pageToken}` : 'DRY_RUN',
      ].map(csvCell).join(','));
    }
  }
  return rows.join('\n');
}

module.exports = {
  LIST_KEY,
  SOURCE_KEY,
  MAX_STOPS_PER_RUN,
  MAX_NEIGHBORS_PER_STOP,
  RECENT_DROP_COOLDOWN_DAYS,
  normalizeStreetLine,
  addressMatchKey,
  normalizeSubdivision,
  parseApprovedSubdivisions,
  isApprovedSubdivision,
  isSingleFamilyResidentialParcel,
  loadExcludedAddressKeys,
  selectNeighborsForAnchor,
  anchorPriceParityWarning,
  priceNeighborParcel,
  dropSourceRef,
  persistNeighborBatch,
  persistNeighborProspect,
  loadBatchForReprint,
  buildNeighborBlitzPlan,
  buildOfficeReviewCsv,
  buildTechRouteSheetMarkdown,
  buildAvery22805ManifestCsv,
};
