import { TECH_OFFLINE_ONSITE_KEY } from '../../lib/adminAuth';

// Offline "On site" arrival queue for TechHomePage.
//
// POST /api/tech/services/:id/on-site stamps arrival status only (no customer
// SMS, idempotent via alreadyOnSite). Queuing an offline "On site" tap lets a
// technician mark arrival in a dead zone and sync it automatically when signal
// returns. Scoped to one technician + ET date and cleared on every logout via
// clearStaffDeviceData(). En-route taps are deliberately NOT queued here
// because they can send customer arrival texts.

const PRE_ON_SITE_STATUSES = new Set(['pending', 'confirmed', 'rescheduled', 'en_route']);
const PERMANENT_REFUSAL_STATUSES = new Set([400, 403, 404, 409]);

function defaultStorage() {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function readQueue(storage = defaultStorage()) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(TECH_OFFLINE_ONSITE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    try { storage.removeItem(TECH_OFFLINE_ONSITE_KEY); } catch { /* ignore */ }
    return null;
  }
}

export function loadOfflineOnSiteIds({ techId, date }, storage = defaultStorage()) {
  if (!storage || !techId || !date) return [];
  const saved = readQueue(storage);
  if (!saved) return [];
  const valid = saved.techId === String(techId)
    && saved.date === date
    && Array.isArray(saved.ids);
  if (!valid) {
    try { storage.removeItem(TECH_OFFLINE_ONSITE_KEY); } catch { /* ignore */ }
    return [];
  }
  return [...new Set(saved.ids.map((id) => String(id)).filter(Boolean))];
}

function saveIds({ techId, date, ids }, existing = [], storage = defaultStorage()) {
  if (!storage || !techId || !date) return { saved: false, ids: existing };
  const unique = [...new Set((ids || []).map((id) => String(id)).filter(Boolean))];
  try {
    if (!unique.length) storage.removeItem(TECH_OFFLINE_ONSITE_KEY);
    else storage.setItem(TECH_OFFLINE_ONSITE_KEY, JSON.stringify({ techId: String(techId), date, ids: unique }));
    return { saved: true, ids: unique };
  } catch {
    return { saved: false, ids: existing };
  }
}

export function queueOfflineOnSite({ techId, date, serviceId }, storage = defaultStorage()) {
  const existing = loadOfflineOnSiteIds({ techId, date }, storage);
  if (!serviceId) return { saved: false, ids: existing };
  return saveIds({ techId, date, ids: [...existing, String(serviceId)] }, existing, storage);
}

export function removeOfflineOnSite({ techId, date, serviceId }, storage = defaultStorage()) {
  const existing = loadOfflineOnSiteIds({ techId, date }, storage);
  return saveIds({ techId, date, ids: existing.filter((id) => id !== String(serviceId)) }, existing, storage);
}

export function isOfflineNetworkError(err) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err) return false;
  if (err.name === 'TypeError' || err.name === 'AbortError') return true;
  return /failed to fetch|networkerror|load failed/i.test(String(err.message || ''));
}

// Optimistically reflect queued offline arrivals in the rendered route list
// without ever overwriting completed / cancelled / skipped stops.
export function applyOfflineOnSite(rows, queuedIds) {
  if (!Array.isArray(rows) || !Array.isArray(queuedIds) || !queuedIds.length) return rows;
  const queued = new Set(queuedIds.map(String));
  return rows.map((row) => {
    if (!row || !queued.has(String(row.id))) return row;
    if (!PRE_ON_SITE_STATUSES.has(String(row.status || 'pending'))) return row;
    return { ...row, status: 'on_site', offlineOnSiteQueued: true };
  });
}

// Replay queued on-site taps in order. Removes items the server accepted or
// permanently refused (400/403/404/409, except retryable linked-visit fan-out
// 409 visit_fanout_incomplete); keeps network, 5xx, and retryable conflict
// items so the next online event retries them.
export async function replayOfflineOnSite({ apiBase, token, techId, date, fetchImpl = fetch, storage = defaultStorage() }) {
  const ids = loadOfflineOnSiteIds({ techId, date }, storage);
  if (!ids.length || !token) return { synced: 0, remaining: ids };
  let synced = 0;
  let remaining = ids;
  for (const serviceId of ids) {
    try {
      const res = await fetchImpl(`${apiBase}/api/tech/services/${encodeURIComponent(serviceId)}/on-site`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        synced += 1;
        remaining = removeOfflineOnSite({ techId, date, serviceId }, storage).ids;
      } else if (PERMANENT_REFUSAL_STATUSES.has(res.status)) {
        const body = res.status === 409 && typeof res.json === 'function'
          ? await res.json().catch(() => null)
          : null;
        if (res.status === 409 && body?.code === 'visit_fanout_incomplete') continue;
        remaining = removeOfflineOnSite({ techId, date, serviceId }, storage).ids;
      }
    } catch {
      // Still offline — stop early and keep remaining queued items.
      break;
    }
  }
  return { synced, remaining };
}
