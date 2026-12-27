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
const { HIGH_RATE_TYPE, FIPRONIL_TYPE, NEONIC_TYPE, GRASS_TYPE } = require('./completion-office-findings');

const UNCHECKED = {
  code: 'application_limit_check_unavailable', productId: null,
  message: 'Recorded. The office will review: product limits could not be checked for this visit.',
};

const recordedRows = (k, recordId) => k('property_application_history as pah')
  .join('products_catalog as pc', 'pc.id', 'pah.product_id')
  .where({ 'pah.service_record_id': recordId }).whereNull('pah.retracted_at')
  .orderBy('pah.id')
  .select('pah.product_id', 'pah.application_rate', 'pah.rate_unit', 'pah.area_addon_key', 'pc.name', 'pc.max_label_rate_per_1000', 'pc.rate_unit as label_unit');

const unitWords = (unit) => String(unit || '').replace(/_/g, ' ');

// A recorded rate is kept to three decimals and a label maximum to four, so half a thousandth over is still at the maximum.
const ROUNDING = 0.00051;

// Only a rate written in the label's own unit is judged. An area add-on's row has its own rate check (area-addon-governed-rate.js),
// and so has 13-0-13 (tree-shrub-ornamental-fertilizer.js).
function rateFindings(rows) {
  const highest = new Map();
  for (const row of rows) {
    const [rate, max] = [Number(row.application_rate), Number(row.max_label_rate_per_1000)];
    if (row.area_addon_key || /13-0-13/.test(row.name) || !(max > 0) || !(rate > max + ROUNDING)) continue;
    if (rateUnitsMatch(row.rate_unit, row.label_unit) && !(highest.get(row.product_id)?.rate >= rate)) highest.set(row.product_id, { row, rate, max });
  }
  return [...highest.values()].map(({ row, rate, max }) => ({
    code: 'high_rate_warning', limitType: HIGH_RATE_TYPE, productId: row.product_id, productName: row.name,
    message: `${row.name} rate ${rate} ${unitWords(row.rate_unit)}/1k exceeds label max ${max} ${unitWords(row.label_unit)}/1k.`,
  }));
}

// The label year is a calendar year: this visit's own application must fit beside every other one of that year.
async function fipronilFindings(k, { svc, day }) {
  const { yearAnswer, yearBoundsOf, taurusEligible } = require('./taurus-yearly-count');
  const bounds = yearBoundsOf(Number(day.slice(0, 4)));
  const all = await yearAnswer(k, { ...svc, id: null }, bounds);
  const others = await yearAnswer(k, svc, bounds);
  if (all.count === others.count) return []; // none on this visit
  if (taurusEligible(others, { rate: all.high > others.high ? 'high' : 'low' })) return [];
  return [{ code: 'yearly_fipronil_warning', limitType: FIPRONIL_TYPE, productName: 'Fipronil', high: all.high, low: all.low, message: 'Fipronil is over its yearly label limit at this home.' }];
}

async function neonicFindings(k, { svc, record, day }) {
  if (!svc.property_id) return []; // no one bed area, and the history would span every home
  const ledger = require('./tree-shrub-neonic-ledger');
  const year = await ledger.loadNeonicLedgerRows(k, { ...svc, id: null }, day);
  // The visit's own products, by the name and ingredient frozen when they were recorded.
  const mine = year.filter((row) => row.service_record_id === record.id);
  if (!mine.length) return [];
  const catalog = mine.map((row) => ({ id: row.product_id, name: row.product_name, active_ingredient: row.active_ingredient }));
  return ledger.computeNeonicLedger({ rows: year, bedSqft: await ledger.loadBedSqft(k, svc), catalog }).flatMap(({ key, label, usedShare, capByProduct }) => {
    const counted = capByProduct.find((product) => product.maxApplications && product.applicationsUsed > product.maxApplications);
    const overAmount = capByProduct.length > 0 && usedShare > 1 + 1e-6;
    if (!counted && !overAmount) return [];
    return [{
      code: 'yearly_neonic_warning', limitType: NEONIC_TYPE, productId: capByProduct[0].productId, productName: capByProduct[0].name, dedupeId: key,
      message: [
        overAmount && `The beds have had ${Math.round(usedShare * 100)}% of the ${label.toLowerCase()} the label allows in a year.`,
        counted && `${counted.name} was applied ${counted.applicationsUsed} times this year. The label allows ${counted.maxApplications}.`,
      ].filter(Boolean).join(' '),
    }];
  });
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

/** Every label finding of the visit's own rows. A check that could not run is one "could not be checked" finding for the office. */
async function recordedLabelFindings({ svc, record, database }) {
  const findings = [];
  const check = async (name, read) => {
    try {
      findings.push(...await savepointRead(database, read));
    } catch (err) {
      logger.warn(`[label-audit] ${name} not checked for record ${record.id}: ${err?.code || err?.name || 'error'}`);
      if (!findings.includes(UNCHECKED)) findings.push(UNCHECKED);
    }
  };
  let rows = [];
  await check('rows', async (k) => { rows = await recordedRows(k, record.id); return rateFindings(rows); });
  if (!rows.length) return findings;
  const visit = { svc, record, rows, day: etCalendarDayOf(record.service_date || svc.scheduled_date) };
  await check('fipronil', (k) => fipronilFindings(k, visit));
  await check('neonics', (k) => neonicFindings(k, visit));
  await check('grass', (k) => grassFindings(k, visit));
  return findings;
}

module.exports = { recordedLabelFindings };
