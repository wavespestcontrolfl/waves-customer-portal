'use strict';

/**
 * Who a create_appointment card books, and what the visit adds to their driving (owner 2026-12-26).
 *
 * Nobody named: the office pick chooses now, and the route pins that technician on the card, so Confirm books exactly
 * who was shown. "Book it for me" is the signed-in person. "Leave it unassigned" is honored. The drive is a warning
 * only: it never refuses the card and never moves the time.
 */
const db = require('../../models/db');
const { deriveWindowEnd } = require('../../utils/datetime-et');
const { checkBookingDrive } = require('../scheduling/booking-drive-check');

const ME = /^(me|myself|i)$/i;
const NOBODY = /^(unassigned|nobody|no one|none)$/i;
const VISIT_MINUTES = 60; // create_appointment books a flat hour

/** Before the technician is resolved: "me" is the signed-in person and "unassigned" is nobody. True when somebody is named. */
function readSaidTechnician(toolName, params, actorId) {
  if (toolName !== 'create_appointment') return false;
  const said = params.technician_id ? '' : String(params.technician_name || '').trim();
  const me = ME.test(said);
  Object.assign(params, { _booking_technician_picked: false, _booking_leave_unassigned: NOBODY.test(said) });
  if (me || params._booking_leave_unassigned) delete params.technician_name;
  if (me) params.technician_id = String(actorId);
  return Boolean(params.technician_id || params.technician_name);
}

/** Show again: a server pick is picked again (that technician may be busy now), and "leave it unassigned" is kept. */
function sayTechnicianAgain(stored, input) {
  if (stored._booking_technician_picked) ['technician_id', 'technician_name'].forEach((key) => { delete input[key]; });
  if (stored._booking_leave_unassigned) input.technician_name = 'unassigned';
}

// A named property has its own pin; without one there is no drive number, never the main home's.
async function placeOf(customerId, stamp) {
  if (stamp) return { lat: stamp.lat, lng: stamp.lng, zip: stamp.service_address_zip };
  const customer = await db('customers').where({ id: customerId }).first('latitude', 'longitude', 'zip');
  return { lat: customer?.latitude, lng: customer?.longitude, zip: customer?.zip };
}

/**
 * The proposal's preview with the technician pinned and the card's own words: `booking_card` holds what is shown as
 * Technician, Driving and Closer, and the long-drive warning.
 */
async function withTechnician({ params, preview, serviceId, stamp }) {
  const check = await checkBookingDrive(async () => {
    const windowStart = require('./tools').parseTimeWindowStart(params.time_window).start;
    return {
      technicianId: params.technician_id, pick: !params._booking_leave_unassigned,
      date: params.scheduled_date, windowStart, windowEnd: windowStart && deriveWindowEnd(windowStart, VISIT_MINUTES),
      durationMinutes: VISIT_MINUTES, serviceId, serviceType: params.service_type, customerId: params.customer_id,
      ...(await placeOf(params.customer_id, stamp)),
    };
  });
  const pinned = check.picked ? check.technician : preview.pinned_technician;
  if (check.picked) Object.assign(params, { technician_id: pinned.id, technician_name: pinned.name, _booking_technician_picked: true });
  return {
    ...preview, pinned_technician: pinned,
    booking_card: { technician: pinned?.name || 'Unassigned', driving: check.driving, closer: check.closer.join(' ') || undefined, warning: check.warning },
  };
}

/** The card's Technician, Driving and Closer lines, each only when there is one. */
function cardLines(preview) {
  const { technician, driving, closer } = preview?.booking_card || {};
  return Object.fromEntries(Object.entries({ technician, driving, closer }).filter(([, text]) => text));
}

/** The same for the plain card: a long drive is its warning, a short one a row. */
function bookingWords(preview) {
  const { technician, driving, closer } = cardLines(preview);
  const warning = preview.booking_card?.warning;
  return {
    rows: [{ label: 'Technician', value: technician }, { label: 'Driving', value: warning ? null : driving }].filter((row) => row.value),
    lines: closer ? [`Closer: ${closer}`] : [], warning,
  };
}

module.exports = { readSaidTechnician, sayTechnicianAgain, withTechnician, cardLines, bookingWords };
