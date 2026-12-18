'use strict';

/**
 * PCI-safe recovery for call recordings paused by GATE_CALL_RECORDING_CARD_PAUSE.
 * Locks call_live_utterances + call_log FOR UPDATE; requires terminal call evidence + grace;
 * fails closed on quarantine, pan_masked, live pan_detected, or card-detail speech.
 */

const logger = require('./logger');
const { scrubPansDetailed } = require('../utils/pan-scrub');

const CARD_PAUSE_BLOCK_HEADER = '[Live transcript during recording pause]';
const CARD_PAUSE_TRIAGE_FLAG = 'card_pause_recording_truncated';
const PAUSE_START_SLACK_MS = 5000;
const PAUSE_END_SLACK_MS = 5000;
const LIVE_SETTLE_GRACE_MS = 15000;
const MAX_STORED_WINDOWS = 10;
const MAX_CONSECUTIVE_FILLERS = 3;
const TERMINAL_CALL_STATUSES = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);
const ONE_DIGIT_WORDS = new Set(['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']);
const TWO_DIGIT_WORDS = new Set(['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']);
const OH_WORDS = new Set(['oh', 'o']);
const CONNECTOR_WORDS = new Set(['and', 'slash', 'dash', 'over', 'point']);
const FILLER_WORDS = new Set(['uh', 'um', 'erm', 'hmm', 'mm', 'mhm', 'mmhmm', 'ah', 'er', 'wait', 'hold', 'like', 'okay', 'ok', 'yeah', 'yes', 'yep', 'sorry', 'then', 'next']);
const CARD_DETAIL_CUE_RE = /\b(?:cvv|cvc|cid|csc|security\s+code|code\s+on\s+the\s+back|digits?\s+on\s+the\s+back|three[- ]?digit|four[- ]?digit|back\s+of\s+(?:the\s+)?card|expir(?:ation|es|y)|exp\s+date|valid\s+thru|card\s+numbers?|card\s+ending|card\s+starts|last\s+four|routing\s+number|account\s+number|billing\s+zip)\b/i;
const CARD_BRAND_NUM_RE = /\b(?:visa|mastercard|amex|american\s+express|discover)\b[^.?!]{0,40}(?:\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|oh|double|triple)\b)/i;
const ANY_NUM_TOKEN_RE = /\d|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|oh|double|triple)\b/i;
function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try { const p = JSON.parse(value); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; }
}
const parseMs = (v) => { const ms = v == null ? NaN : (v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : Date.parse(v))); return Number.isFinite(ms) ? ms : null; };
function stripCardPauseSupplement(text) {
  const raw = String(text || '');
  const idx = raw.indexOf(`\n\n${CARD_PAUSE_BLOCK_HEADER}\n`);
  if (idx >= 0) return raw.slice(0, idx);
  const soloIdx = raw.indexOf(CARD_PAUSE_BLOCK_HEADER);
  return soloIdx >= 0 ? raw.slice(0, soloIdx).trimEnd() : raw;
}

const existingWindows = (s) => (Array.isArray(s?.windows) ? s.windows.map((w) => ({ ...w }))
  : (s?.paused_at ? [{ paused_at: s.paused_at, resume_due_at: s.resume_due_at || null, resumed_at: s.resumed_at || null }] : []));
