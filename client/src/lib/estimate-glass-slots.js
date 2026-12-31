/**
 * Glass slot-picker helpers (docs/archive/estimate-glass-plan.md, PR C) —
 * pure functions behind the glass components: slot freshness, the
 * real-data scarcity badge, and the slot-aware CTA metadata.
 *
 * All calendar math is ET wall-clock (lib/timezone.js — scheduling is ET,
 * never browser-local), mirroring the server's reserve guard in
 * server/services/slot-reservation.js so the client disables exactly the
 * slots the server would reject.
 */
import { etDateString, etParts } from './timezone';

// Matches the slot generator's minimumLeadMinutes default
// (server/services/estimate-slot-availability.js) and the reserve guard.
export const GLASS_SLOT_LEAD_MINUTES = 120;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function windowStartMinutes(windowStart) {
  const [h, m] = String(windowStart || '').split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function formatWindowStart(windowStart) {
  const mins = windowStartMinutes(windowStart);
  if (mins == null) return String(windowStart || '');
  const h24 = Math.floor(mins / 60);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins % 60).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

// Weekday name for a YYYY-MM-DD slot date. Slot dates are ET calendar
// dates; parsing at UTC noon keeps the weekday stable in any browser TZ.
export function glassSlotWeekday(dateYmd) {
  const d = new Date(`${dateYmd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return WEEKDAYS[d.getUTCDay()];
}

/**
 * A slot is stale once its window start is STRICTLY inside the booking lead
 * window (or past). Mirrors both the generator (which offers starts AT the
 * lead boundary: startMin >= earliest) and reserveSlot's guard — a slot
 * exactly two hours out is bookable everywhere.
 */
export function glassSlotIsStale(slot, now = new Date()) {
  if (!slot?.date) return false;
  const todayEt = etDateString(now);
  if (slot.date < todayEt) return true;
  if (slot.date > todayEt) return false;
  const startMins = windowStartMinutes(slot.windowStart);
  if (startMins == null) return false;
  const nowEt = etParts(now);
  return startMins < nowEt.hour * 60 + nowEt.minute + GLASS_SLOT_LEAD_MINUTES;
}

/**
 * Slot-aware CTA metadata for a selected slot: "Approve — Tue 9:00 AM".
 */
export function glassSlotMeta(slot) {
  if (!slot?.date || !slot.windowStart) return null;
  const weekday = glassSlotWeekday(slot.date);
  if (!weekday) return null;
  return {
    slotId: slot.slotId,
    date: slot.date,
    windowStart: slot.windowStart,
    dow: weekday.slice(0, 3),
    time: formatWindowStart(slot.windowStart),
    // Real technician from the availability payload — the chip must never
    // default to the wrong name for a valid slot.
    techFirstName: slot.techFirstName || null,
  };
}

// A visit more than this many days out gets its date in the Approve label.
const APPROVE_LABEL_DATE_AFTER_DAYS = 6;

/**
 * The picked slot's day and time on the Approve buttons (owner 2026-11-06): "Mon 9:00 AM"
 * inside the coming week, "Mon, Nov 23, 9:00 AM" past 6 days, where the bare weekday could
 * mean two different Mondays. Days are counted on ET calendar dates. A slot with no date
 * keeps the short form.
 */
export function approveSlotWhen(slotMeta, now = new Date()) {
  const dayMs = 86400000;
  const daysOut = Math.round((new Date(`${slotMeta.date}T12:00:00Z`) - new Date(`${etDateString(now)}T12:00:00Z`)) / dayMs);
  if (!(daysOut > APPROVE_LABEL_DATE_AFTER_DAYS)) return `${slotMeta.dow} ${slotMeta.time}`;
  const monthDay = new Date(`${slotMeta.date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${slotMeta.dow}, ${monthDay}, ${slotMeta.time}`;
}

// The glass Approve button: "Approve — Mon 9:00 AM" / "Approve — Mon, Nov 23, 9:00 AM".
export function approveSlotLabel(slotMeta, now = new Date()) {
  return `Approve — ${approveSlotWhen(slotMeta, now)}`;
}

// The customer's arrival window is the slot start plus 2 hours (owner rule; the
// same range the server prints in texts and on the appointment). '09:00' ->
// '9:00-11:00 AM'; the AM/PM shows once when both ends share it.
const ARRIVAL_WINDOW_MINUTES = 120;

function clockParts(totalMinutes) {
  const mins = ((totalMinutes % 1440) + 1440) % 1440;
  const h24 = Math.floor(mins / 60);
  return { clock: `${h24 % 12 === 0 ? 12 : h24 % 12}:${String(mins % 60).padStart(2, '0')}`, meridiem: h24 < 12 ? 'AM' : 'PM' };
}

export function arrivalWindowLabel(windowStart) {
  const start = windowStartMinutes(windowStart);
  if (start == null) return null;
  const from = clockParts(start);
  const to = clockParts(start + ARRIVAL_WINDOW_MINUTES);
  return from.meridiem === to.meridiem
    ? `${from.clock}-${to.clock} ${to.meridiem}`
    : `${from.clock} ${from.meridiem}-${to.clock} ${to.meridiem}`;
}

// "Mon, Nov 9, 9:00-11:00 AM" for the booked-card first-visit line. The date is
// the slot's ET calendar date and the window is ET wall-clock text, so no zone
// conversion happens in the browser. Null when either piece is unusable.
export function firstVisitDayAndWindow(dateYmd, windowStart) {
  const day = new Date(`${dateYmd}T12:00:00Z`);
  const window = arrivalWindowLabel(windowStart);
  if (Number.isNaN(day.getTime()) || !window) return null;
  const dayText = day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${dayText}, ${window}`;
}

/**
 * Real-data scarcity: only when the FIRST day with availability truly has
 * ≤2 open slots — "Only 1 opening tomorrow — 9:00 AM". The count comes
 * from the server's pre-curation pool (metadata.firstDayAvailability):
 * the display list is diversified-by-day and sliced, so counting IT could
 * manufacture scarcity that doesn't exist. Returns null without the
 * server count, when the day has plenty, or when its visible slots have
 * gone stale — the badge self-removes rather than overstate urgency.
 *
 * The rendered count is clamped to the day's still-bookable visible slots:
 * the server pins every scarce-first-day slot into the payload
 * (selectCustomerFacingSlots), so a visible shortfall vs openCount means a
 * window drifted inside the booking lead while the page sat open — that
 * opening is truly gone (reserveSlot would reject it), and the badge must
 * recount rather than keep advertising the fetch-time number.
 */
export function glassScarcityInfo(slots, firstDayAvailability, now = new Date()) {
  const openCount = Number(firstDayAvailability?.openCount);
  const firstDay = firstDayAvailability?.date;
  if (!firstDay || !Number.isFinite(openCount) || openCount < 1 || openCount > 2) return null;
  const daySlots = (Array.isArray(slots) ? slots : [])
    .filter((s) => s?.date === firstDay && !glassSlotIsStale(s, now));
  if (!daySlots.length) return null;
  const todayEt = etDateString(now);
  const dayDiff = Math.round(
    (Date.parse(`${firstDay}T12:00:00Z`) - Date.parse(`${todayEt}T12:00:00Z`)) / 86400000,
  );
  const when = dayDiff <= 0 ? 'today' : dayDiff === 1 ? 'tomorrow' : `on ${glassSlotWeekday(firstDay)}`;
  const times = daySlots
    .map((s) => ({ mins: windowStartMinutes(s.windowStart), label: formatWindowStart(s.windowStart) }))
    .sort((a, b) => (a.mins ?? 0) - (b.mins ?? 0))
    .map((t) => t.label);
  const count = Math.min(openCount, daySlots.length);
  return {
    count,
    label: `Only ${count} opening${count === 1 ? '' : 's'} ${when} — ${times.join(' & ')}`,
  };
}
