/** Waves Front Desk V2 — OpenAI Realtime (`gpt-realtime-2.1`) <-> Twilio Media Streams bridge. */
const logger = require('../logger');
const { OPENAI_VOICE_REALTIME } = require('../../config/models');
const { admitReservation, optimizeOutboundAudioFrame, PER_CALL_RESERVE_USD } = require('./live-bridge');
const { auditRealtimeTranscript, buildRealtimeV2Instructions, defaultV2Greeting } = require('./realtime-v2-prompt');
const { activeRealtimeV2Tools, executeRealtimeV2Tool, preloadCallerContext } = require('./realtime-v2-tools');
const { questionSaid, questionCut } = require('./linked-visits-call');

const WS_OPEN = 1, MAX_CALL_MS = 480000, SILENCE_TIMEOUT_MS = 45000, STARTUP_DEADLINE_MS = 10000, DISCONNECT_FALLBACK_MS = 3000;
const LAST_WORD_MS = 700; // Cut off this close to its end, a question was heard.
const TRANSFER_DRAIN_MS = 1200, SUMMARY_WRITE_WAIT_MS = 2500, TOOL_CLOSE_WAIT_MS = 3000, CLOSE_WAIT_MS = 5000, PENDING_MARKS_MAX = 200;
const MIN_RESPONSE_OUT_TOKENS = 64, MAX_RESPONSE_OUT_TOKENS = 1200, OPENING_AUDIO_MAX_FRAMES = 250, OPENAI_REALTIME_BASE_URL = 'wss://api.openai.com/v1/realtime';
const FLAGSHIP_RATES = Object.freeze({ textIn: 4.0, textInCached: 0.4, textOut: 24.0, audioIn: 32.0, audioInCached: 0.4, audioOut: 64.0, imageIn: 5.0, imageInCached: 0.5 });
const MINI_RATES = Object.freeze({ textIn: 0.6, textInCached: 0.06, textOut: 2.4, audioIn: 10.0, audioInCached: 0.3, audioOut: 20.0, imageIn: 0.8, imageInCached: 0.08 });
const REALTIME_TOKEN_RATES_PER_M = FLAGSHIP_RATES;
const MODEL_RATES = { 'gpt-realtime-2.1': FLAGSHIP_RATES, 'gpt-realtime-1.5': FLAGSHIP_RATES, 'gpt-realtime': FLAGSHIP_RATES, 'gpt-realtime-2.1-mini': MINI_RATES, 'gpt-realtime-mini': MINI_RATES };
const ratesForRealtimeModel = (m) => MODEL_RATES[String(m || '').trim()] || null;

const errCode = (err) => String((err && (err.code || err.name)) || 'error').replace(/[^\w.-]/g, '').slice(0, 32);
const nnNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

function computeInputTokenUsd(usage, rates = REALTIME_TOKEN_RATES_PER_M) {
  const inTok = nnNum(usage.input_tokens);
  if (inTok === null) return null;
  const det = usage.input_token_details;
  if (!det || typeof det !== 'object') {
    const c = Math.min(inTok, nnNum(usage.cached_tokens) || 0);
    return ((inTok - c) * rates.audioIn + c * rates.audioInCached) / 1e6;
  }
  const cd = det.cached_tokens_details || {};
  const aIn = nnNum(det.audio_tokens) || 0, tIn = nnNum(det.text_tokens) || 0, iIn = nnNum(det.image_tokens) || 0;
  const ca = Math.min(aIn, nnNum(cd.audio_tokens) || 0), ct = Math.min(tIn, nnNum(cd.text_tokens) || 0), ci = Math.min(iIn, nnNum(cd.image_tokens) || 0);
  const uncachedRem = Math.max(0, inTok - aIn - tIn - iIn);
  return ((aIn - ca + uncachedRem) * rates.audioIn + (tIn - ct) * rates.textIn + (iIn - ci) * rates.imageIn
    + ca * rates.audioInCached + ct * rates.textInCached + ci * rates.imageInCached) / 1e6;
}

function realtimeResponseCostUsd(usage, model = OPENAI_VOICE_REALTIME) {
  const rates = ratesForRealtimeModel(model);
  if (!rates || !usage || typeof usage !== 'object') return null;
  const inUsd = computeInputTokenUsd(usage, rates), outTok = nnNum(usage.output_tokens);
  if (inUsd === null || outTok === null) return null;
  const od = usage.output_token_details;
  const outUsd = od && typeof od === 'object'
    ? ((nnNum(od.text_tokens) || 0) * rates.textOut + Math.max(0, outTok - (nnNum(od.text_tokens) || 0)) * rates.audioOut) / 1e6
    : (outTok * rates.audioOut) / 1e6;
  return Math.max(0, Math.ceil(((inUsd + outUsd) * 10000) - 1e-9)) / 10000;
}

function waitAtMost(promise, ms) { let timer; const bound = new Promise((r) => { timer = setTimeout(r, ms); timer.unref?.(); }); return Promise.race([promise, bound]).finally(() => clearTimeout(timer)); }

