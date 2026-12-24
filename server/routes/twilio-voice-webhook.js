const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { callStartedAt } = require('../utils/call-timeline');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { ringTargetForLine } = require('../services/tech-line');
const conferencePath = require('../services/call-conference-path');
const callHold = require('../services/call-hold');
const holdScript = require('../services/call-hold-script');
const { staffForwardInternalCallerId, createInternalForwardGuards } = require('../services/staff-forward-caller-id');
const {
  getActiveForwardNumbers,
  getCsrNumberMap,
} = require('../services/staff-call-ring');
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;
const { alertTwilioFailure, isFailureStatus } = require('../services/twilio-failure-alerts');
const { maybeNotifyCallStatusFailure } = require('../services/twilio-call-status-alerts');
const { recordTouchpoint, syncVoiceMessageForCall } = require('../services/conversations');
const { tryClaimInboundWebhook, releaseInboundWebhook } = require('../services/messaging/inbound-dedupe');
const { getCallRoutingConfig } = require('../services/call-routing-config');
const { decideVoiceRoute } = require('../services/voice-route-decision');
const { classifyAgentEndpoint, isLiveEndpoint } = require('../services/voice-agent-endpoint');
const { buildRelayTwiML, RELAY_WS_PATH } = require('../services/voice-agent/relay-protocol');
const { isRelayAttached } = require('../services/voice-agent/relay-server');

// Single TTS voice for every <Say> in the voice flow. The flow previously
// mixed three tiers — legacy `alice`, standard Polly.Joanna, and bare <Say>
// (Twilio default voice) — which sounded like three different robots on one
// call. Polly.Joanna-Neural is the highest GA/SLA-covered tier of the same
// Joanna voice; the pre-recorded ElevenLabs brand assets remain <Play>.
// Env-swappable without a code change.
const SAY_VOICE = process.env.TWILIO_SAY_VOICE || 'Polly.Joanna-Neural';

function notifyTwilioFailure(payload) {
  void alertTwilioFailure(payload).catch((err) => {
    logger.error(`[twilio-alerts] async notification failed: ${err.message}`);
  });
}

function scheduleRecordingRecovery(callSid) {
  if (!callSid) return;
  setTimeout(async () => {
    try {
      const processor = require('../services/call-recording-processor');
      if (processor.recoverRecordingForCall) await processor.recoverRecordingForCall(callSid);
    } catch (err) {
      logger.warn(`[call-status] Recording recovery failed for ${maskSid(callSid)}: ${err.message}`);
    }
    // After recordings had their chance to land: a customer's unanswered
    // call with no voicemail rings the missed-call bell (owner ruling
    // 2026-08-28). The terminal status lands BEFORE the caller enters
    // voicemail (up to 120s of recording + the recording callback), so the
    // bell waits a further 3 minutes — 5 from the terminal update, the same
    // grace the durable sweep uses (codex r6). Idempotent per call inside.
    setTimeout(async () => {
      try {
        await require('../services/missed-call-bell').ringMissedCallIfUnanswered(callSid);
      } catch (err) {
        logger.warn(`[call-status] missed-call bell failed for ${maskSid(callSid)}: ${err.message}`);
      }
      // An UNKNOWN caller (no customer on file) who waited 15s+ and left no
      // voicemail gets a text-back from the line they called — same grace,
      // own try/catch so a failure here never blocks the bells above.
      try {
        await require('../services/missed-call-text-back').textBackIfMissed(callSid);
      } catch (err) {
        logger.warn(`[call-status] missed-call text-back failed for ${maskSid(callSid)}: ${err.message}`);
      }
    }, 3 * 60 * 1000);
  }, 2 * 60 * 1000);
}

// Phone normalization consolidated to server/utils/phone.js (PR1 of
// call-triage work — see docs/call-triage-discovery.md §9). The unified
// implementation is the verbatim toE164 contract that previously lived
// here: preserve `+`-prefixed country codes for non-NANP callers and
// fall back to raw on garbage.
const { toE164, isLikelyE164 } = require('../utils/phone');

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

// Shared with the admin spam-disposition guard (utils/known-caller-phone).
const { customerPhoneLookupKey, knownCallerPhoneExists, voiceKnownCallerPhoneExists } = require('../utils/known-caller-phone');
const press1ScreenAllUnknown = require('../services/press1-screen-all-unknown');
const callSmartScreen = require('../services/call-smart-screen');
const callScreenVoiceKey = require('../services/call-screen-voice-key');
const {
  isVoicemailAnsweredBy,
  sendOutboundVoicemailText,
  GATE: OUTBOUND_VOICEMAIL_SMS_GATE,
} = require('../services/outbound-voicemail-sms');
const { resolveOutboundCallReason } = require('../services/outbound-call-reason');
const { inboundCallSource, stampAnswerSeconds } = require('../services/call-bad-call-count');

function maskPhone(value) {
  const digits = phoneDigits(value);
  return digits ? `***${digits.slice(-4)}` : 'unknown';
}

// Raw phone-match fetch (up to 2 rows). Callers that need to LINK a customer
// use findSingleCustomerByPhone below (1 match or nothing); callers that only
// need to know whether ANY customer exists on this number — like the
// pre-connect screen's known-customer bypass — check length > 0, because a
// number shared by 2+ records is still unmistakably a known caller even
// though it is not safe to auto-link.
async function findCustomerPhoneMatches(dbLike, phone) {
  const key = customerPhoneLookupKey(phone);
  if (!key) return [];

  const query = dbLike('customers').whereNull('deleted_at');
  if (key.length === 10) {
    query.whereRaw(
      "(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ? OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?)",
      [key, `1${key}`]
    );
  } else {
    query.whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?", [key]);
  }

  return query.orderBy('updated_at', 'desc').limit(2);
}

// The customer to link a new inbound call to, and how the row says so: the main phone, else a second phone staff saved.
async function findCallerCustomer(dbLike, phone) {
  return require('../services/call-second-phone').callerMatch(dbLike, phone, await findSingleCustomerByPhone(dbLike, phone));
}
// The same while it rings, from the main-phone matches already read. A failed read never costs the caller the call.
async function ringingCaller(phone, mainPhoneMatches) {
  if (mainPhoneMatches.length > 1) {
    logger.warn(`[voice] ${mainPhoneMatches.length} customers share caller phone ${maskPhone(phone)}; not auto-linking call_log`);
    return { customer: null, linkStamp: {} };
  }
  try {
    return await require('../services/call-second-phone').callerMatch(db, phone, mainPhoneMatches[0]);
  } catch (err) {
    logger.warn(`[voice] second-phone lookup failed: ${err.code || err.name || 'db_error'}`);
    return { customer: null, linkStamp: {} };
  }
}

async function findSingleCustomerByPhone(dbLike, phone) {
  const matches = await findCustomerPhoneMatches(dbLike, phone);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    logger.warn(`[voice] ${matches.length} customers share caller phone ${maskPhone(phone)}; not auto-linking call_log`);
  }
  return null;
}

// Screen-bypass identity check lives in utils/known-caller-phone.js —
// ONE mechanism shared with the admin spam-disposition guard, so the set of
// numbers the screen lets through and the set we refuse to hard-block can
// never drift apart. Column set = pipeline identity cols + secondary_phone.

// Builds the spoken caller name stamped into call_log at /voice time and read
// back in the post-accept connect announcement. A matched customer/lead yields a
// name; an unmatched caller (or a number shared by 2+ records, which
// findSingleCustomerByPhone deliberately returns null for) yields null and the
// announcement falls back to the number. Mirrors the sanitize-and-cap pattern
// used by /outbound-admin-prompt.
function spokenCallerName(customer) {
  if (!customer) return null;
  const name = [customer.first_name, customer.last_name]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/[^\p{L}\p{N}\s.'’-]/gu, '')
    .trim()
    .slice(0, 60);
  return name || null;
}

// Spoken to the staff member AFTER they press 1 to accept — by which point a
// human, never carrier voicemail, is on the line — so it is safe to read caller
// identity here. Derived from the persisted call_log row (name stamped into
// metadata by /voice), never from a URL. A matched customer/lead is announced
// by name; everyone else is announced as an unknown number (the digits
// themselves are intentionally not read aloud).
function connectingAnnouncement(row) {
  const meta = parseJsonObject(row?.metadata);
  const name = String(meta.screen_caller_name || '')
    .replace(/[^\p{L}\p{N}\s.'’-]/gu, '')
    .trim()
    .slice(0, 60);
  // Sandy PR 2A: a transferred call carries its ≤20-word whisper — read from
  // the persisted packet only, spoken only here (after press-1; the screen
  // leg stays generic). No packet ⇒ today's line.
  // A transfer whose BOTH packet writes failed still carries the outcome
  // stamp: the generic whisper prompts the recap (codex r1 P2).
  if ((meta.relay_handoff && typeof meta.relay_handoff === 'object') || row?.call_outcome === 'ai_transferred') {
    const { transferWhisper } = require('../services/voice-agent/relay-transfer');
    return transferWhisper(meta.relay_handoff, name);
  }
  if (name) return `Connecting your call from ${name}.`;
  return 'Connecting your call from an unknown number.';
}

/**
 * The staff simul-ring: <Dial record> with the press-1 screen on every leg
 * and /call-complete as the action. Shared by /voice and the PR 2A transfer
 * in /relay-complete — one shape, so the screen URLs never diverge.
 */
// Tech line (GATE_TECH_LINES): the holder's cell rings alone for this long
// before the office list takes over (owner 2026-12-21: 15 seconds), so a caller
// who reaches voicemail waited ~45s at most, not a full minute.
const TECH_LINE_RING_SEC = 15;

function appendStaffRingDial(twiml, forwardNumbers, ringTimeoutSec, { language = null, stage = null } = {}) {
  // A Spanish caller's selection rides the action (the ?lang=es the relay
  // leg already uses), so an unanswered ring's voicemail stays Spanish.
  // `stage=tech_line` marks the tech-first leg: /call-complete continues
  // into the office list instead of voicemail when nobody accepted.
  const params = [];
  if (stage) params.push(`stage=${stage}`);
  if (/^es/i.test(String(language || ''))) params.push('lang=es');
  const dialOpts = {
    record: 'record-from-answer-dual',
    recordingStatusCallback: '/api/webhooks/twilio/recording-status',
    recordingStatusCallbackEvent: 'completed',
    timeout: ringTimeoutSec,
    action: `/api/webhooks/twilio/call-complete${params.length ? `?${params.join('&')}` : ''}`,
    answerOnBridge: true,
  };
  const forwardCallerId = staffForwardInternalCallerId();
  if (forwardCallerId) dialOpts.callerId = forwardCallerId;
  const dial = twiml.dial(dialOpts);
  for (const number of forwardNumbers) {
    dial.number({
      url: '/api/webhooks/twilio/inbound-forward-screen',
      method: 'POST',
    }, number);
  }
  return dial;
}

// The press-1 screen every staff leg hears, word for word: today's <Dial> legs (action
// /inbound-forward-accept) and the conference ring's REST legs (action /conference-staff-accept).
// Nothing about the caller is spoken before press 1: carrier voicemail may be listening.
function appendForwardScreen(twiml, action) {
  const gather = twiml.gather({ numDigits: 1, action, method: 'POST', timeout: 7 });
  gather.say({ voice: SAY_VOICE }, 'Waves call. Press 1 to connect.');
  twiml.say({ voice: SAY_VOICE }, 'No input received. Goodbye.');
  twiml.hangup();
}

// Conference ring (GATE_CALL_CONFERENCE_PATH; state + REST calls in services/call-conference-path.js).
// The caller waits muted in room waves-<CallSid> and hears the ringback tone
// (client/public/audio/ringback-us.wav, scripts/generate-ringback-wav.js) until the winning staff leg
// joins and starts the room. The caller ends the room on exit; the staff do not, so a later star-key
// hold can step out without ending it. The staff <Dial> has no action: the room's end ends the call.
const CONFERENCE_RINGBACK_URL = '/audio/ringback-us.wav';

function appendCallerConference(twiml, callSid) {
  const dial = twiml.dial({ action: '/api/webhooks/twilio/call-complete?conf=1' });
  dial.conference({
    startConferenceOnEnter: false,
    endConferenceOnExit: true,
    beep: 'false',
    waitUrl: CONFERENCE_RINGBACK_URL,
    waitMethod: 'GET',
    participantLabel: 'caller',
  }, conferencePath.roomFor(callSid));
  return dial;
}

// GATE_CALL_HOLD on: star takes the staff out of the room and requests /conference-staff-left (the same
// action runs when the room ends under them, so that route checks the room). Off = no <Dial> attributes.
function appendStaffConference(twiml, callSid) {
  const dial = callHold.isEnabled()
    ? twiml.dial({ hangupOnStar: true, action: `/api/webhooks/twilio/conference-staff-left?parent=${encodeURIComponent(callSid)}`, method: 'POST' })
    : twiml.dial();
  dial.conference({
    startConferenceOnEnter: true,
    endConferenceOnExit: false,
    beep: 'false',
    participantLabel: 'staff',
  }, conferencePath.roomFor(callSid));
  return dial;
}

// The main office ring (/voice). GATE_CALL_CONFERENCE_PATH admits a call to the conference ring: the
// greeting already in `twiml` plays as today, then /conference-enter rings the staff. Gate off, or any
// admission error, is today's <Dial>, byte for byte.
function appendMainStaffRing(twiml, forwardNumbers, ringTimeoutSec, { callSid = null, from = null, callToken = null } = {}) {
  let admitted = false;
  try {
    admitted = Boolean(callSid) && conferencePath.admitsConferencePath({ from });
  } catch (err) {
    logger.warn(`[voice] conference admission failed for ${maskSid(callSid)}; classic ring (${conferencePath.errorCode(err)})`);
  }
  if (!admitted) return appendStaffRingDial(twiml, forwardNumbers, ringTimeoutSec);
  conferencePath.stashCallToken(callSid, callToken);
  logger.info(`[voice] conference ring for ${maskSid(callSid)}`);
  return twiml.redirect({ method: 'POST' }, `/api/webhooks/twilio/conference-enter?ring=${ringTimeoutSec}`);
}

async function fetchTwilioCall(callSid) {
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return null;
  try {
    const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    return await client.calls(callSid).fetch();
  } catch (err) {
    logger.warn(`[recording-status] Twilio call metadata lookup failed for ${maskSid(callSid)}: ${err.message}`);
    return null;
  }
}

function maskSid(sid) {
  if (!sid) return 'none';
  const value = String(sid);
  if (value.length <= 8) return `${value.slice(0, 2)}…`;
  return `${value.slice(0, 2)}…${value.slice(-6)}`;
}

// ── Recording-callback idempotency ─────────────────────────────────────────
// Twilio delivers /recording-status at least once, not exactly once: a retry
// after a webhook timeout (the 2026-08-29 pool-exhaustion 502s), and the
// ring-first flow's SECOND recording (outer <Dial record> + inner voicemail
// <Record> share one CallSid). Applying every delivery as a blind overwrite
// desynchronised rows: a retry reset transcription_status to 'pending' on a
// row whose transcript was already complete, and a second recording landing
// after processing swapped recording_url out from under the transcript and
// extraction that were built from the first one — with processRecording
// then skipping the row as already_processed, nothing ever reconciled it.
//
// Pure decision, exported for tests. `row` is the call_log row the callback
// resolved to; `incoming` is the callback's recording.
//   attach    — the row has no recording yet: store it (first delivery).
//   duplicate — same RecordingSid again: touch nothing, still schedule the
//               (claim-fenced, idempotent) processing attempt.
//   replace   — a DIFFERENT recording on a row nothing has finished on:
//               last-wins as before (the voicemail recording superseding the
//               short dial-leg recording is the normal ring-first order), the
//               superseded recording is kept in metadata, and the row's
//               processing_status is reset to NULL in the same write so the
//               sweep re-runs it on the new audio (voicemail/spam rows would
//               otherwise never re-enter the sweep with a transcript present).
//   park      — a different recording on a row that is being processed or
//               already finished: never overwrite the recording the transcript
//               came from. Kept in metadata.additional_recordings and surfaced
//               for review; the office adopts it deliberately.
function isPanQuarantinedRow(row) {
  const raw = row?.transcription_metadata;
  try {
    const meta = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
    return String(meta?.pan_detected) === 'true';
  } catch {
    return false;
  }
}

// Statuses under which the recording on the row is load-bearing: a pass is
// reading it right now, or the transcript/extraction/lead were built from it
// and no automatic pass will ever run again. Every OTHER status (NULL,
// pending, voicemail, spam, no_transcription, extraction_failed) re-transcribes
// from recording_url on its next pass, so a replacement stays consistent.
// …and the finished downstream-failure states: extraction ran and cards,
// leads or notifications may already exist for that audio, so a different
// recording is parked for a deliberate decision, never swapped in and
// auto-reprocessed.
const RECORDING_LOAD_BEARING_STATUSES = new Set(['processing', 'processed', 'customer_creation_failed', 'lead_creation_failed']);
// The attach/replace write re-checks the same set IN the statement (a pass
// can land any of them between the read and the write). Built from the set
// so the decision and the fence can never name different statuses.
const NOT_LOAD_BEARING_SQL = `(processing_status IS NULL OR processing_status NOT IN (${[...RECORDING_LOAD_BEARING_STATUSES].map((s) => `'${s}'`).join(', ')}))`;

function listedRecordingReason(metadata, sid) {
  try {
    const m = typeof metadata === 'string' ? JSON.parse(metadata) : (metadata || {});
    const has = (list) => (Array.isArray(m[list]) ? m[list] : []).some((e) => e && e.recording_sid === sid);
    if (has('superseded_recordings')) return 'already_superseded';
    if (has('additional_recordings')) return 'already_parked';
    return null;
  } catch { return null; }
}

function techLineUnacceptedLegSid(metadata) {
  try {
    const m = typeof metadata === 'string' ? JSON.parse(metadata) : (metadata || {});
    return typeof m.tech_line_unaccepted_leg === 'string' ? m.tech_line_unaccepted_leg : null;
  } catch { return null; }
}

function decideRecordingAttach(row, incoming) {
  const currentSid = row?.recording_sid || null;
  const currentUrl = String(row?.recording_url || '').trim();
  if (currentSid && incoming?.recording_sid && currentSid === incoming.recording_sid) {
    return { action: 'duplicate' };
  }
  // A retry of a recording this row already SUPERSEDED or PARKED is a
  // duplicate too: matched only against the current SID, REC1's retry after
  // REC2 replaced it would replace REC2 back (and process the older audio)
  // or park REC1 with a spurious card.
  const listed = incoming?.recording_sid ? listedRecordingReason(row?.metadata, incoming.recording_sid) : null;
  if (listed) return { action: 'duplicate', reason: listed };
  // A pass in flight, or one that finished, on a row with NO recording yet
  // (a PAN-masked transcript pass, a manual Process on a cached Twilio
  // transcript) is load-bearing too: installing the first recording under
  // it would let that pass finalize as processed without ever transcribing
  // the audio, and the retry would then skip it as already_processed.
  const status = row?.processing_status == null ? null : String(row.processing_status);
  if (RECORDING_LOAD_BEARING_STATUSES.has(status)) {
    return { action: 'park', reason: `processing_status_${status}` };
  }
  if (!currentSid && !currentUrl) return { action: 'attach' };
  return {
    action: 'replace',
    superseded: {
      recording_sid: currentSid,
      recording_url: currentUrl || null,
      recording_duration_seconds: row?.recording_duration_seconds ?? null,
    },
  };
}

// ── Call-status monotonicity ──────────────────────────────────────────────
// Twilio's status callbacks are not ordered: an outbound call registers
// initiated/ringing/answered/completed, and a retried or delayed 'ringing'
// arriving after 'completed' must not roll a finished call back to ringing —
// recoverMissingRecentRecordings and the unrecorded-call watchdog only look at
// status='completed' rows, so a downgraded row silently leaves their sweep.
const TERMINAL_CALL_STATUSES = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);

function nextCallStatus(existingStatus, incomingStatus) {
  if (!incomingStatus) return existingStatus || null;
  // `completed` is absorbing: a call that connected stays completed however
  // late a busy/failed/no-answer callback for one of its legs arrives. An
  // unsuccessful terminal may still advance to completed.
  if (existingStatus === 'completed') return existingStatus;
  if (TERMINAL_CALL_STATUSES.has(existingStatus) && !TERMINAL_CALL_STATUSES.has(incomingStatus)) {
    return existingStatus;
  }
  return incomingStatus;
}

// ── Built-in transcription precedence ─────────────────────────────────────
// The voicemail <Record transcribe> fires /transcription with Twilio's rough
// built-in text, usually a minute or two after the recording — often AFTER
// the processor has already written the diarized OpenAI transcript the
// extraction ran on. Letting the late built-in text overwrite that swapped
// the displayed transcript for one the extraction never saw. The built-in
// text is a fallback: it fills an empty row, or replaces its own earlier
// copy, and never displaces a provider transcript.
function builtinTranscriptMayReplace(row) {
  if (!row) return false;
  if (!row.transcription) return true;
  const provider = row.transcription_provider ? String(row.transcription_provider) : null;
  if (!provider || provider === 'twilio_builtin') return true;
  // Sandy PR 2A: a transferred call's row may still carry the relay's OWN
  // transcript when the recording's built-in text arrives (Sandy closed
  // before the unanswered ring reached voicemail). That text is the only
  // recording transcript the row will get if the providers fail — and the
  // AI segment is durable in metadata.relay_transcript (end()'s stash), from
  // which the processor rebuilds the composite. Never for a non-transfer.
  return provider === 'conversation_relay' && (isTransferredRow(row) || isReconnectedRow(row)) && relayTranscriptStashed(row);
}

/** PR 2B: a call that reconnected (relay_reconnects > 0) — its recording is evidence-bearing like a transfer's. */
function isReconnectedRow(row) {
  return (Number(parseJsonObject(row && row.metadata).relay_reconnects) || 0) > 0;
}

/** The AI segment is safe in metadata.relay_transcript (PR 2A) — or in durable metadata.relay_segments (PR 2B: a silent resumed leg wrote no stash). */
function relayTranscriptStashed(row) {
  const meta = parseJsonObject(row && row.metadata);
  if (meta.relay_transcript && typeof meta.relay_transcript === 'object' && String(meta.relay_transcript.text || '').trim()) return true;
  return Array.isArray(meta.relay_segments) && meta.relay_segments.some((seg) => seg && typeof seg === 'object' && String(seg.text || '').trim());
}
// The SQL twin of the rule above, re-checked in the write.
const RELAY_STASHED_TRANSFER_SQL = "(transcription_provider = 'conversation_relay' AND (COALESCE(metadata->'relay_transcript'->>'text', '') <> '' OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(metadata->'relay_segments') = 'array' THEN metadata->'relay_segments' ELSE '[]'::jsonb END) seg WHERE COALESCE(seg->>'text', '') <> '')) AND (metadata->'relay_handoff' IS NOT NULL OR COALESCE(metadata->>'relay_transfer_ring_at', '') <> '' OR call_outcome = 'ai_transferred' OR COALESCE((metadata->>'relay_reconnects')::int, 0) > 0))";

// A second recording that arrived while the row's recording was load-bearing
// (decideRecordingAttach → park). Nothing is lost: the recording rides in
// metadata.additional_recordings, and an advisory Needs Review card names it
// so the office can listen and adopt it deliberately (the adopt-recording
// admin action swaps it in and force-reprocesses). Idempotent per
// RecordingSid: a retried callback does not append twice or file twice.
// Carried by every write that would keep audio on the row — the attach
// UPDATE and the park UPDATE alike — so a PAN stamp landing between the
// handler's read and its write makes the write skip instead of storing
// card audio on a quarantined call.
const NOT_PAN_QUARANTINED_SQL = "(transcription_metadata IS NULL OR (transcription_metadata::jsonb ->> 'pan_detected') IS DISTINCT FROM 'true')";

async function parkAdditionalRecording(row, extra) {
  const entry = {
    recording_sid: extra.recording_sid || null,
    recording_url: extra.recording_url || null,
    recording_duration_seconds: extra.recording_duration_seconds ?? null,
    received_at: new Date().toISOString(),
    parked_because: extra.reason || null,
  };
  const { buildTriageItem } = require('../services/call-routing-gates');
  const card = () => buildTriageItem({
    callLogId: row.id,
    flag: 'additional_recording',
    extraction: null,
    severity: 'advisory',
    extraPayload: {
      recording_sid: entry.recording_sid,
      recording_duration_seconds: entry.recording_duration_seconds,
      parked_because: entry.parked_because,
      kept_recording_sid: row.recording_sid || null,
    },
  });
  // The park and its review card commit TOGETHER: a card insert that fails
  // rolls the park back, the error reaches the handler, and the handler
  // answers 500 so Twilio delivers the callback again — a parked recording
  // with no card would otherwise be invisible to the office for good.
  let appended = 0;
  await db.transaction(async (trx) => {
    appended = await trx('call_log')
      .where({ id: row.id })
      .whereRaw(NOT_PAN_QUARANTINED_SQL)
      // Append only when this RecordingSid is not already parked — a retry
      // of the same callback must not grow the list.
      .whereRaw(
        "NOT COALESCE(metadata -> 'additional_recordings', '[]'::jsonb) @> ?::jsonb",
        [JSON.stringify([{ recording_sid: entry.recording_sid }])],
      )
      // …and never when it is the row's CURRENT recording: a retry decided
      // "already parked" on a read an operator's adoption (or a later
      // callback's replace) has since overtaken would otherwise re-park the
      // active recording and file a spurious adoption card for it (Codex
      // #3736 r12 P2). The fence is in the write, where the race is.
      .whereRaw('recording_sid IS DISTINCT FROM ?', [entry.recording_sid])
      .update({
        metadata: trx.raw(
          "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{additional_recordings}',"
          + " COALESCE(metadata -> 'additional_recordings', '[]'::jsonb) || ?::jsonb, true)",
          [JSON.stringify([entry])],
        ),
      });
    if (appended > 0) {
      // The call is under review the moment its card exists: review_status
      // is the aggregate the dashboard counts (AGENTS.md; Codex #3736 r15
      // P2), set in the same transaction as the card.
      await trx('call_log').where({ id: row.id }).update({ review_status: 'open' });
      // One open card per call: a SECOND parked recording rides the open
      // card's payload (parked_recording_sids) instead of vanishing behind
      // the conflict target, so the office sees every recording it can adopt.
      await trx('triage_items')
        .insert(card())
        .onConflict(trx.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')"))
        .merge({
          payload: trx.raw(
            "jsonb_set(COALESCE(triage_items.payload, '{}'::jsonb), '{parked_recording_sids}',"
            + " (SELECT COALESCE(jsonb_agg(DISTINCT v), '[]'::jsonb) FROM (SELECT e AS v FROM jsonb_array_elements(COALESCE(triage_items.payload -> 'parked_recording_sids', '[]'::jsonb)) e"
            + " UNION SELECT to_jsonb(triage_items.payload ->> 'recording_sid') WHERE triage_items.payload ->> 'recording_sid' IS NOT NULL UNION SELECT to_jsonb(?::text)) u), true)",
            [entry.recording_sid],
          ),
        });
    }
  }).catch((err) => {
    err.parkFailed = true;
    throw err;
  });
  if (appended === 0) {
    // Either a retry of an already-parked RecordingSid or a PAN stamp that
    // landed after the handler read the row. A quarantined call never keeps
    // audio, parked or attached: delete the incoming recording at Twilio
    // instead of parking it, and file no card for audio that no longer
    // exists. A plain retry files nothing either — the card was filed with
    // the first delivery, and re-filing would reopen one the office already
    // resolved by adopting or dismissing the recording.
    const now = await db('call_log').where({ id: row.id }).first('transcription_metadata', 'recording_sid');
    if (isPanQuarantinedRow(now)) {
      logger.warn(`[recording-status] recording ${maskSid(entry.recording_sid)} for ${maskSid(row.twilio_call_sid)} arrived as the call was PAN-quarantined — deleting instead of parking`);
      const processor = require('../services/call-recording-processor');
      // The incoming recording first (its failure state must be saved), then
      // the row as it is — its CURRENT recording, the audio the card may
      // have been heard on, and every parked one.
      await processor.quarantineCardRecording(
        { ...row, recording_sid: entry.recording_sid, recording_url: entry.recording_url },
        { source: 'recording_status_post_quarantine_park' },
      ).catch((e) => logger.error(`[recording-status] post-quarantine parked recording delete failed: ${e.message}`));
      await processor.quarantineCardRecording(row, { source: 'recording_status_post_quarantine_park' })
        .catch((e) => logger.error(`[recording-status] post-quarantine current recording delete failed: ${e.message}`));
      return { parked: false, quarantined: true };
    }
    // The SID became the row's current recording between the read and the
    // write (adopted, or made current by a competing callback): it is not
    // parked and must not get a card — the row already carries it.
    if (now?.recording_sid && now.recording_sid === entry.recording_sid) {
      return { parked: false, quarantined: false, duplicate: true, reason: 'now_current' };
    }
    // A retry of an already-parked SID files nothing — UNLESS the first
    // delivery's card insert failed after the park landed: with no card in
    // ANY status the parked recording is invisible to the office, and the
    // carrier's retry is the durable second chance to file it. A card that
    // exists (open, or resolved by adopting / dismissing) is left alone.
    const anyCard = await db('triage_items')
      .where({ call_log_id: row.id, reason_code: 'additional_recording' })
      .first('id')
      .catch(() => null);
    if (anyCard) return { parked: false, quarantined: false, duplicate: true };
    // Parked earlier with no card at all (a pre-transaction row): file it.
    // A failure here is the same failure as a rolled-back park — the
    // recording is parked with no card — and gets the same 500 so Twilio
    // delivers the callback again.
    await db.transaction(async (trx) => {
      // The recovered card opens the call for review like a first-delivery
      // park does (hook P1 on r15): the aggregate the dashboard counts.
      // call_log BEFORE triage_items: the order of the first-delivery park
      // above and of the unlocked relink / adoption transactions in
      // admin-call-recordings.js, so this path cannot deadlock against them.
      await trx('call_log').where({ id: row.id }).update({ review_status: 'open' });
      await trx('triage_items')
        .insert(card())
        .onConflict(trx.raw("(call_log_id, reason_code) WHERE status IN ('open', 'in_progress')"))
        .ignore();
    }).catch((err) => { err.parkFailed = true; throw err; });
    return { parked: false, quarantined: false, duplicate: true, cardFiled: true };
  }
  return { parked: true, quarantined: false };
}

function sanitizeVoiceProviderError(value) {
  return String(value || '')
    .replace(/https:\/\/lookups\.twilio\.com\/v2\/PhoneNumbers\/[^?\s)]+/gi, 'https://lookups.twilio.com/v2/PhoneNumbers/[phone]')
    .replace(/%2B\d{10,15}/g, '[phone]')
    .replace(/\+\d{10,15}\b/g, '[phone]')
    .replace(/\b\d{10,15}\b/g, '[phone]');
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function rememberForwardAccept({ parentCallSid, dialCallSid, answeredByNumber }) {
  if (!parentCallSid) {
    logger.warn(`[voice] Forward accept missing ParentCallSid for child ${maskSid(dialCallSid)}`);
    return 0;
  }

  const acceptance = {
    accepted: true,
    parent_call_sid: parentCallSid,
    dial_call_sid: dialCallSid || null,
    answered_by_number: toE164(answeredByNumber) || null,
    csr_name: resolveCsrName(answeredByNumber),
    accepted_at: new Date().toISOString(),
  };

  const written = await db('call_log')
    .where('twilio_call_sid', parentCallSid)
    .update({
      metadata: db.raw(
        "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{forward_acceptance}', ?::jsonb, true)",
        [JSON.stringify(acceptance)]
      ),
      updated_at: new Date(),
    });
  // Answer speed (call_log.answer_seconds): a separate fail-soft write, so it can never undo the stamp above.
  await stampAnswerSeconds({ parentCallSid, acceptedAt: new Date(acceptance.accepted_at) });
  return written;
}

// The call_log.source column for a new inbound row: the lead source of the dialed number, or nothing
// (an unmapped number leaves the column empty, as before).
function dialedSourceColumn(dialedNumber) {
  const source = inboundCallSource(dialedNumber);
  return source ? { source } : {};
}

// Merge the /voice webhook's rich metadata onto a call_log row the
// /call-status inbound fallback inserted first (see the per-SID advisory
// lock in the /voice handler). Fresh fields win on shared keys — the routing
// values are identical either way — while keys only the fallback wrote
// (e.g. source: 'status_callback') survive as provenance of which endpoint
// created the row. Metadata may arrive as a jsonb object or a legacy string.
// Promise-chaser eligibility, frozen at arrival (Codex #5019 r20/r21): a
// per-call fact, not a time boundary — a dark-period call is never stamped,
// so it can never ring however the gate later toggles, and a stamped call
// keeps ringing across any number of ordinary restarts. Gate off returns
// {}, so it contributes nothing and the insert payload is unchanged from
// before this stamp existed. Read fresh, once, at the exact moment this
// call's own row is built — never re-derived later, so a genuine Twilio
// redelivery (which never re-reaches this code; see the firstDelivery
// claim above) could not overwrite it even if it tried. See
// promise-chaser-bell.js's own docstring for the full rationale, including
// its known limitation: a call_log row created by a recovery path
// (/call-status or /recording-status, when /voice itself never landed) is
// never stamped and never rings — fails closed, and rare.
function promiseChaserEligibilityStamp() {
  const { isEnabled } = require('../config/feature-gates');
  // The same conjunction the sweep checks (codex r6 P1): with either gate off,
  // including GATE_CALL_COMMITMENTS used as a kill switch, no call is stamped,
  // so re-enabling can never alert on calls taken while it was off.
  return isEnabled('promiseChaserBell') && isEnabled('callCommitments') ? { promise_chaser_eligible: true } : {};
}

function foldVoiceMetadata(existingMetadata, freshMetadata) {
  let prior = {};
  if (existingMetadata && typeof existingMetadata === 'object') {
    prior = existingMetadata;
  } else if (typeof existingMetadata === 'string' && existingMetadata) {
    try { prior = JSON.parse(existingMetadata) || {}; } catch { prior = {}; }
  }
  return { ...prior, ...freshMetadata };
}

// Compact, parse-safe capture of Twilio's Marketplace `AddOns` webhook param
// for the call_log metadata audit trail. Parsed object when valid JSON,
// truncated string when not (still evidence of WHAT arrived), null when the
// param is absent entirely.
function parseAddOnsForAudit(addOnsRaw) {
  if (!addOnsRaw) return null;
  try {
    return typeof addOnsRaw === 'string' ? JSON.parse(addOnsRaw) : addOnsRaw;
  } catch {
    return String(addOnsRaw).slice(0, 1000);
  }
}

function metadataHasForwardAcceptance(metadata, { parentCallSid, dialCallSid }) {
  const acceptance = parseJsonObject(metadata).forward_acceptance || {};
  if (acceptance.accepted !== true) return false;
  if (parentCallSid && acceptance.parent_call_sid === parentCallSid) return true;
  return !!(dialCallSid && acceptance.dial_call_sid === dialCallSid);
}

async function wasForwardAccepted({ parentCallSid, dialCallSid }) {
  if (parentCallSid) {
    const parentRow = await db('call_log')
      .where('twilio_call_sid', parentCallSid)
      .select('metadata')
      .first();
    if (metadataHasForwardAcceptance(parentRow?.metadata, { parentCallSid, dialCallSid })) return true;
  }

  if (!dialCallSid) return false;

  const childMatch = await db('call_log')
    .whereRaw("metadata -> 'forward_acceptance' ->> 'dial_call_sid' = ?", [dialCallSid])
    .select('metadata')
    .first();
  return metadataHasForwardAcceptance(childMatch?.metadata, { parentCallSid, dialCallSid });
}

function resolveInboundDialCompletion({ status, duration, forwardAccepted, parentCallEnded = false }) {
  const unanswered = ['no-answer', 'busy', 'failed'].includes(status)
    || (status === 'completed' && !forwardAccepted);
  const shouldRecordVoicemail = unanswered && !parentCallEnded;

  let answeredBy = 'unknown';
  if (status === 'completed' && duration > 0 && forwardAccepted) answeredBy = 'human';
  else if (status === 'no-answer' || status === 'busy' || status === 'canceled') answeredBy = 'missed';
  if (shouldRecordVoicemail) answeredBy = 'voicemail';

  return { shouldRecordVoicemail, answeredBy };
}

function shouldAlertInboundDialFailure({ status, shouldRecordVoicemail, parentCallEnded = false }) {
  // A failed staff-forward leg is not a failed customer call when the same
  // TwiML response deliberately continues into Waves-owned voicemail, or when
  // the inbound caller already hung up during the ring (parentCallEnded).
  if (parentCallEnded && status !== 'failed') return false;
  return isFailureStatus(status) && !shouldRecordVoicemail;
}

// Map the staff number that pressed 1 to a CSR name, for call-scoring
// attribution. Identity/attribution ALWAYS reads the full configured env list
// (never filtered by staff_call_ring pauses) so a paused staff member calling
// in is still recognized as staff.
function resolveCsrName(staffNumber) {
  const e164 = toE164(staffNumber);
  if (!e164) return null;
  return getCsrNumberMap().get(e164) || null;
}

const VOICEMAIL_COMPLETE_ACTION = '/api/webhooks/twilio/voicemail-complete';

// ── Pre-connect caller screen ────────────────────────────────────────────
// Unknown-caller calls arriving with STIR/SHAKEN attestation B (the carrier
// can't vouch the caller owns the displayed number) are the spoofed-number
// robocall population. 60 days of the ground truth captured on this webhook:
// 25% of inbound calls are unknown+B, 67% of those end as dead-air
// voicemails, and only ~2% of lead-producing calls arrive on B. Attestation
// A, C, and MISSING all bypass — most real leads arrive with no attestation
// at all, so absence is NOT suspicion.
//
// With GATE_CALL_PRECONNECT_SCREEN on, qualifying callers must press a key
// before staff phones ring; no key → the Waves voicemail recorder, never a
// bare hangup (a confused human still reaches voicemail; a silent robocall
// voicemail is auto-hidden by the dead-air suppression in the admin call
// log). Gate off = shadow: qualifying calls are stamped
// metadata.preconnect_screen='would_gate' so daily volume is judgeable
// before any caller ever hears the prompt. Lifecycle stamps: 'gated' at the
// challenge, then 'passed' (key pressed) or 'failed' (fell to voicemail).
//
// All-unknown trial (GATE_CALL_SCREEN_ALL_UNKNOWN, owner 2026-11-24 "trial"):
// every unknown caller on any attestation is challenged, except a staff phone,
// a number on a live lead, and a remembered caller
// (services/press1-screen-all-unknown.js). `allUnknownHit` is true only with
// that gate on.
function preconnectScreenDecision({ knownCaller, stirVerstat, gateOn, allUnknownHit = false, smartHit = false }) {
  if (knownCaller) return 'none';
  if (smartHit === 'voicemail') return gateOn ? 'voicemail' : 'none';
  if (!/-B$/.test(String(stirVerstat || '')) && !allUnknownHit && !smartHit) return 'none';
  return gateOn ? 'gate' : 'would_gate';
}

// The call_log.metadata stamps of one first delivery's screen decision.
//  - preconnect_screen: 'would_gate' (shadow, gate off) or 'gated' (challenge
//    issued), later 'passed'/'failed'/'abandoned'. Absent when nothing triggered.
//  - preconnect_screen_all_unknown: 'gated' when the trial challenged the call
//    (not attestation B). The 14-day watch reads these rows.
//  - preconnect_screen_smart + preconnect_screen_reason: 'gated' when Smart Risk
//    Shield challenged the call, or 'voicemail' when GATE_CALL_SCREEN_VOIP_C_VOICEMAIL
//    routed an unknown out-of-area virtual-VoIP + STIR-C caller directly to voicemail.
function preconnectScreenStamps({ screenDecision, allUnknownTrigger, smartTrigger = false, smartReason = null, silentVoicemailRoute = false }) {
  if (screenDecision === 'voicemail') {
    const stamps = { spam_route: 'silent_voicemail', preconnect_screen_smart: 'voicemail' };
    if (smartReason) stamps.preconnect_screen_reason = smartReason;
    return stamps;
  }
  const stamps = {};
  if (screenDecision !== 'none') stamps.preconnect_screen = screenDecision === 'gate' ? 'gated' : 'would_gate';
  if (screenDecision === 'gate') {
    if (allUnknownTrigger) stamps.preconnect_screen_all_unknown = 'gated';
    if (smartTrigger) stamps.preconnect_screen_smart = 'gated';
    if (smartReason && (smartTrigger || smartReason === 'prior_spam')) stamps.preconnect_screen_reason = smartReason;
  }
  if (silentVoicemailRoute) stamps.spam_route = 'silent_voicemail';
  return stamps;
}

// Who the screen may challenge, for a caller with no primary-phone customer
// match on a first (non-re-entry) delivery: attestation B, Smart Risk Shield,
// or the all-unknown trial where B does not already screen. Service-contact
// slot phones (spouse/tenant — the canonical inbound identity set) also bypass
// the screen; checked only when it could change the outcome, so the extra query
// never runs on ordinary calls. A check failure fails OPEN — never challenge
// a caller because Postgres hiccupped.
const NO_SCREEN = Object.freeze({ knownCaller: false, allUnknownTrigger: false });

function screenGateFlags({ redelivery = false } = {}) {
  const gates = require('../config/feature-gates');
  const screenOn = Boolean(gates.isEnabled('callPreconnectScreen'));
  const trialOn = screenOn && gates.callScreenAllUnknownLive();
  const smartOn = screenOn && gates.callScreenSmartSignalsLive();
  const extraOn = smartOn && !trialOn && !redelivery;
  const voipLookupOn = extraOn && gates.callScreenVoipLookupLive();
  const voipCVoicemailOn = extraOn && gates.callScreenVoipCVoicemailLive();
  return { screenOn, trialOn, smartOn, voipLookupOn, voipCVoicemailOn };
}

// Replay a stored trial or smart challenge/voicemail route on a Twilio redelivery
// before the customer match and screen reads, so one call never gets two answers
// or runs a paid lookup twice. Fails open on error.
async function replayStoredScreenChallenge({ owned, callSid, screenReentry, langReentry, silentVoicemailRoute }) {
  const noReplay = { replayedTrial: false, replayedSmart: false, smartReason: null };
  if ([owned, !callSid, screenReentry, langReentry, silentVoicemailRoute].some(Boolean)) return noReplay;
  const { trialOn, smartOn } = screenGateFlags();
  if (trialOn) {
    const trial = await press1ScreenAllUnknown.storedTrialDecision(callSid, { withReason: true });
    if (trial === true || (trial && trial.gated)) {
      return { replayedTrial: true, replayedSmart: false, smartReason: trial.reason || null };
    }
  }
  if (!smartOn) return noReplay;
  const smart = await callSmartScreen.storedSmartDecision(callSid);
  return {
    replayedTrial: false,
    replayedSmart: smart.routeVoicemail ? 'voicemail' : Boolean(smart.gated),
    smartReason: smart.reason || null,
  };
}

// The customer-slot check. With the all-unknown trial or Smart Shield on it
// sits in front of most unknown calls, so it gets the bounded read (a timeout
// counts as known). A failure counts as known too: never challenge on a broken read.
async function screenKnownCaller(from, useBounded) {
  try {
    return useBounded
      ? await press1ScreenAllUnknown.knownCallerWithinLimit(from)
      : await voiceKnownCallerPhoneExists(db, from);
  } catch (err) {
    // A code only: a Knex error echoes the bound values, here the caller's number.
    logger.warn(`[preconnect-screen] known-caller check failed (failing open, no challenge): ${err?.code || err?.name || 'error'}`);
    return true;
  }
}

function smartCandidateResult(smart) {
  if (smart.bypassed) return { ...NO_SCREEN, knownCaller: true };
  if (smart.routeVoicemail) {
    return { knownCaller: false, allUnknownTrigger: false, smartTrigger: 'voicemail', smartReason: smart.reason };
  }
  if (smart.hit) return { knownCaller: false, allUnknownTrigger: false, smartTrigger: true, smartReason: smart.reason };
  if (smart.reason === 'prior_spam') return { knownCaller: false, allUnknownTrigger: false, smartReason: 'prior_spam' };
  return null;
}

function trialCandidateResult(trialRes) {
  const hit = Boolean(trialRes && typeof trialRes === 'object' ? trialRes.hit : trialRes);
  const priorSpam = Boolean(trialRes && typeof trialRes === 'object' && trialRes.priorSpam);
  return priorSpam
    ? { knownCaller: false, allUnknownTrigger: hit, smartReason: 'prior_spam' }
    : { knownCaller: false, allUnknownTrigger: hit };
}

async function screenCandidate(from, stirVerstat, opts = {}) {
  const redelivery = Boolean(opts.redelivery);
  const { trialOn, smartOn, voipLookupOn, voipCVoicemailOn } = screenGateFlags({ redelivery });
  const attestationB = /-B$/.test(String(stirVerstat || ''));
  if (!attestationB && (redelivery || !(trialOn || smartOn))) return NO_SCREEN;
  if (await screenKnownCaller(from, trialOn || smartOn)) return { ...NO_SCREEN, knownCaller: true };
  if (smartOn) {
    const smart = await callSmartScreen.evaluateSmartScreen({
      from, to: opts.to, callSid: opts.callSid, attestationB, stirVerstat,
      voipLookupOn, voipCVoicemailOn, bypassOnly: redelivery,
    });
    const outcome = smartCandidateResult(smart);
    if (outcome) return outcome;
  }
  const trialRes = trialOn && !redelivery && !attestationB
    && await press1ScreenAllUnknown.screenAllUnknownHit(from, { withReason: true });
  return trialCandidateResult(trialRes);
}

// Press-1 prompt words. The end of the first prompt lives in ONE constant so
// it can be swapped later (owner 2026-11-20 is choosing between endings).
const PRECONNECT_PROMPT_END = 'To help us stop spam calls, please press 1 to reach our office.';
const PRECONNECT_SECOND_TRY = 'This is a recording. To reach our office, press any key, or stay on the line to leave a message.';

// Opening line for the line the caller dialed. A spoke site speaks its own
// brand (spokenName), never "Waves in <town>"; a location or GBP line speaks
// Waves plus its town (spokenTown); everything else is plain "Waves".
function preconnectOpening(numberConfig) {
  if (numberConfig?.spokenName) return `Thanks for calling ${numberConfig.spokenName}.`;
  if (numberConfig?.spokenTown) return `Thanks for calling Waves in ${numberConfig.spokenTown}.`;
  return 'Thanks for calling Waves.';
}

// Pass/fail re-enter THIS route via query params (?screened=1 / ?screenfail=1)
// so the normal routing, idempotency claim, and voicemail flows are reused
// verbatim — no new public webhook route exists.
// Words: owner 2026-11-20 (DTMF-only) & owner 2026-12-14 (GATE_CALL_SCREEN_VOICE_KEY).
// Spoke-site lines never say "Waves in" a town (they say the site's own name).
// Gate off = byte-identical DTMF-only TwiML.
function buildPreconnectChallengeTwiML(numberConfig = null, { voiceKey = false } = {}) {
  if (voiceKey) {
    return callScreenVoiceKey.buildVoiceKeyChallengeTwiML({
      opening: preconnectOpening(numberConfig),
      sayVoice: SAY_VOICE,
    });
  }
  const twiml = new VoiceResponse();
  const gatherOpts = {
    input: 'dtmf',
    numDigits: 1,
    timeout: 6,
    // '#' is Twilio's default finish key: pressed alone it ends the Gather
    // with no digits, so the caller falls through toward voicemail. The
    // second try says "press any key", so '#' must count as a key too.
    finishOnKey: '',
    action: '/api/webhooks/twilio/voice?screened=1',
    method: 'POST',
  };
  twiml
    .gather(gatherOpts)
    .say({ voice: SAY_VOICE }, `${preconnectOpening(numberConfig)} ${PRECONNECT_PROMPT_END}`);
  twiml
    .gather(gatherOpts)
    .say({ voice: SAY_VOICE }, PRECONNECT_SECOND_TRY);
  twiml.redirect({ method: 'POST' }, '/api/webhooks/twilio/voice?screenfail=1');
  return twiml.toString();
}

async function stampPreconnectScreen(callSid, value, extra = null) {
  try {
    const row = await db('call_log')
      .where('twilio_call_sid', callSid)
      .orderBy('created_at', 'desc')
      .first('id');
    if (!row) return;
    const patch = { ...(value ? { preconnect_screen: value } : {}), ...(extra || {}) };
    const metadataExpr = extra
      ? db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)])
      : db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{preconnect_screen}', ?::jsonb, true)", [JSON.stringify(value)]);
    await db('call_log').where({ id: row.id }).update({ metadata: metadataExpr, updated_at: new Date() });
  } catch (err) {
    logger.warn(`[preconnect-screen] stamp '${value || 'meta'}' failed for ${maskSid(callSid)}: ${err.message}`);
  }
}

