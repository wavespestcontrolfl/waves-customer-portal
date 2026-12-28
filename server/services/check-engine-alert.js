'use strict';
/**
 * Check engine light (owner 2026-12-26): the Bouncie tracker posts a `mil` event with the light's state, and the light
 * coming on rings ONE admin bell with the vehicle and any trouble codes.
 *
 * Every verified event settles the vehicle's bell to what bouncie_webhook_log says now, one event at a time per vehicle,
 * so late, overlapping or missed events end in the same place. An episode = the verified ON events since the last
 * verified OFF, by the time Bouncie says they happened. Its bell's key is its lowest log id: a repeat is silent, a code
 * not yet told rings again, and a bell that failed to save is raised by the next ON. With the light off, no bell stays open.
 *
 * Through 2026-12-26 every event ever received said OFF with codes "", so what Bouncie sends in `codes` while the light
 * is on is unknown: codes are picked out of whatever arrives, and a missing or odd value never costs the bell.
 */
const db = require('../models/db');
const logger = require('./logger');
const { extractImei } = require('./bouncie-payload');

const KEY_PREFIX = 'check-engine:';
const TROUBLE_CODE = /\b[PBCU][0-9A-F]{4}\b/gi;
const codesIn = (value) => (JSON.stringify(value ?? '').match(TROUBLE_CODE) || []).map((code) => code.toUpperCase());

// The ON events with no later OFF. An event's time is Bouncie's own, never later than its receipt; the receipt when it
// sent none we can read. Compared as UTC text to the second (then by log id), so an
// impossible date cannot fail the query.
const LIT_SQL = `
  WITH events AS (
    SELECT id, UPPER(TRIM(payload->'mil'->>'value')) AS state, payload->'mil'->'codes' AS codes,
      LEAST(
        CASE WHEN payload->'mil'->>'timestamp' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+){0,1}Z$'
          THEN LEFT(payload->'mil'->>'timestamp', 19) END COLLATE "C",
        TO_CHAR(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')
      ) AS happened
    FROM bouncie_webhook_log
    WHERE event_type = 'mil' AND webhook_verified AND vehicle_imei = ? AND (? <> '' OR payload->>'vin' = ?)
  )
  SELECT id, codes FROM events
  WHERE state = 'ON' AND NOT EXISTS (
    SELECT 1 FROM events later WHERE later.state = 'OFF' AND (later.happened, later.id) > (events.happened, events.id)
  )
  ORDER BY id`;

// The truck on the Equipment page. No match, or a failed read, still names what the tracker sent.
async function vehicleFor(imei, vin) {
  try {
    const truck = await require('./bouncie-mileage').truckForOdometer({ imei, vin });
    if (truck?.name) return truck;
  } catch (err) {
    logger.warn(`[check-engine] vehicle lookup failed: ${err.code || err.name || 'error'}`);
  }
  return { id: imei || vin || 'unknown', name: vin ? `vehicle VIN …${vin.slice(-4)}` : 'a company vehicle' };
}

function raise({ trx, dedupeKey, vehicle, codes }) {
  const { truncateAtWord } = require('./ops-digest');
  const why = codes.length
    ? `The tracker sent ${codes.length === 1 ? 'code' : 'codes'} ${codes.join(', ')}`
    : 'The tracker sent no trouble code we could read';
  return require('./admin-alert-compose').raiseAdminAlert('truck_kit', {
    area: 'Inventory',
    action: require('./admin-alert-names').fitAction('Inventory', vehicle.name, [
      (name) => `check engine light is on in ${name}`,
      (name) => `check engine light on: ${name}`,
    ]),
    why: truncateAtWord(why, 110),
    severity: 'needs-you',
    link: '/admin/equipment?tab=maintenance',
    subject: { type: 'equipment', id: vehicle.id },
    doneWhen: 'check_engine_light_off',
    who: 'person',
  }, {
    trx,
    dedupeKey,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    ringOnRefresh: (_row, meta) => codes.some((code) => !(meta.codes || []).includes(code)),
    bellDefault: true,
    detail: `${vehicle.name}: the check engine light is on. ${why}.`,
    metadata: { codes },
  });
}

async function settleBell(payload) {
  const imei = extractImei(payload);
  const vin = String(payload.vin || '');
  const prefix = `${KEY_PREFIX}${imei || vin}:`;
  const vehicle = await vehicleFor(imei, vin);
  const episodes = require('./admin-alert-episodes');
  await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [prefix]);
    const { rows: lit } = await trx.raw(LIT_SQL, [imei, imei, vin]);
    const current = lit.length ? `${prefix}${lit[0].id}` : null;
    const ended = (await episodes.openAdminAlertKeys(trx, prefix)).filter((key) => key !== current);
    await episodes.closeAdminAlertKeys(trx, ended, 'check_engine_light_off', { resolution: 'The check engine light went off' });
    if (current) await raise({ trx, dedupeKey: current, vehicle, codes: [...new Set(lit.flatMap((row) => codesIn(row.codes)))].sort() });
  });
}

/** For every VERIFIED Bouncie event, once it is logged; anything but `mil` returns at once. Never throws. */
async function noteCheckEngineLight({ eventType, payload }) {
  if (eventType !== 'mil') return;
  try {
    await settleBell(payload);
  } catch (err) {
    logger.error(`[check-engine] alert failed: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { noteCheckEngineLight };
