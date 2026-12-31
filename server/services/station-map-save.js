// server/services/station-map-save.js
//
// One save for bait station map edits made outside a completion (add, move,
// retire), used by the office (Customer 360, PUT /customers/:customerId/termite-stations)
// and by a visit's Complete service sheet (PUT /:serviceId/stations). Statuses are
// rejected: they belong to the completion. This write IS the primary action, so it
// runs in its own transaction and fails loudly.
const TermiteStations = require('./termite-stations');
const { stationRosterMatches } = require('./visit-station-facts');

const CAP = TermiteStations.MAX_ACTIVE_STATIONS;

const refusal = (status, code, message) => Object.assign(new Error(message), { status, code, stationMapRefusal: true });

function validated({ stations, program: requested }) {
  if (!Array.isArray(stations) || !stations.length) {
    throw refusal(400, 'termite_stations_invalid', 'stations must be a non-empty array');
  }
  // Program routes the save to one registry slice: explicit, never inferred from pins.
  const program = requested == null ? 'termite' : requested;
  if (!TermiteStations.STATION_PROGRAMS.includes(program)) {
    throw refusal(400, 'termite_stations_invalid', `program must be one of: ${TermiteStations.STATION_PROGRAMS.join(', ')}`);
  }
  const invalid = TermiteStations.validateStationEntriesBody(stations, { allowStatus: false, program });
  if (invalid) throw refusal(400, 'termite_stations_invalid', invalid);
  return { entries: stations, program };
}

const rosterChanged = () => refusal(409, 'station_roster_changed', 'The stations on this property changed, so they are loaded again. Check the map.');

// The map the tech edited must still be the property's: the same active stations, and
// the same next number (a new pin showed the number it would get). Read under the
// roster lock, which every add, move and retire takes, so nothing lands in between.
async function assertRosterSeen(trx, { customerId, program, seen }) {
  await TermiteStations.lockStationRoster(trx, customerId, program);
  const rows = await trx('termite_stations').where({ customer_id: customerId, program }).select('id', 'station_number', 'is_active');
  const nextNumber = Math.max(0, ...rows.map((row) => Number(row.station_number) || 0)) + 1;
  const activeIds = rows.filter((row) => row.is_active !== false).map((row) => row.id);
  if (Number(seen?.nextNumber) !== nextNumber || !stationRosterMatches(activeIds, seen?.ids)) throw rosterChanged();
}

/**
 * @param {boolean} strict  refuse (and write nothing) unless the property's stations are still the
 *   ones the map showed (body.seen: { ids, nextNumber }) and every entry applies. The
 *   visit sheet asks for this: it goes on to assert the roster it saved.
 * @returns the counts of what was written; throws a refusal ({ status, code }) otherwise.
 */
// `mayWrite` is asked again inside the save (a visit given away meanwhile). `onSaved` gets the station id of each entry, by its position in the body, once all of it is saved.
async function saveStationMap(db, { customerId, body, strict = false, onSaved = () => {}, mayWrite = () => true }) {
  const { entries, program } = validated(body || {});
  // The same pre-write cap check as the completion: a silently skipped pin would leave
  // the map claiming a station the registry never got.
  if (await TermiteStations.stationCapWouldOverflow(db, customerId, entries, program)) {
    throw refusal(400, 'termite_stations_cap', `this property is at the ${CAP}-station cap — retire stations before adding more`);
  }
  const { ids, counts: saved } = await db.transaction(async (trx) => {
    if (!await mayWrite(trx)) throw refusal(404, 'customer_not_found', 'Customer not found');
    if (strict) await assertRosterSeen(trx, { customerId, program, seen: body.seen });
    const { stationIdByIndex, ...counts } = await TermiteStations.upsertStationsForCustomer(trx, { customerId, entries, program });
    // Another save landed between the check above and the lock.
    if (counts.skipped.includes('new:station-cap')) {
      throw refusal(409, 'termite_stations_cap', `this property is at the ${CAP}-station cap — another save landed first; reload the map and retry`);
    }
    // A new pin on a spot another station was moved to is dropped as a repeat, not added.
    if (strict && (counts.skipped.length || counts.deduped)) throw rosterChanged();
    return { ids: stationIdByIndex, counts };
  });
  await onSaved(ids);
  return saved;
}

// The answer for a refusal; false for any other error.
function sendStationMapRefusal(res, err) {
  if (!err?.stationMapRefusal) return false;
  res.status(err.status).json({ error: err.message, code: err.code });
  return true;
}

module.exports = { saveStationMap, sendStationMapRefusal };
