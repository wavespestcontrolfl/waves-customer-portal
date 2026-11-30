/**
 * The brain behind GPT-Live client delegations:
 *   - Sandbox mode (`mode: 'sandbox'`, default — GATE_VOICE_GPT_LIVE_TOOLS):
 *     One RelayConversation per call with `sandbox: true` and `practiceLine: true`.
 *     Public information only (4 tools), dry-run writes, no caller recognition,
 *     no transfers, and `end()` stops the conversation without writing anything
 *     to `call_log` (zero stored words on practice calls).
 *   - Production mode (`mode: 'production'` — GATE_VOICE_GPT_LIVE_PRODUCTION):
 *     One real production RelayConversation per call (`sandbox: false`,
 *     `practiceLine: false`, `callTokenVerified: true`, claim owner `sessionKey`).
 *     Unlocks verified caller lookup, recent SMS & verified emails, real open
 *     times with area cues, real bookings, re-services, leads/estimates, office
 *     transfers (propagated via `onHandoff`), and full close-time persistence
 *     via `convo.end(reason)` (transcript, summary, `ai_handled`, capture floor).
 *
 * Logging: callSid, codes and timings only, never the caller's words or the reply.
 */

const logger = require('../logger');

// An ask that is not done at SOFT_DEADLINE_MS tells its caller (onSoft) and keeps
// waiting: the real answer still goes out when it lands. At ASK_DEADLINE_MS it
// is given up and TIMEOUT_REPLY is the answer.
const SOFT_DEADLINE_MS = 6000;
const ASK_DEADLINE_MS = 20000;
// Spoken at the hard deadline, and for every ask after it (the brain is retired
// then): GPT-Live paraphrases it and the call goes on. Promises nothing unfiled.
const TIMEOUT_REPLY = "I can't pull that up right now. You can call or text the office for that.";
const PROD_TIMEOUT_REPLY = "I couldn't pull that up just now. You can stay on the line or call or text the Waves office.";
const CLOSED_REPLY = "I can't check that right now.";

function errCode(err) {
  return String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
}

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeHandoff(handoffData, sessionKey) {
  const data = handoffData && typeof handoffData === 'object' ? handoffData : {};
  return {
    reason: String(data.reason || 'agent_complete').slice(0, 64),
    owner: typeof data.owner === 'string' && data.owner ? data.owner.slice(0, 128) : (sessionKey || null),
    captured: data.captured === true,
    at: new Date().toISOString(),
  };
}

function mergeSpokenAndToolTurns(spokenTurns, existingTranscript) {
  const spoken = spokenTurns
    .map((entry, idx) => ({
      role: entry && entry.role === 'agent' ? 'agent' : 'caller',
      text: String((entry && entry.text) || '').trim(),
      at: Number.isFinite(entry && entry.at) ? entry.at : idx,
      order: idx,
    }))
    .filter((entry) => entry.text);
  if (!spoken.length) return [];
  const tools = (Array.isArray(existingTranscript) ? existingTranscript : [])
    .filter((entry) => entry && entry.role === 'tool' && String(entry.text || '').trim())
    .map((entry, idx) => ({
      role: 'tool',
      text: String(entry.text).trim(),
      at: Number.isFinite(entry._at) ? entry._at : Number.MAX_SAFE_INTEGER,
      order: spoken.length + idx,
    }));
  return [...spoken, ...tools].sort((a, b) => (a.at - b.at) || (a.order - b.order));
}

function buildConvoArgs({ isProd, sid, row, sessionKey, sessionGeneration, language, getBrain }) {
  if (!isProd) {
    return {
      callSid: sid,
      callTokenVerified: false,
      from: row.from_phone || null,
      to: row.to_phone || null,
      language: null,
      sandbox: true,
      practiceLine: true,
      send: (token) => getBrain().collect(token),
      endSession: () => {
        logger.info(`[voice-live-brain] end/handoff frame ignored callSid=${sid}`);
        return false;
      },
    };
  }
  const rowMeta = parseMetadata(row.metadata);
  return {
    callSid: sid,
    sessionKey: sessionKey || null,
    sessionGeneration: Number(sessionGeneration) || null,
    callTokenVerified: true,
    from: row.from_phone || null,
    to: row.to_phone || null,
    language: language || rowMeta.caller_language || null,
    sandbox: false,
    practiceLine: false,
    send: (token) => getBrain().collect(token),
    endSession: (handoffData) => getBrain().handleEndSession(handoffData),
  };
}

async function loadVerifiedCallRow(db, sid, isProd) {
  const { VOICE_RELAY_SANDBOX_SOURCE, isInternalCallSource } = require('./relay-protocol');
  const cols = isProd ? ['source', 'from_phone', 'to_phone', 'metadata'] : ['source', 'from_phone', 'to_phone'];
  const row = await db('call_log').where({ twilio_call_sid: sid }).first(...cols);
  if (isProd) {
    if (!row || isInternalCallSource(row.source)) throw new Error('live_brain_not_production');
  } else if (!row || row.source !== VOICE_RELAY_SANDBOX_SOURCE) {
    throw new Error('live_brain_not_sandbox');
  }
  return row;
}

