'use strict';

/**
 * Which barrier spray a monthly or seasonal mosquito visit gets (owner 2026-12-31, "do the third plan"; callbacks 2026-12-25, "do
 * whatever you rec for mosquito"). The first visit is Adjourn SC with Tekko Pro (the barrier card). After it, bifenthrin alone each
 * visit, or Adjourn alone where bifenthrin went down too lately.
 *
 * Adjourn took the place of Suspend PolyZone. Both are deltamethrin 4.75%, so either one starts the 21 days. The key `polyzone` stays
 * the name of that spray: open phones still read it.
 *
 * The products recorded at the home decide, never the visit's number, so a current customer does not start over. Two label intervals
 * hold: bifenthrin at 1 fl oz per gallon once per four weeks (any service's bifenthrin counts), and 21 days between deltamethrin
 * applications. When neither fits, the visit is dump and drain with larvicide.
 *
 * A callback keeps the callback card, unless bifenthrin went down in the last 28 days: then Adjourn alone, or no spray.
 *
 * The answer is a card key that protocol-matcher.js claims by key, the way a re-service's named pest is (reservice-pest-card.js).
 * The visit's own service key never changes. A failed read is thrown: the caller's error path shows no card, never a guess.
 */
const logger = require('./logger');
const { cardKeyFor } = require('./reservice-pest-card');
const { roachCardKey } = require('./roach-kind');
const { addDateOnlyDays, dateOnlyString, diffDateOnlyDays, formatDateOnly } = require('../utils/date-only');

const PLAN_KEYS = new Set(['mosquito_monthly', 'mosquito_seasonal']);
// The label's days between applications, and the first day the product may go down again in words the tech reads.
const INTERVALS = { bifenthrin: { days: 28, name: 'Bifenthrin' }, polyzone: { days: 21, name: 'Adjourn or PolyZone' } };
const CARD_KEYS = Object.freeze({
  bifenthrin: 'mosquito_plan_bifenthrin',
  polyzone: 'mosquito_plan_polyzone',
  none: 'mosquito_plan_no_spray',
  callback: 'mosquito_plan_callback',
});
// The program's steps those cards are (protocol-matcher.js).
const ROTATION_VISITS = [4, 6, 7, 8];
/** The program's step a plan visit's SOP can be asked for because of what went down there before, or undefined. */
const rotationVisit = (program, serviceKey, visit) => (PLAN_KEYS.has(serviceKey) && ROTATION_VISITS.includes(Number(visit))
  ? program.visits.find((step) => step.visit === Number(visit)) : undefined);
/** The columns bookedCardKey reads, beside the id and cardKeyFor's own. */
const ROTATION_COLUMNS = ['customer_id', 'property_id', 'scheduled_date', 'service_type', 'followup_source_service_id'];

const isCallback = (visit) => visit.followup_source_service_id != null || visit.is_callback === true
  || /\b(?:call\s?back|re-?service|follow\s?-?up|recheck)\b/i.test(String(visit.service_type || ''));

const latest = (rows) => rows.reduce((last, row) => (!last || row.day > last.day ? row : last), null);

// The product's last application at the home while its label interval still runs on the visit's day, else null.
function tooSoon({ history, visitDay }, product) {
  const last = latest(history.filter((row) => row.product === product));
  return last && diffDateOnlyDays(last.day, visitDay) < INTERVALS[product].days ? last : null;
}

/**
 * 'start' | 'bifenthrin' | 'polyzone' | 'none', or 'callback' for one that keeps its own card.
 * `history`: [{ day: 'YYYY-MM-DD', product: 'bifenthrin' | 'polyzone', mosquito }] up to the visit's day.
 */
function rotationStep({ history, visitDay, callback = false }) {
  const fits = { bifenthrin: !tooSoon({ history, visitDay }, 'bifenthrin'), polyzone: !tooSoon({ history, visitDay }, 'polyzone') };
  if (callback) {
    if (fits.bifenthrin) return 'callback';
    return fits.polyzone ? 'polyzone' : 'none';
  }
  if (fits.polyzone && !history.some((row) => row.mosquito)) return 'start';
  return ['bifenthrin', 'polyzone'].find((product) => fits[product]) || 'none';
}

const shortDay = (day, plus = 0) => formatDateOnly(addDateOnlyDays(day, plus), { month: 'short', year: undefined });