// Why the default greeting is short (2026-09-23 audit): after the 30s staff
// ring, a caller heard the 21s recorded greeting plus a spoken sentence
// before the beep — about 55s in all — and 17 of 20 inbound voicemail-path
// callers that week hung up first (Twilio holds no recording for any of
// them). The short greeting keeps the recorded script's substance (name,
// number, quick message) in about 8 seconds. It deliberately makes NO
// text-back promise: the voicemail lead text (GATE_VOICEMAIL_LEAD_SMS) only
// fires from call-recording-processor after a recording exists, so a caller
// who hangs up during the greeting would never get one.
// WAVES_VOICEMAIL_GREETING=recorded restores the asset (WAVES_VOICEMAIL_URL);
// re-record it at ~8s to keep the brand voice AND the short wait.
const DEFAULT_VOICEMAIL_ASSET = 'https://jet-wolverine-3713.twil.io/assets/waves-voicemail.mp3';
// Owner 2026-12-06: 21 words (~8s) asking for name, street address, and need
// (no false "with another customer" after hours; no quote promise to termite,
// WDO, or commercial callers; spoke lines keep their own brand name).
const VOICEMAIL_SHORT_BODY = "Leave your name, street address, and what you need. We'll get right back to you.";
const VOICEMAIL_SHORT_GREETING = `Thanks for calling Waves Pest Control. ${VOICEMAIL_SHORT_BODY}`;
function voicemailGreetingMode() {
  return String(process.env.WAVES_VOICEMAIL_GREETING || 'short').trim().toLowerCase() === 'recorded' ? 'recorded' : 'short';
}

function spokeVoicemailBrand(numberConfig = null) {
  const name = numberConfig && typeof numberConfig.spokenName === 'string' ? numberConfig.spokenName.trim() : '';
  return name || null;
}

// Spoke-site lines speak their own brand name on voicemail too (owner ruling
// 2026-11-20/11-29: never "Waves Pest Control" on a spoke line). Waves lines
// keep the existing Waves Pest Control wording unchanged.
function voicemailShortGreeting(numberConfig = null) {
  const brand = spokeVoicemailBrand(numberConfig);
  return brand ? `Thanks for calling ${brand}. ${VOICEMAIL_SHORT_BODY}` : VOICEMAIL_SHORT_GREETING;
}

function numberConfigForWebhook(req, fallback = null) {
  const fallbackPhone = typeof fallback === 'string'
    ? fallback
    : (fallback && typeof fallback === 'object' ? fallback.to_phone : null);
  const raw = (req && req.body && (req.body.To || req.body.Called)) || fallbackPhone || null;
  if (!raw) return null;
  return TWILIO_NUMBERS.findByNumber(toE164(raw) || raw);
}

function appendVoicemailRecording(twiml, { language = null, numberConfig = null } = {}) {
  const isSpokeBrand = Boolean(spokeVoicemailBrand(numberConfig));
  if (/^es/i.test(String(language || ''))) {
    // Spanish failover (GATE_VOICE_SPANISH_MENU): a caller who chose Spanish
    // never hears English voicemail. The asset is optional — without it the
    // Spanish <Say> alone precedes the recorder.
    const spanishAudio = process.env.WAVES_VOICEMAIL_URL_ES;
    if (spanishAudio) twiml.play(spanishAudio);
    twiml.say(SPANISH_SAY, 'Su mensaje será grabado y transcrito.');
  } else if (voicemailGreetingMode() === 'recorded' && !isSpokeBrand) {
    // The recorded brand greeting (21s) names Waves Pest Control, so it plays
    // on Waves lines only — spoke lines always use their own brand TTS below.
    twiml.play(process.env.WAVES_VOICEMAIL_URL || DEFAULT_VOICEMAIL_ASSET);
  } else {
    twiml.say({ voice: SAY_VOICE }, voicemailShortGreeting(numberConfig));
  }
  twiml.record({
    maxLength: 120,
    action: VOICEMAIL_COMPLETE_ACTION,
    method: 'POST',
    // No Twilio built-in transcription (owner 2026-11-24): it bills per
    // minute on every voicemail and filled a row 7 times in 90 days; the
    // recording processor transcribes every recording itself. The
    // /transcription route below stays for callbacks still in flight.
    playBeep: true,
    recordingStatusCallback: '/api/webhooks/twilio/recording-status',
    recordingStatusCallbackEvent: 'completed',
  });
}

function queueVoiceMessageSync(callSid) {
  if (!callSid) return;
  // Intentional fire-and-forget, but catch/log so a sync failure never becomes an
  // unhandled rejection (AGENTS.md floating-promise rule). Promise.resolve()
  // tolerates a sync/void return from the helper (e.g. in tests).
  Promise.resolve(syncVoiceMessageForCall(callSid)).catch((err) =>
    logger.warn(`[voice] voice message sync failed for ${maskSid(callSid)}: ${err.message}`));
}

const AGENT_FALLBACK_ACTION = '/api/webhooks/twilio/agent-fallback';
const RELAY_COMPLETE_ACTION = '/api/webhooks/twilio/relay-complete';
/**
 * Sandy PR 2A: the relay ended with reason 'transfer' — hand the caller to
 * the staff simul-ring. The outcome stamp is idempotent (the tool already
 * wrote ai_transferred with the packet; this covers a packet write that
 * never landed — still terminal for the socket's reconcile). No summary and
 * no id ride the URL; the whisper is read from the row after press-1. A
 * sandbox call (?sandbox=1) never rings staff: the transfer is on its own
 * row already, the leg simply ends. No staff numbers ⇒ voicemail, never a
 * stranded caller.
 */
async function appendRelayTransfer(req, twiml, callSid, handoff = {}, recoveryFallback = null) {
  if ((req.query || {}).sandbox === '1') {
    logger.info(`[relay-complete] sandbox transfer for ${maskSid(callSid)} — hanging up (no staff ring on the sandbox)`);
    twiml.hangup();
    return 'hangup';
  }
  // The frame names the socket's claim owner (owner-bound writes below).
  const owner = typeof handoff.owner === 'string' && handoff.owner ? handoff.owner.slice(0, 128) : null;
  // The one voicemail stamp every fallback on this callback takes: owner +
  // eligible-state fenced, so a reconnect that took the row meanwhile keeps
  // its own reconcile (hook / codex r3 P1).
  const ringClaim = recoveryFallback ? require('crypto').randomUUID() : null;
  const transferRow = (ownRingClaim = null) => {
    const q = db('call_log').where('twilio_call_sid', callSid);
    return recoveryFallback ? require('../services/voice-agent/relay-recovery').fallbackFence(q, { ...recoveryFallback, ringClaim: ownRingClaim }) : q;
  };
  const stampTransferVoicemail = () => transferRow(ringClaim)
    .whereRaw("((metadata->>'relay_session_claim_owner') IS NULL OR (metadata->>'relay_session_claim_owner') = ?)", [owner])
    .where((q) => q.whereNull('call_outcome').orWhere('call_outcome', 'ai_transferred'))
    .update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() });
  if (callSid) {
    // ONE staff ring per call, claimed atomically: Twilio may retry this
    // action callback, and every retry would otherwise render a fresh
    // <Dial> (hook P1). The claim stamps metadata.relay_transfer_ring_at
    // and, in the same statement, the ai_transferred outcome when the row
    // is not already terminal (the tool normally wrote it; this covers a
    // packet write that never landed). 0 rows = already rung ⇒ a bare
    // terminal response. BOUNDED: a stalled pool may never hold the TwiML
    // past Twilio's webhook timeout (codex r1 P1) — and a claim that did not
    // CONFIRM (timeout / error) falls to voicemail, never to a ring that a
    // retry could duplicate (hook P1): the one-ring guarantee needs a
    // durable claim, and voicemail is the non-duplicating fallback every
    // other relay failure already takes.
    const { RELAY_TERMINAL_OUTCOMES } = require('../services/voice-agent/relay-protocol');
    // OWNER-BOUND (hook P1): the frame names the socket's claim owner; a
    // row now owned by a reconnect (or claimed while this frame says
    // unclaimed) matches 0 rows, so a superseded socket cannot ring staff.
    const claimPromise = transferRow()
        .whereRaw("COALESCE(metadata->>'relay_transfer_ring_at', '') = ''")
        .whereRaw("((metadata->>'relay_session_claim_owner') IS NULL OR (metadata->>'relay_session_claim_owner') = ?)", [owner])
        // A row already sent to voicemail (the fallback below, or a failed
        // session) is never rung: a Twilio retry after that fallback would
        // otherwise match again and Dial staff over the recorder (codex r4 P1).
        .where((q) => q.whereNull('call_outcome').orWhereNotIn('call_outcome', ['voicemail', 'relay_failed']))
        .update({
          call_outcome: db.raw('CASE WHEN call_outcome IS NULL OR call_outcome NOT IN (?, ?, ?) THEN ? ELSE call_outcome END', [...RELAY_TERMINAL_OUTCOMES, 'ai_transferred']),
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('relay_transfer_ring_at', ?::text) || ?::jsonb", [new Date().toISOString(), JSON.stringify(ringClaim ? { relay_transfer_ring_claim: ringClaim } : {})]),
          updated_at: new Date(),
        })
        .catch((err) => { logger.warn(`[relay-complete] transfer ring claim failed for ${maskSid(callSid)}: ${err.message}`); return 'error'; });
    const claimed = await withDeadline(claimPromise, STAMP_DEADLINE_MS, 'timeout');
    if (claimed === 0) {
      logger.warn(`[relay-complete] transfer ring already claimed for ${maskSid(callSid)} — retry gets a bare response`);
      return 'bare';
    }
    if (!(Number(claimed) > 0)) {
      // The recorder's action is /voicemail-complete, which never
      // re-classifies: stamp voicemail here (bounded, best-effort) so a
      // transfer that reached nobody is not reported as a success (codex r2 P1).
      logger.error(`[relay-complete] transfer ring claim ${claimed} for ${maskSid(callSid)} — voicemail instead of an unconfirmed ring`);
      const stamped = await withDeadline(
        stampTransferVoicemail().catch((err) => logger.warn(`[relay-complete] unconfirmed-ring voicemail stamp failed for ${maskSid(callSid)}: ${err.message}`)),
        STAMP_DEADLINE_MS,
      );
      // The deadline does not cancel the queued claim (codex r6 P1): if it
      // lands later — the row then reads ai_transferred + ring claimed while
      // the caller is in voicemail — re-stamp voicemail when it does
      // (detached, same fence; the claim's CASE keeps an already-landed
      // voicemail, and the claim itself skips voicemail rows).
      if (claimed === 'timeout') {
        void claimPromise
          .then((rows) => (Number(rows) > 0 ? stampTransferVoicemail() : 0))
          .then((rows) => { if (Number(rows) > 0) logger.warn(`[relay-complete] late ring claim for ${maskSid(callSid)} re-stamped as voicemail`); })
          .catch((err) => logger.warn(`[relay-complete] late-claim voicemail re-stamp failed for ${maskSid(callSid)}: ${err.message}`));
      }
      if (recoveryFallback && !(Number(stamped) > 0)) return stamped == null ? 'unconfirmed' : 'bare';
      queueVoiceMessageSync(callSid);
      appendVoicemailRecording(twiml, { language: relayCompleteLanguage(req), numberConfig: numberConfigForWebhook(req) });
      return 'voicemail';
    }
  }
  const forwardNumbers = await getActiveForwardNumbers(db);
  if (forwardNumbers.length === 0) {
    // The recorder's action is /voicemail-complete, so /call-complete never
    // runs to re-classify this call: stamp voicemail here, exactly as the
    // relay-failure path does, or it reports as transferred to nobody.
    logger.error(`[relay-complete] transfer for ${maskSid(callSid)} but no staff forward numbers configured — voicemail`);
    if (callSid) {
      // Bounded like every other stamp on this callback: a stalled pool must
      // not hold the voicemail TwiML past Twilio's timeout (hook P1).
      const stamped = await withDeadline(
        stampTransferVoicemail().catch((err) => logger.warn(`[relay-complete] no-staff voicemail stamp failed for ${maskSid(callSid)}: ${err.message}`)),
        STAMP_DEADLINE_MS,
      );
      if (recoveryFallback && !(Number(stamped) > 0)) return stamped == null ? 'unconfirmed' : 'bare';
      queueVoiceMessageSync(callSid);
    }
    appendVoicemailRecording(twiml, { language: relayCompleteLanguage(req), numberConfig: numberConfigForWebhook(req) });
    return 'voicemail';
  }
  appendStaffRingDial(twiml, forwardNumbers, 30, { language: relayCompleteLanguage(req) });
  return 'ring';
}

/** A call_log row that went through a Sandy transfer: the packet, the ring claim, or the outcome. */
function isTransferredRow(row) {
  if (!row) return false;
  const meta = parseJsonObject(row.metadata);
  return Boolean((meta.relay_handoff && typeof meta.relay_handoff === 'object') || meta.relay_transfer_ring_at)
    || row.call_outcome === 'ai_transferred';
}

/** The relay end frame's HandoffData: a JSON object string, or nothing. Never throws. */
function parseHandoffData(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
// The production relay profile (STT / turn-taking tuning attributes + the
// telemetry <Parameter>s). relay-profiles is the only chooser; every relay
// leg spreads this in. Unset ⇒ {} ⇒ byte-identical TwiML.
function activeRelayTwiMLOptions(opts) {
  return require('../services/voice-agent/relay-profiles').activeRelayTwiMLOptions(opts);
}

// ── Spanish language vestibule (GATE_VOICE_SPANISH_MENU) ───────────────────
// ONE implementation of the language-selection TwiML, used by every inbound
// execution mode that can ultimately answer a customer (the staff-ring path
// and the AI-answers-first path). The existing greeting <Play> sits INSIDE
// the <Gather> so the key window overlaps audio the caller was already going
// to hear; the one Spanish sentence follows it; `timeout` (which Twilio
// starts only AFTER nested verbs finish) is short. A key press during
// playback submits immediately. No key ⇒ the Gather falls through to the
// next verb — exactly today's TwiML (actionOnEmptyResult stays false, so the
// action is never hit on a timeout). Any key ⇒ Twilio POSTs Digits to
// /voice?lang=menu; only '2' selects Spanish (see the contract in /voice).
const LANGUAGE_MENU_ACTION = '/api/webhooks/twilio/voice?lang=menu';
const LANGUAGE_MENU_TIMEOUT_SEC = 1;
const SPANISH_MENU_PROMPT = 'Para español, oprima dos.';
const SPANISH_SAY_VOICE = process.env.TWILIO_SAY_VOICE_ES || 'Polly.Lupe-Neural';
const SPANISH_SAY = { language: 'es-US', voice: SPANISH_SAY_VOICE };

// Whether THIS call may be offered the vestibule. Every leg of the decision
// fails closed: gate on, owner switch on, a REACHABLE relay (Spanish is a
// relay session — a dial-kind agent cannot run it), and never on a
// re-entry (the menu is offered once per call).
function languageVestibule({ routingConfig, handoffKind, reentry }) {
  if (reentry) return null;
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('voiceSpanishMenu')) return null;
  if (!routingConfig || routingConfig.spanishMenuEnabled !== true) return null;
  if (handoffKind !== 'relay' && handoffKind !== 'gpt_live') return null;
  return { relayUrl: String(routingConfig.agentEndpoint || '').trim(), voice: routingConfig.spanishVoice || null };
}

// Append the greeting to `twiml`: bare <Play> when no vestibule (byte-identical
// to before), else the greeting + Spanish sentence inside the one <Gather>.
// `greetingUrl` null (the answers-first relay path has no greeting MP3 — the
// relay welcomeGreeting is its disclosure) renders the Gather with only the
// Spanish sentence.
// The greeting MP3 = the FL §934.03 recording / transcription / AI-processing
// disclosure (see the /voice handler). One resolver so every path that
// transcribes a caller — including the sandbox — plays the same asset.
function wavesGreetingUrl() {
  return process.env.WAVES_GREETING_URL
    || 'https://jet-wolverine-3713.twil.io/assets/ElevenLabs_2025-09-20T05_54_14_Veda%20Sky%20-%20Customer%20Care%20Agent_pvc_sp114_s58_sb72_se89_b_m2.mp3';
}

function appendLanguageVestibule(twiml, { greetingUrl, vestibule }) {
  if (!vestibule) {
    if (greetingUrl) twiml.play(greetingUrl);
    return false;
  }
  const gather = twiml.gather({
    input: 'dtmf',
    numDigits: 1,
    timeout: LANGUAGE_MENU_TIMEOUT_SEC,
    action: LANGUAGE_MENU_ACTION,
    method: 'POST',
  });
  if (greetingUrl) gather.play(greetingUrl);
  gather.say(SPANISH_SAY, SPANISH_MENU_PROMPT);
  return true;
}

// The relay TwiML is a hand-built XML string (relay-protocol), so the
// answers-first relay path splices the vestibule in through the SAME builder
// (a throwaway VoiceResponse rendered and unwrapped) — never a second copy of
// the Gather markup.
function vestibuleInnerXml({ greetingUrl, vestibule }) {
  const tmp = new VoiceResponse();
  appendLanguageVestibule(tmp, { greetingUrl, vestibule }); // bare <Play> when no vestibule
  return tmp.toString().replace(/^<\?xml[^>]*\?>/, '').replace(/^<Response>/, '').replace(/<\/Response>$/, '').replace(/^<Response\/>$/, '');
}

// Spanish relay leg for a caller who pressed 2: the SAME Sandy relay session
// in es-US (Spanish greeting = the §934.03 + automated-assistant disclosure,
// non-interruptible; Twilio's default es-US voice unless the owner set one;
// <Parameter lang=es> rides into the setup frame → RelayConversation.language).
// The selection ALSO rides the signed <Connect action> URL (?lang=es) so the
// failover voicemail is deterministically Spanish — Twilio's signature covers
// the query string, and no best-effort DB stamp sits on that path.
const RELAY_COMPLETE_ACTION_ES = `${RELAY_COMPLETE_ACTION}?lang=es`;
function relayCompleteLanguage(req) {
  return req && req.query && req.query.lang === 'es' ? 'es' : null;
}
// Resolved ONCE per call so the row stamp and the rendered TwiML agree.
function spanishRelayOptions() {
  const { SPANISH_LANGUAGE } = require('../services/voice-agent/relay-protocol');
  // An English-only recognizer profile (Deepgram Flux) is dropped for this
  // leg — the leg runs untuned rather than fail setup (codex r10 P1).
  return activeRelayTwiMLOptions({ language: SPANISH_LANGUAGE });
}
function buildSpanishRelayTwiML({ vestibule, callSid, relayOpts = spanishRelayOptions() }) {
  const { buildRelayTwiML, spanishWelcomeGreeting, SPANISH_LANGUAGE } = require('../services/voice-agent/relay-protocol');
  return buildRelayTwiML({
    wsUrl: vestibule.relayUrl,
    callSid,
    action: RELAY_COMPLETE_ACTION_ES,
    language: SPANISH_LANGUAGE,
    voice: vestibule.voice || null,
    welcomeGreeting: spanishWelcomeGreeting(),
    ...relayOpts,
    parameters: { lang: 'es' },
  });
}

// Best-effort audit writes on the live routing path must never hold the
// TwiML: a stalled query (held row lock) is bounded and routing continues.
// `.catch` alone handles rejection, not a query that never settles.
const STAMP_DEADLINE_MS = 1500;
function withDeadline(promise, ms = STAMP_DEADLINE_MS, fallback = null) {
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), deadline]).finally(() => clearTimeout(timer));
}

// A non-2 key on the language menu RE-PLAYS the greeting (hook P0): any DTMF
// interrupts the greeting nested in the <Gather>, and that greeting IS the FL
// §934.03 disclosure — the English continuation then reaches a RECORDED staff
// leg, so the disclosure must be heard uninterrupted first. Twilio does not
// report whether the nested <Play> completed, so the replay is unconditional.
// Only the press-2 branch may skip it: the Spanish relay carries its own
// non-interruptible disclosure. (Cost: a wrong-key caller hears the greeting
// twice — the price of a complete disclosure, not an oversight.)
// The Gather action contract: only an exact '2' selects Spanish. Anything
// else (other digit, '*', '#', multi-char, missing, malformed) = English
// continuation, and the continuation never re-offers the vestibule.
function spanishSelected(reqBody) {
  const digits = reqBody && reqBody.Digits;
  if (typeof digits !== 'string' && typeof digits !== 'number') return false; // arrays/objects never select
  return String(digits).trim() === '2';
}

// Classify how the configured agent endpoint is reachable, so the live-routing
// paths emit the right TwiML and never strand a call:
//   'relay'          → our ConversationRelay WebSocket agent (agentEndpoint is a
//                      wss:// URL) AND the relay ws server ACTUALLY attached
//                      (isRelayAttached — reflects VOICE_RELAY_ENABLED +
//                      ANTHROPIC_API_KEY + VOICE_RELAY_WS_SECRET + deps loaded).
//                      Handed off via <Connect><ConversationRelay>, NOT <Dial>.
//   'relay_disabled' → a wss:// endpoint is configured but the relay ws server
//                      did NOT attach → treat as no reachable agent (caller stays
//                      on the normal human/voicemail flow; never dial a wss URL).
//   'dial'           → a PSTN number or SIP URI agent → <Dial> handoff.
//   'none'           → no endpoint configured.
//
// A ws/wss endpoint that isn't a VALID relay target (wrong scheme, wrong path)
// classifies as 'relay_disabled' — never 'dial' (can't dial a ws URL) and never
// 'relay' — so a misconfigured endpoint falls through to voicemail rather than
// emitting <Connect><ConversationRelay> to a dead/insecure socket.
// Hostnames the relay is allowed to live on. The DB-configured `agentEndpoint`
// is operator-supplied, and buildRelayTwiML appends VOICE_RELAY_WS_SECRET to it
// — so a typo'd or malicious host (e.g. wss://attacker.example/ws/voice-agent)
// must NOT be trusted, or it would leak the secret and hand the call off-site.
// Trust only this portal's own public origin (PUBLIC_PORTAL_URL / PORTAL_URL /
// RAILWAY_PUBLIC_DOMAIN) plus loopback for local dev.
function gptLiveProductionConfigured() {
  const gates = require('../config/feature-gates');
  return Boolean(gates.voiceGptLiveProductionLive?.()) && Boolean(process.env.OPENAI_API_KEY);
}
function agentHandoffKind(config) {
  return classifyAgentEndpoint(config, {
    relayAttached: isRelayAttached(),
    gptLiveReady: gptLiveProductionConfigured(),
    relayPath: RELAY_WS_PATH,
  });
}

