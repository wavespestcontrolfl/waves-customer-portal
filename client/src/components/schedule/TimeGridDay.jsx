import VisitDetailsButton from './VisitDetailsButton';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
// Square-style day-view time grid for Dispatch.
// Tech columns × 30-min time rows from 6 AM → 8 PM. Drag a block to a new (tech, time)
// to reschedule + reassign. Click a block to open the existing edit modal.
//
// Endpoints used (already exist):
//   PUT  /admin/schedule/:id/assign         { technicianId }
//   POST /admin/dispatch/:id/reschedule     { newDate, newWindow, reasonCode, reasonText, notifyCustomer }
import { useMemo, useState, useCallback, useRef, useEffect } from 'react';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  useDndContext,
  pointerWithin,
} from '@dnd-kit/core';
import { BookOpen, Leaf, ShieldCheck } from 'lucide-react';
import { Badge, cn } from '../ui';
import RescheduleConfirmModal from './RescheduleConfirmModal';
import DispatchReadinessStrip from './DispatchReadinessStrip';
import {
  SERIES_ACK_REQUIRED,
  apiErrorMessage,
  fetchSeriesMovePreview,
  isCollectivePreview,
  parseSeriesAckError,
  seriesAckPayload,
  seriesMoveSummary,
} from './seriesMove';
import { useBulkSlotConflicts } from './useSlotConflicts';
import { openHoursForTech, formatOpenHour, hourToHHMM, useHourClock } from './openHours';
import { useBoardOpenTimes, LitHours } from './BoardOpenTimes';
import { getAdminUser } from '../../lib/adminAuth';
import { buildTimedGridReminders } from './inlineReminders';
import { TimeGridReminderBlock } from './InlineReminderCard';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// A lane takes new work (a visit from another lane or the rail, a
// drag-create, an Open hour) only when its technician is on the assignable
// roster and not marked out for the day. The server refuses any other
// assignment (assertAssignableTechnician, 422 TECH_NOT_ASSIGNABLE).
function takesNewWork(lane) {
  return lane.rostered === true && !lane.outToday;
}

// A drop that changes nothing, a drop into a lane that takes no new work,
// or a technician's drop in another lane (or the rail). A drop in another
// lane is a reassignment, and PUT /admin/schedule/:id/assign is
// office-only: a technician can move a visit in time inside its own lane,
// never across lanes.
function dropRefused(fromTech, toTech, fromMin, toMin, toLane) {
  if (fromTech === toTech) return fromMin === toMin;
  if (toLane && !takesNewWork(toLane)) return true;
  return getAdminUser()?.role !== 'admin';
}

// Grid runs 6am–8pm; every displayed row is bookable (creation, drops,
// drag-create) — there is no earliest-start floor (owner ruling 2026-08-27;
// the server's window validator, scheduling/window-rules.js, only requires
// on-the-hour starts that end by DAY_END_HOUR).
const DAY_START_HOUR = 6;
const DAY_END_HOUR = 20;
const SLOT_MIN = 30;
const SLOT_HEIGHT = 32;
const SLOT_COUNT = ((DAY_END_HOUR - DAY_START_HOUR) * 60) / SLOT_MIN;
const GRID_HEIGHT = SLOT_COUNT * SLOT_HEIGHT;
const COL_MIN_WIDTH = 200;
const TIME_AXIS_WIDTH = 64;

// Monochrome accent palette for per-tech column headers / block left-borders.
// Cycles per tech order. Avoids hue to keep the V2 zinc ramp intact.
const TECH_ACCENT_COLORS = ['#18181B', '#52525B', '#A1A1AA', '#D4D4D8'];
function techAccent(idx) {
  return TECH_ACCENT_COLORS[idx % TECH_ACCENT_COLORS.length];
}

function isLawnService(service) {
  return /lawn|turf/.test(String(service?.serviceType || '').toLowerCase());
}

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || '';
}

function parseISODate(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
}

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function bulkSelectHint(onToggleSelect) {
  return onToggleSelect ? '\nShift+click to select for bulk actions' : '';
}

function isAllDayAssignedStop(service) {
  if (!service.technicianId) return false;
  const startMin = parseHHMM(service.windowStart);
  return startMin == null || startMin >= DAY_END_HOUR * 60;
}

function dayGridBulkState({ allowBulkActions, selection, pending, date, toggleSelection, onCreateSlot, handleCreateSlot }) {
  return {
    bulkToggle: allowBulkActions ? toggleSelection : undefined,
    confirmDate: pending?.fromDate || date,
    showBulkBar: allowBulkActions && selection.size > 0,
    createSlotHandler: onCreateSlot ? handleCreateSlot : undefined,
  };
}

function pruneSelection(prev, services, allowBulkActions) {
  if (prev.size === 0) return prev;
  if (!allowBulkActions) return new Set();
  const ids = new Set(services.map((s) => s.id));
  const filtered = new Set(Array.from(prev).filter((id) => ids.has(id)));
  return filtered.size === prev.size ? prev : filtered;
}

function resolveRescheduleAnchor(pending, fallbackDate, target) {
  const baseDate = pending.fromDate || fallbackDate;
  const [newDate, newWindow, landMin] = target
    ? [target.date, target.window, parseHHMM(target.window)]
    : [baseDate, pending.newWindow, pending.toMin];
  return { newDate, newWindow, moves: newDate !== baseDate || pending.fromMin !== landMin };
}

function todayETIso() {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  } catch {
    return toISODate(new Date());
  }
}

function isSameISODate(a, b) {
  return a && b && a === b;
}

const DOW_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw new Error(text || `${r.status} ${r.statusText}`);
    }
    return r.json();
  });
}

// adminFetch throws the raw response body; the visit routes answer JSON
// { error } — show the sentence, not the envelope.
function friendlyServerError(err) {
  const raw = String((err && err.message) || err || '');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.error) return String(parsed.error);
  } catch { /* not JSON */ }
  return raw;
}

function parseHHMM(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (isNaN(hh) || isNaN(mm)) return null;
  return hh * 60 + mm;
}

function minutesToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function minutesToLabel(min) {
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'AM' : 'PM';
  return m === 0 ? `${h12} ${ap}` : `${h12}:${String(m).padStart(2, '0')}`;
}

// Prefer the actual window (windowEnd - windowStart) since the DB's
// estimated_duration_minutes column is often null. Falls back to 30.
function effectiveDuration(svc) {
  if (svc?.estimatedDuration && svc.estimatedDuration > 0) return svc.estimatedDuration;
  const start = parseHHMM(svc?.windowStart);
  const end = parseHHMM(svc?.windowEnd);
  if (start != null && end != null && end > start) return end - start;
  return 30;
}

// The booking's own length: its window span. The feed fills a missing
// estimate with 60, so the estimate is only the base when the window is not
// a valid span.
function bookedLength(svc) {
  const start = parseHHMM(svc?.windowStart);
  const end = parseHHMM(svc?.windowEnd);
  return start != null && end != null && end > start ? end - start : effectiveDuration(svc);
}

function minutesToTopPx(min) {
  return ((min - DAY_START_HOUR * 60) / SLOT_MIN) * SLOT_HEIGHT;
}

// The arrival window quoted to a customer is 2 hours from the start (server
// ARRIVAL_WINDOW_MINUTES), while the booked row stays one hour.
const ARRIVAL_WINDOW_MIN = 120;
// Planned arrival outside the window the customer was told: a genuine alert (red left edge).
const OUTSIDE_WINDOW_EDGE = '#DC2626';
// A hairline across the middle of a 30-minute row (the 15-minute mark).
const QUARTER_LINE = 'linear-gradient(to bottom, transparent calc(50% - 0.5px), #F7F7F8 calc(50% - 0.5px), #F7F7F8 calc(50% + 0.5px), transparent calc(50% + 0.5px))';

// Where the visit sits on the day's PLANNED route (GET /admin/schedule stamps
// plannedArrivalMin / plannedMinutes from the route model, owner 2026-11-24):
// the block starts at the planned arrival and is as tall as the planned
// on-site minutes. Null (draw the booked window as before) when either field
// is missing, or the arrival falls outside the grid.
function plannedInterval(svc) {
  const at = svc?.plannedArrivalMin;
  const mins = svc?.plannedMinutes;
  if (!Number.isFinite(at) || !Number.isFinite(mins) || mins <= 0) return null;
  if (at < DAY_START_HOUR * 60 || at >= DAY_END_HOUR * 60) return null;
  // The real planned end: lanes and height follow the route, not a 30-minute
  // floor (a 15-minute re-service must not share a lane with the stop after).
  return { start: at, end: Math.min(DAY_END_HOUR * 60, at + mins), minutes: mins };
}

// A moved or resized row's plan is the old route's: until the refreshed
// plan arrives it draws from its booked window (optimistic edits only).
function withoutPlan(s) {
  return { ...s, plannedArrivalMin: null, plannedMinutes: null, plannedStopArrivalMin: null, plannedStopKey: null };
}
// Shortest drawn planned block: one 14px text line. Smaller real heights
// (a 15-minute stop is 16px) are drawn as they are down to this.
const MIN_PLANNED_PX = 16;

// "10:45" (the axis carries AM/PM).
function plannedClock(min) {
  const h12 = Math.floor(min / 60) % 12 || 12;
  return `${h12}:${String(min % 60).padStart(2, '0')}`;
}

// "8" or "8:30": an hour-aligned window reads as bare hours.
function windowHour(min) {
  const h12 = Math.floor(min / 60) % 12 || 12;
  return min % 60 === 0 ? String(h12) : `${h12}:${String(min % 60).padStart(2, '0')}`;
}

