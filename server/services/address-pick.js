/**
 * A person settles two different addresses on the "check this address" box
 * (owner 2026-12-24): Keep the address on file, or change it to what was heard.
 * No unit (owner 2026-12-27) says the address on file is whole, so its unit is not asked for again.
 * Confirm, for one address nobody has checked, is address-ask-confirm.js.
 *
 * The box is judged again here, under the call's card lock, so a tap on an old
 * screen settles nothing it did not show. The choice lives on the closed card
 * (payload.address_pick: who, when, which address, which heard streets) and
 * address-ask-notice.js reads it back for later calls.
 *
 * A change saves through the customer page's own handler, then restamps the
 * upcoming visits booked at the old address: a booked visit carries its own
 * copy, so the customer save alone would still send the truck to the old
 * house. Finished visits keep the address they were done at.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { lockTriageCall } = require('../utils/triage-locks');
const {
  loadAddressAskNotice, missingParts, addressesDiffer, streetParts, parseJson, ADDRESS_CONFIRMATION_REASONS,
} = require('./address-ask-notice');
const { openAddressCards, stampSettled } = require('./address-ask-confirm');

const HOUSE_CARD = 'on_file_house_number_conflict';
const UNIT_CARD = 'missing_unit_number';
const UPCOMING = ['pending', 'confirmed'];
// A stop the technician is on keeps the address they were sent to; the office is told, and calls.
const UNDER_WAY = ['en_route', 'on_site'];
const VISIT_PLACE = ['property_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip'];
const FILE_FIELDS = { line1: 'address_line1', line2: 'address_line2', city: 'city', zip: 'zip' };

const refuse = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code, isOperational: true });
const changed = () => refuse('This address check changed since you opened it. Read the latest one, then choose again.', 409, 'ADDRESS_ASK_CHANGED');
const text = (v) => String(v ?? '').trim();

/** The box as it stands now, refused unless it is the one the person tapped. */
async function currentAsk(conn, { cardId, where, seen, choice }) {
  const card = await conn('triage_items as t').join('call_log as c', 'c.id', 't.call_log_id')
    .where('t.id', cardId).first('c.customer_id', 't.call_log_id');
  if (!card?.customer_id) throw changed();
  const cards = await openAddressCards(conn, card.customer_id, ADDRESS_CONFIRMATION_REASONS);
  const notice = await loadAddressAskNotice(conn, { ...where, customerId: card.customer_id, cards });
  if (!notice || notice.cardId !== cardId || notice.message !== seen || !notice.actions.includes(choice)) throw changed();
  return { customerId: card.customer_id, notice, cards: cards.filter((c) => c.call_log_id === card.call_log_id) };
}

/** The unit is still owed, unless the address now has one or the building it was asked for is another one. */
function unitAnswered(card, address) {
  if (streetParts(address.line1, address.line2).unit) return true;
  const building = parseJson(card.payload?.unit_ask_building);
  if (!building.street_line_1) return false;
  return addressesDiffer({ line1: building.street_line_1, city: building.city, zip: building.postal_code }, address);
}

/** Which of the call's address cards this choice answers. Never a staged visit change. */
function answers(card, { choice, address }) {
  if (card.payload?.reschedule_proposal || card.payload?.cancel_proposal) return false;
  // Resolving a house-number card means "the address on file is right"; after a change its own rule settles it.
  if (card.reason_code === HOUSE_CARD) return choice === 'keep';
  if (card.reason_code === UNIT_CARD) return choice === 'no_unit' || unitAnswered(card, address);
  return true;
}

const NOTES = {
  keep: 'Address checked: kept the address on file.',
  no_unit: 'Address checked: it has no unit.',
  change: 'Address changed by the office.', unit: 'Unit number added by the office.',
};

