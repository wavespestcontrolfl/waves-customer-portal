/**
 * LLM dispatch observability — passive scorekeeping for the cross-provider
 * dispatcher plus a daily exception digest.
 *
 * Why: dispatchWithFallback fails QUIETLY by design — a dead primary route
 * degrades to the fallback provider, and a dead chain degrades to each
 * caller's safe-copy path, so provider trouble only surfaces as scattered
 * log lines under live traffic (#2814 ran 7 days unnoticed this way). The
 * sms-draft-canary actively probes two SMS routes; this module covers the
 * rest passively: every real dispatch chain writes one row to
 * llm_dispatch_log, and a daily cron emails ONLY exceptions to the company
 * inbox. Green days send nothing (hands-off + exception-based).
 *
 * Silence is load-bearing here, so recorder health is proven rather than
 * assumed. An hourly cron writes a heartbeat row through the same insert path
 * real recording uses; the digest then asks whether heartbeats exist for the
 * day it is summarizing. Three things make that necessary:
 *   - insert failures are swallowed at debug level by design (metrics must
 *     never cascade into the LLM call they observe), so a dead write path is
 *     otherwise invisible;
 *   - traffic volume cannot stand in for health — the SMS canary uses bare
 *     `dispatch` (writes no row) and every other instrumented job is
 *     candidate-driven, so a quiet ET day legitimately records nothing;
 *   - a probe at digest time would only prove the recorder works at 6:25am,
 *     so a write path broken all day but recovered overnight would pass while
 *     the entire lost day reported clean.
 * And because a dead database takes out the digest's own reads, DB failures
 * are caught and emailed over SMTP rather than throwing silently.
 *
 * Dark until GATE_LLM_DISPATCH_METRICS=true. Kill switch: unset — recording
 * and the digest both no-op instantly; existing rows just age out.
 *
 * The same table is also the CALL LEDGER (agent-control S2a): behind the
 * separate GATE_LLM_CALL_LEDGER, every provider call through the llm adapters
 * writes one row_kind='call' row (tokens, latency, served model, error
 * class) and every Managed Agents session one row_kind='session' row (the
 * cumulative session) plus one row_kind='session_turn' row per recorded
 * turn carrying that turn's DELTA of the counters — what a windowed read
 * sums, so a session live across a window edge never drags its earlier
 * turns along. Each is stamped with the ambient agent-control lane / chain
 * / run / step ids. Chain
 * rows and heartbeats keep their row_kind so the digest above reads exactly
 * what it always did. Every recorder here has the same contract as
 * recordDispatch: never throws, never blocks the call it observes.
 */

const logger = require('./logger');
const { v5: uuidv5 } = require('uuid');

const { classifyFailure } = require('./agent-control/taxonomy');

const DIGEST_TO = 'contact@wavespestcontrol.com';
const RETENTION_DAYS = 30;

// Exception thresholds. Volumes are per ET day per policy.
const FALLBACK_RATE_THRESHOLD = 0.2; // fallback on >=20% of a policy's calls
const FALLBACK_MIN_VOLUME = 5;       // ...but only with enough calls to mean it
// ...and at least two fallbacks. On a low-volume policy one slow primary
// answer is already 20% (estimateVision 1 of 5 on 11-05, 11-12 and 11-18,
// each a single Gemini timeout that OpenAI answered). One event is not a
// degraded route; a dead primary still shows every call falling back.
const FALLBACK_MIN_COUNT = 2;
const SILENT_MIN_WEEKLY = 10;        // policy had >=10 calls in prior 7 days...
                                     // ...and ZERO yesterday => "gone silent"

// One quiet day only means something for policies that run essentially every
// day. Event-driven lanes are bursty — visionAnalysis did 10 calls in one day
// then legitimately nothing, and the weekly-average check emailed "may have
// stopped running" every quiet day after (2026-08-17). A policy active on
// fewer than DAILY_CADENCE_MIN_DAYS of the prior 7 must instead be silent for
// SILENT_CONSECUTIVE_DAYS full ET days (yesterday inclusive) before alarming.
// Volume counts too: a policy averaging under DAILY_CADENCE_MIN_CALLS_PER_DAY
// has ordinary empty days even when it ran on 5 of 7. The public Ask Waves
// chat (18 calls in the week, 11 of them one morning) alarmed on its first
// quiet day (2026-11-04), so a low-volume policy takes the same 3-day silence.
const DAILY_CADENCE_MIN_DAYS = 5;
const DAILY_CADENCE_MIN_CALLS_PER_DAY = 5;
const SILENT_CONSECUTIVE_DAYS = 3;

// Episodic one-shot workloads (sealed exams burst >=10 items then
// intentionally no-op until the prompt/profile changes; backfill drains a
// finite backlog; eval harnesses replay a fixed fixture weekly) — expected
// inactivity, so they are excluded from gone-silent detection. Their
// failure/fallback exceptions still report. Convention: episodic lanes tag
// one of these suffixes on their policy name.
const EPISODIC_LANE_RE = /:(?:sealed|backfill|replay)$/;

// Policies whose provider call was removed on purpose. Their prior-week rows
// stay in llm_dispatch_log until they age out, and "calls last week, none
// now" is exactly the gone-silent shape — so they are excluded from absence
// detection (failure/fallback exceptions on any remaining rows still
// report). An entry can be deleted once its rows are older than the 7-day
// window.
//   visitBrief        pre-visit brief rewrite, removed 2026-10-03 (#5835)
//   jobCardParagraph  job card paragraph rewrite, removed 2026-10-03 (#5752)
//   callResearch      nightly call-research miner, removed 2026-12-24 (#10961)
const RETIRED_POLICIES = new Set(['visitBrief', 'jobCardParagraph', 'callResearch']);

// Backup-only routes run only when another provider path fails, so a silent
// day is their healthy state, never "may have stopped running". They are
// excluded from absence detection; their failure/fallback exceptions still
// report.
//   callExtractionV1Backup  Claude/OpenAI backup for the V1 Gemini call
//                           extractor (call-recording-processor.js), busy
//                           only while Gemini refuses (2026-10-24..31)
const BACKUP_ONLY_POLICIES = new Set(['callExtractionV1Backup']);

// On-demand policies have no scheduled daily caller — they run only when a
// human triggers a draft/brief, so silence is normal and must not alarm as
// "may have stopped running". Failures and fallback spikes still report.
//   contentDraft  events_editorial moved to eventsEditorial in #9178 (2026-12-02),
//                 leaving only manual/on-demand callers (content-scheduler,
//                 admin-automations, text-only wdo_project_brief).
const ON_DEMAND_POLICIES = new Set(['contentDraft']);

// Event-driven policies run only when their trigger happens, so a zero day is
// normal even after a busy week. They never get the one-zero-day alarm; they
// alarm only after SILENT_CONSECUTIVE_DAYS silent days, like a bursty lane.
//   imageScreen     blog hero-image screen (lane image_screen)
//   visionAnalysis  hero-image alt text (hero_alt) + visit photo reads
//   callExtraction  call transcript extraction, one run per recorded call
// The two image lanes run only on a day the content pipeline makes a hero
// image. Prod 10-22, 10-31 and 11-06 had none: each alarmed "made ZERO calls
// yesterday", and both lanes ran again the next day. callExtraction runs
// only when a recorded call arrives: Sun 2026-11-22 had 0 inbound calls at
// Twilio (Twilio = call_log in the weekly call audit) and alarmed the same
// way. A recorded call that is never processed is the call stall watchdog's
// alarm, not this one.
// smsOperationalActions: runs only when a customer texts, so one quiet day is normal.
// techSnapId: runs only when a technician snaps a field photo, so quiet days are normal.
// estimateVision: runs only on live property lookups / quote vision legs; quiet weekend days with 0 lookups are normal.
// fastStructuredInteractive: runs only on tech visit voice/lane/typed facts, unknown-sender SMS solicitation screening,
//   and complex reschedule time parsing; quiet weekend days with 0 completed visits and 0 unknown-sender texts are normal.
const EVENT_DRIVEN_POLICIES = new Set([
  'imageScreen', 'visionAnalysis', 'callExtraction',
  'smsOperationalActions', 'techSnapId', 'estimateVision', 'fastStructuredInteractive',
]);

// Silence is expected for all three lists above; absence detection reads them as
// one set.
const SILENCE_EXPECTED_POLICIES = new Set([...RETIRED_POLICIES, ...BACKUP_ONLY_POLICIES, ...ON_DEMAND_POLICIES]);

// Policies whose only daily callers are behind a gate that can be paused by
// the owner. While that gate is off, silence is intentional (day_agreement
// was removed in #8616, leaving the autonomous content pipeline as the only
// daily deepAnalysis caller). Failures and fallback spikes still report.
function pausedByGatePolicies() {
  const paused = new Set();
  if (process.env.GATE_AUTONOMOUS_CONTENT !== 'true') paused.add('deepAnalysis');
  return paused;
}

function isSilenceExpectedPolicy(policy, extraSilenceExpected) {
  return SILENCE_EXPECTED_POLICIES.has(policy)
    || Boolean(extraSilenceExpected && extraSilenceExpected.has(policy));
}

// Synthetic policy used only by the write-path probe; inserted and deleted
// within probeRecorder, and excluded from stats so a failed cleanup can never
// masquerade as a real policy in the digest.
const HEARTBEAT_POLICY = '__heartbeat__';

// The hourly cron gives ~24 heartbeats a day. Absence signals (gone_silent)
// are only trustworthy on a day that was covered nearly end to end: a day the
// gate was off for part of, or that a deploy interrupted, produces a handful
// of heartbeats, and "policy X recorded nothing" during a partial window says
// nothing about whether X stopped running.
const MIN_DAY_COVERAGE = 20;

