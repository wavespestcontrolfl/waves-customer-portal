/**
 * MOVE PROOFREADER — the nightly call.
 *
 * Owner 2026-10-12 ("go with the better agent, and for moves it is unsure of
 * moving forward create admin notifications for these"): before the 04:10 run
 * moves a visit, one model reads the customer record (record.js) and answers
 * allow / hold / unknown (index.js is the judge of that answer).
 *
 *   allow    the move goes ahead, on the slot the model read and no other;
 *   hold     a quoted statement in the record sets when visits happen and
 *            the new slot breaks it: the visit stays, the audit row says so;
 *   unknown  the visit stays, the audit row says so, and nobody is asked.
 *
 * The check can only stop a move. It runs in pass 2 only, after every free
 * rule and the per-run cap, so a move that would not happen anyway is never
 * paid for. A run asks at most config.proofreaderMaxCalls times and starts
 * no call after config.proofreaderDeadlineSeconds; past either a move waits
 * for the next run (a night no check answered because the deadline came first
 * raises the check-down notice, check-down-notice.js). A check that broke (the
 * provider, a malformed answer, a read) moves nothing and the run ends
 * completed_with_errors.
 *
 * NO PERSON IS ASKED (owner 2026-10-29: "i dont want to have to approve every
 * move, this is insane"). Until then an "unknown" a person could settle from
 * the record (the model was unsure, or part of the record could not be read)
 * raised one admin notice per visit and placement ("Schedule — check a held
 * move"). Now such a visit stays where it is booked, like a hold, and the next
 * run asks again, unless the answer is a kept one (KEPT UNSURE ANSWERS below).
 * Every run closes the notices still open from before
 * (closeNotices). A notice a person marked done before then still holds its
 * visit on that placement (personHeld).
 *
 * KEPT HOLDS (owner 2026-11-08, dispatch audit Fix 2): a hold is kept for the
 * very same question (questionPrint, keptAnswer). Later runs ask no model about
 * it until the record's words, either slot, the prompt or the model change.
 *
 * KEPT UNSURE ANSWERS (owner 2026-11-22, "build": auto-dispatch audit, finding
 * 1): an unsure answer that the same question gives again is kept the same way
 * (KEPT_UNSURE). One visit was asked the same question on five nights in a row
 * because an old email in its record could not be read: an allow on such a
 * record is always "unknown" (index.js judge), so every night paid for a call
 * that could not move the visit. The unread parts of a record are part of the
 * question, so the model is asked again when one of them becomes readable.
 *
 * Behind GATE_AUTO_DISPATCH_PROOFREADER (config.proofreaderEnabled).
 */
const logger = require('../../logger');
// A database error's message can carry the query's bindings (a customer's
// email address, a phone number): logs get the error's code or name only
// (notification-service.js safeErrorSummary; Codex #6313 r22).
const safeError = (err) => require('../../notification-service').safeErrorSummary(err);
const { toDateStr } = require('../dates');
const { dateOnlyString } = require('../../../utils/date-only');

const KEY_PREFIX = 'auto-dispatch-proofreader:';
const RESOLVED_TITLE = 'Move check alert resolved';
const STUCK_HOLD_KEY_PREFIX = 'auto-dispatch-proofreader-stuck:';
const STUCK_HOLD_RESOLVED_TITLE = 'Repeated move hold resolved';
const REPEATED_HOLD_NIGHTS = 3;
const REPEATED_HOLD_LOOKBACK_DAYS = 14;

const REASON_CODE = {
  hold: 'PROOFREADER_HOLD', unknown: 'PROOFREADER_UNSURE', not_asked: 'PROOFREADER_NOT_ASKED', grouped: 'PROOFREADER_GROUPED_STOP',
  person: 'PROOFREADER_PERSON_HELD',
};

// The placement a notice is about, as the database prints it.
const PLACEMENT_SQL = "s.scheduled_date::text = notifications.metadata->>'scheduledDate'"
  + " AND s.window_start::text IS NOT DISTINCT FROM notifications.metadata->>'windowStart'"
  + " AND s.technician_id::text IS NOT DISTINCT FROM notifications.metadata->>'technicianId'"
  + " AND s.customer_id::text IS NOT DISTINCT FROM notifications.metadata->>'customerId'";
const OPEN_STATUSES = ['pending', 'confirmed'];
const textOrNull = (value) => (value == null || value === '' ? null : String(value));

// The notices raised before 2026-10-29 were keyed per visit and PLACEMENT:
// the date, the arrival time and the technician (personHeld reads the key).
const noticeKey = (id, date, placement) => `${KEY_PREFIX}${id}:${date}:${placement}`;
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || null;

// "Unknown" answers that say the check itself did not work (the provider, the
// answer's shape, a read): the run reports them, never a green run on a
// night the model could not be asked (Codex #6313 r7).
const CHECK_BROKE = new Set(['model_failed', 'bad_answer', 'check_failed']);
// Answers that are not the model's: it was never asked (the deadline, a
// record too long to send, an answer kept from an earlier run: keptAnswer) or
// the check broke. Every other answer is a usable one, the proof that the
// check works (check-down-notice.js reads `answered`).
const NOT_ANSWERED = new Set([...CHECK_BROKE, 'deadline', 'record_too_long', 'kept_hold', 'kept_unsure', 'empty_record', 'system_only_record']);
// The unsure answers a later run keeps for the same question (keptAnswer): the
// model said it was unsure, or it allowed a move on a record with an unread
// part (index.js judge). Both come from the question alone. Every other
// "unknown" is asked again: a broken check, a record that changed while the
// model read, a hold whose quote was not found.
const KEPT_UNSURE = new Set(['model_unsure', 'record_incomplete']);

