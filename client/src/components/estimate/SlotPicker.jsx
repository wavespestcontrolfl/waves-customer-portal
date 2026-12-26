/**
 * Slot picker — fetches the soonest estimate slots from
 * /api/public/estimates/:token/available-slots. Route-optimal slots are
 * labeled by the API. Customer tap sets
 * selectedSlotId locally; actual /reserve fires from the payment-pref
 * buttons downstream.
 *
 * Route-optimal copy: "Nearby {dayName} — {techFirstName} is servicing
 * a property close to you" — hybrid framing per product decision. No
 * quantification shown to customer in v1; detourMinutes carried on the
 * payload for future A/B testing.
 */
import { useEffect, useId, useRef, useState } from 'react';
import WavesAIScheduleSearch from '../booking/WavesAIScheduleSearch';
import SchedulePicker, {
  PickerBestTimes, SchedulePickerStyles, pickerDayLabel, pickerRange, rankBestTimes,
} from '../booking/SchedulePicker';
import { estimateCard, ESTIMATE_INNER_SHADOW } from './cardStyles';
import {
  glassCopyActive,
  glassRewriteSlotSummary,
  glassSchedQualifier,
  glassSchedTitle,
  GLASS_COPY,
} from '../../lib/estimate-glass-copy';
import { glassScarcityInfo, glassSlotIsStale, glassSlotMeta } from '../../lib/estimate-glass-slots';
import { GlassScarcityBadge, GlassTechChip } from './glass/GlassEstimateExtras';
import { W } from './tokens';
import { GOLD_CTA } from '../../theme-brand';
import { bodySlots, calendarBodySlots, noTimeSoon, useSlotLookahead } from './slotLookahead';


const API_BASE = import.meta.env.VITE_API_URL || '/api';

// The arrival window promised to the customer is 2 HOURS from the slot start
// (owner directive; matches the window_start + 2h promise the late detector
// enforces). slot.windowEnd is the JOB block that sizes scheduling/overlap —
// never show it as the arrival window.
const ARRIVAL_WINDOW_MINUTES = 120;

// How far ahead the date box reaches. Mirror of the server's
// MAX_SLOT_HORIZON_DAYS (estimate-slot-availability.js); the slots API's 400 for a
// date past the limit carries the server's own last day and day count, and those win.
const BOOKING_HORIZON_DAYS = 90;

// A failed date lookup is `true` (try again) or, for a date past the booking
// limit, { lastDate, days } so the page can name the last day that works.
async function bookingLimitFrom(res) {
  if (res.status !== 400) return null;
  const body = await res.json().catch(() => null);
  return body?.lastBookableDate
    ? { lastDate: body.lastBookableDate, days: Number(body.horizonDays) || BOOKING_HORIZON_DAYS }
    : null;
}

function PickedDateError({ error, onRetry }) {
  if (error.firstDate) {
    const firstDay = new Date(`${error.firstDate}T12:00:00Z`)
      .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
    return (
      <div role="alert" style={{ fontSize: 16, color: W.textBody, marginBottom: 12 }}>
        Your next visit can be on or after {firstDay}. Pick that date or a later one.
      </div>
    );
  }
  if (error.lastDate) {
    const lastDay = new Date(`${error.lastDate}T12:00:00Z`)
      .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
    return (
      <div role="alert" style={{ fontSize: 16, color: W.textBody, marginBottom: 12 }}>
        We book up to {error.days} days ahead. Pick a date on or before {lastDay}.
      </div>
    );
  }
  return (
    <div role="alert" style={{ fontSize: 16, color: W.textBody, marginBottom: 12 }}>
      We couldn’t load times for that day. Please try again.
      <button type="button" onClick={onRetry} style={{ ...GOLD_CTA, display: 'block', width: '100%', marginTop: 12 }}>
        Try again
      </button>
    </div>
  );
}

function formatSlotDate(date, windowStart) {
  try {
    const d = new Date(date + 'T' + (windowStart || '00:00') + ':00');
    const day = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    const [h, m] = String(windowStart || '0:00').split(':').map(Number);
    const startDt = new Date();
    startDt.setHours(h, m, 0, 0);
    const endDt = new Date(startDt.getTime() + ARRIVAL_WINDOW_MINUTES * 60000);
    const fmtT = (dt) => dt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return { day, window: `${fmtT(startDt)}–${fmtT(endDt)}` };
  } catch {
    return { day: date, window: String(windowStart || '') };
  }
}

function resolveGridRangeBounds({ searchData, pickedDate, view, data }) {
  if (searchData?.window?.date_from && searchData?.window?.date_to) {
    return { rangeFrom: searchData.window.date_from, rangeTo: searchData.window.date_to };
  }
  if (!pickedDate && !view.slots && data?.metadata?.dateFrom && data?.metadata?.dateTo) {
    return { rangeFrom: data.metadata.dateFrom, rangeTo: data.metadata.dateTo };
  }
  return null;
}

