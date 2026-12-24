'use strict';
// Shadow spend, write, and source-age budget guard (Phase 1 Step 2).
// Shadow-only (never blocks), single autocommit upsert on root db, fail-open on DB errors.
const { AsyncLocalStorage } = require('async_hooks');
const logger = require('./logger');
const agentContext = require('./agent-control/context');
const SpokenWallet = require('./intelligence-bar/spoken-wallet');
const { gateEnvValue } = require('../config/feature-gates');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { diffDateOnlyDays, validDateOnly } = require('../utils/date-only');

const SETTING_PREFIX = 'spend_write_guard:';
const WARN_COOLDOWN_MS = 60 * 1000;
const DELEGATED_LLM_LANES = new Set(['email_classify']);
const runBudgetStore = new AsyncLocalStorage();
const delegatedLaneStore = new AsyncLocalStorage();
let cachedRootDb = null;
function getRootDb() {
  if (!cachedRootDb) cachedRootDb = require('../models/db');
  return cachedRootDb;
}

// Calibrated from 60-day live production count peaks (read 2026-12-15) and
// Fable 5.2 review: tight enough to flag runaways, shadowed 7 days first.
const BUDGETS = Object.freeze({
  'llm:default': Object.freeze({ maxPerDay: 500, maxPerRun: null, maxSourceAgeDays: null }),
  'llm:sealed_eval': Object.freeze({ maxPerDay: 1500, maxPerRun: null, maxSourceAgeDays: null }),
  'llm:shadow_judge': Object.freeze({ maxPerDay: 750, maxPerRun: null, maxSourceAgeDays: null }),
  'llm:sms-operational-actions': Object.freeze({ maxPerDay: 750, maxPerRun: null, maxSourceAgeDays: null }),
  'writer:email_expense': Object.freeze({ maxPerDay: 40, maxPerRun: 25, maxSourceAgeDays: 14 }),
  'writer:monthly_billing': Object.freeze({ maxPerDay: 75, maxPerRun: 60, maxSourceAgeDays: null }),
  'writer:payment_retry': Object.freeze({ maxPerDay: 60, maxPerRun: 40, maxSourceAgeDays: null }),
});

const lastWarnAt = new Map();

function sanitizeLaneKey(raw) {
  const cleaned = String(raw || 'unknown').trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, '_').slice(0, 64);
  return cleaned || 'unknown';
}

function resolveBudgetSpec(budgetKey) {
  if (Object.prototype.hasOwnProperty.call(BUDGETS, budgetKey)) return BUDGETS[budgetKey];
  if (String(budgetKey).startsWith('llm:')) return BUDGETS['llm:default'];
  return null;
}

function sourceAgeDaysFrom(sourceDate, todayEt) {
  if (sourceDate == null || sourceDate === '') return null;
  let sourceDay = null;
  if (typeof sourceDate === 'string' && validDateOnly(sourceDate.slice(0, 10)) && sourceDate.length === 10) {
    sourceDay = sourceDate;
  } else {
    const dt = sourceDate instanceof Date ? sourceDate : new Date(sourceDate);
    if (!Number.isNaN(dt.getTime())) sourceDay = etDateString(dt);
  }
  if (!sourceDay || !validDateOnly(sourceDay)) return null;
  return diffDateOnlyDays(sourceDay, todayEt);
}

function warnRateLimited(budgetKey, err, nowMs = Date.now()) {
  const prev = lastWarnAt.get(budgetKey) || 0;
  if (nowMs - prev < WARN_COOLDOWN_MS) return;
  lastWarnAt.set(budgetKey, nowMs);
  logger.warn(`[spend-write-guard] shadow counter write failed for ${budgetKey}: ${err?.code || err?.message || 'error'}`);
}