class OpenAIRealtimeAdapter {
  constructor({ apiKey, model = OPENAI_VOICE_REALTIME, voice = 'marin', socketFactory, onEvent }) {
    this.apiKey = apiKey; this.model = model; this.voice = voice; this.onEvent = onEvent; this.ws = null;
    this.socketFactory = socketFactory || ((url, headers) => new (require('ws'))(url, { headers }));
  }

  sendJson(payload) {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try { this.ws.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  connect({ instructions, tools, maxOutputTokens = MAX_RESPONSE_OUT_TOKENS }) {
    this.ws = this.socketFactory(`${OPENAI_REALTIME_BASE_URL}?model=${encodeURIComponent(this.model)}`, { Authorization: `Bearer ${this.apiKey}` });
    this.ws.on('open', () => {
      const sent = this.sendJson({
        type: 'session.update',
        session: {
          type: 'realtime', model: this.model, instructions, tools, tool_choice: 'auto', max_output_tokens: maxOutputTokens,
          audio: { input: { format: { type: 'audio/pcmu' }, turn_detection: { type: 'server_vad', threshold: 0.55, prefix_padding_ms: 350, silence_duration_ms: 850, create_response: false, interrupt_response: true } }, output: { format: { type: 'audio/pcmu' }, voice: this.voice } },
        },
      });
      this.onEvent({ type: 'transport_open', sent });
    });
    this.ws.on('message', (raw) => this.handleRawMessage(raw));
    this.ws.on('close', () => this.onEvent({ type: 'transport_closed' }));
    this.ws.on('error', (err) => this.onEvent({ type: 'transport_error', code: errCode(err) }));
  }

  handleRawMessage(raw) {
    let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    const handlers = {
      'session.updated': () => this.onEvent({ type: 'session_ready' }),
      'input_audio_buffer.speech_started': () => this.onEvent({ type: 'barge_in' }),
      'input_audio_buffer.speech_stopped': () => this.onEvent({ type: 'speech_stopped' }),
      'response.created': () => this.onEvent({ type: 'response_created', response: msg.response }),
      'response.output_audio.delta': () => { if (typeof msg.delta === 'string' && msg.delta) this.onEvent({ type: 'audio_delta', delta: msg.delta, itemId: msg.item_id || null, contentIndex: Number.isInteger(msg.content_index) ? msg.content_index : 0 }); },
      'response.output_audio_transcript.done': () => this.onEvent({ type: 'agent_transcript', text: String(msg.transcript || '').trim() }),
      'response.done': () => this.onEvent({ type: 'response_done', response: msg.response }),
      error: () => this.onEvent({ type: 'provider_error', code: errCode(msg.error || msg), rawCode: msg.error?.code || msg.code || null }),
    };
    const fn = handlers[msg.type]; if (fn) fn();
  }

  sendAudio(audio) { return this.sendJson({ type: 'input_audio_buffer.append', audio }); }
  sendToolOutput(callId, output) { return this.sendJson({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: String(output || '') } }); }
  requestResponse(maxOutputTokens) { return this.sendJson({ type: 'response.create', ...(maxOutputTokens ? { response: { max_output_tokens: maxOutputTokens } } : {}) }); }
  speakPhrase(text, maxOutputTokens) { return this.sendJson({ type: 'response.create', response: { ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}), tool_choice: 'none', instructions: `Say this once to the caller and nothing else: "${String(text || '').trim()}"` } }); }
  cancelResponse() { return this.sendJson({ type: 'response.cancel' }); }
  truncateItem(itemId, contentIndex, audioEndMs) { return this.sendJson({ type: 'conversation.item.truncate', item_id: itemId, content_index: contentIndex, audio_end_ms: Math.max(0, Math.floor(audioEndMs)) }); }
  triggerGreeting(greetingText, language = 'en', maxOutputTokens) {
    const langLabel = /^es/i.test(String(language || '')) ? 'Spanish' : 'English';
    return this.sendJson({ type: 'response.create', response: { ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}), instructions: `Greet the caller once in ${langLabel}: "${greetingText}" Then listen quietly.` } });
  }
  close() { if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } } }
}

