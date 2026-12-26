// admin-ui-standard: v1
import { BookingError, useBookingDialogs, useDiscountEntry } from './AppointmentDialogs';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
// client/src/components/schedule/CreateAppointmentModal.jsx
//
// Modal opened from the SchedulePage / DispatchPageV2 "+ New" CTA.
// Walks the operator through customer lookup, service selection,
// date/time slot, optional recurring cadence, and tech assignment.
// Submits to POST /admin/services to create a scheduled_service row.
//
// Endpoints:
//   GET  /admin/customers?search=         (autocomplete existing customer)
//   GET  /admin/services                  (service-library lookup)
//   GET  /admin/techs/availability        (slot availability for a date)
//   POST /admin/services                  (create the appointment)
//   POST /admin/customers/quick-add       (when creating a new customer
//                                          inline before booking)
//
// Audit focus:
// - Existing-customer-vs-new branching: confirm the new-customer
//   inline-create path doesn't double-submit when the operator picks
//   a search result mid-typing.
// - Address autocomplete (Google Places) — verify graceful degradation
//   when the script fails to load.
// - Recurring-appointment generation: when a cadence (quarterly /
//   bimonthly / monthly) is set, the server fans out future stops.
//   Worth checking that the modal's UI promise (preview of N visits)
//   matches what the server actually creates, especially around DST
//   boundaries and timezone (use etDateString — never new Date(string)).
// - Tech assignment dropdown: confirm "any available tech" vs an
//   explicit assignment doesn't get silently swapped if the
//   availability API responds slowly.
import { Fragment, useCallback, useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import AddressAutocomplete from '../AddressAutocomplete';
import EstimateProvenanceCard from './EstimateProvenanceCard';
import DidYouMean, { isApproximateRow } from '../admin/DidYouMean';
import { TierMark } from '../admin/TierShield';
import OnSiteContactFields, { onSiteContactPayload, optionalOnSiteField, savedServiceContactsOf } from './OnSiteContactFields';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { useIsTechnicianLogin } from '../../hooks/useStaffCallAccess';
import SlotConflictNotice from './SlotConflictNotice';
import CallBookingConflictNotice from './CallBookingConflictNotice';
import CancelCallNotice from './CancelCallNotice';
import { useSlotConflicts } from './useSlotConflicts';
import NearbyPropertyVisitsNotice from './NearbyPropertyVisitsNotice';
import AvailabilityStrip, { stripCoversRouteWarning } from './AvailabilityStrip';
import BigJobDurationWarning from './BigJobDurationWarning';
import { useBestTimes } from './useBestTimes';
import {
  stackVisitDiscounts, stackablePresets, stackGroupConflict, isCustomAmountPreset, isCustomPercentagePreset,
  percentageDiscountDollars,
} from '../../lib/discountStack';
import { useDiscountStackingState, ensureStackingFresh } from '../../hooks/useDiscountStacking';
import { labelNamesRetiredSale, retiredSaleServiceKeys, setLawnStandardRetired } from '../../constants/retiredSaleLabels';
import { propertyRelationshipChip } from '../../lib/contact-roles';
import { addressAskQuery, formatPickedAddress } from '../../lib/addressAsks';
import AddressAskBox from './AddressAskBox';
import { NOTICED_AMOUNT_DECLINED, sendWithNoticedAmountConfirm } from '../../lib/noticedRenewalAmount';
import { cleanSearchInput } from '@search-query';
import { rankDiscounts } from '../../lib/catalog-search';
import ServiceSearchResults from './ServiceSearchResults';
import { AppointmentSearchInput } from './AppointmentSearchInput';
import { InlineSearchInput } from '../InlineSearchInput';
import { formatETDate, formatETTime } from '../../lib/timezone';
import InPersonCardSheet from './InPersonCardSheet';
import AutoDispatchLockSwitch from './AutoDispatchLockSwitch';
import { askedTimeCreateFields } from './dayOnlyPromise';
import { openEstimateLinkNotice } from './openEstimateLink';
import { useLinkedEstimate } from './useLinkedEstimate';
import { ReminderModalPanel } from './CalendarRemindersStrip';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
// The booking form is portaled outside the admin shell. Use the dialog theme.
const D = {
  bg: 'var(--surface-page)', card: 'var(--surface-primary)', border: 'var(--border-default)', input: 'var(--surface-primary)',
  teal: 'var(--waves-ocean)', red: 'var(--booking-error, #b42318)',
  text: 'var(--text-primary)', muted: 'var(--text-secondary)',
  action: 'var(--waves-gold)', actionInk: 'var(--waves-gold-ink)',
};

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  }).then(async r => {
    if (!r.ok) {
      let message = `HTTP ${r.status}`;
      let parsedBody = null;
      try {
        parsedBody = await r.json();
        if (parsedBody?.error) message = parsedBody.error;
      } catch { /* keep status fallback */ }
      const err = new Error(message);
      // Structured payload for callers that adjudicate specific rejections
      // (e.g. the split-save duplicate-series recovery below).
      err.body = parsedBody;
      // Codex P2 (round 5, PR #4656): the debounced /admin/schedule/preview
      // fetch (below) needs to tell a PERMANENT client error (400 — e.g.
      // more submit groups than the server's batch cap) from a transient
      // one (network failure, 5xx) to stop retrying the former forever.
      err.status = r.status;
      throw err;
    }
    return r.json();
  });
}

// Async results are keyed to the selected customer. Failed reads settle
// fail-open because this warning is advisory.
export const ADDRESS_ASK_LOOKUP_TIMEOUT_MS = 10_000;

export function addressAskNoticesMatch(left, right) {
  const evidence = (notice) => notice ? [
    notice.cardId ?? null, notice.callId ?? null, notice.kind, notice.heading, notice.message,
  ] : null;
  return JSON.stringify(evidence(left)) === JSON.stringify(evidence(right));
}

export function requestAddressAskNotice({
  customerId,
  propertyId = '',
  fetcher = adminFetch,
  timeoutMs = ADDRESS_ASK_LOOKUP_TIMEOUT_MS,
  signal,
}) {
  const customerKey = customerId == null ? '' : String(customerId);
  if (!customerKey || signal?.aborted) {
    return Promise.resolve({ status: 'cancelled', notice: null });
  }

  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;
    let timeout;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => {
      controller.abort();
      finish({ status: 'cancelled', notice: null });
    };
    signal?.addEventListener('abort', cancel, { once: true });
    timeout = setTimeout(() => {
      controller.abort();
      finish({ status: 'error', notice: null });
    }, timeoutMs);

    let request;
    try {
      request = fetcher(
        `/admin/triage?${addressAskQuery({ customerId: customerKey, propertyId })}`,
        { signal: controller.signal },
      );
    } catch {
      finish({ status: 'error', notice: null });
    }
    Promise.resolve(request)
      .then((data) => finish({ status: 'ready', notice: data?.address_notice || null }))
      .catch(() => finish(signal?.aborted
        ? { status: 'cancelled', notice: null }
        : { status: 'error', notice: null }));
  });
}

export async function recheckAddressAskAtSubmit(options) {
  const result = await requestAddressAskNotice(options);
  return {
    ...result,
    changed: result.status === 'ready'
      && !addressAskNoticesMatch(options.seenNotice, result.notice),
  };
}

// The answer belongs to one customer AT one address: picking another saved home
// asks again.
export function useAddressAskLookup(
  { customerId, propertyId = '' },
  fetcher = adminFetch,
  timeoutMs = ADDRESS_ASK_LOOKUP_TIMEOUT_MS,
) {
  const customerKey = customerId == null ? '' : String(customerId);
  const lookupKey = customerKey && `${customerKey}|${propertyId || ''}`;
  const [lookup, setLookup] = useState({ lookupKey: '', status: 'idle', notice: null });

  useEffect(() => {
    if (!customerKey) {
      setLookup({ lookupKey: '', status: 'idle', notice: null });
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    setLookup({ lookupKey, status: 'loading', notice: null });
    requestAddressAskNotice({ customerId: customerKey, propertyId, fetcher, timeoutMs, signal: controller.signal })
      .then((result) => {
        if (!cancelled && result.status !== 'cancelled') {
          setLookup({ lookupKey, status: result.status, notice: result.notice });
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [customerKey, propertyId, lookupKey, fetcher, timeoutMs]);

  const resultIsCurrent = lookup.lookupKey === lookupKey;
  return {
    addressAsk: resultIsCurrent ? lookup.notice : null,
    addressAskPending: !!customerKey && (!resultIsCurrent || lookup.status === 'loading'),
    addressAskStatus: resultIsCurrent ? lookup.status : (customerKey ? 'loading' : 'idle'),
    setAddressAsk: (notice) => {
      // A late answer never replaces the one for the home now selected.
      setLookup((now) => (customerKey && now.lookupKey === lookupKey ? { lookupKey, status: 'ready', notice } : now));
    },
  };
}

// 14-day same-property nearby-visit heads-up (owner ruling 2026-12-01):
// advisory-only, fails quiet on fetch errors (including strict-fetch modal tests).
function useNearbyPropertyVisits({
  selectedCustomer, propertyId, date, techMode, techId, newCallerBookMode, bookingPropertyState,
}) {
  const customerId = selectedCustomer?.id || '';
  const technicianId = techMode === 'choose' && techId ? String(techId) : '';
  const enabled = !newCallerBookMode && ['ready', 'hidden', 'error'].includes(bookingPropertyState);
  const key = customerId && enabled && date
    ? `${customerId}|${propertyId || ''}|${date}|${technicianId}`
    : null;
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    const [cid, pid, d, tid] = key.split('|');
    const qs = new URLSearchParams({ customerId: cid, date: d });
    if (pid) qs.set('propertyId', pid);
    if (tid) qs.set('technicianId', tid);
    Promise.resolve()
      .then(() => adminFetch(`/admin/schedule/nearby-property-visits?${qs.toString()}`))
      .then((result) => {
        if (!cancelled) setState({ key, visits: Array.isArray(result?.visits) ? result.visits : [] });
      })
      .catch(() => {
        if (!cancelled) setState({ key, visits: [] });
      });
    return () => { cancelled = true; };
  }, [key]);
  return key && state?.key === key ? state.visits : [];
}

// Search length for the time box while no service line is on the form yet.
export const PRE_SERVICE_SEARCH_MINUTES = 30;
const CATEGORY_LABELS = { recurring: 'Recurring Services', one_time: 'One-Time Treatments', assessment: 'Assessments', pest_control: 'Pest Control', lawn_care: 'Lawn Care', mosquito: 'Mosquito', termite: 'Termite', rodent: 'Rodent', tree_shrub: 'Tree & Shrub', inspection: 'Inspections', specialty: 'Specialty', other: 'Other' };


// Per-line cadence options. Each service line picks its own cadence so a
// customer can get e.g. bimonthly pest + monthly lawn from a single new-
// appointment form. The initial save is one appointment; future generated
// visits include whichever add-on service lines are due on that date.
const CADENCE_OPTIONS = [
  { value: 'one_time', label: 'One-time' },
  // Sub-monthly cadences: the server has always understood these (and the
  // Edit appointment panel has always offered them) — booking an every-2-weeks
  // program here used to mean reaching for Custom/14, which stores a different
  // pattern for the same real schedule. None of the three maps to an
  // annual-prepay coverage cadence, so prepay-on-book downgrades to a standard
  // accept for them, exactly as it already does for monthly_nth_weekday.
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'biweekly', label: 'Every 2 weeks' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'bimonthly', label: 'Every 2 months' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'triannual', label: 'Every 4 months' },
  { value: 'semiannual', label: 'Semiannual' },
  { value: 'annual', label: 'Annual' },
  { value: 'monthly_nth_weekday', label: 'Monthly (Nth weekday)' },
  { value: 'seasonal_feb_oct', label: 'Seasonal (Feb–Oct, monthly)' },
  { value: 'custom', label: 'Custom (every N days)' },
];

// Lawn 9x rounds (lawn_rounds_9) is never a choice in the cadence select; a line
// can still carry it (an existing 9x lawn plan), so it needs a staff label here.
const LAWN_ROUNDS_LABEL = 'Lawn rounds (9 a year)';

const NTH_OPTIONS = [
  { value: 1, label: '1st' }, { value: 2, label: '2nd' },
  { value: 3, label: '3rd' }, { value: 4, label: '4th' },
  { value: 5, label: '5th / last' },
];
const WEEKDAY_OPTIONS = [
  { value: 0, label: 'Sunday' }, { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' }, { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' }, { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
];
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HOURLY_TIME_OPTIONS = Array.from({ length: 24 }, (_, h) => {
  const value = `${String(h).padStart(2, '0')}:00`;
  const hour12 = h % 12 || 12;
  return { value, label: `${hour12}:00 ${h >= 12 ? 'PM' : 'AM'}` };
});

// Booster months — extra visits on top of a recurring base. Common pattern:
// quarterly pest + boosters in Jun/Aug. Months are 1-indexed.
const MONTH_CHIPS = [
  { value: 1, label: 'Jan' }, { value: 2, label: 'Feb' }, { value: 3, label: 'Mar' },
  { value: 4, label: 'Apr' }, { value: 5, label: 'May' }, { value: 6, label: 'Jun' },
  { value: 7, label: 'Jul' }, { value: 8, label: 'Aug' }, { value: 9, label: 'Sep' },
  { value: 10, label: 'Oct' }, { value: 11, label: 'Nov' }, { value: 12, label: 'Dec' },
];

const inputStyle = { width: '100%', padding: '10px 12px', background: D.input, border: `1px solid ${D.border}`, borderRadius: 10, color: D.text, fontSize: 16, fontFamily: 'inherit', fontWeight: 400, outline: 'none', boxSizing: 'border-box', minHeight: 44, colorScheme: 'inherit' };
const labelStyle = { fontSize: 14, color: D.muted, fontWeight: 500, display: 'block', marginBottom: 4 };
const sectionStyle = { background: D.card, borderRadius: 14, boxShadow: 'var(--waves-shadow-panel)', padding: 16, border: `1px solid ${D.border}`, marginBottom: 12 };
const ROBOTO_STACK = "'Roboto', Arial, sans-serif";

function normalizeHourTime(value, fallback = '09:00') {
  const match = String(value || '').trim().match(/^(\d{1,2})(?::(\d{2}))?/);
  if (!match) return fallback;
  const hour = Number.parseInt(match[1], 10);
  if (!Number.isFinite(hour)) return fallback;
  return `${String(Math.min(23, Math.max(0, hour))).padStart(2, '0')}:00`;
}

function inferServiceCadence(service) {
  const name = String(typeof service === 'string' ? service : service?.name || '').toLowerCase();
  const frequency = String(typeof service === 'object' ? service?.frequency || '' : '').toLowerCase();
  const billingType = String(typeof service === 'object' ? service?.billing_type || '' : '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const visitsPerYear = Number(typeof service === 'object' ? service?.visits_per_year : null);
  if (billingType && billingType !== 'recurring') return { cadence: 'one_time', intervalDays: 30 };
  // Seasonal mosquito (9 visits) before the every-6-weeks checks: its rows
  // carry frequency 'every_6_weeks', but nine mosquito visits have exactly one
  // valid cadence — the Feb–Oct walk. Mirrors the server's forced rule
  // (cadenceFromEstimateLine / converterFollowUpSeedingPattern).
  if (/mosquito/.test(name) && (visitsPerYear === 9 || /\bseasonal\b/.test(name))) {
    return { cadence: 'seasonal_feb_oct', intervalDays: 30 };
  }
  if (frequency === 'seasonal_feb_oct') return { cadence: 'seasonal_feb_oct', intervalDays: 30 };
  if (/\bevery[_\s-]*6[_\s-]*weeks?\b/.test(frequency)) return { cadence: 'custom', intervalDays: 42 };
  if (['bimonthly', 'bi_monthly', 'every_2_months'].includes(frequency)) return { cadence: 'bimonthly', intervalDays: 30 };
  if (['quarterly', 'every_3_months'].includes(frequency)) return { cadence: 'quarterly', intervalDays: 30 };
  if (['triannual', 'every_4_months'].includes(frequency)) return { cadence: 'triannual', intervalDays: 30 };
  if (['semiannual', 'semi_annual', 'biannual', 'every_6_months'].includes(frequency)) return { cadence: 'semiannual', intervalDays: 30 };
  if (['annual', 'yearly', 'every_12_months'].includes(frequency)) return { cadence: 'annual', intervalDays: 30 };
  if (frequency === 'monthly') return { cadence: 'monthly', intervalDays: 30 };
  if (billingType === 'recurring') {
    if (visitsPerYear === 12) return { cadence: 'monthly', intervalDays: 30 };
    if (visitsPerYear === 6) return { cadence: 'bimonthly', intervalDays: 30 };
    if (visitsPerYear === 4) return { cadence: 'quarterly', intervalDays: 30 };
    if (visitsPerYear === 3) return { cadence: 'triannual', intervalDays: 30 };
    if (visitsPerYear === 2) return { cadence: 'semiannual', intervalDays: 30 };
    if (visitsPerYear === 1) return { cadence: 'annual', intervalDays: 30 };
  }
  if (/\bevery\s*6\s*weeks?\b/.test(name)) return { cadence: 'custom', intervalDays: 42 };
  if (/\bbi[-\s]?monthly\b|\bevery\s*2\s*months?\b/.test(name)) return { cadence: 'bimonthly', intervalDays: 30 };
  if (/\bquarterly\b|\bevery\s*3\s*months?\b/.test(name)) return { cadence: 'quarterly', intervalDays: 30 };
  if (/\btri[-\s]?annual\b|\bevery\s*4\s*months?\b/.test(name)) return { cadence: 'triannual', intervalDays: 30 };
  if (/\bsemi[-\s]?annual\b|\bevery\s*6\s*months?\b/.test(name)) return { cadence: 'semiannual', intervalDays: 30 };
  if (/\bannual\b|\byearly\b|\bevery\s*12\s*months?\b/.test(name)) return { cadence: 'annual', intervalDays: 30 };
  if (/\bmonthly\b/.test(name)) return { cadence: 'monthly', intervalDays: 30 };
  return { cadence: 'one_time', intervalDays: 30 };
}

function nthWeekdayOfMonth(year, month, nth, weekday) {
  const first = new Date(year, month, 1, 12, 0, 0);
  const firstW = first.getDay();
  const offset = (weekday - firstW + 7) % 7;
  const lastDay = new Date(year, month + 1, 0).getDate();
  let day = 1 + offset + (Math.max(1, nth) - 1) * 7;
  if (day > lastDay) day -= 7;
  return new Date(year, month, day, 12, 0, 0);
}

function addCalendarMonthsByWeekday(base, months) {
  const d = new Date(base);
  const nth = Math.ceil(d.getDate() / 7);
  return nthWeekdayOfMonth(d.getFullYear(), d.getMonth() + months, nth, d.getDay());
}

// Client mirror of the server's recurring-date math. Returns a Date.
function nextRecurringDate(baseDateStr, pattern, i, opts = {}) {
  const { intervalDays, nth, weekday } = opts;
  const safe = baseDateStr ? String(baseDateStr).split('T')[0] : '';
  const base = new Date(safe + 'T12:00:00');
  if (isNaN(base.getTime())) return new Date();
  const nthNum = (nth != null && nth !== '' && !isNaN(parseInt(nth))) ? parseInt(nth) : null;
  const wdayNum = (weekday != null && weekday !== '' && !isNaN(parseInt(weekday))) ? parseInt(weekday) : null;
  if (pattern === 'monthly_nth_weekday' && nthNum != null && wdayNum != null) {
    const d = nthWeekdayOfMonth(base.getFullYear(), base.getMonth() + i, nthNum, wdayNum);
    return isNaN(d.getTime()) ? base : d;
  }
  // Seasonal (Feb–Oct): walk the 9-month season ordinally, then convert back
  // to a plain month delta so day semantics match the other month cadences.
  // Mirrors the server's seasonalFebOctDate INCLUDING seasonOrdinalForBase's
  // off-season normalization — Nov/Dec/Jan anchors all sit one slot before
  // the coming February, so occurrence 1 lands on that February (a raw month
  // offset made a December anchor preview March while the server saved Feb).
  if (pattern === 'seasonal_feb_oct') {
    if (i === 0) return base; // the anchor itself is never renormalized for display
    const SEASON_MONTHS = 9; // Feb..Oct
    const m1 = base.getMonth() + 1;
    const y = base.getFullYear();
    const baseOrdinal = m1 < 2 ? y * SEASON_MONTHS - 1
      : m1 > 10 ? (y + 1) * SEASON_MONTHS - 1
        : y * SEASON_MONTHS + (m1 - 2);
    const ordinal = baseOrdinal + i;
    const targetYear = Math.floor(ordinal / SEASON_MONTHS);
    const targetMonth1 = ((ordinal % SEASON_MONTHS) + SEASON_MONTHS) % SEASON_MONTHS + 2;
    return addCalendarMonthsByWeekday(base, (targetYear - y) * 12 + (targetMonth1 - m1));
  }
  const monthIntervals = { monthly: 1, bimonthly: 2, quarterly: 3, triannual: 4, semiannual: 6, biannual: 6, annual: 12, yearly: 12 };
  if (monthIntervals[pattern]) {
    return addCalendarMonthsByWeekday(base, monthIntervals[pattern] * i);
  }
  const intervals = { daily: 1, weekly: 7, biweekly: 14 };
  let gap;
  if (pattern === 'custom' && intervalDays) gap = Math.max(1, parseInt(intervalDays) || 30);
  else gap = intervals[pattern] || 91;
  const d = new Date(base);
  d.setDate(d.getDate() + gap * i);
  return isNaN(d.getTime()) ? base : d;
}

// Client mirror of server-side shiftPastWeekend so the preview reflects
// actual saved dates when skip-weekends is on.
function shiftPastWeekendClient(d, skip, direction) {
  if (!skip || !d || isNaN(d.getTime())) return d;
  const day = d.getDay();
  if (day !== 0 && day !== 6) return d;
  const out = new Date(d);
  if (direction === 'back') out.setDate(out.getDate() - (day === 6 ? 1 : 2));
  else out.setDate(out.getDate() + (day === 6 ? 2 : 1));
  return out;
}

// Client mirror of the server's clampDateToSeason: a weekend-shifted seasonal
// date that crossed the season edge (Oct 31 Sat → Nov 2) walks back into
// Feb–Oct so the preview chips match the saved dates.
function clampSeasonClient(d, pattern, skip) {
  if (pattern !== 'seasonal_feb_oct' || !d || isNaN(d.getTime())) return d;
  const m = d.getMonth(); // 0-indexed: Feb=1 … Oct=9
  if (m >= 1 && m <= 9) return d;
  const step = m === 0 ? 1 : -1; // Jan undershoot → forward; Nov/Dec → back
  const out = new Date(d);
  for (let n = 0; n < 75; n++) {
    out.setDate(out.getDate() + step);
    const mm = out.getMonth();
    if (mm < 1 || mm > 9) continue;
    const day = out.getDay();
    if (skip && (day === 0 || day === 6)) continue;
    return out;
  }
  return d;
}

export function findScheduleEstimateById(estimates = [], estimateId) {
  return estimates.find((estimate) => String(estimate?.id) === String(estimateId)) || null;
}

function formatMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : '';
}

// Default covered visits/year from a cadence (mirrors the server's
// visitsPerYearForCadence). Used only to show the operator the default they
// can override; the server re-derives it authoritatively from the booked
// cadence when no override is sent.
function visitsPerYearForCadence(cadence) {
  switch (String(cadence || '').trim().toLowerCase()) {
    // NO monthly_nth_weekday case: one-step prepay doesn't support it (the
    // server's coverage seeder can't reproduce an nth-weekday schedule), and
    // a null here is what disables the prepay choice for that cadence.
    // NO seasonal_feb_oct case either: prepay coverage can't represent the
    // Feb–Oct walk (the server rejects it the same way), so seasonal series
    // fall to the null default and the prepay choice stays disabled.
    case 'monthly': return 12;
    case 'every_6_weeks': return 9;
    // Lawn 9x rounds: prepay coverage follows the round calendar server-side.
    case 'lawn_rounds_9': return 9;
    case 'bimonthly': case 'bi_monthly': return 6;
    case 'quarterly': return 4;
    case 'triannual': case 'every_4_months': return 3;
    case 'semiannual': case 'biannual': return 2;
    case 'annual': case 'yearly': return 1;
    default: return null;
  }
}

// The scheduler represents an every-6-weeks series as cadence 'custom' with a
// 42-day interval (see serviceCadenceConfig); for prepay purposes that IS
// every_6_weeks — the server normalizes the booked pattern the same way — so
// the prepay guards must not treat it as an unsupported custom cadence.
function prepayCadenceKey(cadence, intervalDays) {
  return (String(cadence || '') === 'custom' && Number(intervalDays) === 42)
    ? 'every_6_weeks'
    : cadence;
}

export function formatScheduleEstimateAmount(estimate) {
  // Per-application framing (owner ruling 2026-08-02, same rule as the
  // per-month copy audit): recurring plans read "$X/application" — the
  // amount the customer is actually billed per visit — never a normalized
  // "$X/mo" nobody is charged as. Only REAL quote lines qualify: the server
  // marks lines it synthesized from bare totals (derived:
  // 'estimate_totals_fallback'), whose price is a monthly figure that would
  // mislabel as per-application.
  const lines = Array.isArray(estimate?.lines) ? estimate.lines : [];
  const recurringLines = lines.filter((l) => l && l.cadence && l.cadence !== 'one_time');
  // perApplicationPrice / monthlyPrice are EXPLICIT provenance from the
  // server (discount-aware canonical derivation; the engine's true
  // normalized monthly) — never inferred from `price`, whose fields can be
  // list rate. EVERY recurring line must carry a proven unit or the legacy
  // total tells the whole truth; a mixed quote keeps EACH billing unit
  // ("$121.00/application + $24.00/mo") — collapsing it to one aggregate
  // monthly is the exact flat-monthly copy this removes (Codex #3173 r2).
  const perApp = recurringLines
    .filter((l) => Number(l.perApplicationPrice) > 0)
    .map((l) => Number(l.perApplicationPrice));
  const monthlyOnly = recurringLines
    .filter((l) => !(Number(l.perApplicationPrice) > 0) && Number(l.monthlyPrice) > 0)
    .map((l) => Number(l.monthlyPrice));
  const onetime = Number(estimate?.onetimeTotal);
  // A fully-proven set qualifies even when ALL lines are genuinely monthly
  // (rodent-bait-only quotes — Codex #3173 r2): requiring a per-app line
  // dropped their recurring charge from the label entirely.
  if (recurringLines.length && perApp.length + monthlyOnly.length === recurringLines.length) {
    const parts = [];
    if (perApp.length) parts.push(`${perApp.map((p) => formatMoney(p)).join(' + ')}/application`);
    for (const m of monthlyOnly) parts.push(`${formatMoney(m)}/mo`);
    if (Number.isFinite(onetime) && onetime > 0) parts.push(`${formatMoney(onetime)} one-time`);
    return parts.join(' + ');
  }
  if (Number.isFinite(onetime) && onetime > 0) return `${formatMoney(onetime)} one-time`;
  const monthly = Number(estimate?.monthlyTotal);
  if (Number.isFinite(monthly) && monthly > 0) return `${formatMoney(monthly)}/mo`;
  const annual = Number(estimate?.annualTotal);
  if (Number.isFinite(annual) && annual > 0) return `${formatMoney(annual)}/yr`;
  return '';
}

export const ESTIMATE_SOURCE_LABEL = 'Estimate source';
export const MANUAL_SERVICE_ENTRY_LABEL = 'No estimate - choose services manually';

export function pickAutoScheduleEstimate({
  customerId,
  estimates = [],
  openQuoteId,
  isLoading = false,
  error = '',
  linkedEstimate = null,
  serviceCount = 0,
  appliedKey,
} = {}) {
  if (!customerId || isLoading || error || linkedEstimate || serviceCount > 0) return null;
  // A formally ACCEPTED quote first. With none, the customer's ONE open quote (owner 2026-12-23: booking from the
  // form left it at "sent"); openEstimateLinkNotice decides which that is. It fills its services on screen, so it needs
  // some, and removing them unlinks it (removeServiceAt): an unrelated booking never marks it accepted.
  const accepted = estimates.filter((estimate) => estimate.status === 'accepted' && !estimate.linkedAppointment);
  const candidates = accepted.length ? accepted
    : estimates.filter((estimate) => estimate.id === openQuoteId && estimate.lines?.length > 0);
  if (candidates.length !== 1) return null;
  const estimate = candidates[0];
  const key = `${customerId}:${estimate.id}`;
  if (appliedKey === key) return null;
  return { estimate, key };
}

// Quick-add phone-match confirm support (server gate on
// /admin/customers/quick-add): a 409 DUPLICATE_PROFILE / PHONE_MATCH_CONFIRM
// becomes a conflict object the UI renders as an explicit choice, and the
// resubmit carries the confirm flag bound to the account the admin saw.
// adminFetch puts the server's reply ({ error, code, match }) on err.body;
// reading err.code / err.details (never set) left the choice unreachable.
export function quickAddConflictFromError(err) {
  if (!err || err.status !== 409) return null;
  const code = err.body?.code;
  if (code !== 'DUPLICATE_PROFILE' && code !== 'PHONE_MATCH_CONFIRM') return null;
  return { code, match: err.body?.match || null, message: err.message || '' };
}

export function quickAddConfirmFlags(conflict, { separateAccount = false } = {}) {
  if (separateAccount) return { forceNewAccount: true, ignorePhoneMatch: true };
  return conflict?.code === 'DUPLICATE_PROFILE'
    ? { confirmDuplicate: true, confirmMatchedAccountId: conflict?.match?.accountId }
    : { confirmAttach: true, confirmMatchedAccountId: conflict?.match?.accountId };
}

// One Save for a new caller: how long the form must hold still on
// the new customer before the booking continues, and how long to wait for a
// form that is still loading before handing Save back to staff.
const QUICK_ADD_SAVE_SETTLE_MS = 400;
const QUICK_ADD_SAVE_WAIT_MS = 15000;

// The ten digits a typed phone compares on (a
// leading US 1 dropped), or '' until the number is complete.
export function quickAddPhoneDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? ten : '';
}

// Multi-property booking helpers (pure — unit-tested).
// The picker defaults to the customer's PRIMARY property (customers.address_*
// mirrors it, so this is the address every other reader already assumes).
// Customer-search dropdown chip: "N properties" for a customer with 2+
// ACTIVE saved properties (the list endpoint's propertyCount), nothing for
// 0/1 — a single property is the default and needs no callout. The chip is
// a heads-up only; which property gets booked is still the picker below.
export function customerPropertyCountLabel(propertyCount) {
  const n = Number(propertyCount);
  if (!Number.isFinite(n) || n < 2) return null;
  return `${n} properties`;
}

export function defaultBookingPropertyId(properties = [], preferredId = null) {
  const preferred = preferredId ? properties.find((p) => p && String(p.id) === String(preferredId)) : null;
  const primary = preferred || properties.find((p) => p && p.is_primary) || properties[0];
  return primary ? String(primary.id) : '';
}

// Estimates quoted for a specific property are offered only when THAT
// property is the one being booked; a quote with no property link stays
// bookable at every address (the server refuses a mismatch either way).
export function filterScheduleEstimatesForProperty(estimates = [], propertyId) {
  if (!propertyId) return estimates;
  return estimates.filter((e) => !e?.propertyId || String(e.propertyId) === String(propertyId));
}

// Only a property with a complete street address can be booked — the server
// refuses anything less (bookingPropertyStamp 422). The picker lists EVERY
// active row so the operator sees the whole account, but an incomplete legacy
// row renders disabled and is never the default; with no complete row at all
// the picker hides and the server's sole-property anchor / profile address
// applies exactly as before.
export function isBookableProperty(property) {
  return !!property && ['address_line1', 'city', 'state', 'zip']
    .every((field) => typeof property[field] === 'string' && property[field].trim());
}

export function bookableProperties(properties = []) {
  return (properties || []).filter(isBookableProperty);
}

// Slot-search target for the chosen property: coords when the row carries
// them (fastest), else its address for the server to geocode. Either wins
// over the customer's primary in resolveFindTimeTarget.
export function bookingPropertyTarget(property) {
  if (!property) return {};
  // NULL / '' coordinates (not yet geocoded) stay ABSENT — Number(null) is 0,
  // and a 0,0 pair would be accepted by the server as a real location.
  const coord = (value) => {
    if (value === null || value === undefined || value === '') return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  const lat = coord(property.latitude);
  const lng = coord(property.longitude);
  const { street, locality } = formatBookingPropertyAddress(property);
  return {
    address: [street, locality].filter(Boolean).join(', ') || undefined,
    lat: lat !== undefined && lng !== undefined ? lat : undefined,
    lng: lat !== undefined && lng !== undefined ? lng : undefined,
  };
}

function bestTimesPropertyId(addressOnly, property) {
  return addressOnly ? undefined : (property?.id || undefined);
}

export function formatBookingPropertyAddress(property) {
  if (!property) return '';
  const street = [property.address_line1, property.address_line2].filter(Boolean).join(', ');
  const locality = [property.city, [property.state, property.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return { street, locality };
}

// ---------------------------------------------------------------------------
// submitAppointments helpers (structural lint follow-up — eslint `complexity`
// max 20; see AGENTS.md ~L396-400). Pure request-body assembly and outcome
// classification, separated from the orchestration in submitAppointments. A
// decision the pre-split code repeated at two call sites (a discount's
// 5-key shape, parsing a typed recurring count) is now made once, below,
// and both call sites use it.
// ---------------------------------------------------------------------------

// Preconditions for submitAppointments: a picked customer and services, the
// booking-property picker not mid-load, and no submission already in
// flight. Collapses the form's two original guard clauses into one testable
// predicate (AGENTS.md: collapsing redundant guards).
export function canSubmitAppointments({
  selectedCustomer,
  services,
  bookingPropertyState,
  alreadySubmitting,
  addressAskPending = false,
  timeChosen = true,
}) {
  if (!timeChosen || alreadySubmitting || addressAskPending) return false;
  return !!selectedCustomer && services.length > 0 && bookingPropertyState !== 'loading';
}

// GitHub review round 5 P1 (Codex, on a271bcefe6): handleSubmit's own
// synchronous lock (below) is DEFENSE IN DEPTH against a bypass of the
// disabled attribute on whichever CTA reached it (the "Codex pre-push
// audit P1 (round 4)" comment on handleSubmit names the threat model:
// "the disabled attribute is not the only path to this handler"). It
// used to just be `if (discountSaveBlockedReason) return;`, inline — a
// pure, exported predicate instead (mirroring canSubmitAppointments'
// own convention just above) so the guard can be tested directly
// against arbitrary discountSaveBlockedReason/previewConfirming
// combinations, independent of whatever DOM path a test can actually
// exercise (a genuinely `disabled` button's click never reaches its
// onClick at all, in this codebase's test environment or a real browser
// — so there is no way to click-test a bypass of it; testing the
// predicate itself is what actually proves the guard).
export function handleSubmitBlockedByDiscountOrPreviewState({ discountSaveBlockedReason, previewConfirming }) {
  return !!discountSaveBlockedReason || !!previewConfirming;
}

// GitHub review round 5 P1 follow-up (Codex, on a271bcefe6): the ONE read
// of a fresh server-preview row's price, shared by groupStackedPerVisitTotal
// (both the "N visits × $X" display and, since it's the same call,
// prepayPerVisitAmount's own source) — extracted and exported (mirroring
// handleSubmitBlockedByDiscountOrPreviewState just above) so the freshness
// guard itself is directly testable: a serverPreview whose status isn't
// 'ready', or whose forKey doesn't match the CURRENT previewRequestKey (a
// stale entry left over from a prior discount/cadence configuration that
// happens to share this group's key string), returns null — never that
// stale row's price — so the caller falls through to its own local
// computation exactly as if no preview existed at all.
export function freshPreviewGroupPrice({ serverPreview, previewRequestKey, groupKey: key }) {
  if (serverPreview?.status !== 'ready' || serverPreview?.forKey !== previewRequestKey) return null;
  const row = serverPreview.byKey?.get(key);
  if (row && typeof row.price === 'number' && typeof row.error !== 'string') return row.price;
  return null;
}

// Codex P2 (round 5, blocked push 10 on PR #4656): POST
// /admin/schedule/preview hard-rejects (400) a request with more than 12
// groups — extracted and exported (same convention as freshPreviewGroupPrice
// just above) so the cap check is directly unit-testable without building
// 12 real submit groups through the DOM. A group already counted in
// previewGroupRequests (picking a SECOND discount on an already-regime-
// dependent group) never counts as a NEW one.
export function wouldExceedPreviewGroupCap({ previewGroupRequests, targetKey, cap = 12 }) {
  const requests = Array.isArray(previewGroupRequests) ? previewGroupRequests : [];
  return !requests.some((r) => r.key === targetKey) && requests.length >= cap;
}

// Codex pre-push audit, round 6 structural fix (PR #4656): ONE predicate,
// the only thing that enables Submit for a given group and the only thing
// the submit loop checks before binding that group's write to a preview
// row. Collapses what used to be several independently-evolved checks
// (previewConfirming, previewGroupError, the submit-time
// fresh.enabled !== previewedRegime comparison, and the missing
// stackGroupConflict / null-price / appointmentDiscountGateSnapshot
// checks the round-6 audit found) into one place, so a NEW gating rule
// only ever needs to be added HERE, not re-derived at each call site.
//
// A group with nothing regime-dependent about it (no discount, no line
// discount) needs no preview at all and is trivially submittable.
// Otherwise the group's own preview row must be FRESH (status 'ready',
// keyed to the current previewRequestKey — never a stale entry left over
// from a prior configuration), carry no per-group error, carry no
// stackGroupConflict (the server's verdict is authoritative — a client-
// side conflict check can be looking at a stale local catalog while the
// server already sees the real one), and have a CONFIRMED price (`price
// == null` — the service is still unpriced — blocks outright rather than
// silently omitting expected_price at the write boundary, which let a
// catalog price gained between preview and create post uncaught). Last,
// the regime that produced this price must agree with BOTH the live gate
// probe (liveRegime) and, when this group carries the appointment-level
// discount, the FROZEN snapshot that discount was originally selected
// under (appointmentDiscountGateSnapshot) — a probe that already agrees
// with the preview but disagrees with that older snapshot means the
// selection itself predates a gate flip the preview never re-validated
// against, and must not silently ride the new regime's math.
export function canSubmitGroup({
  regimeDependent, groupKey: key, serverPreview, previewRequestKey,
  liveRegimeKnown, liveRegime, carriesAppointmentDiscount, appointmentDiscountGateSnapshot,
}) {
  if (!regimeDependent) return { ok: true, reason: null };
  if (serverPreview?.status !== 'ready' || serverPreview?.forKey !== previewRequestKey) {
    return { ok: false, reason: 'confirming' };
  }
  const row = serverPreview.byKey?.get(key);
  if (!row || typeof row.error === 'string') return { ok: false, reason: 'error', message: row?.error || null };
  if (row.stackGroupConflict) return { ok: false, reason: 'conflict', conflict: row.stackGroupConflict };
  // Strict === null (never == null / typeof-undefined too): the real
  // server ALWAYS sends this field on a non-error row — a number or an
  // explicit null (buildAppointmentPricing genuinely has no price yet,
  // e.g. a mosquito line still awaiting a lot-based quote) — so a
  // CONFIRMED null is the only value meant to block here. price undefined
  // never occurs against the real route; treating it the same as null
  // would wrongly block whenever this group's own total is meant to fall
  // through to a local computation instead (unpriced-by-design, not
  // unpriced-by-confirmation).
  if (row.price === null) return { ok: false, reason: 'price-required' };
  if (!liveRegimeKnown || liveRegime !== serverPreview.regime) return { ok: false, reason: 'regime-mismatch' };
  if (carriesAppointmentDiscount && liveRegime !== appointmentDiscountGateSnapshot) {
    return { ok: false, reason: 'regime-mismatch' };
  }
  return { ok: true, reason: null, price: row.price, regime: serverPreview.regime };
}

// Classify a failed group POST. Idempotent retry recovery, PROVEN only
// (codex r20 P1 + r21 P0): a prior partial split save can lose
// createdGroupKeysRef when the modal closes between POSTs, and the retry
// then dies on group one's duplicate-series rejection — stranding the later
// seasonal group behind an already-accepted estimate. Recover ONLY when the
// server's conflict payload shows the existing series came from THIS
// booking's linked estimate — that series IS the one this group would
// create. Any other duplicate rejection (a genuinely pre-existing program)
// surfaces as the error it is. The guard matches by service FAMILY, so with
// multiple seasonal lines the first sibling's series also conflicts with
// the second group (codex r26 P1) — recovery skips ONLY when the
// owned-series count exceeds this group's position among same-family
// groups; that count proves this group's own series exists. When it
// doesn't, the duplicate error surfaces with the server's guidance (extend
// the series, or intentionally run a second program) — never an automatic
// allowDuplicateSeries override, whose client-side count proof is not
// atomic and could double-book under concurrent retries (codex r27 P0).
// Multiple same-family seasonal lines on one estimate are not producible by
// the estimate builder today, so this conservative surface is the
// operator-decides path, not a workflow regression.
// Phone-agent double-booking guard (server/routes/admin-schedule.js): a
// 409 duplicate_call_booking is NOT recoverable, same as a genuine
// (non-owned) duplicate-series conflict — the submit loop must stop here
// so the operator sees the phone agent's existing visit before choosing to
// book another anyway. Split out of classifySubmitGroupFailure (called
// ahead of it, at the one call site in submitAppointments) purely to keep
// that function's own complexity at its pre-existing baseline — this check
// is independent of every duplicate-SERIES branch below it.
// separateProgram: the separate-recurring-program approval the refused
// submit already carried — "Book another anyway" re-sends it, so a group
// that hit BOTH guards is not bounced back to the series conflict.
export function classifyCallBookingConflict(e, { key, groupLabelText, separateProgram = null }) {
  if (e?.body?.code !== 'duplicate_call_booking') return null;
  return {
    recoverable: false,
    duplicateConflict: null,
    callBookingConflict: { ...e.body, key, separateProgram: separateProgram || null },
    firstError: { label: groupLabelText, message: e.message, callBooking: true },
  };
}

function classifyDuplicateSeriesFailure(e, {
  group, linkedEstimate, separateProgram, key, groupLabelText, carriesAppointmentDiscount = false,
}) {
  const dupBody = e?.body?.code === 'duplicate_recurring_series' ? e.body : null;
  const ownSeriesCount = !!dupBody && !!linkedEstimate?.id && Array.isArray(dupBody.existingSeries)
    ? dupBody.existingSeries.filter(
      (s) => s?.sourceEstimateId != null && String(s.sourceEstimateId) === String(linkedEstimate.id),
    ).length
    : 0;
  const familyIndex = Number.isInteger(group.seasonalIndex) ? group.seasonalIndex : 0;
  const ownSeriesProven = ownSeriesCount > familyIndex && separateProgram?.key !== key;
  // GitHub review round 4 P1 (PR #4656, :3225): ownSeriesProven proves only
  // that an EARLIER ATTEMPT of this same booking already created a series
  // in this family position — duplicateSeriesConflictBody (server) does
  // not report the existing row's discount identity or amount, so it
  // proves nothing about whether that row actually carries the discount
  // picked in THIS session. Auto-recovering a discount-bearing group here
  // would mark it appointmentDiscountCommittedGroupKeyRef's committed
  // group (skipping it for the rest of this submit, per the caller) even
  // when the existing series predates the pick — the operator selected a
  // discount that was labeled "already linked" and no row ever actually
  // received it, a silent drop with no error the operator could act on.
  // Recovery stays safe for a group that carries no discount; one that
  // does must surface instead of being auto-recovered, until the server's
  // conflict payload can prove the existing row's discount (tracked
  // separately — not this slice's file-ownership scope for
  // duplicateSeriesConflictBody itself).
  if (ownSeriesProven && !carriesAppointmentDiscount) {
    return { recoverable: true, duplicateConflict: null, callBookingConflict: null, firstError: null };
  }
  const duplicateConflict = dupBody
    ? { ...dupBody, key, retryUncertain: separateProgram?.key === key }
    : null;
  const message = (ownSeriesProven && carriesAppointmentDiscount)
    ? `${e.message} — a discount was selected for this group and the existing series' discount can't be confirmed; resolve manually before retrying`
    : e.message;
  return {
    recoverable: false,
    duplicateConflict,
    callBookingConflict: null,
    firstError: { label: groupLabelText, message, duplicate: !!dupBody },
  };
}

// The classifier for a failed group save: each 409 conflict code has its own
// classifier — the phone-agent double-booking conflict, then the
// duplicate-series one, which also owns every other failure.
export function classifySubmitGroupFailure(e, context) {
  return classifyCallBookingConflict(e, context) || classifyDuplicateSeriesFailure(e, context);
}

// The 5-key discount shape a request-body line carries — the primary line
// and every add-on line duplicated this exact object literal. Dollars are
// passed in, not computed here: they depend on the live discount preview
// against the line's effective base amount, component state this pure
// helper doesn't have.
export function lineDiscountFields(discount, discountDollars) {
  return {
    discountId: discount?.id || null,
    discountName: discount?.name || null,
    discountType: discount?.discount_type || null,
    discountAmount: discount?.amount != null ? Number(discount.amount) : null,
    discountDollars: discountDollars || null,
  };
}

// The one WaveGuard tiers a customer can carry that ever earn an automatic
// pick (Bronze is a real catalog row but its amount is 0 — "no discount" —
// and One-Time/None never had a percentage row at all).
const AUTO_TIER_ELIGIBLE = ['Silver', 'Gold', 'Platinum'];

// Owner ruling 2026-09-26 ("auto-fill, staff can remove it"): a recurring
// line with no discount chosen yet, for a Silver+ customer, preselects that
// customer's WaveGuard tier discount — so staff stop forgetting to pick one
// by hand (three real Silver customers were booked at full price this way).
// Pure and testable on its own: every input the caller must already have
// computed the SAME way a manual pick would (see the two call sites in this
// file), so a discount the picker itself would not offer for this line is
// never force-fed through here either.
//
// `offeredDiscounts` is exactly what the line's own manual picker offers —
// the same scope/stack-group/tier-exclusivity-filtered catalog rows
// (offeredLineDiscounts below, shared with matchingLineDiscounts) — never a
// second, parallel eligibility computation. If a conflicting tier already
// sits elsewhere in the same submit group, that catalog row is simply
// absent from `offeredDiscounts` and this returns null exactly like the
// picker would show nothing to click.
// Line-level conditions under which an auto-picked tier discount may stay
// on a line (the customer-tier condition is handled by the customer-change
// reset). Shared with autoTierDiscountForLine so adding and removing agree.
export function autoTierLineStillEligible({ cadence, linkedEstimate, linePrepaid } = {}) {
  if (!cadence || cadence === 'one_time') return false;
  return !linkedEstimate && !linePrepaid;
}

// Would the tier auto-fill still have work to do on this booking, i.e. a
// Silver+ customer with a qualifying recurring line that carries no
// discount and was not opted out by staff? Used to hold Save while the
// discount catalog the auto-fill reads is loading or failed.
export function autoTierPendingLines({ customerTier, services, linkedEstimate, linePrepaid, dismissed } = {}) {
  if (!AUTO_TIER_ELIGIBLE.includes(customerTier)) return false;
  return (Array.isArray(services) ? services : []).some((svc, idx) => (
    !svc?.lineDiscount
    && !(dismissed || {})[svc?.lineId || idx]
    && autoTierLineStillEligible({ cadence: svc?.cadence, linkedEstimate, linePrepaid })
  ));
}

export function autoTierDiscountForLine({
  customerTier,
  cadence,
  linkedEstimate,
  linePrepaid,
  hasLineDiscount,
  autoTierRemoved,
  offeredDiscounts,
} = {}) {
  // An operator's own pick (or an already-applied auto pick) is never
  // overridden, and a line the operator explicitly took the auto pick off
  // of never gets it back — only a customer change resets that.
  if (hasLineDiscount || autoTierRemoved) return null;
  // Recurring lines only — a one-time (or blank-cadence) line is untouched.
  // An estimate-loaded booking may already have the tier % baked into its
  // quoted line price; a prepaid/pay-in-full line bills the flat prepay
  // total, not this line's own discounted rate. Neither gets an auto pick.
  if (!autoTierLineStillEligible({ cadence, linkedEstimate, linePrepaid })) return null;
  if (!AUTO_TIER_ELIGIBLE.includes(customerTier)) return null;
  const rows = Array.isArray(offeredDiscounts) ? offeredDiscounts : [];
  return rows.find((d) => d?.is_waveguard_tier_discount && d?.requires_waveguard_tier === customerTier) || null;
}

// A recurringCount typed by the operator, parsed once: a finite integer >=
// 2, or null when the input is blank/unusable and the server's own
// plannedCount fallback (recurringCount || 4) should own the default — the
// recurring fields and the prepay total projection each parsed this
// independently.
export function plannedRecurringCount(recurringCount) {
  const parsed = Number.parseInt(recurringCount, 10);
  return Number.isInteger(parsed) && parsed >= 2 ? parsed : null;
}

// An amount destined for the server as null unless it's worth sending — a
// deliberately-entered 0 (preserveZero: a one-time mosquito waiver) rides
// through as 0, else a non-positive value collapses to null so the
// server's own default applies. basePrice and price answered this
// identically.
function amountOrNull(value, preserveZero) {
  return preserveZero ? value : (value > 0 ? value : null);
}

// The full non-recurring part of one appointment-group POST: the manual
// "separate program" override, the primary line's id/price/discount,
// technician assignment, and the pricing/estimate-link/property/notes
// fields every group POST carries — folded from four builders that split
// this one request-body shape across four call sites.
// GATE_NEW_CALLER_BOOKING: why Book cannot save a new caller's visit yet
// ('' = it can). One service, no discount (discounts need a customer), and a
// price the server can set without a customer: a lot-priced mosquito line
// needs a typed price (the lot ladder reads the customer's property). A WDO
// line left blank books at the price for the picked address, so Book waits
// until the line shows it (tablePriceUnread).
export function newCallerBookBlockReason({ serviceCount = 0, hasDiscount = false, lotPricedWithoutPrice = false, tablePriceUnread = false } = {}) {
  if (serviceCount > 1) return 'Book saves one service for a new caller. Add the other services after the customer is linked.';
  if (serviceCount === 1 && hasDiscount) return 'Discounts wait until the customer exists. Remove the discount to book now.';
  if (serviceCount === 1 && lotPricedWithoutPrice) return 'This service is priced by lot size. Type the price to book now.';
  if (serviceCount === 1 && tablePriceUnread) return 'This service is priced by home size. Wait for the price for this address, or type the price to book now.';
  return '';
}

// The Book request (POST /api/admin/schedule/new-caller): the picked address
// and its coordinates, the one service line, the time and the picked call.
export function newCallerRequestBody({
  serviceId, linePrice = null, durationMinutes, scheduledDate, windowStart, techMode, techId,
  quickAdd = {}, quickAddTarget = null, callLogId, customerNotes, internalNotes,
  // The WDO price the line showed for a blank WDO line: the server books that price or refuses (WDO_PRICE_CHANGED).
  wdoExpectedPrice,
}) {
  return {
    ...wdoExpectedPriceField(wdoExpectedPrice),
    scheduledDate: String(scheduledDate || '').split('T')[0],
    windowStart,
    serviceId: serviceId || null,
    linePrice,
    durationMinutes: durationMinutes || undefined,
    technicianId: techMode === 'choose' && techId ? techId : null,
    address: {
      line1: quickAdd.address || '',
      city: quickAdd.city || '',
      state: quickAdd.state || '',
      zip: quickAdd.zip || '',
      lat: quickAddTarget?.lat ?? null,
      lng: quickAddTarget?.lng ?? null,
    },
    callLogId: callLogId || null,
    notes: customerNotes || undefined,
    internalNotes: internalNotes || undefined,
    createInvoice: true,
  };
}

// One live call as the Book picker lists it: masked number, who answered,
// when it started (ET) and whether it is still live.
export function newCallerCallLabel(call) {
  const started = call?.startedAt ? formatETTime(call.startedAt) : '';
  const who = call?.direction === 'outbound' ? 'callback' : (call?.answeredBy ? `answered by ${call.answeredBy}` : 'answered');
  return [call?.caller || 'Caller', who, started ? `started ${started}` : '', call?.live ? 'live' : 'ended'].filter(Boolean).join(' · ');
}

export function appointmentGroupRequestBody({
  separateProgram, key, separateProgramReason,
  customerId, scheduledDate, primaryId, primaryName,
  primaryIsBlankServerPriced, groupHasPrice, primaryBasePrice,
  primaryDiscount, primaryDiscountDollars,
  serviceAddons, windowStart, windowEnd,
  techMode, techId,
  groupSubtotal, groupDuration, linkedEstimate,
  propertyPickerActive, selectedPropertyId,
  customerNotes, internalNotes, onSiteContact,
  // The appointment-level discount slot (a catalog preset, custom amount
  // already resolved); absent → no slot. Scoped to a single service key
  // only through the discount's OWN catalog service_key_filter /
  // service_category_filter — the creation route (POST /api/admin/schedule)
  // has no field for an operator-chosen override, so this slice never sends
  // one (see the PR body's "Not in this slice").
  appointmentDiscount,
  // Phone-agent double-booking guard override: true only for the ONE group
  // this specific "Book another anyway" retry targets (threaded from a
  // ref the caller sets just for that retry — see callBookingConflict's
  // "Book another anyway" button — never a persisted flag on the form, so
  // it never rides along on a later, unrelated submit).
  callBookingReviewedIds = null,
  // The WDO price a blank WDO line of this group showed: the server books that price or refuses (WDO_PRICE_CHANGED).
  wdoExpectedPrice,
}) {
  return {
    ...wdoExpectedPriceField(wdoExpectedPrice),
    ...(appointmentDiscount ? {
      discountId: appointmentDiscount.id,
      discountType: appointmentDiscount.discount_type,
      discountAmount: appointmentDiscount.amount,
    } : {}),
    ...(separateProgram?.key === key ? {
      allowDuplicateSeries: true,
      duplicateSeriesOverride: {
        reason: separateProgramReason.trim(),
        existingSeriesIds: separateProgram.existingSeries.map((series) => series.id),
      },
    } : {}),
    ...(callBookingReviewedIds ? { allowCallBookingDuplicate: true, callBookingReviewedIds } : {}),
    customerId,
    scheduledDate,
    serviceType: primaryName,
    serviceId: primaryId || null,
    // A blank-priced line the server prices itself (the one-time mosquito
    // lot ladder, the WDO inspection table) must reach the server as null
    // price so that price applies — groupHasPrice would otherwise coerce it
    // to 0 when another line in the group carries a price. An ENTERED 0
    // (deliberate waiver) still goes through as 0 via groupHasPrice +
    // primaryBasePrice upstream.
    primaryLinePrice: primaryIsBlankServerPriced ? null : (groupHasPrice ? primaryBasePrice : null),
    primaryLineDiscount: primaryDiscount ? lineDiscountFields(primaryDiscount, primaryDiscountDollars) : undefined,
    serviceAddons,
    windowStart,
    windowEnd,
    assignmentMode: techMode,
    technicianId: techMode === 'choose' ? techId : undefined,
    // Parent's estimated_price reflects the whole group so completion-
    // triggered auto-invoicing (server/routes/admin-dispatch.js) charges the
    // full visit. Per-line prices stay on each addon row for breakdown /
    // analytics.
    estimatedPrice: groupHasPrice ? groupSubtotal : null,
    // The summed group duration so the server's estimated_duration_minutes
    // matches the actual time window (windowStart..windowEnd) instead of
    // just the primary line's catalog default — capacity / dispatch math
    // depends on this.
    estimatedDuration: groupDuration > 0 ? groupDuration : undefined,
    // Always pass the linked estimate id. The server links accepted
    // estimates directly; for a sent/viewed quote the customer accepted by
    // phone it records the acceptance first (canonical Mark-Won flow) and
    // then links, or — for estimate shapes that can't be auto-accepted — it
    // books without the link and returns a warning.
    sourceEstimateId: linkedEstimate?.id || undefined,
    // Only sent when the picker is live — otherwise the server's
    // sole-property anchor decides, exactly as before this picker.
    propertyId: propertyPickerActive && selectedPropertyId ? selectedPropertyId : undefined,
    notes: customerNotes || undefined, internalNotes: internalNotes || undefined, ...optionalOnSiteField(onSiteContact),
    urgency: 'routine',
    createInvoice: true,
  };
}

// The FIRST created group of a booking asks for the customer confirmation
// text and carries the card-on-file link — a split seasonal/year-round save
// posts multiple series for the same picked slot, and each would otherwise
// send its own confirmation (codex r20 P2) or text two secure links. Same
// first-group rule for both flags.
export function firstGroupSendFlags({ resultsCount, createdCount, sendSms, cardLinkAvailable, sendCardLink }) {
  const firstGroupOfBooking = resultsCount === 0 && createdCount === 0;
  return {
    sendConfirmationSms: firstGroupOfBooking ? sendSms : false,
    sendConfirmation: firstGroupOfBooking ? sendSms : false,
    sendCardOnFileLink: (cardLinkAvailable && sendCardLink && firstGroupOfBooking) ? true : undefined,
  };
}

function inPersonCardBookingField({ inPersonAvailable, cardHere, resultsCount, createdCount }) {
  return (inPersonAvailable && cardHere && resultsCount === 0 && createdCount === 0)
    ? { collectCardInPerson: true }
    : {};
}

// "Customer's words": the pest/lawn re-service
// catalog rows an office booking may attach the customer's own words to. The
// server re-checks the catalog key; this only decides whether the
// section renders and the field rides the POST.
export const OFFICE_REQUEST_SERVICE_KEYS = ['pest_re_service', 'lawn_re_service'];
export const CUSTOMER_WORDS_MAX = 400;

export function isOfficeRequestLine(svc) {
  return OFFICE_REQUEST_SERVICE_KEYS.includes((svc?.service_key ?? svc?.serviceKey) || '');
}

// Rodent trapping notice (owner ruling 2026-09-26): trapping covers the setup
// visit + 1 trap check, and visit 3 and later is booked as Rodent Trap Check -
// Additional, except on jobs sold before 9/27/2026. There is no trapping-job
// record, so the modal asks the server for this address's recent trapping
// visits and shows the notice on a trapping line once 2 are on file. It is
// read-only: no line, price or save changes. The office decides.
export const RODENT_TRAPPING_NOTICE_KEYS = ['rodent_trapping', 'rodent_trapping_followup', 'rodent_trap_check_additional'];
export const RODENT_TRAPPING_INCLUDED_VISITS = 2;
export const RODENT_TRAPPING_NOTICE_FAILED = "Couldn't load this address's trapping visits. Check the visit history before booking a trap check.";

export function isRodentTrappingLine(svc) {
  return RODENT_TRAPPING_NOTICE_KEYS.includes((svc?.service_key ?? svc?.serviceKey) || '');
}

// The notice for GET /admin/schedule/rodent-trapping-visits' answer, or null
// below the included visits. No dollar figures: the extra check's price is
// its catalog row's, shown on the line once the office adds it.
export function rodentTrappingNoticeText(result) {
  const count = Number(result?.count);
  if (!Number.isInteger(count) || count < RODENT_TRAPPING_INCLUDED_VISITS) return null;
  const visits = Array.isArray(result?.visits) ? result.visits : [];
  const latest = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(visits[visits.length - 1]?.date || ''));
  const windowDays = Number(result?.windowDays);
  const span = Number.isInteger(windowDays) && windowDays > 0 ? ` in the ${windowDays} days before this visit` : '';
  return `${count} trapping visits at this address${span}${latest ? ` (latest ${Number(latest[1])}/${Number(latest[2])})` : ''}. `
    + 'Trapping covers the setup visit + 1 trap check; book visit 3 and later as Rodent Trap Check - Additional. '
    + 'Jobs sold before 9/27/2026 keep all their checks included.';
}

// "Text, 3 h ago" / "Call, yesterday" — the suggestion's source and age.
export function suggestionSourceLabel(suggestion, now = Date.now()) {
  if (!suggestion) return '';
  const kind = suggestion.kind === 'call' ? 'Call' : 'Text';
  const ms = now - new Date(suggestion.at).getTime();
  if (!Number.isFinite(ms)) return kind;
  const hours = Math.floor(ms / 3600000);
  if (hours < 1) return `${kind}, just now`;
  if (hours < 24) return `${kind}, ${hours} h ago`;
  if (hours < 48) return `${kind}, yesterday`;
  return `${kind}, ${Math.floor(hours / 24)} days ago`;
}

// The POST field for the staff-saved words. The client names the suggestion
// it filled from (id + kind) and NEVER a source — the server re-reads that
// suggestion and decides text / call / office. Empty = nothing sent.
export function customerRequestBodyField({ active, text, usedSuggestion }) {
  if (!active) return {};
  const trimmed = String(text || '').trim().slice(0, CUSTOMER_WORDS_MAX);
  if (!trimmed) return {};
  return {
    customerRequest: {
      text: trimmed,
      ...(usedSuggestion ? { suggestionId: usedSuggestion.id, suggestionKind: usedSuggestion.kind } : {}),
    },
  };
}

// Everything a recurring series' POST carries: cadence pattern,
// count/ongoing, interval/nth/weekday, skip-weekend rule, the union of
// every line's booster-month picks, and the manual "collect prepay" flag —
// folded from three builders that split this one "is this group recurring"
// decision across three call sites. All omitted for a one-time group
// (JSON-equivalent to the pre-split code's eight explicit undefined keys).
export function recurringGroupRequestFields({
  isRecurring, group, recurringCount, skipWeekends, weekendShift,
  collectPrepay, groupSubtotal, prepayMethod, prepayNote,
  // What ONE visit of this group actually bills — groupSubtotal carries the
  // line-level discounts only, so a group also carrying the appointment-level
  // discount bills less than its subtotal. Defaults to groupSubtotal for a
  // group with no appointment discount (and for older callers).
  prepayPerVisitAmount,
}) {
  if (!isRecurring) return { boosterMonths: undefined, prepaid: undefined };
  // Sent as a finite override only when the operator typed >= 2 — otherwise
  // undefined lets the server's plannedCount fallback (|| 4) own the
  // default; the same parsed count sizes the prepay projection below.
  const finiteCount = plannedRecurringCount(recurringCount);
  // Union of every line's booster-month picks — operators can tag chips on
  // add-on lines too, not just the primary.
  const boosterSet = new Set();
  for (const s of group.lines) {
    if (Array.isArray(s.boosterMonths)) {
      for (const m of s.boosterMonths) boosterSet.add(parseInt(m));
    }
  }
  const boosterMonths = Array.from(boosterSet).filter((m) => m >= 1 && m <= 12).sort((a, b) => a - b);
  return {
    recurringPattern: group.cadence,
    recurringCount: finiteCount ?? undefined,
    recurringOngoing: finiteCount == null,
    recurringIntervalDays: group.cadence === 'custom' ? group.intervalDays : undefined,
    recurringNth: group.cadence === 'monthly_nth_weekday' ? group.nth : undefined,
    recurringWeekday: group.cadence === 'monthly_nth_weekday' ? group.weekday : undefined,
    skipWeekends: !!skipWeekends,
    weekendShift: skipWeekends ? weekendShift : undefined,
    boosterMonths: boosterMonths.length > 0 ? boosterMonths : undefined,
    // totalAmount projects the per-visit total across the planned visit count
    // (the same finite-count-or-4 default the server's fallback uses). It
    // must be the FULLY STACKED per-visit total: projecting groupSubtotal
    // instead charged a four-visit $100 series carrying a 10% appointment
    // discount $400 while the created visits total $360, and
    // stampSeriesPrepaid trusts this number and splits the overstatement
    // across the series (Codex #4405 r3 P1).
    prepaid: collectPrepay ? {
      totalAmount: (prepayPerVisitAmount ?? groupSubtotal) * (finiteCount ?? 4),
      method: prepayMethod,
      note: prepayNote || undefined,
    } : undefined,
  };
}

// Whether THIS group's POST should ride the annual-prepay-on-book
// acceptance, plus the billingTerm to send (accepts the linked open quote as
// annual prepay on book — the server creates the pending prepay invoice +
// renewal term in the same step; NO prepayVisitCount, the covered-visit
// count is fixed by the booked/quoted cadence and the server rejects any
// override). Guarded so a stale toggle can't leak onto an already-accepted
// or ineligible estimate — the server re-validates and downgrades with a
// warning regardless. Add-on lines / booster months ride the same POST and
// the server downgrades a prepay request that carries them — the UI
// disables the choice in that state (prepayBlockReason), this is the
// belt-and-suspenders for a stale selection. Annual-prepay-on-book rides
// exactly ONE recurring group's POST per submit — prepayAttachedThisSubmit
// is the caller's running guard against a second group also carrying it.
export function decideAnnualPrepayAttachment({
  billAsAnnualPrepay,
  isRecurring,
  prepayAttachedThisSubmit,
  noExtras,
  groupHasBoosters,
  group,
  linkedEstimate,
}) {
  const attach = billAsAnnualPrepay && isRecurring && !prepayAttachedThisSubmit
    && noExtras && !groupHasBoosters
    && visitsPerYearForCadence(prepayCadenceKey(group.cadence, group.intervalDays)) != null
    && !!linkedEstimate && linkedEstimate.status !== 'accepted' && !!linkedEstimate.prepay?.eligible;
  return { attach, billingTerm: attach ? 'prepay_annual' : undefined };
}

// GATE_CALL_PREPAY_CHOICE: Book it on a held call where the caller chose annual prepay opens the form with "Annual prepay"
// preselected, but only when the linked quote is open and the SERVER says it is prepay-eligible. Everything else stays Standard.
// The save still goes through decideAnnualPrepayAttachment and the server's own eligibility and pricing checks.
export function preselectAnnualPrepay({ preferAnnualPrepay, linkedEstimate }) {
  return !!preferAnnualPrepay && !!linkedEstimate && linkedEstimate.status !== 'accepted' && !!linkedEstimate.prepay?.eligible;
}

// The series a manual prepay preview priced, matched by GROUP IDENTITY —
// NOT "the first result" (a booking can post a one-time group first).
export function matchesPrepayTarget({ targetKey, key, result }) {
  return !!targetKey && key === targetKey && !!result?.id;
}

// Compose the operator-facing outcome of a submit that stopped partway: how
// many series landed before the failure, and whether that reads as a
// blocking alert (a genuine error) or a toast (a duplicate-program conflict
// the operator resolves via the conflict UI below).
export function submitFailureNotice({ firstError, created, total }) {
  if (firstError.callBooking) {
    return {
      toastText: created
        ? `${created} of ${total} appointment series saved. The phone agent already booked the rest — review it below.`
        : 'The phone agent already booked this visit — review it below.',
      alertText: null,
    };
  }
  if (firstError.duplicate) {
    return {
      toastText: created
        ? `${created} of ${total} appointment series saved. Review the remaining program below.`
        : 'Review the existing recurring program below.',
      alertText: null,
    };
  }
  if (firstError.formMoved) {
    return { toastText: created ? `${created} of ${total} appointment series saved. ${SAVE_FORM_MOVED_TEXT}.` : SAVE_FORM_MOVED_TEXT, alertText: null };
  }
  const lead = created > 0
    ? `${created} of ${total} appointment series created. ${firstError.label} failed: ${firstError.message}.`
    : `Failed: ${firstError.message}`;
  const tail = created > 0 ? ' Click Save to retry the rest.' : '';
  return { toastText: null, alertText: lead + tail };
}

// manualPrepayArmable must be re-checked here, not just at click time: it is
// false unless a resolved, eligible preview is on screen, so a choice armed
// and then invalidated by an edit can never reach the mint.
export function shouldMintManualPrepay({ billAsManualPrepay, manualPrepayArmable, prepaySeriesId }) {
  return !!(billAsManualPrepay && manualPrepayArmable && prepaySeriesId);
}

// Guard the manual-prepay mint against two ways the on-screen approval could
// go stale between the click and this re-fetch: the committed series is no
// longer eligible (a discount edit, a cap change), or re-pricing it against
// the committed series produced a DIFFERENT total than what the operator
// saw and approved (Codex #3161 r9 P2) — in either case the booking stands,
// the year is not invoiced. Throws (an assertion, not a classifier) so the
// caller's try/catch owns the single recovery path uniformly.
export function assertManualPrepayMintEligible({ fresh, manualPrepay }) {
  if (!fresh?.eligible) {
    throw new Error(`annual prepay ${fresh?.blockReason || 'is no longer available for this booking'}`);
  }
  const shown = Number(manualPrepay?.prepayTotal);
  if (Number.isFinite(shown) && Math.round(shown * 100) !== Math.round(Number(fresh.prepayTotal) * 100)) {
    throw new Error(`the price changed while booking — you approved ${formatMoney(shown)} but the committed visit prices at ${formatMoney(fresh.prepayTotal)}, so nothing was invoiced`);
  }
}

// The one-time-mosquito quote gate every submit passes before any group
// posts. Resolves null to proceed, or the hold the form applies: the toast
// and how long it stays, whether the cached quote is cleared so the fetch
// effect retries, and (refresh) the re-verified price the totals must show
// before the operator submits again. Both pre-flight outcomes (a
// still-pending quote, a price that changed on revalidation) are folded in
// here, their only caller; the fetch is injectable so the gate is testable
// without the form.
export async function mosquitoSubmitGate({ quotePending, needsRevalidation, mosquitoQuote, customerId, fetchQuote = adminFetch }) {
  if (quotePending) {
    // An auto-priced mosquito line must not be booked until the live server
    // quote resolved, otherwise the operator confirms a total that omits
    // (or misstates) what the server will stamp. On a failed quote the
    // cached state is cleared so the fetch effect retries.
    if (mosquitoQuote?.status === 'error') {
      return {
        message: 'Mosquito price quote failed — retrying; submit again in a moment or enter a price',
        holdMs: 2800, clearQuote: true, refresh: false, price: null,
      };
    }
    return {
      message: 'Fetching the lot-based mosquito price — try again in a moment or enter a price',
      holdMs: 2800, clearQuote: false, refresh: false, price: null,
    };
  }
  if (!needsRevalidation) return null;
  let fresh;
  try {
    fresh = await fetchQuote(`/admin/schedule/mosquito-onetime-quote?customerId=${encodeURIComponent(customerId)}`);
  } catch {
    return {
      message: 'Could not re-verify the mosquito price — retrying; submit again in a moment or enter a price',
      holdMs: 3200, clearQuote: true, refresh: false, price: null,
    };
  }
  // A cached one-time-mosquito quote revalidated at the moment of booking:
  // lot data or the live pricing config may have changed while the modal
  // sat open, and the POST recalculates server-side — the operator must
  // confirm the amount that will actually be stamped.
  const freshPrice = fresh?.price != null ? Number(fresh.price) : null;
  if (freshPrice === mosquitoQuote?.price) return null;
  return {
    message: 'The lot-based mosquito price changed — totals updated, review and submit again',
    holdMs: 3200, clearQuote: false, refresh: true, price: freshPrice,
  };
}

// WDO inspection table price (owner 2026-11-27 "yes booking"): a WDO line left blank books at the price the server reads
// for the home the visit is booked at (POST /admin/schedule/wdo-inspection-quote: the table price by home size and
// construction, else the catalog price). wdoQuoteQuery is that question for the booking home, as a stable text key the
// answer belongs to; '' = nothing to ask yet. A customer's booking asks once the property picker has settled (the
// booking property is not known before), with the same property and linked estimate the save posts. A new caller booked
// by address asks with the picked address, as Book posts it. withOtherLines: the WDO line is the main line of an
// appointment with other lines, so it keeps the catalog price.
export function wdoQuoteQuery({ customerId = '', propertySettled = false, propertyId = '', estimateId = '', newCallerAddress = null, withOtherLines = false } = {}) {
  const present = (value) => value !== null && value !== undefined && String(value).trim() !== '';
  let fields;
  if (present(customerId)) {
    if (!propertySettled) return '';
    fields = { customerId, propertyId, estimateId };
  } else {
    if (!newCallerAddress) return '';
    fields = { ...newCallerAddress };
  }
  if (withOtherLines) fields.withOtherLines = '1';
  return new URLSearchParams(Object.entries(fields).filter(([, v]) => present(v)).map(([k, v]) => [k, String(v)])).toString();
}

// The question as the POST body it is sent in, never a query string, so the address never reaches a request log
// (pre-push audit P1).
export function wdoQuoteBody(key) {
  return JSON.stringify(Object.fromEntries(new URLSearchParams(key)));
}

// The save and Book bodies' wdoExpectedPrice field: the price a blank WDO line showed, or no field (nothing was shown).
export function wdoExpectedPriceField(price) {
  return price != null ? { wdoExpectedPrice: price } : {};
}

// The quote route's answer as the line keeps it, for the question `key`.
export function wdoQuoteAnswer(key, response) {
  const price = Number(response?.price);
  return {
    key,
    status: 'ready',
    price: Number.isFinite(price) && price > 0 ? price : null,
    tablePriced: response?.source === 'wdo_table',
    basis: response?.basis || null,
    staffNote: response?.staffNote || null,
  };
}

// The WDO gate every submit passes before any group posts, the twin of mosquitoSubmitGate: a blank WDO line must not book
// until the line shows the server's answer for this home, and that answer is read again at the moment of booking (the
// home's record or the catalog may have changed while the form sat open). Resolves null to proceed, or the hold the form
// applies: the toast and how long it stays, whether to ask again (`retry`), and the fresh answer the line must show
// before the operator submits again (`refresh`). The fetch is injectable so the gate is testable without the form.
export async function wdoSubmitGate({ needsPrice, quote, query, blankLines = 1, fetchQuote = adminFetch }) {
  if (!needsPrice) return null;
  // One price question describes one WDO line: two blank WDO lines are typed (pre-push audit P1).
  if (blankLines > 1) return { message: 'Two WDO lines are blank — type a price on each', holdMs: 3200, retry: false, refresh: null };
  if (!query || quote?.key !== query || quote?.status !== 'ready') {
    const failed = !!query && quote?.key === query && quote?.status === 'error';
    return {
      message: failed
        ? 'Could not read the WDO price for this home — retrying; submit again in a moment or type a price'
        : 'Reading the WDO price for this home — try again in a moment or type a price',
      holdMs: 2800, retry: failed, refresh: null,
    };
  }
  let fresh;
  try {
    fresh = await fetchQuote('/admin/schedule/wdo-inspection-quote', { method: 'POST', body: wdoQuoteBody(query) });
  } catch {
    return {
      message: 'Could not re-check the WDO price for this home — retrying; submit again in a moment or type a price',
      holdMs: 3200, retry: true, refresh: null,
    };
  }
  const answer = wdoQuoteAnswer(query, fresh);
  // No price for this home (pre-push audit P1): a blank line never books without one, even when both reads agree. An
  // entered price, $0 included (a waiver), is not blank, so it never reaches this gate.
  if (answer.price == null) {
    return { message: 'No WDO price for this home — type a price', holdMs: 3200, retry: false, refresh: answer };
  }
  if (answer.price === quote.price) return null;
  return {
    message: 'The WDO price for this home changed — totals updated, review and submit again',
    holdMs: 3200, retry: false, refresh: answer,
  };
}

// The line under a blank WDO line: the price it books at and what the table read, or what it waits for.
export function wdoLineHintText({ quote, query, blankLines = 1 }) {
  if (blankLines > 1) return 'Two WDO lines on this booking: type a price on each.';
  if (!query) return 'Priced by home size and construction once the customer and address are set.';
  if (quote?.key !== query) return 'Reading the price for this home…';
  if (quote.status === 'error') return 'Could not read the price for this home. Type a price, or retry.';
  if (quote.price == null) return 'No price for this home. Type a price.';
  const amount = `$${quote.price.toFixed(2)}`;
  if (!quote.tablePriced) return `Catalog price: ${amount}. ${quote.staffNote || 'The home size table has no price for this home.'}`;
  return [`Table price: ${amount} (${quote.basis}).`, quote.staffNote].filter(Boolean).join(' ');
}

// Turn the mint response into the operator-facing notice text, any advisory
// warnings to fold into the booking's own, and a blocking alert for the one
// outcome silence would hide: the invoice was created but SENDING it
// failed. Blocking, not just a toast (Codex #3161 r5 P2) — the modal
// unmounts ~1.2s after save and the toast renders at the top of a
// scrollable form, so an operator saving from the bottom would never see a
// toast-only warning, and the year's invoice would sit unsent.
export function classifyManualPrepayMintOutcome({ minted, fresh }) {
  const num = minted?.invoice?.invoice_number ? ` ${minted.invoice.invoice_number}` : '';
  const warnings = Array.isArray(minted?.warnings) ? minted.warnings : [];
  if (minted?.delivery?.covered_by_credit) {
    // Account credit covered it outright, so nothing was sent — saying
    // "sent" would have the office believe the customer was notified.
    return {
      notice: `Annual prepay invoice${num} for ${formatMoney(fresh.prepayTotal)} was settled by account credit — nothing was sent to the customer.`,
      warnings,
      blockingAlert: null,
    };
  }
  // Codex round-9 audit P1 (#4131): live send-time settlement resolves
  // { ok: true, settled_zero_due: true } — a genuine success, but NEITHER
  // channel ran — and the route folds that (and its OWN upfront
  // deposit-credit settlement, which never even calls delivery at all)
  // into the top-level settledByDepositCredit flag. Before this, only
  // delivery.covered_by_credit was recognized here, so this case fell
  // through to the "sent" copy below and told the operator the customer
  // received an invoice neither channel ever delivered.
  if (minted?.settledByDepositCredit || minted?.delivery?.settled_zero_due) {
    return {
      notice: `Annual prepay invoice${num} for ${formatMoney(fresh.prepayTotal)} was settled — nothing is due, so nothing was sent to the customer.`,
      warnings,
      blockingAlert: null,
    };
  }
  if (minted?.delivery?.ok === false) {
    return {
      notice: `Annual prepay invoice${num} created for ${formatMoney(fresh.prepayTotal)}, but sending it failed — send it from the customer's invoices.`,
      warnings,
      blockingAlert: `Annual prepay invoice${num} for ${formatMoney(fresh.prepayTotal)} was created, but SENDING IT FAILED.\n\nThe customer has not received it. Send it from the customer's invoices.`,
    };
  }
  return {
    notice: `Annual prepay invoice${num} sent for ${formatMoney(fresh.prepayTotal)}.`,
    warnings,
    blockingAlert: null,
  };
}

// The booking's success toast: whether an estimate got auto-accepted, how
// many series were created and what happens next — a prepaid year is NOT
// billed per service report, so this says what actually happens instead of
// the per-visit copy — plus the prepay outcome if any.
export function composeAppointmentSuccessToast({ resultsCount, createdCount, estimateAccepted, prepayNotice, foldedCount = 0 }) {
  // GATE_RESERVICE_FOLD: a save the server answered by moving a plan visit up created nothing.
  if (foldedCount > 0 && foldedCount === resultsCount) return 'Plan visit moved up. No re-service booked.';
  // A fold created nothing, so it is not counted as a created appointment.
  const apptCount = (resultsCount - foldedCount) || createdCount;
  const baseMessage = prepayNotice
    ? (apptCount === 1 ? 'Appointment created' : `${apptCount} appointment series created`)
    : (apptCount === 1
      ? 'Appointment created — invoice will send with service report'
      : `${apptCount} appointment series created — invoices will send with each service report`);
  return [
    estimateAccepted ? 'Estimate marked accepted.' : '',
    baseMessage,
    prepayNotice,
    foldedCount > 0 ? `${foldedCount === 1 ? 'A plan visit' : `${foldedCount} plan visits`} moved up instead of a re-service.` : '',
  ].filter(Boolean).join(' ');
}

// GATE_UNASSIGNED_VISIT_GUARD: the server's Auto technician choice found nobody to
// take the visit and saved it with no technician (response `autoAssign.result`).
// The save is never blocked; this is the plain line the office sees after it.
const AUTO_UNASSIGNED_REASONS = {
  none_assignable: 'No technician is available that day.',
  several_assignable: 'More than one technician could take it.',
  none_free: 'No technician is free at that time.',
  line_none: 'The technicians for this service are not free that day.',
  absent_on_series_date: 'The technician is out on a later date of the series.',
};
export function autoAssignWarning(results) {
  const miss = (Array.isArray(results) ? results : []).find((r) => r?.autoAssign?.result === 'unassigned');
  if (!miss) return null;
  const why = AUTO_UNASSIGNED_REASONS[miss.autoAssign.reason];
  return `Saved with no technician: it is on no technician's route yet.${why ? ` ${why}` : ''} Assign one on the schedule board.`;
}

// The appointment-level slot's discount types accepted by the shared stack
// (server/services/discount-stack.js + client mirror discountStack.js):
// percentage/fixed_amount plus their operator-entered "custom" siblings and
// a free-service comp. Also used to filter the appointment-level picker so
// it offers the same catalog a line discount does (Codex r1 P2 — the picker
// previously excluded the three custom/free types even though
// pickAppointmentDiscount already prompts for their amount and the server
// booking path accepts them).
export const APPOINTMENT_DISCOUNT_TYPES = [
  'percentage', 'fixed_amount', 'variable_percentage', 'variable_amount', 'free_service',
];

// A booking with services on different cadences fans out into separate
// appointment POSTs (groupServicesForAppointmentSubmit) — one per cadence
// submit group — each validated independently by the server. A discount
// picker must only see the tiers already chosen WITHIN the same group: a
// tier picked on a quarterly pest line has no bearing on a monthly lawn
// line's picker, since the two book as separate requests (Codex r1 P2).
// groups is groupServicesForAppointmentSubmit's own output ({ lines }[]).
export function submitGroupLinesForService(groups, svc, allServices) {
  return (Array.isArray(groups) ? groups : []).find((g) => g.lines.includes(svc))?.lines || allServices;
}

// GitHub review round 2 P2 (PR #4656): dropped the scopeKey parameter this
// helper (and lineMatchesDiscountScope / resolveAppointmentDiscountGroup
// below) used to carry for an operator "Applies to" override — no caller
// in this slice ever passed one, and speculative plumbing for a future
// slice that does not exist yet was its own source of drift risk. Add it
// back, with its own tests, only alongside the slice that actually ships
// the override UI.
//
// Which submit group's lines the appointment-level slot ITSELF should be
// scoped against — always the first group (this slice's picker offers only
// the discount's OWN catalog scope; that filtering happens in
// resolveAppointmentDiscountGroup / lineMatchesDiscountScope below, which
// this default exists to fall back to when neither resolves one).
export function appointmentDiscountScopeLinesFor(groups, allServices) {
  const list = Array.isArray(groups) ? groups : [];
  return list[0]?.lines || allServices;
}

// Does this line fall within an appointment-level discount's catalog
// scope? A preset can restrict by exact service key (service_key_filter)
// AND/OR by category (service_category_filter) — both are independent
// AND'd conditions when present. Shared by resolveAppointmentDiscountGroup
// below and the modal's own appointmentDiscountReaches, so a line is
// judged eligible the same way in both places.
export function lineMatchesDiscountScope(svc, discount, lineServiceKeyOf) {
  if (discount?.service_key_filter && discount.service_key_filter !== lineServiceKeyOf(svc)) return false;
  if (discount?.service_category_filter && discount.service_category_filter !== (svc?.category || svc?.serviceCategory || null)) return false;
  return true;
}

// Which submit group actually carries the appointment-level discount, once
// one is chosen. Codex r2 P1: checking service_key_filter alone and
// otherwise defaulting to groups[0] meant a discount scoped only by
// service_category_filter (e.g. "any lawn line") ignored that filter
// entirely and always landed on whichever cadence group happened to book
// first — a split-cadence booking (pest first group, lawn later group) with
// a lawn-category appointment discount posted the discount with the pest
// appointment, where it reaches no eligible line and is silently dropped.
// No scope filter at all → the discount is appointment-wide; keep the prior
// default of the first group. A filter that matches no group returns null —
// same "no home for it" fallback the key-only version had.
export function resolveAppointmentDiscountGroup(groups, discount, lineServiceKeyOf) {
  const list = Array.isArray(groups) ? groups : [];
  if (!discount || list.length === 0) return null;
  const hasScopeFilter = !!(discount.service_key_filter || discount.service_category_filter);
  const target = hasScopeFilter
    ? list.find((group) => group.lines.some((svc) => lineMatchesDiscountScope(svc, discount, lineServiceKeyOf)))
    : list[0];
  return target || null;
}

// Codex r2 P1: an appointment-level discount actually selected while the
// stacking gate's confirmed state is unknown (a failed/unresolved probe)
// must not be allowed to save — the client's additive/compounding preview
// could silently diverge from what the server (which reads the gate
// independently, at save time) posts. A plain single-discount save (no
// appointment discount selected) is unaffected either way.
export function stackingSaveBlocked({ known, appointmentDiscountSelected }) {
  return !known && !!appointmentDiscountSelected;
}

// Codex r2 P1: a percentage/variable_percentage appointment discount
// previews against the live per-service exclusion catalog
// (percentExcludedKeys); if that fetch hasn't resolved, every line reads
// excluded in the preview but nothing stopped Save, so the persisted total
// (the server has its own exclusion catalog) could differ from what was
// shown. No percentage discount selected → unaffected.
export function percentExclusionsSaveBlocked({ discount, excludedKeys }) {
  if (!discount) return false;
  const isPercent = discount.discount_type === 'percentage' || discount.discount_type === 'variable_percentage';
  return isPercent && excludedKeys === null;
}

// Codex #4405 P2: the appointment discount rides exactly ONE cadence group
// (appointmentDiscountGroup — a split booking posts each group as its own
// separate, independently-validated appointment request; owner ruling: a
// discount posted with one group never reaches services in another). A line
// in a DIFFERENT group never carries this discount, so its own picker must
// not have the tier hidden under the discount's spansAll row — that tier
// stays available for the line's own slot. `group` null means there is
// nothing to scope against (no appointment discount selected, or it
// resolved no group), so every line is unaffected.
export function appointmentDiscountSpansLine(group, svc) {
  return !group || group.lines.includes(svc);
}

// A service line in this modal is a retired-for-sale plan (quarterly T&S)
// by its search-result flag, its catalog key, or its name plus the cadence it
// is set to run at — the server write gate's own reading. Quote-derived lines
// carry no flag (codex r35 on #4786), so the flag alone is not enough. The
// office 4x shrub program (owner 2026-12-22) uses that row and is not retired.
export function lineIsRetiredSale(line) {
  if (!line || line.officeFourVisit) return false;
  if (line.retiredForSale) return true;
  if (retiredSaleServiceKeys().has(line.serviceKey || line.service_key)) return true;
  const name = String(line.name || '');
  const cadence = line.cadence === 'custom' && Number(line.intervalDays) > 0
    ? `every ${Number(line.intervalDays)} days`
    : String(line.cadence || '').replace(/_/g, ' ');
  return labelNamesRetiredSale(name) || labelNamesRetiredSale(`${name} ${cadence}`);
}

// Whether the form changed after Save was pressed: `atClick` is the form Save posts (saveForm, as rendered at the click),
// `latest` the same fields as rendered now. Each field is a state value, so an unchanged field keeps its identity.
export const saveFormMoved = (latest, atClick) => Object.keys(atClick).some((field) => latest?.[field] !== atClick[field]);
const SAVE_FORM_MOVED_TEXT = 'The booking changed while the WDO price was checked — check it, then save again';

function stripSwitchedCustomerLines(lines) {
  const next = lines.filter((line) => !line.sourceEstimateId && !line.sourcePropertyId);
  return next.length === lines.length ? lines : next;
}

function isCreateModalCloseBlocked(saving, quickAddSubmitting, newCallerSubmitting, pendingQuickAddSave, dialog, enteringDiscount) {
  return Boolean(saving || quickAddSubmitting || newCallerSubmitting || pendingQuickAddSave || dialog || enteringDiscount);
}

function desktopCloseButtonStyle(disabled) {
  return {
    background: 'none',
    border: 'none',
    color: D.muted,
    fontSize: 22,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.45 : 1,
    minWidth: 48,
    minHeight: 48,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  };
}

function defaultAppointmentClockET() {
  const rounded = new Date();
  if (rounded.getMinutes() > 0 || rounded.getSeconds() > 0 || rounded.getMilliseconds() > 0) {
    rounded.setHours(rounded.getHours() + 1);
  }
  rounded.setMinutes(0, 0, 0);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(rounded).map((p) => [p.type, p.value]),
    );
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return { defaultDate: `${parts.year}-${parts.month}-${parts.day}`, hhmm: `${hour}:00` };
  } catch {
    return {
      defaultDate: `${rounded.getFullYear()}-${String(rounded.getMonth() + 1).padStart(2, '0')}-${String(rounded.getDate()).padStart(2, '0')}`,
      hhmm: `${String(rounded.getHours()).padStart(2, '0')}:00`,
    };
  }
}

const MODAL_MODE_TABS = [
  { id: 'appointment', label: 'Appointment' },
  { id: 'reminder', label: 'Reminder / Drive-By' },
];
const BLOCK_TAB = { id: 'block', label: 'Block' };

// Block leaves this form, so it is offered only until something is chosen.
function ScheduleModalModeTabs({ modalMode, disabled, onSelect, onBlockTime, chosen }) {
  const canBlock = onBlockTime && !chosen.some(Boolean);
  return (
    <div
      role="tablist"
      aria-label="New schedule item type"
      style={{
        display: 'grid',
        gridTemplateColumns: canBlock ? 'auto auto auto' : '1fr 1fr',
        gap: 6,
        padding: 4,
        marginBottom: 14,
        borderRadius: 10,
        border: `1px solid ${D.border}`,
        background: D.bg,
      }}
    >
      {(canBlock ? [...MODAL_MODE_TABS, BLOCK_TAB] : MODAL_MODE_TABS).map((tab) => {
        const active = modalMode === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={disabled}
            onClick={() => (tab === BLOCK_TAB ? onBlockTime() : onSelect(tab.id))}
            style={{
              minHeight: 44,
              padding: tab === BLOCK_TAB ? '8px 14px' : '8px 4px',
              borderRadius: 7,
              border: active ? `1px solid ${D.border}` : '1px solid transparent',
              background: active ? D.card : 'transparent',
              color: active ? D.teal : D.muted,
              fontSize: 14,
              fontWeight: 500,
              cursor: disabled ? 'default' : 'pointer',
            }}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

function StackAppointmentDiscountButton({ isMobile, disabled, onExpand }) {
  return (
    <div style={{ marginTop: 4 }}>
      <button
        type="button"
        onClick={onExpand}
        disabled={disabled}
        style={{
          padding: isMobile ? '12px 14px' : '8px 12px',
          background: 'transparent',
          border: 'none',
          color: D.muted,
          fontSize: isMobile ? 14 : 12,
          fontWeight: 500,
          cursor: disabled ? 'default' : 'pointer',
          minHeight: 44,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          textTransform: 'uppercase',
          letterSpacing: 0.4,
          opacity: disabled ? 0.5 : 1,
        }}
      >+ Stack appointment discount</button>
    </div>
  );
}

function ScheduleModalHeader({
  isMobile,
  isReminderMode,
  mobileTopInset,
  closeDisabled,
  saveEnabled,
  savingLabel,
  onClose,
  onSave,
}) {
  const title = isReminderMode ? 'New Reminder' : 'New Appointment';
  if (!isMobile) {
    return (
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <h1 id="new-appointment-title" style={{ fontFamily: ROBOTO_STACK, fontSize: 28, fontWeight: 600, color: D.text, margin: 0 }}>{title}</h1>
        <button type="button" onClick={onClose} disabled={closeDisabled} aria-label="Close" style={desktopCloseButtonStyle(closeDisabled)}>✕</button>
      </div>
    );
  }
  return (
    <div style={{
      flex: '0 0 auto',
      position: 'relative', zIndex: 10, background: D.bg,
      height: `calc(60px + ${mobileTopInset})`,
      paddingTop: mobileTopInset,
      paddingRight: 'calc(16px + env(safe-area-inset-right, 0px))',
      paddingLeft: 'calc(16px + env(safe-area-inset-left, 0px))',
      boxSizing: 'border-box',
      borderBottom: `1px solid ${D.border}`,
    }}>
      <div style={{ position: 'relative', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <h1 id="new-appointment-title" style={{ fontFamily: ROBOTO_STACK, fontSize: 16, fontWeight: 600, color: D.text, margin: 0, maxWidth: 'calc(100% - 134px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {title}
        </h1>
        <button
          type="button"
          onClick={onClose}
          disabled={closeDisabled}
          aria-label="Close"
          style={{
            position: 'absolute', left: 0, top: '50%', transform: 'translateY(-50%)',
            width: 44, height: 44, borderRadius: 10, border: 'none',
            background: 'transparent', color: D.text, fontSize: 18, lineHeight: 1,
            cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >×</button>
        {!isReminderMode && (
          <button
            type="button"
            onClick={onSave}
            disabled={!saveEnabled}
            style={{
              position: 'absolute', right: 0, top: '50%', transform: 'translateY(-50%)',
              height: 44, padding: '0 16px', borderRadius: 10, border: 'none',
              background: D.action,
              color: D.actionInk, opacity: saveEnabled ? 1 : 0.5,
              fontSize: 14, fontWeight: 500,
              cursor: saveEnabled ? 'pointer' : 'default',
            }}
          >
            {savingLabel ? 'Saving…' : 'Save'}
          </button>
        )}
      </div>
    </div>
  );
}

function scheduleSubmitLabel(newCallerSubmitting, newCallerBookMode, savingLabel, isMobile) {
  if (newCallerSubmitting) return 'Booking…';
  if (newCallerBookMode) return 'Book';
  if (savingLabel) return isMobile ? 'Scheduling...' : 'Scheduling…';
  return 'Schedule appointment';
}

function ScheduleModalMobileBar({
  visible,
  style,
  saveEnabled,
  newCallerSubmitting,
  newCallerBookMode,
  savingLabel,
  onSave,
}) {
  if (!visible) return null;
  const label = scheduleSubmitLabel(newCallerSubmitting, newCallerBookMode, savingLabel, true);
  return (
    <div style={style}>
      <button
        type="button"
        disabled={!saveEnabled}
        onClick={onSave}
        style={{
          width: '100%',
          minHeight: 52,
          border: 'none',
          borderRadius: 8,
          background: D.action,
          color: D.actionInk, opacity: saveEnabled ? 1 : 0.5,
          fontSize: 15,
          fontWeight: 500,
          cursor: saveEnabled ? 'pointer' : 'default',
          fontFamily: ROBOTO_STACK,
        }}
      >
        {label}
      </button>
    </div>
  );
}

function AppointmentStartTime({ timeChosen, windowStart, onChange, disabled }) {
  return (
    <div>
      <label htmlFor="new-appt-time" style={labelStyle}>Time</label>
      <select id="new-appt-time" aria-describedby={timeChosen ? undefined : 'new-appt-time-help'} required value={timeChosen ? windowStart : ''} onChange={e => onChange(normalizeHourTime(e.target.value, windowStart))} disabled={disabled} className="appointment-date-control" style={inputStyle}>
        {!timeChosen && <option value="" disabled>Choose a time</option>}
        {HOURLY_TIME_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      {!timeChosen && <p id="new-appt-time-help" style={{ marginTop: 6, fontSize: 14, color: D.muted }}>Choose a start time to save this visit.</p>}
    </div>
  );
}

function slotCustomerContext(selectedCustomer, selectedBookingProperty) {
  return {
    customerId: selectedCustomer?.id || undefined,
    propertyId: selectedBookingProperty?.id || undefined,
  };
}

// A service booked with others is its own appointment at the same time, with its own record, report and bill. The server
// names the kinds: every service that shares a stop's text (services/stop-reports.js), or only the bait stations a pest
// visit's Complete service sheet also finishes (lib/finish-with-pest.js).
const STATION_KEYS = { termite: '^termite_(active_)?bait', rodent: '^rodent_bait' };
export const ownVisitKinds = (ready) => (ready?.visitPerService
  ? { kinds: ready.visitPerService } : { kinds: (ready?.stationsWithPest || []).map((kind) => STATION_KEYS[kind]), pestOnly: true });
const lineKeyOf = (line) => String(line?.service_key ?? line?.serviceKey ?? '');
// An area add-on stays with the service it was added to.
const kindOf = (line, kinds) => (/^area_addon_/.test(lineKeyOf(line)) ? undefined : kinds.find((kind) => new RegExp(kind).test(lineKeyOf(line))));
// The pest visits that open the sheet: a plan, a one-time treatment or a first visit.
const isPestVisit = (line) => /^(pest_(general|control|recurring|onetime|initial)|one_time_pest_control$)/.test(lineKeyOf(line));

/**
 * Each kind of service as a group of its own beside the lead one: the pest visit, else the service added first. A kind on
 * two schedules stays as it was, because the server refuses a second plan of it, and so does anything not listed.
 */
export function splitServiceLines(rows, { kinds, pestOnly }, groupLines) {
  const lead = rows.find(isPestVisit) || (pestOnly ? null : rows.find((line) => kindOf(line, kinds)));
  if (!lead) return groupLines(rows);
  const own = kinds.filter((kind) => kind !== kindOf(lead, kinds))
    .map((kind) => ({ kind, groups: groupLines(rows.filter((line) => kindOf(line, kinds) === kind)) }))
    .filter(({ groups }) => groups.length === 1).map(({ kind, groups: [group] }) => ({ ...group, station: kind }));
  const split = own.map(({ station }) => station);
  const rest = groupLines(rows.filter((line) => !split.includes(kindOf(line, kinds))));
  const first = rest.find(({ lines }) => (pestOnly ? isPestVisit(lines[0]) : lines.includes(lead)));
  return own.length && first ? [...rest.map((group) => ({ ...group, lead: group === first })), ...own] : groupLines(rows);
}

/**
 * One technician for the whole stop. Auto picks for the lead visit among those who may do every service; the others
 * then go to that person, whom Auto would find busy at that time.
 */
export function stationTechnician(group, groups, savedOf) {
  const lead = groups.find((one) => one.lead);
  if (group === lead) {
    return { sameTechnicianServices: groups.filter((one) => one.station).flatMap((one) => one.lines).map((line) => ({ serviceId: line.id || null, serviceName: line.name, name: line.name })) };
  }
  const auto = group.station && lead && savedOf(lead)?.autoAssign;
  if (!auto) return {};
  return auto.technicianId ? { technicianId: auto.technicianId } : { assignmentMode: 'unassigned' };
}

// The visits after the first, one line each: appointments on the same dates share one.
function nextVisitLines(preview, labelOf) {
  const rows = preview.map(({ group, dates }) => [labelOf(group), dates.map((d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })).join(', ')]);
  return rows.every(([, dates]) => dates === rows[0][1]) ? [`Next: ${rows[0][1]}`] : rows.map(([label, dates]) => `${label}: ${dates}`);
}

const lineMinutes = (lines) => lines.reduce((sum, line) => sum + (line.duration ?? line.default_duration_minutes ?? 30), 0);
// The time an appointment holds on the day: the lead visit holds the whole stop, so nobody is booked over the services after it.
const heldMinutes = (group, groups) => lineMinutes(group.lead ? groups.filter((one) => one === group || one.station).flatMap((one) => one.lines) : group.lines);

// One submit group's identity: its cadence plus that cadence's own settings.
function groupKey(group) {
  if (group.station) return `station:${group.station}`;
  if (group.cadence === 'custom') return `custom:${group.intervalDays}`;
  if (group.cadence === 'monthly_nth_weekday') return `nth:${group.nth}:${group.weekday}`;
  // Seasonal groups are split ONE PER LINE, so the cadence alone would
  // collide: after the first POST the second seasonal group's identical key
  // read as already-created and it silently skipped (codex r24 P2). Key on
  // the primary line's identity as well.
  if (group.cadence === 'seasonal_feb_oct') {
    const primary = group.lines?.[0] || {};
    return `seasonal_feb_oct:${primary.lineId || primary.id || primary.serviceKey || primary.name || ''}`;
  }
  return group.cadence;
}

export default function CreateAppointmentModal({ defaultDate, defaultWindowStart, defaultDurationMinutes, defaultTechId, defaultCustomer = null, defaultPropertyId = null, defaultEstimateId = null, defaultInternalNotes = '', defaultAnnualPrepay = false, newCallerBooking = false, requireTimeChoice = false, reminderConfig = null, onClose, onCreated, onChange }) {
  const [modalMode, setModalMode] = useState('appointment');
  const [reminderSubmitting, setReminderSubmitting] = useState(false);
  const closeBlockedRef = useRef(false);
  const requestClose = useCallback(() => {
    if (closeBlockedRef.current) return;
    onClose?.();
  }, [onClose]);
  const dialogRef = useModalFocus(true, requestClose);
  useLockBodyScroll();
  const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
  const searchRef = useRef(null);

  // Tracks cadence-group keys already POSTed during this modal session. If
  // the loop fails partway (e.g. quarterly succeeded, monthly errored), a
  // retry click skips the keys that landed so we don't double-book the
  // customer. Reset on successful close.
  // Value = the committed booking response for that group (null for a recovered
  // duplicate-series outcome, which has no response). The Booked sheet reads the
  // first group's id and estimate flag from here, so they survive retries.
  const createdGroupKeysRef = useRef(new Map());
  // Codex pre-push audit P1 (round 5, PR #4656): committedGroupPricesRef
  // freezes each group's displayed total at the exact moment it commits
  // (see groupStackedPerVisitTotal's own comment) — read FIRST, ahead of
  // the fresh-preview and local-computation fallbacks, so a committed
  // group's own total can never move again for the rest of this session.
  const committedGroupPricesRef = useRef(new Map());
  // Bumped alongside every createdGroupKeysRef.current.add() — a plain ref
  // triggers no re-render, and several useMemo blocks (previewGroupRequests,
  // manualPrepayPlan) and this render's own partialCommitLocked below need
  // something reactive to actually pick the change up.
  const [committedGroupKeysVersion, setCommittedGroupKeysVersion] = useState(0);
  // Codex pre-push audit P1 (round 5, blocked push 10 on PR #4656): "fix
  // by construction, not another per-handler guard" — the earlier state of
  // this file had the raw expression createdGroupKeysRef.current.size > 0
  // checked ad hoc in roughly a dozen different places (the customer-clear
  // button, the appointment-discount picker, two submit-lock predicates,
  // several JSX disabled props...) with the cadence/removal/line-discount handlers
  // missing the check ENTIRELY — a retry then skipped groups purely by the
  // mutable, re-derived groupKey string, so editing an uncommitted line's
  // cadence to match an already-committed group's key could merge it under
  // that key (silently never booked on retry) or repost the committed
  // group. ONE canonical flag now: declared here, at the very top of the
  // component, specifically so every handler defined anywhere below it in
  // this file can read it in its own closure with no ordering concerns,
  // and gates every control that can mutate `services`, its line-level
  // discounts, or the appointment-level discount/cadence/window inputs
  // that feed appointmentSubmitGroups — the entire form is read-only
  // except Retry/Close once anything has committed. Companion fix: the
  // retry/preview-exclusion skip decision itself no longer trusts the
  // mutable groupKey alone either — see committedLineIdsRef below.
  const partialCommitLocked = committedGroupKeysVersion > 0;
  // The immutable half of the same fix: each line's own STABLE lineId
  // (assigned once, at add time, in addServiceFromCatalog/manual-add/
  // estimate-add — never recomputed) recorded here the moment its group
  // commits, alongside committedGroupPricesRef. groupAlreadyCommitted
  // (used by the submit loop and previewGroupRequests, below) treats a
  // group as done when EVERY one of its current lines carries an already-
  // committed lineId — never by matching the group's own re-derived
  // cadence-based key, which is exactly the identity partialCommitLocked's
  // own lock prevents from drifting in normal operation, but this is the
  // line-level backstop for the same invariant regardless.
  const committedLineIdsRef = useRef(new Set());
  const groupAlreadyCommitted = (group) => (
    Array.isArray(group?.lines) && group.lines.length > 0
    && group.lines.every((s) => s?.lineId && committedLineIdsRef.current.has(s.lineId))
  );

  // Customer state
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerResults, setCustomerResults] = useState([]);
  const [customerLoading, setCustomerLoading] = useState(false);
  const [customerSearchError, setCustomerSearchError] = useState('');
  const customerSearchSeqRef = useRef(0);
  const quickAddSubmittingRef = useRef(false);
  const newCallerSubmittingRef = useRef(false);
  // Only treat a default customer as "selected" when it actually resolves to a
  // customer record. The Estimates page passes a placeholder with id = null for
  // a LEAD's quote (no customer yet); that must leave the customer unselected so
  // the operator creates one (prefilled from the quote — see the estimate-load
  // effect) rather than booking against a null id.
  const [selectedCustomer, setSelectedCustomer] = useState(defaultCustomer?.id ? defaultCustomer : null);
  const selectedCustomerIdRef = useRef('');
  const addressSubmitRecheckRef = useRef(null);
  const modalMountedRef = useRef(true);
  const bookingCustomerId = selectedCustomer?.id == null ? '' : String(selectedCustomer.id);
  selectedCustomerIdRef.current = bookingCustomerId;
  useEffect(() => {
    modalMountedRef.current = true;
    return () => {
      modalMountedRef.current = false;
      addressSubmitRecheckRef.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    const customerId = selectedCustomer?.id == null ? '' : String(selectedCustomer.id);
    return () => {
      // A prior customer's response cannot authorize the next submit.
      if (addressSubmitRecheckRef.current?.customerId === customerId) {
        addressSubmitRecheckRef.current.controller.abort();
      }
    };
  }, [selectedCustomer?.id]);
  // Live server quote for a blank-priced one-time mosquito line:
  // { customerId, status: 'loading' | 'ready' | 'error', price } — price is
  // null only on an authoritative 'ready' response for a customer with no
  // usable lot size (catalog fallback applies); 'loading'/'error' must never
  // show a substitute amount or allow submission of an auto line.
  const [mosquitoQuote, setMosquitoQuote] = useState(null);
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [quickAdd, setQuickAdd] = useState(() => ({
    firstName: '', lastName: '', phone: '', email: '', profileLabel: '',
    address: '', city: '', state: 'FL', zip: '',
  }));
  // Address-first best times (owner 2026-10-24, replacing the Dispatch
  // "Find a time" drawer): a NEW caller has no customer
  // record, so the time box searches on the New customer block's address
  // alone. The target is set only when a suggestion is picked (geocoded
  // coordinates), never from half-typed text, and any hand edit to the
  // address lines drops it until the next pick.
  const [quickAddTarget, setQuickAddTarget] = useState(null);
  // GATE_NEW_CALLER_BOOKING: the live calls Book can stamp (null = not loaded
  // yet), the one picked, and the Book request's own state.
  const [newCallerCalls, setNewCallerCalls] = useState(null);
  const [newCallerCallId, setNewCallerCallId] = useState('');
  const [newCallerSubmitting, setNewCallerSubmitting] = useState(false);
  const [newCallerError, setNewCallerError] = useState('');
  // A failed call lookup is not "no live call": Book waits for a lookup that worked.
  const [newCallerCallsFailed, setNewCallerCallsFailed] = useState(false);
  const [newCallerCallsAttempt, setNewCallerCallsAttempt] = useState(0);
  // 409 phone-match conflict from quick-add ({ code, match }) — the admin
  // picks attach / duplicate / separate account and we resubmit with the flag.
  const [quickAddConflict, setQuickAddConflict] = useState(null);
  // In-flight guard: a double-click on a confirm action must not pass the
  // same confirmation twice and insert two profiles.
  const [quickAddSubmitting, setQuickAddSubmitting] = useState(false);
  // Phone match (owner 2026-10-24): the New customer block's
  // phone is looked up once it has ten digits, and each customer already on
  // that number is offered with one tap. Never an automatic pick: a household
  // often shares one phone across two customers or two homes.
  const [quickAddPhoneMatches, setQuickAddPhoneMatches] = useState({ digits: '', customers: [] });
  const phoneMatchSeqRef = useRef(0);
  // One Save books a new caller. Save creates the customer first
  // and parks here ({ customerId, totalAtSave }) until the form has settled on
  // that customer; then the same Save continues into the booking, once.
  const [pendingQuickAddSave, setPendingQuickAddSave] = useState(null);
  const [quickAddSaveNotice, setQuickAddSaveNotice] = useState('');
  const dateSectionRef = useRef(null);
  // Service-address picker for a multi-property customer. `bookingProperties`
  // is the customer's active customer_properties list; the picker renders
  // only when there is a real choice (2+ properties). Otherwise the server's sole-property anchor
  // applies exactly as before. `propertyRefresh` re-reads the list after a
  // quick-add "Attach as additional property" on the same customer.
  const [bookingProperties, setBookingProperties] = useState([]);
  const [bookingPropertyState, setBookingPropertyState] = useState('idle'); // idle | loading | ready | hidden | error
  const [selectedPropertyId, setSelectedPropertyId] = useState('');
  const [propertyRefresh, setPropertyRefresh] = useState(0);
  // Wait for the selected customer's advisory address card before enabling
  // submit, so a slow warning cannot arrive just after booking.
  // The address ask is derived from a call and read from /admin/triage, an
  // owner-only route (technician allow-list, 2026-10-02): a technician login
  // neither looks it up nor re-checks it at submit.
  const canReadAddressAsk = !useIsTechnicianLogin();
  const propertyPickerActive = bookingPropertyState === 'ready';
  // Asked once the saved homes have settled, for the home this visit is booked at.
  const addressAskPropertyId = propertyPickerActive ? selectedPropertyId : '';
  const { addressAsk, addressAskPending, setAddressAsk } = useAddressAskLookup({
    customerId: canReadAddressAsk && !['idle', 'loading'].includes(bookingPropertyState) ? selectedCustomer?.id : null,
    propertyId: addressAskPropertyId,
  });
  const addressAskNoticeRef = useRef(null);
  // The saved homes and the box are read again once it is settled; the visit stays at the home it was at.
  const settledPropertyRef = useRef(null);
  const onAddressSettled = () => { settledPropertyRef.current = selectedPropertyId; setPropertyRefresh((n) => n + 1); };
  const selectedBookingProperty = propertyPickerActive
    ? bookingProperties.find((p) => String(p.id) === String(selectedPropertyId)) || null
    : null;
  // The customer card shows the main home, so another home's new address does not go there.
  const onAddressChanged = (address) => {
    if (!selectedBookingProperty || selectedBookingProperty.is_primary) setSelectedCustomer((c) => ({ ...c, address: formatPickedAddress(address), city: address.city }));
    resetAddressDerivedState();
  };
  // A pending confirmation is only valid for the phone/address it was shown
  // for — editing either invalidates it.
  const setQuickAddField = (k, v) => {
    if (['phone', 'address', 'city', 'state', 'zip'].includes(k)) setQuickAddConflict(null);
    if (['address', 'city', 'state', 'zip'].includes(k)) setQuickAddTarget(null);
    setQuickAdd((q) => ({ ...q, [k]: v }));
  };

  // Service state — mirrors ServiceLibraryPage's approach: ask the Service
  // Library endpoint directly, render what it returns. No local fallback
  // list, no client-side denylist. If the operator can see it in Service
  // Library, they can book it here.
  //
  // Multi-service: services[0] is the primary (drives service_id /
  // serviceType on the parent appointment); services[1..] are persisted as
  // scheduled_service_addons rows. Each row carries its own price so
  // Virginia can quote a quarterly pest + rodent station combo without
  // hand-math.
  const [services, setServices] = useState([]);
  const [serviceSearch, setServiceSearch] = useState('');
  const [serviceResults, setServiceResults] = useState([]);
  const [serviceLoading, setServiceLoading] = useState(false);
  const [addingService, setAddingService] = useState(false);
  const [scheduleEstimates, setScheduleEstimates] = useState([]);
  const [scheduleEstimatesLoading, setScheduleEstimatesLoading] = useState(false);
  const [scheduleEstimateError, setScheduleEstimateError] = useState('');
  const [linkedEstimate, setLinkedEstimate] = useLinkedEstimate(setServices);
  const autoAppliedScheduleEstimateRef = useRef(null);
  const autoLinkedOpenQuoteRef = useRef(null);

  // Debounced Service Library search (picker mode drops hidden-description noise and ranks title matches first).
  useEffect(() => {
    const q = cleanSearchInput(serviceSearch);
    setServiceResults([]);
    if (!q) { setServiceLoading(false); return; }
    setServiceLoading(true);
    // A response belongs to the customer + query that asked for it (codex
    // r27): once either changes, the superseded request's response is
    // dropped instead of overwriting the current customer's results.
    let superseded = false;
    const handle = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        params.set('search', q);
        params.set('is_active', 'true');
        params.set('picker', '1');
        // Hide retired-for-sale rows (quarterly T&S, retired 2026-09-24);
        // a customer who already has visits on one (the grandfathered plan) still
        // sees it for a catch-up visit.
        params.set('sellable', 'true');
        if (selectedCustomer?.id) params.set('sellable_customer_id', selectedCustomer.id);
        params.set('limit', '50');
        const r = await adminFetch(`/admin/services?${params}`);
        if (superseded) return;
        const rawServices = r.services || [];
        const stdLawnRow = rawServices.find((s) => s.service_key === 'lawn_care_recurring');
        if (stdLawnRow) setLawnStandardRetired(stdLawnRow.retired_for_sale === true);
        setServiceResults(rawServices.map((s) => ({
          id: s.id,
          service_key: s.service_key,
          name: s.name,
          category: s.category,
          billing_type: s.billing_type,
          frequency: s.frequency,
          visits_per_year: s.visits_per_year,
          duration: s.default_duration_minutes,
          priceMin: s.price_range_min ?? s.base_price,
          priceMax: s.price_range_max ?? s.base_price,
          base_price: s.base_price,
          default_duration_minutes: s.default_duration_minutes,
          retiredForSale: s.retired_for_sale === true,
        })));
      } catch {
        if (!superseded) setServiceResults(null); // null = the search failed
      } finally {
        if (!superseded) setServiceLoading(false);
      }
    }, 200);
    return () => { superseded = true; clearTimeout(handle); };
  }, [serviceSearch, selectedCustomer?.id]);

  // A retired-for-sale line (quarterly T&S) is only offered because the
  // selected customer is already on that plan — it must not carry over to a
  // different customer. The server refuses it too (RETIRED_SERVICE_NOT_SELLABLE).
  // lineIsRetiredSale reads search-result AND quote-derived lines (codex r35).
  const retiredLinesCustomerRef = useRef(selectedCustomer?.id || null);
  useEffect(() => {
    const customerId = selectedCustomer?.id || null;
    if (retiredLinesCustomerRef.current === customerId) return;
    retiredLinesCustomerRef.current = customerId;
    // An ACCEPTED quote that stays pinned through this switch (a lead quote
    // with no owner yet, e.g. its customer being quick-added, or one owned by
    // the new customer) vouches for its own retired lines on the server
    // (retiredSaleKeysVouchedByAcceptedEstimate), so they stay. A quote owned
    // by another customer is unlinked, lines and all, by the estimate effect
    // below (codex r2 on #4855).
    const keptQuote = defaultEstimateId && linkedEstimate?.status === 'accepted'
      && (!linkedEstimate.customerId || String(linkedEstimate.customerId) === String(customerId || ''))
      ? String(linkedEstimate.id)
      : null;
    const drops = (line) => lineIsRetiredSale(line) && !(keptQuote && String(line.sourceEstimateId ?? '') === keptQuote);
    setServices((arr) => (arr.some(drops) ? arr.filter((line) => !drops(line)) : arr));
    // The previous customer's search results (a retired row among them) are
    // not offered to the next one while their own search is in flight.
    setServiceResults([]);
  }, [selectedCustomer?.id]);

  // True once a best-time chip filled the time/tech —
  // that pair was scored at ONE address and is dropped on a property/customer switch.
  const appliedSuggestionRef = useRef(false);
  const resetAddressDerivedState = () => {
    if (appliedSuggestionRef.current) {
      // The adopted technician/time was a detour scored at the previous
      // address; back to auto-assign so the save re-evaluates at this one.
      appliedSuggestionRef.current = false;
      setTechMode('auto');
      setTechId('');
    }
  };

  const prevCustomerIdForSwitchRef = useRef(selectedCustomer?.id || null);
  useEffect(() => {
    const customerId = selectedCustomer?.id;
    const prevCustomerId = prevCustomerIdForSwitchRef.current;
    prevCustomerIdForSwitchRef.current = customerId || null;
    // When booking a SPECIFIC estimate (defaultEstimateId), the estimate — not
    // the customer — is the anchor. The lead-estimate flow creates the customer
    // mid-modal (quick-add), which re-runs this effect; clearing the link there
    // would drop the quote from the booking. So only reset the link when we're
    // NOT pinned to a default estimate.
    if (!defaultEstimateId) {
      setLinkedEstimate(null);
      autoAppliedScheduleEstimateRef.current = null;
      // P1-1: Switching from Customer A to Customer B (or clearing Customer A)
      // must drop Customer A's estimate/property-derived lines and address-scored
      // tech so Customer B's own accepted quote can auto-apply cleanly without
      // inheriting Customer A's quoted lines or route detour.
      if (prevCustomerId && String(prevCustomerId) !== String(customerId || '')) {
        setServices(stripSwitchedCustomerLines);
        resetAddressDerivedState();
      }
    } else if (linkedEstimate?.customerId && customerId && String(linkedEstimate.customerId) !== String(customerId)) {
      // ...but a pinned quote OWNED by a different customer cannot ride this
      // one: the server refuses it ("Linked estimate belongs to a different
      // customer"). Unlink it and drop the lines it filled; an unowned lead
      // quote (customerId null) stays pinned (codex r1 on #4855).
      const staleId = String(linkedEstimate.id);
      setLinkedEstimate(null);
      setServices((arr) => arr.filter((line) => String(line.sourceEstimateId ?? '') !== staleId));
    }
    setScheduleEstimates([]);
    setScheduleEstimateError('');
    let cancelled = false;
    setScheduleEstimatesLoading(true);
    (async () => {
      let list = [];
      if (customerId) {
        const r = await adminFetch(`/admin/customers/${customerId}/schedule-estimates`);
        list = Array.isArray(r.estimates) ? r.estimates : [];
      }
      // Ensure the estimate we were opened to book is present even when the
      // selected customer doesn't own it yet — a lead's quote (customer_id NULL)
      // scheduled before the lead is converted. schedule-source needs no
      // customer and also hands back the quote's contact so we can stage the
      // customer the operator still has to create.
      if (defaultEstimateId && !list.some((e) => String(e.id) === String(defaultEstimateId))) {
        try {
          const r = await adminFetch(`/admin/estimates/${defaultEstimateId}/schedule-source`);
          // schedule-source reports the owner beside the estimate. A quote
          // owned by a DIFFERENT customer than the one selected is not
          // offered at all: the switch above unlinked it, and listing it
          // again would let the auto-apply relink it (codex r1 on #4855).
          const ownerId = r?.estimate ? (r.estimate.customerId ?? r.customerId ?? null) : null;
          const ownedByOther = !!(ownerId && customerId && String(ownerId) !== String(customerId));
          if (r?.estimate && !ownedByOther) {
            list = [{ ...r.estimate, customerId: ownerId }, ...list];
            const c = r.contact || {};
            // Only stage a new customer to create when the quote is genuinely
            // unowned (r.customerId === null — a lead/standalone estimate). If it
            // already belongs to a customer, never prefill quick-add: that would
            // create a duplicate. (Current callers always pass an owned quote's
            // customer as defaultCustomer, so this is a guard, not a path.)
            if (!cancelled && !customerId && !r.customerId && (c.firstName || c.phone || c.email)) {
              setQuickAdd((prev) => ({
                ...prev,
                firstName: prev.firstName || c.firstName || '',
                lastName: prev.lastName || c.lastName || '',
                phone: prev.phone || c.phone || '',
                email: prev.email || c.email || '',
                address: prev.address || c.address || '',
              }));
              setShowQuickAdd(true);
            }
          }
        } catch { /* schedule-source is best-effort — fall back to manual entry */ }
      }
      return list;
    })()
      .then((list) => { if (!cancelled) setScheduleEstimates(list); })
      .catch((e) => {
        if (cancelled) return;
        setScheduleEstimateError(e.message || 'Could not load estimates');
        setScheduleEstimates([]);
      })
      .finally(() => {
        if (!cancelled) setScheduleEstimatesLoading(false);
      });
    return () => { cancelled = true; };
    // Deliberately keyed on the customer and default estimate only.
  }, [selectedCustomer?.id, defaultEstimateId]);

  useEffect(() => {
    const customerId = selectedCustomer?.id;
    setBookingProperties([]);
    setSelectedPropertyId('');
    if (!customerId) { setBookingPropertyState('idle'); return undefined; }
    let cancelled = false;
    setBookingPropertyState('loading');
    adminFetch(`/admin/customers/${customerId}/properties?context=appointment_address`)
      .then((data) => {
        if (cancelled) return;
        const all = Array.isArray(data?.properties) ? data.properties : [];
        const complete = bookableProperties(all);
        setBookingProperties(all);
        // 2+ ACTIVE rows is the choice; the default is the primary when it is
        // complete, else the first complete row (an incomplete legacy primary
        // must not hide a bookable secondary — the server's sole-property
        // anchor sees both rows and would fall back to the profile address).
        if (all.length > 1 && complete.length > 0) {
          // Same invalidation as applyBookingProperty: a suggestion applied
          // before this list arrived was scored at the primary, and the
          // default here may be a complete SECONDARY.
          resetAddressDerivedState();
          const preferredProp = defaultPropertyId && String(selectedCustomer?.id) === String(defaultCustomer?.id) ? defaultPropertyId : null;
          setSelectedPropertyId(defaultBookingPropertyId(complete, settledPropertyRef.current || preferredProp));
          settledPropertyRef.current = null;
          setBookingPropertyState('ready');
        } else {
          setBookingPropertyState('hidden');
        }
      })
      .catch(() => { if (!cancelled) setBookingPropertyState('error'); });
    return () => { cancelled = true; };
  }, [selectedCustomer?.id, propertyRefresh]);

  // Opened to book a quote that was priced for one specific property: land the
  // picker on that property so the estimate stays selectable.
  // EVERY property change — the operator's pick or the estimate-driven
  // switch below — goes through here: slot suggestions were scored at the
  // previous address, so drop what was applied from them.
  const applyBookingProperty = (propertyId) => {
    if (String(propertyId) === String(selectedPropertyId)) return false;
    // After a partial split save (one cadence group committed, a later one
    // failed) the retry posts only the remaining groups — changing the
    // address now would split one booking across two properties.
    if (partialCommitLocked) return false;
    setSelectedPropertyId(String(propertyId));
    resetAddressDerivedState();
    return true;
  };

  useEffect(() => {
    if (!propertyPickerActive || !linkedEstimate?.propertyId) return;
    const match = bookingProperties.find((p) => String(p.id) === String(linkedEstimate.propertyId));
    // Never land the picker on a row the server would refuse (incomplete
    // address → 422 on every save); the note under the picker says why.
    if (match && isBookableProperty(match)) applyBookingProperty(match.id);
    // Runs when the link or the picker readiness changes — never on the
    // operator's own picker change (that path clears a mismatched link).
  }, [propertyPickerActive, linkedEstimate?.propertyId]);

  const chooseBookingProperty = (propertyId) => {
    if (!applyBookingProperty(propertyId)) return;
    // A quote priced for another property cannot ride this booking — drop the
    // link AND the lines it filled (they carry sourceEstimateId), otherwise
    // the submit would book the other property at the quote's prices as a
    // manual appointment and skip the server's mismatch check.
    if (linkedEstimate?.propertyId && String(linkedEstimate.propertyId) !== String(propertyId)) {
      setLinkedEstimate(null);
    }
    // Lines keep their sourcePropertyId after "No estimate" unlinks the quote,
    // so lines priced for another property go regardless of the link state;
    // address-agnostic quote lines and manual lines stay.
    setServices((arr) => arr.filter((line) => !line.sourcePropertyId || String(line.sourcePropertyId) === String(propertyId)));
  };

  // Property list failed to load: a property-scoped quote (or its lines) can
  // no longer be matched to the address being booked, and booking without
  // propertyId would skip the server's mismatch check — drop them.
  useEffect(() => {
    if (bookingPropertyState !== 'error') return;
    if (linkedEstimate?.propertyId) setLinkedEstimate(null);
    setServices((arr) => arr.filter((line) => !line.sourcePropertyId));
  }, [bookingPropertyState, linkedEstimate?.propertyId]);
  // Memoized: it is a dependency of the auto-apply effect below, so a fresh
  // array every render would re-run that effect on every keystroke.
  const visibleScheduleEstimates = useMemo(
    () => ((bookingPropertyState === 'error' || bookingPropertyState === 'loading')
      // Addresses unknown (failed) or not yet known (loading) → a
      // property-scoped quote cannot be matched to the address being booked,
      // and auto-applying one while the list loads would let network order
      // decide the address. Only address-agnostic quotes are offered until
      // the property state resolves; the ready state then filters normally.
      ? scheduleEstimates.filter((e) => !e?.propertyId)
      : filterScheduleEstimatesForProperty(scheduleEstimates, propertyPickerActive ? selectedPropertyId : '')),
    [scheduleEstimates, propertyPickerActive, selectedPropertyId, bookingPropertyState],
  );

  // The customer's one open quote for the address being booked, once the address has settled.
  const openQuoteForAddress = () => openEstimateLinkNotice({
    estimates: visibleScheduleEstimates, customerId: selectedCustomer?.id, bookingPropertyState, bookingProperties, selectedPropertyId,
  });

  // Date/Time/Tech state — default to today + next clean hour in America/New_York (P2)
  const { defaultDate: _defaultDate, hhmm: _hhmm } = defaultAppointmentClockET();
  const [apptDate, setApptDate] = useState(defaultDate || _defaultDate);
  const [windowStart, setWindowStartValue] = useState(normalizeHourTime(defaultWindowStart || _hhmm, _hhmm));
  // requireTimeChoice (a message or held call with no agreed start): the form
  // has no agreed time to open on, so the person must pick one before it can be saved. Every
  // way of setting the time (the selector, a suggested slot) counts as that choice.
  const [timeChosen, setTimeChosen] = useState(!requireTimeChoice);
  // The office can mark "Customer asked for this time".
  const [customerAskedTime, setCustomerAskedTime] = useState(false);
  const setWindowStart = (value) => { setWindowStartValue(value); setTimeChosen(true); };
  const [techMode, setTechMode] = useState(defaultTechId ? 'choose' : 'auto');
  const [techId, setTechId] = useState(defaultTechId || '');
  const [techs, setTechs] = useState([]);
  const [skipWeekends, setSkipWeekends] = useState(false);
  const [weekendShift, setWeekendShift] = useState('forward'); // 'forward' (Mon) | 'back' (Fri)
  // Fixed-count recurring: '' (default) means ongoing/auto-extend; any
  // integer >= 2 caps the series at that many visits. Applies to every
  // recurring cadence group on this appointment, matching the prior
  // single-form-level count semantics.
  const [recurringCount, setRecurringCount] = useState('');
  const [collectPrepay, setCollectPrepay] = useState(false);
  const [prepayMethod, setPrepayMethod] = useState('cash');
  const [prepayNote, setPrepayNote] = useState('');
  // Bill the LINKED estimate as annual prepay on book: the accept-on-book
  // passes billingTerm='prepay_annual', so the same booking that schedules the
  // visit also creates the pending annual prepay invoice + renewal term (one
  // step instead of the Annual Prepay button + Schedule dance). Distinct from
  // collectPrepay (cash/card in person) — mutually exclusive with it.
  const [billAsAnnualPrepay, setBillAsAnnualPrepay] = useState(false);
  // A stale prepay choice must not survive switching or clearing the linked
  // quote — the option is quote-specific (eligibility + invoice amount).
  const linkedEstimateIdForPrepay = linkedEstimate?.id ?? null;
  useEffect(() => {
    const preselect = preselectAnnualPrepay({ preferAnnualPrepay: defaultAnnualPrepay, linkedEstimate });
    setBillAsAnnualPrepay(preselect);
    // Annual prepay and "collect prepayment in person" are mutually exclusive.
    if (preselect) setCollectPrepay(false);
  }, [linkedEstimateIdForPrepay]);
  // Annual prepay on a MANUAL booking — the phone-"yes" case with no quote
  // behind it, where billAsAnnualPrepay above has nothing to price. Every
  // number comes from the server preview
  // (/admin/schedule/annual-prepay-preview); the modal NEVER composes an
  // amount, and the mint posts the preview's own mintPayload back. Also
  // mutually exclusive with collectPrepay (that one records cash taken in
  // person; this one invoices the year).
  const [billAsManualPrepay, setBillAsManualPrepay] = useState(false);
  const [manualPrepay, setManualPrepay] = useState(null);
  const [manualPrepayLoading, setManualPrepayLoading] = useState(false);
  // The lane ships dark (GATE_PREPAY_ON_BOOK). Hidden until the probe says
  // it's live — and hidden on probe failure — because an offered Billing
  // control whose preview 404s would read as a prepay the office sold.
  const [prepayOnBookAvailable, setPrepayOnBookAvailable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    adminFetch('/admin/schedule/annual-prepay-availability')
      .then(r => { if (!cancelled) setPrepayOnBookAvailable(!!r?.enabled); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const [discountPresets, setDiscountPresets] = useState([]);
  // Catalog readiness, tracked apart from an authoritative empty list
  // (Codex #4944 r1 P1): the WaveGuard tier auto-fill reads this catalog,
  // so a Silver+ recurring booking must not save at full price while it is
  // still loading or after its fetch failed. Retried via discountCatalogAttempt.
  const [discountCatalogStatus, setDiscountCatalogStatus] = useState('loading');
  const [discountCatalogAttempt, setDiscountCatalogAttempt] = useState(0);
  const [lineDiscountQueries, setLineDiscountQueries] = useState({});
  const [lineDiscountOpenIdx, setLineDiscountOpenIdx] = useState(null);
  // Appointment-level discount slot, on top of each line's own slot — always
  // scoped by the chosen preset's OWN catalog service_key_filter /
  // service_category_filter (no operator override; see the PR body's "Not
  // in this slice"). Behind the deploy-wide release gate; fails closed to
  // the pre-lane modal.
  //
  // `known` distinguishes "confirmed off" from "the probe failed/hasn't
  // resolved" — an unconfirmed answer must not let a stacked save through
  // computing math the server (whose gate read is independent and always
  // authoritative) might apply differently. See stackingSaveBlocked below,
  // used only once a second discount is actually selected — a plain
  // single-discount save stays byte-identical to main either way.
  const { enabled: stackingEnabled, known: stackingKnown, retry: retryStackingProbe } = useDiscountStackingState();
  const [appointmentDiscountState, setAppointmentDiscount] = useState(null);
  const [showAppointmentDiscount, setShowAppointmentDiscount] = useState(false);
  const [percentExcludedKeys, setPercentExcludedKeys] = useState(null);
  const [percentExclusionsAttempt, setPercentExclusionsAttempt] = useState(0);
  // Codex pre-push audit P1 (round 3): the gate CONFIRMED at the moment a
  // discount was picked, frozen here — the picker can only ever be reached
  // while stackingEnabled reads true, but useDiscountStackingState keeps
  // polling in the BACKGROUND afterward and can flip stackingEnabled to
  // false while the modal stays open with a discount already selected. Ap-
  // pointmentDiscount below used to read the LIVE stackingEnabled directly,
  // so that flip silently reverted the preview AND the eventual POST to
  // full price — the operator sees no warning and the customer is charged
  // MORE than what was shown. This snapshot only ever changes via an
  // explicit operator Retry (retryAppointmentDiscountGate below), never on
  // its own, so a background flip can only ever BLOCK Save (via
  // appointmentDiscountGateDrifted), never silently reshape what is shown
  // or sent.
  const [appointmentDiscountGateSnapshot, setAppointmentDiscountGateSnapshot] = useState(null);
  // Codex review round 2 P0: once a group's POST actually carries the
  // appointment discount and succeeds, this locks to THAT group's own key
  // -- every later render (including a retry after a DIFFERENT group
  // fails) resolves the discount against this committed identity instead
  // of re-running resolveAppointmentDiscountGroup, which an unscoped
  // discount (no service_key_filter/service_category_filter -- always
  // list[0]) would silently retarget to a NEW group after the operator
  // removes the originally-targeted service or edits a cadence. Without
  // this, a partial-save retry could post the SAME credit a second time
  // against the group that just became "first". Never reset except by a
  // fresh pick/clear (pickAppointmentDiscount) or the whole-submit-session
  // reset alongside createdGroupKeysRef.
  const appointmentDiscountCommittedGroupKeyRef = useRef(null);
  // The discount stays visible in the preview and the POST as long as it is
  // selected — the live gate no longer decides this directly; only an
  // explicit Retry can change appointmentDiscountGateSnapshot, so a
  // background poll flip can never silently null this out from under an
  // active selection. Codex pre-push audit P1 (round 5): checked against
  // `!== null`, matching appointmentDiscountCompound below — a plain
  // truthy check treats a snapshot of `false` (confirmed OFF) exactly like
  // `null` (never frozen), which reopened the silent-drop class this whole
  // mechanism exists to prevent via a re-pick made WHILE a drift banner is
  // showing (pickAppointmentDiscount freezes the snapshot to the then-LIVE,
  // still-drifted value). The `<select>` below is now also disabled for
  // the whole discountSaveBlockedReason window, so that specific re-pick
  // path can no longer happen at all — this check is the second,
  // independent layer, not the only one.
  const appointmentDiscount = appointmentDiscountState && appointmentDiscountGateSnapshot !== null
    ? appointmentDiscountState
    : null;
  // Which "compound" regime to preview/stack under: the FROZEN gate a
  // selected discount was picked against, or the live gate when nothing is
  // selected (no drift to protect against in that case).
  const appointmentDiscountCompound = appointmentDiscountState && appointmentDiscountGateSnapshot !== null
    ? appointmentDiscountGateSnapshot
    : stackingEnabled;
  // A discount is selected, the gate is CONFIRMED (known), and its current
  // live value disagrees with the value frozen at selection time — the
  // background poll moved under the operator's feet, in EITHER direction.
  // Save must block until this is explicitly reconciled (never silently).
  //
  // GitHub review round 4 P1 (PR #4656, :3513) follow-up: once the
  // discount's OWN group has already committed, retryAppointmentDiscountGate
  // deliberately stops updating appointmentDiscountGateSnapshot (its own
  // comment explains why — the committed group's displayed total must stay
  // priced under the regime it actually saved under). A drift banner whose
  // only job was to gate a Retry that would otherwise re-price that saved
  // group is no longer needed once there is nothing left it could
  // mis-price: the commit-lock (appointmentDiscountCommittedGroupKeyRef)
  // already prevents this discount from ever being re-picked or re-posted,
  // so once the own group commits, a later live-gate drift is inert for
  // THIS discount and must not go on blocking the remaining groups' own
  // saves behind a Retry that would no longer change anything.
  const appointmentDiscountGateDrifted = !!appointmentDiscountState
    && appointmentDiscountGateSnapshot !== null
    && stackingKnown
    && stackingEnabled !== appointmentDiscountGateSnapshot
    && appointmentDiscountCommittedGroupKeyRef.current === null;
  // Booster-months dropdown (owner request 2026-08-02): which service line's
  // month checklist is open. One open at a time, like the discount popover.
  // Keyed by STABLE lineId, never array index (Codex #3173 r2): removing an
  // earlier service reindexes the array, and an index-keyed open menu would
  // jump lines and assign boosters to the wrong series.
  const [boosterOpenKey, setBoosterOpenKey] = useState(null);

  // Lines the operator explicitly took the auto-preselected tier discount
  // off of (or replaced) — keyed by the line's own stable lineId, never
  // re-offered it for THIS line until the customer changes (the effect
  // below resets this on a new selectedCustomer.id). Cleared by
  // clearLineDiscount only when the discount it's removing was itself
  // auto-applied — an operator clearing their OWN manual pick never touches
  // this set, so a fresh auto pick can still reach an empty line later.
  const [autoTierDismissed, setAutoTierDismissed] = useState({});

  const lineDiscountPresets = useMemo(() => {
    return discountPresets.filter((d) => (
      d.is_active
      && d.show_in_invoices
    ));
  }, [discountPresets]);

  // Notes & Confirm state
  const [customerNotes, setCustomerNotes] = useState('');
  const [internalNotes, setInternalNotes] = useState(defaultInternalNotes || ''); const [onSiteContact, setOnSiteContact] = useState({ name: '', phone: '', role: '', autoText: false });
  const [sendSms, setSendSms] = useState(true);
  // Secure-card / Auto Pay setup text — OFF by default (owner call): the
  // office opts in per booking; server-side policy (payer exemption,
  // saved-card auto-secure, one-text-ever) still governs the actual send.
  // The checkbox only renders while the lane is actually live (env gate +
  // active SMS template) — offering it while the lane is dark would
  // silently no-op and read as a sent link (Codex #2921 P2). Fetch
  // failure keeps it hidden for the same reason.
  const [sendCardLink, setSendCardLink] = useState(false);
  const [cardLinkAvailable, setCardLinkAvailable] = useState(false);
  // Book at the Table (GATE_IN_PERSON_CARD, owner 2026-11-02): the availability
  // read also says `inPerson` while that gate is on. Then the checkbox below
  // becomes a three-way "Card for Auto Pay" choice; `cardHere` is the
  // "Customer saves it here, now" pick. "Text them the link" is exactly
  // today's sendCardLink, so firstGroupSendFlags is untouched. Off or a failed
  // read keeps today's checkbox.
  const [inPersonAvailable, setInPersonAvailable] = useState(false); const [onsiteAutoTextsEnabled, setOnsiteAutoTextsEnabled] = useState(false);
  const [cardHere, setCardHere] = useState(false);
  // The services this form books as appointments of their own (GATE_BOOK_EACH_SERVICE, GATE_FINISH_PEST_AND_TERMITE / _BAIT).
  const [ownVisits, setOwnVisits] = useState(() => ownVisitKinds());
  // Set after a "here, now" booking saves: the Booked sheet replaces the form.
  const [bookedSheet, setBookedSheet] = useState(null);
  useEffect(() => {
    let cancelled = false;
    adminFetch('/admin/schedule/card-request-availability')
      .then(r => {
        if (cancelled) return;
        setCardLinkAvailable(!!r?.enabled);
        setInPersonAvailable(!!r?.enabled && r?.inPerson === true); setOnsiteAutoTextsEnabled(r?.onsiteContactAutoTextsEnabled === true);
        setOwnVisits(ownVisitKinds(r));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  // "Customer's words" on a pest/lawn re-service.
  // A failed fetch hides the section. Probed only once a re-service line is on the form.
  const [customerWords, setCustomerWords] = useState('');
  const [usedSuggestion, setUsedSuggestion] = useState(null);
  const [reserviceRequestProbe, setReserviceRequestProbe] = useState({ customerId: '', loaded: false, suggestion: null });
  const hasReServiceLine = services.some(isOfficeRequestLine);
  const reserviceProbeCustomerId = hasReServiceLine && selectedCustomer?.id != null ? String(selectedCustomer.id) : '';
  useEffect(() => {
    if (!reserviceProbeCustomerId) return undefined;
    let cancelled = false;
    adminFetch(`/admin/schedule/reservice-request-suggestion?customerId=${encodeURIComponent(reserviceProbeCustomerId)}`)
      .then((r) => {
        if (cancelled) return;
        // An older server (after a rollback) answers {enabled:false} and ignores the saved words: show no box then.
        setReserviceRequestProbe({ customerId: reserviceProbeCustomerId, loaded: r?.enabled !== false, suggestion: r?.suggestion || null });
      })
      .catch(() => {
        if (!cancelled) setReserviceRequestProbe({ customerId: reserviceProbeCustomerId, loaded: false, suggestion: null });
      });
    return () => { cancelled = true; };
  }, [reserviceProbeCustomerId]);
  // A different customer's suggestion or words never carry over.
  useEffect(() => { setCustomerWords(''); setUsedSuggestion(null); }, [reserviceProbeCustomerId]);
  // "Canceled on a call": the chosen customer's latest call, when it was a cancellation.
  // A warning only. A failed fetch shows nothing. It runs for every chosen customer, so a fetch
  // that throws synchronously is turned into that same quiet failure.
  const cancelProbeCustomerId = selectedCustomer?.id != null ? String(selectedCustomer.id) : '';
  const [cancelCallProbe, setCancelCallProbe] = useState({ customerId: '', call: null });
  useEffect(() => {
    if (!cancelProbeCustomerId) return undefined;
    let cancelled = false;
    Promise.resolve()
      .then(() => adminFetch(`/admin/schedule/cancel-call-notice?customerId=${encodeURIComponent(cancelProbeCustomerId)}`))
      .then((r) => {
        if (!cancelled) setCancelCallProbe({ customerId: cancelProbeCustomerId, call: r?.call || null });
      })
      .catch(() => {
        if (!cancelled) setCancelCallProbe({ customerId: cancelProbeCustomerId, call: null });
      });
    return () => { cancelled = true; };
  }, [cancelProbeCustomerId]);
  const cancelCallNotice = cancelCallProbe.customerId === cancelProbeCustomerId ? cancelCallProbe.call : null;
  const reserviceRequestActive = !!reserviceProbeCustomerId
    && reserviceRequestProbe.customerId === reserviceProbeCustomerId
    && reserviceRequestProbe.loaded;
  const [saving, setSaving] = useState(false);
  // State updates are async — two clicks in one tick both saw saving=false
  // during the awaited re-quote and booked twice; the ref is synchronous.
  const submittingRef = useRef(false);
  const [toast, setToast] = useState('');
  const { askPrepay, notify, dialog, error: bookingError, clearError, showFailure } = useBookingDialogs(bookingCustomerId, selectedPropertyId);
  const discountEntry = useDiscountEntry({
    lines: services, presets: discountPresets, customerId: bookingCustomerId,
    propertyId: selectedPropertyId, stackingEnabled, stackingKnown,
  });
  const toastRef = useRef(null);
  const [addressAskHoldVersion, setAddressAskHoldVersion] = useState(0);
  useEffect(() => {
    if (!addressAskHoldVersion) return undefined;
    const frame = requestAnimationFrame(() => {
      const target = addressAsk ? addressAskNoticeRef.current : toastRef.current;
      target?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [addressAskHoldVersion, addressAsk]);
  const [duplicateConflict, setDuplicateConflict] = useState(null);
  const [separateProgramReason, setSeparateProgramReason] = useState('');
  const duplicateConflictRef = useRef(null);
  const submitLockRef = useRef(false);
  // Phone-agent double-booking guard: mirrors duplicateConflict/
  // duplicateConflictRef above. callBookingDuplicateOverrideRef maps the ONE
  // group key a "Book another anyway" click targets to the visit ids its box
  // listed (the server honors the override only for exactly those) — set
  // right before that retry's handleSubmit() call and consumed (read +
  // reset) at the very start of the next submitAppointments run, so it can
  // never apply to a later, unrelated submit.
  const [callBookingConflict, setCallBookingConflict] = useState(null);
  const callBookingConflictRef = useRef(null);
  const callBookingDuplicateOverrideRef = useRef(new Map());
  useEffect(() => {
    if (duplicateConflict) duplicateConflictRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [duplicateConflict]);
  useEffect(() => {
    if (callBookingConflict) callBookingConflictRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [callBookingConflict]);
  useEffect(() => {
    setDuplicateConflict(null);
    setSeparateProgramReason('');
    setCallBookingConflict(null);
  }, [selectedCustomer?.id, selectedPropertyId, services]);
  // The phone agent's visit was matched to THIS date (±1 day): a new date is
  // a new check, so the stale box never offers "Book another anyway" for it.
  useEffect(() => {
    setCallBookingConflict(null);
  }, [apptDate]);

  // Per-line helpers. Each entry in `services` carries its own `price`
  // string (so an operator can override goodwill / loyalty pricing on one
  // line without touching the others) and its own `cadence` + `intervalDays`
  // so quarterly pest + monthly lawn can live on the same form. The
  // summed total drives the discount base and the totals strip.
  // Codex pre-push audit P1 (round 5, blocked push 10 on PR #4656): every
  // handler below that mutates `services` (the sole input to
  // appointmentSubmitGroups) is a no-op once partialCommitLocked — see
  // that const's own comment at the top of the component. This is the
  // "grouping edit" surface the fix targets: cadence/interval/nth/weekday/
  // booster edits, price edits, line removal, and adding a new line all
  // reshape appointmentSubmitGroups, which is exactly what let an
  // uncommitted line get silently merged under an already-committed key.
  const updateServicePrice = (idx, val) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, price: val } : s)));
  };
  const updateServiceCadence = (idx, val) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, cadence: val } : s)));
  };
  const updateServiceInterval = (idx, val) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, intervalDays: val } : s)));
  };
  const updateServiceNth = (idx, val) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, nth: val } : s)));
  };
  const updateServiceWeekday = (idx, val) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, weekday: val } : s)));
  };
  const toggleBoosterMonth = (idx, month) => {
    if (partialCommitLocked) return;
    setServices((arr) => arr.map((s, i) => {
      if (i !== idx) return s;
      const current = Array.isArray(s.boosterMonths) ? s.boosterMonths : [];
      const next = current.includes(month) ? current.filter((m) => m !== month) : [...current, month].sort((a, b) => a - b);
      return { ...s, boosterMonths: next };
    }));
  };
  const removeServiceAt = (idx) => {
    if (partialCommitLocked) return;
    // An open quote the form linked by itself goes with its last service: a visit for
    // something else must never mark it accepted.
    const quoteId = String(linkedEstimate?.id ?? '');
    if (quoteId && autoLinkedOpenQuoteRef.current === quoteId
      && !services.some((line, i) => i !== idx && String(line.sourceEstimateId ?? '') === quoteId)) setLinkedEstimate(null);
    setServices((arr) => arr.filter((_, i) => i !== idx));
    setLineDiscountOpenIdx((current) => (current === idx ? null : current));
    // The booster menu is keyed by stable lineId, but manual lines fall back
    // to an index key — close it outright on any removal so a reindex can
    // never leave it pointing at a different line.
    setBoosterOpenKey(null);
  };
  const addServiceFromCatalog = (svc) => {
    if (partialCommitLocked) return;
    // One-time mosquito is priced by the lot-based ladder on the server when
    // no price is typed (owner decision 2026-07-28), and a WDO inspection by
    // the home size and construction table (owner 2026-11-27) — leave the
    // field empty so the server computes it for this home; typing still wins.
    const defaultPrice = isOneTimeMosquitoLine(svc) || isWdoInspectionLine(svc)
      ? ''
      : (svc.priceMin || svc.base_price || '');
    const inferred = inferServiceCadence(svc);
    setServices((arr) => [
      ...arr,
      {
        ...svc,
        lineId: `svc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        price: defaultPrice ? String(defaultPrice) : '',
        cadence: inferred.cadence,
        intervalDays: inferred.intervalDays,
        nth: 3,        // default "3rd"
        weekday: 3,    // default "Wednesday"
        boosterMonths: [],
      },
    ]);
    setServiceSearch('');
    setServiceResults([]);
    setAddingService(false);
  };
  const formatScheduleEstimateLabel = (estimate) => {
    if (!estimate) return '';
    const isAccepted = estimate.status === 'accepted';
    // Eastern dates, and the same sent-or-created stamp the booking-win notice
    // uses, so the picker and the notice never name different days.
    const stamp = isAccepted ? estimate.acceptedAt : (estimate.sentAt || estimate.createdAt || estimate.acceptedAt);
    const date = stamp
      ? formatETDate(stamp, { month: 'short', day: 'numeric' })
      : '';
    // Spell out acceptance so the operator can tell a phone-accepted-but-not-
    // yet-marked quote from one the customer formally accepted.
    const statusLabel = isAccepted
      ? `Accepted${date ? ` ${date}` : ''}`
      : `Sent${date ? ` ${date}` : ''} - not yet accepted`;
    const servicesLabel = estimate.serviceInterest || (estimate.lines || []).map((l) => l.estimateLabel || l.name).filter(Boolean).slice(0, 2).join(' + ') || 'Estimate';
    const amount = formatScheduleEstimateAmount(estimate);
    return [servicesLabel, amount, statusLabel].filter(Boolean).join(' - ');
  };
  const applyScheduleEstimate = (estimateId) => {
    if (partialCommitLocked) return;
    if (!estimateId) {
      setLinkedEstimate(null);
      // Lines priced for a property other than the one being booked cannot
      // ride an unlinked (manual) booking either — the server's mismatch
      // check only sees linked quotes. Lines for the selected property and
      // address-agnostic quote lines stay editable as before.
      if (propertyPickerActive) {
        setServices((arr) => arr.filter((line) => !line.sourcePropertyId || String(line.sourcePropertyId) === String(selectedPropertyId)));
      }
      return;
    }
    const estimate = findScheduleEstimateById(scheduleEstimates, estimateId);
    if (!estimate) return;
    const nextLines = (estimate.lines || []).map((line) => {
      const inferred = inferServiceCadence({
        name: line.name,
        frequency: line.frequency,
        billing_type: line.billingType,
        visits_per_year: line.visitsPerYear,
      });
      return {
        id: line.serviceId || null,
        serviceKey: line.serviceKey || null,
        name: line.name || line.estimateLabel || 'Estimate service',
        category: line.category || undefined,
        billing_type: line.billingType || undefined,
        frequency: line.frequency || undefined,
        visits_per_year: line.visitsPerYear || undefined,
        duration: line.duration ?? 30,
        default_duration_minutes: line.duration ?? 30,
        estimatedOnSiteMinutes: line.estimatedOnSiteMinutes || null,
        multiDay: line.multiDay === true, officeFourVisit: line.officeFourVisit, priceRequired: line.priceRequired, oneFirstBill: line.oneFirstBill,
        priceMin: line.price,
        priceMax: line.price,
        base_price: line.price, sameDayFee: line.sameDayFee,
        lineId: `estimate_${estimate.id}_${line.serviceId || line.name}_${Math.random().toString(36).slice(2, 8)}`,
        price: line.price != null ? String(line.price) : '',
        cadence: line.cadence || inferred.cadence,
        // Line first: the server maps every-6-weeks quotes to custom/42, and
        // the modal can't re-infer that once the catalog match rewrote the
        // line's frequency field.
        intervalDays: line.intervalDays ?? inferred.intervalDays,
        nth: 3,
        weekday: 3,
        boosterMonths: [],
        sourceEstimateId: estimate.id,
        // Which property the quote was priced for (null = address-agnostic).
        // Survives an unlink so a later property switch can still drop lines
        // priced for another address.
        sourcePropertyId: estimate.propertyId || null,
      };
    });
    if (nextLines.length > 0) {
      setServices(nextLines);
      setAddingService(false);
      setServiceSearch('');
      setServiceResults([]);
    }
    setLinkedEstimate(estimate);
  };
  useEffect(() => {
    const customerId = selectedCustomer?.id;
    const auto = pickAutoScheduleEstimate({
      customerId,
      // Property-filtered: a quote for another property must never auto-fill.
      estimates: visibleScheduleEstimates,
      // A form opened from a quote books that one.
      openQuoteId: defaultEstimateId ? null : openQuoteForAddress()?.estimateId,
      isLoading: scheduleEstimatesLoading,
      error: scheduleEstimateError,
      linkedEstimate,
      serviceCount: services.length,
      appliedKey: autoAppliedScheduleEstimateRef.current,
    });
    if (!auto) return;
    autoAppliedScheduleEstimateRef.current = auto.key;
    if (auto.estimate.status !== 'accepted') autoLinkedOpenQuoteRef.current = String(auto.estimate.id);
    applyScheduleEstimate(auto.estimate.id);
    // Deliberately keyed on the schedule-estimate pipeline state only.
  }, [visibleScheduleEstimates, bookingPropertyState, bookingProperties, scheduleEstimatesLoading, scheduleEstimateError, linkedEstimate, selectedCustomer?.id, services.length]);

  const defaultEstimateAppliedRef = useRef(false);
  useEffect(() => {
    if (!defaultEstimateId || defaultEstimateAppliedRef.current) return;
    if (scheduleEstimatesLoading || !scheduleEstimates.length) return;
    const match = scheduleEstimates.find(e => String(e.id) === String(defaultEstimateId));
    if (!match) return;
    defaultEstimateAppliedRef.current = true;
    applyScheduleEstimate(match.id);
  }, [defaultEstimateId, scheduleEstimates, scheduleEstimatesLoading]);

  // Custom discounts ship as a percentage/fixed_amount preset with amount 0 (or
  // the variable_* types) — the operator supplies the value when applying it.
  // One shared predicate (lib/discountStack) across every picker.
  const isCustomAmountDiscount = isCustomAmountPreset;
  const isCustomPercentageDiscount = isCustomPercentagePreset;
  const formatDiscountLabel = (d) => {
    if (!d) return '';
    if (d.discount_type === 'free_service') return 'Free';
    if (d.discount_type === 'percentage' || d.discount_type === 'variable_percentage') {
      if (isCustomPercentageDiscount(d)) return 'custom %';
      return `${Number(d.amount || 0).toFixed(Number(d.amount || 0) % 1 ? 2 : 0)}%`;
    }
    if (isCustomAmountDiscount(d)) return 'custom $';
    return `$${Number(d.amount || 0).toFixed(2)}`;
  };
  const lineBaseAmount = (svc) => {
    const n = parseFloat(svc?.price);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const previewLineDiscount = (discount, baseAmount) => {
    const amt = Number(discount?.amount) || 0;
    let dollars = 0;
    if (discount?.discount_type === 'percentage' || discount?.discount_type === 'variable_percentage') {
      // GitHub round 4 structural finding (PR #4656): this used to be
      // baseAmount * (amt / 100) — plain IEEE754 float division (5% of
      // $20.70 rounds down to $1.03, 20.70 * 0.05 === 1.0349999999999999).
      // That matched the server's OWN calculateDiscountDollars whenever
      // GATE_DISCOUNT_STACKING was off — until slice 9 of #4405 (#4658,
      // merged to main and into this branch) made calculateDiscountDollars
      // share this SAME cent-exact percentageDiscountDollars helper for
      // its own percentage branch UNCONDITIONALLY ("not itself gated...
      // whether or not GATE_DISCOUNT_STACKING is live" — see that
      // function's own comment). buildAppointmentPricing (the create
      // route) calls calculateDiscountDollars for every primary/add-on
      // line discount regardless of gate, so this client preview now
      // undershoots the ACTUAL persisted total by a cent on every gate-off
      // percentage-discount line too — not only the gate-on case this
      // helper already matched via stackVisitDiscounts elsewhere. Sharing
      // the same helper here removes the divergence outright, in both gate
      // states, rather than adding a second special case to track.
      dollars = percentageDiscountDollars(baseAmount, amt, discount.max_discount_dollars);
    } else if (discount?.discount_type === 'fixed_amount' || discount?.discount_type === 'variable_amount') {
      dollars = amt;
    } else if (discount?.discount_type === 'free_service') {
      dollars = baseAmount;
    }
    return Math.min(baseAmount, Math.max(0, Math.round(dollars * 100) / 100));
  };
  // Discount previews use the EFFECTIVE base (entered price, or the auto
  // lot-based mosquito amount) so a discount on an auto line previews the
  // same dollars the server will apply against the ladder price.
  const lineDiscountAmount = (svc) => previewLineDiscount(svc?.lineDiscount, lineEffectiveBaseAmount(svc));
  const lineNetAmount = (svc) => Math.max(0, Math.round((lineBaseAmount(svc) - lineDiscountAmount(svc)) * 100) / 100);
  // Catalog-searched lines carry `service_key`; estimate-loaded lines
  // (applyScheduleEstimate) carry `serviceKey`. Normalize so BOTH hit the
  // auto-pricing path — otherwise an estimate-loaded mosquito line with a
  // cleared price would show $0 while the server stamps the ladder charge.
  const isOneTimeMosquitoLine = (svc) => (svc?.service_key ?? svc?.serviceKey) === 'mosquito_one_time';
  // A price counts as "entered" when the field holds any finite number —
  // including an explicit 0 (a deliberate waiver). Only a genuinely blank
  // field activates the automatic lot-based mosquito price.
  const lineHasEnteredPrice = (svc) => {
    if (svc?.price === '' || svc?.price == null) return false;
    const n = parseFloat(svc.price);
    // Non-negative only: a negative input displays as $0 but must not count
    // as an entered price (it would suppress the auto quote while the server
    // stamps the ladder charge).
    return Number.isFinite(n) && n >= 0;
  };
  // Auto (lot-based) one-time mosquito charge the server will stamp when the
  // field is left blank — quoted from the server (same helper + live
  // DB-authoritative pricing config the booking path uses, so admin pricing
  // edits are reflected immediately) and shown before scheduling. Fallback
  // order mirrors booking exactly: server lot-ladder quote, then the
  // catalog base price when the customer has no usable lot size.
  const mosquitoAutoAmount = (svc) => {
    if (!isOneTimeMosquitoLine(svc) || lineHasEnteredPrice(svc)) return null;
    if (mosquitoQuote?.customerId !== selectedCustomer?.id || mosquitoQuote?.status !== 'ready') {
      // Pending or failed quote: never substitute a possibly-wrong amount —
      // the hint shows the state and handleSubmit blocks until resolved.
      return null;
    }
    // The quote endpoint always answers with the authoritative amount
    // (engine default or the CURRENT catalog base) — never substitute the
    // line's cached base_price, which for estimate-loaded lines carries the
    // estimate's quoted price rather than the live catalog value.
    return Number(mosquitoQuote.price) > 0 ? Number(mosquitoQuote.price) : null;
  };
  const mosquitoQuotePending = (svc) => (
    isOneTimeMosquitoLine(svc)
    && !lineHasEnteredPrice(svc)
    && !!selectedCustomer?.id
    && (mosquitoQuote?.customerId !== selectedCustomer.id || mosquitoQuote?.status !== 'ready')
  );
  // GATE_NEW_CALLER_BOOKING (owner 2026-10-25): an address picked from the
  // suggestions, with no name or phone typed, books a new caller's visit with
  // no customer yet; the call-recording agent links the customer after the
  // call and sends the confirmation. Typing a name or phone switches back to
  // the customer flows below. Book stamps the live call the office answered.
  const quickAddTyped = [quickAdd.firstName, quickAdd.lastName, quickAdd.phone].some((v) => String(v || '').trim() !== '');
  const hasCoordinate = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const newCallerBookMode = newCallerBooking && !selectedCustomer && showQuickAdd && !quickAddTyped
    && hasCoordinate(quickAddTarget?.lat) && hasCoordinate(quickAddTarget?.lng);
  // WDO inspection table price (wdoQuoteQuery, owner 2026-11-27 "yes booking"): a WDO line left blank books at the table
  // price by home size and construction ($150 to $275) for the home this visit is booked at, else the catalog price; the
  // server sets it on save. The line shows that price, what the table was read at and the office note before save;
  // typing a price overrides it. An answer belongs to one question (customer, picked property and linked estimate, or a
  // new caller's picked address): a changed question discards it, a late answer to an older one is ignored, and a blank
  // line is not booked until its answer is shown (wdoSubmitGate; Book waits too).
  const isWdoInspectionLine = (svc) => (svc?.service_key ?? svc?.serviceKey) === 'wdo_inspection';
  const lineIsBlankWdo = (svc) => isWdoInspectionLine(svc) && !lineHasEnteredPrice(svc);
  // The lines the server prices itself when left blank: blank, they post a null price; an entered 0 posts as 0.
  const lineIsServerPriced = (svc) => isOneTimeMosquitoLine(svc) || isWdoInspectionLine(svc);
  const lineIsBlankServerPriced = (svc) => lineIsServerPriced(svc) && !lineHasEnteredPrice(svc);
  // One price question describes one WDO line: with two blank WDO lines nothing is asked, and the office types each.
  const blankWdoLines = services.filter(lineIsBlankWdo).length;
  const hasBlankWdoLine = blankWdoLines > 0;
  // The appointments this form saves (the grouping helpers below are hoisted). A WDO line that is the main line of an
  // appointment with another paid line keeps the catalog price (the server's rule: the WDO filing fills its fee from the
  // visit's price only when the inspection is the only paid line), so the question says so. A paid line has a price (an
  // entered price or the mosquito ladder), even one a discount takes to $0: beside an appointment credit, the discount
  // stacking stores part of it on the line. A line with no price beside it, or a WDO add-on line, keeps the table price.
  const appointmentSubmitGroups = groupServicesForAppointmentSubmit(services);
  const lineIsPaid = (svc) => (lineHasEnteredPrice(svc) ? lineBaseAmount(svc) : (mosquitoAutoAmount(svc) ?? 0)) > 0;
  const wdoWithOtherLines = appointmentSubmitGroups.some((group) => lineIsBlankWdo(group.lines[0]) && group.lines.slice(1).some(lineIsPaid));
  const wdoQuoteKey = blankWdoLines === 1 ? wdoQuoteQuery({
    customerId: selectedCustomer?.id,
    propertySettled: ['ready', 'hidden', 'error'].includes(bookingPropertyState),
    propertyId: propertyPickerActive && selectedPropertyId ? selectedPropertyId : '',
    estimateId: linkedEstimate?.id || '',
    newCallerAddress: newCallerBookMode ? {
      line1: quickAdd.address, city: quickAdd.city, state: quickAdd.state, zip: quickAdd.zip,
      lat: quickAddTarget?.lat, lng: quickAddTarget?.lng,
    } : null,
    withOtherLines: wdoWithOtherLines,
  }) : '';
  const [wdoQuote, setWdoQuote] = useState(null);
  // Bumped to ask the same question again after a failed read (wdoSubmitGate, the line's Retry, a refused save).
  const [wdoQuoteAttempt, setWdoQuoteAttempt] = useState(0);
  useEffect(() => {
    if (!wdoQuoteKey) return undefined;
    let current = true;
    (async () => {
      try {
        const r = await adminFetch('/admin/schedule/wdo-inspection-quote', { method: 'POST', body: wdoQuoteBody(wdoQuoteKey) });
        if (current) setWdoQuote(wdoQuoteAnswer(wdoQuoteKey, r));
      } catch {
        if (current) setWdoQuote({ key: wdoQuoteKey, status: 'error', price: null, tablePriced: false, basis: null, staffNote: null });
      }
    })();
    return () => { current = false; };
  }, [wdoQuoteKey, wdoQuoteAttempt]);
  const wdoQuoteShown = !!wdoQuoteKey && wdoQuote?.key === wdoQuoteKey && wdoQuote?.status === 'ready';
  const wdoAutoAmount = (svc) => (lineIsBlankWdo(svc) && wdoQuoteShown && wdoQuote.price != null ? wdoQuote.price : null);
  const wdoQuotePending = (svc) => lineIsBlankWdo(svc) && !wdoQuoteShown;
  // A group of lines shows a price when one has an entered price or is a blank WDO line showing its price. Its blank
  // main line then posts the $0 the total showed, never a catalog price the total left out (pre-push audit P0): before
  // the table price, a WDO line came filled in with the catalog price, so such a group counted as priced.
  const groupShowsPrice = (lines) => lines.some((s) => lineHasEnteredPrice(s) || wdoAutoAmount(s) != null);
  // A booking wdoSubmitGate held (Save and Book): ask again after a failed read, or show the changed price. A price read
  // for a question the form has since moved off (another property, estimate or address) never replaces the answer to the
  // new question: that line would show "Reading" with nothing left to read (pre-push audit P1).
  const applyWdoHold = (hold) => {
    if (hold.retry) setWdoQuoteAttempt((n) => n + 1);
    if (hold.refresh) setWdoQuote((current) => (current?.key && current.key !== hold.refresh.key ? current : hold.refresh));
  };
  // A read that failed: the line offers Retry (pre-push audit P1). Until the line shows a price, Book stays disabled and
  // Save holds (wdoSubmitGate).
  const wdoQuoteFailed = !!wdoQuoteKey && wdoQuote?.key === wdoQuoteKey && wdoQuote?.status === 'error';
  // The price these lines showed for a blank WDO line, posted so the save books it or refuses (WDO_PRICE_CHANGED).
  const wdoExpectedPriceFor = (lines) => (lines.some(lineIsBlankWdo) && wdoQuoteShown ? wdoQuote.price : null);
  // A save or Book the server refused because the WDO price changed (nothing was booked): read it again for the line.
  const rereadWdoIfPriceChanged = (error) => {
    if (error?.body?.code === 'WDO_PRICE_CHANGED') setWdoQuoteAttempt((n) => n + 1);
  };
  const lineEffectiveBaseAmount = (svc) => (
    lineHasEnteredPrice(svc) ? lineBaseAmount(svc) : (mosquitoAutoAmount(svc) ?? wdoAutoAmount(svc) ?? 0)
  );
  const lineEffectiveNetAmount = (svc) => Math.max(0, Math.round((lineEffectiveBaseAmount(svc) - lineDiscountAmount(svc)) * 100) / 100);
  // Catalog row (stack group, cap) behind a chosen slot.
  const presetRowFor = (chosen) => (chosen
    ? { ...(discountPresets.find((d) => String(d.id) === String(chosen.id)) || {}), ...chosen }
    : null);
  // One WaveGuard tier per appointment: a tier already on another slot is
  // hidden here — the same tier may sit on two different lines, but never on
  // a line AND the appointment slot, which would compound on that line. The
  // server refuses the combination regardless.
  const laneRow = (chosen, lane) => {
    const row = presetRowFor(chosen);
    return row ? { ...row, ...lane } : null;
  };
  // Codex pre-push audit P1 (round 5, blocked push 10 on PR #4656):
  // stackablePresets filters PURELY on stack_group/is_stackable — TIER
  // EXCLUSIVITY (Gold and Silver can never both apply), a business rule
  // completely independent of GATE_DISCOUNT_STACKING (which governs only
  // whether multiple STACKABLE discounts' dollar amounts compound). This
  // used to gate the filter on appointmentDiscountCompound (the frozen
  // arithmetic regime) — gate off/unconfirmed offered the UNFILTERED
  // catalog on every line picker, so an operator could select Gold on one
  // line and Silver on another with nothing to stop it; the server's own
  // unconditional assertNoDiscountStackGroupConflict (admin-schedule.js,
  // gate-independent by design) then rejected the POST with
  // DISCOUNT_STACK_GROUP_CONFLICT. Filtering now runs unconditionally —
  // the arithmetic gate has no bearing on which tier a line picker offers.
  const presetsStackableWith = (chosenRows, lane) => (
    stackablePresets(lineDiscountPresets, chosenRows.filter(Boolean), lane)
  );
  // exceptIdx >= 0 scopes to the SAME submit group as that line; exceptIdx
  // -1 (the appointment-level slot) scopes to whichever group ITS "Applies
  // to" key targets. Both reference appointmentSubmitGroups /
  // submitGroupLinesFor / appointmentDiscountScopeLines, defined below
  // alongside the other cadence-grouping-dependent consts — safe here
  // because lineLaneRows is only ever CALLED later, after those initialize
  // (Codex r1 P2: a tier chosen on one cadence must not hide tiers from a
  // different cadence, since each submit group is a separate, independently
  // -validated appointment request).
  const lineLaneRows = (exceptIdx) => {
    const scope = exceptIdx >= 0 ? submitGroupLinesFor(services[exceptIdx]) : appointmentDiscountScopeLines;
    return scope
      .map((svc) => {
        const i = services.indexOf(svc);
        return i === exceptIdx ? null : laneRow(svc.lineDiscount, { scope: `line:${i}` });
      })
      .filter(Boolean);
  };
  // Codex #4405 P2: the appointment discount rides exactly ONE cadence
  // group (appointmentDiscountGroup — a split booking posts each group as
  // its own separate appointment request). Including its spansAll row
  // unconditionally hid the identical tier from every line's picker, even
  // one in a DIFFERENT group that never carries this discount and posts
  // separately. appointmentDiscountGroup is defined below; safe here for
  // the same forward-reference reason lineLaneRows above already relies on.
  //
  // The FULL scope/stack-group/tier-exclusivity-filtered catalog for one
  // line, with no search-query filter and no display cap — shared by
  // matchingLineDiscounts (the picker) and autoTierDiscountForLine (the
  // auto-preselect effect below) so both ask the exact same "would this
  // line's picker offer it" question.
  const offeredLineDiscounts = (idx) => {
    const svc = services[idx];
    return presetsStackableWith([
      ...lineLaneRows(idx),
      appointmentDiscountSpansLine(appointmentDiscountGroup, svc) ? laneRow(appointmentDiscount, { spansAll: true }) : null,
    ], { scope: `line:${idx}` });
  };
  const matchingLineDiscounts = (idx) => {
    const svc = services[idx];
    const key = svc?.lineId || idx;
    return rankDiscounts(
      offeredLineDiscounts(idx),
      lineDiscountQueries[key] || '',
      formatDiscountLabel,
    ).slice(0, 10);
  };
  // A custom preset takes the operator's amount, like a line pick.
  const pickAppointmentDiscount = (presetId, customAmount) => {
    // GitHub review round 2 P1 (PR #4656): once ANY group of a split save
    // has already committed (createdGroupKeysRef), the appointment
    // discount is FROZEN outright — neither replaced nor removed. A
    // partial-save retry (some groups posted, a later one failed) skips
    // already-created groups entirely (submitAppointments), so a changed
    // pick here would never reach the group that actually carries it, and
    // the committed group's own discount can never be un-done from this
    // control after the fact either. This is checked BEFORE the
    // presetId-empty branch too — clearing is no longer a safe no-op once
    // something has already been persisted under the old selection.
    //
    // Codex review round 2 P0 follow-up: the ONE exception is a discount
    // that has ALREADY become unreachable (appointmentDiscountHasNoGroup —
    // its committed group's own service was removed entirely, so
    // appointmentDiscountGroup now resolves null). Nothing further can
    // ever apply it once it is in that state (its committed group, if it
    // still existed, is skipped on retry via createdGroupKeysRef either
    // way) — refusing the clear here would strand the operator on the
    // "Remove discount" recovery button this same banner shows, with no
    // way to actually press it. A brand-new (non-empty) pick stays refused
    // unconditionally; only clearing is ever exempted.
    if (partialCommitLocked && !(presetId === '' && appointmentDiscountHasNoGroup)) return;
    // Codex review round 2 P1: submitLockRef is set SYNCHRONOUSLY at the
    // very top of handleSubmit, before submitAppointments even starts its
    // mosquito-price revalidation / address-ask recheck awaits that run
    // before the FIRST POST — a change made during that whole window
    // (createdGroupKeysRef is still empty then) would leave the IN-FLIGHT
    // submit's own closure holding the OLD selection while the displayed
    // total/picker already show the NEW one, so the price actually saved
    // would silently disagree with what was on screen. Locked for the
    // entire submit, not just after a group has committed.
    if (submitLockRef.current) return;
    if (!presetId) {
      setAppointmentDiscount(null);
      setAppointmentDiscountGateSnapshot(null);
      appointmentDiscountCommittedGroupKeyRef.current = null;
      return;
    }
    // Codex pre-push audit P1 (round 5): the <select>'s own `disabled`
    // attribute (below, JSX) only stops genuine USER interaction — it does
    // not stop a programmatically dispatched change event from still
    // reaching this handler. Matching the same defense-in-depth principle
    // handleSubmit's own guard follows (the disabled attribute is never
    // trusted as the SOLE guard against an action this file treats as
    // money-sensitive): picking a NEW discount is refused outright while
    // ANY save-blocking reason is active, so a re-pick can never freeze
    // appointmentDiscountGateSnapshot to a live value the operator has not
    // actually acknowledged via Retry. Clearing (the branch above) is
    // always allowed — it can only ever help, and is the "Remove discount"
    // banner button's own recovery path for the unmatched-group case.
    if (discountSaveBlockedReason) return;
    const discount = discountPresets.find((d) => String(d.id) === String(presetId));
    if (!discount) return;
    // Codex P2 (round 5, blocked push 10 on PR #4656): same 12-group cap
    // as applyLineDiscount's own check above — see wouldExceedPreviewGroupCap's
    // comment.
    const targetGroup = resolveAppointmentDiscountGroup(appointmentSubmitGroups, discount, lineServiceKey);
    if (targetGroup && wouldExceedPreviewGroupCap({ previewGroupRequests, targetKey: groupKey(targetGroup), cap: PREVIEW_GROUP_CAP })) {
      setToast(`This booking already has ${PREVIEW_GROUP_CAP} discounted cadence groups — the most this form supports. Remove a discount elsewhere first.`);
      setTimeout(() => setToast(''), 2400);
      return;
    }
    if (discountEntry.needsAmount(discount, customAmount)) return;
    const amount = customAmount ?? discount.amount;
    setAppointmentDiscount({
      id: discount.id,
      name: discount.name,
      discount_type: discount.discount_type,
      amount,
      max_discount_dollars: discount.max_discount_dollars,
      service_key_filter: discount.service_key_filter || null,
      service_category_filter: discount.service_category_filter || null,
    });
    // Freeze the gate this pick was made under — the picker only renders
    // while stackingEnabled reads true, so this is always true in practice;
    // recorded explicitly (rather than assumed) so a later background flip
    // has something concrete to compare against (appointmentDiscountGateDrifted).
    setAppointmentDiscountGateSnapshot(stackingEnabled);
  };
  const lineServiceKey = (svc) => (svc?.service_key ?? svc?.serviceKey) || null;
  // Codex P2 (round 5, blocked push 10 on PR #4656): POST
  // /admin/schedule/preview hard-rejects (400) a request with more than
  // PREVIEW_GROUP_CAP groups — every seasonal line can become its own
  // discounted submit group, so a large enough booking could construct a
  // valid-looking request the server always refuses. Mirrors that same
  // limit here so the operator is blocked with a visible reason at the
  // moment they'd create the 13th one, never at a dead-end preview 400
  // later. wouldExceedPreviewGroupCap is the exported pure check above
  // (module scope, mirroring freshPreviewGroupPrice's own convention).
  const PREVIEW_GROUP_CAP = 12;
  // A booking splits into one appointment per cadence group, and an
  // appointment-level discount belongs to exactly ONE of them — the group
  // its own catalog service_key_filter/service_category_filter lands in,
  // else the first. Attaching it to every group would apply the whole
  // discount on each separate visit.
  const applyLineDiscount = (idx, discount, customAmount) => {
    if (partialCommitLocked || submitLockRef.current) return;
    const targetGroup = appointmentSubmitGroups.find((g) => g.lines.includes(services[idx]));
    if (targetGroup && wouldExceedPreviewGroupCap({ previewGroupRequests, targetKey: groupKey(targetGroup), cap: PREVIEW_GROUP_CAP })) {
      setToast(`This booking already has ${PREVIEW_GROUP_CAP} discounted cadence groups — the most this form supports. Remove a discount elsewhere first.`);
      setTimeout(() => setToast(''), 2400);
      return;
    }
    const base = lineEffectiveBaseAmount(services[idx]);
    if (base <= 0) {
      setToast('Enter a price before applying a line discount');
      setTimeout(() => setToast(''), 2400);
      return;
    }
    if (discountEntry.needsAmount(discount, customAmount, idx)) return;
    const amount = customAmount ?? discount.amount;
    if (previewLineDiscount({ ...discount, amount }, base) <= 0) {
      setToast('Discount has no amount for this service line');
      setTimeout(() => setToast(''), 2400);
      return;
    }
    setServices((arr) => arr.map((s, i) => (i === idx ? {
      ...s,
      lineDiscount: {
        id: discount.id,
        name: discount.name,
        discount_type: discount.discount_type,
        amount,
        max_discount_dollars: discount.max_discount_dollars,
      },
    } : s)));
    const key = services[idx]?.lineId || idx;
    setLineDiscountQueries((prev) => ({ ...prev, [key]: '' }));
    setLineDiscountOpenIdx(null);
  };
  const clearLineDiscount = (idx) => {
    if (partialCommitLocked) return;
    // Removing (or, via this same "x" then a fresh pick, changing) an
    // AUTO-applied discount permanently opts this line out of the auto
    // pick — never a manual pick the operator made themselves, and never
    // past a customer change (autoTierDismissed resets there).
    const wasAutoTier = !!services[idx]?.lineDiscount?.autoApplied;
    if (wasAutoTier) {
      const key = services[idx]?.lineId || idx;
      setAutoTierDismissed((prev) => ({ ...prev, [key]: true }));
    }
    setServices((arr) => arr.map((s, i) => (i === idx ? { ...s, lineDiscount: null } : s)));
  };
  // Display totals use the EFFECTIVE amounts (entered price, or the auto
  // lot-based mosquito charge or WDO table price) so the operator always sees
  // what will bill.
  const subtotal = useMemo(() => {
    return services.reduce((sum, s) => {
      return sum + lineEffectiveBaseAmount(s);
    }, 0);
  }, [services, selectedCustomer, mosquitoQuote, wdoQuote, wdoQuoteKey]);
  const netSubtotal = useMemo(() => {
    return services.reduce((sum, s) => sum + lineEffectiveNetAmount(s), 0);
  }, [services, selectedCustomer, mosquitoQuote, wdoQuote, wdoQuoteKey]);
  // The appointment-level slot previewed the way the server stacks it
  // (fixed credits first, percentages compounding on what is left).
  // What each line's own discount takes once the appointment slot is in the
  // stack — the chips and the header figure must not show pre-stack dollars.
  const totalDuration = useMemo(() => {
    if (services.length === 0) return defaultDurationMinutes || 60;
    return services.reduce((sum, s) => sum + (s.duration ?? s.default_duration_minutes ?? 30), 0);
  }, [services, defaultDurationMinutes]);

  // Fetch technicians + discounts on mount. Services are fetched on-demand
  // via the search effect above (Service Library query).
  useEffect(() => {
    (async () => {
      try {
        const r = await adminFetch('/admin/technicians');
        if (r.technicians) setTechs(r.technicians);
        else if (Array.isArray(r)) setTechs(r);
      } catch { /* techs not critical */ }
    })();
  }, []);
  useEffect(() => {
    let cancelled = false;
    setDiscountCatalogStatus('loading');
    (async () => {
      try {
        const r = await adminFetch('/admin/discounts');
        if (cancelled) return;
        const list = Array.isArray(r) ? r : [];
        const filtered = list
          .filter(d => d.is_active)
          .sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999));
        setDiscountPresets(filtered);
        setDiscountCatalogStatus('ready');
      } catch {
        if (!cancelled) setDiscountCatalogStatus('failed');
      }
    })();
    return () => { cancelled = true; };
  }, [discountCatalogAttempt]);

  // Which catalog keys never take a PERCENTAGE discount (termite bond, palm
  // injection, ...). Same source the Edit appointment modal uses; the
  // server re-derives it on save either way — but a percentage appointment
  // discount previews (and would otherwise post) against an incomplete
  // exclusion list on a failed fetch, so this is retried (percentExclusionsAttempt)
  // and Save is blocked while it's unresolved AND a percentage discount is
  // selected (see percentExclusionsBlockSave below).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await adminFetch('/admin/schedule/services-dropdown');
        const groups = Array.isArray(r) ? r : (r?.groups || []);
        const items = groups.flatMap((group) => group?.items || []);
        // GitHub review round 1 P1 (PR #4656): the route's own hardcoded
        // fallback (served when ITS services-table query fails) is not a
        // complete catalog — it omits several genuinely excluded keys
        // (bed_bug_treatment, bora_care, palm_injection, ...), so trusting
        // its excludedFromPercentDiscount flags as authoritative would
        // preview (and let Save through on) a percentage discount the
        // server's OWN last-good exclusion catalog refuses on save,
        // charging more than shown. The endpoint has no explicit flag for
        // this (adding one means editing server/routes/admin-schedule.js,
        // out of this slice's scope), but the fallback's items are built
        // from a bare S(name, duration, serviceKey) helper that never sets
        // a catalog `id` — every REAL (services-table) response always
        // does. No `id` anywhere in a non-empty response is the one
        // observable signature available from here; treat it exactly like
        // a failed fetch (unresolved, not a complete catalog).
        const looksLikeFallback = items.length > 0 && items.every((item) => item?.id == null);
        if (looksLikeFallback) throw new Error('exclusion catalog fell back to the hardcoded list');
        const keys = new Set();
        for (const item of items) {
          if (item?.serviceKey && item.excludedFromPercentDiscount === true) keys.add(item.serviceKey);
        }
        if (!cancelled) setPercentExcludedKeys(keys);
      } catch {
        if (!cancelled) setPercentExcludedKeys(null);
      }
    })();
    return () => { cancelled = true; };
  }, [percentExclusionsAttempt]);

  // Customer search. Tracks loading so the dropdown can show "Searching…"
  // and "No matches" states — without them, a slow network or zero-hit
  // query looks identical to a broken search (no UI ever appears) and
  // operators report it as "the search vanished".
  // Fetch the live server quote for the auto one-time mosquito amount
  // whenever a blank-priced mosquito line exists for the selected customer.
  // Works for search-selected and preselected customers alike (the server
  // loads lot size itself).
  const hasAutoMosquitoLine = services.some((s) => isOneTimeMosquitoLine(s) && !lineHasEnteredPrice(s));
  // Dedupe by ref, not by the state this effect sets: setting the loading
  // state re-runs the effect, and a cleanup-based `cancelled` flag would
  // cancel our own in-flight request and strand the quote on 'loading'
  // forever. Stale responses after a customer switch are ignored by the
  // functional set matching customerId instead.
  const mosquitoQuoteReqRef = useRef(null);
  useEffect(() => {
    const id = selectedCustomer?.id;
    if (!id || !hasAutoMosquitoLine) return;
    if (mosquitoQuoteReqRef.current === id && mosquitoQuote?.customerId === id) return;
    mosquitoQuoteReqRef.current = id;
    setMosquitoQuote({ customerId: id, status: 'loading', price: null });
    (async () => {
      try {
        const r = await adminFetch(`/admin/schedule/mosquito-onetime-quote?customerId=${encodeURIComponent(id)}`);
        setMosquitoQuote((prev) => (prev?.customerId === id
          ? { customerId: id, status: 'ready', price: r?.price != null ? Number(r.price) : null }
          : prev));
      } catch {
        // Leave the ref set so a failure doesn't auto-retry in a loop; the
        // submit handler clears both ref and state for a manual retry.
        setMosquitoQuote((prev) => (prev?.customerId === id
          ? { customerId: id, status: 'error', price: null }
          : prev));
      }
    })();
  }, [selectedCustomer?.id, hasAutoMosquitoLine, mosquitoQuote]);

  // One-time pest hint (owner 2026-11-26 "say the one time price when asked"): under a one-time pest line, the system's price
  // for the home this visit is booked at, so staff can quote it. READ ONLY: it never changes a line price, the total, the
  // preview or the booking; staff type the number if they quote it. The answer belongs to one customer, property and linked
  // estimate: a change of any of them, or a cleared customer, discards it, and a late answer for an older request is ignored.
  // Both catalog keys the one-time pest engine line serves (services/public-services-menu.js PUBLIC_QUOTE_REQUESTS).
  const isOneTimePestHintLine = (svc) => ['one_time_pest_control', 'pest_initial_cleanout'].includes(svc?.service_key ?? svc?.serviceKey);
  const hasOneTimePestLine = services.some(isOneTimePestHintLine);
  // Asked only once the property picker has settled (as the rodent notice does): until then the booking property is not known.
  const pestHintKey = selectedCustomer?.id && hasOneTimePestLine && ['ready', 'hidden', 'error'].includes(bookingPropertyState)
    ? [selectedCustomer.id, propertyPickerActive && selectedPropertyId ? selectedPropertyId : '', linkedEstimate?.id || ''].join('|')
    : '';
  const [pestHint, setPestHint] = useState(null);
  useEffect(() => {
    setPestHint(null);
    if (!pestHintKey) return undefined;
    let current = true;
    const [customerId, propertyId, estimateId] = pestHintKey.split('|');
    const qs = new URLSearchParams({ customerId });
    if (propertyId) qs.set('propertyId', propertyId);
    if (estimateId) qs.set('estimateId', estimateId);
    (async () => {
      try {
        const r = await adminFetch(`/admin/schedule/one-time-pest-quote?${qs.toString()}`);
        const price = r?.price != null ? Number(r.price) : null;
        if (current && Number.isFinite(price) && price > 0) setPestHint({ key: pestHintKey, price });
      } catch {
        // No answer, no hint.
      }
    })();
    return () => { current = false; };
  }, [pestHintKey]);
  const pestHintText = pestHint?.key === pestHintKey && pestHintKey
    ? `System one-time price for this home: $${Number.isInteger(pestHint.price) ? pestHint.price : pestHint.price.toFixed(2)} (list price)`
    : '';

  // Rodent trapping notice (rodentTrappingNoticeText). The address is the
  // booking's: the picked property, else the linked estimate's (the booking
  // route stamps that one), else the customer's primary. It waits for the
  // saved-address list, which can move the booking to another property, and
  // re-asks when the customer, address or date changes. The effect keys on
  // the request alone, so its cleanup only ever drops a superseded answer.
  const trappingLineIndex = services.findIndex(isRodentTrappingLine);
  const trappingPropertyId = String((propertyPickerActive && selectedPropertyId) || linkedEstimate?.propertyId || '');
  const trappingDate = /^\d{4}-\d{2}-\d{2}$/.test(String(apptDate || '')) ? String(apptDate) : '';
  const trappingNoticeKey = selectedCustomer?.id && trappingLineIndex >= 0
    && ['ready', 'hidden', 'error'].includes(bookingPropertyState)
    ? `${selectedCustomer.id}|${trappingPropertyId}|${trappingDate}`
    : null;
  const [trappingVisits, setTrappingVisits] = useState(null);
  useEffect(() => {
    if (!trappingNoticeKey) return undefined;
    let cancelled = false;
    const [customerId, propertyId, date] = trappingNoticeKey.split('|');
    const qs = new URLSearchParams({ customerId });
    if (propertyId) qs.set('propertyId', propertyId);
    if (date) qs.set('date', date);
    adminFetch(`/admin/schedule/rodent-trapping-visits?${qs.toString()}`)
      .then((result) => { if (!cancelled) setTrappingVisits({ key: trappingNoticeKey, result }); })
      .catch(() => { if (!cancelled) setTrappingVisits({ key: trappingNoticeKey, failed: true }); });
    return () => { cancelled = true; };
  }, [trappingNoticeKey]);
  const trappingAnswer = trappingNoticeKey && trappingVisits?.key === trappingNoticeKey ? trappingVisits : null;
  const trappingNotice = trappingAnswer?.failed
    ? RODENT_TRAPPING_NOTICE_FAILED
    : rodentTrappingNoticeText(trappingAnswer?.result);

  const nearbyPropertyVisitsList = useNearbyPropertyVisits({
    selectedCustomer,
    propertyId: trappingPropertyId,
    date: trappingDate,
    techMode,
    techId,
    newCallerBookMode,
    bookingPropertyState,
  });

  const doSearch = async (val) => {
    setCustomerSearch(val);
    setCustomerSearchError('');
    setCustomerResults([]);
    const seq = ++customerSearchSeqRef.current;
    if (val.trim().length >= 2) {
      setCustomerLoading(true);
      try {
        const r = await adminFetch(`/admin/customers?search=${encodeURIComponent(val)}&limit=8&suggest=1&view=compact`);
        if (seq !== customerSearchSeqRef.current) return;
        setCustomerResults(r.customers || []);
      } catch {
        if (seq !== customerSearchSeqRef.current) return;
        setCustomerSearchError('Could not search customers. Try again.');
      } finally {
        if (seq === customerSearchSeqRef.current) setCustomerLoading(false);
      }
    } else {
      setCustomerLoading(false);
    }
  };

  const selectCustomer = (c) => {
    if (submittingRef.current || partialCommitLocked) return false;
    setSelectedCustomer(c); setOnSiteContact({ name: '', phone: '', role: '', autoText: false });
    const label = c.profileLabel && c.profileLabel !== 'Primary' ? ` - ${c.profileLabel}` : '';
    setCustomerSearch(`${c.firstName} ${c.lastName}${label}`);
    setCustomerResults([]);
    return true;
  };

  const clearSelectedCustomer = () => {
    if (submittingRef.current || partialCommitLocked) return false;
    setSelectedCustomer(null); setOnSiteContact({ name: '', phone: '', role: '', autoText: false });
    setCustomerSearch('');
    return true;
  };

  // Quick add customer. `submitQuickAdd` takes explicit confirm flags.
  // Resolves to the created customer once it is selected, else null.
  const submitQuickAdd = async (extraFlags = {}) => {
    if (quickAddSubmittingRef.current) return null;
    if (!quickAdd.firstName || !quickAdd.lastName || !quickAdd.phone) return null;
    quickAddSubmittingRef.current = true;
    setQuickAddSubmitting(true);
    try {
      const r = await adminFetch('/admin/customers/quick-add', {
        method: 'POST',
        body: JSON.stringify({ ...quickAdd, ...extraFlags }),
      });
      if (r.customer) {
        setQuickAddConflict(null);
        const selected = selectCustomer(r.customer);
        setPropertyRefresh((n) => n + 1);
        setShowQuickAdd(false);
        setQuickAdd({ firstName: '', lastName: '', phone: '', email: '', address: '', city: '', state: 'FL', zip: '', profileLabel: '' });
        // The blank address must not keep the created customer's picked
        // address as the search subject if New customer is reopened later.
        setQuickAddTarget(null);
        return selected ? r.customer : null;
      }
      return null;
    } catch (e) {
      const conflict = quickAddConflictFromError(e);
      if (conflict) { setQuickAddConflict(conflict); return null; }
      await notify('Failed to add customer: ' + e.message);
      return null;
    } finally {
      quickAddSubmittingRef.current = false;
      setQuickAddSubmitting(false);
    }
  };

  // Look the typed phone up once it is complete.
  // Only an exact ten-digit match is offered (the search also matches names,
  // notes and partial numbers); a late answer for an older number is dropped.
  // limit=500 is the list route's page cap: a ten-digit search returns a
  // handful of rows, and no profile on the number may be cut off before the
  // exact-match filter.
  const typedPhoneDigits = showQuickAdd ? quickAddPhoneDigits(quickAdd.phone) : '';
  useEffect(() => {
    const seq = ++phoneMatchSeqRef.current;
    if (!typedPhoneDigits) {
      setQuickAddPhoneMatches((m) => (m.digits ? { digits: '', customers: [] } : m));
      return undefined;
    }
    const timer = setTimeout(() => {
      adminFetch(`/admin/customers?search=${typedPhoneDigits}&limit=500&view=compact`)
        .then((r) => {
          if (seq !== phoneMatchSeqRef.current) return;
          const customers = (r.customers || []).filter((c) => quickAddPhoneDigits(c.phone) === typedPhoneDigits);
          setQuickAddPhoneMatches({ digits: typedPhoneDigits, customers });
        })
        .catch(() => {
          if (seq === phoneMatchSeqRef.current) setQuickAddPhoneMatches({ digits: typedPhoneDigits, customers: [] });
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [typedPhoneDigits]);
  const phoneMatchesShown = typedPhoneDigits && quickAddPhoneMatches.digits === typedPhoneDigits
    ? quickAddPhoneMatches.customers
    : [];
  // "Use this customer": the caller is on file, so book them as an existing
  // customer. The New customer block closes and its draft (and its address
  // search) goes with it.
  const pickPhoneMatch = (c) => {
    if (!selectCustomer(c)) return;
    setShowQuickAdd(false);
    setQuickAddConflict(null);
    setQuickAdd({ firstName: '', lastName: '', phone: '', email: '', address: '', city: '', state: 'FL', zip: '', profileLabel: '' });
    setQuickAddTarget(null);
  };

  // Compute end time. Sum line-item durations across all services on the
  // appointment; if none are picked yet, honor the duration the operator
  // dragged out on the grid (defaultDurationMinutes), else fall back to 60.
  const getEndTime = () => {
    const dur = totalDuration || 60;
    const [h, m] = windowStart.split(':').map(Number);
    const endMin = h * 60 + m + dur;
    return `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
  };

  // Group services into appointment payloads. Lines that share a cadence
  // (and interval, when custom) ride a single parent appointment as
  // add-ons; lines on different cadences fan out into their own parent
  // series so quarterly pest + monthly lawn can co-exist on this form.
  // One-time lines all share one one-time parent.
  // Group key + label include the cadence-specific config so different
  // configurations (e.g. "3rd Wed" vs "1st Mon") become separate parent
  // appointments instead of collapsing into one group.
  const groupLabel = (group) => {
    if (appointmentSubmitGroups.some((g) => g.station)) return group.lines[0].name;
    if (group.cadence === 'custom') return `Every ${group.intervalDays} days`;
    if (group.cadence === 'monthly_nth_weekday') {
      const nthOpt = NTH_OPTIONS.find((o) => o.value === parseInt(group.nth));
      const wOpt = WEEKDAY_OPTIONS.find((o) => o.value === parseInt(group.weekday));
      return `${nthOpt?.label || group.nth} ${wOpt?.label || ''}`.trim();
    }
    if (group.cadence === 'lawn_rounds_9') return LAWN_ROUNDS_LABEL;
    const found = CADENCE_OPTIONS.find((o) => o.value === group.cadence);
    return found ? found.label : group.cadence;
  };
  // The three grouping helpers below are function declarations, hoisted, because the WDO quote question (above) reads
  // the groups during render, before these lines run. They read only their arguments.
  function cadenceRankDays(svc) {
    const cadence = svc?.cadence || 'one_time';
    if (cadence === 'one_time') return Number.POSITIVE_INFINITY;
    if (cadence === 'custom') return Math.max(1, parseInt(svc.intervalDays) || 30);
    // Every selectable cadence needs a rank here: the FASTEST line in a
    // booking becomes the series parent and the rest ride it as add-ons, so a
    // cadence missing from this map falls through to the 91-day default and
    // loses that contest — a daily line would silently be serviced on a
    // weekly or monthly visit (Codex #3337 P1).
    if (cadence === 'daily') return 1;
    if (cadence === 'weekly') return 7;
    if (cadence === 'biweekly') return 14;
    if (cadence === 'lawn_rounds_9') return 42; // ranks like the 42-day 9x cadence
    const months = {
      monthly: 30,
      monthly_nth_weekday: 30,
      seasonal_feb_oct: 30, // monthly in season — ranks with the monthly cadences
      bimonthly: 60,
      quarterly: 90,
      triannual: 120,
      semiannual: 180,
      biannual: 180,
      annual: 365,
      yearly: 365,
    };
    return months[cadence] || 91;
  }
  function serviceCadenceConfig(s) {
    const cadence = s?.cadence || 'one_time';
    const wd = Number.isFinite(parseInt(s?.weekday)) ? parseInt(s.weekday) : 3;
    return {
      recurringPattern: cadence,
      recurringIntervalDays: cadence === 'custom' ? parseInt(s.intervalDays) || 30 : null,
      recurringNth: cadence === 'monthly_nth_weekday' ? parseInt(s.nth) || 3 : null,
      recurringWeekday: cadence === 'monthly_nth_weekday' ? wd : null,
    };
  }
  function groupServicesForAppointmentSubmit(rows) {
    // A quote's booking is priced and prepaid as one appointment.
    return linkedEstimate ? groupLinesByCadence(rows) : splitServiceLines(rows, ownVisits, groupLinesByCadence);
  }
  function groupLinesByCadence(rows) {
    const buildGroup = (subset) => {
      const sorted = [...subset].sort((a, b) => {
        const rank = cadenceRankDays(a) - cadenceRankDays(b);
        if (rank !== 0) return rank;
        return subset.indexOf(a) - subset.indexOf(b);
      });
      const primary = sorted[0] || subset[0];
      if (!primary) return null;
      const cfg = serviceCadenceConfig(primary);
      return {
        cadence: primary.cadence || 'one_time',
        intervalDays: cfg.recurringIntervalDays,
        nth: cfg.recurringNth,
        weekday: cfg.recurringWeekday,
        lines: [primary, ...sorted.filter((s) => s !== primary)],
      };
    };
    // Seasonal (Feb–Oct) lines can share a parent with year-round RECURRING
    // services in NEITHER direction (codex r19 P1): as parent they'd starve
    // companions of Nov–Jan visits (addons attach only to parent-generated
    // dates); as an addon they'd ride winter dates. Each seasonal line books
    // its own series. ONE-TIME lines are different (codex r23 P2): they ride
    // whichever group carries the first visit as add-ons — the server's
    // lineDueOnRecurringDate already excludes one_time add-ons from
    // follow-ups — so a seasonal + one-time save stays ONE dispatch job.
    // An office 4x quote books one series per cadence: riding a faster service, a line
    // keeps only the visits whose dates happen to match (none beside 9 lawn visits).
    // Its lines carry priceRequired, so this holds when staff remove the shrubs.
    const oneSeriesPerCadence = rows.some((s) => s.priceRequired);
    const seasonalRows = rows.filter((s) => s.cadence === 'seasonal_feb_oct');
    if (!seasonalRows.length && !oneSeriesPerCadence) {
      const solo = buildGroup(rows);
      return solo ? [solo] : [];
    }
    const oneTimeRows = rows.filter((s) => (s.cadence || 'one_time') === 'one_time');
    const yearRoundRecurring = rows.filter(
      (s) => s.cadence !== 'seasonal_feb_oct' && (s.cadence || 'one_time') !== 'one_time',
    );
    const groups = [];
    const seriesOf = (s) => (oneSeriesPerCadence ? groupKey(buildGroup([s])) : 'all');
    [...new Set(yearRoundRecurring.map(seriesOf))].forEach((series, i) => {
      groups.push(buildGroup([...yearRoundRecurring.filter((s) => seriesOf(s) === series), ...(i === 0 ? oneTimeRows : [])]));
    });
    if (!seasonalRows.length) return groups.length ? groups : [buildGroup(oneTimeRows)];
    const [firstSeasonal, ...restSeasonal] = seasonalRows;
    // seasonalIndex = this group's position among the SAME-FAMILY seasonal
    // series this save creates — the duplicate-guard recovery needs it to
    // tell "my series already exists" apart from "the guard is seeing my
    // earlier sibling" (codex r26 P1).
    const firstGroup = buildGroup(yearRoundRecurring.length
      ? [firstSeasonal]
      : [firstSeasonal, ...oneTimeRows]);
    if (firstGroup) groups.push({ ...firstGroup, seasonalIndex: 0 });
    restSeasonal.forEach((row, i) => {
      const g = buildGroup([row]);
      if (g) groups.push({ ...g, seasonalIndex: i + 1 });
    });
    return groups.filter(Boolean);
  }

  // appointmentSubmitGroups is computed above, beside the WDO quote question (the grouping helpers are hoisted).
  // "Customer's words" shows only when the words would actually be saved: the
  // server stamps a group's PRIMARY row, and grouping can promote a recurring
  // service ahead of a one-time re-service, so a re-service line riding as an
  // add-on has no row to hold them. Same predicate the submit loop uses.
  const reserviceRequestShown = reserviceRequestActive
    && appointmentSubmitGroups.some((g) => isOfficeRequestLine(g.lines[0]));
  const submitGroupLinesFor = (svc) => submitGroupLinesForService(appointmentSubmitGroups, svc, services);
  const appointmentDiscountScopeLines = appointmentDiscountScopeLinesFor(
    appointmentSubmitGroups, services,
  );
  // Codex review round 1 (PR #4656): each CANDIDATE preset must be checked
  // for a non-stackable conflict against the lines of the group ITS OWN
  // catalog scope (service_key_filter/service_category_filter) actually
  // resolves to — not a single fixed appointmentDiscountScopeLines baseline
  // (group[0], since this slice never sends an operator scope override).
  // A split seasonal/year-round booking has more than one submit group; a
  // category-scoped preset that really lands on the LATER group used to be
  // checked against the FIRST group's existing picks instead, so it could
  // stay selectable even though its actual group already carries a
  // conflicting non-stackable tier — buildAppointmentPricing (the create
  // route) never calls assertStackGroups itself, so this UI check was the
  // only thing standing between the operator and two prohibited tiers both
  // actually persisting.
  const appointmentDiscountOptions = lineDiscountPresets
    .filter((d) => APPOINTMENT_DISCOUNT_TYPES.includes(d.discount_type))
    .filter((d) => {
      // Codex pre-push audit P1 (round 5, blocked push 10 on PR #4656):
      // same fix as presetsStackableWith above — tier exclusivity is
      // independent of the arithmetic gate, so this filter now runs
      // unconditionally too (was: `if (!appointmentDiscountCompound)
      // return true;`, offering every appointment-level preset unfiltered,
      // gate off, even one conflicting with an already-picked line tier).
      const group = resolveAppointmentDiscountGroup(appointmentSubmitGroups, d, lineServiceKey);
      const groupLines = group?.lines || appointmentDiscountScopeLines;
      const chosenInGroup = groupLines
        .map((svc) => laneRow(svc.lineDiscount, { scope: `line:${services.indexOf(svc)}` }))
        .filter(Boolean);
      return stackablePresets([d], chosenInGroup, { spansAll: true }).length > 0;
    });
  // Group selection and per-line eligibility both go through the exported
  // lineMatchesDiscountScope / resolveAppointmentDiscountGroup above — one
  // scope test, so a line can never be eligible for a discount that was
  // posted to a different group (Codex r2 P1).
  const appointmentDiscountGroup = (() => {
    if (!appointmentDiscount || services.length === 0) return null;
    // Codex review round 2 P0: once committed, the LOCKED group wins over
    // a fresh resolve -- a service removal or cadence edit after the
    // commit must never retarget an unscoped discount to a group that
    // did not actually save it. If the committed group no longer exists
    // (its service was removed entirely), this correctly returns null --
    // appointmentDiscountHasNoGroup then blocks Save until the operator
    // resolves it, rather than silently re-targeting.
    if (appointmentDiscountCommittedGroupKeyRef.current) {
      const committed = appointmentSubmitGroups.find(
        (g) => groupKey(g) === appointmentDiscountCommittedGroupKeyRef.current,
      );
      return committed
        ? { key: groupKey(committed), lines: committed.lines, split: appointmentSubmitGroups.length > 1 }
        : null;
    }
    const target = resolveAppointmentDiscountGroup(
      appointmentSubmitGroups, appointmentDiscount, lineServiceKey,
    );
    return target
      ? { key: groupKey(target), lines: target.lines, split: appointmentSubmitGroups.length > 1 }
      : null;
  })();
  const appointmentDiscountReaches = (svc) => {
    if (!appointmentDiscount) return false;
    // Only the group this discount actually rides.
    if (appointmentDiscountGroup && !appointmentDiscountGroup.lines.includes(svc)) return false;
    if (!lineMatchesDiscountScope(svc, appointmentDiscount, lineServiceKey)) return false;
    // A percentage never reaches a percent-excluded line (termite bond,
    // palm injection, ...). An unknown catalog (the fetch failed) withholds
    // the line rather than previewing dollars the server will refuse —
    // same conservative rule the Edit appointment modal applies.
    if (appointmentDiscount.discount_type === 'percentage' || appointmentDiscount.discount_type === 'variable_percentage') {
      if (percentExcludedKeys === null) return false;
      if (percentExcludedKeys.has(lineServiceKey(svc))) return false;
    }
    return true;
  };
  // GitHub review round 1 P1 (PR #4656): a group can be found (its OWN
  // catalog scope matched a real submit group) while STILL reaching zero
  // lines within it — a percentage discount whose matched service(s) are
  // ALL percent-excluded (e.g. a booking that is only a termite bond) is
  // the concrete case: appointmentDiscountGroup resolves fine, but
  // appointmentDiscountReaches is false for every line in it, so the
  // preview/POST already correctly compute a $0 discount — but Save stayed
  // enabled with the discount still visibly selected, letting the operator
  // book believing it applied. Treated exactly like "no group at all": the
  // same banner, message and "Remove discount" recovery.
  const appointmentDiscountReachesNoLine = Boolean(
    appointmentDiscount && appointmentDiscountGroup
    && !appointmentDiscountGroup.lines.some((svc) => appointmentDiscountReaches(svc)),
  );
  const appointmentDiscountHasNoGroup = Boolean(
    appointmentDiscount && services.length
    && (!appointmentDiscountGroup || appointmentDiscountReachesNoLine),
  );
  const appointmentDiscountPreview = useMemo(() => {
    if (!appointmentDiscount) return { dollars: 0, total: netSubtotal, lines: null };
    // GitHub review round 2 P1 (PR #4656): stack in SUBMISSION order — each
    // submit group's own cadence-sorted lines (appointmentSubmitGroups[i].lines
    // is exactly what appointmentGroupRequestBody posts as [primary, ...addons]),
    // never raw UI insertion order. stackVisitDiscounts' fixed-credit
    // pro-rata allocation (allocateProRata) breaks an equal-remainder tie
    // by ARRAY INDEX, so a preview built from a different line order than
    // the server's own restackOccurrenceDiscounts call can put the
    // appointment credit's odd remainder cent on a DIFFERENT line than the
    // server does — which changes the FINAL total by a cent once combined
    // with other rounding (reproduced: a $100 quarterly line at 50% off, a
    // $100 monthly line, and a $10.03 appointment credit preview $142.48 in
    // UI-insertion order but the server's own monthly-first cadence order
    // produces $142.47). Results are mapped back to each service's OWN UI
    // identity below (submit order != UI order) so stackedLineDiscountAmount's
    // services.indexOf lookup still finds the right row.
    const orderedServices = appointmentSubmitGroups.flatMap((g) => g.lines);
    const stacked = stackVisitDiscounts({
      lines: orderedServices.map((s) => ({
        gross: lineEffectiveBaseAmount(s),
        lineDiscount: s.lineDiscount,
        eligible: appointmentDiscountReaches(s),
      })),
      appointmentDiscount,
      compound: appointmentDiscountCompound,
    });
    const byService = new Map(orderedServices.map((s, i) => [s, stacked.lines[i]]));
    return {
      dollars: stacked.appointmentDiscountDollars,
      total: stacked.total,
      lines: services.map((s) => byService.get(s) || null),
    };
  }, [services, selectedCustomer, mosquitoQuote, wdoQuote, wdoQuoteKey, appointmentDiscount, netSubtotal, appointmentDiscountCompound, percentExcludedKeys, appointmentSubmitGroups]);
  // ONE cadence group's fully stacked per-visit total. The appointment-level
  // discount rides exactly one group (appointmentDiscountGroup), so a group
  // that does not carry it totals to its own subtotal. Used for the prepay
  // projection, which otherwise multiplies a subtotal that never had the
  // appointment discount taken off it (Codex #4405 r3 P1).
  const groupStackedPerVisitTotal = (group) => {
    // Codex pre-push audit P1 (round 5, blocked push 9 on PR #4656): a
    // group already committed this modal session (createdGroupKeysRef,
    // declared below with committedGroupPricesRef's own fuller comment)
    // has an ALREADY-SAVED total — nothing that happens to a sibling
    // group later in this session (a discount catalog edit, a gate flip,
    // a fresh preview landing for group B) may move it. Checked FIRST,
    // ahead of the fresh-preview and local-computation paths below, both
    // of which are for a group still being priced, not one already on
    // the books.
    const frozenPrice = committedGroupPricesRef.current.get(groupKey(group));
    if (frozenPrice != null) return frozenPrice;
    // GitHub round 5 P0 (Codex, blocked push 5 on PR #4656): the group's
    // POSTED prepay total already sources from serverPreview (round 4
    // item 1) — reading it HERE too, the one function every DISPLAY of a
    // group's per-visit price already funnels through (the "N visits ×
    // $X" prepay text below, and manualPrepayPlan's own price query),
    // makes the display and the POST read the identical number by
    // construction instead of two independently-computed ones that could
    // (and, per this finding, did) diverge whenever a catalog value
    // changed mid-session — display and write no longer just HAPPEN to
    // agree, there is only the one source. Only for a FRESH preview
    // (status ready, keyed to the CURRENT inputs) — a stale/in-flight
    // preview falls through to the local computation below exactly as it
    // always has, since Submit is independently held (previewConfirming)
    // until a fresh one lands for any group this matters for.
    const freshPrice = freshPreviewGroupPrice({ serverPreview, previewRequestKey, groupKey: groupKey(group) });
    if (freshPrice != null) return freshPrice;
    const carriesAppointmentDiscount = !!appointmentDiscount
      && !!appointmentDiscountGroup
      && groupKey(group) === appointmentDiscountGroup.key;
    // GitHub round 4 P1 (Codex, blocked push 3 on PR #4656): appointmentDiscountCompound
    // is the regime the APPOINTMENT discount's own group froze at pick
    // time (and, since :3513, stays frozen at forever once that group
    // commits) — reading it here for EVERY group, not only the one that
    // actually carries the appointment discount, meant an UNRELATED
    // group's own line-discount total froze the moment the appointment
    // discount's group committed, even though nothing about the
    // unrelated group is committed at all: its own live-gate revalidation
    // (below) then compared the live gate against a snapshot that had
    // nothing to do with it, permanently failing once that snapshot could
    // no longer update. Only the group that actually carries the
    // appointment discount reads the frozen snapshot; every other group
    // tracks the LIVE gate directly, exactly as it did before the
    // appointment-discount feature's own freeze existed.
    const compound = carriesAppointmentDiscount ? appointmentDiscountCompound : stackingEnabled;
    // Codex review round 1 (PR #4656): compound=false only changes stacking
    // ORDER in stackVisitDiscounts, never its per-discount ROUNDING —
    // percentageDiscountDollars always uses cent-exact integer half-up math
    // regardless of the flag. The server's UNGATED path (discountStackingLive()
    // false, calculateDiscountDollars) keeps the OLDER float rounding
    // instead (5% of $20.70 is $1.03 there, $1.04 half-up) — so calling
    // stackVisitDiscounts here even with the gate off (and even with NO
    // appointment discount at all — this ran for every plain per-line
    // discount too) made the prepay preview/payload disagree with the
    // persisted visit total on an ordinary gate-off booking, unrelated to
    // this PR's own appointment-level feature. Reuse the pre-lane per-line
    // legacy sum whenever the regime is compound=false.
    if (!compound) {
      return group.lines.reduce((sum, s) => sum + lineEffectiveNetAmount(s), 0);
    }
    const stacked = stackVisitDiscounts({
      lines: group.lines.map((s) => ({
        gross: lineEffectiveBaseAmount(s),
        lineDiscount: s.lineDiscount,
        eligible: carriesAppointmentDiscount && appointmentDiscountReaches(s),
      })),
      appointmentDiscount: carriesAppointmentDiscount ? appointmentDiscount : null,
      compound,
    });
    return stacked.total;
  };
  // GitHub round 4 P1 (Codex, blocked push 2 on PR #4656): the submit-time
  // freshness check used to fire for EVERY group whenever
  // appointmentDiscountState was truthy at all — not whether THIS group's
  // own pricing depends on the live gate. Combined with the round-4 :3513
  // fix (appointmentDiscountGateSnapshot freezes permanently once the
  // discount's own group commits), a later live drift then made
  // appointmentDiscountCompound disagree with the live gate FOREVER — so
  // every remaining group's submit, even one carrying no discount at all,
  // kept re-entering this check and failing it, and Retry could never fix
  // it (there is nothing left to reconcile for an unrelated group).
  //
  // Deliberately the SIMPLE, conservative bar the coordinator specified —
  // carries the appointment discount, OR carries a line discount — rather
  // than a cleverer "compute both regimes and compare" derivation. That
  // empirical compare was tried first and correctly found that a LONE line
  // discount with no appointment discount at all produces the identical
  // total either way under this engine's current math (confirmed both by
  // hand-tracing stackVisitDiscounts and by running it directly — a
  // regression introduced by slice 9's own cent-exact fix landing in
  // calculateDiscountDollars unconditionally). But trusting a derivation
  // of exactly which combinations can and cannot differ is precisely the
  // class of subtle bug this file has chased for 13+ rounds — a
  // max_discount_dollars cap, a percent-exclusion interaction, or a
  // combination not yet exercised could still diverge, and a missed
  // revalidation here is a real money bug while an unneeded one just costs
  // a round-trip. Subsumes the old collectPrepay/manual-prepay-specific
  // check too — groupStackedPerVisitTotal (the prepay total's own input)
  // depends on the exact same two conditions.
  //
  // createdGroupKeysRef / committedGroupPricesRef / committedGroupKeysVersion
  // / partialCommitLocked / committedLineIdsRef are all declared at the
  // very top of the component now (round 5 P1 follow-up) — see their own
  // fuller comments there.
  // A misting refill (GATE_MOSQUITO_MISTING) is priced by the server from the accepted misting estimate, so its group is previewed
  // and its create POST is bound to the previewed price (expected_price) like a discounted group. The catalog price on the line is
  // only the Standard placeholder.
  const isMistingRefillLine = (svc) => lineServiceKey(svc) === 'mosquito_misting_refill';
  const groupRegimeDependent = (group, carriesDiscount) => (
    carriesDiscount || group.lines.some((s) => s.lineDiscount) || group.lines.some(isMistingRefillLine)
  );
  // GitHub round 4 item 2 (Codex, blocked push 2 on PR #4656):
  // server-authoritative preview verification. Built with the SAME fields
  // the submit loop itself posts (appointmentGroupRequestBody /
  // recurringGroupRequestFields / lineDiscountFields all read from these
  // same closures) so the request this sends and the request
  // submitAppointments actually posts describe the identical booking —
  // preview==create parity by construction against POST /admin/schedule/preview,
  // the literal same buildAppointmentPricing the create route calls,
  // rather than a second hand-derivation. Built ONLY for groups whose own
  // pricing depends on the live gate (groupRegimeDependent) — a plain,
  // discount-free booking has nothing here to verify and this array stays
  // empty, so previewConfirming below never blocks it.
  // An appointment an earlier try of this save already booked: the retry, the price preview and the WDO price check
  // skip it.
  const groupBookedThisSession = (group) => createdGroupKeysRef.current.has(groupKey(group)) || groupAlreadyCommitted(group);
  const previewGroupRequests = useMemo(() => {
    if (!selectedCustomer) return [];
    return appointmentSubmitGroups
      .map((group) => {
        const key = groupKey(group);
        // Codex pre-push audit P1 (round 5): a group already committed
        // this modal session (see createdGroupKeysRef's own comment,
        // above groupRegimeDependent) has nothing left to verify — submit
        // itself skips it (line ~3408), so re-requesting it here only
        // risks blocking the REMAINING groups on its own discount (which
        // may since be deactivated/changed) and repricing its already-
        // saved total out from under it. groupAlreadyCommitted (per-line
        // lineId identity, round 5 P1 follow-up), not a raw key lookup —
        // the form is read-only post-commit (partialCommitLocked) so the
        // two should never disagree in practice, but this is the line-
        // level check that stays correct even if they somehow did.
        if (groupBookedThisSession(group)) return null;
        const carriesDiscount = !!appointmentDiscount && !!appointmentDiscountGroup && key === appointmentDiscountGroup.key;
        if (!groupRegimeDependent(group, carriesDiscount)) return null;
        const [primary, ...extras] = group.lines;
        const groupIsRecurring = group.cadence !== 'one_time';
        // GitHub round 5 P1 (Codex, blocked push 5): the REAL submit body
        // (appointmentGroupRequestBody, in submitAppointments below) does
        // NOT gate the primary's zero-vs-null on a per-line mosquito
        // preserveZero flag the way an addon's basePrice does — it uses
        // groupHasPrice (does ANY line in the group carry an entered
        // price) together with the group's own blank-auto-mosquito flag.
        // This used to diverge from that (amountOrNull(...,
        // primaryPreserveZero) with preserveZero gated to mosquito-only),
        // so an ordinary non-mosquito primary EXPLICITLY priced at $0
        // previewed as null (server substitutes the catalog price) while
        // the real POST correctly sent 0 — an inflated preview that, with
        // a discounted paid add-on and prepay collection, posted a HIGHER
        // total than the preview showed and the server's own
        // PREPAY_TOTAL_DIVERGED check then rejected. Mirrors
        // appointmentGroupRequestBody's own formula exactly now.
        const groupHasPrice = groupShowsPrice(group.lines);
        return {
          key,
          customerId: selectedCustomer.id,
          scheduledDate: apptDate,
          serviceType: primary?.name,
          serviceId: primary?.id || null,
          primaryLinePrice: lineIsBlankServerPriced(primary) ? null : (groupHasPrice ? lineBaseAmount(primary) : null),
          primaryLineDiscount: primary?.lineDiscount ? lineDiscountFields(primary.lineDiscount, lineDiscountAmount(primary)) : undefined,
          serviceAddons: extras.map((s) => {
            const preserveZero = lineIsServerPriced(s) && lineHasEnteredPrice(s);
            return {
              // GitHub round 4 P1 (Codex, blocked push 3): the real POST's
              // own addons array (below, in submitAppointments) always
              // carries serviceId — buildAppointmentPricing uses it to
              // resolve the add-on's OWN service_key/category, which
              // service-key/category-scoped discount eligibility and the
              // percent-exclusion catalog both key off. Missing here, an
              // appointment discount scoped to an add-on's service could
              // preview as ineligible even though the real POST (which
              // does send the id) accepts it.
              serviceId: s.id || null,
              name: s.name,
              basePrice: amountOrNull(lineBaseAmount(s), preserveZero),
              ...lineDiscountFields(s.lineDiscount, lineDiscountAmount(s)),
            };
          }),
          ...(carriesDiscount ? {
            discountId: appointmentDiscount.id,
            discountType: appointmentDiscount.discount_type,
            discountAmount: appointmentDiscount.amount,
          } : {}),
          isRecurring: groupIsRecurring,
          recurringCount: groupIsRecurring ? (plannedRecurringCount(recurringCount) ?? undefined) : undefined,
          collectPrepay: groupIsRecurring ? !!collectPrepay : undefined,
          // The refill's solution comes from the accepted misting estimate for THIS house, and a blank WDO line's table
          // price from THIS home, so the preview names the same property and estimate the create POST will
          // (appointmentGroupRequestBody).
          ...(group.lines.some((s) => isMistingRefillLine(s) || lineIsBlankWdo(s)) ? {
            propertyId: propertyPickerActive && selectedPropertyId ? selectedPropertyId : undefined,
            sourceEstimateId: linkedEstimate?.id || undefined,
          } : {}),
        };
      })
      .filter(Boolean);
    // appointmentSubmitGroups is recomputed fresh every render from
    // `services`, so listing it (not just services) is what actually
    // catches a cadence-only edit with no discount change at all — same
    // reasoning as existingSelectionConflict's own dependency list above.
  }, [appointmentSubmitGroups, services, selectedCustomer, apptDate, appointmentDiscount, appointmentDiscountGroup, recurringCount, collectPrepay, committedGroupKeysVersion, propertyPickerActive, selectedPropertyId, linkedEstimate, wdoQuote, wdoQuoteKey]);

  // --- WaveGuard tier auto-preselect (owner ruling 2026-09-26: "auto-fill,
  // staff can remove it") — three real Silver customers were booked at full
  // price from admin because nothing on this form ever picked their tier
  // discount for them. Silently stamps a recurring line's discount slot
  // exactly like a manual pick would (the same base-amount/preview-cap
  // guards applyLineDiscount enforces), but never toasts or blocks on them
  // — an automatic action that can't yet apply just skips, and the effect
  // below tries again on the next relevant change (a price typed in, a
  // line added, a group reshaped).
  const applyAutoTierDiscount = (idx, discount, tier) => {
    if (partialCommitLocked) return;
    const targetGroup = appointmentSubmitGroups.find((g) => g.lines.includes(services[idx]));
    if (targetGroup && wouldExceedPreviewGroupCap({ previewGroupRequests, targetKey: groupKey(targetGroup), cap: PREVIEW_GROUP_CAP })) return;
    const base = lineEffectiveBaseAmount(services[idx]);
    if (base <= 0 || previewLineDiscount(discount, base) <= 0) return;
    setServices((arr) => arr.map((s, i) => (i === idx ? {
      ...s,
      lineDiscount: {
        id: discount.id,
        name: discount.name,
        discount_type: discount.discount_type,
        amount: discount.amount,
        max_discount_dollars: discount.max_discount_dollars,
        // Tags this pick as OURS, never an operator's own choice — read by
        // clearLineDiscount's autoTierDismissed bookkeeping and by the
        // "Auto-applied" hint below. autoTier is frozen at the moment this
        // was picked (never re-derived from selectedCustomer.tier later,
        // which the customer-change effect below may since have moved on).
        autoApplied: true,
        autoTier: tier,
      },
    } : s)));
  };
  // A customer change re-evaluates from scratch: clear this session's
  // dismissals and any still-auto-applied discount (one picked for the
  // PREVIOUS customer's tier would otherwise survive, unremovable, onto a
  // newly selected different customer) so the effect just below picks
  // correctly for whoever is selected now — or applies nothing at all for
  // a Bronze/None/One-Time customer.
  const autoTierCustomerId = selectedCustomer?.id ?? null;
  useEffect(() => {
    setAutoTierDismissed({});
    setServices((arr) => arr.map((s) => (s.lineDiscount?.autoApplied ? { ...s, lineDiscount: null } : s)));
  }, [autoTierCustomerId]);
  useEffect(() => {
    if (partialCommitLocked || !selectedCustomer) return;
    const tier = selectedCustomer.tier;
    if (!AUTO_TIER_ELIGIBLE.includes(tier)) return;
    const prepaid = !!(collectPrepay || billAsAnnualPrepay || billAsManualPrepay);
    services.forEach((svc, idx) => {
      const key = svc.lineId || idx;
      // Codex #4944 r1 P1: an auto pick is only ever added by this effect,
      // so it must also come OFF here when the line stops qualifying (a
      // cadence switched to one-time, a prepay option turned on, an
      // estimate linked). Not an operator dismissal — the line gets it
      // back if it qualifies again.
      if (svc.lineDiscount?.autoApplied) {
        if (!autoTierLineStillEligible({ cadence: svc.cadence, linkedEstimate: !!linkedEstimate, linePrepaid: prepaid })) {
          setServices((arr) => arr.map((s, i) => (i === idx && s.lineDiscount?.autoApplied ? { ...s, lineDiscount: null } : s)));
        }
        return;
      }
      const discount = autoTierDiscountForLine({
        customerTier: tier,
        cadence: svc.cadence,
        linkedEstimate: !!linkedEstimate,
        linePrepaid: prepaid,
        hasLineDiscount: !!svc.lineDiscount,
        autoTierRemoved: !!autoTierDismissed[key],
        offeredDiscounts: offeredLineDiscounts(idx),
      });
      if (discount) applyAutoTierDiscount(idx, discount, tier);
    });
  }, [
    selectedCustomer, services, linkedEstimate, collectPrepay, billAsAnnualPrepay,
    billAsManualPrepay, discountPresets, appointmentDiscount, appointmentDiscountGroup,
    autoTierDismissed, partialCommitLocked,
  ]);

  const previewRequestKey = previewGroupRequests.length ? JSON.stringify(previewGroupRequests) : '';
  const [serverPreview, setServerPreview] = useState({ status: 'idle', forKey: '', regime: null, byKey: new Map() });
  // Bumping this forces the effect below to re-run even when
  // previewRequestKey itself hasn't changed — the manual Retry action for
  // a 'ready' response that still carries a per-group error (below).
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);
  useEffect(() => {
    if (!previewRequestKey) {
      setServerPreview({ status: 'idle', forKey: '', regime: null, byKey: new Map() });
      return undefined;
    }
    setServerPreview((prev) => (prev.forKey === previewRequestKey ? prev : { ...prev, status: 'loading' }));
    let cancelled = false;
    let retryTimer = null;
    // GitHub round 4 P1 (Codex, blocked push 4): a 'ready' response that
    // still carries a per-group error (an unavailable discount, a
    // transient pricing failure the server itself caught and reported)
    // used to disable Save with no explanation and no way out — this
    // status IS success from the fetch's own point of view, so the
    // fetch-failure retry loop below never engaged. Armed ONCE per
    // request key: if the very first attempt lands 'ready' with an error,
    // retry automatically one more time (the transient case resolves
    // itself); a SECOND error is presumed real (a genuinely unavailable
    // discount) and surfaces through discountSaveBlockedReason's own
    // banner with a manual Retry button instead of looping forever.
    let autoRetriedOnGroupError = false;
    const attempt = (delayMs, attemptNumber) => {
      retryTimer = setTimeout(async () => {
        try {
          const groups = JSON.parse(previewRequestKey);
          const r = await adminFetch('/admin/schedule/preview', { method: 'POST', body: JSON.stringify({ groups }) });
          if (cancelled) return;
          const byKey = new Map((Array.isArray(r?.results) ? r.results : []).map((row) => [row.key, row]));
          setServerPreview({ status: 'ready', forKey: previewRequestKey, regime: r?.regime ?? null, byKey });
          const hasGroupError = groups.some((g) => {
            const row = byKey.get(g.key);
            return !row || typeof row.error === 'string';
          });
          if (hasGroupError && !autoRetriedOnGroupError) {
            autoRetriedOnGroupError = true;
            attempt(1200, attemptNumber + 1);
          }
        } catch (_e) {
          if (cancelled) return;
          // Codex P2 (round 5, blocked push 10 on PR #4656): a 4xx is the
          // SERVER refusing this exact request — e.g. more submit groups
          // than the /preview route's own 12-group batch cap (a booking
          // with enough regime-dependent lines) — and retrying it changes
          // nothing; every attempt would refuse identically. Classified
          // 'failed' (terminal, never auto-retried) and surfaced through
          // discountSaveBlockedReason's own banner with a manual Retry
          // button (the same recovery previewGroupError already uses) —
          // "manual Retry" here mainly buys a chance to edit the booking
          // first (remove a line), not a hope the SAME request now works.
          if (_e?.status >= 400 && _e.status < 500) {
            setServerPreview({
              status: 'failed', forKey: previewRequestKey, regime: null, byKey: new Map(),
              errorMessage: _e.body?.error || _e.message || 'the request could not be confirmed',
            });
            return;
          }
          // GitHub round 4 P1 (Codex, blocked push 3): a transient FETCH
          // failure used to leave serverPreview stuck at 'error' forever
          // for unchanged inputs — this effect only re-runs when
          // previewRequestKey itself changes, so a plain fail-closed left
          // Save disabled indefinitely with no way out short of editing
          // the booking. Self-healing retry instead (capped backoff,
          // unlimited attempts — this is a read-only verification fetch,
          // not a write, so repeating it costs nothing but a request): the
          // operator sees "Confirming…" persist rather than a dead end,
          // and it resolves itself the moment connectivity/the server
          // recovers, with no manual Retry click required.
          setServerPreview({ status: 'error', forKey: previewRequestKey, regime: null, byKey: new Map() });
          attempt(Math.min(delayMs * 2, 8000), attemptNumber + 1);
        }
      }, delayMs);
    };
    attempt(350, 0);
    return () => { cancelled = true; clearTimeout(retryTimer); };
  }, [previewRequestKey, previewRetryNonce]);
  // A blank WDO line goes to the preview with no price: the server prices it from the table itself. A WDO price shown again
  // with a new amount (Save or Book read it again) leaves that request as it was, so the preview is read again here. Else a
  // credit's split stays at the old price, and every save is refused as PRICE_DIVERGED until a reload (pre-push audit P1).
  const shownWdoPrice = wdoQuoteShown ? wdoQuote.price : null;
  const lastShownWdoPriceRef = useRef(null);
  useEffect(() => {
    if (shownWdoPrice == null) return;
    const before = lastShownWdoPriceRef.current;
    lastShownWdoPriceRef.current = shownWdoPrice;
    if (before == null || before === shownWdoPrice || !previewRequestKey) return;
    setServerPreview((prev) => ({ ...prev, status: 'loading' }));
    setPreviewRetryNonce((n) => n + 1);
  }, [shownWdoPrice, previewRequestKey]);
  // Submit is held (disabled, via canSubmit below) while ANY
  // regime-dependent group's server-confirmed preview hasn't landed for
  // the CURRENT inputs yet, so there is no window in which a click can
  // post against a stale or in-flight regime. Retries automatically on
  // failure (see the effect above), so this never gets permanently stuck
  // — the operator just waits for the button to re-enable and clicks
  // again, with no separate "Confirming…" label (the plain disabled
  // state was kept deliberately: this file's own test suite has three
  // dozen+ getByRole('button', { name: 'Schedule appointment' }) sites,
  // a stable label lets them keep capturing one DOM reference instead of
  // re-querying after every state change).
  // Codex pre-push audit, round 6 structural fix: ONE verdict per submit
  // group, computed by the exported canSubmitGroup predicate above — the
  // SAME function the submit loop calls again immediately before each
  // group's own POST, this time with the FRESH live-probe result
  // (ensureStackingFresh()). There is no synchronously-fresh probe result
  // available at render time (a real probe is a network round trip), so
  // this DISPLAY-level call passes serverPreview.regime as its own
  // liveRegime — the regime check becomes a no-op BY CONSTRUCTION here
  // (a value trivially agreeing with itself), leaving the other four
  // checks (confirming / error / conflict / null price) as what actually
  // gates the button. The regime-vs-live-probe and regime-vs-
  // appointmentDiscountGateSnapshot comparisons (round 6 P1 :3788) are
  // only ever MEANINGFUL against a genuinely fresh probe, so they are
  // deferred entirely to the submit loop's own call — a button that
  // reads enabled can still have its click intercepted and held there,
  // exactly as it always could.
  const groupSubmitVerdicts = appointmentSubmitGroups
    // A group already committed this modal session has nothing left to
    // verify (it is excluded from previewGroupRequests for the exact same
    // reason — round 5's own committed-group fix) — including it here
    // would read its now-absent preview row as a permanent 'error',
    // blocking Submit forever over a group that already saved.
    .filter((group) => !groupAlreadyCommitted(group))
    .map((group) => {
      const key = groupKey(group);
      const carriesDiscount = !!appointmentDiscount && !!appointmentDiscountGroup && appointmentDiscountGroup.key === key;
      return {
        key,
        verdict: canSubmitGroup({
          regimeDependent: groupRegimeDependent(group, carriesDiscount),
          groupKey: key,
          serverPreview,
          previewRequestKey,
          liveRegimeKnown: true,
          liveRegime: serverPreview.regime,
          carriesAppointmentDiscount: carriesDiscount,
          appointmentDiscountGateSnapshot: carriesDiscount ? serverPreview.regime : appointmentDiscountGateSnapshot,
        }),
      };
    });
  const blockedGroupVerdict = groupSubmitVerdicts.find((v) => !v.verdict.ok);
  // 'regime-mismatch' cannot appear in blockedGroupVerdict (the DISPLAY
  // verdict above deliberately feeds canSubmitGroup a liveRegime that
  // trivially agrees with itself — see that computation's own comment),
  // so this only ever reads the "preview hasn't landed for the current
  // inputs yet" reason. A genuine regime disagreement is caught by the
  // SAME predicate at actual submit time, with a real fresh probe —
  // no named banner there either (see the submit loop's own invalidate-
  // and-refetch comment), just a held Submit that self-heals.
  const previewConfirming = blockedGroupVerdict?.verdict.reason === 'confirming';
  // GitHub round 4 P0 (Codex, blocked push 3): landing a response was
  // being treated as "confirmed" without ever reading it — the preview's
  // own per-group price/error was fetched and then ignored. Submit now
  // holds when the server's OWN preview could not price a group we are
  // about to post at all (a discount catalog row deleted/deactivated
  // mid-session, a scope/eligibility rejection, etc.) — the same class of
  // drift (a catalog value changed, not just the gate) this endpoint
  // exists to catch.
  const previewGroupError = blockedGroupVerdict?.verdict.reason === 'error' ? { key: blockedGroupVerdict.key } : null;
  // Codex pre-push audit, round 6 P2 (:3214): a preview row that priced
  // fine but carries the server's OWN stackGroupConflict verdict (the
  // client's local existingSelectionConflict can be looking at a stale
  // catalog while the server already sees a real one — stack_group
  // metadata changing after the modal loaded it) blocks exactly like any
  // other preview-confirmed reason, named with the conflicting presets.
  const previewGroupConflict = blockedGroupVerdict?.verdict.reason === 'conflict' ? blockedGroupVerdict.verdict.conflict : null;
  // Codex pre-push audit, round 6 P1 (:3837): a CONFIRMED null price (a
  // variable-priced service still unpriced) must block outright, not
  // silently omit expected_price at the write boundary — the create
  // route would then have nothing to compare a later-resolved price
  // against.
  const previewPriceRequired = blockedGroupVerdict?.verdict.reason === 'price-required';
  // GitHub round 4 P1 (:3916, Codex, blocked push 4): a 'ready' status
  // with a per-group error is a SUCCESSFUL fetch — the auto-retry above
  // (armed once) covers a transient failure; a SECOND error means Save
  // needs an explicit, visible reason and an explicit, visible way out,
  // not a silently-disabled button.
  const retryPreviewGroups = () => setPreviewRetryNonce((n) => n + 1);
  // Codex P2 (round 5, blocked push 10 on PR #4656): a PERMANENT preview
  // failure (the fetch effect's own 4xx branch) — same "named reason,
  // visible Retry" contract as previewGroupError, never a silent
  // forever-disabled Save.
  const previewFailed = serverPreview.status === 'failed' && serverPreview.forKey === previewRequestKey;
  const stackedLineDiscountAmount = (svc) => {
    const i = services.indexOf(svc);
    const restated = appointmentDiscountPreview.lines?.[i];
    return restated ? restated.lineDiscountDollars : lineDiscountAmount(svc);
  };
  // GitHub round 5 P0 (Codex, blocked push 6 on PR #4656): "Total" (and
  // "Discounts", derived from it below so the two always agree) used to
  // read appointmentDiscountPreview.total — the LOCAL client engine,
  // never the server preview — so a catalog discount changing mid-session
  // could leave the displayed Total stale (still $90) even after a fresh
  // /preview confirmed the server would actually persist $95, with
  // nothing to stop Save. groupStackedPerVisitTotal already does the
  // fresh-preview-or-local-fallback read per group (used by the "N
  // visits × $X" prepay text and the real POST body already) — summed
  // across every submit group, it's the SAME authoritative figure for
  // the overall booking Total too. Discounts is derived FROM this total
  // (subtotal minus it), not independently re-computed, so Total and
  // Discounts can never disagree with each other the way an
  // independently-stale Discounts figure could.
  const displayedTotal = appointmentSubmitGroups.reduce((sum, g) => sum + groupStackedPerVisitTotal(g), 0);
  const displayedDiscounts = Math.max(0, Math.round((subtotal - displayedTotal) * 100) / 100);
  // The misting refills the server priced for this booking (solution and per-application price), shown only from a FRESH preview.
  const mistingRefillNotes = serverPreview.status === 'ready' && serverPreview.forKey === previewRequestKey
    ? appointmentSubmitGroups.flatMap((g) => (serverPreview.byKey?.get(groupKey(g))?.mistingRefills || []))
    : [];

  // Recurring preview — for each cadence group, produce up to 4 future
  // dates Virginia will land on. Honors skip-weekends shift so what's
  // shown matches what gets saved. Renders below the Visits input.
  const recurringPreview = useMemo(() => {
    if (!apptDate) return [];
    const groups = groupServicesForAppointmentSubmit(services);
    const recurring = groups.filter((g) => g.cadence !== 'one_time');
    if (recurring.length === 0) return [];
    const parsedCount = Number.parseInt(recurringCount, 10);
    const isFixed = Number.isInteger(parsedCount) && parsedCount >= 2;
    // Server treats recurringCount as TOTAL visits (initial + children) and
    // spawns plannedCount - 1 children in BOTH modes (ongoing pre-seeds a
    // 4-visit rolling window = parent + 3 children; fixed-count count=N =
    // parent + N-1 children). The preview shows future-only chips, so the
    // chip count must match plannedCount - 1 for both modes.
    const plannedCount = isFixed ? parsedCount : 4;
    const limit = Math.min(Math.max(plannedCount - 1, 0), 4);
    const dir = weekendShift === 'back' ? 'back' : 'forward';
    return recurring.map((group) => {
      // Dedupe + iterate until we've collected `limit` unique dates so
      // the chips reflect the server's spawn behavior (which now skips
      // duplicate weekend-shifted dates and keeps going until N children
      // are inserted).
      const dates = [];
      const seen = new Set();
      seen.add(String(apptDate || '').split('T')[0]);
      const maxAttempts = limit * 4 + 30;
      // Server spawn loops start at i=1. For monthly_nth_weekday, i=0
      // returns the Nth weekday of the CURRENT month (which can be in the
      // past relative to apptDate), so the preview must start from 1 too
      // — otherwise a 3rd-Wed series anchored on April 20 would show
      // April 15 as the first chip while the calendar's first child is
      // actually May.
      let attempt = 1;
      while (dates.length < limit && attempt < maxAttempts) {
        const opts = { intervalDays: group.intervalDays, nth: group.nth, weekday: group.weekday };
        const raw = nextRecurringDate(apptDate, group.cadence, attempt, opts);
        attempt++;
        const shifted = clampSeasonClient(
          shiftPastWeekendClient(raw, !!skipWeekends, dir), group.cadence, !!skipWeekends,
        );
        const key = shifted.toISOString().split('T')[0];
        if (seen.has(key)) continue;
        seen.add(key);
        dates.push(shifted);
      }
      return { group, dates };
    });
    // Deliberately keyed on the scheduling inputs only.
  }, [services, apptDate, recurringCount, skipWeekends, weekendShift, linkedEstimate, ownVisits]);

  // The booking shape the annual-prepay preview prices, plus the reasons the
  // CLIENT already knows make it unsellable (no server round-trip needed).
  // Add-on lines and booster months are passed through as flags rather than
  // filtered — the server owns those answers, including the reason text.
  //
  // targetKey identifies WHICH submitted series the prepay covers: a split
  // save posts one series per cadence group, and the mint covers exactly one.
  const manualPrepayPlan = useMemo(() => {
    const groups = groupServicesForAppointmentSubmit(services);
    const group = groups[0] || null;
    if (!selectedCustomer || !group || group.cadence === 'one_time') {
      return { query: null, localBlock: null, targetKey: null };
    }
    // A seasonal + year-round booking splits into TWO recurring series, each
    // posted separately, but one prepay invoice covers ONE series (Codex
    // #3161 r2 P1). Selling it here would prepay the first and leave the
    // other billing per application under a toast that says the year is paid.
    if (groups.filter((g) => g.cadence !== 'one_time').length > 1) {
      return {
        query: null,
        targetKey: null,
        localBlock: 'can’t be sold on a booking that splits into more than one recurring series — book them separately',
      };
    }
    // GATE_DISCOUNT_STACKING (Codex pre-push audit P1): the raw per-line net
    // sum carries only each line's OWN discount — an appointment-level
    // discount riding this same group (groupStackedPerVisitTotal folds both
    // in, exactly like the recurring-series prepay projection above) is
    // otherwise invisible here. Previewing and posting the higher unstacked
    // price let the annual invoice mint at a total the visit itself would
    // never bill, so the post-booking assertManualPrepayMintEligible check
    // (comparing this posted price against the freshly recomputed visit
    // total) failed and the appointment booked with no prepay invoice at
    // all — a silent drop, not an error the operator could act on.
    const price = groupStackedPerVisitTotal(group);
    return {
      targetKey: groupKey(group),
      localBlock: null,
      // GitHub review round 5 P1 (Codex, on a80ec67565): groupStackedPerVisitTotal
      // reads stackingEnabled (for a group carrying no appointment
      // discount) and, via freshPreviewGroupPrice, serverPreview/
      // previewRequestKey — none of which were in this memo's own
      // dependency array below. A background gate flip, or a fresh
      // server preview landing, while none of the LISTED deps changed
      // (an ordinary line-only-discount booking, no appointment discount,
      // no cadence/customer edit) left this memo un-recomputed — a stale
      // per-visit price on the "Bill annual prepay" control's own GET
      // /annual-prepay-preview query. The eventual mint stays protected
      // regardless (assertManualPrepayMintEligible re-fetches and
      // compares against the committed series before invoicing), so this
      // was a stale DISPLAY, not a silent wrong charge — closed anyway,
      // matching every other staleness class this PR closed elsewhere.
      query: {
        customerId: String(selectedCustomer.id),
        serviceType: group.lines[0]?.name || '',
        price: String(price),
        cadence: group.cadence,
        intervalDays: String(group.intervalDays || ''),
        hasAddons: String(group.lines.length > 1),
        hasBoosters: String(group.lines.some((s) => Array.isArray(s.boosterMonths) && s.boosterMonths.length > 0)),
        // The coverage seeder can't reproduce a weekend rule on the visits it
        // fills in after the booked ones, so the server refuses those series —
        // send it pre-save too, or the control would price a year it can't sell.
        skipWeekends: String(!!skipWeekends),
        // A capped series sells fewer visits than a prepaid year covers, so
        // the server refuses it — send the cap, don't let the control price a
        // year the booking won't put on the schedule.
        recurringCount: String(recurringCount || ''),
        firstVisitDate: String(apptDate || '').split('T')[0],
        windowStart,
      },
    };
    // committedGroupKeysVersion (round 5 P1 follow-up, PR #4656): the SAME
    // sibling-dependency fix as previewGroupRequests above — this group's
    // price now also freezes at commit via groupStackedPerVisitTotal's own
    // committedGroupPricesRef check, and nothing else in this list changes
    // on a bare commit, so this memo would otherwise keep the pre-commit
    // (possibly now-stale) price until an unrelated edit forced a recompute.
  }, [services, selectedCustomer, mosquitoQuote, wdoQuote, wdoQuoteKey, apptDate, windowStart, skipWeekends, recurringCount, appointmentDiscount, appointmentDiscountGroup, appointmentDiscountCompound, percentExcludedKeys, stackingEnabled, serverPreview, previewRequestKey, committedGroupKeysVersion, linkedEstimate, ownVisits]);
  const manualPrepayQuery = manualPrepayPlan.query;

  // Preview fetch. Runs whenever the control is on screen — NOT only once
  // armed — so the operator sees the real price on the button and an
  // ineligible booking disables it with the reason BEFORE clicking. Read-only
  // and debounced, so typing a rate doesn't fire a request per keystroke; the
  // LAST response wins via the cancelled flag.
  //
  // Every query change CLEARS the previous answer and disarms the choice
  // (Codex #3161 r2 P1): a price or cadence edit invalidates the total the
  // operator agreed to, and leaving prepay armed against a stale-but-eligible
  // response would invoice an amount they never saw.
  const manualPrepayQueryKey = manualPrepayQuery ? JSON.stringify(manualPrepayQuery) : '';
  useEffect(() => {
    setManualPrepay(null);
    setBillAsManualPrepay(false);
    if (!prepayOnBookAvailable || linkedEstimate || !manualPrepayQueryKey) {
      setManualPrepayLoading(false);
      return undefined;
    }
    let cancelled = false;
    setManualPrepayLoading(true);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams(JSON.parse(manualPrepayQueryKey));
        const r = await adminFetch(`/admin/schedule/annual-prepay-preview?${params}`);
        if (!cancelled) setManualPrepay(r);
      } catch (e) {
        // A failed probe must not read as "eligible" — fail toward the
        // choice being unavailable, with the reason visible.
        if (!cancelled) setManualPrepay({ eligible: false, blockReason: `couldn’t be priced: ${e.message}` });
      } finally {
        if (!cancelled) setManualPrepayLoading(false);
      }
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [prepayOnBookAvailable, linkedEstimate, manualPrepayQueryKey]);

  // Armed ONLY against a resolved, eligible, priced preview — never while one
  // is in flight. This is the single condition the button and the submit both
  // read, so a choice can't survive in a state where the operator hasn't seen
  // the amount.
  const manualPrepayEligible = manualPrepay?.eligible === true;
  const manualPrepayArmable = prepayOnBookAvailable && !linkedEstimate && !manualPrepayPlan.localBlock
    && manualPrepayEligible && !manualPrepayLoading;
  useEffect(() => {
    if (!manualPrepayArmable) setBillAsManualPrepay(false);
  }, [manualPrepayArmable]);

  // Compute window_end given a start time and a duration in minutes.
  const computeWindowEnd = (start, durationMin) => {
    const [h, m] = start.split(':').map(Number);
    const endMin = h * 60 + m + Math.max(durationMin || 0, 30);
    return `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
  };

  // Advisory slot-conflict hint for the manual Date/Time row (also re-runs
  // when applySlot writes apptDate/windowStart). Warn-only — Book never
  // keys off it. Span mirrors the submit: groups all POST the same
  // scheduledDate + windowStart with their own summed duration, so the
  // union of booked windows is start + the longest time any group holds.
  const slotCheckDuration = groupServicesForAppointmentSubmit(services).reduce((max, group, _i, groups) => Math.max(max, heldMinutes(group, groups)), 0);
  const { conflicts: slotConflicts, shiftWarning: slotShiftWarning } = useSlotConflicts({
    date: apptDate ? String(apptDate).split('T')[0] : null,
    // The chosen technician scopes the overlap warning to that route (server
    // side, only with GATE_MULTI_TECH_CONFIRM); auto mode stays tech-blind.
    technicianId: techMode === 'choose' && techId ? techId : undefined,
    windowStart, ...slotCustomerContext(selectedCustomer, selectedBookingProperty),
    windowEnd: windowStart && slotCheckDuration > 0
      ? computeWindowEnd(windowStart, slotCheckDuration)
      : null,
  });
  // Advisory drive-detour suggestions for the picked day — a chip only sets
  // the start time (window end is derived from durations at submit).
  // No customer yet (a new caller): the New customer
  // block's picked address is the search subject instead. Only while the
  // block is open: collapsing it hides the address, so the chips for it go too.
  const addressOnlyTimes = !selectedCustomer && showQuickAdd && !!quickAddTarget;
  // A chip was scored for one technician, so taking it books that technician
  // (leaving Auto would let assignment land elsewhere and falsify the
  // advertised detour). Not in address-only mode: no service is known yet,
  // so that technician may not perform the one added next, and pinning them
  // would scope the later re-check to their route and hide the mismatch
  // (Codex #6411 r1 on the retired drawer). Day and hour only, then.
  const adoptChipTechnician = (slot) => {
    if (addressOnlyTimes || !slot.technicianId) return;
    setTechMode('choose');
    setTechId(slot.technicianId);
    appliedSuggestionRef.current = true;
  };
  const bestTimesTarget = addressOnlyTimes ? quickAddTarget : bookingPropertyTarget(selectedBookingProperty);
  // One search answers the open-times box.
  const { availability } = useBestTimes({
    date: apptDate ? String(apptDate).split('T')[0] : null,
    customerId: selectedCustomer?.id, propertyId: bestTimesPropertyId(addressOnlyTimes, selectedBookingProperty),
    addressOnly: addressOnlyTimes,
    // Rank at the CHOSEN property, not the customer's primary.
    address: bestTimesTarget.address,
    lat: bestTimesTarget.lat,
    lng: bestTimesTarget.lng,
    // Before a service is picked the search stands on a 30-minute visit
    // (owner 2026-10-24); the lines' own durations take over once added.
    durationMinutes: slotCheckDuration > 0 ? slotCheckDuration : PRE_SERVICE_SEARCH_MINUTES,
    // Chosen technician scopes the search — auto mode searches all techs.
    technicianId: techMode === 'choose' && techId ? techId : undefined,
    serviceTypes: services.map((svc) => svc?.name).filter(Boolean),
    // Same order as serviceTypes: the selected catalog row's key.
    serviceKeys: services.filter((svc) => svc?.name).map((svc) => (svc?.service_key ?? svc?.serviceKey) || ''),
    // A row books its technician (adoptChipTechnician), so the list ranks
    // every technician's route. Address-only: no row pins a technician.
    techPick: !addressOnlyTimes,
    // The route check Edit uses, on a new stop at this address
    // (the server decides).
    arrivalWindows: true,
  });

  // Submit
  // Everything a Save posts or acts on after it posts that the office can change while it re-reads a price (saveFormMoved;
  // pre-push audit P0, P1): the lines, the property, the WDO price question (customer, property, linked estimate), the day,
  // time and tech, the notes and the customer's words, the repeat and prepay choices, the appointment discount, the
  // messages and the card choice.
  const saveForm = {
    services, selectedPropertyId, wdoQuoteKey, linkedEstimate, apptDate, windowStart, techMode, techId, customerAskedTime,
    customerNotes, internalNotes, onSiteContact, customerWords, usedSuggestion, separateProgramReason, recurringCount, skipWeekends, weekendShift,
    appointmentDiscount, collectPrepay, billAsAnnualPrepay, billAsManualPrepay, prepayMethod, prepayNote, manualPrepay,
    sendCardLink, cardHere, sendSms,
  };
  const submitAppointments = async (separateProgram) => {
    // Consumed once, atomically, at the top of this submit — never read
    // again after this line, so a "Book another anyway" click can only
    // ever affect the ONE submit it triggered, never a later unrelated one.
    const callBookingOverrides = callBookingDuplicateOverrideRef.current;
    callBookingDuplicateOverrideRef.current = new Map();
    submittingRef.current = true;
    setSaving(true);
    const releaseSubmit = () => {
      submittingRef.current = false;
      if (modalMountedRef.current) setSaving(false);
    };
    const submitCustomerId = String(selectedCustomer.id);
    const submitIsCurrent = () => modalMountedRef.current
      && selectedCustomerIdRef.current === submitCustomerId;
    const cancelledSubmit = Symbol('cancelled submit');
    // Every network boundary shares one cancellation decision and exit path.
    // Booking responses are recorded before this check so closed drafts can
    // still refresh their parent with a committed appointment's identity.
    const assertSubmitCurrent = (stepActive = true) => {
      if (!stepActive || !submitIsCurrent()) throw cancelledSubmit;
    };
    const results = [];
    let bookingPostAttempted = false;
    const reportBackground = () => {
      if (!bookingPostAttempted) return;
      const appointment = results.length > 0
        ? { id: results[0].id, scheduledDate: apptDate }
        : { scheduledDate: apptDate };
      onCreated?.(appointment, { background: true });
      onChange?.(appointment, { background: true });
    };
    const showBookingWarnings = (warnings, prefix = '') => {
      if (warnings.length) showScheduleSaveNotice(prefix + warnings.join('\n\n'));
    };
    try {
      // An auto-priced mosquito line must not be booked until the live server
      // quote resolved, and a cached quote is re-verified at the moment of
      // booking (lot data or pricing config may have changed while the modal
      // sat open) — see mosquitoSubmitGate.
      const mosquitoHold = await mosquitoSubmitGate({
        quotePending: services.some((s) => mosquitoQuotePending(s)),
        needsRevalidation: services.some((s) => isOneTimeMosquitoLine(s) && !lineHasEnteredPrice(s)),
        mosquitoQuote,
        customerId: selectedCustomer.id,
      });
      // The quote check can await the network; close/customer change invalidates it.
      assertSubmitCurrent();
      if (mosquitoHold) {
        if (mosquitoHold.clearQuote) {
          mosquitoQuoteReqRef.current = null;
          setMosquitoQuote(null);
        }
        if (mosquitoHold.refresh) {
          setMosquitoQuote({ customerId: selectedCustomer.id, status: 'ready', price: mosquitoHold.price });
        }
        setToast(mosquitoHold.message);
        setTimeout(() => setToast(''), mosquitoHold.holdMs);
        return;
      }
      // The same for a blank WDO line's table price (wdoSubmitGate), in the appointments this save posts: a WDO line an
      // earlier try already booked is not read again, so a failed read never blocks the rest (pre-push audit P1).
      const unsavedBlankWdoLines = appointmentSubmitGroups.filter((group) => !groupBookedThisSession(group))
        .flatMap((group) => group.lines).filter(lineIsBlankWdo).length;
      const wdoHold = await wdoSubmitGate({ needsPrice: unsavedBlankWdoLines > 0, quote: wdoQuote, query: wdoQuoteKey, blankLines: unsavedBlankWdoLines });
      assertSubmitCurrent();
      if (wdoHold) {
        applyWdoHold(wdoHold);
        setToast(wdoHold.message);
        setTimeout(() => setToast(''), wdoHold.holdMs);
        return;
      }
      // Keep this as the final await before the first appointment POST.
      const recheckController = new AbortController();
      addressSubmitRecheckRef.current?.controller.abort();
      addressSubmitRecheckRef.current = { customerId: submitCustomerId, controller: recheckController };
      const freshAddressAsk = canReadAddressAsk
        ? await recheckAddressAskAtSubmit({
          customerId: submitCustomerId, propertyId: addressAskPropertyId,
          seenNotice: addressAsk,
          signal: recheckController.signal,
        })
        : { status: 'idle', notice: null, changed: false };
      if (addressSubmitRecheckRef.current?.controller === recheckController) {
        addressSubmitRecheckRef.current = null;
      }
      // Never let a stale customer's response update the warning or reach a POST.
      assertSubmitCurrent(freshAddressAsk.status !== 'cancelled');
      // Changed evidence must be shown once; a retry still performs a fresh check.
      if (freshAddressAsk.changed) {
        setAddressAsk(freshAddressAsk.notice);
        setToast('Address review changed — read the latest notice, then submit again.');
        setAddressAskHoldVersion((version) => version + 1);
        setTimeout(() => {
          if (modalMountedRef.current) setToast('');
        }, 4000);
        return;
      }
      const groups = groupServicesForAppointmentSubmit(services);
      let firstError = null;
      // Annual-prepay-on-book rides exactly ONE recurring group's POST — if a
      // one-time group also carried it, whichever request landed first would
      // accept the estimate (possibly as standard) and strand the prepay.
      let prepayAttachedThisSubmit = false;
      // Set when the series the manual prepay choice priced is actually created.
      let prepaySeriesId = null;
      // A blank-priced primary the server prices itself (one-time mosquito,
      // WDO inspection) must reach the server as a null price — see
      // appointmentGroupRequestBody (lineIsBlankServerPriced).
      const firstOfficeRequestGroup = groups.find((g) => isOfficeRequestLine(g.lines[0]));
      for (const group of groups) {
        const key = groupKey(group);
        // Skip groups already created in a prior attempt of this submit
        // session — a retry after partial failure shouldn't duplicate them.
        // Codex pre-push audit P1 (round 5): groupAlreadyCommitted (every
        // current line's own STABLE lineId already recorded as committed)
        // is checked alongside the key lookup, not in place of it — the
        // form-wide read-only lock (partialCommitLocked) means `key`
        // should never drift out from under an uncommitted group post-
        // commit, but a retry must never re-derive "already done" from a
        // key string alone when a per-line identity check is available.
        if (groupBookedThisSession(group)) continue;
        assertSubmitCurrent();
        // Declared OUTSIDE the try block (Codex review round 2 P0 follow-up:
        // the catch's "recoverable" branch below also needs to read this to
        // apply the SAME commit-lock a genuine success does).
        let carriesAppointmentDiscount = false;
        try {
          const [primary, ...extras] = group.lines;
          const groupSubtotal = group.lines.reduce((sum, s) => sum + lineEffectiveNetAmount(s), 0);
          const groupHasPrice = groupShowsPrice(group.lines);
          const groupDuration = group.lines.reduce((sum, s) => sum + (s.duration ?? s.default_duration_minutes ?? 30), 0);
          const addons = extras.map((s) => {
            const basePrice = lineBaseAmount(s);
            const p = lineNetAmount(s);
            // One-time mosquito and WDO add-on lines: an ENTERED 0 (deliberate
            // waiver) must reach the server as 0 — amountOrNull's `> 0 ? : null`
            // coercion would otherwise turn it into null and the server would
            // stamp the lot-ladder charge or the table price instead. Blank
            // stays null so the server's price applies.
            const preserveZero = lineIsServerPriced(s) && lineHasEnteredPrice(s);
            const recurringLine = !!s.cadence && s.cadence !== 'one_time';
            return {
              serviceId: s.id || null,
              serviceName: s.name,
              name: s.name,
              basePrice: amountOrNull(basePrice, preserveZero),
              price: amountOrNull(p, preserveZero),
              ...lineDiscountFields(s.lineDiscount, lineDiscountAmount(s)),
              ...serviceCadenceConfig(s),
              skipWeekends: recurringLine ? !!skipWeekends : undefined,
              weekendShift: recurringLine && skipWeekends ? weekendShift : undefined,
            };
          });
          const isRecurring = group.cadence !== 'one_time';
          // Guarded so a stale toggle can't leak onto an already-accepted or
          // ineligible estimate; the server re-validates and downgrades with a
          // warning regardless. Add-on lines / booster months ride the same POST
          // and the server downgrades a prepay request that carries them — the
          // UI disables the choice in that state (prepayBlockReason), this is
          // the belt-and-suspenders for a stale selection.
          const groupHasBoosters = group.lines.some((s) => Array.isArray(s.boosterMonths) && s.boosterMonths.length > 0);
          const { attach: attachAnnualPrepay, billingTerm } = decideAnnualPrepayAttachment({
            billAsAnnualPrepay,
            isRecurring,
            prepayAttachedThisSubmit,
            noExtras: extras.length === 0,
            groupHasBoosters,
            group,
            linkedEstimate,
          });
          // Codex review round 2 P0: resolved ONCE per group iteration and
          // reused for both the POST body below and the post-success
          // commit-lock -- appointmentDiscountGroup itself already prefers
          // appointmentDiscountCommittedGroupKeyRef once set, so this
          // naturally stays pinned to the ORIGINAL committed group across a
          // retry, never a freshly (and wrongly) re-resolved one.
          carriesAppointmentDiscount = appointmentDiscountGroup?.key === key;
          const body = {
            ...appointmentGroupRequestBody({
              separateProgram, key, separateProgramReason,
              customerId: selectedCustomer.id,
              scheduledDate: apptDate,
              primaryId: primary.id,
              primaryName: primary.name,
              primaryIsBlankServerPriced: lineIsBlankServerPriced(primary),
              groupHasPrice,
              primaryBasePrice: lineBaseAmount(primary),
              primaryDiscount: primary.lineDiscount,
              primaryDiscountDollars: lineDiscountAmount(primary),
              serviceAddons: addons,
              windowStart,
              windowEnd: computeWindowEnd(windowStart, heldMinutes(group, groups)),
              techMode,
              techId,
              groupSubtotal,
              groupDuration,
              linkedEstimate,
              propertyPickerActive,
              selectedPropertyId,
              customerNotes, internalNotes, onSiteContact: onSiteContactPayload(onSiteContact),
              appointmentDiscount: carriesAppointmentDiscount ? appointmentDiscount : undefined,
              callBookingReviewedIds: callBookingOverrides.get(key),
              wdoExpectedPrice: wdoExpectedPriceFor(group.lines),
            }),
            // The office ticked "Customer asked for this time" (a set time). Absent unless true.
            ...askedTimeCreateFields(customerAskedTime),
            // Staff-saved "Customer's words": rides only the first group whose
            // primary line is a pest/lawn re-service (the server stamps the
            // primary row and decides the source itself).
            ...(group === firstOfficeRequestGroup
              ? customerRequestBodyField({ active: reserviceRequestShown, text: customerWords, usedSuggestion })
              : {}),
            // Only the FIRST created group of a booking asks for the customer
            // confirmation text and carries the card-link flag — a split
            // seasonal/year-round save posts multiple series for the same
            // picked slot, and each would otherwise send its own confirmation
            // (codex r20 P2) or text two secure links.
            ...firstGroupSendFlags({
              resultsCount: results.length,
              createdCount: createdGroupKeysRef.current.size,
              sendSms,
              cardLinkAvailable,
              sendCardLink,
            }),
            ...inPersonCardBookingField({
              inPersonAvailable,
              cardHere,
              resultsCount: results.length,
              createdCount: createdGroupKeysRef.current.size,
            }),
            isRecurring,
            ...recurringGroupRequestFields({
              isRecurring, group, recurringCount, skipWeekends, weekendShift,
              collectPrepay, groupSubtotal, prepayMethod, prepayNote,
              // GitHub round 4 item 1 (Codex, blocked push 4 — "close by
              // construction... the create POST sends exactly the amounts
              // from that response"): a group this session already
              // preview-verified sends the PREVIEW's OWN per-visit price
              // — the literal same number buildAppointmentPricing
              // produced on the server, not a second, client-side
              // recomputation of it.
              //
              // GitHub review round 5 P1 (Codex, on a271bcefe6): this used
              // to read serverPreview.byKey.get(key)?.prepay?.perVisit
              // directly, with none of the freshness guard
              // groupStackedPerVisitTotal (a few dozen lines above, and
              // already this SAME expression's own fallback) applies
              // before trusting a preview row — status 'ready' AND keyed
              // to the CURRENT previewRequestKey, not a stale entry left
              // over from a prior discount/cadence configuration that
              // just happens to share this group's key string. Routed
              // through groupStackedPerVisitTotal entirely instead of
              // duplicating that guard a second time here: ONE read site
              // for "this group's authoritative per-visit price," reused
              // by the display, the prepay projection, and now this
              // field too — a group with no FRESH preview entry (nothing
              // regime-dependent about it, or one still in flight/stale)
              // falls through to the local computation there, which is
              // provably identical to the server's own answer in the
              // no-discount-interaction case (see groupRegimeDependent's
              // own comment) and — for the in-flight/stale case — is
              // moot in practice, since previewConfirming now holds
              // Submit itself until a fresh preview lands for any group
              // this matters for (the handleSubmit fix immediately
              // above).
              prepayPerVisitAmount: groupStackedPerVisitTotal(group),
            }),
            billingTerm, ...stationTechnician(group, groups, (one) => createdGroupKeysRef.current.get(groupKey(one))),
          };
          if (attachAnnualPrepay) prepayAttachedThisSubmit = true;
          // Codex review round 1 (PR #4656): the LAST possible check before
          // this specific group's money POST — re-run for EVERY group in a
          // multi-group (split seasonal/year-round) save, not only once at
          // the top of handleSubmit, so a gate flip during an EARLIER
          // group's own POST (or during the mosquito/address-ask awaits
          // above) is still caught before THIS group's request goes out.
          // Compared against appointmentDiscountCompound — the SAME frozen
          // regime groupStackedPerVisitTotal(group) already used to build
          // prepayPerVisitAmount above, and (when a discount is actually
          // selected) exactly equal to the pick-time snapshot the earlier
          // version of this check compared against directly.
          //
          // GitHub review round 3 disclosed audit item: this used to gate
          // on appointmentDiscountState alone, but groupStackedPerVisitTotal
          // has used the stacking gate for its ROUNDING regime since round 1
          // even with NO appointment discount selected at all — a gate flip
          // before submit for a LINE-only prepay-collecting booking reached
          // the server with no revalidation at all.
          //
          // GitHub round 4 P1 (Codex, blocked push 2): REPLACED the
          // appointmentDiscountState-or-collectPrepay/manualPrepay OR-chain
          // above with groupRegimeDependent(group, carriesAppointmentDiscount)
          // (defined near groupStackedPerVisitTotal) — it fires only when
          // THIS group's own pricing can actually differ between regimes
          // (carries the appointment discount, or a line discount whose
          // combination with it moves the total; a group with no discount
          // at all, or a line discount that provably can't move, never
          // enters this check), and subsumes the prepay-specific cases
          // since groupStackedPerVisitTotal is the same computation.
          // Un-narrowed, this used to fire for EVERY group purely because
          // appointmentDiscountState was truthy globally — combined with
          // the round-4 :3513 fix (the frozen snapshot never updates again
          // once the discount's own group commits), a later live drift made
          // every REMAINING group's own submit permanently fail this check,
          // even one carrying no discount at all, with no way to Retry past
          // it (there is nothing left to reconcile for an unrelated group).
          // Codex pre-push audit, round 6 structural fix: canSubmitGroup —
          // the SAME predicate that gates the Submit button — is the ONLY
          // thing checked here too, called with the FRESH live probe
          // (ensureStackingFresh(), not this render's possibly-stale
          // stackingEnabled the button-level check used) as the LAST
          // possible check before this specific group's money POST. This
          // single call now covers every prior individually-added check
          // (regime-vs-preview, regime-vs-appointmentDiscountGateSnapshot
          // — round 6 P1 :3788 — stackGroupConflict, and a confirmed null
          // price — round 6 P1 :3837) plus closes the class the coordinator
          // named: groupPricedUnder (a hook/pick snapshot) is long gone;
          // the regime that produced the DISPLAYED price is the only
          // regime the write may bind to, and now that includes the
          // discount's own frozen pick-time snapshot, not just the preview.
          const regimeDependent = groupRegimeDependent(group, carriesAppointmentDiscount);
          let confirmedGroupRegime;
          if (regimeDependent) {
            const fresh = await ensureStackingFresh();
            assertSubmitCurrent();
            const verdict = canSubmitGroup({
              regimeDependent: true,
              groupKey: key,
              serverPreview,
              previewRequestKey,
              liveRegimeKnown: fresh.known,
              liveRegime: fresh.enabled,
              carriesAppointmentDiscount,
              appointmentDiscountGateSnapshot,
            });
            if (!verdict.ok) {
              // Do NOT submit under any regime. Invalidate the preview
              // this group's request was priced under (it no longer
              // matches the live gate/snapshot, whether or not it still
              // matches previewRequestKey) and force a re-fetch — bumping
              // the status to 'loading' directly, not just the retry
              // nonce, so previewConfirming reads true on THIS render
              // already rather than waiting out the effect's own
              // comparison (forKey still equals previewRequestKey, so the
              // effect alone would not flip status without this). ONE
              // recovery mechanism (round 6 P2 :1383 — staleStackingNotice
              // deleted, never a second parallel channel): invalidate
              // preview → re-fetch → canSubmitGroup, re-evaluated on the
              // operator's own next click. firstError still surfaces a
              // one-time, non-blocking toast (submitFailureNotice below)
              // so this attempt isn't silent.
              setServerPreview((prev) => ({ ...prev, status: 'loading' }));
              setPreviewRetryNonce((n) => n + 1);
              firstError = {
                label: groupLabel(group),
                message: 'the discount-stacking setting changed while this was open — reconfirming the price, try again in a moment',
                duplicate: false,
              };
              break;
            }
            // The server's own POST /admin/schedule refuses a regime
            // mismatch against its live discountStackingLive() with a
            // retryable 409 (GitHub round 4 P0), and a price mismatch
            // against its freshly-computed pricing.finalPrice via
            // assertPriceMatchesPricing (round 6 P0), before any write —
            // both bound to EXACTLY this verdict's own regime/price, never
            // a second, independently-read source. expected_price is
            // never omitted here: canSubmitGroup already refused a
            // confirmed-null price above (round 6 P1 :3837), so verdict.price
            // is guaranteed non-null whenever verdict.ok is true.
            confirmedGroupRegime = verdict.regime;
            body.expected_discount_stacking = confirmedGroupRegime;
            body.expected_price = verdict.price;
          }
          // The form changed while this save waited (its WDO price, address and discount-setting reads, or an earlier
          // group's POST): the body holds the form as it was at the click, so this group posts nothing (pre-push audit P1;
          // Book checks its whole body the same way). Checked after the last wait, just before each POST.
          if (unsavedBlankWdoLines > 0 && saveFormMoved(latestSaveRef.current.saveForm, saveForm)) {
            firstError = { label: groupLabel(group), message: SAVE_FORM_MOVED_TEXT, formMoved: true, duplicate: false };
            break;
          }
          bookingPostAttempted = true;
          const r = await adminFetch('/admin/schedule', { method: 'POST', body: JSON.stringify(body) });
          // Codex pre-push audit P1 (round 5, blocked push 9): freeze THIS
          // group's displayed total to whatever groupStackedPerVisitTotal
          // just produced (the same number that shaped this POST) before
          // marking it committed — groupStackedPerVisitTotal's own frozen-
          // price check (above) then returns this exact figure forever,
          // regardless of what happens to a sibling group's preview later
          // in this same modal session.
          committedGroupPricesRef.current.set(key, groupStackedPerVisitTotal(group));
          createdGroupKeysRef.current.set(key, r);
          // Codex pre-push audit P1 (round 5): the immutable half of the
          // freeze-on-commit fix — each of THIS group's lines' own stable
          // lineId (never recomputed, unlike the group's own cadence-
          // derived key), so groupAlreadyCommitted's per-line check stays
          // correct even for a group whose key would otherwise drift.
          group.lines.forEach((s) => { if (s?.lineId) committedLineIdsRef.current.add(s.lineId); });
          setCommittedGroupKeysVersion((v) => v + 1);
          // Codex review round 2 P0: lock the discount to the group that
          // ACTUALLY carried it in a successful POST -- a later edit
          // (removing a different service, changing a cadence) that
          // reshuffles appointmentSubmitGroups must never retarget it to a
          // group that has not saved it, which would post the same credit
          // twice on retry.
          if (carriesAppointmentDiscount) appointmentDiscountCommittedGroupKeyRef.current = key;
          // The series the prepay covers, matched by group identity — NOT
          // "the first result" (a booking can post a one-time group first).
          if (matchesPrepayTarget({ targetKey: manualPrepayPlan.targetKey, key, result: r })) {
            prepaySeriesId = r.id;
          }
          results.push(r);
        } catch (e) {
          // A late failure must not update a closed draft.
          assertSubmitCurrent();
          rereadWdoIfPriceChanged(e);
          const decision = classifySubmitGroupFailure(e, {
            group, linkedEstimate, separateProgram, key, groupLabelText: groupLabel(group),
            carriesAppointmentDiscount,
          });
          if (decision.recoverable) {
            // Same freeze as the success path above — a recoverable
            // duplicate-series outcome still means this group already
            // saved (from an earlier attempt) at whatever total is
            // currently displayed for it.
            committedGroupPricesRef.current.set(key, groupStackedPerVisitTotal(group));
            createdGroupKeysRef.current.set(key, null);
            group.lines.forEach((s) => { if (s?.lineId) committedLineIdsRef.current.add(s.lineId); });
            setCommittedGroupKeysVersion((v) => v + 1);
            // Same lock as the success path above — a recoverable
            // duplicate-series outcome still means this group's own save
            // (from an earlier attempt) already carries the discount.
            if (carriesAppointmentDiscount) appointmentDiscountCommittedGroupKeyRef.current = key;
            continue;
          }
          if (decision.duplicateConflict) {
            setDuplicateConflict(decision.duplicateConflict);
            setSeparateProgramReason('');
          }
          if (decision.callBookingConflict) setCallBookingConflict(decision.callBookingConflict);
          firstError = decision.firstError;
          break;
        }
      }
      releaseSubmit();
      assertSubmitCurrent();
      const committedWarnings = [
        ...results.flatMap((r) => (Array.isArray(r?.warnings) ? r.warnings : [])),
        ...[autoAssignWarning(results)].filter(Boolean),
      ];
      if (firstError) {
        const created = createdGroupKeysRef.current.size;
        const total = groups.length;
        // Warnings from groups that DID commit must surface here too: those
        // groups are recorded in createdGroupKeysRef and skipped on retry, so
        // their persistent notice must survive the retry (e.g. an
        // advisory schedule-overlap note on an already-booked group).
        showBookingWarnings(committedWarnings);
        const notice = submitFailureNotice({ firstError, created, total });
        showFailure(notice, setToast);
        reportBackground();
        return;
      }
      // Annual prepay on a manual booking: mint AFTER the series is committed,
      // never before — a prepay invoice for a booking that failed to save would
      // sell a year of visits that don't exist. The preview is re-fetched here
      // rather than reusing the displayed one so the amount, coverage and
      // eligibility are re-derived from what was ACTUALLY booked (the operator
      // can change the rate or date after the last preview), and the server's
      // own mintPayload is what gets posted.
      let prepayNotice = '';
      let prepayWarnings = [];
      if (shouldMintManualPrepay({ billAsManualPrepay, manualPrepayArmable, prepaySeriesId })) {
        setSaving(true);
        try {
          // Price from the row the server actually persisted, never from the
          // draft payload (Codex #3161 P2): the booking endpoint re-resolves
          // discounts and writes its OWN estimated_price, so replaying the
          // client-derived shape could invoice a per-visit amount this series
          // never carried. The endpoint re-derives cadence, coverage anchor and
          // every eligibility guard from that row too.
          const params = new URLSearchParams({ scheduledServiceId: String(prepaySeriesId) });
          const fresh = await adminFetch(`/admin/schedule/annual-prepay-preview?${params}`);
          assertSubmitCurrent();
          assertManualPrepayMintEligible({ fresh, manualPrepay });
          // A noticed-amount 409 that lands after the modal closed (or the
          // customer changed) neither asks nor resends: the submit lifetime
          // is rechecked before the confirm and before the retry.
          const minted = await sendWithNoticedAmountConfirm((ack) => {
            if (ack.acknowledgeNoticedAmount) assertSubmitCurrent();
            return adminFetch(`/admin/customers/${selectedCustomer.id}/annual-prepay-invoice`, {
              method: 'POST',
              body: JSON.stringify({ ...fresh.mintPayload, ...ack }),
            });
          }, (message) => {
            assertSubmitCurrent();
            return askPrepay(message);
          });
          assertSubmitCurrent();
          // Advisory notes from the mint (e.g. the promised first visit overlaps
          // another job) ride the same warnings[] shape as the booking itself
          // and join the blocking alert below.
          const outcome = classifyManualPrepayMintOutcome({ minted, fresh });
          prepayWarnings = outcome.warnings;
          prepayNotice = outcome.notice;
          await notify(outcome.blockingAlert);
        } catch (e) {
          assertSubmitCurrent();
          // Staff declined the noticed-amount confirm: the mint wrote nothing.
          if (e?.code === NOTICED_AMOUNT_DECLINED) {
            await notify(`Appointment booked. The annual prepay invoice was not created: ${e.message}\n\nCreate it from Customer 360 → Annual prepay.`);
          } else {
            // Loud, never silent: the appointment IS booked, so the operator must
            // know the year was not invoiced and where to finish it.
            // Deliberately NOT "the invoice was not created": the mint commits the
            // invoice and term, sends, and only then writes its audit row, so a
            // 500 (or a lost response) can mean the customer already HAS the
            // invoice. Telling the operator to mint another would double-bill the
            // year (Codex #3161 r3 P2).
            await notify(`Appointment booked, but the annual prepay step did not complete cleanly: ${e.message}\n\nCheck the customer's invoices BEFORE minting another — the invoice may already exist and have been sent. If none is there, mint it from Customer 360 → Annual prepay.`);
          }
        }
        assertSubmitCurrent();
      }
      // A prepaid year is NOT billed per service report — say what actually
      // happens instead of the per-visit copy.
      setToast(composeAppointmentSuccessToast({
        resultsCount: results.length,
        createdCount: createdGroupKeysRef.current.size,
        estimateAccepted: results.some((r) => r?.estimateAccepted),
        prepayNotice,
        foldedCount: results.filter((r) => r?.reserviceFold).length,
      }));
      const apptWarnings = [
        ...committedWarnings,
        ...prepayWarnings,
      ];
      // A guarded estimate (one-time/recurring choice, invoice-mode, expired,
      // pending manager approval) books fine but couldn't be auto-accepted — tell
      // the operator so they can record the win from the Estimates page.
      showBookingWarnings(apptWarnings, 'Appointment saved.\n\n');
      // "Customer saves it here, now": keep the modal open on the Booked sheet.
      // The callers close on a non-background report, so report the save as
      // background (their lists still refresh) and let the sheet's Done close.
      // The card request belongs to the booking's FIRST group (the parent visit
      // the confirmation text and card link also ride on). Its id and lines come
      // from the same group, held across retries in createdGroupKeysRef.
      const firstGroup = groups[0];
      const firstCommitted = firstGroup ? createdGroupKeysRef.current.get(groupKey(firstGroup)) : null;
      if (inPersonAvailable && cardHere && firstCommitted?.id && submitIsCurrent()) {
        const bookedEstimateAccepted = Array.from(createdGroupKeysRef.current.values()).some((r) => r?.estimateAccepted);
        createdGroupKeysRef.current = new Map();
        committedGroupPricesRef.current = new Map();
        committedLineIdsRef.current = new Set();
        appointmentDiscountCommittedGroupKeyRef.current = null;
        const bookedAppointment = { id: firstCommitted.id, scheduledDate: apptDate };
        onCreated?.(bookedAppointment, { background: true });
        onChange?.(bookedAppointment, { background: true });
        setBookedSheet({
          visitId: firstCommitted.id,
          date: apptDate,
          time: (HOURLY_TIME_OPTIONS.find((o) => o.value === windowStart) || {}).label || windowStart,
          serviceName: firstGroup.lines.map((line) => line.name).filter(Boolean).join(' + '),
          estimateAccepted: bookedEstimateAccepted,
          estimateRef: linkedEstimate?.estimateSlug || null,
          confirmationText: !!sendSms,
          firstName: selectedCustomer?.firstName || selectedCustomer?.first_name || '',
        });
        return true;
      }
      setTimeout(() => {
        if (!submitIsCurrent()) {
          reportBackground();
          return;
        }
        createdGroupKeysRef.current = new Map();
        committedGroupPricesRef.current = new Map();
        committedLineIdsRef.current = new Set();
        appointmentDiscountCommittedGroupKeyRef.current = null;
        onCreated?.({ id: results[0]?.id, scheduledDate: apptDate });
        onChange?.({ id: results[0]?.id, scheduledDate: apptDate });
      }, 1200);
      return true;
    } catch (error) {
      if (error !== cancelledSubmit) throw error;
      // A POST may have committed even when its response was lost.
      reportBackground();
    } finally {
      releaseSubmit();
    }
  };

  // Header, footer and second-program CTA share one synchronous lock. React
  // state alone can admit two taps before the first render marks us saving.
  const bookingFields = { selectedCustomer, services, bookingPropertyState, addressAskPending, timeChosen };
  const handleSubmit = async (separateProgram) => {
    // Codex pre-push audit P1 (round 4): the disabled attribute on the
    // primary Save button is not the only path to this handler (the
    // header/footer/second-program CTA share this one lock, and a form
    // Enter-key submission is a real bypass of a merely-disabled button).
    // GitHub review round 2 P1 (PR #4656): reads the ONE computed
    // discountSaveBlockedReason — canSubmit below reads the exact same
    // value — instead of independently re-deriving the same OR of five
    // conditions a third time (the file's own round-4/round-6 notes
    // document that this exact duplication already caused two real bugs:
    // a new blocking reason added to only one or two of the three sites).
    //
    // GitHub review round 5 P1 (Codex, on a271bcefe6): discountSaveBlockedReason
    // does NOT fold in previewConfirming (canSubmit's own disabled
    // condition below is `... && !discountSaveBlockedReason &&
    // !previewConfirming && !previewGroupError`) — so the exact same
    // Enter-key/alt-CTA bypass this comment already documents once also
    // let a submit through while the debounced POST /admin/schedule/preview
    // verification for a regime-dependent group was still in flight (the
    // first ~350ms+ after picking a discount or editing cadence, before
    // serverPreview.status is 'ready' for the CURRENT previewRequestKey).
    // Checked here explicitly, not folded into discountSaveBlockedReason
    // itself: that value drives a persistent BANNER with its own message
    // and Retry button, but "still confirming" is a transient state with
    // neither — nothing to show or retry, just a submit to hold until it
    // resolves on its own. Routed through the exported
    // handleSubmitBlockedByDiscountOrPreviewState predicate (defined
    // alongside canSubmitAppointments above) rather than an inline OR, so
    // the guard itself — not just this DOM path to it — is directly
    // testable.
    if (handleSubmitBlockedByDiscountOrPreviewState({ discountSaveBlockedReason, previewConfirming })) return;
    if (tierCatalogBlocksSave) return;
    if (!canSubmitAppointments({ ...bookingFields, alreadySubmitting: submitLockRef.current })) return;
    if (dialog || discountEntry.open) return;
    // An office 4x quote leaves a price blank when it is not certain; the mark stays on its other lines if shrubs are removed.
    if (services.some((s) => s.priceRequired && !lineHasEnteredPrice(s))) return void setToast('Enter a price for every service on this quote');
    if (appointmentSubmitGroups.length > 1 && services.some((s) => s.oneFirstBill)) return void setToast('This quote has a first-visit discount. Have the customer accept it online so the whole discount comes off one bill.');
    clearError();
    submitLockRef.current = true;
    // Codex review round 1 (PR #4656): the freshness re-check used to live
    // HERE, before submitAppointments — but that helper then awaits
    // mosquitoSubmitGate's revalidation AND the mandatory address-ask
    // recheck before the FIRST appointment POST even fires, and (for a
    // split seasonal/year-round save) posts several groups in sequence
    // after that. A gate flip during any of those windows reached the
    // server un-caught. The check now lives at the actual network
    // boundary, immediately before EACH group's own POST, inside
    // submitAppointments — re-run per group, not just once up front (via
    // canSubmitGroup, round 6's own single predicate).
    let booked = false;
    try {
      booked = await submitAppointments(separateProgram);
    } finally {
      // A successful booking stays locked until its closing timer runs.
      submitLockRef.current = booked === true;
    }
  };

  const overlayStyle = {
    position: 'fixed', inset: 0, zIndex: 1000,
    background: isMobile ? D.bg : 'rgba(0,0,0,0.3)',
    display: 'flex', alignItems: isMobile ? 'stretch' : 'center', justifyContent: 'center',
    overflow: isMobile ? 'hidden' : 'auto', padding: isMobile ? 0 : 20,
    height: isMobile ? '100dvh' : undefined,
    fontFamily: ROBOTO_STACK,
  };

  const modalStyle = {
    background: D.bg, width: isMobile ? '100%' : 640, maxWidth: '100%',
    height: isMobile ? '100dvh' : undefined,
    maxHeight: isMobile ? '100dvh' : '90vh',
    overflow: isMobile ? 'hidden' : 'auto',
    borderRadius: isMobile ? 0 : 16, padding: isMobile ? 0 : 24,
    border: isMobile ? 'none' : `1px solid ${D.border}`,
    fontFamily: ROBOTO_STACK,
    display: isMobile ? 'flex' : undefined,
    flexDirection: isMobile ? 'column' : undefined,
  };

  const mobileContentStyle = isMobile
    ? {
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        paddingTop: 12,
        paddingRight: 'calc(16px + env(safe-area-inset-right, 0px))',
        paddingBottom: 140,
        paddingLeft: 'calc(16px + env(safe-area-inset-left, 0px))',
      }
    : { padding: 0 };

  const mobileActionBarStyle = {
    flex: '0 0 auto',
    zIndex: 20,
    paddingTop: 10,
    paddingRight: 'calc(16px + env(safe-area-inset-right, 0px))',
    paddingBottom: 'calc(10px + env(safe-area-inset-bottom, 0px))',
    paddingLeft: 'calc(16px + env(safe-area-inset-left, 0px))',
    background: D.card,
    borderTop: `1px solid ${D.border}`,
    boxShadow: '0 -8px 20px rgba(0,0,0,0.06)',
    fontFamily: ROBOTO_STACK,
  };
  const mobileTopInset = 'max(8px, env(safe-area-inset-top, 0px))';

  // Codex r2 P1: a second discount actually in play (an appointment-level
  // discount selected on top of each line's own slot) must not save while
  // the stacking gate's real state is unconfirmed — the additive/compounding
  // preview could silently diverge from what the server (which reads the
  // gate independently, at save time) posts. Checked against the raw
  // selection, not the enabled-gated `appointmentDiscount`, so a probe that
  // goes from known-on to unknown mid-session still catches an already-picked
  // discount. Gate-off single-discount saves are unaffected: the picker (and
  // so appointmentDiscountState) only ever gets a value while stackingEnabled
  // is true in the first place.
  const stackingUnconfirmedBlocksSave = stackingSaveBlocked({
    known: stackingKnown, appointmentDiscountSelected: appointmentDiscountState,
  });
  const retryPercentExclusions = () => setPercentExclusionsAttempt((n) => n + 1);
  // Codex pre-push audit, round 6 P2 (:1383): the staleStackingNotice
  // state/setter/retry handler that used to live here is deleted outright
  // — a submit-time gate/preview disagreement is a canSubmitGroup
  // 'regime-mismatch' now, which invalidates serverPreview and re-fetches
  // (see the submit loop below) rather than writing to a second, parallel
  // notice state. ONE recovery mechanism: invalidate preview → re-fetch →
  // predicate.
  // Codex pre-push audit P1 (round 3): resolves appointmentDiscountGateDrifted
  // — a background poll flip since this discount was selected. Issues a
  // LIVE probe (not just the hook's cached poll) and, once it confirms an
  // answer, re-freezes appointmentDiscountGateSnapshot to that value: the
  // preview/POST (appointmentDiscount, appointmentDiscountCompound) recompute
  // under the now-current regime and Save unblocks, WITHOUT ever having
  // silently dropped the selection in the meantime. retryStackingProbe()
  // afterward nudges the polling hook's own state to agree, so the picker
  // section's stackingEnabled-gated render and this snapshot never disagree
  // for long. If the probe fails (known: false), nothing is reconciled —
  // stackingUnconfirmedBlocksSave (below) already covers that case.
  //
  // Codex pre-push audit P0 (round 4): a probe that confirms the gate is
  // genuinely OFF cannot just re-freeze the snapshot to false and fall
  // through — appointmentDiscount (a few dozen lines up) reads null once
  // the snapshot is false (discounts do not apply under a confirmed-off
  // gate, matching the pre-lane contract), so that alone would drop both
  // the blocking banner AND the discount's dollars in the SAME render with
  // nothing distinguishing "reconciled to off" from an ordinary silent
  // revert — a real-money bug of the exact class this whole mechanism
  // exists to prevent. A confirmed-OFF resolution now explicitly CLEARS
  // the selection (never leaves it in a state where the UI shows "no
  // discount" while some stale internal pick still lingers) and raises a
  // visible toast — so the removal is always an announced consequence of
  // the operator's own Retry click, never a silent side effect of it.
  const retryAppointmentDiscountGate = async () => {
    const fresh = await ensureStackingFresh();
    if (fresh.known) {
      // GitHub review round 3 P1 (PR #4656): a confirmed-OFF reconciliation
      // must NEVER clear the local selection or claim the discount was
      // removed once THIS DISCOUNT'S OWN group has already committed it —
      // that group's saved row still carries it regardless of what the LIVE
      // gate reads now. This call bypasses pickAppointmentDiscount's own
      // createdGroupKeysRef guard entirely (it sets state directly), so
      // that guard alone did not cover it.
      //
      // Codex pre-push audit P0 (round 11): checked createdGroupKeysRef's
      // overall SIZE instead of appointmentDiscountCommittedGroupKeyRef
      // (whether the DISCOUNT's own group specifically succeeded) — a
      // DIFFERENT, unrelated group committing first (the discount's own
      // group scoped elsewhere still failing) was enough to "preserve" a
      // discount that was never actually saved ANYWHERE. Preserving then
      // set appointmentDiscountCompound to the new (off) snapshot, so
      // groupStackedPerVisitTotal stopped reflecting the discount in the
      // client-computed prepaid.totalAmount — but the retry POST still
      // carried the (never-cleared) appointmentDiscount field, which the
      // server applies regardless of the client's own compound bookkeeping:
      // four $100 visits with a $10 credit recorded $400 prepaid against
      // $360 the server actually billed. The correct check is whether the
      // discount's OWN group specifically committed, via the exact same ref
      // appointmentDiscountGroup itself already trusts.
      if (fresh.enabled === false && appointmentDiscountState && appointmentDiscountCommittedGroupKeyRef.current === null) {
        setAppointmentDiscount(null);
        setAppointmentDiscountGateSnapshot(null);
        setToast('Discount stacking is now off — the appointment discount was removed. Add it again if stacking comes back on.');
        setTimeout(() => setToast(''), 4000);
      } else if (appointmentDiscountCommittedGroupKeyRef.current !== null) {
        // GitHub review round 4 P1 (PR #4656, :3513): the discount's OWN
        // group has already committed under whatever regime
        // appointmentDiscountGateSnapshot currently holds — that saved row
        // priced under THAT regime and cannot un-happen. A LATER group's
        // own failure-then-gate-off-Retry reached this branch and
        // overwrote the snapshot to the new live value anyway: the
        // selection itself stayed preserved (the branch above correctly
        // skips clearing it), but appointmentDiscountCompound is exactly
        // this snapshot, and appointmentDiscountPreview /
        // groupStackedPerVisitTotal recompute the ALREADY-SAVED group's
        // display total from it on every render — so a fixed appointment
        // credit plus a line percentage could show a different total than
        // the amount actually saved, with no edit and no re-submit of that
        // group at all. Once this discount's own group has committed, its
        // pricing regime is frozen; only a reload (which re-derives
        // everything from scratch, no stale committed-group ref) may
        // change it.
      } else {
        setAppointmentDiscountGateSnapshot(fresh.enabled);
      }
    }
    retryStackingProbe();
  };
  // A percentage/variable_percentage appointment discount previews against
  // the live exclusion catalog; if that fetch hasn't resolved, every line
  // reads excluded in the preview (appointmentDiscountReaches) but nothing
  // else stopped Save, so the persisted total (server has its own catalog)
  // could differ from what was shown.
  const percentExclusionsBlockSave = percentExclusionsSaveBlocked({
    discount: appointmentDiscount, excludedKeys: percentExcludedKeys,
  });
  // GitHub review round 2 P1 (PR #4656): a cadence edit can MERGE two
  // previously-separate submit groups into one (or split one apart) —
  // groupServicesForAppointmentSubmit re-derives appointmentSubmitGroups
  // fresh every render, so this re-checks on every cadence change, not
  // only at pick time. Picking Filtering (presetsStackableWith /
  // appointmentDiscountOptions) only ever stops a NEW conflicting pick
  // from being ADDED — it does nothing once two ALREADY-selected discounts
  // that never used to share a group suddenly do. stackGroupConflict (the
  // same primitive the client-side picker filter already uses) is run
  // directly against every CURRENTLY selected row in each group — the
  // appointment-level slot's own group plus every line's own pick — so a
  // conflict introduced purely by editing a cadence (no new pick at all)
  // still blocks Save. This is no longer the ONLY backstop (the create
  // route's own unconditional assertNoDiscountStackGroupConflict, added
  // this slice, refuses the POST with DISCOUNT_STACK_GROUP_CONFLICT
  // regardless of the client), but a client-side 400 after the operator
  // already clicked Submit is a worse experience than catching it here.
  //
  // Codex pre-push audit P1 (round 5, blocked push 10 on PR #4656): this
  // used to early-return null (no conflict, ever) when
  // appointmentDiscountCompound was false (gate off/unconfirmed) — tier
  // exclusivity is a business rule independent of the arithmetic gate
  // (see presetsStackableWith's own comment above), so it now runs
  // unconditionally too. Gate-off single-discount bookings are unaffected
  // (a group with only ONE selected discount never produces a conflict —
  // stackGroupConflict needs two rows in the same stack_group — pinned by
  // a dedicated gate-off byte-identical test); a booking that previously
  // could construct two conflicting tiers gate-off (Gold on one line,
  // Silver on another) now gets the SAME save-blocking banner a gate-on
  // booking already got, matching the server's own now-unconditional
  // check exactly. This is a deliberate business-rule tightening — a
  // refused save (never a money change), and gate-off already never
  // persisted it: the create route's unconditional server check (this
  // same slice) would have rejected the POST with a 400 regardless of
  // whether this client check ran.
  const existingSelectionConflict = useMemo(() => {
    for (const group of appointmentSubmitGroups) {
      const rows = group.lines
        .map((svc) => laneRow(svc.lineDiscount, { scope: `line:${services.indexOf(svc)}` }))
        .filter(Boolean);
      if (appointmentDiscount && appointmentDiscountGroup?.key === groupKey(group)) {
        const apptRow = laneRow(appointmentDiscount, { spansAll: true });
        if (apptRow) rows.push(apptRow);
      }
      const conflict = stackGroupConflict(rows);
      if (conflict) return conflict;
    }
    return null;
    // discountPresets/lineDiscountPresets feed laneRow's own catalog
    // lookup (presetRowFor) indirectly through closures already captured
    // above; appointmentSubmitGroups is recomputed fresh every render from
    // `services`, so listing both here (not just one) is what actually
    // catches a cadence-only edit with no discount change at all.
  }, [appointmentSubmitGroups, services, appointmentDiscount, appointmentDiscountGroup, appointmentDiscountCompound, discountPresets]);
  // GitHub review round 2 P1 (PR #4656): the ONE computed value every
  // Save-blocking site reads — handleSubmit's early-return guard, canSubmit,
  // and this banner's own text used to independently re-derive the same OR
  // of conditions in three places; the file's own round-4 and round-6 notes
  // above document that split already caused two real bugs (a new blocking
  // reason added to only one or two of the three). A future reason (like
  // existingSelectionConflict just above) now only has to be added HERE.
  // GitHub review round 3 P2 (PR #4656): pickAppointmentDiscount('') --
  // the banner button's own default action -- clears ONLY the
  // appointment-level slot. When existingSelectionConflict is between two
  // LINE discounts (neither row is the appointment-level one), that action
  // clears nothing and leaves the conflict/block in place.
  //
  // GitHub review round 4 P2 (PR #4656, :3579): this USED to detect
  // involvement by matching `existingSelectionConflict.names` against
  // `appointmentDiscount.name` — a display-name string compare. If the
  // appointment slot uses preset X in one submit group while a DIFFERENT
  // group has a line also using preset X, a cadence edit can merge that
  // line with a different non-stackable line discount and produce a
  // line-vs-line conflict where neither clashing row is the appointment
  // slot at all — but one of the two names still equals "X", so the old
  // check misclassified it as involving the appointment slot. The banner
  // then offered "Remove discount", which cleared the UNRELATED
  // appointment discount while leaving both real conflicting line
  // discounts (and the save blocker) untouched. stackGroupConflict now
  // returns the actual clashing `rows` (still carrying laneRow's own
  // `spansAll`/`scope` tags), so involvement is identified by ROW IDENTITY
  // — whichever row(s) laneRow tagged `spansAll: true` really is the
  // appointment-level slot — never by whether a name happens to match.
  const existingSelectionConflictInvolvesAppointment = !!(
    existingSelectionConflict
    && appointmentDiscount
    && Array.isArray(existingSelectionConflict.rows)
    && existingSelectionConflict.rows.some((row) => row?.spansAll === true)
  );
  // Codex pre-push audit, round 6 P2 (:1383): staleStackingNotice deleted
  // outright (state, setter, retry handler, and its own branch here) —
  // every setter that used to write a non-empty value was replaced by the
  // invalidate-preview-and-refetch flow rounds ago; the state could only
  // ever read ''. This chain's first branch is now stackingUnconfirmedBlocksSave
  // / appointmentDiscountGateDrifted alone (the background-poll-level
  // findings), never a second, unreachable recovery path alongside them.
  // Codex #4944 r1 P1: hold Save while the discount catalog the WaveGuard
  // tier auto-fill reads is loading or failed and a line is still waiting
  // for that auto pick. Kept out of discountSaveBlockedReason, whose banner
  // and Retry routing belong to the appointment-discount flow.
  const tierCatalogBlocksSave = discountCatalogStatus !== 'ready' && !partialCommitLocked
    && autoTierPendingLines({
      customerTier: selectedCustomer?.tier,
      services,
      linkedEstimate: !!linkedEstimate,
      linePrepaid: !!(collectPrepay || billAsAnnualPrepay || billAsManualPrepay),
      dismissed: autoTierDismissed,
    });
  const discountSaveBlockedReason = stackingUnconfirmedBlocksSave
    // Codex pre-push audit P1 (round 3): a background gate flip since this
    // discount was picked shares the SAME banner/copy as the probe-unknown
    // case (per owner ruling) — the operator's fix is identical (Retry),
    // and the risk is identical (the preview might not match what the
    // server would save right now).
    || appointmentDiscountGateDrifted
    ? 'Could not confirm the discount-stacking status — retry before saving.'
    : (percentExclusionsBlockSave
      ? 'Could not confirm which services this percentage discount excludes — retry before saving.'
      : appointmentDiscountHasNoGroup
        ? 'This appointment discount does not match any selected service. Change or remove it before saving.'
        : (existingSelectionConflict
          ? (existingSelectionConflictInvolvesAppointment
            ? `${existingSelectionConflict.names[0]} and ${existingSelectionConflict.names[1]} can't both apply to the same line — remove one before saving.`
            : `${existingSelectionConflict.names[0]} and ${existingSelectionConflict.names[1]} can't both apply to the same line — remove one from its line above before saving.`)
          // Codex pre-push audit, round 6 P2 (:3214): the server's OWN
          // previewed stack-group verdict — authoritative over the
          // client's local existingSelectionConflict above (which can be
          // looking at stale catalog rows) — named the same way.
          : (previewGroupConflict
            ? `${previewGroupConflict.names[0]} and ${previewGroupConflict.names[1]} can't both apply to the same line — remove one before saving.`
            // Codex pre-push audit, round 6 P1 (:3837): a confirmed null
            // price blocks with its own named reason — no Retry helps
            // (nothing changed on the server side), the fix is to enter a
            // price for the unpriced line.
            : (previewPriceRequired
              ? 'This service still needs a price before saving.'
              // GitHub round 4 P1 (:3916, Codex, blocked push 4): a preview
              // that landed 'ready' but still could not price a group we're
              // about to post — surfaced with its own retry, same as every
              // other reason here.
              : (previewGroupError
                // A refused misting refill names its own reason (no accepted misting estimate, wrong visit, series): retrying
                // changes nothing, so the server's text stands alone.
                ? (String(serverPreview.byKey.get(previewGroupError.key)?.code || '').startsWith('MISTING_REFILL_')
                  ? serverPreview.byKey.get(previewGroupError.key).error
                  : `Couldn't confirm today's price${serverPreview.byKey.get(previewGroupError.key)?.error ? ` (${serverPreview.byKey.get(previewGroupError.key).error})` : ''} — retry before saving.`)
                // Codex P2 (round 5, blocked push 10 on PR #4656): a
                // PERMANENT preview failure (see the fetch effect's own
                // comment) — never silently disabled forever, surfaced with
                // the same named-reason/Retry shape as every other blocker
                // above.
                : (previewFailed
                  ? `Couldn't confirm today's price (${serverPreview.errorMessage}) — retry before saving.`
                  : ''))))));

  // While the property list is loading a multi-property customer has no
  // resolved address yet — a submit then would omit propertyId and book the
  // primary before the operator was shown the choice.
  const canSubmit = [
    canSubmitAppointments({ ...bookingFields, alreadySubmitting: saving }),
    !discountSaveBlockedReason, !previewConfirming, !previewGroupError, !tierCatalogBlocksSave,
  ].every(Boolean);
  // One Save books a new caller. With no customer
  // selected and the New customer block open, Save first adds the customer
  // (the same quick-add the Add customer button sends), then books through
  // handleSubmit once the form has settled on that customer: its property
  // list, address checks and price preview run exactly as after Add
  // customer. A known phone or address stops at the same Attach / Separate
  // account choice; after that choice staff press Save again.
  // The server price preview runs only for a selected customer, so before one
  // exists it can never confirm: adding the customer does not wait on it, and
  // the booking after it does (canSubmit holds it as for any customer).
  // newCallerBookMode (GATE_NEW_CALLER_BOOKING) is set above, with the WDO
  // table price that reads the picked address.
  const newCallerLine = services.length === 1 ? services[0] : null;
  const newCallerBlockReason = newCallerBookMode ? newCallerBookBlockReason({
    serviceCount: services.length,
    hasDiscount: !!(newCallerLine?.lineDiscount || appointmentDiscount),
    lotPricedWithoutPrice: !!newCallerLine && isOneTimeMosquitoLine(newCallerLine) && !lineHasEnteredPrice(newCallerLine),
    tablePriceUnread: !!newCallerLine && wdoQuotePending(newCallerLine),
  }) : '';
  const newCallerNeedsCallPick = Array.isArray(newCallerCalls) && newCallerCalls.length > 1 && !newCallerCallId;
  // Also waits while Save-with-new-customer is still adding the customer or booking it:
  // clearing the name and phone mid-request re-enters Book mode, and must not book twice.
  const canBookNewCaller = newCallerBookMode && timeChosen && !!newCallerLine && !newCallerBlockReason
    && Array.isArray(newCallerCalls) && !newCallerNeedsCallPick && !saving && !newCallerSubmitting
    && !quickAddSubmitting && !pendingQuickAddSave;
  useEffect(() => {
    if (!newCallerBookMode) return undefined;
    let cancelled = false;
    setNewCallerCalls(null);
    setNewCallerCallsFailed(false);
    adminFetch('/admin/schedule/new-caller/calls')
      .then((data) => {
        if (cancelled) return;
        const calls = Array.isArray(data?.calls) ? data.calls : [];
        setNewCallerCalls(calls);
        // Exactly one live call: it is the one. Several: the office picks.
        setNewCallerCallId((prev) => (calls.some((call) => call.id === prev) ? prev : (calls.length === 1 ? calls[0].id : '')));
      })
      .catch(() => {
        if (cancelled) return;
        setNewCallerCallsFailed(true);
        setNewCallerCallId('');
      });
    return () => { cancelled = true; };
  }, [newCallerBookMode, newCallerCallsAttempt]);
  // What Book posts, built from this render's form. Book builds it at the click and posts it only if the form still
  // builds the same one after the WDO price re-read: another address picked, or a line, time or note edited meanwhile,
  // books nothing (pre-push audit P1).
  const newCallerBody = () => JSON.stringify(newCallerRequestBody({
    serviceId: newCallerLine.id,
    linePrice: lineHasEnteredPrice(newCallerLine) ? lineBaseAmount(newCallerLine) : null,
    durationMinutes: newCallerLine.duration || newCallerLine.default_duration_minutes,
    scheduledDate: apptDate,
    windowStart,
    techMode,
    techId,
    quickAdd,
    quickAddTarget,
    callLogId: newCallerCallId,
    customerNotes,
    internalNotes,
    wdoExpectedPrice: wdoExpectedPriceFor([newCallerLine]),
  }));
  const newCallerBodyRef = useRef('');
  newCallerBodyRef.current = newCallerBookMode && newCallerLine ? newCallerBody() : '';
  // Why Book waits, as rendered now. A discount picked while Book re-reads the WDO price is not in its body, so the body
  // compare cannot see it (pre-push audit P0).
  const newCallerBlockReasonRef = useRef('');
  newCallerBlockReasonRef.current = newCallerBlockReason;
  const bookNewCaller = async () => {
    if (newCallerSubmittingRef.current || !canBookNewCaller) return;
    newCallerSubmittingRef.current = true;
    const body = newCallerBody();
    setNewCallerError('');
    setNewCallerSubmitting(true);
    try {
      // A blank WDO line books at the table price for this address: re-check it now, as Save does (wdoSubmitGate).
      const wdoHold = await wdoSubmitGate({ needsPrice: hasBlankWdoLine, quote: wdoQuote, query: wdoQuoteKey, blankLines: blankWdoLines });
      // The modal closed, or a customer was picked, while the price was re-read: book nothing (pre-push audit P1; Save's
      // assertSubmitCurrent).
      if (!modalMountedRef.current || selectedCustomerIdRef.current) return;
      if (wdoHold) {
        applyWdoHold(wdoHold);
        setNewCallerError(wdoHold.message);
        return;
      }
      if (newCallerBodyRef.current !== body) {
        setNewCallerError('The booking changed while the WDO price was checked. Check it, then press Book again.');
        return;
      }
      if (newCallerBlockReasonRef.current) {
        setNewCallerError(newCallerBlockReasonRef.current);
        return;
      }
      const result = await adminFetch('/admin/schedule/new-caller', { method: 'POST', body });
      const scheduledDate = String(apptDate || '').split('T')[0];
      if (Array.isArray(result?.warnings) && result.warnings.length) showScheduleSaveNotice(`Visit booked.\n\n${result.warnings.join('\n\n')}`);
      onCreated?.({ id: result?.id, scheduledDate });
      onChange?.({ id: result?.id, scheduledDate });
    } catch (err) {
      if (modalMountedRef.current) {
        rereadWdoIfPriceChanged(err);
        setNewCallerError(err?.message || 'The visit was not booked. Try again.');
      }
    } finally {
      newCallerSubmittingRef.current = false;
      if (modalMountedRef.current) setNewCallerSubmitting(false);
    }
  };
  const quickAddSaveMode = !selectedCustomer && showQuickAdd;
  const canSaveNewCustomer = quickAddSaveMode && timeChosen
    && !!(quickAdd.firstName && quickAdd.lastName && quickAdd.phone)
    && services.length > 0 && !saving && !quickAddSubmitting && !quickAddConflict && !pendingQuickAddSave
    && !discountSaveBlockedReason && !tierCatalogBlocksSave;
  // Locked while a one-Save booking waits for the form to settle, so a tap
  // then cannot book twice.
  // A pending Book locks every save path, whatever mode the form moves to meanwhile.
  const saveEnabled = !newCallerSubmitting && (newCallerBookMode ? canBookNewCaller : (!pendingQuickAddSave && (quickAddSaveMode ? canSaveNewCustomer : canSubmit)));
  const savingLabel = newCallerSubmitting || (!newCallerBookMode && (saving || pendingQuickAddSave || (quickAddSaveMode && quickAddSubmitting)));
  const saveNewCustomerThenBook = async () => {
    if (!canSaveNewCustomer) return;
    setQuickAddSaveNotice('');
    const totalAtSave = Math.round(displayedTotal * 100);
    const created = await submitQuickAdd();
    if (created) setPendingQuickAddSave({ customerId: String(created.id), totalAtSave });
  };
  const handleSave = (arg) => {
    if (newCallerSubmitting) return undefined;
    if (newCallerBookMode) return bookNewCaller();
    return quickAddSaveMode ? saveNewCustomerThenBook() : handleSubmit(arg);
  };
  // The wait below fires later than the render that started it: it reads the
  // form as it is when it fires (a technician or note changed during the wait
  // is booked as shown), never the values from when the wait began.
  const latestSaveRef = useRef(null);
  latestSaveRef.current = { handleSubmit, canSubmit, displayedTotal, hasAutoMosquitoLine, hasBlankWdoLine, saveForm };
  useEffect(() => {
    if (!pendingQuickAddSave) return undefined;
    if (selectedCustomerIdRef.current !== pendingQuickAddSave.customerId) {
      setPendingQuickAddSave(null);
      return undefined;
    }
    if (!canSubmit) {
      // Still loading (properties, address check, price preview), or a
      // blocker that needs staff. Stop waiting after a while; the customer
      // stays selected and Save works as usual.
      const timer = setTimeout(() => {
        setPendingQuickAddSave(null);
        setQuickAddSaveNotice('Customer added. Press Schedule appointment to book the visit.');
      }, QUICK_ADD_SAVE_WAIT_MS);
      return () => clearTimeout(timer);
    }
    // Book only once the form has held still: effects that answer the new
    // customer (a tier discount, a price preview) land a render or more after
    // the selection, and each change here restarts the wait.
    const timer = setTimeout(() => {
      const latest = latestSaveRef.current;
      // A change in the last render made the form not ready: the effect runs
      // again for it, so leave the booking waiting.
      if (!latest.canSubmit) return;
      setPendingQuickAddSave(null);
      // The price staff saw must be the price booked: a customer-based price
      // (a lot-size mosquito quote, a tier discount) waits for a second Save.
      if (latest.hasAutoMosquitoLine) {
        setQuickAddSaveNotice('Customer added. Check the mosquito price for this property, then press Schedule appointment.');
        return;
      }
      if (latest.hasBlankWdoLine) {
        setQuickAddSaveNotice('Customer added. Check the WDO price for this home, then press Schedule appointment.');
        return;
      }
      if (Math.round(latest.displayedTotal * 100) !== pendingQuickAddSave.totalAtSave) {
        setQuickAddSaveNotice(`Customer added. The total for this customer is now $${latest.displayedTotal.toFixed(2)}. Check it, then press Schedule appointment.`);
        return;
      }
      latest.handleSubmit();
    }, QUICK_ADD_SAVE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [pendingQuickAddSave, canSubmit, displayedTotal, hasAutoMosquitoLine, hasBlankWdoLine, services, selectedCustomer?.id]);
  useEffect(() => {
    if (!selectedCustomer) setQuickAddSaveNotice('');
  }, [selectedCustomer?.id]);
  const hasRecurringServices = services.some((s) => s.cadence && s.cadence !== 'one_time');
  const firstCustomRecurringIndex = services.findIndex((s) => s.cadence === 'custom');
  const weekendRuleValue = skipWeekends ? weekendShift : 'allow';
  const updateWeekendRule = (value) => {
    if (partialCommitLocked) return;
    if (value === 'allow') {
      setSkipWeekends(false);
      return;
    }
    setSkipWeekends(true);
    setWeekendShift(value === 'back' ? 'back' : 'forward');
  };
  const serviceLineColumns = isMobile
    ? 'minmax(0, 1fr) minmax(0, 1fr)'
    : 'minmax(0, 1fr) 112px 132px 36px';
  const serviceLineGrid = (isDiscount = false) => ({
    display: 'grid',
    gridTemplateColumns: serviceLineColumns,
    gap: 8,
    alignItems: 'start',
    padding: isDiscount ? '8px 0 8px 18px' : '12px 0',
    borderTop: `1px solid ${D.border}`,
    background: isDiscount ? 'var(--waves-tint-success-bg)' : 'transparent',
    borderRadius: isDiscount ? 8 : 0,
  });
  const serviceFieldLabel = (label, align = 'left') => (
    <div style={{
      fontSize: 14,
      color: D.muted,
      marginBottom: 5,
      textAlign: align,
      fontWeight: 500,
    }}>
      {label}
    </div>
  );
  const weekendRuleControl = () => (
    <div>
      {serviceFieldLabel('Weekend rule')}
      <select
        value={weekendRuleValue}
        onChange={(e) => updateWeekendRule(e.target.value)}
        style={inputStyle}
      >
        <option value="allow">Allow weekends</option>
        <option value="forward">Move Sat/Sun to Monday</option>
        <option value="back">Move Sat/Sun to Friday</option>
      </select>
    </div>
  );

  closeBlockedRef.current = isCreateModalCloseBlocked(saving, quickAddSubmitting, newCallerSubmitting, pendingQuickAddSave, dialog, discountEntry.open) || reminderSubmitting;
  const isReminderMode = Boolean(reminderConfig && modalMode === 'reminder');
  const closeDisabled = Boolean(savingLabel || reminderSubmitting);

  if (bookedSheet) {
    return <InPersonCardSheet {...bookedSheet} adminFetch={adminFetch} onClose={onClose} />;
  }

  return createPortal(
    <div className="ui-dialog" style={overlayStyle} onClick={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="appointment-form"
        style={modalStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-appointment-title"
      >
        <style>{`
          .appointment-date-control::-webkit-calendar-picker-indicator { opacity: 0.8; cursor: pointer; transition: opacity 0.15s; }
          .appointment-date-control::-webkit-calendar-picker-indicator:hover { opacity: 1; }
          .appointment-date-control::-webkit-datetime-edit { color: inherit; font-family: inherit; font-weight: 400; }
          .appointment-date-control::-webkit-datetime-edit-fields-wrapper { padding: 0; }
          .appointment-result-row { background: transparent; transition: background-color 0.12s ease; }
          .appointment-result-row:hover { background: var(--surface-hover); }
          .appointment-result-row:active { background: var(--surface-active); }
          html[data-admin-theme="dark"] .appointment-form { --booking-error: #fca5a5; }
          .appointment-result-row:last-child { border-bottom: none !important; }
        `}</style>
        {dialog}
        {discountEntry.renderDiscount((preset, amount, idx) => {
          if (idx == null) pickAppointmentDiscount(preset.id, amount);
          else applyLineDiscount(idx, preset, amount);
        })}
        <ScheduleModalHeader
          isMobile={isMobile}
          isReminderMode={isReminderMode}
          mobileTopInset={mobileTopInset}
          closeDisabled={closeDisabled}
          saveEnabled={saveEnabled}
          savingLabel={savingLabel}
          onClose={requestClose}
          onSave={handleSave}
        />
        <BookingError message={bookingError} onDismiss={clearError} />
        <div style={mobileContentStyle}>

        {reminderConfig && !partialCommitLocked && (
          <ScheduleModalModeTabs
            modalMode={modalMode}
            disabled={closeDisabled}
            onSelect={setModalMode} onBlockTime={reminderConfig.onBlockTime} chosen={[selectedCustomer, showQuickAdd, ...services]}
          />
        )}

        {isReminderMode ? (
          <div style={sectionStyle}>
            <ReminderModalPanel
              date={apptDate || defaultDate || ''}
              defaultTime={defaultWindowStart || ''}
              defaultAssignedToId={defaultTechId || ''}
              isAdmin={reminderConfig.isAdmin}
              currentUserId={reminderConfig.currentUserId}
              request={reminderConfig.request}
              onCreated={reminderConfig.onCreated}
              onCancel={requestClose}
              onSubmittingChange={setReminderSubmitting}
            />
          </div>
        ) : (
        <>

        {/* Toast */}
        {toast && <div ref={toastRef} tabIndex={-1} style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 6, padding: '10px 14px', marginBottom: 12, color: D.text, fontSize: 14, fontWeight: 500 }}>{toast}</div>}

        {/* Section 1: Customer */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 16, fontWeight: 600, color: D.text, marginBottom: 10 }}>Customer</div>
          {!selectedCustomer ? (
            <div>
              {/* Inner relative wrapper so the dropdown anchors to the
                  input — not to the whole block (the "+ New customer"
                  button used to push the dropdown below itself). */}
              <div style={{ position: 'relative' }}>
                <AppointmentSearchInput
                  ref={searchRef}
                  name="appt-customer-search"
                  aria-label="Search customers by name or phone"
                  value={customerSearch}
                  onChange={(e) => doSearch(e.target.value)}
                />
                {customerSearch.trim().length >= 2 && (
                  <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: D.card, border: `1px solid ${D.border}`, borderRadius: '0 0 10px 10px', maxHeight: 240, overflowY: 'auto', overflowWrap: 'anywhere', WebkitOverflowScrolling: 'touch', zIndex: 20 }}>
                    {customerResults.map((c, at) => (
                      <Fragment key={c.id}>
                      {isApproximateRow(c) && !isApproximateRow(customerResults[at - 1]) && <DidYouMean />}
                      <button type="button" onClick={() => selectCustomer(c)} className="appointment-result-row u-focus-ring" style={{ width: '100%', textAlign: 'left', font: 'inherit', border: 'none', padding: '12px 14px', cursor: 'pointer', borderBottom: `1px solid ${D.border}`, fontSize: 14, color: D.text, minHeight: 58, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 500 }}>
                            {c.firstName} {c.lastName}
                            {c.profileLabel && c.profileLabel !== 'Primary' && <span style={{ color: D.muted, fontWeight: 500 }}> · {c.profileLabel}</span>}
                          </div>
                          <div style={{ color: D.muted, fontSize: 14, marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {c.address || c.phone || ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, flex: '0 0 auto' }}>
                          {customerPropertyCountLabel(c.propertyCount) && (
                            <span style={{ fontSize: 14, lineHeight: '18px', padding: '1px 8px', borderRadius: 6, border: `1px solid ${D.border}`, color: D.muted, whiteSpace: 'nowrap' }}>
                              {customerPropertyCountLabel(c.propertyCount)}
                            </span>
                          )}
                          <TierMark tier={c.tier} />
                        </div>
                      </button>
                      </Fragment>
                    ))}
                    {!customerLoading && (customerSearchError ? (
                      <div role="alert" style={{ padding: '14px', textAlign: 'center', color: D.red, fontSize: 14 }}>
                        {customerSearchError}
                      </div>
                    ) : customerResults.length === 0 && (
                      <div style={{ padding: '14px', textAlign: 'center', color: D.muted, fontSize: 14 }}>
                        No customers match &ldquo;{customerSearch}&rdquo;
                      </div>
                    ))}
                    {customerLoading && customerResults.length === 0 && (
                      <div style={{ padding: '14px', textAlign: 'center', color: D.muted, fontSize: 14 }}>
                        Searching…
                      </div>
                    )}
                  </div>
                )}
              </div>
              <button onClick={() => setShowQuickAdd(!showQuickAdd)} style={{ background: D.action, border: 'none', borderRadius: 10, color: D.actionInk, fontSize: 14, fontWeight: 600, cursor: 'pointer', marginTop: 10, padding: '8px 14px', minHeight: 44 }}>+ New customer</button>
              {showQuickAdd && (
                <div style={{ marginTop: 8, padding: 12, background: D.card, borderRadius: 10, border: `1px solid ${D.border}` }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                    <div><label style={labelStyle}>First Name</label><input value={quickAdd.firstName} onChange={e => setQuickAdd(q => ({ ...q, firstName: e.target.value }))} style={inputStyle} /></div>
                    <div><label style={labelStyle}>Last Name</label><input value={quickAdd.lastName} onChange={e => setQuickAdd(q => ({ ...q, lastName: e.target.value }))} style={inputStyle} /></div>
                  </div>
                  <div style={{ marginBottom: 8 }}><label style={labelStyle}>Phone</label><input value={quickAdd.phone} onChange={e => setQuickAddField('phone', e.target.value)} style={inputStyle} /></div>
                  {phoneMatchesShown.length > 0 && (
                    <div role="region" aria-label="Phone already on file" style={{ marginBottom: 8, padding: 10, background: D.bg, border: `1px solid ${D.border}`, borderRadius: 8, fontSize: 14, color: D.text, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div style={{ fontWeight: 500 }}>This phone is on file</div>
                      {phoneMatchesShown.map((c) => (
                        <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div>
                              {c.firstName} {c.lastName}
                              {c.profileLabel && c.profileLabel !== 'Primary' && <span style={{ color: D.muted }}> · {c.profileLabel}</span>}
                            </div>
                            {c.address && <div style={{ color: D.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.address}</div>}
                          </div>
                          <button type="button" onClick={() => pickPhoneMatch(c)} style={{ padding: '8px 14px', background: D.action, color: D.actionInk, border: 'none', borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: 'pointer', minHeight: 44, flex: '0 0 auto' }}>
                            Use this customer
                          </button>
                        </div>
                      ))}
                      <div style={{ color: D.muted }}>A new home for them? Keep going. Save offers to add it to their account.</div>
                    </div>
                  )}
                  <div style={{ marginBottom: 8 }}><label style={labelStyle}>Email</label><input type="email" value={quickAdd.email} onChange={e => setQuickAdd(q => ({ ...q, email: e.target.value }))} style={inputStyle} /></div>
                  <div style={{ marginBottom: 8 }}>
                    <label style={labelStyle}>Address</label>
                    <AddressAutocomplete
                      value={quickAdd.address}
                      onChange={(val) => setQuickAddField('address', val)}
                      onSelect={(parts) => {
                        setQuickAddConflict(null);
                        // Keep an apartment / unit (line2): quick-add has one street
                        // line, and a re-geocode on blur must not drop it (Codex #6411 r1).
                        const line1 = [parts.line1 || parts.formatted || '', parts.line2].filter(Boolean).join(' ');
                        setQuickAdd(q => ({
                          ...q,
                          address: line1,
                          city: parts.city || q.city,
                          state: parts.state || q.state,
                          zip: parts.zip || q.zip,
                        }));
                        setQuickAddTarget({
                          address: parts.formatted || [line1, parts.city, parts.state, parts.zip].filter(Boolean).join(', '),
                          lat: parts.lat ?? null,
                          lng: parts.lng ?? null,
                        });
                        // Bring the best times into view
                        // (below the fold on a phone). A picked suggestion only: a
                        // blur geocode means staff already moved to another field.
                        if (parts.source === 'suggestion') {
                          const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
                          dateSectionRef.current?.scrollIntoView?.({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
                        }
                      }}
                      style={inputStyle}
                      placeholder=""
                    />
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 100px', gap: 8, marginBottom: 8 }}>
                    <div><label style={labelStyle}>City</label><input value={quickAdd.city} onChange={e => setQuickAddField('city', e.target.value)} style={inputStyle} /></div>
                    <div><label style={labelStyle}>State</label><input value={quickAdd.state} onChange={e => setQuickAddField('state', e.target.value.toUpperCase().slice(0, 2))} style={inputStyle} /></div>
                  </div>
                  <div style={{ marginBottom: 8 }}><label style={labelStyle}>ZIP</label><input value={quickAdd.zip} onChange={e => setQuickAddField('zip', e.target.value)} style={inputStyle} /></div>
                  <div style={{ marginBottom: 8 }}><label style={labelStyle}>Property Label</label><input value={quickAdd.profileLabel || ''} onChange={e => setQuickAdd(q => ({ ...q, profileLabel: e.target.value }))} style={inputStyle} placeholder="Rental - Cape Coral" /></div>
                  {quickAddConflict && (
                    <div role="status" style={{ marginBottom: 8, padding: 10, background: D.bg, border: `1px solid ${D.border}`, borderRadius: 8, fontSize: 14, color: D.text, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div>
                        This phone belongs to <strong>{quickAddConflict.match?.name || 'an existing customer'}</strong>
                        {quickAddConflict.match?.address ? ` at ${quickAddConflict.match.address}` : ''}.{' '}
                        {quickAddConflict.code === 'DUPLICATE_PROFILE'
                          ? 'They already have a profile at this address — adding again would create a duplicate.'
                          : 'Attach this address to their account as an additional property, or create a separate account.'}
                      </div>
                      <button type="button" disabled={quickAddSubmitting} onClick={() => submitQuickAdd(quickAddConfirmFlags(quickAddConflict))} style={{ padding: '10px 16px', background: D.action, color: D.actionInk, border: 'none', borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: 'pointer', minHeight: 44, opacity: quickAddSubmitting ? 0.6 : 1 }}>
                        {quickAddConflict.code === 'DUPLICATE_PROFILE' ? 'Create duplicate profile' : 'Attach as additional property'}
                      </button>
                      <button type="button" disabled={quickAddSubmitting} onClick={() => submitQuickAdd(quickAddConfirmFlags(quickAddConflict, { separateAccount: true }))} style={{ padding: '10px 16px', background: 'var(--surface-hover)', color: D.text, border: 'none', borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: 'pointer', minHeight: 44, opacity: quickAddSubmitting ? 0.6 : 1 }}>
                        Create separate account
                      </button>
                      <button type="button" disabled={quickAddSubmitting} onClick={() => setQuickAddConflict(null)} style={{ padding: '10px 16px', background: 'none', color: D.text, border: `1px solid ${D.border}`, borderRadius: 6, fontSize: 14, cursor: 'pointer', minHeight: 44 }}>
                        Cancel
                      </button>
                    </div>
                  )}
                  {newCallerBookMode && (
                    <div role="group" aria-label="New caller booking" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8, padding: 10, background: D.bg, border: `1px solid ${D.border}`, borderRadius: 8, fontSize: 14, color: D.text }}>
                      <div>Book saves this visit with the address only. Nothing goes to the caller now: the call-recording agent adds the customer after the call and sends the confirmation.</div>
                      {newCallerLine?.cadence && newCallerLine.cadence !== 'one_time' && (
                        <div>This service repeats. Book saves the first visit only; the plan comes from the estimate once the customer is linked.</div>
                      )}
                      {newCallerCallsFailed ? (
                        <div role="alert" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, color: D.red }}>
                          <span>The calls did not load. Book waits until they do.</span>
                          <button type="button" onClick={() => setNewCallerCallsAttempt((n) => n + 1)} style={{ minHeight: 44, padding: '8px 14px', background: 'none', color: D.text, border: `1px solid ${D.border}`, borderRadius: 6, fontSize: 14, cursor: 'pointer' }}>
                            Retry
                          </button>
                        </div>
                      ) : newCallerCalls === null ? (
                        <div style={{ color: D.muted }}>Finding the call…</div>
                      ) : newCallerCalls.length === 0 ? (
                        <div style={{ color: D.muted }}>No live call found. The visit books without a call, and the office gets a reminder to link the customer.</div>
                      ) : (
                        <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <legend style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>{newCallerCalls.length > 1 ? 'Pick the call this visit is for' : 'This call'}</legend>
                          {newCallerCalls.map((call) => (
                            <label key={call.id} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 44, cursor: 'pointer' }}>
                              <input type="radio" name="new-caller-call" value={call.id} checked={newCallerCallId === call.id} onChange={() => setNewCallerCallId(call.id)} style={{ width: 18, height: 18 }} />
                              <span>{newCallerCallLabel(call)}</span>
                            </label>
                          ))}
                        </fieldset>
                      )}
                      {newCallerBlockReason && <div role="status">{newCallerBlockReason}</div>}
                      {newCallerError && <div role="alert" style={{ color: D.red }}>{newCallerError}</div>}
                    </div>
                  )}
                  {newCallerBookMode ? null : (
                    <div style={{ fontSize: 14, color: D.muted }}>{quickAddSubmitting ? 'Adding the customer…' : 'Schedule appointment adds this customer and books the visit.'}</div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, background: D.card, borderRadius: 10, padding: 12, border: `1px solid ${D.border}` }}>
              <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                <div style={{ fontWeight: 500, color: D.text, fontSize: 14 }}>
                  {selectedCustomer.firstName} {selectedCustomer.lastName}
                  {selectedCustomer.profileLabel && selectedCustomer.profileLabel !== 'Primary' && <span style={{ color: D.muted, fontWeight: 500 }}> · {selectedCustomer.profileLabel}</span>}
                </div>
                <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>{selectedCustomer.address || `${selectedCustomer.city || ''}`}</div>
                {selectedCustomer.phone && <div style={{ fontSize: 14, color: D.muted }}>{selectedCustomer.phone}</div>}
              </div>
              <TierMark tier={selectedCustomer.tier} />
              <button
                type="button"
                aria-label="Clear selected customer"
                disabled={saving || partialCommitLocked}
                onClick={clearSelectedCustomer}
                style={{
                  background: 'none', border: 'none', color: D.muted,
                  cursor: saving || partialCommitLocked ? 'default' : 'pointer',
                  opacity: saving || partialCommitLocked ? 0.45 : 1,
                  fontSize: 16, minWidth: 48, minHeight: 48,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}
              >✕</button>
            </div>
          )}
          {selectedCustomer && cancelCallNotice && <CancelCallNotice call={cancelCallNotice} />}
          {selectedCustomer && quickAddSaveNotice && (
            <div role="status" style={{ fontSize: 14, color: D.text, marginTop: 10 }}>{quickAddSaveNotice}</div>
          )}
          {selectedCustomer && partialCommitLocked && (
            <div role="status" style={{ fontSize: 14, color: D.muted, marginTop: 10 }}>
              Part of this booking is already saved for this customer. Close and start a new appointment to change customers.
            </div>
          )}
          {selectedCustomer && propertyPickerActive && (
            <div role="radiogroup" aria-label="Service address" style={{ margin: '14px 0 0' }} data-testid="booking-property-picker">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <span style={{ ...labelStyle, fontSize: 14, marginBottom: 0 }}>Service address</span>
                <span style={{ fontSize: 14, color: D.muted }}>{bookingProperties.length} saved</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {bookingProperties.map((property) => {
                  const selected = String(property.id) === String(selectedPropertyId);
                  const bookable = isBookableProperty(property);
                  const address = formatBookingPropertyAddress(property);
                  const chip = propertyRelationshipChip(property);
                  return (
                    <label
                      key={property.id}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 12, padding: 12, borderRadius: 8, cursor: bookable ? 'pointer' : 'not-allowed',
                        border: selected ? `2px solid ${D.text}` : `1px solid ${D.border}`,
                        background: selected ? D.bg : D.card, minHeight: 44, boxSizing: 'border-box',
                        opacity: bookable ? 1 : 0.6,
                      }}
                    >
                      <input
                        type="radio"
                        name="booking-property"
                        value={String(property.id)}
                        checked={selected}
                        disabled={!bookable || partialCommitLocked}
                        onChange={() => chooseBookingProperty(property.id)}
                        aria-label={`Service address ${address.street}`}
                        style={{ width: 18, height: 18, margin: 0, accentColor: D.text, flexShrink: 0 }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 14, color: D.text, fontWeight: 500 }}>{address.street}</div>
                        <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                          {bookable ? address.locality : 'Address incomplete — finish it on the customer profile to book here'}
                        </div>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                        {chip && <span style={{ fontSize: 14, padding: '2px 8px', borderRadius: 6, background: 'var(--surface-hover)', color: D.muted, fontWeight: 500 }}>{chip}</span>}
                        {property.label && property.label !== 'Primary' && <span style={{ fontSize: 14, color: D.muted }}>{property.label}</span>}
                      </div>
                    </label>
                  );
                })}
              </div>
              {linkedEstimate?.propertyId && bookingProperties.some((p) => String(p.id) === String(linkedEstimate.propertyId) && !isBookableProperty(p)) && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 8 }}>
                  This quote's property has an incomplete address. Finish it on the customer profile to book the quote there.
                </div>
              )}
              {partialCommitLocked && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 8 }}>
                  Part of this booking is already saved at this address. Book the remaining services here, or start a new appointment for another address.
                </div>
              )}
              {selectedBookingProperty && !selectedBookingProperty.is_primary && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 8 }}>
                  Auto-priced services (one-time mosquito) still use the primary property's lot size. Enter a price for this address if it differs.
                </div>
              )}
            </div>
          )}
          {selectedCustomer && bookingPropertyState === 'error' && (
            <div role="alert" style={{ fontSize: 14, color: D.muted, marginTop: 10 }}>
              Saved addresses could not be loaded — this appointment books to the customer's primary address.
            </div>
          )}
          {/* Red because an unresolved address can misroute a technician. */}
          {selectedCustomer && addressAskPending && (
            <div role="status" aria-live="polite" style={{ fontSize: 14, color: D.muted, marginTop: 10 }}>
              Checking address review status…
            </div>
          )}
          {addressAsk && (
            <AddressAskBox notice={addressAsk} customerId={selectedCustomer.id} where={{ property_id: addressAskPropertyId }} boxRef={addressAskNoticeRef}
              disabled={saving || partialCommitLocked} onChanged={onAddressChanged} onSettled={onAddressSettled}
              homes={bookingProperties} onUseHome={chooseBookingProperty} />
          )}
        </div>

        {/* Section 3: Date — above Services (owner 2026-10-24): the best
            times answer "when can we come" as soon as there is an address. */}
        <div ref={dateSectionRef} style={sectionStyle}>
          <div style={{ fontSize: 16, fontWeight: 600, color: D.text, marginBottom: 10 }}>Date and time</div>

          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 10, marginBottom: 10 }}>
            <div>
              <label htmlFor="new-appt-date" style={labelStyle}>Date</label>
              <input id="new-appt-date" type="date" value={apptDate} onChange={e => setApptDate(e.target.value)} disabled={partialCommitLocked} className="appointment-date-control" style={inputStyle} />
            </div>
            <AppointmentStartTime timeChosen={timeChosen} windowStart={windowStart} onChange={setWindowStart} disabled={partialCommitLocked} />
          </div>
          {!newCallerBookMode && timeChosen && (
            <AutoDispatchLockSwitch checked={customerAskedTime} onChange={setCustomerAskedTime} disabled={partialCommitLocked} />
          )}
          {duplicateConflict && (
            <section ref={duplicateConflictRef} aria-label="Existing recurring programs" style={{ padding: 16, marginBottom: 16, border: `1px solid ${D.border}`, borderRadius: 8, fontSize: 14, lineHeight: 1.5 }}>
              <div style={{ fontWeight: 500 }}>An active program already exists</div>
              <p>{duplicateConflict.retryUncertain
                ? 'The program list changed. Your previous save may have completed. Check the existing appointments before starting another program.'
                : 'Open a program to edit or extend it. Create a separate program only when this customer needs additional recurring work.'}</p>
              {duplicateConflict.existingSeries?.map((series) => (
                <div key={series.id} style={{ padding: '10px 0', borderBottom: `1px solid ${D.border}` }}>
                  <div>{series.serviceType} · {String(series.pattern || 'Recurring').replaceAll('_', ' ')}</div>
                  <div>Next visit: {series.nextUpcomingDate || 'Not scheduled'}</div>
                  <div>Recorded address: {series.recordedAddress || 'Not recorded — check the existing appointment'}</div>
                  <a href={`/admin/dispatch?tab=schedule&date=${encodeURIComponent(series.appointmentDate || series.nextUpcomingDate || apptDate)}&appointment=${encodeURIComponent(series.appointmentId || series.id)}`}
                    target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', minHeight: 44, color: D.text, textDecoration: 'underline' }}>Open existing program</a>
                </div>
              ))}
              {duplicateConflict.canCreateSeparateProgram === true && !duplicateConflict.retryUncertain && (
                <div style={{ marginTop: 12 }}>
                  <label htmlFor="separate-program-reason">Reason for a separate recurring program</label>
                  <textarea id="separate-program-reason" value={separateProgramReason} maxLength={500}
                    onChange={(event) => setSeparateProgramReason(event.target.value)}
                    placeholder="Describe the additional scope of work"
                    style={{ display: 'block', boxSizing: 'border-box', width: '100%', margin: '8px 0', padding: 12, fontSize: 14, border: `1px solid ${D.border}`, borderRadius: 6 }} />
                  <button type="button" disabled={!canSubmit || separateProgramReason.trim().length < 5}
                    onClick={() => handleSubmit(duplicateConflict)}
                    style={{ minHeight: 44, padding: '10px 16px', fontSize: 14, borderRadius: 6, background: D.action, color: D.actionInk, border: 'none', opacity: !canSubmit || separateProgramReason.trim().length < 5 ? 0.5 : 1 }}>
                    Create separate recurring program
                  </button>
                </div>
              )}
            </section>
          )}
          <CallBookingConflictNotice
            conflict={callBookingConflict}
            sectionRef={callBookingConflictRef}
            canSubmit={canSubmit}
            onBookAnother={async () => {
              // One submit only: cleared even when handleSubmit returns
              // before the submit loop reads it (a blocked save), so a
              // later ordinary save never carries the override.
              // The override names exactly the visits this box listed: one
              // that arrives after it was shown is a new conflict.
              callBookingDuplicateOverrideRef.current = new Map([[
                callBookingConflict.key,
                (callBookingConflict.existingVisits || []).map((v) => v.id),
              ]]);
              try {
                await handleSubmit(callBookingConflict.separateProgram || undefined);
              } finally {
                callBookingDuplicateOverrideRef.current = new Map();
              }
            }}
          />
          <NearbyPropertyVisitsNotice
            visits={nearbyPropertyVisitsList}
            currentDate={apptDate}
            currentStart={windowStart}
            timeChosen={timeChosen}
            techMode={techMode}
            techId={techId}
            disabled={partialCommitLocked}
            onPair={(visit) => {
              if (!visit?.date) return;
              setApptDate(visit.date);
              if (visit.wholeHourStart) setWindowStart(visit.wholeHourStart);
              adoptChipTechnician(visit);
            }}
            style={{ marginBottom: 10 }}
          />
          <SlotConflictNotice
            // The open-times box covers the route warning; the
            // double-booking notice (no `warning`) always stays.
            conflicts={stripCoversRouteWarning(availability)
              ? (slotConflicts || []).filter((conflict) => !conflict.warning)
              : slotConflicts}
            // No line for the default hour behind "Choose a time" (requireTimeChoice): nothing is picked yet.
            shiftWarning={timeChosen ? slotShiftWarning : null}
            style={{ marginBottom: 10 }}
          />
          <AvailabilityStrip
            availability={availability}
            techPick={!addressOnlyTimes}
            currentDate={apptDate ? String(apptDate).split('T')[0] : null}
            currentStart={windowStart}
            currentTechnicianId={techMode === 'choose' ? techId : null}
            onPick={(slot) => {
              setApptDate(slot.date);
              setWindowStart(slot.start);
              adoptChipTechnician(slot);
            }}
            style={{ marginBottom: 10 }}
          />

          {!newCallerBookMode && hasRecurringServices && firstCustomRecurringIndex < 0 && (
            <div style={{ borderTop: `1px solid ${D.border}`, paddingTop: 10, marginTop: 4 }}>
              {weekendRuleControl()}
            </div>
          )}
        </div>

        {/* Section 2: Services — invoice-style line items. Service rows
            remain appointment-aware (cadence, boosters, duration), while
            discounts render as their own negative line under the service. */}
        <div style={sectionStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 10, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 16, fontWeight: 600, color: D.text }}>
              Services
            </div>
            {services.length > 0 && subtotal > 0 && (
              <div style={{ fontSize: 14, fontWeight: 500, color: D.text, textAlign: 'right' }}>
                <div>Total: ${displayedTotal.toFixed(2)}</div>
                {mistingRefillNotes.map((refill, i) => (
                  <div key={`refill-${i}`} style={{ fontSize: 14, fontWeight: 500, color: D.muted }}>
                    Refill, {refill.solutionLabel}: ${Number(refill.unitPrice).toFixed(2)} per application
                  </div>
                ))}
                {displayedDiscounts > 0 && (
                  <div style={{ fontSize: 14, fontWeight: 500, color: D.muted }}>
                    Discounts: -${displayedDiscounts.toFixed(2)}
                  </div>
                )}
              </div>
            )}
          </div>

          {(scheduleEstimatesLoading || scheduleEstimateError || scheduleEstimates.length > 0) && (
            <div style={{ marginBottom: 12, paddingBottom: 12, borderBottom: `1px solid ${D.border}` }}>
              <label style={labelStyle}>{ESTIMATE_SOURCE_LABEL}</label>
              {scheduleEstimatesLoading ? (
                <div style={{ fontSize: 14, color: D.muted, minHeight: 36, display: 'flex', alignItems: 'center' }}>Loading estimates...</div>
              ) : scheduleEstimateError ? (
                <div style={{ fontSize: 14, color: D.red }}>{scheduleEstimateError}</div>
              ) : scheduleEstimates.length > 0 ? (
                <>
                  <select
                    value={linkedEstimate?.id != null ? String(linkedEstimate.id) : ''}
                    onChange={(e) => applyScheduleEstimate(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="">{MANUAL_SERVICE_ENTRY_LABEL}</option>
                    {visibleScheduleEstimates.map((estimate) => (
                      <option key={estimate.id} value={String(estimate.id)}>
                        {formatScheduleEstimateLabel(estimate)}
                        {estimate.linkedAppointment ? ' (already linked)' : ''}
                      </option>
                    ))}
                  </select>
                  {selectedBookingProperty && visibleScheduleEstimates.length !== scheduleEstimates.length && (
                    <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                      Showing estimates for {formatBookingPropertyAddress(selectedBookingProperty).street} only.
                    </div>
                  )}
                  {(() => {
                    // The way back to the customer's one open estimate after staff took it off
                    // (it links by itself when the form opens). The button is the same pick as
                    // choosing it in the picker above. A pick replaces the service list, so the
                    // notice shows only while the booking has no lines.
                    const notice = openQuoteForAddress();
                    if (!notice || linkedEstimate || saving || partialCommitLocked || services.length > 0) return null;
                    return (
                      <div data-testid="open-estimate-link-notice" style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', fontSize: 14, color: D.text }}>
                        <span style={{ minWidth: 0 }}>{notice.text}</span>
                        <button
                          type="button"
                          onClick={() => applyScheduleEstimate(notice.estimateId)}
                          style={{
                            border: `1px solid ${D.border}`, borderRadius: 6,
                            background: 'transparent', color: D.text, cursor: 'pointer',
                            fontSize: isMobile ? 14 : 12, fontWeight: 500, whiteSpace: 'nowrap',
                            padding: isMobile ? '10px 14px' : '6px 10px',
                            minHeight: isMobile ? 40 : undefined,
                          }}
                        >
                          Link it
                        </button>
                      </div>
                    );
                  })()}
                  {linkedEstimate && (
                    <>
                      {/* Acceptance status — spells out whether the customer
                          formally accepted (status flipped in the system) or
                          this is still an open quote we're booking from a phone
                          "yes". An accepted quote links to the appointment;
                          a not-yet-accepted one only fills the prices. */}
                      {(() => {
                        const accepted = linkedEstimate.status === 'accepted';
                        return (
                          <div style={{
                            marginTop: 10,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            fontSize: 14,
                            fontWeight: 500,
                            color: D.text,
                          }}>
                            <span style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: 999,
                              border: `1px solid ${D.border}`,
                              background: D.bg,
                              textTransform: 'uppercase',
                              letterSpacing: 0.5,
                              fontSize: 14,
                            }}>
                              {accepted ? 'Accepted' : 'Not yet accepted'}
                            </span>
                            <span style={{ fontWeight: 400, color: D.muted }}>
                              {accepted
                                ? 'Customer accepted this estimate.'
                                : 'Saving this appointment will mark the estimate accepted and record the win.'}
                            </span>
                          </div>
                        );
                      })()}
                      {/* Quoted vs current charge, deposit posture, and the
                          balance to collect at the visit once any paid deposit
                          is credited — same card the appointment detail sheet
                          shows at checkout. groupServicesForAppointmentSubmit
                          books ALL lines as one appointment (primary + addons)
                          whose estimated price is the full netSubtotal even when
                          cadences differ, so netSubtotal is always this visit's
                          charge. */}
                      <EstimateProvenanceCard
                        quotedTotal={linkedEstimate.quotedTotal}
                        onetimeTotal={linkedEstimate.onetimeTotal}
                        currentPrice={netSubtotal}
                        deposit={linkedEstimate.deposit}
                        payment={linkedEstimate.payment}
                        lines={linkedEstimate.lines}
                        estimateRef={linkedEstimate.estimateSlug}
                        style={{ marginTop: 10 }}
                      />
                      {/* Billing term for the accept-on-book. Annual prepay is
                          offered only when the SERVER says the quote is eligible
                          (single recurring service, not invoice-mode/one-time-
                          option/proposal) and it isn't accepted yet — picking it
                          makes the booking also create the pending prepay
                          invoice + renewal term, and on payment the term marks
                          the booked visits prepaid for the year. */}
                      {linkedEstimate.status !== 'accepted' && linkedEstimate.prepay?.eligible && (() => {
                        // Exact amount the prepay invoice will bill (server
                        // applies the prepay discount + floor); fall back to the
                        // recurring annual only if it wasn't resolved.
                        const annual = Number(linkedEstimate.annualTotal) > 0
                          ? Number(linkedEstimate.annualTotal)
                          : (Number(linkedEstimate.monthlyTotal) > 0 ? Number(linkedEstimate.monthlyTotal) * 12 : 0);
                        const invoiceAmount = Number(linkedEstimate.prepay?.invoiceTotal) > 0
                          ? Number(linkedEstimate.prepay.invoiceTotal)
                          : annual;
                        const recurringSvc = services.find((s) => s.cadence && s.cadence !== 'one_time');
                        const defaultVisits = visitsPerYearForCadence(prepayCadenceKey(recurringSvc?.cadence, recurringSvc?.intervalDays));
                        // Why the CURRENT booking group can't carry annual
                        // prepay (null = it can). The server downgrades a
                        // prepay request that rides with add-on lines or
                        // booster months, so surface that BEFORE submit by
                        // disabling the choice instead of booking standard
                        // with only a post-save warning.
                        const submitGroup = groupServicesForAppointmentSubmit(services)[0] || null;
                        const prepayBlockReason = !submitGroup || submitGroup.cadence === 'one_time'
                          ? 'needs a recurring visit'
                          : visitsPerYearForCadence(prepayCadenceKey(submitGroup.cadence, submitGroup.intervalDays)) == null
                            ? 'isn’t available for this visit cadence (the year’s coverage schedule can’t be derived from it)'
                            : submitGroup.lines.length > 1
                              ? 'can’t be combined with add-on service lines — book them as a separate appointment'
                              : submitGroup.lines.some((s) => Array.isArray(s.boosterMonths) && s.boosterMonths.length > 0)
                                ? 'can’t be combined with booster months'
                                : null;
                        const segStyle = (active) => ({
                          flex: 1,
                          padding: '6px 10px',
                          borderRadius: 6,
                          fontSize: 14,
                          fontWeight: 500,
                          cursor: 'pointer',
                          border: active ? `1.5px solid ${D.text}` : `1px solid ${D.border}`,
                          background: active ? D.card : D.bg,
                          color: active ? D.text : D.muted,
                        });
                        return (
                          <div style={{ marginTop: 10 }}>
                            <div style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: 0.5, color: D.muted, marginBottom: 6 }}>
                              Billing on acceptance
                            </div>
                            <div style={{ display: 'flex', gap: 8 }}>
                              {/* Standard reads active whenever prepay is blocked —
                                  that IS the term the submit will use. */}
                              <button type="button" onClick={() => setBillAsAnnualPrepay(false)} style={segStyle(!billAsAnnualPrepay || !!prepayBlockReason)}>
                                Standard
                              </button>
                              <button
                                type="button"
                                disabled={!!prepayBlockReason}
                                onClick={() => { setBillAsAnnualPrepay(true); setCollectPrepay(false); }}
                                style={{
                                  ...segStyle(billAsAnnualPrepay && !prepayBlockReason),
                                  ...(prepayBlockReason ? { opacity: 0.5, cursor: 'not-allowed' } : {}),
                                }}
                              >
                                Annual prepay — invoice {formatMoney(invoiceAmount)}
                              </button>
                            </div>
                            {prepayBlockReason && (
                              <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                                Annual prepay {prepayBlockReason}.
                              </div>
                            )}
                            {billAsAnnualPrepay && !prepayBlockReason && (
                              <div style={{ marginTop: 8 }}>
                                {/* The covered-visit count is FIXED by the quoted
                                    cadence — the prepay invoice prices exactly that
                                    plan, so any other count corrupts coverage
                                    (server rejects mismatches). Display, not input. */}
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: D.muted }}>
                                  <span>Covered visits / year</span>
                                  <span style={{ fontWeight: 500, color: D.text }}>{defaultVisits || '—'}</span>
                                </div>
                                <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                                  Creates a pending annual prepay invoice ({formatMoney(invoiceAmount)}) + renewal term anchored to this visit. The invoice is NOT auto-sent — send it from the customer&rsquo;s invoices. Until it&rsquo;s paid, visits bill per application as usual; on payment the year&rsquo;s {defaultVisits || ''} covered visit{(Number(defaultVisits) === 1) ? '' : 's'} are marked prepaid.
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', marginTop: 8, fontSize: 14, color: D.muted }}>
                        <span style={{ minWidth: 0 }}>
                          {linkedEstimate.status === 'accepted'
                            ? `Linked to estimate #${String(linkedEstimate.id).slice(0, 8)}. Service lines and prices can still be edited before saving.`
                            : `From estimate #${String(linkedEstimate.id).slice(0, 8)} — saving marks it accepted and links it. Prices filled from the quote; edit before saving as needed.`}
                        </span>
                        <button
                          type="button"
                          onClick={() => setLinkedEstimate(null)}
                          style={{
                            // Real tap target (owner report 2026-08-02: the
                            // 12px text button was near-untappable on iPhone).
                            border: `1px solid ${D.border}`, borderRadius: 6,
                            background: 'transparent', color: D.text, cursor: 'pointer',
                            fontSize: isMobile ? 14 : 12, fontWeight: 500, whiteSpace: 'nowrap',
                            padding: isMobile ? '10px 14px' : '6px 10px',
                            minHeight: isMobile ? 40 : undefined,
                          }}
                        >
                          {linkedEstimate.status === 'accepted' ? 'Unlink' : 'Clear'}
                        </button>
                      </div>
                    </>
                  )}
                </>
              ) : null}
            </div>
          )}

          {services.length > 0 && !isMobile && (
            <div style={{
              display: 'grid',
              gridTemplateColumns: serviceLineColumns,
              gap: 8,
              padding: '0 0 8px',
              borderBottom: `1px solid ${D.border}`,
              color: D.muted,
              fontSize: 14,
            }}>
              <div />
              <div>Rate</div>
              <div>Repeats</div>
              <div />
            </div>
          )}

          {services.map((svc, idx) => (
            <div key={`line-${idx}-${svc.lineId || svc.id || svc.name}`}>
              <div style={{ ...serviceLineGrid(false), ...(idx === 0 ? { borderTop: 'none' } : {}) }}>
                <div style={{ minWidth: 0, ...(isMobile ? { gridColumn: '1 / -1', gridRow: 1, paddingRight: 44 } : {}) }}>
                  <div style={{ minHeight: 44, display: 'flex', alignItems: 'center', color: D.text, fontSize: 16, fontWeight: 600, overflowWrap: 'anywhere' }}>{svc.name}</div>
                  {(svc.multiDay || Number(svc.duration) > 480) && (
                    <div style={{ fontSize: 14, color: 'var(--waves-tint-warn-ink)', marginTop: 4, fontWeight: 500 }}>
                      Estimated {Math.round(((svc.estimatedOnSiteMinutes || svc.duration) / 60) * 10) / 10} hrs — consider splitting across multiple days
                    </div>
                  )}
                  <BigJobDurationWarning
                    serviceType={svc.name}
                    durationMinutes={svc.duration ?? svc.default_duration_minutes ?? 30}
                  />
                </div>

                <div style={{ position: 'relative' }}>
                  {isMobile && serviceFieldLabel('Rate')}
                  <span style={{ position: 'absolute', left: 10, top: isMobile ? 43 : 22, transform: 'translateY(-50%)', color: D.muted, fontSize: isMobile ? 16 : 13 }}>$</span>
                  <input
                    type="number"
                    value={svc.price ?? ''}
                    onChange={(e) => updateServicePrice(idx, e.target.value)}
                    placeholder={isOneTimeMosquitoLine(svc) ? 'Auto (lot-based)' : (isWdoInspectionLine(svc) ? 'Auto (home size)' : '0.00')}
                    step="0.01"
                    style={{ ...inputStyle, paddingLeft: 24 }}
                  />
                  {mosquitoAutoAmount(svc) != null && (
                    <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                      Auto: ${mosquitoAutoAmount(svc).toFixed(2)} (lot-based)
                    </div>
                  )}
                  {mosquitoQuotePending(svc) && (
                    <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                      {mosquitoQuote?.status === 'error'
                        ? 'Auto quote failed — enter a price or resubmit to retry'
                        : 'Auto: fetching lot-based price…'}
                    </div>
                  )}
                </div>

                <div>
                  {isMobile && serviceFieldLabel('Repeats')}
                  {newCallerBookMode ? (
                    <div style={{ ...inputStyle, color: D.muted }}>First visit only</div>
                  ) : (
                    <select
                      aria-label={`Repeats for ${svc.name || 'service'}`}
                      value={svc.cadence || 'one_time'}
                      onChange={(e) => updateServiceCadence(idx, e.target.value)}
                      disabled={partialCommitLocked}
                      style={inputStyle}
                    >
                      {CADENCE_OPTIONS.map((c) => (
                        <option key={c.value} value={c.value}>{c.label}</option>
                      ))}
                    </select>
                  )}
                </div>

                <button
                  onClick={() => removeServiceAt(idx)}
                  disabled={partialCommitLocked}
                  aria-label="Remove line item"
                  style={{
                    background: 'none',
                    border: 'none',
                    color: D.red,
                    cursor: 'pointer',
                    fontSize: 18,
                    padding: isMobile ? '8px 12px' : '6px 4px',
                    minHeight: 44,
                    minWidth: 44,
                    ...(isMobile ? { gridColumn: 2, gridRow: 1, justifySelf: 'end' } : {}),
                  }}
                >×</button>

                {idx === trappingLineIndex && trappingNotice && (
                  <div
                    role="status"
                    data-testid="rodent-trapping-notice"
                    style={{
                      gridColumn: '1 / -1', padding: '8px 10px', borderRadius: 6,
                      border: `1px solid ${D.border}`, background: D.bg,
                      fontSize: 14, lineHeight: 1.45, color: D.text,
                    }}
                  >
                    {trappingNotice}
                  </div>
                )}

                {pestHintText && isOneTimePestHintLine(svc) && (
                  <div
                    role="status"
                    data-testid="one-time-pest-hint"
                    style={{ gridColumn: '1 / -1', fontSize: 14, lineHeight: 1.45, color: D.muted }}
                  >
                    {pestHintText}
                  </div>
                )}

                {lineIsBlankWdo(svc) && (
                  <div
                    role="status"
                    data-testid="wdo-table-price"
                    style={{ gridColumn: '1 / -1', fontSize: 14, lineHeight: 1.45, color: D.muted }}
                  >
                    {wdoLineHintText({ quote: wdoQuote, query: wdoQuoteKey, blankLines: blankWdoLines })}
                    {wdoQuoteFailed && (
                      <button
                        type="button"
                        data-testid="wdo-table-price-retry"
                        onClick={() => { setWdoQuote(null); setWdoQuoteAttempt((n) => n + 1); }}
                        style={{ marginLeft: 8, background: 'none', border: `1px solid ${D.border}`, color: D.text, borderRadius: 6, padding: '4px 10px', fontSize: 14, fontWeight: 500, cursor: 'pointer' }}
                      >Retry</button>
                    )}
                  </div>
                )}

                {!newCallerBookMode && svc.cadence === 'custom' && (
                  <div
                    style={{
                      gridColumn: '1 / -1',
                      display: 'grid',
                      gridTemplateColumns: isMobile || idx !== firstCustomRecurringIndex ? '1fr' : '140px minmax(220px, 1fr)',
                      gap: 8,
                    }}
                  >
                    <div>
                      {serviceFieldLabel('Days')}
                      <input
                        type="number"
                        min={1}
                        max={365}
                        value={svc.intervalDays ?? 30}
                        onChange={(e) => updateServiceInterval(idx, e.target.value)}
                        style={inputStyle}
                      />
                    </div>
                    {idx === firstCustomRecurringIndex && weekendRuleControl()}
                  </div>
                )}

                {!newCallerBookMode && svc.cadence === 'monthly_nth_weekday' && (
                  <div style={{ gridColumn: '1 / -1', display: 'grid', gridTemplateColumns: isMobile ? '1fr 1fr' : '140px 180px', gap: 8 }}>
                    <div>
                      {serviceFieldLabel('Nth')}
                      <select
                        value={svc.nth ?? 3}
                        onChange={(e) => updateServiceNth(idx, parseInt(e.target.value))}
                        style={inputStyle}
                      >
                        {NTH_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </div>
                    <div>
                      {serviceFieldLabel('Weekday')}
                      <select
                        value={svc.weekday ?? 3}
                        onChange={(e) => updateServiceWeekday(idx, parseInt(e.target.value))}
                        style={inputStyle}
                      >
                        {WEEKDAY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    </div>
                  </div>
                )}

                {!newCallerBookMode && svc.cadence && svc.cadence !== 'one_time' && (() => {
                  const selected = Array.isArray(svc.boosterMonths) ? svc.boosterMonths : [];
                  const summary = selected.length
                    ? MONTH_CHIPS.filter((m) => selected.includes(m.value)).map((m) => m.label).join(', ')
                    : 'None';
                  const boosterKey = svc.lineId || `line_${idx}`;
                  const open = boosterOpenKey === boosterKey;
                  return (
                    <div style={{ gridColumn: lineDiscountPresets.length > 0 && !svc.lineDiscount ? 1 : '1 / -1', position: 'relative' }}>
                      {serviceFieldLabel('Booster months')}
                      <button
                        type="button"
                        onClick={() => setBoosterOpenKey(open ? null : boosterKey)}
                        aria-label="Booster months"
                        aria-expanded={open}
                        style={{
                          ...inputStyle,
                          fontSize: isMobile ? 15 : 12,
                          minHeight: isMobile ? 42 : 36,
                          padding: isMobile ? '10px 12px' : '8px 10px',
                          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                          cursor: 'pointer', textAlign: 'left', width: '100%',
                          color: selected.length ? D.text : D.muted,
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary}</span>
                        <span style={{ color: D.muted, marginLeft: 8 }}>{open ? '▴' : '▾'}</span>
                      </button>
                      {open && (
                        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: D.card, border: `1px solid ${D.border}`, borderRadius: 8, zIndex: 18, maxHeight: 260, overflow: 'auto', marginTop: 4, boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
                          {MONTH_CHIPS.map((m) => {
                            const on = selected.includes(m.value);
                            return (
                              <button
                                key={m.value}
                                type="button"
                                onClick={() => toggleBoosterMonth(idx, m.value)}
                                aria-label={`Booster month ${m.value}`}
                                aria-pressed={on}
                                style={{
                                  display: 'flex', alignItems: 'center', gap: 8, width: '100%',
                                  padding: isMobile ? '10px 12px' : '8px 10px',
                                  fontSize: isMobile ? 15 : 12, fontWeight: 500,
                                  background: 'transparent', border: 'none', cursor: 'pointer',
                                  color: on ? D.teal : D.text, textAlign: 'left',
                                }}
                              >
                                <span style={{ width: 14, display: 'inline-block' }}>{on ? '✓' : ''}</span>
                                {m.label}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => setBoosterOpenKey(null)}
                            style={{
                              width: '100%', padding: isMobile ? '10px 12px' : '8px 10px',
                              fontSize: isMobile ? 14 : 12, fontWeight: 500, cursor: 'pointer',
                              background: 'transparent', color: D.muted, border: 'none',
                              borderTop: `1px solid ${D.border}`, textAlign: 'center',
                            }}
                          >Done</button>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {!svc.lineDiscount && lineDiscountPresets.length > 0 && (
                  <div
                    style={{ gridColumn: !newCallerBookMode && svc.cadence && svc.cadence !== 'one_time' ? '2 / -1' : '1 / -1', position: 'relative', padding: '0 0 2px' }}
                    // Close only when focus leaves the whole picker: the options are
                    // real buttons now, so Tab must be able to reach them.
                    onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setLineDiscountOpenIdx((current) => (current === idx ? null : current)); }}
                  >
                    {serviceFieldLabel('Discount')}
                    <InlineSearchInput icon={lineDiscountPresets.length > 0}
                      value={lineDiscountQueries[svc.lineId || idx] || ''}
                      onChange={(e) => {
                        setLineDiscountQueries((prev) => ({ ...prev, [svc.lineId || idx]: e.target.value }));
                        if (lineDiscountPresets.length > 0) setLineDiscountOpenIdx(idx);
                      }}
                      onFocus={() => { if (lineDiscountPresets.length > 0) setLineDiscountOpenIdx(idx); }}
                      aria-label={`Search discounts${svc.name ? ` for ${svc.name}` : ''}`} placeholder={lineDiscountPresets.length === 0 ? 'No invoice discounts are available' : undefined}
                      disabled={lineDiscountPresets.length === 0}
                      style={{ ...inputStyle, fontSize: isMobile ? 15 : 12, minHeight: isMobile ? 42 : 36, padding: isMobile ? '10px 12px' : '8px 10px', opacity: lineDiscountPresets.length === 0 ? 0.65 : 1 }}
                    />
                    {lineDiscountOpenIdx === idx && (
                      <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: D.card, border: `1px solid ${D.border}`, borderRadius: 8, zIndex: 18, maxHeight: 220, overflow: 'auto', marginTop: 4, boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
                        {matchingLineDiscounts(idx).length === 0 ? (
                          <div style={{ padding: '10px 12px', color: D.muted, fontSize: 14 }}>No discounts match.</div>
                        ) : matchingLineDiscounts(idx).map((d) => (
                          <button type="button"
                            key={d.id}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => applyLineDiscount(idx, d)}
                            className="u-focus-ring"
                            style={{ width: '100%', textAlign: 'left', font: 'inherit', background: 'transparent', border: 'none', padding: '10px 12px', cursor: 'pointer', borderBottom: `1px solid ${D.border}`, fontSize: 14, display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}
                          >
                            <span style={{ color: D.text, fontWeight: 500, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}</span>
                            <span style={{ color: D.text, fontFamily: ROBOTO_STACK, fontSize: 14, whiteSpace: 'nowrap' }}>{formatDiscountLabel(d)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {svc.lineDiscount && (
                <div style={serviceLineGrid(true)}>
                  <div style={{ minWidth: 0, gridColumn: isMobile ? '1 / -1' : undefined }}>
                    {isMobile && serviceFieldLabel('Discount')}
                    <div style={{ fontSize: 14, fontWeight: 500, color: D.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {svc.lineDiscount.name} ({svc.name})
                    </div>
                    <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                      {formatDiscountLabel(svc.lineDiscount)}
                    </div>
                    {svc.lineDiscount.autoApplied && (
                      <div style={{ fontSize: 14, color: D.muted, marginTop: 2 }}>
                        Auto-applied: WaveGuard {svc.lineDiscount.autoTier} member
                      </div>
                    )}
                  </div>
                  <div style={{ fontFamily: ROBOTO_STACK, fontSize: 14, fontWeight: 500, color: D.text, textAlign: isMobile ? 'left' : 'right', whiteSpace: 'nowrap' }}>
                    -${stackedLineDiscountAmount(svc).toFixed(2)}
                  </div>
                  <div />
                  <button
                    type="button"
                    onClick={() => clearLineDiscount(idx)}
                    aria-label="Remove discount"
                    style={{ background: 'none', border: 'none', color: D.red, cursor: 'pointer', fontSize: 18, padding: isMobile ? '8px 12px' : '6px 4px', minHeight: 44, minWidth: 44 }}
                  >x</button>
                </div>
              )}
            </div>
          ))}

          {/* Search box — shown initially (no services yet) or when adding another */}
          {(services.length === 0 || addingService) && (
            <div style={{ borderTop: services.length > 0 ? `1px solid ${D.border}` : 'none', paddingTop: services.length > 0 ? 12 : 0 }}>
              <AppointmentSearchInput
                name="appt-service-search"
                aria-label={services.length === 0 ? 'Search services' : 'Search to add service'}
                value={serviceSearch}
                onChange={(e) => setServiceSearch(e.target.value)}
                autoFocus={addingService}
              />
              {cleanSearchInput(serviceSearch).length > 0 && (
                <ServiceSearchResults
                  query={serviceSearch}
                  results={serviceResults}
                  loading={serviceLoading}
                  onSelect={addServiceFromCatalog}
                  colors={D}
                  priceFontStack={ROBOTO_STACK}
                />
              )}
              {addingService && (
                <button
                  onClick={() => { setAddingService(false); setServiceSearch(''); setServiceResults([]); }}
                  style={{ background: 'none', border: 'none', color: D.muted, fontSize: 14, fontWeight: 500, cursor: 'pointer', marginTop: 6, padding: '4px 0', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}
                >Cancel</button>
              )}
            </div>
          )}

          {/* Add another service — visible once at least one service is on the appt */}
          {services.length > 0 && !addingService && (
            <button
              type="button"
              onClick={() => setAddingService(true)}
              disabled={partialCommitLocked}
              style={{
                width: '100%', minHeight: 44, marginTop: 4, padding: '12px 14px', borderRadius: 10, cursor: 'pointer',
                background: 'var(--waves-gold)', border: '1px solid var(--waves-gold)', color: 'var(--waves-gold-ink)', fontSize: 14, fontWeight: 600,
              }}
            >+ Service</button>
          )}

          {/* Appointment-level discount — stacks on top of the line
              discounts above (one WaveGuard tier per appointment). Scoped
              only by the chosen preset's own catalog filter — no operator
              "Applies to" override (see the PR body's "Not in this slice").
              Codex pre-push audit P1 (round 3): stays rendered once a
              discount is actually selected even if the live gate later
              reads off (appointmentDiscountState survives a background
              poll flip) — hiding the whole control would leave the
              operator unable to even SEE what is still selected while the
              blocking banner below tells them to retry. A fresh (never-
              picked) session still hides it exactly as before while the
              gate reads off. */}
          {(stackingEnabled || appointmentDiscountState) && services.length > 0 && lineDiscountPresets.length > 0 && (
            !showAppointmentDiscount && !appointmentDiscountState ? (
              <StackAppointmentDiscountButton
                isMobile={isMobile}
                disabled={partialCommitLocked || saving}
                onExpand={() => setShowAppointmentDiscount(true)}
              />
            ) : (
            <div style={{ borderTop: `1px solid ${D.border}`, marginTop: 12, paddingTop: 12 }}>
              <label htmlFor="appointment-discount" style={labelStyle}>Appointment discount</label>
              <select
                id="appointment-discount"
                value={appointmentDiscount?.id || ''}
                onChange={(e) => pickAppointmentDiscount(e.target.value)}
                // GitHub review round 2 P1: disabled once any group of a
                // split save has already committed (createdGroupKeysRef /
                // partialCommitLocked, same convention the customer
                // selector already uses below) — a partial-save retry must
                // never let the operator change or remove the discount a
                // committed group already carries, or price a NEW pick
                // against a group submitAppointments will skip. ALSO
                // disabled for the whole submit (`saving`) — including the
                // mosquito-price/address-ask prerequisite awaits BEFORE the
                // first POST, where createdGroupKeysRef is still empty. The
                // functional guard is pickAppointmentDiscount's own
                // submitLockRef check (synchronous, sooner than this React
                // state update); this is the matching visual state.
                //
                // Codex pre-push audit, round 6 P2 (:5372): a PERMANENT
                // preview-confirmed reason (a preview per-group error, a
                // server stack-group conflict, a permanent preview 400, a
                // confirmed-unmatched discount) has no retry that changes
                // anything — disabling the WHOLE select disabled its
                // "None" option too, so an operator stuck behind one of
                // these had no way to correct the selection short of
                // closing the modal and losing the rest of the booking.
                // pickAppointmentDiscount's own handler (above) already
                // enforces the real rule (a NEW pick is refused while
                // discountSaveBlockedReason is truthy; clearing is always
                // allowed except once partialCommitLocked), so the select
                // stays interactive for exactly the one safe action for
                // these reasons specifically. Every OTHER blocked reason
                // (a live gate drift/unconfirmed poll, a percent-exclusion
                // lookup) keeps the select fully disabled exactly as
                // before — round-5's own concern still applies there: a
                // re-pick mid-drift would freeze appointmentDiscountGateSnapshot
                // to a still-wrong live value with zero feedback.
                disabled={partialCommitLocked || saving || (!!discountSaveBlockedReason
                  && !(previewGroupError || previewGroupConflict || previewFailed
                    || previewPriceRequired || appointmentDiscountHasNoGroup))}
                style={inputStyle}
              >
                <option value="">None</option>
                {appointmentDiscountOptions.map((d) => (
                  <option key={d.id} value={d.id}>{d.name} - {formatDiscountLabel(d)}</option>
                ))}
              </select>
              {appointmentDiscountPreview.dollars > 0 && (
                // Codex P2 (round 5, PR #4656): 14px is the portal's
                // documented minimum for readable text — this is the
                // operator's immediate confirmation of the exact dollar
                // amount being removed from the appointment, same as the
                // adjacent save-blocking discount banner already renders
                // at the floor.
                <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                  {appointmentDiscount.name}: -${appointmentDiscountPreview.dollars.toFixed(2)}
                </div>
              )}
              {appointmentDiscountGroup?.split && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                  This discount applies to {appointmentDiscountGroup.lines.map((svc) => svc.name).join(' + ')} only.
                </div>
              )}
            </div>
            )
          )}

          {tierCatalogBlocksSave && (
            <div style={{ background: 'var(--waves-tint-alert-bg)', border: '1px solid var(--waves-tint-alert-border)', borderRadius: 8, padding: 10, marginTop: 12, fontSize: 14, color: D.red, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span>
                {discountCatalogStatus === 'failed'
                  ? `Couldn't load the discount list, so the WaveGuard ${selectedCustomer?.tier} discount can't be filled in — retry before saving.`
                  : `Loading the discount list for the WaveGuard ${selectedCustomer?.tier} discount…`}
              </span>
              {discountCatalogStatus === 'failed' && (
                <button
                  type="button"
                  onClick={() => setDiscountCatalogAttempt((n) => n + 1)}
                  style={{ background: 'none', border: `1px solid ${D.red}`, color: D.red, borderRadius: 6, padding: '4px 10px', fontSize: 14, fontWeight: 500, cursor: 'pointer', flex: '0 0 auto' }}
                >Retry</button>
              )}
            </div>
          )}

          {discountSaveBlockedReason && (
            // GitHub review round 2 P2 (PR #4656): 14px — the admin UI's
            // text-readability floor, not the 12px most other captions in
            // this modal use. This banner carries the ONLY reason a save
            // is blocked and its only recovery action, on a surface that
            // is also used on mobile.
            <div style={{ background: 'var(--waves-tint-alert-bg)', border: '1px solid var(--waves-tint-alert-border)', borderRadius: 8, padding: 10, marginTop: 12, fontSize: 14, color: D.red, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span>{discountSaveBlockedReason}</span>
              {/* GitHub review round 3 P2: a LINE-vs-LINE conflict has no
                  single correct action this banner can safely take
                  (pickAppointmentDiscount('') clears the appointment-level
                  slot only, which isn't part of this conflict) — omit the
                  button and let the message above direct the operator to
                  the per-line "x" controls instead of offering one that
                  silently does nothing. Codex pre-push audit, round 6
                  structural fix: rebuilt as one explicit "does a safe
                  single action exist" flag (bannerRecoveryAvailable)
                  instead of a growing negated AND-chain — the round-6
                  audit's own carried-forward P1 (this chain never checked
                  appointmentDiscountHasNoGroup, so that reason's own
                  Remove-discount action could be hidden by an unrelated,
                  co-occurring line conflict) falls out the same way the
                  five NEW findings did: a reason not explicitly named
                  "no safe action" now always gets one.
                  previewGroupConflict/previewPriceRequired (round 6's own
                  new preview-confirmed reasons) have no safe single action
                  either — the server names the conflicting presets, but
                  which specific pick to drop is the SAME ambiguity a
                  line-vs-line conflict already has no button for. */}
              {(() => {
                const bannerRecoveryAvailable = stackingUnconfirmedBlocksSave || appointmentDiscountGateDrifted
                  || percentExclusionsBlockSave
                  || appointmentDiscountHasNoGroup
                  || (existingSelectionConflict && existingSelectionConflictInvolvesAppointment)
                  || previewGroupError || previewFailed;
                if (!bannerRecoveryAvailable) return null;
                const removalLabel = !stackingUnconfirmedBlocksSave && !appointmentDiscountGateDrifted
                  && !percentExclusionsBlockSave
                  && (appointmentDiscountHasNoGroup || (existingSelectionConflict && existingSelectionConflictInvolvesAppointment));
                return (
                  <button
                    type="button"
                    onClick={(stackingUnconfirmedBlocksSave || appointmentDiscountGateDrifted) ? retryAppointmentDiscountGate : percentExclusionsBlockSave ? retryPercentExclusions : (previewGroupError || previewFailed) ? retryPreviewGroups : () => pickAppointmentDiscount('')}
                    style={{ background: 'none', border: `1px solid ${D.red}`, color: D.red, borderRadius: 6, padding: '4px 10px', fontSize: 14, fontWeight: 500, cursor: 'pointer', flex: '0 0 auto' }}
                  >{removalLabel ? 'Remove discount' : 'Retry'}</button>
                );
              })()}
            </div>
          )}

          {/* Visit count — applies to every recurring cadence group on
              this appointment. Empty = ongoing (auto-extends). A finite
              number caps the series at that many visits. */}
          {!newCallerBookMode && services.some((s) => s.cadence && s.cadence !== 'one_time') && (
            <div style={{ borderTop: `1px solid ${D.border}`, marginTop: 12, paddingTop: 12 }}>
              <label style={labelStyle}>Visits</label>
              <input
                type="number"
                min={2}
                max={24}
                value={recurringCount}
                onChange={(e) => setRecurringCount(e.target.value)}
                placeholder="Ongoing"
                disabled={partialCommitLocked}
                style={inputStyle}
              />
              {recurringPreview.length > 0 && (
                <div style={{ marginTop: 10, fontSize: 14, color: D.text }}>
                  {nextVisitLines(recurringPreview, groupLabel).map((line) => <div key={line}>{line}</div>)}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Annual prepay on a MANUAL booking — the phone-"yes" with no quote
            behind it. A linked quote uses the estimate card's own prepay
            control instead (it prices the QUOTED plan), so this renders only
            without one. Amounts, coverage and eligibility all come from the
            server preview; the button never shows a locally computed total. */}
        {prepayOnBookAvailable && !linkedEstimate && hasRecurringServices && selectedCustomer && (() => {
          const eligible = manualPrepayEligible;
          // The reason to SHOW: a client-side refusal, or a resolved preview
          // that said no. An in-flight probe has no reason yet.
          const blockReason = manualPrepayPlan.localBlock
            || (!!manualPrepay && !eligible && !manualPrepayLoading
              ? (manualPrepay.blockReason || 'isn’t available for this booking')
              : null);
          // Clickable ONLY against a resolved eligible price (Codex #3161 r2
          // P1) — an in-flight probe stays disabled, so the operator can never
          // arm "pricing…" and save before the amount is known.
          const armable = manualPrepayArmable;
          // Sized to the sibling "Collect prepayment" block (14px control,
          // 13px detail), not the estimate card's denser nested control.
          const segStyle = (active) => ({
            flex: 1,
            padding: '8px 10px',
            borderRadius: 6,
            fontSize: 14,
            fontWeight: 500,
            cursor: 'pointer',
            border: active ? `1.5px solid ${D.text}` : `1px solid ${D.border}`,
            background: active ? D.card : D.bg,
            color: active ? D.text : D.muted,
          });
          const prepayLabel = manualPrepayLoading
            ? 'Annual prepay — pricing…'
            : (eligible ? `Annual prepay — invoices ${formatMoney(manualPrepay.prepayTotal)}` : 'Annual prepay');
          return (
            <div style={sectionStyle}>
              <div style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: 0.5, color: D.muted, marginBottom: 6 }}>
                Billing
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {/* Per visit reads active whenever prepay isn't armed OR
                    can't be sold — that IS how the booking will bill. */}
                <button
                  type="button"
                  onClick={() => setBillAsManualPrepay(false)}
                  style={segStyle(!billAsManualPrepay || !armable)}
                >
                  Per visit
                </button>
                <button
                  type="button"
                  disabled={!armable}
                  onClick={() => {
                    // Turning prepay ON turns OFF the in-person collection
                    // toggle: one records cash already taken, the other
                    // invoices the year — both at once double-counts.
                    setBillAsManualPrepay(true);
                    setCollectPrepay(false);
                  }}
                  style={{
                    ...segStyle(billAsManualPrepay && armable),
                    ...(armable ? {} : { opacity: 0.5, cursor: 'not-allowed' }),
                  }}
                >
                  {prepayLabel}
                </button>
              </div>
              {blockReason && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 6 }}>
                  Annual prepay {blockReason}.
                </div>
              )}
              {billAsManualPrepay && eligible && (
                <div style={{ fontSize: 14, color: D.muted, marginTop: 8, lineHeight: 1.5 }}>
                  {manualPrepay.visitsPerYear} visits × {formatMoney(manualPrepay.perVisit)} ={' '}
                  {formatMoney(manualPrepay.annualBase)}
                  {manualPrepay.discountAmount > 0
                    ? ` · less ${manualPrepay.discountLabel} prepay discount (${formatMoney(manualPrepay.discountAmount)})`
                    : ''}
                  <br />
                  On save this invoices <strong>{formatMoney(manualPrepay.prepayTotal)}</strong> for the year and
                  texts/emails the pay link. Visits bill per application until it&rsquo;s paid; on payment the
                  year&rsquo;s {manualPrepay.visitsPerYear} visits are marked prepaid.
                </div>
              )}
            </div>
          );
        })()}

        {/* Prepaid collection toggle (Book records no payment, so none in Book mode) */}
        {!newCallerBookMode && hasRecurringServices && (() => {
          const parsedCount = Number.parseInt(recurringCount, 10);
          const finiteCount = Number.isInteger(parsedCount) && parsedCount >= 2 ? parsedCount : 0;
          if (!finiteCount) return null;
          // The fully stacked per-visit total — the raw price sum carried
          // neither the line discounts nor the appointment-level one, so the
          // operator was shown (and charged) more than the visits bill
          // (Codex #4405 r3 P1). Codex pre-push audit P1 (round 2 on this
          // PR): appointmentDiscountPreview.total sums EVERY service across
          // EVERY cadence submit group, not just the recurring one(s) this
          // "X visits x $Y" line describes — a split-cadence booking (a
          // recurring group plus a one-time add-on group, or two recurring
          // groups where the appointment discount rides only one) would show
          // a per-visit figure padded with a one-time line's price, or
          // missing a discount that only reaches the OTHER group. Each
          // recurring group's OWN stacked total (groupStackedPerVisitTotal,
          // scoped exactly like the prepayPerVisitAmount actually posted per
          // group below) summed together matches what collectPrepay will
          // actually record across every recurring group on this booking.
          const recurringGroups = appointmentSubmitGroups.filter((g) => g.cadence && g.cadence !== 'one_time');
          const perVisit = recurringGroups.length
            ? recurringGroups.reduce((sum, g) => sum + groupStackedPerVisitTotal(g), 0)
            : appointmentDiscountPreview.total;
          const total = perVisit * finiteCount;
          return (
            <div style={{ ...sectionStyle, background: collectPrepay ? 'var(--waves-tint-success-bg)' : undefined, border: collectPrepay ? '1px solid var(--waves-tint-success-border)' : undefined, borderRadius: 8, padding: collectPrepay ? 14 : undefined }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={collectPrepay} disabled={partialCommitLocked} onChange={(e) => { setCollectPrepay(e.target.checked); if (e.target.checked) { setBillAsAnnualPrepay(false); setBillAsManualPrepay(false); } }} />
                <span style={{ fontSize: 14, fontWeight: 500, color: D.text }}>Collect prepayment{billAsAnnualPrepay ? ' in person (turns off the annual-prepay invoice)' : ''}</span>
              </label>
              {collectPrepay && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 14, color: D.muted, marginBottom: 8 }}>
                    {finiteCount} visits &times; ${perVisit.toFixed(2)} = <strong>${total.toFixed(2)}</strong>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                    {['cash', 'check', 'card', 'other'].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setPrepayMethod(m)}
                        style={{
                          padding: '4px 10px', borderRadius: 6, fontSize: 14, fontWeight: 500,
                          border: prepayMethod === m ? `1.5px solid ${D.text}` : `1px solid ${D.border}`,
                          background: prepayMethod === m ? D.bg : D.card,
                          color: prepayMethod === m ? D.text : D.muted,
                          cursor: 'pointer',
                        }}
                      >
                        {m.charAt(0).toUpperCase() + m.slice(1)}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    placeholder="Note (optional)"
                    value={prepayNote}
                    onChange={(e) => setPrepayNote(e.target.value)}
                    style={{ ...inputStyle, padding: '6px 10px', borderRadius: 6 }}
                  />
                </div>
              )}
            </div>
          );
        })()}

        {/* Section 3b: Technician — its own section below Recurring */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 16, fontWeight: 600, color: D.text, marginBottom: 10 }}>Technician</div>
          <div style={{ display: 'flex', gap: 6 }}>
            {[{ v: 'auto', l: 'Auto' }, { v: 'choose', l: 'Choose' }].map(o => (
              <button key={o.v} onClick={() => setTechMode(o.v)} style={{
                flex: 1, padding: '10px 8px', borderRadius: 8, border: `1px solid ${techMode === o.v ? D.teal : D.border}`,
                background: techMode === o.v ? 'var(--surface-active)' : D.input, color: techMode === o.v ? 'var(--waves-ocean)' : D.text,
                fontSize: 14, cursor: 'pointer', minHeight: 44,
              }}>{o.l}</button>
            ))}
          </div>
          {techMode === 'choose' && (
            <select aria-label="Technician" value={techId} onChange={e => setTechId(e.target.value)} style={{ ...inputStyle, marginTop: 8 }}>
              <option value="">Select technician...</option>
              {techs.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          )}
        </div>

        {/* Section 4: Notes & Confirm */}
        <div style={sectionStyle}>
          <div style={{ fontSize: 16, fontWeight: 600, color: D.text, marginBottom: 10 }}>Notes</div>
          {reserviceRequestShown && (
            <div style={{ marginBottom: 10 }} data-testid="customer-words-section">
              <label style={labelStyle} htmlFor="customer-words-input">Customer's words</label>
              {reserviceRequestProbe.suggestion && (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 8, padding: '8px 10px', border: `1px solid ${D.border}`, borderRadius: 6 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, color: D.muted, marginBottom: 2 }}>{suggestionSourceLabel(reserviceRequestProbe.suggestion)}</div>
                    <div style={{ fontSize: 14, color: D.text, wordBreak: 'break-word' }}>{reserviceRequestProbe.suggestion.text}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomerWords(String(reserviceRequestProbe.suggestion.text || '').slice(0, CUSTOMER_WORDS_MAX));
                      setUsedSuggestion(reserviceRequestProbe.suggestion);
                    }}
                    style={{ minHeight: 44, padding: '0 12px', background: 'transparent', border: `1px solid ${D.border}`, borderRadius: 6, color: D.teal, fontSize: 14, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' }}
                  >Use this</button>
                </div>
              )}
              <textarea
                id="customer-words-input"
                value={customerWords}
                maxLength={CUSTOMER_WORDS_MAX}
                onChange={e => setCustomerWords(e.target.value)}
                rows={2}
                placeholder="Optional — what the customer said is wrong"
                style={{ ...inputStyle, resize: 'vertical', minHeight: 60 }}
              />
            </div>
          )}
          <div style={{ marginBottom: 10 }}>
            <label htmlFor="new-appt-customer-notes" style={labelStyle}>Customer notes</label>
            <textarea id="new-appt-customer-notes" value={customerNotes} onChange={e => setCustomerNotes(e.target.value)} rows={2} style={{ ...inputStyle, resize: 'vertical', minHeight: 60 }} />
          </div>
          <div style={{ marginBottom: 12 }}>
            <label htmlFor="new-appt-internal-notes" style={{ ...labelStyle, color: D.muted }}>Internal notes</label>
            <textarea id="new-appt-internal-notes" value={internalNotes} onChange={e => setInternalNotes(e.target.value)} rows={2} style={{ ...inputStyle, resize: 'vertical', minHeight: 60 }} />
          </div>
          <OnSiteContactFields hidden={newCallerBookMode} value={onSiteContact} onChange={setOnSiteContact} savedContacts={savedServiceContactsOf(selectedCustomer)} autoTextsEnabled={onsiteAutoTextsEnabled} mode="create" disabled={saving} idPrefix="new-appt-onsite" />
          {/* Book sends nothing to the caller: the confirmation goes out once the customer is linked. */}
          {!newCallerBookMode && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 14 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minHeight: 44 }}>
              <input type="checkbox" checked={sendSms} onChange={e => setSendSms(e.target.checked)} style={{ width: 18, height: 18, accentColor: D.teal }} />
              <span style={{ fontSize: 14, color: D.text }}>Text confirmation</span>
            </label>
            {cardLinkAvailable && (inPersonAvailable ? (
              <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <legend style={{ ...labelStyle, fontSize: 14, padding: 0, marginBottom: 2 }}>Card for Auto Pay</legend>
                {[
                  { value: 'here', label: 'Customer saves it here, now', hint: 'At the table, by QR code. Nothing charged today.' },
                  { value: 'text', label: 'Text them the link', hint: 'Texts a secure link to save a card.' },
                  { value: 'none', label: 'No card ask', hint: '' },
                ].map((option) => (
                  <label key={option.value} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer', minHeight: 44, padding: '6px 0' }}>
                    <input
                      type="radio"
                      name="new-appt-card-choice"
                      value={option.value}
                      checked={(cardHere ? 'here' : (sendCardLink ? 'text' : 'none')) === option.value}
                      onChange={() => { setCardHere(option.value === 'here'); setSendCardLink(option.value === 'text'); }}
                      style={{ width: 18, height: 18, marginTop: 2, accentColor: D.teal }}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column' }}>
                      <span style={{ fontSize: 14, color: D.text }}>{option.label}</span>
                      {option.hint && <span style={{ fontSize: 14, color: D.muted }}>{option.hint}</span>}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', minHeight: 44 }}>
                <input type="checkbox" checked={sendCardLink} onChange={e => setSendCardLink(e.target.checked)} style={{ width: 18, height: 18, accentColor: D.teal }} />
                <span style={{ fontSize: 14, color: D.text }}>Text card-on-file link (Auto Pay setup)</span>
              </label>
            ))}
            {cardLinkAvailable && !inPersonAvailable && sendCardLink && (
              <div style={{ fontSize: 14, color: D.muted, paddingLeft: 26 }}>
                Texts a secure link to save a card — nothing charged today, Auto Pay enrolls on save.
                Skipped automatically if a card is already on file or the visit bills a third-party payer.
              </div>
            )}
          </div>
          )}
          {!isMobile && (
            <button disabled={!saveEnabled} onClick={handleSave} style={{
              width: '100%', padding: '14px 20px', background: D.action, color: D.actionInk,
              border: 'none', borderRadius: 8, fontSize: 15, fontWeight: 500, cursor: 'pointer',
              minHeight: 52, opacity: saveEnabled ? 1 : 0.5,
              transition: 'opacity 0.15s',
            }}>
              {scheduleSubmitLabel(newCallerSubmitting, newCallerBookMode, savingLabel, false)}
            </button>
          )}
        </div>
        </>
        )}
        </div>
        <ScheduleModalMobileBar
          visible={isMobile && !isReminderMode}
          style={mobileActionBarStyle}
          saveEnabled={saveEnabled}
          newCallerSubmitting={newCallerSubmitting}
          newCallerBookMode={newCallerBookMode}
          savingLabel={savingLabel}
          onSave={handleSave}
        />
      </div>
    </div>,
    document.body
  );
}
