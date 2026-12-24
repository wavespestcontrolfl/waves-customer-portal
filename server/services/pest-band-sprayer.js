// The 6 ft outside pest band: what the sprayer really puts down there, and the Crosscheck Plus strength that keeps it on the label.
// Owner 2026-12-23: aim for 1.5 gal per 1,000 sq ft; that is a target until a sprayer is tested with water. Each test is kept by
// sprayer, nozzle, pressure, technician and method, apart from the general calibrations the lawn plan and the reports read.
// When a test is over the target the app lowers the mix and says why; it never blocks the visit.
const db = require('../models/db');
const logger = require('./logger');
const protocols = require('../config/protocols.json');

const TABLE = 'sprayer_method_tests';
const METHOD = 'pest_band';
const TARGET_GAL_PER_1000 = 1.5;
const LABEL_MAX_FL_OZ_PER_1000 = 1; // LESCO Crosscheck Plus, EPA 10404-120
const HOUSE_FL_OZ_PER_GAL = 0.625; // 2.5 fl oz in a 4 gal tank
const CROSSCHECK_EPA = '10404-120';
const TANK_GAL = 4;
const GAL_RANGE = [0.05, 10];

const plain = (value) => String(Math.round(value * 100) / 100);

/** The most Crosscheck a gallon may hold at this output: the house mix, or less when that would pass the label. Never rounded up. */
const crosscheckPerGal = (galPer1000) => Math.min(HOUSE_FL_OZ_PER_GAL, Math.floor((LABEL_MAX_FL_OZ_PER_1000 / galPer1000) * 1000 + 1e-9) / 1000);

const TARGET = Object.freeze({
  status: 'target',
  galPer1000: TARGET_GAL_PER_1000,
  crosscheckPerGal: HOUSE_FL_OZ_PER_GAL,
  lowered: false,
  note: `Mixed for ${TARGET_GAL_PER_1000} gal per 1,000 sq ft. That is a target: this sprayer has not been tested.`,
});
const UNREAD = Object.freeze({ ...TARGET, status: 'unread', note: 'The sprayer test could not be read. Check it before you mix.' });

function bandFromTest(test) {
  const galPer1000 = Number(test.gal_per_1000);
  const perGal = crosscheckPerGal(galPer1000);
  const lowered = perGal < HOUSE_FL_OZ_PER_GAL;
  const tested = `${test.system_name} puts down ${plain(galPer1000)} gal per 1,000 sq ft`;
  return {
    status: 'tested',
    equipmentSystemId: test.equipment_system_id,
    galPer1000,
    crosscheckPerGal: perGal,
    lowered,
    note: lowered
      ? `Crosscheck is mixed weaker: ${plain(Math.floor(perGal * TANK_GAL * 100 + 1e-9) / 100)} fl oz per ${TANK_GAL} gal, not ${HOUSE_FL_OZ_PER_GAL * TANK_GAL}. ${tested}, and the label allows ${LABEL_MAX_FL_OZ_PER_1000} fl oz there.`
      : `${tested} (tested).`,
  };
}

// The tests that speak for this visit: the picked (Tank search) or assigned sprayer's when it has any, then the technician's own when they have any,
// else the ones for every technician. Another technician's test never sets the mix.
function testsForVisit(tests, visit) {
  const prefer = (rows, test) => (rows.some(test) ? rows.filter(test) : rows);
  const usable = tests.filter((row) => !row.technician_id || row.technician_id === visit.technician_id);
  const sprayer = prefer(usable, (row) => row.equipment_system_id === (visit.picked_system_id || visit.assigned_equipment_system_id));
  return prefer(sprayer, (row) => row.technician_id);
}

const activeTests = (knex) => knex(`${TABLE} as t`)
  .join('equipment_systems as s', 's.id', 't.equipment_system_id')
  .where({ 't.active': true, 't.application_method': METHOD, 's.active': true })
  .select('t.*', 's.name as system_name');

/**
 * The band numbers for one visit: `{ status, galPer1000, crosscheckPerGal, lowered, note }`. The visit does not say which nozzle or
 * pressure is on, so of the tests that fit it the highest output is used: the weakest mix, never one over the label.
 */
async function pestBandForVisit(visit, knex = db) {
  try {
    const [highest] = testsForVisit(await activeTests(knex), visit).sort((a, b) => b.gal_per_1000 - a.gal_per_1000);
    return highest ? bandFromTest(highest) : TARGET;
  } catch (err) {
    logger.warn(`[pest-band-sprayer] test read failed for ${visit?.id}: ${err?.code || err?.name || 'Error'}`);
    return UNREAD;
  }
}

const isBandRow = (row) => row.epa === CROSSCHECK_EPA && row.perGallon?.amount === HOUSE_FL_OZ_PER_GAL;

