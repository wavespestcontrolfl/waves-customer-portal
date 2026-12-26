/**
 * What a one-time lawn visit treats (owner 2026-12-26): weeds, fertilizer, insects or fungus: its services-list
 * entry says so, and a visit on the general entry is read from the estimate that sold it.
 * The Schedule and the job card name the visit by it ("One-Time Lawn Weed Control Service"), visits booked under an older name
 * included, and a visit nobody picked one for says so.
 */
const db = require('../models/db');
const logger = require('./logger');
const { ONE_TIME_LAWN_KEYS: VISIT_KEYS, UNPICKED_NAME, lawnTreatment, lawnTreatmentName, treatmentOfLawnKey } = require('../config/one-time-lawn-names');

// An estimate can sell a weed visit and an insect visit together: the insect one is the knockdown visit's own.
function treatmentSold(estimateData) {
  const sold = require('../routes/estimate-public').normalizeOneTimeBreakdown(estimateData).items
    .filter((item) => item.service === 'one_time_lawn').map((item) => lawnTreatment(item.treatmentType)).filter(Boolean);
  return sold.find((treatment) => treatment !== 'pest') || sold[0] || null;
}

const parsed = (data) => (typeof data === 'string' ? JSON.parse(data) : data);

function treatmentOf(visit) {
  const own = treatmentOfLawnKey(visit.service_key);
  if (own) return own;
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
    return [String(row.id), { treatment, name: lawnTreatmentName(treatment) || UNPICKED_NAME }];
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