// A broken check, and the first cause the run saw: a failed call's reason
// (`anthropic_400`, `anthropic_timeout`, …) or the check's own why, for the
// move-check-down notice (check-down-notice.js).
function noteBroke(state, cause) {
  state.broke += 1;
  if (!state.brokeCause) state.brokeCause = String(cause || 'error');
}
const causeOf = (answer) => (answer.why === 'model_failed' ? (answer.reason || 'error') : answer.why);

// The run's own tally. `deadlineAt`:
// no call starts after it (config.proofreaderDeadlineSeconds from the run's
// start). The 04:10 run holds the writer lock the 04:20 route reorder needs,
// and one call can take two minutes (r7).
function newRunState({ startedAt = Date.now(), deadlineSeconds = null } = {}) {
  return {
    calls: 0, allowed: 0, held: 0, unsure: 0, notAsked: 0, timedOut: 0, grouped: 0, personHeld: 0, broke: 0, answered: 0, brokeCause: null,
    stuckCandidates: [],
    deadlineAt: Number.isFinite(deadlineSeconds) ? startedAt + deadlineSeconds * 1000 : Infinity,
  };
}

function noteStuckCandidate(state, service, reasonCode, answer) {
  if (!state || !Array.isArray(state.stuckCandidates) || !service?.id) return;
  if (CHECK_BROKE.has(answer?.why)) return;
  const id = String(service.id);
  if (state.stuckCandidates.some((item) => String(item.service.id) === id)) return;
  const unread = Array.isArray(answer?.unread) ? answer.unread : [];
  state.stuckCandidates.push({ service, reasonCode, why: answer?.why || null, entryId: answer?.entry_id || null, unread });
}

const UNREAD_REASON_LABELS = {
  sender_not_verified: 'unverified email sender',
  time_masked: 'time masked near access code',
  recipients_not_captured: 'email recipients not captured',
  subject_not_settled: 'email subject not settled',
  revised_later: 'note edited later',
  no_transcription: 'untranscribed call',
  pending_transcription: 'call transcription pending',
};

function formatUnreadEvidence(unread = []) {
  const list = Array.isArray(unread) ? unread : [];
  if (!list.length) return '';
  const parts = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const reason = UNREAD_REASON_LABELS[item.reason] || item.reason || 'unreadable record';
    const chan = item.channel ? `${item.channel}` : '';
    const whenDate = dateOnlyString(item.at);
    const when = whenDate ? ` (${whenDate})` : '';
    const text = chan && !reason.includes(chan) ? `${reason} in ${chan}${when}` : `${reason}${when}`;
    if (!seen.has(text)) { seen.add(text); parts.push(text); }
    if (parts.length >= 3) break;
  }
  return parts.join('; ');
}

async function technicianNames(conn, ids) {
  const wanted = [...new Set(ids.filter(Boolean).map(String))];
  if (!wanted.length) return new Map();
  const rows = await conn('technicians').whereIn('id', wanted).select('id', 'name');
  return new Map(rows.map((row) => [String(row.id), firstName(row.name)]));
}

// GROUPED STOPS DO NOT MOVE while the check is on (owner 2026-10-12, "do
// whatever you recommend"). A stop of two or more services moves whole, each
// member on its own arrival time, and the model would have to judge every
// member's window and every change to the stop until the write; the owner
// ruled the same day to stop booking grouped stops. Such a visit is not asked
// about and stays where it is (PROOFREADER_GROUPED_STOP, no notice; a visit
// in conflict still gets the needs-a-person notice). The members are the unit
// mover's own read (visit-groups.js openMembers).
async function isGroupedStop(conn, service) {
  if (!service.visit_id) return false;
  return (await require('../../visit-groups').openMembers(conn, service.visit_id)).length > 1;
}

// The planned move as prompt.js moveFacts reads it.
async function plannedMove(conn, service, best, record) {
  const names = await technicianNames(conn, [service.technician_id, best.technician_id]);
  const tech = (id) => (id ? names.get(String(id)) || null : null);
  const services = record.serviceTypes || [];
  return {
    serviceType: services.length > 1 ? services.join(' + ') : (services[0] || service.service_type),
    from: {
      date: toDateStr(service.scheduled_date), windowStart: service.window_start, windowEnd: service.window_end, technician: tech(service.technician_id),
    },
    to: {
      date: best.date, windowStart: best.start_time, windowEnd: best.end_time, technician: tech(best.technician_id || service.technician_id),
    },
  };
}

// What the audit row keeps of an answer: ids and codes, never a quote. An unsure answer also keeps the model's one-sentence
// reason, for the nightly audit email (owner 2026-12-30). It can hold customer words, so it goes to staff only, never to a log.
// An allow the code turned down keeps none: its reason says why the move was fine.
const REASON_KEPT = 300;
function auditOf(answer) {
  return {
    verdict: answer.verdict, why: answer.why, entry_id: answer.entry_id || null, model: answer.model || null, prompt_version: answer.prompt_version || null,
    ...(answer.unread && answer.unread.length ? { unread: answer.unread } : {}),
    // The question of a hold or a kept unsure answer (questionPrint): the key a later run finds it by (keptAnswer).
    ...(answer.question ? { question: answer.question } : {}),
    ...(answer.verdict === 'unknown' && answer.model_verdict !== 'allow' && answer.reason ? { reason: String(answer.reason).slice(0, REASON_KEPT) } : {}),
  };
}