/** The band for a visit whose mix rows spray Crosscheck on it, else null with nothing read. */
const bandForRows = async (rows, visit, knex = db) => (rows.some(isBandRow) ? pestBandForVisit(visit, knex) : null);

/** The band when these rows (after bandMixRow) are its own, not another job's Crosscheck (ticks, wasps, mosquitoes). */
const bandOfRows = (rows, band) => (band && rows.some((row) => isBandRow(row) || (row.epa === CROSSCHECK_EPA && row.perGallon?.amount === band.crosscheckPerGal)) ? band : null);

/** What the technician is told beside an amount: the mix was lowered, or the tests could not be read. */
const bandWarning = (band) => (band?.lowered || band?.status === 'unread' ? band.note : null);

/** A visit card's mix row at the tested output. A row for another job (ticks, wasps, mosquitoes) mixes at its own rate: unchanged. */
function bandMixRow(row, band) {
  if (!isBandRow(row)) return row;
  const note = [row.note, bandWarning(band)].filter(Boolean).join(' ');
  if (band?.status !== 'tested') return note ? { ...row, note } : row;
  const { calibrationWarnings: _general, ...rest } = row; // the sprayer's general number is not what goes on this band
  return {
    ...rest,
    perGallon: { ...row.perGallon, amount: band.crosscheckPerGal },
    sprayVolume: `${plain(band.galPer1000)} gal per 1,000 sq ft (tested)`,
    ...(note && { note }),
  };
}

// Whether the visit's own card sprays Crosscheck on this band (general pest, the cockroach perimeter); a tick visit's does not.
const cardSpraysBand = ({ programKey, matchedVisit }) => Boolean(protocols[programKey]?.visits
  ?.find((card) => card.visit === matchedVisit?.visit)?.mixRates?.some(isBandRow));

/** The close-out's product defaults with the band's numbers, so both forms start Crosscheck at the strength the Job tab gave. */
async function withPestBand(defaults, visit, knex = db) {
  return cardSpraysBand(defaults) ? { ...defaults, pestBand: await pestBandForVisit(visit, knex) } : defaults;
}

// ---- Recording a test (Equipment > Calibration) ----

const listTests = (systemId, knex = db) => knex(`${TABLE} as t`)
  .leftJoin('technicians as tech', 'tech.id', 't.technician_id')
  .where({ 't.equipment_system_id': systemId, 't.active': true })
  .orderBy('t.tested_at', 'desc')
  .select('t.*', 'tech.name as technician_name');

const text = (value) => String(value ?? '').trim().slice(0, 80);

/** A water test from the form, or the reasons it can't be saved. */
function readTest(body = {}) {
  const area = Number(body.test_area_sqft);
  const gallons = Number(body.captured_gallons);
  const nozzle = text(body.nozzle_name);
  const pressure = text(body.pressure_setting);
  const galPer1000 = Math.round((gallons / area) * 1e6) / 1000;
  const errors = [
    !(area > 0) && 'Enter the square feet you sprayed',
    !(gallons > 0) && 'Enter the gallons you used',
    area > 0 && gallons > 0 && !(galPer1000 >= GAL_RANGE[0] && galPer1000 <= GAL_RANGE[1]) && `The result must be ${GAL_RANGE[0]} to ${GAL_RANGE[1]} gal per 1,000 sq ft`,
    !nozzle && 'Enter the nozzle',
    !pressure && 'Enter the pressure setting',
  ].filter(Boolean);
  if (errors.length) return { errors };
  return {
    errors,
    key: { application_method: METHOD, nozzle_name: nozzle, pressure_setting: pressure, technician_id: body.technician_id || null },
    values: { test_area_sqft: area, captured_gallons: gallons, gal_per_1000: galPer1000, notes: text(body.notes) || null },
  };
}

/** Saves a test in place of the last one for the same sprayer, nozzle, pressure, technician and method. */
function recordTest({ systemId, test, recordedBy }, knex = db) {
  return knex.transaction(async (trx) => {
    // One writer per sprayer, so two saves at once leave one active test.
    await trx('equipment_systems').where({ id: systemId }).forUpdate().first('id');
    await trx(TABLE).where({ equipment_system_id: systemId, active: true, ...test.key }).update({ active: false, updated_at: trx.fn.now() });
    const [row] = await trx(TABLE).insert({ equipment_system_id: systemId, ...test.key, ...test.values, recorded_by: recordedBy || null }).returning('*');
    return row;
  });
}

/** Takes a test out of use. The row stays, so what past visits were mixed from can still be read. */
const retireTest = (id, knex = db) => knex(TABLE).where({ id, active: true }).update({ active: false, updated_at: knex.fn.now() });

module.exports = { pestBandForVisit, bandFromTest, bandMixRow, bandForRows, bandOfRows, bandWarning, withPestBand, listTests, readTest, recordTest, retireTest };