// "9:00 AM - 11:00 AM" (the feed's told.window) as minutes, or null.
function parseToldWindow(text) {
  const m = String(text || '').match(/(\d{1,2}):(\d{2})\s*([AP]M)\s*[-–—]\s*(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return null;
  const at = (h, mm, ap) => ((Number(h) % 12) + (/p/i.test(ap) ? 12 : 0)) * 60 + Number(mm);
  const start = at(m[1], m[2], m[3]);
  const end = at(m[4], m[5], m[6]);
  // A window across midnight (11 PM - 1 AM) ends the next day.
  return { start, end: end < start ? end + 24 * 60 : end };
}

// "5–7 PM" / "11 AM–1 PM" for the tooltips.
function windowSpanText(start, end) {
  const ap = (m) => (m < 12 * 60 || m >= 24 * 60 ? 'AM' : 'PM');
  const h = (m) => windowHour(m % (24 * 60));
  return ap(start) === ap(end) ? `${h(start)}–${h(end)} ${ap(end)}` : `${h(start)} ${ap(start)}–${h(end)} ${ap(end)}`;
}

// "8:15 PM" for the tooltips.
function clockWithAp(min) {
  // Past midnight (the route runs on): the next day's clock, marked.
  const day = min >= 24 * 60;
  const clock = min % (24 * 60);
  return `${plannedClock(clock)} ${clock < 12 * 60 ? 'AM' : 'PM'}${day ? ' (+1 day)' : ''}`;
}

// The arrival window a planned block is held to:
// { label: "window 8–10", range: "8–10 AM", outside, side, source }.
//  - source 'told': the promise the customer was told (feed `told`, hour
//    level, for this day); a planned arrival outside it is the alert;
//  - a day-only promise has no hour: null (no chip, no alert);
//  - source 'booked': no recorded promise (none, unreadable, another day, a
//    technician's feed): the booked start plus 2 hours as a chip only, never
//    the red edge.
function plannedWindow(svc, plannedStart) {
  const told = svc.told;
  if (told?.level === 'day') return null;
  const recorded = told?.level === 'hour' ? parseToldWindow(told.window) : null;
  const sameDay = !told?.date || !svc.scheduledDate || String(told.date).slice(0, 10) === String(svc.scheduledDate).slice(0, 10);
  if (recorded && sameDay) {
    return {
      label: `window ${windowHour(recorded.start)}–${windowHour(recorded.end)}`,
      range: windowSpanText(recorded.start, recorded.end),
      outside: plannedStart < recorded.start || plannedStart > recorded.end,
      side: plannedStart < recorded.start ? 'before' : 'after',
      at: plannedStart,
      source: 'told',
    };
  }
  const ws = parseHHMM(svc.windowStart);
  if (ws == null) return null;
  return {
    label: `window ${windowHour(ws)}–${windowHour(ws + ARRIVAL_WINDOW_MIN)}`,
    range: windowSpanText(ws, ws + ARRIVAL_WINDOW_MIN),
    outside: false,
    at: plannedStart,
    source: 'booked',
    // Why no promise is held against: nothing on this feed (no `told`: the
    // technician's feed, a day past the 14-day read, a gate off), none made,
    // a promise whose time cannot be read, or one made for another date.
    reason: !told ? 'not-shown' : told.level !== 'hour' ? 'none' : !recorded ? 'unreadable' : 'other-date',
  };
}

// A planned time the grid cannot draw (before 6 AM or from 8 PM): the block
// keeps its booked spot, but the promise is still checked against this time.
function offGridPlannedStart(svc) {
  const at = svc?.plannedArrivalMin;
  const mins = svc?.plannedMinutes;
  return Number.isFinite(at) && Number.isFinite(mins) && mins > 0 ? at : null;
}

// Tooltip line for a block drawn at its booked spot with a planned time off the grid.
function offGridTitleLine(at, promise) {
  // Both times, labelled: the service's own planned start, and where the van
  // reaches the stop (which the promise is judged at; they differ for a later
  // service of a group).
  const own = `Service planned ${clockWithAp(at)} (off the grid)`;
  if (!promise) return `\n${own}`;
  const window = `${promise.source === 'told' ? 'window' : 'booked window'} ${promise.range}`;
  const verdict = promise.outside ? ` · ${promise.side} the promise` : '';
  return `\n${own} · stop reached ${clockWithAp(promise.at)} · ${window}${verdict}`;
}

// Square-style flat color blocks. Default/scheduled → blue-500;
// active states darken; completed fades to grey; skipped stays red.
// White text reads on every non-completed bg.
function statusBlockClasses(status) {
  switch (status) {
    case 'completed': return 'bg-zinc-200 text-zinc-500';
    case 'skipped':   return 'bg-alert-bg text-alert-fg';
    case 'on_site':   return 'bg-zinc-900 text-white';
    case 'en_route':  return 'text-white';
    case 'confirmed': return 'text-white';
    default:          return 'text-white';
  }
}

// Inline fill for the Square-blue states. Tailwind doesn't ship the
// exact #3B82F6 / #1E40AF tokens we want here, so we set them as
// inline backgrounds and skip a class+arbitrary-value combo.
function statusBlockFill(status) {
  switch (status) {
    case 'en_route':  return '#1E40AF'; // blue-800 — actively heading
    case 'on_site':   return null;      // bg-zinc-900 already applied
    case 'completed': return null;      // bg-zinc-200 already applied
    case 'skipped':   return null;      // bg-alert-bg already applied
    case 'confirmed': return '#3B82F6'; // blue-500 — Square default
    default:          return '#3B82F6';
  }
}

// Greedy interval-scheduling lane layout: overlapping services share a
// cluster; within a cluster each is placed in the first lane whose last
// assigned service ends at or before this one starts. Returns a Map
// keyed by service.id → { laneIdx, laneCount }.
function computeLanes(services) {
  const result = new Map();
  const items = services
    .map((s) => {
      // A planned block is laid out by the interval it is DRAWN at, so
      // back-to-back stops stack full width.
      const planned = plannedInterval(s);
      if (planned) return { svc: s, start: planned.start, end: planned.end };
      const start = parseHHMM(s.windowStart);
      const endRaw = parseHHMM(s.windowEnd);
      const dur = effectiveDuration(s);
      const end = endRaw != null ? endRaw : (start != null ? start + dur : null);
      // Lanes are computed from the DISPLAYED interval (see the render
      // clip): a visit that starts before the grid's first row is clipped to
      // the part that falls inside the grid; one wholly before it collapses
      // to a compact block pinned on the first row. Two such pinned blocks
      // overlap on screen even when their real times don't, so they get
      // separate lanes.
      const rawStart = start ?? 0;
      const rawEnd = end ?? rawStart + 30;
      const dispStart = Math.max(rawStart, DAY_START_HOUR * 60);
      return { svc: s, start: dispStart, end: Math.max(rawEnd, dispStart + SLOT_MIN) };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const clusters = [];
  items.forEach((item) => {
    let cluster = clusters.find((c) =>
      c.items.some((x) => x.start < item.end && x.end > item.start)
    );
    if (!cluster) {
      cluster = { items: [] };
      clusters.push(cluster);
    }
    cluster.items.push(item);
  });

  clusters.forEach((cluster) => {
    const lanes = [];
    cluster.items.forEach((item) => {
      let laneIdx = lanes.findIndex((e) => e <= item.start);
      if (laneIdx === -1) { laneIdx = lanes.length; lanes.push(item.end); }
      else { lanes[laneIdx] = item.end; }
      result.set(item.svc.id, { laneIdx, laneCount: 0 });
    });
    const laneCount = lanes.length;
    cluster.items.forEach((item) => {
      result.get(item.svc.id).laneCount = laneCount;
    });
  });

  return result;
}

function WeekStrip({ date, onDateChange }) {
  const selected = parseISODate(date) || new Date();
  const sunday = new Date(selected);
  sunday.setDate(selected.getDate() - selected.getDay());
  const todayIso = toISODate(new Date());
  const days = Array.from({ length: 7 }).map((_, i) => {
    const d = new Date(sunday);
    d.setDate(sunday.getDate() + i);
    return { iso: toISODate(d), dow: DOW_LABELS[i], dom: d.getDate() };
  });
  return (
    <div
      className="flex bg-white"
      style={{ borderBottom: '1px solid #E4E4E7' }}
    >
      {days.map((d) => {
        const isSel = isSameISODate(d.iso, date);
        const isToday = isSameISODate(d.iso, todayIso);
        return (
          <button
            key={d.iso}
            type="button"
            onClick={() => onDateChange?.(d.iso)}
            className={cn(
              'flex-1 flex flex-col items-center justify-center py-2 text-zinc-900 u-focus-ring',
              isSel ? 'bg-zinc-900 text-white' : 'hover:bg-zinc-50',
            )}
            style={{ minWidth: 40 }}
          >
            <span className={cn(
              'text-14 uppercase tracking-label',
              isSel ? 'text-zinc-300' : 'text-ink-tertiary',
            )}>{d.dow}</span>
            <span className={cn(
              'u-nums text-14',
              isSel ? 'font-medium' : isToday ? 'font-medium text-zinc-900' : '',
            )}>{d.dom}</span>
            {isToday && !isSel && (
              <span
                className="mt-0.5"
                style={{ width: 4, height: 4, borderRadius: '50%', background: '#18181B' }}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

function NowLine() {
  const [nowMin, setNowMin] = useState(() => {
    const n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  });
  useEffect(() => {
    const t = setInterval(() => {
      const n = new Date();
      setNowMin(n.getHours() * 60 + n.getMinutes());
    }, 60000);
    return () => clearInterval(t);
  }, []);
  if (nowMin < DAY_START_HOUR * 60 || nowMin >= DAY_END_HOUR * 60) return null;
  const top = minutesToTopPx(nowMin);
  return (
    <div
      className="absolute left-0 right-0 pointer-events-none z-40"
      style={{ top }}
    >
      <div
        style={{
          position: 'absolute',
          left: -5,
          top: -4,
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: '#C8312F',
        }}
      />
      <div style={{ height: 1, background: '#C8312F' }} />
    </div>
  );
}

// Completed visit whose closeout (invoice / report / completion text) is
// still owed — the dispatch page's owesCompletion predicate decides; this
// is the only visible cue on the grid that the visit still needs a resume.
function CloseoutOwedChip({ onClick }) {
  const className = 'inline-flex items-center h-4 px-1 rounded-xs bg-alert-bg text-alert-fg text-10 font-medium uppercase tracking-label whitespace-nowrap';
  if (onClick) {
    // All-day strip: the stop's own button opens the customer profile, so
    // the chip carries the resume action itself (Codex #3799 r1).
    return (
      <button type="button" onClick={onClick} className={cn(className, 'u-focus-ring')} title="Resume closeout">
        Closeout owed
      </button>
    );
  }
  return <span className={className}>Closeout owed</span>;
}

// "~9 min drive in": the drive into this stop, from the day route's
// straight-line legs (GET /admin/schedule), as the phone list shows it
// (owner 2026-10-05). The server stamps each leg on one card only
// (driveInShown), so it shows once; null when the payload carries none.
function driveInLabel(service) {
  if (!service.driveInShown || !Number.isFinite(service.driveFromPrevMin)) return null;
  return `~${service.driveFromPrevMin} min drive in`;
}

// The promise check of a block: against the planned stop arrival when the
// block is drawn at its planned time, else (planned time off the grid) against
// that time with the block kept at its booked spot.
function blockPromise(service, planned) {
  const offGridAt = planned ? null : offGridPlannedStart(service);
  const checkedAt = planned ? planned.start : offGridAt;
  if (checkedAt == null) return { promise: null, offGridAt };
  const at = Number.isFinite(service.plannedStopArrivalMin) ? service.plannedStopArrivalMin : checkedAt;
  return { promise: plannedWindow(service, at), offGridAt };
}

// The window chip's tooltip: what the window is, and when it is not a promise, why.
const BOOKED_WINDOW_WHY = {
  'none': 'no promise on record',
  'not-shown': 'promise not shown on this feed',
  'unreadable': 'promise time not readable',
  'other-date': 'promise was for another date',
};
function promiseChipTitle(promise) {
  if (promise?.source === 'told') return 'Promised arrival window';
  return `Booked arrival window (${BOOKED_WINDOW_WHY[promise?.reason] || BOOKED_WINDOW_WHY.none})`;
}

// Tooltip line for a planned block.
function plannedTitleLine(planned, promise) {
  // The alert is judged at the stop arrival: quote that time, not a later
  // service's own start.
  const outside = promise?.outside
    ? ` — outside the ${promise.label} (stop reached ${plannedClock(promise.at)})`
    : '';
  return `\nPlanned arrival ${plannedClock(planned.start)} · ${planned.minutes} min${outside}`;
}

// A planned block's head row: route number (one-line blocks only), planned
// arrival, and the promised-window chip at the right. A one-line block also
// carries the name, service and minutes on this row.
function PlannedHeadline({ service, planned, promise, promiseTitle, oneLine, routeOrder, gutter, nameRow }) {
  return (
    <div className="flex items-center gap-1 min-w-0" style={{ paddingRight: gutter }}>
      {oneLine && routeOrder != null && (
        <span
          className="shrink-0 u-nums text-14 font-medium bg-white/85 text-zinc-700 px-1 rounded-xs"
          style={{ minWidth: 14, textAlign: 'center', lineHeight: '14px' }}
        >{routeOrder}</span>
      )}
      <span className="u-nums shrink-0 opacity-90">{plannedClock(planned.start)}</span>
      {oneLine && nameRow}
      {oneLine && (
        <span className="opacity-80 truncate min-w-0">
          · {serviceDisplayName(service)} · <span className="u-nums">{planned.minutes} min</span>
        </span>
      )}
      {promise && (
        <span
          className="shrink-0 ml-auto rounded-xs bg-white/20 px-1 u-nums opacity-90 whitespace-nowrap"
          style={{ fontSize: 14 }}
          title={promiseTitle}
        >{promise.label}</span>
      )}
    </div>
  );
}

function AppointmentBlock({ service, top, height, planned = null, durationMin, laneIdx = 0, laneCount = 1, onEdit, onResize, onProtocol, onTreatmentPlan, onViewAudit, onViewCustomer, owesCompletion, isSelected, onToggleSelect, routeOrder, accent, routeStale = false }) {
  // A move awaiting confirmation changes the route: the server's legs are
  // stale until the refresh, so they hide.
  const drive = routeStale ? null : driveInLabel(service);
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `svc-${service.id}`,
    data: { service },
  });

  const [resizeHeight, setResizeHeight] = useState(null);
  const minHeight = planned ? MIN_PLANNED_PX : SLOT_HEIGHT - 2;
  const effectiveHeight = resizeHeight != null ? resizeHeight : Math.max(height, minHeight);
  const hasAuditAction = service.status === 'completed' && onViewAudit && (service.customerId || service.customer_id);
  const hasProtocolAction = !!onProtocol;
  const hasPlanAction = isLawnService(service) && onTreatmentPlan;
  const actionCount = (hasAuditAction ? 1 : 0) + (hasProtocolAction ? 1 : 0) + (hasPlanAction ? 1 : 0);
  // Visit labels sit at the 14px readability floor (schedule audit S9). A
  // block shorter than an hour cannot stack the time over the name at 14px,
  // so the time shares the name's row there; the title keeps the full text.
  // A one-hour block has three 14px rows, and the readiness strip at its
  // foot takes the third, so it shares the row too and the service label
  // stays clear of the strip.
  const readinessAtFoot = Boolean(service.readiness && onProtocol) && effectiveHeight <= SLOT_HEIGHT * 2;
  const compact = effectiveHeight < SLOT_HEIGHT * 2 || readinessAtFoot;
  // The drive into this stop needs a one-hour block, and stays off one whose
  // foot carries the readiness strip; the tooltip always carries it.
  const showDrive = drive && effectiveHeight >= SLOT_HEIGHT * 2 && !readinessAtFoot;
  // Planned block (route model): the planned arrival leads, the promised
  // window moves to a chip, and a short block is one line.
  // The promise is kept or missed when the van reaches the stop (a group's
  // later service starts after earlier ones, still inside the same promise).
  const { promise, offGridAt } = blockPromise(service, planned);
  const outsideWindow = promise?.outside === true;
  const promiseTitle = promiseChipTitle(promise);
  const oneLine = planned != null && compact;
  // A 15-minute stop is drawn at its real 16px: one text line, small buttons.
  const tiny = planned != null && effectiveHeight < SLOT_HEIGHT - 2;
  const actionBox = tiny ? 'top-0 h-4 w-4' : 'top-0.5 h-5 w-5';
  // Room for the absolute action buttons at the block's right edge.
  const actionGutter = (actionCount + (routeOrder != null && !oneLine ? 1 : 0)) * 24;

  const dragStyle = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : {};

  const resizeCleanupRef = useRef(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const handleResizeStart = useCallback((e) => {
    if (!onResize) return;
    e.preventDefault();
    e.stopPropagation();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startHeight = Math.max(height, minHeight);
    // Whole slots moved by the pointer, signed: the save applies them to the
    // booked length, so a planned block (whose drawn height is not the
    // booking) drags up one slot as 30 minutes less, whatever the preview
    // clamp shows.
    let slots = 0;

    const onMove = (ev) => {
      slots = Math.round((ev.clientY - startY) / SLOT_HEIGHT);
      setResizeHeight(Math.max(SLOT_HEIGHT, startHeight + slots * SLOT_HEIGHT));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      resizeCleanupRef.current = null;
    };
    function onCancel() {
      cleanup();
      setResizeHeight(null);
    }
    function onUp() {
      cleanup();
      setResizeHeight(null);
      if (slots !== 0) {
        // Delta-based on the visit's REAL duration, not the drawn height: a
        // block clipped at the grid's first row (05:00–07:00 draws 60 min)
        // must keep its hidden pre-grid minutes when the operator drags the
        // bottom edge, or the resize would silently shorten the visit.
        const baseMin = Number.isFinite(durationMin) && durationMin > 0
          ? durationMin
          : (startHeight / SLOT_HEIGHT) * SLOT_MIN;
        // The 30-minute floor must never lengthen a shorter booking: an
        // up-drag only ever shortens, and where the floor would raise the
        // length (a 15-minute or 30-minute booking) nothing is sent.
        const floored = Math.max(SLOT_MIN, baseMin + slots * SLOT_MIN);
        const nextMin = slots < 0 ? Math.min(baseMin, floored) : floored;
        if (nextMin !== baseMin) onResize(service, nextMin);
      }
    }
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }, [onResize, service, height, durationMin, minHeight]);

  const nameRow = (
    <div className={cn('flex items-center gap-1 min-w-0', oneLine && 'max-w-[45%]')}>
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const customerId = service.customerId || service.customer_id;
          if (customerId) onViewCustomer?.(service);
        }}
        className="text-left text-14 leading-tight font-medium truncate u-focus-ring rounded-[3px] text-inherit bg-transparent border-0 p-0 cursor-pointer"
        title={(service.customerId || service.customer_id) ? 'Open customer profile' : undefined}
      >
        {service.customerName || 'Unassigned'}
      </button>
      <VisitDetailsButton service={service} />
      {owesCompletion?.(service) && <CloseoutOwedChip />}
      {service.prepaidAmount != null && Number(service.prepaidAmount) > 0 && effectiveHeight >= SLOT_HEIGHT * 2 && (
        <span
          className="inline-flex items-center shrink-0 rounded-full uppercase tracking-label font-medium"
          style={{ height: 18, padding: '0 6px', background: '#DCFCE7', color: '#166534', fontSize: 14 }}
          title="Prepaid"
        >$</span>
      )}
      {/* Visit group (visit-group-scope.md §3): this row is one of N
          services at the same stop — one route card, one En Route /
          On Site tap for the tech. Monochrome chip; the schedule feed
          attaches `visit` only to grouped rows. */}
      {service.visit && Number(service.visit.serviceCount) > 1 && (
        <span
          className="inline-flex items-center shrink-0 rounded-full uppercase tracking-label font-medium bg-zinc-200 text-zinc-800"
          // A one-slot (30 min) block carries the chip on its first row
          // (the time shares it), which leaves room for the 18px pill.
          style={{ height: 18, padding: '0 6px', fontSize: 14 }}
          title={`Visit of ${service.visit.serviceCount} services: ${(service.visit.serviceTypes || []).join(' + ')}`}
          data-testid="visit-chip"
        >Visit · {service.visit.serviceCount}</span>
      )}
    </div>
  );

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={(e) => {
        if (isDragging) return;
        e.stopPropagation();
        if ((e.shiftKey || e.metaKey || e.ctrlKey) && onToggleSelect) {
          onToggleSelect(service.id);
          return;
        }
        onEdit?.(service);
      }}
      className={cn(
        tiny ? 'py-0' : 'py-1',
        'absolute px-2 rounded-[3px] cursor-grab active:cursor-grabbing select-none overflow-hidden text-14 leading-tight u-focus-ring',
        statusBlockClasses(service.status),
        isDragging && 'opacity-90 z-50 shadow-2xl ring-2 ring-zinc-900',
        isSelected && !isDragging && 'ring-2 ring-zinc-900 ring-offset-1 ring-offset-white z-30',
      )}
      style={{
        top,
        height: effectiveHeight,
        left: `calc(${laneIdx * (100 / laneCount)}% + 2px)`,
        width: `calc(${100 / laneCount}% - 4px)`,
        background: statusBlockFill(service.status) || undefined,
        borderLeft: outsideWindow ? `3px solid ${OUTSIDE_WINDOW_EDGE}` : accent ? `3px solid ${accent}` : undefined,
        ...dragStyle,
      }}
      title={`${service.customerName || 'Unassigned'} · ${serviceDisplayName(service)} · ${service.windowDisplay || ''}${planned ? plannedTitleLine(planned, promise) : (offGridAt != null ? offGridTitleLine(offGridAt, promise) : '')}${drive ? `\nDrive: ${drive}` : ''}${bulkSelectHint(onToggleSelect)}`}
    >
      {routeOrder != null && !oneLine && (
        <div
          className={cn(
            'absolute top-0.5 u-nums text-14 font-medium bg-white/85 text-zinc-700 px-1 rounded-xs',
            actionCount >= 3 ? 'right-16' : actionCount === 2 ? 'right-11' : actionCount === 1 ? 'right-6' : 'right-0.5'
          )}
          style={{ minWidth: 14, textAlign: 'center', lineHeight: '14px' }}
        >
          {routeOrder}
        </div>
      )}
      {hasAuditAction && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onViewAudit(service);
          }}
          className={cn('absolute z-[1] right-0.5 inline-flex items-center justify-center rounded-xs bg-white/90 text-zinc-800 border-hairline border-zinc-300 u-focus-ring', actionBox)}
          title="View completion audit"
          aria-label="View completion audit"
        >
          <ShieldCheck size={12} strokeWidth={1.75} />
        </button>
      )}
      {hasProtocolAction && !(service.readiness && effectiveHeight < SLOT_HEIGHT * 2) && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            e.currentTarget.focus({ preventScroll: true });
            onProtocol(service);
          }}
          className={cn(
            'absolute z-[1] inline-flex items-center justify-center rounded-xs bg-white/90 text-zinc-800 border-hairline border-zinc-300 u-focus-ring',
            actionBox,
            hasAuditAction ? 'right-6' : 'right-0.5'
          )}
          title="Protocol"
          aria-label="Open protocol"
        >
          <BookOpen size={12} strokeWidth={1.75} />
        </button>
      )}
      {hasPlanAction && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onTreatmentPlan(service);
          }}
          className={cn(
            'absolute z-[1] inline-flex items-center justify-center rounded-xs bg-white/90 text-zinc-800 border-hairline border-zinc-300 u-focus-ring',
            actionBox,
            hasAuditAction && hasProtocolAction ? 'right-11' : hasAuditAction || hasProtocolAction ? 'right-6' : 'right-0.5'
          )}
          title="Treatment plan"
          aria-label="Open treatment plan"
        >
          <Leaf size={12} strokeWidth={1.75} />
        </button>
      )}
      {planned ? (
        <>
          <PlannedHeadline
            service={service}
            planned={planned}
            promise={promise}
            promiseTitle={promiseTitle}
            oneLine={oneLine}
            routeOrder={routeOrder}
            gutter={actionGutter}
            nameRow={nameRow}
          />
          {!oneLine && nameRow}
        </>
      ) : (
        <div className={compact ? 'flex items-center gap-1 min-w-0' : undefined}>
          <div className={cn('opacity-90 truncate', compact && 'shrink-0 max-w-[50%]')}>
            {service.windowDisplay || minutesToHHMM(parseHHMM(service.windowStart) || 0)}
          </div>
          {nameRow}
        </div>
      )}
      {/* At 14px a one-hour block holds three rows (time, name, service),
          so the drive rides on the service row; the service name truncates
          first. */}
      {effectiveHeight > SLOT_HEIGHT && !oneLine && (
        <div className="flex items-center gap-1 min-w-0">
          <span className="opacity-80 truncate min-w-0">{serviceDisplayName(service)}</span>
          {planned && <span className="opacity-80 shrink-0 u-nums">· {planned.minutes} min</span>}
          {showDrive && (
            <>
              <span className="opacity-70 shrink-0" aria-hidden="true">·</span>
              <span className="opacity-70 shrink-0 u-nums" style={{ fontSize: 14 }}>{drive}</span>
            </>
          )}
        </div>
      )}
      {service.address && effectiveHeight > SLOT_HEIGHT * 2 && (
        <div className="opacity-70 truncate">{service.address}</div>
      )}
      {service.readiness && onProtocol && (
        <DispatchReadinessStrip
          readiness={service.readiness}
          onOpen={() => onProtocol(service)}
          compact
          iconOnly={effectiveHeight < SLOT_HEIGHT * 2}
          className={cn('absolute z-[1]', effectiveHeight >= SLOT_HEIGHT * 2
            ? 'left-1 right-1 bottom-1.5'
            : cn('top-0.5', hasAuditAction ? 'right-6' : 'right-0.5'))}
        />
      )}
      {onResize && (
        <div
          onPointerDown={handleResizeStart}
          className="absolute left-0 right-0 bottom-0 h-1.5 cursor-ns-resize opacity-0 hover:opacity-100 transition-opacity"
          style={{ background: 'linear-gradient(to bottom, transparent, rgba(0,0,0,0.2))' }}
          title="Drag to resize"
        />
      )}
    </div>
  );
}

