/**
 * Slot look-ahead for the estimate SlotPicker.
 *
 * The page asks for 14 days. A big first visit (a 4-service estimate holds
 * 60 minutes per service back to back = one 240-minute block) can have no
 * block that soon, and the customer used to hit a dead end: an empty list,
 * and a date search / date pick that answered empty too. When the 14-day
 * list is a normal, bookable answer with no slots, this module reads further
 * ahead (the 90-day booking horizon the server and the reserve route
 * accept) with plain GETs, caches the result for the current param set, and
 * works out what to show. The slots it returns are ordinary API slots, so
 * picking one goes through the same selection path as any other slot.
 *
 * It never calls find-slots (that endpoint is an LLM parse, a paid call).
 */
import { useEffect, useRef, useState } from 'react';
import { addETDays, etDateString } from '../../lib/timezone';

export const LOOKAHEAD_DAYS = 90;
// Same horizon as the server's noTimeSoon (customer-move-limits.js): ET today + 7 days, inclusive.
export const SOON_DAYS = 7;
const LIST_SLOT_COUNT = 3;

// Bodies the slot reads answer with INSTEAD of slots (200 with empty lists):
// an estimate parked for the office or sent to review, a commercial estimate
// the office schedules, an invoice-only renewal. Looking further ahead for
// them would offer times the page must not book.
const NO_BOOKING_FLAGS = ['reviewBeforeBooking', 'commercialManualScheduling', 'invoiceOnlyAcceptance', 'multiHourManualScheduling'];

export const bodySlots = (body) => (body ? [...(body.primary || []), ...(body.expander || [])] : []);

export const calendarBodySlots = (body) => (
  Array.isArray(body?.calendarSlots) && body.calendarSlots.length
    ? body.calendarSlots
    : bodySlots(body)
);

const isBrowsable = (body) => !!body && !NO_BOOKING_FLAGS.some((flag) => body[flag]);

// A normal, bookable answer that simply has no open slot in its window.
export const isEmptyBrowsable = (body) => isBrowsable(body) && calendarBodySlots(body).length === 0;

// True when the page has times to show but none within SOON_DAYS: the cue to tell the
// customer to text or call. `answer` is the 14-day list body, `slots` what is on screen.
// The API list is capped and route-ordered, so firstDayAvailability can name an earlier
// open day the list left out; that counts as open soon. The line makes a claim, so it shows
// only when the answer proves it: no slot on screen inside 7 days AND the full pool's first
// open day after day 7 (or none). A first day of today still hides it, even after the glass
// picker drops today's slots at the 2-hour booking lead: the capped list cannot show that
// days 2-7 are empty, and a false "nothing is open" is worse than no line (the office's
// daily no-time-soon bell covers a real gap).
export function noTimeSoon(answer, slots, now = new Date()) {
  if (!isBrowsable(answer) || !slots.length) return false;
  const horizon = etDateString(addETDays(now, SOON_DAYS));
  const firstDay = answer.metadata?.firstDayAvailability?.date;
  return !slots.some((slot) => slot.date <= horizon) && !(firstDay && firstDay <= horizon);
}

// Date, then start time; one entry per slotId.
export function sortSlots(slots) {
  const seen = new Set();
  return slots
    .filter((slot) => {
      if (!slot?.date || seen.has(slot.slotId)) return false;
      seen.add(slot.slotId);
      return true;
    })
    .sort((a, b) => (a.date === b.date
      ? String(a.windowStart || '').localeCompare(String(b.windowStart || ''))
      : (a.date < b.date ? -1 : 1)));
}

// Same query the list fetch and the date browse build (cadence axes included).
export function slotQueryParams({ serviceMode, selectedFrequency, serviceCadences, firstVisitService }) {
  const p = new URLSearchParams();
  p.set('serviceMode', serviceMode === 'one_time' ? 'one_time' : 'recurring');
  if (serviceMode !== 'one_time' && selectedFrequency) p.set('selectedFrequency', selectedFrequency);
  if (serviceMode !== 'one_time' && serviceCadences) p.set('serviceCadences', JSON.stringify(serviceCadences));
  if (serviceMode !== 'one_time' && firstVisitService) p.set('firstVisitService', firstVisitService);
  return p;
}

// A 409 the page owns (SlotPicker's onRefusal: its refused plan-quote banner) goes up with its body first (codex
// pre-push P1): the look-ahead reads the same slot route as the list. When the page takes it, the read ends here.
class PageTookRefusal extends Error {}

async function getBody(url, onRefusal = null) {
  const res = await fetch(url);
  if (res.status === 409 && onRefusal) {
    let body = {};
    try { body = (await res.json()) || {}; } catch { /* no body */ }
    let took = false;
    try { took = onRefusal(409, body) === true; } catch { /* the page's hook never throws into a read */ }
    if (took) throw new PageTookRefusal('the page took the refusal');
  }
  if (!res.ok) throw new Error('lookahead fetch failed');
  return res.json();
}