function appendPauseWindow(state, pausedAtIso, resumeDueIso) {
  const next = existingWindows(state);
  next.push({ paused_at: pausedAtIso, resume_due_at: resumeDueIso, resumed_at: null });
  return { first_paused_at: state?.first_paused_at || pausedAtIso, windows: next.slice(-MAX_STORED_WINDOWS) };
}
function extendPauseWindow(state, resumeDueIso) {
  const next = existingWindows(state);
  if (next.length) next[next.length - 1].resume_due_at = resumeDueIso;
  return { first_paused_at: state?.first_paused_at || state?.paused_at || null, windows: next.slice(-MAX_STORED_WINDOWS) };
}
function closePauseWindow(state, resumedAtIso, { terminalEnd = false } = {}) {
  const next = existingWindows(state);
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (!next[i].resumed_at) { next[i].resumed_at = resumedAtIso; if (terminalEnd) next[i].terminal_end = true; break; }
  }
  return { ...(state?.first_paused_at ? { first_paused_at: state.first_paused_at } : {}), windows: next.slice(-MAX_STORED_WINDOWS) };
}
function dropUnlandedFirstPauseWindow(state) {
  const next = existingWindows(state);
  if (next.length && !next[next.length - 1].resumed_at) next.pop();
  return { first_paused_at: next[0]?.paused_at || null, windows: next, pauses: Math.max(0, (Number(state?.pauses) || 1) - 1) };
}
function hasCardPauseFired(cardPause) {
  if (!cardPause || typeof cardPause !== 'object') return false;
  if (Array.isArray(cardPause.windows)) return cardPause.windows.some((w) => w && w.paused_at);
  return Boolean(cardPause.first_paused_at || cardPause.paused_at || Number(cardPause.pauses) > 0);
}
function settledTerminalEndMs(call, meta) {
  const endedStampMs = parseMs(meta?.ended_at);
  if (endedStampMs != null) return endedStampMs;
  const status = String(call?.status || '').toLowerCase();
  const durSec = Math.max(Number(call?.duration_seconds) || 0, Number(call?.recording_duration_seconds) || 0);
  const startedMs = parseMs(call?.created_at);
  return TERMINAL_CALL_STATUSES.has(status) && startedMs != null && durSec > 0 ? startedMs + durSec * 1000 : null;
}
function windowBounds(win, { callEndedAtMs, terminalEndCode }) {
  const pausedMs = parseMs(win?.paused_at);
  if (pausedMs == null) return null;
  const resumedMs = parseMs(win?.resumed_at);
  const dueMs = parseMs(win?.resume_due_at);
  const endedWhilePaused = resumedMs == null || terminalEndCode || (callEndedAtMs != null && resumedMs > callEndedAtMs + 1000);
  if (endedWhilePaused) return { pausedMs, actualEndMs: Infinity, startMs: pausedMs - PAUSE_START_SLACK_MS, endMs: Infinity };
  const endAnchor = dueMs != null ? Math.max(resumedMs, Math.min(dueMs, resumedMs + PAUSE_END_SLACK_MS)) : resumedMs;
  return { pausedMs, actualEndMs: resumedMs, startMs: pausedMs - PAUSE_START_SLACK_MS, endMs: endAnchor + PAUSE_END_SLACK_MS };
}
function extractPauseWindows(cardPause, callEndedAtMs = null) {
  if (!hasCardPauseFired(cardPause)) return [];
  const hasArray = Array.isArray(cardPause.windows);
  const legacyTerminal = !hasArray && String(cardPause.last_error_code || '') === '21220';
  const rawList = hasArray
    ? cardPause.windows
    : [{ paused_at: cardPause.first_paused_at || cardPause.paused_at, resume_due_at: cardPause.resume_due_at || null, resumed_at: cardPause.resumed_at || null }];
  return rawList.map((w, i) => windowBounds(w, { callEndedAtMs, terminalEndCode: Boolean(w?.terminal_end) || (legacyTerminal && i === rawList.length - 1) })).filter(Boolean);
}

function classifyNumberToken(rawWord) {
  const lower = rawWord.toLowerCase();
  if (/^\d+$/.test(lower)) return { kind: 'num', digits: lower.length };
  if (ONE_DIGIT_WORDS.has(lower)) return { kind: 'num', digits: 1 };
  if (TWO_DIGIT_WORDS.has(lower)) return { kind: 'num', digits: 2 };
  if (OH_WORDS.has(lower)) return { kind: 'oh', digits: 1 };
  if (lower === 'double') return { kind: 'mult', mult: 2 };
  if (lower === 'triple') return { kind: 'mult', mult: 3 };
  if (lower === 'hundred') return { kind: 'hundred', digits: 2 };
  if (CONNECTOR_WORDS.has(lower)) return { kind: 'conn', digits: 0 };
  return FILLER_WORDS.has(lower) ? { kind: 'filler', digits: 0 } : null;
}

function tokenizeWords(text, rowIdx = 0) {
  const tokens = [];
  const re = /[A-Za-z]+|\d+/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const start = m.index;
    const word = m[0];
    const isClockMin = /^\d{2}$/.test(word) && start >= 2 && text[start - 1] === ':' && /\d/.test(text[start - 2]) && !/\d/.test(text[start + 2] || '');
    tokens.push({ rowIdx, word, start, end: start + word.length, info: isClockMin ? null : classifyNumberToken(word) });
  }
  return tokens;
}