async function settleCards(trx, { cards, notice, choice, address, actorId, transition }) {
  const pick = {
    choice, by: actorId || null, at: new Date().toISOString(), card_id: notice.cardId, address,
    heard: notice.choices?.heard || notice.heard || [],
  };
  const closing = cards.filter((card) => answers(card, { choice, address }));
  for (const card of closing) {
    const result = await transition({
      id: card.id, nextStatus: 'resolved', note: NOTES[choice], assignedTo: actorId, expectedUpdatedAt: card.updated_at,
      conn: trx, requireVersion: true, afterTransition: (inner) => stampSettled(inner, card.id, pick),
    });
    if (result.outcome !== 'ok') throw changed();
  }
  // Every card stays open under its own rules: the choice is still remembered.
  if (!closing.length) await stampSettled(trx, notice.cardId, pick, { closed: false });
  return closing.length;
}

const lockCall = async (trx, cardId) => lockTriageCall(trx, (await trx('triage_items').where({ id: cardId }).first('call_log_id'))?.call_log_id);

/** No address the box shows can change while Keep closes it. Customer, homes, call: the order Confirm locks in. */
async function lockAsk(trx, { cardId, where }) {
  const card = await trx('triage_items as t').join('call_log as c', 'c.id', 't.call_log_id').where('t.id', cardId).first('c.customer_id', 't.call_log_id');
  if (!card?.customer_id) throw changed();
  await trx('customers').where({ id: card.customer_id }).forUpdate().select('id');
  await trx('customer_properties').where({ customer_id: card.customer_id }).orderBy('id').forUpdate().select('id');
  await lockTriageCall(trx, card.call_log_id);
  await trx('call_log').where({ id: card.call_log_id }).forUpdate().select('id');
  // Never wait on a visit while holding its customer: a busy visit is a changed one.
  if (where.visitId) {
    await trx('scheduled_services').where({ id: where.visitId }).forShare().noWait().select('id')
      .catch((err) => { throw err.code === '55P03' ? changed() : err; });
  }
  return card.customer_id;
}

/** Keep, or No unit: one tap, one transaction. The address stays as it is. */
async function keepAddress({ cardId, where, seen, choice, actorId, transition }) {
  return db.transaction(async (trx) => {
    const lockedCustomer = await lockAsk(trx, { cardId, where });
    const { customerId, notice, cards } = await currentAsk(trx, { cardId, where, seen, choice });
    if (customerId !== lockedCustomer) throw changed();
    const { line1, line2, city, zip } = notice.selected;
    const closed = await settleCards(trx, { cards, notice, choice, actorId, transition, address: { line1, line2, city, zip } });
    return { ok: true, closed };
  });
}

