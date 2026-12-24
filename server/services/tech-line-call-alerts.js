/**
 * Tells a technician about a call to their own Waves number that nobody answered (owner 2026-12-24): one push per call,
 * the Voicemail sound when the caller left one, else the Call sound. It opens Messages, where the call is already
 * listed (tech-line-calls.js decides which calls those are and when one is dealt with), so no card is written.
 * Runs on the 2-minute missed-call sweep (scheduler.js): a call the technician or the office answers never alerts.
 */
const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue } = require('../config/feature-gates');
const { whereNotBlockedCall } = require('../middleware/spam-block');
const { ownMissedCalls, namedCalls, FROM_RECORDER } = require('./tech-line-calls');
const { UNKNOWN_CALLER_MIN_SECONDS, unknownCallerAllowed, quietVerdict } = require('./missed-call-bell');
const { GATE, technicianForLine, holderOffToday } = require('./tech-line');

// An alert later than this is no longer news: the call stays on the list in Messages.
const FRESH = '2 hours';
// A caller may still be leaving a message; the office alert waits the same 5 minutes (missed-call-bell.js).
const MESSAGE_GRACE = '5 minutes';
const ALERTED = "call_log.metadata->>'tech_line_alerted_at'";

// A stranger's hang-up the office's phone stays quiet for (missed-call-bell.js quietRobodialerPush) stays quiet here too:
// a caller routed straight to silent voicemail, or one the office pass already marked as a robocall. A real message rings.
const NOT_QUIETED = "COALESCE(call_log.metadata->>'spam_route', '') <> 'silent_voicemail' AND call_log.metadata->>'missed_call_spam_wave' IS NULL";

const freshCalls = (tech, line) => ownMissedCalls(tech.id, line)
  .modify(whereNotBlockedCall)
  .whereRaw(`call_log.created_at > now() - interval '${FRESH}'`)
  .whereRaw(`${ALERTED} IS NULL`)
  .whereRaw(`((call_log.recording_url IS NOT NULL AND ${FROM_RECORDER}) OR (call_log.updated_at < now() - interval '${MESSAGE_GRACE}'
    AND (call_log.customer_id IS NOT NULL OR (call_log.duration_seconds >= ? AND ${NOT_QUIETED}))))`, [UNKNOWN_CALLER_MIN_SECONDS]);

// The office's own rules, asked here as well: its pass runs beside this one and may not have marked the call yet. A quiet
// call is left unmarked, so a message that lands late still rings.
async function likelyRobocall(row) {
  if (row.has_message || row.customer_id) return false;
  return !unknownCallerAllowed(row, { unknownCallers: true }) || Boolean((await quietVerdict(row)).quietAs);
}

// Marked before the push, so two sweeps never alert twice; a push that fails leaves the call on the list.
const claim = (callId) => db('call_log').where({ id: callId }).whereRaw(`${ALERTED} IS NULL`)
  .update({ metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('tech_line_alerted_at', now()::text)") });

// Robocalls come out before namedCalls cuts its list to one page, so a wave of them never crowds out a real caller.
async function callsToTell(tech, line) {
  const rows = await freshCalls(tech, line).select('call_log.*', db.raw(`(call_log.recording_url IS NOT NULL AND ${FROM_RECORDER}) AS has_message`));
  const ids = [];
  for (const row of rows) if (!(await likelyRobocall(row))) ids.push(row.id);
  return ids.length ? namedCalls({ technicianId: tech.id, techRole: tech.role }, db('call_log').whereIn('call_log.id', ids)) : [];
}

async function alertTechnician(tech, line) {
  const calls = await callsToTell(tech, line);
  if (!calls.length) return 0;
  const off = await holderOffToday(tech, { onError: false });
  let sent = 0;
  for (const call of calls) {
    if (!(await claim(call.id)) || off) continue;
    await require('./push-notifications').sendToAdminUser(tech.id, {
      title: call.voicemail ? `Voicemail from ${call.caller}` : `Missed call from ${call.caller}`,
      body: 'On your Waves number.',
      url: '/admin/communications',
      tag: `tech-line-call-${call.id}`,
      techAlert: call.voicemail ? 'tech_line_voicemail' : 'tech_line_call',
      priority: 'high',
    });
    sent += 1;
  }
  return sent;
}

async function sweepTechLineCalls() {
  // Switched off, a technician's number is an office line and Messages lists no calls for it (tech-line.js).
  if (!gateEnvValue(GATE)) return 0;
  // An admin who holds a number already gets the office's own missed-call and voicemail alerts.
  const lines = await db('technicians').whereNotNull('twilio_number').whereNot({ role: 'admin' }).pluck('twilio_number');
  let sent = 0;
  for (const line of lines) {
    try {
      const tech = await technicianForLine(line);
      if (tech) sent += await alertTechnician(tech, line);
    } catch (err) {
      logger.warn(`[tech-line-call-alerts] one number skipped (${err.code || err.name || 'error'})`);
    }
  }
  return sent;
}

module.exports = { sweepTechLineCalls };
