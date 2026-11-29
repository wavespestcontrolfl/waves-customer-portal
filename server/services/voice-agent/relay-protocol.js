/**
 * ConversationRelay wire protocol — single source of truth.
 *
 * Twilio's <Connect><ConversationRelay> handles STT + TTS on Twilio's side and
 * speaks to our WebSocket in JSON frames. This module isolates EVERY assumption
 * about that frame shape so the rest of the lane (conversation loop, server)
 * never hand-rolls the wire format. If a live call reveals the deployed
 * ConversationRelay version uses different field names, this is the ONLY file
 * to touch.
 *
 * ⚠️ FIRST-LIVE-CALL VERIFICATION (Phase 0 exit gate): confirm the inbound
 * `prompt` text field and the outbound `text`/`end` frames against the actual
 * ConversationRelay version on the account. Twilio docs across versions have
 * used both `voicePrompt` and `payload.text` for inbound text; parsePrompt()
 * below tolerates both. Outbound uses the documented `{type:'text', token,
 * last}` token-streaming shape.
 *
 * Inbound (Twilio → us):
 *   { type: 'setup',     callSid, sessionId, from, to, ...customParameters }
 *   { type: 'prompt',    voicePrompt: '<caller speech>', lang, last }
 *   { type: 'interrupt', utteranceUntilInterrupt, durationUntilInterruptMs }
 *   { type: 'dtmf',      digit }
 *   { type: 'error',     description }
 *   + the notifications the `events` attribute adds (speaker-events /
 *     tokens-played). Twilio documents the attribute, not the payload, so
 *     classifyRelayEvent() below reads them tolerantly and reports the shape
 *     (key names only) for the first sandbox call to pin.
 *
 * Outbound (us → Twilio):
 *   { type: 'text', token: '<to speak>', last: <bool> }
 *   { type: 'end',  handoffData: '<json string>' }
 */

const RELAY_WS_PATH = '/ws/voice-agent';

// call_log.source for calls the sandbox route answers (the dead GA# number the
// audio runner and manual test calls dial). Every reader that lists or syncs
// calls filters on it — a sandbox call must never reach the Communications
// inbox or the calls tab as a customer call.
const VOICE_RELAY_SANDBOX_SOURCE = 'voice_relay_sandbox';
// call_log.source for calls to the staff-only "Waves Tech" voice line
// (GATE_TECH_VOICE_LINE, routes/twilio-voice-webhook.js POST /tech-voice): a
// technician calling from their own cell. Like a sandbox call it is never a
// customer call — no inbox thread, no lead, no KPI, no missed-call bell.
const TECH_VOICE_SOURCE = 'tech_voice';
const INTERNAL_CALL_SOURCES = Object.freeze([VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE]);
function isInternalCallSource(source) {
  return INTERNAL_CALL_SOURCES.includes(String(source || ''));
}

// call_outcome values that are TERMINAL for a relay call: the session's
// close-time reconcile (relay-conversation end()) never overwrites them with
// 'ai_handled', whichever of Twilio's action callback and the socket close
// lands last. 'voicemail' = the production failover recorded a message;
// 'relay_failed' = a sandbox session failed (no voicemail on the sandbox).
const RELAY_FAILED_OUTCOME = 'relay_failed';
// 'ai_transferred' (PR 2A): the transfer tool stamped the handoff; a socket
// close must not rewrite it as ai_handled (the transcript still lands
// through end()'s salvage leg).
const RELAY_TERMINAL_OUTCOMES = Object.freeze(['voicemail', RELAY_FAILED_OUTCOME, 'ai_transferred']);

/**
 * Is the ConversationRelay WebSocket server enabled? Single source of truth for
 * the `VOICE_RELAY_ENABLED` flag — read by both `relay-server` (whether to
 * attach the ws endpoint) and the live `/voice` webhook (whether a configured
 * wss:// agent endpoint is actually reachable, so it never strands a call on a
 * relay that isn't listening).
 */
function isRelayEnabled() {
  return String(process.env.VOICE_RELAY_ENABLED || '').toLowerCase() === 'true';
}

