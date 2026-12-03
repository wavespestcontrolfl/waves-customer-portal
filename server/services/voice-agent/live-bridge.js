/**
 * GPT-Live trial bridge (GATE_VOICE_GPT_LIVE_TEST, owner 2026-11-19, spend cap $5).
 *
 * One Twilio Media Streams socket on one side, one OpenAI GPT-Live session
 * (wss://api.openai.com/v1/live/sessions) on the other. Caller mu-law 8 kHz
 * audio passes through unchanged to OpenAI; model outbound mu-law audio passes
 * through a zero-dependency lookup-table gain + soft-clip limiter targeting
 * -16 dBFS voiced RMS so replies play at crisp telephony volume without clipping.
 * relay-server.js hands the socket here only after the same
 * door as /ws/voice-agent: per-call token, sandbox-sourced call_log row with
 * the gpt_live stamp the route wrote, gate on, token burned.
 *
 * The server records reply delay (no call words) for each call on
 * call_log.metadata.gpt_live. GPT-Live sends no speech-started event, so
 * barge-in is this bridge's job: a caller transcript delta while model audio
 * is still queued in Twilio flushes Twilio's buffer.
 *
 * The session uses CLIENT delegation: when GPT-Live asks for help, it asks
 * this bridge. OpenAI's paid Responses backend is never used. Two modes, picked
 * once per call:
 *   - Default (GATE_VOICE_GPT_LIVE_TOOLS off): no tools and no lookups. Every
 *     delegation gets one fixed sentence. Nothing here books, captures a lead,
 *     texts or transfers.
 *   - Tools (GATE_VOICE_GPT_LIVE_TOOLS on, owner 2026-11-24): the delegation is
 *     answered by one Sandy conversation per call (live-brain.js, a
 *     RelayConversation as a sandbox PRACTICE LINE: public information only,
 *     prices, services and a dry-run new-customer request; no open times, no
 *     account tools and no caller recognition; writes are dry runs).
 *     GPT-Live's delegation names no task, so the bridge keeps the
 *     caller's transcript fragments IN MEMORY, hands the words since the last
 *     delegation to the brain (with what GPT-Live said just before, labelled),
 *     one ask at a time, and speaks its reply as a session.commentary.append
 *     (1,800 characters and 450 UTF-8 bytes at most, which bounds the tokens). An ask still running after 6 s gets
 *     one holding line on the same delegation id and the real answer follows as
 *     a second append; after 20 s the brain gives up with a fixed "call or text
 *     the office" line. At most BRAIN_ASK_CAP asks a call, then the fixed
 *     sentence. Still nothing texts or transfers, and nothing books or files
 *     for real.
 *
 * Logging and storage: callSid, codes, counts and timings only. The caller's
 * words are never stored or logged (the brain's reply is never stored or
 * logged either): the owner hears the trial calls himself, and a transcript
 * could hold card numbers or access codes. In tools mode the summary adds
 * brain_asks, brain_soft_timeouts, brain_hard_timeouts, and per ask in ms
 * brain_wait_ms (delegation to the brain's start), brain_ms (the brain's own
 * time) and brain_total_ms (delegation to the answer). Counts and times only.
 */

const logger = require('../logger');
const { ASK_DEADLINE_MS, TIMEOUT_REPLY, PROD_TIMEOUT_REPLY } = require('./live-brain');

const OPENAI_LIVE_URL = 'wss://api.openai.com/v1/live/sessions';
const LIVE_VOICES = Object.freeze(['marin', 'delta']);
const DEFAULT_VOICE = 'marin';
// The one answer to every delegation, spoken to the caller: the trial has no lookups.
const DELEGATION_REPLY = "I can't look that up on this test line. You can call or text the Waves office for that.";
// Production-safe fallback when a live delegation hits the cap or fails: never says "test line".
const PROD_DELEGATION_REPLY = "I couldn't look that up just now. You can stay on the line or call or text the Waves office.";
const PROD_DIRECT_TURNS_MAX = 120;
const HANDOFF_WAIT_MS = 2500; // legacy default; custom values scale start/post waits in unit tests
const HANDOFF_START_WAIT_MS = 4500; // max wait for OpenAI to start speaking the farewell/transfer line after commentary.append
const HANDOFF_POST_PLAYBACK_MS = 500; // brief breath after farewell audio finishes playing on Twilio before closing the stream
const HANDOFF_MAX_WAIT_MS = 15000; // hard ceiling so a stalled or continuous stream never holds Twilio open forever
const HANDOFF_MARK_FALLBACK_SLACK_MS = 1000; // bounded slack if Twilio drops a playback mark ack after OpenAI finishes speaking
const BRAIN_CLOSE_WAIT_MS = 12000; // above RelayConversation's 10s WRITE_DRAIN_TIMEOUT_MS so writes + transcript commit before Twilio closes
const SUMMARY_WRITE_WAIT_MS = 3000; // bound summary/ledger DB writes so a row lock never strands Twilio open after OpenAI closes

// Tools mode (GATE_VOICE_GPT_LIVE_TOOLS): one brain ask per delegation.
const BRAIN_ASK_CAP = 15; // asks a call; after that the fixed sentence (each ask is a paid model call)
const BRAIN_REPLY_MAX_CHARS = 1800;
const BRAIN_REPLY_MAX_TOKENS = 450; // one commentary append holds 500 tokens at most; bounded by UTF-8 bytes (tokens <= bytes)
const BRAIN_NO_WORDS_REPLY = "Sorry, I didn't catch that. Could you say it again?";
const BRAIN_OPEN_MAX_MS = 4000; // the brain must be open within this of a delegation reaching its turn, or the fixed sentence
const BRIDGE_HOLD_MS = 2200; // speak a natural holding line after 2.2 s instead of leaving 6 s of dead air
const BRAIN_STILL_REPLY = 'Still pulling that up.'; // fallback holding line when no topic keyword matched
const HOLD_TIMES_RE = /\b(?:open\s+times?|availab\w*|schedule\w*|appoint\w*|book\w*|slot\w*|tomorrow|next\s+week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
const HOLD_PRICING_RE = /\b(?:pric\w*|cost\w*|how\s+much|quote\w*|estimat\w*|rate\w*|fee\w*|monthly|quarterly|annual|prepay)\b/i;
const HOLD_SERVICE_RE = /\b(?:pest\w*|ant\w*|roach\w*|rodent\w*|rat\w*|mice|mouse|termite\w*|wasp\w*|bee\w*|hornet\w*|mosquito\w*|lawn\w*|shrub\w*|bed\s*bug\w*|flea\w*|tick\w*|wdo|service\w*)\b/i;

function pickHoldingReply(words) {
  const text = String(words || '');
  if (HOLD_TIMES_RE.test(text)) return 'Let me check open times for you.';
  if (HOLD_PRICING_RE.test(text)) return 'Let me check pricing on that.';
  if (HOLD_SERVICE_RE.test(text)) return 'One second while I check that for you.';
  return BRAIN_STILL_REPLY;
}
const AGENT_TEXT_MAX_CHARS = 300; // what GPT-Live said, kept for the brain's context (the latest part)
const AGENT_TRIM_HEAD_MAX_CHARS = 2000; // head prefix retained per agent utterance so interruption trimming never indexes past discarded leading chars
const AGENT_UTTERANCES_KEPT = 4;
const INTERRUPTED_SUFFIX = ' [interrupted]';
const PENDING_MARKS_MAX = 200; // bounded map of unacked Twilio playback marks (counts/ms only, never words)
const PRE_AUDIO_TRANSCRIPT_LEAD_MS = 500; // transcript delta that arrived slightly before its audio chunk still belongs to that reply
const BRAIN_EMPTY_REPLY = "I wasn't able to get that just now. You can call or text the Waves office.";
const CALLER_TEXT_MAX_CHARS = 1000; // caller words kept since the last delegation (the latest part)
const UTTERANCE_GAP_MS = 1200; // transcript fragments this far apart start a new caller utterance
const TRANSCRIPT_QUIET_MS = 350; // a delegation waits for the caller's transcript to be quiet this long
const TRANSCRIPT_MAX_WAIT_MS = 1500; // ...and at most this long (transcripts run behind the audio)

const WS_OPEN = 1;
const SESSION_CAP_MS = 10 * 60 * 1000;
const CLOSE_WAIT_MS = 5000;
const START_DEADLINE_MS = 10000; // session.started must arrive within this, or the call ends
const BARGE_IN_MARGIN_MS = 200;
const NEW_REPLY_GAP_MS = 250; // a model audio chunk this long after the one before starts a new reply
const REPLY_SILENCE_MIN_MS = 600; // model audio silent this long before voice begins starts a new reply
const VOICED_SAMPLE_MIN = 300; // a decoded sample at or above this magnitude (16-bit scale) is voice
const CALLER_VOICED_RMS_MIN = 300; // a caller frame at or above this RMS (16-bit scale) holds voice
const CALLER_SPEECH_MIN_MS = 100; // caller frames that hold voice this long in a row are speech; a shorter sound (a click, a knock) is not
const CALLER_GAP_MIN_MS = 20; // caller audio missing this long before a frame, by Twilio's media timestamps (one 20 ms frame of its), ends a run of voice
const TAIL_DROP_MAX_MS = 1500; // after a barge-in, drop the cut-off reply's tail at most this long
// Caller audio that arrives before session.started (admission and the OpenAI
// start) is held in memory, never stored: the latest 3 s at most (Twilio sends
// 20 ms frames). It is forwarded in order once the session is up when it
// holds sound (onSessionStarted).
const OPENING_AUDIO_MAX_FRAMES = 150;
const OPENING_SOUND_RMS_MIN = 100; // a held frame at or above this RMS (16-bit scale) may hold speech, quiet speech too; the noise of a quiet line is under it
const OPENING_LEAD_FRAMES = 5; // held frames sent ahead of the first one that holds sound (100 ms)
const MULAW_BYTES_PER_MS = 8; // 8000 samples a second, one byte each
// G.711 mu-law to a 16-bit linear sample.
function mulawToLinear(byte) {
  const u = ~byte & 0xff;
  const exp = (u >> 4) & 7;
  const x = (((u & 0x0f) << 3) + 0x84) << exp;
  return u & 0x80 ? 0x84 - x : x - 0x84;
}

// Inverse ITU-T G.711 linear (16-bit signed) to mu-law byte.
const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;
function linearToMulaw(sample) {
  let sign = 0;
  let mag = Math.round(sample);
  if (mag < 0) {
    sign = 0x80;
    mag = -mag;
  }
  if (mag > MULAW_CLIP) mag = MULAW_CLIP;
  mag += MULAW_BIAS;
  let exp = 7;
  for (let mask = 0x4000; exp > 0 && (mag & mask) === 0; exp -= 1, mask >>= 1);
  const mant = (mag >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mant)) & 0xff;
}

// Whether each mu-law byte is voice (digital silence is 0xFF and 0x7F).
const VOICED_BYTE = Uint8Array.from({ length: 256 }, (_, b) => (Math.abs(mulawToLinear(b)) >= VOICED_SAMPLE_MIN ? 1 : 0));
const REPLY_SILENCE_MIN_SAMPLES = REPLY_SILENCE_MIN_MS * MULAW_BYTES_PER_MS;
// The squared linear value of each mu-law byte, for a frame's RMS.
const MULAW_SQUARE = Float64Array.from({ length: 256 }, (_, b) => mulawToLinear(b) ** 2);

// Real-time outbound voice volume optimizer (owner 2026-11-28, $0, <0.1 ms/chunk):
// Precomputed mu-law -> mu-law gain tables from 0.0 dB to +10.0 dB in 0.5 dB
// steps. Pure silence and quiet noise floor (<100 linear, -50.3 dBFS) pass
// untouched; gain ramps smoothly between 100 and VOICED_SAMPLE_MIN (300) to
// avoid crossover artifacts; voiced peaks above -4.3 dBFS soft-clip via tanh
// asymptotic to 27004 (-1.68 dBFS, exact G.711 mu-law bin strictly below
// -1.5 dBFS) so replies never hard-clip.
const OUTBOUND_TARGET_RMS = 5193; // -16.0 dBFS on 16-bit full scale (32768 * 10^(-16/20))
const OUTBOUND_MAX_GAIN_DB = 10;
const OUTBOUND_GAIN_STEP_DB = 0.5;
const OUTBOUND_NOISE_FLOOR = OPENING_SOUND_RMS_MIN; // 100 linear (-50.3 dBFS): never boost silence/hiss
const OUTBOUND_LIMITER_KNEE = 20000; // -4.3 dBFS soft-clip knee
const OUTBOUND_LIMITER_CEILING = 27004; // -1.68 dBFS exact mu-law ceiling (< -1.5 dBFS after quantization)
const OUTBOUND_GAIN_ATTACK = 0.7; // fast ducking when speech gets louder
const OUTBOUND_GAIN_RELEASE = 0.3; // smooth boost when speech gets quieter

