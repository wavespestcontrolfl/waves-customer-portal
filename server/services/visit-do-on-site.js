/**
 * "Do on site": the few things this visit needs from the technician before or during the work (owner 2026-12-24: put what the
 * call says about who approves, where the problem is and the price in Show more). At most five short rows, and none on an
 * ordinary visit. Staff screens only: visit-context.js reads it for the Visit Brief route.
 *
 * No model call: the words come from the call that booked the visit, the service's own card (protocols.json `onSite`) and the
 * price table. A named person is said by role, never by name or phone.
 */
const { rodent } = require('../config/protocols.json');
const { DEAD_RODENT_NAMES, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { deadAnimalRemovalLive } = require('../config/feature-gates');
const { RENTER_VISIT_NOTE } = require('./call-renter-booking');

const MAX_ROWS = 5;
const MAX_PLACE_CHARS = 140;
const PAYER_ROLES = { landlord: 'landlord', property_manager: 'property manager' };

// Who has to say yes. The renter's own note is written by the call booking (call-renter-booking.js); `replaces` lets the
// screen drop it from the visit's note, so it shows once.
function approvalRow(svc, x) {
  if (String(svc.notes || '').includes(RENTER_VISIT_NOTE)) {
    return { label: 'First', text: `A renter booked this. ${RENTER_VISIT_NOTE}`, replaces: RENTER_VISIT_NOTE };
  }
  const people = [x.secondary_contact, ...(Array.isArray(x.secondary_contacts) ? x.secondary_contacts : [])];
  const payer = PAYER_ROLES[people.find((p) => p?.is_billing_party === true && PAYER_ROLES[p.role])?.role];
  return payer ? { label: 'Who pays', text: `The ${payer}. Get their OK before any extra work.` } : null;
}

const plain = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The place the caller gave for the rodent, unless the visit's Why already says it. Another pest's place is never shown.
const RODENT_RE = /rodent|\brats?\b|mouse|mice/i;
function placeRow(x, { mayShow, why }) {
  const places = (x.service_request?.pests_observed || []).filter((p) => RODENT_RE.test(String(p?.pest_type || '').replace(/_/g, ' '))).map((p) => String(p?.location_on_property || '').replace(/\s+/g, ' ').trim());
  const place = places.find((text) => text && text.length <= MAX_PLACE_CHARS && mayShow(text));
  return place && !plain(why).includes(plain(place)) ? { label: 'Where', text: place } : null;
}

// Only while the visit has no price at all: a free recheck is $0, and a price on the visit already shows under Collect.
function priceRow(svc, serviceKey) {
  if (svc.estimated_price != null) return null;
  // The gate stops new quotes only: a visit already booked keeps its rows, and the office has the price.
  if (!deadAnimalRemovalLive()) return { label: 'Price', text: 'None on this visit. Get it from the office and say it before starting.' };
  const { priceDeadAnimalRemoval } = require('./pricing-engine/service-pricing');
  const sanitation = serviceKey === 'rodent_dead_animal_sanitation' ? 'light' : undefined;
  const [easy, attic] = ['reachable', 'attic'].map((tier) => priceDeadAnimalRemoval({ tier, sanitation }).price);
  return { label: 'Price', text: `None on this visit. Say it before starting: $${easy} easy reach, $${attic} attic. Inside a wall or ceiling is a quote.` };
}

/**
 * @param {object} svc the visit's scheduled_services row
 * @param {{ extraction?: object, mayShow: (text: string) => boolean, why?: string }} said what the booking call holds
 * @returns {{ label: string, text: string, replaces?: string }[]}
 */
function doOnSiteRows(svc, { extraction, mayShow, why = '' }) {
  const x = extraction || {};
  const serviceKey = deadRodentKeyForText(svc.service_type || '');
  const card = serviceKey && rodent.visits.find((visit) => visit.visit_type === DEAD_RODENT_NAMES[serviceKey]);
  return [
    approvalRow(svc, x),
    ...(card ? [placeRow(x, { mayShow, why }), priceRow(svc, serviceKey), ...card.onSite] : []),
  ].filter(Boolean).slice(0, MAX_ROWS);
}

module.exports = { doOnSiteRows };