// Appointments are 60-min slots ON THE HOUR: a drop on a half-hour visual
// row snaps DOWN to its hour (the server refuses :30 starts with a 422).
export function snapSlotIdxToHourMin(slotIdx) {
  return DAY_START_HOUR * 60 + Math.floor((slotIdx * SLOT_MIN) / 60) * 60;
}

// A row accepts drops / drag-create only if a visit of `durationMin`
// starting there ends by DAY_END_HOUR — the server refuses an end past the
// day end with a 422, so a 2-hour visit must not be offered the 19:00 row.
export function isBookableSlotIdx(slotIdx, durationMin = 60) {
  const startMin = snapSlotIdxToHourMin(slotIdx);
  const dur = Number.isFinite(durationMin) && durationMin > 0 ? durationMin : 60;
  return startMin + dur <= DAY_END_HOUR * 60;
}

// A drop that leaves the booked time alone: onto the rail, or a block drawn
// at its planned time that was not dragged a slot up or down.
function keepsBookedTime(svc, drop, delta) {
  if (drop.slotMin == null) return true;
  return plannedInterval(svc) != null && Math.abs(delta?.y || 0) < SLOT_HEIGHT;
}

function SlotDroppable({ techId, slotIdx, onCreateStart, takesNew = true }) {
  const slotMin = snapSlotIdxToHourMin(slotIdx);
  // The visit being dragged (same payload onDragEnd reads) sizes the fit
  // check; with nothing in flight the row is judged as a 60-min create.
  const { active } = useDndContext();
  const activeSvc = active?.data?.current?.service;
  // A lane that takes no new work still lets its own visit move to another
  // hour: a same-day move on the same technician is not an assignment, and
  // the server accepts it.
  const laneOpen = takesNew || (activeSvc != null && activeSvc.technicianId === techId);
  const bookable = laneOpen && isBookableSlotIdx(slotIdx, activeSvc ? bookedLength(activeSvc) : 60);
  // Registered whenever the lane takes the visit: whether the visit fits
  // the day is decided in onDragEnd, once the gesture is known (a block
  // dragged straight across keeps its booking and needs no fit). `bookable`
  // is only the visual hint and the drag-create gate.
  const { setNodeRef, isOver } = useDroppable({
    id: `slot-${techId}-${slotIdx}`,
    data: { techId, slotMin },
    disabled: !laneOpen,
  });
  const isHour = slotIdx % 2 === 0;
  return (
    <div
      ref={laneOpen ? setNodeRef : undefined}
      onPointerDown={onCreateStart && bookable ? (e) => onCreateStart(e, slotIdx) : undefined}
      aria-disabled={bookable ? undefined : true}
      data-slot-min={slotMin}
      className={cn(
        'transition-colors',
        bookable && isOver && 'bg-zinc-100',
        bookable && onCreateStart && 'cursor-crosshair',
        !bookable && 'bg-zinc-50 cursor-not-allowed',
      )}
      style={{
        height: SLOT_HEIGHT,
        borderTop: `1px solid ${isHour ? '#E4E4E7' : '#F4F4F5'}`,
        // Planned blocks start on route minutes, not on the hour: a faint
        // 15-minute line (mid-row) to read them against.
        backgroundImage: QUARTER_LINE,
      }}
    />
  );
}