// Which parts of an incomplete record could not be read (owner 2026-11-01,
// "build fixes"): channel and reason codes only, so a person can fix the
// source. Never the entry's time, text or any customer word. Deduplicated,
// at most UNREAD_KEPT entries. Logging only: no verdict reads this.
const UNREAD_KEPT = 10;
const CODE = /^[a-z][a-z0-9_]{0,39}$/;
function unreadSummary(record) {
  const seen = new Set();
  const kept = [];
  for (const row of (record && record.unread) || []) {
    const channel = row && typeof row.channel === 'string' && CODE.test(row.channel) ? row.channel : 'unknown';
    const reason = row && typeof row.reason === 'string' && CODE.test(row.reason) ? row.reason : 'unknown';
    const key = `${channel}|${reason}`;
    if (!seen.has(key) && kept.length < UNREAD_KEPT) {
      seen.add(key);
      kept.push({ channel, reason });
    }
  }
  return kept;
}

// The answer with the unread summary of the record it was about, when the
// record had any unread part.
function withUnread(answer, record) {
  const unread = unreadSummary(record);
  return unread.length ? { ...answer, unread } : answer;
}

const DESCRIPTION = {
  hold: 'The move proofreader stopped this move: the customer record sets when visits happen',
  unknown: 'The move proofreader could not clear this move; the visit stays',
  not_asked: 'The move proofreader had no calls or no time left this run; the next run asks',
  grouped: 'A stop of two or more services is not moved while the move proofreader is on',
  person: 'A person marked the held-move notice done; the visit stays on this placement',
};

function stopped(kind, answer) {
  return {
    allowed: false, reason_code: REASON_CODE[kind], reason_description: DESCRIPTION[kind], audit: auditOf(answer), broke: CHECK_BROKE.has(answer.why),
  };
}

const readFailed = (record) => record.unread.some((row) => row.reason === 'read_failed');

// A complete customer record with zero entries — or ONLY automatic company
// messages (`from === 'system'`, which prompt.js explicitly states are not a
// hold) — has nothing for the model to hold on. Fast-allow without spending a
// model call; assertStillApproved still fences the customer row FOR UPDATE
// NOWAIT and verifies the record stays unchanged through commit.
function autoAllowCompleteRecordWhy(record) {
  if (!Array.isArray(record.entries) || !Array.isArray(record.unread)
    || record.unread.length > 0 || record.tooLong) return null;
  if (record.entries.length === 0) return 'empty_record';
  return record.entries.every((row) => row && row.from === 'system') ? 'system_only_record' : null;
}

// Why no model is asked about a record that was built, or null to ask.
function notAskable(record, state) {
  // A source the record builder could not query (it lists the source as
  // unread and does not throw): a database fault, not a fact about the
  // customer. A broken check, and no call is spent on an answer that could
  // not be used (Codex #6313 r9).
  if (readFailed(record)) return { verdict: 'unknown', why: 'check_failed' };
  // The reads above can be slow: the deadline is asked again right before the call (r9).
  if (Date.now() >= state.deadlineAt) return { verdict: 'unknown', why: 'deadline' };
  return null;
}

async function ask({ service, best }, { conn, proofreader, state, readKept = keptAnswer }) {
  try {
    const record = await proofreader.buildCustomerRecord(conn, { customerId: service.customer_id, serviceId: service.id, asOf: new Date() });
    const planned = await plannedMove(conn, service, best, record);
    const move = proofreader.moveFacts(planned);
    const skip = notAskable(record, state);
    if (skip) return { answer: withUnread(skip, record) };
    const autoAllowWhy = autoAllowCompleteRecordWhy(record);
    if (autoAllowWhy) {
      const promptVersion = proofreader.PROMPT_VERSION || require('./prompt').PROMPT_VERSION;
      return {
        answer: { verdict: 'allow', why: autoAllowWhy, entry_id: null, quote: null, model: null, prompt_version: promptVersion },
        recordPrint: recordPrint(record),
      };
    }
    const question = questionPrint(move, record);
    const kept = await readKept(conn, service, question, record);
    if (kept) return { answer: withUnread(kept, record) };
    // Only a call that goes to the model spends the run's call limit: a
    // record that cannot be read, or one too long to send, asks nobody
    // (Codex #6313 r2).
    if (!record.tooLong) state.calls += 1;
    const answer = await recordStillAsRead(await proofreader.proofreadMove({ move, record }), record, { service, conn, proofreader });
    const keep = answer.verdict === 'hold' || (answer.verdict === 'unknown' && KEPT_UNSURE.has(answer.why));
    return { answer: withUnread(keep ? { ...answer, question } : answer, record), recordPrint: recordPrint(record) };
  } catch (err) {
    // Never allow on an error: the visit stays and the next run asks again.
    logger.warn(`[auto-dispatch] move proofreader failed for ${service.id}: ${safeError(err)}`);
    return { answer: { verdict: 'unknown', why: 'check_failed' } };
  }
}

// What the model was shown, as one comparable value.
function recordPrint(record) {
  const hash = require('crypto').createHash('sha256');
  // The services at the stop are part of what the model judged (r5).
  hash.update(`${(record.serviceTypes || []).join('|')}\n`);
  for (const row of record.entries) hash.update(`${row.channel}|${row.from}|${row.at}|${row.text}\n`);
  for (const row of record.unread) hash.update(`unread|${row.channel}|${row.reason}|${row.at || ''}\n`);
  return `${record.entries.length}:${record.unread.length}:${hash.digest('hex')}`;
}