function defaultMakeConvo(args) {
  const { RelayConversation } = require('./relay-conversation');
  return new RelayConversation(args);
}

class LiveBrain {
  // `convo` is the one conversation. Build it with LiveBrain.open(): the
  // constructor is public for tests only and takes the conversation built.
  constructor({
    callSid,
    convo,
    deadlineMs = ASK_DEADLINE_MS,
    softMs = SOFT_DEADLINE_MS,
    mode = 'sandbox',
    sessionKey = null,
    onHandoff = null,
    now = () => Date.now(),
  }) {
    this.callSid = callSid;
    this.convo = convo;
    this.deadlineMs = deadlineMs;
    this.softMs = softMs;
    this.mode = mode === 'production' ? 'production' : 'sandbox';
    this.isProduction = this.mode === 'production';
    this.sessionKey = sessionKey || null;
    this.onHandoff = typeof onHandoff === 'function' ? onHandoff : null;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.pendingHandoff = null;
    this.ended = false;
    this.lastUsage = { rounds: 0 };
    this.lastRan = false;
    this.retired = false;
    this.queue = Promise.resolve();
    this.softTimeouts = 0;
    this.hardTimeouts = 0;
    this.turn = null;
    this.wakeEnded = null;
    this.endedPromise = new Promise((resolve) => { this.wakeEnded = resolve; });
  }

  timeoutReply() {
    return this.isProduction ? PROD_TIMEOUT_REPLY : TIMEOUT_REPLY;
  }

  // Model rounds the conversation has started so far (counts only).
  usage() {
    const stats = this.convo && Array.isArray(this.convo._turnStats) ? this.convo._turnStats : [];
    let rounds = 0;
    for (const stat of stats) rounds += Number(stat.rounds) || 0;
    return { rounds };
  }

  // The collector the conversation's `send` writes to. Tokens of a turn that
  // already closed (deadline, end) are dropped.
  collect(token) {
    if (this.turn && !this.turn.closed && typeof token === 'string') this.turn.tokens.push(token);
    return true;
  }

  // Production-only endSession handler: accepts handoffs from RelayConversation
  // (transfer_to_office, agent_complete, turn_cap, superseded) and notifies the
  // bridge so it stamps call_log and closes the Twilio stream cleanly.
  handleEndSession(handoffData) {
    if (!this.isProduction) {
      logger.info(`[voice-live-brain] end/handoff frame ignored callSid=${this.callSid}`);
      return false;
    }
    const normalized = normalizeHandoff(handoffData, this.sessionKey);
    if (!this.pendingHandoff) this.pendingHandoff = normalized;
    if (this.onHandoff) {
      try { this.onHandoff(normalized); } catch { /* callback errors never reject tool execution */ }
    }
    return true;
  }

  // True when a production call already completed a real outcome or handoff
  // (used so an unexpected provider disconnect after greeting still fails open
  // to voicemail unless the caller was already helped or transferred).
  hasCompletedOutcome() {
    if (!this.isProduction || !this.convo) return false;
    return Boolean(
      this.pendingHandoff
      || this.convo.leadCaptured
      || this.convo._bookingRequested
      || this.convo._reserviceFiled,
    );
  }

  stampNewToolTurns() {
    if (!this.isProduction || !this.convo || !Array.isArray(this.convo._transcript)) return;
    const at = this.now();
    for (const entry of this.convo._transcript) {
      if (entry && entry.role === 'tool' && !Number.isFinite(entry._at)) entry._at = at;
    }
  }

  // Production-only close-time transcript sync: replaces the conversation's
  // spoken entries with the bridge's actual spoken caller + Marin turns (so
  // non-delegated turns and paraphrases are never lost) while preserving every
  // `[tool]` audit marker RelayConversation recorded, through `_recordTurn`.
  // Strictly a no-op in sandbox mode (sandbox never stores caller words).
  syncSpokenTurns(turns) {
    if (!this.isProduction || !this.convo || !Array.isArray(turns) || !turns.length) return;
    if (typeof this.convo._recordTurn !== 'function') return;
    this.stampNewToolTurns();
    const merged = mergeSpokenAndToolTurns(turns, this.convo._transcript);
    if (!merged.length) return;
    if (Array.isArray(this.convo._transcript)) this.convo._transcript.length = 0;
    if (Array.isArray(this.convo._userTurns)) this.convo._userTurns.length = 0;
    for (const entry of merged) {
      this.convo._recordTurn(entry.role, entry.text);
      if (entry.role === 'caller' && Array.isArray(this.convo._userTurns)) {
        this.convo._userTurns.push(entry.text);
      }
    }
  }