const gapAllowsJoin = (text, prevEnd, nextStart) => /^[\s,./:;!?'"()\-—–…]*$/.test(text.slice(prevEnd, nextStart));
const canJoinTokens = (prev, cur, texts) => prev.rowIdx !== cur.rowIdx || gapAllowsJoin(texts[cur.rowIdx], prev.end, cur.start);
const canApplyMultiplier = (tokens, idx, texts) => Boolean(tokens[idx + 1] && canJoinTokens(tokens[idx], tokens[idx + 1], texts) && ['num', 'oh'].includes(tokens[idx + 1].info?.kind));

function stepNumberRun(tokens, idx, state, texts) {
  const { info } = tokens[idx];
  if (!info) return 0;
  if (info.kind === 'mult') {
    if (!canApplyMultiplier(tokens, idx, texts)) return 0;
    state.totalDigits += info.mult * tokens[idx + 1].info.digits;
    state.hasRealNum = true; state.lastNumIdx = idx + 1; state.fillers = 0;
    return 2;
  }
  if (info.kind === 'filler') {
    if (state.lastNumIdx < 0 || state.fillers >= MAX_CONSECUTIVE_FILLERS) return 0;
    state.fillers += 1;
    return 1;
  }
  if (info.kind === 'conn' || info.kind === 'hundred') {
    if (state.lastNumIdx < 0) return 0;
    state.totalDigits += info.digits;
    if (info.kind === 'hundred') { state.lastNumIdx = idx; state.fillers = 0; }
    return 1;
  }
  state.totalDigits += info.digits;
  if (info.kind === 'num') state.hasRealNum = true;
  state.lastNumIdx = idx; state.fillers = 0;
  return 1;
}

function consumeNumberRun(tokens, startIdx, texts) {
  const state = { totalDigits: 0, hasRealNum: false, lastNumIdx: -1, fillers: 0 };
  for (let idx = startIdx; idx < tokens.length;) {
    if (idx > startIdx && !canJoinTokens(tokens[idx - 1], tokens[idx], texts)) break;
    const step = stepNumberRun(tokens, idx, state, texts);
    if (!step) break;
    idx += step;
  }
  return state;
}
function recordTokenSpans(spansByRow, tokens, start, end) {
  for (let j = start; j <= end; j += 1) {
    const tok = tokens[j];
    if (tok.info?.kind === 'filler' && tok.rowIdx !== tokens[start].rowIdx) continue;
    if (!spansByRow.has(tok.rowIdx)) spansByRow.set(tok.rowIdx, []);
    spansByRow.get(tok.rowIdx).push({ start: tok.start, end: tok.end });
  }
}
function findRedactionSpans(tokens, texts) {
  const spansByRow = new Map();
  for (let i = 0; i < tokens.length;) {
    const k = tokens[i].info?.kind;
    if (!k || k === 'conn' || k === 'hundred' || k === 'filler') { i += 1; continue; }
    const run = consumeNumberRun(tokens, i, texts);
    if (run.hasRealNum && run.totalDigits >= 3 && run.lastNumIdx >= i) { recordTokenSpans(spansByRow, tokens, i, run.lastNumIdx); i = run.lastNumIdx + 1; }
    else i += 1;
  }
  return spansByRow;
}
function applySpansToText(text, spans) {
  if (!spans || !spans.length) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    if (sorted[i].start <= prev.end || gapAllowsJoin(text, prev.end, sorted[i].start)) prev.end = Math.max(prev.end, sorted[i].end);
    else merged.push({ ...sorted[i] });
  }
  let out = ''; let cursor = 0;
  for (const s of merged) { out += `${text.slice(cursor, s.start)}[redacted]`; cursor = s.end; }
  return out + text.slice(cursor);
}
function scrubPausedSupplementText(rawText) {
  const input = String(rawText || '');
  if (!input.trim()) return '';
  let scrubbed = scrubPansDetailed(input).text.replace(/(?<!\d:)\b\d(?:[\s./,-]*\d){2,}\b/g, '[redacted]');
  scrubbed = applySpansToText(scrubbed, findRedactionSpans(tokenizeWords(scrubbed, 0), [scrubbed]).get(0));
  return scrubbed.replace(/(?:\[redacted\]\s*){2,}/g, '[redacted] ').trim();
}
function hasInterruptedCodeReading(rawText) {
  const cleaned = scrubPausedSupplementText(rawText).replace(/\b\d{1,2}:\d{2}\b|\b\d{1,2}(?:st|nd|rd|th)\b|\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?|o'?clock|o\s+clock)\b/gi, ' ');
  const toks = tokenizeWords(cleaned, 0).filter((t) => t.info && ['num', 'oh', 'mult'].includes(t.info.kind));
  if (toks.length < 2) return false;
  const digits = toks.reduce((sum, t) => sum + (t.info.kind === 'mult' ? 2 : t.info.digits), 0);
  return digits >= 3 && toks.some((t) => t.info.kind !== 'oh');
}
const hasNearbyNumberToken = (rows, startIdx) => rows.slice(startIdx, startIdx + 5).some((r) => ANY_NUM_TOKEN_RE.test(String(r?.text || '')));
function hasCardDetailSpeech(rows) {
  const bySpeaker = { caller: [], staff: [] };
  for (let i = 0; i < rows.length; i += 1) {
    const text = String(rows[i]?.text || '');
    if (!text) continue;
    const bucket = bySpeaker[rows[i]?.speaker === 'staff' ? 'staff' : 'caller'];
    bucket.push(text);
    if (scrubPansDetailed(text).count > 0 || CARD_BRAND_NUM_RE.test(text) || hasInterruptedCodeReading(bucket.slice(-3).join(' '))) return true;
    if (CARD_DETAIL_CUE_RE.test(text) && hasNearbyNumberToken(rows, i)) return true;
  }
  return false;
}
function mergeSpanMaps(target, extra) {
  for (const [rowIdx, spans] of extra.entries()) {
    if (!target.has(rowIdx)) target.set(rowIdx, []);
    target.get(rowIdx).push(...spans);
  }
}
function scrubRowsAcrossBoundaries(rows) {
  const baseTexts = rows.map((r) => scrubPausedSupplementText(r?.text));
  const callerTokens = []; const staffTokens = []; const allTokens = [];
  for (let idx = 0; idx < rows.length; idx += 1) {
    const toks = tokenizeWords(baseTexts[idx], idx);
    allTokens.push(...toks);
    (rows[idx]?.speaker === 'staff' ? staffTokens : callerTokens).push(...toks);
  }
  const combined = new Map();
  mergeSpanMaps(combined, findRedactionSpans(callerTokens, baseTexts));
  mergeSpanMaps(combined, findRedactionSpans(staffTokens, baseTexts));
  mergeSpanMaps(combined, findRedactionSpans(allTokens, baseTexts));
  return baseTexts.map((t, idx) => applySpansToText(t, combined.get(idx)).replace(/(?:\[redacted\]\s*){2,}/g, '[redacted] ').trim());
}
function formatSupplementTurns(rows) {
  const scrubbedTexts = scrubRowsAcrossBoundaries(rows);
  const turns = [];
  for (let i = 0; i < rows.length; i += 1) {
    const text = scrubbedTexts[i];
    if (!text) continue;
    const speaker = rows[i].speaker === 'staff' ? 'Agent' : 'Caller';
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) last.text = `${last.text} ${text}`;
    else turns.push({ speaker, text });
  }
  return turns.map((t) => `${t.speaker}: ${t.text}`).join('\n');
}
const countPauses = (cp) => Math.max(1, Number(cp.pauses) || (Array.isArray(cp.windows) ? cp.windows.length : 0));
const isCallQuarantinedOrPanDetected = (call, liveMeta, panDetected) => Boolean(panDetected || liveMeta.quarantined_at || liveMeta.pan_detected === true || parseJsonObject(call?.transcription_metadata).pan_detected === true);
function checkRowAgainstWindows(spokenMs, windows, coveredWindowIdx) {
  let inAny = false;
  for (let i = 0; i < windows.length; i += 1) {
    const w = windows[i];
    if (spokenMs < w.startMs || spokenMs > w.endMs) continue;
    inAny = true;
    if (spokenMs >= w.pausedMs && spokenMs <= w.actualEndMs) coveredWindowIdx.add(i);
  }
  return inAny;
}
function matchRowsAcrossWindows(rows, windows) {
  const matched = []; const coveredWindowIdx = new Set();
  for (const row of rows) {
    const spokenMs = parseMs(row?.spoken_at);
    if (spokenMs != null && checkRowAgainstWindows(spokenMs, windows, coveredWindowIdx)) matched.push(row);
  }
  return { matched, uncoveredWindows: Math.max(0, windows.length - coveredWindowIdx.size) };
}

