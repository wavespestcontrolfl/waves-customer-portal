// Availability hook for the admin date/time pickers — the drive-detour
// sibling of useSlotConflicts (same 300ms debounce, same abort-stale, same
// fail-open contract: any error just hides the box). Backed by POST
// /admin/schedule/find-time with hint:true, summary:true, and openTimes:true,
// which is gated server-side (GATE_BEST_TIME_HINTS) — while that gate is off
// the endpoint answers gated:true and this hook reports nothing, so every
// picker renders without the box. Warn-only: picking a row only fills the
// date/time fields; consumers never disable a save button on this data.
//
// The search returns the open-times box's list: every open hour of the next
// four weeks from today, on every technician's route when the screen can
// change the technician (`techPick`). Picking a time or a date inside those
// weeks searches nothing; a date past them asks for that one day too.

import { useEffect, useMemo, useRef, useState } from 'react';
import { etDateString } from '../../lib/timezone';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function authHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
    'Content-Type': 'application/json',
  };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HINTS_GATED_RETRY_MS = 10 * 60 * 1000;
// The open-times list: today and the 27 days after it (the server's cap).
const OPEN_TIMES_DAYS = 28;
// The kill switch (GATE_BEST_TIME_HINTS off answers `gated: true`): every
// search would come back empty, so none is sent for the same window.
let hintsGatedUntil = 0;
// Test seam: forget that the server gated the hint.
export function resetHintsGated() { hintsGatedUntil = 0; }

// What a search can stand on: a customer, a visit, or (addressOnly) a bare address.
function hasSearchSubject({ customerId, serviceId, addressOnly, address, lat, lng }) {
  return !!customerId || !!serviceId || (addressOnly && (!!address || (lat != null && lng != null)));
}

