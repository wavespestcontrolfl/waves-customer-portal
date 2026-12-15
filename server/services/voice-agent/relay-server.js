/**
 * Voice-relay WebSocket server — attaches a raw `ws` endpoint for Twilio
 * ConversationRelay alongside the existing Socket.io dispatch server.
 *
 * ── COEXISTENCE WITH SOCKET.IO (the one live-path-sensitive bit) ──────────
 * Socket.io (attachSockets, server/sockets/index.js) registers its own
 * 'upgrade' handler on the same httpServer and only acts on its own path
 * (/socket.io/...). We register a SECOND 'upgrade' listener that handles ONLY
 * `/ws/voice-agent` and returns silently for every other path, leaving those
 * upgrades for Socket.io exactly as before. Node fires all 'upgrade' listeners,
 * so the two coexist without either touching the other's sockets.
 *
 * ── FAIL-CLOSED ──────────────────────────────────────────────────────────
 * No-op unless VOICE_RELAY_ENABLED=true (independent of the existing
 * GATE_VOICE_AI_AGENT, so Phase 0 can be tested without disturbing the
 * ElevenLabs capture path) AND ANTHROPIC_API_KEY is present. With the flag off
 * — the default everywhere — NOTHING is attached: no ws server, no upgrade
 * listener, and the dispatch sockets are byte-for-byte unaffected.
 *
 * Phase 0 wiring: the owner points the dead GA# sandbox number at a Twilio
 * TwiML Bin whose <Connect><ConversationRelay url="wss://<host>/ws/voice-agent">
 * targets this endpoint. See docs/conversationrelay-booking-plan.md.
 */

const logger = require('../logger');
const {
  RELAY_WS_PATH, parsePrompt, isRelayEnabled, maskPhone, verifyCallToken, CALL_TOKEN_TTL_MS,
  VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE, isInternalCallSource,
  LIVE_TOKEN_AUDIENCE, LIVE_PROD_TOKEN_AUDIENCE, parseCallTokenMeta,
} = require('./relay-protocol');

// VOICE_RELAY_ENABLED check lives in relay-protocol (single source of truth,
// shared with the /voice webhook). Re-exported here under the name index.js uses.
const isEnabled = isRelayEnabled;

// True only after attachVoiceRelay has fully wired the ws endpoint (every
// prerequisite met). The /voice webhook consults THIS — not the raw env flag —
// so it never hands a live call to a relay that did not actually attach.
let attached = false;
function isRelayAttached() {
  return attached;
}

// DoS backstops for the authenticated ws (defense-in-depth should the shared
// key ever leak): cap inbound frame size, drop a session that has gone fully
// silent too long, and hard-cap a single call's duration. ConversationRelay
// frames are tiny JSON, so these never bite a real call.
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_IDLE_MS = 2 * 60 * 1000;        // no inbound frame for 2 min → drop
const WS_MAX_SESSION_MS = 15 * 60 * 1000; // hard cap on a single call
// The least a RESUMED socket gets of the call's remaining budget — enough for
// the resumed greeting and one exchange, never a zero timer.
const WS_RESUMED_MIN_SESSION_MS = 30 * 1000;
// A call to the staff-only tech voice line ends 150 seconds after its
// admission (the call_log row's created_at, written in the admission
// transaction): its 3 reserved minutes (services/tech-voice-usage.js) less a
// 30-second margin for the teardown, /tech-voice-complete and the hangup. So
// even when the TimeLimit /tech-voice sets on the call did not take, the call
// never bills a fourth minute.
const TECH_VOICE_SESSION_MS = 150 * 1000;
function techVoiceSessionBudgetMs(row, now = Date.now()) {
  const admittedAt = row && row.created_at ? new Date(row.created_at).getTime() : NaN;
  const elapsed = Number.isFinite(admittedAt) ? Math.max(0, now - admittedAt) : 0;
  return Math.max(1000, TECH_VOICE_SESSION_MS - elapsed);
}

/**
 * A reconnected call's socket budget: the hard cap minus what the call has
 * already used (from its call_log created_at), floored; a call that never
 * reconnected, or a row without a start, keeps the full cap.
 */
function resumedSessionBudgetMs(row, { now = Date.now() } = {}) {
  if (!row) return WS_MAX_SESSION_MS;
  let meta = row.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  if (!(Number(meta && meta.relay_reconnects) > 0)) return WS_MAX_SESSION_MS;
  const startedAt = row.created_at ? new Date(row.created_at).getTime() : NaN;
  if (!Number.isFinite(startedAt)) return WS_MAX_SESSION_MS;
  return Math.max(WS_RESUMED_MIN_SESSION_MS, Math.min(WS_MAX_SESSION_MS, WS_MAX_SESSION_MS - (now - startedAt)));
}