class RealtimeV2Bridge {
  constructor(twilioWs, params = {}, deps = {}) {
    this.twilio = twilioWs; this.callSid = params.callSid; this.model = params.model || OPENAI_VOICE_REALTIME; this.rates = ratesForRealtimeModel(this.model); this.voice = params.voice || 'marin'; this.language = params.language || 'en';
    this.isProduction = params.mode === 'production'; this.sessionKey = params.sessionKey || null; this.sessionGeneration = params.sessionGeneration || null;
    this.reserveUsd = Number(params.reservedUsd) || PER_CALL_RESERVE_USD; this.spendGuardUsd = Math.max(0.05, this.reserveUsd - 0.08);
    this.deps = { now: () => Date.now(), apiKey: () => process.env.OPENAI_API_KEY || '', admit: admitReservation, db: () => require('../../models/db'), closeWaitMs: CLOSE_WAIT_MS, summaryWriteWaitMs: SUMMARY_WRITE_WAIT_MS, startupDeadlineMs: STARTUP_DEADLINE_MS, toolCloseWaitMs: TOOL_CLOSE_WAIT_MS, ...deps };
    this.adapter = null; this.streamSid = null; this.startSeen = false; this.admitted = false; this.admissionDone = false; this.ready = false; this.startSent = false; this.failed = false;
    this.hasInFlightResponse = false; this.activeResponseId = null; this.usageConfirmed = false; this.allResponsesPriced = true; this.spentTenThousandths = 0;
    this.speechActive = false; this.pendingResponseContinue = false; this.lastInputTokens = 0; this.unbilledAudioBytes = 0; this.inFlightAudioBytes = 0;
    this.ignoreInterruptedAudio = false; this.transferAnnouncementPending = false; this.incompleteRetries = 0; this.capturedLeadId = null; this.modelSummary = null; this.toPhone = null;
    this.billedResponseIds = new Set(); this.dispatchedCallIds = new Set(); this.interruptedItemIds = new Set(); this.pendingTools = new Set(); this.pendingMarks = new Map();
    this.markSeq = 0; this.activeItemId = null; this.activeContentIndex = 0; this.itemAudioSentMs = 0; this.itemAudioPlayedMs = 0;
    this.startedAt = this.deps.now(); this.turnIndex = 0; this.outboundGainDb = null; this.callerCtx = null; this.fromPhone = null;
    this.spokenAgentTurns = []; this.toolResults = []; this.openingAudio = []; this.writeOutcomes = { confirmedBookingAtTurn: null, confirmedRescheduleAtTurn: null, bookingPending: false };
    this.slotRefs = new Map(); this.slotRefsByKey = new Map(); this.visitRefs = new Map(); this.linkedAsks = new Map(); this.callerTurns = 0;
    this.bookedState = false; this.pendingBooked = false; this.rescheduledState = false; this.capturedState = false; this.callbackSuppressed = false; this.spamClassified = false; this.callbackPhone = null; this.transferDone = false; this.pendingHandoff = null;
    this.capTimer = null; this.startTimer = null; this.silenceTimer = null; this.disconnectTimer = null; this.transferTimer = null;
    this._closing = false; this._finalizing = null; this.admissionPromise = this.admitCall();
  }

  spentUsd() { return this.spentTenThousandths / 10000; }

  async admitCall() { try { this.admitted = await this.deps.admit(this.callSid); } catch { this.admitted = false; } finally { this.admissionDone = true; } return this.admitted; }
  start() {
    this.capTimer = setTimeout(() => { void this.finalize('max_duration_cap'); }, MAX_CALL_MS); this.capTimer.unref?.();
    this.startTimer = setTimeout(() => { if (!this.ready) { this.failed = true; void this.finalize('startup_timeout'); } }, this.deps.startupDeadlineMs); this.startTimer.unref?.();
    this.resetSilenceTimer();
    this.twilio.on('message', (raw) => this.onTwilioMessage(raw));
    this.twilio.on('close', () => { void this.finalize('twilio_closed'); });
    this.twilio.on('error', () => { this.failed = true; void this.finalize('twilio_error'); });
    return this;
  }

  resetSilenceTimer() { clearTimeout(this.silenceTimer); if (this._closing || this._finalizing || this.speechActive) return; this.silenceTimer = setTimeout(() => { void this.finalize('silence_timeout'); }, SILENCE_TIMEOUT_MS); this.silenceTimer.unref?.(); }
  toTwilio(payload) { if (!this.twilio || this.twilio.readyState !== WS_OPEN) return false; try { this.twilio.send(JSON.stringify(payload)); return true; } catch { return false; } }

  onTwilioMark(mark) {
    const entry = typeof mark?.name === 'string' ? this.pendingMarks.get(mark.name) : null;
    if (!entry) return;
    this.pendingMarks.delete(mark.name);
    if (entry.itemId && entry.itemId === this.activeItemId) this.itemAudioPlayedMs = Math.max(this.itemAudioPlayedMs, entry.playedMs);
    if (this.pendingHandoff && this.transferAnnouncementPending && !this.hasInFlightResponse && this.pendingMarks.size === 0) { clearTimeout(this.transferTimer); void this.finalize('transfer'); }
  }