function renderColumnReminderBlocks({ timedReminders, lanes, reminderBusyId, onReminderStatusChange, onEditReminder }) {
  return timedReminders.map(({ reminder, dispStart, durationMin }) => {
    const lane = lanes.get(`rem:${reminder.id}`) || { laneIdx: 0, laneCount: 1 };
    const height = Math.max(SLOT_HEIGHT, ((durationMin || SLOT_MIN) / SLOT_MIN) * SLOT_HEIGHT);
    return (
      <TimeGridReminderBlock
        key={`rem:${reminder.id}`} reminder={reminder} top={minutesToTopPx(dispStart)} height={height}
        laneIdx={lane.laneIdx} laneCount={lane.laneCount} busy={reminderBusyId === reminder.id} onStatusChange={onReminderStatusChange} onEdit={onEditReminder}
      />
    );
  });
}

function TechColumn({ tech, services, reminders, onReminderStatusChange, onEditReminder, reminderBusyId, onEdit, onProtocol, onTreatmentPlan, onViewAudit, onViewCustomer, owesCompletion, onCreateSlot, onResize, selection, onToggleSelect, accent, showNowLine, openHours = [], routeStale = false, fits = null, best = null }) {
  const gridRef = useRef(null);
  const [sel, setSel] = useState(null); // { startIdx, endIdx }
  const selRef = useRef(sel);
  useEffect(() => { selRef.current = sel; }, [sel]);

  const createDragCleanupRef = useRef(null);
  useEffect(() => () => createDragCleanupRef.current?.(), []);

  const handleCreateStart = useCallback((e, slotIdx) => {
    if (e.button !== 0) return;
    e.preventDefault();
    createDragCleanupRef.current?.();
    const startIdx = slotIdx;
    setSel({ startIdx, endIdx: startIdx });
    const gridEl = gridRef.current;
    if (!gridEl) return;

    const onMove = (ev) => {
      const rect = gridEl.getBoundingClientRect();
      const y = Math.max(0, Math.min(rect.height - 1, ev.clientY - rect.top));
      const idx = Math.min(SLOT_COUNT - 1, Math.max(0, Math.floor(y / SLOT_HEIGHT)));
      setSel((prev) => (prev ? { ...prev, endIdx: idx } : prev));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      createDragCleanupRef.current = null;
    };
    function onCancel() {
      cleanup();
      setSel(null);
    }
    function onUp() {
      cleanup();
      const cur = selRef.current;
      setSel(null);
      if (!cur) return;
      const lo = Math.min(cur.startIdx, cur.endIdx);
      const hi = Math.max(cur.startIdx, cur.endIdx);
      // Hour-aligned block: start floors, end ceils to the next hour mark.
      const startMin = Math.max(snapSlotIdxToHourMin(lo), DAY_START_HOUR * 60);
      const endMin = Math.min(
        DAY_END_HOUR * 60,
        Math.max(startMin + 60, Math.ceil(((hi + 1) * SLOT_MIN) / 60) * 60 + DAY_START_HOUR * 60),
      );
      // No hour left before the day end — nothing bookable to pre-fill.
      if (endMin - startMin < 60) return;
      onCreateSlot?.({
        techId: tech.id,
        windowStart: minutesToHHMM(startMin),
        windowEnd: minutesToHHMM(endMin),
      });
    }
    createDragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }, [onCreateSlot, tech.id]);

  // Hours an open marker shares with a freed block. Over a skipped or
  // cancelled block the marker takes the click (that visit has nothing
  // left to open); a completed or no-show block keeps its own click (it
  // can still owe a closeout), so no marker is drawn over it.
  const freedBy = (statuses) => new Set(openHours.filter((h) => services.some((svc) => {
    if (!statuses.includes(svc.status)) return false;
    const start = parseHHMM(svc.windowStart);
    return start != null && start < (h + 1) * 60 && start + effectiveDuration(svc) > h * 60;
  })));
  const freedHours = freedBy(['cancelled', 'skipped']);
  const doneHours = freedBy(['completed', 'no_show']);
  // An Open marker is opaque and sits above the blocks: never drawn over a
  // visit drawn at its planned time (the hour stays open for booking; its
  // button stays for the keyboard and screen readers, out of sight).
  const underPlanned = new Set(openHours.filter((h) => services.some((svc) => {
    const planned = plannedInterval(svc);
    return planned && planned.start < (h + 1) * 60 && planned.end > h * 60;
  })));

  const selTop = sel ? Math.min(sel.startIdx, sel.endIdx) * SLOT_HEIGHT : 0;
  const selHeight = sel
    ? (Math.max(sel.startIdx, sel.endIdx) - Math.min(sel.startIdx, sel.endIdx) + 1) * SLOT_HEIGHT
    : 0;

  return (
    <div
      className="flex-1 relative"
      style={{ minWidth: COL_MIN_WIDTH, borderRight: '1px solid #E4E4E7' }}
    >
      <div
        className="sticky top-0 z-10 bg-zinc-50 px-3 py-2 text-14 font-medium text-zinc-900 flex items-center justify-between"
        style={{ borderBottom: '1px solid #E4E4E7', borderTop: accent ? `2px solid ${accent}` : undefined }}
      >
        <span className="truncate min-w-0">{tech.name}</span>
        <span className="flex items-center gap-2 shrink-0">
          {tech.outToday && <span className="text-warn-fg">Out today</span>}
          <span className="u-nums text-14 text-ink-secondary">
            {services.length}
          </span>
        </span>
      </div>
      <div ref={gridRef} className="relative" style={{ height: GRID_HEIGHT }}>
        {Array.from({ length: SLOT_COUNT }).map((_, idx) => (
          <SlotDroppable
            key={idx}
            techId={tech.id}
            slotIdx={idx}
            onCreateStart={onCreateSlot ? handleCreateStart : undefined}
            takesNew={takesNewWork(tech)}
          />
        ))}
        {/* While a visit is dragged, the hours that fit it on this route. */}
        {fits && <LitHours fits={fits} best={best} minutesToTopPx={minutesToTopPx} hourHeight={(60 / SLOT_MIN) * SLOT_HEIGHT} />}
        {sel && (
          <div
            className="absolute left-0 right-0 bg-zinc-900/10 border border-zinc-900 rounded-sm pointer-events-none z-20"
            style={{ top: selTop, height: selHeight }}
          />
        )}
        {/* Open hours: the mouse passes through (pointer-events-none) to the
            slot rows underneath, which already open New appointment on click
            or drag; the button itself is the keyboard / screen-reader way in.
            Over a skipped or cancelled block (which frees its hour) the
            button takes the click itself, so it never opens that visit. */}
        {openHours.filter((h) => !doneHours.has(h)).map((h) => (
          <button
            key={`open-${h}`}
            type="button"
            onClick={() => onCreateSlot?.({ techId: tech.id, windowStart: hourToHHMM(h), windowEnd: hourToHHMM(h + 1) })}
            aria-label={`Book open hour ${formatOpenHour(h)} for ${tech.name}`}
            className={underPlanned.has(h)
              // Under a visit drawn here: out of sight and out of the way of
              // the mouse, still a keyboard / screen-reader way to book the
              // hour (it shows while focused).
              ? 'sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:z-[3] focus-visible:flex focus-visible:items-center focus-visible:gap-2 focus-visible:rounded-xs focus-visible:border focus-visible:border-zinc-900 focus-visible:bg-zinc-50 focus-visible:px-2 focus-visible:text-ink-tertiary u-focus-ring'
              : cn(
                'absolute z-[2] flex items-center justify-between rounded-xs border border-dashed border-zinc-300 bg-zinc-50 text-ink-tertiary focus-visible:border-zinc-900 u-focus-ring',
                freedHours.has(h) ? 'cursor-pointer hover:border-zinc-900' : 'pointer-events-none',
              )}
            style={underPlanned.has(h)
              ? { top: minutesToTopPx(h * 60) + 3, left: 6, fontSize: 14 }
              : { top: minutesToTopPx(h * 60) + 3, height: (60 / SLOT_MIN) * SLOT_HEIGHT - 6, left: 6, right: 6, padding: '0 10px', fontSize: 14 }}
          >
            <span className="u-nums">Open · {formatOpenHour(h)}</span>
            <span className="font-medium">+ Book</span>
          </button>
        ))}
        {showNowLine && <NowLine />}
        {(() => {
          const { timed: timedReminders, laneItems: reminderLaneItems } = buildTimedGridReminders(reminders, { dayStartHour: DAY_START_HOUR, dayEndHour: DAY_END_HOUR, slotMin: SLOT_MIN, minutesToHHMM });
          const lanes = computeLanes([...services, ...reminderLaneItems]);
          // Tie-proximity display order (server):
          // `services` here is already one technician's day, so a present
          // `displayOrder` (a 0-based index the server computed by proximity
          // for ties within 30 minutes) can be compared directly; absent
          // (gate off) falls back to today's plain windowStart order.
          const orderedIds = [...services]
            .filter((s) => parseHHMM(s.windowStart) != null)
            .sort((a, b) => {
              if (a.displayOrder != null && b.displayOrder != null) return a.displayOrder - b.displayOrder;
              return (parseHHMM(a.windowStart) || 0) - (parseHHMM(b.windowStart) || 0);
            })
            .map((s) => s.id);
          const serviceBlocks = services.map((svc) => {
            const startMin = parseHHMM(svc.windowStart);
            if (startMin == null || startMin >= DAY_END_HOUR * 60) return null;
            // A visit timed before the grid's first row (there is no server
            // floor any more) is never dropped: one that CROSSES the first
            // row is clipped to its visible portion (05:00–07:00 draws as
            // 06:00–07:00, so it can't fake an overlap with a real 07:00
            // visit); one wholly before it is a compact block pinned on the
            // first row. The block still carries its real window label.
            const dur = effectiveDuration(svc);
            const planned = plannedInterval(svc);
            const dispStart = planned ? planned.start : Math.max(startMin, DAY_START_HOUR * 60);
            const dispEnd = planned ? planned.end : Math.max(startMin + dur, dispStart + SLOT_MIN);
            const top = minutesToTopPx(dispStart);
            const height = ((dispEnd - dispStart) / SLOT_MIN) * SLOT_HEIGHT;
            const lane = lanes.get(svc.id) || { laneIdx: 0, laneCount: 1 };
            const orderIdx = orderedIds.indexOf(svc.id);
            const routeOrder = orderIdx >= 0 ? orderIdx + 1 : null;
            return (
              <AppointmentBlock
                key={svc.id}
                service={svc}
                routeStale={routeStale}
                top={top}
                height={height}
                planned={planned}
                durationMin={bookedLength(svc)}
                laneIdx={lane.laneIdx}
                laneCount={lane.laneCount}
                onEdit={onEdit} onProtocol={onProtocol} onTreatmentPlan={onTreatmentPlan}
                onViewAudit={onViewAudit} owesCompletion={owesCompletion} onViewCustomer={onViewCustomer}
                onResize={onResize} isSelected={selection?.has(svc.id)} onToggleSelect={onToggleSelect}
                routeOrder={routeOrder} accent={accent}
              />
            );
          });
          const reminderBlocks = renderColumnReminderBlocks({ timedReminders, lanes, reminderBusyId, onReminderStatusChange, onEditReminder });
          return [...serviceBlocks, ...reminderBlocks];
        })()}
      </div>
    </div>
  );
}