// Estimate slots ({ slotId, date, windowStart, routeOptimal, rainChance, … })
// → the shared picker's availability shape. Each day's slots keep every
// original field, so the stamped slot the picker hands back IS the API
// slot (glassSlotMeta, reserve payloads and the hold fallback all read it
// unchanged); rangeBounds widens the grid to the API window when present.
function toAvailability(slots, rangeBounds = null) {
  const byDate = new Map();
  for (const slot of slots) {
    if (!slot?.date) continue;
    if (!byDate.has(slot.date)) {
      byDate.set(slot.date, { date: slot.date, fullDate: pickerDayLabel(slot.date), nearby: false, rainChance: null, slots: [] });
    }
    const day = byDate.get(slot.date);
    if (slot.routeOptimal) day.nearby = true;
    if (Number.isFinite(slot.rainChance)) day.rainChance = Math.max(day.rainChance ?? 0, slot.rainChance);
    const { window } = formatSlotDate(slot.date, slot.windowStart);
    day.slots.push({ ...slot, nearby: !!slot.routeOptimal, start_time: slot.windowStart, start_label: String(window || '').split('–')[0] || window });
  }
  const days = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  const range = pickerRange(days);
  if (days.length && rangeBounds?.rangeFrom && rangeBounds?.rangeTo) {
    return {
      days,
      rangeFrom: rangeBounds.rangeFrom < days[0].date ? rangeBounds.rangeFrom : days[0].date,
      rangeTo: rangeBounds.rangeTo > days[days.length - 1].date ? rangeBounds.rangeTo : days[days.length - 1].date,
    };
  }
  return { days, ...range };
}

// Times exist but none within 7 days (owner wording 10-09, the same line as the reschedule page).
// Only on the default answer: never while blocked (preview, loading, error) or on a searched or picked date.
function NoTimeSoonNote({ blocked, searching, answer, slots }) {
  if (blocked || searching || !noTimeSoon(answer, slots)) return null;
  const link = { color: W.blueDeeper };
  return (
    // 16px, as the reschedule page's line: guidance the customer acts on, not fine print.
    <div data-testid="no-time-soon-note" style={{ fontSize: 16, lineHeight: 1.55, color: W.textBody, marginBottom: 12 }}>
      Nothing is open in the next 7 days. If you need a sooner visit, text or call the office and we&apos;ll find a time.{' '}
      <a href="sms:+19412975749" style={link}>Text (941) 297-5749</a>
      {' · '}
      <a href="tel:+19412975749" style={link}>Call (941) 297-5749</a>
    </div>
  );
}

// The review shape the slot reads answer for an estimate parked for the office (B18).
const isContactReview = (body) => body?.reviewBeforeBooking === true && body?.reason === 'contact_review';
// A response body as JSON, or {} when it has none.
async function readJsonBody(res) {
  try { return (await res.json()) || {}; } catch { return {}; }
}
// The main list's answer when the page took its refusal (onRefusal): nothing to show here.
const PAGE_TOOK_REFUSAL = Symbol('page took the refusal');

function appendFirstVisitServiceParam(params, serviceMode, firstVisitService) {
  if (serviceMode !== 'one_time' && firstVisitService) params.set('firstVisitService', firstVisitService);
  return params;
}

function findSlotsBody({ query, serviceMode, selectedFrequency, serviceCadences, firstVisitService }) {
  return JSON.stringify({
    query,
    serviceMode,
    selectedFrequency,
    ...(serviceCadences ? { serviceCadences } : {}),
    ...(serviceMode !== 'one_time' && firstVisitService ? { firstVisitService } : {}),
  });
}

function renderSlotPickerStateCard({ loading, error, onRetry, data, serviceMode, firstVisitService, onFirstVisitServiceChange, website }) {
  if (loading) {
    return (
      <div style={estimateCard({ color: W.textCaption, fontSize: 14 })}>
        Loading available times…
      </div>
    );
  }
  if (error) {
    return (
      <div data-website-card="" style={estimateCard()}>
        <div style={{ fontSize: 14, color: W.textBody }}>
          Couldn't load times right now. <a href="tel:+19412975749" style={{ color: W.blueDeeper }}>Call (941) 297-5749</a> and we'll get you scheduled.
        </div>
        <button
          type="button"
          onClick={onRetry}
          style={{ ...GOLD_CTA, display: 'block', width: '100%', marginTop: 12 }}
        >
          Try again
        </button>
      </div>
    );
  }
  if (data?.multiHourManualScheduling === true) {
    return multiHourChooserOnlyCard({ data, serviceMode, firstVisitService, onFirstVisitServiceChange, website });
  }
  return undefined;
}

function multiHourChooserOnlyCard({ data, serviceMode, firstVisitService, onFirstVisitServiceChange, website }) {
  const choices = serviceMode !== 'one_time' ? data?.metadata?.serviceProfile?.firstVisitChoices : null;
  if (!Array.isArray(choices) || choices.length < 2 || typeof onFirstVisitServiceChange !== 'function') return null;
  return (
    <div data-website-card="" className={website ? undefined : 'gc-sched'} style={estimateCard()}>
      <FirstVisitServiceChooser
        serviceMode={serviceMode}
        data={data}
        firstVisitService={firstVisitService}
        onChange={onFirstVisitServiceChange}
      />
    </div>
  );
}

