// server/services/station-map-save.js
//
// One save for bait station map edits made outside a completion (add, move,
// retire), used by the office (Customer 360, PUT /customers/:customerId/termite-stations)
// and by a visit's Complete service sheet (PUT /:serviceId/stations). Statuses are
// rejected: they belong to the completion. This write IS the primary action, so it
// runs in its own transaction and fails loudly.
const TermiteStations = require('./termite-stations');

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

/**
 * @param {boolean} strict  refuse (and roll back) when any entry could not be applied,
 *   e.g. a station someone else retired since the map loaded. The visit sheet asks for
 *   this: it goes on to assert the roster it saved.
 * @returns the counts of what was written; throws a refusal ({ status, code }) otherwise.
 */
async function saveStationMap(db, { customerId, body, strict = false }) {
  const { entries, program } = validated(body || {});
  // The same pre-write cap check as the completion: a silently skipped pin would leave
  // the map claiming a station the registry never got.
  if (await TermiteStations.stationCapWouldOverflow(db, customerId, entries, program)) {
    throw refusal(400, 'termite_stations_cap', `this property is at the ${CAP}-station cap — retire stations before adding more`);
  }
  return db.transaction(async (trx) => {
    const { stationIdByIndex: _ids, ...counts } = await TermiteStations.upsertStationsForCustomer(trx, { customerId, entries, program });
    // Another save landed between the check above and the lock.
    if (counts.skipped.includes('new:station-cap')) {
      throw refusal(409, 'termite_stations_cap', `this property is at the ${CAP}-station cap — another save landed first; reload the map and retry`);
    }
    if (strict && counts.skipped.length) {
      throw refusal(409, 'station_roster_changed', 'The stations on this property changed, so nothing was saved. Check the map and try again.');
    }
    return counts;
  });
}

// The answer for a refusal; false for any other error.
function sendStationMapRefusal(res, err) {
  if (!err?.stationMapRefusal) return false;
  res.status(err.status).json({ error: err.message, code: err.code });
  return true;
}

module.exports = { saveStationMap, sendStationMapRefusal };