// Hand the live call to a DIAL-reachable AI voice agent (PSTN number or SIP
// URI). ConversationRelay (wss://) agents are handed off at the call site via
// buildRelayTwiML — never here — so this guards against ever dialing a wss URL
// as a phone number. Returns true when a <Dial> handoff was appended.
//
// FAIL-OPEN BY CONSTRUCTION: the <Dial> carries a short `timeout` and an
// `action` callback (/agent-fallback). If the agent endpoint does not answer
// (no-answer/busy/failed), Twilio invokes the action and the caller drops to
// the Waves voicemail — never dead air, never a trapped call.
function appendAgentHandoff(twiml, config, opts = {}) {
  const endpoint = String(config?.agentEndpoint || '').trim();
  // A wss:// (ConversationRelay) endpoint cannot be dialed; the call site emits
  // <Connect><ConversationRelay> instead. Guard so a stray call never tries.
  if (!endpoint || /^wss?:\/\//i.test(endpoint)) return false;
  const dialOpts = {
    answerOnBridge: true,
    timeout: Math.max(5, Number(config?.agentTimeoutSec) || 10),
    action: AGENT_FALLBACK_ACTION,
    method: 'POST',
  };
  // Pass the original caller's number through as the caller ID so the agent —
  // and the lead it captures — see the real customer, not the Waves line that
  // dialed out. Only set when we have it; otherwise Twilio uses the dialing
  // number and the agent confirms the callback number verbally (prompt does).
  // Only pass a real phone as the Dial callerId — a blocked/anonymous From would
  // come back from toE164 unchanged and an invalid callerId can fail the agent
  // Dial; omit it so Twilio uses the default caller ID instead.
  const callerId = toE164(opts.callerId || '');
  if (isLikelyE164(callerId)) dialOpts.callerId = callerId;
  const dial = twiml.dial(dialOpts);
  if (/^sips?:/i.test(endpoint)) dial.sip(endpoint);
  else dial.number(endpoint);
  return true;
}

const internalForwardGuards = createInternalForwardGuards({ db, VoiceResponse, sayVoice: SAY_VOICE, maskSid });
const { rejectedInternalForwardSids } = internalForwardGuards;

function rejectInternalForwardCallback(req, res, next) {
  return internalForwardGuards.rejectInternalForwardCallback(req, res, next);
}

function skipInternalForwardCallbackStatus(req, res, next) {
  return internalForwardGuards.skipInternalForwardCallbackStatus(req, res, next);
}

function requireSignedVoiceKeyCallback(req, res, next) {
  if (req.query?.attempt === undefined && req.query?.disclosed === undefined) return next();
  if (gptLiveRequestSigned(req)) return next();
  logger.warn(`[preconnect-screen] unsigned or invalid Twilio signature on Voice+Key callback — refused (${maskSid(req.body?.CallSid)})`);
  return res.status(403).type('text/plain').send('Forbidden');
}

router.use('/voice', requireSignedVoiceKeyCallback);
router.use('/voice', rejectInternalForwardCallback);

// =========================================================================
// POST /api/webhooks/twilio/voice — Inbound voice call webhook
//
// Twilio hits this when a call comes in to any Waves number.
// We answer, enable recording, and log the call.
// =========================================================================
router.post('/voice', async (req, res) => {
  // Whether THIS delivery took the dedupe ledger row (see /sms for rationale).
  let claimOwned = false;
  // Flipped true once the call_log row (insert-or-enrich under the per-SID
  // lock below) has committed, after which we must not release the claim on error.
  let callLogged = false;
  try {
    // The staff-only tech voice line answers on its own route (/tech-voice).
    // Reaching /voice means the number's voice URL is wrong: refuse it first,
    // before the voice gate's notice, the dedupe claim or the spam screen can
    // answer it, and before anything rings, records or logs it as a customer
    // call. A bare <Reject> is never billed.
    if (TWILIO_NUMBERS.isTechVoiceLine(toE164(req.body.To))) {
      logger.warn(`[voice] tech voice line reached /voice — check its Twilio voice URL (${maskSid(req.body.CallSid)})`);
      const rejectTwiml = new VoiceResponse();
      rejectTwiml.reject();
      return res.type('text/xml').send(rejectTwiml.toString());
    }
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('twilioVoice')) {
      logger.info(`[GATE BLOCKED] Voice call from ${maskPhone(req.body.From)} (gate: twilioVoice)`);
      return res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="${SAY_VOICE}">Thank you for calling Waves Pest Control. Please call back during business hours or text us at 941-318-7612.</Say></Response>`);
    }

    const { From, To, CallSid, CallStatus, Direction } = req.body;

    // ── Idempotency claim (must run before spam-block + all side-effects) ──
    // Twilio can redeliver the same CallSid. Claim it first so a redelivery
    // does not duplicate the call_log row, touchpoint, paid Lookup, OR the
    // spam-block audit write (RED audit R1). Unlike /sms we don't short-circuit
    // — the call still needs routing TwiML — so `firstDelivery` gates the
    // side-effecting work instead. Fails open (processable but not owned);
    // only an owner releases the claim on error.
    const voiceClaim = await tryClaimInboundWebhook(CallSid, 'voice');
    const firstDelivery = voiceClaim.processable;
    claimOwned = voiceClaim.owned;

    // ── Spam block (must run before any other routing) ──
    // Runs on every delivery so routing stays correct, but only records the
    // blocked-attempt audit row on the first delivery (recordAttempt).
    const { checkInboundBlock } = require('../middleware/spam-block');
    const blockResult = await checkInboundBlock({
      from: From, to: To, channel: 'voice', twilioSid: CallSid, addOns: req.body.AddOns,
      // Blocked calls return TwiML before the call_log insert below ever
      // runs, so their spam evidence must ride the blocked_call_attempts
      // audit row instead — same fields the allowed path stores in metadata.
      signals: { stir_verstat: req.body.StirVerstat || null, addons: parseAddOnsForAudit(req.body.AddOns) },
      recordAttempt: firstDelivery,
    });
    if (blockResult.blocked) return res.type('text/xml').send(blockResult.twiml);

    const numberConfig = TWILIO_NUMBERS.findByNumber(To);

    // Pre-connect screen re-entries. The challenge TwiML comes back to this
    // same route with ?screened=1 (a key was pressed) or ?screenfail=1 (both
    // Gathers timed out); they are never a first delivery, so the insert and
    // stamp below don't double-fire.
    const screenReentry = req.query.screened === '1'
      ? 'passed'
      : (req.query.screenfail === '1' ? 'failed' : null);
    // Language-vestibule re-entry (?lang=menu): Twilio POSTed a key press from
    // the <Gather>. Never a first delivery, never re-screened, never re-offered
    // the menu. Only an exact '2' selects Spanish; anything else continues in
    // English exactly as the Gather timeout would have.
    const langReentry = req.query.lang === 'menu';
    const spanishChosen = langReentry && spanishSelected(req.body);

    const silentVoicemailRoute = isSilentVoicemailRoute(blockResult, screenReentry, langReentry);

    // Replays any stored trial/smart challenge on redelivery before customer lookup.
    const replayedScreen = await replayStoredScreenChallenge({
      owned: voiceClaim.owned, callSid: CallSid, screenReentry, langReentry, silentVoicemailRoute,
    });
    const replayedAnyChallenge = replayedScreen.replayedTrial || replayedScreen.replayedSmart;

    // Single customer match links call_log; 2+ matches still bypass screening.
    const customerPhoneMatches = replayedAnyChallenge ? [] : await findCustomerPhoneMatches(db, From);
    const { customer, linkStamp } = await ringingCaller(From, customerPhoneMatches);

    let knownCaller = customerPhoneMatches.length > 0;
    let allUnknownTrigger = replayedScreen.replayedTrial;
    let smartTrigger = replayedScreen.replayedSmart;
    let smartReason = replayedScreen.smartReason;
    const screenSkip = silentVoicemailRoute || Boolean(screenReentry) || langReentry;
    if (!screenSkip && !knownCaller && !allUnknownTrigger && !smartTrigger) {
      ({ knownCaller, allUnknownTrigger, smartTrigger = false, smartReason = null } = await screenCandidate(
        From, req.body.StirVerstat, { to: To, callSid: CallSid, redelivery: !voiceClaim.owned },
      ));
    }
    const screenDecision = screenSkip ? 'none' : preconnectScreenDecision({
      knownCaller, stirVerstat: req.body.StirVerstat, gateOn: isEnabled('callPreconnectScreen'),
      allUnknownHit: allUnknownTrigger, smartHit: smartTrigger,
    });

    // No caller-name lookup here. One used to run on every unknown inbound
    // number, awaited before the call was logged, and its result was only
    // logged, never stored. The paid Lookup v2 caller_name request now has ONE
    // caller: call-last-name-lookup.js, after processing, only for a customer
    // with no last name (GATE_CALL_LAST_NAME_LOOKUP).

    // Log the inbound call (first delivery only — see claim above).
    // Serialized per-CallSid with /call-status and /recording-status: an
    // instantly-terminal call (no-answer/busy) can deliver its status
    // callback before this handler commits, and that endpoint's inbound
    // fallback insert then double-logs the SID (14 sub-second race pairs in
    // prod before the unique index). If the fallback won the race, fold in
    // the fields only this webhook knows instead of inserting — and never
    // touch the terminal status/duration it already recorded.
    if (firstDelivery) {
    const freshCallMetadata = ({
        location: numberConfig?.label || 'unknown',
        numberType: numberConfig?.type || 'unknown',
        domain: numberConfig?.domain || null,
        // Read back after press-1 by connectingAnnouncement(). Stored server-side
        // so the caller's name never enters a callback URL (request-logger safe).
        screen_caller_name: spokenCallerName(customer),
        // Spam-signal ground truth (2026-07-09): the STIR/SHAKEN attestation
        // and the Marketplace AddOns verdicts arrive ONLY on this initial
        // webhook and were previously dropped on the floor. Captured so
        // screening accuracy can be judged from call_log against the
        // pipeline's own spam classifications BEFORE any caller is ever
        // challenged or blocked. NULL addons = Twilio attached nothing —
        // that absence is itself a finding (Marchex was silent for months).
        stir_verstat: req.body.StirVerstat || null,
        addons: parseAddOnsForAudit(req.body.AddOns),
        ...preconnectScreenStamps({ screenDecision, allUnknownTrigger, smartTrigger, smartReason, silentVoicemailRoute }),
        ...promiseChaserEligibilityStamp(),
        ...linkStamp,
      });
    await db.transaction(async (trx) => {
      // Same per-SID advisory lock as /call-status and /recording-status.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CallSid]);
      const existing = await trx('call_log')
        .where('twilio_call_sid', CallSid)
        .first('id', 'customer_id', 'metadata', 'answered_by', 'call_outcome');
      if (existing) {
        await trx('call_log').where({ id: existing.id }).update({
          customer_id: existing.customer_id || customer?.id || null,
          ...silentVoicemailOutcomeFields(silentVoicemailRoute, existing, screenDecision),
          metadata: JSON.stringify(foldVoiceMetadata(existing.metadata, freshCallMetadata)),
          updated_at: new Date(),
        });
      } else {
        await trx('call_log').insert({
          customer_id: customer?.id || null,
          direction: 'inbound',
          from_phone: toE164(From),
          to_phone: toE164(To),
          twilio_call_sid: CallSid,
          status: CallStatus || 'ringing',
          ...silentVoicemailOutcomeFields(silentVoicemailRoute, null, screenDecision),
          ...dialedSourceColumn(To),
          metadata: JSON.stringify(freshCallMetadata),
        });
      }
    });
    // call_log now committed — don't release the claim on a later error.
    callLogged = true;
    // GATE_CALL_SCREEN_POP (dark by default): fire-and-forget admin-only screen-pop on ring.
    fireRingScreenPop(CallSid, silentVoicemailRoute, screenDecision);

    // Dual-write to unified messages table. Recording + transcription
    // arrive in later webhooks and update this row via twilio_sid.
    void recordTouchpoint({
      customerId: customer?.id,
      channel: 'voice',
      ourEndpointId: To,
      contactPhone: customer ? null : From,
      direction: 'inbound',
      authorType: 'customer',
      twilioSid: CallSid,
      metadata: {
        location: numberConfig?.label || 'unknown',
        numberType: numberConfig?.type || 'unknown',
        domain: numberConfig?.domain || null,
      },
    }).catch((err) => {
      logger.error(`recordTouchpoint failed for inbound CallSid=${maskSid(CallSid)}: ${err.message}`);
    });
    } else {
      logger.info(`[twilio-voice] Duplicate inbound voice ${maskSid(CallSid)} — routing only, skipped re-logging`);
    }

    logger.info(`Inbound call: ${maskPhone(From)} -> ${maskPhone(To)} (${maskSid(CallSid)}) customer=${customer ? 'known' : 'unknown'}`);

    // Build TwiML response — this webhook IS production inbound routing:
    // all 25 Waves numbers point their voice_url here (verified against
    // the IncomingPhoneNumbers API 2026-06-12). The Studio Flow "Waves
    // Inbound — All Numbers" (FW5fdc2e44...) still exists in the console
    // but is dormant — no number routes to it.
    //
    // FL §934.03 (2025) — interception lawful when all parties have
    // given prior consent. The greeting MP3 is the operative
    // disclosure: when that audio asset is changed, the new asset MUST
    // contain recording/transcription/AI-processing language.
    // WAVES_GREETING_URL exists so the asset can be swapped without a
    // code deploy; fallback to the production URL is documented and
    // intentional.
    const greetingUrl = greetingUrlForVoiceReentry(screenReentry, req);
    const screenTwiml = await resolvePreconnectScreenTwiML({
      silentVoicemailRoute, screenReentry, screenDecision, smartReason, callSid: CallSid,
      callStatus: CallStatus, from: From, greetingUrl, numberConfig, body: req.body, query: req.query,
    });
    if (screenTwiml) return res.type('text/xml').send(screenTwiml);

    // ── Tech line (GATE_TECH_LINES): the holder rings before anything else ──
    // The technician holding the line rings first, alone, with the same
    // press-1 screen; an unaccepted leg continues into the office list from
    // /call-complete?stage=tech_line, and voicemail — or the AI after-dial
    // backstop, unchanged — only after both (owner ruling: tech cell → office
    // → voicemail). Sits BEFORE the answers-first block so Sandy never fronts
    // a call to a tech's own number (codex #4053 r1 P1); no Spanish vestibule
    // on this leg — the greeting alone carries the FL §934.03 disclosure. No
    // assignable holder, no cell on file or the holder off today → the office
    // list below, never the answers-first agent.
    if (numberConfig?.type === 'tech_line') {
      const techCell = await ringTargetForLine(To).catch(() => null);
      if (techCell) {
        logger.info(`[voice] tech line ${maskPhone(To)}: ringing the holder first for ${maskSid(CallSid)}`);
        const techTwiml = new VoiceResponse();
        appendLanguageVestibule(techTwiml, { greetingUrl, vestibule: null });
        appendStaffRingDial(techTwiml, [techCell], TECH_LINE_RING_SEC, { stage: 'tech_line' });
        return res.type('text/xml').send(techTwiml.toString());
      }
    }

    // ── AI voice agent routing (opt-in; default path untouched) ──
    // The agent NEVER fronts a call unless GATE_VOICE_AI_AGENT is on AND the
    // owner enabled "answers first" (manual toggle or active nightly schedule)
    // AND an agent endpoint is configured. Gate off short-circuits before any
    // config read, so the staff simul-ring below is byte-for-byte unchanged.
    // Whole block is fail-open: any error continues to the normal flow.
    let ringTimeoutSec = 30;
    // Language vestibule for THIS call (null = not offered). Decided inside the
    // agent block because Spanish is a relay session: no agent gate/endpoint
    // ⇒ no Spanish path ⇒ no menu. Falls open to null on any error.
    let vestibule = null;
    try {
      if (isEnabled('voiceAiAgent') && numberConfig?.type !== 'tech_line') {
        const routingConfig = await getCallRoutingConfig(db);
        // Only let the configured ring timeout shorten the staff ring when the
        // AI can actually back the call up afterward (endpoint set + backstop
        // enabled). Otherwise keep the normal 30s — never cut staff off early
        // for an AI that can't answer.
        const handoffKind = agentHandoffKind(routingConfig);
        // Only shorten the staff ring when the AI can ACTUALLY back the call up
        // (a reachable agent + backstop enabled). A wss endpoint with the relay
        // server off is NOT reachable → keep the full 30s staff ring.
        const agentReachable = ['relay', 'gpt_live', 'dial'].includes(handoffKind);
        const backstopActive = agentReachable && routingConfig.noAnswerBackstopEnabled !== false;
        if (backstopActive) ringTimeoutSec = routingConfig.ringTimeoutSec || 30;
        vestibule = languageVestibule({ routingConfig, handoffKind, reentry: langReentry });
        // ── Spanish branch: the caller pressed 2 ──
        // Eligibility is re-proven on the re-entry (gate + switch + reachable
        // relay) — the menu is evidence of intent, not authority. If Spanish
        // cannot start now, the call continues in English (fail open, logged).
        const spanishLeg = spanishChosen ? languageVestibule({ routingConfig, handoffKind, reentry: false }) : undefined;
        if (spanishLeg === null) {
          logger.warn(`[voice] Spanish chosen but no Spanish session can start (${handoffKind}) for ${maskSid(CallSid)} — continuing in English`);
        } else if (spanishLeg) {
            if (handoffKind === 'gpt_live') {
              const live = await tryStartProductionGptLive({
                callSid: CallSid,
                routingConfig,
                language: 'es',
                playSpanishWelcome: true,
                reuseUnadmitted: langReentry,
                timeoutRestore: () => db('call_log').where('twilio_call_sid', CallSid)
                  .where('answered_by', 'ai_agent').whereNull('call_outcome')
                  .update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() }),
              });
              if (live.ok) {
                logger.info(`[voice] Spanish vestibule: press 2 → gpt_live es-US for ${maskSid(CallSid)}`);
                return res.type('text/xml').send(live.xml);
              }
              logger.warn(`[voice] Spanish gpt_live unavailable (${live.reason}) for ${maskSid(CallSid)} — falling back`);
              const spanishDecision = decideVoiceRoute({ phase: 'initial', gateEnabled: true, config: routingConfig, now: new Date() });
              if (spanishDecision.action === 'agent') {
                return res.type('text/xml').send(await buildGptLiveFallbackVoicemailTwiml({
                  callSid: CallSid, greetingUrl: null, language: 'es', playSpanishDisclosure: true, numberConfig,
                }));
              }
            } else {
              logger.info(`[voice] Spanish vestibule: press 2 → es-US relay for ${maskSid(CallSid)}`);
              // Bounded (codex #3561 r2): the caller who pressed 2 must hear
              // the Spanish leg even if this row is locked. The failover path
              // does not depend on this stamp (it rides the signed action URL);
              // the persistence path re-proves from it and simply declines
              // when it is absent.
              const stamped = await withDeadline(
                db('call_log').where('twilio_call_sid', CallSid)
                  .update({
                    answered_by: 'ai_agent',
                    metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ caller_language: 'es' })]),
                    updated_at: new Date(),
                  })
                  .catch((err) => { logger.warn(`[voice] Spanish language stamp skipped for ${maskSid(CallSid)}: ${err.message}`); return null; }),
              );
              if (stamped == null) logger.warn(`[voice] Spanish language stamp did not settle in time for ${maskSid(CallSid)} — routing anyway`);
              // Profile stamped before the relay opens — same reason as the
              // English legs (codex r13 P2).
              const relayOpts = spanishRelayOptions();
              // The English answer already stamped the active profile; an empty
              // Spanish resolution (English-only profile dropped) clears it.
              await withDeadline(stampRelayProfile(CallSid, relayOpts, { clearWhenEmpty: Boolean(activeRelayTwiMLOptions().relayProfileId) }));
              return res.type('text/xml').send(buildSpanishRelayTwiML({ vestibule: spanishLeg, callSid: CallSid, relayOpts }));
            }
        }
        const decision = decideVoiceRoute({ phase: 'initial', gateEnabled: true, config: routingConfig, now: new Date() });
        if (decision.action === 'agent' && agentReachable) {
          logger.info(`[voice] AI answers-first (${decision.reason}, ${handoffKind}) for ${maskSid(CallSid)}`);
          if (handoffKind === 'gpt_live') {
            const live = await tryStartProductionGptLive({
              callSid: CallSid,
              routingConfig,
              greetingUrl,
              vestibule,
              reuseUnadmitted: langReentry,
              timeoutRestore: () => db('call_log').where('twilio_call_sid', CallSid)
                .where('answered_by', 'ai_agent').whereNull('call_outcome')
                .update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() }),
            });
            if (live.ok) return res.type('text/xml').send(live.xml);
            return res.type('text/xml').send(await buildGptLiveFallbackVoicemailTwiml({ callSid: CallSid, greetingUrl, numberConfig }));
          }
          await db('call_log').where('twilio_call_sid', CallSid)
            .update({ answered_by: 'ai_agent', updated_at: new Date() })
            .catch(() => {});
          if (handoffKind === 'relay') {
            // The greeting MP3 (= the FL §934.03 recorded-line notice) plays
            // BEFORE the relay on this path too (owner ruling 2026-08-28: the
            // relay greeting is Sandy's opener, not the notice). With the
            // vestibule offered it sits inside the Gather; otherwise a bare
            // <Play> — same builder as every other path, spliced into the
            // hand-built relay XML. CallSid binds the upgrade token to THIS
            // call (relay-protocol): the ws endpoint accepts no reusable
            // credential.
            // The profile is stamped on the row BEFORE the relay opens (bounded,
            // fail-soft): a setup Twilio rejects never reaches the ws frame that
            // would otherwise record it (codex r12 P2).
            const relayOpts = activeRelayTwiMLOptions();
            await withDeadline(stampRelayProfile(CallSid, relayOpts));
            const relayXml = buildRelayTwiML({
              wsUrl: routingConfig.agentEndpoint.trim(), callSid: CallSid, action: RELAY_COMPLETE_ACTION,
              ...relayOpts,
            });
            const inner = vestibuleInnerXml({ greetingUrl, vestibule });
            return res.type('text/xml').send(inner ? relayXml.replace('<Response>', `<Response>${inner}`) : relayXml);
          }
          const agentTwiml = new VoiceResponse();
          appendLanguageVestibule(agentTwiml, { greetingUrl, vestibule }); // FL §934.03 disclosure before the agent leg (replayed on a menu re-entry — see hook P0 note)
          appendAgentHandoff(agentTwiml, routingConfig, { callerId: From });
          return res.type('text/xml').send(agentTwiml.toString());
        }
      }
    } catch (agentErr) {
      logger.error(`[voice] answers-first routing failed; using normal flow: ${agentErr.message}`);
      ringTimeoutSec = 30;
      vestibule = null;
    }

    // Mirror the Studio Flow's `forward_call` widget, but add callee
    // screening. Without "press 1 to accept", carrier voicemail can answer
    // Adam/Virginia's cell and steal the caller before Twilio reaches the
    // Waves-owned voicemail recorder.
    const twiml = new VoiceResponse();
    appendLanguageVestibule(twiml, { greetingUrl, vestibule }); // greeting = disclosure; replayed on a menu re-entry (hook P0)
    const forwardNumbers = await getActiveForwardNumbers(db);
    if (forwardNumbers.length === 0) {
      logger.error('[voice] No inbound staff forward numbers configured; sending caller to Waves voicemail');
      await db('call_log').where('twilio_call_sid', CallSid).update({
        answered_by: 'voicemail',
        call_outcome: 'voicemail',
        updated_at: new Date(),
      });
      appendVoicemailRecording(twiml, { numberConfig });
      return res.type('text/xml').send(twiml.toString());
    }

    appendMainStaffRing(twiml, forwardNumbers, ringTimeoutSec, { callSid: CallSid, from: From, callToken: req.body.CallToken });

    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`Voice webhook error: ${err.message}`);
    // Release the claim only if this delivery owns it AND call_log hasn't
    // committed yet (!callLogged), so a Twilio retry can reprocess rather than
    // duplicate the row. A fail-open delivery must not delete a sibling's good
    // claim (see claim above).
    if (claimOwned && !callLogged) void releaseInboundWebhook(req.body?.CallSid);
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'inbound',
      phase: 'webhook',
      status: 'failed',
      sid: req.body?.CallSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
    res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="${SAY_VOICE}">We're sorry, please try again.</Say></Response>`);
  }
});

// =========================================================================
// POST /api/webhooks/twilio/call-complete — Called when the dial completes
// =========================================================================
// The star-key hold's voicemail (GATE_CALL_HOLD, services/call-hold.js): the voicemail decision ended the room, so
// the caller's <Dial> ran this action. The recording resumes (the hold paused it), the caller hears the one owner-approved
// line and a tone, and the message lands in the call's own recording: never a <Record>, which would park or replace the
// conversation recording (decideRecordingAttach). The call stays an answered call. Null (no hold voicemail, or any read
// error) = today's empty answer.
const EMPTY_RESPONSE_XML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

// The recording must be running before a message is invited: up to 3 tries, 0.5 s apart, each cut off at 4 s, and no
// new try once 7 s have passed (Twilio gives a webhook 15 s). A late success of a cut-off try is harmless.
const RESUME_TRIES = 3;
const RESUME_RETRY_MS = 500;
const RESUME_TRY_MAX_MS = 4000;
const RESUME_BUDGET_MS = 7000;
const NO_MESSAGE_LINE = 'Sorry, we could not take a message right now. We will call you right back.';

async function resumeBeforeVoicemail(callSid) {
  const started = Date.now();
  for (let attempt = 1; attempt <= RESUME_TRIES; attempt += 1) {
    let timer;
    const cutOff = new Promise((resolve) => { timer = setTimeout(() => resolve(false), RESUME_TRY_MAX_MS); });
    const done = await Promise.race([callHold.resumeRecording(callSid), cutOff]);
    clearTimeout(timer);
    if (done === true) return true;
    if (attempt === RESUME_TRIES || Date.now() - started >= RESUME_BUDGET_MS) break;
    await new Promise((resolve) => setTimeout(resolve, RESUME_RETRY_MS));
  }
  return false;
}

async function holdVoicemailTwiml(callSid) {
  try {
    const state = await callHold.holdState(callSid);
    if (state.error || !state.voicemailAt) return null;
    // The caller is in the hold voicemail: the one office bell is wanted now, whatever the room-end step's own answer
    // said (call-hold.js raises it once). Not awaited: it never throws, and the caller's answer does not wait on it.
    void callHold.voicemailAnswered(callSid);
    const twiml = new VoiceResponse();
    if (!(await resumeBeforeVoicemail(callSid))) {
      // A message that will not be recorded is never invited. The one office bell still says to call the caller back.
      logger.error(`[call-complete] recording not resumed for ${maskSid(callSid)}; no message is invited`);
      twiml.say({ voice: SAY_VOICE }, NO_MESSAGE_LINE);
      twiml.hangup();
      return twiml.toString();
    }
    twiml.say({ voice: SAY_VOICE }, holdScript.CALLER_VOICEMAIL);
    twiml.play('/audio/voicemail-tone.wav');
    twiml.pause({ length: 120 });
    twiml.hangup();
    return twiml.toString();
  } catch (err) {
    logger.warn(`[call-complete] hold voicemail answer failed for ${maskSid(callSid)} (${err?.code || err?.name || 'error'})`);
    return null;
  }
}

// What /call-complete answers when the dial ended and the call is an answered one: null unless a conference
// call's hold timer sent it to voicemail.
async function pendingHoldVoicemailTwiml(query, callSid, shouldRecordVoicemail) {
  if (shouldRecordVoicemail || query.conf !== '1') return null;
  return holdVoicemailTwiml(callSid);
}

// Twilio invokes a <Dial action> (/call-complete) even when the inbound caller
// hung up during the ring, carrying DialCallStatus='no-answer' alongside a
// terminal parent CallStatus ('completed' / 'canceled'). Starting GPT-Live
// Marin, ConversationRelay, stage-2 office ringing, or voicemail <Record> on an
// already-ended parent call burns ledger budget reservations, triggers Twilio
// 21220 update errors, and falsely stamps answered_by='ai_agent'.
function endedParentCallStatus(body) {
  const parentStatus = String(body?.CallStatus || '').trim().toLowerCase();
  return TERMINAL_CALL_STATUSES.has(parentStatus) ? parentStatus : null;
}

router.post('/call-complete', async (req, res) => {
  try {
    const { CallSid, CallDuration, DialCallSid, DialCallStatus, DialCallDuration } = req.body;
    const parentEndedStatus = endedParentCallStatus(req.body);
    const parentCallEnded = Boolean(parentEndedStatus);

    let duration = parseInt(DialCallDuration || CallDuration || 0);
    let status = DialCallStatus || 'completed';
    let claimAccepted = false;
    // The conference ring's caller leg (GATE_CALL_CONFERENCE_PATH): the claim decides the outcome, and
    // its durable press-1 claim counts as accepted even when the forward_acceptance stamp failed.
    if (req.query.conf === '1') ({ status, duration, accepted: claimAccepted } = await conferencePath.conferenceDialOutcome(CallSid, req.query.conf_status));
    const forwardAccepted = claimAccepted || await wasForwardAccepted({ parentCallSid: CallSid, dialCallSid: DialCallSid });
    const { shouldRecordVoicemail, answeredBy } = resolveInboundDialCompletion({
      status,
      duration,
      forwardAccepted,
      parentCallEnded,
    });
    const dialUnanswered = shouldRecordVoicemail || (parentCallEnded && !forwardAccepted);

    // Tech line, stage 1 over without an accept (no answer, busy, or carrier
    // voicemail picked up and nobody pressed 1): ring the office list now —
    // the same TwiML an office line gets. The caller is still live, so no
    // outcome is stamped here; the office leg's own /call-complete does that
    // (voicemail / AI backstop / human, unchanged). An empty office list
    // falls through to voicemail below exactly as an office line would.
    // Even if the caller already hung up during stage 1, still stamp
    // tech_line_unaccepted_leg so a late carrier-voicemail recording stays
    // superseded rather than attaching as the customer call's recording.
    if (req.query.stage === 'tech_line' && dialUnanswered) {
      const officeNumbers = parentCallEnded ? [] : await getActiveForwardNumbers(db);
      if (officeNumbers.length || (parentCallEnded && DialCallSid)) {
        await db('call_log').where('twilio_call_sid', CallSid).update({
          metadata: db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{tech_line_unaccepted_leg}', ?::jsonb, true)", [JSON.stringify(DialCallSid || null)]),
          updated_at: new Date(),
        }).catch((err) => logger.warn(`[call-complete] tech line leg stamp failed for ${maskSid(CallSid)}: ${err.message}`));
      }
      if (officeNumbers.length) {
        logger.info(`[call-complete] tech line leg ${status} for ${maskSid(CallSid)} — ringing the office list`);
        const twiml = new VoiceResponse();
        appendStaffRingDial(twiml, officeNumbers, 30, { language: req.query.lang === 'es' ? 'es' : null });
        return res.type('text/xml').send(twiml.toString());
      }
    }

    const holdVoicemailXml = parentCallEnded ? null : await pendingHoldVoicemailTwiml(req.query, CallSid, shouldRecordVoicemail);
    const parentCallDuration = parseInt(CallDuration || 0, 10);
    const parentDurationSeconds = parentCallEnded && Number.isFinite(parentCallDuration) && parentCallDuration > 0 ? parentCallDuration : 0;
    const rawDialDuration = parseInt(DialCallDuration || 0, 10);
    const dialDurationSeconds = Number.isFinite(rawDialDuration) && rawDialDuration > 0 ? rawDialDuration : 0;
    const persistedStatus = parentEndedStatus === 'completed' ? 'completed' : status;
    const legWithRelaySql = "? + COALESCE(CASE WHEN (metadata->'relay_handoff'->>'transferred_at') IS NOT NULL "
      + "THEN GREATEST(0, EXTRACT(EPOCH FROM ((metadata->'relay_handoff'->>'transferred_at')::timestamptz - created_at)))::int ELSE 0 END, 0)";

    const callUpdate = {
      // Hold voicemail keeps the caller on the line for up to 120 s inside the call's own recording:
      // defer stamping terminal status='completed' until /call-status on actual hangup so card-pause
      // recovery does not abort mid-voicemail.
      ...(holdVoicemailXml ? {} : { status: persistedStatus }),
      // A Sandy transfer (PR 2A) reaches this Dial AFTER the relay leg: the
      // AI portion (row created → packet transferred_at) is added back so the
      // saved duration is the whole call, not the staff leg (codex r1 P2).
      // When the parent call already ended and carries full CallDuration, compare
      // CallDuration against the dial-leg-only + relay total (never adding relay
      // time onto CallDuration even if DialCallDuration is omitted).
      duration_seconds: parentCallEnded
        ? db.raw(`GREATEST(COALESCE(duration_seconds, 0), ?, ${legWithRelaySql})`, [parentDurationSeconds, dialDurationSeconds])
        : db.raw(legWithRelaySql, [duration]),
      answered_by: answeredBy,
      updated_at: new Date(),
    };
    if (shouldRecordVoicemail && !parentCallEnded) callUpdate.call_outcome = 'voicemail';

    await db('call_log').where('twilio_call_sid', CallSid).update(callUpdate);
    queueVoiceMessageSync(CallSid);

    if (shouldAlertInboundDialFailure({ status, shouldRecordVoicemail, parentCallEnded })) {
      notifyTwilioFailure({
        channel: 'voice',
        direction: 'inbound',
        phase: 'dial',
        status,
        sid: CallSid,
        from: req.body?.From,
        to: req.body?.To,
        link: '/admin/communications',
      });
    }

    logger.info(`Call complete: ${maskSid(CallSid)} status=${status} duration=${duration}s`);

    // If no answer, play Waves custom voicemail greeting + record.
    //
    // FL §934.03 disclosure: the inbound /voice greeting already
    // notified the caller that the call may be recorded/transcribed/
    // AI-processed BEFORE the dial bridged. That same call is still
    // in progress here, so the consent persists into the voicemail
    // path. That /voice disclosure is the ONLY notice on this path
    // (2026-09-24): neither greeting mode in appendVoicemailRecording
    // reaffirms it — the short <Say> carries no recording language and
    // the recorded asset's content is opaque to the repo. Any change
    // that drops or bypasses the /voice disclosure must restore a
    // reaffirmation here before <Record>.
    if (parentCallEnded && !forwardAccepted) {
      logger.info(`[call-complete] parent call already ended (${parentEndedStatus}) for ${maskSid(CallSid)} — skipping voicemail/AI backstop`);
      return res.type('text/xml').send(EMPTY_RESPONSE_XML);
    }

    if (shouldRecordVoicemail) {
      const twiml = new VoiceResponse();
      let handedToAgent = false;
      // Sandy PR 2A: an UNANSWERED transfer ring must not hand the caller —
      // who asked for a person — straight back to Sandy (hook P1). The
      // durable transfer markers decide; a read that fails or times out
      // reads as "not a transfer" (today's path).
      // An UNCONFIRMED read (error / timeout — not "no row") fails CLOSED to
      // voicemail: a transient DB incident must not route a caller who asked
      // for a person back to Sandy (hook P1).
      const transferRow = await withDeadline(
        db('call_log').where('twilio_call_sid', CallSid).first('metadata', 'call_outcome', 'to_phone').then((r) => r || false),
        STAMP_DEADLINE_MS,
        'unconfirmed',
      );
      const wasTransfer = transferRow === 'unconfirmed' || isTransferredRow(transferRow);
      if (wasTransfer) logger.info(`[call-complete] ${transferRow === 'unconfirmed' ? 'transfer lookup unconfirmed' : 'unanswered Sandy transfer'} ${maskSid(CallSid)} — voicemail, no AI backstop`);
      // Fail-open AI backstop: replace dumb voicemail with the bilingual agent
      // when enabled (the greeting/disclosure already played at /voice, so
      // consent persists). Any error → fall through to voicemail below.
      try {
        const { isEnabled } = require('../config/feature-gates');
        if (isEnabled('voiceAiAgent') && !wasTransfer) {
          const routingConfig = await getCallRoutingConfig(db);
          const decision = decideVoiceRoute({
            phase: 'after_dial',
            gateEnabled: true,
            noHumanAnswered: true,
            dialStatus: status,
            config: routingConfig,
            now: new Date(),
          });
          if (decision.action === 'agent') {
            const handoffKind = agentHandoffKind(routingConfig);
            if (handoffKind === 'gpt_live') {
              logger.info(`[call-complete] AI backstop gpt_live (${decision.reason}) for ${maskSid(CallSid)}`);
              const live = await tryStartProductionGptLive({
                callSid: CallSid,
                routingConfig,
                language: relayCompleteLanguage(req),
                resetStatus: true,
                timeoutRestore: () => db('call_log').where('twilio_call_sid', CallSid)
                  .where('answered_by', 'ai_agent').whereNull('call_outcome')
                  .update({ status, answered_by: answeredBy, call_outcome: 'voicemail', updated_at: new Date() }),
              });
              if (live.ok) return res.type('text/xml').send(live.xml);
              logger.warn(`[call-complete] backstop gpt_live skipped (${live.reason}) for ${maskSid(CallSid)} — voicemail`);
            }
            if (handoffKind === 'relay') {
              logger.info(`[call-complete] AI backstop relay (${decision.reason}) for ${maskSid(CallSid)}`);
              // Handed to the agent — correct the voicemail outcome stamped above
              // (the final outcome resolves when the relay session ends), and
              // the STATUS: the row carries the unanswered staff dial's
              // 'no-answer' / 'busy', but the parent call is live again with
              // Sandy — a terminal status here would read as a closed call
              // to the transfer packet's fence (PR 2A). /call-status stamps
              // completed on the real hangup.
              // CONFIRMED before the relay renders (codex r6 P2): a reset that
              // failed would leave the terminal status on a live Sandy call
              // and every later transfer refused; with the DB down the
              // session could not claim the row either — voicemail is the
              // coherent fallback.
              const resetPromise = db('call_log').where('twilio_call_sid', CallSid)
                .update({ status: 'in-progress', answered_by: 'ai_agent', call_outcome: null, updated_at: new Date() })
                .catch((err) => { logger.warn(`[call-complete] backstop status reset failed for ${maskSid(CallSid)}: ${err.message}`); return 0; });
              const reset = await withDeadline(resetPromise, STAMP_DEADLINE_MS, 'timeout');
              if (reset === 'timeout') {
                // The deadline does not cancel the queued UPDATE: if it lands
                // after the recorder started it would re-open a call Sandy
                // never took — put the voicemail classification back when it
                // does (detached; codex r6 P1).
                void resetPromise
                  .then((rows) => (Number(rows) > 0
                    ? db('call_log').where('twilio_call_sid', CallSid).where('answered_by', 'ai_agent').whereNull('call_outcome')
                      .update({ status, answered_by: answeredBy, call_outcome: 'voicemail', updated_at: new Date() })
                    : 0))
                  .then((rows) => { if (Number(rows) > 0) logger.warn(`[call-complete] late backstop reset for ${maskSid(CallSid)} put back to voicemail`); })
                  .catch((err) => logger.warn(`[call-complete] late backstop reset compensation failed for ${maskSid(CallSid)}: ${err.message}`));
              }
              if (Number(reset) > 0) {
                // CallSid binds the upgrade token to THIS call (relay-protocol).
                // Profile stamped before the relay opens — same reason as /voice.
                const relayOpts = activeRelayTwiMLOptions();
                await withDeadline(stampRelayProfile(CallSid, relayOpts));
                return res.type('text/xml').send(buildRelayTwiML({
                  wsUrl: routingConfig.agentEndpoint.trim(), callSid: CallSid, action: RELAY_COMPLETE_ACTION,
                  ...relayOpts,
                }));
              }
              logger.warn(`[call-complete] backstop relay skipped for ${maskSid(CallSid)} — status reset unconfirmed; voicemail`);
            }
            if (handoffKind === 'dial') {
              logger.info(`[call-complete] AI backstop dial (${decision.reason}) for ${maskSid(CallSid)}`);
              handedToAgent = appendAgentHandoff(twiml, routingConfig, { callerId: req.body?.From });
            }
            // 'relay_disabled' / 'none' → fall through to Waves voicemail below.
          }
        }
      } catch (agentErr) {
        logger.error(`[call-complete] backstop routing failed; using voicemail: ${agentErr.message}`);
      }
      if (!handedToAgent) {
        appendVoicemailRecording(twiml, {
          language: relayCompleteLanguage(req),
          numberConfig: numberConfigForWebhook(req, transferRow),
        });
      }
      return res.type('text/xml').send(twiml.toString());
    }

    // A conference call the hold timer sent to voicemail: the room ended, the caller leaves a message inside
    // this call's own recording. Any other call keeps today's empty answer.
    res.type('text/xml').send(holdVoicemailXml || EMPTY_RESPONSE_XML);
  } catch (err) {
    logger.error(`Call complete webhook error: ${err.message}`);
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'inbound',
      phase: 'call_complete_webhook',
      status: 'failed',
      sid: req.body?.CallSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  }
});