// ⭐ ONE SESSION PER MINTED TOKEN — AND THE CLAIM LIVES IN SHARED STORAGE.
//
// The token proves the URL was minted for a specific CallSid by something
// holding the secret; this burn is what stops the SAME url being replayed for
// its few remaining minutes of life. It was a per-process Map first, which is
// not a claim at all in the shape this deploys: a second Railway instance, or
// the same one after a restart, has an empty Map and would happily accept the
// replay — and a replayed socket spends Anthropic tokens and writes leads. The
// shared CallSid claim in relay-context does NOT cover this: it only decides
// whether the session gets account context, so a replay it refuses still
// reaches capture_lead.
//
// So the burn is a single INSERT … ON CONFLICT DO NOTHING against
// voice_relay_token_burns — one statement, so the "is it burned" test and the
// write cannot be interleaved by a racing socket. Exactly one racer gets a row
// back; every replay gets none. The token is HASHED at rest: it is short-lived,
// but it is still a credential and this table is durable.
//
// Fails CLOSED: any error means the claim is unproven, which is treated as
// already-burned. A DB outage therefore drops relay calls to the <Connect
// action> voicemail fallback — the same place a relay outage sends them.
// The burn's own deadline. A stalled pool otherwise leaves the upgrade PENDING
// until Knex's own timeout — the caller stuck in silence, neither accepted nor
// rejected, and the <Connect action> voicemail fallback unable to fire. Short
// and fail-closed: past the deadline the socket is destroyed, Twilio takes the
// call to the fallback, and nobody waits on a database that is not answering.
const TOKEN_BURN_DEADLINE_MS = 2500;
// The live upgrade's whole database budget (stamp read + burn): under
// Engine.IO's 1000 ms destroyUpgradeTimeout (sockets/index.js keeps the default).
const LIVE_UPGRADE_AUTH_MS = 800;

async function burnCallToken(token, callSid, deadlineMs = TOKEN_BURN_DEADLINE_MS) {
  const tokenHash = require('crypto').createHash('sha256').update(String(token)).digest('hex');
  try {
    const db = require('../../models/db');
    // ⭐ MATERIALIZED ONCE. A Knex QueryBuilder is a THENABLE, and every
    // `.then()` on it starts a fresh query — racing the builder and then
    // touching it again in cleanup issued TWO inserts per upgrade (and, after
    // a timeout, a brand-new query while the stalled one still held its pool
    // slot). One Promise.resolve() executes it exactly once; the race and the
    // late-loser catch both hold that same promise.
    const burnPromise = Promise.resolve(db('voice_relay_token_burns')
      .insert({ token_hash: tokenHash, call_sid: String(callSid).slice(0, 64), burned_at: new Date() })
      .onConflict('token_hash')
      .ignore()
      .returning('token_hash'));
    let deadlineTimer;
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(
        () => reject(new Error(`token burn exceeded ${deadlineMs}ms`)),
        deadlineMs,
      );
      deadlineTimer.unref?.();
    });
    let rows;
    try {
      rows = await Promise.race([burnPromise, deadline]);
    } finally {
      clearTimeout(deadlineTimer);
      // A late loser must never surface as unhandled (the write may still
      // land after the deadline — the burn row is then simply present for
      // the retry, which is correct). Same promise, no re-execution.
      burnPromise.catch(() => {});
    }
    if (!rows || rows.length === 0) return false; // replay — somebody already has it
    // Opportunistic sweep of rows no token can still be valid for. Detached:
    // the caller is already through the door and must never wait on cleanup.
    db('voice_relay_token_burns')
      .where('burned_at', '<', new Date(Date.now() - (CALL_TOKEN_TTL_MS + 60 * 60 * 1000)))
      .del()
      .catch(() => {});
    return true;
  } catch (e) {
    logger.warn(`[voice-relay] token burn failed — refusing the upgrade (fail-closed): ${e.message}`);
    return false;
  }
}

// ── GPT-Live trial upgrade (GATE_VOICE_GPT_LIVE_TEST, owner 2026-11-19) ─────
// /ws/voice-live/{callSid}/{token}: Twilio Media Streams does not allow a
// query string on a <Stream> url, so the CallSid and the per-call token ride
// as path segments. Same door as /ws/voice-agent, in the same order: verify
// the token for THIS CallSid, read the call_log row, require the sandbox
// source AND the gpt_live stamp the cell route wrote AND the gate, then burn
// the token. Twilio's handshake signature is checked first, and the token must
// be signed for this path (LIVE_TOKEN_AUDIENCE). The bridge admits the call's
// reservation after the handshake. The socket goes to its own WebSocketServer, created at the first
// live upgrade, and to live-bridge.js. Any failure destroys the socket.
const { LIVE_WS_PREFIX } = require('./relay-protocol');
let liveWss = null;

