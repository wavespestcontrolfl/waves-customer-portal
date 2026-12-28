import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import AddressAutocomplete, { sameAutocompleteAddress } from '../components/AddressAutocomplete';
import { Button } from '../components/Button';
import Icon from '../components/Icon';
import { WavesShell } from '../components/brand';
import { COLORS, FONTS } from '../theme-brand';
import { fireGlassConfetti, useGlassSurface } from '../glass/glass-engine';
import { usePageTitle } from '../hooks/useNoIndexMeta';
import WavesAIScheduleSearch from '../components/booking/WavesAIScheduleSearch';
import SchedulePicker from '../components/booking/SchedulePicker';
import CantFindTimeBlock from '../components/booking/CantFindTimeBlock';
import CustomerVisits from '../components/booking/CustomerVisits';
import { track, FUNNEL_EVENTS } from '../lib/analytics/events';
import { useAuth } from '../hooks/useAuth';
import { api } from '../utils/api';
import { ESTIMATE_QUOTE_URL } from '../lib/estimateMarketingRedirects';
import { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } from '../constants/business';
import { parseServiceParam, UNLOCKED_SPECIALTY_SERVICES, isSingleSelectBooking, visibleChipServices } from '../lib/booking-service-param';
import { etDateString, addETDays } from '../lib/timezone';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// One phone normalizer for the whole funnel. A pasted/autofilled E.164 number
// ("+1 (941) 555-1234") is 11 digits — drop the US country code so the same
// input the gate accepts is also accepted by the contact step, the existing-
// customer lookup, intent capture and confirm (they previously disagreed).
const NANP_PHONE_RE = /^[2-9]\d{2}[2-9]\d{6}$/;

const phoneDigits = (raw) => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const d = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+')) {
    // Only +1 E.164 US/NANP numbers (11 digits starting with 1) strip the
    // country code; foreign prefixes like +44 stay invalid instead of turning
    // into 10 domestic digits.
    const nat = trimmed.startsWith('+1') && d.length === 11 && d.startsWith('1') ? d.slice(1) : '';
    return NANP_PHONE_RE.test(nat) ? nat : '';
  }
  const nat = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  if (nat.length === 10 && !NANP_PHONE_RE.test(nat)) return '';
  return nat;
};

const isContactPhoneInvalid = (existingCustomerId, rawPhone, normalizedDigits) => (
  !existingCustomerId && String(rawPhone || '').trim().length > 0 && normalizedDigits.length !== 10
);

const confirmSubmittedPhone = (rawPhone) => phoneDigits(rawPhone) || String(rawPhone || '').trim();

function bookingOfferAddress(address = {}) {
  return Object.fromEntries(Object.entries({
    address: address.line1 || address.formatted,
    city: address.city,
    state: address.state,
    zip: address.zip,
    unit: address.line2,
  }).filter(([, value]) => value));
}

function savedCustomerAddress(customer) {
  if (!customer || typeof customer !== 'object') return null;
  const raw = customer.address && typeof customer.address === 'object' ? customer.address : customer;
  const line1 = String(raw.line1 ?? raw.address_line1 ?? '').trim();
  if (!line1) return null;
  const line2 = String(raw.line2 ?? raw.address_line2 ?? '').trim();
  const city = String(raw.city ?? '').trim();
  const state = String(raw.state ?? '').trim() || 'FL';
  const zip = String(raw.zip ?? '').trim();
  const stateZip = [state, zip].filter(Boolean).join(' ');
  const locality = [city, stateZip].filter(Boolean).join(', ');
  return {
    line1,
    line2,
    formatted: locality ? `${line1}, ${locality}` : line1,
    city,
    state,
    zip,
  };
}

// Which screen /book opens on. Bare entries hold on a quiet loading block while
// the config resolves so the wizard never flashes ahead of the gate;
// estimate-token entries, accepted-estimate links, and already-signed-in
// customers skip the gate entirely (the server re-verifies their tokens at
// /confirm either way). A signed-in customer with no service in the link is not
// asked for one: they see their own visits.
function bookingView({ customersOnly, tokenEntry, isAuthenticated, serviceParam }) {
  if (tokenEntry) return 'steps';
  if (customersOnly === null) return 'checking';
  if (!customersOnly) return 'steps';
  if (!isAuthenticated) return 'verify';
  return serviceParam ? 'steps' : 'visits';
}

// Signing in from a link that names a service leads to booking it; a bare entry
// leads to the customer's own visits, so the title says which one comes next.
function SignInIntro({ booking }) {
  return (
    <>
      <h1 style={{ fontSize: 22, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8, marginTop: 0, letterSpacing: '-0.5px' }}>
        {booking ? 'Book your next visit' : 'Your visits'}
      </h1>
      <p style={{ fontSize: 16, color: COLORS.slate600, marginBottom: 20, lineHeight: 1.5 }}>
        {booking
          ? 'Online self-scheduling is for current Waves customers. Verify your mobile number and we’ll pull up your account — it takes one text.'
          : 'Enter your mobile number and we’ll text you a sign-in code.'}
      </p>
    </>
  );
}

function SavedAddressNotice({ active, address }) {
  if (!active || !address?.line1) return null;
  return (
    <div style={{ fontSize: 14, color: COLORS.slate600, lineHeight: 1.4 }}>
      Using your saved address — edit above if booking a different home.
    </div>
  );
}

function selectedAddressFromAutocomplete(current, parts) {
  const sameAddress = sameAutocompleteAddress(current, parts);
  return {
    // When Google returns a subpremise, keep line1 street-only —
    // the unit lives in line2 and must not also ride inline in
    // the stored street line (double-persist).
    line1: parts.line2
      ? (parts.line1 || parts.formatted || current.line1)
      : (parts.formatted || parts.line1 || current.line1),
    // Preserve an existing unit only when a blur/selection resolves to the
    // same street without a subpremise; switching streets clears stale units.
    line2: parts.line2 || (sameAddress ? current.line2 : ''),
    formatted: parts.formatted || parts.line1 || current.formatted,
    city: parts.city || current.city,
    state: parts.state || current.state,
    zip: parts.zip || current.zip,
  };
}

const SERVICES = [
  { id: 'pest_control', label: 'Pest Control', duration: 60, icon: 'bug', desc: 'Quarterly interior + exterior treatment' },
  { id: 'lawn_care', label: 'Lawn Care', duration: 60, icon: 'sprout', desc: 'Fertilization + weed control program' },
  { id: 'mosquito', label: 'Mosquito Control', duration: 60, icon: 'bug', desc: 'WaveGuard barrier treatment' },
  { id: 'tree_shrub', label: 'Tree & Shrub', duration: 60, icon: 'tree', desc: 'Ornamental plant care' },
  { id: 'termite', label: 'Termite Inspection', duration: 90, icon: 'shield', desc: 'WDO inspection + treatment plan' },
  { id: 'rodent', label: 'Rodent Control', duration: 60, icon: 'mouse', desc: 'Exclusion + monitoring stations' },
  { id: 'bora_care', label: 'Bora-Care Wood Treatment Service', duration: 120, icon: 'shield', desc: 'Borate treatment for termites, beetles & wood-decay fungi' },
];
const ALL_SERVICES = [...SERVICES, ...UNLOCKED_SPECIALTY_SERVICES];
// Bookable only from a quote already sent (owner 2026-12-27).
const NO_LONGER_SOLD = new Set(['tick_control', 'area_addon_fire_ant_yard', 'area_addon_web_sweep']);

// Keep in sync with the server's ONE_TIME_BOOKING_SOURCE_VALUES
// (services/self-booking-plan-sync.js) — a source missing here posts a
// recurring_pattern and seeds a follow-up series for a one-time booking.
const ONE_TIME_BOOKING_SOURCES = new Set(['estimate-accept', 'quote-wizard-onetime', 'admin-manual-booking-resend']);
const RECURRING_SERVICE_PATTERNS = {
  pest_control: 'quarterly',
  lawn_care: 'quarterly',
  mosquito: 'monthly',
  tree_shrub: 'bimonthly',
};

