'use strict';

// Staff Call Ring — isolated `staff_call_ring` system_settings row keyed by E.164
// (`{ pausedNumbers: ["+1..."] }`). Staff identity/CSR attribution stays on the full env list.
const db = require('../models/db');
const logger = require('./logger');
const { staffNumberE164 } = require('../utils/phone');
const STAFF_CALL_RING_KEY = 'staff_call_ring';
const DB_READ_TIMEOUT_MS = 1000;
let warnedForwardNumberFallback = false;
let cacheGen = 0;
let cache = { conn: null, loaded: false, pausedNumbers: [], fetchedAt: 0 };
let inFlight = { conn: null, promise: null, gen: 0 };
const phoneLast4 = (v) => String(v || '').replace(/\D/g, '').slice(-4);
const maskPhone = (v) => { const d = phoneLast4(v); return d ? `***${d}` : 'unknown'; };
const errorTag = (e) => String(e?.code || (e?.message === 'STAFF_CALL_RING_TIMEOUT' ? e.message : e?.name) || 'error');
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
const parseForwardNumbers = (value) => { const s = new Set(); return String(value || '').split(',').map((n) => staffNumberE164(n.trim())).filter((n) => n && !s.has(n) && s.add(n)); };

function getConfiguredForwardNumbers(env = process.env) {
  const explicit = parseForwardNumbers(env.WAVES_FALLBACK_FORWARD_NUMBERS);
  if (explicit.length || String(env.WAVES_FALLBACK_FORWARD_NUMBERS || '').trim()) return explicit;
  const fallback = parseForwardNumbers([
    env.OWNER_PHONE, env.ADAM_PHONE, env.VIRGINIA_PHONE, env.OFFICE_MANAGER_PHONE, env.WAVES_OFFICE_MANAGER_PHONE,
  ].filter(Boolean).join(','));
  if (fallback.length && !warnedForwardNumberFallback) {
    logger.warn('[voice] WAVES_FALLBACK_FORWARD_NUMBERS is not configured; using staff phone env fallback for inbound forwarding');
    warnedForwardNumberFallback = true;
  }
  return fallback;
}

function getCsrNumberMap(env = process.env) {
  const map = new Map();
  const add = (raw, name) => { const e = staffNumberE164(raw); if (e && name && !map.has(e)) map.set(e, name); };
  String(env.WAVES_CSR_NUMBER_MAP || '').split(',').map((p) => p.trim()).filter(Boolean).forEach((pair) => {
    const idx = pair.lastIndexOf(':');
    if (idx > 0) add(pair.slice(0, idx), pair.slice(idx + 1).trim());
  });
  add(env.VIRGINIA_PHONE, 'Virginia'); add(env.ADAM_PHONE, 'Adam');
  add(env.OFFICE_MANAGER_PHONE, 'Office Manager'); add(env.WAVES_OFFICE_MANAGER_PHONE, 'Office Manager');
  add(env.OWNER_PHONE, 'Waves');
  return map;
}
function parsePausedNumbers(rawValue) {
  let obj = rawValue;
  if (typeof rawValue === 'string') { try { obj = JSON.parse(rawValue); } catch { return []; } }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.pausedNumbers)) return [];
  const seen = new Set();
  return obj.pausedNumbers.map((x) => staffNumberE164(String(x || '').trim())).filter((e) => e && !seen.has(e) && seen.add(e));
}
function setCachedPausedNumbers(pausedNumbers, conn = db, now = Date.now()) { cacheGen += 1; inFlight = { conn: null, promise: null, gen: 0 }; cache = { conn, loaded: true, pausedNumbers: [...pausedNumbers], fetchedAt: now }; }
function resetCache() { cacheGen = 0; cache = { conn: null, loaded: false, pausedNumbers: [], fetchedAt: 0 }; inFlight = { conn: null, promise: null, gen: 0 }; warnedForwardNumberFallback = false; }
function readPausedRowWithTimeout(conn) {
  if (inFlight.promise && inFlight.conn === conn && inFlight.gen === cacheGen) return inFlight.promise;
  let timer;
  const gen = cacheGen;
  const query = conn('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value', 'updated_at');
  const exec = Promise.resolve(typeof query?.timeout === 'function' ? query.timeout(DB_READ_TIMEOUT_MS, { cancel: true }) : query);
  exec.catch(() => {});
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('STAFF_CALL_RING_TIMEOUT')), DB_READ_TIMEOUT_MS); if (typeof timer.unref === 'function') timer.unref(); });
  const run = Promise.race([exec, timeout]).finally(() => { clearTimeout(timer); if (inFlight.promise === run) inFlight = { conn: null, promise: null, gen: 0 }; });
  inFlight = { conn, promise: run, gen };
  return run;
}

// Always reads DB (1s timeout) so toggles apply immediately across processes;
// retains the last known list solely as a fallback on transient DB errors.
async function getPausedForwardNumbers(conn = db, { now = Date.now() } = {}) {
  const gen = cacheGen;
  try {
    const row = await readPausedRowWithTimeout(conn);
    const paused = parsePausedNumbers(row?.value);
    if (gen === cacheGen) setCachedPausedNumbers(paused, conn, now);
    return [...paused];
  } catch (err) {
    if (cache.loaded && cache.conn === conn) {
      logger.warn(`[staff-call-ring] settings read failed (${errorTag(err)}); serving last known paused list`);
      return [...cache.pausedNumbers];
    }
    logger.warn(`[staff-call-ring] cold-start settings read failed (${errorTag(err)}); defaulting to full env ring list`);
    return [];
  }
}