// =========================================================================
// POST /api/webhooks/twilio/voicemail-complete — Terminal <Record> action
// =========================================================================
// The voicemail recorder's own callback, and no other's: it is the proof that this recording is a voicemail and not
// a call someone answered. A technician may play only such a recording (services/tech-line-calls.js).
async function stampVoicemailRecording(body) {
  const recordingSid = /\bRE[0-9a-f]{32}\b/i.exec(`${body?.RecordingSid || ''} ${body?.RecordingUrl || ''}`)?.[0];
  if (!body?.CallSid || !recordingSid) return;
  await db('call_log').where('twilio_call_sid', body.CallSid).update({
    metadata: db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{voicemail_recording_sid}', to_jsonb(?::text), true)", [recordingSid]),
  }).catch((err) => logger.warn(`[voicemail-complete] recording stamp failed for ${maskSid(body.CallSid)} (${err?.code || err?.name || 'error'})`));
}

router.post('/voicemail-complete', async (req, res) => {
  await stampVoicemailRecording(req.body);
  res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
});

// =========================================================================
// POST /api/webhooks/twilio/relay-complete — <Connect action> for the AI relay
//
// Twilio requests this when a <Connect><ConversationRelay> session ends. On a
// relay/WS FAILURE (the session-ending errors Twilio documents, e.g. 64102 /
// 64105, a rejected upgrade, or a transient disconnect) we fall OPEN to the
// Waves voicemail so a no-answer-backstop call is never stranded; on a normal
// end (agent finished, or the caller hung up) we just complete the call.
//
// NOTE: ConversationRelay result param names vary by version — verify
// ErrorCode/SessionStatus against the live account on the first call (same
// caveat as relay-protocol.parsePrompt). Unrecognized → clean hangup (valid
// TwiML), never dead air.
// =========================================================================
router.post('/relay-complete', async (req, res) => {
  const body = req.body || {};
  const callSid = body.CallSid;
  const errorCode = [body.ErrorCode, body.errorCode].find(Boolean);
  const sessionStatus = String(body.SessionStatus || body.sessionStatus || '').toLowerCase();
  const failed = !!errorCode || ['failed', 'error', 'disconnected'].includes(sessionStatus);
  const failure = errorCode || sessionStatus;
  const sandbox = req.query.sandbox === '1';
  const twiml = new VoiceResponse();
  const handoff = parseHandoffData(body.HandoffData);
  if (!failed) {
    if (handoff.reason === 'transfer') await appendRelayTransfer(req, twiml, callSid, handoff);
    return res.type('text/xml').send(twiml.toString());
  }

  const recovery = require('../services/voice-agent/relay-recovery');
  let secondFailure = false;
  let recoveryFallback = null;
  if (callSid && recovery.isRecoveryGateOn()) {
    const reconnect = await attemptRelayReconnect(req, callSid, failure);
    if (reconnect.xml) return res.type('text/xml').send(reconnect.xml);
    if (reconnect.unconfirmed) return res.status(503).type('text/xml').send(twiml.toString());
    if (reconnect.duplicate) return res.type('text/xml').send(twiml.toString());
    recoveryFallback = { generation: reconnect.fallbackGeneration, callbackGeneration: Number(req.query.gen) || 0 };
    secondFailure = reconnect.secondFailure === true;
    if (secondFailure && !sandbox && await appendSecondFailureTransfer(req, twiml, callSid, recoveryFallback)) {
      return res.type('text/xml').send(twiml.toString());
    }
  }
  // Both failure destinations use the same fenced write. A lost fence never
  // emits fallback instructions for a call now owned by a healthy reconnect.
  if (callSid) {
    const patch = sandbox ? {
      status: 'failed',
      call_outcome: require('../services/voice-agent/relay-protocol').RELAY_FAILED_OUTCOME,
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ relay_sandbox_failed: String(failure).slice(0, 64) })]),
    } : {
      answered_by: 'voicemail', call_outcome: 'voicemail',
      ...(secondFailure ? { status: 'completed' } : {}),
    };
    const row = db('call_log').where('twilio_call_sid', callSid);
    if (recoveryFallback) recovery.fallbackFence(row, recoveryFallback);
    const write = row.update({ ...patch, updated_at: new Date() })
      .catch((err) => logger.warn(`[relay-complete] fallback stamp failed for ${maskSid(callSid)}: ${err.message}`));
    // Gate-off behavior retains its unbounded best-effort reporting write.
    const stamped = await (recoveryFallback ? withDeadline(write, STAMP_DEADLINE_MS, null) : write);
    if (recoveryFallback && !(Number(stamped) > 0)) return res.status(stamped == null ? 503 : 200).type('text/xml').send(twiml.toString());
    if (!sandbox) queueVoiceMessageSync(callSid);
  }
  if (sandbox) twiml.hangup();
  else appendVoicemailRecording(twiml, { language: relayCompleteLanguage(req), numberConfig: numberConfigForWebhook(req) });
  res.type('text/xml').send(twiml.toString());
});

// =========================================================================
// POST /api/webhooks/twilio/live-complete — <Connect action> for production GPT-Live
//
// Transfer handoffs ring staff once via appendRelayTransfer. Stream/bridge
// failures or unadmitted live handshakes fail open to Waves voicemail. Normal
// completions sync the inbox message and NEVER trigger post-call wrap-up SMS
// (owner 2026-11-29 ruling).
// =========================================================================
function shouldFallbackLiveComplete({ row, liveMeta, errorCode, streamStatus, callStatus, outcomeTerminal }) {
  const twilioFailed = Boolean(errorCode) || ['failed', 'error', 'disconnected'].includes(streamStatus);
  if (twilioFailed || liveMeta.failed === true) return true;
  if (callStatus !== 'in-progress') return false;
  if (row === null) return true;
  return Boolean(row) && liveMeta.mode === 'production' && !liveMeta.close_reason && !outcomeTerminal;
}

async function stampLiveCompleteVoicemail(callSid, outcomes) {
  await withDeadline(
    db('call_log').where('twilio_call_sid', callSid)
      .where((q) => q.whereNull('call_outcome').orWhereNotIn('call_outcome', outcomes))
      .update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() })
      .catch((err) => logger.warn(`[live-complete] fallback stamp failed for ${maskSid(callSid)}: ${err.message}`)),
    STAMP_DEADLINE_MS,
    null,
  );
  queueVoiceMessageSync(callSid);
}

async function handleLiveCompleteWebhook(req, res) {
  const body = req.body || {};
  const callSid = body.CallSid;
  const errorCode = [body.ErrorCode, body.errorCode].find(Boolean);
  const streamStatus = String(body.SessionStatus || body.sessionStatus || body.StreamStatus || body.streamStatus || '').toLowerCase();
  const callStatus = String(body.CallStatus || '').toLowerCase();
  const twiml = new VoiceResponse();

  const row = callSid
    ? await withDeadline(
      db('call_log').where('twilio_call_sid', callSid)
        .first('id', 'customer_id', 'source', 'status', 'answered_by', 'call_outcome', 'metadata', 'to_phone', 'from_phone', 'call_summary')
        .then((r) => r || false),
      STAMP_DEADLINE_MS,
      null,
    )
    : false;
  const { isInternalCallSource, RELAY_TERMINAL_OUTCOMES } = require('../services/voice-agent/relay-protocol');
  if (row && (isInternalCallSource(row.source) || row.source === 'collections_voice')) {
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  }
  const meta = parseJsonObject(row && row.metadata);
  const liveMeta = parseJsonObject(meta.gpt_live);
  const handoff = parseJsonObject(meta.gpt_live_handoff);

  if (handoff.reason === 'transfer') {
    await appendRelayTransfer(req, twiml, callSid, handoff);
    return res.type('text/xml').send(twiml.toString());
  }

  const outcomeTerminal = Boolean(row && RELAY_TERMINAL_OUTCOMES.includes(row.call_outcome));
  if (shouldFallbackLiveComplete({ row, liveMeta, errorCode, streamStatus, callStatus, outcomeTerminal })) {
    if (callSid) await stampLiveCompleteVoicemail(callSid, RELAY_TERMINAL_OUTCOMES);
    appendVoicemailRecording(twiml, {
      language: relayCompleteLanguage(req),
      numberConfig: numberConfigForWebhook(req, row && row.to_phone),
    });
    return res.type('text/xml').send(twiml.toString());
  }

  void require('../services/voice-agent/realtime-v2-callbacks').maybeCreateFromLiveComplete({ db, callSid, liveMeta, row, body });
  if (callSid) queueVoiceMessageSync(callSid);
  return res.type('text/xml').send(twiml.toString());
}
router.post('/live-complete', handleLiveCompleteWebhook);

/**
 * PR 2B — the one reconnect. The claim is ONE bounded, fenced UPDATE
 * (relay-recovery.claimReconnect): 0 rows = already reconnected or not
 * resumable ⇒ null (the caller takes the second-failure path); an
 * unconfirmed claim (timeout / error) ⇒ HTTP 503 without fallback instructions.
 * A claim that LANDS
 * after the deadline is put back to the fallback's shape when it does (the
 * deadline cannot cancel a queued UPDATE). Then the relay renders again for
 * the same CallSid — same action (language / sandbox), resumed greeting,
 * `resumed=1` parameter — with a token minted AFTER the stamp, so the new
 * socket's generation is ≥ the row's reconnect fence. Returns
 * { xml, duplicate, secondFailure, fallbackGeneration, unconfirmed };
 * duplicate when this is a retry of the first leg's callback on a row that
 * already reconnected (ignore it); secondFailure when the resumed leg
 * itself failed (its action carried `gen`).
 */
async function attemptRelayReconnect(req, callSid, failure) {
  const recovery = require('../services/voice-agent/relay-recovery');
  const nowMs = Date.now();
  const claimPromise = recovery.claimReconnect(db, { callSid, nowMs })
    .catch((err) => { logger.warn(`[relay-complete] reconnect claim failed for ${maskSid(callSid)}: ${err.message}`); return 'error'; });
  const claimed = await withDeadline(claimPromise, STAMP_DEADLINE_MS, 'timeout');
  if (claimed === 'timeout') {
    void claimPromise
      .then((rows) => (Number(rows) > 0 ? recovery.undoLateReconnect(db, { callSid, nowMs }) : 0))
      .then((rows) => { if (Number(rows) > 0) logger.warn(`[relay-complete] late reconnect claim for ${maskSid(callSid)} put back to voicemail`); })
      .catch((err) => logger.warn(`[relay-complete] late reconnect compensation failed for ${maskSid(callSid)}: ${err.message}`));
  }
  if (Number(claimed) > 0) return renderRelayReconnect(req, callSid, failure, nowMs);
  if (claimed !== 0) return { unconfirmed: true };
  const state = await recovery.readReconnectState(db, callSid, { timeoutMs: STAMP_DEADLINE_MS });
  if (!state) return { unconfirmed: true };
  const result = { xml: null, duplicate: false, secondFailure: false, fallbackGeneration: state.reconnectMs || 0 };
  if (state.transferClaimed) return { ...result, duplicate: true };
  if (state.reconnects < 1) return result;
  const callbackGeneration = Number(req.query.gen) || null;
  result.secondFailure = callbackGeneration !== null && callbackGeneration === state.reconnectMs;
  if (result.secondFailure) return result;
  // A live resumed socket makes this an old callback. A missing stamp is
  // likewise not permission to reissue; retain the previous duplicate rule.
  if (!state.reconnectMs || state.claimGen >= state.reconnectMs) return { ...result, duplicate: true };
  // The first response was lost before a resumed socket claimed the call.
  const reissued = await reissueRelayReconnect(callSid, state.reconnectMs);
  if (reissued.ms) return renderRelayReconnect(req, callSid, failure, reissued.ms);
  if (reissued.rows !== 0) return { unconfirmed: true };
  // A concurrent reissue or resumed claim wins; a terminal row can fall back.
  const current = await recovery.readReconnectState(db, callSid, { timeoutMs: STAMP_DEADLINE_MS });
  if (!current) return { unconfirmed: true };
  result.duplicate = current.transferClaimed || Boolean(current.reconnectMs && (current.reconnectMs !== state.reconnectMs || current.claimGen >= current.reconnectMs));
  return result;
}

/** The bounded re-stamp for a replay: { ms } when it landed, { rows: 0 } when refused, {} when unconfirmed. */
async function reissueRelayReconnect(callSid, priorMs) {
  const recovery = require('../services/voice-agent/relay-recovery');
  const nowMs = Date.now();
  const promise = recovery.reissueReconnect(db, { callSid, priorMs, nowMs })
    .catch((err) => { logger.warn(`[relay-complete] reconnect re-issue failed for ${maskSid(callSid)}: ${err.message}`); return 'error'; });
  const rows = await withDeadline(promise, STAMP_DEADLINE_MS, 'timeout');
  if (rows === 'timeout') {
    void promise
      .then((n) => (Number(n) > 0 ? recovery.undoLateReconnect(db, { callSid, nowMs }) : 0))
      .then((n) => { if (Number(n) > 0) logger.warn(`[relay-complete] late reconnect re-issue for ${maskSid(callSid)} put back to voicemail`); })
      .catch((err) => logger.warn(`[relay-complete] late re-issue compensation failed for ${maskSid(callSid)}: ${err.message}`));
  }
  if (Number(rows) > 0) return { ms: nowMs };
  return rows === 0 ? { rows: 0 } : {};
}

/**
 * The reconnect render for a claim stamped `genMs` (the fresh claim, or the
 * re-issue of one whose response was lost): the SAME action (language /
 * sandbox) carrying `gen=<genMs>`, the resumed greeting, `resumed=1`, and a
 * token minted now — after the stamp, so the new socket's generation is ≥
 * the row's fence. No reachable relay ⇒ the claim is put back to the
 * fallback's shape and today's path runs.
 */
async function renderRelayReconnect(req, callSid, failure, genMs) {
  const { isEnabled } = require('../config/feature-gates');
  const recovery = require('../services/voice-agent/relay-recovery');
  const sandbox = req.query.sandbox === '1';
  const language = relayCompleteLanguage(req);
  const { buildRelayTwiML, RELAY_WS_PATH, SPANISH_LANGUAGE } = require('../services/voice-agent/relay-protocol');
  let wsUrl = null;
  let spanishVoice = null;
  if (sandbox) {
    wsUrl = `wss://${sandboxRelayHost(req)}${RELAY_WS_PATH}`;
  } else {
    try {
      const routingConfig = await withDeadline(getCallRoutingConfig(db), STAMP_DEADLINE_MS, null);
      if (isEnabled('voiceAiAgent') && routingConfig && agentHandoffKind(routingConfig) === 'relay') {
        wsUrl = routingConfig.agentEndpoint.trim();
        spanishVoice = routingConfig.spanishVoice || null; // the Spanish leg's voice, as the vestibule renders it
      }
    } catch (err) {
      logger.warn(`[relay-complete] reconnect routing lookup failed for ${maskSid(callSid)}: ${err.message}`);
    }
  }
  if (!wsUrl) {
    // The claim landed but nothing can answer it: put the row back so the
    // fallback below is what the record says happened.
    logger.warn(`[relay-complete] reconnect for ${maskSid(callSid)} has no reachable relay — falling back`);
    await withDeadline(
      recovery.undoLateReconnect(db, { callSid, nowMs: genMs, outcome: sandbox ? 'relay_failed' : 'voicemail', answeredBy: sandbox ? null : 'voicemail', status: 'failed' })
        .catch((err) => logger.warn(`[relay-complete] reconnect undo failed for ${maskSid(callSid)}: ${err.message}`)),
      STAMP_DEADLINE_MS,
    );
    return { xml: null, duplicate: false, secondFailure: false, fallbackGeneration: genMs };
  }
  const spanish = language === 'es';
  // The SAME relay profile the first leg opened with (the row's stamp —
  // a sandbox cell, raw cell-99 attrs, or the production profile), so the
  // recovery is attributed to that profile; no stamp ⇒ the active profile.
  const stamped = await recovery.readReconnectState(db, callSid, { timeoutMs: STAMP_DEADLINE_MS });
  if (!stamped) return { unconfirmed: true }; // never replace unreadable attribution with today's active profile
  const relayOpts = stamped.profile || activeRelayTwiMLOptions(spanish ? { language: SPANISH_LANGUAGE } : {});
  // Flux Multilingual (sandbox cell 10): the vestibule's own `?lang=es`
  // query param (`spanish` above) is one Spanish marker; the stamped
  // profile's restored `language: 'multi'` (relay-recovery.js
  // readReconnectState) is the other — either makes THIS a Spanish
  // reconnect, or the resumed greeting and setup-frame marker silently stay
  // English (codex r1 P2 on #4947).
  const { FLUX_MULTILINGUAL_LANGUAGE } = require('../services/voice-agent/relay-profiles');
  const spanishMarker = spanish || relayOpts.language === FLUX_MULTILINGUAL_LANGUAGE;
  await withDeadline(stampRelayProfile(callSid, relayOpts));
  logger.info(`[relay-complete] reconnecting ${maskSid(callSid)} after ${failure} (${sandbox ? 'sandbox' : 'prod'}${spanishMarker ? ', es' : ''})`);
  // The resumed leg's action carries the reconnect generation, so its own
  // failure callback is told apart from a retry of the first leg's.
  const baseAction = sandbox ? RELAY_COMPLETE_ACTION_SANDBOX : (spanish ? RELAY_COMPLETE_ACTION_ES : RELAY_COMPLETE_ACTION);
  const action = `${baseAction}${baseAction.includes('?') ? '&' : '?'}gen=${genMs}`;
  if (!recovery.isRecoveryGateOn() || (!sandbox && !isEnabled('voiceAiAgent'))) {
    return { xml: null, duplicate: false, secondFailure: false, fallbackGeneration: genMs };
  }
  const xml = buildRelayTwiML({
    wsUrl,
    callSid,
    action,
    ...(spanish ? { language: SPANISH_LANGUAGE, voice: spanishVoice || null } : {}),
    welcomeGreeting: recovery.resumeGreeting(spanishMarker ? SPANISH_LANGUAGE : language),
    tokenNow: genMs, // a concurrent reissue makes this token stale at the atomic claim fence
    ...relayOpts,
    parameters: { resumed: '1', ...(spanishMarker ? { lang: 'es' } : {}) },
  });
  return { xml, duplicate: false, secondFailure: false };
}

/**
 * PR 2B — the second failure: office open AND the transfer gate on ⇒ the
 * 2A staff ring (owner-bound to the row's current claim owner, read bounded;
 * the whisper is the generic line — no packet). Anything else ⇒ false and
 * the caller falls to today's voicemail. The capture floor already ran at
 * the first segment's close, so the lead exists either way.
 */
async function appendSecondFailureTransfer(req, twiml, callSid, recoveryFallback) {
  try {
    const { isTransferGateOn } = require('../services/voice-agent/relay-transfer');
    if (!isTransferGateOn()) return false;
    const { loadOfficeHours, isOfficeOpenAt } = require('../services/voice-agent/relay-context');
    const hours = await withDeadline(loadOfficeHours(), STAMP_DEADLINE_MS, null);
    if (!hours || isOfficeOpenAt(hours, new Date()) !== true) return false;
    // An UNCONFIRMED owner read (timeout / error) is not a proven-null owner:
    // the ring claim would then match 0 rows and the caller would get an
    // empty response — fall back to voicemail instead (codex r1 P1).
    const row = await withDeadline(
      db('call_log').where('twilio_call_sid', callSid).first('metadata').then((r) => r || false).catch(() => 'unconfirmed'),
      STAMP_DEADLINE_MS,
      'unconfirmed',
    );
    if (row === 'unconfirmed') {
      logger.warn(`[relay-complete] second failure for ${maskSid(callSid)} — owner read unconfirmed, voicemail instead of a ring`);
      return false;
    }
    const owner = row ? (parseJsonObject(row.metadata).relay_session_claim_owner || null) : null;
    logger.info(`[relay-complete] second failure for ${maskSid(callSid)} — office open, ringing staff`);
    const result = await appendRelayTransfer(req, twiml, callSid, { reason: 'transfer', owner: owner ? String(owner) : null }, recoveryFallback);
    if (result === 'unconfirmed') return false;
    if (result === 'voicemail') {
      // The ring fell to voicemail (no staff numbers / unconfirmed ring
      // claim): the reconnect claim had put the row back to in-progress and
      // nothing after this voicemail finalizes it — stamp the terminal
      // status here too (codex r5 P2). Fenced on the voicemail outcome.
      await withDeadline(
        db('call_log').where('twilio_call_sid', callSid).where('call_outcome', 'voicemail').update({ status: 'completed', updated_at: new Date() })
          .catch((err) => logger.warn(`[relay-complete] second-failure voicemail status stamp failed for ${maskSid(callSid)}: ${err.message}`)),
        STAMP_DEADLINE_MS,
      );
    }
    return true;
  } catch (err) {
    logger.warn(`[relay-complete] second-failure transfer skipped for ${maskSid(callSid)}: ${err.message}`);
    return false;
  }
}

// =========================================================================
// POST /api/webhooks/twilio/relay-sandbox — the ONLY test path for Sandy.
//
// The dead GA# sandbox number's voice URL points here (it used to point at a
// Twilio Function holding a copy of the WS secret; the secret now lives on
// the server only). Every sandbox call gets a call_log row with
// source='voice_relay_sandbox', so the relay session's transcript, latency
// summary and version stamps land through the SAME end() reconcile a
// production call uses — and every call reader (calls tab, unified inbox,
// KPIs, corpus miners, self-audits) excludes the source through
// relay-protocol.whereNotSandboxCall. The session itself is a DRY RUN: the ws
// upgrade proves the source from this row and the relay answers its write
// tools (lead, re-service, booking) without running them — a test call, or
// a stranger dialling the test number, can never create dispatch work.
//
// Cell selection: a two-digit DTMF code inside the first six seconds picks
// a relay profile (relay-profiles SANDBOX_CELLS; '99' = raw
// VOICE_RELAY_SANDBOX_ATTRS) — the audio runner sends it with `sendDigits`. A
// human caller who waits gets the production profile, i.e. exactly what a
// customer would hear — after the same recording disclosure MP3 every
// production inbound path plays. Fail closed: not the sandbox number ⇒ 403;
// relay not attached ⇒ a spoken notice and hangup, never a stranded call.
// Signature validation is the mount's (index.js), same as /voice.
// =========================================================================
const RELAY_SANDBOX_CELL_ACTION = '/api/webhooks/twilio/relay-sandbox/cell';
const RELAY_COMPLETE_ACTION_SANDBOX = `${RELAY_COMPLETE_ACTION}?sandbox=1`;
const SANDBOX_CELL_GATHER_TIMEOUT_SEC = 6;
// Remastered telephony disclosure WAV (-16 LUFS, 8 kHz mono PCM, trimmed dead air,
// exact FL §934.03 spoken notice preserved). Served publicly via express.static
// from client/public/audio/waves-greeting-notice.wav (same path pattern as
// ringback-us.wav and voicemail-tone.wav).
const PRACTICE_GREETING_PATH = '/audio/waves-greeting-notice.wav';

function practiceGreetingUrl(req) {
  const override = String(process.env.VOICE_SANDBOX_GREETING_URL || '').trim();
  if (override) {
    try {
      const parsed = new URL(override);
      if (parsed.protocol === 'https:' && parsed.hostname) return parsed.toString();
    } catch { /* fall through to deploy-local remastered WAV */ }
  }
  return `https://${sandboxRelayHost(req)}${PRACTICE_GREETING_PATH}`;
}

// ⭐ FAIL CLOSED ON A LIVE LINE. The sandbox is a DRY RUN: a registered Waves
// number pointed here would silently swallow genuine callers (no lead, no
// booking, no KPI). A number is sandbox-eligible only if the registry does
// not own it, or owns it as `unassigned` — the parking spot a retired line
// moves to (config/twilio-numbers.js). The AI toll-free line reports as a
// location, so it is refused like any other owned line.
let sandboxNumberWarned = null;
function sandboxNumber() {
  const n = toE164(process.env.VOICE_RELAY_SANDBOX_NUMBER || '') || null;
  if (!n) return null;
  const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  const parked = (TWILIO_NUMBERS.unassigned || []).some((u) => last10(u.number) === last10(n));
  if (TWILIO_NUMBERS.isOwnedNumber(n) && !parked) {
    if (sandboxNumberWarned !== n) {
      sandboxNumberWarned = n;
      logger.error(`[relay-sandbox] VOICE_RELAY_SANDBOX_NUMBER ${maskPhone(n)} is a REGISTERED Waves line — sandbox refused (park it under twilio-numbers.unassigned or pick an unregistered number)`);
    }
    return null;
  }
  return n;
}

function isSandboxCall(req) {
  const target = sandboxNumber();
  return !!target && toE164(req.body?.To || '') === target;
}

// GATE_VOICE_SANDBOX_RECORDING: a test call from a staff phone is recorded so
// it can be listened to and graded afterwards (the sandbox line keeps no audio
// otherwise, and a GPT-Live call keeps no words either). Twilio bills each
// recorded minute, hence the gate.
//
// WHO is recorded is decided ONCE per call, by the first verified delivery of
// the answer webhook (sandboxRecordingDecision), and stamped on the sandbox
// row. A redelivery reuses that stamp and never replaces it (a staff-number
// change between two deliveries must not turn a refusal into a recording), and
// the cell continuation only honours it (sandboxCellMayRecord, then the stamp
// on its ownership read). All of these must hold:
//   - the gate is on;
//   - Twilio verifiably signed the request. The shared middleware lets an
//     unsigned request through in its `log` and `disabled` modes, and an
//     unsigned request must never learn from the response which numbers are
//     staff numbers; it neither sets nor uses the stamp;
//   - the caller's carrier vouches for the number (STIR/SHAKEN full
//     attestation), so a spoofed caller ID is not a staff phone;
//   - the WHOLE number is a configured staff forward number (twilio-numbers
//     isStaffForwardE164). The last-ten-digit match the forwarding code uses
//     would admit a foreign number that ends in a staff number's digits.
// Each sandbox document places the instruction AFTER the recording disclosure
// has played in full and BEFORE its <Connect>, and exactly one of those
// documents runs to its <Connect> per call (digits abandon the answer
// document), so a call starts at most one recording. No
// recordingStatusCallback on purpose: /recording-status never hears of it, so
// the call-recording pipeline (transcription, extraction, leads) never sees a
// sandbox recording. Nothing in the portal deletes it: the test-call grader
// (an operator script outside this repo) fetches it from Twilio by CallSid
// and deletes it there once graded. Raw XML: the pinned twilio helper has no
// <Recording> noun.
const SANDBOX_RECORDING_XML = '<Start><Recording channels="dual" trim="do-not-trim"/></Start>';
const SANDBOX_RECORDING_STAMP = 'sandbox_recording_ok';

// What THIS answer delivery says. null = it has no say: the gate is off (the
// sandbox row and document are exactly what they were before the gate), or
// Twilio did not verifiably sign it (it may neither set nor use the stamp).
// true / false = a verified delivery's answer to "is this caller provably a
// staff phone".
function sandboxRecordingDecision(req) {
  if (!require('../config/feature-gates').voiceSandboxRecordingLive?.()) return null;
  if (!gptLiveRequestSigned(req)) return null;
  const { isFullAttestation } = require('../services/voice-agent/relay-context');
  return Boolean(isFullAttestation?.(req.body?.StirVerstat)) && TWILIO_NUMBERS.isStaffForwardE164(req.body?.From);
}

// The stamp as a row holds it: true or false once a verified answer delivery
// has decided, null before that (or when the metadata cannot be read).
function storedSandboxRecordingStamp(metadata) {
  let meta = metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  const value = meta && typeof meta === 'object' ? meta[SANDBOX_RECORDING_STAMP] : null;
  return typeof value === 'boolean' ? value : null;
}

// The cell continuation never decides again: it honours the answer webhook's
// stamp. Whether THIS cell request may record at all is settled before the row
// is read: the gate still on, its own verified signature, and a relay that can
// take the call (a recording must not start ahead of a <Connect> nothing will
// answer). The stamp itself then rides the handler's one ownership read
// (sandboxRowOwned), so the cell never waits on a second query.
function sandboxCellMayRecord(req) {
  return Boolean(require('../config/feature-gates').voiceSandboxRecordingLive?.()) && gptLiveRequestSigned(req) && isRelayAttached();
}

// The relay socket must open on THIS deploy: a branch bake-off on a Railway
// preview whose SERVER_DOMAIN is unset must not hand the call to production's
// socket, whose database has no sandbox row for it (codex r14 P1). The
// request's Host is Twilio-signature-covered, so it is trustworthy here.
function sandboxRelayHost(req) {
  return require('../services/voice-agent/relay-protocol').publicWsHost(req && req.headers && req.headers.host);
}
function sandboxRelayXml({ callSid, cell, req = null }) {
  const { buildRelayTwiML, RELAY_WS_PATH, spanishWelcomeGreeting } = require('../services/voice-agent/relay-protocol');
  const { FLUX_MULTILINGUAL_LANGUAGE } = require('../services/voice-agent/relay-profiles');
  const domain = sandboxRelayHost(req);
  const options = cell || activeRelayTwiMLOptions();
  const multilingual = options.language === FLUX_MULTILINGUAL_LANGUAGE;
  return buildRelayTwiML({
    wsUrl: `wss://${domain}${RELAY_WS_PATH}`,
    callSid,
    action: RELAY_COMPLETE_ACTION_SANDBOX,
    ...options,
    // Flux Multilingual (cell 10): the SAME Spanish welcome opener the
    // production Spanish-menu vestibule uses — buildRelayTwiML otherwise
    // defaults to the English defaultWelcomeGreeting(), which every OTHER
    // sandbox cell wants (codex r2 P2 on #4947).
    ...(multilingual ? { welcomeGreeting: spanishWelcomeGreeting() } : {}),
    // `language="multi"` (from `options` above) only tells Twilio's own
    // STT/TTS to auto-detect — it carries no Spanish signal into OUR OWN
    // prompt addendum / fallback copy / streaming-hold logic, which key off
    // RelayConversation.language. Mirror the Spanish-menu vestibule's own
    // `<Parameter lang=es>` marker (codex r1 P1 on #4947) so
    // relay-server.js's setup-frame resolution treats this leg as Spanish
    // the same way that leg is.
    ...(multilingual ? { parameters: { lang: 'es' } } : {}),
  });
}

// The profile the relay is about to open with lands on the sandbox row BEFORE
// the relay opens: a profile whose attributes make Twilio reject
// <ConversationRelay> never reaches the WS setup frame, so no session exists
// to stamp it at close — and that is exactly the profile a bake-off must be
// able to attribute. The fallback (production) profile counts too. Fail-soft:
// a stamp failure must not cost the caller the call.
// `clearWhenEmpty`: the Spanish leg follows an English response that already
// stamped the active profile; when the Spanish options resolve to nothing
// (an English-only profile was dropped) the row must say so, or the untuned
// leg is attributed to a profile it never used (codex r14 P2).
async function stampRelayProfile(callSid, opts, { clearWhenEmpty = false } = {}) {
  const has = Boolean(opts && opts.relayProfileId);
  if (!has && !clearWhenEmpty && process.env.GATE_VOICE_RELAY_RECOVERY !== 'true') return;
  const stamp = has
    ? {
        relay_profile_id: opts.relayProfileId,
        relay_attrs: opts.relayAttrs || {},
        // `relay_language` (Flux Multilingual's `language: 'multi'` today —
        // see relay-profiles.js) travels with the profile stamp so the one
        // permitted reconnect can restore it: without this,
        // readReconnectState rebuilt no language and the resumed leg
        // defaulted to en-US, silently dropping the Spanish marker the
        // FIRST leg's setup frame carried (codex r1 P2 on #4947). Written as
        // `null` — never omitted — for a profile with none: the merge below
        // is `COALESCE(metadata, '{}'::jsonb) || stamp`, which only
        // overwrites keys the RIGHT side actually carries, so omitting this
        // key on a re-stamp (e.g. a call moved off flux_multilingual_es_v1
        // onto a plain profile) would leave a STALE `"multi"` from the
        // earlier stamp in place (codex r2 P2 on #4947). readReconnectState
        // already treats a `null` relay_language exactly like an absent one
        // (falsy ⇒ no `language` key on the restored profile).
        relay_language: opts.language || null,
      }
    // Clearing wipes `relay_language` too — the merge keeps any key this
    // side omits, so a CallSid first stamped by cell 10 would otherwise keep
    // a stale "multi" after its profile was cleared (codex r3 P2 on #4947).
    : { relay_profile_id: null, relay_attrs: null, relay_language: null };
  try {
    await db('call_log')
      .where({ twilio_call_sid: callSid })
      .update({
        metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(stamp)]),
      });
  } catch (stampErr) {
    logger.warn(`[voice-relay] profile stamp failed ${maskSid(callSid)}: ${stampErr.message}`);
  }
}

// The call_log row for this CallSid exists AND carries the sandbox source —
// the row-level proof the WS upgrade will later trust. Returns that row, or
// null. `withMetadata` reads its metadata in the same query, for the cell
// handler that goes on to read the recording stamp from it.
async function sandboxRowOwned(callSid, { withMetadata = false } = {}) {
  const { VOICE_RELAY_SANDBOX_SOURCE } = require('../services/voice-agent/relay-protocol');
  const row = await db('call_log').where({ twilio_call_sid: callSid }).first(...(withMetadata ? ['source', 'metadata'] : ['source']));
  return row && row.source === VOICE_RELAY_SANDBOX_SOURCE ? row : null;
}

