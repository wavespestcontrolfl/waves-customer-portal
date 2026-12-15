'use strict';

/**
 * Staff Call Ring — controls which configured staff phones actively ring on
 * incoming customer calls and weekday CALL text replies.
 * Stored in its own `system_settings` row (`staff_call_ring`), keyed by E.164
 * phone (`{ pausedNumbers: ["+1..."] }`), isolated from `call_routing`.
 * Staff identity / CSR attribution stays on the full env list.
 */

const db = require('../models/db');
const logger = require('./logger');

const STAFF_CALL_RING_KEY = 'staff_call_ring';
const CACHE_TTL_MS = 30 * 1000;
const DB_READ_TIMEOUT_MS = 1000;
const NANP_11_RE = /^1[2-9]\d{2}[2-9]\d{6}$/;

let warnedForwardNumberFallback = false;
let cache = { conn: null, loaded: false, pausedNumbers: [], fetchedAt: 0 };

const phoneLast4 = (value) => String(value || '').replace(/\D/g, '').slice(-4);
const maskPhone = (value) => { const last4 = phoneLast4(value); return last4 ? `***${last4}` : 'unknown'; };
const errorTag = (err) => String(err?.code || (err?.message === 'STAFF_CALL_RING_TIMEOUT' ? err.message : err?.name) || 'error');

// Mirrors TWILIO_NUMBERS.staffNumberE164 strictly without coupling to twilio-numbers mocks.
function normalizeStaffPhone(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || /[^\d+().\-\s]/.test(text) || text.lastIndexOf('+') > 0) return null;
  const digits = text.replace(/\D/g, '');
  if (text.startsWith('+')) {
    if (digits.startsWith('1')) return NANP_11_RE.test(digits) ? `+${digits}` : null;
    return /^[2-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }
  if (digits.length === 10) return NANP_11_RE.test(`1${digits}`) ? `+1${digits}` : null;
  return digits.length === 11 && NANP_11_RE.test(digits) ? `+${digits}` : null;
}

function parseForwardNumbers(value) {
  const seen = new Set();
  return String(value || '')
    .split(',')
    .map((n) => normalizeStaffPhone(n.trim()))
    .filter((n) => n && !seen.has(n) && seen.add(n));
}

function getConfiguredForwardNumbers(env = process.env) {
  const explicit = parseForwardNumbers(env.WAVES_FALLBACK_FORWARD_NUMBERS);
  if (explicit.length || String(env.WAVES_FALLBACK_FORWARD_NUMBERS || '').trim()) return explicit;
  const envFallback = parseForwardNumbers([
    env.OWNER_PHONE, env.ADAM_PHONE, env.VIRGINIA_PHONE,
    env.OFFICE_MANAGER_PHONE, env.WAVES_OFFICE_MANAGER_PHONE,
  ].filter(Boolean).join(','));
  if (envFallback.length && !warnedForwardNumberFallback) {
    logger.warn('[voice] WAVES_FALLBACK_FORWARD_NUMBERS is not configured; using staff phone env fallback for inbound forwarding');
    warnedForwardNumberFallback = true;
  }
  return envFallback;
}

function getCsrNumberMap(env = process.env) {
  const map = new Map();
  const addEntry = (rawNumber, name) => {
    const e164 = normalizeStaffPhone(rawNumber);
    if (e164 && name && !map.has(e164)) map.set(e164, name);
  };
  String(env.WAVES_CSR_NUMBER_MAP || '').split(',').map((p) => p.trim()).filter(Boolean).forEach((pair) => {
    const idx = pair.lastIndexOf(':');
    if (idx > 0) addEntry(pair.slice(0, idx), pair.slice(idx + 1).trim());
  });
  addEntry(env.VIRGINIA_PHONE, 'Virginia');
  addEntry(env.ADAM_PHONE, 'Adam');
  addEntry(env.OFFICE_MANAGER_PHONE, 'Office Manager');
  addEntry(env.WAVES_OFFICE_MANAGER_PHONE, 'Office Manager');
  addEntry(env.OWNER_PHONE, 'Waves');
  return map;
}

function parsePausedNumbers(rawValue) {
  let obj = rawValue;
  if (typeof rawValue === 'string') {
    try { obj = JSON.parse(rawValue); } catch { return []; }
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.pausedNumbers)) return [];
  const seen = new Set();
  return obj.pausedNumbers
    .map((item) => normalizeStaffPhone(String(item || '').trim()))
    .filter((e164) => e164 && !seen.has(e164) && seen.add(e164));
}

function setCachedPausedNumbers(pausedNumbers, conn = db, now = Date.now()) {
  cache = { conn, loaded: true, pausedNumbers: [...pausedNumbers], fetchedAt: now };
}

function resetCache() {
  cache = { conn: null, loaded: false, pausedNumbers: [], fetchedAt: 0 };
  warnedForwardNumberFallback = false;
}