function destroySocket(socket) {
  try { socket.destroy(); } catch { /* socket already gone */ }
}

function parseLivePath(pathname) {
  const parts = String(pathname || '').slice(LIVE_WS_PREFIX.length).split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    return { callSid: decodeURIComponent(parts[0]).trim(), token: parts[1] };
  } catch {
    return null; // malformed percent-encoding
  }
}

// The stamp the cell route or webhook wrote on an eligible call_log row, or null.
// The stamp read is bounded: a stalled pool must not leave the handshake
// pending (the bridge's own start deadline only begins once the socket is
// accepted). Past it the upgrade is refused before any token burn.
async function readLiveStamp(callSid, deadlineMs) {
  const db = require('../../models/db');
  // Materialized once (a Knex builder re-runs on every .then()).
  const read = Promise.resolve(db('call_log').where({ twilio_call_sid: callSid }).first('source', 'metadata'));
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`stamp read exceeded ${deadlineMs}ms`)), deadlineMs);
    timer.unref?.();
  });
  let row;
  try {
    row = await Promise.race([read, deadline]);
  } finally {
    clearTimeout(timer);
    read.catch(() => {}); // a late loser never surfaces as unhandled
  }
  if (!row) return null;
  let meta = row.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  const live = meta && meta.gpt_live;
  if (!live || typeof live !== 'object') return null;
  const isSandboxRow = row.source === VOICE_RELAY_SANDBOX_SOURCE && live.mode !== 'production';
  const isProdRow = !isInternalCallSource(row.source) && row.source !== 'collections_voice' && live.mode === 'production';
  if (!isSandboxRow && !isProdRow) return null;
  return {
    mode: isProdRow ? 'production' : 'sandbox',
    voice: String(live.voice || ''),
    cell: String(live.cell || ''),
    engine: live.engine ? String(live.engine) : null,
    reservedUsd: Number.isFinite(Number(live.reserved_usd)) ? Number(live.reserved_usd) : null,
    language: live.language ? String(live.language) : null,
    tokenDigest: String(live.stream_token_sha256 || ''),
  };
}

function isLiveUpgradeAuthorized(stamp, isProdToken) {
  if (!stamp) return false;
  const gates = require('../../config/feature-gates');
  const wantsV2 = stamp.engine === 'realtime_v2' || stamp.cell === '73';
  if (wantsV2 && !gates.voiceRealtimeV2Live()) return false;
  if (isProdToken) {
    return stamp.mode === 'production' && isEnabled() && gates.isEnabled('voiceAiAgent')
      && gates.voiceGptLiveProductionLive() && Boolean(process.env.OPENAI_API_KEY);
  }
  return stamp.mode === 'sandbox' && gates.voiceGptLiveTestLive();
}

function buildLiveBridgeParams(callSid, stamp, token, isProdToken) {
  const engine = stamp.engine === 'realtime_v2' || stamp.cell === '73' ? 'realtime_v2' : null;
  const eng = engine ? { engine, ...(stamp.reservedUsd ? { reservedUsd: stamp.reservedUsd } : {}) } : {};
  if (!isProdToken) return { callSid, voice: stamp.voice, cell: stamp.cell, ...eng };
  const tokenMeta = parseCallTokenMeta(token);
  const sessionKey = (tokenMeta && tokenMeta.nonce) || null;
  const sessionGeneration = sessionKey ? (parseInt(sessionKey.slice(0, 12), 16) || null) : null;
  return { callSid, voice: stamp.voice || 'marin', cell: 'prod', ...eng, mode: 'production', sessionKey, sessionGeneration, language: stamp.language || null };
}

// Twilio signs the Media Streams handshake: X-Twilio-Signature over the exact
// wss URL the cell route rendered (a GET: no params), or that URL with a
// trailing slash (Twilio's signature guidance names both forms). Checked
// before any database read or token burn, so a forged request leaves the token
// usable for Twilio's own connect. No auth token, no header or a bad one: refused.
function liveSignatureValid(req, callSid, token) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const headers = (req && req.headers) || {};
  const signature = headers['x-twilio-signature'];
  if (!authToken || typeof signature !== 'string' || !signature) return false;
  const { publicWsHost, liveStreamUrl } = require('./relay-protocol');
  const url = liveStreamUrl(publicWsHost(headers.host), callSid, token);
  const { validateRequest } = require('twilio');
  return validateRequest(authToken, signature, url, {}) || validateRequest(authToken, signature, `${url}/`, {});
}