function TimeAxis() {
  // Cleaner, calendar-style time column: hour-only labels, larger
  // (12px) and a touch lighter than before, right-aligned on the
  // start of each hour line. No background fill on the header
  // spacer — the header chrome above carries the divider so the
  // axis itself reads as part of the grid.
  return (
    <div
      className="bg-white sticky left-0 z-20"
      style={{ width: TIME_AXIS_WIDTH, borderRight: '1px solid #E4E4E7' }}
    >
      <div style={{ height: 36, borderBottom: '1px solid #E4E4E7' }} />
      <div className="relative" style={{ height: GRID_HEIGHT }}>
        {Array.from({ length: SLOT_COUNT }).map((_, idx) => {
          const min = DAY_START_HOUR * 60 + idx * SLOT_MIN;
          const isHour = min % 60 === 0;
          if (!isHour) return null;
          return (
            <div
              key={idx}
              className="absolute right-0 pr-2 u-nums text-14 text-ink-tertiary"
              style={{ top: idx * SLOT_HEIGHT - 7, height: SLOT_HEIGHT, lineHeight: '14px' }}
            >
              {minutesToLabel(min)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AllDayStrip({ services, onEdit, onProtocol, onTreatmentPlan, onViewAudit, onViewCustomer, owesCompletion }) {
  if (services.length === 0) return null;
  return (
    <div
      className="bg-zinc-50/50 px-2 py-2 flex flex-wrap gap-1"
      style={{ borderBottom: '1px solid #E4E4E7' }}
    >
      <span className="text-14 uppercase tracking-label text-ink-tertiary self-center mr-2">All-day</span>
      {services.map((svc) => (
        <span key={svc.id} className="inline-flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              if ((svc.customerId || svc.customer_id) && onViewCustomer) {
                onViewCustomer(svc);
                return;
              }
              onEdit?.(svc);
            }}
            className="px-2 py-1 rounded-[3px] text-14 font-medium text-white truncate max-w-[220px] u-focus-ring"
            style={{ background: svc.status === 'completed' ? '#E4E4E7' : '#3B82F6', color: svc.status === 'completed' ? '#71717A' : '#FFFFFF', border: `1px solid ${svc.status === 'completed' ? '#E4E4E7' : '#3B82F6'}` }}
            title={(svc.customerId || svc.customer_id) && onViewCustomer ? 'Open customer profile' : undefined}
          >
            {svc.customerName || 'Unassigned'} · {serviceDisplayName(svc)}
          </button>
          <VisitDetailsButton service={svc} />
          {owesCompletion?.(svc) && <CloseoutOwedChip onClick={() => onEdit?.(svc)} />}
          <DispatchReadinessStrip readiness={svc.readiness} onOpen={onProtocol ? () => onProtocol(svc) : null} compact />
          {isLawnService(svc) && onTreatmentPlan && (
            <button
              type="button"
              onClick={() => onTreatmentPlan(svc)}
              className="h-6 w-6 inline-flex items-center justify-center rounded-sm bg-white text-zinc-800 u-focus-ring"
              style={{ border: '1px solid #D4D4D8' }}
              title="Treatment plan"
              aria-label="Open treatment plan"
            >
              <Leaf size={13} strokeWidth={1.75} />
            </button>
          )}
          {onProtocol && (
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onProtocol(svc);
              }}
              className="h-6 w-6 inline-flex items-center justify-center rounded-sm bg-white text-zinc-800 u-focus-ring"
              style={{ border: '1px solid #D4D4D8' }}
              title="Protocol"
              aria-label="Open protocol"
            >
              <BookOpen size={13} strokeWidth={1.75} />
            </button>
          )}
          {svc.status === 'completed' && onViewAudit && (svc.customerId || svc.customer_id) && (
            <button
              type="button"
              onClick={() => onViewAudit(svc)}
              className="h-6 w-6 inline-flex items-center justify-center rounded-sm bg-white text-zinc-800 u-focus-ring"
              style={{ border: '1px solid #D4D4D8' }}
              title="View completion audit"
              aria-label="View completion audit"
            >
              <ShieldCheck size={13} strokeWidth={1.75} />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

function RailItem({ service, onEdit, onProtocol, onTreatmentPlan, onViewAudit, onViewCustomer, owesCompletion, isSelected, onToggleSelect }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `svc-${service.id}`,
    data: { service },
  });
  const dragStyle = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : {};
  const startMin = parseHHMM(service.windowStart);
  const timeLabel = startMin != null ? minutesToLabel(startMin) : 'Any time';
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={(e) => {
        if (isDragging) return;
        e.stopPropagation();
        if ((e.shiftKey || e.metaKey || e.ctrlKey) && onToggleSelect) {
          onToggleSelect(service.id);
          return;
        }
        onEdit?.(service);
      }}
      className={cn(
        'px-2 py-2 rounded-[3px] cursor-grab active:cursor-grabbing select-none text-14 leading-tight u-focus-ring',
        statusBlockClasses(service.status),
        isDragging && 'opacity-90 z-50 shadow-2xl ring-2 ring-zinc-900',
        isSelected && !isDragging && 'ring-2 ring-zinc-900',
      )}
      style={{ background: statusBlockFill(service.status) || undefined, border: `1px solid ${statusBlockFill(service.status) || '#E4E4E7'}`, ...dragStyle }}
      title={`${service.customerName || 'Unassigned'} · ${serviceDisplayName(service)} · ${service.windowDisplay || timeLabel}${bulkSelectHint(onToggleSelect)}`}
    >
      <div className="u-nums opacity-90 mb-0.5 flex items-center justify-between">{timeLabel}<VisitDetailsButton service={service} /></div>
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const customerId = service.customerId || service.customer_id;
          if (customerId) onViewCustomer?.(service);
        }}
        className={cn(
          'block w-full text-left text-14 leading-tight font-medium truncate u-focus-ring rounded-[3px]',
          'text-inherit bg-transparent border-0 p-0 cursor-pointer'
        )}
        title={(service.customerId || service.customer_id) ? 'Open customer profile' : undefined}
      >
        {service.customerName || 'Unassigned'}
      </button>
      {owesCompletion?.(service) && <div className="mt-0.5"><CloseoutOwedChip /></div>}
      <DispatchReadinessStrip readiness={service.readiness} onOpen={onProtocol ? () => onProtocol(service) : null} compact className="my-1" />
      {serviceDisplayName(service) && (
        <div className="truncate opacity-90">{serviceDisplayName(service)}</div>
      )}
      {isLawnService(service) && onTreatmentPlan && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onTreatmentPlan(service);
          }}
          className="mt-1 h-7 w-full inline-flex items-center justify-center gap-1 rounded-xs bg-zinc-900 text-white text-14 uppercase tracking-label u-focus-ring"
        >
          <Leaf size={12} strokeWidth={1.75} />
          Plan
        </button>
      )}
      {onProtocol && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            e.currentTarget.focus({ preventScroll: true });
            onProtocol(service);
          }}
          className="mt-1 h-7 w-full inline-flex items-center justify-center gap-1 rounded-xs bg-white border-hairline border-zinc-300 text-zinc-900 text-14 uppercase tracking-label u-focus-ring"
        >
          <BookOpen size={12} strokeWidth={1.75} />
          Protocol
        </button>
      )}
      {service.status === 'completed' && onViewAudit && (service.customerId || service.customer_id) && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onViewAudit(service);
          }}
          className="mt-1 h-7 w-full inline-flex items-center justify-center gap-1 rounded-xs bg-white border-hairline border-zinc-300 text-zinc-900 text-14 uppercase tracking-label u-focus-ring"
        >
          <ShieldCheck size={12} strokeWidth={1.75} />
          Audit
        </button>
      )}
    </div>
  );
}