// Ambient replay context. Eval harnesses replay fixed fixtures through the
// SAME live service functions real traffic uses (call extraction, email
// classification, fact-check), often many layers below where the harness can
// pass an option — so replay traffic would otherwise be recorded under the
// live policy label, diluting its fallback/failure rates and keeping a dead
// live lane looking active. Carried by the agent-control context's workload
// scope (AsyncLocalStorage, not a module flag) so a replay running
// concurrently with live traffic cannot mislabel the live calls.
const agentContext = require('./agent-control/context');
const { billedKey, trackBilledKey } = require('./llm/billed-key');

/**
 * Run `fn` with every LLM dispatch inside it recorded under the replay
 * workload. Harnesses wrap their whole run; nested live-service calls inherit
 * it. `lane` names the switchboard lane being replayed when the harness knows
 * it (none of the in-repo harnesses pass one today).
 */
function runAsReplay(fn, lane = null) {
  const replay = () => agentContext.withWorkload('replay', fn);
  return lane ? agentContext.runInLane(lane, replay) : replay();
}

// Explicit workload names on the policy itself (smsShadow:<p>:sealed) win —
// they are more specific than the ambient workload.
function applyReplayLane(label) {
  if (agentContext.current().workload !== 'replay' || EPISODIC_LANE_RE.test(label)) return label;
  return `${label}:replay`;
}

// The `policy` column EVERY row of a chain carries — the chain row and each
// leg's call row — so aggregation by policy never splits a chain, and replay
// traffic is never attributed to the live policy (Codex r5 on #3846).
function recordedPolicyLabel(policy) {
  return applyReplayLane(policyLabel(policy));
}

// Named TEXT_POLICIES entries carry their registry key as `name` (set in
// config/models.js). Route-signature matching is NOT safe here: with current
// env defaults customerCopy/visionAnalysis and highStakes/deepAnalysis
// resolve to identical route pairs, which would merge their stats and mask a
// gone-silent policy behind its twin's traffic.
function policyLabel(policy) {
  if (!policy) return 'unknown';
  if (typeof policy.name === 'string' && policy.name) return policy.name;
  // Anonymous { primary, fallback } pairs: label by the FULL route pair —
  // primary-only labels merged distinct lanes sharing a primary (codex r2).
  // Every in-repo ad-hoc policy now carries `name`; this is the safety net
  // for future unnamed ones.
  const leg = (r) => (r && r.provider && r.model ? `${r.provider}/${r.model}` : null);
  const primary = leg(policy.primary || policy);
  if (!primary) return 'unknown';
  const fallback = leg(policy.fallback);
  return fallback ? `${primary}→${fallback}` : primary;
}

function isEnabled() {
  return require('../config/feature-gates').isEnabled('llmDispatchMetrics');
}
// The ledger gates are read at CALL time (gateEnvValue) so a flip needs no
// redeploy and unset = off = kill.
function ledgerEnabled() {
  return require('../config/feature-gates').gateEnvValue('GATE_LLM_CALL_LEDGER');
}

// The correlation columns every ledger row carries, straight from the
// agent-control context. All null outside any scope.
function contextColumns(ctx) {
  return {
    chain_id: ctx.chainId || null,
    lane_id: ctx.laneId || null,
    workload: ctx.workload || null,
    run_id: ctx.runId || null,
    attempt_id: ctx.attemptId || null,
    step_id: ctx.stepId || null,
    work_item_id: ctx.workItemId || null,
    trace_id: ctx.traceId || null,
    span_id: ctx.spanId || null,
    parent_span_id: ctx.parentSpanId || null,
    agent_version_id: ctx.agentVersionId || null,
    workflow_id: ctx.workflowId || null,
  };
}

/**
 * Record one completed dispatch chain. Fire-and-forget from the dispatcher's
 * hot path: never throws, never blocks, logs at debug on insert failure so a
 * DB blip can't cascade into the LLM call it was only supposed to observe.
 */
function isNonOutageAllDropped(result, failures) {
  return !result?.ok
    && failures.length > 0
    && failures.every((f) => f?.validator === true && f?.reason === 'all_dropped');
}

function rowErrorClass(effectiveOk, result, failures) {
  if (effectiveOk) return null;
  const primaryFailure = failures.find((f) => f?.reason !== 'circuit_open') || failures[0];
  return classifyFailure(primaryFailure?.reason || result?.reason || 'error', { validator: primaryFailure?.validator === true });
}

function rowServedIdentity(result, failures, nonOutageDiscard) {
  if (result?.ok) return { provider: result.provider || null, model: result.model || null };
  if (nonOutageDiscard) return { provider: failures[0]?.provider || null, model: failures[0]?.model || null };
  return { provider: null, model: null };
}

function buildRow(policy, result, rowKind = 'chain') {
  const failures = Array.isArray(result?.failures) ? result.failures : [];
  const ctx = agentContext.current();
  const nonOutageDiscard = isNonOutageAllDropped(result, failures);
  const effectiveOk = Boolean(result?.ok || nonOutageDiscard);
  const { provider, model } = rowServedIdentity(result, failures, nonOutageDiscard);
  return {
    ...contextColumns(ctx),
    row_kind: rowKind,
    policy: recordedPolicyLabel(policy).slice(0, 120),
    ok: effectiveOk,
    // WHY the chain failed, from the first attempted leg's code (skipping
    // circuit_open short-circuits so an attempted backup's timeout or quality
    // failure is never masked by the skipped primary) — the class the alert
    // rules and eval selection key on; null on success. A rejection from the
    // caller's validate hook keeps that provenance (its codes are the
    // lane's own vocabulary — model-quality, not plumbing).
    error_class: rowErrorClass(effectiveOk, result, failures),
    provider,
    model,
    fallback_used: nonOutageDiscard ? false : !!result?.fallbackUsed,
    failure_reasons: failures.length
      ? JSON.stringify(failures.map((f) => ({
        provider: f.provider,
        model: f.model,
        // Reasons are short codes or validator messages — cap length so a
        // pathological error string can't bloat the row.
        reason: String(f.reason || '').slice(0, 300),
        ...(f.validator === true ? { validator: true } : {}),
      })))
      : null,
  };
}

// The single write path. The heartbeat probe goes through it too, so the
// probe genuinely exercises what real recording does rather than a lookalike.
function insertRow(row) {
  return require('../models/db')('llm_dispatch_log').insert(row);
}