function refuseSandbox(req, res, why) {
  logger.warn(`[relay-sandbox] refused: ${why} (To=${maskPhone(req.body?.To)} ${maskSid(req.body?.CallSid)})`);
  return res.status(403).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
}

// =========================================================================
// POST /api/webhooks/twilio/tech-voice — the "Waves Tech" voice line
// (GATE_TECH_VOICE_LINE, dark). A technician calls TECH_VOICE_NUMBER from
// their own cell. Admission (services/tech-voice-line.js) runs BEFORE Twilio
// answers, so every refused call is a <Reject> Twilio does not bill: gate off,
// another number, an unknown caller, a CallSid another source owns, or a
// spent minute budget. No press-1 screen, no office ring, no voicemail, no
// recording. An admitted call is handed to the voice relay's tech session
// (services/voice-agent/tech-voice-conversation.js: PIN, then fixed
// commands; relay-server.js routes it by the call's tech_voice source), with
// keypad detection on for the PIN and a Twilio time limit of 3 minutes, the
// call's whole reservation. Any error rejects (fail closed: an unchecked call
// is never answered).
// =========================================================================
const TECH_VOICE_COMPLETE_ACTION = '/api/webhooks/twilio/tech-voice-complete';
const TECH_VOICE_TIME_LIMIT_S = 180;
const TECH_VOICE_GREETING = 'Waves Tech. Enter your PIN, then press pound.';

// Twilio's own stop: the call ends at its 3 reserved minutes even if the
// relay session never closes. Fail-soft: the relay's own cap, 150 seconds
// from admission (relay-server.js), still ends it inside the reservation.
// (relay-server.js) still ends it.
function capTechVoiceCall(callSid) {
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return;
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  void client.calls(callSid).update({ timeLimit: TECH_VOICE_TIME_LIMIT_S })
    .catch((err) => logger.warn(`[tech-voice] time limit not set for ${maskSid(callSid)} (${String(err?.code || err?.status || 'error')})`));
}

function techVoiceRelayXml({ callSid, req }) {
  const { buildRelayTwiML, RELAY_WS_PATH } = require('../services/voice-agent/relay-protocol');
  return buildRelayTwiML({
    // The host rule /relay-sandbox uses: the socket opens on THIS deploy.
    wsUrl: `wss://${sandboxRelayHost(req)}${RELAY_WS_PATH}`,
    callSid,
    action: TECH_VOICE_COMPLETE_ACTION,
    welcomeGreeting: TECH_VOICE_GREETING,
    relayAttrs: { dtmfDetection: 'true' },
  });
}

router.post('/tech-voice', async (req, res) => {
  const reject = () => {
    const twiml = new VoiceResponse();
    twiml.reject();
    return res.type('text/xml').send(twiml.toString());
  };
  const { CallSid, From, To, CallStatus, StirVerstat } = req.body || {};
  try {
    const admitted = await require('../services/tech-voice-line').admitTechVoiceCall(db, {
      callSid: CallSid, from: From, to: To, callStatus: CallStatus, stirVerstat: StirVerstat,
    });
    if (!admitted.ok) {
      logger.info(`[tech-voice] rejected ${maskSid(CallSid)} (${admitted.reason})`);
      return reject();
    }
    if (!require('../services/voice-agent/relay-server').isRelayAttached()) {
      // Admitted but nothing can answer: say so and hang up. The call bills
      // its first minute, settled from /call-status like any other.
      logger.error(`[tech-voice] relay not attached — admitted call ${maskSid(CallSid)} gets the notice`);
      const twiml = new VoiceResponse();
      twiml.say({ voice: SAY_VOICE }, 'The Waves tech line is not available right now. Goodbye.');
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }
    const xml = techVoiceRelayXml({ callSid: CallSid, req });
    capTechVoiceCall(CallSid);
    return res.type('text/xml').send(xml);
  } catch (err) {
    logger.error(`[tech-voice] admission failed for ${maskSid(CallSid)} (${String(err?.code || err?.name || 'error')})`);
    return reject();
  }
});

// POST /api/webhooks/twilio/tech-voice-complete — the <Connect action> of a
// tech voice line call: the relay session ended (the technician said goodbye,
// a PIN step closed it, the time cap, or the socket dropped). Nothing
// follows it: the call hangs up.
router.post('/tech-voice-complete', (req, res) => {
  const twiml = new VoiceResponse();
  twiml.hangup();
  res.type('text/xml').send(twiml.toString());
});

async function respondSandboxGatherRelay(req, res, callSid, recordingOk) {
  const twiml = new VoiceResponse();
  // The recording disclosure (FL §934.03 — the sandbox number is publicly
  // dialable and the relay transcribes every caller) plays INSIDE the cell
  // <Gather>, so digits count from the first second of the call: a runner
  // that sends its cell code at answer is heard (Twilio drops digits sent
  // before a <Gather> starts). A human caller presses nothing, hears the
  // whole disclosure, and falls through to the default relay in the SAME
  // document after the timeout. The cell continuation replays the
  // disclosure (a digit cut it short) and then renders the relay.
  const gather = twiml.gather({
    input: 'dtmf',
    numDigits: 2,
    timeout: SANDBOX_CELL_GATHER_TIMEOUT_SEC,
    action: RELAY_SANDBOX_CELL_ACTION,
    method: 'POST',
    // A document that records must not let a key cut the disclosure short
    // and then fall through to the recording. Twilio's default finish key
    // does exactly that: a lone "#" ends the <Gather> with no digits, so no
    // action is requested and the next verb runs. With no finish key every
    // key press is input, so it reaches the cell handler, which replays the
    // disclosure outside any <Gather> before it records.
    ...(recordingOk ? { finishOnKey: '' } : {}),
  });
  gather.play(practiceGreetingUrl(req));
  const gatherInner = twiml.toString().replace(/^<\?xml[^>]*\?>/, '').replace(/^<Response>/, '').replace(/<\/Response>$/, '');
  // No digits ⇒ this document's relay opens with the production profile.
  await stampRelayProfile(callSid, activeRelayTwiMLOptions());
  const relayXml = sandboxRelayXml({ callSid, req });
  logger.info(`[relay-sandbox] answering ${maskSid(callSid)} from=${maskPhone(req.body?.From)}`);
  return res.type('text/xml').send(relayXml.replace('<Response>', `<Response>${gatherInner}${recordingOk ? SANDBOX_RECORDING_XML : ''}`));
}

async function respondSandboxRelayCell(req, res, callSid, cell, recordingOk) {
  // Log only the static allowlisted profile ID (never raw query text).
  const profileLabel = cell ? cell.relayProfileId : 'production_profile';
  logger.info(`[relay-sandbox] direct profile → ${profileLabel} ${maskSid(callSid)}`);
  await stampRelayProfile(callSid, cell || activeRelayTwiMLOptions());
  const notice = new VoiceResponse();
  notice.play(practiceGreetingUrl(req));
  const noticeInner = notice.toString().replace(/^<\?xml[^>]*\?>/, '').replace(/^<Response>/, '').replace(/<\/Response>$/, '');
  return res.type('text/xml').send(sandboxRelayXml({ callSid, cell, req }).replace('<Response>', `<Response>${noticeInner}${recordingOk ? SANDBOX_RECORDING_XML : ''}`));
}

function resolveSandboxAnswerMode(req) {
  // Gate off ⇒ always the documented <Gather> keypad flow, byte-identical
  // regardless of any query parameter (?cell=71/72/99 included).
  if (!require('../config/feature-gates').voiceGptLiveTestLive()) return { kind: 'gather' };
  const mode = String(req.query?.mode || '').trim().toLowerCase();
  if (mode === 'menu') return { kind: 'gather' };
  const queryCell = String(req.query?.cell || '').trim();
  if (queryCell) {
    const liveCell = gptLiveCellFor(queryCell);
    if (liveCell) return { kind: 'gpt_live', liveCell };
    const { resolveSandboxCell } = require('../services/voice-agent/relay-profiles');
    const relayCell = resolveSandboxCell(queryCell);
    // Cell 99 explicitly selects the ConversationRelay raw-attrs path: when
    // VOICE_RELAY_SANDBOX_ATTRS is unset/invalid, keep the keypad fallback to
    // the production relay profile instead of reserving GPT-Live Marin.
    if (relayCell || queryCell === '99') return { kind: 'relay_cell', cell: relayCell };
  }
  if (process.env.VOICE_SANDBOX_MENU_DEFAULT === 'true') return { kind: 'gather' };
  if (process.env.VOICE_SANDBOX_V2_DEFAULT === 'true' && require('../config/feature-gates').voiceRealtimeV2Live()) {
    return { kind: 'gpt_live', liveCell: { cell: '73', voice: 'marin', engine: 'realtime_v2' } };
  }
  return { kind: 'gpt_live', liveCell: GPT_LIVE_DEFAULT_CELL };
}

router.post('/relay-sandbox', async (req, res) => {
  try {
    if (!isSandboxCall(req)) return refuseSandbox(req, res, 'not the sandbox number');
    const { CallSid, From, To, CallStatus } = req.body || {};
    if (!CallSid) return refuseSandbox(req, res, 'no CallSid');
    // GATE_VOICE_GPT_LIVE_TEST on (owner 2026-11-28): plain /relay-sandbox
    // connects straight to GPT-Live Marin (cell 71); ?cell=72 selects Delta,
    // ?cell=<code> selects a relay profile directly, and ?mode=menu preserves
    // the 2-digit <Gather> keypad menu for runners/testers. Any GPT-Live path
    // spends money (ledger reservation + Twilio REST time limit), so fail
    // closed on unsigned/tampered deliveries BEFORE any DB write.
    const answerMode = resolveSandboxAnswerMode(req);
    if (answerMode.kind === 'gpt_live' && !gptLiveRequestSigned(req)) {
      logger.warn(`[gpt-live] unsigned or invalid Twilio signature — refused ${maskSid(CallSid)}`);
      return gptLiveSayAndHangup(res, 'The GPT-Live test is not available right now. Goodbye.');
    }
    const twiml = new VoiceResponse();
    const { VOICE_RELAY_SANDBOX_SOURCE, RELAY_FAILED_OUTCOME } = require('../services/voice-agent/relay-protocol');
    // EVERY sandbox call gets its row (the public-route contract), the
    // relay-unavailable ones included — a failed bake-off attempt must be
    // attributable. Retry-safe on the CallSid unique index: a Twilio
    // redelivery re-renders the same TwiML without a second row.
    // Same per-CallSid advisory lock as /voice and /call-status (codex r10
    // P1): when the status callback wins the webhook-ordering race it has
    // already written its generic fallback row (source column NULL). This
    // request is Twilio-signed AND addressed to the sandbox number, so it is
    // the authority on what the call is — it ADOPTS that row (sandbox source,
    // no customer link) instead of losing the conflict and refusing the call.
    // Any row with a NON-null foreign source is left alone and refused below.
    // The caller's STIR attestation rides the row exactly as /voice stores it
    // (metadata.stir_verstat — what verifyInboundCaller reads), so a bake-off
    // from an A-attested known caller gets production's account context and
    // tool posture (codex r13 P2).
    // GATE_VOICE_SANDBOX_RECORDING: whether this call is recorded is decided by
    // the FIRST verified delivery and stamped beside the attestation it rests
    // on. Under the lock below a redelivery reuses the stored answer and writes
    // no stamp of its own (a gate that is off, or an unverified delivery,
    // writes none either and records nothing).
    const recordingDecision = sandboxRecordingDecision(req);
    let recordingOk = false;
    await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CallSid]);
      const existing = await trx('call_log').where({ twilio_call_sid: CallSid }).first('id', 'source', 'metadata');
      const storedDecision = existing ? storedSandboxRecordingStamp(existing.metadata) : null;
      const stampNow = recordingDecision !== null && storedDecision === null;
      recordingOk = recordingDecision !== null && (stampNow ? recordingDecision : storedDecision);
      const sandboxMeta = {
        relay_sandbox: true,
        stir_verstat: req.body.StirVerstat || null,
        ...(stampNow ? { [SANDBOX_RECORDING_STAMP]: recordingDecision } : {}),
      };
      if (!existing) {
        await trx('call_log').insert({
          direction: 'inbound',
          from_phone: toE164(From) || null,
          to_phone: toE164(To) || null,
          twilio_call_sid: CallSid,
          status: CallStatus || 'ringing',
          source: VOICE_RELAY_SANDBOX_SOURCE,
          metadata: JSON.stringify(sandboxMeta),
        });
      } else if (existing.source == null || existing.source === VOICE_RELAY_SANDBOX_SOURCE) {
        // NULL = /call-status's generic fallback row (adopt); sandbox-sourced =
        // /call-status saw the sandbox number first and wrote the row without
        // StirVerstat (merge the attestation in). Either way the row is ours.
        await trx('call_log').where({ id: existing.id }).update({
          source: VOICE_RELAY_SANDBOX_SOURCE,
          customer_id: null,
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(sandboxMeta)]),
          updated_at: new Date(),
        });
      }
    });
    // ⭐ FAIL CLOSED ON A FOREIGN ROW. The WS upgrade derives `sandbox` from
    // this row's source, so a pre-existing row with a NON-sandbox source under
    // this CallSid would open a PRODUCTION session for a call admitted through
    // the sandbox route. The row must be ours.
    if (!(await sandboxRowOwned(CallSid))) return refuseSandbox(req, res, 'call_log row is not sandbox-sourced');
    if (!isRelayAttached()) {
      logger.warn(`[relay-sandbox] relay not attached — hanging up ${maskSid(CallSid)}`);
      // The same terminal stamp /relay-complete?sandbox=1 writes, with the reason.
      await db('call_log')
        .where({ twilio_call_sid: CallSid })
        .update({
          status: 'failed',
          call_outcome: RELAY_FAILED_OUTCOME,
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ relay_sandbox_failed: 'relay_not_attached' })]),
          updated_at: new Date(),
        });
      twiml.say({ voice: SAY_VOICE }, 'The voice relay is not attached on this deploy. Goodbye.');
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }
    // Direct GPT-Live default (Marin 71, or ?cell=72 Delta): one short
    // remastered disclosure clip, then straight into the Media Stream.
    if (answerMode.kind === 'gpt_live') {
      return await respondGptLiveCell(req, res, CallSid, answerMode.liveCell, recordingOk ? SANDBOX_RECORDING_XML : '');
    }
    if (answerMode.kind === 'relay_cell') {
      return await respondSandboxRelayCell(req, res, CallSid, answerMode.cell, recordingOk);
    }
    return await respondSandboxGatherRelay(req, res, CallSid, recordingOk);
  } catch (err) {
    logger.error(`[relay-sandbox] error: ${err.message}`);
    return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

// =========================================================================
// GPT-Live trial (GATE_VOICE_GPT_LIVE_TEST, owner 2026-11-19, spend cap $5).
// Owner 2026-11-28 explicit approval: make GPT-Live Marin (cell 71) the direct
// default on /relay-sandbox (941-241-2993) with no keypad wait or double replay.
// Spend impact vs replaced ConversationRelay default: OpenAI GPT-Live ($0.05/min)
// + Twilio Media Streams (~$0.004/min) = ~$0.054/min, cheaper per minute than
// Twilio ConversationRelay ($0.07/min + LLM/TTS), bounded by the $5 OpenAI
// ledger cap and 10-min call cap (~1-2 test calls/day ≈ $0.11-$0.22/day,
// $3-$5/mo hard-capped on voice minutes). Cell codes 71 / 72 remain callable
// via /relay-sandbox?cell=72, /relay-sandbox?mode=menu, and /relay-sandbox/cell.
// Twilio does not allow a query string on a <Stream> url, so the CallSid and
// the per-call token ride as path segments of /ws/voice-live/.
// =========================================================================
const GPT_LIVE_COMPLETE_ACTION = '/api/webhooks/twilio/relay-sandbox/live-complete';
const GPT_LIVE_CELLS = new Map([['71', 'marin'], ['72', 'delta'], ['73', 'marin']]);
const GPT_LIVE_DEFAULT_CELL = Object.freeze({ cell: '71', voice: 'marin' });
const GPT_LIVE_TIME_LIMIT_S = 600;
const GPT_LIVE_DEFAULT_MAX_USD = 5; // the owner's spend yes, 2026-11-19: $5 of OpenAI charges in all
const GPT_LIVE_BUDGET_LOCK = 'voice_gpt_live_budget';
const GPT_LIVE_PROD_DEFAULT_MONTHLY_USD = 50; // owner 2026-11-29 monthly safety cap ($0.054/min ~ $20-$40/mo normal)
const GPT_LIVE_PROD_BUDGET_LOCK = 'voice_gpt_live_prod_budget';
// The spend ledger is its own table (migration 20261120020000), never call_log:
// call_log rows can be deleted (spam disposition, orphan cleanup), and a
// deleted row must not give back billed spend. A row counts its settled cost,
// else its reservation: a call whose summary never landed keeps it for good.
const GPT_LIVE_LEDGER = 'voice_gpt_live_ledger';
const GPT_LIVE_SPENT_SQL = 'COALESCE(SUM(COALESCE(cost_usd, reserved_usd)), 0) AS usd';
// A reservation whose stream never opened within the stream token's life (the
// caller hung up during the disclosure) used nothing: the next reservation
// releases it at $0. The upgrade admits only an unreleased row, so a late
// stream cannot reopen it.
const GPT_LIVE_ADMIT_WINDOW_S = 6 * 60; // CALL_TOKEN_TTL_MS (5 min) + 1 min
const GPT_LIVE_UNCLAIMED_SQL = "(metadata->'gpt_live') IS NULL";

function gptLiveCellFor(digits) {
  if (!GPT_LIVE_CELLS.has(digits)) return null;
  const gates = require('../config/feature-gates');
  if (!gates.voiceGptLiveTestLive()) return null;
  if (digits === '73') return gates.voiceRealtimeV2Live() ? { cell: '73', voice: 'marin', engine: 'realtime_v2' } : null;
  return { cell: digits, voice: GPT_LIVE_CELLS.get(digits) };
}

function parseNonNegativeBudgetUsd(raw, defaultValue) {
  if (raw === undefined) return defaultValue;
  const text = String(raw).trim();
  const value = Number(text);
  return /^\d+(\.\d{1,4})?$/.test(text) && Number.isFinite(value) ? value : null;
}

// The default applies only when the variable is absent. A set value that is
// not a plain, finite non-negative number with at most 4 decimals (the
// ledger's $0.0001 scale): "", "$1", "-1", "five", "0.52499", or 400 digits
// that overflow to Infinity, is a mistake: null, and the reservation refuses
// the call rather than guess a cap.
function gptLiveMaxUsd() {
  return parseNonNegativeBudgetUsd(process.env.VOICE_GPT_LIVE_TEST_MAX_USD, GPT_LIVE_DEFAULT_MAX_USD);
}
function gptLiveProdMonthlyMaxUsd() {
  return parseNonNegativeBudgetUsd(process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD, GPT_LIVE_PROD_DEFAULT_MONTHLY_USD);
}

// Reserve one call's worst-case OpenAI cost (live-bridge PER_CALL_RESERVE_USD:
// the 10 minute cap plus the backend cap) BEFORE a stream token exists, and
// stamp the call_log row the WS upgrade requires. One transaction-scoped lock
// makes the ledger read, the ledger claim and the stamp one step, so two calls
// cannot both spend the same balance. The claim is single-use per CallSid (the
// ledger's primary key, and a stamp only on a row with no gpt_live yet), so a
// repeated cell request never mints a second token. Twilio retries a voice
// webhook only when its connection fails (default retry policy `ct`; this
// route sets no connection override), so a retry never follows a committed
// reservation. Returns false when the
// reservation does not fit under the cap; a database error, or a call already
// claimed, throws and the caller refuses the call (fail closed).
async function reserveGptLiveCall(callSid, { cell, voice, engine = null, token }) {
  const { callTokenDigest } = require('../services/voice-agent/relay-protocol');
  const { PER_CALL_RESERVE_USD } = require('../services/voice-agent/live-bridge');
  return db.transaction(async (trx) => {
    const maxUsd = gptLiveMaxUsd();
    if (maxUsd === null) throw new Error('VOICE_GPT_LIVE_TEST_MAX_USD is not a plain non-negative number');
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [GPT_LIVE_BUDGET_LOCK]);
    await trx(GPT_LIVE_LEDGER)
      .where({ mode: 'sandbox' })
      .whereNull('admitted_at')
      .whereNull('cost_usd')
      .whereRaw("created_at < now() - (? * interval '1 second')", [GPT_LIVE_ADMIT_WINDOW_S])
      .update({ cost_usd: 0, settled_at: trx.fn.now() });
    const row = await trx(GPT_LIVE_LEDGER).where({ mode: 'sandbox' }).first(trx.raw(GPT_LIVE_SPENT_SQL));
    // Whole ten-thousandths of a dollar (the ledger's numeric(10,4) scale), so
    // the comparison is exact: 0.0450 + 0.525 must fit a 0.57 cap.
    const units = (usd) => Math.round(Number(usd) * 10000);
    if (units(row && row.usd) + units(PER_CALL_RESERVE_USD) > units(maxUsd)) return false;
    const claimed = await trx(GPT_LIVE_LEDGER)
      .insert({ call_sid: callSid, reserved_usd: PER_CALL_RESERVE_USD })
      .onConflict('call_sid').ignore()
      .returning('call_sid');
    if (!claimed || !claimed.length) throw new Error('call already claimed a GPT-Live reservation');
    // stream_token_sha256 binds the reservation to the one token issued here.
    const stamp = { gpt_live: { cell, voice, ...(engine ? { engine } : {}), started_at: new Date().toISOString(), reserved_usd: PER_CALL_RESERVE_USD, stream_token_sha256: callTokenDigest(token) } };
    const updated = await trx('call_log')
      .where({ twilio_call_sid: callSid })
      .whereRaw(GPT_LIVE_UNCLAIMED_SQL)
      .update({ metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(stamp)]) });
    if (!updated) throw new Error('no unstamped call_log row for this call');
    return true;
  });
}

async function claimOrReuseProductionLedgerRow(trx, { callSid, maxUsd, reserveUsd, reuseUnadmitted }) {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [GPT_LIVE_PROD_BUDGET_LOCK]);
  await trx(GPT_LIVE_LEDGER)
    .where({ mode: 'production' })
    .whereNull('admitted_at')
    .whereNull('cost_usd')
    .whereRaw("created_at < now() - (? * interval '1 second')", [GPT_LIVE_ADMIT_WINDOW_S])
    .update({ cost_usd: 0, settled_at: trx.fn.now() });

  if (reuseUnadmitted) {
    const existing = await trx(GPT_LIVE_LEDGER)
      .where({ call_sid: callSid, mode: 'production' })
      .first('admitted_at', 'cost_usd');
    if (existing) {
      if (existing.admitted_at != null || existing.cost_usd != null) {
        throw new Error('call already used or settled its GPT-Live reservation');
      }
      return { ok: true, reused: true };
    }
  }

  const row = await trx(GPT_LIVE_LEDGER)
    .where({ mode: 'production' })
    .whereRaw("created_at >= (date_trunc('month', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York')")
    .first(trx.raw(GPT_LIVE_SPENT_SQL));
  const units = (usd) => Math.round(Number(usd) * 10000);
  if (units(row && row.usd) + units(reserveUsd) > units(maxUsd)) return { ok: false, reused: false };
  const claimed = await trx(GPT_LIVE_LEDGER)
    .insert({ call_sid: callSid, mode: 'production', reserved_usd: reserveUsd })
    .onConflict('call_sid').ignore()
    .returning('call_sid');
  if (!claimed || !claimed.length) throw new Error('call already claimed a GPT-Live reservation');
  return { ok: true, reused: false };
}

// Production monthly GPT-Live budget reservation (mode = 'production', ET
// calendar month boundary, separate advisory lock so sandbox testing and
// production calls never consume each other's budget). Returns true when
// reserved + stamped on an eligible non-internal call_log row, false when the
// monthly cap is full, or throws on config/DB error (callers fail open to
// Waves voicemail). When reuseUnadmitted=true (/voice?lang=menu reentry after
// the initial <Gather> already reserved this CallSid), reuses an existing
// unadmitted/unsettled reservation and rotates its stream token atomically.
async function reserveGptLiveProductionCall(callSid, {
  voice = 'marin', engine = null, token, language = null, resetStatus = false, reuseUnadmitted = false,
}) {
  const { callTokenDigest, INTERNAL_CALL_SOURCES } = require('../services/voice-agent/relay-protocol');
  const { PER_CALL_RESERVE_USD } = require('../services/voice-agent/live-bridge');
  return db.transaction(async (trx) => {
    const maxUsd = gptLiveProdMonthlyMaxUsd();
    if (maxUsd === null) throw new Error('VOICE_GPT_LIVE_MONTHLY_BUDGET_USD is not a plain non-negative number');
    const claim = await claimOrReuseProductionLedgerRow(trx, {
      callSid, maxUsd, reserveUsd: PER_CALL_RESERVE_USD, reuseUnadmitted,
    });
    if (!claim.ok) return false;
    const stamp = {
      gpt_live: {
        mode: 'production',
        voice,
        started_at: new Date().toISOString(),
        reserved_usd: PER_CALL_RESERVE_USD,
        stream_token_sha256: callTokenDigest(token),
        ...(engine ? { engine } : {}),
        ...(language ? { language } : {}),
      },
      ...(language === 'es' ? { caller_language: 'es' } : {}),
    };
    const excludedSources = [...INTERNAL_CALL_SOURCES, 'collections_voice'];
    const rowStampPredicate = claim.reused ? "(metadata->'gpt_live'->>'mode') = 'production'" : GPT_LIVE_UNCLAIMED_SQL;
    const updated = await trx('call_log')
      .where({ twilio_call_sid: callSid })
      .whereRaw(rowStampPredicate)
      .where((q) => q.whereNull('source').orWhereNotIn('source', excludedSources))
      .update({
        answered_by: 'ai_agent',
        ...(resetStatus ? { status: 'in-progress', call_outcome: null } : {}),
        metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(stamp)]),
        updated_at: new Date(),
      });
    if (!updated) throw new Error('no eligible unstamped call_log row for production GPT-Live');
    return true;
  });
}

function buildProductionGptLiveTwiML({ routingConfig, callSid, token, greetingUrl = null, vestibule = null, language = null, playSpanishWelcome = false }) {
  const { liveStreamUrl, spanishWelcomeGreeting, LIVE_COMPLETE_ACTION } = require('../services/voice-agent/relay-protocol');
  const host = new URL(String(routingConfig?.agentEndpoint || '').trim()).host;
  const action = language === 'es' ? `${LIVE_COMPLETE_ACTION}?lang=es` : LIVE_COMPLETE_ACTION;
  const twiml = new VoiceResponse();
  if (playSpanishWelcome) twiml.say(SPANISH_SAY, spanishWelcomeGreeting());
  else if (greetingUrl || vestibule) appendLanguageVestibule(twiml, { greetingUrl, vestibule });
  const connect = twiml.connect({ action });
  connect.stream({ url: liveStreamUrl(host, callSid, token) });
  return twiml.toString();
}

async function tryStartProductionGptLive({
  callSid, routingConfig, greetingUrl = null, vestibule = null, language = null,
  playSpanishWelcome = false, resetStatus = false, reuseUnadmitted = false, timeoutRestore = null,
}) {
  const { mintCallToken, LIVE_PROD_TOKEN_AUDIENCE } = require('../services/voice-agent/relay-protocol');
  const token = mintCallToken(callSid, { audience: LIVE_PROD_TOKEN_AUDIENCE });
  if (!token) return { ok: false, reason: 'no_token' };
  const engine = require('../config/feature-gates').voiceRealtimeV2Live() ? 'realtime_v2' : null;
  const reservePromise = reserveGptLiveProductionCall(callSid, { voice: 'marin', engine, token, language, resetStatus, reuseUnadmitted })
    .catch((err) => {
      logger.warn(`[gpt-live-prod] reservation failed for ${maskSid(callSid)} code=${String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32)}`);
      return false;
    });
  const reserved = await withDeadline(reservePromise, STAMP_DEADLINE_MS, 'timeout');
  if (reserved === 'timeout' && timeoutRestore) {
    void reservePromise
      .then((won) => (won ? timeoutRestore() : 0))
      .catch((err) => logger.warn(`[gpt-live-prod] late reservation compensation failed for ${maskSid(callSid)}: ${err.message}`));
  }
  if (reserved === true) {
    capGptLiveCall(callSid);
    return {
      ok: true,
      xml: buildProductionGptLiveTwiML({
        routingConfig, callSid, token, greetingUrl, vestibule, language, playSpanishWelcome,
      }),
    };
  }
  return { ok: false, reason: reserved === 'timeout' ? 'timeout' : 'declined' };
}

async function buildGptLiveFallbackVoicemailTwiml({ callSid, greetingUrl = null, language = null, playSpanishDisclosure = false, numberConfig = null }) {
  const { spanishWelcomeGreeting } = require('../services/voice-agent/relay-protocol');
  const twiml = new VoiceResponse();
  if (playSpanishDisclosure) twiml.say(SPANISH_SAY, spanishWelcomeGreeting());
  else if (greetingUrl) appendLanguageVestibule(twiml, { greetingUrl, vestibule: null });
  if (callSid) {
    await withDeadline(
      db('call_log').where('twilio_call_sid', callSid)
        .update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() })
        .catch(() => null),
      STAMP_DEADLINE_MS,
      null,
    );
    queueVoiceMessageSync(callSid);
  }
  appendVoicemailRecording(twiml, { language, numberConfig });
  return twiml.toString();
}

// Twilio's own stop at 10 minutes, in case the bridge never closes. Fail-soft:
// the bridge's own cap ends the session at the same mark.
function capGptLiveCall(callSid) {
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return;
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  void client.calls(callSid).update({ timeLimit: GPT_LIVE_TIME_LIMIT_S })
    .catch((err) => logger.warn(`[gpt-live] time limit not set for ${maskSid(callSid)} (${String(err?.code || err?.status || 'error')})`));
}

// The live cell spends money (a ledger reservation and a Twilio REST update),
// so it needs a verified Twilio signature itself: the shared middleware lets an
// unsigned request through in its `log` and `disabled` modes. No auth token,
// no header or a bad one: refused before any write.
function gptLiveRequestSigned(req) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const signature = typeof req.get === 'function' ? req.get('X-Twilio-Signature') : undefined;
  if (!authToken || typeof signature !== 'string' || !signature) return false;
  const { reconstructUrl } = require('../middleware/twilio-signature');
  return twilio.validateRequest(authToken, signature, reconstructUrl(req), req.body || {});
}

function gptLiveSayAndHangup(res, text) {
  const twiml = new VoiceResponse();
  twiml.say({ voice: SAY_VOICE }, text);
  twiml.hangup();
  return res.type('text/xml').send(twiml.toString());
}

// Plays the remastered FL §934.03 disclosure clip once in full before any
// recording or media stream begins (direct /relay-sandbox answer or /cell).
function gptLiveStreamXml(req, callSid, token, recordingXml = '') {
  const twiml = new VoiceResponse();
  twiml.play(practiceGreetingUrl(req));
  const connect = twiml.connect({ action: GPT_LIVE_COMPLETE_ACTION });
  connect.stream({ url: require('../services/voice-agent/relay-protocol').liveStreamUrl(sandboxRelayHost(req), callSid, token) });
  return twiml.toString().replace('<Connect', `${recordingXml}<Connect`);
}

async function respondGptLiveCell(req, res, callSid, { cell, voice, engine = null }, recordingXml = '') {
  if (!isRelayAttached()) {
    logger.warn(`[gpt-live] relay not attached — hanging up ${maskSid(callSid)}`);
    return gptLiveSayAndHangup(res, 'The voice relay is not attached on this deploy. Goodbye.');
  }
  try {
    // Signed for /ws/voice-live/ only: the relay socket refuses it.
    const { mintCallToken, LIVE_TOKEN_AUDIENCE } = require('../services/voice-agent/relay-protocol');
    const token = mintCallToken(callSid, { audience: LIVE_TOKEN_AUDIENCE });
    if (!token) throw new Error('no call token (VOICE_RELAY_WS_SECRET unset)');
    if (!(await reserveGptLiveCall(callSid, { cell, voice, engine, token }))) {
      logger.warn(`[gpt-live] budget used up — refused ${maskSid(callSid)} cell ${cell}`);
      return gptLiveSayAndHangup(res, 'The GPT-Live test budget is used up. Goodbye.');
    }
    capGptLiveCall(callSid);
    logger.info(`[gpt-live] cell ${cell} voice ${voice} ${maskSid(callSid)}`);
    return res.type('text/xml').send(gptLiveStreamXml(req, callSid, token, recordingXml));
  } catch (err) {
    // A bounded code only: the stamp update binds the caller's numbers, and a database error message can echo bindings.
    logger.error(`[gpt-live] refused ${maskSid(callSid)} (fail closed) code=${String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32)}`);
    return gptLiveSayAndHangup(res, 'The GPT-Live test is not available right now. Goodbye.');
  }
}

// The <Connect action> of a GPT-Live call: the stream ended (caller hung up,
// the 10 minute cap, or the bridge closed). Nothing follows it: hang up.
router.post('/relay-sandbox/live-complete', (req, res) => {
  if (!isSandboxCall(req)) return refuseSandbox(req, res, 'not the sandbox number');
  const twiml = new VoiceResponse();
  twiml.hangup();
  return res.type('text/xml').send(twiml.toString());
});