function buildSupplementResult({ transcription, rows, cardPause, call, meta, pauses, now }) {
  const terminalEndMs = settledTerminalEndMs(call, meta);
  if (terminalEndMs == null || now - terminalEndMs < LIVE_SETTLE_GRACE_MS) return { action: 'advisory_card', reason: 'live_utterances_unsettled', pauses };
  const windows = extractPauseWindows(cardPause, terminalEndMs);
  const { matched, uncoveredWindows } = matchRowsAcrossWindows(rows, windows);
  if (!matched.length) return { action: 'advisory_card', reason: 'no_utterances_in_pause_window', pauses };
  if (hasCardDetailSpeech(matched)) return { action: 'advisory_card', reason: 'card_detail_speech_in_pause', pauses };
  const turnsText = formatSupplementTurns(matched);
  if (!turnsText) return { action: 'advisory_card', reason: 'pause_window_empty_after_scrub', pauses };
  return {
    action: 'supplemented', transcription: `${transcription}\n\n${CARD_PAUSE_BLOCK_HEADER}\n${turnsText}`,
    metadataPatch: { card_pause_supplemented: true, card_pause_utterances: matched.length, card_pause_windows: windows.length, ...(uncoveredWindows > 0 ? { card_pause_uncovered_windows: uncoveredWindows } : {}) },
    pauses, partialCoverage: uncoveredWindows > 0,
  };
}

