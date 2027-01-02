'use strict';
// When we will be there, for a caller whose technician has not arrived yet (owner 2027-01-01: "The AI should know how far we're out by
// the GPS"). GATE_VOICE_ARRIVAL_TIME. The same facts the texting AI gives, worked out nowhere else:
//   before the drive: "We should be there around 2:15 PM." (sms-arrival-time.js, the Board's own sums)
//   on the drive:     the live minutes of the tracking link (context-aggregator.js resolveLiveEtaFact, a real route from Google only)
// No sentence when either is unknown: the caller gets the window, as with the gate off.
const logger = require('../logger');
const { gateEnvValue } = require('../../config/feature-gates');

const EN_ROUTE = 'The technician is EN ROUTE right now — on the way to the property.';
const NOT_STARTED = 'The technician has not started toward the property yet, so there is no live arrival time. ';

async function minutesAway(db, customerId, row) {
  const aggregator = require('../context-aggregator');
  const customer = await db('customers').where({ id: customerId }).first('id', 'latitude', 'longitude', 'address_line1', 'city', 'zip');
  const visit = (await aggregator.loadUpcomingServices(customer, true)).find(({ id }) => id === row.id);
  const eta = visit && await aggregator.resolveLiveEtaFact(visit, customer);
  return eta ? `Your technician is on the way and should be there in about ${eta.minutes} ${eta.minutes === 1 ? 'minute' : 'minutes'}.` : null;
}

async function arrivalTime(db, row) {
  const status = await require('../sms-route-status').routeStatusFactFor(db, row.id);
  return status?.arrival?.sentence || null;
}

// Its own switch and the three it needs: any one off gives no sentence, before the drive or on it.
const arrivalLive = () => gateEnvValue('GATE_VOICE_ARRIVAL_TIME') && gateEnvValue('GATE_SMS_ARRIVAL_TIME')
  && gateEnvValue('GATE_SMS_REAL_ANSWERS') && gateEnvValue('GATE_STOPS_AWAY');

// The one sentence the caller may hear, or null.
async function arrivalSentenceFor(db, customerId, row, { enRoute, dayOnly }) {
  // On the day itself every customer may hear an hour; `dayOnly` is then a read that failed, which gives none (day-only-ai-context.js).
  // The minutes of the drive are no hour.
  if (!arrivalLive() || (dayOnly && !enRoute)) return null;
  try {
    return await (enRoute ? minutesAway(db, customerId, row) : arrivalTime(db, row));
  } catch (err) {
    logger.warn(`[relay-arrival] arrival not worked out for scheduled_service ${row.id}: ${err.message}`);
    return null;
  }
}

/** What the phone agent is told about a technician who is not there yet. `spoken`: this caller may hear the sentence. */
async function comingText(db, customerId, row, { dayOnly, spoken }) {
  const enRoute = String(row.track_state) === 'en_route';
  const sentence = spoken ? await arrivalSentenceFor(db, customerId, row, { enRoute, dayOnly }) : null;
  if (sentence) return `ARRIVAL: "${sentence}" Say that sentence as written. Give no other arrival time and never work one out.`;
  if (enRoute) return EN_ROUTE;
  return NOT_STARTED + (dayOnly ? 'Do not state or guess an hour.' : 'Give the window only; never invent a more precise ETA.');
}

module.exports = { comingText };
