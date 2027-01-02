import { useEffect, useState } from 'react';
import {
  ADMIN_OFFLINE_QUOTE_NOTES_PREFIX,
  ADMIN_OFFLINE_SCHEDULE_CACHE_KEY,
  etDateString,
} from './adminAuth';

// Offline Core Mode storage and safety boundary for /admin/*:
// - Caches ONLY today + tomorrow schedule stops and those stops' per-stop
//   gate/access notes (never a full gate-code directory or customer list).
// - Technician logins cache and read ONLY their own assigned stops.
// - Snapshots expire after 24 hours (and reject future clock skew >5m).
// - Offline New Quote notes are capture-only (zero offline price math; server
//   prices once online for human review).
// - Customer SMS, "On my way" alerts, quote sends, invoice sends, and card/Tap
//   to Pay charges are hard-blocked while offline.
// - Every key written here is cleared on logout, 401, and MFA enforcement by
//   clearStaffDeviceData() in client/src/lib/adminAuth.js.

export const OFFLINE_SCHEDULE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SCHEDULE_FETCH_TIMEOUT_MS = 10_000;
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_OFFLINE_QUOTE_NOTES = 20;

export const OFFLINE_BLOCKED_MESSAGES = Object.freeze({
  sms: 'No signal. The text was not sent.',
  en_route: 'En route was not sent.',
  call: 'No signal. The call was not started.',
  quote_send: 'Offline: sending quotes requires a live connection. Save offline notes and price online.',
  charge: 'Offline: card charges and Tap to Pay require a live connection and cannot run offline.',
  invoice_send: 'Offline: sending invoices requires a live connection and cannot be sent offline.',
});

export function offlineBlockMessage(action) {
  return OFFLINE_BLOCKED_MESSAGES[action] || 'Offline: this action requires a live connection.';
}

export function isBrowserOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function useOfflineStatus() {
  const [offline, setOffline] = useState(() => isBrowserOffline());
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = () => setOffline(isBrowserOffline());
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);
  return offline;
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function allowedOfflineScheduleDates(now = Date.now()) {
  const today = etDateString(now);
  const noonUtc = Date.parse(`${today}T12:00:00Z`);
  if (!Number.isFinite(noonUtc)) return [today];
  const tomorrow = etDateString(noonUtc + 24 * 60 * 60 * 1000);
  return [today, tomorrow];
}

function isFreshTimestamp(savedAt, maxAgeMs, now = Date.now()) {
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return false;
  const age = now - savedAt;
  return age >= -CLOCK_SKEW_TOLERANCE_MS && age <= maxAgeMs;
}

function isStopAssignedToStaff(stop, staffId) {
  const assigned = stop?.technicianId ?? stop?.technician_id ?? null;
  return assigned !== null && String(assigned) === String(staffId);
}

function pickFirst(obj, keys, fallback = null) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return fallback;
}

const STOP_FIELD_MAP = [
  ['scheduledDate', ['scheduledDate', 'scheduled_date']],
  ['scheduled_date', ['scheduled_date', 'scheduledDate']],
  ['windowStart', ['windowStart', 'window_start']],
  ['window_start', ['window_start', 'windowStart']],
  ['windowEnd', ['windowEnd', 'window_end']],
  ['window_end', ['window_end', 'windowEnd']],
  ['serviceType', ['serviceType', 'service_type']],
  ['service_type', ['service_type', 'serviceType']],
  ['technicianId', ['technicianId', 'technician_id']],
  ['technician_id', ['technician_id', 'technicianId']],
  ['technicianName', ['technicianName', 'technician_name']],
  ['customerId', ['customerId', 'customer_id']],
  ['customerName', ['customerName', 'customer_name']],
  ['customerPhone', ['customerPhone', 'customer_phone']],
  ['address', ['address']],
  ['city', ['city']],
  ['zip', ['zip']],
  ['gateCode', ['gateCode', 'gate_code']],
  ['gate_code', ['gate_code', 'gateCode']],
  ['accessCode', ['accessCode', 'access_code']],
  ['accessNotes', ['accessNotes', 'access_notes']],
  ['access_notes', ['access_notes', 'accessNotes']],
  ['notes', ['notes']],
  ['estimatedDuration', ['estimatedDuration', 'estimated_duration']],
];