// One 90-day read. The list the API returns is capped and route-ordered, so
// the earliest opening can be missing from it; metadata.firstDayAvailability
// names the true first open day, and one ?date= read adds that day's slots.
// Returns { slots, firstDay }.
export async function fetchLookaheadSlots({ apiBase, token, params, onRefusal = null }) {
  const base = `${apiBase}/public/estimates/${token}/available-slots`;
  const wide = slotQueryParams(params);
  wide.set('windowDays', String(LOOKAHEAD_DAYS));
  const body = await getBody(`${base}?${wide.toString()}`, onRefusal);
  if (!isBrowsable(body)) return { slots: [], firstDay: null };
  let slots = calendarBodySlots(body);
  const firstDay = body.metadata?.firstDayAvailability?.date;
  const earliest = sortSlots(slots)[0]?.date;
  if (firstDay && (!earliest || firstDay < earliest)) {
    const day = slotQueryParams(params);
    day.set('date', firstDay);
    try {
      const dayBody = await getBody(`${base}?${day.toString()}`, onRefusal);
      if (isBrowsable(dayBody)) slots = [...slots, ...calendarBodySlots(dayBody)];
    } catch (err) {
      // A refusal the page took ends the read; any other failure leaves the 90-day list, which still gives times.
      if (err instanceof PageTookRefusal) throw err;
    }
  }
  const sorted = sortSlots(slots);
  // firstDay is kept only when the merged list starts on it. Then "the next
  // opening after a date before it" is certain. The list is capped (~9 picks),
  // so after that day it can skip openings, and the page names none there.
  return { slots: sorted, firstDay: firstDay && sorted[0]?.date === firstDay ? firstDay : null };
}

const IDLE = { key: null, status: 'idle', slots: [], firstDay: null };

// One look-ahead read per param set (and refresh), held in component state.
// A result for an older param set is ignored. A failed or empty read is not
// retried for the same params, and neither is one whose 409 the page took
// ('refused'). `answer` is the 14-day list body; the read
// starts when it is a bookable answer with no slots (the dead end) and the
// page is not `blocked` (loading, failed, staff preview).
function useLookaheadRead({
  apiBase, token, serviceMode, selectedFrequency, serviceCadences, firstVisitService, refreshSignal, answer, blocked, onRefusal = null,
}) {
  const key = JSON.stringify([token, serviceMode, selectedFrequency, serviceCadences, firstVisitService || null, refreshSignal]);
  const needed = !blocked && isEmptyBrowsable(answer);
  const [state, setState] = useState(IDLE);
  const startedRef = useRef(null);
  // The page's latest hook, read when a 409 lands: a new function on each render must not start a new read.
  const onRefusalRef = useRef(onRefusal);
  onRefusalRef.current = onRefusal;
  useEffect(() => {
    if (!needed || startedRef.current === key) return;
    startedRef.current = key;
    setState({ key, status: 'loading', slots: [], firstDay: null });
    fetchLookaheadSlots({
      apiBase,
      token,
      params: { serviceMode, selectedFrequency, serviceCadences, firstVisitService },
      onRefusal: (status, body) => onRefusalRef.current?.(status, body) === true,
    })
      .then(
        ({ slots, firstDay }) => ({ status: slots.length ? 'done' : 'empty', slots, firstDay }),
        (err) => ({ status: err instanceof PageTookRefusal ? 'refused' : 'failed', slots: [], firstDay: null }),
      )
      .then((result) => {
        if (startedRef.current === key) setState({ key, ...result });
      });
  }, [needed, key, apiBase, token, serviceMode, selectedFrequency, serviceCadences, firstVisitService]);
  return state.key === key ? state : IDLE;
}

const shortDay = (ymd) => new Date(`${ymd}T12:00:00Z`)
  .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

// The next opening after `ymd`, only when it is certain: `ymd` is before the
// first open day (see fetchLookaheadSlots), so that day's first time is next.
const nextOpening = (slots, firstDay, ymd) => {
  if (!firstDay || !ymd || ymd >= firstDay) return null;
  return slots.find((slot) => slot.date === firstDay) || null;
};

// What the look-ahead adds to the screen:
//   loading  true while the read runs ("Looking further ahead…")
//   slots    the slots to show in place of the empty answer (null = none)
//   ordered  true when `slots` must keep date order (not the engine's rank)
//   notice   the line above them
//   stripProps  SchedulePicker props for the best-times strip ({} = its defaults)
// `slots` here are the usable look-ahead slots (stale ones already dropped).
function lookaheadView({ data, searchData, pickedData, pickedDate, status, slots, firstDay, formatTime }) {
  const none = { loading: false, slots: null, ordered: false, notice: null, stripProps: {} };
  // Only the dead end: the 14-day list is empty, and so is the answer on screen.
  if (!isEmptyBrowsable(data) || !isEmptyBrowsable(searchData || pickedData || data)) return none;
  // 'idle' is the render before the read starts: the page is already past its own load.
  if (status === 'loading' || status === 'idle') return { ...none, loading: true };
  if (status !== 'done') return none;
  const at = (slot) => `${shortDay(slot.date)} at ${formatTime(slot)}`;
  if (!searchData && !pickedData) {
    return {
      ...none,
      slots: slots.slice(0, LIST_SLOT_COUNT),
      ordered: true,
      notice: 'The next 2 weeks are full. Here are open times after that:',
      // The soonest times, not route picks: drop the strip's route-fit copy.
      stripProps: { bestTitle: null, bestIntro: null },
    };
  }
  const slot = nextOpening(slots, firstDay, searchData ? searchData.window?.date_to : pickedDate);
  if (!slot) return none;
  return {
    ...none,
    slots: [slot],
    notice: searchData
      ? `Nothing is open then. The first open time after that is ${at(slot)}.`
      : `Nothing is open on ${shortDay(pickedDate)}. The next open time is ${at(slot)}.`,
  };
}

// The look-ahead for the SlotPicker: reads on demand and returns what to show
// (see lookaheadView) plus `all`, every slot read, so a pick made from them
// stays a visible selection. `isStale` drops slots already inside the lead.
export function useSlotLookahead({ data, searchData, pickedData, pickedDate, isStale, formatTime, ...read }) {
  const state = useLookaheadRead({ ...read, answer: data });
  const view = lookaheadView({
    data,
    searchData,
    pickedData,
    pickedDate,
    status: state.status,
    slots: state.slots.filter((slot) => !isStale(slot)),
    firstDay: state.firstDay,
    formatTime,
  });
  return { ...view, all: state.slots };
}