async function readPausedRowWithTimeout(conn) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('STAFF_CALL_RING_TIMEOUT'));
    }, DB_READ_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const queryPromise = Promise.resolve()
    .then(() => conn('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value', 'updated_at'));
  queryPromise.catch(() => {});
  try {
    return await Promise.race([queryPromise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function getPausedForwardNumbers(conn = db, { bypassCache = false, now = Date.now() } = {}) {
  if (!bypassCache && cache.loaded && cache.conn === conn && (now - cache.fetchedAt) < CACHE_TTL_MS) {
    return [...cache.pausedNumbers];
  }
  try {
    const row = await readPausedRowWithTimeout(conn);
    const paused = parsePausedNumbers(row?.value);
    setCachedPausedNumbers(paused, conn, now);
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

async function getActiveForwardNumbers(conn = db, env = process.env) {
  const configured = getConfiguredForwardNumbers(env);
  if (configured.length <= 1) return configured;
  return filterActiveForwardNumbers(configured, await getPausedForwardNumbers(conn));
}

async function isForwardNumberPaused(phone, conn = db) {
  const e164 = normalizeStaffPhone(phone);
  if (!e164) return false;
  return (await getPausedForwardNumbers(conn)).includes(e164);
}

function buildStaffRingState({ configuredNumbers, pausedNumbers, csrMap, updatedAt = null }) {
  const configuredSet = new Set(configuredNumbers);
  const active = filterActiveForwardNumbers(configuredNumbers, pausedNumbers.filter((n) => configuredSet.has(n)));
  const activeSet = new Set(active);
  const staff = configuredNumbers.map((phone) => {
    const enabled = activeSet.has(phone);
    const last4 = phoneLast4(phone);
    return {
      phone,
      label: csrMap.get(phone) || (last4 ? `Staff (${last4})` : 'Staff'),
      phoneLast4: last4,
      enabled,
      canToggleOff: enabled && active.length > 1,
    };
  });
  return {
    staff,
    activeCount: active.length,
    pausedCount: configuredNumbers.length - active.length,
    updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
  };
}

async function getStaffRingState(conn = db, env = process.env) {
  const configuredNumbers = getConfiguredForwardNumbers(env);
  const row = await conn('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value', 'updated_at');
  const pausedNumbers = parsePausedNumbers(row?.value);
  setCachedPausedNumbers(pausedNumbers, conn);
  return buildStaffRingState({
    configuredNumbers,
    pausedNumbers,
    csrMap: getCsrNumberMap(env),
    updatedAt: row?.updated_at || null,
  });
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

async function updateStaffRingToggle({ phone, enabled, conn = db, env = process.env }) {
  if (typeof enabled !== 'boolean') throw badRequest('enabled must be a boolean');
  const target = normalizeStaffPhone(phone);
  const configuredNumbers = getConfiguredForwardNumbers(env);
  if (!target || !configuredNumbers.includes(target)) {
    throw badRequest('Phone number is not in the configured staff ring list');
  }
  const configuredSet = new Set(configuredNumbers);

  const txResult = await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [STAFF_CALL_RING_KEY]);
    const existing = await trx('system_settings').where({ key: STAFF_CALL_RING_KEY }).first('value');
    const rawPaused = parsePausedNumbers(existing?.value).filter((n) => configuredSet.has(n));
    const beforePaused = rawPaused.length >= configuredNumbers.length ? [] : rawPaused;
    const nextSet = new Set(beforePaused);
    if (enabled) nextSet.delete(target);
    else nextSet.add(target);
    const afterPaused = configuredNumbers.filter((n) => nextSet.has(n));
    if (configuredNumbers.every((n) => nextSet.has(n))) {
      throw badRequest('At least one phone must stay on to receive incoming calls');
    }
    const now = new Date();
    const rowPayload = {
      value: JSON.stringify({ pausedNumbers: afterPaused }),
      category: 'communications',
      description: 'Inbound staff call ring — paused forward numbers',
      updated_at: now,
    };
    await trx('system_settings').insert({ key: STAFF_CALL_RING_KEY, ...rowPayload }).onConflict('key').merge(rowPayload);
    return { beforePaused, afterPaused, updatedAt: now };
  });

  setCachedPausedNumbers(txResult.afterPaused, conn);
  return {
    target,
    targetMasked: maskPhone(target),
    beforePaused: txResult.beforePaused,
    afterPaused: txResult.afterPaused,
    state: buildStaffRingState({
      configuredNumbers,
      pausedNumbers: txResult.afterPaused,
      csrMap: getCsrNumberMap(env),
      updatedAt: txResult.updatedAt,
    }),
  };
}

module.exports = {
  STAFF_CALL_RING_KEY,
  CACHE_TTL_MS,
  DB_READ_TIMEOUT_MS,
  parseForwardNumbers,
  getConfiguredForwardNumbers,
  getCsrNumberMap,
  parsePausedNumbers,
  filterActiveForwardNumbers,
  getPausedForwardNumbers,
  getActiveForwardNumbers,
  isForwardNumberPaused,
  buildStaffRingState,
  getStaffRingState,
  updateStaffRingToggle,
  _test: { resetCache, setCachedPausedNumbers, maskPhone },
};