// The exact question the model is asked, as one comparable value: the model,
// the prompt and the user turn (the move with both slots, the record's words).
// A change to any of them is a new question. The unread parts of the record
// are not in the user turn, but they decide the answer (an allow on an
// incomplete record is "unknown"), so they are part of the question too, in
// a sorted order: the record builder's reads return them in no fixed order,
// and the same parts in another order are the same question. A complete
// record prints exactly as it did before they were added.
function questionPrint(move, record) {
  const { SYSTEM_PROMPT, PROMPT_VERSION, buildText } = require('./prompt');
  const { model } = require('../../../config/models').ROUTES.autoDispatchProofreader;
  const hash = require('crypto').createHash('sha256')
    .update(`${model}\n${PROMPT_VERSION}\n${SYSTEM_PROMPT}\n${buildText({ move, record })}`);
  const unread = record.unread.map((row) => `unread|${row.channel}|${row.reason}|${row.at || ''}`).sort();
  for (const line of unread) hash.update(`\n${line}`);
  return hash.digest('hex');
}

// KEPT ANSWERS. A visit held on the very same question by an earlier run
// keeps its hold and no model is asked (owner 2026-11-08, "fix": dispatch
// audit, Fix 2: the same visit was asked the same thing on 11 of 14 nights).
// An unsure answer to the same question is kept the same way (owner
// 2026-11-22, "build": KEPT_UNSURE). An allow and a broken check are asked
// again: their rows carry no question (ask), so this read never finds them.
// Read from the run's own decision rows (constraints_checked.proofreader,
// auditOf). A failed read asks the model, as before. The kept answer's why is
// 'kept_hold' or 'kept_unsure': the audit row says no model was asked, and it
// is not counted as an answer (NOT_ANSWERED).
// A row stored before the unread parts joined the print (2026-11-22) printed
// an incomplete record like a complete one with the same words. Such a row is
// not an answer about a complete record: its own unread summary (auditOf)
// tells them apart, and the model is asked.
const KEPT_WHY = { hold: 'kept_hold', unknown: 'kept_unsure' };
async function keptAnswer(conn, service, question, record) {
  try {
    const row = await conn('auto_dispatch_audit_logs')
      .where({ scheduled_service_id: service.id })
      .whereIn('reason_code', [REASON_CODE.hold, REASON_CODE.unknown])
      .whereRaw("constraints_checked->'proofreader'->>'question' = ?", [question])
      .orderBy('created_at', 'desc')
      .first('constraints_checked');
    const was = row && row.constraints_checked && row.constraints_checked.proofreader;
    const why = was && Object.prototype.hasOwnProperty.call(KEPT_WHY, was.verdict) ? KEPT_WHY[was.verdict] : null;
    if (!why) return null;
    if (!record.unread.length && Array.isArray(was.unread) && was.unread.length) return null;
    return {
      verdict: was.verdict, why, entry_id: was.entry_id || null, model: was.model || null, prompt_version: was.prompt_version || null, question, reason: was.reason || null,
    };
  } catch (err) {
    logger.warn(`[auto-dispatch] move proofreader could not read the earlier answers of ${service.id}: ${safeError(err)}`);
    return null;
  }
}

// A model call takes up to two minutes. An allow stands only when the record
// read again after the answer is the record the model was shown: a text, a
// call or a note that landed meanwhile makes it "unknown", and the next run
// reads the new words (Codex #6313 r4). A hold or an unsure answer leaves the
// visit where it is whatever landed, so only an allow is read again.
async function recordStillAsRead(answer, record, { service, conn, proofreader }) {
  if (answer.verdict !== 'allow') return answer;
  const was = { model_verdict: 'allow' };
  const again = await proofreader.buildCustomerRecord(conn, { customerId: service.customer_id, serviceId: service.id, asOf: new Date() });
  // The second read itself failed: a broken check, not new words (r11). Asked
  // before the compare: a source already unread for another reason can fail
  // without changing the print (r13).
  if (readFailed(again)) return { ...answer, verdict: 'unknown', why: 'check_failed', ...was };
  if (recordPrint(again) === recordPrint(record)) return answer;
  return { ...answer, verdict: 'unknown', why: 'record_changed', ...was };
}

const keyFor = (service) => noticeKey(service.id, toDateStr(service.scheduled_date), `${textOrNull(service.window_start) || 'no-time'}:${textOrNull(service.technician_id) || 'no-tech'}`);

// The notices raised before 2026-10-29 told a person: "If not, mark this done
// and the visit stays." That decision is kept: while the visit is on the
// placement the notice is about, a notice a person marked done holds every
// automatic move of it, and nobody is asked (Codex #6313 r12: a later run
// could get an allow and make the move the person refused). A notice the
// system closed carries the resolved title and decides nothing.
async function personHeld(conn, service, { lock = false } = {}) {
  // The newest row of the key, open or done: with `lock` (the move
  // transaction) the row is locked FOR SHARE whatever its state, so a Done
  // cannot land on it before the move commits; the done fields are then
  // judged here, not in the WHERE that picks the row (pre-push audit r19).
  const query = conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ?", [keyFor(service)])
    .orderBy('created_at', 'desc');
  if (lock) query.forShare();
  const row = await query.first('id', 'title', 'done_at', 'done_by');
  // Done by a person, never by a system close (the gate turned off, the
  // visit left the placement): notification-service.js's own rule.
  return !!row && row.done_at != null && row.title !== RESOLVED_TITLE
    && require('../../notification-service')._private.isPersonDoneBy(row.done_by);
}