  onTwilioMessage(raw) {
    let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'start') { void this.onTwilioStart(msg.start || {}); } else if (msg.event === 'media' && msg.media) { this.onTwilioMedia(msg.media); } else if (msg.event === 'mark') { this.onTwilioMark(msg.mark); } else if (msg.event === 'stop') { void this.finalize('twilio_stop'); }
  }
  async onTwilioStart(start) {
    if (this.startSeen || this._closing || this._finalizing) return;
    this.startSeen = true; const streamSid = typeof start.streamSid === 'string' ? start.streamSid.trim() : '';
    if (start.callSid !== this.callSid || !streamSid) { this.failed = true; void this.finalize('invalid_start'); return; }
    this.streamSid = streamSid; const ok = await this.admissionPromise;
    if (!ok || this._closing || this._finalizing) { this.failed = true; void this.finalize('not_admitted'); return; }
    await this.openProviderSession();
  }
  onTwilioMedia(media) {
    if (this._closing || this._finalizing || typeof media.payload !== 'string') return;
    if (media.track && media.track !== 'inbound') return;
    if (!this.ready) { if (this.openingAudio.length >= OPENING_AUDIO_MAX_FRAMES) this.openingAudio.shift(); this.openingAudio.push(media.payload); return; }
    this.unbilledAudioBytes += Math.floor((media.payload.length * 3) / 4); this.adapter?.sendAudio(media.payload);
  }

  async loadPreloadedContext() {
    const row = await this.deps.db()('call_log').where({ twilio_call_sid: this.callSid }).first('from_phone', 'to_phone').catch(() => null);
    this.fromPhone = row?.from_phone || null; this.toPhone = row?.to_phone || null;
    return preloadCallerContext(this.fromPhone || '', { callSid: this.callSid, sessionKey: this.sessionKey, sessionGeneration: this.sessionGeneration, practiceLine: !this.isProduction })
      .catch(() => ({ officeOpen: null, callerVerified: false, attested: false, customerTier: 'none', customer: null, lines: [] }));
  }

  async openProviderSession() {
    const apiKey = this.deps.apiKey();
    if (!apiKey || !this.rates) { this.failed = true; void this.finalize(apiKey ? 'unpriced_model' : 'no_api_key'); return; }
    this.callerCtx = await this.loadPreloadedContext();
    if (this._closing || this._finalizing) return;
    const allowlistEnabled = this.isProduction && Boolean(require('../../config/feature-gates').voiceAiAllowlistBookingLive());
    const instructions = buildRealtimeV2Instructions({ officeOpen: this.callerCtx.officeOpen, callerContextLines: this.callerCtx.lines, allowlistEnabled });
    const tools = activeRealtimeV2Tools({ officeOpen: this.callerCtx.officeOpen, practiceLine: !this.isProduction });
    const factory = this.deps.adapterFactory || ((opts) => new OpenAIRealtimeAdapter(opts));
    this.adapter = factory({ apiKey, model: this.model, voice: this.voice, socketFactory: this.deps.openaiSocketFactory, onEvent: (ev) => this.onProviderEvent(ev) });
    const budget = this.nextResponseTokenBudget() || MAX_RESPONSE_OUT_TOKENS;
    try { this.adapter.connect({ instructions, tools, maxOutputTokens: budget }); }
    catch { this.failed = true; void this.finalize('adapter_connect_failed'); }
  }

  nextResponseTokenBudget() {
    const r = this.rates, remainingUsd = this.reserveUsd - this.spentUsd();
    if (!r || remainingUsd <= 0 || this.spentUsd() >= this.spendGuardUsd) return null;
    const newAudioTok = Math.ceil((this.unbilledAudioBytes + this.inFlightAudioBytes) / 800);
    const estInputUsd = ((this.lastInputTokens * r.audioIn) + ((this.lastInputTokens === 0 ? 2500 * r.textIn : 0) + (newAudioTok + 800) * r.audioIn)) / 1e6;
    const maxOut = Math.min(MAX_RESPONSE_OUT_TOKENS, Math.floor(((remainingUsd - estInputUsd) * 1e6) / r.audioOut));
    return maxOut >= MIN_RESPONSE_OUT_TOKENS ? maxOut : null;
  }

  triggerBudgetCutoff(reason = 'budget_cap') {
    if (reason === 'unpriceable_usage' || this.classifyCloseState() === 'no_action') this.failed = true;
    void this.finalize(reason);
  }

  isActive() { return !this._closing && !this._finalizing && !this.pendingHandoff; }
  tryStartNextResponse() {
    if (!this.isActive() || this.hasInFlightResponse || this.speechActive || this.pendingTools.size > 0) return;
    const budget = this.nextResponseTokenBudget();
    if (!budget) { this.triggerBudgetCutoff('budget_cap'); return; }
    this.pendingResponseContinue = false; this.inFlightAudioBytes = this.unbilledAudioBytes; this.unbilledAudioBytes = 0;
    if (this.adapter?.requestResponse(budget) === true) this.hasInFlightResponse = true;
  }

  handleBargeIn() {
    this.speechActive = true; this.ignoreInterruptedAudio = true; clearTimeout(this.silenceTimer);
    if (this.hasInFlightResponse) this.adapter?.cancelResponse?.();
    if (this.streamSid) this.toTwilio({ event: 'clear', streamSid: this.streamSid });
    if (this.activeItemId && this.itemAudioSentMs - this.itemAudioPlayedMs > LAST_WORD_MS) questionCut(this.linkedAsks, this.callerTurns);
    if (this.activeItemId) { this.interruptedItemIds.add(this.activeItemId); if (this.itemAudioSentMs > this.itemAudioPlayedMs) this.adapter?.truncateItem(this.activeItemId, this.activeContentIndex, this.itemAudioPlayedMs); }
    this.activeItemId = null; this.pendingMarks.clear();
  }

  handleSpeechStopped() { this.speechActive = false; this.pendingResponseContinue = true; this.resetSilenceTimer(); this.tryStartNextResponse(); }

  accountResponseUsage(resp) {
    if (!resp || (resp.id && this.billedResponseIds.has(resp.id))) return true;
    if (resp.id) this.billedResponseIds.add(resp.id);
    const cost = realtimeResponseCostUsd(resp.usage, this.model);
    if (cost === null) { this.allResponsesPriced = false; this.triggerBudgetCutoff('unpriceable_usage'); return false; }
    this.usageConfirmed = true; this.inFlightAudioBytes = 0;
    this.lastInputTokens = nnNum(resp.usage?.input_tokens) || this.lastInputTokens;
    this.spentTenThousandths += Math.round(cost * 10000);
    return true;
  }

  async runResponseTools(output) {
    const calls = Array.isArray(output) ? output.filter((it) => it && it.type === 'function_call' && it.call_id && !this.dispatchedCallIds.has(it.call_id)) : [];
    if (!calls.length) return;
    this.resetSilenceTimer();
    for (const item of calls) {
      if (!this.isActive()) break;
      this.dispatchedCallIds.add(item.call_id);
      const p = this.executeSingleToolCall(item);
      this.pendingTools.add(p);
      await p.finally(() => this.pendingTools.delete(p));
    }
    if (this.isActive()) this.pendingResponseContinue = true;
  }

  async onResponseDone(resp) {
    const rid = resp && resp.id;
    if (rid && this.billedResponseIds.has(rid)) return;
    if (!this.activeResponseId || !rid || rid === this.activeResponseId) { this.hasInFlightResponse = false; this.activeResponseId = null; }
    if (!this.accountResponseUsage(resp)) return;
    const st = resp ? resp.status : '';
    if (st === 'failed') { this.failed = true; void this.finalize('response_failed'); return; }
    if (st === 'incomplete') {
      if (this.incompleteRetries >= 1 || !this.nextResponseTokenBudget()) { this.triggerBudgetCutoff('response_incomplete'); return; }
      this.incompleteRetries += 1; this.pendingResponseContinue = true;
    }
    if (this.pendingHandoff && this.transferAnnouncementPending && !this.pendingMarks.size) { clearTimeout(this.transferTimer); void this.finalize('transfer'); return; }
    if (st === 'completed') { this.incompleteRetries = 0; if (this.isActive()) await this.runResponseTools(resp.output); }
    if (!this.nextResponseTokenBudget()) { this.triggerBudgetCutoff('budget_cap'); return; }
    if (this.pendingResponseContinue) this.tryStartNextResponse();
  }

  onSessionReady() {
    this.ready = true; clearTimeout(this.startTimer); this.resetSilenceTimer();
    for (const f of this.openingAudio) { this.unbilledAudioBytes += Math.floor((f.length * 3) / 4); this.adapter?.sendAudio(f); }
    this.openingAudio = [];
    const budget = this.nextResponseTokenBudget();
    if (!budget) { this.triggerBudgetCutoff('budget_cap'); return; }
    this.inFlightAudioBytes = this.unbilledAudioBytes; this.unbilledAudioBytes = 0;
    if (this.adapter.triggerGreeting(defaultV2Greeting(this.language, new Date(this.deps.now())), this.language, budget) === true) this.hasInFlightResponse = true;
  }

  onProviderEvent(ev) {
    if (this._closing || this._finalizing || !ev) return;
    const map = {
      transport_open: () => { if (ev.sent) this.startSent = true; },
      session_ready: () => this.onSessionReady(),
      barge_in: () => this.handleBargeIn(),
      speech_stopped: () => { this.callerTurns += 1; this.handleSpeechStopped(); },
      response_created: () => {
        this.hasInFlightResponse = true; this.activeResponseId = ev.response?.id || this.activeResponseId;
        if (this.speechActive) { this.ignoreInterruptedAudio = true; this.adapter?.cancelResponse?.(); } else { this.ignoreInterruptedAudio = false; }
      },
      audio_delta: () => this.forwardModelAudio(ev.delta, ev.itemId, ev.contentIndex),
      agent_transcript: () => { if (ev.text) { this.turnIndex += 1; this.spokenAgentTurns.push(ev.text); (this.speechActive ? questionCut : questionSaid)(this.linkedAsks, this.callerTurns); this.resetSilenceTimer(); } },
      response_done: () => { void this.onResponseDone(ev.response); },
      provider_error: () => { if (ev.rawCode !== 'response_cancel_not_active') this.scheduleDisconnectFallback(ev.type); },
      transport_closed: () => this.scheduleDisconnectFallback(ev.type),
      transport_error: () => this.scheduleDisconnectFallback(ev.type),
    };
    const fn = map[ev.type]; if (fn) fn();
  }

  forwardModelAudio(delta, itemId = null, contentIndex = 0) {
    if (!this.streamSid || this.ignoreInterruptedAudio || (itemId && this.interruptedItemIds.has(itemId))) return;
    if (itemId && itemId !== this.activeItemId) {
      this.activeItemId = itemId; this.activeContentIndex = contentIndex; this.itemAudioSentMs = 0; this.itemAudioPlayedMs = 0; this.pendingMarks.clear();
    }
    const rawBuf = Buffer.from(delta, 'base64');
    this.itemAudioSentMs += Math.round(rawBuf.length / 8);
    const opt = optimizeOutboundAudioFrame(rawBuf, delta, this.outboundGainDb);
    this.outboundGainDb = opt.gainDb;
    this.toTwilio({ event: 'media', streamSid: this.streamSid, media: { payload: opt.payload } });
    this.markSeq += 1;
    const markName = `v2_${this.markSeq}`;
    if (this.pendingMarks.size >= PENDING_MARKS_MAX) this.pendingMarks.delete(this.pendingMarks.keys().next().value);
    this.pendingMarks.set(markName, { itemId: this.activeItemId, playedMs: this.itemAudioSentMs });
    this.toTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name: markName } });
    this.resetSilenceTimer();
  }

  scheduleDisconnectFallback(reason) {
    if (this.pendingHandoff || this._closing || this._finalizing || this.disconnectTimer) return;
    if (this.classifyCloseState() === 'no_action') this.failed = true;
    const delayMs = Number.isFinite(this.deps.disconnectFallbackMs) ? Math.min(DISCONNECT_FALLBACK_MS, this.deps.disconnectFallbackMs) : 0;
    this.disconnectTimer = setTimeout(() => { void this.finalize(reason || 'openai_disconnected'); }, delayMs);
    this.disconnectTimer.unref?.();
  }

  rememberSlotOffer(slot, offerContext) {
    const rawTime = String(slot?.start_time || slot?.startTime24 || slot?.start || '').slice(0, 5);
    const startMinutes = Number.isFinite(slot?.startMinutes) ? slot.startMinutes : require('./relay-booking').parseTimeToMinutes(rawTime);
    if (!slot?.date || !Number.isFinite(startMinutes)) return null;
    const key = `${slot.date}@${startMinutes}`, oc = offerContext || {};
    const ctx = { date: slot.date, startMinutes, lat: oc.lat, lng: oc.lng, duration: oc.duration || null, timeOfDay: oc.timeOfDay || 'any', expandOpenDays: Boolean(oc.expandOpenDays), ...(oc.accountCustomerId ? { accountCustomerId: oc.accountCustomerId } : {}) };
    const existing = this.slotRefsByKey.get(key);
    if (existing) { this.slotRefs.set(existing, ctx); return existing; }
    const ref = `S${this.slotRefs.size + 1}`; this.slotRefs.set(ref, ctx); this.slotRefsByKey.set(key, ref); return ref;
  }
  revokeSlotOwnership() { for (const [k, v] of this.slotRefs.entries()) { if (v?.accountCustomerId) { const { accountCustomerId: _o, ...rest } = v; this.slotRefs.set(k, rest); } } }

  buildToolCtx(state) {
    const db = this.deps.db();
    const fence = (q) => (this.isProduction && this.sessionKey ? require('./relay-segments').closeFenceSql(q, this.sessionGeneration, this.sessionKey) : q);
    const { RELAY_TERMINAL_OUTCOMES } = require('./relay-protocol'), relayTransfer = require('./relay-transfer');
    const owner = this.isProduction && this.sessionKey ? { owner: this.sessionKey } : {};
    return {
      db, callSid: this.callSid, from: this.fromPhone || this.callerCtx?.customer?.phone || null, to: this.toPhone || null, language: this.language, sessionKey: this.sessionKey, sessionGeneration: this.sessionGeneration,
      callerVerified: Boolean(this.callerCtx?.callerVerified), attested: Boolean(this.callerCtx?.attested), callerAttested: Boolean(this.callerCtx?.attested),
      customerTier: this.callerCtx?.customerTier || 'none', customer: this.callerCtx?.customer || null, customerId: this.callerCtx?.customer?.id || null,
      sandbox: !this.isProduction, practiceLine: !this.isProduction,
      officeOpenNow: () => (!this.isProduction ? null : (this.callerCtx?.officeHours ? require('./relay-context').isOfficeOpenAt(this.callerCtx.officeHours, new Date(this.deps.now())) : (this.callerCtx?.officeOpen ?? null))),
      leadId: () => this.capturedLeadId, noteLeadId: (id) => { if (id) this.capturedLeadId = id; },
      rememberSlot: (slot, offerCtx) => this.rememberSlotOffer(slot, offerCtx),
      resolveSlotRef: (k) => this.slotRefs.get(String(k || '').trim().toUpperCase()) || null, revokeAccountSlots: () => this.revokeSlotOwnership(),
      rememberVisit: (v) => { const k = `V${this.visitRefs.size + 1}`; this.visitRefs.set(k, v); return k; },
      resolveVisitRef: (k) => this.visitRefs.get(String(k || '').trim().toUpperCase()) || null,
      linkedAsks: this.linkedAsks, callerTurns: this.callerTurns,
      bookingRequested: () => this.bookedState || this.pendingBooked,
      markBookingRequested: (_id, info = {}) => {
        if (info.confirmed === true) { this.bookedState = true; this.writeOutcomes.confirmedBookingAtTurn = this.turnIndex; state.confirmed = true; state.status = 'ok'; }
        else { this.pendingBooked = true; this.writeOutcomes.bookingPending = true; state.confirmed = false; state.status = 'pending'; }
      },
      markRescheduled: (_id, info = {}) => {
        if (info.confirmed === true) { this.rescheduledState = true; this.writeOutcomes.confirmedRescheduleAtTurn = this.turnIndex; state.confirmed = true; state.status = 'ok'; }
      },
      markCaptured: () => { this.capturedState = true; }, noteCallSummary: (s) => { const v = String(s == null ? '' : s).trim(); if (v) this.modelSummary = v; }, transferRequested: () => this.transferDone, markTransferRequested: () => { this.transferDone = true; },
      handoffFacts: () => ({ verificationTier: this.callerCtx?.callerVerified ? (this.callerCtx?.customerTier === 'full' ? 'full' : 'redacted') : 'unverified', callerAttested: Boolean(this.callerCtx?.attested), from: this.fromPhone || this.callerCtx?.customer?.phone || null, language: this.language, customerId: this.callerCtx?.customer?.id || null, turnCount: this.turnIndex, tools: this.toolResults }),
      writeHandoff: (packet) => relayTransfer.writeHandoffPacket(db, { callSid: this.callSid, packet, fence, terminal: RELAY_TERMINAL_OUTCOMES }),
      writeMinimalHandoff: (packet) => relayTransfer.writeHandoffPacket(db, { callSid: this.callSid, packet, fence, terminal: RELAY_TERMINAL_OUTCOMES }),
      revertHandoff: (attempt) => relayTransfer.revertHandoffPacket(db, { callSid: this.callSid, attempt, fence }),
      sessionEnded: () => Boolean(this._closing || this._finalizing),
      say: (text) => { const budget = this.nextResponseTokenBudget(); if (!text || !budget) return; this.transferAnnouncementPending = true; this.inFlightAudioBytes = this.unbilledAudioBytes; this.unbilledAudioBytes = 0; if (this.adapter?.speakPhrase?.(text, budget) === true) this.hasInFlightResponse = true; },
      endForTransfer: () => { this.pendingHandoff = { reason: 'transfer', language: this.language, ...owner }; state.confirmed = true; state.status = 'ok'; this.transferTimer = setTimeout(() => { void this.finalize('transfer'); }, this.transferAnnouncementPending ? 2500 : TRANSFER_DRAIN_MS); this.transferTimer.unref?.(); return true; },
    };
  }

  async executeSingleToolCall(item) {
    let args = {};
    if (item.arguments) {
      try { args = JSON.parse(String(item.arguments)); } catch { args = null; }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        const msg = 'Invalid JSON arguments provided; verify parameters and try again.';
        this.toolResults.push({ name: item.name, ok: false, text: msg, atTurn: this.turnIndex, confirmed: false, status: 'error' });
        this.adapter?.sendToolOutput(item.call_id, msg); return;
      }
    }
    const state = { confirmed: !['book_visit', 'reschedule_visit', 'transfer_to_office'].includes(item.name), status: 'ok' }, cbMod = require('./realtime-v2-callbacks');
    const validPhone = ['log_callback', 'book_visit'].includes(item.name) ? cbMod.normalizeCallbackPhone(args.callback_phone) : null;
    if (validPhone) this.callbackPhone = validPhone;
    if (item.name === 'log_callback') { if (String(args.lead_quality || '').trim().toLowerCase() === 'spam') this.spamClassified = true; if (cbMod.isPhoneCallbackSuppressed(args)) this.callbackSuppressed = true; }
    const ctx = this.buildToolCtx(state);
    const text = await executeRealtimeV2Tool(item.name, args, ctx), ok = ctx.toolFailed !== true;
    const finalStatus = !ok ? 'error' : (!state.confirmed && state.status !== 'pending' && ['book_visit', 'reschedule_visit', 'transfer_to_office'].includes(item.name) ? 'refused' : state.status);
    this.toolResults.push({ name: item.name, ok, text, atTurn: this.turnIndex, confirmed: ok && state.confirmed, status: finalStatus });
    this.adapter?.sendToolOutput(item.call_id, text);
  }

  classifyCloseState() { return this.pendingHandoff?.reason === 'transfer' ? 'transferred' : (this.bookedState || this.rescheduledState ? 'booked' : (this.capturedState || this.pendingBooked ? 'callback_owed' : 'no_action')); }
  async settleLedger(costUsd) {
    try { await this.deps.db()('voice_gpt_live_ledger').where({ call_sid: this.callSid }).update({ cost_usd: costUsd, settled_at: new Date() }); }
    catch (err) { logger.warn(`[voice-v2] ledger settle failed callSid=${this.callSid} code=${errCode(err)}`); }
  }
  buildCloseSummary(reason) {
    const settled = !this.startSent || (this.usageConfirmed && this.allResponsesPriced && !this.hasInFlightResponse);
    const costUsd = !this.startSent ? 0 : this.spentUsd();
    const audit = auditRealtimeTranscript({ spokenAgentTurns: this.spokenAgentTurns, toolResults: this.toolResults, writeOutcomes: this.writeOutcomes, now: new Date(this.deps.now()) });
    const st = this.classifyCloseState();
    const cbMeta = require('./realtime-v2-callbacks').buildBridgeCallbackMeta({
      isProduction: this.isProduction, ready: this.ready, callbackSuppressed: this.callbackSuppressed, spamClassified: this.spamClassified,
      pendingBooked: this.pendingBooked, closeState: st, fromPhone: this.fromPhone, callbackPhone: this.callbackPhone,
    });
    return { summary: {
      engine: 'realtime_v2', model: this.model, voice: this.voice, close_state: st, close_reason: reason,
      turns: this.turnIndex, usage_seconds: Math.max(0, Math.round((this.deps.now() - this.startedAt) / 1000)),
      usage_confirmed: settled && this.usageConfirmed, ...(settled ? { cost_usd: costUsd } : {}),
      audit_violation_count: audit.violations.length, failed: this.failed, ...cbMeta,
    }, settled, costUsd: settled ? costUsd : null };
  }

  async writeSummary(reason, summary) {
    if (!this.admitted) return;
    const db = this.deps.db(), { RELAY_TERMINAL_OUTCOMES } = require('./relay-protocol');
    const metaSql = this.isProduction && this.pendingHandoff
      ? db.raw("jsonb_set(jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb) || ?::jsonb, true), '{gpt_live_handoff}', ?::jsonb, true)", [JSON.stringify(summary), JSON.stringify(this.pendingHandoff)])
      : db.raw("jsonb_set(COALESCE(metadata, '{}'::jsonb), '{gpt_live}', COALESCE(metadata->'gpt_live', '{}'::jsonb) || ?::jsonb, true)", [JSON.stringify(summary)]);
    const ph = RELAY_TERMINAL_OUTCOMES.map(() => '?').join(', ');
    const markAiHandled = this.isProduction && this.ready && !this.failed && !this.pendingHandoff && this.classifyCloseState() !== 'transferred';
    const summaryPatch = this.modelSummary ? { call_summary: require('./relay-transcript').buildCallSummary({ modelSummary: this.modelSummary }) } : {};
    const outcomePatch = markAiHandled ? {
      call_outcome: db.raw(`CASE WHEN call_outcome IS NULL OR call_outcome NOT IN (${ph}) THEN ? ELSE call_outcome END`, [...RELAY_TERMINAL_OUTCOMES, 'ai_handled']),
      answered_by: db.raw(`CASE WHEN call_outcome IN (${ph}) THEN answered_by ELSE 'ai_agent' END`, [...RELAY_TERMINAL_OUTCOMES]),
    } : {};
    const q = db('call_log').where({ twilio_call_sid: this.callSid });
    if (this.isProduction && this.sessionKey && typeof q.whereRaw === 'function') require('./relay-segments').closeFenceSql(q, this.sessionGeneration, this.sessionKey);
    await q.update({ metadata: metaSql, ...summaryPatch, ...outcomePatch, updated_at: new Date() }).catch((err) => logger.warn(`[voice-v2] call_log summary failed: ${errCode(err)}`));
  }

  async finalize(reason) {
    if (this._finalizing) return this._finalizing;
    this._closing = true;
    this._finalizing = (async () => {
      try {
        clearTimeout(this.capTimer); clearTimeout(this.startTimer); clearTimeout(this.silenceTimer); clearTimeout(this.disconnectTimer); clearTimeout(this.transferTimer);
        if (!this.ready && !['twilio_stop', 'twilio_closed'].includes(reason)) this.failed = true;
        if (reason === 'budget_cap' && this.classifyCloseState() === 'no_action') this.failed = true;
        this.adapter?.close();
        await waitAtMost(this.admissionPromise, this.deps.closeWaitMs);
        if (!this.admissionDone) { void this.admissionPromise.then((ok) => (ok ? this.settleLedger(0) : null)); }
        const allTools = this.pendingTools.size > 0 ? Promise.allSettled([...this.pendingTools]) : null;
        if (allTools) await waitAtMost(allTools, this.deps.toolCloseWaitMs);
        const { summary, settled, costUsd } = this.buildCloseSummary(reason);
        if (this.admitted && settled) await waitAtMost(this.settleLedger(costUsd), this.deps.summaryWriteWaitMs);
        await waitAtMost(this.writeSummary(reason, summary), this.deps.summaryWriteWaitMs);
        if (allTools && this.pendingTools.size > 0) void allTools.then(() => this.writeSummary(reason, this.buildCloseSummary(reason).summary));
        return summary;
      } finally {
        try { if (this.twilio && this.twilio.readyState === WS_OPEN) this.twilio.close(); } catch { /* ignore */ }
      }
    })();
    return this._finalizing;
  }
}

function runRealtimeV2Bridge(twilioWs, params, deps) { return new RealtimeV2Bridge(twilioWs, params, deps).start(); }
module.exports = { OpenAIRealtimeAdapter, RealtimeV2Bridge, runRealtimeV2Bridge, realtimeResponseCostUsd, REALTIME_TOKEN_RATES_PER_M, MAX_CALL_MS, SILENCE_TIMEOUT_MS, STARTUP_DEADLINE_MS, DISCONNECT_FALLBACK_MS };