// Only the token the cell route issued (and stamped by digest) opens the paid
// bridge: another valid token for this CallSid, such as the greeting's relay
// token, must not open a second session on the same reservation.
function isStampedToken(stamp, token) {
  const want = Buffer.from(stamp.tokenDigest, 'utf8');
  const got = Buffer.from(require('./relay-protocol').callTokenDigest(token), 'utf8');
  return want.length === got.length && require('crypto').timingSafeEqual(want, got);
}

async function handleLiveUpgrade(req, socket, head, pathname) {
  const parsed = parseLivePath(pathname);
  // The raw request target must be the exact canonical path the cell route
  // rendered (no query string, the CallSid encoded the one way), so the
  // signature below covers exactly what was requested.
  const canonical = parsed && `${LIVE_WS_PREFIX}${encodeURIComponent(parsed.callSid)}/${parsed.token}`;
  if (!parsed || (req && req.url) !== canonical || !liveSignatureValid(req, parsed.callSid, parsed.token)) {
    logger.warn('[voice-live] rejected ws upgrade: missing/invalid Twilio signature');
    return destroySocket(socket);
  }
  const isSandboxToken = verifyCallToken(parsed.token, parsed.callSid, { audience: LIVE_TOKEN_AUDIENCE });
  const isProdToken = !isSandboxToken && verifyCallToken(parsed.token, parsed.callSid, { audience: LIVE_PROD_TOKEN_AUDIENCE });
  if (!isSandboxToken && !isProdToken) {
    logger.warn('[voice-live] rejected ws upgrade: missing/invalid per-call token');
    return destroySocket(socket);
  }
  const { callSid, token } = parsed;
  // Socket.IO shares this HTTP server, and Engine.IO ends an upgrade on any
  // other path that has written nothing after 1 s (destroyUpgradeTimeout).
  // The stamp read and the burn share one budget under that, so a slow
  // database refuses the call here instead of after Engine.IO ended the socket.
  const authEnds = Date.now() + LIVE_UPGRADE_AUTH_MS;
  try {
    const stamp = await readLiveStamp(callSid, LIVE_UPGRADE_AUTH_MS);
    if (!isLiveUpgradeAuthorized(stamp, isProdToken)) {
      logger.warn(`[voice-live] rejected ws upgrade: mode/gate mismatch or inactive callSid=${callSid}`);
      return destroySocket(socket);
    }
    if (!isStampedToken(stamp, token)) {
      logger.warn(`[voice-live] rejected ws upgrade: not the token the route issued callSid=${callSid}`);
      return destroySocket(socket);
    }
    const burnBudget = authEnds - Date.now();
    if (burnBudget <= 0 || !(await burnCallToken(token, callSid, burnBudget))) {
      logger.warn(`[voice-live] rejected ws upgrade: token already used, or past the auth budget callSid=${callSid}`);
      return destroySocket(socket);
    }
    if (!liveWss) {
      const { WebSocketServer } = require('ws');
      liveWss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
    }
    const bridgeParams = buildLiveBridgeParams(callSid, stamp, token, isProdToken);
    if (bridgeParams.engine === 'realtime_v2' && require('../../config/feature-gates').voiceRealtimeV2Live()) {
      return liveWss.handleUpgrade(req, socket, head, (ws) => require('./realtime-v2-bridge').runRealtimeV2Bridge(ws, bridgeParams));
    }
    const { runLiveBridge } = require('./live-bridge');
    return liveWss.handleUpgrade(req, socket, head, (ws) => runLiveBridge(ws, bridgeParams));
  } catch (e) {
    logger.warn(`[voice-live] rejected ws upgrade: ${e.message} callSid=${callSid}`);
    return destroySocket(socket);
  }
}

/**
 * @param {import('http').Server} httpServer
 * @returns {import('ws').WebSocketServer|null}
 */
