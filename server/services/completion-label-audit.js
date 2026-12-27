'use strict';

/**
 * Label limits of a finished visit, judged from the rows it recorded, whatever its service line. The technician screens no longer
 * warn before the spray (owner 2026-12-26: "techs get nothing, only alerts are admin alerts for now"), so the office hears of each
 * one here: a product above its label rate, more fipronil (Taurus, Termidor, Navigator) around a home in a year than the label
 * allows, more Zylam, Safari or Merit on the beds in a year than the label allows, and a product recorded on a grass it is not for.
 *
 * The yearly counts and minimum days between uses are recordedProductLimitFindings' (complete-scheduled-service.js); bans, bees and
 * the yearly totals are completion-office-findings.js'. Left out on purpose, as Waves' own program and not a label or legal limit:
 * rotation, off-plan products, palm feeding every three months. Never blocks, never throws.
 */
const logger = require('./logger');
const { savepointRead } = require('../utils/savepoint-read');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { rateUnitsMatch } = require('./waveguard-approval-engine');
const { COUNTED_NAME_SOURCE, flOzPerGal } = require('../../shared/taurus-concentration.cjs');
const { resolveProductUseSites } = require('./product-use-rates');
const { HIGH_RATE_TYPE, FIPRONIL_TYPE, NEONIC_TYPE, GRASS_TYPE, savedRuleFindings } = require('./completion-office-findings');

const UNCHECKED = {
  code: 'application_limit_check_unavailable', productId: null,
  message: 'Recorded. The office will review: product limits could not be checked for this visit.',
};

const recordedRows = (k, recordId) => k('property_application_history as pah')
  .join('products_catalog as pc', 'pc.id', 'pah.product_id')
  .leftJoin('service_products as sp', 'sp.id', 'pah.service_product_id')
  .where({ 'pah.service_record_id': recordId }).whereNull('pah.retracted_at')
  .orderBy('pah.id')
  .select('pah.product_id', 'pah.application_rate', 'pah.rate_unit', 'pah.quantity_applied', 'pah.quantity_unit', 'pah.area_treated_sqft', 'pah.area_addon_key', 'pah.application_method', 'sp.application_method as product_method', 'pc.name', 'pc.max_label_rate_per_1000', 'pc.rate_unit as label_unit',
    'pc.use_site_rates', 'pc.label_verified_at', 'pc.service_lines', 'pc.default_rate', 'pc.default_unit');

// "fl_oz/gal" is a strength; "fl_oz" and "fl_oz/1000sf" are both an amount on 1,000 sq ft. Another basis (a spot, a placement) is not judged.
function rateBasis(rawUnit) {
  const [unit, per = '1000'] = String(rawUnit || '').toLowerCase().replace(/[_,]/g, ' ').split('/').map((part) => part.trim());
  const basis = /^gal(lon)?$/.test(per) ? 'gal' : /^1 ?0{3}( ?(sf|sq ?ft))?$|^1k$/.test(per) && '1k';
  return unit && basis ? { unit, basis } : null;
}

// What the row says was put down: its rate, else (an amount typed by hand carries none) its amount over the area it names.
function recordedRate(row) {
  if (Number(row.application_rate) > 0) return { ...rateBasis(row.rate_unit), rate: Number(row.application_rate) };
  const rate = Number(row.quantity_applied) / (Number(row.area_treated_sqft) / 1000);
  return Number.isFinite(rate) ? { ...rateBasis(row.quantity_unit), rate: Number(rate.toFixed(3)) } : {};
}