/** Mask a phone number for logs — keep only the last 4 digits (PII hygiene). */
function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***${digits.slice(-4)}` : '***';
}

/**
 * ⭐ THE URL CARRIES A PER-CALL TOKEN, NEVER THE SECRET ITSELF.
 *
 * The upgrade used to be authorized by the raw `VOICE_RELAY_WS_SECRET` in a
 * `key` query param. That secret is REUSABLE and it is the ONE credential the
 * endpoint has, so everything that leaks a URL leaks the endpoint: Twilio logs
 * request URLs, and anyone holding it could open unlimited synthetic sessions,
 * spend Anthropic tokens and write leads into the database — with no call
 * involved at all.
 *
 * A token fixes that only if the URL stops carrying the minting key, which is
 * the whole point of the change: what leaks from a URL is what is IN the URL.
 * So the secret stays server-side (Railway env, and the Twilio Function env
 * that renders the sandbox TwiML) and the URL carries only
 *
 *     v1.<expiry-epoch-seconds>.<nonce>.<HMAC-SHA256(secret, "v1.<callSid>.<expiry>.<nonce>")>
 *
 * which is useless twice over: it is bound to ONE CallSid, and it dies minutes
 * after the call it was minted for. A captured URL buys an attacker a session
 * on a call that has already ended — which the one-time claim in relay-server
 * refuses anyway.
 *
 * ⭐ THE NONCE IS WHAT MAKES EVERY MINT UNIQUE. Without it the token was a pure
 * function of (CallSid, expiry-second): two renders for the SAME call inside
 * one second — a <Connect action> retry after a dropped socket is exactly that —
 * minted byte-identical tokens, and the first upgrade had already burned the
 * string, so the legitimate retry was refused at the door. Sixteen random hex
 * chars make each render its own one-time credential; the burn stays exact.
 */
const CALL_TOKEN_VERSION = 'v1';
// How long a minted token stays valid. The relay socket opens seconds after the
// TwiML renders; five minutes is slack for a slow answer, not a window.
const CALL_TOKEN_TTL_MS = 5 * 60 * 1000;
// The audience a GPT-Live trial token is signed for (/ws/voice-live/). The MAC
// covers it, so a live token never verifies at /ws/voice-agent (no audience)
// and a relay token never verifies at /ws/voice-live/. A payload with an
// audience cannot equal one without: its last field is never a 16-hex nonce.
const LIVE_TOKEN_AUDIENCE = 'voice-live';
// Separate audience for production GPT-Live calls so a sandbox practice token
// can never open a production session (and vice versa).
const LIVE_PROD_TOKEN_AUDIENCE = 'voice-live-prod';
// Production <Connect action> callback for GPT-Live Media Streams (fail-open
// to voicemail on stream/bridge failure, or execute office transfer on handoff).
const LIVE_COMPLETE_ACTION = '/api/webhooks/twilio/live-complete';
// The GPT-Live trial's Media Streams path. Twilio forbids a query string on a
// <Stream> url, so the CallSid and the token ride as path segments.
const LIVE_WS_PREFIX = '/ws/voice-live/';

// The public host a WebSocket URL names: the configured domain, else the
// request's own Host (port dropped).
function publicWsHost(hostHeader) {
  return process.env.SERVER_DOMAIN
    || process.env.RAILWAY_PUBLIC_DOMAIN
    || String(hostHeader || '').replace(/:\d+$/, '')
    || 'portal.wavespestcontrol.com';
}

// The exact <Stream> url the cell route renders, and the URL Twilio signs on
// the WebSocket handshake (X-Twilio-Signature), so both sides build it here.
function liveStreamUrl(host, callSid, token) {
  return `wss://${host}${LIVE_WS_PREFIX}${encodeURIComponent(callSid)}/${token}`;
}

function callTokenMac(callSid, expSec, nonce, secret, audience = '') {
  const payload = `${CALL_TOKEN_VERSION}.${String(callSid)}.${expSec}.${nonce}`;
  return require('crypto')
    .createHmac('sha256', String(secret))
    .update(audience ? `${payload}.${audience}` : payload)
    .digest('hex')
    .slice(0, 32); // 128 bits — plenty against forgery, short enough for a URL
}

/**
 * Mint the per-call upgrade token. Returns '' when no secret is configured, so
 * a misconfigured deploy renders a URL the server will REFUSE rather than one
 * it will silently accept.
 */