function sanitizePropertyAlert(alert) {
  if (typeof alert === 'string') return alert;
  if (!alert || typeof alert !== 'object' || typeof alert.text !== 'string') return null;
  return {
    type: alert.type || null,
    text: alert.text,
    severity: alert.severity || null,
    neighborhoodEntryId: alert.neighborhoodEntryId || null,
    neighborhoodEntryCode: alert.neighborhoodEntryCode || null,
    ...(alert.neighborhoodLastWorkedAt ? { neighborhoodLastWorkedAt: alert.neighborhoodLastWorkedAt } : {}),
    reportedWrong: alert.reportedWrong === true,
    ...(alert.failedHere === true ? { failedHere: true } : {}),
  };
}

// Keep only per-stop schedule fields needed for offline display and that stop's
// own gate/access alerts (propertyAlerts, read by accessLinesOf) — never
// unrelated directory tables or secrets.
function sanitizeStop(stop) {
  if (!stop || typeof stop !== 'object' || !stop.id) return null;
  const clean = {
    id: stop.id,
    status: stop.status || 'pending',
    statusLog: Array.isArray(stop.statusLog) ? stop.statusLog : [],
    propertyAlerts: Array.isArray(stop.propertyAlerts)
      ? stop.propertyAlerts.map(sanitizePropertyAlert).filter(Boolean)
      : [],
  };
  for (const [target, sources] of STOP_FIELD_MAP) {
    clean[target] = pickFirst(stop, sources, null);
  }
  return clean;
}

function sanitizeScheduleForStaff(scheduleData, { staffId, role }) {
  if (!scheduleData || typeof scheduleData !== 'object') return null;
  const isTech = role === 'technician';
  const rawServices = Array.isArray(scheduleData.services) ? scheduleData.services : [];
  const filteredServices = isTech
    ? rawServices.filter((s) => isStopAssignedToStaff(s, staffId))
    : rawServices;
  const services = filteredServices.map(sanitizeStop).filter(Boolean);

  const rawTechSummary = Array.isArray(scheduleData.techSummary) ? scheduleData.techSummary : [];
  const techSummary = rawTechSummary
    .filter((t) => !isTech || String(t?.id ?? t?.technicianId ?? '') === String(staffId))
    .map((t) => ({
      id: t.id ?? t.technicianId ?? null,
      name: t.name || '',
      services: (Array.isArray(t.services) ? t.services : [])
        .filter((s) => !isTech || isStopAssignedToStaff(s, staffId))
        .map(sanitizeStop)
        .filter(Boolean),
      completedServices: Number(t.completedServices || 0),
    }));

  return {
    date: scheduleData.date || null,
    services,
    techSummary,
    technicians: Array.isArray(scheduleData.technicians)
      ? scheduleData.technicians
        .filter((t) => !isTech || String(t?.id ?? '') === String(staffId))
        .map((t) => ({ id: t.id, name: t.name }))
      : [],
  };
}

function readScheduleStore(storage) {
  if (!storage) return null;
  try {
    const parsed = JSON.parse(storage.getItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY) || 'null');
    if (!parsed || parsed.v !== 1 || !parsed.staffId || !parsed.role || typeof parsed.days !== 'object') {
      return null;
    }
    return parsed;
  } catch {
    try { storage.removeItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY); } catch { /* ignore */ }
    return null;
  }
}

export function saveOfflineScheduleSnapshot(
  { staffId, role, date, scheduleData, now = Date.now() },
  storage = defaultStorage(),
) {
  if (!storage || !staffId || !role || !date || !scheduleData) return false;
  const allowedDates = allowedOfflineScheduleDates(now);
  if (!allowedDates.includes(date)) return false;

  const cleanData = sanitizeScheduleForStaff(scheduleData, { staffId, role });
  if (!cleanData) return false;

  const existing = readScheduleStore(storage);
  const sameOwner = existing && existing.staffId === String(staffId) && existing.role === role;
  const nextDays = {};
  if (sameOwner) {
    for (const dayKey of allowedDates) {
      const entry = existing.days[dayKey];
      if (entry && isFreshTimestamp(entry.savedAt, OFFLINE_SCHEDULE_MAX_AGE_MS, now)) {
        nextDays[dayKey] = entry;
      }
    }
  }
  nextDays[date] = { savedAt: now, data: cleanData };

  try {
    storage.setItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY, JSON.stringify({
      v: 1,
      staffId: String(staffId),
      role,
      days: nextDays,
    }));
    return true;
  } catch {
    return false;
  }
}