function UnassignedRail({ services, onEdit, onProtocol, onTreatmentPlan, onViewAudit, onViewCustomer, owesCompletion, selection, onToggleSelect }) {
  const [open, setOpen] = useState(true);
  const { setNodeRef, isOver } = useDroppable({
    id: 'rail-unassigned',
    data: { techId: '__unassigned__' },
  });
  const sorted = [...services].sort((a, b) => {
    const aMin = parseHHMM(a.windowStart) ?? Infinity;
    const bMin = parseHHMM(b.windowStart) ?? Infinity;
    return aMin - bMin;
  });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'bg-zinc-50 flex-shrink-0 overflow-auto transition-[width,background] duration-150',
        isOver && 'bg-zinc-100',
      )}
      style={{ width: open ? 180 : 44, borderRight: '1px solid #E4E4E7' }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={open ? 'Collapse unassigned rail' : 'Expand unassigned rail'}
        className={cn(
          'sticky top-0 z-10 bg-zinc-50 w-full px-3 py-2 flex items-center justify-between u-focus-ring hover:bg-zinc-100',
        )}
        style={{ borderBottom: '1px solid #E4E4E7' }}
      >
        {open ? (
          <>
            <span className="text-14 uppercase tracking-label text-ink-tertiary font-medium">Unassigned</span>
            <span className="flex items-center gap-1.5">
              <span className="u-nums text-14 text-zinc-700">{sorted.length}</span>
              <span className="text-14 text-zinc-500" aria-hidden>‹</span>
            </span>
          </>
        ) : (
          <span className="flex flex-col items-center w-full gap-1">
            <span className="u-nums text-14 font-medium text-zinc-700">{sorted.length}</span>
            <span className="text-14 text-zinc-500" aria-hidden>›</span>
          </span>
        )}
      </button>
      {open && (
        sorted.length === 0 ? (
          <div className="px-3 py-6 text-14 text-ink-tertiary text-center">
            Drop here to unassign
          </div>
        ) : (
          <div className="px-2 py-2 flex flex-col gap-1.5">
            {sorted.map((svc) => (
              <RailItem
                key={svc.id}
                service={svc}
                onEdit={onEdit}
                onProtocol={onProtocol}
                onTreatmentPlan={onTreatmentPlan}
                onViewAudit={onViewAudit} owesCompletion={owesCompletion}
                onViewCustomer={onViewCustomer}
                isSelected={selection?.has(svc.id)}
                onToggleSelect={onToggleSelect}
              />
            ))}
          </div>
        )
      )}
    </div>
  );
}

function BulkActionBar({ count, defaultDate, selectedServices, onMove, onUnassign, onClear, busy, separate, onSeparate }) {
  const [targetDate, setTargetDate] = useState(defaultDate);
  useEffect(() => { setTargetDate(defaultDate); }, [defaultDate]);
  // Advisory overlap summary for the picked landing date — each selected
  // visit keeps its own window, all selected ids excluded so
  // intra-selection overlap isn't noise. Warn-only: Apply never disables.
  const bulkConflicts = useBulkSlotConflicts({
    date: targetDate,
    services: selectedServices,
    enabled: !!targetDate && targetDate !== defaultDate,
  });
  return (
    <div
      className="flex flex-wrap items-center gap-2 px-3 py-2 bg-zinc-900 text-white text-14"
      style={{ borderBottom: '1px solid #E4E4E7' }}
    >
      <span className="u-nums font-medium">{count} selected</span>
      <span className="mx-1 text-zinc-500">·</span>
      <label className="flex items-center gap-1.5 text-14 text-zinc-300">
        Move to
        <input
          type="date"
          value={targetDate}
          onChange={(e) => setTargetDate(e.target.value)}
          disabled={busy}
          className="u-nums text-14 text-zinc-900 bg-white px-2 py-1 rounded-sm"
          style={{ border: '1px solid #3F3F46' }}
        />
      </label>
      <button
        type="button"
        onClick={() => onMove(targetDate)}
        disabled={busy || !targetDate || targetDate === defaultDate}
        className="px-3 py-1 rounded-sm bg-white text-zinc-900 text-14 font-medium disabled:opacity-40 disabled:cursor-not-allowed"
      >
        Apply
      </button>
      <span className="mx-1 text-zinc-500">·</span>
      <button
        type="button"
        onClick={onUnassign}
        disabled={busy}
        className="px-3 py-1 rounded-sm text-14 text-white disabled:opacity-40"
        style={{ border: '1px solid #52525B' }}
      >
        Unassign all
      </button>
      {/* Visit group office action (visit-group-scope.md §3): Separate
          splits a grouped row back out. */}
      {separate && (
        <>
          <span className="mx-1 text-zinc-500">·</span>
          <button
            type="button"
            onClick={onSeparate}
            disabled={busy}
            className="px-3 py-1 rounded-sm text-14 text-white disabled:opacity-40"
            style={{ border: '1px solid #52525B' }}
            title="Split this service out of its visit"
          >
            Separate
          </button>
        </>
      )}
      <div className="flex-1" />
      <button
        type="button"
        onClick={onClear}
        disabled={busy}
        className="px-3 py-1 rounded-sm text-14 text-zinc-300 hover:text-white disabled:opacity-40"
      >
        Clear
      </button>
      {(bulkConflicts.conflictCount > 0 || bulkConflicts.truncated) && (
        <span className="basis-full text-14" style={{ color: '#FDE68A' }}>
          {bulkConflicts.conflictCount > 0
            ? `⚠️ ${bulkConflicts.conflictCount} of the selected visits overlap existing appointments on ${targetDate}.`
            : '⚠️ Overlap check covered only the first 25 selected visits.'}
          {bulkConflicts.conflictCount > 0 && bulkConflicts.truncated ? ' (checked first 25)' : ''}
        </span>
      )}
    </div>
  );
}

