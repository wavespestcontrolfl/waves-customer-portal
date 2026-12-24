// Pure helpers for placing Calendar Reminders & Drive-Bys inline on the
// schedule (TimeGridDay, RouteListDay, MobileDispatchList, TechFieldHome).
//
// Reminders stay separate from `scheduled_services` (no customer SMS/emails,
// invoices, or close-out), while timed items occupy 30-min default blocks and
// tie into drive-time chains and open-hour availability.

import { formatTimeWindow } from './timeWindow';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ZIP5_RE = /\b(\d{5})(?:-\d{4})?\b/;
export const DEFAULT_REMINDER_DURATION_MIN = 30;
export const CALLBACK_BLOCK_SOURCE = 'lead_callback';
export const DEFAULT_CALLBACK_DURATION_MIN = 15;

export function parseReminderMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = hhmm.trim().match(HHMM_RE);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function reminderDurationMinutes(item) {
  const raw = Number(item?.durationMinutes);
  return Number.isFinite(raw) && raw >= 15 && raw <= 480 ? Math.round(raw) : DEFAULT_REMINDER_DURATION_MIN;
}

export function minsToHHMM(totalMin) {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMin)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatReminderWindow(item) {
  const startMin = parseReminderMinutes(item?.reminderTime);
  if (startMin == null) return '';
  const dur = reminderDurationMinutes(item);
  const windowStart = minsToHHMM(startMin);
  const windowEnd = minsToHHMM(Math.min(24 * 60, startMin + dur));
  return formatTimeWindow(windowStart, windowEnd) || formatReminderTime12(item.reminderTime);
}

/** Merge server-enriched schedule-feed fields (drive legs, plannedArrivalMin, lat/lng) onto strip reminders. */
export function mergeScheduleFeedReminders(stripReminders = [], feedReminders = []) {
  const byId = new Map((feedReminders || []).map((r) => [String(r.id), r]));
  if (!stripReminders?.length) return (feedReminders || []).filter((r) => r.status === 'active');
  return stripReminders.map((r) => {
    const enriched = byId.get(String(r.id));
    if (!enriched) return r;
    return { ...enriched, ...r, driveFromPrevMin: enriched.driveFromPrevMin, driveToNextMin: enriched.driveToNextMin, driveInShown: enriched.driveInShown, drivePrevName: enriched.drivePrevName, driveLateMin: enriched.driveLateMin, driveLateWindowStart: enriched.driveLateWindowStart, driveLateWindowEnd: enriched.driveLateWindowEnd, driveLegUnknown: enriched.driveLegUnknown, plannedArrivalMin: enriched.plannedArrivalMin, plannedMinutes: enriched.plannedMinutes, lat: r.lat ?? enriched.lat ?? null, lng: r.lng ?? enriched.lng ?? null, geocodeAttemptedAt: r.geocodeAttemptedAt ?? enriched.geocodeAttemptedAt ?? null };
  });
}