function readCookie(name) {
  try {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}

// The arrival window promised to the customer is 2 HOURS from the slot start
// (owner directive; matches sms-time-format arrivalWindowRange and
// ReschedulePage). A slot's end_time/end_label is the job-duration block that
// sizes scheduling — never show it as the arrival window.
const ARRIVAL_WINDOW_MINUTES = 120;

function arrivalEndLabel(start24) {
  const [h, m] = String(start24 || '').split(':').map(Number);
  if (Number.isNaN(h)) return null;
  const total = (h * 60 + (m || 0) + ARRIVAL_WINDOW_MINUTES) % (24 * 60);
  const hour = Math.floor(total / 60);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(total % 60).padStart(2, '0')} ${suffix}`;
}

function formatSelectedSlotTime(slot) {
  if (!slot?.start_label) return '';
  const end = arrivalEndLabel(slot.start_time || slot.startTime24);
  return end ? `${slot.start_label} – ${end}` : slot.start_label;
}

// Capture paid-click attribution from the current URL + Meta cookies so a direct
// /book?gclid=… / ?fbclid=… booking on the portal page is attributed the same way
// the astro funnel's BookingForm is. Mirrors the LeadAttribution shape the server
// reads (services/lead-estimate-link.js attributeSelfBooking). Current-URL only —
// the portal page is itself the landing for a direct ad click.
function captureBookingAttribution() {
  if (typeof window === 'undefined') return null;
  try {
    const p = new URLSearchParams(window.location.search);
    const utm = {
      source: p.get('utm_source') || null,
      medium: p.get('utm_medium') || null,
      campaign: p.get('utm_campaign') || null,
      term: p.get('utm_term') || null,
      content: p.get('utm_content') || null,
    };
    const hasUtm = Object.values(utm).some(Boolean);
    return {
      utm: hasUtm ? utm : null,
      gclid: p.get('gclid') || null,
      wbraid: p.get('wbraid') || null,
      gbraid: p.get('gbraid') || null,
      fbclid: p.get('fbclid') || null,
      fbc: readCookie('_fbc'),
      fbp: readCookie('_fbp'),
      referrer: document.referrer || null,
      landing_url: window.location.href || null,
      domain: (window.location.hostname || '').replace(/^www\./, '') || null,
    };
  } catch { return null; }
}

const normalizeSlotHHMM = (t) => String(t || '').trim().slice(0, 5);

function pickSlotFromDay(days, wantDate, wantTime) {
  const day = (days || []).find((d) => d.date === wantDate);
  const slots = day?.slots || [];
  if (!day || !slots.length) return null;
  const target = normalizeSlotHHMM(wantTime);
  const exact = slots.find((s) => normalizeSlotHHMM(s.start_time) === target);
  if (exact) return { day, slot: exact, exact: true };
  const later = slots.find((s) => normalizeSlotHHMM(s.start_time) >= target) || slots[0];
  return { day, slot: later, exact: false };
}

function buildRecoveryDateParams({ address, service, estimateIdParam, coords, wantDate }) {
  const params = new URLSearchParams({
    ...bookingOfferAddress(address),
    service_type: service.id,
    duration_minutes: String(service.duration),
    expand: 'open',
    date_from: wantDate,
    date_to: wantDate,
  });
  if (estimateIdParam) params.set('estimate_id', estimateIdParam);
  if (coords?.lat && coords?.lng) {
    params.set('lat', String(coords.lat));
    params.set('lng', String(coords.lng));
  }
  return params;
}

export default function PublicBookingPage() {
  // Glass like every other customer surface (owner 2026-09-03 — supersedes
  // the 2026-07-21 marketing-chrome exception; the page is no longer
  // matched to a non-glass marketing context).
  useGlassSurface(true);
  usePageTitle('Book an Appointment | Waves Pest Control');
  const [searchParams] = useSearchParams();
  const source = searchParams.get('source') || 'direct';
  // No ?service= at all (bare /book) keeps the Pest Control default. A param
  // that IS present is read through the website-name aliases; if no part maps
  // to a catalog service the page asks instead of silently booking Pest
  // Control (a mosquito lead was shown Pest Control, and could not change it
  // on an estimate link).
  const serviceParam = searchParams.get('service');
  const quotedServiceLabel = (searchParams.get('service_label') || '').trim().slice(0, 120);
  // Quote→book handoff: the estimate this booking came from + its server-trusted
  // token. Passed through to /booking/confirm, which verifies the token before
  // pricing the visit from that exact estimate (pay-at-visit).
  const estimateIdParam = (searchParams.get('estimate_id') || '').trim() || null;
  const estimateTokenParam = (searchParams.get('estimate_token') || '').trim() || null;
  // Lead correlation from the quote-wizard links (?lead=<lead_id>) — pure
  // passthrough to /confirm, where it triggers lead→won conversion for
  // bookings that seed no quarterly series (non-pest/one-time handoffs).
  // Never an identity input server-side.
  const leadIdParam = (searchParams.get('lead') || '').trim().slice(0, 64) || null;
  // Accepted-estimate booking links (estimate-accept SMS) carry a namespaced
  // HMAC instead of the quote-wizard pricing token — same customers-only-gate
  // bypass, verified server-side at /confirm, never a pricing input.
  const acceptTokenParam = (searchParams.get('accept_token') || '').trim() || null;
  // Token entries (estimate / accept links) carry their OWN identity — the
  // estimate's customer. They bypass the OTP gate, never attach the ambient
  // portal session, and never prefill from it: a signed-in household member
  // opening someone else's link must not re-point that booking.
  const tokenEntry = !!(estimateTokenParam || acceptTokenParam);
  // ?service= may be a composite id from a multi-service recovery link
  // (a+b+c) — parse every valid component; unknown parts drop.
  const initialServiceIds = serviceParam === null
    ? [SERVICES[0].id]
    : parseServiceParam(serviceParam, ALL_SERVICES.map((s) => s.id).filter((id) => tokenEntry || !NO_LONGER_SOLD.has(id)));
  // The link named a service we cannot read: start with nothing selected and
  // show the chips (all entries, token links included) until one is picked.
  const serviceUnreadable = initialServiceIds.length === 0;
  const isEmbedded = window !== window.parent;

  // Post height updates to parent when embedded in an iframe
  useEffect(() => {
    if (!isEmbedded) return;
    const postHeight = () => {
      const h = document.documentElement.scrollHeight;
      try { window.parent.postMessage({ type: 'waves-book-resize', height: h }, '*'); } catch { /* cross-origin */ }
    };
    postHeight();
    const ro = new ResizeObserver(postHeight);
    ro.observe(document.body);
    return () => ro.disconnect();
  }, [isEmbedded]);

  // Customers-only gate (GATE_BOOKING_CUSTOMERS_ONLY, owner directive
  // 2026-07-23): self-scheduling is for current customers. Bare entries
  // (no estimate token) must verify with the portal OTP before the wizard;
  // estimate-token entries bypass (they're already estimate-bound and the
  // server verifies the token at confirm). The mode comes from
  // /booking/config; `null` = still loading. A config failure fails OPEN
  // client-side — the server enforces the gate at /confirm regardless, and
  // its refusal carries the quote link, so nothing insecure leaks through.
  const { customer: authCustomer, isAuthenticated, sendCode, verifyCode, clearError: clearAuthError, error: authError } = useAuth();
  // Bare signed-in entries build offers under the same server-proven account
  // that /confirm uses. Estimate/accept links carry their own identity and
  // must not inherit an unrelated ambient portal session.
  const fetchBookingOffer = useCallback((url, options) => (
    isAuthenticated && !tokenEntry ? api.fetchRaw(url, options) : fetch(url, options)
  ), [isAuthenticated, tokenEntry]);
  const [customersOnly, setCustomersOnly] = useState(null);
  // Multi-service selector (GATE_MULTI_SERVICE_BOOKING) — fail-closed:
  // renders only when /booking/config affirms; the server also refuses
  // composite service keys while the gate is off.
  const [multiServiceEnabled, setMultiServiceEnabled] = useState(false);
  // "Can't find a time?" block + preferred-time form (GATE_BOOK_PREFERRED_TIME)
  // — fail-closed: renders only when /booking/config affirms.
  const [preferredTimeEnabled, setPreferredTimeEnabled] = useState(false);
  // True once a preferred-time request was filed: stop staging the
  // abandoned-booking capture for this visit (the office is following up).
  const preferredSubmittedRef = useRef(false);
  // The base availability fetch came back with no times at all.
  const [noTimesOffered, setNoTimesOffered] = useState(false);
  const [gatePhone, setGatePhone] = useState('');
  const [gateCode, setGateCode] = useState('');
  const [gateStep, setGateStep] = useState('phone');
  const [gateSending, setGateSending] = useState(false);
  // Failed-verify counter → "may not be on file" hint after 2 (mirrors the
  // login page; shown regardless of cause, so no account enumeration).
  const [gateFailedVerifies, setGateFailedVerifies] = useState(0);
  // Server customers-only refusal from /confirm — rendered as a card with
  // the quote-wizard handoff, never a dead end.
  const [refusal, setRefusal] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/booking/config`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((cfg) => {
        if (cancelled) return;
        setCustomersOnly(cfg?.customers_only === true);
        setPreferredTimeEnabled(cfg?.preferred_time === true);
        const multiOn = cfg?.multi_service === true;
        setMultiServiceEnabled(multiOn);
        // Kill-switch fail-closed for deep/recovery links: a composite
        // ?service= selection must collapse to its first service when the
        // gate is off — otherwise the server normalizes the composite key
        // to '' and /confirm rejects every slot (#2957 codex r4).
        if (!multiOn) {
          setSelectedServiceIds((prev) => (prev.length > 1 ? [prev[0]] : prev));
        }
      })
      .catch(() => { if (!cancelled) setCustomersOnly(false); });
    return () => { cancelled = true; };
  }, []);

  const [stepState, setStep] = useState(1);
  // Selected service ids, anchor first (the query-param service). The
  // rendered `service` object is derived: single selection = the catalog
  // entry unchanged; multi = composite id (sorted, '+'-joined — mirrors
  // the server's canonical key), joined label, summed duration.
  const [selectedServiceIds, setSelectedServiceIds] = useState(initialServiceIds);
  const selectedServices = selectedServiceIds
    .map((id) => ALL_SERVICES.find((s) => s.id === id))
    .filter(Boolean);
  // Memoized: loadAvailability depends on `service`, so a fresh object every
  // render would re-create the callback and loop availability fetches while
  // step 2 renders (#2957 codex P1).
  const service = useMemo(() => (
    selectedServices.length > 1
      ? {
        id: [...selectedServiceIds].sort().join('+'),
        label: selectedServices.map((s) => s.label).join(' + '),
        duration: selectedServices.reduce((sum, s) => sum + s.duration, 0),
        icon: selectedServices[0].icon,
      }
      : (selectedServices[0] || null)
    // Keyed on the joined id string deliberately — the arrays are rebuilt
    // each render; the string is the stable identity.
  ), [selectedServiceIds.join('+')]);
  // No service picked yet (unreadable ?service=) pins the wizard to step 1:
  // availability, slot search, capture and confirm all need a service.
  const step = service ? stepState : 1;
  // One service at a time when the link is token-bound, carries a quoted
  // label, or the multi-service gate is off; otherwise up to 3.
  const singleSelect = isSingleSelectBooking({ tokenEntry, quotedServiceLabel, multiServiceEnabled, selectedServiceIds });
  const toggleService = (id) => {
    setSelectedServiceIds((prev) => {
      if (singleSelect) return [id];
      if (prev.includes(id)) {
        // The anchor (first selection) can't be removed below one service.
        const next = prev.filter((x) => x !== id);
        return next.length ? next : prev;
      }
      return prev.length >= 3 ? prev : [...prev, id];
    });
    // A different service set voids EVERY previously fetched offer — the
    // old slot_sigs were minted for the old scope and /confirm would
    // reject them (#2957 codex P2). Clear the main availability AND the
    // AI-search/browse/open-day slot sources so step 2 refetches for the
    // new scope.
    setAvailability([]);
    setAvailabilityLoaded(false);
    setRankedSlots([]);
    setSelectedDate(null);
    setSelectedSlot(null);
    setSlotMovedNotice('');
    setSearchResult(null);
    setBrowseDays(null);
    // Bump the same sequence the address edit uses: any IN-FLIGHT
    // find-slots/browse/availability response for the old service scope
    // fails its seq guard instead of repopulating stale-scope slot_sigs
    // (#2957 codex r3).
    addressLookupSeqRef.current += 1;
  };
  const [address, setAddress] = useState({ line1: '', line2: '', formatted: '', city: '', state: 'FL', zip: '' });
  const [coords, setCoords] = useState(null);
  const [availability, setAvailability] = useState([]);
  const [availabilityLoaded, setAvailabilityLoaded] = useState(false);
  // Engine-ranked picks from the same response (the shared picker's "Our
  // best times" strip); cleared with availability.
  const [rankedSlots, setRankedSlots] = useState([]);
  const [selectedDate, setSelectedDate] = useState(null);
  const [selectedSlot, setSelectedSlot] = useState(null);
  const [slotMovedNotice, setSlotMovedNotice] = useState('');
  const appliedSlotParamRef = useRef(false);
  const timesRef = useRef(null);
  const [contact, setContact] = useState({ firstName: '', lastName: '', phone: '', email: '' });
  const [notes, setNotes] = useState('');
  const [existingCustomerId, setExistingCustomerId] = useState(null);
  const [addressMayMatchCustomer, setAddressMayMatchCustomer] = useState(false);
  const [usingSavedAddress, setUsingSavedAddress] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [confCode, setConfCode] = useState('');
  const [secureCardUrl, setSecureCardUrl] = useState(null);
  // Custom date/time finder — Waves AI search + 90-day date picker
  const [searchResult, setSearchResult] = useState(null);
  // Bumped by "Show all open times"; keys the search card so its recap
  // clears with the results (a stale "Two openings Tuesday afternoon" line
  // must not sit above the full calendar).
  const [aiSession, setAiSession] = useState(0);
  // True while the model-backed search is in flight — Continue waits for it
  // (a late result clears the selection, so advancing meanwhile would land
  // on the contact step with no time).
  const [aiSearching, setAiSearching] = useState(false);
  const [browseDays, setBrowseDays] = useState(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState('');
  const [pickedDate, setPickedDate] = useState(null);
  const latestPickedDateRef = useRef(null);
  // Guards booking_availability_loaded against double-firing when a manually
  // typed address is geocoded server-side (setCoords re-runs loadAvailability).
  const availTrackedForRef = useRef(null);
  // Latest-wins guards for the async address/phone lookups and availability
  // fetch: a lookup started for address A can resolve AFTER the visitor edits
  // to address B, and without these it would re-bind A's customer id / coords
  // onto B's booking. Every address edit bumps the counter (see updateAddress),
  // and each fetch captures its value and discards a stale response. Mirrors
  // the latestPickedDateRef pattern already used for browse-days here and the
  // requestId guard in SlotPicker.
  const addressLookupSeqRef = useRef(0);
  // Phone edits invalidate the phone lookup independently of the address (the
  // match is resolved against phone + address), so a late lookup for an
  // earlier phone can't apply its customer/contact after the number changes.
  const phoneLookupSeqRef = useRef(0);
  const prefilledAddressForCustomerRef = useRef(null);
  const addressEditedRef = useRef(false);
  // Proof-of-funnel token from the availability response; echoed to
  // /capture-intent so the public capture endpoint can't be abused.
  const captureTokenRef = useRef(null);
  // Stable per /book session — the capture upsert key, so a corrected phone (after
  // a mistyped first attempt) updates the SAME intent instead of orphaning the
  // wrong number as its own recovery-eligible row.
  const sessionIdRef = useRef(null);
  if (!sessionIdRef.current) {
    sessionIdRef.current = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `bk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  const updateAddress = useCallback((updater) => {
    addressEditedRef.current = true;
    setUsingSavedAddress(false);
    setAddress((current) => {
      const next = typeof updater === 'function' ? updater(current) : updater;
      return next;
    });
    // Drop the previous address's geocode: coords otherwise survive an edit
    // (onSelect only sets them when Google returns them, so a manually typed
    // street keeps the OLD coordinates), and the confirm payload + slot_sig
    // location key would ship address B with address A's lat/lng. A fresh
    // geocode arrives from the autocomplete onSelect or the availability echo.
    setCoords(null);
    // Invalidate any in-flight address-scoped request (customer/phone lookup,
    // availability, AI search, browse-days) so a late response can't restore
    // the prior address's match, slots, search result, or capture token onto
    // this edited address — selecting one of those slots would then fail the
    // server's location-bound slot_sig check.
    addressLookupSeqRef.current += 1;
    // A pending onPickDate is keyed on its date; null the ref so its late
    // browse response is discarded too (the seq guard below is the primary
    // invalidator, this is belt-and-suspenders for the date-race path).
    latestPickedDateRef.current = null;
    setAvailability([]);
    setAvailabilityLoaded(false);
    setRankedSlots([]);
    setSelectedDate(null);
    setSelectedSlot(null);
    setSlotMovedNotice('');
    setExistingCustomerId(null);
    setAddressMayMatchCustomer(false);
    setContact({ firstName: '', lastName: '', phone: '', email: '' });
    setError('');
    setSearchResult(null);
    setBrowseDays(null);
    setBrowseError('');
    // A pending browse whose finally is now short-circuited by the seq bump
    // won't clear this itself — reset it here so returning to step 2 never
    // shows "Loading times…" forever with no active request.
    setBrowseLoading(false);
    setPickedDate(null);
  }, []);

  // Step 2 → load availability whenever we enter it
  const loadAvailability = useCallback(async () => {
    if (!service || !address.line1) return;
    const seq = addressLookupSeqRef.current;
    setLoading(true);
    setAvailabilityLoaded(false);
    setError('');
    setNoTimesOffered(false);
    try {
      // The unit has one authority: the dedicated `unit` parameter. Google
      // formatted text can retain the originally selected subpremise after
      // the visitor edits the unit box, which would otherwise submit Apt A
      // inline beside `unit=Apt B` and make the offer identity contradictory.
      const offerAddress = bookingOfferAddress(address);
      const fullAddress = offerAddress.address;
      const params = new URLSearchParams({
        ...offerAddress,
        service_type: service.id,
        duration_minutes: String(service.duration),
        // Expand each open day into its full block of 1-hour windows so the
        // day → time picker can show real per-day openings, not a single slot.
        expand: 'open',
      });
      if (estimateIdParam) params.set('estimate_id', estimateIdParam);
      if (coords?.lat && coords?.lng) {
        params.set('lat', String(coords.lat));
        params.set('lng', String(coords.lng));
      }
      const res = await fetchBookingOffer(`${API_BASE}/booking/availability?${params}`);
      // Address edited mid-flight: don't apply this address's slots, capture
      // token, geocode echo, error, OR loading state onto the new one — the
      // re-triggered load owns those now. Checked before the ok/throw branch
      // so a stale FAILURE can't clear the current request's availability
      // or surface a stale error either.
      if (seq !== addressLookupSeqRef.current) return;
      // Parse AFTER tolerating a non-JSON body (proxy 5xx, dropped
      // connection): the raw SyntaxError ("Unexpected end of JSON input")
      // used to land verbatim in the customer-facing banner (audit S3-17).
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't load times right now. Try again in a moment, or call (941) 297-5749.");
      if (seq !== addressLookupSeqRef.current) return;
      if (data.capture_token) captureTokenRef.current = data.capture_token;
      setAvailability(data.days || []);
      setRankedSlots(data.slots || []);
      setAvailabilityLoaded(true);
      // Fire once per resolved address: loadAvailability re-runs when the server
      // returns coords for a manually typed address (setCoords → new callback
      // identity → step-2 effect re-fetches), which would otherwise double-count
      // this step for manual-entry users.
      if (availTrackedForRef.current !== fullAddress) {
        availTrackedForRef.current = fullAddress;
        track(FUNNEL_EVENTS.BOOKING_AVAILABILITY_LOADED, {
          has_slots: (data.slots?.length || 0) > 0 || (data.days?.length || 0) > 0,
        });
      }
      if (data.lat && data.lng) {
        setCoords(current => (
          current?.lat === data.lat && current?.lng === data.lng
            ? current
            : { lat: data.lat, lng: data.lng }
        ));
      }
      if ((!data.slots || data.slots.length === 0) && (!data.days || data.days.length === 0)) {
        setError('No times available in the next 2 weeks. Call (941) 297-5749 and we\'ll get you on the schedule.');
        setNoTimesOffered(true);
      }
    } catch (err) {
      // A stale request's failure must not clear the current request's slots
      // or show its error.
      if (seq !== addressLookupSeqRef.current) return;
      setError(err.message);
      setAvailability([]);
    setAvailabilityLoaded(false);
    setRankedSlots([]);
    } finally {
      // Only the current request owns the loading flag.
      if (seq === addressLookupSeqRef.current) setLoading(false);
    }
  }, [service, address, coords, fetchBookingOffer]);

  const applyCustomer = useCallback((customer) => {
    setExistingCustomerId(customer.id);
    setContact(c => ({
      ...c,
      firstName: customer.first_name || '',
      lastName: customer.last_name || '',
      phone: customer.phone || c.phone || '',
      email: customer.email || '',
    }));
  }, []);

  // Verified current customer (OTP gate passed, or already signed in to the
  // portal): bind the booking to their account and prefill contact. Identity
  // is re-derived server-side from the bearer at /confirm either way — these
  // fields are UX only. existingCustomerId is in the deps on purpose: an
  // address edit clears it (updateAddress's household reset), and for a
  // verified customer it must re-apply or the contact step would demand
  // fields the account already has.
  useEffect(() => {
    if (!customersOnly || !isAuthenticated || !authCustomer?.id || tokenEntry) return;
    if (existingCustomerId === authCustomer.id) return;
    applyCustomer({
      id: authCustomer.id,
      first_name: authCustomer.first_name || authCustomer.firstName || '',
      last_name: authCustomer.last_name || authCustomer.lastName || '',
      phone: authCustomer.phone || '',
      email: authCustomer.email || '',
    });
  }, [customersOnly, isAuthenticated, authCustomer, existingCustomerId, applyCustomer, tokenEntry]);

  // Pre-fill a signed-in member's saved home address once per authenticated
  // customer so repeat visits skip re-typing their street. Never overwrites a
  // manual address edit and never leaks an ambient session onto a token link.
  useEffect(() => {
    if (!isAuthenticated || !authCustomer?.id || tokenEntry) {
      prefilledAddressForCustomerRef.current = null;
      setUsingSavedAddress(false);
      return;
    }
    const saved = savedCustomerAddress(authCustomer);
    if (!saved) return;
    if (prefilledAddressForCustomerRef.current === authCustomer.id || addressEditedRef.current) return;
    prefilledAddressForCustomerRef.current = authCustomer.id;
    setAddress(saved);
    setCoords(null);
    setUsingSavedAddress(true);
  }, [isAuthenticated, authCustomer, tokenEntry]);

  const checkExistingCustomerByAddress = useCallback(async (nextAddress) => {
    // Always look up by the street-only line1 when we have it: formatted can
    // still carry a subpremise inline AFTER the visitor clears the unit box,
    // and a lookup on it would re-submit the stale unit and link the wrong
    // apartment's account. The unit travels only as its own param.
    const lookupAddress = nextAddress.line1 || nextAddress.formatted;
    if (!lookupAddress) return;
    const seq = addressLookupSeqRef.current;
    try {
      const params = new URLSearchParams({ address: lookupAddress });
      if (nextAddress.city) params.set('city', nextAddress.city);
      if (nextAddress.zip) params.set('zip', nextAddress.zip);
      if (nextAddress.line2) params.set('unit', nextAddress.line2);
      const res = await fetch(`${API_BASE}/booking/customer-lookup?${params}`);
      if (!res.ok) return;
      const data = await res.json();
      // Discard if the address changed while this was in flight — otherwise
      // the prior address's match would re-bind onto the edited one.
      if (seq !== addressLookupSeqRef.current) return;
      setAddressMayMatchCustomer(!!data.possible_match);
      // Link a recognized returning customer to their account as early as
      // step 1 so a fast Confirm doesn't race the step-3 phone lookup and trip
      // the phone-on-file guard. The address lookup intentionally returns only
      // the opaque id (no PII), so don't run applyCustomer here — contact
      // fields are filled later by the phone lookup, which does return them.
      if (data.customer?.id) setExistingCustomerId(data.customer.id);
    } catch { /* best-effort */ }
  }, []);

  // Top of the booking funnel — fires once on mount.
  useEffect(() => {
    // `source` comes from the public query string — map to a known enum so a
    // crafted /book?source=<email-or-token> can't send raw PII as a property.
    const KNOWN_SOURCES = new Set(['direct', 'marketing-site', 'estimate-accept', 'quote-wizard', 'quote-wizard-onetime', 'newsletter-quiz', 'admin-manual-booking-resend']);
    const safeSource = KNOWN_SOURCES.has(source) ? source : 'other';
    track(FUNNEL_EVENTS.BOOKING_VIEWED, { source: safeSource, service: service?.id || 'unselected' });
    // Deliberately fires once on mount (funnel-top event).
  }, []);

  useEffect(() => {
    if (step === 2) loadAvailability();
  }, [step, loadAvailability]);

  // Restore ?slot=YYYY-MM-DD|HH:MM from abandoned-booking recovery links once
  // availability loads; if the recovered date is outside the default window,
  // check that date directly before falling back to an earlier-window slot.
  useEffect(() => {
    if (appliedSlotParamRef.current || !availabilityLoaded) return;
    const raw = searchParams.get('slot');
    const [wantDate, wantTime] = String(raw || '').split('|');
    if (!wantDate || !wantTime) { appliedSlotParamRef.current = true; return; }

    const applyPick = (day, slot, notice = '') => {
      appliedSlotParamRef.current = true;
      setSelectedDate(day.date);
      setSelectedSlot({ ...slot, date: day.date, fullDate: day.fullDate });
      setSlotMovedNotice(notice);
    };
    const fallbackInWindow = () => {
      const openings = availability.flatMap((d) => (d.slots || []).map((sl) => ({ day: d, slot: sl })));
      const target = normalizeSlotHHMM(wantTime);
      const later = openings.find(({ day: d, slot: sl }) => (
        d.date > wantDate || (d.date === wantDate && normalizeSlotHHMM(sl.start_time) >= target)
      ));
      const pick = later || openings[0];
      if (!pick) { appliedSlotParamRef.current = true; return; }
      applyPick(
        pick.day,
        pick.slot,
        later ? 'Your earlier time just filled, so we picked the next open slot.' : 'Your earlier time just filled, so we picked the earliest open slot.',
      );
    };

    const inWindow = availability.find((d) => d.date === wantDate);
    if (inWindow) {
      const match = pickSlotFromDay([inWindow], wantDate, wantTime);
      if (match?.exact) applyPick(match.day, match.slot, '');
      else fallbackInWindow();
      return;
    }

    if (!service?.id || !address?.line1) {
      fallbackInWindow();
      return;
    }

    let cancelled = false;
    const seq = addressLookupSeqRef.current;
    (async () => {
      try {
        const params = buildRecoveryDateParams({ address, service, estimateIdParam, coords, wantDate });
        const res = await fetchBookingOffer(`${API_BASE}/booking/availability?${params}`);
        const data = await res.json().catch(() => ({}));
        if (cancelled || seq !== addressLookupSeqRef.current || appliedSlotParamRef.current) return;
        if (res.ok) {
          if (data.capture_token) captureTokenRef.current = data.capture_token;
          const match = pickSlotFromDay(data.days, wantDate, wantTime);
          if (match) {
            setPickedDate(wantDate);
            setBrowseDays(data.days || [match.day]);
            setError('');
            setNoTimesOffered(false);
            applyPick(match.day, match.slot, match.exact ? '' : 'Your earlier time just filled, so we picked the next open slot.');
            return;
          }
        }
      } catch { /* fall back to default window below */ }
      if (!cancelled && seq === addressLookupSeqRef.current && !appliedSlotParamRef.current) fallbackInWindow();
    })();
    return () => { cancelled = true; };
  }, [availability, availabilityLoaded, searchParams, service, address, coords, estimateIdParam, fetchBookingOffer]);

  // Detect existing customer by phone on step 3
  const checkExistingCustomer = useCallback(async (phone) => {
    const digits = phoneDigits(phone);
    if (digits.length !== 10) return;
    // The phone match depends on BOTH phone and address, so it's stale if
    // either changed while in flight.
    const addrSeq = addressLookupSeqRef.current;
    const phoneSeq = phoneLookupSeqRef.current;
    try {
      const params = new URLSearchParams({ phone: digits });
      // Same street-only preference as checkExistingCustomerByAddress — a
      // cleared unit box must not resurrect the subpremise inside formatted.
      const lookupAddress = address.line1 || address.formatted;
      if (lookupAddress) params.set('address', lookupAddress);
      if (address.city) params.set('city', address.city);
      if (address.zip) params.set('zip', address.zip);
      if (address.line2) params.set('unit', address.line2);
      const res = await fetch(`${API_BASE}/booking/customer-lookup?${params}`);
      if (res.ok) {
        const data = await res.json();
        // Discard if the address OR the phone changed under it — the match was
        // resolved against the old address + old phone.
        if (addrSeq !== addressLookupSeqRef.current || phoneSeq !== phoneLookupSeqRef.current) return;
        if (data.customer) {
          applyCustomer(data.customer);
        }
      }
    } catch { /* best-effort */ }
  }, [address, applyCustomer]);

  // Fire-and-forget partial capture: once a visitor has entered a phone + picked
  // a slot, record a booking_intent so the recovery cron can follow up if they
  // bail before confirming. keepalive so it survives the tab closing right after.
  const captureBookingIntent = async () => {
    const digits = phoneDigits(contact.phone);
    if (digits.length !== 10 || !selectedSlot || !captureTokenRef.current || !service) return;
    if (preferredSubmittedRef.current) return;
    try {
      const useAuthed = isAuthenticated && !tokenEntry;
      if (useAuthed) await api.ensureFreshToken();
      const doCaptureFetch = useAuthed
        ? (url, opts) => api.fetchRaw(url, opts)
        : (url, opts) => fetch(url, opts);
      await doCaptureFetch(`${API_BASE}/booking/capture-intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          capture_token: captureTokenRef.current,
          session_id: sessionIdRef.current,
          capture_client_ts: Date.now(),
          // Quote→book handoff — persisted (HMAC-verified server-side) on the
          // intent so the recovery link re-carries it and a booking recovered
          // from the SMS/email still prices from this quote (pay-at-visit).
          pricing_estimate_id: estimateIdParam || undefined,
          estimate_token: estimateTokenParam || undefined,
          source,
          service_id: service.id,
          service_type: quotedServiceLabel || service.label,
          quoted_service_label: quotedServiceLabel || null,
          slot_date: selectedDate,
          slot_start: selectedSlot.start_time,
          slot_end: selectedSlot.end_time,
          attribution: captureBookingAttribution() || undefined,
          new_customer: {
            first_name: contact.firstName,
            last_name: contact.lastName,
            phone: digits,
            email: contact.email,
            address_line1: address.line1,
            address_line2: address.line2 || undefined,
            city: address.city,
            state: address.state,
            zip: address.zip,
            lat: coords?.lat,
            lng: coords?.lng,
          },
        }),
      }).catch(() => {});
    } catch { /* never block the funnel */ }
  };

  // Keep the captured intent in sync with the booking context. The blur handlers
  // only fire on contact edits, so a visitor who already entered a phone, then
  // changed slot / service / address and abandoned without re-blurring would
  // otherwise leave a STALE intent (recovery would name the wrong appointment).
  useEffect(() => {
    if (phoneDigits(contact.phone).length === 10 && selectedSlot) captureBookingIntent();
    // Deliberately keyed on slot/service/address identity, not the callback.
  }, [selectedSlot?.start_time, selectedDate, service?.id, address.line1, address.line2]);

  // Cadence: a bundle that includes Pest Control is a PEST-family series
  // regardless of chip order (mosquito-first + pest must still seed the
  // quarterly pest series — #2957 codex r3); otherwise the anchor (first
  // selected) service's pattern. v1 books the combined FIRST visit; the
  // office sets up add-on cadences from the owner alert.
  const cadenceServiceId = selectedServiceIds.includes('pest_control')
    ? 'pest_control'
    : selectedServiceIds[0];
  const recurringPattern = ONE_TIME_BOOKING_SOURCES.has(source)
    ? null
    : RECURRING_SERVICE_PATTERNS[cadenceServiceId] || null;

  const handleConfirm = async () => {
    setLoading(true);
    setError('');
    setRefusal(null);
    try {
      // Prove "current customer" with the portal bearer whenever the visitor
      // is signed in — keyed on the SESSION, not on the config-derived
      // customersOnly flag, because /booking/config failing open must not
      // strip the header while the server's gate is actually on (a real
      // customer would eat the 403 quote card; Codex round-4 P2). Verified
      // sessions go through api.fetchRaw — the one client path that attaches
      // the bearer AND refreshes + retries on 401, so a customer who spends
      // >15 min picking a slot isn't refused on an expired access token
      // (the server answers that case with a refreshable TOKEN_EXPIRED 401).
      // Token entries (estimate / accept links) deliberately stay
      // unauthenticated even when the browser holds a portal session: the
      // server prefers bearer identity, so an ambient signed-in account
      // would otherwise hijack — or be address-refused on — a link that
      // belongs to the ESTIMATE's customer. Signed-out and token entries
      // keep the plain unauthenticated fetch; with the gate off the server
      // never reads the header either way.
      const doConfirmFetch = (isAuthenticated && !tokenEntry)
        ? (url, opts) => api.fetchRaw(url, opts)
        : (url, opts) => fetch(url, opts);
      const res = await doConfirmFetch(`${API_BASE}/booking/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_id: existingCustomerId || null,
          // Quote→book handoff — priced from this exact estimate (token-verified),
          // as pricing_estimate_id so it never influences identity resolution.
          pricing_estimate_id: estimateIdParam || undefined,
          estimate_token: estimateTokenParam || undefined,
          // Accepted-estimate gate pass — pure passthrough of the URL's
          // accept_token; only the customers-only gate reads it.
          accept_token: acceptTokenParam || undefined,
          // Accept-retry correlation — pure passthrough of the URL's
          // estimate_id; the server validates it (uuid shape + existence)
          // and stamps scheduled_services.source_estimate_id. Never used
          // for identity resolution.
          source_estimate_id: estimateIdParam || undefined,
          // Lead conversion trigger for bookings that seed no quarterly
          // series — see leadIdParam above.
          lead_id: leadIdParam || undefined,
          slot_date: selectedDate,
          slot_start: selectedSlot.start_time,
          slot_end: selectedSlot.end_time,
          technician_id: selectedSlot.technician_id,
          // Server-signed offer from the availability response — pure
          // passthrough; /confirm rejects slots it never offered without it.
          slot_sig: selectedSlot.slot_sig,
          // Catalog id the availability request was made with — the server
          // re-derives the signed service scope (and the visit duration)
          // from this, so it must match what step 2 fetched slots for.
          service_id: service.id,
          service_type: quotedServiceLabel || service.label,
          quoted_service_label: quotedServiceLabel || null,
          duration_minutes: service.duration,
          recurring_pattern: recurringPattern,
          customer_notes: notes,
          source,
          referrer_url: document.referrer || null,
          // Carry paid-click attribution so a portal /book?gclid=…/?fbclid=… booking
          // is attributed to its ad channel (server mints a won lead + PPC row).
          attribution: captureBookingAttribution() || undefined,
          // Server creates only when phone/name are present; address is also used to re-verify matched customers.
          new_customer: {
            first_name: contact.firstName,
            last_name: contact.lastName,
            phone: confirmSubmittedPhone(contact.phone),
            email: contact.email,
            address_line1: address.line1,
            address_line2: address.line2 || undefined,
            city: address.city,
            state: address.state,
            zip: address.zip,
            lat: coords?.lat,
            lng: coords?.lng,
          },
        }),
      });
      // Non-JSON tolerance applies to ERROR statuses only (audit S3-17): a
      // proxy 5xx shouldn't surface a parse error. A 2xx that doesn't parse
      // is different — claiming "You're booked!" off a captive-portal or
      // truncated response would be a lie (Codex round-6 P2), so that case
      // stops with check-by-phone copy instead of advancing to step 4.
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      // Customers-only refusal: not an error banner — a card with the
      // quote-wizard handoff (and a re-verify path), never a dead end.
      if (res.status === 403 && data?.customersOnly) {
        setRefusal({ message: data.error, quoteUrl: data.quoteUrl });
        setLoading(false);
        return;
      }
      if (!res.ok) throw new Error(data?.error || "We couldn't complete your booking. Try again in a moment, or call (941) 297-5749 and we'll get you scheduled.");
      if (!data || typeof data !== 'object') {
        throw new Error("We couldn't confirm whether your booking went through. Call (941) 297-5749 and we'll check — please don't rebook online until we do.");
      }
      setConfCode(data.confirmationCode || 'WPC-????');
      // Card-on-file step (dark until the funnel's gate flips): when the
      // server minted an inline capture link, the confirmation screen shows
      // the "secure your booking" step pointing at /secure/:token.
      setSecureCardUrl(data.secureCard?.url || null);
      track(FUNNEL_EVENTS.BOOKING_CONFIRMED, {
        service: service.id,
        is_existing_customer: !!existingCustomerId,
        recurring: !!recurringPattern,
      });
      setStep(4);
      // Celebration burst — no-ops when glass is off or reduced-motion.
      fireGlassConfetti(window.innerWidth / 2, window.innerHeight / 3);
    } catch (err) {
      setError(err.message);
    }
    setLoading(false);
  };

  // ── customers-only gate handlers ──
  // Reuses the portal OTP endpoints via useAuth (send-code/verify-code keep
  // their existing rate limits and uniform anti-enumeration responses). A
  // successful verify flips isAuthenticated, the gate unmounts, and the
  // prefill effect binds the wizard to the verified account.
  // A pasted/autofilled E.164 number is 11 digits — phoneDigits drops the US
  // country code so autofill doesn't dead-end the gate.
  const gateDigits = phoneDigits(gatePhone);
  const contactPhoneDigits = phoneDigits(contact.phone);
  // Inline message instead of a silently disabled Confirm: only once the
  // visitor has typed something, never on the empty field.
  const contactPhoneInvalid = isContactPhoneInvalid(existingCustomerId, contact.phone, contactPhoneDigits);
  const handleGateSendCode = async () => {
    if (gateDigits.length !== 10 || gateSending) return;
    setGateSending(true);
    const ok = await sendCode(`+1${gateDigits}`);
    setGateSending(false);
    if (ok) {
      setGateCode('');
      setGateStep('code');
      setGateFailedVerifies(0);
    }
  };
  const handleGateVerify = async () => {
    if (gateCode.length !== 6 || gateSending) return;
    setGateSending(true);
    const ok = await verifyCode(`+1${gateDigits}`, gateCode);
    setGateSending(false);
    if (!ok) setGateFailedVerifies((n) => n + 1);
  };
  const view = bookingView({ customersOnly, tokenEntry, isAuthenticated, serviceParam });

  // ── shared styles ──
  // CTAs use <Button variant="primary"|"tertiary"> (see usages below).
  const inputStyle = {
    width: '100%', padding: '12px 14px', borderRadius: 8,
    border: `1.5px solid ${COLORS.grayLight}`, fontSize: 16,
    color: COLORS.navy, background: '#fff',
    transition: 'border-color 0.2s',
  };
  const labelStyle = {
    fontSize: 14, fontWeight: 500, color: COLORS.slate600,
    display: 'block', marginBottom: 6,
  };
  // ── custom date/time finder helpers (Florida ET, never browser-local) ──
  const browseMin = etDateString(new Date());
  const browseMax = etDateString(addETDays(new Date(), 90));

  const selectSlot = (date, slot) => { appliedSlotParamRef.current = true; setSelectedDate(date); setSelectedSlot({ ...slot, date }); setSlotMovedNotice(''); track(FUNNEL_EVENTS.BOOKING_SLOT_SELECTED, { date }); };

  const slotSearchBody = () => ({
    ...bookingOfferAddress(address),
    ...(estimateIdParam ? { estimate_id: estimateIdParam } : {}),
    service_type: service.id,
    duration_minutes: service.duration,
    ...(coords?.lat && coords?.lng ? { lat: coords.lat, lng: coords.lng } : {}),
  });

  const runAiSearch = async (query) => {
    appliedSlotParamRef.current = true;
    const seq = addressLookupSeqRef.current;
    setAiSearching(true);
    try {
      const res = await fetchBookingOffer(`${API_BASE}/booking/find-slots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, ...slotSearchBody() }),
      });
      // Same non-JSON tolerance as loadAvailability (audit S3-17).
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "We couldn't run that search right now — try again in a moment.");
      // Address edited mid-search: don't restore this address's result or
      // capture token onto the new one.
      if (seq !== addressLookupSeqRef.current) return { summary: data.summary };
      if (data.capture_token) captureTokenRef.current = data.capture_token;
      setPickedDate(null);
      setSelectedDate(null);
      setSelectedSlot(null);
      setSearchResult({ summary: data.summary, nearby: data.nearby, days: data.days || [], slots: data.slots || [] });
      track(FUNNEL_EVENTS.BOOKING_AI_SEARCH_USED);
      return { summary: data.summary };
    } finally {
      setAiSearching(false);
    }
  };

  const onPickDate = async (date) => {
    appliedSlotParamRef.current = true;
    latestPickedDateRef.current = date;
    // Also bind to the address: a same-date browse started for address A must
    // not restore A's days/capture token after the visitor edits to B.
    const seq = addressLookupSeqRef.current;
    const isCurrent = () => latestPickedDateRef.current === date && seq === addressLookupSeqRef.current;
    setSearchResult(null);
    setPickedDate(date);
    setBrowseDays(null);
    setBrowseError('');
    setSelectedDate(null);
    setSelectedSlot(null);
    setSlotMovedNotice('');
    if (!date) {
      setBrowseLoading(false);
      return;
    }
    setBrowseLoading(true);
    try {
      const params = new URLSearchParams({
        ...bookingOfferAddress(address),
        service_type: service.id,
        duration_minutes: String(service.duration),
        expand: 'open',
        date_from: date,
        date_to: date,
      });
      if (estimateIdParam) params.set('estimate_id', estimateIdParam);
      if (coords?.lat && coords?.lng) { params.set('lat', String(coords.lat)); params.set('lng', String(coords.lng)); }
      const res = await fetchBookingOffer(`${API_BASE}/booking/availability?${params}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not check that date');
      if (!isCurrent()) return;
      if (data.capture_token) captureTokenRef.current = data.capture_token;
      // The full window stays tappable while the browse loads; a slot picked
      // there must not survive the swap to the browsed day (Continue would
      // carry a time that is no longer on screen).
      setSelectedDate(null);
      setSelectedSlot(null);
      setBrowseDays(data.days || []);
    } catch {
      if (!isCurrent()) return;
      setBrowseDays(null);
      setBrowseError("We couldn't check that date right now. Try again in a moment.");
    } finally {
      if (isCurrent()) setBrowseLoading(false);
    }
  };

  const pickedDayObj = pickedDate && browseDays ? browseDays.find((d) => d.date === pickedDate) : null;
  const pickedDateHasNoOpenTimes = pickedDate && browseDays && !browseLoading && !browseError && !pickedDayObj;

  // Label for the selected day's recap — resilient to selections made via the
  // day list, the 90-day date picker, or the Waves AI search.
  const selectedDayLabel = (
    availability.find((d) => d.date === selectedDate)
    || (browseDays || []).find((d) => d.date === selectedDate)
    || (searchResult?.days || []).find((d) => d.date === selectedDate)
  )?.fullDate;
  // A pending custom-date lookup will replace the picker (and clear the
  // selection) when it lands — Continue waits for it.
  const continueDisabled = !selectedSlot || browseLoading || aiSearching;

  return (
    <WavesShell variant="customer" topBar="solid">
      <style>{`
        @keyframes slideUp { from { opacity:0; transform:translateY(16px) } to { opacity:1; transform:translateY(0) } }
        @keyframes checkPop { 0% { transform:scale(0) } 60% { transform:scale(1.2) } 100% { transform:scale(1) } }
        @keyframes pulse { 0%,100% { transform:scale(1) } 50% { transform:scale(1.03) } }
        @media (prefers-reduced-motion: reduce) {
          [data-booking-motion] { animation: none !important; }
        }
        input:focus { border-color: ${COLORS.wavesBlue} !important; }
      `}</style>

      {/* Progress bar — steps 1 (address) → 2 (time) → 3 (contact) → 4 (done) */}
      {step < 4 && view === 'steps' && (
        <div style={{ background: COLORS.slate200, height: 3 }}>
          <div style={{
            height: 3, background: COLORS.wavesBlue,
            width: `${(step / 3) * 100}%`,
            transition: 'width 0.5s cubic-bezier(.4,0,.2,1)',
          }} />
        </div>
      )}

      <div style={{ width: '100%', boxSizing: 'border-box', maxWidth: 480, margin: '0 auto', padding: '24px 20px 60px' }}>

        {view === 'checking' && (
          <div style={{ textAlign: 'center', padding: 40, color: COLORS.slate600, fontSize: 14 }}>
            Loading…
          </div>
        )}

        {/* Customers-only verification gate (GATE_BOOKING_CUSTOMERS_ONLY) */}
        {view === 'verify' && (
          <div data-booking-motion="" style={{ animation: 'slideUp 0.4s ease-out' }}>
            <SignInIntro booking={!!serviceParam} />

            {gateStep === 'phone' ? (
              <>
                <label htmlFor="gate-phone" style={labelStyle}>Mobile number</label>
                <input
                  id="gate-phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  autoFocus
                  placeholder="(941) 555-1234"
                  value={gatePhone}
                  onChange={e => { clearAuthError?.(); setGatePhone(e.target.value); }}
                  className="waves-focus-ring"
                  style={inputStyle}
                />
                <div style={{ marginTop: 14 }}>
                  <Button
                    variant="primary"
                    onClick={handleGateSendCode}
                    disabled={gateDigits.length !== 10 || gateSending}
                    data-glass-accent=""
                    style={{ width: '100%', color: COLORS.glassNavy }}
                  >
                    {gateSending ? 'Sending code…' : 'Text me a sign-in code'}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <label htmlFor="gate-code" style={labelStyle}>
                  Enter the 6-digit code we texted {gatePhone || 'you'}
                </label>
                <input
                  id="gate-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  autoFocus
                  value={gateCode}
                  onChange={e => { clearAuthError?.(); setGateCode(e.target.value.replace(/\D/g, '').slice(0, 6)); }}
                  className="waves-focus-ring"
                  style={inputStyle}
                />
                {/* Always shown: the server sends no text for an unknown number
                    and the page must not reveal which case this is. */}
                <p style={{ margin: '10px 0 0', fontSize: 14, lineHeight: 1.5, color: COLORS.slate600 }}>
                  No code? We text only numbers we have on file. New here?{' '}
                  <a href={ESTIMATE_QUOTE_URL} style={{ color: COLORS.glassNavy, fontWeight: 700 }}>Get a free quote</a>
                  , or call{' '}
                  <a href={WAVES_SUPPORT_PHONE_TEL} style={{ color: COLORS.glassNavy, fontWeight: 700, whiteSpace: 'nowrap' }}>{WAVES_SUPPORT_PHONE_DISPLAY}</a>.
                </p>
                <div style={{ marginTop: 14, display: 'grid', gap: 10 }}>
                  <Button
                    variant="primary"
                    onClick={handleGateVerify}
                    disabled={gateCode.length !== 6 || gateSending}
                    data-glass-accent=""
                    style={{ width: '100%', color: COLORS.glassNavy }}
                  >
                    {gateSending ? 'Verifying…' : 'Verify & continue'}
                  </Button>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <Button variant="tertiary" onClick={handleGateSendCode} disabled={gateSending} style={{ flex: 1 }}>
                      Resend code
                    </Button>
                    <Button
                      variant="tertiary"
                      onClick={() => { clearAuthError?.(); setGateStep('phone'); setGateCode(''); setGateFailedVerifies(0); }}
                      style={{ flex: 1 }}
                    >
                      Different number
                    </Button>
                  </div>
                </div>
              </>
            )}

            {authError && (
              <div role="alert" style={{
                marginTop: 14, background: '#FEF2F2', border: '1px solid #FECACA',
                borderRadius: 10, padding: 12, fontSize: 14, color: '#991B1B', lineHeight: 1.45,
              }}>{authError}</div>
            )}

            {gateFailedVerifies >= 2 && (
              <div style={{
                marginTop: 10, padding: '12px 14px', borderRadius: 10,
                background: '#FFF7ED', border: '1px solid #FED7AA',
                fontSize: 14, lineHeight: 1.5, color: COLORS.slate600,
              }}>
                Still not working? That number may not be on file — call{' '}
                <a href="tel:+19412975749" style={{ color: COLORS.glassNavy, fontWeight: 700, whiteSpace: 'nowrap' }}>(941) 297-5749</a>
                {' '}and we&rsquo;ll get it corrected.
              </div>
            )}

            {/* Standing new-customer path — always visible (never keyed to
                whether a number matched, so it leaks nothing) per the owner:
                refusals hand people the quote wizard, not a dead end. */}
            <div data-glass="soft" style={{
              position: 'relative', marginTop: 20, background: COLORS.white,
              border: `1px solid ${COLORS.slate200}`, borderRadius: 12,
              padding: 16, textAlign: 'center',
            }}>
              <div style={{ fontSize: 16, color: COLORS.slate600, marginBottom: 10 }}>
                Not a Waves customer yet?
              </div>
              <a
                href={ESTIMATE_QUOTE_URL}
                style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  minHeight: 44, padding: '0 20px', background: COLORS.glassNavy,
                  color: '#fff', borderRadius: 8, fontWeight: 700, fontSize: 16,
                  textDecoration: 'none',
                }}
                data-glass-accent=""
              >
                Get your free quote →
              </a>
            </div>
          </div>
        )}

        {view === 'visits' && <CustomerVisits key={authCustomer?.id} customer={authCustomer} />}

        {view === 'steps' && (<>

        {/* STEP 1 — Address */}
        {step === 1 && (
          <div data-booking-motion="" style={{ animation: 'slideUp 0.4s ease-out' }}>
            <h1 style={{ fontSize: 22, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8, marginTop: 0, letterSpacing: '-0.5px' }}>
              Find a date &amp; time that works for you
            </h1>
            {((multiServiceEnabled && !quotedServiceLabel && !tokenEntry) || serviceUnreadable) && (
              <div style={{ marginTop: 18 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8 }}>
                  What can we help with?{' '}
                  <span style={{ fontWeight: 400, color: '#475569' }}>
                    {!selectedServices.length
                      ? 'Pick your service.'
                      : singleSelect ? '' : 'Pick up to 3 — one visit, one arrival window.'}
                  </span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {visibleChipServices(selectedServices, SERVICES).map((s) => {
                    const selected = selectedServiceIds.includes(s.id);
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => toggleService(s.id)}
                        aria-pressed={selected}
                        className="waves-focus-ring"
                        style={{
                          padding: '11px 14px',
                          minHeight: 44,
                          borderRadius: 999,
                          fontSize: 14,
                          fontWeight: 600,
                          border: `1.5px solid ${selected ? COLORS.glassNavy : '#D1D5DB'}`,
                          background: selected ? COLORS.glassNavy : '#fff',
                          color: selected ? '#fff' : COLORS.glassNavy,
                          cursor: 'pointer',
                        }}
                      >
                        {selected && <Icon name="check" size={14} strokeWidth={2.5} style={{ marginRight: 5, verticalAlign: -2 }} />}
                        {s.label}
                      </button>
                    );
                  })}
                </div>
                {selectedServices.length > 1 && (
                  <div style={{ marginTop: 8, fontSize: 14, color: '#475569' }}>
                    {service.label} — about {Math.round(service.duration / 60 * 10) / 10} hours in one visit.
                  </div>
                )}
              </div>
            )}
            <div style={{ display: 'grid', gap: 14, marginBottom: 24, marginTop: 18 }}>
              <div>
                <AddressAutocomplete
                  autoFocus
                  aria-label="Street address"
                  value={address.line1}
                  geocodeOnBlur={!usingSavedAddress}
                  onChange={(v) => updateAddress({ line1: v, line2: '', formatted: '', city: '', state: 'FL', zip: '' })}
                  onSelect={(parts) => {
                    const nextAddress = selectedAddressFromAutocomplete(address, parts);
                    updateAddress(a => ({
                      ...a,
                      ...nextAddress,
                    }));
                    if (parts.lat && parts.lng) setCoords({ lat: parts.lat, lng: parts.lng });
                    checkExistingCustomerByAddress(nextAddress);
                  }}
                  placeholder="Start typing your address"
                  className="waves-focus-ring" style={inputStyle}
                />
              </div>
              <div>
                {/* Unit is part of the offer identity: Apt B must never keep
                    Apt A's slots, coordinates, account match, or contact.
                    The match re-checks on blur with the unit included. */}
                <input
                  type="text"
                  aria-label="Apartment or unit (optional)"
                  value={address.line2}
                  onChange={(e) => {
                    const v = e.target.value;
                    updateAddress(a => ({ ...a, line2: v }));
                    // Invalidate any in-flight phone lookup too: a late
                    // response for Apt A must not re-bind onto Apt B.
                    phoneLookupSeqRef.current += 1;
                  }}
                  onBlur={() => { if (address.line1) checkExistingCustomerByAddress(address); }}
                  placeholder="Apt / Unit # (optional)"
                  className="waves-focus-ring" style={inputStyle}
                />
              </div>
              <SavedAddressNotice active={usingSavedAddress} address={address} />
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <Button
                variant="primary"
                onClick={() => { if (!service) return; track(FUNNEL_EVENTS.BOOKING_SERVICE_SELECTED, { service: service.id }); setStep(2); }}
                disabled={!address.line1 || !service}
                data-glass-accent=""
                style={{ width: '100%', color: COLORS.glassNavy }}
              >
                Find my best times →
              </Button>
            </div>
          </div>
        )}

        {/* STEP 2 — Times */}
        {step === 2 && (
          <div data-booking-motion="" style={{ animation: 'slideUp 0.4s ease-out' }}>
            <h1 style={{ fontSize: 22, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8, marginTop: 0, letterSpacing: '-0.5px' }}>
              Find a time
            </h1>
            <p style={{ fontSize: 16, color: COLORS.slate600, marginBottom: 20, lineHeight: 1.5 }}>
              We arrive within 2 hours of the time you pick.
            </p>

            {loading && (
              <div style={{ textAlign: 'center', padding: 40, color: COLORS.slate600 }}>
                <div style={{ fontSize: 14 }}>Checking the route map…</div>
              </div>
            )}

            {error && !loading && (
              <div role="alert" style={{
                background: '#FEF2F2', border: '1px solid #FECACA',
                borderRadius: 10, padding: 14, fontSize: 14, color: '#991B1B', marginBottom: 16,
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap',
              }}>
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => { void loadAvailability(); }}
                  style={{
                    background: '#fff', border: '1px solid #FCA5A5', color: '#991B1B',
                    borderRadius: 8, padding: '8px 14px', minHeight: 44, fontSize: 14, fontWeight: 700, cursor: 'pointer',
                  }}
                >
                  Try again
                </button>
              </div>
            )}

            {/* The shared picker (best times → day grid → the day's windows).
                A Waves AI search or a custom-date browse swaps its own days
                in — ONE picker, one selection; the reset link restores the
                full window. */}
            {!loading && (
              <>
                {slotMovedNotice ? (
                  <div role="status" style={{ marginBottom: 12, padding: '10px 12px', borderRadius: 8, background: '#EFF6FF', border: '1px solid #BFDBFE', color: COLORS.glassNavy, fontSize: 14 }}>
                    {slotMovedNotice}
                  </div>
                ) : null}
                <div ref={timesRef} />
                <SchedulePicker
                  availability={pickedDayObj ? { days: [pickedDayObj] } : searchResult ? { days: searchResult.days } : { days: availability }}
                  rankedSlots={pickedDayObj ? null : searchResult ? searchResult.slots : rankedSlots}
                  selectedDate={pickedDayObj ? pickedDayObj.date : selectedDate}
                  onSelectDay={(date) => { appliedSlotParamRef.current = true; setSelectedDate(date); setSelectedSlot(null); }}
                  selectedSlot={selectedSlot}
                  onSelectSlot={(slot) => (slot ? selectSlot(slot.date, slot) : setSelectedSlot(null))}
                  intro={pickedDayObj && !pickedDayObj.nearby ? "No route near you that day yet — here's what's close." : null}
                  slotDetail={(slot) => slot.reason || null}
                  empty={searchResult ? (
                    <div style={{ marginBottom: 16, fontSize: 14, color: COLORS.slate600 }}>
                      Nothing open for that search. Try another day, or call (941) 297-5749.
                    </div>
                  ) : null}
                />
                {searchResult || pickedDayObj ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchResult(null);
                      setPickedDate(null);
                      setBrowseDays(null);
                      setSelectedDate(null);
                      setSelectedSlot(null);
                      setAiSession((n) => n + 1);
                    }}
                    style={{
                      background: 'transparent', border: 'none', padding: '10px 4px', minHeight: 44, marginBottom: 16,
                      display: 'inline-flex', alignItems: 'center',
                      color: COLORS.wavesBlue, fontSize: 14, fontWeight: 700, cursor: 'pointer', textDecoration: 'underline',
                    }}
                  >
                    Show all open times
                  </button>
                ) : null}
                {preferredTimeEnabled && (
                  <CantFindTimeBlock
                    zeroTimes={noTimesOffered}
                    contact={contact}
                    address={address}
                    serviceId={service.id}
                    serviceLabel={quotedServiceLabel || service.label}
                    getCaptureToken={() => captureTokenRef.current}
                    getAttribution={captureBookingAttribution}
                    sessionId={sessionIdRef.current}
                    apiBase={API_BASE}
                    onSubmitted={() => { preferredSubmittedRef.current = true; }}
                  />
                )}
              </>
            )}

            {/* Secondary finders — a date past the window, and Waves AI */}
            {!loading && (
              <>
                <div data-glass="soft" style={{ position: 'relative', background: COLORS.white, border: `1px solid ${COLORS.slate200}`, borderRadius: 12, padding: 14, marginTop: 16 }}>
                  <label htmlFor="booking-custom-date" style={{ ...labelStyle, color: COLORS.glassNavy, fontWeight: 700 }}>
                    Need a date further out? Pick any day that works.
                  </label>
                  <input
                    id="booking-custom-date"
                    type="date"
                    min={browseMin}
                    max={browseMax}
                    placeholder="mm/dd/yyyy"
                    value={pickedDate || ''}
                    onChange={(e) => onPickDate(e.target.value)}
                    className="waves-focus-ring" style={inputStyle}
                  />
                  <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 8 }}>
                    We'll check open windows up to 90 days out.
                  </div>
                </div>

                {browseLoading && (
                  <div style={{ textAlign: 'center', padding: 20, color: COLORS.slate600, fontSize: 14 }}>Loading times…</div>
                )}
                {browseError && !browseLoading && (
                  <div role="alert" style={{ marginTop: 14, fontSize: 14, color: '#991B1B', lineHeight: 1.45 }}>
                    {browseError}{' '}
                    <button
                      type="button"
                      onClick={() => onPickDate(pickedDate)}
                      style={{ border: 0, padding: 0, background: 'none', color: COLORS.wavesBlue, font: 'inherit', fontWeight: 700, cursor: 'pointer' }}
                    >
                      Try again
                    </button>
                  </div>
                )}
                {pickedDateHasNoOpenTimes && (
                  <div style={{ marginTop: 14, fontSize: 14, color: COLORS.slate600, lineHeight: 1.45 }}>
                    No open times on that date. Try another day, or call (941) 297-5749 and we'll fit you in.
                  </div>
                )}

                <div style={{ marginTop: 20 }}>
                  <WavesAIScheduleSearch
                    key={aiSession}
                    theme={{ text: COLORS.glassNavy, muted: COLORS.slate600, border: '#CFE7F5', surface: COLORS.white, inputBg: '#F8FCFE' }}
                    onSearch={runAiSearch}
                    resultsRef={timesRef}
                  />
                </div>

              </>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
              <Button variant="tertiary" onClick={() => setStep(1)}>← Back</Button>
              <Button
                variant="primary"
                onClick={() => { appliedSlotParamRef.current = true; track(FUNNEL_EVENTS.BOOKING_CONTACT_STARTED, { is_existing_customer: !!existingCustomerId }); setStep(3); }}
                disabled={continueDisabled}
                data-glass-accent=""
                style={{ flex: 1, color: COLORS.glassNavy }}
              >
                Continue →
              </Button>
            </div>
          </div>
        )}

        {/* STEP 3 — Contact */}
        {step === 3 && (
          <div data-booking-motion="" style={{ animation: 'slideUp 0.4s ease-out' }}>
            <h1 style={{ fontSize: 22, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8, marginTop: 0, letterSpacing: '-0.5px' }}>
              {existingCustomerId ? 'Confirm your booking' : 'Your info'}
            </h1>
            <p style={{ fontSize: 16, color: COLORS.slate600, marginBottom: 20, lineHeight: 1.5 }}>
              {existingCustomerId
                ? 'We found the customer for this address. Confirm the details below.'
                : "We'll text you a confirmation right after you book."}
            </p>

            {/* Selected time summary */}
            <div style={{
              background: COLORS.blueLight, border: `1px solid ${COLORS.wavesBlue}`,
              borderRadius: 10, padding: 14, marginBottom: 20,
            }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.blueDark, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 4 }}>
                Your selected time
              </div>
              <div style={{ fontSize: 16, fontWeight: 600, color: COLORS.glassNavy }}>
                {selectedSlot?.fullDate || selectedDayLabel} · {formatSelectedSlotTime(selectedSlot)}
              </div>
              <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 2 }}>
                {service?.label}
              </div>
            </div>

            {addressMayMatchCustomer && !existingCustomerId && (
              <div style={{
                background: COLORS.blueLight,
                border: `1px solid ${COLORS.wavesBlue}`,
                borderRadius: 10,
                padding: 12,
                fontSize: 14,
                color: COLORS.blueDark,
                marginBottom: 14,
              }}>
                This address may already be on file. Enter your phone number and we'll link the appointment to that customer profile.
              </div>
            )}

            {existingCustomerId && (
              <div style={{
                background: COLORS.greenLight,
                border: `1px solid ${COLORS.green}`,
                borderRadius: 10,
                padding: 14,
                color: COLORS.green,
                marginBottom: 14,
              }}>
                <div style={{ fontSize: 14, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 5 }}>
                  Customer found
                </div>
                <div className="ph-mask" style={{ fontSize: 17, fontWeight: 700, color: COLORS.glassNavy }}>
                  {[contact.firstName, contact.lastName].filter(Boolean).join(' ') || 'Customer on file'}
                </div>
                <div className="ph-mask" style={{ fontSize: 14, color: COLORS.slate600, marginTop: 4, lineHeight: 1.35 }}>
                  {address.line1}
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gap: 14, marginBottom: 20 }}>
              {/* htmlFor/id pairs: the sibling labels carried no programmatic
                  association, so screen readers announced bare unnamed
                  textboxes on the public booking funnel. */}
              {!existingCustomerId && <div>
                <label htmlFor="book-phone" style={labelStyle}>Phone number</label>
                <input
                  id="book-phone"
                  name="phone"
                  type="tel" autoFocus
                  autoComplete="tel"
                  inputMode="tel"
                  placeholder="(941) 555-1234"
                  value={contact.phone}
                  onChange={e => {
                    // Invalidate an in-flight phone lookup so a late match for
                    // an earlier number can't apply its contact/customer id.
                    phoneLookupSeqRef.current += 1;
                    setContact(c => ({ ...c, phone: e.target.value }));
                  }}
                  onBlur={() => { checkExistingCustomer(contact.phone); captureBookingIntent(); }}
                  className="waves-focus-ring" style={inputStyle}
                  disabled={!!existingCustomerId}
                  aria-invalid={contactPhoneInvalid || undefined}
                  aria-describedby={contactPhoneInvalid ? 'book-phone-error' : undefined}
                />
                {contactPhoneInvalid && (
                  <div id="book-phone-error" style={{ fontSize: 14, color: '#991B1B', marginTop: 6 }}>
                    Enter a 10-digit phone number.
                  </div>
                )}
              </div>}
              {!existingCustomerId && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label htmlFor="book-first-name" style={labelStyle}>First name</label>
                  <input
                    id="book-first-name"
                    name="firstName"
                    type="text"
                    autoComplete="given-name"
                    value={contact.firstName}
                    onChange={e => setContact(c => ({ ...c, firstName: e.target.value }))}
                    className="waves-focus-ring" style={inputStyle}
                  />
                </div>
                <div>
                  <label htmlFor="book-last-name" style={labelStyle}>Last name</label>
                  <input
                    id="book-last-name"
                    name="lastName"
                    type="text"
                    autoComplete="family-name"
                    value={contact.lastName}
                    onChange={e => setContact(c => ({ ...c, lastName: e.target.value }))}
                    className="waves-focus-ring" style={inputStyle}
                  />
                </div>
              </div>}
              {!existingCustomerId && <div>
                <label htmlFor="book-email" style={labelStyle}>Email (optional)</label>
                <input
                  id="book-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  value={contact.email}
                  onChange={e => setContact(c => ({ ...c, email: e.target.value }))}
                  onBlur={() => captureBookingIntent()}
                  className="waves-focus-ring" style={inputStyle}
                />
              </div>}
              <div>
                <label htmlFor="book-notes" style={labelStyle}>Notes for the tech (optional)</label>
                <textarea
                  id="book-notes"
                  rows={3}
                  placeholder="Gate code, pets, access instructions…"
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  className="waves-focus-ring"
                  style={{ ...inputStyle, resize: 'vertical', fontFamily: FONTS.body }}
                />
              </div>
            </div>

            {/* Customers-only refusal from /confirm — quote handoff, never a
                dead end (owner directive 2026-07-23). */}
            {refusal && (
              <div data-glass="card" style={{
                position: 'relative', background: COLORS.white,
                border: `1px solid ${COLORS.slate200}`, borderRadius: 12,
                padding: 18, marginBottom: 16,
              }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.glassNavy, marginBottom: 6 }}>
                  Self-scheduling is for current customers
                </div>
                <div style={{ fontSize: 16, color: COLORS.slate600, lineHeight: 1.5 }}>
                  {refusal.message || "New to Waves? Get your free quote and we'll take care of the rest."}
                </div>
                <div style={{ display: 'flex', gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
                  <a
                    href={refusal.quoteUrl || ESTIMATE_QUOTE_URL}
                    data-glass-accent=""
                    data-glass-size="primary"
                    style={{
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      minHeight: 44, padding: '0 18px', background: COLORS.glassNavy,
                      color: '#fff', borderRadius: 8, fontWeight: 700, fontSize: 16,
                      textDecoration: 'none',
                    }}
                  >
                    Get a free quote
                  </a>
                  <a
                    href="tel:+19412975749"
                    style={{
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      minHeight: 44, padding: '0 18px', background: '#fff',
                      color: COLORS.glassNavy, border: `1px solid ${COLORS.slate200}`,
                      borderRadius: 8, fontWeight: 700, fontSize: 16, textDecoration: 'none',
                    }}
                  >
                    Call (941) 297-5749
                  </a>
                </div>
              </div>
            )}

            {error && (
              <div role="alert" style={{
                background: '#FEF2F2', border: '1px solid #FECACA',
                borderRadius: 10, padding: 12, fontSize: 14, color: '#991B1B', marginBottom: 16,
              }}>{error}</div>
            )}

            <div style={{ display: 'flex', gap: 10 }}>
              <Button variant="tertiary" onClick={() => setStep(2)}>← Back</Button>
              <Button
                variant="primary"
                onClick={handleConfirm}
                disabled={loading || (!existingCustomerId && (!contact.firstName || !contact.lastName || contactPhoneDigits.length !== 10))}
                data-glass-accent=""
                style={{ flex: 1, color: COLORS.glassNavy }}
              >
                {loading ? 'Booking…' : 'Confirm booking'}
              </Button>
            </div>
          </div>
        )}

        {/* STEP 4 — Confirmation */}
        {step === 4 && (
          <div data-booking-motion="" style={{ animation: 'slideUp 0.4s ease-out', textAlign: 'center', paddingTop: 20 }}>
            <div data-booking-motion="" style={{
              width: 72, height: 72, borderRadius: '50%', background: COLORS.greenLight,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              margin: '0 auto 20px', animation: 'checkPop 0.5s ease-out',
            }}>
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke={COLORS.green} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </div>
            <h1 style={{ fontSize: 22, fontWeight: 600, color: COLORS.glassNavy, marginBottom: 8, marginTop: 0, letterSpacing: '-0.5px' }}>
              You're booked!
            </h1>
            <p style={{ fontSize: 16, color: COLORS.slate600, marginBottom: 24, lineHeight: 1.5 }}>
              We just texted a confirmation to {contact.phone || 'the phone number on file'}.
            </p>
            <div data-glass="card" style={{
              position: 'relative',
              background: COLORS.white, border: `1px solid ${COLORS.slate200}`,
              borderRadius: 12, padding: 18, marginBottom: 20, textAlign: 'left',
            }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.slate400, textTransform: 'uppercase', letterSpacing: '0.8px', marginBottom: 10 }}>
                Confirmation
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, color: COLORS.wavesBlue, fontFamily: FONTS.mono, marginBottom: 14 }}>
                {confCode}
              </div>
              <div style={{ fontSize: 16, color: COLORS.slate600, lineHeight: 1.6 }}>
                <div><strong style={{ color: COLORS.glassNavy }}>{service?.label}</strong></div>
                <div>{selectedSlot?.fullDate || selectedDayLabel}</div>
                {/* Arrival window = start + 2h (owner rule) — never the
                    job-duration end_label the scheduler blocked out. */}
                <div>{formatSelectedSlotTime(selectedSlot)}</div>
                <div style={{ marginTop: 6 }}>{address.line1}{address.line2 ? ` · ${address.line2}` : ''}, {address.city} {address.zip}</div>
              </div>
            </div>
            {secureCardUrl ? (
              <div data-glass="card" style={{
                position: 'relative',
                background: COLORS.white, border: `1px solid ${COLORS.slate200}`,
                borderRadius: 12, padding: 18, marginBottom: 20, textAlign: 'left',
              }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: COLORS.slate600, textTransform: 'uppercase', letterSpacing: '0.8px', marginBottom: 10 }}>
                  One last step
                </div>
                <div style={{ fontSize: 16, color: COLORS.slate600, lineHeight: 1.6, marginBottom: 14 }}>
                  <strong style={{ color: COLORS.glassNavy }}>Add a card on file to secure your visit.</strong>{' '}
                  Nothing is charged today — your card is only charged after your
                  service is completed.
                </div>
                <a
                  href={secureCardUrl}
                  // _top, not self (Codex #2771 r3): /book embeds in the
                  // marketing-site iframe under the embeddable helmet policy,
                  // but /secure/:token serves under strictHelmet and is
                  // refused inside a frame — the CTA must break out to the
                  // top window (a no-op when not embedded).
                  target="_top"
                  rel="noopener"
                  data-glass-accent=""
                  data-glass-size="primary"
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    minHeight: 48, padding: '0 20px', background: COLORS.glassNavy,
                    color: COLORS.white, border: `1px solid ${COLORS.glassNavy}`,
                    borderRadius: 8, fontWeight: 700, fontSize: 16, textDecoration: 'none',
                  }}
                >Secure my visit — $0 today</a>
              </div>
            ) : null}
            <p style={{ fontSize: 14, color: COLORS.slate400 }}>
              Need to change it? Text us at (941) 297-5749 or reply RESCHEDULE to the confirmation text.
            </p>
          </div>
        )}

        </>)}

      </div>
    </WavesShell>
  );
}
