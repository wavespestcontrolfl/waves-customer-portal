/**
 * A person settles two different addresses on the "check this address" box
 * (owner 2026-12-24): Keep the address on file, or change it to what was heard.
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
  loadAddressAskNotice, missingParts, ADDRESS_CONFIRMATION_REASONS,
} = require('./address-ask-notice');
const { openAddressCards, stampSettled } = require('./address-ask-confirm');

const HOUSE_CARD = 'on_file_house_number_conflict';
const UNIT_CARD = 'missing_unit_number';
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

/** Which of the call's address cards this choice answers. Never a staged visit change. */
function answers(card, { choice, kind, address }) {
  if (card.payload?.reschedule_proposal || card.payload?.cancel_proposal) return false;
  // Resolving a house-number card means "the address on file is right"; after a change its own rule settles it.
  if (card.reason_code === HOUSE_CARD) return choice === 'keep';
  // The unit is still owed, unless the building it was asked for is not this address or the unit is now saved.
  if (card.reason_code === UNIT_CARD) return kind === 'differs' || Boolean(text(address.line2));
  return true;
}

const NOTES = {
  keep: 'Address checked: kept the address on file.',
  change: 'Address changed by the office.', unit: 'Unit number added by the office.',
};

async function settleCards(trx, { cards, notice, choice, address, actorId, transition }) {
  const pick = {
    choice, by: actorId || null, at: new Date().toISOString(), card_id: notice.cardId, address,
    heard: notice.choices?.heard || [],
  };
  const closing = cards.filter((card) => answers(card, { choice, kind: notice.kind, address }));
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

/** Keep: one tap, one transaction. */
async function keepAddress({ cardId, where, seen, choice, actorId, transition }) {
  return db.transaction(async (trx) => {
    await lockCall(trx, cardId);
    const { notice, cards } = await currentAsk(trx, { cardId, where, seen, choice });
    const { line1, line2, city, zip } = notice.selected;
    const closed = await settleCards(trx, { cards, notice, choice, actorId, transition, address: { line1, line2, city, zip } });
    return { ok: true, closed };
  });
}

/** The upcoming visits booked at the customer's saved address: the ones a change moves. */
async function visitsAtSavedAddress(conn, customerId) {
  const { visitMatchesPrimary } = require('./customer-geocode-review-visits');
  const [customer, primary, rows] = await Promise.all([
    conn('customers').where({ id: customerId }).first(),
    conn('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first(),
    conn('scheduled_services').where({ customer_id: customerId }).whereIn('status', ['pending', 'confirmed'])
      .where('scheduled_date', '>=', etDateString()).orderBy('scheduled_date').orderBy('id'),
  ]);
  return { customer, primary, visits: rows.filter((row) => visitMatchesPrimary(row, customer, primary || { id: null })) };
}

const visitLine = (row) => ({ id: row.id, date: require('./visit-groups').dateOnly(row.scheduled_date), service: row.service_type });

/** What the confirm card lists before anything is saved. */
async function previewAddressChange(cardId, conn = db) {
  const card = await conn('triage_items as t').join('call_log as c', 'c.id', 't.call_log_id').where('t.id', cardId).first('c.customer_id');
  if (!card?.customer_id) throw changed();
  const { customer, visits } = await visitsAtSavedAddress(conn, card.customer_id);
  return {
    from: Object.fromEntries(Object.entries(FILE_FIELDS).map(([key, column]) => [key, customer[column] || ''])),
    visits: visits.map(visitLine),
  };
}

/** One booked visit, or a whole series, restamped with the saved home's new address (the Update Details mechanism). */
async function restampVisit({ anchor, propertyId, matching, actorId }) {
  const { planAppointmentAddress, lockAppointmentAddress, applyAppointmentAddress } = require('./appointment-address');
  const { dateOnly } = require('./visit-groups');
  const live = (row) => !require('./visit-context/statuses').JOIN_INELIGIBLE_STATUSES.includes(row.status);
  let plan = await planAppointmentAddress(db, anchor.id, propertyId, 'series');
  // One visit of the series was moved to another home on purpose: leave it there.
  const wholeSeries = plan.rows.every((row) => !live(row) || matching.has(row.id) || dateOnly(row.scheduled_date) < etDateString());
  if (!wholeSeries) plan = await planAppointmentAddress(db, anchor.id, propertyId, 'visit');
  return db.transaction(async (trx) => {
    await require('./scheduling/occupancy').acquireOccupancyLocks(trx, plan.rows.map((row) => dateOnly(row.scheduled_date)));
    await require('./scheduling/tech-day-lock').lockTechDays(trx, plan.rows.map((row) => ({ techId: row.technician_id, date: dateOnly(row.scheduled_date) })));
    await require('../utils/customer-comms-lock').lockCustomerComms(trx, plan.anchor.customer_id);
    await lockAppointmentAddress(trx, plan);
    return applyAppointmentAddress(trx, plan, actorId);
  });
}

async function restampVisits({ visits, propertyId, actorId }) {
  const matching = new Set(visits.map((row) => row.id));
  const done = new Set();
  const left = [];
  for (const anchor of visits) {
    if (done.has(anchor.id)) continue;
    try {
      for (const id of await restampVisit({ anchor, propertyId, matching, actorId })) done.add(id);
    } catch (err) {
      // Code only: a refusal or a knex message can carry an address.
      logger.warn(`[address-pick] visit ${anchor.id} kept its old address: ${err.code || err.name}`);
      left.push(visitLine(anchor));
    }
  }
  if (done.size) {
    const { emitDispatchJobUpdate, flushDispatchQualityDates } = require('./dispatch-assignment');
    const qualityDates = new Set();
    await Promise.allSettled([...done].map((jobId) => emitDispatchJobUpdate({ jobId, actorId, qualityDates })));
    await Promise.allSettled([
      flushDispatchQualityDates(qualityDates),
      require('./appointment-address').refreshAppointmentAddressBriefs(db, [...done]),
    ]);
  }
  return { moved: visits.filter((row) => done.has(row.id)).map(visitLine), left };
}

/** No saved home to copy from: a visit with no address of its own follows the customer; one with its own copy does not. */
function withoutSavedHome(visits) {
  const own = (row) => Boolean(text(row.service_address_line1));
  return { moved: visits.filter((row) => !own(row)).map(visitLine), left: visits.filter(own).map(visitLine) };
}

/** The customer page's own save, with the confirmed "from" address re-checked on the locked row. */
async function saveCustomerAddress({ customerId, from, address, actorId }) {
  const { setCustomerAddressFromPick } = require('../routes/admin-customers');
  const saved = await setCustomerAddressFromPick({
    customerId, address, actor: { technicianId: actorId },
    verifyPlan: async (trx) => {
      const { customer, primary } = await visitsAtSavedAddress(trx, customerId);
      if (Object.entries(FILE_FIELDS).some(([key, column]) => text(customer[column]) !== text(from?.[key]))) throw changed();
      await require('./customer-properties').preserveSettledVisitAddresses(trx, customerId, primary);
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
  const { visits } = await visitsAtSavedAddress(db, customerId);
  await saveCustomerAddress({ customerId, from, address, actorId });
  const primary = await db('customer_properties').where({ customer_id: customerId, is_primary: true, active: true }).first('id');
  const { moved, left } = await (primary ? restampVisits({ visits, propertyId: primary.id, actorId }) : withoutSavedHome(visits));
  // The address is saved. A card that changed meanwhile stays open for its own look.
  const closed = await db.transaction(async (trx) => {
    await lockCall(trx, cardId);
    return settleCards(trx, { cards, notice, choice, address, actorId, transition });
  }).catch((err) => { logger.warn(`[address-pick] card ${cardId} stayed open after a saved change: ${err.code || err.name}`); return 0; });
  return { ok: true, closed, address, moved, left };
}

async function pickAddress(input) {
  if (input.choice === 'keep') return keepAddress(input);
  if (['change', 'unit'].includes(input.choice)) return changeAddress(input);
  throw refuse('Choose Keep or Change.', 400, 'UNKNOWN_CHOICE');
}

module.exports = { pickAddress, previewAddressChange };