function mintCallToken(callSid, { secret = process.env.VOICE_RELAY_WS_SECRET, now = Date.now(), ttlMs = CALL_TOKEN_TTL_MS, audience = '' } = {}) {
  const sid = String(callSid || '').trim();
  if (!secret || !sid) return '';
  const expSec = Math.floor((now + ttlMs) / 1000);
  // The nonce carries its own MINT ORDER: a 12-hex millisecond prefix plus
  // 4 random hex. The session-claim takeover needs a durable total ordering
  // of mints (the expiry's one-second resolution ties on same-second
  // retries), and an opaque random nonce cannot say which token is newer —
  // this one can, at millisecond resolution, with the random suffix as a
  // deterministic lexicographic tie-break. Still 16 hex, still MAC-covered,
  // still burn-table-compatible; sandbox-minted pure-random nonces order
  // arbitrarily but the sandbox path never claims a call_log row at all.
  // `now` (the injectable mint clock), never a second Date.now() — the exp
  // and the generation must agree on when this token was minted.
  //
  // KNOWN TRADE, deliberately accepted: this is wall-clock ordering with a
  // random lexicographic tie-break, not a cross-pod monotonic sequence (that
  // would need a DB-assigned generation and an async mint on the live /voice
  // path). Pod clock skew or an unlucky same-millisecond tie can order a
  // legitimate reconnect BELOW the stale claim — the cost is bounded and
  // non-fatal BY CONSTRUCTION: a refused claim leaves the session UNVERIFIED,
  // and unverified sessions are exempt from every supersession fence
  // (relay-conversation _sessionSuperseded and the write-fence key are both
  // verified-only), so the mis-ordered reconnect keeps capture-only service
  // instead of being terminated. A delayed old socket that HELD the claim is
  // verified and stays strictly fenced.
  const nonce = now.toString(16).padStart(12, '0')
    + require('crypto').randomBytes(2).toString('hex');
  return `${CALL_TOKEN_VERSION}.${expSec}.${nonce}.${callTokenMac(sid, expSec, nonce, secret, audience)}`;
}

/**
 * Verify a per-call token against the CallSid it must be bound to. Constant-time
 * MAC compare; fails closed on every malformed shape.
 *
 * The expiry is checked in BOTH directions. A far-future `exp` is as much a red
 * flag as a stale one — it would be a token minted to live forever — so anything
 * beyond the TTL the minter is allowed to grant is refused, which keeps the
 * lifetime a property of this code rather than of whoever rendered the URL.
 */
function verifyCallToken(token, callSid, { secret = process.env.VOICE_RELAY_WS_SECRET, now = Date.now(), maxTtlMs = CALL_TOKEN_TTL_MS, audience = '' } = {}) {
  const sid = String(callSid || '').trim();
  if (!secret || !sid) return false;
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== CALL_TOKEN_VERSION) return false;
  const expSec = Number(parts[1]);
  if (!Number.isSafeInteger(expSec)) return false;
  // The nonce is opaque but bounded: it feeds the MAC input and a burn-table
  // hash, so an attacker must not get to choose an arbitrarily long string.
  const nonce = String(parts[2]);
  if (!/^[0-9a-f]{16}$/.test(nonce)) return false;
  const expMs = expSec * 1000;
  if (expMs <= now) return false; // expired
  // Allow a minute of clock skew between the renderer and this process on top
  // of the grant the minter is permitted.
  if (expMs > now + maxTtlMs + 60 * 1000) return false;
  const expected = callTokenMac(sid, expSec, nonce, secret, audience);
  const crypto = require('crypto');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(parts[3]));
  if (a.length !== b.length) return false; // timingSafeEqual throws on length mismatch
  return crypto.timingSafeEqual(a, b);
}

/**
 * Put the per-call credentials on the WebSocket URL: the CallSid the session
 * claims to be, and the token that proves the URL was minted by something
 * holding the secret for THAT CallSid. Any pre-existing `key`/`callSid`/`t`
 * params are dropped — a stale raw secret must never survive into a rendered
 * URL. Returns the URL unchanged when there is nothing to mint with, so the
 * server's refusal (not a silent downgrade) is what surfaces the misconfig.
 */