export function loadOfflineScheduleSnapshot(
  { staffId, role, date, now = Date.now() },
  storage = defaultStorage(),
) {
  if (!storage || !staffId || !role || !date) return null;
  const allowedDates = allowedOfflineScheduleDates(now);
  if (!allowedDates.includes(date)) return null;

  const store = readScheduleStore(storage);
  if (!store || store.staffId !== String(staffId) || store.role !== role) return null;

  const entry = store.days?.[date];
  if (!entry || !entry.data || !isFreshTimestamp(entry.savedAt, OFFLINE_SCHEDULE_MAX_AGE_MS, now)) {
    return null;
  }
  return { data: entry.data, savedAt: entry.savedAt };
}

function quoteNotesKey(staffId) {
  return `${ADMIN_OFFLINE_QUOTE_NOTES_PREFIX}${String(staffId)}`;
}

function normalizeNoteInput(input) {
  const cleanText = (v, max = 500) => String(v || '').trim().slice(0, max);
  const servicesWanted = Array.isArray(input?.servicesWanted)
    ? [...new Set(input.servicesWanted.map((s) => cleanText(s, 60)).filter(Boolean))]
    : [];
  const serviceFlags = Array.isArray(input?.serviceFlags)
    ? [...new Set(input.serviceFlags.map((k) => cleanText(k, 60)).filter((k) => /^svc[A-Z][A-Za-z0-9]*$/.test(k)))]
    : [];
  return {
    customerName: cleanText(input?.customerName, 160),
    customerPhone: cleanText(input?.customerPhone, 40),
    customerEmail: cleanText(input?.customerEmail, 160),
    address: cleanText(input?.address, 240),
    servicesWanted,
    serviceFlags,
    notes: cleanText(input?.notes, 1000),
  };
}

export function listOfflineQuoteNotes(staffId, storage = defaultStorage()) {
  if (!storage || !staffId) return [];
  try {
    const raw = JSON.parse(storage.getItem(quoteNotesKey(staffId)) || 'null');
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => item && typeof item.id === 'string' && item.pricingStatus === 'needs_online_pricing');
  } catch {
    try { storage.removeItem(quoteNotesKey(staffId)); } catch { /* ignore */ }
    return [];
  }
}

export function saveOfflineQuoteNote(staffId, input, now = Date.now(), storage = defaultStorage()) {
  if (!storage || !staffId) return null;
  const normalized = normalizeNoteInput(input);
  const hasContent = Boolean(
    normalized.customerName
    || normalized.customerPhone
    || normalized.address
    || normalized.notes
    || normalized.servicesWanted.length
    || normalized.serviceFlags.length,
  );
  if (!hasContent) return null;

  const note = {
    id: `offline-note-${now}-${Math.random().toString(36).slice(2, 8)}`,
    capturedAt: now,
    // Capture-only: zero offline price math; authoritative pricing runs online.
    pricingStatus: 'needs_online_pricing',
    ...normalized,
  };
  const existing = listOfflineQuoteNotes(staffId, storage);
  const next = [note, ...existing].slice(0, MAX_OFFLINE_QUOTE_NOTES);
  try {
    storage.setItem(quoteNotesKey(staffId), JSON.stringify(next));
    return note;
  } catch {
    return null;
  }
}

export function removeOfflineQuoteNote(staffId, noteId, storage = defaultStorage()) {
  if (!storage || !staffId || !noteId) return [];
  const next = listOfflineQuoteNotes(staffId, storage).filter((n) => n.id !== noteId);
  try {
    if (!next.length) storage.removeItem(quoteNotesKey(staffId));
    else storage.setItem(quoteNotesKey(staffId), JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

// "11:39 AM", or "Thu 8:12 PM" when that was another day.
export function formatOfflineSnapshotTime(savedAt) {
  if (!savedAt) return '';
  try {
    const at = new Date(savedAt);
    return at.toLocaleString('en-US', {
      timeZone: 'America/New_York',
      weekday: etDateString(at) === etDateString() ? undefined : 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}