// A model call takes up to two minutes: a person can mark the notice done
// meanwhile. Asked again after an allow. An unreadable store is a broken
// check (null): the visit stays and the run reports it, never a made-up
// hold by a person (r14).
async function heldSinceAsked(conn, service) {
  try {
    return await personHeld(conn, service);
  } catch (err) {
    logger.warn(`[auto-dispatch] move proofreader could not re-read the notice of ${service.id}: ${safeError(err)}`);
    return null;
  }
}

// The stop for a visit nobody is asked about: a grouped visit (isGroupedStop),
// one a person holds (personHeld), or one whose reads failed (never allowed).
// Null = ask.
async function groupedStop(conn, service) {
  try {
    if (await isGroupedStop(conn, service)) return { kind: 'grouped', stop: stopped('grouped', { verdict: 'unknown', why: 'grouped_stop' }) };
    if (await personHeld(conn, service)) return { kind: 'personHeld', stop: stopped('person', { verdict: 'unknown', why: 'person_held' }) };
    return null;
  } catch (err) {
    logger.warn(`[auto-dispatch] move proofreader could not read the stop of ${service.id}: ${safeError(err)}`);
    return { kind: 'unsure', stop: stopped('unknown', { verdict: 'unknown', why: 'check_failed' }) };
  }
}

/**
 * Ask about one planned move, right before it is applied.
 * @returns null when the check is off for this run; otherwise
 *   { allowed: true, audit } or { allowed: false, reason_code, reason_description, audit }.
 */
async function checkMove({ service, best, run }, deps = {}) {
  const state = run.proofreader;
  if (!state) return null;
  const conn = deps.conn || require('../../../models/db');
  const grouped = await groupedStop(conn, service);
  if (grouped) {
    state[grouped.kind] += 1;
    if (grouped.stop.broke) noteBroke(state, 'check_failed');
    return grouped.stop;
  }
  const outOf = (state.calls >= run.config.proofreaderMaxCalls && 'call_limit') || (Date.now() >= state.deadlineAt && 'deadline');
  if (outOf) {
    state.notAsked += 1;
    // Past the deadline is a stopped check, not a spent allowance: the
    // check-down notice counts these (check-down-notice.js).
    state.timedOut += outOf === 'deadline' ? 1 : 0;
    return stopped('not_asked', { verdict: 'unknown', why: outOf });
  }
  const asked = await ask({ service, best }, {
    conn, proofreader: deps.proofreader || require('./index'), state,
    // The 4:40 re-plan keeps its answers in its own table (day-replan/move-check.js).
    readKept: deps.keptAnswer,
  });
  const { answer } = asked;
  if (answer.why === 'deadline') {
    state.notAsked += 1;
    state.timedOut += 1;
    return stopped('not_asked', answer);
  }
  const heldNow = answer.verdict === 'allow' ? await heldSinceAsked(conn, service) : false;
  if (heldNow === null) {
    state.unsure += 1;
    noteBroke(state, 'check_failed');
    return stopped('unknown', { ...answer, verdict: 'unknown', why: 'check_failed' });
  }
  // Counted only once every read the answer needs has worked (Codex #6465 r1).
  if (!NOT_ANSWERED.has(answer.why)) state.answered += 1;
  if (heldNow) {
    state.personHeld += 1;
    return stopped('person', { ...answer, verdict: 'unknown', why: 'person_held' });
  }
  if (answer.verdict === 'allow') {
    state.allowed += 1;
    return { allowed: true, audit: auditOf(answer), recordPrint: asked.recordPrint };
  }
  if (answer.verdict === 'hold') {
    state.held += 1;
    noteStuckCandidate(state, service, REASON_CODE.hold, answer);
    return stopped('hold', answer);
  }
  state.unsure += 1;
  if (CHECK_BROKE.has(answer.why)) noteBroke(state, causeOf(answer));
  else noteStuckCandidate(state, service, REASON_CODE.unknown, answer);
  return stopped('unknown', answer);
}

// The write options of an approved move: the slot the model read and no
// other. The SLOT_TAKEN fallback would land a slot nobody checked, so a
// checked move has none; a taken slot waits for the next run. `proofread`
// reaches the unit mover's member guard (assertNotGrouped), and with
// `approvedRecordPrint` the move guard (assertStillApproved).
function writeOptions(checked, fallback) {
  return checked ? { alternateCandidates: [], proofread: true, approvedRecordPrint: checked.recordPrint || null } : fallback;
}

// A write refusal that says the visit or its customer changed while the
// model read: marked so the run logs "superseded", not a failed write.
function changedDuringCheck(err, description) {
  return Object.assign(err, { supersededDuringCheck: description });
}