function recordDispatch(policy, result) {
  if (!isEnabled()) return;
  try {
    void insertRow(buildRow(policy, result)).catch((err) => {
      logger.debug(`[llm-dispatch-metrics] insert failed: ${err.message}`);
    });
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] record skipped: ${err.message}`);
  }
}

/**
 * Prove the recorder can actually write, by writing. Business volume can NOT
 * stand in for this: the 6-hourly SMS canary uses bare `dispatch` (no row),
 * and every other instrumented job is candidate-driven, so a genuinely quiet
 * ET day legitimately records zero rows. Inferring breakage from an empty day
 * would email a recorder-failure alarm every quiet weekend.
 *
 * Resolves on success; rejects with the underlying error when the write path
 * is broken — which is the only sound basis for a not_recording exception.
 */
/**
 * Write one heartbeat row through the SAME insert path recordDispatch uses.
 * Called hourly by the scheduler while the gate is on, and deliberately NOT
 * deleted: the rows are the durable evidence that the recorder was alive
 * DURING a given ET day. A digest-time probe could only prove the recorder
 * works at 6:25am — a write path that was broken all day but recovered
 * overnight would pass it, and the whole lost day would report as a healthy
 * quiet day. Heartbeats are excluded from policy stats and pruned by
 * retention like any other row.
 *
 * Throws on failure so the cron logs it (this is not the hot path).
 */
async function recordHeartbeat() {
  if (!isEnabled()) return { skipped: 'gate_off' };
  await insertRow(buildRow({ name: HEARTBEAT_POLICY }, { ok: true }, 'heartbeat'));
  return { ok: true };
}

// ── Call ledger ───────────────────────────────────────────────────────────

const toCount = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));

/**
 * Normalise a provider's usage block into the ledger's five token columns.
 * Pure; absent fields are null; never throws — an unexpected body shape must
 * cost the row its token counts, not the call its result.
 *   anthropic  usage.{input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens}
 *   openai     usage.{input_tokens, input_tokens_details.cached_tokens, output_tokens, output_tokens_details.reasoning_tokens}
 *   gemini     usageMetadata.{promptTokenCount, cachedContentTokenCount, candidatesTokenCount, thoughtsTokenCount}
 */
// Cache-write tokens of an Anthropic usage block. A message gives the total
// (`cache_creation_input_tokens`); a Managed Agents session gives only the
// per-TTL object (`cache_creation: { ephemeral_5m_input_tokens,
// ephemeral_1h_input_tokens }`). Neither present = unknown (null), not zero.
function anthropicCacheWrites(usage) {
  if (usage.cache_creation_input_tokens != null) return usage.cache_creation_input_tokens;
  const perTtl = usage.cache_creation;
  if (!perTtl || typeof perTtl !== 'object') return null;
  return Object.values(perTtl).reduce((sum, v) => sum + (Number(v) || 0), 0);
}

// The model a ledger row names. A call Anthropic served at fast speed
// (usage.speed === 'fast', Opus fast mode) is filed as "<model>-fast" so the
// cost report prices it at the fast rate (llm-cost priceFor); standard or
// absent speed leaves the model unchanged. The suffix is '-fast', not ':fast':
// llm-cost normalizeModelId drops everything after a colon.
function anthropicServedModel(message) {
  const model = message?.model;
  return model && message?.usage?.speed === 'fast' ? `${model}-fast` : model;
}

function servedModelOf(provider, value) {
  return provider === 'anthropic' ? anthropicServedModel(value) : (value?.model || value?.modelVersion);
}

function extractGeminiUsage(data, out) {
  const u = data?.usageMetadata;
  if (u && typeof u === 'object') {
    out.input_tokens = toCount(u.promptTokenCount);
    out.cached_input_tokens = toCount(u.cachedContentTokenCount);
    out.output_tokens = toCount(u.candidatesTokenCount);
    out.reasoning_tokens = toCount(u.thoughtsTokenCount);
    return;
  }
  const d = data?.usage;
  if (d && typeof d === 'object') {
    // Google Decisions API (v1beta/decisions) reports total_input_tokens and 0 output tokens.
    out.input_tokens = toCount(d.total_input_tokens);
    out.output_tokens = toCount(d.total_output_tokens);
  }
}

// Providers whose token counts sit in the reply's `usage`. Any other one counts nothing.
const USAGE_PROVIDERS = new Set(['anthropic', 'openai', 'perplexity', 'typesafe', 'cloudflare']);

function extractUsage(provider, data) {
  const out = { input_tokens: null, cached_input_tokens: null, cache_write_tokens: null, output_tokens: null, reasoning_tokens: null };
  try {
    if (provider === 'gemini') {
      extractGeminiUsage(data, out);
      return out;
    }
    const u = USAGE_PROVIDERS.has(provider) ? data?.usage : null;
    if (!u || typeof u !== 'object') return out;
    // Chat completions and embeddings say prompt / completion; every other reply says input / output.
    out.input_tokens = toCount(u.input_tokens ?? u.prompt_tokens);
    out.output_tokens = toCount(u.output_tokens ?? u.completion_tokens);
    if (provider === 'anthropic') {
      out.cached_input_tokens = toCount(u.cache_read_input_tokens);
      out.cache_write_tokens = toCount(anthropicCacheWrites(u));
    } else {
      out.cached_input_tokens = toCount((u.input_tokens_details ?? u.prompt_tokens_details)?.cached_tokens);
      out.reasoning_tokens = toCount(u.output_tokens_details?.reasoning_tokens);
    }
  } catch { /* unexpected shape — counts stay null */ }
  return out;
}

// Run a ledger write and resolve the row id it produced (null when the DB
// says no). Separate from insertRow because callers need the id back and
// the heartbeat/chain path must keep its exact mocked shape.
async function writtenId(query) {
  const rows = typeof query.returning === 'function' ? await query.returning('id') : await query;
  const first = Array.isArray(rows) ? rows[0] : rows;
  const id = first && typeof first === 'object' ? first.id : first;
  return Number.isFinite(Number(id)) ? Number(id) : null;
}

// Every column a call or session row normalises: ONE place decides how a
// value is clipped, counted or classified, so a schema change is audited
// here and nowhere else. `ok` follows from the error code (a failed row
// always carries one — `errorCode`, else `error`); `tokens` is an
// extractUsage shape.
const clip = (v, n) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, n));
function ledgerRow({ ctx, rowKind, laneId, policyLabel, provider, requestedModel, servedModel, ok, errorCode, tokens, latencyMs, promptVersion, providerRef, billedKey: key }) {
  const code = ok ? null : (errorCode || 'error');
  return {
    ...contextColumns(ctx),
    lane_id: laneId,
    row_kind: rowKind,
    policy: clip(policyLabel, 120),
    ok: !code,
    provider: provider || null,
    requested_model: clip(requestedModel, 120),
    served_model: clip(servedModel, 120),
    input_tokens: toCount(tokens.input_tokens),
    cached_input_tokens: toCount(tokens.cached_input_tokens),
    cache_write_tokens: toCount(tokens.cache_write_tokens),
    output_tokens: toCount(tokens.output_tokens),
    reasoning_tokens: toCount(tokens.reasoning_tokens),
    latency_ms: toCount(latencyMs),
    error_code: clip(code, 80),
    error_class: code && classifyFailure(code),
    prompt_version: clip(promptVersion, 60),
    provider_ref: clip(providerRef, 120),
    billed_key: key,
  };
}

// The ledger's write path for call rows: one row, resolves the new id.
const ledgerWrites = new Set(); // this server's ledger rows being saved
/** Resolves once every ledger row this server has started to save is saved or has failed, or after `ms`. */
function ledgerWritesDone(ms = 5000) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([Promise.allSettled([...ledgerWrites]), limit]).finally(() => clearTimeout(timer));
}

async function insertLedgerRow(row) {
  try {
    return await writtenId(require('../models/db')('llm_dispatch_log').insert(row));
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] ledger insert failed: ${err.message}`);
    return null;
  }
}

/**
 * Record one provider call. Resolves the ledger row id (null when the gate
 * is off, the insert failed, or the arguments were unusable) and NEVER
 * rejects — adapters fire-and-forget it on the hot path.
 *
 * Explicit `laneId` / `promptVersion` beat the ambient context (that is the
 * caller's job per agent-control/context.js). `policyLabel` is the chain's
 * registry name when the call ran inside dispatchWithFallback; otherwise the
 * row is labelled by lane, then by provider/model, so loadStats (chain rows
 * only) is untouched either way.
 */
function trackLedgerWrite(row) {
  const write = insertLedgerRow(row);
  ledgerWrites.add(write);
  const done = () => ledgerWrites.delete(write);
  write.then(done, done);
  return write;
}

async function recordCall({
  provider, requestedModel, servedModel = null, ok, errorCode = null, usage = null,
  latencyMs = null, promptVersion = null, providerRef = null, laneId = null, policyLabel: label = null,
} = {}) {
  try {
    if (!ledgerEnabled()) return null;
    const ctx = agentContext.current();
    const lane = laneId || ctx.laneId || null;
    return await trackLedgerWrite(ledgerRow({
      ctx,
      rowKind: 'call',
      laneId: lane,
      policyLabel: label || lane || `${provider}/${requestedModel}`,
      provider,
      requestedModel,
      servedModel,
      ok,
      errorCode,
      tokens: usage || extractUsage(null, null),
      latencyMs,
      promptVersion: promptVersion || ctx.promptVersion,
      providerRef,
      billedKey: billedKey(provider),
    }));
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] recordCall skipped: ${err.message}`);
    return null;
  }
}

/**
 * Flip a recorded call row to a failure after the fact: the adapter filed
 * the answer as ok (it arrived whole), then the chain rejected it — the
 * validate hook's own code or `empty_text` — so the row carries what the
 * caller saw, and the success rate / quality-failure selection are not
 * counting a rejected answer. Same fire-and-forget contract as recordCall:
 * resolves the id promise the adapter kept, never throws, no-op off-gate.
 */
function failCall(callIdPromise, errorCode, { validator = false } = {}) {
  try {
    if (!ledgerEnabled()) return;
    const code = clip(errorCode, 80) || 'error';
    const errorClass = classifyFailure(code, { validator });
    void Promise.resolve(callIdPromise).then((callId) => {
      if (callId === null || callId === undefined) return null;
      return require('../models/db')('llm_dispatch_log')
        .where({ id: callId })
        .update({ ok: false, error_code: code, error_class: errorClass });
    }).catch((err) => logger.debug(`[llm-dispatch-metrics] failCall skipped: ${err.message}`));
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] failCall skipped: ${err.message}`);
  }
}

/**
 * Record one finished round of a STREAMED call whose Message has the
 * Anthropic usage shape. ledgerCall wraps a call that resolves once; a live
 * voice turn streams, is aborted by barge-in as a matter of course, and must
 * not wait on the ledger, so the voice relay records each round it finished
 * here instead. Fire-and-forget like recordCall: never throws, never awaited.
 * With `errorCode` the round is recorded as a failed call: with its usage
 * when the provider finished and billed a response the caller could not use,
 * with none (`message` null) when the request itself failed.
 *
 * `provider` is the provider that served the round. The OpenAI relay client
 * maps its usage to the Anthropic shape (input_tokens excludes cached reads);
 * the ledger stores OpenAI rows with cached reads INSIDE input_tokens
 * (extractUsage, and llm-cost's pricing), so that is restored here.
 */
function recordStreamedMessage({ provider, requestedModel, message, latencyMs = null, laneId, errorCode = null }) {
  try {
    // A round that resolved can still be a failed one, exactly as ledgerCall
    // files it: the model declined, the answer was cut off, or it said nothing.
    const code = errorCode
      || (message?.stop_reason === 'refusal' ? `${provider}_refusal` : null)
      || (message?.stop_reason === 'max_tokens' ? `${provider}_incomplete` : null)
      || (endedWithoutText(message) ? 'empty_text' : null);
    const usage = extractUsage('anthropic', message);
    if (provider === 'openai') {
      if (usage.input_tokens != null) usage.input_tokens += usage.cached_input_tokens || 0;
      usage.cache_write_tokens = null;
      // the relay client carries OpenAI's reasoning count beside the mapped fields
      usage.reasoning_tokens = toCount(message?.usage?.reasoning_tokens);
    }
    void recordCall({
      provider,
      requestedModel,
      servedModel: servedModelOf(provider, message),
      ok: !code,
      errorCode: code,
      usage,
      latencyMs,
      providerRef: message?.id,
      laneId,
      policyLabel: applyReplayLane(laneId),
    });
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] recordStreamedMessage skipped: ${err.message}`);
  }
}

// ledgerCall's recorded row per returned object, so a direct SDK caller whose
// own parse or schema check rejects the answer can flip that row — the
// adapter's rejectLedgerCall, for sites outside llm/call.js (Codex on #4884).
const ledgerCallIdOf = new WeakMap();