/** The visits booked at the customer's saved address: the upcoming ones a change moves, and any already under way. */
async function visitsAtSavedAddress(conn, customerId) {
  const { visitMatchesPrimary } = require('./customer-geocode-review-visits');
  const [customer, primary, rows] = await Promise.all([
    conn('customers').where({ id: customerId }).first(),
    conn('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first(),
    conn('scheduled_services').where({ customer_id: customerId }).whereIn('status', [...UPCOMING, ...UNDER_WAY])
      .where('scheduled_date', '>=', etDateString()).orderBy('scheduled_date').orderBy('id'),
  ]);
  const here = rows.filter((row) => visitMatchesPrimary(row, customer, primary || { id: null }));
  return { customer, primary, visits: here.filter((row) => UPCOMING.includes(row.status)), underWay: here.filter((row) => UNDER_WAY.includes(row.status)) };
}

const visitLine = (row) => ({ id: row.id, date: require('./visit-groups').dateOnly(row.scheduled_date), service: row.service_type });

/** What the confirm card lists before anything is saved. */
async function previewAddressChange(cardId, conn = db) {
  const card = await conn('triage_items as t').join('call_log as c', 'c.id', 't.call_log_id').where('t.id', cardId).first('c.customer_id');
  if (!card?.customer_id) throw changed();
  const { customer, visits, underWay } = await visitsAtSavedAddress(conn, card.customer_id);
  return {
    from: Object.fromEntries(Object.entries(FILE_FIELDS).map(([key, column]) => [key, customer[column] || ''])),
    visits: visits.map(visitLine), under_way: underWay.map(visitLine),
  };
}

/** One booked visit, or a whole series, restamped with the saved home's new address (the Update Details mechanism). */
async function restampVisit({ anchor, propertyId, listed, actorId }) {
  const { planAppointmentAddress, lockAppointmentAddress, applyAppointmentAddress } = require('./appointment-address');
  const { dateOnly } = require('./visit-groups');
  const live = (row) => !require('./visit-context/statuses').JOIN_INELIGIBLE_STATUSES.includes(row.status);
  // Still upcoming, and where the confirm card listed it: a visit finished, cancelled or moved meanwhile stays as it is.
  const asListed = (row) => listed.has(row.id) && UPCOMING.includes(row.status) && VISIT_PLACE.every((key) => text(row[key]) === text(listed.get(row.id)[key]));
  let plan = await planAppointmentAddress(db, anchor.id, propertyId, 'series');
  // One visit of the series was moved to another home on purpose: leave it there.
  const wholeSeries = plan.rows.every((row) => !live(row) || asListed(row) || dateOnly(row.scheduled_date) < etDateString());
  if (!wholeSeries) plan = await planAppointmentAddress(db, anchor.id, propertyId, 'visit');
  return db.transaction(async (trx) => {
    await require('./scheduling/occupancy').acquireOccupancyLocks(trx, plan.rows.map((row) => dateOnly(row.scheduled_date)));
    await require('./scheduling/tech-day-lock').lockTechDays(trx, plan.rows.map((row) => ({ techId: row.technician_id, date: dateOnly(row.scheduled_date) })));
    await require('../utils/customer-comms-lock').lockCustomerComms(trx, plan.anchor.customer_id);
    await lockAppointmentAddress(trx, plan);
    const now = await trx('scheduled_services').whereIn('id', plan.rows.map((row) => row.id)).orderBy('id').forUpdate().select('*');
    if (now.some((row) => (row.id === anchor.id || (live(row) && listed.has(row.id))) && !asListed(row))) throw changed();
    return applyAppointmentAddress(trx, plan, actorId);
  });
}

/** The open boards and the pre-visit notes follow a moved visit. */
async function announceMoved(ids, actorId) {
  if (!ids.length) return;
  const { emitDispatchJobUpdate, flushDispatchQualityDates } = require('./dispatch-assignment');
  const qualityDates = new Set();
  await Promise.allSettled(ids.map((jobId) => emitDispatchJobUpdate({ jobId, actorId, qualityDates })));
  await Promise.allSettled([flushDispatchQualityDates(qualityDates), require('./appointment-address').refreshAppointmentAddressBriefs(db, ids)]);
}

async function restampVisits({ visits, propertyId, actorId }) {
  const listed = new Map(visits.map((row) => [row.id, row]));
  const done = new Set();
  const left = [];
  for (const anchor of visits) {
    if (done.has(anchor.id)) continue;
    try {
      for (const id of await restampVisit({ anchor, propertyId, listed, actorId })) done.add(id);
    } catch (err) {
      // Code only: a refusal or a knex message can carry an address.
      logger.warn(`[address-pick] visit ${anchor.id} kept its old address: ${err.code || err.name}`);
      left.push(visitLine(anchor));
    }
  }
  await announceMoved([...done], actorId);
  return { moved: visits.filter((row) => done.has(row.id)).map(visitLine), left };
}

/** No saved home to copy from: a visit with no address of its own follows the customer; one with its own copy does not. */
async function withoutSavedHome(visits, actorId) {
  // The old house's pin and route place would outrank the customer's new address.
  const cleared = await db('scheduled_services').whereIn('id', visits.map((row) => row.id)).whereIn('status', UPCOMING)
    .whereRaw("COALESCE(TRIM(service_address_line1), '') = ''")
    .update({ lat: null, lng: null, zone: null, route_order: null, updated_at: new Date() }).returning('id');
  const following = new Set(cleared.map((row) => row.id));
  await announceMoved([...following], actorId);
  return { moved: visits.filter((row) => following.has(row.id)).map(visitLine), left: visits.filter((row) => !following.has(row.id)).map(visitLine) };
}

/** An ongoing plan copies its address into every visit it makes, with or without one booked today: it follows the customer too. */
async function movePlans(trx, { customer, primary, address }) {
  const { recurringRoots, visitMatchesPrimary } = require('./customer-geocode-review-visits');
  const { recurringServiceAddress } = require('./booking/visit-financial-stamps');
  const appointmentAddress = {
    property_id: primary?.id || null, service_address_line1: address.line1, service_address_line2: address.line2,
    service_address_city: address.city, service_address_state: customer.state || 'FL', service_address_zip: address.zip,
    lat: null, lng: null, zone: null,
  };
  const plans = (await recurringRoots(trx, customer.id))
    .filter((root) => visitMatchesPrimary({ ...root, ...recurringServiceAddress(root) }, customer, primary || { id: null }));
  await trx('scheduled_services').whereIn('id', plans.map((root) => root.id)).update({
    recurring_template_overrides: trx.raw("COALESCE(recurring_template_overrides, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ appointment_address: appointmentAddress })]),
  });
}

/** The customer page's own save, with the confirmed "from" address re-checked on the locked row. */
async function saveCustomerAddress({ customerId, from, address, actorId }) {
  const { setCustomerAddressFromPick } = require('../routes/admin-customers');
  const saved = await setCustomerAddressFromPick({
    customerId, address, actor: { technicianId: actorId },
    verifyPlan: async (trx) => {
      const { customer, primary } = await visitsAtSavedAddress(trx, customerId);
      if (Object.entries(FILE_FIELDS).some(([key, column]) => text(customer[column]) !== text(from?.[key]))) throw changed();
      // No saved home: finished visits still showed the customer's own address, so that is what they keep.
      await require('./customer-properties').preserveSettledVisitAddresses(trx, customerId, primary || { ...customer, id: null });
      await movePlans(trx, { customer, primary, address });
    },
  });
  if (saved.status >= 400) throw refuse(saved.json?.message || saved.json?.error || 'The address was not saved.', saved.status, saved.json?.code || 'ADDRESS_NOT_SAVED');
}

/** Change, or add the unit: the confirmed address is saved, upcoming visits follow, then the cards close. */
async function changeAddress({ cardId, where, seen, choice, address: typed, from, actorId, transition }) {
  const address = Object.fromEntries(Object.keys(FILE_FIELDS).map((key) => [key, text(typed?.[key])]));
  const missing = missingParts(address);
  if (missing.length) throw refuse(`Missing: ${missing.join(', ')}.`, 400, 'ADDRESS_INCOMPLETE');
  const { customerId, notice, cards } = await currentAsk(db, { cardId, where, seen, choice });
  if (notice.edit !== 'file') throw changed();
  if (Object.keys(FILE_FIELDS).every((key) => address[key] === text(notice.selected[key]))) throw refuse('That is the address already on file.', 400, 'ADDRESS_UNCHANGED');
  const { visits, underWay } = await visitsAtSavedAddress(db, customerId);
  await saveCustomerAddress({ customerId, from, address, actorId });
  const primary = await db('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first('id');
  const { moved, left } = await (primary ? restampVisits({ visits, propertyId: primary.id, actorId }) : withoutSavedHome(visits, actorId));
  // The address is saved. A card that changed meanwhile stays open for its own look.
  const closed = await db.transaction(async (trx) => {
    await lockCall(trx, cardId);
    return settleCards(trx, { cards, notice, choice, address, actorId, transition });
  }).catch((err) => { logger.warn(`[address-pick] card ${cardId} stayed open after a saved change: ${err.code || err.name}`); return 0; });
  return { ok: true, closed, address, moved, left: [...underWay.map(visitLine), ...left] };
}

async function pickAddress(input) {
  if (['keep', 'no_unit'].includes(input.choice)) return keepAddress(input);
  if (['change', 'unit'].includes(input.choice)) return changeAddress(input);
  throw refuse('Choose Keep or Change.', 400, 'UNKNOWN_CHOICE');
}

module.exports = { pickAddress, previewAddressChange };