function filterActiveForwardNumbers(configuredNumbers, pausedNumbers) {
  if (!Array.isArray(configuredNumbers) || configuredNumbers.length === 0) return [];
  const pausedSet = new Set(pausedNumbers || []);
  const active = configuredNumbers.filter((n) => !pausedSet.has(n));
  if (active.length === 0) {
    logger.error('[staff-call-ring] all configured staff forward numbers are paused; failing open to full configured list');
    return [...configuredNumbers];
  }
  return active;
}
function resolveEffectivePausedNumbers(configuredNumbers, pausedNumbers) {
  if (!Array.isArray(pausedNumbers) || pausedNumbers.length === 0 || !Array.isArray(configuredNumbers) || configuredNumbers.length <= 1) return [];
  const configuredSet = new Set(configuredNumbers);
  const inConfigured = pausedNumbers.filter((n) => configuredSet.has(n));
  const activeSet = new Set(filterActiveForwardNumbers(configuredNumbers, inConfigured));
  return inConfigured.filter((n) => !activeSet.has(n));
}
async function getActiveForwardNumbers(conn = db, env = process.env) {
  const configured = getConfiguredForwardNumbers(env);
  return configured.length <= 1 ? configured : filterActiveForwardNumbers(configured, await getPausedForwardNumbers(conn));
}
async function getEffectivePausedForwardNumbers(conn = db, env = process.env) {
  const configured = getConfiguredForwardNumbers(env);
  return configured.length <= 1 ? [] : resolveEffectivePausedNumbers(configured, await getPausedForwardNumbers(conn));
}
async function isForwardNumberPaused(phone, conn = db, env = process.env) {
  const e164 = staffNumberE164(phone);
  return e164 ? (await getEffectivePausedForwardNumbers(conn, env)).includes(e164) : false;
}
function buildStaffRingState({ configuredNumbers, pausedNumbers, csrMap, updatedAt = null }) {
  const configuredSet = new Set(configuredNumbers);
  const active = filterActiveForwardNumbers(configuredNumbers, pausedNumbers.filter((n) => configuredSet.has(n)));
  const activeSet = new Set(active);
  const staff = configuredNumbers.map((phone) => {
    const enabled = activeSet.has(phone);
    const last4 = phoneLast4(phone);
    return { phone, label: csrMap.get(phone) || (last4 ? `Staff (${last4})` : 'Staff'), phoneLast4: last4, enabled, canToggleOff: enabled && active.length > 1 };
  });
  return { staff, activeCount: active.length, pausedCount: configuredNumbers.length - active.length, updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null };
}
async function getStaffRingState(conn = db, env = process.env) {
  const configuredNumbers = getConfiguredForwardNumbers(env);
  const row = await conn('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value', 'updated_at');
  const pausedNumbers = parsePausedNumbers(row?.value);
  setCachedPausedNumbers(pausedNumbers, conn);
  return buildStaffRingState({ configuredNumbers, pausedNumbers, csrMap: getCsrNumberMap(env), updatedAt: row?.updated_at || null });
}

async function updateStaffRingToggle({ phone, enabled, conn = db, env = process.env }) {
  if (typeof enabled !== 'boolean') throw badRequest('enabled must be a boolean');
  const target = staffNumberE164(phone);
  const configuredNumbers = getConfiguredForwardNumbers(env);
  if (!target || !configuredNumbers.includes(target)) throw badRequest('Phone number is not in the configured staff ring list');
  const configuredSet = new Set(configuredNumbers);

  const txResult = await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [STAFF_CALL_RING_KEY]);
    const existing = await trx('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value');
    const rawPaused = parsePausedNumbers(existing?.value).filter((n) => configuredSet.has(n));
    const beforePaused = rawPaused.length >= configuredNumbers.length ? [] : rawPaused;
    const nextSet = new Set(beforePaused);
    if (enabled) nextSet.delete(target); else nextSet.add(target);
    const afterPaused = configuredNumbers.filter((n) => nextSet.has(n));
    if (configuredNumbers.every((n) => nextSet.has(n))) throw badRequest('At least one phone must stay on to receive incoming calls');
    const now = new Date();
    const payload = { value: JSON.stringify({ pausedNumbers: afterPaused }), category: 'communications', description: 'Inbound staff call ring — paused forward numbers', updated_at: now };
    await trx('system_settings').insert({ key: STAFF_CALL_RING_KEY, ...payload }).onConflict('key').merge(payload);
    return { beforePaused, afterPaused, updatedAt: now };
  });

  setCachedPausedNumbers(txResult.afterPaused, conn);
  return {
    target, targetMasked: maskPhone(target), beforePaused: txResult.beforePaused, afterPaused: txResult.afterPaused,
    state: buildStaffRingState({ configuredNumbers, pausedNumbers: txResult.afterPaused, csrMap: getCsrNumberMap(env), updatedAt: txResult.updatedAt }),
  };
}

module.exports = {
  STAFF_CALL_RING_KEY, DB_READ_TIMEOUT_MS, parseForwardNumbers, getConfiguredForwardNumbers, getCsrNumberMap,
  parsePausedNumbers, filterActiveForwardNumbers, resolveEffectivePausedNumbers, getPausedForwardNumbers,
  getEffectivePausedForwardNumbers, getActiveForwardNumbers, isForwardNumberPaused,
  buildStaffRingState, getStaffRingState, updateStaffRingToggle,
  _test: { resetCache, setCachedPausedNumbers, maskPhone },
};
