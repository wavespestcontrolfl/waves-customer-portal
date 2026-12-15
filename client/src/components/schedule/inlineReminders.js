// Pure helpers for placing Calendar Reminders & Drive-Bys inline on the
// schedule (TimeGridDay, RouteListDay, MobileDispatchList, TechFieldHome).
//
// Reminders stay separate from `scheduled_services`: they never affect stop
// counts, route durations, open booking hours, or close-out requirements.

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ZIP5_RE = /\b(\d{5})(?:-\d{4})?\b/;

export function parseReminderMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = hhmm.trim().match(HHMM_RE);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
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
    getItemMinutes: (svc) => (Number.isFinite(svc.plannedArrivalMin) ? svc.plannedArrivalMin : parseTime(svc.windowStart)),
    getItemAddress: (svc) => svc.address || svc.customerAddress || '',
  });
  return interleaveWithReminders(rows, inline, (entry) => (
    entry.svc
      ? (Number.isFinite(entry.svc.plannedArrivalMin) ? entry.svc.plannedArrivalMin : parseTime(entry.svc.windowStart))
      : entry.hour * 60
  ));
}

export function buildTimedGridReminders(reminders = [], { dayStartHour, dayEndHour, slotMin, minutesToHHMM }) {
  const timed = [];
  const laneItems = [];
  for (const reminder of reminders) {
    const startMin = parseReminderMinutes(reminder.reminderTime);
    if (startMin == null || startMin >= dayEndHour * 60) continue;
    const dispStart = Math.max(startMin, dayStartHour * 60);
    timed.push({ reminder, dispStart });
    laneItems.push({
      id: `rem:${reminder.id}`,
      windowStart: reminder.reminderTime,
      windowEnd: minutesToHHMM(Math.min(dayEndHour * 60, dispStart + slotMin)),
      estimatedDuration: slotMin,
    });
  }
  return { timed, laneItems };
}
