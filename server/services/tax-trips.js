// Trips typed in by hand on Taxes > Mileage: add, change and delete. A trip from the tracker is only marked
// business or personal, because the next sync would bring a deleted one back.
const { getIrsRate } = require('./bouncie-mileage');
const { recordAuditEvent } = require('./audit-log');
const { validCalendarDate } = require('../utils/datetime-et');

const MOST_MILES = 9999; // in one trip: more is a slip of the finger
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const refuse = (message, status) => Object.assign(new Error(message), { status });

// The saved row for what was typed.
function tripRow({ vehicleName, tripDate, startAddress, endAddress, distanceMiles, durationMinutes, purpose, notes }) {
  // A real calendar date and a positive, finite distance. A negative trip
  // booked a negative deduction and lowered the YTD totals, summaries and
  // mileage exports; a zero, blank or non-numeric one is no trip at all.
  const tripDay = validCalendarDate(tripDate);
  const miles = ['string', 'number'].includes(typeof distanceMiles) && String(distanceMiles).trim() !== ''
    ? Number(distanceMiles) : NaN;
  if (!tripDay || !(miles > 0 && miles <= MOST_MILES)) {
    throw refuse(`Enter a real date, and miles above 0 and up to ${MOST_MILES.toLocaleString('en-US')}.`, 400);
  }

  // A hand-entered trip IS an operator classification — mark it as such so
  // is_business/purpose/method agree (the schema defaults are is_business=
  // true + classification_method='auto', which left manual entries looking
  // auto-classified and mis-attributed). ONLY an explicit business purpose
  // deducts: commuting (home ↔ regular workplace) and personal trips are
  // nondeductible, so anything other than 'business' is $0.
  const resolvedPurpose = purpose || 'business';
  const isBusiness = resolvedPurpose === 'business';
  // Date-effective (the IRS changes the rate mid-year).
  const irsRate = isBusiness ? getIrsRate(tripDay) : 0;
  // REFUSE a business trip with no verified rate (a date past the horizon →
  // rate 0), same as classifyTrips: persisting $0 would look reviewed and
  // never self-heal when the rate is added (reports sum persisted values).
  if (isBusiness && !(irsRate > 0)) {
    throw refuse('No verified IRS mileage rate for this trip’s date yet — add the published rate before recording a business trip for it.', 422);
  }
  return {
    vehicle_name: vehicleName || 'Manual Entry',
    trip_date: tripDay,
    start_address: startAddress || null,
    end_address: endAddress || null,
    distance_miles: miles,
    duration_minutes: durationMinutes || null,
    purpose: resolvedPurpose,
    is_business: isBusiness,
    classification_method: 'manual',
    irs_rate: irsRate,
    deduction_amount: isBusiness ? parseFloat((miles * irsRate).toFixed(2)) : 0,
    source: 'manual',
    notes,
  };
}

// Holds one hand-entered trip, makes the change and keeps what it said before in the audit log.
async function changeTrip(conn, id, action, actorId, write) {
  if (!UUID.test(id)) throw refuse('Trip not found', 404);
  return conn.transaction(async (trx) => {
    const trip = await trx('mileage_log').where({ id }).forUpdate().first();
    if (!trip) throw refuse('Trip not found', 404);
    if (trip.source !== 'manual') throw refuse('This trip came from the tracker. Mark it personal instead.', 409);
    await write(trx('mileage_log').where({ id }), trip);
    await recordAuditEvent({
      actor_type: 'technician', actor_id: actorId || null, action: `finance.trip.${action}`,
      resource_type: 'mileage_log', resource_id: id, critical: true, trx,
      metadata: { before: { trip_date: trip.trip_date, distance_miles: trip.distance_miles, purpose: trip.purpose, deduction_amount: trip.deduction_amount } },
    });
  });
}

// What the form does not show (vehicle, minutes, notes) stays as it was.
const updateTrip = (conn, id, body, actorId) => changeTrip(conn, id, 'update', actorId, (row, trip) => row.update({
  ...tripRow({ vehicleName: trip.vehicle_name, durationMinutes: trip.duration_minutes, notes: trip.notes, ...body }),
  updated_at: new Date(),
}));
const deleteTrip = (conn, id, actorId) => changeTrip(conn, id, 'delete', actorId, (row) => row.del());

module.exports = { tripRow, updateTrip, deleteTrip };
