// Short-lived, token- and session-epoch-scoped in-memory SWR snapshot cache
// for read-only admin views (e.g., Dashboard feeds).
//
// Safety invariants:
//   1. Fail-closed when unauthenticated: empty/missing `waves_admin_token`
//      never reads or writes the cache.
//   2. Session isolation: scoped to `waves_admin_token` + `getStaffDeviceDataEpoch()`
//      (bumped on every sign-out, 401 redirect, and MFA hold) and cleared on
//      token changes or `storage` events.
//   3. Write invalidation: cleared whenever any /api/* mutation starts OR
//      finishes (both via portalVersion fetch watch and adminFetch), on live
//      push/SMS events, and whenever an in-flight read started before a write
//      (`expectedVersion` mismatch) so pre-write responses cannot repopulate
//      stale snapshots.
//   4. Isolated copies: payloads are cloned on write and read so callers
//      mutating state cannot corrupt cached entries.

import { getAdminUser, getStaffDeviceDataEpoch } from './adminAuth';
import { subscribeApiWrites, writesInFlight } from './portalVersion';

const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 120;

const entries = new Map();
let activeScope = '';
let mutationGeneration = 0;
let activeAdminWrites = 0;

function readAuthToken() {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem('waves_admin_token') || '';
  } catch {
    return '';
  }
}

function currentScope() {
  const token = readAuthToken();
  if (!token) return '';
  return `${token}\0${getStaffDeviceDataEpoch()}`;
}

function syncScope() {
  const scope = currentScope();
  if (scope !== activeScope) {
    entries.clear();
    activeScope = scope;
  }
  return scope;
}

function hasWriteInFlight() {
  return activeAdminWrites > 0 || (typeof writesInFlight === 'function' && writesInFlight() > 0);
}

function clonePayload(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

export function clearAdminReadCache() {
  mutationGeneration += 1;
  entries.clear();
  activeScope = currentScope();
}

export function beginAdminWrite() {
  activeAdminWrites += 1;
  mutationGeneration += 1;
  entries.clear();
}

export function endAdminWrite() {
  activeAdminWrites = Math.max(0, activeAdminWrites - 1);
  mutationGeneration += 1;
  entries.clear();
}

if (typeof subscribeApiWrites === 'function') {
  subscribeApiWrites(() => {
    clearAdminReadCache();
  });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('waves:sms-unread-changed', () => { clearAdminReadCache(); }, true);
  window.addEventListener('waves:native-notification', () => { clearAdminReadCache(); }, true);
  window.addEventListener('storage', (event) => {
    if (event?.key === null || event?.key === 'waves_admin_token') {
      clearAdminReadCache();
    }
  });
}

let swBound = null;
function onServiceWorkerMessage(event) {
  if (event?.data?.type === 'waves:push-received') clearAdminReadCache();
}
function ensureServiceWorkerPushListener() {
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : null;
  if (sw && sw !== swBound && typeof sw.addEventListener === 'function') {
    sw.addEventListener('message', onServiceWorkerMessage, true);
    swBound = sw;
  }
}
ensureServiceWorkerPushListener();

export function getAdminReadCacheContext() {
  ensureServiceWorkerPushListener();
  return {
    version: mutationGeneration,
    scope: syncScope(),
  };
}

export function readAdminCache(key, { maxAgeMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  ensureServiceWorkerPushListener();
  const scope = syncScope();
  if (!scope || hasWriteInFlight()) return null;
  const entry = entries.get(key);
  if (!entry) return null;
  const age = now - entry.cachedAt;
  if (age < 0 || age > maxAgeMs) {
    entries.delete(key);
    return null;
  }
  try {
    return { value: clonePayload(entry.value), cachedAt: entry.cachedAt };
  } catch {
    entries.delete(key);
    return null;
  }
}

export function writeAdminCache(key, value, { expectedVersion, expectedScope, now = Date.now() } = {}) {
  ensureServiceWorkerPushListener();
  const scope = syncScope();
  if (!scope || hasWriteInFlight()) return false;
  if (expectedScope !== undefined && expectedScope !== scope) return false;
  if (expectedVersion !== undefined && expectedVersion !== mutationGeneration) return false;
  let copy;
  try {
    copy = clonePayload(value);
  } catch {
    return false;
  }
  if (entries.has(key)) {
    entries.delete(key);
  } else if (entries.size >= MAX_ENTRIES) {
    const oldestKey = entries.keys().next().value;
    entries.delete(oldestKey);
  }
  entries.set(key, { value: copy, cachedAt: now });
  return true;
}

export function deleteAdminCacheEntry(key) {
  entries.delete(key);
}

// The last lists. A list here may be old: the screen that shows it
// says "Updating…" and holds its actions (HoldUntilFresh) until the server
// answers, so unlike `entries` a write or a push does not clear it. Kept in
// memory only, for one login and role, and never cloned: treat it as read-only.
// The bottom tabs keep theirs on a phone alone; a screen that holds its rows at every width asks with `anyWidth`.
const LAST_LIST_MS = 60 * 60_000;
const MAX_LAST_LISTS = 60;
const lastLists = new Map();

function lastListScope() {
  const scope = currentScope();
  return scope && `${scope}\0${getAdminUser()?.role || ''}`;
}

export function forgetLastLists() {
  lastLists.clear();
}

const keptAtThisWidth = (anyWidth) => anyWidth || window.innerWidth < 768;

export function readLastList(key, { anyWidth = false } = {}) {
  if (!keptAtThisWidth(anyWidth)) return null;
  const list = lastLists.get(key);
  if (!list) return null;
  if (list.scope === lastListScope() && Date.now() - list.keptAt < LAST_LIST_MS) return list.value;
  lastLists.delete(key);
  return null;
}

export function keepLastList(key, value, { anyWidth = false } = {}) {
  const scope = lastListScope();
  if (!scope || !keptAtThisWidth(anyWidth)) return;
  lastLists.delete(key);
  lastLists.set(key, { scope, value, keptAt: Date.now() });
  if (lastLists.size > MAX_LAST_LISTS) lastLists.delete(lastLists.keys().next().value);
}

// Call when a read starts; it returns the function that keeps the answer. An answer that lands after another person signed
// in is not kept: it belongs to the login that asked.
export function startLastList(key, options) {
  const asked = lastListScope();
  return (value) => { if (asked && asked === lastListScope()) keepLastList(key, value, options); };
}

// Loads a list before its tab is opened. A list the screen itself kept is newer, so it stays.
export async function warmLastList(key, load) {
  const scope = lastListScope();
  if (!scope || readLastList(key)) return;
  try {
    const value = await load();
    if (scope === lastListScope() && !readLastList(key)) keepLastList(key, value);
  } catch { /* the tab loads its own list when it opens */ }
}

export function _resetAdminReadCacheForTests() {
  lastLists.clear();
  activeAdminWrites = 0;
  mutationGeneration = 0;
  entries.clear();
  activeScope = '';
}