function FirstVisitServiceChooser({ serviceMode, data, firstVisitService, onChange }) {
  const profile = data?.metadata?.serviceProfile;
  const choices = serviceMode !== 'one_time' ? profile?.firstVisitChoices : null;
  const selected = firstVisitService || profile?.selectedFirstService || null;
  if (!Array.isArray(choices) || choices.length < 2 || typeof onChange !== 'function') return null;
  return (
    <div
      role="group"
      aria-label="Choose which service to book first"
      style={{
        marginBottom: 16,
        padding: 14,
        borderRadius: 10,
        border: `1px solid ${W.borderCool}`,
        background: W.offWhite,
      }}
    >
      <div style={{ fontSize: 14, fontWeight: 700, color: W.blueDeeper, marginBottom: 4 }}>
        Which service would you like first?
      </div>
      <div style={{ fontSize: 14, color: W.textCaption, marginBottom: 10 }}>
        We schedule each service separately so we can get you in sooner.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {choices.map((choice) => {
          const active = selected === choice.service;
          return (
            <button
              key={choice.service}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(choice.service)}
              style={{
                minHeight: 40,
                padding: '8px 14px',
                borderRadius: 999,
                border: `1.5px solid ${active ? W.blueDeeper : W.borderCool}`,
                background: active ? W.blueDeeper : W.white,
                color: active ? W.white : W.blueDeeper,
                fontSize: 14,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function slotBaseKey(slot) {
  if (!slot) return '';
  if (slot.slotId) return String(slot.slotId).split('.')[0];
  return `${slot.date}_${String(slot.windowStart || '').slice(0, 5).replace(':', '-')}_${slot.techId || 'unassigned'}`;
}

function excludeRefusedSlots(list, excludedSet) {
  if (!Array.isArray(list) || !excludedSet.size) return list;
  const filtered = list.filter((slot) => !excludedSet.has(slotBaseKey(slot)));
  return filtered.length === list.length ? list : filtered;
}

function reconcileFirstDayMetadata(metadata, remaining) {
  if (!metadata?.firstDayAvailability) return metadata;
  const firstDate = remaining[0]?.date || null;
  if (!firstDate) return { ...metadata, firstDayAvailability: null };
  const sameDayCount = remaining.filter((s) => s.date === firstDate).length;
  return { ...metadata, firstDayAvailability: { ...metadata.firstDayAvailability, date: firstDate, openCount: sameDayCount } };
}

function promoteExpanderIfEmptied(primary, expander) {
  if (!Array.isArray(primary) || primary.length || !Array.isArray(expander) || !expander.length) return { primary, expander };
  return { primary: [expander[0]], expander: expander.slice(1) };
}
function filterExcludedPayload(payload, excludedSet) {
  if (!payload || !excludedSet.size) return payload;
  const rawPrimary = excludeRefusedSlots(payload.primary, excludedSet);
  const rawExpander = excludeRefusedSlots(payload.expander, excludedSet);
  const calendarSlots = excludeRefusedSlots(payload.calendarSlots, excludedSet);
  if (rawPrimary === payload.primary && rawExpander === payload.expander && calendarSlots === payload.calendarSlots) return payload;
  const { primary, expander } = promoteExpanderIfEmptied(rawPrimary, rawExpander);
  const remaining = calendarSlots?.length ? calendarSlots : [...(primary || []), ...(expander || [])];
  return {
    ...payload, primary, expander, calendarSlots,
    ...(payload.summary ? { summary: null } : {}),
    metadata: reconcileFirstDayMetadata(payload.metadata, remaining),
  };
}

function excludeSlotsFromState({ data, searchData, pickedData, excludedSlotKeys, glass }) {
  const set = new Set(excludedSlotKeys || []);
  const isSlotUnavailable = (slot) => (glass && glassSlotIsStale(slot)) || set.has(slotBaseKey(slot));
  return {
    activeData: filterExcludedPayload(data, set),
    activeSearchData: filterExcludedPayload(searchData, set),
    activePickedData: filterExcludedPayload(pickedData, set),
    filterSearchBody: (body) => filterExcludedPayload(body, set),
    isSlotUnavailable,
  };
}

// What a slot read tells the page besides its times.
function reportSlotRead(body, { onMultiHourStatus, onFirstServiceBooked }) {
  onMultiHourStatus?.(body?.multiHourManualScheduling === true ? body : false);
  onFirstServiceBooked?.(body?.metadata?.serviceProfile?.selectedFirstService || null);
}

export default function SlotPicker({
  website = false,
  token,
  preview = false,
  askToken = null,
  selectedSlotId,
  onSelect,
  onSelectMeta = null,
  selectedSlotFallbackMeta = null,
  licenseNumber = null,
  refreshSignal,
  excludedSlotKeys,
  serviceMode = 'recurring',
  selectedFrequency = null,
  // Bundle combo axes ({ mosquito: 'seasonal9' }): the mosquito tier changes
  // the server's seasonal slot filter/horizon while selectedFrequency stays
  // the pest cadence.
  serviceCadences = null,
  firstVisitService,
  // onFirstServiceBooked: which service these times book, also before the customer picks one (null = one visit does everything).
  onFirstVisitServiceChange, onFirstServiceBooked,
  onMultiHourStatus,
  onFirstSlotDate = null,
  cityLabel = null,
  // B18: the server parked this estimate for the office - its slot reads answer an empty review shape
  // (reviewBeforeBooking + reason 'contact_review'). The page owns the transition to its review state.
  onContactReview = null,
  // A 409 the page owns (its refused plan-quote banner): every slot read hands the 409 body up first, and shows
  // nothing more when the page answers true.
  onRefusal = null,
  // A plan offer's quote books no visit before its own first day (YYYY-MM-DD), weeks out by design. The date
  // box starts there, and the "nothing in the next 7 days, call for a sooner visit" line stays off: it would
  // show on every such quote and offer a visit the quote does not sell.
  firstVisitFrom = null,
}) {
  // The page's transition is async: its rejection must never surface as an unhandled one from a slot read.
  const reportContactReview = (body) => {
    try { Promise.resolve(onContactReview?.(body)).catch(() => {}); } catch { /* the page owns the transition */ }
  };
  // Never throws into a slot read.
  const pageTookRefusal = (body) => {
    try { return onRefusal?.(409, body) === true; } catch { return false; }
  };
  const [data, setData] = useState(null);
  // Report the first open slot date up (hero {date} token).
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Which day's times the shared picker shows; null = its first open day.
  // Reset whenever the list on screen changes (fetch, search, picked date).
  const [pickedDay, setPickedDay] = useState(null);
  // Custom date/time finder — Waves AI search + 90-day date picker
  const [searchData, setSearchData] = useState(null);
  const [pickedDate, setPickedDate] = useState(null);
  const [pickedData, setPickedData] = useState(null);
  const [pickedLoading, setPickedLoading] = useState(false);
  const [pickedError, setPickedError] = useState(false);
  const [pickedDateFocused, setPickedDateFocused] = useState(false);
  const [searchResetKey, setSearchResetKey] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const [moreTimesToggled, setMoreTimesToggled] = useState(null);
  const latestPickedRequestRef = useRef(0);
  const timesRef = useRef(null);
  const pickedDateInputId = useId();
  // Glass copy pack (PR B) — availability-first phrasing.
  const glass = !website && glassCopyActive();
  // Slot freshness (glass, PR C): re-evaluate the 2-hour booking lead every
  // minute so a page left open grays out windows the server would now
  // reject — matching reserveSlot's guard instead of surfacing a
  // slot_conflict after the customer taps.
  const [freshnessTick, setFreshnessTick] = useState(0);
  useEffect(() => {
    if (!glass) return undefined;
    const id = setInterval(() => setFreshnessTick((t) => t + 1), 60000);
    return () => clearInterval(id);
  }, [glass]);

  const { activeData, activeSearchData, activePickedData, filterSearchBody, isSlotUnavailable } = excludeSlotsFromState({ data, searchData, pickedData, excludedSlotKeys, glass });

  // Report the first open slot's date up to the page (hero {date} token).
  // A loaded response with NO slots reports null so the page drops a stale
  // date instead of keeping an earlier claim (codex P2, PR #2439); before
  // load it stays silent so the page's neutral copy holds.
  useEffect(() => {
    if (!onFirstSlotDate || !activeData) return;
    // Apply the same staleness filter the pills use — otherwise the hero
    // promises a day whose slots render disabled. freshnessTick keeps the
    // claim honest while the page sits open.
    const slots = [...(activeData?.primary || []), ...(activeData?.expander || [])];
    const firstOpen = glass ? slots.find((s) => !glassSlotIsStale(s)) : slots[0];
    onFirstSlotDate(firstOpen?.date || null);
  }, [activeData, onFirstSlotDate, glass, freshnessTick]);

  // Past-14-days look-ahead: reads the 90-day horizon once when the 14-day list
  // is a bookable answer with no slots (the dead end). See slotLookahead.js.
  const blocked = preview || loading || !!error;
  const view = useSlotLookahead({
    apiBase: API_BASE,
    token,
    serviceMode,
    selectedFrequency,
    serviceCadences,
    firstVisitService,
    refreshSignal,
    blocked,
    data: activeData,
    searchData: activeSearchData,
    pickedData: activePickedData,
    pickedDate,
    isStale: isSlotUnavailable,
    formatTime: (slot) => String(formatSlotDate(slot.date, slot.windowStart).window).split('–')[0],
    // Its reads hit the same slot route, so a 409 the page owns goes up from them too (codex pre-push P1).
    onRefusal: (_status, body) => pageTookRefusal(body),
  });

  const selectSlot = (slot) => {
    onSelect(slot ? slot.slotId : null);
    if (onSelectMeta) onSelectMeta(slot ? glassSlotMeta(slot) : null);
  };

  // Every slot list currently on screen (default + full calendar + search + picked-date).
  const visibleSlots = [
    ...bodySlots(activeData),
    ...calendarBodySlots(activeData),
    ...bodySlots(activeSearchData),
    ...calendarBodySlots(activeSearchData),
    ...bodySlots(activePickedData),
    ...calendarBodySlots(activePickedData),
    ...view.all,
  ];
  const selectedSlot = selectedSlotId
    ? visibleSlots.find((s) => s.slotId === selectedSlotId) || null
    : null;

  // The selection the customer may be retrying after a review cancel: the
  // page threads back the slot's own metadata because the customer's LIVE
  // reservation hold occupies that slot server-side, so a refetch excludes
  // it from the visible lists even though it's theirs to retry.
  const heldSelection = selectedSlotFallbackMeta && selectedSlotFallbackMeta.slotId === selectedSlotId
    ? selectedSlotFallbackMeta
    : null;

  // A selection is only valid while it's outside the booking lead AND
  // either on screen or covered by the customer's own hold — otherwise
  // clear it (and the CTA labels with it).
  useEffect(() => {
    if (!glass || !selectedSlotId) return;
    // While slots are loading (first mount, or a remount after review-cancel
    // that intentionally preserves selectedSlotId), an empty list means
    // "unknown", not "gone" — clearing here would drop a valid selection and
    // hide the payment choices before the fetch repopulates the list.
    // The same holds while the look-ahead reads: the slot may be one of its.
    if (loading || !data || view.loading) return;
    if (selectedSlot) {
      if (glassSlotIsStale(selectedSlot)) selectSlot(null);
      return;
    }
    // Absent from the visible lists: keep it while the customer's own held
    // window is still bookable — reserve/accept revalidate server-side.
    if (!heldSelection || glassSlotIsStale(heldSelection)) selectSlot(null);
    // freshnessTick re-runs the check each minute while the page sits open.
  }, [glass, selectedSlotId, selectedSlot, heldSelection, freshnessTick, loading, data, view.loading]);

  useEffect(() => {
    if (preview) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPickedDay(null);
    setSearchData(null);
    setPickedDate(null);
    setPickedData(null);
    setPickedError(false);
    setPickedLoading(false);
    setMoreTimesToggled(null);
    latestPickedRequestRef.current += 1;
    setSearchResetKey((k) => k + 1);
    const params = new URLSearchParams();
    params.set('serviceMode', serviceMode === 'one_time' ? 'one_time' : 'recurring');
    params.set('windowDays', '14');
    if (serviceMode !== 'one_time' && selectedFrequency) {
      params.set('selectedFrequency', selectedFrequency);
    }
    if (serviceMode !== 'one_time' && serviceCadences) {
      params.set('serviceCadences', JSON.stringify(serviceCadences));
    }
    appendFirstVisitServiceParam(params, serviceMode, firstVisitService);
    const query = params.toString();
    fetch(`${API_BASE}/public/estimates/${token}/available-slots${query ? `?${query}` : ''}`)
      .then(async (r) => {
        if (r.ok) return r.json();
        if (r.status === 409) {
          const body = await readJsonBody(r);
          if (!cancelled && pageTookRefusal(body)) return PAGE_TOOK_REFUSAL;
        }
        throw new Error('slot fetch failed');
      })
      .then((body) => {
        if (cancelled) return;
        if (body === PAGE_TOOK_REFUSAL) { setLoading(false); return; }
        if (isContactReview(body)) { setLoading(false); reportContactReview(body); return; }
        reportSlotRead(body, { onMultiHourStatus, onFirstServiceBooked });
        setData(body);
        setLoading(false);
      })
      .catch((err) => { if (!cancelled) { setError(err.message); setLoading(false); } });
    return () => { cancelled = true; };
  }, [token, preview, refreshSignal, retryCount, serviceMode, selectedFrequency, serviceCadences, firstVisitService]);

  if (preview) return <section style={{ padding: 20 }} aria-label="Scheduling preview">
    <p style={{ margin: 0, fontSize: 16 }}>Customers choose from current appointment times here. Scheduling and date searches are disabled in staff preview.</p>
  </section>;

  // ── custom date/time finder ──
  const pad2 = (n) => String(n).padStart(2, '0');
  const toYmd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const browseToday = toYmd(new Date());
  const browseMin = firstVisitFrom && firstVisitFrom > browseToday ? firstVisitFrom : browseToday;
  const browse = (() => {
    // Mirror of the server's seasonalMaxHorizonDays (codex r19 P2): a
    // seasonal (Feb–Oct) mosquito selection in the Nov–Jan gap may browse
    // through the season opener + the default window — on Nov 1–2 the next
    // Feb 1 sits past the standard 90 days and the picker would otherwise
    // block dates the API and reservation now accept.
    const seasonalSelected = serviceMode !== 'one_time'
      && ([selectedFrequency, serviceCadences?.mosquito]
        .some((v) => ['seasonal9', 'seasonal', 'seasonal_feb_oct']
          .includes(String(v || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_'))));
    let horizonDays = BOOKING_HORIZON_DAYS;
    if (seasonalSelected) {
      // Walk to the date that gives a full 90-day complement of IN-SEASON
      // days (Feb–Oct), crossing the Nov–Jan gap — mirror of the server's
      // seasonalMaxHorizonDays, so the picker bound matches what the API's
      // browse clamp and the reservation gate accept (an Oct 31 customer
      // must reach February; a wide window may extend into spring).
      const inSeasonMonth = (d) => { const m = d.getMonth(); return m >= 1 && m <= 9; };
      const at = new Date(); at.setHours(12, 0, 0, 0);
      let counted = 0;
      let steps = 0;
      while (steps < 320) {
        if (inSeasonMonth(at)) {
          counted += 1;
          if (counted >= 91) break;
        }
        at.setDate(at.getDate() + 1);
        steps += 1;
      }
      horizonDays = Math.max(BOOKING_HORIZON_DAYS, steps);
    }
    const d = new Date();
    d.setDate(d.getDate() + horizonDays);
    return { max: toYmd(d), days: horizonDays };
  })();
  const browseMax = browse.max;

  const formatPickedDate = (ymd) => {
    try {
      const d = new Date(ymd + 'T12:00:00');
      if (Number.isNaN(d.getTime())) return ymd;
      return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    } catch {
      return ymd;
    }
  };

  const freqParams = () => {
    const p = new URLSearchParams();
    p.set('serviceMode', serviceMode === 'one_time' ? 'one_time' : 'recurring');
    if (serviceMode !== 'one_time' && selectedFrequency) p.set('selectedFrequency', selectedFrequency);
    if (serviceMode !== 'one_time' && serviceCadences) p.set('serviceCadences', JSON.stringify(serviceCadences));
    return appendFirstVisitServiceParam(p, serviceMode, firstVisitService);
  };

  const runAiSearch = async (query) => {
    const requestId = latestPickedRequestRef.current + 1;
    latestPickedRequestRef.current = requestId;
    // Taking ownership supersedes any pending ?date= fetch whose finally block
    // will now skip cleanup; clear the superseded picked-date state immediately
    // so a failed search never leaves a stale date or spinner on screen.
    setPickedDate(null);
    setPickedData(null);
    setPickedLoading(false);
    setPickedError(false);
    let res;
    try {
      res = await fetch(`${API_BASE}/public/estimates/${token}/find-slots`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(askToken ? { 'X-Estimate-Ask-Token': askToken } : {}),
        },
        body: findSlotsBody({ query, serviceMode, selectedFrequency, serviceCadences, firstVisitService }),
      });
    } catch (err) {
      if (latestPickedRequestRef.current !== requestId) return { summary: null };
      throw err;
    }
    const body = await res.json().catch(() => ({}));
    if (latestPickedRequestRef.current !== requestId) return { summary: null };
    if (!res.ok) {
      if (res.status === 409 && pageTookRefusal(body)) return { summary: null };
      throw new Error(body.error || 'search failed');
    }
    if (isContactReview(body)) { reportContactReview(body); return { summary: null }; }
    if (glass) body.summary = glassRewriteSlotSummary(body.summary, query);
    setPickedDate(null);
    setPickedData(null);
    setPickedError(false);
    setPickedLoading(false);
    setPickedDay(null);
    selectSlot(null);
    setSearchData(body);
    return { summary: filterSearchBody(body).summary };
  };

  const clearFinder = () => {
    latestPickedRequestRef.current += 1;
    setSearchResetKey((k) => k + 1);
    setSearchData(null);
    setPickedDate(null);
    setPickedData(null);
    setPickedError(false);
    setPickedDay(null);
    setPickedLoading(false);
    setMoreTimesToggled(null);
    selectSlot(null);
  };

  const onPickDate = async (date) => {
    const requestId = latestPickedRequestRef.current + 1;
    latestPickedRequestRef.current = requestId;
    // Always reset the search widget on a date pick so a pending AI search
    // (whose response is now ignored) cannot leave its input/button stuck on
    // "Checking the route map…".
    setSearchResetKey((k) => k + 1);
    setSearchData(null);
    setPickedDate(date);
    setPickedData(null);
    setPickedError(false);
    setPickedDay(null);
    selectSlot(null);
    if (!date) {
      setPickedLoading(false);
      return;
    }
    // A typed date before a plan offer's first visit day never reaches the slots API (it has no time to offer).
    if (firstVisitFrom && date < browseMin) {
      setPickedLoading(false);
      setPickedError({ firstDate: browseMin });
      return;
    }
    // A typed date past the box's max never reaches the slots API (it answers 400).
    if (date > browseMax) {
      setPickedLoading(false);
      setPickedError({ lastDate: browseMax, days: browse.days });
      return;
    }
    setPickedLoading(true);
    try {
      const p = freqParams();
      p.set('date', date);
      const res = await fetch(`${API_BASE}/public/estimates/${token}/available-slots?${p.toString()}`);
      if (latestPickedRequestRef.current !== requestId) return;
      if (!res.ok) {
        if (res.status === 409) {
          const refusalBody = await readJsonBody(res);
          if (latestPickedRequestRef.current !== requestId) return;
          if (pageTookRefusal(refusalBody)) return;
        }
        // bookingLimitFrom reads only a 400's body.
        throw Object.assign(new Error('slot fetch failed'), { limit: await bookingLimitFrom(res) });
      }
      const body = await res.json();
      if (latestPickedRequestRef.current !== requestId) return;
      if (isContactReview(body)) { reportContactReview(body); return; }
      setPickedData(body);
    } catch (err) {
      if (latestPickedRequestRef.current !== requestId) return;
      setPickedError(err?.limit || true);
    } finally {
      if (latestPickedRequestRef.current === requestId) {
        setPickedLoading(false);
      }
    }
  };

  // The list on screen: a search or picked-date result replaces the default
  // window (same rule as before — the finder results owned the list).
  const activePayload = activeSearchData || activePickedData || null;
  const listSlots = (payload) => (payload ? [...(payload.primary || []), ...(payload.expander || [])] : []);
  const shownSlots = (view.slots || bodySlots(activePayload || activeData)).filter((slot) => !isSlotUnavailable(slot));
  // Full open pool feeds the calendar grid so every open day and time stays
  // selectable; `shownSlots` stays curated for the top-3 best-times strip.
  const gridSlots = (view.slots ? view.all : calendarBodySlots(activePayload || activeData)).filter((slot) => !isSlotUnavailable(slot));
  const rangeBounds = resolveGridRangeBounds({ searchData: activeSearchData, pickedDate, view, data: activeData });
  const availability = toAvailability(gridSlots, rangeBounds);
  // The API lists are engine-ordered (soonest / route-optimal first) — the
  // top three feed the picker's "Our best times" strip.
  // display_tier: the server's rain tier for a slot
  // it moved behind drier ones; the strip sorts by it first, so its
  // nearby-first re-sort cannot lift a wet slot back up.
  // Look-ahead slots keep date order: the tier (the strip's first sort key) is their position.
  const rankedSlots = activePayload ? null : shownSlots.slice(0, 3).map((slot, i) => ({
    slotId: slot.slotId, date: slot.date, start_time: slot.windowStart, display_tier: view.ordered ? i : slot.display_tier,
  }));
  const pickerSelected = selectedSlot ? { ...selectedSlot, start_time: selectedSlot.windowStart } : null;

  const callUs = (
    <a href="tel:+19412975749" style={{ color: W.blueDeeper }}>Call (941) 297-5749</a>
  );

  const emptyText = activePayload
    ? <>No open times then. {callUs} and we&apos;ll fit you in.</>
    : <>No open slots in the next 14 days — try searching a specific date below, or {callUs} and we&apos;ll fit you in.</>;

  const websiteTopPicks = website && rankedSlots
    ? rankBestTimes(rankedSlots, availability.days).slice(0, 3)
    : [];
  const collapseWebsitePicker = website && websiteTopPicks.length > 0 && !activePayload && !pickedDate && !pickedLoading && !pickedError;
  const selectedOutsideTopPicks = Boolean(
    collapseWebsitePicker && selectedSlotId && !websiteTopPicks.some(({ s }) => s.slotId === selectedSlotId),
  );
  const showMoreTimes = collapseWebsitePicker ? (moreTimesToggled ?? selectedOutsideTopPicks) : true;

  const picker = (
    <>
      {!collapseWebsitePicker && view.notice ? <div style={{ fontSize: 14, color: W.textBody, marginBottom: 12 }}>{view.notice}</div> : null}
      {!collapseWebsitePicker ? <NoTimeSoonNote blocked={blocked || !!firstVisitFrom} searching={!!activePayload} answer={activeData} slots={shownSlots} /> : null}
      <SchedulePicker
        frame="inner"
        availability={availability}
        rankedSlots={collapseWebsitePicker ? null : rankedSlots}
        selectedDate={pickedDay}
        onSelectDay={(date) => { setPickedDay(date); selectSlot(null); }}
        selectedSlot={pickerSelected}
        onSelectSlot={(slot) => selectSlot(slot)}
        {...view.stripProps}
        slotDetail={(slot) => `Arrival window: ${formatSlotDate(slot.date, slot.windowStart).window}`}
        empty={(
          <div style={{ fontSize: 14, color: W.textBody, marginBottom: 12 }}>
            {view.loading ? 'Looking further ahead…' : emptyText}
          </div>
        )}
      />
    </>
  );

  const websiteTopPicker = collapseWebsitePicker ? (
    <>
      <SchedulePickerStyles />
      {view.notice ? <div style={{ fontSize: 14, color: W.textBody, marginBottom: 12 }}>{view.notice}</div> : null}
      <NoTimeSoonNote blocked={blocked || !!firstVisitFrom} searching={false} answer={activeData} slots={shownSlots} />
      <PickerBestTimes
        frame="inner"
        slots={rankedSlots}
        days={availability.days}
        selectedSlot={pickerSelected}
        formatWhen={(slot, day) => `${day.fullDate}, ${formatSlotDate(slot.date, slot.windowStart).window}`}
        onPick={(slot, day) => {
          setPickedDay(day.date);
          selectSlot({ ...slot, date: day.date, fullDate: day.fullDate });
        }}
        // Look-ahead picks are the soonest openings, not route fits: no heading.
        title={view.stripProps.bestTitle}
      />
      <button
        type="button"
        className="website-more-times"
        aria-expanded={showMoreTimes}
        onClick={() => setMoreTimesToggled(!showMoreTimes)}
      >
        {showMoreTimes ? 'Hide extra days & times' : 'See more days & times'}
      </button>
    </>
  ) : null;

  // The search sits under the open times; the 90-day date input below it
  // reaches past the two-week window (same order as /book).
  const search = (
    <div className={website ? undefined : 'gc-slot-search'} style={{ marginBottom: 16 }}>
      <WavesAIScheduleSearch
        key={searchResetKey}
        theme={website ? { text: '#1b2c5b', muted: '#475569', border: '#cbd5e1', surface: '#ffffff', inputBg: '#ffffff' } : { text: W.blueDeeper, muted: W.textCaption, border: W.borderCool, surface: W.white, inputBg: W.offWhite }}
        onSearch={runAiSearch}
        resultsRef={timesRef}
      />
    </div>
  );

  const clearSearch = searchData || pickedDate ? (
    <button
      type="button"
      onClick={clearFinder}
      style={{
        justifySelf: 'start', background: 'transparent', border: 'none',
        color: W.blueDeeper, fontSize: 14, fontWeight: 700, cursor: 'pointer',
        textDecoration: 'underline', textUnderlineOffset: 3,
        padding: '12px 8px', minHeight: 44, // touch audit 2026-07-06
      }}
    >
      Show all open times
    </button>
  ) : null;

  const dateFinder = (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ border: `1px solid ${W.borderCool}`, borderRadius: 10, padding: 16, background: W.white, boxShadow: ESTIMATE_INNER_SHADOW }}>
        <label htmlFor={pickedDateInputId} style={{ display: 'block', fontSize: 14, fontWeight: 700, color: W.blueDeeper, marginBottom: 8 }}>
          Can't find a date? Pick one that works for you.
        </label>
        {/* iOS Safari renders an empty <input type="date"> as a blank box
            (no placeholder, unpredictable height), so the visible layer is
            our own text and the native input sits invisibly on top to keep
            the tap-to-open picker, label wiring, and keyboard access. */}
        <div style={{
          position: 'relative', display: 'flex', alignItems: 'center', gap: 12,
          minHeight: 48, boxSizing: 'border-box', padding: '12px 16px',
          border: `1px solid ${pickedDateFocused ? W.blueDeeper : W.borderCool}`,
          borderRadius: 10, background: W.white,
        }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={W.blueDeeper} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
            <rect x="3" y="4" width="18" height="18" rx="2" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
          <span style={{
            fontSize: 15,
            fontWeight: pickedDate ? 600 : 400,
            color: pickedDate ? W.navy : W.textCaption,
            lineHeight: 1.35,
          }}>
            {pickedDate ? formatPickedDate(pickedDate) : 'Select a date (mm/dd/yyyy)'}
          </span>
          <input
            id={pickedDateInputId}
            type="date"
            min={browseMin}
            max={browseMax}
            value={pickedDate || ''}
            onChange={(e) => onPickDate(e.target.value)}
            onFocus={() => setPickedDateFocused(true)}
            onBlur={() => setPickedDateFocused(false)}
            style={{
              position: 'absolute', inset: 0, width: '100%', height: '100%',
              boxSizing: 'border-box', opacity: 0, border: 'none', margin: 0, padding: 0,
              cursor: 'pointer', WebkitAppearance: 'none', appearance: 'none',
            }}
          />
        </div>
        <div style={{ fontSize: 14, color: W.textCaption, marginTop: 8 }}>
          We'll check open windows up to {BOOKING_HORIZON_DAYS} days out.
        </div>
      </div>
    </div>
  );

  const stateCard = renderSlotPickerStateCard({
    loading,
    error,
    onRetry: () => setRetryCount((c) => c + 1),
    data,
    serviceMode,
    firstVisitService,
    onFirstVisitServiceChange,
    website,
  });
  if (stateCard !== undefined) return stateCard;

  // The API lists are engine-ordered; the glass heading claims a soonest
  // opening only from the REAL first slot (owner 2026-07-06: name the actual
  // date + city). Stale slots are skipped or the heading promises a day the
  // customer can't tap.
  const allSlots = listSlots(activeData);
  const firstYmd = (glass ? allSlots.find((s) => !glassSlotIsStale(s)) : allSlots[0])?.date || null;
  const firstDateLabel = firstYmd
    ? new Date(`${firstYmd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
    : null;
  const glassHeading = glass
    ? (firstDateLabel
      ? `Lock in your spot — openings as soon as ${firstDateLabel}${cityLabel ? ` in ${cityLabel}` : ''}`
      : glassSchedTitle(glassSchedQualifier(firstYmd)))
    : null;
  const heading = (
    <>
      <div style={{
        fontSize: 14, fontWeight: 600, color: W.textCaption,
        textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8,
      }}>
        Schedule your visit
      </div>
      {/* Real h2 (semantics audit 2026-07-06) — was a styled div. */}
      <h2 style={{
        fontSize: 24,
        fontWeight: 500,
        color: W.blueDeeper,
        letterSpacing: 0,
        lineHeight: 1.2,
        margin: '0 0 8px',
      }}>
        {glassHeading || 'Search by date or time \u2014 no calling, no hold music, no back-and-forth'}
      </h2>
      <div className="gc-lead" style={{ fontSize: 14, color: W.textCaption, lineHeight: 1.5, marginBottom: 16 }}>
        {glass
          ? GLASS_COPY.schedExcerpt
          : 'These are the soonest open service windows we can offer. Nearby route days are marked when a tech is already close by.'}
      </div>
    </>
  );

  return (
    <div data-website-card="" className={website ? undefined : 'gc-sched'} style={estimateCard()}>
      {website ? null : heading}
      <FirstVisitServiceChooser
        serviceMode={serviceMode}
        data={data}
        firstVisitService={firstVisitService}
        onChange={onFirstVisitServiceChange}
      />
      {glass && selectedSlot && !glassSlotIsStale(selectedSlot) ? (
        <GlassTechChip slotMeta={glassSlotMeta(selectedSlot)} licenseNumber={licenseNumber} />
      ) : glass && heldSelection && !glassSlotIsStale(heldSelection) ? (
        <GlassTechChip slotMeta={heldSelection} licenseNumber={licenseNumber} />
      ) : null}
      {websiteTopPicker}
      {showMoreTimes ? (
        <>
          <div ref={timesRef} />
          {clearSearch}
          {glass && !activePayload && !pickedDate && !pickedLoading ? (
            <GlassScarcityBadge info={glassScarcityInfo(allSlots, activeData?.metadata?.firstDayAvailability)} />
          ) : null}
          {pickedLoading ? <div style={{ fontSize: 14, color: W.textCaption, marginBottom: 12 }}>Loading times…</div> : pickedError ? (
            <PickedDateError error={pickedError} onRetry={() => onPickDate(pickedDate)} />
          ) : picker}
          {search}
          {dateFinder}
        </>
      ) : null}
    </div>
  );
}
