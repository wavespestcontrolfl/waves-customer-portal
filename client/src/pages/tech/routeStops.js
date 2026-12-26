// Visit-group stops for the tech route (visit-group-scope.md §3).
// The schedule feed attaches a shared `visit` summary to every row that
// belongs to a visit group; rows without one are their own stop. Pure —
// unit-tested without React.
import { onSiteTimeOf } from '../../lib/on-site-time';
import { etParts } from '../../lib/timezone';

// Client copy of server/services/visit-context/statuses.js
// TERMINAL_ROW_STATUSES — keep the two in sync.
export const TERMINAL_STATUSES = new Set(['completed', 'skipped', 'cancelled', 'no_show']);

// Client copy of server/services/technician-visit-scope.js TECH_DEAD_ASSIGNMENT_STATUSES: a visit in one of these is no
// longer the technician's to read on the server. A completed visit still is. Keep the two in sync.
export const DEAD_ASSIGNMENT_STATUSES = new Set(['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show']);

const MAX_DRIVEWAY_GAP_MIN = 120;

function parseClockMinutes(value) {
  if (!value) return null;
  const m = String(value).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function dayKeyOf(service) {
  const raw = service?.scheduledDate || service?.scheduled_date;
  if (!raw) return '';
  return String(raw).slice(0, 10);
}

function samePresentId(a, b) {
  return Boolean(a && b) && String(a) === String(b);
}

function sameOptionalDay(a, b) {
  const dayA = dayKeyOf(a);
  const dayB = dayKeyOf(b);
  return !dayA || !dayB || dayA === dayB;
}

function canShareDrivewayStop(a, b) {
  if (!a || !b || a.visit?.id || b.visit?.id) return false;
  // Require both customerId and propertyId (never match on customer alone:
  // multi-property owners like vacation rentals have distinct homes on one day).
  if (!samePresentId(a.customerId, b.customerId) || !samePresentId(a.propertyId, b.propertyId)) return false;
  if (String(a.technicianId || '') !== String(b.technicianId || '')) return false;
  if (!sameOptionalDay(a, b)) return false;
  const minA = parseClockMinutes(a.windowStart);
  const minB = parseClockMinutes(b.windowStart);
  return minA != null && minB != null && Math.abs(minA - minB) <= MAX_DRIVEWAY_GAP_MIN;
}

function stopKeyOf(service) {
  return service && service.visit && service.visit.id ? `visit:${service.visit.id}` : `row:${service.id}`;
}

/**
 * Group a tech's services into stops, preserving the feed order of first
 * appearance. Each stop: { key, isVisit, isDrivewayGroup, services, primary, liveCount }.
 * Rows carrying a legacy `visit.id` group by visit id; independent appointments
 * sharing customerId + propertyId (non-null) + technicianId + day within 2h
 * group at read time into one driveway stop card (zero stored DB groups).
 * `primary` = the first non-terminal member (the row the En Route / On Site
 * taps act on; the server fans out / syncs siblings), else the first member.
 */
export function groupServicesIntoStops(services) {
  const buckets = [];
  const byVisitKey = new Map();
  (services || []).forEach((s) => {
    if (!s || !s.id) return;
    if (s.visit && s.visit.id) {
      const key = `visit:${s.visit.id}`;
      if (!byVisitKey.has(key)) {
        const bucket = { key, visitScoped: true, members: [] };
        byVisitKey.set(key, bucket);
        buckets.push(bucket);
      }
      byVisitKey.get(key).members.push(s);
      return;
    }
    const existing = buckets.find((b) => !b.visitScoped && b.members.every((m) => canShareDrivewayStop(m, s)));
    if (existing) {
      existing.members.push(s);
      return;
    }
    buckets.push({ key: stopKeyOf(s), visitScoped: false, members: [s] });
  });
  return buckets.map((bucket) => {
    const members = bucket.members;
    const live = members.filter((m) => !TERMINAL_STATUSES.has(m.status));
    const isDrivewayGroup = !bucket.visitScoped && members.length > 1;
    const earliestMin = members
      .map((m) => parseClockMinutes(m.windowStart))
      .filter((n) => n != null)
      .sort((a, b) => a - b)[0];
    const dayTag = dayKeyOf(members[0]);
    const key = isDrivewayGroup
      ? `driveway:${members[0].customerId}:${members[0].propertyId}:${dayTag}:${earliestMin ?? ''}`
      : bucket.key;
    return {
      key,
      isVisit: members.length > 1,
      isDrivewayGroup,
      services: members,
      primary: live[0] || members[0],
      liveCount: live.length,
    };
  });
}

// A closeout in its 60 seconds is finished: the day moves on to the next stop.
const isHeld = (s) => ['pending', 'committing'].includes(s.activeStagedHold?.status);
export const isFinishedVisit = (s) => TERMINAL_STATUSES.has(s.status) || isHeld(s);
const isFinishedStop = (st) => st.services.every(isFinishedVisit);

/** First stop with any non-terminal member — the tech's next stop. */
export function nextStopOf(stops) {
  return (stops || []).find((st) => st.liveCount > 0 && !isFinishedStop(st)) || null;
}

// Stops with any on_site member. A tech often starts the next stop before
// finishing the last one in the app, so more than one stop can be on site.
function onSiteStopsOf(stops) {
  return (stops || []).filter((st) => st.services.some((s) => s.status === 'on_site' && !isHeld(s)));
}

/**
 * When the tech arrived at a stop (ms since epoch), or null when no on-site
 * member carries a readable time: the earliest on-site member's check-in
 * (the day feed's `checkInTime`; onSiteTimeOf also reads a status log).
 */
export function stopArrivalMs(stop) {
  const times = (stop?.services || [])
    .filter((s) => s.status === 'on_site')
    .map((s) => onSiteTimeOf(s))
    .filter(Boolean)
    .map((at) => new Date(at).getTime())
    .filter((ms) => Number.isFinite(ms));
  return times.length ? Math.min(...times) : null;
}

/**
 * The stop the tech is at: of the stops on site, the one arrived at LAST
 * (equal or missing times keep route order); else the en_route stop; else
 * the next stop. The old rule took the first on-site stop, which stayed
 * "current" while the tech worked a later one.
 */
export function currentStopOf(stops) {
  let best = null;
  let bestMs = null;
  onSiteStopsOf(stops).forEach((st) => {
    const ms = stopArrivalMs(st);
    if (!best || (ms !== null && (bestMs === null || ms > bestMs))) { best = st; bestMs = ms; }
  });
  return best
    || (stops || []).find((st) => st.services.some((s) => s.status === 'en_route' && !isHeld(s)))
    || nextStopOf(stops);
}

// Day-view stops come from GET /api/admin/schedule, whose payload is
// camelCase and carries the arrival window as windowStart/windowEnd/
// windowDisplay — there is no `time`/`scheduled_time` field, so the old
// reads rendered 'Pending' (or nothing) for every booked stop. Prefer the
// server's display string; fall back to a formatted windowStart.
const fmtWindowClock = (v) => {
  const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const h12 = h % 12 || 12;
  return `${h12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
};
export const serviceWindowLabel = (service) => {
  if (!service) return null;
  if (service.windowDisplay) return service.windowDisplay;
  const start = fmtWindowClock(service.windowStart);
  if (!start) return null;
  const end = fmtWindowClock(service.windowEnd);
  return end ? `${start}–${end}` : start;
};

const PRE_EN_ROUTE_STATUSES = new Set(['pending', 'confirmed', 'rescheduled']);

function promisedSlotET(startAt) {
  const d = startAt ? new Date(startAt) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const { year, month, day, hour, minute } = etParts(d);
  return { date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, minutes: hour * 60 + minute };
}

function serviceIsHeld(s) {
  return Boolean(s?.heldAt || s?.held_at || s?.streetLevelHold || s?.customerPickBy || s?.customer_pick_by);
}

export function findStopMember(stops, visitId) {
  const id = String(visitId || '');
  if (!id || !Array.isArray(stops)) return null;
  for (const stop of stops) {
    const service = stop.services.find((s) => String(s.id) === id);
    if (service) return { stop, service };
  }
  return null;
}

export function isStoredVisitGroupStop(stop) {
  return Boolean(stop && !stop.isDrivewayGroup && stop.services.length > 1);
}

// Server visit-hold.js rejects Hold whenever a visit_id exists on the row, even if only 1 sibling is visible today.
function isStoredVisitGroupService(stop, service) {
  return Boolean(service?.visitId || service?.visit_id || service?.visit?.id || isStoredVisitGroupStop(stop));
}

// Route-level visit actions (En route / On site / Quick Move) stay on a live sibling once the requested member completes.
export function visitActionService(stop, targetService = null) {
  if (!stop) return null;
  const requested = targetService || stop.primary;
  const live = (stop.services || []).filter((row) => !TERMINAL_STATUSES.has(row.status));
  return TERMINAL_STATUSES.has(requested?.status) && live.length > 0 ? live[0] : requested;
}

function trackingServiceEligible(stop, service, promised) {
  if (TERMINAL_STATUSES.has(service.status) || service.status === 'on_site' || serviceIsHeld(service)) return false;
  const isVisitGroup = !stop.isDrivewayGroup && stop.services.length > 1;
  if (isVisitGroup && stop.services.some((s) => s.status === 'on_site' || s.status === 'completed')) return false;
  const svcDate = dayKeyOf(service);
  const svcMin = parseClockMinutes(service.windowStart || service.window_start);
  if (svcDate && svcDate !== promised.date) return false;
  return svcMin != null && svcMin === promised.minutes;
}

function canMarkEnRoute(stop, service) {
  if (!PRE_EN_ROUTE_STATUSES.has(service.status)) return false;
  const isVisitGroup = !stop.isDrivewayGroup && stop.services.length > 1;
  return !(isVisitGroup && stop.services.some((s) => s.status === 'en_route'));
}

function trackingNoticeTarget(notice, todayET) {
  const payload = notice && notice.payload;
  const visitId = payload && payload.visit_id ? String(payload.visit_id) : '';
  const promised = promisedSlotET(payload && payload.promised_window && payload.promised_window.start_at);
  return visitId && promised && promised.date === todayET ? { visitId, promised } : null;
}

// Resolve a tracking card against today's live stops; null hides mutation actions on stale/off-day/held/moved cards.
export function resolveTrackingStop(notice, { stops, todayET, routeLive = true, pending = false } = {}) {
  if (!routeLive || pending || !Array.isArray(stops) || !todayET) return null;
  const target = trackingNoticeTarget(notice, todayET);
  if (!target) return null;
  const found = findStopMember(stops, target.visitId);
  if (!found || !trackingServiceEligible(found.stop, found.service, target.promised)) return null;
  return { ...found, canEnRoute: canMarkEnRoute(found.stop, found.service) };
}

function noticeRank(notice) {
  return Number(notice?.payload?.stage) === 2 ? 2 : 1;
}

export function findTrackingNoticeForVisit(notices, visitId) {
  const id = String(visitId || '');
  if (!id || !Array.isArray(notices)) return null;
  const matches = notices.filter((n) => n?.type === 'follow_through_tracking' && String(n?.payload?.visit_id || '') === id);
  if (!matches.length) return null;
  return matches.sort((a, b) => (noticeRank(b) - noticeRank(a)) || (new Date(b.created_at || 0) - new Date(a.created_at || 0)))[0];
}

function staleReasonLabel(stop, service, { routeLive, pending, hasNotice, feedLive = true, feedError = false }) {
  if (!routeLive) return 'Refresh the route to confirm live visit status before acting.';
  if (pending) return 'An update is already in progress on this route.';
  if (!feedLive && feedError) return 'Could not verify live arrival alerts right now. Try again before taking action.';
  if (!feedLive) return 'Checking live arrival alerts before showing actions.';
  if (!hasNotice) return 'This arrival alert has already cleared or been dismissed.';
  if (TERMINAL_STATUSES.has(service.status)) return `This visit is already ${(service.status || '').replace(/_/g, ' ')}.`;
  if (service.status === 'on_site') return 'You are already on site for this visit.';
  if (serviceIsHeld(service)) return 'This visit is currently on hold.';
  if (isStoredVisitGroupStop(stop) && stop.services.some((s) => s.status === 'on_site' || s.status === 'completed')) {
    return 'This linked stop is already underway or completed.';
  }
  return 'This arrival alert no longer matches the current schedule slot.';
}

function staleAlertResult(found, notice, state) {
  const stop = found ? found.stop : null;
  const service = found ? found.service : null;
  return {
    status: 'stale',
    stop,
    service,
    notice,
    isStoredVisitGroup: found ? isStoredVisitGroupService(stop, service) : false,
    reasonLabel: staleReasonLabel(stop, service, { ...state, hasNotice: Boolean(notice) }),
  };
}

export function resolveAlertVisitTarget(visitId, { stops, notices = [], todayET, routeLive = true, pending = false, feedLive = true, feedError = false } = {}) {
  const found = findStopMember(stops, visitId);
  const notice = findTrackingNoticeForVisit(notices, visitId);
  const state = { routeLive, pending, feedLive, feedError };
  if (!routeLive || !feedLive) return staleAlertResult(found, notice, state);
  if (!found) return { status: 'missing', visitId: String(visitId || ''), notice };
  // Require a verified live tracking notice validated against the promised window (never act on stale/cached notices).
  const live = notice ? resolveTrackingStop(notice, { stops, todayET, routeLive, pending }) : null;
  if (!live) return staleAlertResult(found, notice, state);
  return {
    status: 'ready',
    stop: live.stop,
    service: live.service,
    notice,
    canEnRoute: live.canEnRoute,
    isStoredVisitGroup: isStoredVisitGroupService(found.stop, found.service),
  };
}