function buildOutboundGainLut(gainDb) {
  const lut = new Uint8Array(256);
  if (gainDb <= 0) {
    for (let b = 0; b < 256; b += 1) lut[b] = b;
    return lut;
  }
  const linearGain = 10 ** (gainDb / 20);
  const headroom = OUTBOUND_LIMITER_CEILING - OUTBOUND_LIMITER_KNEE;
  for (let b = 0; b < 256; b += 1) {
    const sample = mulawToLinear(b);
    const absIn = Math.abs(sample);
    if (absIn < OUTBOUND_NOISE_FLOOR) {
      lut[b] = b;
      continue;
    }
    const ramp = absIn >= VOICED_SAMPLE_MIN
      ? 1
      : (absIn - OUTBOUND_NOISE_FLOOR) / (VOICED_SAMPLE_MIN - OUTBOUND_NOISE_FLOOR);
    const effGain = 1 + (linearGain - 1) * ramp;
    let absOut = absIn * effGain;
    if (absOut > OUTBOUND_LIMITER_KNEE) {
      absOut = OUTBOUND_LIMITER_KNEE + headroom * Math.tanh((absOut - OUTBOUND_LIMITER_KNEE) / headroom);
    }
    lut[b] = linearToMulaw(sample < 0 ? -absOut : absOut);
  }
  return lut;
}

const OUTBOUND_GAIN_LUTS = Object.freeze(
  Array.from(
    { length: Math.round(OUTBOUND_MAX_GAIN_DB / OUTBOUND_GAIN_STEP_DB) + 1 },
    (_, step) => buildOutboundGainLut(step * OUTBOUND_GAIN_STEP_DB),
  ),
);

const INSTRUCTIONS_MAX_CHARS = 60000; // about 16k tokens; OpenAI's limit is 16,384

// ── Spend accounting for the owner's $5 cap (OpenAI pricing page and GPT-Live
// reference, read 2026-11-19/20) ──
// GPT-Live-1.1 bills $0.05 an active minute, counted per second; the final
// seconds are confirmed only by session.closed. Backend model and tool usage
// bill separately, and this session has none: client delegation runs no
// OpenAI backend model (the bridge answers), so voice time is the whole cost.
const LIVE_USD_PER_MINUTE = 0.05;
// The most one call can cost: the session cap plus 30 s of close wait and
// clock skew. The cell route reserves this much of the cap before it issues a
// stream token, and a call keeps it unless session.closed confirms the usage.
// Rounded UP to the ledger's $0.0001 (decimal(10,4)): a settled row never
// understates spend, however many short calls add up under the cap.
function callCostUsd(usageSeconds) {
  const tenThousandths = (usageSeconds * LIVE_USD_PER_MINUTE * 10000) / 60;
  return Math.max(0, Math.ceil(tenThousandths - 1e-9)) / 10000; // max(): never -0
}

const PER_CALL_RESERVE_USD = callCostUsd((SESSION_CAP_MS + 30000) / 1000);

const TRIAL_LIMITS = [
  'TRIAL LIMITS (this overrides everything above):',
  'You are on a test line and cannot look anything up: no open appointment times, prices, accounts or',
  'records. You cannot book, take a lead, send a text or transfer the call, and nobody will call back',
  'from this line. If the caller wants any of those, say this test line cannot do that, and they can',
  'call or text the Waves office.',
].join('\n');

// Tools mode replaces TRIAL_LIMITS (which says nothing can be looked up).
const TOOLS_LIMITS = [
  'TRIAL LIMITS (this overrides everything above):',
  'This is a practice line. Delegate only these: prices, services offered, open appointment times by city,',
  'and a new-customer request. For those, say only what the delegation result says; never guess or invent',
  'a price, service or time. Open times are practice-only and nothing is booked or held; a request changes',
  'nothing. You cannot check accounts, visits, invoices, estimates, messages or call history: if asked,',
  'say this practice line cannot check that, and they can call or text the Waves office. You cannot send a',
  'text or transfer the call, and nobody will call back from this line.',
].join('\n');

const PRODUCTION_LIVE_LIMITS = [
  'LIVE CALL DELEGATION RULES (this overrides any conflict above):',
  'This is a live Waves Pest Control customer call. You have full Waves office tools through delegation: verified customer account lookup, recent texts and emails, open appointment times, real bookings, re-services, pricing and estimates, new customer leads, and office transfers.',
  'Always delegate whenever the caller asks about their account, upcoming or past visits, invoices, prices, services, open times, booking, rescheduling, re-service, sending an estimate, leaving a message or lead, or speaking with the office.',
  'Never guess or invent a price, appointment time, visit status, or policy — speak only the facts returned by delegation. Keep every spoken reply natural, warm, and concise (1 to 2 short sentences).',
].join('\n');

const SPOKEN_DYNAMICS_ADDENDUM = [
  'SPOKEN CALL DYNAMICS (this is a live speech-to-speech phone call):',
  '- Sound like a warm, steady Southwest Florida front-desk teammate — never scripted, never hype. Use natural contractions (we\'re, I\'ll, don\'t, that\'s) and 1 to 2 short spoken sentences.',
  '- Active listening: brief natural cues ("mm-hmm", "got it", "right") are fine during longer caller stories, but never talk over the caller.',
  '- Interruption recovery: if the caller cuts in mid-sentence, stop immediately and answer what they just said. Never say "as I was saying" or apologize for being cut off.',
  '- Calm urgency: for urgent pests (wasps, hornets, rodents, bed bugs, termite swarmers), validate calmly in one short beat ("I hear you, let\'s get that taken care of") and move straight to helping. For routine calls, stay relaxed and conversational.',
  '- Never read menus or numbered lists aloud. When sharing open appointment times, speak two or three options naturally and lead with any window where a technician is already in their area.',
].join('\n');

// ── Session setup pieces (pure, exported for tests) ────────────────────────

// Sandy/Jennifer's production system prompt (the same pure builders
// RelayConversation calls), spoken call dynamics, then the mode rules last so
// they govern.
function buildLiveInstructions({ tools = false, mode = 'sandbox', language = null } = {}) {
  const { buildBasePrompt, composeSystemPrompt, getVoiceProfileTextNonBlocking } = require('./relay-conversation');
  const { isContextEnabled } = require('./relay-context');
  const isProd = mode === 'production';
  const base = buildBasePrompt(isContextEnabled(), isProd ? (language || null) : null, { officeOpen: null });
  const limits = isProd ? PRODUCTION_LIVE_LIMITS : (tools ? TOOLS_LIMITS : TRIAL_LIMITS);
  const text = `${composeSystemPrompt(base, getVoiceProfileTextNonBlocking())}\n\n${SPOKEN_DYNAMICS_ADDENDUM}\n\n${limits}`;
  if (text.length >= INSTRUCTIONS_MAX_CHARS) {
    throw new Error(`live instructions are ${text.length} chars (limit ${INSTRUCTIONS_MAX_CHARS})`);
  }
  return text;
}

// The greeting is a developer message in session.start, as OpenAI's Live guide
// says ("include greeting instructions in a developer message in
// session.input"). The bridge used to send it as session.commentary.append
// after session.started: on the live API 2026-11-20 that was acknowledged and
// never spoken (9 s of silence, until the caller spoke). With this message the
// model greeted 2.0 s after session.started (2026-11-21, Sandy's full prompt).
// OpenAI does not promise the model speaks first.
function buildSessionStart({ instructions, voice, greeting, language = null }) {
  const { OPENAI_VOICE_LIVE } = require('../../config/models');
  const say = String(greeting || '').replace(/"/g, "'").trim();
  const langName = /^es/i.test(String(language || '')) ? 'Spanish' : 'English';
  return {
    type: 'session.start',
    session: {
      model: OPENAI_VOICE_LIVE,
      instructions,
      ...(say ? {
        input: [{
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: `Greet the caller now in ${langName}. Say exactly: "${say}" Then pause and listen.` }],
        }],
      } : {}),
      audio: {
        format: { type: 'audio/pcmu', rate: 8000 },
        output: { voice: LIVE_VOICES.includes(voice) ? voice : DEFAULT_VOICE },
      },
      // Client: delegations come to this bridge, never to OpenAI's paid
      // Responses backend (omitted or null would also select client).
      delegation: { type: 'client' },
      store: false,
    },
  };
}

// A bounded error code for logs: a database error message can echo the
// statement's bindings, so err.message is never logged here.
function errCode(err) {
  return String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
}

// The call's ledger row (voice_gpt_live_ledger) turns admitted once, after the
// WebSocket handshake and before OpenAI opens. A row the cell route released
// (never admitted within the token's life) or already settled cannot be, so a
// stream never opens a paid session on a freed reservation.
async function admitReservation(callSid) {
  const db = require('../../models/db');
  const n = await db('voice_gpt_live_ledger')
    .where({ call_sid: callSid })
    .whereNull('admitted_at')
    .whereNull('cost_usd')
    .update({ admitted_at: db.fn.now() });
  return n === 1;
}

function waitAtMost(promise, ms) {
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  if (timer.unref) timer.unref();
});