  // Builds the call's one conversation, re-proving sandbox vs production from call_log.
  static async open(opts = {}) {
    const sid = String(opts.callSid || '').trim();
    if (!sid) throw new Error('live_brain_no_callsid');
    const isProd = opts.mode === 'production';
    const row = await loadVerifiedCallRow(opts.db, sid, isProd);
    let brain = null;
    const build = opts.make || defaultMakeConvo;
    const convo = build(buildConvoArgs({
      isProd,
      sid,
      row,
      sessionKey: opts.sessionKey || null,
      sessionGeneration: opts.sessionGeneration || null,
      language: opts.language || null,
      getBrain: () => brain,
    }));
    brain = new LiveBrain({
      callSid: sid,
      convo,
      deadlineMs: opts.deadlineMs,
      softMs: opts.softMs,
      mode: isProd ? 'production' : 'sandbox',
      sessionKey: isProd ? (opts.sessionKey || null) : null,
      onHandoff: isProd ? (opts.onHandoff || null) : null,
      now: opts.now,
    });
    if (!isProd && convo && convo.sandbox !== true) throw new Error('live_brain_not_sandbox');
    if (isProd && convo && convo.sandbox === true) throw new Error('live_brain_not_production');
    return brain;
  }

  ask(text, opts = {}) {
    const run = this.queue.then(() => this.runAsk(text, opts));
    this.queue = run.catch(() => {});
    return run;
  }

  async runAsk(text, { onSoft, softMs, deadlineMs } = {}) {
    const hardMs = Number.isFinite(deadlineMs) ? deadlineMs : this.deadlineMs;
    const holdMs = Number.isFinite(softMs) ? softMs : this.softMs;
    this.lastRan = false;
    const prompt = String(text || '').trim();
    if (this.ended || !prompt) return CLOSED_REPLY;
    if (this.retired) return this.timeoutReply();
    this.lastRan = true;
    const before = this.usage();
    const turn = { tokens: [], closed: false };
    this.turn = turn;
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve('deadline'), hardMs);
      if (timer.unref) timer.unref();
    });
    const softTimer = setTimeout(() => {
      if (turn.closed) return;
      this.softTimeouts += 1;
      try { if (typeof onSoft === 'function') onSoft(); } catch { /* a failed holding line never fails the ask */ }
    }, holdMs);
    if (softTimer.unref) softTimer.unref();
    try {
      const done = Promise.resolve(this.convo.handlePrompt(prompt)).then(() => 'done', () => 'failed');
      const outcome = await Promise.race([done, deadline, this.endedPromise.then(() => 'ended')]);
      turn.closed = true;
      if (outcome === 'ended') return CLOSED_REPLY;
      if (outcome === 'failed') throw new Error('live_brain_turn_failed');
      if (outcome === 'deadline') {
        this.hardTimeouts += 1;
        logger.warn(`[voice-live-brain] ask hit the ${hardMs} ms deadline callSid=${this.callSid}`);
        this.retired = true;
        try {
          if (this.isProduction) this.convo._ending = true;
          else this.convo.ended = true;
          this.convo.interrupt();
        } catch { /* nothing to abort */ }
        return this.timeoutReply();
      }
      return turn.tokens.join('').replace(/\s+/g, ' ').trim();
    } catch (err) {
      turn.closed = true;
      logger.warn(`[voice-live-brain] ask failed callSid=${this.callSid} code=${errCode(err)}`);
      throw err;
    } finally {
      this.stampNewToolTurns();
      const after = this.usage();
      this.lastUsage = { rounds: after.rounds - before.rounds };
      clearTimeout(timer);
      clearTimeout(softTimer);
      if (this.turn === turn) this.turn = null;
    }
  }

  // Sandbox: stops the conversation and writes nothing to call_log.
  // Production: runs convo.end(reason) so RelayConversation drains in-flight
  // writes, runs the capture floor if needed, and writes transcript + ai_handled.
  // Never throws.
  async end(reason) {
    if (this.ended) return;
    this.ended = true;
    if (this.turn) this.turn.closed = true;
    this.wakeEnded();
    try {
      if (this.convo) {
        if (this.isProduction && typeof this.convo.end === 'function') {
          await this.convo.end(reason || 'bridge_closed');
        } else {
          this.convo.ended = true;
          this.convo.interrupt();
        }
      }
    } catch (err) {
      logger.warn(`[voice-live-brain] close failed callSid=${this.callSid} code=${errCode(err)}`);
    }
    logger.info(`[voice-live-brain] closed callSid=${this.callSid} mode=${this.mode} reason=${String(reason || '').slice(0, 32)}`);
  }
}

module.exports = {
  LiveBrain,
  SOFT_DEADLINE_MS,
  ASK_DEADLINE_MS,
  TIMEOUT_REPLY,
  PROD_TIMEOUT_REPLY,
  CLOSED_REPLY,
};