function parseCounterRow(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.day !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

const VALID_OBJ_SQL = `system_settings.value IS NOT NULL
  AND pg_input_is_valid(system_settings.value, 'jsonb')
  AND jsonb_typeof(system_settings.value::jsonb) = 'object'
  AND (system_settings.value::jsonb ->> 'day') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;

function incCounterJsonExpr(target) {
  return `jsonb_build_object(
    'day', ?::text,
    'count', COALESCE(CASE WHEN (${target} ->> 'count') ~ '^[0-9]+$' THEN (${target} ->> 'count')::int END, 0) + 1,
    'cap', ?::int,
    'maxRun', ?::int,
    'maxAgeDays', ?::int,
    'runExceeded', COALESCE(CASE WHEN (${target} ->> 'runExceeded') ~ '^[0-9]+$' THEN (${target} ->> 'runExceeded')::int END, 0) + ?::int,
    'ageExceeded', COALESCE(CASE WHEN (${target} ->> 'ageExceeded') ~ '^[0-9]+$' THEN (${target} ->> 'ageExceeded')::int END, 0) + ?::int,
    'lastBreachAt', CASE
      WHEN (COALESCE(CASE WHEN (${target} ->> 'count') ~ '^[0-9]+$' THEN (${target} ->> 'count')::int END, 0) + 1) > ?::int
        OR ?::int > 0 OR ?::int > 0
      THEN ?::text
      ELSE ${target} ->> 'lastBreachAt'
    END`;
}

function buildUpsertArgs(budgetKey, spec, { todayEt, yesterdayEt, tomorrowEt, runExceeded, ageExceeded, nowIso }) {
  const settingKey = `${SETTING_PREFIX}${budgetKey}`;
  const runDelta = runExceeded ? 1 : 0;
  const ageDelta = ageExceeded ? 1 : 0;
  const initialBreach = (1 > spec.maxPerDay || runDelta > 0 || ageDelta > 0) ? nowIso : null;
  const initialJson = JSON.stringify({
    day: todayEt, count: 1, cap: spec.maxPerDay, maxRun: spec.maxPerRun,
    maxAgeDays: spec.maxSourceAgeDays, runExceeded: runDelta, ageExceeded: ageDelta,
    lastBreachAt: initialBreach, prev: null,
  });
  const incBindings = [
    todayEt, spec.maxPerDay, spec.maxPerRun, spec.maxSourceAgeDays,
    runDelta, ageDelta, spec.maxPerDay, runDelta, ageDelta, nowIso,
  ];
  return {
    sql: `
      INSERT INTO system_settings (key, value, category, updated_at)
      VALUES (?, ?, 'ops', NOW())
      ON CONFLICT (key) DO UPDATE SET
        value = (
          CASE
            WHEN ${VALID_OBJ_SQL} AND (system_settings.value::jsonb ->> 'day') = ?::text
            THEN (${incCounterJsonExpr('system_settings.value::jsonb')},
              'prev', CASE
                WHEN jsonb_typeof(system_settings.value::jsonb -> 'prev') = 'object'
                  AND (system_settings.value::jsonb -> 'prev' ->> 'day') = ?::text
                THEN system_settings.value::jsonb -> 'prev'
                ELSE NULL
              END
            ))::text
            WHEN ${VALID_OBJ_SQL} AND (system_settings.value::jsonb ->> 'day') = ?::text
            THEN (EXCLUDED.value::jsonb || jsonb_build_object('prev', system_settings.value::jsonb - 'prev'))::text
            WHEN ${VALID_OBJ_SQL} AND (system_settings.value::jsonb ->> 'day') > ?::text
            THEN (
              CASE
                WHEN jsonb_typeof(system_settings.value::jsonb -> 'prev') = 'object'
                  AND (system_settings.value::jsonb -> 'prev' ->> 'day') = ?::text
                THEN (system_settings.value::jsonb || jsonb_build_object('prev', ${incCounterJsonExpr("(system_settings.value::jsonb -> 'prev')")})))
                WHEN (system_settings.value::jsonb ->> 'day') = ?::text
                THEN (system_settings.value::jsonb || jsonb_build_object('prev', EXCLUDED.value::jsonb - 'prev'))
                ELSE system_settings.value::jsonb
              END
            )::text
            ELSE EXCLUDED.value
          END
        ),
        updated_at = NOW()
      RETURNING value
    `,
    bindings: [
      settingKey, initialJson,
      todayEt, ...incBindings, yesterdayEt,
      yesterdayEt,
      todayEt, todayEt, ...incBindings, tomorrowEt,
    ],
  };
}

function evalLocalBreaches(spec, { runCount = null, sourceDate = null, todayEt }) {
  const runExceeded = Boolean(spec.maxPerRun != null && Number.isFinite(runCount) && runCount > spec.maxPerRun);
  const ageDays = spec.maxSourceAgeDays != null ? sourceAgeDaysFrom(sourceDate, todayEt) : null;
  const ageExceeded = Boolean(spec.maxSourceAgeDays != null && ageDays != null && ageDays > spec.maxSourceAgeDays);
  return { runExceeded, ageDays, ageExceeded };
}

function isTelemetryOptedOut(budgetKey) {
  if (process.env.SPEND_WRITE_GUARD_DISABLE === 'true') return true;
  const isLlm = String(budgetKey || '').startsWith('llm:');
  if (isLlm && !gateEnvValue('GATE_LLM_CALL_LEDGER') && !gateEnvValue('GATE_LLM_DISPATCH_METRICS')) return true;
  const workload = agentContext.current()?.workload || null;
  return workload === 'replay' || workload === 'sealed' || (isLlm && workload === 'max_runner');
}

function shouldSkipDbWrite(budgetKey, { conn, forceInTest }) {
  if (conn) return typeof conn.raw !== 'function';
  if (process.env.NODE_ENV === 'test' && !forceInTest) return true;
  if (!process.env.DATABASE_URL || isTelemetryOptedOut(budgetKey)) return true;
  return typeof getRootDb()?.raw !== 'function';
}

function logShadowBreach(budgetKey, todayEt, count, spec, runCount, ageDays) {
  logger.warn(
    `[spend-write-guard] shadow_breach budget=${budgetKey} day=${todayEt}`
    + ` count=${count}/${spec.maxPerDay}`
    + ` run=${runCount ?? '-'}/${spec.maxPerRun ?? '-'}`
    + ` ageDays=${ageDays ?? '-'}/${spec.maxSourceAgeDays ?? '-'}`,
  );
}

async function persistShadowCounter(targetConn, budgetKey, spec, { todayEt, yesterdayEt, tomorrowEt, runCount, ageDays, runExceeded, ageExceeded, now }) {
  const { sql, bindings } = buildUpsertArgs(budgetKey, spec, { todayEt, yesterdayEt, tomorrowEt, runExceeded, ageExceeded, nowIso: now.toISOString() });
  const res = await targetConn.raw(sql, bindings);
  const parsed = parseCounterRow(res?.rows?.[0]?.value) || { day: todayEt, count: 1 };
  const active = parsed.day === todayEt ? parsed : (parsed.prev?.day === todayEt ? parsed.prev : { day: todayEt, count: 1 });
  const dayExceeded = active.count > spec.maxPerDay;
  const breached = dayExceeded || runExceeded || ageExceeded;
  if (breached) logShadowBreach(budgetKey, todayEt, active.count, spec, runCount, ageDays);
  return { count: active.count, dayExceeded, breached };
}

async function recordShadowUsage(budgetKey, opts = {}) {
  const spec = resolveBudgetSpec(budgetKey);
  if (!spec) return { allowed: true, shadowed: true, skipped: 'unknown_budget' };
  const now = opts.now || new Date();
  const todayEt = etDateString(now);
  const yesterdayEt = etDateString(addETDays(now, -1));
  const tomorrowEt = etDateString(addETDays(now, 1));
  const { runExceeded, ageDays, ageExceeded } = evalLocalBreaches(spec, { runCount: opts.runCount ?? null, sourceDate: opts.sourceDate ?? null, todayEt });
  const base = { allowed: true, shadowed: true, day: todayEt, count: null, cap: spec.maxPerDay, runExceeded, ageExceeded, ageDays };

  if (shouldSkipDbWrite(budgetKey, opts)) return { ...base, breached: runExceeded || ageExceeded };
  const targetConn = opts.conn || getRootDb();
  try {
    const persisted = await persistShadowCounter(targetConn, budgetKey, spec, { todayEt, yesterdayEt, tomorrowEt, runCount: opts.runCount ?? null, ageDays, runExceeded, ageExceeded, now });
    return { ...base, ...persisted };
  } catch (err) {
    warnRateLimited(budgetKey, err, now.getTime());
    return { ...base, breached: runExceeded || ageExceeded, error: true };
  }
}

function withDelegatedBudget(lane, fn) {
  const next = new Set(delegatedLaneStore.getStore() || []);
  next.add(String(lane || '').trim());
  return delegatedLaneStore.run(next, fn);
}

function resolveLlmLane(route, payload) {
  if (typeof route === 'string') return route.trim();
  const explicit = payload && typeof payload === 'object' ? payload.laneId : null;
  const ambient = agentContext.current()?.laneId || null;
  return String(explicit || ambient || route?.policy || route?.model || '').trim();
}

function observeLlmDispatch(route, payload, opts = {}) {
  SpokenWallet.beforeCall(payload?.laneId); // the one place here that can stop a call: a long answer from the glasses
  const rawLane = resolveLlmLane(route, payload);
  if (DELEGATED_LLM_LANES.has(rawLane) && delegatedLaneStore.getStore()?.has(rawLane)) return;
  const budgetKey = `llm:${sanitizeLaneKey(rawLane)}`;
  void recordShadowUsage(budgetKey, opts).catch(() => {});
}

function getActiveRunBudget(budgetKey) {
  return runBudgetStore.getStore()?.get(budgetKey) || null;
}

function withRunBudget(budgetKey, fn, baseOpts = {}) {
  const existing = runBudgetStore.getStore();
  if (!baseOpts.fresh && existing?.has(budgetKey)) return fn(existing.get(budgetKey));
  const next = new Map(existing || []);
  const budget = createRunBudget(budgetKey, baseOpts);
  next.set(budgetKey, budget);
  return runBudgetStore.run(next, () => fn(budget));
}

function observeActiveRunBudget(budgetKeys, opts = {}) {
  const store = runBudgetStore.getStore();
  if (!store) return false;
  for (const key of budgetKeys) {
    const budget = store.get(key);
    if (budget) {
      budget.observeQuiet(opts);
      return true;
    }
  }
  return false;
}

function observeEmailExpense(email, opts = {}) {
  const sourceDate = email?.received_at || email?.created_at || null;
  const active = opts.runBudget || getActiveRunBudget('writer:email_expense');
  if (active) {
    active.observeQuiet({ ...opts, sourceDate });
    return;
  }
  void recordShadowUsage('writer:email_expense', { ...opts, runCount: opts.runCount ?? 1, sourceDate }).catch(() => {});
}

function createRunBudget(budgetKey, baseOpts = {}) {
  let runCount = 0;
  return {
    budgetKey,
    currentCount: () => runCount,
    observe(callOpts = {}) {
      runCount += 1;
      return recordShadowUsage(budgetKey, { ...baseOpts, ...callOpts, runCount });
    },
    observeQuiet(callOpts = {}) {
      runCount += 1;
      void recordShadowUsage(budgetKey, { ...baseOpts, ...callOpts, runCount }).catch(() => {});
    },
  };
}

function isCounterBreached(parsed) {
  if (!parsed) return false;
  const count = Number(parsed.count) || 0;
  const cap = Number(parsed.cap) || 0;
  return (cap > 0 && count > cap) || (Number(parsed.runExceeded) || 0) > 0 || (Number(parsed.ageExceeded) || 0) > 0;
}

function breachTypesOf(parsed) {
  const types = [];
  if (Number(parsed.cap) > 0 && Number(parsed.count) > Number(parsed.cap)) types.push('day');
  if ((Number(parsed.runExceeded) || 0) > 0) types.push('run');
  if ((Number(parsed.ageExceeded) || 0) > 0) types.push('age');
  return types;
}

function breachReasonFor(kind, parsed) {
  if (kind === 'day') return `day=${parsed.count}/${parsed.cap}`;
  if (kind === 'run') return `run_over=${parsed.runExceeded}`;
  return `age_over=${parsed.ageExceeded}`;
}

function collectRowBreaches(budgetKey, parsed, validDays, out) {
  const seenDays = new Set();
  for (const entry of [parsed, parsed?.prev]) {
    if (!entry || typeof entry !== 'object' || typeof entry.day !== 'string') continue;
    const types = breachTypesOf(entry);
    if (seenDays.has(entry.day) || !validDays.has(entry.day) || !types.length) continue;
    seenDays.add(entry.day);
    for (const kind of types) {
      const itemKey = `${entry.day}:${budgetKey}:${kind}`;
      out.ids.push(`${entry.day}:${budgetKey} (${breachReasonFor(kind, entry)})`);
      out.itemKeys.push(itemKey);
    }
    out.byBudget[`${entry.day}:${budgetKey}`] = {
      budget: budgetKey, day: entry.day, count: entry.count, cap: entry.cap,
      runExceeded: entry.runExceeded || 0, ageExceeded: entry.ageExceeded || 0, types,
    };
  }
}

async function findRecentSpendWriteBreaches(conn = null, { now = new Date() } = {}) {
  const dbConn = conn || getRootDb();
  const todayEt = etDateString(now);
  const yesterdayEt = etDateString(addETDays(now, -1));
  const validDays = new Set([todayEt, yesterdayEt]);
  const rows = await dbConn('system_settings')
    .where('key', 'like', `${SETTING_PREFIX}%`)
    .select('key', 'value');

  const out = { ids: [], itemKeys: [], byBudget: {} };
  for (const row of rows || []) {
    const budgetKey = String(row.key || '').slice(SETTING_PREFIX.length);
    const parsed = parseCounterRow(row.value);
    if (parsed) collectRowBreaches(budgetKey, parsed, validDays, out);
  }
  return { count: out.ids.length, ids: out.ids, itemKeys: out.itemKeys, detail: { window: [yesterdayEt, todayEt], budgets: out.byBudget } };
}

function resetWarnCooldownForTest() {
  lastWarnAt.clear();
}

module.exports = {
  SETTING_PREFIX,
  BUDGETS,
  DELEGATED_LLM_LANES,
  resolveBudgetSpec,
  sourceAgeDaysFrom,
  recordShadowUsage,
  observeLlmDispatch,
  observeEmailExpense,
  createRunBudget,
  withRunBudget,
  withDelegatedBudget,
  observeActiveRunBudget,
  getActiveRunBudget,
  findRecentSpendWriteBreaches,
  _test: { parseCounterRow, isCounterBreached, isTelemetryOptedOut, resetWarnCooldownForTest },
};