// An upper bound on a reply's tokens that holds for any tokenizer: a token is at
// least one UTF-8 byte (byte-level and byte-fallback vocabularies never make a
// token of zero bytes), so tokens <= bytes. Averages (4 characters a token) fail
// on digits, punctuation-heavy identifiers and other languages; this cannot.
function estimateTokens(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

// A reply cut so it fits BOTH maxChars and maxTokens (an append holds 500
// tokens), by that byte bound, at a sentence end when one lies in the second
// half of what fits, else at a word. 450 bytes is about 75 spoken words: short
// is fine on a phone.
function capReply(text, maxChars = BRAIN_REPLY_MAX_CHARS, maxTokens = BRAIN_REPLY_MAX_TOKENS) {
  const t = String(text || '').trim();
  if (t.length <= maxChars && estimateTokens(t) <= maxTokens) return t;
  let fit = 0;
  let bytes = 0;
  for (const ch of t) {
    bytes += Buffer.byteLength(ch, 'utf8');
    if (fit + ch.length > maxChars || bytes > maxTokens) break;
    fit += ch.length;
  }
  const head = t.slice(0, fit);
  const sentenceEnd = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  if (sentenceEnd >= fit / 2) return head.slice(0, sentenceEnd + 1).trim();
  const wordEnd = head.lastIndexOf(' ');
  return (wordEnd > 0 ? head.slice(0, wordEnd) : head).trim();
}

function median(sorted) {
  return sorted.length ? sorted[Math.ceil(sorted.length * 0.5) - 1] : null;
}

function defaultDeps() {
  const WebSocket = require('ws');
  return {
    openaiFactory: ({ url, headers }) => new WebSocket(url, { headers }),
    now: () => Date.now(),
    admit: admitReservation,
    buildInstructions: buildLiveInstructions,
    greeting: (language) => (/^es/i.test(String(language || ''))
      ? require('./relay-protocol').spanishWelcomeGreeting()
      : require('./relay-protocol').defaultWelcomeGreeting()),
    db: () => require('../../models/db'),
    toolsOn: () => require('../../config/feature-gates').voiceGptLiveToolsLive(),
    brainFactory: (args) => require('./live-brain').LiveBrain.open(args),
    brainOpenMs: BRAIN_OPEN_MAX_MS,
    brainSoftMs: BRIDGE_HOLD_MS,
    brainHardMs: ASK_DEADLINE_MS,
    handoffWaitMs: HANDOFF_WAIT_MS,
    handoffStartWaitMs: undefined,
    handoffPostPlaybackMs: undefined,
    handoffMaxWaitMs: undefined,
    handoffSpeechSilenceMs: undefined,
    transcriptQuietMs: TRANSCRIPT_QUIET_MS,
    transcriptMaxWaitMs: TRANSCRIPT_MAX_WAIT_MS,
    apiKey: () => process.env.OPENAI_API_KEY,
    sessionCapMs: SESSION_CAP_MS,
    closeWaitMs: CLOSE_WAIT_MS,
    brainCloseWaitMs: BRAIN_CLOSE_WAIT_MS,
    summaryWriteWaitMs: SUMMARY_WRITE_WAIT_MS,
    startDeadlineMs: START_DEADLINE_MS,
  };
}

class LiveBridge {
  constructor(twilioWs, {
    callSid,
    voice,
    cell,
    mode = 'sandbox',
    sessionKey = null,
    sessionGeneration = null,
    language = null,
  }, deps = {}) {
    this.deps = { ...defaultDeps(), ...deps };
    this.twilio = twilioWs;
    this.callSid = callSid;
    this.voice = voice;
    this.cell = cell;
    this.mode = mode === 'production' ? 'production' : 'sandbox';
    this.isProduction = this.mode === 'production';
    this.sessionKey = this.isProduction ? (sessionKey || null) : null;
    this.sessionGeneration = this.isProduction ? (Number(sessionGeneration) || null) : null;
    this.language = this.isProduction ? (language || null) : null;
    this.openai = null;
    this.streamSid = null;
    this.ready = false; // session.started seen: caller audio may flow
    this.admitted = false; // this bridge claimed the call's ledger row
    this.admission = null;
    this.admissionDone = false;
    this.startSent = false; // session.start left the bridge: OpenAI may bill from here
    this.startSeen = false; // the Twilio start frame is handled once, whatever it holds

    this.startedAt = this.deps.now();
    this.sessionStartWall = null; // when session.started arrived: transcript ms count from here
    this.callerRunMs = 0; // length of the caller's current run of voiced frames
    this.callerRunSince = null; // ...and when the audio of that run began
    this.callerStampEnd = null; // Twilio's media timestamp at the end of the caller's last frame (ms from the stream start)
    this.callerSpokeAt = null; // arrival of the caller's latest frame of speech (noteCallerFrame)
    this.callerSpokeSinceReply = false; // ...and whether one came since the current reply began to arrive, in the order the bridge handled them
    this.callerMs = 0; // caller audio received, and the part of it in voiced frames (caller_voiced_pct)
    this.callerVoicedMs = 0;
    this.playbackEndsAt = 0;
    this.voiceEndsAt = 0; // wall time Twilio finishes the last voiced sample forwarded (silence queued after it is nothing to cut)
    this.replyStartWall = null; // wall time the model's current reply began (its audio arrived)
    this.replyVoiceWall = null; // ...and when its first voiced sample reached the bridge (delays run to it)
    this.replyDelayIn = null; // where the current reply's delay is kept: the list it is the last item of, or 'first' (firstReplyAmbiguousMs)
    this.lastAudioAt = null; // arrival time of the last model audio chunk
    this.voiceSeen = false; // a voiced sample has arrived
    this.silentSamples = 0; // silent model audio samples since the last voiced sample
    this.gapSinceVoice = false; // an arrival gap happened since the last voiced sample
    this.tailDropSince = null; // a barge-in cleared Twilio at this time: drop the old reply's tail

    this.latencies = [];
    this.interruptions = 0;
    this.errors = [];
    this.delegations = new Set();
    // Tools mode is read once per call, so its instructions and its delegation
    // answers agree whatever happens to the gate mid-call. Production mode
    // always runs with tools enabled. A sandbox read that throws is off.
    this.tools = this.isProduction;
    if (!this.isProduction) {
      try { this.tools = this.deps.toolsOn() === true; } catch { /* off */ }
    }
    this.brain = null;
    this.brainPromise = null; // the brain being opened, or open
    this.brainClosing = false;
    this.brainFinalized = null;
    this.outcomeCompletedBeforeClose = null; // production snapshot taken before endBrain() so _runCaptureFloor() never masks a provider drop
    this.brainChain = Promise.resolve(); // delegations are answered one at a time
    this.delegationTimers = new Set(); // the arrival timers of delegations that may still be queued
    this.pendingHandoff = null; // production-only: transfer / agent_complete / superseded handoff from brain
    this.handoffTimer = null;
    this.handoffClose = null; // production-only playback-aware close state while farewell/transfer plays
    this.prodDirectTurns = []; // production-only in-memory turns seeded into convo.end() when no delegation ran
    this.brainAsks = 0;
    // Per ask (counts and ms only): the wait before the brain started (queue and
    // transcript settle), the brain's own time, and delegation to the answer.
    this.brainMs = [];
    this.brainWaitMs = [];
    this.brainTotalMs = [];
    this.brainRounds = []; // per ask: model rounds the relay conversation ran (counts only)
    // The caller's words, in memory only and never logged or stored: fragments
    // since the last delegation, and the latest two utterances for a delegation
    // that finds none. fragments counts them for the transcript settle.
    // Words not yet bound to a delegation, and the newest delegation's range, which
    // takes late fragments of its question until its transcript settles.
    this.callerPending = { text: '', startMs: null };
    this.callerLate = null;
    this.callerRecent = []; // { text, startMs }
    this.agentRecent = []; // what GPT-Live said, { text, startMs, replyId, updatedWall, interrupted }, so "yes, the second one" has a referent
    this.agentFragmentEndMs = null;
    this.replySeq = 0; // increments on each model reply start
    this.replyVoicedStartPlayWall = null; // wall time Twilio starts playing the current reply's first voiced sample
    this.replyVoicedSentMs = 0; // cumulative voiced audio ms queued at Twilio for the current reply
    this.replyVoicedPlayedMs = 0; // cumulative voiced audio ms confirmed played via Twilio mark acks for the current reply
    this.sawTwilioMark = false; // true once Twilio echoes any mark ack on this stream
    this.pendingMarks = new Map(); // markName -> { replyId, voicedMs }
    this.markSeq = 0;
    this.bargeInCut = null; // { replyId, dropUntilWall } while dropping late cut-off transcript deltas
    this.bargeInDropBuffer = []; // [{ msg, t }] stashed during bargeInCut in case a fast new reply's transcript precedes its audio
    this.callerFragments = 0;
    this.callerFragmentEndMs = null;
    this.usageConfirmed = false; // session.closed carried the final usage

    this.usageSeconds = null;
    this.closeReason = null;
    this.openaiGone = false;
    this.wakeClose = null;
    this._finalizing = null;
    this.capTimer = null;
    this.startTimer = null;
    this.firstReplyAmbiguousMs = null; // caller spoke before the first reply
    this.ambiguousReplies = []; // reply starts inside a barge-in's tail-drop window
    this.openingAudio = []; // caller frames before session.started (memory only)
    this.ambiguousUntil = null; // reply starts before this follow a barge-in too closely to time
    this.outboundGainDb = null; // smoothed outbound boost (dB) toward OUTBOUND_TARGET_RMS
  }

  // ── plumbing ─────────────────────────────────────────────────────────────
  static sendJson(ws, obj) {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  toOpenAi(obj) { return LiveBridge.sendJson(this.openai, obj); }

  toTwilio(obj) { return LiveBridge.sendJson(this.twilio, obj); }

  noteError(code) {
    if (!this._finalizing && this.errors.length < 50) this.errors.push(String(code || 'error').slice(0, 64));
  }

  start() {
    this.admission = Promise.resolve()
      .then(() => this.deps.admit(this.callSid))
      .then((ok) => { this.admitted = ok === true; return this.admitted; })
      .finally(() => { this.admissionDone = true; })
      .catch(() => { this.noteError('admit_failed'); return false; });
    this.capTimer = setTimeout(() => { void this.finalize('cap'); }, this.deps.sessionCapMs);
    if (this.capTimer.unref) this.capTimer.unref();
    // No session.started in time = no Twilio start frame, a stalled admission,
    // or a refused or stuck OpenAI start: end the call rather than leave the
    // caller on a silent line. A late admission then finds the call finalizing.
    this.startTimer = setTimeout(() => {
      if (this.ready) return;
      this.noteError('start_timeout');
      void this.finalize('start_timeout');
    }, this.deps.startDeadlineMs);
    if (this.startTimer.unref) this.startTimer.unref();
    this.twilio.on('message', (raw) => this.onTwilioMessage(raw));
    this.twilio.on('close', () => { void this.finalize('twilio_closed'); });
    this.twilio.on('error', () => { this.noteError('twilio_socket'); void this.finalize('twilio_error'); });
    return this;
  }

  // ── Twilio side ──────────────────────────────────────────────────────────
  onTwilioMessage(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'start') this.onTwilioStart(msg.start || {});
    else if (msg.event === 'media') this.onTwilioMedia(msg.media || {});
    else if (msg.event === 'mark') this.onTwilioMark(msg.mark || {});
    else if (msg.event === 'stop') void this.finalize('twilio_stop');
  }

  onTwilioMark(mark) {
    const name = typeof mark.name === 'string' ? mark.name : '';
    if (!name) return;
    const entry = this.pendingMarks.get(name);
    if (!entry) return;
    this.pendingMarks.delete(name);
    this.sawTwilioMark = true;
    if (entry.replyId === this.replySeq) {
      this.replyVoicedPlayedMs = Math.max(this.replyVoicedPlayedMs, entry.voicedMs);
    }
    if (this.handoffClose) this.onHandoffTwilioMark(entry);
  }

  sendTwilioPlaybackMark() {
    this.markSeq += 1;
    const name = `r${this.replySeq}_${this.markSeq}`;
    if (this.pendingMarks.size >= PENDING_MARKS_MAX) {
      const oldest = this.pendingMarks.keys().next().value;
      if (oldest !== undefined) this.pendingMarks.delete(oldest);
    }
    this.pendingMarks.set(name, { replyId: this.replySeq, voicedMs: this.replyVoicedSentMs });
    this.toTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name } });
  }

  // Startup runs once: a later start frame never opens a second paid session.
  // The paid socket opens only for this call's CallSid with a stream to answer on.
  onTwilioStart(start) {
    if (this.startSeen || this._finalizing) return;
    this.startSeen = true;
    const streamSid = typeof start.streamSid === 'string' ? start.streamSid.trim() : '';
    const bad = start.callSid !== this.callSid ? 'callsid_mismatch' : (!streamSid ? 'no_stream_sid' : null);
    if (bad) {
      logger.warn(`[voice-live] bad start frame (${bad}) — closing callSid=${this.callSid}`);
      this.noteError(bad);
      void this.finalize(bad);
      return;
    }
    this.streamSid = streamSid;
    // OpenAI opens only on an admitted reservation. In production mode, start
    // opening the brain in parallel so caller account/SMS/email lookup completes
    // while OpenAI connects and greets (zero dead air on turn 1).
    void this.admission.then((ok) => {
      if (this._finalizing) return;
      if (ok) {
        if (this.isProduction && this.tools) void this.ensureBrain();
        this.openOpenAi();
        return;
      }
      this.noteError('not_admitted');
      void this.finalize('not_admitted');
    });
  }

  onTwilioMedia(media) {
    // Nothing is sent from the moment shutdown begins (session.close sent;
    // only the final usage is still awaited). Before the session is confirmed,
    // the caller's opening audio is held (OPENING_AUDIO_MAX_FRAMES).
    if (this._finalizing || typeof media.payload !== 'string' || (media.track && media.track !== 'inbound')) return;
    const sound = this.noteCallerFrame(media.payload, media.timestamp);
    if (!this.ready) {
      this.openingAudio.push({ payload: media.payload, sound });
      if (this.openingAudio.length > OPENING_AUDIO_MAX_FRAMES) this.openingAudio.shift();
      return;
    }
    this.toOpenAi({ type: 'session.input_audio.append', audio: media.payload });
  }

  // Reads one caller frame's level: its RMS, so one stray sample at speech
  // level does not count. Only levels and times are kept, never audio.
  // At CALLER_VOICED_RMS_MIN or more the frame holds voice. Caller SPEECH is
  // voice for CALLER_SPEECH_MIN_MS in a row, and nothing else: a shorter sound
  // (a click, a knock) times nothing. Frames are in a row by Twilio's media
  // timestamp, the frame's place in the stream: when CALLER_GAP_MIN_MS of
  // audio or more is missing before this frame, whatever this frame's own
  // length, that ends the run as a silent frame does. The
  // arrival of the latest frame of speech is kept (callerSpokeAt); reply
  // delays start there (onReplyStart). Speech from before session.started
  // starts no delay: the model hears it only once the session is up, and the
  // oldest of it may be gone from the held opening audio by then.
  // A frame holds the audio from just before it arrived, so a run of voice
  // began one frame length before its first frame arrived (callerRunSince).
  // Returns whether the frame holds any sound (OPENING_SOUND_RMS_MIN or more),
  // for the held opening audio. That level is lower on purpose: speech for
  // timing must be sure, and the opening audio must not lose quiet speech.
  noteCallerFrame(payload, timestamp) {
    const audio = Buffer.from(payload, 'base64');
    let sum = 0;
    for (let i = 0; i < audio.length; i++) sum += MULAW_SQUARE[audio[i]];
    const atLevel = (rms) => audio.length > 0 && sum >= audio.length * rms ** 2;
    const ms = audio.length / MULAW_BYTES_PER_MS;
    this.callerMs += ms;
    const stamp = Number.parseInt(timestamp, 10);
    if (Number.isFinite(stamp)) {
      if (this.callerStampEnd !== null && stamp - this.callerStampEnd >= CALLER_GAP_MIN_MS) this.callerRunMs = 0;
      this.callerStampEnd = stamp + ms;
    }
    if (atLevel(CALLER_VOICED_RMS_MIN)) {
      const now = this.deps.now();
      if (this.callerRunMs === 0) this.callerRunSince = now - ms;
      this.callerVoicedMs += ms;
      this.callerRunMs += ms;
      if (this.ready && this.callerRunMs >= CALLER_SPEECH_MIN_MS) {
        this.callerSpokeAt = now;
        this.callerSpokeSinceReply = true;
        // This speech began before the current reply's first voiced sample and
        // goes on now that the reply's chunk has arrived: that reply did not
        // wait for the caller. The run's begin decides, not this frame's
        // arrival: a run is known as speech only CALLER_SPEECH_MIN_MS after it
        // began, and that can be after the reply's first voice.
        if (this.replyVoiceWall !== null && this.callerRunSince < this.replyVoiceWall) this.dropReplyDelay();
      }
    } else {
      this.callerRunMs = 0;
    }
    return atLevel(OPENING_SOUND_RMS_MIN);
  }

  // ── OpenAI side ──────────────────────────────────────────────────────────
  openOpenAi() {
    const apiKey = this.deps.apiKey();
    if (!apiKey) {
      this.noteError('no_api_key');
      void this.finalize('no_api_key');
      return;
    }
    let startMsg;
    try {
      const instructions = this.isProduction
        ? this.deps.buildInstructions({ tools: this.tools, mode: 'production', language: this.language })
        : this.deps.buildInstructions({ tools: this.tools });
      const greeting = this.isProduction ? this.deps.greeting(this.language) : this.deps.greeting();
      startMsg = buildSessionStart({ instructions, voice: this.voice, greeting, language: this.language });
    } catch (err) {
      logger.error(`[voice-live] session setup failed callSid=${this.callSid}: ${err.message}`);
      this.noteError('setup_failed');
      void this.finalize('setup_failed');
      return;
    }
    try {
      this.openai = this.deps.openaiFactory({ url: OPENAI_LIVE_URL, headers: { Authorization: `Bearer ${apiKey}` } });
    } catch {
      // A socket that throws at construction never reached OpenAI.
      this.openai = null;
      this.noteError('socket_open_failed');
      void this.finalize('socket_open_failed');
      return;
    }
    this.openai.on('open', () => { if (this.toOpenAi(startMsg)) this.startSent = true; });
    this.openai.on('message', (raw) => this.onOpenAiMessage(raw));
    this.openai.on('close', () => this.onOpenAiGone());
    this.openai.on('error', (err) => {
      this.noteError(err && err.code ? `socket_${err.code}` : 'socket_error');
      this.onOpenAiGone();
    });
  }

  onOpenAiGone() {
    this.openaiGone = true;
    if (this.wakeClose) this.wakeClose();
    void this.finalize('openai_closed');
  }

  onOpenAiMessage(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    const handlers = {
      'session.started': () => this.onSessionStarted(),
      'session.output_audio.delta': () => this.onOutputAudio(msg),
      'session.input_transcript.delta': () => this.onInputTranscript(msg),
      'session.output_transcript.delta': () => { if (this.tools) this.noteAgentText(msg); },
      'session.delegation.created': () => this.onDelegation(msg.delegation, msg.offset_ms),
      'session.usage.updated': () => this.noteUsage(msg.usage),
      'session.closed': () => this.onSessionClosed(msg),
      error: () => this.onOpenAiError(msg),
    };
    const handler = handlers[msg.type];
    if (handler) handler();
  }

  onSessionStarted() {
    this.ready = true;
    this.sessionStartWall = this.deps.now();
    clearTimeout(this.startTimer);
    if (this._finalizing) return; // shutting down: nothing more is sent
    // The brain opens now, not at the first delegation: the caller check it makes
    // allows a call only so long after it began.
    if (this.tools) void this.ensureBrain();
    // The held opening audio goes to OpenAI only when it holds sound (the
    // caller spoke, quietly too), and then from just before the first sound.
    // Held silence, the noise of a quiet line included, is dropped: it holds
    // nothing to answer. The one live session that got 1.6 s of it in a burst
    // (2026-11-20) was the one where the greeting was never spoken; the
    // session without it (11-21) greeted. From here on the caller's audio runs
    // in real time, silence included, as OpenAI's guide asks ("Wait for
    // session.started before sending audio", "keep input audio running").
    const opening = this.openingAudio;
    this.openingAudio = [];
    const first = opening.findIndex((frame) => frame.sound);
    if (first < 0) return;
    for (const frame of opening.slice(Math.max(0, first - OPENING_LEAD_FRAMES))) this.toOpenAi({ type: 'session.input_audio.append', audio: frame.payload });
  }

  // One pass over a model audio chunk, sample by sample, so the result does
  // not depend on how OpenAI cuts the stream into chunks. A voiced sample
  // starts a reply when it is the first voice of the call, or follows at least
  // REPLY_SILENCE_MIN_MS of silent audio, or follows an arrival gap. Returns
  // the index of the first such sample (-1: none) and of the last voiced
  // sample (-1: none). A chunk is one arrival: it marks one reply start at
  // the most.
  scanModelAudio(audio) {
    let start = -1;
    let last = -1;
    for (let i = 0; i < audio.length; i++) {
      if (!VOICED_BYTE[audio[i]]) {
        this.silentSamples += 1;
        continue;
      }
      if (start < 0 && (!this.voiceSeen || this.gapSinceVoice || this.silentSamples >= REPLY_SILENCE_MIN_SAMPLES)) start = i;
      this.voiceSeen = true;
      this.gapSinceVoice = false;
      this.silentSamples = 0;
      last = i;
    }
    return { start, last };
  }

  onOutputAudio(msg) {
    if (typeof msg.delta !== 'string' || !msg.delta || !this.streamSid) return;
    const t = this.deps.now();
    // Measured on the live API 2026-11-20: GPT-Live's audio is a continuous
    // real-time stream (about 100 ms chunks every 100 ms from session.started
    // on) with digital silence (every mu-law byte 0xFF) between utterances, so
    // an arrival gap alone does not mark a reply. A reply starts at the first
    // voiced sample after at least REPLY_SILENCE_MIN_MS of silent audio (pauses
    // inside one utterance are under about 500 ms), or after an arrival gap
    // (OpenAI pausing the stream). A reply start marks its chunk whatever is
    // still queued at Twilio, so a fast reply and a reply right after a
    // barge-in are both timed.
    const audio = Buffer.from(msg.delta, 'base64');
    if (this.lastAudioAt !== null && t - this.lastAudioAt >= NEW_REPLY_GAP_MS) this.gapSinceVoice = true;
    this.lastAudioAt = t;
    const { start, last } = this.scanModelAudio(audio);
    // After a barge-in, audio that starts no reply is the cut-off reply's
    // tail: it is dropped, so the caller never hears it restart mid-sentence
    // (for TAIL_DROP_MAX_MS at the most). A reply start ends that: its chunk
    // is forwarded from the reply's first voiced sample on.
    let from = 0;
    if (this.tailDropSince !== null) {
      const dropping = t - this.tailDropSince < TAIL_DROP_MAX_MS;
      if (dropping && start < 0) return;
      if (dropping) from = start;
      this.tailDropSince = null;
    }
    if (start >= 0) {
      // GPT-Live audio carries no reply id or timing (OpenAI's guide), so a
      // reply start inside the 1.5 s after a barge-in is ambiguous: a fast
      // reply to the barge-in, or the cut-off reply's tail after a network
      // stall. It plays (cutting a real answer is worse) and its delay is kept
      // apart from turns.
      const ambiguous = this.ambiguousUntil !== null && t < this.ambiguousUntil;
      // Which reply answers which speech is decided on the chunk's arrival
      // (t): the model had sent all of it by then. The delay runs to the
      // reply's first voiced sample: the chunk's arrival plus the sample's
      // offset in the audio forwarded. Audio still queued at Twilio ahead of
      // it is not added (as before): the delay measures the model, and a
      // sample must not depend on a later flush.
      this.onReplyStart(t, ambiguous, t + (start - from) / MULAW_BYTES_PER_MS);
    }
    // Twilio plays this chunk after whatever is still queued.
    const playsAt = Math.max(t, this.playbackEndsAt);
    if (start >= 0 && this.replyVoicedStartPlayWall === null) {
      this.replyVoicedStartPlayWall = playsAt + (start - from) / MULAW_BYTES_PER_MS;
    }
    if (last >= 0) {
      const voicedEndWall = playsAt + (last + 1 - from) / MULAW_BYTES_PER_MS;
      this.voiceEndsAt = voicedEndWall;
      if (this.replyVoicedStartPlayWall === null) this.replyVoicedStartPlayWall = playsAt;
      this.replyVoicedSentMs = Math.max(this.replyVoicedSentMs, Math.max(0, voicedEndWall - this.replyVoicedStartPlayWall));
    }
    this.playbackEndsAt = playsAt + (audio.length - from) / MULAW_BYTES_PER_MS;
    const slice = from ? audio.subarray(from) : audio;
    const payload = this.optimizeOutboundAudio(slice, from ? null : msg.delta);
    this.toTwilio({ event: 'media', streamSid: this.streamSid, media: { payload } });
    if (last >= 0 && this.replySeq > 0) this.sendTwilioPlaybackMark();
    this.onHandoffOutputAudio(t, last >= 0);
  }

  // Adaptive LUT gain targeting -16 dBFS voiced RMS with soft-clip protection.
  // Silence-only chunks and already-loud chunks (>= -16 dBFS) pass through
  // byte-identically with zero extra allocation.
  optimizeOutboundAudio(slice, rawDelta) {
    let voicedSqSum = 0;
    let voicedCount = 0;
    for (let i = 0; i < slice.length; i += 1) {
      const b = slice[i];
      if (VOICED_BYTE[b]) {
        voicedSqSum += MULAW_SQUARE[b];
        voicedCount += 1;
      }
    }
    if (voicedCount === 0) return rawDelta !== null ? rawDelta : slice.toString('base64');
    const rms = Math.sqrt(voicedSqSum / voicedCount);
    // Already at or above -16 dBFS: immediately reset gain to 0 dB and pass
    // through byte-identically (no residual boost after a quiet chunk).
    if (rms >= OUTBOUND_TARGET_RMS) {
      this.outboundGainDb = 0;
      return rawDelta !== null ? rawDelta : slice.toString('base64');
    }
    const desiredDb = Math.min(OUTBOUND_MAX_GAIN_DB, 20 * Math.log10(OUTBOUND_TARGET_RMS / rms));
    if (this.outboundGainDb === null) {
      this.outboundGainDb = desiredDb;
    } else {
      const alpha = desiredDb < this.outboundGainDb ? OUTBOUND_GAIN_ATTACK : OUTBOUND_GAIN_RELEASE;
      this.outboundGainDb += alpha * (desiredDb - this.outboundGainDb);
    }
    const step = Math.max(0, Math.min(OUTBOUND_GAIN_LUTS.length - 1, Math.round(this.outboundGainDb / OUTBOUND_GAIN_STEP_DB)));
    if (step === 0) return rawDelta !== null ? rawDelta : slice.toString('base64');
    const lut = OUTBOUND_GAIN_LUTS[step];
    const out = Buffer.allocUnsafe(slice.length);
    for (let i = 0; i < slice.length; i += 1) out[i] = lut[slice[i]];
    return out.toString('base64');
  }

  // A reply's delay runs from the caller's last speech to the reply's first
  // voiced sample. Both are taken at the bridge: when the caller's frame
  // arrived (the bridge forwards a frame as it arrives, so the model has heard
  // nothing later) and when the model's chunk arrived. No transcript is used:
  // OpenAI's start_ms and end_ms are not a usable clock. Measured on the live
  // API (two sessions, 2026-11-20 and 11-21, four caller utterances): end_ms,
  // counted from session.started, ran 1.3 to 2.5 s after the caller's true
  // last sound (in three of the four, after the reply had begun), and its
  // offset moved by more than a second inside one session (OpenAI:
  // "approximate fragment timing rather than exact word boundaries"). With it
  // every delay read 0.
  // A reply answers the caller's last speech when that speech came after the
  // reply before it began to arrive. "After" is the order in which the bridge
  // handled the frame and the chunk, not their clock times: the two can share
  // a millisecond. With no such speech (the model goes on by itself) the reply
  // has no delay. The first reply is normally the greeting.
  // When the caller spoke first (after session.started) it may instead be the
  // answer: that delay is kept apart, never in turns. A reply inside the 1.5 s
  // after a barge-in is kept apart as well (onOutputAudio).
  onReplyStart(t, ambiguous, voiceAt) {
    const first = this.replyStartWall === null;
    const spoke = this.callerSpokeSinceReply;
    this.replySeq += 1;
    this.replyVoicedStartPlayWall = null;
    this.replyVoicedSentMs = 0;
    this.replyVoicedPlayedMs = 0;
    this.bargeInCut = null;
    this.pendingMarks.clear();
    // Separate transcript entries across audio replies even when gaps < UTTERANCE_GAP_MS.
    this.agentFragmentEndMs = null;
    const pendingPreAudio = this.bargeInDropBuffer.splice(0).filter((entry) => entry.t >= t - PRE_AUDIO_TRANSCRIPT_LEAD_MS);
    if (this.agentRecent.length) {
      const last = this.agentRecent[this.agentRecent.length - 1];
      if (last.replyId === this.replySeq) {
        last.preAudio = false;
        last.provisional = false;
      } else if (last.provisional && !last.interrupted && last.updatedWall >= t - PRE_AUDIO_TRANSCRIPT_LEAD_MS) {
        last.replyId = this.replySeq;
        last.provisional = false;
      }
    }
    this.replyStartWall = t;
    this.replyVoiceWall = voiceAt;
    this.replyDelayIn = null;
    this.callerSpokeSinceReply = false;
    for (const entry of pendingPreAudio) this.appendAgentTranscriptDelta(entry.msg, entry.t);
    if (!spoke) return; // no caller speech since the reply before this one began
    // Both times are the bridge's wall clock (deps.now), as every time in this
    // file. Never negative when that clock steps back, as before this change.
    const delay = Math.max(0, Math.round(voiceAt - this.callerSpokeAt));
    if (ambiguous) this.replyDelayIn = this.ambiguousReplies;
    else this.replyDelayIn = first ? 'first' : this.latencies;
    if (this.replyDelayIn === 'first') this.firstReplyAmbiguousMs = delay;
    else this.replyDelayIn.push(delay);
  }

  // Takes back the current reply's delay. Caller speech that began before the
  // reply's first voiced sample goes on after the reply's chunk arrived
  // (noteCallerFrame): the model spoke over the caller, or the line is noisy
  // and the bridge cannot hear the caller stop. Either way the number would
  // not be a reply delay. The caller's audio after the reply began decides,
  // not how short the delay is: a fast reply after the caller truly stopped
  // is followed by silence and keeps its delay.
  dropReplyDelay() {
    if (this.replyDelayIn === 'first') this.firstReplyAmbiguousMs = null;
    else if (this.replyDelayIn) this.replyDelayIn.pop();
    this.replyDelayIn = null;
  }

  onInputTranscript(msg) {
    const text = typeof msg.delta === 'string' ? msg.delta : '';
    const t = this.deps.now();
    // start_ms / end_ms count from the start of the Live session, so they map
    // to wall time from session.started, not from the first caller packet.
    // The reply delay does not read them (onReplyStart). The barge-in flush
    // here still does, unchanged.
    if (this.tools) this.noteCallerText(msg);
    const speechEnd = Number.isFinite(msg.end_ms) && this.sessionStartWall !== null ? this.sessionStartWall + msg.end_ms : null;
    const bargedIn = Boolean(text.trim() && this.isBargeIn(t, speechEnd));
    if (bargedIn) {
      this.trimInterruptedAgentText(t);
      this.toTwilio({ event: 'clear', streamSid: this.streamSid });
      this.pendingMarks.clear();
      this.playbackEndsAt = t;
      this.voiceEndsAt = t;
      this.tailDropSince = t;
      this.ambiguousUntil = t + TAIL_DROP_MAX_MS;
      this.interruptions += 1;
    }
    if (text.trim() && this.handoffClose) {
      this.onHandoffCallerSpeech(t, bargedIn, speechEnd);
    }
  }

  static trimWords(cleaned, ratio) {
    if (!cleaned || !(ratio > 0)) return '';
    if (ratio >= 1) return cleaned;
    const words = cleaned.split(' ');
    const keepWords = Math.floor(words.length * ratio);
    if (keepWords <= 0) return '';
    if (keepWords >= words.length) return cleaned;
    return `${words.slice(0, keepWords).join(' ')}${INTERRUPTED_SUFFIX}`;
  }

  static trimEntryByRatio(entry, ratio) {
    const head = String(entry.headText || entry.text || '').replace(/\s+/g, ' ').trim();
    const fullTail = String(entry.text || '').replace(/\s+/g, ' ').trim();
    const overflow = entry.overflowWords || 0;
    if (!overflow) return LiveBridge.trimWords(head || fullTail, ratio);
    if (ratio >= 1) return fullTail;
    const headWords = head.split(' ').filter(Boolean);
    const totalWords = headWords.length + overflow;
    const keepWords = Math.floor(totalWords * ratio);
    if (keepWords <= 0) return '';
    if (keepWords >= totalWords) return fullTail;
    if (keepWords <= headWords.length) return `${headWords.slice(0, keepWords).join(' ')}${INTERRUPTED_SUFFIX}`;
    const tailWords = fullTail.split(' ').filter(Boolean);
    const tailStart = totalWords - tailWords.length;
    const prefix = keepWords > tailStart
      ? tailWords.slice(0, keepWords - tailStart).join(' ')
      : headWords.join(' ');
    return prefix ? `${prefix}${INTERRUPTED_SUFFIX}` : '';
  }

  // Keep only the spoken prefix of an interrupted utterance (by word ratio) so
  // the helper brain never assumes the caller heard a cut-off price or slot.
  static trimTextByRatio(source, ratio) {
    if (!(ratio > 0)) return '';
    if (typeof source === 'object' && source !== null) return LiveBridge.trimEntryByRatio(source, ratio);
    return LiveBridge.trimWords(String(source || '').replace(/\s+/g, ' ').trim(), ratio);
  }

  // Track head prefix + overflow word count for an agent utterance so long
  // (>CALLER_TEXT_MAX_CHARS) replies still trim from word 1 accurately.
  static trackAgentHeadPrefix(entry, rawDelta, isFresh) {
    if (isFresh) {
      entry.headText = rawDelta.slice(0, AGENT_TRIM_HEAD_MAX_CHARS);
      entry.overflowWords = 0;
      entry.inWord = !/\s$/.test(entry.headText);
      const overflow = rawDelta.slice(AGENT_TRIM_HEAD_MAX_CHARS);
      if (overflow) LiveBridge.countOverflowWords(entry, overflow);
      return;
    }
    const room = AGENT_TRIM_HEAD_MAX_CHARS - (entry.headText ? entry.headText.length : 0);
    if (room > 0) {
      const toHead = rawDelta.slice(0, room);
      entry.headText = (entry.headText || '') + toHead;
      entry.inWord = !/\s$/.test(entry.headText);
    }
    const overflow = room > 0 ? rawDelta.slice(room) : rawDelta;
    if (overflow) LiveBridge.countOverflowWords(entry, overflow);
  }

  static countOverflowWords(entry, overflow) {
    let inW = entry.inWord === true;
    let words = entry.overflowWords || 0;
    for (let i = 0; i < overflow.length; i += 1) {
      const isWs = /\s/.test(overflow[i]);
      if (!isWs && !inW) words += 1;
      inW = !isWs;
    }
    entry.overflowWords = words;
    entry.inWord = inW;
  }

  // Estimates how much of the active reply's voiced audio actually played before
  // barge-in (confirmed Twilio mark floor when marks are echoed, else wall-clock
  // elapsed playback) and trims/drops the active reply in agentRecent.
  trimInterruptedAgentText(t) {
    const totalMs = this.replyVoicedSentMs > 0
      ? this.replyVoicedSentMs
      : Math.max(0, this.voiceEndsAt - (this.replyVoicedStartPlayWall ?? this.replyVoiceWall ?? t));
    let playedMs = 0;
    if (this.sawTwilioMark) playedMs = this.replyVoicedPlayedMs;
    else if (this.replyVoicedStartPlayWall !== null) playedMs = Math.max(0, t - this.replyVoicedStartPlayWall);
    const ratio = totalMs > 0 ? Math.max(0, Math.min(1, playedMs / totalMs)) : 0;
    this.bargeInCut = { replyId: this.replySeq, dropUntilWall: t + TAIL_DROP_MAX_MS };
    this.bargeInDropBuffer = [];
    if (!this.agentRecent.length) return;
    const last = this.agentRecent[this.agentRecent.length - 1];
    if (last.replyId !== this.replySeq || last.interrupted) return;
    const trimmed = LiveBridge.trimTextByRatio(last, ratio);
    if (!trimmed) this.agentRecent.pop();
    else {
      last.text = trimmed;
      last.headText = trimmed;
      last.overflowWords = 0;
      last.interrupted = true;
    }
    // Never glue the next reply's transcript onto an interrupted utterance.
    this.agentFragmentEndMs = null;
  }

  // A barge-in is caller speech that runs past the start of the reply still
  // playing. A late transcript of words the caller finished BEFORE the reply
  // began is not one: flushing then would cut the answer to their question.
  // No timing, no flush. Silence queued at Twilio is nothing to cut: the check
  // runs to the last voiced sample queued. A pause inside a reply still to
  // play counts, because that reply is not over.
  isBargeIn(t, speechEnd) {
    if (t >= this.voiceEndsAt - BARGE_IN_MARGIN_MS) return false; // no voice (much) left to cut
    if (speechEnd === null || this.replyStartWall === null) return false;
    return speechEnd > this.replyStartWall + BARGE_IN_MARGIN_MS;
  }

  // usage.seconds is a running total ("use the latest usage.seconds"): keep
  // the highest valid value; a negative or non-finite one is ignored.
  noteUsage(usage) {
    const seconds = usage && usage.seconds;
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.usageSeconds = this.usageSeconds === null ? seconds : Math.max(this.usageSeconds, seconds);
  }

  onSessionClosed(msg) {
    // The final usage settles the call only if it is a valid total no lower
    // than a running total OpenAI already reported. A contradiction keeps the
    // whole reservation (unsettled).
    const final = msg.usage && msg.usage.seconds;
    const valid = Number.isFinite(final) && final >= 0 && (this.usageSeconds === null || final >= this.usageSeconds);
    if (msg.usage && !valid) this.noteError('usage_contradicts');
    this.noteUsage(msg.usage);
    if (valid) this.usageConfirmed = true;
    this.closeReason = typeof msg.reason === 'string' ? msg.reason : this.closeReason;
    this.openaiGone = true;
    if (this.wakeClose) this.wakeClose();
    // A session OpenAI ended itself (expired, content, connection_lost) is
    // over even if its socket stays open: end the call and write the record.
    // During our own close this is the awaited reply and changes nothing.
    void this.finalize('provider_closed');
  }

  onOpenAiError(msg) {
    const e = msg.error || {};
    // Code and type only: the message can echo input.
    this.noteError(`${e.code || 'error'}${e.type ? `:${e.type}` : ''}`);
    logger.warn(`[voice-live] openai error code=${String(e.code || '')} type=${String(e.type || '')} callSid=${this.callSid}`);
    // Before session.started, an error is a refused start: end the call.
    // Errors after the start (a rejected command) are nonfatal.
    if (!this.ready) void this.finalize('setup_rejected');
  }

  // ── delegation ───────────────────────────────────────────────────────────
  // GPT-Live asks THIS bridge for help (client delegation). Without tools mode
  // each ask gets the same fixed answer, once, as commentary: the caller hears
  // it (thinking would be silent and leave the caller waiting). With tools mode
  // the brain's reply is that one commentary append, in the order asked.
  // A delegation to any other target would be paid backend work this session
  // never set up: end the call.
  onDelegation(delegation, offsetMs = null) {
    const id = delegation && typeof delegation.id === 'string' ? delegation.id : '';
    if (!id || this.delegations.has(id) || this._finalizing) return;
    this.delegations.add(id);
    if (delegation.target !== 'client') {
      this.noteError('unexpected_delegation');
      void this.finalize('unexpected_delegation');
      return;
    }
    if (this.tools) {
      const receivedAt = this.deps.now();
      const range = this.openRange(offsetMs); // this delegation's words, bound now, not when it reaches the front of the queue
      // A timer armed at ARRIVAL: a delegation still waiting for its turn (or for the brain to open) when its 20 s run out is
      // answered with the timeout line then, not whenever the queue reaches it. One already running is bounded by the brain's own deadline.
      const entry = { id, expired: false, started: false, timer: null, softTimer: null, stillSaid: false, range };
      entry.timer = setTimeout(() => this.expireQueued(entry), this.deps.brainHardMs);
      if (entry.timer.unref) entry.timer.unref();
      this.delegationTimers.add(entry.timer);
      // The holding line ("Still pulling that up.") is armed at ARRIVAL too: a delegation waiting in the queue hears it at its own 6 s,
      // not when its ask finally starts. It is said once per delegation (entry.stillSaid), by whichever timer reaches it first.
      entry.softTimer = setTimeout(() => this.sayStill(entry), this.deps.brainSoftMs);
      if (entry.softTimer.unref) entry.softTimer.unref();
      this.delegationTimers.add(entry.softTimer);
      this.brainChain = this.brainChain.then(() => this.answerWithBrain(id, receivedAt, range, entry)).catch(() => {});
      return;
    }
    this.toOpenAi({ type: 'session.commentary.append', delegation_id: id, content: this.fallbackReply() });
  }

  fallbackReply() {
    return this.isProduction ? PROD_DELEGATION_REPLY : DELEGATION_REPLY;
  }

  timeoutReply() {
    return this.isProduction ? PROD_TIMEOUT_REPLY : TIMEOUT_REPLY;
  }

  recordProdDirectTurn(role, text, fresh) {
    if (!this.isProduction || !text) return;
    const last = this.prodDirectTurns[this.prodDirectTurns.length - 1];
    if (!text.trim()) {
      if (last && last.role === role) last.text = (last.text + text).slice(-CALLER_TEXT_MAX_CHARS);
      return;
    }
    if (last && last.role === role && !fresh) {
      last.text = LiveBridge.joinFragments(last.text, text, false).slice(-CALLER_TEXT_MAX_CHARS);
      return;
    }
    if (this.prodDirectTurns.length < PROD_DIRECT_TURNS_MAX) {
      this.prodDirectTurns.push({ role, text: text.slice(-CALLER_TEXT_MAX_CHARS), at: this.deps.now() });
    }
  }

  // ── tools mode: the brain answers ────────────────────────────────────────
  // Transcript fragments, caller's and GPT-Live's, kept in memory (never logged
  // or stored). A gap between fragments starts a new utterance.
  // Join transcript text. Deltas of ONE utterance are a token stream that carries its own spaces ("2" + ",500",
  // "pest" + "icide", " pest control"): they join RAW. Between two separate utterances (`fresh`: the audio-time gap
  // that starts a new utterance) one space goes in unless either side already has whitespace there.
  static joinFragments(prev, next, fresh = false) {
    if (!prev) return next;
    if (!next) return prev;
    if (!fresh || /\s$/.test(prev) || /^\s/.test(next)) return prev + next;
    return `${prev} ${next}`;
  }

  // Whether a fragment starts a new utterance: nothing before it, or its audio time starts a gap after the last one's end.
  static startsUtterance(hasText, endMs, msg) {
    if (!hasText) return true;
    const start = Number.isFinite(msg.start_ms) ? msg.start_ms : null;
    return start !== null && endMs !== null && endMs !== undefined && start - endMs >= UTTERANCE_GAP_MS;
  }

  static addFragment(list, endMs, msg, keep, forceNew = false) {
    const text = typeof msg.delta === 'string' ? msg.delta : '';
    const lastInterrupted = list.length > 0 && list[list.length - 1].interrupted === true;
    if (!text.trim()) {
      // a whitespace-only delta is the space between two words of the utterance in progress: kept, never a fragment of its own
      if (list.length && !lastInterrupted && !forceNew) list[list.length - 1].text = (list[list.length - 1].text + text).slice(-CALLER_TEXT_MAX_CHARS);
      return endMs;
    }
    const start = Number.isFinite(msg.start_ms) ? msg.start_ms : null;
    const fresh = forceNew || lastInterrupted || LiveBridge.startsUtterance(list.length > 0, endMs, msg);
    if (fresh) list.push({ text: text.slice(-CALLER_TEXT_MAX_CHARS), startMs: start });
    else list[list.length - 1].text = (list[list.length - 1].text + text).slice(-CALLER_TEXT_MAX_CHARS);
    if (list.length > keep) list.shift();
    return Number.isFinite(msg.end_ms) ? msg.end_ms : endMs;
  }

  // A fragment that arrives while a delegation's transcript is settling is the late tail of ITS question only
  // when its audio time (start_ms) runs on from that question: before the delegation, or within one utterance gap
  // of the question's last word. One that starts later is the caller's next question, and waits for the next
  // delegation. A fragment with no usable time keeps the old rule (it joins the delegation that is settling).
  static belongsToLate(range, msg) {
    if (!Number.isFinite(msg.start_ms)) return true;
    const anchors = [range.endMs, range.offsetMs].filter(Number.isFinite);
    if (!anchors.length) return true;
    return msg.start_ms - Math.max(...anchors) < UTTERANCE_GAP_MS;
  }

  noteCallerText(msg) {
    const text = typeof msg.delta === 'string' ? msg.delta : '';
    if (!text.trim()) {
      // the space between two words of the utterance in progress: kept in the range, not counted as a fragment
      const open = this.callerLate && this.callerLate.open && LiveBridge.belongsToLate(this.callerLate, msg) ? this.callerLate : this.callerPending;
      if (open.text) open.text = (open.text + text).slice(-CALLER_TEXT_MAX_CHARS);
      LiveBridge.addFragment(this.callerRecent, this.callerFragmentEndMs, msg, 2);
      if (this.isProduction) this.recordProdDirectTurn('caller', text, false);
      return;
    }
    this.callerFragments += 1;
    // A new utterance (an audio-time gap after the last fragment) gets one separating space; deltas of one utterance join raw.
    const fresh = LiveBridge.startsUtterance(this.callerRecent.length > 0, this.callerFragmentEndMs, msg);
    const range = this.callerLate && this.callerLate.open && LiveBridge.belongsToLate(this.callerLate, msg) ? this.callerLate : this.callerPending;
    if (range === this.callerLate && Number.isFinite(msg.end_ms)) range.endMs = Math.max(range.endMs ?? msg.end_ms, msg.end_ms);
    if (!range.text && Number.isFinite(msg.start_ms)) range.startMs = msg.start_ms;
    range.text = LiveBridge.joinFragments(range.text, text, fresh).slice(-CALLER_TEXT_MAX_CHARS);
    this.callerFragmentEndMs = LiveBridge.addFragment(this.callerRecent, this.callerFragmentEndMs, msg, 2);
    // Where the NEWEST caller utterance of this range began: GPT-Live's line that prompted the selection is the one
    // right before it ("hello" / the offer of two services / "the second one" names the offer, not the greeting).
    range.latestStartMs = this.callerRecent[this.callerRecent.length - 1].startMs;
    if (this.isProduction) this.recordProdDirectTurn('caller', text, fresh);
  }

  appendAgentTranscriptDelta(msg, t) {
    const prevLast = this.agentRecent.length ? this.agentRecent[this.agentRecent.length - 1] : null;
    const prevIsActiveReply = prevLast && prevLast.replyId === this.replySeq;
    const spokeAfterPlayback = this.callerSpokeAt !== null && this.callerSpokeAt >= this.voiceEndsAt;
    const preAudioNext = this.replySeq === 0 || (
      this.callerSpokeSinceReply === true
      && t >= this.voiceEndsAt
      && (!prevIsActiveReply || spokeAfterPlayback || LiveBridge.startsUtterance(true, this.agentFragmentEndMs, msg))
    );
    const targetReplyId = preAudioNext ? this.replySeq + 1 : this.replySeq;
    const forceNew = Boolean(
      prevLast
      && prevLast.replyId !== targetReplyId,
    );
    const rawDelta = typeof msg.delta === 'string' ? msg.delta : '';
    if ((!prevLast || forceNew) && !rawDelta.trim()) return;
    this.agentFragmentEndMs = LiveBridge.addFragment(this.agentRecent, this.agentFragmentEndMs, msg, AGENT_UTTERANCES_KEPT, forceNew);
    if (this.agentRecent.length) {
      const last = this.agentRecent[this.agentRecent.length - 1];
      const createdNew = last !== prevLast;
      LiveBridge.trackAgentHeadPrefix(last, rawDelta, createdNew);
      if (createdNew || last.replyId === undefined) {
        last.replyId = targetReplyId;
        last.preAudio = preAudioNext;
        // A fresh utterance arriving without caller speech may also slightly precede its audio reply.
        last.provisional = !preAudioNext && Boolean(prevLast && prevLast.replyId === this.replySeq);
      }
      last.updatedWall = t;
      this.recordProdDirectTurn('agent', rawDelta, createdNew);
    }
  }

  noteAgentText(msg) {
    const t = this.deps.now();
    if (this.bargeInCut && this.bargeInCut.replyId === this.replySeq && t < this.bargeInCut.dropUntilWall) {
      if (this.bargeInDropBuffer.length < 32) this.bargeInDropBuffer.push({ msg, t });
      return;
    }
    this.bargeInDropBuffer.length = 0;
    this.appendAgentTranscriptDelta(msg, t);
  }

  // A delegation's own words, bound when it ARRIVES: everything not yet bound to
  // an earlier delegation. Late fragments of its question join it until its
  // transcript settles (noteCallerText) or the next delegation arrives. Queued
  // delegations each keep their own range, however long they wait.
  openRange(offsetMs = null) {
    // The delegation before this one closes now, with its context frozen as of now: it never
    // reads the shared fragments again, whatever is said after this delegation arrives.
    if (this.callerLate) this.freezeRange(this.callerLate);
    // offsetMs: where GPT-Live's session clock stood when it delegated; endMs: where this range's own words ended.
    // Together they tell a late continuation of this question from the caller's NEXT one (belongsToLate).
    const range = {
      text: this.callerPending.text, startMs: this.callerPending.startMs, latestStartMs: this.callerPending.latestStartMs ?? null,
      open: this.deps.transcriptQuietMs > 0, // no settle wait: closed at once
      offsetMs: Number.isFinite(offsetMs) ? offsetMs : null, endMs: this.callerFragmentEndMs,
      // The fallback for a delegation with no words of its own, fixed HERE: what the caller said before it arrived.
      // A later question (it goes to the next delegation) never becomes this one's fallback.
      fallback: this.callerRecent.map((u) => ({ text: u.text, startMs: u.startMs })),
    };
    this.callerPending = { text: '', startMs: null, latestStartMs: null };
    this.callerLate = range;
    // The context is FROZEN as the range closes (its words, the fallback utterances and the
    // agent line before them): later speech never changes what this delegation asks.
    if (!range.open) {
      this.freezeRange(range);
      range.settled = Promise.resolve();
    } else {
      range.settled = this.settleTranscript().then(() => this.freezeRange(range));
    }
    return range;
  }

  // The first close wins: later calls (the settle timer after the next delegation arrived) change nothing.
  freezeRange(range) {
    if (range.frozen) return;
    range.frozen = true;
    range.open = false;
    range.prompt = this.takeCallerText(range);
  }

  // The words for one ask: its range, else the latest two utterances; with what
  // GPT-Live said just before them, labelled, so the brain can tell what "yes,
  // the second one" answers. GPT-Live's own "let me check" lines, spoken after
  // the caller, are left out by time.
  takeCallerText(range) {
    const clean = (t) => t.replace(/\s+/g, ' ').trim();
    let words = clean(range.text);
    // The agent line is picked relative to the NEWEST caller utterance of these words, not the first: after "hello",
    // GPT-Live's offer of two services and "the price of the second one", the offer is the line that matters.
    let startMs = range.latestStartMs ?? range.startMs;
    if (!words) {
      words = clean(range.fallback.map((u) => u.text).join(' ')).slice(-CALLER_TEXT_MAX_CHARS);
      startMs = range.fallback.length ? range.fallback[range.fallback.length - 1].startMs : null;
    }
    if (!words) {
      range.callerWords = '';
      return '';
    }
    range.callerWords = words;
    const before = this.agentRecent.filter((u) => startMs === null || u.startMs === null || u.startMs < startMs);
    const agent = before.length ? clean(before[before.length - 1].text).slice(-AGENT_TEXT_MAX_CHARS) : '';
    return agent ? `Agent just said: ${agent}\nCaller said: ${words}` : words;
  }

  // GPT-Live's delegation arrives before the caller's transcript is complete
  // (fragments run behind the audio): wait until no fragment has come for a
  // quiet spell, within a bound.
  async settleTranscript() {
    const { transcriptQuietMs: quiet, transcriptMaxWaitMs: max } = this.deps;
    if (!(quiet > 0)) return;
    const end = Date.now() + max;
    for (;;) {
      const seen = this.callerFragments;
      await sleep(quiet);
      if (this.callerFragments === seen || Date.now() >= end || this._finalizing) return;
    }
  }

  ensureBrain() {
    if (!this.brainPromise) {
      const factoryArgs = this.isProduction ? {
        callSid: this.callSid,
        db: this.deps.db(),
        mode: 'production',
        sessionKey: this.sessionKey,
        sessionGeneration: this.sessionGeneration,
        language: this.language,
        now: this.deps.now,
        onHandoff: (handoff) => this.onBrainHandoff(handoff),
      } : {
        callSid: this.callSid,
        db: this.deps.db(),
      };
      this.brainPromise = Promise.resolve()
        .then(() => this.deps.brainFactory(factoryArgs))
        .then((brain) => {
          this.brain = brain;
          if (this._finalizing && !this.isProduction) {
            void brain.end('bridge_closed');
          } else if (this._finalizing && this.isProduction && !this.brainClosing) {
            if (typeof brain.syncSpokenTurns === 'function') brain.syncSpokenTurns(this.prodDirectTurns);
            void brain.end('bridge_closed');
          }
          return brain;
        })
        .catch((err) => {
          this.noteError('brain_open_failed');
          logger.warn(`[voice-live] brain open failed callSid=${this.callSid} code=${errCode(err)}`);
          return null;
        });
    }
    return this.brainPromise;
  }

  onBrainHandoff(handoff) {
    if (!this.isProduction || this._finalizing || !handoff) return;
    if (!this.pendingHandoff) this.pendingHandoff = handoff;
    if (handoff.reason === 'superseded') {
      void this.finalize('handoff_superseded');
    }
  }

  handoffTimings() {
    const customLegacy = this.deps.handoffWaitMs !== HANDOFF_WAIT_MS;
    const legacyMs = Math.max(0, Number(this.deps.handoffWaitMs) || 0);
    const startWaitMs = this.deps.handoffStartWaitMs !== undefined
      ? Math.max(0, Number(this.deps.handoffStartWaitMs) || 0)
      : (customLegacy ? legacyMs : HANDOFF_START_WAIT_MS);
    const postPlaybackMs = this.deps.handoffPostPlaybackMs !== undefined
      ? Math.max(0, Number(this.deps.handoffPostPlaybackMs) || 0)
      : (customLegacy ? Math.min(HANDOFF_POST_PLAYBACK_MS, legacyMs) : HANDOFF_POST_PLAYBACK_MS);
    const maxWaitMs = this.deps.handoffMaxWaitMs !== undefined
      ? Math.max(startWaitMs, Number(this.deps.handoffMaxWaitMs) || 0)
      : Math.max(HANDOFF_MAX_WAIT_MS, startWaitMs);
    const speechSilenceMs = this.deps.handoffSpeechSilenceMs !== undefined
      ? Math.max(0, Number(this.deps.handoffSpeechSilenceMs) || 0)
      : REPLY_SILENCE_MIN_MS;
    return { startWaitMs, postPlaybackMs, maxWaitMs, speechSilenceMs };
  }

  clearHandoffTimers() {
    clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
    if (this.handoffClose) {
      clearTimeout(this.handoffClose.timer);
      clearTimeout(this.handoffClose.maxTimer);
      this.handoffClose = null;
    }
  }

  hasPendingMarksForReply(replyId) {
    if (!replyId) return false;
    for (const entry of this.pendingMarks.values()) {
      if (entry.replyId === replyId) return true;
    }
    return false;
  }

  armHandoffTimer(delayMs, fn) {
    const hc = this.handoffClose;
    if (!hc || this._finalizing) return;
    clearTimeout(hc.timer);
    hc.timer = setTimeout(() => {
      if (this.handoffClose !== hc || this._finalizing) return;
      hc.timer = null;
      fn();
    }, Math.max(0, Math.ceil(delayMs)));
    if (hc.timer.unref) hc.timer.unref();
    this.handoffTimer = hc.timer;
  }

  scheduleHandoffClose(handoff) {
    if (!this.isProduction || this._finalizing || this.handoffClose || !handoff) return;
    const reason = `handoff_${String(handoff.reason || 'complete').slice(0, 32)}`;
    if (handoff.reason === 'superseded') {
      void this.finalize(reason);
      return;
    }
    const { startWaitMs, postPlaybackMs, maxWaitMs, speechSilenceMs } = this.handoffTimings();
    if (startWaitMs === 0 && maxWaitMs === 0) {
      void this.finalize(reason);
      return;
    }
    const now = this.deps.now();
    // If OpenAI was actively mid-utterance when commentary.append was sent
    // (for example, finishing a holding line like "One second while I check
    // that for you"), wait for replySeq to advance past baseReplySeq so the
    // prior line's trailing silence never closes the stream before the real
    // farewell starts.
    const wasMidUtterance = Boolean(
      this.replySeq > 0
      && this.voiceSeen
      && this.silentSamples < REPLY_SILENCE_MIN_SAMPLES
      && this.lastAudioAt !== null
      && (now - this.lastAudioAt) < NEW_REPLY_GAP_MS,
    );
    const hc = {
      handoff,
      reason,
      armedAt: now,
      baseReplySeq: this.replySeq,
      awaitingNewReply: wasMidUtterance,
      voicedStarted: false,
      farewellReplySeq: null,
      speechDone: false,
      startWaitMs,
      postPlaybackMs,
      speechSilenceMs,
      timer: null,
      maxTimer: null,
    };
    this.handoffClose = hc;
    hc.maxTimer = setTimeout(() => {
      if (this.handoffClose !== hc || this._finalizing) return;
      this.clearHandoffTimers();
      void this.finalize(reason);
    }, maxWaitMs);
    if (hc.maxTimer.unref) hc.maxTimer.unref();
    this.armHandoffTimer(startWaitMs, () => {
      this.clearHandoffTimers();
      void this.finalize(reason);
    });
  }

  finishHandoffWhenDrained(t) {
    const hc = this.handoffClose;
    if (!hc || this._finalizing || !hc.voicedStarted || !hc.speechDone) return;
    const remainingPlayMs = Math.max(0, this.voiceEndsAt - t);
    if (this.sawTwilioMark && this.hasPendingMarksForReply(hc.farewellReplySeq)) {
      const slackMs = Math.min(HANDOFF_MARK_FALLBACK_SLACK_MS, hc.startWaitMs || HANDOFF_MARK_FALLBACK_SLACK_MS);
      this.armHandoffTimer(remainingPlayMs + hc.postPlaybackMs + slackMs, () => {
        this.clearHandoffTimers();
        void this.finalize(hc.reason);
      });
      return;
    }
    this.armHandoffTimer(remainingPlayMs + hc.postPlaybackMs, () => {
      this.clearHandoffTimers();
      void this.finalize(hc.reason);
    });
  }

  onHandoffOutputAudio(t, hasVoice) {
    const hc = this.handoffClose;
    if (!hc || this._finalizing) return;
    if (hasVoice) {
      if (hc.awaitingNewReply && this.replySeq <= hc.baseReplySeq) {
        const remainingTailMs = Math.max(0, this.voiceEndsAt - t);
        this.armHandoffTimer(remainingTailMs + hc.startWaitMs, () => {
          this.clearHandoffTimers();
          void this.finalize(hc.reason);
        });
        return;
      }
      hc.awaitingNewReply = false;
      hc.voicedStarted = true;
      hc.farewellReplySeq = this.replySeq || hc.farewellReplySeq;
      hc.speechDone = false;
      const remainingPlayMs = Math.max(0, this.voiceEndsAt - t);
      this.armHandoffTimer(remainingPlayMs + hc.speechSilenceMs + hc.postPlaybackMs, () => {
        if (this.handoffClose !== hc || this._finalizing) return;
        hc.speechDone = true;
        if (this.sawTwilioMark && this.hasPendingMarksForReply(hc.farewellReplySeq)) {
          this.finishHandoffWhenDrained(this.deps.now());
          return;
        }
        this.clearHandoffTimers();
        void this.finalize(hc.reason);
      });
      return;
    }
    if (hc.voicedStarted && !hc.speechDone && this.silentSamples >= REPLY_SILENCE_MIN_SAMPLES) {
      hc.speechDone = true;
      this.finishHandoffWhenDrained(t);
    }
  }

  onHandoffTwilioMark(entry) {
    const hc = this.handoffClose;
    if (!hc || this._finalizing || !hc.voicedStarted || !hc.speechDone) return;
    if (entry.replyId !== hc.farewellReplySeq) return;
    if (this.hasPendingMarksForReply(hc.farewellReplySeq)) return;
    this.armHandoffTimer(hc.postPlaybackMs, () => {
      this.clearHandoffTimers();
      void this.finalize(hc.reason);
    });
  }

  onHandoffCallerSpeech(t, bargedIn, speechEnd) {
    const hc = this.handoffClose;
    if (!hc || this._finalizing || hc.handoff.reason !== 'agent_complete') return;
    if (speechEnd !== null && speechEnd < hc.armedAt) return;
    // Caller spoke during an agent_complete close (e.g., quick follow-up or
    // "thank you"): allow OpenAI up to startWaitMs to finish any brief closing
    // line while remaining strictly bounded by maxTimer and preserving handoff.
    hc.speechDone = false;
    hc.awaitingNewReply = false;
    if (bargedIn) {
      hc.voicedStarted = false;
      hc.farewellReplySeq = null;
      hc.baseReplySeq = this.replySeq;
    }
    this.armHandoffTimer(hc.startWaitMs, () => {
      this.clearHandoffTimers();
      void this.finalize(hc.reason);
    });
  }

  // What to say for one delegation, and whether the brain was asked (so its
  // times are kept). Never throws. A delegation past the soft deadline gets a
  // holding line through say(), then this returns the real answer.
  static callerHintFor(range) {
    if (!range) return '';
    if (range.callerWords) return range.callerWords;
    if (range.text) return range.text;
    return Array.isArray(range.fallback) && range.fallback.length
      ? range.fallback.map((u) => u.text).join(' ')
      : '';
  }

  sayStill(entry) {
    this.delegationTimers.delete(entry.softTimer);
    if (entry.stillSaid || entry.expired || entry.answered || this._finalizing) return;
    entry.stillSaid = true;
    this.speak(entry.id, pickHoldingReply(LiveBridge.callerHintFor(entry.range)));
  }

  expireQueued(entry) {
    this.delegationTimers.delete(entry.timer);
    if (entry.started || entry.expired || this._finalizing) return;
    entry.expired = true;
    clearTimeout(entry.softTimer);
    this.delegationTimers.delete(entry.softTimer);
    this.noteError('brain_expired_in_queue');
    this.speak(entry.id, this.timeoutReply());
  }

  async brainReply(say, range, receivedAt, entry) {
    if (entry.expired) return { skipped: true };
    if (this.brainAsks >= BRAIN_ASK_CAP) return { reply: this.fallbackReply() };
    await range.settled;
    if (entry.expired) return { skipped: true };
    if (this._finalizing) return { reply: this.fallbackReply() };
    const words = range.prompt;
    if (!words) return { reply: BRAIN_NO_WORDS_REPLY };
    // A brain that is slow to open (a stalled database read) must not hold every queued
    // delegation without a word: past the bound the fixed sentence is the answer, and a
    // brain that opens later still serves the asks after it.
    // The wait for it never runs past this delegation's own 20 s (counted from its arrival), whatever the queue ahead did.
    const left = this.deps.brainHardMs - Math.max(0, this.deps.now() - receivedAt);
    if (left <= 0) {
      this.expireQueued(entry);
      return { skipped: true };
    }
    const brain = await waitAtMost(this.ensureBrain(), Math.min(this.deps.brainOpenMs, left));
    if (entry.expired) return { skipped: true };
    if (brain === undefined) this.noteError('brain_open_timeout');
    if (!brain || this._finalizing) return { reply: this.fallbackReply() };
    // The deadlines run from the delegation's ARRIVAL, queue time included: what is left of each is what the ask gets,
    // and a delegation that already passed its hard deadline while queued is answered with the timeout line, no model call.
    const { brainSoftMs, brainHardMs } = this.deps;
    const waited = Math.max(0, this.deps.now() - receivedAt);
    if (waited >= brainHardMs) {
      this.expireQueued(entry);
      return { skipped: true };
    }
    entry.started = true; // from here the brain's own deadline bounds it
    clearTimeout(entry.timer);
    this.delegationTimers.delete(entry.timer);
    this.brainAsks += 1;
    const startedAt = this.deps.now();
    let reply;
    try {
      reply = await brain.ask(words, {
        onSoft: () => { if (!entry.stillSaid) { entry.stillSaid = true; say(pickHoldingReply(LiveBridge.callerHintFor(entry.range))); } }, // the arrival timer may have said it already
        softMs: Math.max(0, brainSoftMs - waited),
        deadlineMs: brainHardMs - waited,
      });
      if (brain.lastRan === false) {
        // A retired or closed brain answered without running anything: no paid call, so not counted or timed.
        this.brainAsks -= 1;
        return { reply: capReply(reply) || this.fallbackReply() };
      }
    } catch (err) {
      this.noteError('brain_error');
      logger.warn(`[voice-live] brain ask failed callSid=${this.callSid} code=${errCode(err)}`);
      return { reply: this.fallbackReply(), startedAt, endedAt: this.deps.now() };
    }
    const endedAt = this.deps.now();
    const spoken = capReply(reply);
    if (spoken) return { reply: spoken, startedAt, endedAt };
    this.noteError('brain_empty');
    return { reply: BRAIN_EMPTY_REPLY, startedAt, endedAt };
  }

  speak(id, content) {
    if (!this._finalizing) this.toOpenAi({ type: 'session.commentary.append', delegation_id: id, content });
  }

  async answerWithBrain(id, receivedAt, range, entry) {
    if (this._finalizing) return;
    const { reply, startedAt, endedAt, skipped } = await this.brainReply((line) => this.speak(id, line), range, receivedAt, entry);
    if (skipped) return; // its timeout line already went out (expireQueued): it never runs the brain
    entry.answered = true;
    clearTimeout(entry.timer);
    this.delegationTimers.delete(entry.timer);
    clearTimeout(entry.softTimer);
    this.delegationTimers.delete(entry.softTimer);
    this.speak(id, reply); // nothing is sent if the call ended while the brain worked
    if (this.isProduction && this.pendingHandoff) this.scheduleHandoffClose(this.pendingHandoff);
    if (startedAt === undefined) return;
    const ms = (from, to) => Math.max(0, to - from);
    this.brainWaitMs.push(ms(receivedAt, startedAt));
    this.brainMs.push(ms(startedAt, endedAt));
    this.brainTotalMs.push(ms(receivedAt, this.deps.now()));
    const usage = (this.brain && this.brain.lastUsage) || {};
    this.brainRounds.push(Number(usage.rounds) || 0);
  }

  async endBrain(reason) {
    if (!this.brainPromise) return;
    this.brainClosing = true;
    const brain = await this.brainPromise;
    if (!brain) return;
    if (this.isProduction && typeof brain.syncSpokenTurns === 'function') {
      brain.syncSpokenTurns(this.prodDirectTurns);
    }
    await brain.end(this.isProduction ? (reason || 'bridge_closed') : 'bridge_closed');
  }

  // ── finish ───────────────────────────────────────────────────────────────
  // Exactly once, whichever of Twilio stop, either socket close or the cap
  // gets here first. Later callers get the same promise.
  finalize(reason) {
    if (!this._finalizing) this._finalizing = this.runFinalize(reason);
    return this._finalizing;
  }

  async runFinalize(reason) {
    clearTimeout(this.capTimer);
    clearTimeout(this.startTimer);
    this.clearHandoffTimers();
    for (const timer of this.delegationTimers) clearTimeout(timer);
    this.delegationTimers.clear();
    if (this.isProduction) {
      await this.runFinalizeProduction(reason);
      return;
    }
    // Stops the brain first: any model round it has running spends until it ends.
    const brainEnded = this.endBrain('bridge_closed').catch(() => {});
    await this.closeOpenAi();
    await waitAtMost(brainEnded, this.deps.closeWaitMs);
    try { this.twilio.close(); } catch { /* already closed */ }
    // Whether this bridge owns the ledger row. A database still stalled after
    // closeWaitMs counts as not admitted: no ledger write now. If the claim
    // lands later, OpenAI was never opened (it opens only after admission), so
    // that row is settled at $0 then and frees its reservation.
    await waitAtMost(this.admission, this.deps.closeWaitMs);
    if (!this.admissionDone) {
      void this.admission.then((ok) => (ok ? this.settleLedger(0) : null));
    }
    try {
      await this.writeSummary(reason);
    } catch (err) {
      // A database error message can echo its bindings: log a bounded code
      // only, never err.message.
      logger.warn(`[voice-live] summary write failed callSid=${this.callSid} code=${errCode(err)}`);
    }
  }

  // Production close order: snapshot pre-close completed outcome BEFORE
  // endBrain() (so RelayConversation._runCaptureFloor() never masks an
  // unhandled provider disconnect), commit transcript/handoff/ledger within
  // strict bounds, and ALWAYS close Twilio's WebSocket in finally so a stalled
  // DB query can never leave a caller on a silent stream.
  async runFinalizeProduction(reason) {
    try {
      await this.closeOpenAi();
      this.outcomeCompletedBeforeClose = Boolean(
        this.pendingHandoff
        || (this.brain && typeof this.brain.hasCompletedOutcome === 'function' && this.brain.hasCompletedOutcome()),
      );
      if (this.brainPromise) {
        this.brainFinalized = false;
        const brainEnded = this.endBrain(reason)
          .then(() => { this.brainFinalized = true; })
          .catch(() => {});
        await waitAtMost(brainEnded, this.deps.brainCloseWaitMs);
      } else {
        this.brainFinalized = true;
      }
      await waitAtMost(this.admission, this.deps.closeWaitMs);
      if (!this.admissionDone) {
        void this.admission.then((ok) => (ok ? this.settleLedger(0) : null));
      }
      let summarySettled = false;
      const summaryWrite = Promise.resolve()
        .then(() => this.writeSummary(reason))
        .then(() => { summarySettled = true; })
        .catch((err) => {
          summarySettled = true;
          logger.warn(`[voice-live] summary write failed callSid=${this.callSid} code=${errCode(err)}`);
        });
      await waitAtMost(summaryWrite, this.deps.summaryWriteWaitMs);
      if (!summarySettled) {
        logger.warn(`[voice-live] summary write exceeded ${this.deps.summaryWriteWaitMs}ms — closing Twilio stream callSid=${this.callSid}`);
      }
    } finally {
      try { this.twilio.close(); } catch { /* already closed */ }
    }
  }

  // session.close, then up to closeWaitMs for session.closed (it carries the
  // final usage). With no session.closed by then, the socket is terminated at
  // once: a graceful close could hold it open 30 s more, past the reservation.
  async closeOpenAi() {
    const sock = this.openai;
    if (!sock) return;
    if (sock.readyState === WS_OPEN && !this.openaiGone) {
      this.toOpenAi({ type: 'session.close' });
      let timer;
      await new Promise((resolve) => {
        this.wakeClose = resolve;
        timer = setTimeout(resolve, this.deps.closeWaitMs);
        if (timer.unref) timer.unref();
      });
      clearTimeout(timer);
      this.wakeClose = null;
    }
    try {
      if (this.openaiGone && sock.readyState === WS_OPEN) sock.close();
      else if (typeof sock.terminate === 'function') sock.terminate();
      else sock.close();
    } catch { /* already closed */ }
  }

  // The seconds to record and whether the cost can be settled. A call whose
  // session.start never left the bridge (no key, a local setup failure, a bad
  // start frame, a DNS/TLS/HTTP handshake failure) started no session and
  // provably used nothing: it settles at zero and frees its reservation.
  // Otherwise only session.closed confirms the final usage (OpenAI: a close
  // without it "does not confirm successful finalization"); unconfirmed, no
  // cost is settled and the call keeps its full reservation.
  settledUsage(errors) {
    if (!this.startSent) return { usage: 0, settled: true };
    let usage = this.usageSeconds;
    if (usage === null) {
      usage = Math.max(0, Math.round((this.deps.now() - this.startedAt) / 1000));
      errors.push('usage_missing');
    }
    if (!this.usageConfirmed) errors.push('usage_unconfirmed');
    return { usage, settled: this.usageConfirmed };
  }

  isSupersededClose(reason) {
    return reason === 'handoff_superseded' || Boolean(this.pendingHandoff && this.pendingHandoff.reason === 'superseded');
  }

  isBridgeFailure(reason) {
    if (!this.ready) return !['twilio_stop', 'twilio_closed'].includes(reason);
    if (['openai_closed', 'provider_closed', 'unexpected_delegation'].includes(reason)) {
      if (this.pendingHandoff) return false;
      if (this.outcomeCompletedBeforeClose !== null) return !this.outcomeCompletedBeforeClose;
      if (this.brain && typeof this.brain.hasCompletedOutcome === 'function' && this.brain.hasCompletedOutcome()) return false;
      return true;
    }
    return false;
  }

  productionSummaryFields(reason) {
    if (!this.isProduction) return {};
    const failed = this.isBridgeFailure(reason);
    return {
      mode: 'production',
      failed,
      ...(failed ? { failed_reason: reason } : {}),
      brain_finalized: this.brainFinalized !== false,
      ...(this.brainFinalized === false ? { brain_finalize_pending: true } : {}),
      ...(this.pendingHandoff ? { handoff_reason: this.pendingHandoff.reason } : {}),
    };
  }

  summary(reason) {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const errors = [...this.errors];
    const { usage, settled } = this.settledUsage(errors);
    return {
      ...this.productionSummaryFields(reason),
      usage_seconds: usage,
      openai_contacted: this.startSent,
      usage_confirmed: this.usageConfirmed,
      ...(settled ? { cost_usd: callCostUsd(usage) } : {}),
      // Why the bridge ended the call (cap, caller hangup, ...), and OpenAI's
      // own close reason separately: an acknowledged close must not hide a cap.
      close_reason: reason,
      provider_close_reason: this.closeReason,
      turns: this.latencies,
      latency_p50_ms: median(sorted),
      latency_max_ms: sorted.length ? sorted[sorted.length - 1] : null,
      first_reply_ambiguous_ms: this.firstReplyAmbiguousMs,
      after_barge_in_ambiguous_ms: this.ambiguousReplies,
      interruptions: this.interruptions,
      // The share of the caller's audio in frames that hold voice. Near 100 (a
      // noisy line) or 0 (speech under the voice level) the bridge cannot hear
      // the caller stop, and turns holds few delays or none.
      caller_voiced_pct: this.callerMs ? Math.round((100 * this.callerVoicedMs) / this.callerMs) : null,
      delegations: this.delegations.size,
      // Tools mode only, counts and times: how many asks the brain served (each
      // a paid model call); how many ran past its soft deadline (a holding line
      // was spoken and the answer still came) and how many hit the hard one (given
      // up); and for each ask in ms, the wait before the brain started (queue and
      // transcript settle), the brain's time, and delegation to the answer; and for
      // each ask the model rounds and paid tool calls it ran (what the spend estimate rests on).
      ...(this.tools ? {
        brain_asks: this.brainAsks,
        brain_soft_timeouts: this.brain ? this.brain.softTimeouts : 0,
        brain_hard_timeouts: this.brain ? this.brain.hardTimeouts : 0,
        brain_wait_ms: this.brainWaitMs,
        brain_ms: this.brainMs,
        brain_total_ms: this.brainTotalMs,
        brain_rounds: this.brainRounds,
      } : {}),
      errors,
    };
  }

  // Never throws: a failed write leaves the reservation standing (fail closed).
  async settleLedger(costUsd) {
    try {
      await this.deps.db()('voice_gpt_live_ledger').where({ call_sid: this.callSid }).update({ cost_usd: costUsd, settled_at: new Date() });
    } catch (err) {
      logger.warn(`[voice-live] ledger settle failed callSid=${this.callSid} code=${errCode(err)}`);
    }
  }

  async writeSummary(reason) {
    const db = this.deps.db();
    const summary = this.summary(reason);
    // The ledger first: it is the budget. A settled cost frees the rest of the
    // reservation; an unsettled call leaves its row alone (it keeps it all). A
    // bridge that never claimed the row leaves it to the cell route's release.
    if (summary.cost_usd !== undefined && this.admitted) await this.settleLedger(summary.cost_usd);
    // Only the bridge that holds the reservation writes the call's summary: a
    // refused or never-admitted socket must not overwrite the real session's.
    if (!this.admitted) {
      logger.warn(`[voice-live] not admitted, no summary callSid=${this.callSid} reason=${reason}`);
      return;
    }
    // A superseded production session must never overwrite the newer owner's
    // gpt_live or gpt_live_handoff routing metadata on call_log.
    if (this.isProduction && this.isSupersededClose(reason)) {
      logger.info(`[voice-live] superseded session skipped call_log metadata write callSid=${this.callSid}`);
      return;
    }
    const merged = JSON.stringify(summary);
    const metaExpr = this.isProduction && this.pendingHandoff
      ? db.raw(
        "jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb) || ?::jsonb, true), '{gpt_live_handoff}', ?::jsonb, true)",
        [merged, JSON.stringify(this.pendingHandoff)],
      )
      : db.raw(
        "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb) || ?::jsonb, true)",
        [merged],
      );
    const query = db('call_log').where({ twilio_call_sid: this.callSid });
    if (this.isProduction && this.sessionKey && typeof query.whereRaw === 'function') {
      require('./relay-segments').closeFenceSql(query, this.sessionGeneration, this.sessionKey);
    }
    await query.update({
      metadata: metaExpr,
      updated_at: new Date(),
    });
    logger.info(`[voice-live] done callSid=${this.callSid} reason=${reason} turns=${this.latencies.length} usage_s=${this.usageSeconds}`);
  }
}

function runLiveBridge(twilioWs, params, deps) {
  return new LiveBridge(twilioWs, params, deps).start();
}

module.exports = {
  runLiveBridge,
  LiveBridge,
  buildLiveInstructions,
  buildSessionStart,
  admitReservation,
  DELEGATION_REPLY,
  PROD_DELEGATION_REPLY,
  TRIAL_LIMITS,
  TOOLS_LIMITS,
  PRODUCTION_LIVE_LIMITS,
  SPOKEN_DYNAMICS_ADDENDUM,
  BRIDGE_HOLD_MS,
  pickHoldingReply,
  BRAIN_ASK_CAP,
  BRAIN_REPLY_MAX_CHARS,
  capReply,
  estimateTokens,
  BRAIN_REPLY_MAX_TOKENS,
  OPENAI_LIVE_URL,
  INSTRUCTIONS_MAX_CHARS,
  PER_CALL_RESERVE_USD,
  callCostUsd,
  mulawToLinear,
  linearToMulaw,
  OUTBOUND_GAIN_LUTS,
  OUTBOUND_TARGET_RMS,
  OUTBOUND_LIMITER_CEILING,
};