// apply.js makeMoveGuard, on the move transaction and before the write: what
// the approval stood on still stands. A model call takes up to two minutes
// and the reads after it are not atomic with the write, so each is made once
// more here (Codex #6313 r15 to r18). Only a proofread move is asked.
//   0. THE FENCE: the customer's own row is locked FOR UPDATE. Every table the
//      checks below read references that row by foreign key
//      (property_preferences, sms_log, emails, call_log,
//      customer_interactions, service_requests, reschedule_log), and an
//      insert or a re-link of a referencing row takes a key lock on it: such
//      a write waits until the move commits. This is the one fence every
//      writer observes; the preference writers' advisory lock is not (some
//      first-row writers never take it: r19). NOWAIT: the move already holds
//      the visit's row, so it never waits; a busy customer row means a
//      change is under way.
//   1. The customer's stored day, time and blackout preferences (hard rules)
//      are the ones the move was scored on.
//   2. No person marked the visit's notice done.
//   3. The customer record is the one the model was shown.
// A difference refuses the move as superseded. A read that fails throws an
// ordinary error: the move fails closed and the run reports it.
async function assertStillApproved(trx, service, config, refuse, row = service) {
  if (config.proofread !== true) return;
  const superseded = (why, description) => changedDuringCheck(refuse(service.id, why), description);
  // A customer merge (or its undo) can hand the visit to another customer
  // while the model reads: everything below was read for the old one (r21).
  if (String(row.customer_id ?? '') !== String(service.customer_id ?? '')) {
    throw superseded('belongs to another customer since the move was checked', 'The visit changed customers while the move was checked');
  }
  try {
    await trx.raw('SELECT id FROM customers WHERE id = ? FOR UPDATE NOWAIT', [service.customer_id]);
  } catch (err) {
    if (err && err.code === LOCK_NOT_AVAILABLE) throw superseded('has a customer row another write holds', 'The customer\'s record was being changed while the move was checked');
    throw err;
  }
  if (config.prefs) {
    const { getCustomerSchedulingPreferences } = require('../preferences');
    const now = await getCustomerSchedulingPreferences(service.customer_id, service.service_type, trx, { lock: true, serviceId: service.service_id, serviceKey: service.service_key_snapshot, propertyId: service.property_id || null });
    if (preferencesPrint(now) !== preferencesPrint(config.prefs)) {
      throw superseded('has new customer scheduling preferences since the move was checked', 'The customer\'s scheduling preferences changed while the move was checked');
    }
  }
  if (await personHeld(trx, service, { lock: true })) {
    throw superseded('has a held-move notice a person marked done', 'A person marked the held-move notice done while the move was checked');
  }
  if (!config.approvedRecordPrint) return;
  const again = await require('./index').buildCustomerRecord(trx, { customerId: service.customer_id, serviceId: service.id, asOf: new Date() });
  if (readFailed(again)) throw new Error(`service ${service.id}: the customer record could not be read before the move`);
  if (recordPrint(again) !== config.approvedRecordPrint) {
    throw superseded('has a customer record that changed since the move was checked', 'The customer record changed while the move was checked');
  }
}

// Postgres: NOWAIT could not take the lock.
const LOCK_NOT_AVAILABLE = '55P03';

const preferencesPrint = (prefs) => JSON.stringify(prefs);

// apply.js makeMemberGuard, under the unit mover's stop lock and before any
// write: a visit that was alone when it was checked and has since joined a
// stop of two or more is not moved (see isGroupedStop). The next run sees
// the stop and leaves it.
function assertNotGrouped(members, proofread, refuse, primaryId) {
  if (proofread !== true || (members || []).length < 2) return;
  throw changedDuringCheck(refuse(primaryId, 'joined a grouped stop after the move was checked'), 'The visit joined a grouped stop while the move was checked');
}

// The approved slot was taken between the check and the write. Nothing
// moved: an ordinary "not tonight", never a failed run.
// A model call takes up to two minutes, so the visit can also change under
// it (a person re-times, locks, cancels or confirms it): the write's own
// stale-placement refusal is then the ordinary "superseded during the run",
// not a failed run (r14). Returns the no-change reason, or null for a failure.
const NOT_A_FAILURE = {
  SLOT_TAKEN: ['APPROVED_SLOT_TAKEN', 'The slot the move proofreader approved was taken before the move; the next run tries again'],
  STALE_PLACEMENT: ['SUPERSEDED_DURING_RUN', 'Superseded by an operator while the move was checked'],
};
function approvedSlotTaken(checked, err) {
  const nothingMoved = !!(checked && err) && !err.movedCount && !(Array.isArray(err.failedMembers) && err.failedMembers.length);
  if (nothingMoved && err.supersededDuringCheck) return { reason_code: 'SUPERSEDED_DURING_RUN', reason_description: err.supersededDuringCheck };
  const reason = nothingMoved ? NOT_A_FAILURE[err.code] : null;
  return reason ? { reason_code: reason[0], reason_description: reason[1] } : null;
}

