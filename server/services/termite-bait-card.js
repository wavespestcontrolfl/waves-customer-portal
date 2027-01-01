'use strict';

// The technician's termite bait station card (owner 2026-12-28): Check for a home with stations, Install for a new one, on the stop, on a
// visit's SOP and in the library. This gives it the bait, the equipment, the pictures and what this home has: its stations, its last check,
// its bond and the stations quoted. Client TermiteBaitCard.jsx lays it out. READ ONLY.
const logger = require('./logger');
const { productThumb } = require('./product-thumbs');
const { documentLink } = require('./protocol-product-documents');
const { BAIT_CARD_GEAR, GEAR, withGearPhotos } = require('./visit-gear');
const { addMonthsSameDay, dateOnlyString } = require('../utils/date-only');
const { termite } = require('../config/protocols.json');

const VISIT = 2;
// Trelona's label (EPA 499-557, stamped 2026-06-16): never more than 15 months between checks.
const MOST_MONTHS = 15;
const isBait = ({ programKey, visitNumber }) => programKey === 'termite' && String(visitNumber) === String(VISIT);
const BAIT = termite.visits.find(({ visit }) => visit === VISIT).mixRates;

// One fact of the home. Not read: undefined, which the card leaves out, never a zero or a "no".
const read = (name, visitId, promise) => promise.catch((err) => {
  logger.warn(`[termite-bait-card] ${name} of ${visitId} not read: ${err.message}`);
  return undefined;
});

async function labelUrl(conn) {
  const row = await conn('products_catalog').where({ epa_reg_number: BAIT[0].epa, active: true }).whereNotNull('label_url').first('label_url');
  return documentLink(row?.label_url) || null;
}

// The stations on the home's map, the day of the last check, and the day the next one is due by: from the station checked longest ago.
// One that was never checked, or could not be reached, leaves the due day out.
async function stationFacts(conn, customerId) {
  const rows = await conn('termite_stations as s')
    .leftJoin('termite_station_checks as c', (on) => on.on('c.station_id', 's.id').andOn('c.status', '<>', conn.raw("'inaccessible'")))
    .leftJoin('service_records as r', 'r.id', 'c.service_record_id')
    .where({ 's.customer_id': customerId, 's.program': 'termite', 's.is_active': true })
    .groupBy('s.id')
    .select(conn.raw("to_char(max(r.service_date), 'YYYY-MM-DD') as day"));
  const days = rows.map(({ day }) => day).filter(Boolean).sort();
  return { stations: rows.length, lastDay: days.at(-1) || null, dueDay: rows.length && days.length === rows.length ? addMonthsSameDay(days[0], MOST_MONTHS) : null };
}

// The signed yearly agreement that covers this home on the day, a renewal's too (annual-prepay-renewals.js), or null.
async function yearlyAgreement(conn, visit, day, { home, primary }) {
  const { coveredTermsAsOf, termiteRenewalScope } = require('./annual-prepay-renewals');
  const terms = await coveredTermsAsOf(conn, day).where('t.customer_id', visit.customer_id).whereNotNull('t.annual_plan_version')
    .select('t.id', 't.customer_id', 't.source_estimate_id', 't.renewed_from_term_id', conn.raw("to_char(t.term_end, 'YYYY-MM-DD') as ends"));
  for (const term of terms) {
    const plan = await termiteRenewalScope(term, visit.customer_id, conn);
    if (plan && (plan.propertyId || primary) === home) return { kind: 'agreement', ends: term.ends };
  }
  return null;
}

// Whether this home's bond pays for repairs: only when the customer signed the repair wording (owner 2026-12-30). A bond signed earlier, or
// with no signed agreement on record, is not known to. The agreement names the customer's own home, so another home is not either.
async function bondRepairs(conn, visit, { home, primary }) {
  if (home !== primary) return false;
  const signed = await conn('customer_contracts')
    .where({ customer_id: visit.customer_id, status: 'signed', document_template_key: 'service_agreement.termite_bond_retreatment' })
    .orderBy('signed_at', 'desc').first('contract_text_snapshot');
  return /THIS BOND IS FOR REPAIR AND RETREATMENT/.test(signed?.contract_text_snapshot || '');
}

// What pays for a treatment when termites are back: the home's bond, or the signed yearly agreement, which promises the same. Null: neither.
async function coverageOf(conn, visit) {
  const day = dateOnlyString(visit.scheduled_date);
  // A bond, an agreement or a visit with no home on it is the customer's own home, never every home they have.
  const own = await conn('customer_properties').where({ customer_id: visit.customer_id, is_primary: true, active: true }).first('id');
  const primary = own?.id || null;
  const home = visit.property_id || primary;
  const bond = await require('./termite-bond-ask').openBonds(conn).where('b.customer_id', visit.customer_id)
    .whereRaw('coalesce(anchor.property_id, ?::uuid) is not distinct from ?::uuid', [primary, home])
    .orderBy('b.renews_at', 'desc').first('b.term_years', conn.raw("to_char(b.renews_at, 'YYYY-MM-DD') as ends"));
  if (bond?.ends >= day) {
    const repairs = (await read('agreement', visit.id, bondRepairs(conn, visit, { home, primary }))) === true;
    return { kind: 'bond', years: bond.term_years, ends: bond.ends, repairs };
  }
  return yearlyAgreement(conn, visit, day, { home, primary });
}

/** The visit, and what covers its home, still being read. A stop with both termite cards gives them one of these (step-cards.js). */
async function termiteHome(conn, visitId) {
  const visit = await read('visit', visitId, conn('scheduled_services').where({ id: visitId }).first());
  return visit ? { visit, coverage: read('bond', visitId, coverageOf(conn, visit)) } : {};
}

async function homeFacts(conn, visitId, home = termiteHome(conn, visitId)) {
  const { visit, coverage: covered } = await home;
  if (!visit) return {};
  const [stations, coverage, quoted] = await Promise.all([
    read('stations', visitId, stationFacts(conn, visit.customer_id)),
    covered,
    read('quote', visitId, require('./station-placement').quotedCount(visit, 'termite')),
  ]);
  return { ...stations, coverage, quoted };
}

/** The card. The second argument is what a visit's home has; the library has none. */
async function baitCard(conn, home = {}) {
  const gear = [...new Set(Object.values(BAIT_CARD_GEAR).flat())].map((key) => ({ key, name: GEAR[key].name }));
  const [station, cartridge] = BAIT.map(({ product }) => ({ name: product, picture: productThumb(product) }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Check: Bring', 'Check: Look', 'Check: Open', 'Check: Finish', 'Install: Bring', 'Install: Plan', 'Install: Place', 'Install: Finish'],
    ...home,
    station,
    cartridge,
    labelUrl: await read('label', 'Trelona', labelUrl(conn)),
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo }) => [key, { name, photo }])),
  };
}

/** Puts the card on each bait station procedure of a stop. */
async function attachBaitCards(procedures, visitId, conn, home = () => termiteHome(conn, visitId)) {
  const mine = procedures.filter((procedure) => procedure && isBait(procedure));
  if (!mine.length) return;
  const card = await baitCard(conn, await homeFacts(conn, visitId, home()));
  mine.forEach((procedure) => { procedure.baitStations = card; });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withBaitCard(sop, conn, visitId = null) {
  if (!sop?.available || !isBait(sop.service)) return sop;
  return { ...sop, baitStations: await baitCard(conn, visitId ? await homeFacts(conn, visitId) : {}) };
}

module.exports = { termiteHome, attachBaitCards, withBaitCard };