router.post('/relay-sandbox/cell', async (req, res) => {
  try {
    if (!isSandboxCall(req)) return refuseSandbox(req, res, 'not the sandbox number');
    const { CallSid } = req.body || {};
    if (!CallSid) return refuseSandbox(req, res, 'no CallSid');
    // The same ownership check the answer handler applies: no relay renders
    // over a row that is not sandbox-sourced. GATE_VOICE_SANDBOX_RECORDING: a
    // request that may record reads the answer webhook's stamp in this same
    // query; any other request reads exactly what it read before the gate.
    const mayRecord = sandboxCellMayRecord(req);
    const ownedRow = await sandboxRowOwned(CallSid, { withMetadata: mayRecord });
    if (!ownedRow) return refuseSandbox(req, res, 'call_log row is not sandbox-sourced');
    const recordingXml = mayRecord && storedSandboxRecordingStamp(ownedRow.metadata) === true ? SANDBOX_RECORDING_XML : '';
    const digits = String(req.body?.Digits || '').trim();
    // GATE_VOICE_GPT_LIVE_TEST: 71 / 72 hand the call to the GPT-Live bridge.
    // Gate off (or any other digits) ⇒ the production code path below.
    const liveCell = gptLiveCellFor(digits);
    if (liveCell && !gptLiveRequestSigned(req)) {
      logger.warn(`[gpt-live] unsigned or invalid Twilio signature — refused ${maskSid(CallSid)}`);
      return gptLiveSayAndHangup(res, 'The GPT-Live test is not available right now. Goodbye.');
    }
    if (liveCell) return await respondGptLiveCell(req, res, CallSid, liveCell, recordingXml);
    const { resolveSandboxCell } = require('../services/voice-agent/relay-profiles');
    const cell = resolveSandboxCell(digits);
    logger.info(`[relay-sandbox] cell "${digits}" → ${cell ? cell.relayProfileId : 'production profile'} ${maskSid(CallSid)}`);
    await stampRelayProfile(CallSid, cell || activeRelayTwiMLOptions());
    // A digit INTERRUPTS the disclosure nested in the answer <Gather> (same
    // rule as the language menu above), and Twilio does not report whether
    // the <Play> completed — so the continuation replays the complete
    // disclosure before the relay transcribes a word. Unconditional.
    const replay = new VoiceResponse();
    replay.play(practiceGreetingUrl(req));
    const replayInner = replay.toString().replace(/^<\?xml[^>]*\?>/, '').replace(/^<Response>/, '').replace(/<\/Response>$/, '');
    return res.type('text/xml').send(sandboxRelayXml({ callSid: CallSid, cell, req }).replace('<Response>', `<Response>${replayInner}${recordingXml}`));
  } catch (err) {
    logger.error(`[relay-sandbox] cell error: ${err.message}`);
    return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

// =========================================================================
// POST /api/webhooks/twilio/agent-fallback — runs when the AI agent <Dial>
// completes. Agent answered (DialCallStatus 'completed') → end the call. Agent
// unreachable (no-answer/busy/failed/unknown) → fall OPEN to the Waves
// voicemail so the caller is never left in dead air.
// =========================================================================
router.post('/agent-fallback', async (req, res) => {
  const twiml = new VoiceResponse();
  const dialStatus = String(req.body?.DialCallStatus || '').toLowerCase();
  const callSid = req.body?.CallSid;
  const agentDuration = parseInt(req.body?.DialCallDuration || 0, 10) || 0;
  try {
    if (dialStatus === 'completed') {
      // Agent answered & handled the call — reconcile status/outcome AND the
      // agent-leg duration so logs/metrics reflect the real AI conversation
      // instead of the prior staff-leg status ('ringing' answers-first, or
      // 'no-answer'/30s after-dial backstop).
      if (callSid) {
        await db('call_log').where('twilio_call_sid', callSid)
          .update({ status: 'completed', answered_by: 'ai_agent', call_outcome: 'ai_handled', duration_seconds: agentDuration, updated_at: new Date() })
          .catch((e) => logger.warn(`[agent-fallback] call_log update failed: ${e.message}`));
      }
    } else {
      // Agent unreachable → fall open to voicemail; reflect the agent-leg status.
      if (callSid) {
        await db('call_log').where('twilio_call_sid', callSid)
          .update({ status: dialStatus || 'no-answer', answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() })
          .catch((e) => logger.warn(`[agent-fallback] call_log update failed: ${e.message}`));
      }
      appendVoicemailRecording(twiml, { numberConfig: numberConfigForWebhook(req) });
    }
  } catch (err) {
    logger.error(`[agent-fallback] error; falling back to voicemail: ${err.message}`);
    appendVoicemailRecording(twiml, { numberConfig: numberConfigForWebhook(req) });
  }
  // Re-sync the unified messages row so Customer 360 / comms timeline pick up the
  // final answered_by/status/duration of the AI leg (it was created + synced at
  // /voice and /call-complete before the agent leg finished).
  if (callSid) queueVoiceMessageSync(callSid);
  res.type('text/xml').send(twiml.toString());
});

// =========================================================================
// POST /api/webhooks/twilio/inbound-forward-screen — press-1 screen for staff
//
// Runs on the forwarded staff leg before Twilio bridges the customer. This
// keeps Adam/Virginia's carrier voicemail from answering the customer call.
// A human must press 1; voicemail systems time out and hang up, allowing the
// parent <Dial> to continue or fall through to the Waves-owned voicemail path.
// =========================================================================
router.post('/inbound-forward-screen', (req, res) => {
  try {
    // Generic prompt only — the caller's identity is announced after press-1 (in
    // /inbound-forward-accept), never here. Carrier voicemail commonly answers
    // this leg before timing out, and would record whatever is spoken, so no
    // caller name/number may be read until a human has accepted. "Waves" still
    // signals a business call vs a personal one. No DB lookup here, so a database
    // hiccup can never stop the screening prompt from playing.
    const twiml = new VoiceResponse();
    appendForwardScreen(twiml, '/api/webhooks/twilio/inbound-forward-accept');
    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`Inbound forward screen error: ${err.message}`);
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

function notifyScreenPopAfterAccept(parentCallSid) {
  if (!parentCallSid) return;
  void require('../services/call-screen-pop')
    .notifyInboundCallScreenPop({ callSid: parentCallSid, stage: 'answered' })
    .catch((err) => logger.warn(`[call-screen-pop] answer notify skipped: ${err?.code || err?.name || 'error'}`));
}

// GATE_LIVE_CALL_TRANSCRIPTION (dark; owner 2026-11-16 "ok build all"): a human
// pressed 1 (today's ring or the conference ring), so the caller's call starts live
// transcription (services/live-call-transcription.js). Runs after the TwiML is sent and
// never throws: the connect must not wait on, or fail with, a Twilio REST call.
function startLiveTranscriptionAfterAccept(parentCallSid, callRow) {
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!parentCallSid || !isEnabled('liveCallTranscription')) return;
    const language = parseJsonObject(callRow?.metadata).caller_language === 'es' ? 'es' : null;
    require('../services/live-call-transcription')
      .startLiveTranscription({ parentCallSid, language })
      .catch((err) => logger.warn(`[live-transcription] start failed for ${maskSid(parentCallSid)}: ${err.message}`));
  } catch (err) {
    logger.warn(`[live-transcription] start skipped for ${maskSid(parentCallSid)}: ${err.message}`);
  }
}

// =========================================================================
// POST /api/webhooks/twilio/inbound-forward-accept — accept/reject staff leg
// =========================================================================
router.post('/inbound-forward-accept', async (req, res) => {
  try {
    const digits = String(req.body?.Digits || '').trim();
    const twiml = new VoiceResponse();
    const parentCallSid = req.body?.ParentCallSid || null;
    let callRow = null;

    if (digits === '1') {
      await rememberForwardAccept({
        parentCallSid,
        dialCallSid: req.body?.CallSid,
        answeredByNumber: req.body?.To || req.body?.Called,
      });
      // Announce who's calling now that a human has accepted. This is enrichment
      // only — a lookup failure must never break the connect, so fall back to a
      // generic confirmation on any error.
      if (parentCallSid) {
        try {
          callRow = await db('call_log')
            .where('twilio_call_sid', parentCallSid)
            .select('metadata', 'from_phone', 'call_outcome')
            .first();
        } catch (lookupErr) {
          logger.warn(`[voice] forward-accept caller lookup failed for ${maskSid(parentCallSid)}: ${lookupErr.message}`);
        }
      }
      twiml.say({ voice: SAY_VOICE }, connectingAnnouncement(callRow));
    } else {
      twiml.say({ voice: SAY_VOICE }, 'Goodbye.');
      twiml.hangup();
    }

    res.type('text/xml').send(twiml.toString());
    if (digits === '1') {
      startLiveTranscriptionAfterAccept(parentCallSid, callRow);
      notifyScreenPopAfterAccept(parentCallSid);
    }
  } catch (err) {
    logger.error(`Inbound forward accept error: ${err.message}`);
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

// =========================================================================
// POST /api/webhooks/twilio/live-transcription — Real-Time Transcription events
//
// GATE_LIVE_CALL_TRANSCRIPTION: Twilio posts transcription-started / -content /
// -stopped / -error here for a transcription startLiveTranscriptionAfterAccept
// began. Signed at the mount like every Twilio callback. Only a call the start
// claimed is written to; every outcome answers 200 so Twilio never retries a
// stored event, and a failed write is logged, never surfaced.
// =========================================================================
router.post('/live-transcription', async (req, res) => {
  try {
    await require('../services/live-call-transcription').recordLiveTranscriptionEvent(req.body || {});
  } catch (err) {
    // The error code only: knex puts the failed query and its values (the transcript text) in err.message.
    logger.warn(`[live-transcription] event not stored for ${maskSid(req.body?.CallSid)}: ${err?.code || err?.name || 'error'}`);
  }
  res.sendStatus(200);
});

// =========================================================================
// POST /api/webhooks/twilio/recording-status — Recording completed callback
// =========================================================================
router.post('/recording-status', async (req, res) => {
  try {
    const { CallSid, RecordingSid, RecordingUrl, RecordingDuration, RecordingStatus } = req.body;

    if (RecordingStatus === 'completed' && CallSid) {
      const recordingData = {
        recording_url: RecordingUrl ? RecordingUrl + '.mp3' : null,
        recording_sid: RecordingSid,
        recording_duration_seconds: parseInt(RecordingDuration || 0),
        transcription_status: 'pending',
        updated_at: new Date(),
      };

      // For inbound calls answered via <Dial record="record-from-answer-dual">,
      // Twilio attaches the recording to the *child* dial leg — its CallSid
      // differs from the parent inbound CallSid we wrote at /voice. The
      // recording-status callback also carries `ParentCallSid`, which lets
      // us land the recording on the correct parent row. Trying parent
      // first means the by-CallSid match below only catches the rare
      // single-leg / non-dial cases (e.g. voicemail recording on the parent).
      const ParentCallSid = req.body.ParentCallSid || null;
      const requestFrom = req.body.From || null;
      const requestTo = req.body.To || null;

      // PAN-quarantined rows must never re-attach audio: the built-in
      // transcription webhook can flag + quarantine BEFORE this callback
      // delivers the recording URL, and storing it here would put the card
      // audio right back on the row/message (Codex #2676 round-5 P1). The
      // updates skip quarantined rows; the freshly delivered recording is
      // then deleted at Twilio below instead of stored.
      const notQuarantined = function notQuarantined() {
        this.whereNull('transcription_metadata')
          .orWhereRaw("(transcription_metadata::jsonb ->> 'pan_detected') IS DISTINCT FROM 'true'");
      };
      // Resolve the row FIRST (parent preferred, child fallback) so the
      // attach is decided against what the row already holds — see
      // decideRecordingAttach. The guarded UPDATE below still carries the
      // quarantine predicate and a recording_sid fence, so a stamp or a
      // competing delivery landing between this read and the write makes
      // the write skip instead of overwriting.
      // processing_generation: a duplicate delivery's timers are scheduled
      // on it (an attach or a replace takes the one its write returns).
      const ATTACH_COLUMNS = [
        'id', 'twilio_call_sid', 'recording_sid', 'recording_url', 'recording_duration_seconds',
        'processing_status', 'transcription_metadata', 'metadata', 'processing_generation',
      ];
      let targetRow = null;
      if (ParentCallSid) {
        targetRow = await db('call_log').where('twilio_call_sid', ParentCallSid).first(...ATTACH_COLUMNS);
      }
      if (!targetRow) {
        targetRow = await db('call_log').where('twilio_call_sid', CallSid).first(...ATTACH_COLUMNS);
      }
      // Tech line (GATE_TECH_LINES): the holder's leg ended without a press-1
      // (/call-complete?stage=tech_line stamped its SID), so this recording is
      // the screen prompt / the holder's carrier voicemail — not a
      // conversation. The office leg that follows may run past the early
      // processing timer, and attaching this clip would let it get
      // processed first and PARK the real recording (codex #4053 r2 P1).
      // Kept as evidence under superseded_recordings (a redelivery dedupes
      // there), never attached, never scheduled.
      if (targetRow && ParentCallSid && techLineUnacceptedLegSid(targetRow.metadata) === CallSid) {
        if (!listedRecordingReason(targetRow.metadata, RecordingSid)) {
          await db('call_log').where({ id: targetRow.id }).update({
            metadata: db.raw(
              "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{superseded_recordings}',"
              + " COALESCE(metadata -> 'superseded_recordings', '[]'::jsonb) || ?::jsonb, true)",
              [JSON.stringify([{ recording_sid: RecordingSid, recording_url: recordingData.recording_url, recording_duration_seconds: recordingData.recording_duration_seconds, superseded_at: new Date().toISOString(), reason: 'tech_line_unaccepted_leg' }])],
            ),
            updated_at: new Date(),
          });
        }
        logger.info(`[recording-status] recording ${maskSid(RecordingSid)} is the unaccepted tech-line leg of ${maskSid(targetRow.twilio_call_sid)} — kept as evidence, not attached`);
        return res.sendStatus(200);
      }
      let updated = 0;
      let matchedSid = null;
      // The processing_generation the timers below are scheduled on: the one
      // the write that landed the recording returned, so only a pass that
      // claims the row after that write can overtake them (pre-push Codex P1,
      // rounds 8 and 9). A row read without it gives null: no fence.
      let matchedGeneration = null;
      const generationOf = (row) => (row?.processing_generation == null ? null : Number(row.processing_generation));
      let attach = null;
      // A duplicate delivery for a row in a SETTLED state schedules no pass
      // (Codex #3736 r15 P1): the non-force dedup guard skips only
      // 'processed', so a Twilio at-least-once retry of a parked SID would
      // re-run extraction — customer, lead, booking, messaging work — on a
      // voicemail / spam / *_failed row that was deliberately left there.
      // Only a row still awaiting a pass gets the duplicate-recovery attempt.
      const RETRYABLE_STATUSES = new Set([null, 'extraction_failed', 'no_transcription']);
      let duplicateOfSettledRow = false;
      // Decide against what the row holds, write with that decision fenced
      // in, and if the fence refused (a competing callback attached first,
      // or a pass claimed the row after the read) re-read and decide AGAIN
      // against the row as it is now. Two rounds cover one interleaving;
      // whatever still cannot be written is parked, so a RecordingSid is
      // never dropped on the floor — Twilio gets a 200 and will not retry.
      const park = async (row, reason) => {
        const outcome = await parkAdditionalRecording(row, {
          recording_sid: RecordingSid,
          recording_url: recordingData.recording_url,
          recording_duration_seconds: recordingData.recording_duration_seconds,
          reason,
        });
        if (!outcome.parked) return;
        logger.warn(`[recording-status] recording ${maskSid(RecordingSid)} for ${maskSid(row.twilio_call_sid)} parked for review (${reason}) — recording_url kept`);
      };
      for (let round = 0; round < 2 && targetRow && !isPanQuarantinedRow(targetRow); round += 1) {
        attach = decideRecordingAttach(targetRow, { recording_sid: RecordingSid });
        if (attach.action === 'duplicate') {
          // Exactly-once for the row: nothing to write. The processing
          // attempt below is still scheduled — it is claim-fenced and skips
          // an already-processed row, and it is what recovers a first
          // delivery whose in-memory timers a deploy wiped. A retry of a
          // PARKED recording still goes through the park path: it writes
          // nothing new but files the review card if the first delivery
          // lost it.
          if (attach.reason === 'already_parked') await park(targetRow, 'retry');
          duplicateOfSettledRow = !RETRYABLE_STATUSES.has(targetRow.processing_status || null);
          matchedSid = targetRow.twilio_call_sid;
          matchedGeneration = generationOf(targetRow);
          logger.info(`[recording-status] duplicate delivery of ${maskSid(RecordingSid)} for ${maskSid(matchedSid)} — row untouched`);
          break;
        }
        if (attach.action === 'park') {
          await park(targetRow, attach.reason);
          break;
        }
        const write = { ...recordingData, invalid_reason: null };
        if (attach.action === 'replace') {
          // The row's transcript/extraction (if any) describe the OLD
          // audio. Reset processing_status atomically with the swap so the
          // restart-safe sweep re-runs the call on the new recording even
          // if the in-memory timer below is lost to a deploy: the sweep's
          // fresh branch is `processing_status IS NULL`, and it never
          // re-enters voicemail/spam rows that still carry a transcript.
          write.processing_status = null;
          // The verdict time belongs to the OLD audio too (Codex #6269 r2).
          write.processed_at = null;
          // …and the retry budget: extraction_attempts counted failures on
          // the OLD audio, and the sweep's cap would otherwise refuse the
          // new recording after a single transient error (Codex #3736 r11).
          write.extraction_attempts = 0;
          // The transcript, its structure and its provider describe the OLD
          // audio: cleared with the swap, or a transcription failure on the
          // new audio would fall back to them and finish the call with the
          // new recording and the old words. PAN stamps (transcription_
          // metadata) are left alone — they are durable by contract.
          write.transcription = null;
          write.transcript_structured = null;
          write.transcription_provider = null;
          // …and everything derived from that transcript: a deferred or
          // failed reprocess must not leave the old call's identity, service
          // and synopsis rendered beside the new audio.
          Object.assign(write, {
          // A rejected-transcript row was parked as 'voicemail' by
          // transcriptRejectionUpdate — answered_by/call_outcome stamped from
          // the audio being discarded here, and the next pass reads either
          // as deterministic voicemail evidence and cannot reclassify the
          // replacement as a live call (Codex #3736 r6 P1). Clear them only
          // when they came with a rejected transcript; Twilio's own dial-
          // completion stamps (no rejection) stay.
          answered_by: db.raw("CASE WHEN transcription_status = 'rejected' AND answered_by = 'voicemail' THEN NULL ELSE answered_by END"),
          call_outcome: db.raw("CASE WHEN transcription_status = 'rejected' AND call_outcome = 'voicemail' THEN NULL ELSE call_outcome END"),
          ai_extraction: null,
          ai_extraction_enriched: null,
          ai_extraction_validation_errors: null,
          v2_extraction_status: null,
          call_summary: null,
          lead_synopsis: null,
          sentiment: null,
          lead_quality: null,
          // The routing audit on the row was derived from the discarded
          // audio too; the replacement pass writes its own, and its route
          // decision is a new row keyed on the new recording (r7 P1).
          ai_validation: null,
          ai_address_validation: null,
          // …and the recording-derived disposition (spam_discarded,
          // callback_task_created…): a deferred or failed replacement pass
          // would otherwise leave the new audio wearing the old terminal
          // outcome to every consumer (Codex #3736 r17 P2).
          disposition: null, });
          // Last-wins as before, but the superseded recording is kept: the
          // dial-leg recording a voicemail replaced is still evidence.
          write.metadata = db.raw(
            "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{superseded_recordings}',"
            + " COALESCE(metadata -> 'superseded_recordings', '[]'::jsonb) || ?::jsonb, true)",
            [JSON.stringify([{ ...attach.superseded, superseded_at: new Date().toISOString(), superseded_by: RecordingSid || null }])],
          );
        }
        const baseline = targetRow;
        let writtenGeneration = null;
        // A failed attach/replace transaction (a deadlock, a transient
        // error in the swap or the card retirement) must reach the handler's
        // catch as a redelivery request (Codex #3736 r16 P1): a 200 would
        // tell Twilio the SID was stored while it is stored nowhere, and the
        // recovery sweep cannot find it (the row still has its old URL).
        updated = await db.transaction(async (trx) => {
        const written = await trx('call_log')
          .where({ id: baseline.id })
          .where(notQuarantined)
          // Fence on the recording this decision was made against.
          .where(function recordingUnchanged() {
            if (baseline.recording_sid) this.where('recording_sid', baseline.recording_sid);
            else this.whereNull('recording_sid');
          })
          // Attach and replace are both decided on the status the row had
          // when it was READ; a pass can claim it between that read and this
          // write (and start transcribing the old audio, or finalize without
          // the new audio). Re-checked in the write; zero rows re-decides.
          .whereRaw(NOT_LOAD_BEARING_SQL)
          .update(write, ['processing_generation']);
        const n = written.length;
        writtenGeneration = generationOf(written[0]);
        // A replace retires the review cards the OLD audio raised (address,
        // scheduling, email, routing): they describe a recording this call
        // no longer has, and the re-run's ON CONFLICT DO NOTHING inserts
        // would otherwise leave them actionable on stale evidence. The
        // additional_recording card is about the recordings themselves and
        // stays. Same transaction as the swap (Codex #3736 r10 P1).
        // The cards in SUPERSEDE_KEPT_REASON_CODES stay (the unit question
        // and the email-review cards close only on a human verdict — never
        // because the audio changed; Codex #3764 r3 + r4 P1).
        if (n > 0 && attach.action === 'replace') {
          const { SUPERSEDE_KEPT_REASON_CODES, SUPERSEDE_KEPT_CARD_SQL } = require('../services/call-routing-gates');
          const retired = await trx('triage_items')
            .where({ call_log_id: baseline.id })
            .whereNotIn('reason_code', SUPERSEDE_KEPT_REASON_CODES)
            .whereRaw(SUPERSEDE_KEPT_CARD_SQL)
            .whereIn('status', ['open', 'in_progress'])
            .update({ status: 'resolved', resolved_at: new Date(), resolution_note: `Superseded: recording ${baseline.recording_sid || 'none'} replaced by ${RecordingSid}` });
          // ...and a card the callback-spam sweep auto-resolved on the OLD
          // audio (same reason as the adoption route, codex #6271 r46 P2).
          const retiredSwept = await trx('triage_items')
            .where({ call_log_id: baseline.id, status: 'resolved', resolution_rule: 'callback_spam' })
            .whereNotIn('reason_code', SUPERSEDE_KEPT_REASON_CODES)
            .whereRaw(SUPERSEDE_KEPT_CARD_SQL)
            .update({ resolved_at: new Date(), resolution_note: `Superseded: recording ${baseline.recording_sid || 'none'} replaced by ${RecordingSid}`, resolution_rule: null });
          // The review flag follows the cards (Codex #3736 r14 P2): with the
          // old audio's cards retired and nothing else open, a row that was
          // review-open (a V2-vetoed spam row, say) must not stay counted.
          if (retired + retiredSwept > 0) {
            const stillOpen = await trx('triage_items')
              .where({ call_log_id: baseline.id })
              .whereIn('status', ['open', 'in_progress'])
              .first('id');
            if (!stillOpen) await trx('call_log').where({ id: baseline.id }).update({ review_status: null });
          }
        }
        return n;
        }).catch((err) => { err.attachFailed = true; throw err; });
        if (updated > 0) {
          matchedSid = baseline.twilio_call_sid;
          matchedGeneration = writtenGeneration;
          break;
        }
        // Stale decision. Re-read and go round once more; on the second
        // refusal, park rather than lose the recording.
        const nowRow = await db('call_log').where({ id: baseline.id }).first(...ATTACH_COLUMNS);
        if (!nowRow) break;
        targetRow = nowRow;
        if (isPanQuarantinedRow(nowRow)) break;
        if (round === 1) {
          attach = { action: 'park', reason: 'write_contended' };
          await park(nowRow, attach.reason);
        }
      }

      let quarantinedMatch = null;
      let stampedRaceRow = null;
      if (updated === 0 && !matchedSid && attach?.action !== 'park') {
        quarantinedMatch = await db('call_log')
          .whereIn('twilio_call_sid', [ParentCallSid, CallSid].filter(Boolean))
          .whereRaw("(transcription_metadata::jsonb ->> 'pan_detected') = 'true'")
          .first();
      }

      if (updated > 0) {
        logger.info(`Recording saved: ${maskSid(matchedSid)} → ${maskSid(RecordingSid)} (${RecordingDuration}s)`);
        // A recording makes this the voicemail lane's call: retire any
        // missed-call bell already rung for it — unconditionally, not only
        // when the voicemail-callback alert fires (codex r6).
        await require('../services/notification-service').supersedeMissedCallAdmin({ callSid: matchedSid })
          .catch((e) => logger.warn(`[recording-status] missed-call supersede failed for ${maskSid(matchedSid)}: ${e.message}`));
      } else if (quarantinedMatch) {
        logger.warn(`[recording-status] recording ${maskSid(RecordingSid)} arrived for PAN-quarantined call ${maskSid(quarantinedMatch.twilio_call_sid)} — deleting instead of attaching`);
        const qProcessorDelete = require('../services/call-recording-processor');
        await qProcessorDelete.quarantineCardRecording(
          {
            ...quarantinedMatch,
            // The recording that JUST arrived is RecordingSid — preferring
            // the row's stale recording_sid would re-delete the old audio
            // and leave the newly delivered PAN-bearing recording at Twilio
            // (Codex #2676 round-11 P1).
            recording_sid: RecordingSid || quarantinedMatch.recording_sid,
            recording_url: RecordingUrl ? `${RecordingUrl}.mp3` : quarantinedMatch.recording_url,
          },
          { source: 'recording_status_post_quarantine' },
        ).catch((e) => logger.error(`[recording-status] post-quarantine recording delete failed: ${e.message}`));
        // …and the row's own recording plus every parked one (a 404 on an
        // already-deleted one is a complete delete, never a retry).
        await qProcessorDelete.quarantineCardRecording(quarantinedMatch, { source: 'recording_status_post_quarantine' })
          .catch((e) => logger.error(`[recording-status] post-quarantine current recording delete failed: ${e.message}`));
        // The masked transcript is still a REAL transcript — extraction /
        // lead / appointment processing must run for this call (Codex #2676
        // round-9 P1). Processed IMMEDIATELY (round-11 P1): there is no CDN
        // propagation to wait out (the transcript is already stored and the
        // audio is gone), and the 10-minute in-memory timer would strand the
        // row on a restart. processAllPending's quarantined branch is the
        // durable backstop. processRecording handles the null recording_url
        // by falling back to the stored (masked) transcription.
        try {
          const qProcessor = require('../services/call-recording-processor');
          void qProcessor.processRecording(quarantinedMatch.twilio_call_sid)
            .catch((e) => logger.error(`[recording-status] quarantined-transcript processing failed: ${e.message}`));
          queueVoiceMessageSync(quarantinedMatch.twilio_call_sid);
        } catch (e) {
          logger.error(`[recording-status] quarantined-transcript processing setup failed: ${e.message}`);
        }
      } else if (matchedSid) {
        // Duplicate delivery: the row already carries this recording. No
        // Studio-recovery insert, no re-attach — only the idempotent
        // processing attempt below.
      } else if (attach?.action === 'park') {
        // Handled above: the row keeps the recording its transcript came
        // from and the office decides whether to adopt the new one. No
        // orphan insert, no auto-processing of a recording the row does
        // not carry.
      } else if (!ParentCallSid) {
        const primaryCallSid = CallSid;
        try {
          const twilioCall = (!requestFrom || !requestTo) ? await fetchTwilioCall(primaryCallSid) : null;
          const recoveredFrom = requestFrom || twilioCall?.from || null;
          const recoveredTo = requestTo || twilioCall?.to || null;

          await db.transaction(async (trx) => {
            // Serialize with /call-status, which may insert the same
            // Studio-originated parent call at completion time.
            await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [primaryCallSid]);

            const existing = await trx('call_log').where('twilio_call_sid', primaryCallSid).first();
            if (existing) {
              // Same quarantine guard as the direct updates above — and the
              // same zero-row handling (round-18 P2): a stamp landing
              // between the earlier lookup and this transaction means the
              // guarded update silently skips, and the just-arrived
              // recording must be quarantine-deleted, not left at Twilio.
              // The timers fence on the generation this write left (pre-push
              // Codex P1, round 9).
              const guarded = await trx('call_log').where({ id: existing.id }).where(notQuarantined)
                .update(recordingData, ['processing_generation']);
              if (guarded.length === 0) {
                stampedRaceRow = existing;
              } else {
                matchedSid = primaryCallSid;
                matchedGeneration = generationOf(guarded[0]);
                logger.info(`[recording-status] Attached recording ${maskSid(RecordingSid)} to existing Studio-originated call ${maskSid(primaryCallSid)}`);
              }
              return;
            }

            if (!recoveredFrom || !recoveredTo) {
              logger.warn(
                `[recording-status] No parent call_log row and no recoverable From/To for CallSid=${maskSid(primaryCallSid)}; skipping orphan insert (recording=${maskSid(RecordingSid)})`
              );
              return;
            }
            if (twilioCall?.direction && !String(twilioCall.direction).startsWith('inbound')) {
              logger.warn(
                `[recording-status] No parent call_log row for non-inbound CallSid=${maskSid(primaryCallSid)}; skipping orphan insert (recording=${maskSid(RecordingSid)})`
              );
              return;
            }

            const fromPhone = toE164(recoveredFrom);
            const toPhone = toE164(recoveredTo);
            const numberConfig = TWILIO_NUMBERS.findByNumber(toPhone);
            const { customer, linkStamp } = await findCallerCustomer(trx, fromPhone);

            const [created] = await trx('call_log').insert({
              customer_id: customer?.id || null,
              direction: 'inbound',
              from_phone: fromPhone,
              to_phone: toPhone,
              twilio_call_sid: primaryCallSid,
              call_sid: CallSid,
              status: twilioCall?.status || 'completed',
              duration_seconds: parseInt(twilioCall?.duration || RecordingDuration || 0),
              ...dialedSourceColumn(toPhone),
              metadata: JSON.stringify({
                location: numberConfig?.label || 'unknown',
                numberType: numberConfig?.type || 'unknown',
                domain: numberConfig?.domain || null,
                source: twilioCall ? 'twilio_recording_status_recovered' : 'twilio_studio_recording_status', ...linkStamp,
              }),
              ...recordingData,
            }, ['processing_generation']);
            matchedSid = primaryCallSid;
            matchedGeneration = generationOf(created);
            logger.info(`[recording-status] Created Studio-originated call_log row from recording callback ${maskSid(CallSid)}`);
          });
        } catch (insertErr) {
          logger.warn(`[recording-status] Failed to recover Studio-originated call_log row for CallSid=${maskSid(CallSid)}: ${insertErr.message}`);
        }
      } else {
        // No parent row found by either SID. The previous fallback inserted
        // a synthetic row using req.body.To/From, but on the dial-leg
        // callback those are the *forwarding* leg — the Twilio number ↔ the
        // forwarded-to destination (for example, a staff cell). Inserting that row
        // attributed every forwarded call to the destination number, which
        // polluted the dashboard's calls-by-source JOIN with phantom
        // staff-cell rows. Match the status_callback
        // handler's defensive pattern: log and skip rather than synthesize
        // a wrongly-attributed row.
        logger.warn(
          `[recording-status] No parent call_log row for CallSid=${maskSid(CallSid)} ParentCallSid=${maskSid(ParentCallSid)}; skipping orphan insert (recording=${maskSid(RecordingSid)})`
        );
      }

      if (stampedRaceRow) {
        // The Studio-branch race resolved to a PAN-stamped row — same
        // handling as quarantinedMatch: delete the just-arrived recording
        // and process the masked transcript immediately (round-18 P2).
        logger.warn(`[recording-status] recording ${maskSid(RecordingSid)} arrived for PAN-stamped call ${maskSid(stampedRaceRow.twilio_call_sid)} (guarded update raced) — deleting instead of attaching`);
        await require('../services/call-recording-processor').quarantineCardRecording(
          {
            ...stampedRaceRow,
            recording_sid: RecordingSid || stampedRaceRow.recording_sid,
            recording_url: RecordingUrl ? `${RecordingUrl}.mp3` : stampedRaceRow.recording_url,
          },
          { source: 'recording_status_post_quarantine' },
        ).catch((e) => logger.error(`[recording-status] raced post-quarantine delete failed: ${e.message}`));
        // …and the row's own recording plus every parked one, now — the
        // first call records the row's current SID as owed but deletes only
        // the just-arrived one; without this mirror of the quarantinedMatch
        // path the current PAN-bearing audio waited for the recovery sweep.
        await require('../services/call-recording-processor').quarantineCardRecording(stampedRaceRow, { source: 'recording_status_post_quarantine' })
          .catch((e) => logger.error(`[recording-status] raced post-quarantine current recording delete failed: ${e.message}`));
        try {
          const rProcessor = require('../services/call-recording-processor');
          void rProcessor.processRecording(stampedRaceRow.twilio_call_sid)
            .catch((e) => logger.error(`[recording-status] raced quarantined-transcript processing failed: ${e.message}`));
          queueVoiceMessageSync(stampedRaceRow.twilio_call_sid);
        } catch (e) {
          logger.error(`[recording-status] raced quarantined processing setup failed: ${e.message}`);
        }
      }

      // Auto-process recording when ready. Use the SID we actually
      // landed the recording on — for forwarded inbound calls that's
      // the parent CallSid, not the child dial leg's CallSid that
      // Twilio sent on this webhook. Skip auto-processing entirely if
      // we couldn't attach the recording to any row above.
      //
      // Two timers (PR #467 + verified-download follow-up): Twilio's
      // recording-status:completed fires before the MP3 is reliably
      // fetchable from their CDN — an early download can 404 or return a
      // partial buffer. The EARLY timer (default 2 min) is safe because the
      // processor now verifies the downloaded bytes against the recording's
      // known duration and defers (releases its claim untouched) when the
      // audio isn't fully propagated; most recordings are ready well before
      // 10 minutes, so this cuts typical transcript latency by ~8 min. The
      // 10-minute timer stays as the second attempt for recordings the
      // early pass deferred, and the 5-min processAllPending cron in
      // scheduler.js remains the restart-safe backstop if these in-memory
      // timers are lost (deploys wipe them — it happened to the first
      // post-cutover call on 2026-07-28).
      if (matchedSid) {
        queueVoiceMessageSync(matchedSid);
        if (duplicateOfSettledRow) {
          logger.info(`[recording-status] duplicate delivery for ${maskSid(matchedSid)} on a settled row — no pass scheduled`);
        } else try {
          const processor = require('../services/call-recording-processor');
          const earlyDelayMs = Number(process.env.CALL_PROC_EARLY_PROCESS_DELAY_MS) || 2 * 60 * 1000;
          const fallbackDelayMs = 10 * 60 * 1000;
          // Each timer carries the claim generation it was scheduled on
          // (pre-push Codex P1, rounds 8 and 9): a pass that claims the row
          // while the timer waits (the sweep) leaves a higher generation, and
          // the claim then runs the timer only on a row still owed a pass. The
          // early timer takes the generation this webhook's write returned.
          // The fallback takes the early pass's own claim when it deferred
          // (that pass must not fence it), and keeps the early timer's when
          // the early pass returned none (it threw).
          const scheduledGeneration = matchedGeneration;
          const attempt = async (label, generation) => {
            try {
              return await processor.processRecording(matchedSid, { scheduledGeneration: generation });
            } catch (e) {
              logger.error(`Auto-process recording failed (${label}): ${e.message}`);
              return null;
            }
          };
          // The fallback timer is chained on the EARLY attempt's outcome, not
          // scheduled unconditionally: once the early pass reaches ANY result
          // other than a not-ready deferral, re-invoking processRecording at
          // 10 min would re-claim non-'processed' terminal rows (voicemail,
          // spam) and repeat transcription/extraction (Codex #3037 round-2
          // P2). Deferral or error → schedule the second attempt for the
          // remainder of the original 10-minute window. If the process
          // restarts and both in-memory timers are lost, the 5-min cron is
          // still the backstop, unchanged.
          setTimeout(async () => {
            const result = await attempt('early', scheduledGeneration);
            const needsFallback = !result || result.reason === 'recording_not_ready';
            if (needsFallback) {
              const fallbackGeneration = result?.generation != null ? Number(result.generation) : scheduledGeneration;
              setTimeout(() => attempt('fallback', fallbackGeneration), Math.max(fallbackDelayMs - earlyDelayMs, 60 * 1000));
            }
          }, earlyDelayMs);
        } catch (e) { logger.error(`Recording auto-process setup failed: ${e.message}`); }
      }
    }

    res.sendStatus(200);
  } catch (err) {
    logger.error(`Recording status webhook error: ${err.message}`);
    // A park that did not commit (its review card insert failed and rolled
    // the park back) is the one failure Twilio must deliver again: a 200
    // here would drop the recording for good.
    res.sendStatus(err && (err.parkFailed || err.attachFailed) ? 500 : 200);
  }
});

// =========================================================================
// POST /api/webhooks/twilio/transcription — Twilio's built-in transcription callback
// =========================================================================
router.post('/transcription', async (req, res) => {
  try {
    const { CallSid, RecordingSid, TranscriptionText, TranscriptionStatus } = req.body;

    if (TranscriptionText && CallSid) {
      // Same parent-vs-child SID story as /recording-status: for inbound
      // calls answered via <Dial>, the transcription callback arrives with
      // the child dial-leg CallSid, but the row we want to update is keyed
      // by the parent CallSid. Try ParentCallSid first, fall back to
      // CallSid for non-dial single-leg cases.
      const ParentCallSid = req.body.ParentCallSid || null;
      // PAN redaction guard (card-on-file spec Phase 0): this is the one
      // transcript persistence path that bypasses call-recording-processor's
      // scrub (Twilio's built-in transcription writes the row directly), so
      // a blurted card number must be masked here too.
      const panScrub = require('../utils/pan-scrub').scrubPansDetailed(TranscriptionText);
      const scrubbedTranscription = panScrub.text;
      // Resolve the target row FIRST (parent preferred, child fallback) so
      // the metadata write can MERGE an existing PAN-quarantine stamp — a
      // fresh metadata object here would drop pan_detected when this
      // webhook lands after a provider/backfill quarantine whose card
      // readback Twilio's own transcript happened to omit, and the
      // recording-status/recovery guards key on that stamp
      // (Codex #2676 round-10 P1).
      let targetRow = null;
      const TRANSCRIPTION_COLUMNS = ['id', 'twilio_call_sid', 'recording_sid', 'transcription', 'transcription_provider', 'transcription_metadata', 'metadata', 'call_outcome'];
      if (ParentCallSid) {
        targetRow = await db('call_log').where('twilio_call_sid', ParentCallSid).first(...TRANSCRIPTION_COLUMNS);
      }
      if (!targetRow) {
        targetRow = await db('call_log').where('twilio_call_sid', CallSid).first(...TRANSCRIPTION_COLUMNS);
      }
      let updated = 0;
      let matchedSid = null;
      if (targetRow) {
        const CallProc = require('../services/call-recording-processor');
        const panStamp = panScrub.count > 0
          ? { pan_detected: true, pan_count: panScrub.count, quarantine_source: 'twilio_transcription_webhook_pending' }
          : {};
        // A built-in transcript belongs to ONE recording. Recording A's late
        // callback after B replaced (or the office adopted) it must not put
        // A's words on B's row — the swap cleared the transcript, so this
        // text would land and a failed provider transcription of B would
        // then fall back to it. Decided against the row as read and fenced
        // in the write; the PAN stamp below still lands (A's audio is kept
        // as evidence and its card number still quarantines).
        const staleRecording = !!RecordingSid && !!targetRow.recording_sid && targetRow.recording_sid !== RecordingSid;
        if (staleRecording) {
          logger.info(`[transcription] built-in transcript for ${maskSid(targetRow.twilio_call_sid)} is for ${maskSid(RecordingSid)}, not the row's current recording — text kept out`);
        }
        if (!staleRecording && builtinTranscriptMayReplace(targetRow)) {
          const update = {
            transcription: scrubbedTranscription,
            transcription_status: TranscriptionStatus === 'completed' ? 'completed' : 'failed',
            transcription_provider: 'twilio_builtin',
            transcription_model: null,
            transcription_metadata: CallProc.transcriptionMetadataWrite({
              provider: 'twilio_builtin',
              source: 'twilio_transcription_webhook',
              transcription_status: TranscriptionStatus || null,
              transcript_chars: scrubbedTranscription.length,
              recording_sid_present: !!RecordingSid,
              // Detection stamped in the SAME write that persists the scrubbed
              // text (round-12 P1): a crash before the best-effort quarantine
              // below — or a concurrent /recording-status callback — must
              // still see a durable pan_detected on the row.
              ...panStamp,
            }),
            updated_at: new Date(),
          };
          // The precedence is re-checked IN the write: a provider transcript
          // that landed between the read above and this update keeps its
          // place (see builtinTranscriptMayReplace).
          updated = await db('call_log')
            .where({ id: targetRow.id })
            .where(function builtinMayReplace() {
              this.whereNull('transcription')
                .orWhereNull('transcription_provider')
                .orWhere('transcription_provider', 'twilio_builtin')
                .orWhereRaw(RELAY_STASHED_TRANSFER_SQL);
            })
            // …and still the recording this text describes (a swap landing
            // between the read and this write makes it skip).
            .where(function currentRecording() {
              if (RecordingSid) this.whereNull('recording_sid').orWhere('recording_sid', RecordingSid);
            })
            .update(update);
          if (updated > 0) matchedSid = targetRow.twilio_call_sid;
        }
        if (updated === 0) {
          // A provider transcript is already on the row: the built-in text
          // is not stored over it. A card number Twilio's text caught that
          // the provider transcript did not still has to leave a durable
          // detection stamp and quarantine the audio.
          logger.info(`[transcription] built-in transcript for ${maskSid(targetRow.twilio_call_sid)} kept out — a provider transcript is already on the row`);
          if (panScrub.count > 0) {
            // Merge the detection stamp INTO the row's current metadata in
            // SQL — never serialize the snapshot read above: the processor
            // can write newer provider provenance between that read and
            // this write, and a rebuilt blob would replace it (codex P1).
            await db('call_log').where({ id: targetRow.id }).update({
              transcription_metadata: db.raw(
                "COALESCE(transcription_metadata, '{}'::jsonb) || ?::jsonb",
                [JSON.stringify({ ...panStamp, builtin_pan_detected_after_provider_transcript: true })],
              ),
              updated_at: new Date(),
            });
            matchedSid = targetRow.twilio_call_sid;
            updated = 1;
          }
        }
      }

      if (updated > 0) {
        // Card data detected: the recording itself still carries it — the
        // transcript mask alone leaves the PAN replayable from the audio.
        // Quarantine (Twilio delete + reference strip + office heads-up)
        // BEFORE the message sync so the media never lands in the thread.
        if (panScrub.count > 0) {
          try {
            const callRow = await db('call_log').where('twilio_call_sid', matchedSid).first();
            if (callRow) {
              // This webhook can arrive BEFORE /recording-status stamps the
              // row — carry its own RecordingSid so the Twilio delete can
              // still identify the audio (Codex #2676 round-5 P1). The
              // /recording-status guard covers the reverse ordering.
              const qProcessor = require('../services/call-recording-processor');
              // The audio that produced THIS PAN transcript is the
              // callback's RecordingSid — deleted first (round-12 P1) — and
              // then the row AS IT IS: its current recording and every parked
              // or superseded one (the same two steps as /recording-status).
              // Overriding the row's SID alone deleted the callback's audio,
              // cleared the current recording's URL and left that audio at
              // Twilio with nothing owed.
              if (RecordingSid && RecordingSid !== callRow.recording_sid) {
                await qProcessor.quarantineCardRecording(
                  { ...callRow, recording_sid: RecordingSid, recording_url: null },
                  { source: 'twilio_transcription_webhook' },
                );
              }
              await qProcessor.quarantineCardRecording(callRow, { source: 'twilio_transcription_webhook' });
            }
          } catch (qErr) {
            logger.error(`[transcription] PAN quarantine failed for ${maskSid(matchedSid)}: ${qErr.message}`);
          }
        }
        queueVoiceMessageSync(matchedSid);
        logger.info(`Transcription received: ${maskSid(CallSid)} (${TranscriptionText.length} chars)`);
      } else {
        logger.warn(
          `[transcription] No call_log row for CallSid=${maskSid(CallSid)} ParentCallSid=${maskSid(ParentCallSid)}; transcription dropped (recording=${maskSid(RecordingSid)})`
        );
      }
    }

    res.sendStatus(200);
  } catch (err) {
    logger.error(`Transcription webhook error: ${err.message}`);
    res.sendStatus(200);
  }
});

// =========================================================================
// POST /api/webhooks/twilio/outbound-admin-prompt — Step 1: Admin picks up, press 1 to connect
// =========================================================================
// call_log.id is a uuid; the prompt URL carries it as a string.
const CALL_LOG_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildOutboundConnectParams({ callLogId, customerNumber, callerIdNumber, noVoicemailSms } = {}) {
  const params = new URLSearchParams();
  if (callLogId) params.set('callLogId', callLogId);
  params.set('customerNumber', customerNumber);
  if (callerIdNumber) params.set('callerIdNumber', callerIdNumber);
  if (String(noVoicemailSms) === '1') params.set('noVoicemailSms', '1');
  return params;
}

router.post('/outbound-admin-prompt', async (req, res) => {
  try {
    const { callLogId, customerNumber, callerIdNumber, leadName: rawName = '' } = req.query;
    // An ambiguous create (services/call-bridge.js: the local request timed
    // out after reaching Twilio) leaves the row without its CallSid — the
    // only key /call-status and the recording callbacks look an outbound
    // row up by, so its terminal status and recording could never attach
    // and activeBridgeCall held the interlock for the whole window. This is
    // the parent leg's own TwiML request, so its CallSid IS that sid: adopt
    // it onto the row iff still unset (codex #4072 r17 P2). Never blocks
    // the TwiML.
    if (callLogId && CALL_LOG_ID_SHAPE.test(String(callLogId)) && req.body?.CallSid) {
      await db('call_log').where({ id: callLogId }).whereNull('twilio_call_sid')
        .update({ twilio_call_sid: req.body.CallSid, updated_at: new Date() })
        .catch((dbErr) => logger.warn(`[outbound-admin-prompt] sid adopt skipped for ${callLogId} (${String(dbErr?.code || dbErr?.name || 'error')})`));
    }
    const eventLabel = String(req.query.eventLabel || req.body.eventLabel || '')
      .replace(/[^\w\s.,:-]/g, '')
      .trim()
      .slice(0, 80);
    const firstName = rawName.trim().split(/\s+/)[0] || 'a customer';

    const params = buildOutboundConnectParams(req.query);

    const twiml = new VoiceResponse();
    const gather = twiml.gather({
      numDigits: 1,
      action: `/api/webhooks/twilio/outbound-connect?${params.toString()}`,
      method: 'POST',
      timeout: 8,
    });

    gather.say(
      { voice: SAY_VOICE },
      `${eventLabel ? `${eventLabel}. ` : ''}Calling ${firstName}. Press 1 to connect.`
    );

    twiml.say({ voice: SAY_VOICE }, 'No response received. Goodbye.');
    twiml.hangup();

    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`Outbound admin prompt error: ${err.message}`);
    res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="${SAY_VOICE}">Error. Goodbye.</Say></Response>`);
  }
});

// =========================================================================
// POST /api/webhooks/twilio/outbound-connect — Step 2: Admin pressed 1, now dial the customer
// =========================================================================
function renderOutboundRejectTwiml(sayText) {
  const reject = new VoiceResponse();
  reject.say({ voice: SAY_VOICE }, sayText);
  reject.hangup();
  return reject.toString();
}

function needsCallbackCompletion(callbackRow) {
  const persistedAttempt = foldVoiceMetadata(callbackRow?.metadata, {});
  return callbackRow === null || Boolean(persistedAttempt.relatedCommitmentId) || persistedAttempt.callback_policy === 'card';
}

async function verifyOnSiteBridgeBeforeDial(callbackRow, customerNumber, ...flags) {
  const meta = foldVoiceMetadata(callbackRow?.metadata, {});
  if (!isStandaloneOutboundCall(callbackRow, ...flags) && !meta.onSiteVisitId) return true;
  if (!meta.onSiteVisitId) return false;
  try {
    const { resolveVisitContact } = require('../services/onsite-contact');
    const resolved = await resolveVisitContact(db, { scheduledServiceId: meta.onSiteVisitId, target: 'onsite' });
    if (resolved.error || resolved.phone !== customerNumber) return false;
    if (meta.initiatingTechnicianId) {
      const { technicianVisitRowInScope } = require('../services/technician-visit-scope');
      const actor = { technicianId: meta.initiatingTechnicianId, techRole: meta.initiatingTechRole || 'technician' };
      if (!technicianVisitRowInScope(actor, resolved.visit)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

router.post('/outbound-connect', async (req, res) => {
  try {
    const customerNumber = req.query.customerNumber || req.body.customerNumber;
    const callerIdNumber = req.query.callerIdNumber || req.body.callerIdNumber || TWILIO_NUMBERS.mainLine.number;
    const rawCallLogId = req.query.callLogId || req.body.callLogId;
    const digits = (req.body.Digits || '').trim();

    // Only "1" connects. Any other digit (or a voicemail system mashing keys)
    // hangs up cleanly so we don't bridge a customer to a voicemail tone.
    if (digits !== '1') return res.type('text/xml').send(renderOutboundRejectTwiml('Goodbye.'));

    // Read persisted row before dialing: confirms on-site contact did not change
    // while ringing and determines callback completion action / voicemail suppression.
    const callbackRow = CALL_LOG_ID_SHAPE.test(String(rawCallLogId || ''))
      ? await db('call_log').where({ id: rawCallLogId }).first('source', 'metadata').catch(() => null) : undefined;
    const isStandalone = isStandaloneOutboundCall(callbackRow, req.query.noVoicemailSms, req.body.noVoicemailSms);
    if (!(await verifyOnSiteBridgeBeforeDial(callbackRow, customerNumber, isStandalone))) {
      return res.type('text/xml').send(renderOutboundRejectTwiml('On-site contact changed. Goodbye.'));
    }

    // Guard against the literal string "undefined" slipping in from a caller
    // that forgot to pass callLogId — a NaN/undefined update would throw or
    // no-op silently. call_log.id is a uuid, so we keep it as a string.
    if (rawCallLogId && rawCallLogId !== 'undefined') {
      try {
        await db('call_log')
          .where({ id: rawCallLogId })
          .update({ status: 'bridged', bridged_at: new Date(), updated_at: new Date() });
      } catch (dbErr) {
        // Don't fail the TwiML response on a DB error — log and continue.
        logger.warn(`[outbound-connect] call_log update failed for ${rawCallLogId}: ${dbErr.message}`);
      }
    }

    // Outbound calls record both legs via record-from-answer-dual.
    const twiml = new VoiceResponse();
    const voicemailText = outboundVoicemailTextDialOptions({
      callLogId: rawCallLogId, customerNumber, callerIdNumber, noVoicemailSms: isStandalone,
    });
    const callbackCompletion = needsCallbackCompletion(callbackRow);
    const dial = twiml.dial({
      callerId: callerIdNumber,
      record: 'record-from-answer-dual',
      recordingStatusCallback: '/api/webhooks/twilio/recording-status',
      recordingStatusCallbackEvent: 'completed',
      ...voicemailText.dial,
      ...(!voicemailText.dial.action && rawCallLogId && callbackCompletion
        ? { action: `/api/webhooks/twilio/outbound-dial-complete?callLogId=${encodeURIComponent(rawCallLogId)}` } : {}),
    });
    dial.number(voicemailText.number, customerNumber);
    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`Outbound connect error: ${err.message}`);
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'outbound',
      phase: 'outbound_connect_webhook',
      status: 'failed',
      sid: req.body?.CallSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
    res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="${SAY_VOICE}">Sorry, unable to connect.</Say></Response>`);
  }
});

// =========================================================================
// Outbound voicemail text-back (GATE_OUTBOUND_VOICEMAIL_SMS)
//
// With the gate ON, the customer <Number> in /outbound-connect carries Twilio
// answering-machine detection. Twilio reports the verdict asynchronously to
// /outbound-amd while the admin is already bridged and hearing the greeting.
// On a machine verdict the "why we called" text is sent through the full
// policy pipeline FIRST; only a real provider send hangs up the customer leg
// by REST (before any voicemail is left) and the <Dial action>
// (/outbound-dial-complete) tells the admin. When the text does not go,
// nothing is hung up: the admin hears the voicemail and decides, exactly as
// before this lane.
//
// With the gate OFF nothing is added to the <Dial> at all — no AMD charge,
// no extra callbacks, byte-identical TwiML to the pre-lane flow.
// =========================================================================
const AMD_MACHINE_DETECTED_KEY = 'voicemail_detected_at';

function isStandaloneOutboundCall(row, ...flags) {
  if (flags.some((f) => f === true || String(f) === '1')) return true;
  if (row?.source === 'admin-onsite') return true;
  const meta = foldVoiceMetadata(row?.metadata, {});
  return meta.onsiteContact === true || meta.standaloneContact === true;
}

function outboundVoicemailTextDialOptions({ callLogId, customerNumber, callerIdNumber, noVoicemailSms = false } = {}) {
  const { isEnabled } = require('../config/feature-gates');
  // Technician-line and standalone on-site calls use this same bridge but exclude automated texts.
  if (!isEnabled(OUTBOUND_VOICEMAIL_SMS_GATE) || TWILIO_NUMBERS.isTechLine(callerIdNumber) || isStandaloneOutboundCall(null, noVoicemailSms)) return { dial: {}, number: {} };
  const params = new URLSearchParams();
  if (callLogId && callLogId !== 'undefined') params.set('callLogId', callLogId);
  if (customerNumber) params.set('customerNumber', customerNumber);
  if (callerIdNumber) params.set('callerIdNumber', callerIdNumber);
  const qs = params.toString();
  // Absolute, like the originator's URLs (admin-communications.js): no
  // reliance on Twilio resolving a relative URL on the <Number> noun.
  const base = `https://${process.env.SERVER_DOMAIN || 'portal.wavespestcontrol.com'}/api/webhooks/twilio`;
  return {
    dial: {
      action: `${base}/outbound-dial-complete?${qs}`,
      method: 'POST',
    },
    number: {
      // "Enable" reports as soon as a machine is recognised (~3-4s into the
      // greeting) — hanging up then leaves no voicemail. DetectMessageEnd
      // would wait for the beep, by which point some carriers have already
      // opened a recording.
      machineDetection: 'Enable',
      amdStatusCallback: `${base}/outbound-amd?${qs}`,
      amdStatusCallbackMethod: 'POST',
    },
  };
}

async function patchCallLogMetadata(callLogId, patch) {
  if (!callLogId || callLogId === 'undefined') return;
  try {
    await db('call_log').where({ id: callLogId }).update({
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]),
      updated_at: new Date(),
    });
  } catch (e) {
    logger.warn(`[outbound-amd] call_log metadata patch failed for ${callLogId}: ${e.code || e.name || 'db_error'}`);
  }
}

// Hang up the CUSTOMER leg (the <Number> child call). The parent/admin leg
// falls through to the <Dial action> which explains what happened.
async function hangUpCustomerLeg(childCallSid) {
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  await client.calls(childCallSid).update({ status: 'completed' });
}

// POST /api/webhooks/twilio/outbound-amd — Twilio AMD verdict for the
// customer leg. Body: CallSid (the CHILD leg), AnsweredBy, MachineDetectionDuration.
//
// Order of operations (codex #4195 r1 P1): the text is SENT FIRST, through
// the full policy pipeline, and the customer leg is hung up only on a real
// provider send. Anything that stops the text (gate, quiet hours, tech on
// site, non-service caller, 24h claim, disabled template, STOP list, provider
// failure) leaves the admin on the voicemail greeting exactly as before.
async function loadOutboundCallContext(callLogId) {
  if (!callLogId || callLogId === 'undefined') return { row: null, customer: null };
  const row = await db('call_log').where({ id: callLogId }).first('id', 'customer_id', 'source', 'metadata', 'created_at').catch(() => null);
  const customer = row?.customer_id
    ? await db('customers').where({ id: row.customer_id }).first('id', 'first_name').catch(() => null)
    : null;
  return { row, customer };
}

function voicemailTextStamp(result, why) {
  if (!result.sent) {
    return { voicemail_text: { outcome: 'skipped', reason: result.skipped || 'unknown', code: result.code || null, call_reason: why.reason } };
  }
  return {
    [AMD_MACHINE_DETECTED_KEY]: new Date().toISOString(),
    voicemail_text: { outcome: 'sent', provider_sid: result.providerMessageId || null, reason: why.reason, template_key: result.templateKey || null, evidence: why.evidence },
  };
}

// Machine verdict: text first, hang up only on a real send.
async function handleVoicemailDetected({ callLogId, customerNumber, callerIdNumber, childCallSid }) {
  const { row, customer } = await loadOutboundCallContext(callLogId);
  if (isStandaloneOutboundCall(row)) {
    await patchCallLogMetadata(callLogId, voicemailTextStamp({ sent: false, skipped: 'onsite_contact' }, { reason: 'onsite_contact' }));
    return;
  }
  const safeRow = row || {};
  const relatedCallId = foldVoiceMetadata(safeRow.metadata, {}).relatedCallId || null;
  // The customer number always comes from the TwiML query (the originator
  // set it) — never from call_log.to_phone, which on the auto-bridge rows
  // is the admin cell.
  const why = await resolveOutboundCallReason({ call: safeRow, phone: customerNumber });
  const result = await sendOutboundVoicemailText({
    phone: customerNumber,
    ...require('../services/call-second-phone').textedAs(safeRow, customer),
    callLogId: safeRow.id || null,
    callSid: childCallSid || null,
    callerId: callerIdNumber,
    reason: why.reason,
    relatedCallId,
  });

  // Stamp BEFORE any hangup so /outbound-dial-complete (which fires the
  // instant the child leg drops) already sees whether a text went out.
  await patchCallLogMetadata(callLogId, voicemailTextStamp(result, why));
  if (!result.sent) {
    logger.info(`[outbound-amd] Voicemail detected but no text (${result.skipped}${result.code ? `:${result.code}` : ''}) — customer leg left up (call_log ${callLogId || 'n/a'})`);
    return;
  }
  if (!childCallSid) return;
  try {
    await hangUpCustomerLeg(childCallSid);
  } catch (e) {
    // Could not hang up (leg already gone, REST error): the text is out;
    // the admin hears the rest of the greeting and decides.
    logger.warn(`[outbound-amd] customer-leg hangup failed for ${maskSid(childCallSid)}: ${sanitizeVoiceProviderError(e.message)}`);
  }
}

router.post('/outbound-amd', async (req, res) => {
  const { CallSid, AnsweredBy, MachineDetectionDuration } = req.body || {};
  const callLogId = req.query.callLogId;
  const customerNumber = req.query.customerNumber || null;
  const callerIdNumber = req.query.callerIdNumber || null;
  try {
    await patchCallLogMetadata(callLogId, {
      amd: {
        answered_by: String(AnsweredBy || 'unknown').slice(0, 32),
        duration_ms: Number.parseInt(MachineDetectionDuration, 10) || null,
        child_call_sid: CallSid || null,
        at: new Date().toISOString(),
      },
    });
    if (isVoicemailAnsweredBy(AnsweredBy)) {
      await handleVoicemailDetected({ callLogId, customerNumber, callerIdNumber, childCallSid: CallSid });
    }
    res.sendStatus(200);
  } catch (err) {
    // Database errors can embed the destination and the complete SMS body.
    const errorCode = err?.code || err?.name || 'unknown_error';
    logger.error(`Outbound AMD webhook error: ${errorCode}`);
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'outbound',
      phase: 'outbound_amd_webhook',
      status: 'failed',
      sid: CallSid,
      errorMessage: errorCode,
      to: customerNumber,
      link: '/admin/communications',
    });
    res.sendStatus(200);
  }
});