async function recoverCardPauseTranscriptGap({ call, callSid, transcription, panDetected = false, db, now = Date.now() } = {}) {
  if (!callSid || !transcription || String(transcription).includes(CARD_PAUSE_BLOCK_HEADER)) return { action: 'none' };
  const meta = parseJsonObject(call?.metadata);
  const liveMeta = parseJsonObject(meta.live_transcription);
  const cardPause = parseJsonObject(liveMeta.card_pause);
  if (!hasCardPauseFired(cardPause)) return { action: 'none' };
  const pauses = countPauses(cardPause);
  if (isCallQuarantinedOrPanDetected(call, liveMeta, panDetected)) return { action: 'advisory_card', reason: 'call_quarantined_or_pan_detected', pauses };
  const rows = await db('call_live_utterances').where('call_sid', callSid)
    .orderBy([{ column: 'spoken_at', order: 'asc' }, { column: 'id', order: 'asc' }])
    .select('id', 'speaker', 'text', 'pan_masked', 'spoken_at');
  if ((rows || []).some((r) => r?.pan_masked === true)) return { action: 'advisory_card', reason: 'pan_masked_in_live_utterances', pauses };
  if (!rows || !rows.length) return { action: 'advisory_card', reason: 'live_utterances_missing_or_purged', pauses };
  return buildSupplementResult({ transcription, rows, cardPause, call, meta, pauses, now });
}