// Run end, in every run, and on the scheduler's no-run path. Before
// 2026-10-29 an unsure move raised a notice; no run raises one now.
//   1. A notice, open or done, whose visit left the placement it is about or
//      is no longer open decides nothing: it is retired (Codex #6313 r1), so a
//      visit that later comes back to that placement is not held by an old
//      Done. With the check off nothing holds a move: every notice is retired,
//      the done ones too, and a rollback leaves none standing (r2).
//   2. With the check on, the notices still open are closed: nobody is asked,
//      so nothing waits on a person. A notice a person marked done is left as
//      it is: it still holds its visit on that placement (personHeld).
// Never throws; false = the close failed and stale notices may stand
// (statusAfterNotices).
async function closeNotices(nowDate = new Date(), { enabled = true } = {}) {
  try {
    await require('../audit').retireResolvedNotices({
      keyPattern: `${KEY_PREFIX}%`,
      stillOpen: (q) => {
        if (enabled) q.whereRaw(PLACEMENT_SQL).whereIn('s.status', OPEN_STATUSES);
        else q.whereRaw('1 = 0');
      },
      resolvedTitle: RESOLVED_TITLE,
      resolution: enabled ? 'The visit moved or is no longer open' : 'The move check is turned off',
      body: enabled ? 'This visit moved, was done or is no longer on that date.' : 'The move check is off; auto-dispatch no longer holds this move.',
    }, nowDate);
    if (!enabled) return true;
    const conn = require('../../../models/db');
    const { doneColumns } = require('../../notification-service')._private;
    await conn('notifications')
      .where({ recipient_type: 'admin', category: 'schedule_conflict' })
      .whereNot('title', RESOLVED_TITLE)
      .whereNull('done_at')
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY_PREFIX}%`])
      .update({
        ...doneColumns({ by: 'auto-dispatch', resolution: 'Auto-dispatch no longer asks a person about a move', at: nowDate, keepExisting: true, conn }),
        title: RESOLVED_TITLE,
        body: 'The visit stays where it is booked. Nothing here needs a decision.',
        detail: null,
      });
    return true;
  } catch (err) {
    logger.error(`[auto-dispatch] move-check notice close failed: ${safeError(err)}`);
    return false;
  }
}

async function countRecentHoldNights(conn, service, nowDate) {
  const date = toDateStr(service.scheduled_date);
  if (!date) return 0;
  const since = new Date(nowDate.getTime() - REPEATED_HOLD_LOOKBACK_DAYS * 86400 * 1000);
  const brokeReasons = [...CHECK_BROKE];
  const row = await conn('auto_dispatch_audit_logs')
    .where({ scheduled_service_id: service.id, old_scheduled_date: date })
    .whereIn('reason_code', [REASON_CODE.hold, REASON_CODE.unknown])
    .where('created_at', '>=', since)
    .whereRaw(
      `COALESCE(constraints_checked->'proofreader'->>'why', '') NOT IN (${brokeReasons.map(() => '?').join(', ')})`,
      brokeReasons,
    )
    .select(conn.raw("COUNT(DISTINCT (created_at AT TIME ZONE 'America/New_York')::date)::int AS nights"))
    .first();
  return Number(row?.nights) || 0;
}

async function retireStuckHoldNotices(audit, { enabled, nowDate, conn = null }) {
  await audit.retireResolvedNotices({
    keyPattern: `${STUCK_HOLD_KEY_PREFIX}%`,
    stillOpen: (q) => {
      if (enabled) {
        q.whereRaw(PLACEMENT_SQL)
          .whereIn('s.status', OPEN_STATUSES)
          .whereRaw('s.auto_dispatch_locked IS NOT TRUE')
          .whereRaw('s.auto_dispatch_excluded IS NOT TRUE');
      } else {
        q.whereRaw('1 = 0');
      }
    },
    resolvedTitle: STUCK_HOLD_RESOLVED_TITLE,
    resolution: enabled ? 'The held visit moved, was locked or is no longer open' : 'The move check is turned off',
    body: enabled
      ? 'This visit moved, was locked, or is no longer on that date.'
      : 'The move check is off; auto-dispatch no longer holds this move.',
  }, nowDate, ...(conn ? [conn] : []));
}

async function raiseStuckHoldAlert(conn, candidate, nights, raiseAdminAlert) {
  const { service, reasonCode, why, entryId, unread } = candidate;
  const date = toDateStr(service.scheduled_date);
  const names = require('../../admin-alert-names');
  const who = (await names.lookupCustomerName(conn, service.customer_id)) || 'a customer';
  const spokenDate = names.shortDateET(`${date}T12:00:00Z`);
  const { cutAtWord, MAX_WHY_CHARS } = require('../../admin-alert-compose');
  const dedupeKey = `${STUCK_HOLD_KEY_PREFIX}${service.id}:${date}`;
  const kindWord = reasonCode === REASON_CODE.hold ? 'held' : 'could not clear';
  const evidence = formatUnreadEvidence(unread);
  const evidenceLabel = why === 'record_incomplete' ? 'Blocked by' : 'Unread context';
  const evidenceTag = evidence ? ` ${evidenceLabel}: ${evidence}.` : '';
  return raiseAdminAlert('schedule_conflict', {
    area: 'Schedule',
    action: names.fitAction('Schedule', who, [
      (n) => `review ${n}'s repeated move hold`,
      () => 'review a repeated auto-dispatch move hold',
    ]),
    why: cutAtWord(`The move check ${kindWord} the ${spokenDate} visit across ${nights} nights; check the record or lock it.`, MAX_WHY_CHARS),
    severity: 'needs-you',
    link: `/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}&appointment=${encodeURIComponent(service.id)}`,
    subject: { type: 'visit', id: String(service.id) },
    doneWhen: 'hold_reviewed',
    who: 'person',
  }, {
    dedupeKey,
    bell: true,
    refreshOnDedupe: true,
    // Refresh an open repeated-hold card quietly; re-ring only when reopening
    // a previously resolved episode after the visit got stuck again.
    ringOnRefresh: (existing) => existing?.title === STUCK_HOLD_RESOLVED_TITLE,
    detail: `Auto-dispatch tried to move this ${spokenDate} visit across ${nights} separate nights and stopped each time (${reasonCode}${why ? ` / ${why}` : ''}${entryId ? `, entry ${entryId}` : ''}).${evidenceTag} Review the customer record to either resolve the blocking note/email or mark the visit locked so it stops retrying.`,
    metadata: {
      scheduledServiceId: String(service.id),
      scheduledDate: date,
      windowStart: textOrNull(service.window_start),
      technicianId: textOrNull(service.technician_id),
      customerId: textOrNull(service.customer_id),
      nights,
      reasonCode,
      why,
      ...(evidence ? { blockingEvidence: evidence } : {}),
      ...(Array.isArray(unread) && unread.length ? { unread } : {}),
    },
  });
}

