'use strict';

/**
 * "SOS" said into the glasses (owner "Yes, add 3 through 8." 2026-12-28, GATE_GLASSES_SOS). Code hears it before any model
 * does, so it costs nothing and works when the month's money is gone. It raises the same alert as the SOS button on the
 * phone (tech-sos-alert.js). It calls and texts nobody, so every sentence sends him to 911 himself.
 */
const db = require('../models/db');
const logger = require('./logger');
const { raiseTechSos, standDownGlassesSos } = require('./tech-sos-alert');

const WRITTEN_WITHIN_MS = 4000; // the phone waits longer than this, so he always hears one of the sentences below

const SAY = {
  sentWithVisit: 'If this is an emergency, call 911 yourself now. An SOS is in the office bell, with this visit. Nobody may have seen it yet.',
  sentWithVisitAndPlace: 'If this is an emergency, call 911 yourself now. An SOS is in the office bell, with this visit and the last known location of your phone. Nobody may have seen it yet.',
  sentWithPlace: 'If this is an emergency, call 911 yourself now. An SOS is in the office bell, with the last known location of your phone. Nobody may have seen it yet.',
  sent: 'If this is an emergency, call 911 yourself now. An SOS is in the office bell. It does not say where you are. Nobody may have seen it yet.',
  notSent: 'The office was not alerted. If this is an emergency, call 911 yourself now.',
  notSure: 'I cannot tell if the office was alerted. If this is an emergency, call 911 yourself now.',
  stoodDown: 'I closed your SOS in the office bell. Someone may have seen it, so tell the office you are safe.',
  noneOpen: 'No SOS from your glasses is open.',
  repeat: 'I have that one already. Look at your phone.',
  notStoodDown: 'I could not close the SOS. Call the office.',
};

// The whole of what he said, except after "SOS", where the rest is what happened. "Emergency visit for Smith" is a
// booking and "911 Palm Street" an address, so those words count only alone.
const CALLS_FOR_HELP = [
  /^(?:(?:send|raise|trigger|call) )?(?:an? |the )?sos\b/,
  /^(?:emergency ?)+(?:(?:alert|help|help me|now|please) ?)*$/,
  /^(?:this is|its|it s|i have|i ve got|send|raise) an emergency(?: alert)?(?: now| please)?$/,
  /^(?:please )?(?:call )?(?:911|9 1 1|nine one one)(?: now| please)?$/,
  /^(?:please )?call an ambulance(?: now| please)?$/,
  /^(?:mayday ?)+$/,
];
const STANDS_DOWN = [
  /^(?:cancel|stop|close|clear|stand down) (?:the |my |that )?(?:sos|emergency|emergency alert|sos alert)(?: please)?$/,
  /^(?:(?:sos|it was|that was|its|it s) )?(?:a )?false alarm$/,
  /^sos (?:cancel|stand down|never mind|nevermind|(?:was )?(?:a |by )?mistake)$/,
  /^stand down$/,
];

/** 'help', 'stand_down' or null: every other sentence is an ordinary command. */
function readSos(words) {
  const said = words.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(?:hey |ok |okay )?waves /, '').replace(/\bs o s\b/g, 'sos');
  if (STANDS_DOWN.some((phrase) => phrase.test(said))) return 'stand_down';
  return CALLS_FOR_HELP.some((phrase) => phrase.test(said)) ? 'help' : null;
}

const PLACE_MAX_AGE_MS = 15 * 60 * 1000; // an older one can be another street
const PLACE_MAX_METERS = 1000;
const within = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;

/** Where the iPhone was when he called for help (owner "Yes, location's fine." 2026-12-28), or null: a bad one never holds
 * the alert back. Both times are the iPhone's own clock. */
function readPlace(place, saidAt) {
  const { lat, lng, accuracy, at } = place || {};
  const isPlace = within(lat, -90, 90) && within(lng, -180, 180) && within(accuracy, 0, PLACE_MAX_METERS);
  return isPlace && within(at, saidAt - PLACE_MAX_AGE_MS, saidAt + 60 * 1000) ? { lat, lng, accuracy, at: new Date(at).toISOString() } : null;
}

const sentLine = (visitId, place) => SAY[`sent${visitId ? 'WithVisit' : ''}${place ? `${visitId ? 'And' : 'With'}Place` : ''}`];

async function callForHelp({ tech }, { id, words, visitId, place }) {
  const alert = await raiseTechSos({ technicianId: tech.id, techName: tech.name || 'Technician', category: 'general', incidentId: id,
    // One sentence, so the bell shows what happened and not only "SOS".
    note: `Said into the glasses: ${words.replace(/[.!?]+\s+/g, ', ').replace(/\s+/g, ' ').slice(0, 400)}`,
    serviceId: visitId || null, occurredAt: new Date().toISOString(), fromGlasses: true, place });
  // A row that was held back answers `ok` without an id: then nothing is in the bell.
  if (!alert?.ok || !alert.id) return { outcome: 'sos_not_sent', say: SAY.notSent };
  return { outcome: 'sos', say: sentLine(visitId, place) };
}

// The newest command: a double press after it confirms no older card. Never his words.
const log = (holder, id, outcome) => db('glasses_commands').insert({ pass_id: holder.passId, request_id: id, outcome }).onConflict(['pass_id', 'request_id']).ignore();

/** One id closes once: the same words sent again must not close an SOS he raised since. A call for help needs no such
 * check, for the bell holds one row for an id, and it never waits for the log. */
async function standDown(holder, { id }) {
  const { tech } = holder;
  const [first] = await log(holder, id, 'sos_stand_down').returning('seq');
  if (!first) return { outcome: 'repeat', say: SAY.repeat };
  const closed = await standDownGlassesSos({ technicianId: tech.id, techName: tech.name || 'Technician', role: tech.role });
  return { outcome: 'sos_stood_down', say: closed ? SAY.stoodDown : SAY.noneOpen };
}

const WAYS = {
  help: { act: callForHelp, failed: { outcome: 'sos_not_sent', say: SAY.notSent }, late: { outcome: 'sos_not_sure', say: SAY.notSure } },
  stand_down: { act: standDown, failed: { outcome: 'sos_still_open', say: SAY.notStoodDown }, late: { outcome: 'sos_still_open', say: SAY.notStoodDown } },
};

/** One call for help or stand-down, in the shape of glasses-commands.js `run`. A call for help is logged after its alert. */
async function answerSos(holder, call, said) {
  const { act, failed, late } = WAYS[call];
  let timer;
  const tooLate = new Promise((resolve) => { timer = setTimeout(() => resolve(late), WRITTEN_WITHIN_MS); });
  const work = act(holder, said).catch((err) => {
    logger.error(`[glasses-sos] ${call} failed (${err.code || err.name || 'error'})`);
    return failed;
  });
  const { outcome, say } = await Promise.race([work, tooLate]);
  clearTimeout(timer);
  void log(holder, said.id, outcome).then(() => {}, (err) => logger.warn(`[glasses-sos] not logged (${err.code || err.name || 'error'})`));
  // `onPhone`: when the iPhone stopped waiting, its notification says the sentence itself and makes a sound.
  return { answer: { say, ends: null }, onPhone: { body: say, silent: false } };
}

module.exports = { SAY, readSos, readPlace, answerSos };
