/**
 * A promised visit is kept when the visit is done, not when it is booked (owner 2026-12-30: "The visit is done; booking
 * it only moves the date"). call-commitments.js finds the booking; this file says what the booking is worth.
 *
 * While the visit is still ahead, the promise stays open and carries it as a hint: { ...booking, strength: 'association',
 * hint_only, awaiting_visit: true, booked_strength, visit_due_at }. visit_due_at, 11:59 PM on the visit's Eastern day, is
 * the promise's due date (overdueAt, effectiveDueSql). A visit on hold has no day, so the promise keeps its own date.
 * The promise follows that visit when it moves, and drops it when it is cancelled.
 *
 * A promise closed by a booking before this rule stays closed: only an open one, or one this rule closed, is judged here.
 */
const { parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

const BOOKED_KINDS = new Set(['appointment_booked', 'appointment_rescheduled']);
const VISIT_KINDS = new Set(['schedule_visit', 'technician_follow_up']);
const VISIT_DONE_BASIS = 'promised_visit_done';
const OFF_BOOKS = ['cancelled', 'canceled', 'rescheduled', 'skipped'];

// An open promise whose visit is on the books, over a call_commitments alias. Every reader that means "not booked yet"
// leaves it out; the staff list and the overdue checks keep it.
const visitBookedSql = (cc = 'cc') => `COALESCE(${cc}.fulfillment ->> 'awaiting_visit', '') = 'true'`;

const dayEnd = (date) => {
  const day = dateOnlyString(date);
  return day ? parseETDateTime(`${day}T23:59`).toISOString() : null;
};

// The booking a stored proof names, as it was first found.
function storedBooking(commitment) {
  const raw = commitment.fulfillment;
  const stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!stored?.awaiting_visit && stored?.basis !== VISIT_DONE_BASIS) return null;
  const { awaiting_visit: _open, hint_only: _hint, visit_due_at: _due, booked_strength: booked,
    closed_by: _by, closed_at: _at, judged_customer_id: _customer, ...proof } = stored;
  return { ...proof, strength: booked || proof.strength };
}

// Finished before the promise could be kept ("after the inspection")? A visit linked to the promise itself always counts.
const tooEarly = (visit, stored, from) => stored.strength !== 'direct' && Boolean(visit.completed_at) && new Date(visit.completed_at) <= from;

const readVisit = (conn, id) => conn('scheduled_services').where({ id }).whereNotIn('status', OFF_BOOKS)
  .first('id', 'customer_id', 'status', 'scheduled_date', 'completed_at', 'held_at');

// The visit a promise already waits on (or was kept by), while that visit is still this customer's.
async function waitedOn(conn, proof, call, from) {
  const visit = proof ? await readVisit(conn, proof.record_id) : null;
  if (!visit || String(visit.customer_id) !== String(call.customer_id) || tooEarly(visit, proof, from)) return null;
  return { proof, visit };
}

// What a booking is worth: kept once the visit is done, a dated hint while it is ahead, nothing when it is off the books.
function worthOf({ proof, visit }) {
  if (!visit) return null;
  if (visit.status === 'completed') {
    return { kind: 'visit_completed', record_type: 'scheduled_service', record_id: visit.id, matched_at: visit.completed_at || proof.matched_at,
      strength: proof.strength, basis: VISIT_DONE_BASIS };
  }
  return { ...proof, strength: 'association', hint_only: true, awaiting_visit: true, booked_strength: proof.strength,
    visit_due_at: visit.held_at ? null : dayEnd(visit.scheduled_date) };
}

// `found`: the proof the promise's own lookups returned. `closes`: whether that proof would close it. `from`: when an
// association starts to count (call-commitments.js associationFrom).
async function untilVisitDone(conn, commitment, call, { found, closes, from }) {
  if (!VISIT_KINDS.has(commitment.kind) || commitment.party !== 'waves') return found;
  const stored = storedBooking(commitment);
  if (!stored && commitment.status === 'fulfilled') return found;
  let booking = await waitedOn(conn, stored, call, from);
  const ends = Boolean(found) && closes(found);
  const isBooking = ends && BOOKED_KINDS.has(found.kind);
  // Reaching them, or a visit already done, ends it whatever is booked.
  if (ends && !isBooking && booking?.visit.status !== 'completed') return found;
  if (!booking && isBooking) booking = { proof: found, visit: await readVisit(conn, found.record_id) };
  return booking ? worthOf(booking) : found;
}

module.exports = { VISIT_DONE_BASIS, visitBookedSql, untilVisitDone };