// The most the label allows in the rate's own unit: the catalog's maximum on 1,000 sq ft, else the highest of the label uses on
// file for this kind of visit (of every use when none names it). Zero = nothing on file to judge by.
function labelMaxFor(row, { unit, basis }, serviceLine) {
  const catalogMax = basis === '1k' && rateUnitsMatch(unit, rateBasis(row.label_unit)?.unit) ? Number(row.max_label_rate_per_1000) : 0;
  if (catalogMax > 0) return catalogMax;
  const siteBasis = basis === 'gal' ? 'per_gallon' : 'per_1000';
  const uses = resolveProductUseSites(row, { serviceLine }).sites.filter((use) => use.basis === siteBasis && rateUnitsMatch(use.unit, unit));
  const here = uses.filter((use) => use.matchesServiceLine);
  return Math.max(0, ...(here.length ? here : uses).map((use) => Number(use.rateMax) || 0));
}

// Taurus, Termidor and Navigator SC in termite work: 1.6 fl oz a gallon (0.125%) in the soil only, 0.8 (0.06%) for spots, wood and
// foam, as the finish screen's termiteMixNote says (client lib/taurus-yearly-limit.js). Null for any other row.
function termiteMix({ name, application_rate: rate, rate_unit: unit, application_method: ledger, product_method: product }, serviceLine) {
  const perGal = serviceLine === 'termite' && new RegExp(COUNTED_NAME_SOURCE, 'i').test(name) ? flOzPerGal(rate, unit) : null;
  return perGal && { rate: Number(perGal.toFixed(3)), unit: 'fl oz', basis: 'gal', max: /soil|drench|trench|slab/i.test(ledger || product || '') ? 1.6 : 0.8 };
}

// A row's own rate beside the most its label allows (zero = nothing to judge by).
function judged(row, serviceLine) {
  const written = recordedRate(row);
  return { ...written, max: written.basis ? labelMaxFor(row, written, serviceLine) : 0 };
}

// A recorded rate is kept to three decimals and a label maximum to four, so half a thousandth over is still at the maximum.
const ROUNDING = 0.00051;

// An area add-on's row has its own rate check (area-addon-governed-rate.js), and so has 13-0-13 (tree-shrub-ornamental-fertilizer.js).
function rateFindings(rows, serviceLine) {
  const highest = new Map();
  for (const row of rows.filter(({ name, area_addon_key: addOn }) => !addOn && !/13-0-13/.test(name))) {
    const { rate, max, ...written } = termiteMix(row, serviceLine) || judged(row, serviceLine);
    if (max > 0 && rate > max + ROUNDING && !(highest.get(row.product_id)?.rate >= rate)) highest.set(row.product_id, { row, rate, max, written });
  }
  return [...highest.values()].map(({ row, rate, max, written: { unit, basis } }) => ({
    code: 'high_rate_warning', limitType: HIGH_RATE_TYPE, productId: row.product_id, productName: row.name,
    message: `${row.name} rate ${rate} ${unit}/${basis} exceeds label max ${max} ${unit}/${basis}.`,
  }));
}

// The label year is a calendar year: this visit's own application must fit beside every other one of that year.
async function fipronilFindings(k, { svc, record, day }) {
  const { yearRows, tallyApplications, yearBoundsOf, taurusEligible } = require('./taurus-yearly-count');
  const rows = await yearRows(k, { ...svc, id: null }, yearBoundsOf(Number(day.slice(0, 4))));
  const earlier = rows.filter((row) => row.service_record_id !== record.id);
  if (earlier.length === rows.length) return []; // none on this visit
  const all = tallyApplications(rows);
  const others = tallyApplications(earlier);
  if (taurusEligible(others, { rate: all.high > others.high ? 'high' : 'low' })) return [];
  return [{ code: 'yearly_fipronil_warning', limitType: FIPRONIL_TYPE, productName: 'Fipronil', high: all.high, low: all.low, message: 'Fipronil is over its yearly label limit at this home.' }];
}