// A finished turn (end_turn / stop_sequence) with no non-empty text block
// answered nothing; the adapter files the same case as `empty_text`. A
// tool_use or pause_turn stop is a tool round, never an empty answer.
function endedWithoutText(message) {
  if (!['end_turn', 'stop_sequence'].includes(message?.stop_reason)) return false;
  const content = Array.isArray(message?.content) ? message.content : [];
  return !content.some((block) => block?.type === 'text' && String(block.text || '').trim());
}

/**
 * Flip the row ledgerCall recorded for `value` (the object it returned) to a
 * failure with the caller's own reason — `invalid_json`, `schema_invalid`,
 * `invalid_output`. Only a row ledgerCall filed as ok is flipped: a refusal,
 * truncation or empty answer keeps its own classification, so the failure
 * class still says why the caller could not parse (Codex r3 on #4884). Same
 * fire-and-forget contract as failCall: never throws, no-op off-gate or for
 * a value ledgerCall did not return.
 */
function ledgerCallRejected(value, errorCode) {
  try {
    if (!value || typeof value !== 'object' || !ledgerCallIdOf.has(value)) return;
    failCall(ledgerCallIdOf.get(value), errorCode, { validator: true });
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] ledgerCallRejected skipped: ${err.message}`);
  }
}

function anthropicResponseErrorCode(value) {
  if (value?.stop_reason === 'refusal') return 'anthropic_refusal';
  if (value?.stop_reason === 'max_tokens') return 'anthropic_incomplete';
  return endedWithoutText(value) ? 'empty_text' : null;
}

function geminiResponseErrorCode(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid_response';
  let geminiEnvelopeError;
  try { ({ geminiEnvelopeError } = require('./llm/call')); } catch { return null; }
  if (typeof geminiEnvelopeError !== 'function') return null;
  try {
    return geminiEnvelopeError(value, null);
  } catch { return 'invalid_response'; }
}

function openAIResponseErrorCode(value) {
  if (!value || typeof value !== 'object') return 'invalid_response';
  let openAIVerdict;
  let extractOpenAIText;
  try { ({ openAIVerdict, extractOpenAIText } = require('./llm/call')); } catch { return null; }
  if (typeof openAIVerdict !== 'function') return null;
  try {
    const out = typeof extractOpenAIText === 'function' ? extractOpenAIText(value) : '';
    return openAIVerdict(value, out)?.code || null;
  } catch { return 'invalid_response'; }
}

function providerResponseErrorCode(provider, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid_response';
  if (provider === 'anthropic') return anthropicResponseErrorCode(value);
  if (provider === 'gemini') return geminiResponseErrorCode(value);
  if (provider === 'openai') return openAIResponseErrorCode(value);
  return null;
}

/**
 * Run one raw provider call under the ledger. `fn` resolves the provider's
 * own value — an SDK Message or a parsed JSON body — which is returned
 * UNCHANGED; a throw is recorded as a failed call and rethrown unchanged, so
 * every caller's catch / fallback path sees exactly what it saw before.
 */
async function ledgerCall(provider, requestedModel, fn, { promptVersion = null, laneId = null, policyLabel: label = null } = {}) {
  // Monotonic clock: callers' own budget math uses Date.now (and tests pin it).
  const t0 = performance.now();
  // Inside runAsReplay a direct call is filed under `<policy>:replay`, the
  // way dispatch chains are (recordedPolicyLabel) — a fixed-fixture replay of
  // a live code path (e.g. the lawn naming gate running runChallenge) must
  // not dilute the live lane's failure rate or keep a silent live lane
  // looking active (Codex r15 on #4884).
  const policy = applyReplayLane(label || laneId || agentContext.current().laneId || `${provider}/${requestedModel}`);
  require('./spend-write-guard').observeLlmDispatch({ provider, model: requestedModel, policy }, { laneId });
  let value;
  try {
    value = await fn();
  } catch (err) {
    if (err.notSent) throw err; // refused here before it went out (spoken-wallet.js): no provider call to record
    // The adapters' own reason (`<provider>_<status>`, `<provider>_timeout`),
    // plus `invalid_response` when a 200 body fails JSON decoding (`resp.json()`
    // throws SyntaxError) — llm/call.js requires this module, so its require is lazy.
    let errorCode = 'error';
    if (err?.name === 'SyntaxError') {
      errorCode = 'invalid_response';
    } else {
      try { errorCode = require('./llm/call').providerErrorReason(provider, err); } catch { /* keep the generic code */ }
    }
    recordCall({ provider, requestedModel, ok: false, errorCode, latencyMs: Math.round(performance.now() - t0), promptVersion, laneId, policyLabel: policy });
    throw err;
  }
  // Classify provider-level outcomes (refusals, truncations, empty Anthropic
  // answers) across Anthropic, Gemini, and OpenAI before callers parse or
  // validate — preserving provider verdicts so downstream ledgerCallRejected
  // calls never mask a refusal or MAX_TOKENS truncation as invalid_json.
  const errorCode = providerResponseErrorCode(provider, value);
  const callId = recordCall({
    provider,
    requestedModel,
    servedModel: servedModelOf(provider, value),
    ok: !errorCode,
    errorCode,
    usage: extractUsage(provider, value),
    latencyMs: Math.round(performance.now() - t0),
    providerRef: (provider === 'gemini' && value?.responseId) || value?.id,
    promptVersion,
    laneId,
    policyLabel: policy,
  });
  if (value && typeof value === 'object' && !errorCode) ledgerCallIdOf.set(value, callId);
  return value;
}

// One row per session, keyed by the session id in provider_ref (unique
// partial index llm_dispatch_log_session_ref_uidx, migration 000010). The
// customer assistant re-records after EVERY turn of its long-lived session
// with cumulative usage, and two turns can overlap, so the write is ONE
// atomic INSERT … ON CONFLICT whose every merged column is MONOTONE — no
// ordering between writers is assumed: token counters keep the GREATEST
// snapshot (cumulative counts only grow), latency keeps the longest turn,
// and a terminal status is sticky (ok can only go false, the first error
// code / class stays), so a delayed pre-termination snapshot can never
// resurrect a terminated session. A runner's finally re-bills safely; a sum
// over session rows never counts a session twice.
//
// Beside it, ONE row_kind='session_turn' row per turn carries that turn's
// share: the counters minus the session row's previous snapshot, this
// turn's latency and outcome. Windowed reads (agent-control hub) sum turn
// rows, so a session live across a window edge contributes only what it
// did inside the window (GH codex #3869 r2). The read-then-write runs in
// one short transaction under a per-session advisory lock (no network I/O
// inside it), so two overlapping records of one session cannot both
// subtract the same snapshot: the deltas always sum to the cumulative row.
//
// Attribution WITHIN a session is exact when its turns are sequential —
// every runner but the customer assistant is one turn per session, and
// the assistant's turns are one per inbound customer message. If two
// turns of one session DO overlap, or a turn's failed usage GET is only
// recovered after a later turn landed, the later record carries the
// earlier turn's tokens (the total stays exact); the provider exposes no
// per-turn usage to do better with. The hub states this as
// basis.sessions = 'per_turn' with its caveat.
//
// A turn is identified by step_id = uuid v5 of (session id, turn id) —
// the caller's `turnId` when it passes one (the assistant mints one per
// turn; a start time alone could collide inside one millisecond), else
// the turn start — unique per turn row (migration 000030). Every re-record of the
// same turn — a runner's finally re-billing, a retried terminal write, a
// recovered usage GET — lands on the SAME row through the same monotone
// merge the session row uses (pre-push audits on #3869): counters and
// latency only grow, ok only goes false, the first error stays. A record
// with unknown usage (the GET failed) still writes its turn row with null
// counters; the recovered snapshot fills it in place.
const SESSION_COUNTERS = ['input_tokens', 'cached_input_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens'];
const SESSION_TURN_NS = '60c2b5a4-2f0e-4f3b-9a4e-3f7e6d2c1b0a';
function sessionTurnKey(sessionId, startedAt, turnId) {
  const turn = turnId || (startedAt ? Number(startedAt) : null);
  return turn ? uuidv5(`${sessionId}:${turn}`, SESSION_TURN_NS) : null;
}
function sessionTurnRow(row, prev, turnKey) {
  const turn = { ...row, row_kind: 'session_turn', step_id: turnKey };
  for (const col of SESSION_COUNTERS) {
    // null = this turn's usage GET failed; no number is better than a false zero
    turn[col] = row[col] == null ? null : Math.max(row[col] - Number(prev?.[col] || 0), 0);
  }
  return turn;
}
// Every merged column is MONOTONE — no ordering between writers is assumed.
// The session row's counters are cumulative snapshots → GREATEST. A turn
// row's counters are DELTAS since the session row's previous snapshot, so a
// re-record of the same turn carries only what arrived since its last
// record (0 for an identical snapshot, everything for one recovered from a
// failed GET, the increment for a snapshot that grew) → they ADD; null
// only while every record of the turn has had unknown usage.
function monotoneMerge(db, { counters = 'greatest' } = {}) {
  const greatest = (col) => db.raw(`GREATEST(EXCLUDED.${col}, llm_dispatch_log.${col})`);
  const first = (col) => db.raw(`COALESCE(llm_dispatch_log.${col}, EXCLUDED.${col})`);
  const add = (col) => db.raw(`CASE WHEN llm_dispatch_log.${col} IS NULL AND EXCLUDED.${col} IS NULL THEN NULL ELSE COALESCE(llm_dispatch_log.${col}, 0) + COALESCE(EXCLUDED.${col}, 0) END`);
  return {
    ok: db.raw('(llm_dispatch_log.ok AND EXCLUDED.ok)'),
    error_code: first('error_code'),
    error_class: first('error_class'),
    latency_ms: greatest('latency_ms'),
    // the session's start is its EARLIEST recorded turn start; a turn's
    // re-record carries the same start (LEAST skips a null side)
    started_at: db.raw('LEAST(llm_dispatch_log.started_at, EXCLUDED.started_at)'),
    served_model: first('served_model'),
    ...Object.fromEntries(SESSION_COUNTERS.map((col) => [col, counters === 'add' ? add(col) : greatest(col)])),
  };
}
// Inside recordSessionUsage's locked transaction (`trx`); the caller's catch
// turns any failure into a null id.
async function upsertSessionRow(trx, row, turnKey) {
  const db = require('../models/db');
  const prev = await trx('llm_dispatch_log').where({ provider_ref: row.provider_ref, row_kind: 'session' }).first(SESSION_COUNTERS);
  const id = await writtenId(trx('llm_dispatch_log')
    .insert(row)
    .onConflict(db.raw("(provider_ref) WHERE row_kind = 'session'"))
    .merge(monotoneMerge(db)));
  if (turnKey) {
    await trx('llm_dispatch_log')
      .insert(sessionTurnRow(row, prev || null, turnKey))
      .onConflict(db.raw("(step_id) WHERE row_kind = 'session_turn'"))
      .merge(monotoneMerge(db, { counters: 'add' }));
  }
  return id;
}

/**
 * One row_kind='session' row per Managed Agents session, from the session's
 * own usage block (GET /v1/sessions/{id}). Called by the six agent runners in
 * their `finally` once the SSE loop ends (however it ends); never throws into
 * them. The one-shot runners AWAIT it, so a preview / CLI process that exits
 * after the run cannot lose the row; the customer assistant fires it without
 * waiting (a reply must not wait on the usage GET). Re-recording the same session id updates its row (see
 * upsertSessionRow). `latency_ms` is the wall time since `startedAt`, taken
 * BEFORE the usage GET so a slow or timed-out fetch is never billed as agent
 * latency: the run for one-shot runners, the longest turn for the assistant.
 * `failure` is the runner's OWN outcome — null on success, else the Error it
 * threw or a short code (`initial_message_failed`, `missing_draft`,
 * `session_error_event`, `session_timeout` for a runner's own deadline,
 * `max_events` / `max_tool_calls` when its own cap ended the stream, or a
 * helper's `anthropic_<status>`) — combined with the remote status: the row is ok
 * only when the session is not terminated AND the runner succeeded, so an
 * application-level failure is never hidden behind an idle session. When
 * the usage GET itself fails (429, network, the 15 s timeout) the session
 * is still written — from the id the runner already holds, with null token
 * counts a later re-record fills in (GREATEST treats null as absent) — so a
 * billed session never vanishes from the ledger during API degradation.
 * `agentId` is accepted for the runners' convenience but has no column yet —
 * the session id (provider_ref) resolves it in the Console.
 * `abandoned` is not an outcome: a runner sets it when its run succeeded but
 * it left the stream before the session said it ended, so the session is
 * told to stop (agent-control/session-guard.js) and the row stays ok.
 */
async function recordSessionUsage({ laneId, sessionId, agentId = null, model = null, startedAt = null, turnId = null, failure = null, abandoned = false } = {}) {
  // The runner's own time: taken before the interrupt and the usage GET
  // below, which are cleanup and observability time.
  const latencyMs = startedAt ? toCount(Date.now() - Number(startedAt)) : null;
  // Every runner exit passes through here, so this is the one place a session
  // its runner gave up on is told to stop (GATE_AGENT_SESSION_GUARD; never
  // throws; not the customer assistant). It returns once the session has
  // stopped, so the usage GET below reads the settled figure. Independent of
  // the ledger gate.
  await require('./agent-control/session-guard').stopAbandonedSession({ laneId, sessionId, failure, abandoned });
  try {
    if (!ledgerEnabled() || !sessionId) return null;
    const ctx = agentContext.current();
    const lane = laneId || ctx.laneId || null;
    // The usage GET runs OUTSIDE the transaction below: a pooled connection
    // is never held across network I/O (pre-push audit on #3869).
    // Empty when the GET misses: the row still lands, without counts.
    let session = {};
    try {
      const { anthropicSessionsFetch } = require('./intelligence-bar/managed-agents-ops-tools');
      session = (await anthropicSessionsFetch(`/v1/sessions/${encodeURIComponent(sessionId)}`)) || {};
    } catch (err) {
      logger.warn(`[llm-dispatch-metrics] session ${sessionId} usage unavailable (${err.message}) — recording the session without token counts`);
    }
    const tokens = extractUsage('anthropic', { usage: session.usage });
    // The runner's own outcome first (session_error_event, max_events, an
    // anthropic_429 — the codes the taxonomy classifies); a terminated
    // session only names the failure when the runner had none (Codex r10).
    const errorCode = failureCode(failure) || (session.status === 'terminated' ? 'session_terminated' : null);
    logger.debug(`[llm-dispatch-metrics] session ${sessionId} (${agentId}) usage in=${tokens.input_tokens} out=${tokens.output_tokens} ${errorCode || 'ok'}`);
    const db = require('../models/db');
    return await db.transaction(async (trx) => {
      // Short: lock, read the previous snapshot, write both rows.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [sessionId]);
      return await upsertSessionRow(trx, {
        ...ledgerRow({
          ctx,
          rowKind: 'session',
          billedKey: 'main', // managed agents never run on a credit key
          laneId: lane,
          policyLabel: lane || `anthropic/${model || 'session'}`,
          provider: 'anthropic',
          requestedModel: model,
          // a session names its model on the agent it ran (`agent.model.id`);
          // it has no top-level `model`
          servedModel: session.agent?.model?.id || session.model,
          ok: !errorCode,
          errorCode,
          tokens,
          latencyMs,
          providerRef: sessionId,
        }),
        // the start the runner captured, persisted: created_at is the
        // recording time, AFTER the usage GET, so a start derived from it
        // drifts by the whole fetch (Codex r12 on #3891)
        started_at: startedAt ? new Date(Number(startedAt)) : null,
      }, sessionTurnKey(sessionId, startedAt, turnId));
    });
  } catch (err) {
    logger.debug(`[llm-dispatch-metrics] recordSessionUsage skipped: ${err.message}`);
    return null;
  }
}

// The runner's outcome as a ledger error code: a thrown Error keeps its own
// `code` when it has one, otherwise `runner_error`; a string is a code.
function failureCode(failure) {
  if (!failure) return null;
  if (failure instanceof Error) return String(failure.code || 'runner_error').slice(0, 80);
  return String(failure).slice(0, 80);
}

/**
 * Render and send the exception email. Shared by the normal path and the
 * DB-failure path, which must be able to alert over SMTP precisely when the
 * database it reports on is unreadable.
 */
function emailExceptions(day, exceptions, { directEmail = false } = {}) {
  const items = exceptions
    .map((e) => `<li style="margin:0 0 10px 0;"><strong>${e.policy}</strong> — ${e.detail}</li>`)
    .join('');
  const subject = `FIX: LLM dispatch exceptions — ${day}`;
  const body = `${exceptions.length === 1 ? 'One exception' : `${exceptions.length} exceptions`} on ${day}:<ul style="padding-left:20px;margin:12px 0;">${items}</ul>Normal traffic is never reported — this alert only fires when something degraded, or when nothing was recorded at all.`;
  const bellSubject = 'FIX: LLM dispatch exceptions';
  const bellBody = `${exceptions.length === 1 ? 'One exception' : `${exceptions.length} exceptions`}:<ul style="padding-left:20px;margin:12px 0;">${items}</ul>Normal traffic is never reported — this alert only fires when something degraded, or when nothing was recorded at all.`;
  const sendEmail = () => require('./email').send({ to: DIGEST_TO, subject, heading: 'AI dispatch exceptions', body });
  // Outage alerts must bypass the bell entirely: another database attempt
  // can stall the SMTP alert behind the same broken connection pool.
  if (directEmail) return sendEmail();
  // 2026-09-11 email shutoff: the same standing exception list arrived as a
  // fresh email every morning (29 in 30 days). It is now an ops_digest bell
  // — one standing row per week, rewritten and re-belled when the list
  // changes — and the email is the fallback when the bell row cannot be
  // written. Confirmed database failures keep their independent SMTP path.
  return require('./ops-digest').deliverOpsDigest({
    fallOff: true, // retired by retireIfClean on the clean run
    key: 'llm-dispatch-exceptions',
    subject: bellSubject,
    html: bellBody,
    link: '/admin/agents?tab=activity',
    // No rolling window (#4677 follow-up): notifyAdmin measures the window
    // from created_at, which refreshOnDedupe never advances, so a standing
    // exception list older than the window minted a second row beside the
    // first. retireIfClean drops the key on the clean run, so a new episode
    // still rings.
    dedupeKey: 'ops-digest:llm-dispatch-exceptions',
    refreshOnDedupe: true,
    sendEmail,
  });
}

/**
 * Send an alert and NEVER let its own failure be silent. `email.send` resolves
 * `{ ok: false }` instead of rejecting, so a bare `.catch()` would miss an
 * undelivered alert entirely — the precise way this feature could lose the
 * message it exists to deliver. Used by the paths that cannot throw onward.
 */
async function emailAlert(day, exceptions) {
  try {
    const sent = await emailExceptions(day, exceptions, { directEmail: true });
    if (!sent?.ok) {
      logger.error(`[llm-dispatch-metrics] ALERT UNDELIVERED (${sent?.error || 'unknown email error'}): ${exceptions.map((e) => e.detail).join(' | ')}`);
      return { ok: false };
    }
    return { ok: true };
  } catch (err) {
    logger.error(`[llm-dispatch-metrics] ALERT UNDELIVERED (${err.message}): ${exceptions.map((e) => e.detail).join(' | ')}`);
    return { ok: false };
  }
}

/**
 * Alert that the recorder could not even be reached — used when the cron lock
 * cannot acquire a DB connection, so runLlmDispatchDigest never runs at all.
 *
 * `acquireConnection` rejecting proves only that THIS process's pool had no
 * connection at that instant — a local pool timeout under load, not
 * necessarily a database outage (codex r7). So before alarming, CONFIRM with
 * one direct cheap query: if it answers, the DB is fine (and on an overlap
 * the other instance is running the digest) — log and stand down. Only when
 * the confirm also fails is "unreachable" earned, and the alert email itself
 * touches no database.
 */
async function alertRecorderUnreachable(reason) {
  if (!isEnabled()) return { skipped: 'gate_off' };
  try {
    // The confirm must NOT ride the shared knex pool: `acquireConnection`
    // rejecting usually means THIS process's pool is saturated, and a query
    // queued behind that same pool would time out too — reading a busy-but-
    // healthy database as an outage (codex #3123 r8, accepted residual then,
    // fixed here). A dedicated single-use pg.Client answers the only question
    // that matters: does PostgreSQL itself accept a connection right now?
    // SSL mirrors server/knexfile.js production settings.
    const { Client } = require('pg');
    // Connection settings are INHERITED from the live knex instance, not
    // re-derived: a string-match heuristic ("localhost" ⇒ no SSL) would
    // misclassify 127.0.0.1-style local URLs and demand TLS from a plain
    // local Postgres — failing the probe and false-alarming an outage
    // (codex #3130 r1). Whatever connection shape knex is successfully using
    // is by definition the right one to probe with.
    const liveConn = require('../models/db')?.client?.config?.connection;
    const connCfg = typeof liveConn === 'string'
      ? { connectionString: liveConn }
      : (liveConn || { connectionString: process.env.DATABASE_URL });
    const probe = new Client({
      ...connCfg,
      connectionTimeoutMillis: 4000,
      query_timeout: 4000,
    });
    try {
      await probe.connect();
      await probe.query('SELECT 1');
    } finally {
      await probe.end().catch(() => {});
    }
    logger.warn(`[llm-dispatch-metrics] digest tick failed (${reason}) but PostgreSQL accepts a fresh connection — local pool saturation or a transient query failure, not a database outage; standing down`);
    return { skipped: 'db_reachable' };
  } catch (confirmErr) {
    logger.error(`[llm-dispatch-metrics] DB unreachable confirmed (${reason}; independent-connection probe: ${confirmErr.message})`);
  }
  const { etDateString, addETDays } = require('../utils/datetime-et');
  const day = etDateString(addETDays(new Date(), -1));
  return emailAlert(day, [{
    policy: '(recorder)',
    kind: 'not_recording',
    detail: `the digest could not run at all — the database was unreachable (${reason}). Recording status for ${day} is UNKNOWN; treat this as an outage, not a quiet day.`,
  }]);
}

/**
 * How many DISTINCT HOURS of a window the recorder proved itself in.
 *
 * Counting rows would overstate coverage: the heartbeat cron runs without the
 * exclusive lock (a duplicate heartbeat is harmless, a skipped one is not), so
 * multiple replicas — or old and new instances overlapping at :50 during a
 * deploy — each insert a row for the same hour. Two replicas covering only the
 * morning would reach 20 rows and make a half-dead day look fully covered.
 * Hour buckets are the honest unit. (ET offsets are whole hours, so bucketing
 * in the session's UTC does not change the count over an ET-day window.)
 */
async function countHeartbeats(db, start, end) {
  const row = await db('llm_dispatch_log')
    .where('created_at', '>=', start)
    .andWhere('created_at', '<', end)
    .andWhere('row_kind', 'heartbeat')
    .count({ n: db.raw("DISTINCT date_trunc('hour', created_at)") })
    .first();
  return Number(row?.n || 0);
}

/** [startOfDay, startOfNextDay) as real Dates for the ET day N days ago. */
function etDayWindow(daysAgo) {
  const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');
  const start = parseETDateTime(`${etDateString(addETDays(new Date(), -daysAgo))}T00:00`);
  const end = parseETDateTime(`${etDateString(addETDays(new Date(), -(daysAgo - 1)))}T00:00`);
  return { start, end };
}

/** A policy-day whose fallback share means a degraded primary, not one slow answer. */
function fallbackRateTripped(s) {
  return s.total >= FALLBACK_MIN_VOLUME
    && s.fallbacks >= FALLBACK_MIN_COUNT
    && s.fallbacks / s.total >= FALLBACK_RATE_THRESHOLD;
}

/**
 * Compute yesterday's exceptions. Exported for tests; takes rows already
 * aggregated per policy: { policy, total, fallbacks, failed } plus the
 * prior-7-day totals { policy, total }.
 */
function allProvidersFailedDetail(s) {
  if (s.singleLeg) {
    return `${s.failed} of ${s.total} calls failed (single-leg policy, no fallback configured — callers fell back to safe copy or errored)`;
  }
  if (s.circuitSkippedFailed > 0 || s.circuitSkippedUnattempted > 0) {
    const parts = [];
    if (s.circuitSkippedFailed > 0) parts.push(`${s.circuitSkippedFailed} skipped primary via open circuit and failed on backup`);
    if (s.circuitSkippedUnattempted > 0) parts.push(`${s.circuitSkippedUnattempted} skipped primary via open circuit before backup ran`);
    return `${s.failed} of ${s.total} calls failed (${parts.join('; ')} — callers fell back to safe copy or errored)`;
  }
  return `${s.failed} of ${s.total} calls failed on BOTH providers (callers fell back to safe copy or errored)`;
}

function detectExceptions(yesterdayStats, priorWeekStats, recorderIssue = null, absenceJudgeable = true, recentActivePolicies = null, extraSilenceExpected = null) {
  const exceptions = [];

  // Recording health FIRST — without it, "no email" is ambiguous between
  // "nothing was wrong" and "nothing was recorded at all". `recorderIssue` is
  // a COMPLETE sentence composed by the caller and rendered VERBATIM: the
  // caller is the one that knows whether the evidence says "failed", "gate
  // was off", or "partial coverage", and an earlier version of this wrapper
  // prefixed "could not write" onto an UNKNOWN-status message, contradicting
  // it (codex r7).
  if (recorderIssue) {
    exceptions.push({
      policy: '(recorder)',
      kind: 'not_recording',
      detail: recorderIssue,
    });
  }

  // Per-policy findings below come from rows that DO exist, so they are real
  // regardless of the probe — a transient probe failure must never suppress a
  // genuine provider incident that was already recorded.
  for (const s of yesterdayStats) {
    if (s.failed > 0) {
      exceptions.push({
        policy: s.policy,
        kind: 'all_providers_failed',
        // Single-leg policies (pinned sealed-exam lanes) have no fallback BY
        // DESIGN, and circuit-skipped chains only attempted the backup — never
        // report either falsely as "failed on BOTH providers" or "no fallback".
        detail: allProvidersFailedDetail(s),
      });
    }
    if (fallbackRateTripped(s)) {
      exceptions.push({
        policy: s.policy,
        kind: 'fallback_rate',
        detail: `fallback provider answered ${s.fallbacks} of ${s.total} calls (${Math.round((s.fallbacks / s.total) * 100)}%) — primary route is degraded`,
      });
    }
  }
  // gone-silent is the ONE check a broken recorder fully explains: it fires on
  // the ABSENCE of rows, which is exactly what a dead write path produces. So
  // it — and only it — is skipped when the recorder was down, or every
  // prior-week policy would report a duplicate symptom of that root cause.
  // It is likewise skipped when the day has no heartbeat coverage at all
  // (first deploy / gate previously off), where absence proves nothing.
  const yesterdayByPolicy = new Map(yesterdayStats.map((s) => [s.policy, s]));
  for (const w of (recorderIssue || !absenceJudgeable) ? [] : priorWeekStats) {
    if (EPISODIC_LANE_RE.test(w.policy)) continue; // one-shot lanes go quiet by design
    if (isSilenceExpectedPolicy(w.policy, extraSilenceExpected)) continue; // retired, backup-only, or caller gate paused
    if (w.total < SILENT_MIN_WEEKLY || yesterdayByPolicy.has(w.policy)) continue;
    // Cadence split: near-daily policies (or legacy stats without activeDays)
    // alarm on one zero day; bursty or low-volume ones need the whole recent
    // window silent. `recentActivePolicies` = policies with >=1 call in the
    // last SILENT_CONSECUTIVE_DAYS ET days; null (legacy caller/tests) means
    // no recent-window evidence, which falls back to the immediate alarm.
    const nearDaily = !EVENT_DRIVEN_POLICIES.has(w.policy) && (w.activeDays == null
      || (w.activeDays >= DAILY_CADENCE_MIN_DAYS && w.total >= DAILY_CADENCE_MIN_CALLS_PER_DAY * 7));
    if (nearDaily) {
      exceptions.push({
        policy: w.policy,
        kind: 'gone_silent',
        detail: `averaged ${Math.round(w.total / 7)} calls/day over the prior week but made ZERO calls yesterday — the feature may have stopped running`,
      });
    } else if (!recentActivePolicies || !recentActivePolicies.has(w.policy)) {
      exceptions.push({
        policy: w.policy,
        kind: 'gone_silent',
        detail: `made ${w.total} calls across ${w.activeDays} day(s) of the prior week but has now been silent for ${SILENT_CONSECUTIVE_DAYS}+ days — the feature may have stopped running`,
      });
    }
  }
  return exceptions;
}

async function loadStats(db, start, end) {
  const rows = await db('llm_dispatch_log')
    .where('created_at', '>=', start)
    .andWhere('created_at', '<', end)
    // Chain rows only: per-call and per-session ledger rows share the table
    // but describe legs, not outcomes, and would double-count every chain.
    .where('row_kind', 'chain')
    .whereNot('policy', HEARTBEAT_POLICY)
    // Max-plan runner jobs run portal code off-box with every paid key
    // removed, so their OpenAI leg stops at no_key by design. They are not
    // production route traffic: they must not move a route's fallback or
    // failure rate, or make a quiet lane look active. NULL workload stays in.
    .whereRaw('workload IS DISTINCT FROM ?', ['max_runner'])
    .groupBy('policy')
    .select('policy')
    .count({ total: '*' })
    .sum({ fallbacks: db.raw('CASE WHEN fallback_used THEN 1 ELSE 0 END') })
    .sum({ failed: db.raw('CASE WHEN ok THEN 0 ELSE 1 END') })
    // Legs configured/recorded on the worst failed chain (1 = single-leg policy
    // like pinned sealed exams; 2 = multi-provider chain), plus separate counts
    // for failed chains whose primary was short-circuited via `circuit_open`:
    //   - circuit_skipped_failed: backup actually ran and failed
    //   - circuit_skipped_unattempted: deadline/abort stopped the chain before any backup ran
    .max({ max_failure_legs: db.raw("CASE WHEN ok THEN NULL ELSE jsonb_array_length(COALESCE(failure_reasons, '[]'::jsonb)) END") })
    .sum({ circuit_skipped_failed: db.raw("CASE WHEN NOT ok AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(failure_reasons, '[]'::jsonb)) AS f WHERE f->>'reason' = 'circuit_open') AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(failure_reasons, '[]'::jsonb)) AS f WHERE f->>'reason' NOT IN ('circuit_open', 'timeout_budget_exhausted')) THEN 1 ELSE 0 END") })
    .sum({ circuit_skipped_unattempted: db.raw("CASE WHEN NOT ok AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(failure_reasons, '[]'::jsonb)) AS f WHERE f->>'reason' = 'circuit_open') AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(failure_reasons, '[]'::jsonb)) AS f WHERE f->>'reason' NOT IN ('circuit_open', 'timeout_budget_exhausted')) THEN 1 ELSE 0 END") })
    // Distinct ET days the policy actually ran — the cadence evidence the
    // gone-silent check splits on. Window bounds are already ET-day-aligned.
    .countDistinct({ active_days: db.raw("(created_at AT TIME ZONE 'America/New_York')::date") });
  return rows.map((r) => {
    const failed = Number(r.failed || 0);
    const circuitSkippedFailed = Number(r.circuit_skipped_failed || 0);
    const circuitSkippedUnattempted = Number(r.circuit_skipped_unattempted || 0);
    return {
      policy: r.policy,
      total: Number(r.total),
      fallbacks: Number(r.fallbacks || 0),
      failed,
      singleLeg: failed > 0 && circuitSkippedFailed === 0 && circuitSkippedUnattempted === 0 && Number(r.max_failure_legs) === 1,
      circuitSkippedFailed,
      circuitSkippedUnattempted,
      activeDays: Number(r.active_days || 0),
    };
  });
}

/**
 * Daily digest tick. Aggregates yesterday's ET day, emails the company inbox
 * ONLY when exceptions exist, then prunes rows past retention.
 */
// One retention DELETE: the rows older than `days` ET days. Never throws —
// the digest treats a failed prune as maintenance-only (see the call site).
async function pruneOlderThan(db, table, days) {
  try {
    const pruned = await db(table).where('created_at', '<', etDayWindow(days).start).del();
    logger.debug(`[llm-dispatch-metrics] pruned ${pruned} ${table} row(s) older than ${days} days`);
    return { pruned, error: null };
  } catch (err) {
    const error = err.message || String(err);
    logger.error(`[llm-dispatch-metrics] ${table} retention prune failed (maintenance only — digest continues): ${error}`);
    return { pruned: 0, error };
  }
}

// Recorder health for one summarized day, judged from the heartbeats written during
// it (see the long note in evaluateDigestDay). null when coverage is healthy.
function recorderIssueFor(day, heartbeats, priorHeartbeats) {
  if (heartbeats === 0 && priorHeartbeats > 0) {
    return `no heartbeat rows were recorded during ${day}, though the recorder was writing earlier in the week — either it failed or the feature was disabled for that day. Recording status for ${day} is UNKNOWN; it cannot be read as a healthy quiet day.`;
  }
  if (heartbeats === 0 && priorHeartbeats === 0) {
    return `no recorder heartbeats exist for ${day} or the 7 days before it. This is expected if GATE_LLM_DISPATCH_METRICS was enabled (or this feature deployed) within the last day — but if this message repeats tomorrow, the recorder has never successfully written and should be treated as down.`;
  }
  if (heartbeats < MIN_DAY_COVERAGE) {
    return `only ${heartbeats} of ~24 hours of ${day} have recorder heartbeats — partial coverage (deploy gap, gate toggle, or a partial outage). Dispatches during the uncovered hours may be missing from these stats, so ${day} cannot be fully trusted.`;
  }
  return null;
}

/**
 * Evaluate ONE ET day, `daysAgo` days back (1 = yesterday, the normal tick), on its
 * own windows: that day's stats, the 7 days before it, and its recent-silence
 * window. Returns { day, exceptions }. A stats-read failure alerts over SMTP and
 * rethrows, as the single-day digest always did.
 */
async function evaluateDigestDay(db, daysAgo) {
  const { etDateString, addETDays } = require('../utils/datetime-et');
  const day = etDateString(addETDays(new Date(), -daysAgo));

  // EVERY table read/write below can throw — a missing table or a dead DB
  // takes out the stats SELECTs before any analysis runs. The alert must not
  // depend on the thing it is alerting about, so a DB failure is caught here
  // and emailed over SMTP, then rethrown so cron-lock job health records the
  // failed run too. Without this, the single worst case (table gone) produced
  // silence — the exact failure this whole lane exists to eliminate.
  let yesterdayStats;
  let priorWeekStats;
  let recentStats;
  let heartbeats = 0;
  let priorHeartbeats = 0;
  try {
    const yesterday = etDayWindow(daysAgo);
    const weekBefore = etDayWindow(daysAgo + 7);
    // Recent window for the bursty-policy silence check: the last
    // SILENT_CONSECUTIVE_DAYS full ET days, the summarized day inclusive. A
    // partial-coverage day inside it can only read as MORE silence
    // (alarm-leaning), and such days already send their own partial-coverage
    // notice.
    const recent = etDayWindow(daysAgo + SILENT_CONSECUTIVE_DAYS - 1);
    [yesterdayStats, priorWeekStats, recentStats, heartbeats, priorHeartbeats] = await Promise.all([
      loadStats(db, yesterday.start, yesterday.end),
      loadStats(db, weekBefore.start, yesterday.start),
      loadStats(db, recent.start, yesterday.end),
      countHeartbeats(db, yesterday.start, yesterday.end),
      countHeartbeats(db, weekBefore.start, yesterday.start),
    ]);
  } catch (err) {
    // Stats reads failing means the day genuinely cannot be analyzed — alert
    // over SMTP (which does not depend on the DB being reported on), then
    // rethrow so cron-lock job health records the failed run. The gate check
    // in the caller already returned, so a dark deployment cannot reach this
    // email.
    const reason = err.message || String(err);
    logger.error(`[llm-dispatch-metrics] digest could not read llm_dispatch_log: ${reason}`);
    const sent = await emailAlert(day, [{
      policy: '(recorder)',
      kind: 'not_recording',
      detail: `the digest could not read llm_dispatch_log (${reason}). Recording status for ${day} is UNKNOWN — treat this as an outage until it clears, not as a quiet day.`,
    }]);
    // Tell the scheduler's catch this failure already produced its alert —
    // otherwise it would fire alertRecorderUnreachable on top and double-email
    // the same outage. Only when delivery actually SUCCEEDED (codex #3130
    // r1): claiming alerted on a failed send would suppress the scheduler's
    // fallback — the one retry that could still reach the operator after a
    // transient mail failure.
    err.alerted = !!sent?.ok;
    throw err;
  }

  // Recorder health is judged from the DAY BEING SUMMARIZED, via heartbeats
  // written hourly during it — not from a probe at digest time, which an
  // overnight recovery would pass while the lost day reported clean.
  //
  // But a day with no heartbeats is only an OUTAGE if coverage was actually
  // running: on first deploy, or after the gate was off, recordHeartbeat
  // no-opped and the day is simply unjudgeable. priorHeartbeats > 0 is the
  // evidence that coverage existed.
  // Every message is deliberately phrased as UNKNOWN rather than "the
  // recorder broke": low/zero heartbeats are equally consistent with the gate
  // having been off, and telling those apart would need persisted gate
  // history for a state only the operator can cause and would recognise.
  // What the digest owes the reader is the true statement either way: this
  // day cannot be read as healthy. Statelessness is also why EVERY
  // low-coverage state emails instead of only logging — an info log was the
  // old behavior, and it meant a recorder broken from first deploy (or an
  // outage older than the 7-day lookback) stayed silent FOREVER (codex r7).
  // The zero/zero notice self-qualifies: it is expected once on enablement
  // day, and its daily repetition is precisely the outage signal.
  const recorderIssue = recorderIssueFor(day, heartbeats, priorHeartbeats);

  // Absence checks need a day covered nearly end to end. On a partial day
  // (gate toggled, deploy gap) "policy X recorded nothing" is uninformative,
  // and with zero heartbeats it is meaningless.
  const exceptions = detectExceptions(
    yesterdayStats, priorWeekStats, recorderIssue, heartbeats >= MIN_DAY_COVERAGE,
    new Set(recentStats.map((s) => s.policy)),
    pausedByGatePolicies(),
  );
  return { day, exceptions };
}

// One email (and one standing bell) for everything the run found. A single bad day
// reads exactly as before. Several bad days in one backfill go out together, each
// line led by its day, so a later day's bell rewrite cannot hide an earlier one.
function digestEmailPayload(flaggedDays) {
  if (flaggedDays.length === 1) return { day: flaggedDays[0].day, exceptions: flaggedDays[0].exceptions };
  return {
    day: `${flaggedDays[0].day} to ${flaggedDays[flaggedDays.length - 1].day}`,
    exceptions: flaggedDays.flatMap((f) => f.exceptions.map((e) => ({ ...e, detail: `${f.day}: ${e.detail}` }))),
  };
}

/**
 * Daily digest tick. Aggregates each ET day in `days` (default: yesterday only),
 * emails the company inbox ONLY when exceptions exist, then prunes rows past
 * retention. `days` is a list of "days ago" numbers, oldest first; the catch-up
 * wrapper below passes more than one after a lost tick.
 */
async function runLlmDispatchDigest({ days = [1] } = {}) {
  const db = require('../models/db');

  // Retention pruning runs regardless of the gate (codex r2 P2: a kill-switch
  // flip must not park rows forever). The prune FAILS INDEPENDENTLY (codex r7): a
  // DELETE deadlock or lost DELETE grant says nothing about recorder health,
  // and must not abort the digest or masquerade as an outage while INSERT and
  // SELECT still work. Maintenance failure = log and carry on; a genuinely
  // dead table fails the stats reads below, which DO alert.
  const { pruned, error: pruneError } = await pruneOlderThan(db, 'llm_dispatch_log', RETENTION_DAYS);

  if (!isEnabled()) return { skipped: 'gate_off', pruned, ...(pruneError ? { pruneError } : {}) };

  // Each day on its own windows. All of them are read before anything is sent, so
  // a failing read leaves nothing half-reported and the caller's bookmark unmoved.
  const evaluated = [];
  for (const daysAgo of days) evaluated.push(await evaluateDigestDay(db, daysAgo));
  const flaggedDays = evaluated.filter((e) => e.exceptions.length > 0);
  const exceptions = flaggedDays.flatMap((e) => e.exceptions);

  let sendError = null;
  if (flaggedDays.length) {
    const payload = digestEmailPayload(flaggedDays);
    const sent = await emailExceptions(payload.day, payload.exceptions);
    if (!sent.ok) sendError = sent.error || 'unknown email error';
  } else {
    // Fall-off (2026-09-11): a clean run retires the standing exception bell. A
    // backfill that found anything leaves the bell standing, whatever its later days read.
    await require('./ops-digest-fall-off').retireIfClean('llm-dispatch-exceptions', { lockKey: 'ops-digest:llm-dispatch-exceptions' });
  }

  // An undeliverable exception email must FAIL the job (retention pruning
  // already ran above, independently) — otherwise runExclusive records a
  // healthy run, tomorrow's tick moves to a new window, and the alert is
  // silently lost. The throw lands in the scheduler's catch -> logger.error
  // -> Sentry, and cron-lock job health shows the miss.
  if (sendError) {
    throw new Error(`digest email failed with ${exceptions.length} undelivered exception(s): ${sendError}`);
  }

  logger.info(`[llm-dispatch-metrics] digest: ${exceptions.length} exception(s) over ${evaluated.length} day(s), emailed=${exceptions.length > 0}, pruned=${pruned}${pruneError ? ` pruneError=${pruneError}` : ''}`);
  return {
    exceptions,
    emailed: exceptions.length > 0,
    pruned,
    ...(evaluated.length > 1 ? { days: evaluated.map((e) => e.day) } : {}),
    ...(pruneError ? { pruneError } : {}),
  };
}

// ---- missed-tick catch-up ---------------------------------------------------
// The 6:25 tick can be lost (a deploy restart at that minute, or node-cron dropping
// a tick while the event loop is busy). Without a bookmark the day it should have
// digested is never looked at. The bookmark is one ops_email_send_state row; its
// last_sent_at is the ET midnight that ENDS the last digested day, so the first
// undigested day is simply the date of that instant. No new table.
const DIGEST_BOOKMARK_KEY = 'llm-dispatch-digest-thru';
const MAX_BACKFILL_DAYS = 7;

// { readable, at }: `at` is null for a missing row (never digested; fine) and also for
// a failed read, where `readable` is false. The two must stay apart: after a failed
// read the run may digest yesterday, but it must not move the bookmark, or the older
// days still owed behind it would be skipped for good.
async function readDigestBookmark(db) {
  try {
    const row = await db('ops_email_send_state').where({ email_key: DIGEST_BOOKMARK_KEY }).first('last_sent_at');
    return { readable: true, at: row?.last_sent_at ? new Date(row.last_sent_at) : null };
  } catch (err) {
    logger.warn(`[llm-dispatch-metrics] digest bookmark read failed (${err.code || err.name || 'error'}) — digesting yesterday only and leaving the bookmark alone`);
    return { readable: false, at: null };
  }
}

/**
 * "Days ago" numbers still to digest, oldest first. No bookmark = [1] (the normal
 * tick). Bookmark at today's midnight = [] (yesterday is already done). A longer gap
 * is capped at the newest MAX_BACKFILL_DAYS days.
 */
function missedDigestDays(bookmark, now = new Date()) {
  if (!bookmark) return [1];
  const { etDateString } = require('../utils/datetime-et');
  const toUtcDay = (dateString) => new Date(`${dateString}T00:00:00Z`).getTime();
  const gap = Math.round((toUtcDay(etDateString(now)) - toUtcDay(etDateString(bookmark))) / 86400000);
  if (gap <= 0) return [];
  if (gap > MAX_BACKFILL_DAYS) {
    logger.warn(`[llm-dispatch-metrics] ${gap} days were not digested; backfilling only the newest ${MAX_BACKFILL_DAYS}`);
  }
  const count = Math.min(gap, MAX_BACKFILL_DAYS);
  return Array.from({ length: count }, (_, i) => count - i);
}

async function stampDigestedThroughYesterday(db) {
  try {
    const now = new Date();
    await db('ops_email_send_state')
      .insert({ email_key: DIGEST_BOOKMARK_KEY, last_sent_at: etDayWindow(1).end, updated_at: now })
      .onConflict('email_key')
      .merge({ last_sent_at: etDayWindow(1).end, updated_at: now });
  } catch (err) {
    logger.warn(`[llm-dispatch-metrics] digest bookmark write failed (${err.code || err.name || 'error'}) — the next tick may repeat a day`);
  }
}

/**
 * True when a bookmark exists and says at least one finished day is undigested. The
 * midday catch-up tick asks this before taking the lock; any doubt answers false.
 */
async function digestCatchUpNeeded() {
  const bookmark = await readDigestBookmark(require('../models/db'));
  return !!bookmark.at && missedDigestDays(bookmark.at).length > 0;
}

/**
 * The scheduled entry point (both the 6:25 tick and the midday catch-up tick). It
 * digests every day since the bookmark, then moves the bookmark to the end of
 * yesterday. A run that throws leaves the bookmark where it was, so the next tick
 * retries the same days. An unreadable bookmark digests yesterday only and is not moved. With the gate off the bookmark still moves: days the
 * feature was off are not backfilled the day it is switched on.
 */
async function runLlmDispatchDigestWithCatchUp() {
  const db = require('../models/db');
  const bookmark = await readDigestBookmark(db);
  const days = missedDigestDays(bookmark.at);
  if (!days.length) return { skipped: 'already_digested' };
  const out = await runLlmDispatchDigest({ days });
  // An unreadable bookmark may hide older owed days: leave it, the next readable tick backfills.
  if (bookmark.readable) await stampDigestedThroughYesterday(db);
  return out;
}

module.exports = {
  RETENTION_DAYS,
  recordDispatch,
  recordHeartbeat,
  recordCall,
  ledgerWritesDone,
  failCall,
  ledgerCall: (...args) => trackBilledKey(() => ledgerCall(...args)),
  recordStreamedMessage,
  ledgerCallRejected,
  recordSessionUsage,
  extractUsage,
  anthropicServedModel,
  runLlmDispatchDigest,
  runLlmDispatchDigestWithCatchUp,
  digestCatchUpNeeded,
  alertRecorderUnreachable,
  detectExceptions,
  policyLabel,
  runAsReplay,
  recordedPolicyLabel,
  HEARTBEAT_POLICY,
  FALLBACK_RATE_THRESHOLD,
  FALLBACK_MIN_VOLUME,
  FALLBACK_MIN_COUNT,
  SILENT_MIN_WEEKLY,
  DAILY_CADENCE_MIN_DAYS,
  DAILY_CADENCE_MIN_CALLS_PER_DAY,
  RETIRED_POLICIES,
  BACKUP_ONLY_POLICIES,
  ON_DEMAND_POLICIES,
  EVENT_DRIVEN_POLICIES,
  SILENT_CONSECUTIVE_DAYS,
  _private: { loadStats, emailExceptions, missedDigestDays, pausedByGatePolicies, DIGEST_BOOKMARK_KEY, MAX_BACKFILL_DAYS },
};