// POST /api/webhooks/twilio/outbound-dial-complete — <Dial action> on the
// admin leg once the customer leg ends. Tells the admin when we hung up on
// a voicemail for them; otherwise ends the call exactly as the pre-lane
// (action-less) <Dial> did.
router.post('/outbound-dial-complete', async (req, res) => {
  const twiml = new VoiceResponse();
  // Capture the signed CUSTOMER leg for linked callback promises. This
  // also accepts in-flight callbacks after rollback; it never closes work.
  const id = String(req.query.callLogId || '');
  const duration = Number(req.body?.DialCallDuration);
  const status = String(req.body?.DialCallStatus || '');
  const sid = String(req.body?.DialCallSid || '');
  const parentSid = String(req.body?.CallSid || '');
  if (CALL_LOG_ID_SHAPE.test(id) && ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(status)
    && /^CA[a-f0-9]{32}$/i.test(sid) && /^CA[a-f0-9]{32}$/i.test(parentSid) && Number.isFinite(duration) && duration >= 0) {
    const leg = JSON.stringify({ status, sid, duration_seconds: duration, ended_at: new Date().toISOString() });
    try {
      await db('call_log').where({ id, direction: 'outbound' })
        .whereRaw('(twilio_call_sid = ? OR twilio_call_sid IS NULL)', [parentSid])
        // A card bridge links the commitment; the existing call-log callback
        // links the source call. Both are callback attempts whose customer
        // leg is the proof the ledger judges.
        .whereRaw("(metadata->>'relatedCommitmentId' IS NOT NULL OR metadata->>'relatedCallId' IS NOT NULL)")
        .whereRaw("metadata->'customer_leg' IS NULL")
        .update({ twilio_call_sid: parentSid,
          metadata: db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{customer_leg}', ?::jsonb)", [leg]), updated_at: new Date() });
    } catch {
      return res.status(503).type('text/xml').send('<Response><Hangup/></Response>');
    }
  }
  try {
    const callLogId = req.query.callLogId;
    let detected = false;
    if (callLogId && callLogId !== 'undefined') {
      const row = await db('call_log').where({ id: callLogId }).first('metadata').catch(() => null);
      const meta = foldVoiceMetadata(row?.metadata, {});
      detected = !!meta[AMD_MACHINE_DETECTED_KEY];
    }
    if (detected) {
      twiml.say({ voice: SAY_VOICE }, 'Voicemail detected. We sent them a text instead.');
    }
    twiml.hangup();
    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`Outbound dial-complete error: ${err?.code || err?.name || 'unknown_error'}`);
    twiml.hangup();
    res.type('text/xml').send(twiml.toString());
  }
});

// =========================================================================
// POST /api/webhooks/twilio/call-status — Status callback for outbound calls
//
// Lookup key convention: this endpoint keys on twilio_call_sid (the parent
// leg's CallSid that Twilio supplies). The /outbound-connect handler uses
// callLogId (our own uuid) because it's a child-leg TwiML callback and
// doesn't have a stable CallSid convention yet. Keep them separate — do not
// add callLogId lookup here or the two code paths will drift.
// =========================================================================
// The internal line a call is on — the staff-only tech voice line or the
// Sandy sandbox number — as its call_log source and metadata mark; null for
// a customer line. An internal call is never a customer call, never a bell.
function internalLine(req) {
  const { TECH_VOICE_SOURCE, VOICE_RELAY_SANDBOX_SOURCE } = require('../services/voice-agent/relay-protocol');
  if (TWILIO_NUMBERS.isTechVoiceLine(toE164(req.body?.To || ''))) return { source: TECH_VOICE_SOURCE, mark: 'tech_voice' };
  if (isSandboxCall(req)) return { source: VOICE_RELAY_SANDBOX_SOURCE, mark: 'relay_sandbox' };
  return null;
}

// A tech voice line call's final status settles its billed minutes against
// the reservation made before it answered (services/tech-voice-usage.js).
function settleTechVoiceStatus(req) {
  const { CallSid, CallStatus, CallDuration, To } = req.body || {};
  if (!TWILIO_NUMBERS.isTechVoiceLine(toE164(To || ''))) return;
  void require('../services/tech-voice-usage')
    .settleTechVoiceCall(db, { callSid: CallSid, callStatus: CallStatus, durationSeconds: CallDuration })
    .catch((err) => logger.warn(`[tech-voice] settle failed for ${maskSid(CallSid)} (${String(err?.code || err?.name || 'error')})`));
}

router.use('/call-status', skipInternalForwardCallbackStatus);

router.post('/call-status', async (req, res) => {
  try {
    const { CallSid, CallStatus, CallDuration, From, To, Direction } = req.body;
    const isOutbound = Direction === 'outbound-api' || Direction === 'outbound-dial';
    // The matched row's source, read after the save: a lead call-reply ring
    // reports its own miss (below) instead of the generic failure bell.
    let matchedSource = null;
    let conferenceRing = false;

    await db.transaction(async (trx) => {
      // Serialize per-CallSid so overlapping Twilio retries can't both
      // miss `existing` and double-insert. Released at commit/rollback.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CallSid]);

      let existing = await trx('call_log').where('twilio_call_sid', CallSid).first();

      // A bridge row left sidless by an ambiguous create (call-bridge.js)
      // names itself on the callback URL. A parent leg that ends busy /
      // no-answer / canceled never requests the prompt URL, so this is the
      // only place such a row can still adopt its CallSid: bind it iff
      // still unset, then carry on as the matched row (codex #4072 r18
      // P2). Outbound only — an inbound call never carries the parameter.
      if (!existing && isOutbound && CALL_LOG_ID_SHAPE.test(String(req.query?.callLogId || ''))) {
        const adopted = await trx('call_log').where({ id: req.query.callLogId }).whereNull('twilio_call_sid')
          .update({ twilio_call_sid: CallSid, updated_at: new Date() });
        if (adopted) existing = await trx('call_log').where('twilio_call_sid', CallSid).first();
      }

      if (existing) {
        matchedSource = existing.source || null;
        conferenceRing = Boolean(parseJsonObject(existing.metadata).conference_path);
        // Never roll a finished call back to an in-flight status on a late
        // or retried non-terminal event (see nextCallStatus) — and when the
        // status is retained, keep its duration too: a delayed busy/failed/
        // ringing leg callback carries CallDuration "0" and would otherwise
        // zero a completed call's real length (which drops it from the
        // duration-gated recording sweeps).
        const status = nextCallStatus(existing.status, CallStatus);
        const incomingDuration = parseInt(CallDuration || 0) || 0;
        const eventMs = Date.parse(req.body.Timestamp || '');
        // Not before the call began: callStartedAt, because a row inserted
        // after the call was over has a created_at later than its real end.
        const callBeganMs = callStartedAt(existing)?.getTime();
        const callEndedAt = Number.isFinite(eventMs) && eventMs <= Date.now() && eventMs >= callBeganMs
          ? new Date(eventMs).toISOString() : null;
        // On a row that is already terminal the duration never decreases: a
        // retried "completed" or a late leg callback can carry
        // CallDuration "0" (a truthy string) and would otherwise zero the
        // real length, dropping the call from the duration-gated sweeps.
        const duration = TERMINAL_CALL_STATUSES.has(existing.status)
          ? Math.max(Number(existing.duration_seconds) || 0, incomingDuration)
          : (incomingDuration || Number(existing.duration_seconds) || 0);
        await trx('call_log').where('twilio_call_sid', CallSid).update({
          status,
          duration_seconds: duration,
          // When the call actually ended: Twilio's own event time on the
          // first terminal callback (the existing key wins on a retry).
          // On terminal inbound status, also transition any still-'gated'
          // preconnect_screen to 'abandoned' (caller hung up mid-prompt).
          ...callStatusMetadataPatch(trx, { existing, isOutbound, callStatus: CallStatus, callEndedAt }),
          updated_at: new Date(),
        });
        return;
      }

      // Outbound calls always insert via admin-communications.js's originator —
      // its parent-leg `To` is the admin phone (Adam), not the customer, so
      // synthesizing a row from those fields would key the call to the wrong
      // contact. If the row is missing here, the originator's insert failed
      // upstream; log and skip rather than pollute communications history.
      if (isOutbound) {
        logger.warn(
          `Outbound status_callback with no call_log row CallSid=${maskSid(CallSid)} - originator did not insert; skipping fallback insert`
        );
        return;
      }

      // Inbound fallback: Studio Flow bypassed /voice — insert from status-callback fields.
      const fromPhone = toE164(From);
      const toPhone = toE164(To);
      const numberConfig = TWILIO_NUMBERS.findByNumber(toPhone);
      // A status callback for an internal line with no row writes the
      // internal row itself: no customer link and no touchpoint. The SANDBOX
      // number's callback can beat /relay-sandbox to the row — a bake-off
      // call must never reach a customer's history (codex r10 P1), and
      // /relay-sandbox finds it already owned. A tech voice line call refused
      // before admission is never a customer row either.
      const internal = internalLine(req);
      if (internal) {
        await trx('call_log').insert({
          direction: 'inbound',
          from_phone: fromPhone,
          to_phone: toPhone,
          twilio_call_sid: CallSid,
          status: CallStatus,
          duration_seconds: parseInt(CallDuration || 0),
          source: internal.source,
          metadata: JSON.stringify({ [internal.mark]: true, source: 'status_callback', inserted_on_status: CallStatus || null }),
        });
        return;
      }
      const { customer, linkStamp } = await findCallerCustomer(trx, From);

      await trx('call_log').insert({
        customer_id: customer?.id || null,
        direction: 'inbound',
        from_phone: fromPhone,
        to_phone: toPhone,
        twilio_call_sid: CallSid,
        status: CallStatus,
        duration_seconds: parseInt(CallDuration || 0),
        ...dialedSourceColumn(toPhone),
        metadata: JSON.stringify({
          location: numberConfig?.label || 'unknown',
          numberType: numberConfig?.type || 'unknown',
          domain: numberConfig?.domain || null,
          source: 'status_callback',
          // Which lifecycle event created the row: a non-terminal one
          // (initiated/ringing/in-progress) means created_at is near the
          // call's START, not post-call (codex #4919 round-14 P1; read by
          // call-timeline.js createdAfterTheCall).
          inserted_on_status: CallStatus || null,
          ...linkStamp,
        }),
      });

      // Touchpoint is best-effort enrichment — fire-and-forget so a slow
      // unified-messages write can't block Twilio's webhook timeout. Failures
      // are logged with CallSid for recovery, not silently swallowed.
      void recordTouchpoint({
        customerId: customer?.id,
        channel: 'voice',
        ourEndpointId: To,
        contactPhone: customer ? null : From,
        direction: 'inbound',
        authorType: 'customer',
        twilioSid: CallSid,
        metadata: {
          location: numberConfig?.label || 'unknown',
          numberType: numberConfig?.type || 'unknown',
          domain: numberConfig?.domain || null,
          source: 'status_callback',
        },
      }).catch((err) => {
        logger.error(`recordTouchpoint failed for CallSid=${maskSid(CallSid)}: ${err.message}`);
      });
    });

    settleTechVoiceStatus(req);

    // A sandbox call has no pipeline recording (its only audio is the staff test
    // recording behind GATE_VOICE_SANDBOX_RECORDING, which stays at Twilio) and
    // must never be handed recording audio by the CallSid-keyed recovery lookup
    // (codex r12 P2); neither has a call to the tech voice line. A callback
    // that carries another To still schedules it: recoverRecordingForCall
    // refuses an internal row by its stored source, after any card-data
    // cleanup the row is owed.
    if (!isOutbound && CallStatus === 'completed' && !internalLine(req)) {
      scheduleRecordingRecovery(CallSid);
    }
    // The caller's call ended during a conference ring: no staff leg may keep ringing for it. With the
    // gate on this runs after the commit even when the row read above had no ring yet: a ring claimed
    // in between is closed here, and the claim itself refuses a call whose terminal status landed first.
    if (!isOutbound && TERMINAL_CALL_STATUSES.has(CallStatus) && (conferenceRing || conferencePath.conferenceRingOn())) {
      void conferencePath.closeForCallerEnd(CallSid)
        .catch((err) => logger.warn(`[conference] leg clean-up failed for ${maskSid(CallSid)} (${conferencePath.errorCode(err)})`));
    }
    // C2-21: if transcription-stopped arrived before /call-status stamped terminal status/ended_at,
    // retry the same idempotent early-summary claim (with its normal settling delay; claim requires stopped_at).
    if (!isOutbound && TERMINAL_CALL_STATUSES.has(CallStatus) && require('../config/feature-gates').isEnabled('callEarlySummary')) {
      require('../services/live-call-early-summary').afterCallStopped(CallSid);
    }

    const { LEAD_CALL_REPLY_RING_SOURCE, noteRingEnded } = require('../services/lead-call-reply-ring');
    const leadCallReplyRing = isOutbound && matchedSource === LEAD_CALL_REPLY_RING_SOURCE;
    if (leadCallReplyRing) {
      void noteRingEnded({ callSid: CallSid, callStatus: CallStatus })
        .catch((err) => logger.warn(`[lead-call-reply-ring] missed check failed for ${maskSid(CallSid)} (${String(err?.code || err?.name || 'error')})`));
    }

    // A failed/busy/no-answer bake-off is its own artifact (the sandbox row),
    // never an admin bell (codex r14 P2). A lead call-reply ring that ends
    // unanswered raises its own "Missed call request" bell instead. Clean
    // zero-duration inbound no-answer callbacks stay quiet unless a burst hits.
    await maybeNotifyCallStatusFailure(req.body, {
      isOutbound,
      isInternal: Boolean(internalLine(req)),
      leadCallReplyRing,
      notify: notifyTwilioFailure,
    });

    res.sendStatus(200);
  } catch (err) {
    logger.error(`Call status webhook error: ${err.message}`);
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'unknown',
      phase: 'status_webhook',
      status: 'failed',
      sid: req.body?.CallSid,
      errorMessage: err.message,
      from: req.body?.From,
      to: req.body?.To,
      link: '/admin/communications',
    });
    res.sendStatus(200);
  }
});

// =========================================================================
// Conference ring (GATE_CALL_CONFERENCE_PATH) — services/call-conference-path.js has the whole flow.
// =========================================================================