function attachVoiceRelay(httpServer) {
  if (!isEnabled()) {
    logger.info('[voice-relay] disabled (VOICE_RELAY_ENABLED!=true) — not attaching ws endpoint');
    return null;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    logger.warn('[voice-relay] ANTHROPIC_API_KEY missing — refusing to attach (fail-closed)');
    return null;
  }
  if (!process.env.VOICE_RELAY_WS_SECRET) {
    logger.warn('[voice-relay] VOICE_RELAY_WS_SECRET missing — refusing to attach (fail-closed; the ws endpoint would be unauthenticated)');
    return null;
  }

  let WebSocketServer;
  let RelayConversation;
  let textFrame;
  let endFrame;
  try {
    ({ WebSocketServer } = require('ws'));
    ({ RelayConversation } = require('./relay-conversation'));
    ({ textFrame, endFrame } = require('./relay-protocol'));
  } catch (e) {
    logger.error(`[voice-relay] dependency load failed — not attaching: ${e.message}`);
    return null;
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  // Path-scoped upgrade routing. Returning without touching `socket` for
  // non-matching paths is what lets Socket.io's own 'upgrade' listener handle
  // /socket.io/ upgrades exactly as it does today.
  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://internal');
    } catch {
      return; // malformed — leave it for other listeners / Node default
    }
    if (url.pathname.startsWith(LIVE_WS_PREFIX)) {
      handleLiveUpgrade(req, socket, head, url.pathname).catch(() => destroySocket(socket));
      return;
    }
    if (url.pathname !== RELAY_WS_PATH) return; // NOT ours — do not touch the socket
    // Authenticate BEFORE accepting the upgrade — this endpoint can spend
    // Anthropic tokens and write leads, so an unauthenticated client is a P0.
    //
    // ⭐ AND A REUSABLE CREDENTIAL IS NOT AUTHENTICATION HERE. This used to
    // accept the raw VOICE_RELAY_WS_SECRET as a `key` query param: one static
    // string, in a URL, that Twilio writes to its logs — so anyone who ever saw
    // one URL could open unlimited sessions forever, burn Anthropic tokens and
    // write leads, with no call behind any of it. The URL now carries a token
    // minted for ONE CallSid that expires in minutes (relay-protocol), the
    // secret itself never leaves the server, and each token opens exactly one
    // session. A captured URL is then worth a single replay attempt against a
    // call that has already hung up.
    const callSid = String(url.searchParams.get('callSid') || '').trim();
    const token = String(url.searchParams.get('t') || '');
    if (!callSid || !verifyCallToken(token, callSid)) {
      logger.warn('[voice-relay] rejected ws upgrade: missing/invalid per-call token');
      try { socket.destroy(); } catch { /* socket already gone */ }
      return;
    }
    // The burn is a DB round trip, so the upgrade completes asynchronously. The
    // socket is not handed to `ws` until it wins the claim; a loser (or an
    // error) is destroyed exactly as an unauthenticated one is.
    (async () => {
      // The authenticated call's SOURCE is resolved FIRST, before any frame
      // exists (gh prb-r11) and BEFORE the burn (gh prb-r19): the burn is
      // irreversible, so a transient read failure after it would consume the
      // one-use credential and drop an otherwise valid call — read-then-burn
      // lets Twilio's retry of the same URL succeed once the DB recovers.
      // An unreadable source still rejects (fail closed, the burn's
      // envelope); the read is idempotent so the ordering is safe.
      let collectionsCall = false;
      let sandboxCall = false;
      let techVoiceCall = false;
      let sessionBudgetMs = WS_MAX_SESSION_MS;
      try {
        const db = require('../../models/db');
        const row = await db('call_log')
          .where({ twilio_call_sid: callSid })
          .first('source', 'created_at', 'metadata');
        collectionsCall = Boolean(row && row.source === 'collections_voice');
        // PR 2B (codex r4 P2): a RECONNECTED call's socket gets only what is
        // left of the call's hard duration cap, measured from the call's own
        // start — a reconnect never restarts the 15-minute budget.
        sessionBudgetMs = resumedSessionBudgetMs(row);
        // The sandbox number's calls persist like any inbound call (their
        // transcript / latency record IS the bake-off); the session that
        // answers them must write nothing else — see RelayConversation.sandbox.
        sandboxCall = Boolean(row && row.source === VOICE_RELAY_SANDBOX_SOURCE);
        // A technician's call to the tech voice line (its row's source is
        // written at admission, before Twilio answered): the tech session,
        // never a customer one, whatever the setup frame says.
        techVoiceCall = Boolean(row && row.source === TECH_VOICE_SOURCE);
        if (techVoiceCall) sessionBudgetMs = Math.min(sessionBudgetMs, techVoiceSessionBudgetMs(row));
      } catch (e) {
        logger.warn(`[voice-relay] rejected ws upgrade: source resolution failed callSid=${callSid}: ${e.message}`);
        try { socket.destroy(); } catch { /* socket already gone */ }
        return;
      }
      const won = await burnCallToken(token, callSid);
      if (!won) {
        logger.warn(`[voice-relay] rejected ws upgrade: token already used callSid=${callSid}`);
        try { socket.destroy(); } catch { /* socket already gone */ }
        return;
      }
      req.authenticatedCollectionsCall = collectionsCall;
      req.authenticatedSandboxCall = sandboxCall;
      req.authenticatedTechVoiceCall = techVoiceCall;
      req.authenticatedSessionBudgetMs = sessionBudgetMs;
      // ⭐ THE AUTHENTICATED CallSid RIDES WITH THE SOCKET. The token was
      // verified against THIS CallSid, and the setup frame that follows is
      // unverified input: honouring the frame's own callSid would let a valid
      // token for call A authenticate a session claiming call B, and every
      // downstream check (call_log verification, the session claim, the
      // transcript write) would then be aimed at B.
      req.authenticatedCallSid = callSid;
      // The token's nonce doubles as the SESSION KEY for the CallSid claim: a
      // legitimate ConversationRelay retry renders fresh TwiML and mints a
      // NEW token, and that fresh nonce is what lets the reconnect reclaim
      // the live CallSid — while a duplicate setup frame on the SAME socket
      // (same nonce) still cannot claim twice.
      req.relaySessionKey = String(token).split('.')[2] || null;
      // The nonce's 12-hex millisecond prefix IS the mint generation (see
      // mintCallToken): millisecond-resolution ordering so a takeover can
      // require the claimant to be provably newer — a delayed old socket
      // cannot steal the claim back, and same-millisecond mints break ties
      // deterministically on the nonce's lexicographic order.
      req.relaySessionGeneration = parseInt(String(req.relaySessionKey || '').slice(0, 12), 16) || null;
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    })().catch(() => {
      try { socket.destroy(); } catch { /* socket already gone */ }
    });
  });

  wss.on('connection', (ws, req) => {
    let convo = null;
    // The CallSid the upgrade token was verified against — the only CallSid this
    // socket is allowed to be. Absent only if something bypassed the upgrade
    // path, which the setup handler treats as unauthenticated.
    const authenticatedCallSid = (req && req.authenticatedCallSid) || null;
    // Resolved at UPGRADE time from the call_log row (gh prb-r11) — the
    // routing truth for the setup frame, never the frame's own label.
    const authenticatedCollectionsCall = Boolean(req && req.authenticatedCollectionsCall);
    // Same upgrade-time proof: a sandbox session runs its write tools dry.
    const authenticatedSandboxCall = Boolean(req && req.authenticatedSandboxCall);
    // Same upgrade-time proof: a call to the staff-only tech voice line.
    const authenticatedTechVoiceCall = Boolean(req && req.authenticatedTechVoiceCall);
    const relaySessionKey = (req && req.relaySessionKey) || null;
    const relaySessionGeneration = (req && req.relaySessionGeneration) || null;

    // Idle + max-duration backstops. All cleanup funnels through teardown()
    // (idempotent) so a leaked-key client can't pin an open socket — and keep
    // the model loop alive — indefinitely. The idle timer resets on every
    // inbound frame; ws.terminate() re-fires 'close', which the guard absorbs.
    let idleTimer = null;
    let sessionTimer = null;
    let torn = false;
    const teardown = (reason) => {
      if (torn) return;
      torn = true;
      clearTimeout(idleTimer);
      clearTimeout(sessionTimer);
      // Best-effort: the backstop timers can fire long after the socket is
      // gone (they are unref'd, not cancelled by GC), so a session object that
      // is half-built, already ended, or a test double must never turn the
      // teardown itself into an unhandled throw.
      if (convo && typeof convo.end === 'function') {
        try {
          Promise.resolve(convo.end(reason)).catch(() => {});
        } catch { /* end() threw synchronously — nothing left to clean up */ }
      }
      try { ws.terminate(); } catch { /* already closed */ }
    };
    const bumpIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        logger.warn('[voice-relay] idle timeout — terminating ws');
        teardown('ws_idle_timeout');
      }, WS_IDLE_MS);
      idleTimer.unref?.(); // never let the backstop keep the process alive
    };
    const sessionBudgetMs = (req && Number(req.authenticatedSessionBudgetMs)) || WS_MAX_SESSION_MS;
    sessionTimer = setTimeout(() => {
      logger.warn('[voice-relay] max session duration — terminating ws');
      teardown('ws_max_session');
    }, sessionBudgetMs);
    sessionTimer.unref?.();
    bumpIdle();

    // `last` defaults to true — one utterance per frame, as every caller sends
    // today. A streaming renderer passes false for the non-final chunks.
    // Returns true only when the frame was actually handed to `ws.send` (PR C:
    // the stream renderer's `_flushStreamChunk` needs to know a "sent" chunk
    // really went out before it records it as spoken) — false when the socket
    // is not OPEN or `ws.send` itself throws. Existing callers that ignore the
    // return value are unaffected.
    const send = (text, last = true) => {
      if (ws.readyState !== ws.OPEN) return false;
      try {
        ws.send(textFrame(text, last));
        return true;
      } catch (e) {
        logger.error(`[voice-relay] ws send failed: ${e.message}`);
        return false;
      }
    };

    // End the ConversationRelay session (agent finished + lead captured) so the
    // caller isn't left in silence. Twilio closes the call after the end frame.
    // Returns true when the end frame was handed to the socket (PR 2A: the
    // transfer tool needs to know — an unsent frame means no transfer).
    const endSession = (handoffData) => {
      if (ws.readyState !== ws.OPEN) return false;
      try {
        ws.send(endFrame(handoffData));
        return true;
      } catch (e) {
        logger.error(`[voice-relay] end frame send failed: ${e.message}`);
        return false;
      }
    };

    ws.on('message', (raw) => {
      bumpIdle();
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // ignore non-JSON
      }
      switch (msg && msg.type) {
        case 'setup': {
          // ⭐ ONE SETUP PER SOCKET. A second setup frame used to REPLACE the
          // live conversation: both instances then raced the atomic CallSid
          // claim, so the retained one could be the instance that LOST
          // verification (a stranger's session for a recognised caller), while
          // the orphaned winner never persisted its transcript and never ran
          // its capture floor — the call's whole record lost to a duplicate
          // frame. Frame handling on this endpoint is security-critical
          // (AGENTS.md); a duplicate is ignored, not honoured.
          if (convo) {
            logger.warn(`[voice-relay] duplicate setup frame IGNORED on an established session callSid=${convo.callSid}`);
            return;
          }
          const p = msg.customParameters || {};
          // ⭐ THE FRAME DOES NOT GET TO NAME THE CALL. The upgrade token was
          // verified against one CallSid; a setup frame naming a different one
          // is either Twilio contradicting its own URL or somebody replaying a
          // token they hold against an account they do not. Either way the
          // session dies rather than proceeding under the frame's claim.
          const framedCallSid = msg.callSid || p.callSid || null;
          if (!authenticatedCallSid || (framedCallSid && framedCallSid !== authenticatedCallSid)) {
            logger.warn('[voice-relay] setup frame CallSid does not match the authenticated upgrade — terminating');
            teardown('setup_callsid_mismatch');
            return;
          }
          // The tech voice line (GATE_TECH_VOICE_LINE): routed ONLY by the
          // upgrade-time source proof, never by a frame label, and before the
          // collections branch so no label can move it. TechVoiceConversation
          // re-proves the call (row, reservation, technician) itself.
          if (authenticatedTechVoiceCall) {
            try {
              const { TechVoiceConversation } = require('./tech-voice-conversation');
              convo = new TechVoiceConversation({ callSid: authenticatedCallSid, send, endSession });
            } catch (e) {
              logger.error(`[voice-relay] tech voice session load failed — terminating: ${e.message}`);
              teardown('tech_voice_session_load_failed');
              return;
            }
            logger.info(`[voice-relay] tech voice session setup callSid=${convo.callSid}`);
            break;
          }
          // Collections session mode (PR B): the outbound late-payment leg's
          // TwiML labels itself via a <Parameter>. The label is UNVERIFIED
          // frame input, so CollectionsConversation re-proves it server-side
          // against the call_log row for the AUTHENTICATED CallSid before
          // acting on anything — a mislabeled or forged frame gets a fixed
          // polite close, never a session. Without the label (every inbound
          // call today) this branch is untouched, byte-identical.
          // Routing = the frame label OR the upgrade-time source proof (gh
          // prb-r11): a collections call with a stripped label still routes
          // here; a forged label on a non-collections call routes here and
          // dies on CollectionsConversation's own server-side re-proof.
          if (p.session_mode === 'collections' || authenticatedCollectionsCall) {
            try {
              const { CollectionsConversation } = require('../collections/outbound-voice/collections-conversation');
              convo = new CollectionsConversation({
                callSid: authenticatedCallSid,
                from: msg.from || p.from || null,
                to: msg.to || p.to || null,
                send,
                endSession,
              });
            } catch (e) {
              logger.error(`[voice-relay] collections session load failed — terminating: ${e.message}`);
              teardown('collections_session_load_failed');
              return;
            }
            logger.info(`[voice-relay] collections session setup callSid=${convo.callSid}`);
            break;
          }
          convo = new RelayConversation({
            // ALWAYS the authenticated one — never the frame's.
            callSid: authenticatedCallSid,
            sessionKey: relaySessionKey,
            sessionGeneration: relaySessionGeneration,
            callTokenVerified: true, // verified and burned at upgrade, never setup-frame input
            from: msg.from || p.from || null,
            to: msg.to || p.to || null,
            // Flux Multilingual sandbox leg (relay-profiles.js
            // flux_multilingual_es_v1, cell 10): the TwiML's own
            // language="multi" tells Twilio's STT/TTS to auto-detect — it is
            // not a real BCP-47 language, so if Twilio ever echoes it back
            // as msg.lang on the setup frame it must never win over the
            // <Parameter lang=es> marker that leg's own TwiML carries
            // (sandboxRelayXml, mirroring the Spanish-menu vestibule's same
            // marker) — this.language drives isSpanish() everywhere (the
            // Spanish prompt addendum, deterministic fallback copy, and the
            // streaming-hold check), and "multi" would match none of it,
            // silently running the whole session in English (codex r1 P1 on
            // #4947).
            language: (msg.lang && msg.lang !== require('./relay-profiles').FLUX_MULTILINGUAL_LANGUAGE) ? msg.lang : (p.lang || null),
            // Telemetry labels only (the TwiML that rendered this call put
            // them on the <Parameter>s); nothing acts on them.
            relayProfileId: typeof p.relay_profile === 'string' ? p.relay_profile : null,
            ttsVoice: typeof p.tts_voice === 'string' ? p.tts_voice : null,
            // Proven from the call_log row at upgrade — never the frame.
            sandbox: authenticatedSandboxCall,
            // PR 2B: the reconnected leg's TwiML says so. A HINT only — the
            // session re-proves it from the row's reconnect stamp before it
            // seeds prior turns or skips its capture floor.
            resumed: p.resumed === '1',
            send,
            endSession,
          });
          logger.info(`[voice-relay] session setup callSid=${convo.callSid} from=${convo.from ? maskPhone(convo.from) : 'n/a'}`);
          break;
        }
        case 'prompt': {
          if (!convo) return;
          // Ignore interim/partial STT frames — only act on the FINAL prompt, so
          // the agent never responds to (or runs tools on) a half-spoken phrase
          // and then re-processes the completed utterance. Counted, so a
          // profile that enables Flux partials can be measured without ever
          // being acted on.
          if (msg.last === false) {
            if (typeof convo.notePartialPrompt === 'function') convo.notePartialPrompt();
            break;
          }
          const text = parsePrompt(msg);
          if (text) convo.handlePrompt(text);
          break;
        }
        case 'interrupt': {
          // The frame's fields are what the caller heard before barging in —
          // our own agent text, plus the played duration. Sessions that take a
          // detail record them; passing an object marks a real barge-in (a
          // bare interrupt() is end()'s own abort).
          if (convo) {
            convo.interrupt({
              utteranceUntilInterrupt: typeof msg.utteranceUntilInterrupt === 'string' ? msg.utteranceUntilInterrupt : '',
              durationUntilInterruptMs: msg.durationUntilInterruptMs,
            });
          }
          break;
        }
        case 'error': {
          // Never log the description verbatim: Twilio can echo the offending
          // frame back in it, and our outbound frames carry the assistant's
          // (PII-bearing) replies. Log only that an error arrived + its length.
          const len = typeof msg.description === 'string' ? msg.description.length : 0;
          logger.warn(`[voice-relay] relay error frame received (description withheld, ${len} chars)`);
          break;
        }
        case 'dtmf': {
          // Only sessions that define handleDtmf act on digits (the
          // collections escape hatch: press 0 = human). RelayConversation
          // defines none, so the inbound path stays byte-identical.
          if (convo && typeof convo.handleDtmf === 'function') {
            convo.handleDtmf(msg.digit != null ? msg.digit : (msg.dtmf && msg.dtmf.digit));
          }
          break;
        }
        default: {
          // The `events` attribute (relay-profiles) adds speaker / tokens-played
          // notifications whose payload Twilio does not document. Sessions that
          // define handleRelayEvent classify them; everything else stays
          // ignored — byte-identical to Phase 0 when no profile is set. A
          // classifier fault must never take the call down.
          if (convo && typeof convo.handleRelayEvent === 'function') {
            try { convo.handleRelayEvent(msg); } catch (e) {
              logger.warn(`[voice-relay] relay event handling failed callSid=${convo.callSid}: ${e.message}`);
            }
          }
          break;
        }
      }
    });

    ws.on('close', () => teardown('ws_close'));
    ws.on('error', (e) => {
      logger.error(`[voice-relay] ws error: ${e.message}`);
    });
  });

  logger.info(`[voice-relay] attached ws endpoint at ${RELAY_WS_PATH} (model-driven capture, Phase 0)`);
  attached = true;
  return wss;
}

module.exports = {
  attachVoiceRelay, isEnabled, isRelayAttached, resumedSessionBudgetMs, WS_MAX_SESSION_MS, WS_RESUMED_MIN_SESSION_MS,
  _test: { isLiveUpgradeAuthorized, buildLiveBridgeParams, readLiveStamp },
};