function appendCallAuth(wsUrl, { callSid, secret = process.env.VOICE_RELAY_WS_SECRET, now = Date.now() } = {}) {
  // ⭐ SANITIZE FIRST, MINT SECOND. The operator-supplied endpoint URL can still
  // carry the RETIRED `?key=<secret>` from before the per-call token — and the
  // old early return handed it back verbatim whenever there was nothing to mint
  // with (no CallSid, no secret), re-emitting the one credential this design
  // exists to keep out of URLs. The owned params are stripped unconditionally;
  // a mint failure then renders a URL with NO credentials, which the server
  // refuses — a visible misconfig, never a leaked secret.
  const stripOwned = (url) => {
    try {
      const u = new URL(url);
      u.searchParams.delete('key');
      u.searchParams.delete('callSid');
      u.searchParams.delete('t');
      return u.toString();
    } catch {
      return String(url || '').replace(/([?&])(key|callSid|t)=[^&]*/g, '$1').replace(/[?&]+$/, '');
    }
  };
  const clean = stripOwned(wsUrl);
  const token = mintCallToken(callSid, { secret, now });
  if (!token) return clean;
  const sid = String(callSid).trim();
  try {
    const u = new URL(clean);
    u.searchParams.set('callSid', sid);
    u.searchParams.set('t', token);
    return u.toString();
  } catch {
    return `${clean}${clean.includes('?') ? '&' : '?'}callSid=${encodeURIComponent(sid)}&t=${encodeURIComponent(token)}`;
  }
}

// The agent's spoken name (persona parity with the relay system prompt —
// relay-conversation reads the same env). Read at call time, not module load.
// Owner 2026-10-31: the agent is Jennifer (replaces Sandy). This is the ONE
// place the default name lives; every caller- and staff-facing string reads
// agentName().
const DEFAULT_AGENT_NAME = 'Jennifer';
function agentName() {
  return String(process.env.VOICE_AGENT_NAME || '').trim() || DEFAULT_AGENT_NAME;
}

// The relay greeting is the agent's OPENER, not a legal notice (owner ruling
// 2026-08-28): the recorded-line disclosure is carried by the greeting MP3
// that plays BEFORE the relay on every production path (/voice staff-ring,
// AI-answers-first — which now plays the MP3 too — and inside the language
// vestibule). Nothing here mentions recording or AI. The identity rule stands
// in the prompt instead: she never claims to be human, and answers honestly
// when asked. VOICE_RELAY_GREETING overrides the line verbatim; the ONE guard
// left is that an override may not CLAIM to be human — an identity lie is
// discarded wholesale (refusing would strand live calls on a bad env value).
// Owner 2026-11-28: full brand name ("Waves Pest Control"), punchy opener, and
// no time-of-day phrase that sounds awkward past midnight.
const DEFAULT_WELCOME_GREETING = 'Waves Pest Control, this is {name}. How can I help?';

// ET day-part helper (kept for callers/overrides using a time-of-day phrase):
// midnight through 4:59 AM ET returns 'today' instead of 'this morning';
// morning 5 AM–11:59 AM, afternoon noon–4:59 PM, evening 5 PM–11:59 PM.
function greetingDayPart(now = new Date()) {
  const { etParts } = require('../../utils/datetime-et');
  const hour = Number(etParts(now).hour);
  if (!Number.isFinite(hour)) return 'today';
  if (hour < 5) return 'today';
  if (hour < 12) return 'this morning';
  if (hour < 17) return 'this afternoon';
  return 'this evening';
}

