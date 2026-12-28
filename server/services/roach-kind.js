/**
 * Which roach a cockroach visit treats: German or native. The cockroach services are becoming one Cockroach Treatment (owner
 * 2026-12-27), so the booked name no longer says it; the technician picks it on the visit's screen. Asian and Surinam roaches live
 * outside, so they are native ones.
 *
 * The pick changes which card the visit gets (its products, gear, SOP steps and the close-out's starting products) and the report
 * tips the technician is offered. The booked
 * service, its price, its follow-up and the customer's messages stay as they are.
 */
const NATIVE_CARD_KEY = 'picked_native_roach';
const GERMAN_CARD_KEY = 'german_roach';
const ROACH_KINDS = Object.freeze({ german: GERMAN_CARD_KEY, native: NATIVE_CARD_KEY });
/** The services whose visit can be either. A vehicle job has its own card. */
const ROACH_KEYS = new Set(['cockroach_control', 'german_roach', 'german_roach_initial', 'pest_initial_palmetto_knockdown']);
// The cockroach program's step of each roach's first treatment.
const ROACH_VISITS = { german: 1, native: 2 };
const GERMAN_FOLLOWUP = 3;
const CLOSED = new Set(['completed', 'cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show']);

// A second treatment nobody picked for is the first one's roach.
async function earlierPick(dbh, visit) {
  const ids = [visit.followup_source_service_id, visit.recurring_parent_id].filter(Boolean);
  if (!ids.length) return null;
  const row = await dbh('scheduled_services').whereIn('id', ids).whereNotNull('roach_kind').first('roach_kind');
  return row?.roach_kind || null;
}

/** The card key of the picked roach, or null: not a cockroach visit, or nobody picked and the booking decides. */
async function roachCardKey(dbh, visit, serviceKey) {
  if (!ROACH_KEYS.has(serviceKey)) return null;
  return ROACH_KINDS[visit.roach_kind || await earlierPick(dbh, visit)] || null;
}

/** The service whose tips a visit leads with: the picked roach's. An unpicked Cockroach Treatment opens on the German card, so its tips do too. */
async function roachTipKey(dbh, visit, serviceKey) {
  const card = await roachCardKey(dbh, visit, serviceKey) || (serviceKey === 'cockroach_control' ? GERMAN_CARD_KEY : null);
  if (!card) return serviceKey;
  return card === NATIVE_CARD_KEY ? 'cockroach_control' : GERMAN_CARD_KEY;
}

const isPickable = (visit) => ROACH_KEYS.has(visit.service_key) && !CLOSED.has(visit.status);

/** The program's step a service's visit can be asked for because of the pick (its SOP), or null. */
const pickableStep = (program, serviceKey, visit) => (ROACH_KEYS.has(serviceKey) && [...Object.values(ROACH_VISITS), GERMAN_FOLLOWUP].includes(Number(visit))
  ? program.visits.find((step) => step.visit === Number(visit)) : null);

/** The job card's choice, showing the roach whose card is on the screen. Nothing for any other visit. */
function roachPick(facts, procedure) {
  if (!facts.roachPickable || procedure?.programKey !== 'cockroach') return {};
  return { roach: { kind: procedure.visitNumber === ROACH_VISITS.native ? 'native' : 'german' } };
}

const refused = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Saves the pick on the visit `req` may still change (a technician: their own open visit). Prices nothing and sends nothing. */
async function saveRoachKind(req, visitId, kind, conn = require('../models/db')) {
  if (!Object.hasOwn(ROACH_KINDS, String(kind))) throw refused(400, 'unknown_roach', 'Pick German or native.');
  return conn.transaction(async (trx) => {
    const visit = await require('./technician-visit-scope').lockOwnedLiveVisit(trx, req, visitId, ['id', 'status', 'service_id', 'service_key_snapshot', 'roach_kind']);
    const live = visit.service_key_snapshot || !visit.service_id ? null : await trx('services').where({ id: visit.service_id }).first('service_key');
    if (!isPickable({ status: visit.status, service_key: visit.service_key_snapshot || live?.service_key })) {
      throw refused(409, 'not_a_roach_visit', 'This visit no longer takes a roach pick. Reload it.');
    }
    await trx('scheduled_services').where({ id: visit.id }).update({ roach_kind: kind, updated_at: new Date() });
    await require('./audit-log').recordAuditEvent({
      actor_type: req.techRole === 'technician' ? 'technician' : 'admin', actor_id: req.technicianId || null, action: 'visit.roach_kind_picked',
      resource_type: 'scheduled_service', resource_id: visit.id, metadata: { from: visit.roach_kind || null, to: kind }, critical: true, trx,
    });
    return { kind };
  });
}

module.exports = { NATIVE_CARD_KEY, ROACH_KEYS, isPickable, pickableStep, roachCardKey, roachPick, roachTipKey, saveRoachKind };