async function fileCardPauseAdvisoryCard({ callLogId, reason, pauses, db, buildTriageItem }) {
  if (!callLogId) return false;
  const card = buildTriageItem({
    callLogId, flag: CARD_PAUSE_TRIAGE_FLAG, severity: 'advisory',
    extraction: { meta: { call_summary: 'Call recording was paused during a card-intent trigger; verify whether anything spoken during the pause needs follow-up.' } },
    extraPayload: { card_pause_reason: reason, card_pause_count: pauses || 1 },
  });
  await db('triage_items').insert(card).onConflict(db.raw('(call_log_id, reason_code) WHERE status IN (\'open\', \'in_progress\')')).ignore();
  return true;
}
async function runLockedRecovery(trx, { call, callSid, transcription, transcriptionProvenance, procToken, now }) {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`call_live_utterances:${callSid}`]);
  const q = trx('call_log').where({ id: call.id });
  const freshRow = await (typeof q.forUpdate === 'function' ? q.forUpdate() : q)
    .first('id', 'created_at', 'status', 'duration_seconds', 'recording_duration_seconds', 'metadata', 'transcription_metadata', 'processing_token');
  if (!freshRow || freshRow.processing_token !== procToken) return { ownershipLost: true, outcome: { action: 'none' } };
  const outcome = await recoverCardPauseTranscriptGap({
    call: { ...call, ...freshRow }, callSid, transcription, panDetected: Boolean(transcriptionProvenance?.metadata?.pan_detected), db: trx, now,
  });
  if (outcome.action !== 'supplemented') return { ownershipLost: false, outcome };
  const wrote = await trx('call_log').where({ id: call.id, processing_token: procToken })
    .whereRaw("COALESCE(transcription_metadata ->> 'pan_detected', 'false') <> 'true'")
    .whereRaw("COALESCE(metadata -> 'live_transcription' ->> 'pan_detected', 'false') <> 'true'")
    .whereRaw("COALESCE(metadata -> 'live_transcription' ->> 'quarantined_at', '') = ''")
    .update({
      transcription: outcome.transcription,
      transcription_metadata: trx.raw("COALESCE(transcription_metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(outcome.metadataPatch)]),
      transcript_structured: trx.raw("CASE WHEN transcript_structured IS NULL THEN NULL ELSE transcript_structured - 'segments' END"),
      updated_at: new Date(),
    });
  if (!wrote) return { ownershipLost: true, outcome };
  if (transcriptionProvenance) transcriptionProvenance.metadata = { ...(transcriptionProvenance.metadata || {}), ...outcome.metadataPatch };
  return { ownershipLost: false, outcome };
}
async function applyCardPauseRecovery({ call, callSid, transcription, transcriptionProvenance, procToken, db, buildTriageItem, now = Date.now() }) {
  const initialCardPause = parseJsonObject(parseJsonObject(call?.metadata).live_transcription).card_pause;
  if (!callSid || !transcription || String(transcription).includes(CARD_PAUSE_BLOCK_HEADER) || !hasCardPauseFired(initialCardPause)) return { transcription, ownershipLost: false, outcome: { action: 'none' } };
  const locked = typeof db.transaction === 'function'
    ? await db.transaction((trx) => runLockedRecovery(trx, { call, callSid, transcription, transcriptionProvenance, procToken, now }))
    : await runLockedRecovery(db, { call, callSid, transcription, transcriptionProvenance, procToken, now });
  if (locked.ownershipLost) return { transcription, ownershipLost: true, outcome: locked.outcome };
  const { outcome } = locked;
  if (outcome.action !== 'supplemented') {
    if (outcome.action === 'advisory_card') await fileCardPauseAdvisoryCard({ callLogId: call.id, reason: outcome.reason, pauses: outcome.pauses, db, buildTriageItem }).catch((err) => logger.warn(`[call-proc] card-pause advisory card insert failed for call ${call.id}: ${err.message}`));
    return { transcription, ownershipLost: false, outcome };
  }
  if (outcome.partialCoverage) await fileCardPauseAdvisoryCard({ callLogId: call.id, reason: 'partial_pause_window_coverage', pauses: outcome.pauses, db, buildTriageItem }).catch((err) => logger.warn(`[call-proc] card-pause partial-coverage card failed for call ${call.id}: ${err.message}`));
  return { transcription: outcome.transcription, ownershipLost: false, outcome };
}
async function recoverAndSyncPausedCall({ call, callSid, transcription, transcriptionProvenance, procToken, db, buildTriageItem, liveProvider, updateUnifiedVoiceMessage, now = Date.now() }) {
  if (!transcription) return { transcription, ownershipLost: false, outcome: { action: 'none' } };
  let nextText = transcription;
  if (transcriptionProvenance?.provider !== liveProvider) {
    const rec = await applyCardPauseRecovery({ call, callSid, transcription, transcriptionProvenance, procToken, db, buildTriageItem, now });
    if (rec.ownershipLost) return rec;
    nextText = rec.transcription;
  }
  await updateUnifiedVoiceMessage({ ...call, transcription: nextText }, { body: nextText });
  return { transcription: nextText, ownershipLost: false };
}
async function stripSupplementIfQuarantined(db, callId, transcription) {
  if (!callId || !transcription || !String(transcription).includes(CARD_PAUSE_BLOCK_HEADER)) return transcription;
  const fresh = await db('call_log').where({ id: callId }).first('transcription_metadata', 'metadata');
  const liveMeta = parseJsonObject(parseJsonObject(fresh?.metadata).live_transcription);
  return isCallQuarantinedOrPanDetected(fresh, liveMeta, false) ? stripCardPauseSupplement(transcription) : transcription;
}

module.exports = {
  CARD_PAUSE_BLOCK_HEADER, CARD_PAUSE_TRIAGE_FLAG, PAUSE_START_SLACK_MS, PAUSE_END_SLACK_MS, LIVE_SETTLE_GRACE_MS,
  stripCardPauseSupplement, stripSupplementIfQuarantined, appendPauseWindow, extendPauseWindow, closePauseWindow, dropUnlandedFirstPauseWindow,
  hasCardPauseFired, extractPauseWindows, scrubPausedSupplementText, scrubRowsAcrossBoundaries, hasCardDetailSpeech,
  recoverCardPauseTranscriptGap, fileCardPauseAdvisoryCard, applyCardPauseRecovery, recoverAndSyncPausedCall,
};
