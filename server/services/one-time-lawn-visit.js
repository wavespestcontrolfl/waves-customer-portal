/**
 * What a one-time lawn visit treats (owner 2026-12-26): weeds, fertilizer, insects or fungus, read from the estimate that sold it.
 * The Schedule and the job card name the visit by it ("One-Time Lawn: Weeds"), and a visit nobody picked one for says so. Staff
 * wording only: the stored service name, and everything a customer reads, stay as they are.
 */
const db = require('../models/db');
const logger = require('./logger');

const KNOCKDOWN_KEY = 'lawn_pest_knockdown';
const VISIT_KEYS = ['lawn_care_one_time', KNOCKDOWN_KEY];
const NAMES = { weed: 'Weeds', fertilizer: 'Fertilizer', pest: 'Insects', fungicide: 'Fungus' };

// How stored estimates spell them: the price engine writes `fert`, a lead's draft `fertilizer`.
const STORED = { weed: 'weed', fert: 'fertilizer', fertilizer: 'fertilizer', fertilization: 'fertilizer', pest: 'pest', fungicide: 'fungicide' };

const visitName = (treatment) => (treatment ? `One-Time Lawn: ${NAMES[treatment]}` : 'One-Time Lawn');

// An estimate can sell a weed visit and an insect visit together: the insect one is the knockdown visit's own.
function treatmentSold(estimateData) {
  const sold = require('../routes/estimate-public').normalizeOneTimeBreakdown(estimateData).items
    .filter((item) => item.service === 'one_time_lawn').map((item) => STORED[item.treatmentType]).filter(Boolean);
  return sold.find((treatment) => treatment !== 'pest') || sold[0] || null;
}

const parsed = (data) => (typeof data === 'string' ? JSON.parse(data) : data);

function treatmentOf(visit) {
  if (visit.service_key === KNOCKDOWN_KEY) return 'pest';
  return visit.estimate_data ? treatmentSold(parsed(visit.estimate_data)) : null;
}

/** Map of visit id to `{ treatment, name }` for the one-time lawn visits among `ids`; `treatment` is null when nobody picked one. */
async function oneTimeLawnVisits(ids, conn = db) {
  if (!ids.length) return new Map();
  const key = 'COALESCE(ss.service_key_snapshot, s.service_key)';
  const rows = await conn('scheduled_services as ss')
    .leftJoin('services as s', 'ss.service_id', 's.id')
    .leftJoin('estimates as e', 'ss.source_estimate_id', 'e.id')
    .whereIn('ss.id', ids)
    .whereRaw(`${key} = ANY(?)`, [VISIT_KEYS])
    .select('ss.id', 'e.estimate_data', conn.raw(`${key} as service_key`));
  return new Map(rows.map((row) => {
    const treatment = treatmentOf(row);
    return [String(row.id), { treatment, name: visitName(treatment) }];
  }));
}

/** `(id, name)` to the visit's Schedule name. A failed read keeps every booked name: a label never takes the board down. */
async function oneTimeLawnNamer(visits, conn = db) {
  let found = new Map();
  try {
    found = await oneTimeLawnVisits(visits.map((visit) => visit.id), conn);
  } catch (err) {
    logger.warn(`[one-time-lawn-visit] names not read: ${err?.code || err?.name || 'Error'}`);
  }
  return (id, name) => found.get(String(id))?.name || name;
}

/** Whether a visit is a one-time lawn one. A failed read reads as any other visit. */
const isOneTimeLawnVisit = (svc, conn = db) => oneTimeLawnVisits([svc.id], conn).then((found) => found.size > 0).catch((err) => {
  logger.warn(`[one-time-lawn-visit] not read for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
  return false;
});

/** The job card's read for one visit (its row carries `service_key`), or null for any other visit or a failed read. */
async function oneTimeLawnVisit(svc, conn = db) {
  if (!VISIT_KEYS.includes(svc.service_key)) return null;
  try {
    return (await oneTimeLawnVisits([svc.id], conn)).get(String(svc.id)) || null;
  } catch (err) {
    logger.warn(`[one-time-lawn-visit] treatment not read for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

/** The red strip's line for a one-time lawn visit nobody picked a treatment for, or null. */
const treatmentIssue = ({ oneTimeLawn }) => (oneTimeLawn && !oneTimeLawn.treatment
  ? { kind: 'treatment', status: 'hold', label: 'No treatment picked' } : null);

module.exports = { oneTimeLawnVisits, oneTimeLawnNamer, oneTimeLawnVisit, isOneTimeLawnVisit, treatmentIssue };