function addDays(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The staff line the server sends when Google road times are stopped by a
// spending limit (`road_limit.note`); nothing when no purchase was refused, so the
// availability object keeps its usual shape.
const roadLimitOf = (data) => (typeof data?.road_limit?.note === 'string' && data.road_limit.note
  ? { roadLimit: data.road_limit.note } : {});
// The first answer's note, else the second search's (a far day).
const withRoadLimit = (data, other) => (!data?.road_limit && other?.road_limit ? { ...data, road_limit: other.road_limit } : data);

// The open-times list in the box's shape: the day rows, every hour with its
// technician's name and its rain tier (null = drive order only). A far day
// whose lookup failed arrives as status 'unchecked'.
export function normalizeOpenTimes(data, { date }) {
  const days = Array.isArray(data?.summary?.days) && data.summary.open_times ? data.summary.days : null;
  if (!days) return null;
  return {
    pickedDate: date,
    ...roadLimitOf(data),
    openTimes: { from: data.summary.open_times.from, to: data.summary.open_times.to },
    days: days.map((day) => ({
      date: day.date,
      status: day.status || (day.hours?.length ? 'open' : 'full'),
      ...(day.closed === true ? { closed: true } : {}),
      ...(day.last_resort === true ? { last_resort: true } : {}),
      // The day's booked stops already arrive after their windows: a small tag.
      ...(day.already_late === true ? { alreadyLate: true } : {}),
      ...(day.mow ? { mow: day.mow } : {}),
      hours: (day.hours || []).map((h) => ({
        ...summaryHour({ ...h, date: day.date }),
        rainTier: h.rain_tier ?? null,
        ...(day.mow ? { mow: day.mow } : {}),
      })),
    })),
    best: null,
    picked: null,
  };
}

// What the box shows while the first list search runs.
const OPEN_TIMES_PENDING = Object.freeze({ openTimes: { pending: true }, days: [], best: null, picked: null });

function familyScoreField(h) {
  return Number.isFinite(h.service_family_score) && h.service_family_score !== 0
    ? { serviceFamilyScore: h.service_family_score }
    : {};
}

// One summary hour in the open-times box's shape.
function summaryHour(h) {
  return {
    date: h.date,
    start: h.start_time,
    end: h.end_time,
    detourMinutes: h.detour_minutes ?? null,
    driveInMinutes: h.drive_in_minutes ?? null,
    fromHomeBase: h.from_home_base ?? null,
    fromName: h.from_name || null,
    driveSource: h.drive_source || null,
    rainChance: h.rain_chance ?? null,
    stopsThatDay: h.stops_that_day ?? null,
    ...familyScoreField(h),
    technicianId: h.technician?.id || null,
    technicianName: h.technician?.name || null,
    ...(h.day_already_late === true ? { dayAlreadyLate: true } : {}),
    // When the van reaches this stop ("HH:MM"), for the box's end-of-window tag. Absent from an older server.
    ...(h.estimated_arrival ? { estimatedArrival: h.estimated_arrival } : {}),
  };
}

// The open-times list from today for four weeks, held while the picker stays
// open (a date inside it asks nothing more), and for a date past it that one
// day. A day whose lookup failed is 'unchecked', never shown as a day with no
// open times.
async function searchOpenTimes(search, { held, listKey, list, today, listTo, farDate }) {
  const [data, extra] = await Promise.all([
    held.get(listKey) || search({ ...list, dateFrom: today, dateTo: listTo }),
    farDate ? search({ ...list, dateFrom: farDate, dateTo: farDate }).catch(() => null) : null,
  ]);
  if (!data?.summary?.open_times) return null;
  held.clear();
  held.set(listKey, data);
  if (!farDate) return data;
  const farDays = extra?.summary?.open_times ? extra.summary.days : [{ date: farDate, status: 'unchecked', hours: [] }];
  return { ...withRoadLimit(data, extra), summary: { ...data.summary, days: [...data.summary.days, ...farDays] } };
}

// The request fields every find-time hint search shares; `undefined` drops
// a field from the JSON.
function hintRequestBody({
  arrivalWindows, quickMove, moveScope, serviceId, propertyId, customerId, address, lat, lng,
  durationMinutes, durationEdit, technicianId, excludeKey, sameDayFloorMin,
}) {
  return {
    hint: true,
    arrivalWindows,
    // Quick Move: the server decides whether it
    // gets Edit appointment's route check.
    quickMove: quickMove || undefined,
    moveScope: moveScope || undefined,
    // Existing-visit surfaces pass serviceId so the server ranks at
    // the VISIT's stamped address (secondary/rental properties),
    // not the customer's primary home.
    serviceId: serviceId || undefined,
    // The edit form's pending Service address selection — the
    // server scores at THAT property (what the save will stamp),
    // not the visit's stored address.
    propertyId: propertyId || undefined,
    customerId,
    address: address || undefined,
    lat: lat ?? undefined,
    lng: lng ?? undefined,
    durationMinutes,
    // Only the edit form saves `durationMinutes` as the visit's
    // estimate; a move keeps the stored one, so the arrival
    // simulation must not adopt the requested span there.
    durationEdit: durationEdit ? true : undefined,
    technicianId: technicianId || undefined,
    excludeServiceIds: excludeKey ? excludeKey.split(',') : undefined,
    // Appointment windows always start on the hour (owner directive),
    // so hint chips snap to it too.
    slotStepMinutes: 60,
    // A picker's own same-day floor (minutes from midnight) — the
    // server applies it while choosing, so a single-answer range
    // search is the best hour that clears it.
    sameDayFloorMin: Number.isInteger(sameDayFloorMin) ? sameDayFloorMin : undefined,
  };
}

// `address` / `lat` / `lng` pin the search to a specific service address (the
// create modal's property picker); the server prefers coords, then geocodes
// the address, and only falls back to the customer's primary when both are
// absent — exactly the resolveFindTimeTarget order.
export function useBestTimes({
  date, serviceId, customerId, durationMinutes, technicianId, excludeServiceIds,
  arrivalWindows = false, enabled = true, address, lat, lng, propertyId,
  sameDayFloorMin, durationEdit = false, serviceTypes, serviceKeys,
  // Edit appointment's choice on a shared stop ('together' | 'separate'):
  // the route check answers for the move the save will make.
  moveScope,
  // The Dispatch "Find a time" panel (a new caller, no record yet): a search
  // may stand on `address` / `lat` / `lng` alone, with no customer or visit.
  addressOnly = false,
  // `techPick`: the screen can change the technician, so the list covers
  // every technician's route.
  techPick,
  // Quick Move's sheet (RainOutSheet): see hintRequestBody.
  quickMove = false,
}) {
  // The last summary answer, with the request it answered: { data, requestKey, subjectKey }.
  const [answer, setAnswer] = useState(null);
  const setAvailability = (data, keys) => setAnswer(data ? { data, ...keys } : null);
  const [checking, setChecking] = useState(false);
  // The server declined to answer (hints are off), as opposed to a search
  // that failed or found nothing.
  const [gated, setGated] = useState(false);
  const today = etDateString();
  const listTo = addDays(today, OPEN_TIMES_DAYS - 1);
  // A date past the list's four weeks: its own day is asked for too.
  const farDate = YMD.test(String(date || '')) && date > listTo ? date : '';
  // Tech pick: the list covers every technician's route.
  const listTech = techPick ? undefined : technicianId;
  // Stable dep for the (usually tiny) id array.
  const excludeKey = (excludeServiceIds || []).map(String).join(',');
  // The booking's services, so the server's rain ranking classifies each one.
  const serviceTypesKey = (serviceTypes || []).filter(Boolean).map(String).join('\n');
  // Catalog key of each service, parallel to serviceTypes ('' when a line has
  // none): the rain ranking reads the selected row's identity, not its name.
  const serviceKeysKey = (serviceKeys || []).map((k) => String(k || '')).join('\n');

  // Who a summary is for, and exactly which request it answered. A re-check
  // for the SAME visit/customer and place keeps the previous days on screen,
  // marked stale, so the box (and the route warning it replaces) does not
  // blink off and on with every pick. Staleness is derived in RENDER from
  // these keys, not set in the effect: the first paint after an input
  // changes must already treat the old answer as stale (Codex #5746 r1).
  const subjectKey = [serviceId, customerId, propertyId, address, lat, lng].map((v) => v ?? '').join('|');
  // Every input the search reads, so the effect below runs on exactly these.
  // The list's key leaves out the picked date (inside the four weeks) and
  // hour: picking one changes nothing the list shows.
  const listKey = [
    'list', enabled, today, serviceId, customerId, durationMinutes, durationEdit, listTech, excludeKey, arrivalWindows,
    address, lat, lng, propertyId, sameDayFloorMin, moveScope, serviceTypesKey, serviceKeysKey, addressOnly,
  ].map((v) => v ?? '').join('|');
  const requestKey = `${listKey}|${farDate}`;
  // The last list answer, while the picker stays open.
  const heldList = useRef(new Map());
  const availability = useMemo(() => {
    if (!enabled) return null;
    if (answer && answer.requestKey === requestKey) return answer.data;
    if (answer && answer.subjectKey === subjectKey) return { ...answer.data, stale: true };
    return checking ? OPEN_TIMES_PENDING : null;
  }, [answer, enabled, requestKey, subjectKey, checking]);
  // The booking's services ride every open-times request, so the server's
  // rain ranking classifies each one (Codex #6102 r1).
  const rainArgs = useMemo(() => (serviceTypesKey ? {
    serviceTypes: serviceTypesKey.split('\n'),
    serviceKeys: serviceKeysKey.split('\n').some(Boolean) ? serviceKeysKey.split('\n') : undefined,
  } : {}), [serviceTypesKey, serviceKeysKey]);
  useEffect(() => {
    // A closed picker forgets its list: reopened (the drag-and-drop confirm
    // stays mounted between drags), it searches the schedule as it is now.
    if (!enabled) heldList.current.clear();
    const hasSubject = hasSearchSubject({ customerId, serviceId, addressOnly, address, lat, lng });
    const hintsGated = () => Date.now() < hintsGatedUntil;
    // The open-times list always starts today, whatever date is picked.
    if (!enabled || !hasSubject || hintsGated()) {
      setAvailability(null);
      setChecking(false);
      setGated(enabled && hasSubject && hintsGated());
      return undefined;
    }
    const controller = new AbortController();
    setChecking(true);
    const timer = setTimeout(async () => {
      const search = async (extra) => {
        const res = await fetch(`${API_BASE}/admin/schedule/find-time`, {
          method: 'POST',
          headers: authHeaders(),
          signal: controller.signal,
          body: JSON.stringify({
            ...hintRequestBody({
              arrivalWindows, quickMove, moveScope, serviceId, propertyId, customerId, address, lat, lng,
              durationMinutes, durationEdit, technicianId, excludeKey, sameDayFloorMin,
            }),
            ...extra,
          }),
        });
        const data = await res.json().catch(() => null);
        if (!controller.signal.aborted && res.ok && data?.gated) hintsGatedUntil = Date.now() + HINTS_GATED_RETRY_MS;
        if (controller.signal.aborted || !res.ok || data?.gated || !Array.isArray(data?.slots)) return null;
        return data;
      };
      try {
        const data = await searchOpenTimes(search, {
          held: heldList.current, listKey, today, listTo, farDate,
          list: { summary: true, openTimes: true, technicianId: listTech, ...rainArgs },
        });
        if (controller.signal.aborted) return;
        const summarized = normalizeOpenTimes(data, { date });
        // A search that failed or answered with no summary clears the box:
        // a held (stale) answer must not outlive it.
        setAvailability(summarized, { requestKey, subjectKey });
        setGated(hintsGated());
      } catch {
        // Advisory only — a failed search just shows no box (and drops a
        // held summary, unless a newer pick already owns the state).
        if (!controller.signal.aborted) setAvailability(null);
      }
      if (!controller.signal.aborted) setChecking(false);
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [requestKey]);
  return { availability, checking, gated };
}