/** What the tech must know about a product still inside its interval, or null. */
function rotationNote({ history, visitDay }) {
  const notes = Object.entries(INTERVALS).flatMap(([product, { days, name }]) => {
    const last = tooSoon({ history, visitDay }, product);
    return last ? [`${name} went down here on ${shortDay(last.day)}, so none before ${shortDay(last.day, days)}.`] : [];
  });
  return notes.join(' ') || null;
}

// The home's bifenthrin and deltamethrin spray applications (not the dusts) from the compliance ledger, read as taurus-yearly-count.js reads it: the property's
// rows from every account, plus this customer's rows with no property on them. The visit's own record is left out.
const HISTORY_SQL = `
  SELECT to_char(pah.application_date, 'YYYY-MM-DD') AS day,
         CASE WHEN CONCAT_WS(' ', sp.product_name, pc.name) ~* 'poly\\s*zone|adjourn|suspend\\M' THEN 'polyzone' ELSE 'bifenthrin' END AS product,
         CONCAT_WS(' ', ss.service_key_snapshot, ss.service_type, sr.service_type) ~* 'mosquito' AS mosquito
  FROM property_application_history pah
  LEFT JOIN service_products sp ON sp.id = pah.service_product_id
  LEFT JOIN products_catalog pc ON pc.id = pah.product_id
  LEFT JOIN service_records sr ON sr.id = pah.service_record_id
  LEFT JOIN scheduled_services ss ON ss.id = sr.scheduled_service_id
  WHERE pah.retracted_at IS NULL
    AND pah.application_date <= CAST(:visitDay AS date)
    AND CONCAT_WS(' ', sp.product_name, pc.name, sp.active_ingredient, pc.active_ingredient) ~* 'poly\\s*zone|adjourn|suspend\\M|bifenthrin|crosscheck|bifen\\M|talstar|talak'
    AND (sr.scheduled_service_id IS NULL OR sr.scheduled_service_id <> CAST(:visitId AS uuid))
    AND (
      (CAST(:propertyId AS uuid) IS NOT NULL AND COALESCE(pah.property_id, ss.property_id) = CAST(:propertyId AS uuid))
      OR (pah.customer_id = CAST(:customerId AS uuid)
          AND (CAST(:propertyId AS uuid) IS NULL OR COALESCE(pah.property_id, ss.property_id) IS NULL))
    )
`;

async function loadHistory(dbh, visit, visitDay) {
  const { rows } = await dbh.raw(HISTORY_SQL, {
    visitDay, visitId: visit.id, customerId: visit.customer_id, propertyId: visit.property_id || null,
  });
  return rows;
}

/** `{ step, note }` of a booked mosquito plan visit, or null for any other visit. `visit` holds ROTATION_COLUMNS and its id. */
async function mosquitoRotation(dbh, visit, serviceKey) {
  const visitDay = PLAN_KEYS.has(serviceKey) ? dateOnlyString(visit.scheduled_date) : null;
  if (!visitDay) return null;
  const facts = { history: await loadHistory(dbh, visit, visitDay), visitDay };
  return { step: rotationStep({ ...facts, callback: isCallback(visit) }), note: rotationNote(facts) };
}

/** A booked visit's card key, the rotation's for a mosquito plan visit, the picked roach's for a cockroach one and else cardKeyFor's, and what the card must warn of. */
async function bookedCard(dbh, visit, serviceKey) {
  const rotation = await mosquitoRotation(dbh, visit, serviceKey);
  return { cardKey: CARD_KEYS[rotation?.step] || await roachCardKey(dbh, visit, serviceKey) || cardKeyFor(visit, serviceKey), cardNote: rotation?.note || null };
}
const bookedCardKey = async (...args) => (await bookedCard(...args)).cardKey;

/** `{ mix, mixNote, mixUnread }`: what a plan visit's close-out sheet starts from; {} for any other visit. Unreadable history starts with no spray and says so, never a guess. */
async function mosquitoMixFor(dbh, visit, profile) {
  try {
    const rotation = await mosquitoRotation(dbh, visit, profile?.serviceKey);
    return rotation ? { mix: rotation.step, mixNote: rotation.note } : {};
  } catch (err) {
    logger.warn(`[mosquito-rotation] spray history unavailable for ${visit.id}: ${err?.code || err?.name || 'Error'}`);
    return { mix: 'none', mixUnread: true, mixNote: 'Past sprays didn’t load. Check what went down here last before you spray.' };
  }
}

module.exports = { CARD_KEYS, INTERVALS, ROTATION_COLUMNS, bookedCard, bookedCardKey, mosquitoMixFor, rotationNote, rotationStep, rotationVisit };