function matchesLivePlacement(live, service) {
  if (!live) return false;
  return toDateStr(live.scheduled_date) === toDateStr(service.scheduled_date)
    && textOrNull(live.window_start) === textOrNull(service.window_start)
    && textOrNull(live.technician_id) === textOrNull(service.technician_id)
    && textOrNull(live.customer_id) === textOrNull(service.customer_id);
}

async function loadEligibleStuckCandidates(conn, candidates, nowDate) {
  const ids = [...new Set(candidates.map((c) => String(c.service.id)))];
  const liveRows = await conn('scheduled_services as s')
    .join('customers as c', 'c.id', 's.customer_id')
    .whereIn('s.id', ids)
    .whereRaw('c.active IS NOT FALSE')
    .whereNull('c.deleted_at')
    .whereIn('s.status', OPEN_STATUSES)
    .whereRaw('s.auto_dispatch_locked IS NOT TRUE')
    .whereRaw('s.auto_dispatch_excluded IS NOT TRUE')
    .select('s.id', 's.scheduled_date', 's.window_start', 's.technician_id', 's.customer_id');
  const liveById = new Map((Array.isArray(liveRows) ? liveRows : []).map((r) => [String(r.id), r]));
  const eligible = [];
  for (const candidate of candidates) {
    const { service } = candidate;
    if (!matchesLivePlacement(liveById.get(String(service.id)), service)) continue;
    const nights = await countRecentHoldNights(conn, service, nowDate);
    if (nights < REPEATED_HOLD_NIGHTS) continue;
    const date = toDateStr(service.scheduled_date);
    eligible.push({ ...candidate, nights, date, dedupeKey: `${STUCK_HOLD_KEY_PREFIX}${service.id}:${date}` });
  }
  return eligible.sort((a, b) => a.date.localeCompare(b.date));
}

async function ringEligibleStuckHolds(conn, eligible, { raiseAlert, audit }) {
  const standing = await audit.standingNoticeKeys(`${STUCK_HOLD_KEY_PREFIX}%`, STUCK_HOLD_RESOLVED_TITLE);
  const rung = await audit.recentBudgetKeys();
  let left = await audit.ringsLeft();
  const due = eligible.filter((item) => !rung.has(item.dedupeKey));
  let escalated = 0;
  for (const item of audit.withinRingBudget(due, standing, Infinity, (row) => row.dedupeKey)) {
    if (left <= 0) break;
    const written = await raiseStuckHoldAlert(conn, item, item.nights, raiseAlert);
    if (written) escalated += 1;
    if (audit.noticeRang(written)) left -= 1;
  }
  return escalated;
}

async function closeStuckNotices(nowDate = new Date(), { enabled = true, conn = null, audit: injectedAudit = null } = {}) {
  try {
    const audit = injectedAudit || require('../audit');
    await retireStuckHoldNotices(audit, { enabled, nowDate, conn });
    return true;
  } catch (err) {
    logger.warn(`[auto-dispatch] repeated move-hold notice close failed: ${safeError(err)}`);
    return false;
  }
}

// Surface any visit held by the proofreader across 3+ nights ONCE (owner 2026-12-03
// "build holds fix"), honoring the shared 24h ring allowance and verifying live
// placement/eligibility before writing, and auto-retire resolved cards when the
// visit moves, is locked/excluded, closes, or the check turns off. Never throws.
async function escalateRepeatedHolds(state, { enabled = true, nowDate = new Date(), retire = true, conn: injectedConn = null, raiseAlert: injectedRaise = null, audit: injectedAudit = null } = {}) {
  try {
    const audit = injectedAudit || require('../audit');
    if (retire !== false) await retireStuckHoldNotices(audit, { enabled, nowDate, conn: injectedConn });
    if (!enabled || !state?.stuckCandidates?.length) return { escalated: 0 };
    const conn = injectedConn || require('../../../models/db');
    const eligible = await loadEligibleStuckCandidates(conn, state.stuckCandidates, nowDate);
    if (!eligible.length) return { escalated: 0 };
    const raiseAlert = injectedRaise || require('../../admin-alert-compose').raiseAdminAlert;
    const escalated = await ringEligibleStuckHolds(conn, eligible, { raiseAlert, audit });
    return { escalated };
  } catch (err) {
    logger.warn(`[auto-dispatch] repeated move-hold escalation failed: ${safeError(err)}`);
    return { escalated: 0, failed: true };
  }
}

// A close or repeated-hold upkeep that failed (stale notices stand; after a
// rollback, all of them) is not a green run.
function statusAfterNotices(runStatus, closed = true, holdsUpkeep = null, stuckClosed = true) {
  const failed = closed === false || stuckClosed === false || holdsUpkeep?.failed === true;
  return failed && runStatus === 'completed' ? 'completed_with_errors' : runStatus;
}

// For the run's log line.
function tallyOf(state) {
  return state ? `${state.calls}/${state.allowed}/${state.held}/${state.unsure}/${state.grouped}/${state.personHeld}/${state.broke}` : 'off';
}

module.exports = {
  KEY_PREFIX, RESOLVED_TITLE, STUCK_HOLD_KEY_PREFIX, STUCK_HOLD_RESOLVED_TITLE, REPEATED_HOLD_NIGHTS,
  REASON_CODE, noticeKey, newRunState, checkMove, writeOptions, assertNotGrouped, assertStillApproved, preferencesPrint, approvedSlotTaken, closeNotices, closeStuckNotices, escalateRepeatedHolds, statusAfterNotices, tallyOf,
  _internals: { plannedMove, unreadSummary, countRecentHoldNights, formatUnreadEvidence },
};
