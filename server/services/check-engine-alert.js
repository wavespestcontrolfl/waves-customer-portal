'use strict';
/**
 * Check engine light (owner 2026-12-26): the Bouncie tracker posts a `mil` event with the light's state, and the light
 * coming on rings ONE admin bell with the vehicle and any trouble codes.
 *
 * One episode = the verified ON events since the vehicle's last verified OFF, read from bouncie_webhook_log. The bell's
 * key is the episode's first ON, so a repeat is silent, a code not yet seen in the episode rings again, and an ON whose
 * bell failed to save is raised by the next one. A verified OFF closes the vehicle's open bell.
 *
 * Through 2026-12-26 every event ever received said OFF with codes "", so what Bouncie sends in `codes` while the light
 * is on is unknown: codes are picked out of whatever arrives, and a missing or odd value never costs the bell.
 */
const db = require('../models/db');
const logger = require('./logger');
const { extractImei } = require('./bouncie-payload');

const KEY_PREFIX = 'check-engine:';
const TROUBLE_CODE = /\b[PBCU][0-9A-F]{4}\b/gi;

const lightState = (payload) => String(payload?.mil?.value ?? '').trim().toUpperCase();
const codesIn = (value) => (JSON.stringify(value ?? '').match(TROUBLE_CODE) || []).map((code) => code.toUpperCase());

// The episode this ON belongs to: its first event, and every code sent so far.
async function episodeAt(imei, logId) {
  const events = () => db('bouncie_webhook_log')
    .where({ event_type: 'mil', vehicle_imei: imei, webhook_verified: true })
    .where('id', '<=', logId);
  const stateIs = "UPPER(TRIM(payload->'mil'->>'value')) = ?";
  const lastOff = await events().whereRaw(stateIs, ['OFF']).orderBy('id', 'desc').first('id');
  const lit = await events().where('id', '>', lastOff?.id || 0).whereRaw(stateIs, ['ON'])
    .orderBy('id').select('id', db.raw("payload->'mil'->'codes' as codes"));
  return { firstId: lit[0]?.id ?? logId, codes: [...new Set(lit.flatMap((row) => codesIn(row.codes)))].sort() };
}

// The truck on the Equipment page. No match, or a failed read, still names what the tracker sent.
async function vehicleFor(imei, vin) {
  try {
    const truck = await require('./bouncie-mileage').truckForOdometer({ imei, vin });
    if (truck?.name) return truck;
  } catch (err) {
    logger.warn(`[check-engine] vehicle lookup failed: ${err.code || err.name || 'error'}`);
  }
  return { id: imei || 'unknown', name: vin ? `vehicle VIN …${String(vin).slice(-4)}` : 'a company vehicle' };
}

async function ring({ imei, vin, logId }) {
  const { firstId, codes } = await episodeAt(imei, logId);
  const vehicle = await vehicleFor(imei, vin);
  const { truncateAtWord } = require('./ops-digest');
  const why = codes.length
    ? `The tracker sent ${codes.length === 1 ? 'code' : 'codes'} ${codes.join(', ')}`
    : 'The tracker sent no trouble code we could read';
  await require('./admin-alert-compose').raiseAdminAlert('truck_kit', {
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
    dedupeKey: `${KEY_PREFIX}${imei}:${firstId}`,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    ringOnRefresh: (_row, meta) => codes.some((code) => !(meta.codes || []).includes(code)),
    bellDefault: true,
    detail: `${vehicle.name}: the check engine light is on. ${why}.`,
    metadata: { codes },
  });
}

// Only episodes that began before this OFF: a newer ON may already have rung.
async function closeOpenBells({ imei, logId }) {
  const episodes = require('./admin-alert-episodes');
  const open = await episodes.openAdminAlertKeys(db, `${KEY_PREFIX}${imei}:`);
  const ended = open.filter((key) => Number(key.split(':').pop()) < logId);
  if (ended.length) await episodes.closeAdminAlertKeys(db, ended, 'check_engine_light_off', { resolution: 'The check engine light is off' });
}

/** For every VERIFIED Bouncie event; anything but a logged `mil` event returns at once. Never throws. */
async function noteCheckEngineLight({ eventType, payload, logId }) {
  try {
    if (eventType !== 'mil' || !logId) return;
    const event = { imei: extractImei(payload), vin: payload.vin, logId };
    const state = lightState(payload);
    if (state === 'ON') await ring(event);
    else if (state === 'OFF') await closeOpenBells(event);
  } catch (err) {
    logger.error(`[check-engine] event ${logId} failed: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { noteCheckEngineLight };