export default function TimeGridDay({
  date,
  services,
  technicians,
  onEdit,
  onProtocol,
  onTreatmentPlan,
  onViewAudit,
  owesCompletion,
  onViewCustomer,
  onChange,
  onCreateSlot,
  onDateChange,
  hideUnassignedRail = false,
  // Open-hour blocks are a booking prompt: only for staff who can create
  // appointments (POST /admin/schedule is admin-only).
  showOpenHours = true,
  // Bulk move/unassign/separate actions are admin-only (P1-10).
  allowBulkActions = true,
  // The server's enforced booking hours (day feed `bookingHours`), if any.
  bookingHours = null, reminders, scheduleBlocks, onReminderStatusChange, onEditReminder, reminderBusyId,
}) {
  const todayIso = todayETIso();
  const hourClock = useHourClock();
  const handleCreateSlot = useCallback((slot) => {
    onCreateSlot?.({ date, ...slot });
  }, [onCreateSlot, date]);
  const [optimistic, setOptimistic] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(null);
  const [selection, setSelection] = useState(() => new Set());
  const [dragging, setDragging] = useState(null);

  // Clear day-scoped drag/optimistic state whenever the viewed day changes so
  // a previous day's optimistic list never masks the newly loaded date (P1-23).
  useEffect(() => {
    setOptimistic(null);
    setPending(null);
    setDragging(null);
  }, [date]);

  const allServices = optimistic || services;

  const toggleSelection = useCallback((id) => {
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => setSelection(new Set()), []);

  // Drop ids that are no longer present in the current day's services (or when bulk actions are disallowed).
  useEffect(() => {
    setSelection((prev) => pruneSelection(prev, allServices, allowBulkActions));
  }, [allServices, allowBulkActions]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  // The visit in flight, and the hours that fit it on every route this day.
  const { fits: dragFits, best: bestFit } = useBoardOpenTimes({
    service: dragging,
    durationOf: bookedLength,
    dates: [date],
  });

  const techList = useMemo(() => {
    const seen = new Set();
    const list = [];
    (technicians || []).forEach((t) => {
      if (t?.id && !seen.has(t.id)) { seen.add(t.id); list.push({ id: t.id, name: t.name, outToday: t.outToday === true, rostered: true }); }
    });
    allServices.forEach((s) => {
      if (s.technicianId && !seen.has(s.technicianId)) {
        seen.add(s.technicianId);
        list.push({ id: s.technicianId, name: s.technicianName || 'Tech' });
      }
    });
    return list;
  }, [technicians, allServices]);

  const unassignedInRail = useMemo(
    () => allServices.filter((s) => !s.technicianId),
    [allServices],
  );

  const byTech = useMemo(() => {
    const map = {};
    techList.forEach((t) => { map[t.id] = []; });
    allServices.forEach((svc) => {
      const key = svc.technicianId || '__unassigned__';
      if (!map[key]) map[key] = [];
      map[key].push(svc);
    });
    return map;
  }, [allServices, techList]);

  // Any-time + unassigned items live in the rail now; AllDayStrip shows
  // tech-assigned services with no parseable time window or starting at/after
  // the grid's closing hour (20:00+) so late stops are never silently hidden.
  const allDay = useMemo(
    () => allServices.filter(isAllDayAssignedStop),
    [allServices],
  );

  const onDragEnd = useCallback((event) => {
    setDragging(null);
    const { active, over, delta } = event;
    if (!over) return;
    const svc = active.data.current?.service;
    const drop = over.data.current;
    if (!svc || !drop) return;

    const fromTech = svc.technicianId || '__unassigned__';
    const toTech = drop.techId;
    const fromMin = parseHHMM(svc.windowStart);
    // Rail droppable has no slotMin — keep the original time when unassigning.
    // A block drawn at its PLANNED time that was not dragged up or down (under
    // one slot) is a technician-only move: the booking is not touched.
    const keepBooked = keepsBookedTime(svc, drop, delta);
    const toMin = keepBooked ? fromMin : Math.floor(drop.slotMin / 60) * 60;
    // Past-day-end landings are disabled droppables; belt-and-braces for a
    // stale drop payload — the server would 422 it anyway.
    if (!keepBooked && toMin + bookedLength(svc) > DAY_END_HOUR * 60) return;
    if (dropRefused(fromTech, toTech, fromMin, toMin, techList.find((lane) => lane.id === toTech))) return;

    const dur = bookedLength(svc);
    const newWindow = `${minutesToHHMM(toMin)}-${minutesToHHMM(toMin + dur)}`;
    const newWindowDisplay = `${minutesToLabel(toMin)} – ${minutesToLabel(toMin + dur)}`;

    const next = allServices.map((s) =>
      s.id === svc.id
        ? {
            ...withoutPlan(s),
            technicianId: toTech === '__unassigned__' ? null : toTech,
            technicianName: toTech === '__unassigned__'
              ? null
              : (technicians.find((t) => t.id === toTech)?.name || s.technicianName),
            windowStart: minutesToHHMM(toMin),
            windowEnd: minutesToHHMM(toMin + dur),
            windowDisplay: newWindowDisplay,
          }
        : s,
    );
    setOptimistic(next);

    const fromTechName = fromTech === '__unassigned__'
      ? null
      : (technicians.find((t) => t.id === fromTech)?.name || svc.technicianName || null);
    const toTechName = toTech === '__unassigned__'
      ? null
      : (technicians.find((t) => t.id === toTech)?.name || null);
    setPending({
      svc,
      fromDate: date,
      toTech,
      fromMin,
      toMin,
      newWindow,
      technicianChange: fromTech !== toTech
        ? { fromName: fromTechName, toName: toTechName }
        : null,
    });
  }, [allServices, technicians, techList, date]);

  const commitReschedule = useCallback(async ({ notificationType, scope, seriesAck, seriesAckIds, target }) => {
    if (!pending) return;
    const { svc, toTech } = pending;
    const fromTech = svc.technicianId || '__unassigned__';
    // A time tapped in the confirm's open-times list replaces the drop, and
    // may move the visit to another day.
    const { newDate, newWindow, moves } = resolveRescheduleAnchor(pending, date, target);
    setBusy(true);
    try {
      const techForApi = toTech === '__unassigned__' ? null : toTech;
      if (!moves && fromTech !== toTech) {
        await adminFetch(`/admin/schedule/${svc.id}/assign`, {
          method: 'PUT',
          body: JSON.stringify({ technicianId: techForApi }),
        });
      }
      if (moves) {
        const notifyCustomer = notificationType === 'sms';
        const body = {
          newDate,
          newWindow,
          reasonCode: 'dispatch_drag',
          reasonText: 'Rescheduled via drag-and-drop on Day grid',
          notifyCustomer,
          scope: pending.technicianChange ? 'this_only' : (scope || 'this_only'),
          // Collective-move ack (GATE_ADMIN_COLLECTIVE_MOVE): same-day drags never
          // widen the move, but a refusal still carries the modal's ack back in.
          ...(seriesAck === true ? { seriesAck: true, seriesAckIds } : {}),
        };
        if (fromTech !== toTech) body.technicianId = techForApi;
        await adminFetch(`/admin/dispatch/${svc.id}/reschedule`, {
          method: 'POST',
          body: JSON.stringify(body),
        }).then((result) => {
          if (notifyCustomer && result?.notificationSent === false) {
            showScheduleSaveNotice(`Appointment moved, but SMS notification failed: ${result.notificationError || 'customer was not notified'}`);
          }
          // Advisory schedule-overlap notes — the move committed (conflicts
          // no longer block staff saves); say what now stacks.
          if (Array.isArray(result?.warnings) && result.warnings.length) {
            showScheduleSaveNotice(`Moved.\n\n${result.warnings.join('\n\n')}`);
          }
          return result;
        });
      }
      setOptimistic(null);
      setPending(null);
      onChange?.();
    } catch (err) {
      // A refused collective-move ack carries a refreshed preview — the modal
      // re-renders it and stays open; nothing moved, nothing to revert.
      if (parseSeriesAckError(err)?.code === SERIES_ACK_REQUIRED) throw err;
      alert('Reschedule failed: ' + apiErrorMessage(err));
      setOptimistic(null);
      setPending(null);
    } finally {
      setBusy(false);
    }
  }, [pending, date, onChange]);

  const cancelReschedule = useCallback(() => {
    setOptimistic(null);
    setPending(null);
  }, []);

  const handleResize = useCallback(async (svc, newDurationMin) => {
    const startMin = parseHHMM(svc.windowStart);
    if (startMin == null) return;
    const newEndMin = startMin + newDurationMin;
    const newWindow = `${minutesToHHMM(startMin)}-${minutesToHHMM(newEndMin)}`;
    const newWindowDisplay = `${minutesToLabel(startMin)} – ${minutesToLabel(newEndMin)}`;
    const optimisticNext = allServices.map((s) =>
      s.id === svc.id
        ? {
            ...withoutPlan(s),
            windowEnd: minutesToHHMM(newEndMin),
            windowDisplay: newWindowDisplay,
            estimatedDuration: newDurationMin,
          }
        : s,
    );
    setOptimistic(optimisticNext);
    setBusy(true);
    try {
      const resizeResult = await adminFetch(`/admin/dispatch/${svc.id}/reschedule`, {
        method: 'POST',
        body: JSON.stringify({
          newDate: date,
          newWindow,
          reasonCode: 'dispatch_resize',
          reasonText: 'Duration changed via drag-resize on Day grid',
          notifyCustomer: false,
        }),
      });
      // Advisory schedule-overlap notes — the widened block committed.
      if (Array.isArray(resizeResult?.warnings) && resizeResult.warnings.length) {
        showScheduleSaveNotice(`Resized.\n\n${resizeResult.warnings.join('\n\n')}`);
      }
      setOptimistic(null);
      onChange?.();
    } catch (err) {
      alert('Resize failed: ' + err.message);
      setOptimistic(null);
    } finally {
      setBusy(false);
    }
  }, [allServices, date, onChange]);

  const handleBulkMove = useCallback(async (newDate) => {
    if (selection.size === 0 || !newDate || newDate === date) return;
    const ids = Array.from(selection);
    const toMove = allServices.filter((s) => ids.includes(s.id));
    if (toMove.length === 0) return;
    // Collective series moves (GATE_ADMIN_COLLECTIVE_MOVE): a recurring visit
    // in the selection moves with its later visits. Read every recurring
    // plan up front, disclose the sets once, and carry each visit's ack —
    // otherwise the gated server refuses every recurring row while the
    // one-time rows commit, an avoidable partial batch (hook P1). A plan
    // that can't be read aborts BEFORE anything moves. `busy` goes up
    // before the first await so a second Apply click can't start a parallel
    // batch over the same selection (GH codex P2).
    const seriesAcks = new Map();
    const recurring = toMove.filter((s) => s.isRecurring);
    setBusy(true);
    if (recurring.length > 0) {
      const previews = await Promise.allSettled(
        recurring.map((svc) => fetchSeriesMovePreview(svc.id, newDate)),
      );
      const unreadable = previews.filter((p) => p.status !== 'fulfilled').length;
      if (unreadable > 0) {
        alert(`Couldn't read the recurring plan for ${unreadable} selected visit${unreadable === 1 ? '' : 's'} — nothing was moved. Try again.`);
        setBusy(false);
        return;
      }
      const lines = [];
      previews.forEach((p, i) => {
        if (!isCollectivePreview(p.value)) return;
        seriesAcks.set(recurring[i].id, seriesAckPayload(p.value));
        lines.push(`${recurring[i].customerName || 'Unassigned'} — ${seriesMoveSummary(p.value)}`);
      });
      if (lines.length > 0 && !window.confirm(
        `Recurring plans in this selection move with their later visits:\n\n${lines.join('\n')}\n\nMove all ${toMove.length} selected visit${toMove.length === 1 ? '' : 's'} to ${newDate}?`,
      )) {
        setBusy(false);
        return;
      }
    }
    setOptimistic(allServices.filter((s) => !ids.includes(s.id)));
    try {
      const results = await Promise.allSettled(
        toMove.map((svc) => {
          // Date-only move: a WINDOWLESS visit stays windowless (newWindow
          // null — the server moves the date and keeps both bounds null).
          // Synthesizing a grid-start window here used to book 06:00, which
          // the resolver refuses (< 08:00) — windowless visits could not be
          // bulk-moved at all. A timed visit carries its own window.
          const startMin = parseHHMM(svc.windowStart);
          const newWindow = startMin == null
            ? null
            : `${minutesToHHMM(startMin)}-${minutesToHHMM(parseHHMM(svc.windowEnd) ?? (startMin + effectiveDuration(svc)))}`;
          return adminFetch(`/admin/dispatch/${svc.id}/reschedule`, {
            method: 'POST',
            body: JSON.stringify({
              newDate,
              newWindow,
              reasonCode: 'dispatch_bulk',
              reasonText: `Bulk reschedule (${toMove.length} items) via Day grid`,
              notifyCustomer: false,
              // Ack bound to the previewed occurrence set the operator confirmed.
              ...(seriesAcks.get(svc.id) || {}),
            }),
          });
        }),
      );
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length > 0) {
        alert(
          failed.length === results.length
            ? `Bulk reschedule failed for all ${results.length} appointments.`
            : `Bulk reschedule partially completed: ${results.length - failed.length} moved, ${failed.length} failed. The schedule has been refreshed.`,
        );
      }
      // Advisory schedule-overlap notes from the moves that committed —
      // conflicts no longer block staff saves; say how many now stack.
      const overlapCount = results.filter(
        (result) => result.status === 'fulfilled' && Array.isArray(result.value?.warnings) && result.value.warnings.length,
      ).length;
      if (overlapCount > 0) {
        showScheduleSaveNotice(`${overlapCount} moved visit(s) now overlap another appointment on the schedule — all are kept on the calendar.`);
      }
      clearSelection();
    } catch (err) {
      alert('Bulk reschedule failed: ' + err.message);
    } finally {
      setOptimistic(null);
      setBusy(false);
      onChange?.();
    }
  }, [selection, allServices, date, onChange, clearSelection]);

  const handleBulkUnassign = useCallback(async () => {
    if (selection.size === 0) return;
    const ids = Array.from(selection);
    setOptimistic(allServices.map((s) =>
      ids.includes(s.id) ? { ...withoutPlan(s), technicianId: null, technicianName: null } : s,
    ));
    setBusy(true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => adminFetch(`/admin/schedule/${id}/assign`, {
          method: 'PUT',
          body: JSON.stringify({ technicianId: null }),
        })),
      );
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length > 0) {
        alert(
          failed.length === results.length
            ? `Bulk unassign failed for all ${results.length} appointments.`
            : `Bulk unassign partially completed: ${results.length - failed.length} unassigned, ${failed.length} failed. The schedule has been refreshed.`,
        );
      }
      clearSelection();
    } catch (err) {
      alert('Bulk unassign failed: ' + err.message);
    } finally {
      setOptimistic(null);
      setBusy(false);
      onChange?.();
    }
  }, [selection, allServices, onChange, clearSelection]);

  const selectedRows = useMemo(
    () => allServices.filter((s) => selection.has(s.id)),
    [allServices, selection],
  );
  // Separate: exactly one grouped row.
  const separable = selectedRows.length === 1 && selectedRows[0].visit
    && Number(selectedRows[0].visit.serviceCount) > 1 && selectedRows[0].visit.id
    ? selectedRows[0] : null;

  const handleSeparate = useCallback(async () => {
    if (!separable) return;
    setBusy(true);
    try {
      await adminFetch(`/admin/visits/${separable.visit.id}/split`, {
        method: 'POST',
        body: JSON.stringify({ serviceId: separable.id }),
      });
      clearSelection();
    } catch (err) {
      alert('Separate failed: ' + friendlyServerError(err));
    } finally {
      setBusy(false);
      onChange?.();
    }
  }, [separable, onChange, clearSelection]);

  const { bulkToggle, confirmDate, showBulkBar, createSlotHandler } = dayGridBulkState({
    allowBulkActions, selection, pending, date, toggleSelection, onCreateSlot, handleCreateSlot,
  });
  const weekStrip = onDateChange ? <WeekStrip date={date} onDateChange={onDateChange} /> : null;

  if (techList.length === 0 && unassignedInRail.length === 0) {
    return (
      <div
        className="bg-white rounded-md overflow-hidden"
        style={{ border: '1px solid #E4E4E7' }}
      >
        {weekStrip}
        <div className="text-ink-secondary text-center py-16 text-14">
          No technicians scheduled for this day.
        </div>
      </div>
    );
  }

  return (
    <div
      className="bg-white rounded-md overflow-hidden"
      style={{ border: '1px solid #E4E4E7' }}
    >
      {weekStrip}
      <AllDayStrip services={allDay} onEdit={onEdit} onProtocol={onProtocol} onTreatmentPlan={onTreatmentPlan} onViewAudit={onViewAudit} owesCompletion={owesCompletion} onViewCustomer={onViewCustomer} />
      {showBulkBar && (
        <BulkActionBar
          count={selection.size}
          defaultDate={date}
          separate={!!separable}
          onSeparate={handleSeparate}
          selectedServices={allServices
            .filter((s) => selection.has(s.id))
            .map((s) => {
              // Mirror handleBulkMove's submit derivation exactly: a
              // windowless visit moves date-only (no window → the conflict
              // hint skips it); a missing end becomes start + duration.
              const startMin = parseHHMM(s.windowStart);
              if (startMin == null) return { id: s.id, windowStart: null, windowEnd: null };
              const endMin = parseHHMM(s.windowEnd) ?? (startMin + effectiveDuration(s));
              return { id: s.id, windowStart: minutesToHHMM(startMin), windowEnd: minutesToHHMM(endMin) };
            })}
          busy={busy}
          onMove={handleBulkMove}
          onUnassign={handleBulkUnassign}
          onClear={clearSelection}
        />
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragStart={(event) => setDragging(event.active?.data?.current?.service || null)}
        onDragCancel={() => setDragging(null)}
        onDragEnd={onDragEnd}
      >
        <div className="flex" style={{ maxHeight: '70vh' }}>
          {!hideUnassignedRail && (
            <UnassignedRail
              services={unassignedInRail}
              onEdit={onEdit}
              onProtocol={onProtocol}
              onTreatmentPlan={onTreatmentPlan}
              onViewAudit={onViewAudit} owesCompletion={owesCompletion}
              onViewCustomer={onViewCustomer}
              selection={selection}
              onToggleSelect={bulkToggle}
            />
          )}
          {techList.length === 0 ? (
            <div className="flex-1 text-ink-secondary text-center py-16 text-14">
              No technicians scheduled for this day.
            </div>
          ) : (
            <div className="overflow-auto flex-1">
              <div className="flex" style={{ minWidth: TIME_AXIS_WIDTH + techList.length * COL_MIN_WIDTH }}>
                <TimeAxis />
                {techList.map((tech, idx) => (
                  <TechColumn
                    key={tech.id} tech={tech} services={byTech[tech.id] || []}
                    reminders={reminders ? reminders.filter((r) => String(r.assignedToId) === String(tech.id)) : []}
                    onReminderStatusChange={onReminderStatusChange} onEditReminder={onEditReminder} reminderBusyId={reminderBusyId}
                    onEdit={onEdit}
                    onProtocol={onProtocol}
                    onTreatmentPlan={onTreatmentPlan}
                    onViewAudit={onViewAudit} owesCompletion={owesCompletion}
                    onViewCustomer={onViewCustomer}
                    onCreateSlot={createSlotHandler}
                    onResize={handleResize}
                    selection={selection}
                    onToggleSelect={bulkToggle}
                    accent={techAccent(idx)}
                    showNowLine={date === todayIso}
                    // An unassigned booking holds its hour in every column:
                    // any tech may end up taking it.
                    // A lane that takes no new work gets none (takesNewWork:
                    // a tech marked out for the day, or a column kept for a
                    // deactivated tech's leftover visits).
                    // While lit hours show, they replace the Open blocks.
                    openHours={onCreateSlot && showOpenHours && takesNewWork(tech) && !dragFits
                      ? openHoursForTech(date, [...(byTech[tech.id] || []), ...unassignedInRail], tech.id, { now: hourClock, bookingHours, reminders, scheduleBlocks })
                      : []}
                    routeStale={Boolean(optimistic)}
                    fits={dragFits && dragFits.filter((fit) => String(fit.techId) === String(tech.id))}
                    best={bestFit}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </DndContext>
      {busy && (
        <div
          className="px-3 py-1 text-14 text-ink-secondary"
          style={{ borderTop: '1px solid #E4E4E7' }}
        >Saving…</div>
      )}
      <RescheduleConfirmModal
        open={!!pending}
        customerName={pending?.svc?.customerName}
        fromDate={confirmDate}
        fromMinutes={pending?.fromMin}
        toDate={confirmDate}
        toMinutes={pending?.toMin}
        isRecurring={!!pending?.svc?.isRecurring && !pending?.technicianChange}
        technicianChange={pending?.technicianChange}
        serviceId={pending?.svc?.id}
        toWindow={pending?.newWindow}
        customerId={pending?.svc?.customerId || pending?.svc?.customer_id}
        durationMinutes={pending?.svc ? bookedLength(pending.svc) : undefined}
        technicianId={pending?.toTech && pending.toTech !== '__unassigned__' ? pending.toTech : undefined}
        pickTimes
        onConfirm={commitReschedule}
        onCancel={cancelReschedule}
      />
    </div>
  );
}

// Shared with the Route list (RouteListDay.jsx): one rule for a stop's window,
// promise alert, status look and wording on both layouts.
export {
  blockPromise, plannedTitleLine, promiseChipTitle, plannedClock, clockWithAp,
  OUTSIDE_WINDOW_EDGE, statusBlockClasses, statusBlockFill, serviceDisplayName,
  parseHHMM, CloseoutOwedChip, driveInLabel,
};