// One ingredient on the beds this year. A total that cannot be worked out (no bed area, an amount or a strength missing) is said to
// be unchecked; a trunk injection is dosed by the tree and has no bed total.
function neonicFinding({ key, label, usedShare, unsized, capByProduct, uncapped }) {
  const unlisted = uncapped.some((product) => !product.injection);
  if (!capByProduct.length && !unlisted) return [];
  const counted = capByProduct.find((product) => product.maxApplications && product.applicationsUsed > product.maxApplications);
  const overAmount = capByProduct.length > 0 && usedShare > 1 + 1e-6;
  const unknown = !overAmount && (usedShare === null || unsized > 0 || unlisted) ? [UNCHECKED] : [];
  if (!counted && !overAmount) return unknown;
  const named = counted || capByProduct[0];
  return [{
    code: 'yearly_neonic_warning', limitType: NEONIC_TYPE, productId: named.productId, productName: named.name, dedupeId: key,
    message: [
      overAmount && `The beds have had ${Math.round(usedShare * 100)}% of the ${label.toLowerCase()} the label allows in a year.`,
      counted && `${counted.name} was applied ${counted.applicationsUsed} times this year. The label allows ${counted.maxApplications}.`,
    ].filter(Boolean).join(' '),
  }, ...unknown];
}

async function neonicFindings(k, { svc, record, day }) {
  const ledger = require('./tree-shrub-neonic-ledger');
  const year = await ledger.loadNeonicLedgerRows(k, { ...svc, id: null }, day);
  // The visit's own products, by the name and ingredient frozen when they were recorded.
  const mine = year.filter((row) => row.service_record_id === record.id);
  if (!mine.length) return [];
  const catalog = mine.map((row) => ({ id: row.product_id, name: row.product_name, active_ingredient: row.active_ingredient }));
  // No home on the visit: there is no one bed area, and the history spans every home of the customer.
  const read = svc.property_id ? { rows: year, bedSqft: await ledger.loadBedSqft(k, svc) } : { rows: mine, bedSqft: null };
  return ledger.computeNeonicLedger({ ...read, catalog }).flatMap(neonicFinding);
}

async function grassFindings(k, { svc, rows }) {
  if (detectServiceLine(svc.service_type) !== 'lawn') return [];
  const grass = require('./lawn-product-grass-warnings');
  const profile = await grass.loadVisitGrassProfile(svc, k, { strict: true });
  const seen = new Map(rows.map((row) => [row.product_id, row.name]));
  return [...seen].flatMap(([productId, productName]) => {
    const held = grass.productNotForGrass(productName, profile);
    return held ? [{ code: 'wrong_grass_warning', limitType: GRASS_TYPE, productId, productName, grass: held.grassLabel, message: held.message }] : [];
  });
}

/**
 * Every label finding of the visit's own rows. A check that could not run is one "could not be checked" finding for the office.
 * `bansOn(k, visit, productIds)`: the local bans on a lawn visit whose completion saved no check of them, else null.
 */
async function recordedLabelFindings({ svc, record, database, bansOn = null }) {
  const findings = [];
  const check = async (name, read) => {
    try {
      findings.push(...await savepointRead(database, read));
    } catch (err) {
      logger.warn(`[label-audit] ${name} not checked for record ${record.id}: ${err?.code || err?.name || 'error'}`);
      findings.push(UNCHECKED);
    }
  };
  let rows = [];
  await check('rows', async (k) => { rows = await recordedRows(k, record.id); return rateFindings(rows, detectServiceLine(svc.service_type)); });
  if (!rows.length) return findings;
  const visit = { svc, record, rows, day: etCalendarDayOf(record.service_date || svc.scheduled_date) };
  await check('fipronil', (k) => fipronilFindings(k, visit));
  await check('neonics', (k) => neonicFindings(k, visit));
  await check('grass', (k) => grassFindings(k, visit));
  if (bansOn && detectServiceLine(svc.service_type) === 'lawn') {
    await check('bans', async (k) => savedRuleFindings({ treeShrub: [], blackout: { advisory: true, blocks: await bansOn(k, { ...svc, scheduled_date: visit.day }, rows.map((row) => row.product_id)) } }));
  }
  return [...new Set(findings)]; // UNCHECKED once
}

module.exports = { recordedLabelFindings };
