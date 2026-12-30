'use strict';

/**
 * Call move agent: two AI readers from two companies answer the same question
 * about one finished call (call-move-reader.js), and code decides.
 *
 *   1. The first reader answers and checkCallMove checks the answer.
 *   2. Only when that is a move, the second reader is asked. It gets the same
 *      call and calendar and is never told what the first one said.
 *   3. The visit may move only when both name the same visit, day and time.
 *      Anything else is for a person.
 *
 * This file writes one row in call_move_reads and nothing else. The move
 * itself belongs to call-reschedule-apply.js.
 */

const MODELS = require('../config/models');
const { dispatch } = require('./llm/call');
const { callStartedAt } = require('../utils/call-timeline');
const { CALL_MOVE_SCHEMA, CALL_MOVE_SYSTEM, buildCallMoveText, checkCallMove } = require('./call-move-reader');
const { loadCallMoveContext } = require('./call-move-context');

const VERSION = 'call_move.v1';
const FIRST = { route: MODELS.ROUTES.callMoveReader, laneId: 'call_move_reader' };
const SECOND = { route: MODELS.ROUTES.callMoveSecondReader, laneId: 'call_move_second_reader' };
const TIMEOUT_MS = 90 * 1000;
const MAX_TOKENS = 4096;
const MIN_TRANSCRIPT_CHARS = 80;
const OPEN_STATUSES = new Set(['pending', 'confirmed']);

async function ask({ route, laneId }, text, send) {
  const result = await send(route, {
    system: CALL_MOVE_SYSTEM, text, jsonMode: true, jsonSchema: CALL_MOVE_SCHEMA,
    maxTokens: MAX_TOKENS, timeoutMs: TIMEOUT_MS, laneId, promptVersion: VERSION,
  });
  return {
    ok: Boolean(result.ok && result.json), answer: result.ok ? result.json : null, reason: result.ok ? null : String(result.reason || 'error').slice(0, 80),
    provider: route.provider, model: result.servedModel || result.model || route.model, usage: result.usage || null,
  };
}

const sameMove = (a, b) => ['visitId', 'newDate', 'time', 'newStart'].every((key) => a[key] === b[key]);

/** Both reads and the decision: { action: 'move' | 'person' | 'none' | 'failed', reason?, ... }. */
async function readCallMove({ context, transcript, callAt, direction, now = new Date(), send = dispatch }) {
  const text = buildCallMoveText({ ...context, transcript, callAt, direction });
  const check = (read) => checkCallMove({ answer: read.answer, visits: context.visits, transcript, now });
  const first = await ask(FIRST, text, send);
  if (!first.ok) return { decision: { action: 'failed', reason: first.reason }, first, second: null };
  const proposed = check(first);
  if (proposed.action !== 'move') return { decision: proposed, first, second: null };
  const second = await ask(SECOND, text, send);
  if (!second.ok) return { decision: { action: 'person', reason: 'second_reader_failed' }, first, second };
  const checked = check(second);
  if (checked.action !== 'move') return { decision: { action: 'person', reason: 'second_reader_disagrees' }, first, second };
  if (!sameMove(proposed, checked)) return { decision: { action: 'person', reason: 'readers_picked_different_moves' }, first, second };
  return { decision: proposed, first, second };
}

// The route picks the start for "the morning", "the afternoon" or no time, by
// the rules a phone booking uses. A visit that has a technician keeps them.
async function pickStart(conn, decision, context, now) {
  const visit = context.visits.find((row) => row.id === decision.visitId);
  const row = await conn('scheduled_services').where({ id: visit.id }).first();
  const service = row.service_id ? await conn('services').where({ id: row.service_id }).first() : null;
  const home = context.properties.find((property) => String(property.id) === String(row.property_id)) || context.customer;
  const { slot, reason } = await require('./call-flex-time-booking').selectAutoDispatchSlotForFlexCall({
    conn, now, lat: home.latitude, lng: home.longitude, zip: home.zip, customerId: context.customer.id,
    durationMinutes: row.estimated_duration_minutes || service?.default_duration_minutes || 60,
    serviceType: row.service_type, catalogRow: service, dateFrom: decision.newDate, dateTo: decision.newDate,
    preferredTimeOfDay: decision.time, respectCommitOccupancy: true,
    ...(row.technician_id ? { lineTechnicianFn: async () => ({ mapped: true, technicianId: row.technician_id }) } : {}),
  });
  if (!slot) return { action: 'person', reason: `no_open_time_${reason}`.slice(0, 80) };
  return { ...decision, newStart: slot.windowStart, pickedByRoute: true };
}

const parse = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };

// The words, the time and the calendar of a call worth reading, or null: a
// real talk with a known customer who has an open visit.
async function loadForReading(conn, call, replay) {
  const transcript = String(call.transcription || '');
  const meta = parse(call.ai_extraction_enriched)?.meta || {};
  if (!call.customer_id || transcript.length < MIN_TRANSCRIPT_CHARS || meta.is_spam || meta.is_voicemail) return null;
  const callAt = new Date(callStartedAt(call) || call.created_at);
  const context = await loadCallMoveContext(conn, { call, callAt, asOf: replay ? callAt : null });
  if (!context?.visits.some((visit) => OPEN_STATUSES.has(visit.status))) return null;
  return { transcript, callAt, context, direction: String(call.direction).startsWith('outbound') ? 'outbound' : 'inbound' };
}

// A spoken gate code, phone or card number is masked before the quotes are kept.
const QUOTES = ['staff_quote', 'caller_quote', 'day_quote', 'reason'];
function saved(read) {
  const { redactSensitiveText } = require('./notification-triggers').__private;
  const masked = read.answer && Object.fromEntries(QUOTES.map((key) => [key, read.answer[key] && redactSensitiveText(read.answer[key])]));
  return JSON.stringify({ ...read, answer: read.answer && { ...read.answer, ...masked } });
}

/**
 * Read one call and save what the readers said. `mode` is 'shadow', 'live' or
 * 'replay'; a replay sees the calendar and the clock as they were at the call.
 * Returns the decision, or null when the call is not worth reading.
 */
async function runCallMoveAgent({ conn, call, mode, now = new Date(), send = dispatch }) {
  const replay = mode === 'replay';
  const input = await loadForReading(conn, call, replay);
  if (!input) return null;
  const read = await readCallMove({ ...input, now: replay ? input.callAt : now, send });
  // Today's route says nothing about an old day, so a replay leaves a loose time open.
  const loose = read.decision.action === 'move' && !read.decision.newStart;
  const decision = loose && !replay ? await pickStart(conn, read.decision, input.context, now) : read.decision;
  await conn('call_move_reads').insert({
    call_log_id: call.id, mode, version: VERSION, action: decision.action, reason: decision.reason || null,
    decision: JSON.stringify(decision), first_read: saved(read.first), second_read: read.second && saved(read.second),
  }).onConflict(['call_log_id', 'mode', 'version']).merge();
  return decision;
}

module.exports = { VERSION, readCallMove, runCallMoveAgent };