// POST /conference-enter — the caller leg, after the greeting (/voice <Redirect>). Rings every staff
// number by REST and puts the caller in the room. Any failure before a leg rings = today's <Dial>.
router.post('/conference-enter', async (req, res) => {
  const { CallSid, From, To } = req.body || {};
  const ringTimeoutSec = Math.min(60, Math.max(5, parseInt(req.query.ring, 10) || 30));
  const forwardNumbers = await getActiveForwardNumbers(db);
  const stashedToken = conferencePath.takeCallToken(CallSid);
  const twiml = new VoiceResponse();
  try {
    if (!forwardNumbers.length) {
      twiml.redirect({ method: 'POST' }, '/api/webhooks/twilio/call-complete?conf=1&conf_status=failed');
      return res.type('text/xml').send(twiml.toString());
    }
    // The gate is read again: a call still in its greeting when the gate goes off takes today's ring.
    if (!conferencePath.admitsConferencePath({ from: From })) throw Object.assign(new Error('gate off'), { code: 'gate_off' });
    const { claim, state } = await conferencePath.claimStart(CallSid, { legCount: forwardNumbers.length, ringTimeoutSec });
    if (claim === 'retry' && state?.fallback !== 'classic_ring') {
      // A redelivered request: the legs already ring. The backstop is one claim, so a second is safe.
      conferencePath.scheduleNoAnswerBackstop(CallSid, ringTimeoutSec);
      appendCallerConference(twiml, CallSid);
      return res.type('text/xml').send(twiml.toString());
    }
    if (claim !== 'claimed') throw Object.assign(new Error('no claim'), { code: `claim_${claim}` });
    const placed = await conferencePath.placeStaffLegs({
      callSid: CallSid,
      numbers: forwardNumbers,
      ringTimeoutSec,
      callerFrom: toE164(From),
      wavesLine: toE164(To),
      callToken: req.body?.CallToken || stashedToken,
    });
    if (!placed.length && !placed.ambiguous) {
      await conferencePath.updateState(CallSid, [[['fallback'], 'classic_ring']]).catch(() => {});
      throw Object.assign(new Error('no leg'), { code: 'no_leg_placed' });
    }
    conferencePath.scheduleNoAnswerBackstop(CallSid, ringTimeoutSec);
    appendCallerConference(twiml, CallSid);
    return res.type('text/xml').send(twiml.toString());
  } catch (err) {
    logger.error(`[conference] ${maskSid(CallSid)} takes the classic ring (${conferencePath.errorCode(err)})`);
    const classic = new VoiceResponse();
    appendStaffRingDial(classic, forwardNumbers, ringTimeoutSec);
    return res.type('text/xml').send(classic.toString());
  }
});

// Temporary drain handler for any in-flight Twilio conference whose waitUrl
// pointed at /conference-wait across deploy; returns plain ringback TwiML.
const WAIT_ROUTE = '/api/webhooks/twilio/conference-wait';
router.post('/conference-wait', (req, res) => {
  const twiml = new VoiceResponse();
  twiml.play({ loop: 0 }, CONFERENCE_RINGBACK_URL);
  twiml.redirect({ method: 'POST' }, WAIT_ROUTE);
  return sendTwiml(res, twiml);
});

// POST /conference-staff-screen — a staff leg answered: the same press-1 screen as today's legs.
router.post('/conference-staff-screen', (req, res) => {
  const parentSid = String(req.query.parent || '');
  const twiml = new VoiceResponse();
  if (conferencePath.CALL_SID_RE.test(parentSid)) {
    appendForwardScreen(twiml, `/api/webhooks/twilio/conference-staff-accept?parent=${encodeURIComponent(parentSid)}`);
  } else {
    twiml.hangup();
  }
  return res.type('text/xml').send(twiml.toString());
});

// POST /conference-staff-accept — press 1 on a staff leg. The first press 1 wins the call: the
// recording starts on the caller's call, forward_acceptance is written as today, the other legs end
// and this leg joins the room. Live text starts after the TwiML is sent, as on today's ring
// (GATE_LIVE_CALL_TRANSCRIPTION). A later press 1, or one after the caller left, hears Goodbye.
router.post('/conference-staff-accept', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const legSid = req.body?.CallSid || null;
  const goodbye = () => {
    const twiml = new VoiceResponse();
    twiml.say({ voice: SAY_VOICE }, 'Goodbye.');
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  };
  try {
    if (String(req.body?.Digits || '').trim() !== '1' || !conferencePath.CALL_SID_RE.test(parentSid) || !legSid) return goodbye();
    // A claim the database cannot decide is an error (<Hangup/>, as today's accept): a leg that joined
    // without the claim would be ended by the no-answer clean-up mid-conversation.
    const claim = await conferencePath.claimAccept(parentSid, legSid);
    if (!claim.won) return goodbye();
    if (claim.first) {
      const recording = await conferencePath.startCallerRecording(parentSid);
      if (recording === 'caller_gone') {
        await conferencePath.closeForCallerEnd(parentSid).catch(() => {});
        return goodbye();
      }
      await conferencePath.updateState(parentSid, [[['recording'], recording]])
        .catch((err) => logger.warn(`[conference] recording stamp failed for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`));
      await rememberForwardAccept({ parentCallSid: parentSid, dialCallSid: legSid, answeredByNumber: req.body?.To || req.body?.Called })
        .catch((err) => logger.warn(`[conference] forward acceptance failed for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`));
      void conferencePath.loadState(parentSid).then((state) => conferencePath.endLegs(state, { except: legSid }))
        .catch((err) => logger.warn(`[conference] other legs not ended for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`));
    }
    let callRow = null;
    try {
      callRow = await db('call_log').where('twilio_call_sid', parentSid).select('metadata', 'from_phone', 'call_outcome').first();
    } catch (lookupErr) {
      logger.warn(`[conference] caller lookup failed for ${maskSid(parentSid)} (${conferencePath.errorCode(lookupErr)})`);
    }
    const twiml = new VoiceResponse();
    twiml.say({ voice: SAY_VOICE }, connectingAnnouncement(callRow));
    appendStaffConference(twiml, parentSid);
    res.type('text/xml').send(twiml.toString());
    // The winning press 1, as on today's ring: live text starts on the caller's call (one start per call).
    notifyScreenPopAfterAccept(parentSid);
    return startLiveTranscriptionAfterAccept(parentSid, callRow);
  } catch (err) {
    logger.error(`[conference] staff accept error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    return res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  }
});

// POST /conference-staff-status — a staff leg ended (completed, busy, no-answer, failed, canceled).
// Every leg over without a press 1 sends the caller to today's voicemail path; the winning leg's end
// ends the room, so the caller's <Dial> action runs /call-complete (Twilio also posts /conference-staff-left
// on hangup with CallStatus='completed', which that route ignores so this callback owns the room end).
// Answered 200 either way: an end whose handling throws is retried by the service, and its minute sweep finishes a lost one.
router.post('/conference-staff-status', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  try {
    if (conferencePath.CALL_SID_RE.test(parentSid)) {
      await conferencePath.onStaffLegStatus({
        callSid: parentSid,
        index: Number.parseInt(req.query.leg, 10),
        legSid: req.body?.CallSid || null,
        status: req.body?.CallStatus,
      });
    }
  } catch (err) {
    logger.error(`[conference] staff leg status failed for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
  }
  res.sendStatus(200);
});

// =========================================================================
// Star-key hold (GATE_CALL_HOLD) — services/call-hold.js has the state and the Twilio calls.
// =========================================================================

const HOLD_ROUTE = (name, sid, extra = '') => `/api/webhooks/twilio/${name}?parent=${encodeURIComponent(sid)}${extra}`;
const REMINDER_EVERY_STEPS = 5;
const sendTwiml = (res, twiml) => res.type('text/xml').send(twiml.toString());
const HANGUP_XML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

function callerGone(twiml) {
  twiml.say({ voice: SAY_VOICE }, 'The caller hung up.');
  twiml.hangup();
}

// The staff go back into the room when it is still open, else the call ends.
async function rejoinOrHangup(twiml, parentSid) {
  if (await callHold.roomIsOpen(parentSid)) appendStaffConference(twiml, parentSid);
  else twiml.hangup();
}

// The 3 minute reminder is said once per hold: the hold's decision point (call-hold.js checkHold) answers
// remind:true to exactly one fetch, so a redelivered or overlapping fetch never repeats it.
// With `transfer` (the warm transfer is offered, GATE_CALL_WARM_TRANSFER) the first line also offers option 2.
function appendHoldMenu(twiml, parentSid, { first = false, remind = false, transfer = false } = {}) {
  const gather = twiml.gather({ numDigits: 1, timeout: 15, action: HOLD_ROUTE('conference-staff-menu-choice', parentSid), method: 'POST' });
  if (first) {
    gather.say({ voice: SAY_VOICE }, `Your caller is on hold. Press 1 to go back to the caller.${transfer ? ' Press 2 to transfer the call.' : ''}`);
  }
  if (remind) gather.say({ voice: SAY_VOICE }, holdScript.STAFF_REMINDER);
  twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-staff-menu', parentSid));
}

function staffVoicemailGoodbye(twiml) {
  twiml.say({ voice: SAY_VOICE }, holdScript.STAFF_VOICEMAIL);
  twiml.hangup();
}

const STAFF_LEFT_BY = new Set(['button', 'voice']);

// Strict allowlist: only an active ('in-progress') staff leg may start a hold or
// rejoin from /conference-staff-left. Twilio invokes <Dial action> even on a
// normal staff hangup with CallStatus='completed' (proven via Call Events 2026-12-18).
function isStaffLegInProgress(body) {
  return String(body?.CallStatus || '').trim().toLowerCase() === 'in-progress';
}

// POST /conference-staff-left — the staff pressed star, the Live call panel's Hold button moved them out of the room
// (call-hold.js requestHold, `by=button`; `by=voice` is the retired spoken hold, still accepted), or the room
// ended under them. A terminal/non-in-progress CallStatus (normal staff hangup) immediately returns <Hangup/>
// without starting a hold or rejoining so /conference-staff-status closes the room cleanly. Gate off (flipped mid-call)
// or a hold that did not start puts an active staff leg back in the room; a caller who left ends the call.
router.post('/conference-staff-left', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  if (!conferencePath.CALL_SID_RE.test(parentSid) || !isStaffLegInProgress(req.body)) {
    return res.type('text/xml').send(HANGUP_XML);
  }
  const twiml = new VoiceResponse();
  try {
    if (!callHold.isEnabled()) {
      await rejoinOrHangup(twiml, parentSid);
      return sendTwiml(res, twiml);
    }
    // `by=button` marks the Hold button's move and `by=voice` the retired spoken "please hold"; anything else is a star.
    // Twilio signs the whole URL.
    const by = STAFF_LEFT_BY.has(req.query.by) ? req.query.by : 'star';
    const held = await callHold.startHold(parentSid, { by, legSid: req.body?.CallSid || null });
    if (held === 'held') twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-staff-menu', parentSid, '&first=1'));
    else if (held === 'no_room') twiml.hangup();
    // A star from a leg that is no longer the winner (a late or redelivered request from the staff who pressed 2, after
    // the owner took the call): no hold starts, and they join as staff-2.
    else if (held === 'second_staff') await appendSecondStaff(twiml, parentSid);
    else appendStaffConference(twiml, parentSid);
    return sendTwiml(res, twiml);
  } catch (err) {
    logger.error(`[call-hold] staff-left error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    try {
      const safe = new VoiceResponse();
      await rejoinOrHangup(safe, parentSid);
      return sendTwiml(res, safe);
    } catch {
      return res.type('text/xml').send(HANGUP_XML);
    }
  }
});

// POST /conference-staff-menu — the staff hear the menu once, then a silent 15 s <Gather> loop. Each fetch records
// the loop's event (the 5 minute limit, the 3 minute reminder) and makes ONE try at any step still wanted (a return
// the press 1 could not confirm); it never waits. The staff rejoin only once the caller is confirmed off hold.
// A terminal CallStatus (staff hung up while inside the hold menu) returns <Hangup/> without altering hold state
// so /conference-staff-status routes the held caller to voicemail.
router.post('/conference-staff-menu', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  if (endedParentCallStatus(req.body)) return res.type('text/xml').send(HANGUP_XML);
  const twiml = new VoiceResponse();
  try {
    const state = conferencePath.CALL_SID_RE.test(parentSid) ? await callHold.checkHold(parentSid, { remind: true }) : { closed: true };
    if (state.voicemailAt) staffVoicemailGoodbye(twiml);
    else if (state.closed) callerGone(twiml);
    // A leg that is no longer the winner never hears the hold menu (also during a later hold of the owner's): staff-2.
    else if (secondStaff(state, req.body?.CallSid)) await appendSecondStaff(twiml, parentSid);
    else if (state.phase === 'held' || (state.phase === 'returned' && state.applied !== 'returned' && !state.gone)) {
      appendHoldMenu(twiml, parentSid, {
        first: req.query.first === '1', remind: state.remind, transfer: callHold.transferAvailable(req.body?.To || req.body?.Called),
      });
    } else await rejoinOrHangup(twiml, parentSid);
  } catch (err) {
    logger.error(`[call-hold] menu error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    return res.type('text/xml').send(HANGUP_XML);
  }
  return sendTwiml(res, twiml);
});

const holdMenuRedirect = (twiml, parentSid) => twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-staff-menu', parentSid));

// After the owner took a warm transfer, his leg is the call's winning leg (conference_path.accepted_leg_sid) for the rest of
// the call, across holds. Any other leg that comes back (the staff who pressed 2: a key pressed just as he took it, a loop,
// or their wait loop after a new hold of his) joins as a second staff: no star and no staff-left action, so it can neither
// hold the caller nor end the room. Without a transfer the only leg on these routes is the winner, so nothing changes.
const secondStaff = (view, legSid) => Boolean(view?.winnerLegSid && legSid && view.winnerLegSid !== legSid);

// A press 1 on the hold menu (also the end of an unanswered transfer): the staff go back in the room once the unhold is
// confirmed (the request waits for it, up to 6 s). The caller already sent to voicemail: the staff are told.
// The hold's decision point names the leg and reads the call's stored winner under its lock, whatever
// GATE_CALL_WARM_TRANSFER reads now (the gate only stops new transfers): a press from a leg that is no longer the winner
// (the staff who pressed 2, after the owner took the call) changes nothing, and they join as staff-2.
async function appendPressOneReturn(twiml, parentSid, legSid) {
  const ended = await callHold.endHold(parentSid, { legSid: legSid || null });
  if (ended === 'second_staff') {
    await appendSecondStaff(twiml, parentSid);
  } else if (ended === 'returned') {
    appendStaffConference(twiml, parentSid);
  } else if (ended === 'voicemail') {
    // The 5 minute limit (or the staff phone hanging up) decided the voicemail first: the room is ending, never rejoin it.
    staffVoicemailGoodbye(twiml);
  } else if (ended === 'no_room') {
    // The room is gone: the caller left.
    callerGone(twiml);
  } else {
    twiml.say({ voice: SAY_VOICE }, 'Sorry, that did not work.');
    holdMenuRedirect(twiml, parentSid);
  }
}

// Press 2 on the hold menu (the warm transfer is offered): one transfer at a time per hold.
async function appendTransferStart(twiml, parentSid, body) {
  const started = await callHold.startTransfer(parentSid, { legSid: body?.CallSid || null, fromName: resolveCsrName(body?.To || body?.Called) });
  if (started === 'ringing' || started === 'busy') {
    twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-transfer-wait', parentSid, '&first=1'));
  } else if (started === 'second_staff') {
    // A press 2 from a leg that is no longer the winner: no call is placed, and they join as staff-2.
    await appendSecondStaff(twiml, parentSid);
  } else if (started === 'voicemail') {
    staffVoicemailGoodbye(twiml);
  } else {
    twiml.say({ voice: SAY_VOICE }, 'Sorry, the transfer did not start.');
    holdMenuRedirect(twiml, parentSid);
  }
}

// POST /conference-staff-menu-choice — 1 takes the caller off hold and puts the staff back in the room (and cancels a
// ringing transfer); 2 starts the warm transfer when it is offered. A terminal CallStatus (staff hung up while inside
// the menu) returns <Hangup/> without altering hold state so /conference-staff-status routes the held caller to voicemail.
router.post('/conference-staff-menu-choice', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  if (!conferencePath.CALL_SID_RE.test(parentSid) || endedParentCallStatus(req.body)) {
    return res.type('text/xml').send(HANGUP_XML);
  }
  const twiml = new VoiceResponse();
  const digit = String(req.body?.Digits || '').trim();
  try {
    if (digit === '2' && callHold.transferAvailable(req.body?.To || req.body?.Called)) {
      await appendTransferStart(twiml, parentSid, req.body);
    } else if (digit !== '1') {
      if (req.query.wait === '1') twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-transfer-wait', parentSid));
      else holdMenuRedirect(twiml, parentSid);
    } else {
      await appendPressOneReturn(twiml, parentSid, req.body?.CallSid);
    }
  } catch (err) {
    logger.error(`[call-hold] menu choice error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    return res.type('text/xml').send(HANGUP_XML);
  }
  return sendTwiml(res, twiml);
});

// ---- The warm transfer (GATE_CALL_WARM_TRANSFER; call-hold.js startTransfer / acceptTransfer / endTransfer) ----

const transferN = (req) => {
  const n = Number.parseInt(req.query.n, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const transferAnswerRoute = (parentSid, n) => HOLD_ROUTE('conference-transfer-answer', parentSid, `&n=${n}`);
const TRANSFER_OVER = 'The transfer ended. Goodbye.';

// The staff who pressed 2 while the transfer rings: a silent loop whose only key is 1 (back to the caller, which cancels it).
function appendTransferWait(twiml, parentSid, { first, remind }) {
  // `wait=1`: a key other than 1 or 2 goes back to this loop, never to the hold menu (whose loop would not take the
  // caller back when the transfer fails).
  const gather = twiml.gather({ numDigits: 1, timeout: 5, action: HOLD_ROUTE('conference-staff-menu-choice', parentSid, '&wait=1'), method: 'POST' });
  if (first) gather.say({ voice: SAY_VOICE }, 'Calling now. Press 1 to go back to the caller.');
  if (remind) gather.say({ voice: SAY_VOICE }, holdScript.STAFF_REMINDER);
  twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-transfer-wait', parentSid));
}

// The transfer was taken: the staff stay on as a second staff (no star; their hang-up no longer ends the room).
async function appendSecondStaff(twiml, parentSid) {
  twiml.say({ voice: SAY_VOICE }, 'Your call is transferred. Stay on to introduce the caller, or hang up.');
  if (!(await callHold.roomIsOpen(parentSid))) return twiml.hangup();
  return twiml.dial().conference({
    startConferenceOnEnter: true, endConferenceOnExit: false, beep: 'false', participantLabel: 'staff-2',
  }, conferencePath.roomFor(parentSid));
}

// POST /conference-transfer-wait — the staff's loop while the transfer rings. Each fetch is a hold check (the limit, the
// reminder, an expired transfer) and then follows the transfer: ringing keeps the loop; taken joins them as a second
// staff; unanswered tells them and takes the caller back as a press 1 does.
router.post('/conference-transfer-wait', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const twiml = new VoiceResponse();
  try {
    const state = conferencePath.CALL_SID_RE.test(parentSid) ? await callHold.checkHold(parentSid, { remind: true }) : { closed: true };
    const { status, ringing } = state.transfer || {};
    if (state.voicemailAt) {
      staffVoicemailGoodbye(twiml);
    } else if (state.closed) {
      callerGone(twiml);
    } else if (state.error || ringing) {
      // A read error keeps the loop, as the hold menu does: the caller stays held, and the next fetch decides.
      appendTransferWait(twiml, parentSid, { first: req.query.first === '1', remind: state.remind });
    } else if (secondStaff(state, req.body?.CallSid)) {
      // Taken (the accept made his leg the winner), also when a new hold of his followed: a second staff.
      await appendSecondStaff(twiml, parentSid);
    } else if ((status === 'failed' || status === 'canceled') && state.phase === 'held') {
      twiml.say({ voice: SAY_VOICE }, 'No answer.');
      await appendPressOneReturn(twiml, parentSid, req.body?.CallSid);
    } else {
      await rejoinOrHangup(twiml, parentSid);
    }
  } catch (err) {
    logger.error(`[call-hold] transfer wait error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    return res.type('text/xml').send(HANGUP_XML);
  }
  return sendTwiml(res, twiml);
});

// POST /conference-transfer-answer — the owner's phone answered (the call url): who is transferring, and press 1.
router.post('/conference-transfer-answer', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const n = transferN(req);
  const legSid = req.body?.CallSid || null;
  const twiml = new VoiceResponse();
  try {
    if (!conferencePath.CALL_SID_RE.test(parentSid) || !n) return res.type('text/xml').send(HANGUP_XML);
    const { closed, transfer } = await callHold.holdState(parentSid);
    if (closed) {
      callerGone(twiml);
    } else if (transfer && transfer.n === n && transfer.ringing && (!transfer.legSid || transfer.legSid === legSid)) {
      const gather = twiml.gather({ numDigits: 1, timeout: 8, action: HOLD_ROUTE('conference-transfer-accept', parentSid, `&n=${n}`), method: 'POST' });
      gather.say({ voice: SAY_VOICE, loop: 2 }, `${transfer.fromName || 'A team member'} is transferring a caller. Press 1 to take the call.`);
      twiml.say({ voice: SAY_VOICE }, 'Goodbye.');
      twiml.hangup();
    } else {
      twiml.say({ voice: SAY_VOICE }, TRANSFER_OVER);
      twiml.hangup();
    }
  } catch (err) {
    logger.error(`[call-hold] transfer answer error for ${maskSid(parentSid)} (${err?.code || err?.name || 'error'})`);
    return res.type('text/xml').send(HANGUP_XML);
  }
  return sendTwiml(res, twiml);
});

// POST /conference-transfer-accept — the owner pressed 1: the caller comes off hold, and he joins the room as the call's
// winning leg (his star holds the caller, his hang-up ends the room, as for any staff). An unhold not confirmed in time
// keeps him on a short loop (`retry=1`: the loop's own fetch, no Digits), never a hang-up: his leg is already the winning
// leg, so its end would end the room. The loops finish the return as they do for a press 1, and a closed call ends the
// loop ('no_room').
router.post('/conference-transfer-accept', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const n = transferN(req);
  const legSid = req.body?.CallSid;
  const retrying = req.query.retry === '1';
  const twiml = new VoiceResponse();
  try {
    if (!conferencePath.CALL_SID_RE.test(parentSid) || !n || !legSid) return res.type('text/xml').send(HANGUP_XML);
    if (String(req.body?.Digits || '').trim() !== '1' && !retrying) {
      twiml.redirect({ method: 'POST' }, transferAnswerRoute(parentSid, n));
      return sendTwiml(res, twiml);
    }
    const taken = await callHold.acceptTransfer(parentSid, { n, legSid });
    if (taken === 'returned') {
      twiml.say({ voice: SAY_VOICE }, 'Connecting.');
      appendStaffConference(twiml, parentSid);
    } else if (taken === 'voicemail') {
      staffVoicemailGoodbye(twiml);
    } else if (taken === 'no_room') {
      callerGone(twiml);
    } else if (taken === 'over') {
      twiml.say({ voice: SAY_VOICE }, TRANSFER_OVER);
      twiml.hangup();
    } else {
      if (!retrying) twiml.say({ voice: SAY_VOICE }, 'One moment.');
      twiml.pause({ length: 1 });
      twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-transfer-accept', parentSid, `&n=${n}&retry=1`));
    }
  } catch (err) {
    logger.error(`[call-hold] transfer accept error for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
    return res.type('text/xml').send(HANGUP_XML);
  }
  return sendTwiml(res, twiml);
});

// POST /conference-transfer-status — the owner's call ended (statusCallback; terminal statuses only). Answered 200 either way:
// a handling that throws is retried by the service, as for a staff leg.
router.post('/conference-transfer-status', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const n = transferN(req);
  try {
    if (conferencePath.CALL_SID_RE.test(parentSid) && n) {
      await conferencePath.onTransferLegStatus({ callSid: parentSid, n, legSid: req.body?.CallSid || null, status: req.body?.CallStatus });
    }
  } catch (err) {
    logger.error(`[call-hold] transfer leg status failed for ${maskSid(parentSid)} (${conferencePath.errorCode(err)})`);
  }
  res.sendStatus(200);
});

// The hold script, one fact per step (about 10 s), so the server sees the hold that often: the opening
// on step 0, then the facts in order (cycling through all of them), with the reminder before every
// fifth fact. That puts the reminder about once a minute, between two facts (owner-approved script).
function appendHoldFacts(twiml, parentSid, step) {
  const say = (text) => twiml.say({ voice: SAY_VOICE }, text);
  const reminderStep = step > 0 && step % REMINDER_EVERY_STEPS === 0;
  if (step === 0) {
    say(holdScript.OPENING);
  } else {
    twiml.pause({ length: 3 });
    if (reminderStep) say(holdScript.REMINDER);
  }
  if (step === 0 || reminderStep) twiml.pause({ length: 2 });
  say(holdScript.FACTS[step % holdScript.FACTS.length]);
  twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-hold-facts', parentSid, `&step=${step + 1}`));
}

// A hold step that is still wanted (the voicemail not yet ended, a return not yet confirmed) keeps the caller's
// script loop going: the next fetch is what finishes it.
const wantsFactsLoop = (state) => state.error || state.phase === 'held'
  || (state.phase === 'voicemail' && state.applied !== 'voicemail')
  || (state.phase === 'returned' && state.applied !== 'returned');
const factsRedirect = (twiml, parentSid, step) => twiml.redirect({ method: 'POST' }, HOLD_ROUTE('conference-hold-facts', parentSid, `&step=${step}`));

// POST /conference-hold-facts — the holdUrl: what the caller hears while on hold. Twilio allows only
// Say, Play, Pause and Redirect here. No customer data. Each fetch records the loop's event (the 5 minute limit
// sends the caller to voicemail) and makes ONE try at any step still wanted; it never waits for another sender.
// While anything is still wanted, EVERY answer ends with a <Redirect> to the next step, the failure and error paths
// included, so a next fetch always happens. A hold that is over answers one second of silence.
router.post('/conference-hold-facts', async (req, res) => {
  const parentSid = String(req.query.parent || '');
  const parsed = Number.parseInt(req.query.step, 10);
  const step = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  const twiml = new VoiceResponse();
  if (!conferencePath.CALL_SID_RE.test(parentSid)) {
    twiml.pause({ length: 1 });
    return sendTwiml(res, twiml);
  }
  try {
    const state = await callHold.checkHold(parentSid);
    if (state.closed || !wantsFactsLoop(state)) {
      twiml.pause({ length: 1 });
    } else if (state.phase === 'held' || state.error) {
      appendHoldFacts(twiml, parentSid, step);
    } else {
      twiml.pause({ length: 2 });
      factsRedirect(twiml, parentSid, step);
    }
  } catch (err) {
    logger.error(`[call-hold] facts error for ${maskSid(parentSid)} (${err?.code || err?.name || 'error'})`);
    const safe = new VoiceResponse();
    safe.pause({ length: 2 });
    factsRedirect(safe, parentSid, step);
    return sendTwiml(res, safe);
  }
  return sendTwiml(res, twiml);
});

function callStatusMetadataPatch(trx, { existing = null, isOutbound, callStatus, callEndedAt }) {
  if (!TERMINAL_CALL_STATUSES.has(callStatus)) return {};
  const abandonScreen = !isOutbound && parseJsonObject(existing?.metadata).preconnect_screen === 'gated';
  if (abandonScreen) {
    const baseExpr = callEndedAt
      ? "jsonb_build_object('ended_at', ?::text) || COALESCE(metadata, '{}'::jsonb)"
      : "COALESCE(metadata, '{}'::jsonb)";
    return {
      metadata: trx.raw(
        `jsonb_set(${baseExpr}, '{preconnect_screen}', '"abandoned"'::jsonb, true)`,
        callEndedAt ? [callEndedAt] : [],
      ),
    };
  }
  return callEndedAt
    ? { metadata: trx.raw("jsonb_build_object('ended_at', ?::text) || COALESCE(metadata, '{}'::jsonb)", [callEndedAt]) }
    : {};
}

function isSilentVoicemailRoute(blockResult, screenReentry, langReentry) {
  return Boolean(blockResult?.silentVoicemail) && !screenReentry && !langReentry;
}

function isPreconnectScreenAbandoned(callStatus) {
  return TERMINAL_CALL_STATUSES.has(String(callStatus || '').trim().toLowerCase());
}

function buildSilentVoicemailTwiML({ greetingUrl, numberConfig = null } = {}) {
  const silentTwiml = new VoiceResponse();
  if (greetingUrl) silentTwiml.play(greetingUrl);
  appendVoicemailRecording(silentTwiml, { numberConfig });
  return silentTwiml.toString();
}

function silentVoicemailOutcomeFields(silentVoicemailRoute, existing = null, screenDecision = null) {
  if (!silentVoicemailRoute && screenDecision !== 'voicemail') return {};
  return {
    ...(!existing?.answered_by ? { answered_by: 'voicemail' } : {}),
    ...(!existing?.call_outcome ? { call_outcome: 'voicemail' } : {}),
  };
}

function fireRingScreenPop(callSid, silentVoicemailRoute, screenDecision = null) {
  if (silentVoicemailRoute || screenDecision === 'voicemail') return;
  void require('../services/call-screen-pop')
    .notifyInboundCallScreenPop({ callSid, stage: 'ring' })
    .catch((err) => logger.warn(`[call-screen-pop] ring notify skipped: ${err?.code || err?.name || 'error'}`));
}

// Skip replaying the FL §934.03 greeting clip when Voice+Key already spoke the
// full disclosure prior to <Gather input="dtmf speech"> (disclosed=1 verified by
// requireSignedVoiceKeyCallback + checked directly here as defense in depth).
function greetingUrlForVoiceReentry(screenReentry, req) {
  const disclosed = Boolean(screenReentry) && req?.query?.disclosed === '1' && gptLiveRequestSigned(req);
  return disclosed ? null : wavesGreetingUrl();
}

async function resolvePreconnectFailedTwiML({ callSid, callStatus, from, greetingUrl, numberConfig }) {
  if (isPreconnectScreenAbandoned(callStatus)) {
    await stampPreconnectScreen(callSid, 'abandoned');
    logger.info(`[preconnect-screen] caller ${maskPhone(from)} hung up mid-prompt (${maskSid(callSid)}, status=${String(callStatus || '').trim().toLowerCase()})`);
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }
  await stampPreconnectScreen(callSid, 'failed');
  await db('call_log').where('twilio_call_sid', callSid).update({ answered_by: 'voicemail', call_outcome: 'voicemail', updated_at: new Date() })
    .catch((err) => logger.warn(`[preconnect-screen] failed-outcome update skipped for ${maskSid(callSid)}: ${err.message}`));
  logger.info(`[preconnect-screen] no key from ${maskPhone(from)} (${maskSid(callSid)}) — routing to Waves voicemail`);
  return buildSilentVoicemailTwiML({ greetingUrl, numberConfig });
}

function voiceKeyPassMetadata(attempt, input) {
  const extra = { preconnect_screen_method: input.method, preconnect_screen_attempt: attempt };
  if (input.method !== 'speech') return extra;
  extra.preconnect_screen_speech_words = input.wordCount;
  if (input.confidence !== null) extra.preconnect_screen_speech_confidence = input.confidence;
  return extra;
}

async function resolvePreconnectPassedTwiML({ callSid, callStatus, from, greetingUrl, numberConfig, body, query }) {
  if (isPreconnectScreenAbandoned(callStatus)) {
    await stampPreconnectScreen(callSid, 'abandoned');
    logger.info(`[preconnect-screen] caller ${maskPhone(from)} hung up on screen pass callback (${maskSid(callSid)}, status=${String(callStatus || '').trim().toLowerCase()})`);
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }
  // Decide speech handling from the signed callback params (never re-read the gate
  // at callback time so a mid-call gate flip never drops an in-flight caller).
  const attempt = callScreenVoiceKey.parseScreenAttempt(query);
  if (!attempt) {
    await stampPreconnectScreen(callSid, 'passed');
    logger.info(`[preconnect-screen] caller ${maskPhone(from)} passed (${maskSid(callSid)}) — continuing normal routing`);
    return null;
  }
  const input = callScreenVoiceKey.classifyPreconnectScreenInput(body);
  if (input.passed) {
    await stampPreconnectScreen(callSid, 'passed', voiceKeyPassMetadata(attempt, input));
    logger.info(`[preconnect-screen] caller ${maskPhone(from)} passed via ${input.method} attempt=${attempt} (${maskSid(callSid)})`);
    return null;
  }
  if (attempt === 1) {
    const missMeta = {
      preconnect_screen_speech_miss: input.missReason,
      preconnect_screen_speech_words: input.wordCount,
      ...(input.confidence !== null ? { preconnect_screen_speech_confidence: input.confidence } : {}),
    };
    await stampPreconnectScreen(callSid, null, missMeta);
    logger.info(`[preconnect-screen] speech miss (${input.missReason}, words=${input.wordCount}) from ${maskPhone(from)} (${maskSid(callSid)}) — retrying DTMF`);
    return callScreenVoiceKey.buildVoiceKeySecondTryTwiML({ sayVoice: SAY_VOICE });
  }
  return resolvePreconnectFailedTwiML({ callSid, callStatus, from, greetingUrl, numberConfig });
}

async function resolvePreconnectScreenTwiML({
  silentVoicemailRoute, screenReentry, screenDecision, smartReason = null, callSid, callStatus, from, greetingUrl, numberConfig, body, query,
}) {
  if (silentVoicemailRoute) {
    logger.info(`[spam-block] silent_voicemail for ${maskPhone(from)} (${maskSid(callSid)}) — routing directly to Waves voicemail`);
    return buildSilentVoicemailTwiML({ greetingUrl, numberConfig });
  }
  if (screenDecision === 'voicemail') {
    logger.info(`[preconnect-screen] voip_stir_c voicemail for ${maskPhone(from)} (${maskSid(callSid)}) — routing directly to Waves voicemail`);
    return buildSilentVoicemailTwiML({ greetingUrl, numberConfig });
  }
  if (screenReentry === 'failed') {
    return resolvePreconnectFailedTwiML({ callSid, callStatus, from, greetingUrl, numberConfig });
  }
  if (screenReentry === 'passed') {
    return resolvePreconnectPassedTwiML({ callSid, callStatus, from, greetingUrl, numberConfig, body, query });
  }
  if (screenDecision === 'gate') {
    // prior_spam callers stay strictly $0 DTMF-only (never incur Gather 2.0 STT spend).
    const voiceKey = smartReason !== 'prior_spam' && require('../config/feature-gates').callScreenVoiceKeyLive();
    logger.info(`[preconnect-screen] challenging unknown caller ${maskPhone(from)} (${maskSid(callSid)}, voiceKey=${voiceKey})`);
    return buildPreconnectChallengeTwiML(numberConfig, { voiceKey });
  }
  return null;
}

router._test = {
  stampRelayProfile,
  outboundVoicemailTextDialOptions,
  AMD_MACHINE_DETECTED_KEY,
  decideRecordingAttach,
  nextCallStatus,
  builtinTranscriptMayReplace,
  isPanQuarantinedRow,
  TERMINAL_CALL_STATUSES,
  agentHandoffKind,
  appendAgentHandoff,
  languageVestibule,
  appendLanguageVestibule,
  vestibuleInnerXml,
  buildSpanishRelayTwiML,
  relayCompleteLanguage,
  withDeadline,
  spanishSelected,
  appendVoicemailRecording,
  voicemailShortGreeting,
  SPANISH_MENU_PROMPT,
  LANGUAGE_MENU_ACTION,
  buildPreconnectChallengeTwiML,
  resolvePreconnectScreenTwiML,
  requireSignedVoiceKeyCallback,
  buildSilentVoicemailTwiML,
  silentVoicemailOutcomeFields,
  callStatusMetadataPatch,
  isPreconnectScreenAbandoned,
  preconnectOpening,
  findCustomerPhoneMatches,
  knownCallerPhoneExists,
  preconnectScreenDecision,
  preconnectScreenStamps,
  screenCandidate,
  replayStoredScreenChallenge,
  connectingAnnouncement,
  appendStaffRingDial,
  rejectInternalForwardCallback,
  skipInternalForwardCallbackStatus,
  rejectedInternalForwardSids,
  appendMainStaffRing,
  appendForwardScreen,
  appendCallerConference,
  appendStaffConference,
  parseHandoffData,
  isTransferredRow,
  customerPhoneLookupKey,
  findSingleCustomerByPhone,
  foldVoiceMetadata,
  promiseChaserEligibilityStamp,
  maskPhone,
  maskSid,
  metadataHasForwardAcceptance,
  parseAddOnsForAudit,
  spokenCallerName,
  rememberForwardAccept,
  dialedSourceColumn,
  resolveCsrName,
  resolveInboundDialCompletion,
  endedParentCallStatus,
  techLineUnacceptedLegSid,
  sanitizeVoiceProviderError,
  shouldAlertInboundDialFailure,
  wasForwardAccepted,
  activeRelayTwiMLOptions,
  isSandboxCall,
  sandboxRelayXml,
  RELAY_COMPLETE_ACTION_SANDBOX,
  RELAY_SANDBOX_CELL_ACTION,
  isLiveEndpoint,
  gptLiveProdMonthlyMaxUsd,
  reserveGptLiveProductionCall,
  gptLiveCellFor,
  resolveSandboxAnswerMode,
};

module.exports = router;