export function formatReminderTime12(hhmm) {
  const mins = parseReminderMinutes(hhmm);
  if (mins == null) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

export function reminderMapsUrl(address) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

export function extractZip5(address) {
  if (!address || typeof address !== 'string') return null;
  const m = address.match(ZIP5_RE);
  return m ? m[1] : null;
}

function findMatchingStopMinutes(address, items, getItemMinutes, getItemAddress) {
  const zip = extractZip5(address);
  if (!zip || !Array.isArray(items) || !items.length) return null;
  for (const item of items) {
    if (extractZip5(getItemAddress?.(item)) !== zip) continue;
    const mins = getItemMinutes?.(item);
    if (Number.isFinite(mins)) return mins + 0.5;
  }
  return null;
}

function matchesReminderScope(item, { date, assignedToId, visibleTechIds }) {
  if (!item || item.status !== 'active') return false;
  if (date && item.reminderDate && item.reminderDate !== date) return false;
  if (assignedToId && String(item.assignedToId) !== String(assignedToId)) return false;
  if (visibleTechIds && !visibleTechIds.has(String(item.assignedToId))) return false;
  return true;
}

function placeSingleReminder(item, { items, getItemMinutes, getItemAddress, requireTime, maxMinutes }) {
  const mins = parseReminderMinutes(item.reminderTime);
  if (mins != null) {
    if (maxMinutes != null && mins >= maxMinutes) return null;
    return { ...item, sortMinutes: mins, placement: 'time' };
  }
  if (requireTime || item.kind !== 'drive_by' || !item.address) return null;
  const nearby = findMatchingStopMinutes(item.address, items, getItemMinutes, getItemAddress);
  return { ...item, sortMinutes: nearby ?? -1, placement: nearby != null ? 'nearby' : 'route' };
}

export function selectInlineReminders(reminders = [], opts = {}) {
  const inline = [];
  const inlineIds = new Set();
  for (const item of reminders) {
    if (!matchesReminderScope(item, opts)) continue;
    const placed = placeSingleReminder(item, opts);
    if (!placed) continue;
    inline.push(placed);
    inlineIds.add(item.id);
  }
  inline.sort((a, b) => a.sortMinutes - b.sortMinutes || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return { inline, inlineIds };
}

export function interleaveWithReminders(items = [], inlineReminders = [], getItemMinutes) {
  if (!inlineReminders.length) {
    return items.map((item, index) => ({ type: 'item', item, index }));
  }
  const out = items.map((item, index) => ({ type: 'item', item, index, sortMin: getItemMinutes(item) }));
  const sorted = [...inlineReminders].sort((a, b) => (a.sortMinutes ?? -1) - (b.sortMinutes ?? -1));
  for (const reminder of sorted) {
    const rMin = reminder.sortMinutes ?? -1;
    let insertAt = 0;
    for (let i = 0; i < out.length; i += 1) {
      const entryMin = out[i].type === 'item' ? out[i].sortMin : (out[i].reminder.sortMinutes ?? -1);
      if (Number.isFinite(entryMin) && entryMin <= rMin) insertAt = i + 1;
    }
    out.splice(insertAt, 0, { type: 'reminder', reminder });
  }
  return out;
}

export function filterOutInlinedReminders(active = [], inlineIds = null) {
  if (!inlineIds || inlineIds.size === 0) return active;
  return active.filter((item) => !inlineIds.has(item.id));
}

export function computeDispatchInlineIds({ active, date, isMobile, dayLayout, technicians, services }) {
  const visibleTechIds = new Set((technicians || []).map((t) => String(t.id)));
  for (const s of services || []) {
    if (s.technicianId) visibleTechIds.add(String(s.technicianId));
  }
  const requireTime = !isMobile && dayLayout !== 'route';
  return selectInlineReminders(active, {
    date,
    requireTime,
    visibleTechIds: !isMobile ? visibleTechIds : null,
    maxMinutes: requireTime ? 20 * 60 : null,
  }).inlineIds;
}

export function techStopMinutes(stop, win = null) {
  const planned = win?.plannedArrivalMin ?? stop?.primary?.plannedArrivalMin;
  if (Number.isFinite(planned)) return planned;
  const raw = win?.windowStart || stop?.primary?.windowStart || stop?.primary?.window_start;
  return parseReminderMinutes(typeof raw === 'string' ? raw.slice(0, 5) : null);
}

export function computeTechInlineReminders({ active, date, stops, staff, loading = false, error = null }) {
  if (loading || error) return { inline: [], inlineIds: new Set() };
  return selectInlineReminders(active, {
    date,
    items: stops,
    assignedToId: staff?.id || null,
    getItemMinutes: (stop) => techStopMinutes(stop),
    getItemAddress: (stop) => stop?.primary?.address || '',
  });
}

export function interleaveMobileRows({ rows, sorted, reminders, dateStr, parseTime }) {
  const { inline } = selectInlineReminders(reminders, {
    date: dateStr,
    items: sorted,
    getItemMinutes: (svc) => parseTime(svc.windowStart),
    getItemAddress: (svc) => svc.address || svc.customerAddress || '',
  });
  return interleaveWithReminders(rows, inline, (entry) => (
    entry.svc ? parseTime(entry.svc.windowStart) : entry.hour * 60
  ));
}

function callbackDurationMinutes(startMin, rawEnd) {
  const endMin = parseReminderMinutes(String(rawEnd || '').slice(0, 5));
  if (endMin == null || endMin <= startMin) return DEFAULT_CALLBACK_DURATION_MIN;
  return Math.max(15, Math.min(480, endMin - startMin));
}

function projectCallbackBlock(b) {
  if (!b || b.source !== CALLBACK_BLOCK_SOURCE || !b.date) return null;
  const rawStart = String(b.startTime || b.start_time || '').slice(0, 5);
  const startMin = parseReminderMinutes(rawStart);
  if (startMin == null) return null;
  return {
    id: `block:${b.id}`,
    blockId: b.id,
    source: CALLBACK_BLOCK_SOURCE,
    sourceId: b.sourceId || b.source_id || null,
    isScheduleBlockCallback: true,
    kind: 'lead_callback',
    status: 'active',
    title: b.title || 'Booked callback',
    notes: b.notes || null,
    reminderDate: b.date,
    reminderTime: rawStart,
    durationMinutes: callbackDurationMinutes(startMin, b.endTime || b.end_time),
    assignedToId: b.technicianId || b.technician_id || null,
    address: null,
    lat: null,
    lng: null,
  };
}

export function callbackBlocksToInlineReminders(scheduleBlocks = []) {
  return (scheduleBlocks || []).map(projectCallbackBlock).filter(Boolean);
}

export function mergeCallbackBlockReminders(reminders = [], scheduleBlocks = []) {
  const callbacks = callbackBlocksToInlineReminders(scheduleBlocks);
  return callbacks.length ? [...(reminders || []), ...callbacks] : (reminders || []);
}

export function buildTimedGridReminders(reminders = [], { dayStartHour, dayEndHour, slotMin, minutesToHHMM }) {
  const timed = [];
  const laneItems = [];
  for (const reminder of reminders) {
    const startMin = parseReminderMinutes(reminder.reminderTime);
    if (startMin == null || startMin >= dayEndHour * 60) continue;
    const dispStart = Math.max(startMin, dayStartHour * 60);
    const durMin = Math.max(slotMin, reminderDurationMinutes(reminder));
    const endMin = Math.min(dayEndHour * 60, dispStart + durMin);
    timed.push({ reminder, dispStart, durationMin: Math.max(slotMin, endMin - dispStart) });
    laneItems.push({
      id: `rem:${reminder.id}`,
      windowStart: reminder.reminderTime,
      windowEnd: minutesToHHMM(endMin),
      estimatedDuration: Math.max(slotMin, endMin - dispStart),
    });
  }
  return { timed, laneItems };
}