// A positive claim to BE human is the identity lie — stated with or without a
// denial word — and gets the canonical greeting instead.
const HUMAN_CLAIM_RE = /\b(?:speaking (?:with|to)|talking (?:with|to)|this is|i'?m|i am)\b[^.!?]{0,25}\b(?:a )?(?:real )?(?:human|person|live agent|live person)\b/i;
const HUMAN_CLAIM_ES_RE = /\b(?:habla|hablando|est[áa]\s+hablando|soy)\b[^.!?]{0,25}\b(?:humano|humana|persona\s+real|una\s+persona)\b/i;

// ── Spanish session (GATE_VOICE_SPANISH_MENU) ──────────────────────────────
// A press-2 caller may have cut the English greeting MP3 short, so the
// Spanish opener keeps a one-clause recorded-line notice; no AI mention.
const SPANISH_LANGUAGE = 'es-US';
const DEFAULT_WELCOME_GREETING_ES = 'Waves, habla {name}. Esta llamada puede ser grabada. ¿En qué puedo ayudarle hoy?';
const RECORDING_DISCLOSURE_ES_RE = /\b(?:puede|podr[ií]a|va a|ser[áa]|est[áa] siendo|es|est[áa])\s+(?:ser\s+)?grabad[ao]s?\b/i;
const RECORDING_NEGATION_ES_RE = /\b(?:no|nunca|jam[áa]s|nada|ning[uú]n[ao]?)\b[^.!?]{0,40}\b(?:grabad[ao]s?|grabando|graba)\b/i;
const RECORDING_SUFFIX_ES = 'Esta llamada puede ser grabada.';

function spanishWelcomeGreeting() {
  const canonical = DEFAULT_WELCOME_GREETING_ES.replace('{name}', agentName());
  const override = String(process.env.VOICE_RELAY_GREETING_ES || '').trim();
  if (!override) return canonical;
  if (HUMAN_CLAIM_ES_RE.test(override) || RECORDING_NEGATION_ES_RE.test(override)) return canonical;
  if (RECORDING_DISCLOSURE_ES_RE.test(override)) return override;
  return `${override.replace(/\s*$/, '')} ${RECORDING_SUFFIX_ES}`;
}

function defaultWelcomeGreeting(now = new Date()) {
  const canonical = DEFAULT_WELCOME_GREETING.replace('{name}', agentName()).replace('{dayPart}', greetingDayPart(now));
  const override = String(process.env.VOICE_RELAY_GREETING || '').trim();
  if (!override) return canonical;
  if (HUMAN_CLAIM_RE.test(override)) return canonical;
  return override;
}

const DEFAULT_TTS_PROVIDER = 'ElevenLabs'; // matches the existing Waves voice-agent stack
const DEFAULT_LANGUAGE = 'en-US';

// Provider-specific voice id for the agent's TTS, overridable via
// VOICE_RELAY_TTS_VOICE. Owner 2026-10-31: "implement the newest elevenlabs
// model, and find a new voice to replace sandy, we'll call her jennifer".
// Voice g7LVvkPWALzPxOQbF6OE is ElevenLabs "Jade - Upbeat and Natural", the
// replacement ElevenLabs names for Jessica (cgSgspJ2msm6clMCkdW9), a Default
// voice that ElevenLabs retires 2026-12-31. The model is Eleven v4 Turbo
// (Twilio ConversationRelay suffix `-v4_turbo`). v3/v4 take no SSML and no
// speed (Twilio rejects a speed other than 1.0), so the string uses the
// STABILITY_SIMILARITY form `<voice>-<model>-<stability>_<similarity>`.
// Read at call time (not module load) so an env change takes effect on
// restart even if this module was required before the var existed.
const DEFAULT_TTS_VOICE_ID = 'g7LVvkPWALzPxOQbF6OE-v4_turbo-0.5_0.8';
function defaultTtsVoice() {
  return String(process.env.VOICE_RELAY_TTS_VOICE || '').trim() || DEFAULT_TTS_VOICE_ID;
}

/** Pull the caller's transcribed text out of an inbound `prompt` frame, tolerant of field-name drift. */
function parsePrompt(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const text =
    msg.voicePrompt != null ? msg.voicePrompt
    : msg.payload && msg.payload.text != null ? msg.payload.text
    : msg.text != null ? msg.text
    : '';
  return String(text || '').trim();
}

/** Build an outbound `text` frame (a chunk of speech for Twilio to synthesize). */
function textFrame(token, last = true) {
  return JSON.stringify({ type: 'text', token: String(token == null ? '' : token), last: !!last });
}

/** Build an outbound `end` frame, terminating the session with optional structured handoff data. */
function endFrame(handoffData) {
  return JSON.stringify({
    type: 'end',
    handoffData: JSON.stringify(handoffData && typeof handoffData === 'object' ? handoffData : {}),
  });
}

// Speaker-event vocabulary. Matched against key names and string values one
// level deep; direction words decide start vs end. A bare speaker mention
// with no direction reads as a start (the conservative side for latency: it
// can only make first-audio look EARLIER, never invent a late one).
const AGENT_SPEAKER_RE = /agent[\s_-]?speak/i;
const CALLER_SPEAKER_RE = /(?:client|caller|user)[\s_-]?speak/i;
// `on` / `off`: the live payload is `{ type: 'info', name: 'clientSpeaking',
// value: 'on' | 'off' }` (sandbox call 2026-09-30: 18 caller "starts", 0
// ends — every `off` read as a start, so stop_to_first_audio never had a
// caller-stop instant and agent start/end paired across turns).
const START_RE = /\b(?:start|started|starting|begin|began|speaking|true|on)\b/i;
const END_RE = /\b(?:stop|stopped|end|ended|finish|finished|silent|silence|false|off)\b/i;
const PLAYED_KEY_RE = /^(?:[a-z]+\.)?(?:token|tokens|text|value|played|playedText|tokensPlayed|playedTokens)$/i;
// Keys whose VALUE labels the event (Twilio's documented tokensPlayed
// envelope is `{ type: 'info', name: 'tokensPlayed', value: '…' }` — the
// label rides `name`, not a key, so the key-only shape never sees it).
const LABEL_KEY_RE = /^(?:[a-z]+\.)?(?:name|event|kind)$/i;

/**
 * Classify a frame produced by the `events` attribute. Returns
 * `{ kind, shape, text }` where kind ∈ agent_speaking_start |
 * agent_speaking_end | caller_speaking_start | caller_speaking_end |
 * tokens_played | unknown, `shape` is `type:sortedKeys` (names only — safe to
 * log), and `text` is the played text for tokens_played (our own agent
 * speech, never caller-authored). Never throws, never inspects deeper than
 * one nested object.
 *
 * ⭐ THE LABEL DECIDES THE KIND. Only the frame's label fields vote — its
 * `type` and key names (the shape) plus `name` / `event` / `kind` values —
 * never an arbitrary value: a tokens-played VALUE is our own spoken sentence
 * and may well say "the agent speaking".
 */
function classifyRelayEvent(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return { kind: 'unknown', shape: '', text: null };
  const shape = `${typeof frame.type === 'string' ? frame.type : '?'}:${Object.keys(frame).sort().join(',')}`;
  // Scalar values, one level deep, as [key, value] pairs.
  const fields = [];
  for (const [k, v] of Object.entries(frame)) {
    const nested = v && typeof v === 'object' ? Object.entries(v).map(([k2, v2]) => [`${k}.${k2}`, v2]) : [[k, v]];
    for (const [key, val] of nested) {
      if (typeof val === 'string' || typeof val === 'boolean') fields.push([key, String(val)]);
    }
  }
  const label = [shape, ...fields.filter(([k]) => LABEL_KEY_RE.test(k)).map(([, v]) => v)].join(' ');
  if (/token|played/i.test(label)) {
    const played = fields.filter(([k]) => PLAYED_KEY_RE.test(k)).map(([, v]) => v).filter((v) => v.trim());
    return played.length
      ? { kind: 'tokens_played', shape, text: played.sort((a, b) => b.length - a.length)[0] }
      : { kind: 'unknown', shape, text: null };
  }
  const agent = AGENT_SPEAKER_RE.test(label);
  const caller = !agent && CALLER_SPEAKER_RE.test(label);
  if (!agent && !caller) return { kind: 'unknown', shape, text: null };
  // Direction is decided on VALUES only (a key like `speaking: false` must
  // not vote "start"), camelCase split, with the speaker label itself
  // removed so "agentSpeakingStopped" reads as "stopped" and a bare
  // "agentSpeaking" reads as nothing.
  const directional = fields
    .map(([, v]) => v.replace(/([a-z])([A-Z])/g, '$1 $2').replace(AGENT_SPEAKER_RE, ' ').replace(CALLER_SPEAKER_RE, ' '))
    .join(' ');
  const ended = END_RE.test(directional) && !START_RE.test(directional);
  return { kind: `${agent ? 'agent' : 'caller'}_speaking_${ended ? 'end' : 'start'}`, shape, text: null };
}

/**
 * Knex modifier: drop internal calls from a call_log query — voice-agent
 * sandbox calls (the dead GA# test number) and calls to the staff-only tech
 * voice line. Every call metric and inbox that counts inbound calls applies
 * it — a profile bake-off persists each test as an ordinary inbound row, a
 * technician's call to the tech line is an inbound row too, and neither may
 * ever reach a KPI. One clause per source, so the sandbox clause readers pin
 * stays as it was.
 */
function whereNotSandboxCall(qb, column = 'source') {
  return qb.whereRaw("COALESCE(??, '') <> ?", [column, VOICE_RELAY_SANDBOX_SOURCE])
    .whereRaw("COALESCE(??, '') <> ?", [column, TECH_VOICE_SOURCE]);
}

// A relay profile may tune the relay, never re-point or re-voice it.
const RESERVED_RELAY_ATTRS = new Set(['url', 'welcomeGreeting', 'welcomeGreetingInterruptible', 'ttsProvider', 'language', 'voice']);

function escapeXmlAttr(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Render the <Connect><ConversationRelay> TwiML that points a Twilio number at
 * our WebSocket. Hand-built XML (no SDK noun helper) so it works regardless of
 * the installed twilio library version. For Phase 0 the owner pastes this into
 * a Twilio TwiML Bin wired ONLY to the dead GA# sandbox number.
 */
function buildRelayTwiML({
  wsUrl,
  callSid, // the call this TwiML is answering — binds the upgrade token to it
  welcomeGreeting = defaultWelcomeGreeting(),
  ttsProvider = DEFAULT_TTS_PROVIDER,
  language = DEFAULT_LANGUAGE,
  voice = defaultTtsVoice(), // provider-specific voice id (env VOICE_RELAY_TTS_VOICE)
  action, // optional <Connect action> URL — Twilio POSTs here when the session ends/fails
  wsSecret = process.env.VOICE_RELAY_WS_SECRET,
  tokenNow, // reconnect tokens use the same generation as their action URL
  // Optional { name: value } map rendered as <Parameter> children — Twilio
  // echoes them back verbatim in the setup frame's customParameters, which is
  // how a purpose-built leg (the collections outbound relay) labels its
  // session mode. ABSENT (every existing caller) renders the exact
  // self-closing element as before — byte-identical, pinned by tests. The
  // values are hints only: relay-server treats every setup-frame field as
  // unverified input, so the session mode is re-proven server-side against
  // the call_log row for the AUTHENTICATED CallSid before anything acts on it.
  parameters,
  // Tuning attributes from a relay profile (relay-profiles.js is the only
  // chooser and has already validated them). ABSENT ⇒ byte-identical TwiML.
  // The profile id rides a <Parameter> so the session can stamp it into the
  // call's version record; the rendered voice rides alongside for the same
  // reason (the Spanish leg's voice differs from the env default).
  relayAttrs,
  relayProfileId,
} = {}) {
  if (!wsUrl) throw new Error('buildRelayTwiML: wsUrl is required');
  // Authenticate the upgrade with a token minted for THIS CallSid — validated
  // in relay-server before handleUpgrade (the ws endpoint is otherwise public).
  // A render without a CallSid produces a URL with no credentials, which the
  // server refuses: a live call must never be handed a session it did not earn,
  // and refusing at the door is what makes the missing SID visible.
  const authedUrl = appendCallAuth(wsUrl, { callSid, secret: wsSecret, now: tokenNow });
  const attrs = [
    `url="${escapeXmlAttr(authedUrl)}"`,
    `welcomeGreeting="${escapeXmlAttr(welcomeGreeting)}"`,
    // The opener plays in full (ConversationRelay defaults to interruptible);
    // it is one short sentence, and a Spanish opener carries the recorded-line
    // clause. Agent turns stay interruptible (governed separately; not set here).
    'welcomeGreetingInterruptible="none"',
    `ttsProvider="${escapeXmlAttr(ttsProvider)}"`,
    `language="${escapeXmlAttr(language)}"`,
  ];
  const voiceAttr = voice || '';
  if (voiceAttr) attrs.push(`voice="${escapeXmlAttr(voiceAttr)}"`);
  // Defense in depth on the tuning attrs: only attribute-shaped names, never
  // one of the fixed attributes above (an array or a string has index keys,
  // which the name pattern already rejects).
  const tuning = Object.entries(relayAttrs || {})
    .filter(([k, v]) => /^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(k) && !RESERVED_RELAY_ATTRS.has(k) && v != null && String(v) !== '');
  for (const [k, v] of tuning) attrs.push(`${k}="${escapeXmlAttr(v)}"`);
  // <Connect action> lets Twilio hit a fallback URL when the relay session ends
  // or fails (e.g. a rejected upgrade or transient WS error) instead of
  // stranding the call — the live backstop points it at /relay-complete.
  const connectAttrs = action ? ` action="${escapeXmlAttr(action)}" method="POST"` : '';
  // The stamps assume the env default voice when no parameter arrives, so
  // the parameter is emitted whenever that assumption would be WRONG (a
  // Spanish leg's configured voice, or none at all = Twilio's default) and
  // whenever a profile is active. An untuned English leg on the default
  // voice therefore stays the exact self-closing element it always was.
  const telemetryParams = {};
  if (relayProfileId) telemetryParams.relay_profile = String(relayProfileId);
  if (relayProfileId || voiceAttr !== defaultTtsVoice()) telemetryParams.tts_voice = voiceAttr;
  // Parameter names must be name-shaped (a spread string or array would
  // contribute index keys).
  const paramEntries = Object.entries({ ...telemetryParams, ...(parameters || {}) })
    .filter(([k, v]) => /^[a-zA-Z_]/.test(k) && v != null);
  const relayElement = paramEntries.length
    ? `<ConversationRelay ${attrs.join(' ')}>`
      + paramEntries
        .map(([k, v]) => `<Parameter name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(v)}" />`)
        .join('')
      + '</ConversationRelay>'
    : `<ConversationRelay ${attrs.join(' ')} />`;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<Response><Connect${connectAttrs}>` +
    relayElement +
    '</Connect></Response>'
  );
}

// SHA-256 hex of a minted call token. The GPT-Live trial stores it on the
// call's stamp so only the ONE token its cell route issued can open the paid
// bridge; any other valid token for the same CallSid (the greeting's relay
// token) is refused.
function parseCallTokenMeta(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== CALL_TOKEN_VERSION) return null;
  const expSec = Number(parts[1]);
  const nonce = String(parts[2]);
  if (!Number.isSafeInteger(expSec) || !/^[0-9a-f]{16}$/.test(nonce)) return null;
  return { expSec, expMs: expSec * 1000, nonce };
}

function callTokenDigest(token) {
  return require('crypto').createHash('sha256').update(String(token || '')).digest('hex');
}

module.exports = {
  RELAY_WS_PATH,
  VOICE_RELAY_SANDBOX_SOURCE,
  TECH_VOICE_SOURCE,
  INTERNAL_CALL_SOURCES,
  isInternalCallSource,
  whereNotSandboxCall,
  RELAY_FAILED_OUTCOME,
  RELAY_TERMINAL_OUTCOMES,
  classifyRelayEvent,
  DEFAULT_WELCOME_GREETING,
  defaultWelcomeGreeting,
  greetingDayPart,
  SPANISH_LANGUAGE,
  DEFAULT_WELCOME_GREETING_ES,
  spanishWelcomeGreeting,
  agentName,
  DEFAULT_AGENT_NAME,
  DEFAULT_TTS_PROVIDER,
  DEFAULT_LANGUAGE,
  DEFAULT_TTS_VOICE_ID,
  defaultTtsVoice,
  isRelayEnabled,
  maskPhone,
  appendCallAuth,
  mintCallToken,
  verifyCallToken,
  parseCallTokenMeta,
  LIVE_TOKEN_AUDIENCE,
  LIVE_PROD_TOKEN_AUDIENCE,
  LIVE_COMPLETE_ACTION,
  LIVE_WS_PREFIX,
  publicWsHost,
  liveStreamUrl,
  callTokenDigest,
  CALL_TOKEN_TTL_MS,
  parsePrompt,
  textFrame,
  endFrame,
  buildRelayTwiML,
  escapeXmlAttr,
};
