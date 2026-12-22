/**
 * Public "pick a time" flow — ONE page behind two token routes:
 *
 *   /reschedule/:token  (flow="reschedule")  move a scheduled visit
 *   /reservice/:token   (flow="reservice")   book the FREE between-visit callback
 *
 * The two pages this replaces (ReschedulePage / ReservicePage) were the same
 * shape — load a token, render by state, pick a slot in the shared
 * SchedulePicker, POST it, show success — with a duplicated shell and two
 * different Waves AI search surfaces. They now share the shell, the
 * loader, the picker wiring, the SLOT_TAKEN / state-changed recovery and
 * the estimate's Ask Waves card; only the hero, the eligibility states, the
 * success card and the POST body differ per flow (owner ask 2026-09-04:
 * merge the two as their own PR). Endpoints, payload shapes and error codes
 * are unchanged — the public /:token contracts are untouched.
 *
 * Reschedule: linked from the appointment confirmation / 72h / 24h reminder
 * texts and emails. Single visit only — a recurring plan's other visits
 * never move from here (the page says so). The pre-V2 layout that lived
 * behind ?classic=1 is gone (owner 2026-09-04).
 *
 * Re-service: the standing customer link (customers.reservice_token) an
 * active recurring / WaveGuard customer uses to book their free callback.
 * A lane that already has an open callback renders that visit's
 * /reschedule link instead of double-booking; the success card hands back
 * the NEW visit's /reschedule link.
 *
 * Styling: the estimate grammar (owner 2026-09-03) — WavesShell customer
 * variant, the FLOW column, estimate cards, DOC_EYEBROW. The
 * page mounts the glass scene unconditionally; the inline styles are the
 * base render the glass layer restyles.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { COLORS, FONTS } from '../theme-brand';
import { DOC_EYEBROW } from '../theme-doc';
import { estimateCard } from '../components/estimate/cardStyles';
import { WavesShell, CustomerColumn, PublicStateCard, BackToAccountButton } from '../components/brand';
import Icon from '../components/Icon';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import SchedulePicker, { sameSlot, rankBestTimes, SchedulePickerStyles } from '../components/booking/SchedulePicker';
import { etParts } from '../lib/timezone';
import VisitPrepPhotoForm from '../components/visit-prep/VisitPrepPhotoForm';
import {
  WAVES_SUPPORT_PHONE_DISPLAY,
  WAVES_SUPPORT_PHONE_TEL,
  WAVES_SUPPORT_SMS_TEL,
} from '../constants/business';
import { scrollBehavior } from '../lib/scrollMotion';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Inspection only — the ONE network call that resolves availability for a
// SUPPLIED address (Codex pre-push P1, 2026-09-24): the address gate's own
// resolve (InspectionAddressGate, a separate component) and the page's own
// refreshInspectionAvailability (reset / SLOT_TAKEN recovery) both call
// this exact function, so the request shape can never drift between them.
// Returns the raw fetch Response alongside the parsed body so each caller
// keeps its own status/error handling (the gate shows inline recovery UI;
// the page-level refresh just needs the availability payload).
// An inspection list answer (GET, or POST /availability, whose success has
// no `state`) with no list though nothing else applies: not a terminal state,
// not the address gate, and not the GET's own no-times answers
// (`service_area_unavailable`, `booking_unavailable`), which replace the
// calendar. Its slot build failed, so it refreshes nothing, and the caller
// keeps or clears its own times (pre-push P1s on 4e9d76bcb1 and 6db4e39ca7).
const listMissing = (body) => (body.state ?? 'ok') === 'ok' && !body.needs_address
  && !body.service_area_unavailable && !body.booking_unavailable && !body.availability;

// Inspection commit refusals that stay on the picker with an inline message,
// never the raw error code or a generic failure line. address_unresolved: the
// address didn't geocode at commit time (rare — usually caught earlier by the
// address gate). service_area_unavailable: the service-area check itself
// couldn't run — not a verdict, so they can retry rather than stop on the
// out-of-area card.
const INSPECTION_INLINE_REFUSALS = new Map([
  ['address_unresolved', "We couldn't verify that address. Please text or call us and we'll get you booked."],
  ['service_area_unavailable', "We couldn't confirm your service area just now. Please try again, or text or call us."],
]);

async function postInspectionAvailability(token, address, { signal } = {}) {
  const res = await fetch(`${API_BASE}/public/inspection/${token}/availability`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address }),
    signal,
  });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

// A Confirm that failed on our side: fixed words, never the server's own text. It does not say that nothing
// changed: an error after the save is possible. A refusal (4xx) keeps the server's words.
const CONFIRM_FAILED_MESSAGE = `Something went wrong on our end, so we can't confirm that time. Please call or text us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll set it up.`;
// A dead link (404) and a bare code ("not_found") are not words for a customer either.
const confirmErrorText = (status, serverWords) => (
  status >= 500 || status === 404 || !serverWords || /^[a-z]+(_[a-z]+)+$/.test(serverWords) ? CONFIRM_FAILED_MESSAGE : serverWords
);

const FONT_BODY = "'Inter', system-ui, sans-serif";
const S = {
  page: '#FAF8F3',
  soft: '#F8FCFE',
  softBorder: '#CFE7F5',
  text: '#04395E',
  body: '#3F4A65',
};

const PRIMARY_CTA = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '100%',
  minHeight: 48,
  padding: '0 20px',
  background: COLORS.glassNavy,
  color: COLORS.white,
  border: `1px solid ${COLORS.glassNavy}`,
  borderRadius: 10,
  fontFamily: FONTS.ui,
  fontWeight: 700,
  fontSize: 16,
  cursor: 'pointer',
  textDecoration: 'none',
};

const SOFT_NOTE = {
  background: S.soft, border: `1px solid ${S.softBorder}`, borderRadius: 10,
  padding: '10px 12px', fontSize: 14, color: S.body, lineHeight: 1.5,
};

// ───────────────────────────── shared shell ─────────────────────────────

function Page({ children }) {
  return (
    <WavesShell variant="customer" topBar="solid">
      <CustomerColumn column="flow" style={{ fontFamily: FONT_BODY, color: S.text }}>
        {children}
      </CustomerColumn>
    </WavesShell>
  );
}

function Card({ children, style, ...rest }) {
  return (
    <div data-glass="card" {...rest} style={estimateCard(style)}>
      {children}
    </div>
  );
}

function CardTitle({ children }) {
  return (
    <div data-gt="h3x" style={{ fontSize: 20, fontWeight: 700, fontFamily: FONTS.heading, marginBottom: 8 }}>
      {children}
    </div>
  );
}

function ContactRow() {
  return (
    <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
      <a href={WAVES_SUPPORT_SMS_TEL} data-glass-accent="" style={{ ...PRIMARY_CTA, flex: 1 }}>Text Waves</a>
      <a href={WAVES_SUPPORT_PHONE_TEL} data-glass="chip" style={{ ...PRIMARY_CTA, background: COLORS.white, color: COLORS.glassNavy, border: '1px solid #E7E2D7', flex: 1 }}>Call Waves</a>
    </div>
  );
}

// Dates are 'YYYY-MM-DD'; windows are 'HH:MM'. Format in place so the
// customer sees the appointment exactly as scheduled (ET wall-clock values).
function formatDateLabel(dateStr) {
  if (!dateStr) return '';
  try {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
    });
  } catch {
    return dateStr;
  }
}

// Short weekday for the inspection flow's "Book <Day> <window>" confirm
// button (a button has no room for formatDateLabel's full "Tuesday,
// September 29" — the day chip above it and the section date heading
// already carry that).
function shortDayLabel(dateStr) {
  if (!dateStr) return '';
  try {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', {
      weekday: 'short', timeZone: 'UTC',
    });
  } catch {
    return dateStr;
  }
}

// The fresh row for a held pick in a new availability's days (slotId when
// both carry one, else date + start time), stamped the way a tap stamps it —
// or null when that time is no longer offered.
function findSlotInDays(days, held) {
  for (const day of days || []) {
    if (day.date !== held.date) continue;
    const hit = (day.slots || []).find((sl) => (sl.slotId && held.slotId
      ? sl.slotId === held.slotId
      : sl.start_time === held.start_time));
    if (hit) return { ...hit, date: day.date, fullDate: day.fullDate };
  }
  return null;
}

function formatTimeLabel(hhmm) {
  if (!hhmm) return '';
  const [h, m] = String(hhmm).split(':').map(Number);
  if (Number.isNaN(h)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  return `${hour12}:${String(m || 0).padStart(2, '0')} ${suffix}`;
}

// The arrival window promised to the customer is 2 HOURS from the visit's
// window start (owner directive; matches the estimate SlotPicker and the
// window_start + 2h promise the late detector enforces). The API's
// windowStart/windowEnd echo the job-duration block that sizes scheduling —
// never show windowEnd as the arrival window.
const ARRIVAL_WINDOW_MINUTES = 120;

function arrivalEndHHMM(start) {
  const [h, m] = String(start || '').split(':').map(Number);
  if (Number.isNaN(h)) return null;
  const total = (h * 60 + (m || 0) + ARRIVAL_WINDOW_MINUTES) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function arrivalWindowLabel(start) {
  const s = formatTimeLabel(start);
  if (!s) return '';
  const e = formatTimeLabel(arrivalEndHHMM(start));
  return e ? `${s}–${e}` : s;
}

function SkeletonCard() {
  return (
    <Card>
      <div style={{ height: 18, width: '55%', background: S.page, borderRadius: 6, marginBottom: 12 }} />
      <div style={{ height: 14, width: '80%', background: S.page, borderRadius: 6, marginBottom: 8 }} />
      <div style={{ height: 14, width: '65%', background: S.page, borderRadius: 6 }} />
    </Card>
  );
}

function NotFoundCard({ title, body }) {
  return (
    <PublicStateCard state="not-found" title={title}>
      {body}
    </PublicStateCard>
  );
}

function LoadErrorCard({ title, onRetry }) {
  return (
    <PublicStateCard state="error" contact="row" title={title} onRetry={onRetry}>
      This looks temporary. Your link is still valid&mdash;try again in a moment, or text or call us.
    </PublicStateCard>
  );
}

function HelpCard({ children }) {
  return (
    <Card data-glass="soft" style={{ background: S.page }}>
      <div style={{ fontSize: 14, color: S.body, lineHeight: 1.55 }}>{children}</div>
      <ContactRow />
    </Card>
  );
}

async function retryFlowAvailability({
  flow, resolvedAddress, load, listRequest, refreshInspectionAvailability, onRecovered,
}) {
  if (flow !== 'inspection' || !resolvedAddress) {
    await load();
    onRecovered();
    return;
  }
  await listRequest(true, async (signal) => {
    try {
      const answer = await refreshInspectionAvailability({ signal });
      if (signal?.aborted || !answer) return;
      if (answer.availability || answer.state === 'out_of_area' || (answer.state && answer.state !== 'ok')) {
        onRecovered();
      }
    } catch { /* keep the recoverable retry card visible on transient failure */ }
  })();
}

function EmptyTimesCard({ aiFiltered, data, inspectionLike, isReservice, resolvedAddress, onRetry }) {
  // Inspection GET can answer state:'ok' with availability:null and
  // service_area_unavailable:true (the county lookup itself failed, not a
  // verdict either way — Codex pre-push P1, 2026-09-24). Same recoverable
  // wording InspectionAddressGate already uses for the POST version of this
  // failure, plus a retry action since there's no form to resubmit here.
  const locationReviewRequired = isReservice && !!data?.location_review_required;
  const serviceAreaUnavailable = inspectionLike && !!data?.service_area_unavailable;
  const hasHeldAddress = inspectionLike && Boolean(resolvedAddress);
  const availabilityFailed = !aiFiltered && (!inspectionLike || hasHeldAddress) && data?.availability === null && !data?.needs_address && !data?.booking_unavailable;
  if (locationReviewRequired) {
    return (
      <Card>
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
          We need to confirm your service address before we can schedule this re-service online. Text or call us and we&apos;ll take care of it.
        </div>
        <ContactRow />
      </Card>
    );
  }
  if (serviceAreaUnavailable || availabilityFailed) {
    return (
      <Card>
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginBottom: 12 }}>
          {serviceAreaUnavailable
            ? "We couldn't confirm your service area just now. Please try again in a moment, or text or call us."
            : "We couldn't load open times just now. Please try again in a moment, or text or call us."}
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-glass-accent=""
            data-glass-size="primary"
            onClick={onRetry}
            style={{ ...PRIMARY_CTA, width: 'auto', padding: '0 20px' }}
          >
            Try again
          </button>
        </div>
        <ContactRow />
      </Card>
    );
  }
  return (
    <Card>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        {aiFiltered
          ? 'No open times match that search — try another day, or show all open times above.'
          : "We don't have open times to offer online right now. Text or call us and we'll find a time that works."}
      </div>
      {aiFiltered ? null : <ContactRow />}
    </Card>
  );
}

// ───────────────────────────── Ask Waves card ─────────────────────────────
// The estimate's Ask Waves card (owner 2026-09-03: the estimate is the
// template; 2026-09-04: the reschedule marquee becomes this card). Same
// anatomy and `waves-ask-*` classes as the service report's card: eyebrow,
// heading, intro, input + button, stacked example rows. The answer here is
// the search's summary line, and while a search filters the calendar the
// status row carries the "Show all open times" reset — it is the state
// indicator, so it can't be dismissed away.

const ASK_PROMPTS = ['Tomorrow morning', 'This weekend', 'Next week', 'Saturday', 'Late afternoon'];

// The page's list request state when no search or reset runs (listRequest).
const NO_LIST_REQUEST = { controller: null, reset: false };

// busy: the page books a time. resetting: "Show all open times" runs; it
// brings the address on file, so no search may cancel it.
function AskCard({ onSearch, aiFiltered, onShowAll, closed, busy, resetting }) {
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState(null); // { text, isError }
  // No search starts while one runs, while the page books a time, or while
  // a reset runs.
  const off = asking || busy || resetting;
  // "Show all open times" may cancel a search, never a booking or its own
  // reset: a second tap would drop the first reset's answer, which may bring
  // the address on file (pre-push P1 on b4fc39b372).
  const showAllOff = busy || resetting;

  const ask = async (text) => {
    const q = String((text ?? question) || '').trim();
    if (!q || off) return;
    setAsking(true);
    setNotice(null);
    try {
      const res = await onSearch(q);
      setNotice(res?.summary ? { text: res.summary, isError: false } : null);
    } catch (err) {
      // A search the page cancelled (a change of address, a booking's
      // answer) ends quietly: it did not fail (pre-push P1 on a488a185ee).
      if (err?.name === 'AbortError') return;
      setNotice({ text: `I couldn't search right now. Text or call ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll find a time.`, isError: true });
    } finally {
      setAsking(false);
    }
  };

  // The page closed its search until a reload (see searchClosed).
  if (closed) return null;

  return (
    <section data-glass="card" className="waves-ask-card" data-schedule-ask="" aria-label="Waves AI — search for a day or time" style={estimateCard({ display: 'grid', gap: 12 })}>
      <div data-gt="eyebrow" className="waves-ask-eyebrow" style={{ ...DOC_EYEBROW, marginBottom: 0 }}>Waves AI</div>
      <h2 className="waves-ask-title" style={{ fontFamily: FONTS.serif, fontSize: 24, fontWeight: 500, lineHeight: 1.2, color: S.text, margin: 0 }}>
        Search for a day or time
      </h2>
      <p className="waves-ask-intro" style={{ margin: 0, fontSize: 16, color: S.body, lineHeight: 1.5 }}>
        Tell us when works — a day, a time of day, or both — and we&apos;ll show the openings that match.
      </p>
      <div className="waves-ask-form" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'center' }}>
        <input
          id="schedule-ask-input"
          name="schedule_ask_input"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              ask();
            }
          }}
          placeholder="Anything next Tuesday afternoon"
          maxLength={500}
          aria-label="Search for a service date or time"
          style={{ minHeight: 48, padding: '12px 16px', fontSize: 16, border: `1px solid ${S.softBorder}`, borderRadius: 10, background: '#fff', color: S.text, font: 'inherit', boxSizing: 'border-box', width: '100%' }}
        />
        <button
          data-glass-accent=""
          type="button"
          onClick={() => ask()}
          disabled={off || !question.trim()}
          style={{ minHeight: 48, padding: '0 20px', border: 0, borderRadius: 10, background: COLORS.yellow, color: S.text, font: 'inherit', fontSize: 16, fontWeight: 700, cursor: 'pointer' }}
        >
          {asking ? 'Checking…' : 'Search'}
        </button>
      </div>
      <div data-glass="soft" role="list" className="waves-ask-list" aria-label="Example searches" style={{ display: 'grid', padding: '0 14px', borderRadius: 10, background: S.soft, border: `1px solid ${S.softBorder}` }}>
        {ASK_PROMPTS.map((prompt, i) => (
          <div key={prompt} role="listitem">
            <button
              type="button"
              className="waves-ask-row"
              data-first={i === 0 ? '' : undefined}
              onClick={() => ask(prompt)}
              disabled={off}
              style={{
                display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', gap: 12,
                width: '100%', minHeight: 44, padding: '10px 0', border: 0,
                borderTop: i === 0 ? 0 : '1px solid rgba(4, 57, 94, 0.12)', borderRadius: 0,
                background: 'transparent', color: S.text, font: 'inherit', fontSize: 14, fontWeight: 500,
                lineHeight: 1.35, textAlign: 'left', cursor: off ? 'not-allowed' : 'pointer', opacity: off ? 0.65 : 1,
              }}
            >
              <span>{prompt}</span>
              <span aria-hidden="true" className="waves-ask-go" style={{ fontSize: 14, fontWeight: 600, color: S.body }}>Search ›</span>
            </button>
          </div>
        ))}
      </div>
      {(notice || aiFiltered) ? (
        <div role="status" data-glass="soft" style={{ ...SOFT_NOTE, display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <span>{notice ? notice.text : 'Showing the times that match your search.'}</span>
          {aiFiltered ? (
            // Off while a booking runs: the reset drops that booking's
            // answer, and a reset that then failed would leave the refused
            // time picked with no message (pre-push P1 on 6d7d98d317).
            <button
              type="button"
              onClick={onShowAll}
              disabled={showAllOff}
              style={{ border: 0, background: 'transparent', color: COLORS.glassNavy, font: 'inherit', fontSize: 14, fontWeight: 700, textDecoration: 'underline', cursor: showAllOff ? 'not-allowed' : 'pointer', opacity: showAllOff ? 0.65 : 1, whiteSpace: 'nowrap', padding: 0 }}
            >
              Show all open times
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss"
              style={{ border: 0, background: 'transparent', color: S.body, fontSize: 14, lineHeight: 1, padding: '2px 4px', cursor: 'pointer' }}
            >
              <Icon name="close" size={14} strokeWidth={2} />
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}

// ───────────────────────────── reschedule flow ─────────────────────────────

// Days `target` sits EARLIER than `current` (YYYY-MM-DD strings; UTC-noon
// parse). Mirrors the server's pullForwardDays — the server is authoritative,
// this only drives the pre-confirm warning copy.
function pullForwardDaysBetween(currentDate, targetDate) {
  const cur = new Date(`${String(currentDate || '').split('T')[0]}T12:00:00Z`).getTime();
  const tgt = new Date(`${String(targetDate || '').split('T')[0]}T12:00:00Z`).getTime();
  if (!Number.isFinite(cur) || !Number.isFinite(tgt)) return 0;
  return Math.round((cur - tgt) / 86400000);
}

// True when confirming this slot will re-anchor the whole recurring series
// (big pull-forward). Threshold comes from the server payload.
function slotReanchors(data, slotDate) {
  const threshold = data?.reanchorPullForwardDays;
  if (!threshold || !slotDate) return false;
  return pullForwardDaysBetween(data?.current?.date, slotDate) >= threshold;
}

// True when this date is one the server moves ALONE for a lawn rounds visit
// (payload.roundsOneOff, the size rule): within maxDays of the visit's regular
// date and inside its round. The server is authoritative (shouldReanchor
// applies the same bounds); this only drives the copy and the scope pin.
function slotIsRoundsOneOff(data, slotDate) {
  const t = data?.roundsOneOff;
  const day = String(slotDate || '');
  if (!t || !day) return false;
  return day >= t.roundStart && day <= t.roundEnd
    && Math.abs(pullForwardDaysBetween(t.fromDate, day)) <= t.maxDays;
}

// The recurring-plan note under the hero. Collective anchoring (server gate
// GATE_COLLECTIVE_SERIES_ANCHOR via payload.collectiveAnchor — owner ruling
// 2026-07-30): every date move shifts the series, so one steady sentence
// replaces the legacy conditional pull-forward warning.
function recurringNoteCopy(data, selectedSlot) {
  const slotDate = selectedSlot ? String(selectedSlot.date) : null;
  const sameDay = slotDate === String(data?.current?.date || '');
  const collective = !!data?.collectiveAnchor;
  // Lawn rounds size rule (payload.roundsOneOff): a short move inside the round shifts nothing.
  const oneOff = slotIsRoundsOneOff(data, slotDate);
  const changesSeries = collective ? !sameDay && !oneOff : slotReanchors(data, slotDate);
  if (data?.futurePlacementDays === 3 && changesSeries) {
    return 'Your selected appointment will be confirmed. Later visits will follow the new schedule, with each day and time arranged within 3 days of its due date. Existing appointment commitments will be reviewed separately.';
  }
  if (!collective) {
    return changesSeries
      ? 'This time is far enough ahead of your current date that your following visits will shift to match it — your regular schedule follows the new date.'
      : 'Only this visit will move — the rest of your regular service schedule stays the same.';
  }
  // A same-date selection is a time-only move — the server's shouldReanchor
  // never shifts the series for it, so the note must not promise a shift the
  // commit won't perform (codex P1).
  if (sameDay) return "Only this visit will move — a same-day time change doesn't shift the rest of your plan.";
  if (oneOff) return 'Only this visit will move — the rest of your regular service schedule stays the same.';
  // "Re-anchors around the new date", not "shifts by the same amount":
  // month-based patterns re-derive the ordinal/weekday from the new
  // anchor (first-Thursday → first-Sunday), so sibling deltas differ from
  // the anchor's (codex P1) — the promise must describe re-anchoring.
  return 'This visit is part of your regular plan — moving it to a different day re-anchors your later visits around the new date, so your schedule always follows your last treatment.';
}

// The next plan visit's new date for a picked slot (payload.nextVisit, server
// gate GATE_RESCHEDULE_NEXT_VISIT_DATE). Null when the server named none for
// this date or the date does not change.
function nextVisitShiftFor(data, slotDate) {
  const from = data?.nextVisit?.currentDate;
  const to = data?.nextVisit?.byDate?.[String(slotDate || '')];
  return from && to && from !== to ? { from, to } : null;
}

// A search or a slot-taken refresh replaces the day list, and its response
// is the server's current answer for those days: take its next-visit dates
// and its move limit whole, and show none when it sends none (the next visit
// stopped being movable; the limit stopped applying).
// `prev`: the page data being refreshed. A search whose limit needs no
// whole-range list sends `moveLimit` without `noTimeSoon`; the value the
// first load set then stays. No `moveLimit` at all clears the line.
function withNextVisit(body, prev) {
  const sent = body?.moveLimit || null;
  const moveLimit = sent && sent.noTimeSoon === undefined
    ? { ...sent, noTimeSoon: Boolean(prev?.moveLimit?.noTimeSoon) }
    : sent;
  return { nextVisit: body?.nextVisit || null, moveLimit };
}

function shortDateLabel(dateStr) {
  try {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
    });
  } catch {
    return dateStr;
  }
}

function NextVisitNote({ shift, futurePlacementDays }) {
  return (
    <div data-glass="soft" data-testid="next-visit-note" style={{
      background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 10,
      padding: '10px 12px', fontSize: 14, color: '#9A3412', lineHeight: 1.5,
    }}>
      Your next visit moves too. It is on {shortDateLabel(shift.from)} now and will be due
      {futurePlacementDays === 3 ? ' around ' : ' on '}{shortDateLabel(shift.to)}.
    </div>
  );
}

function ReanchorNote({ futurePlacementDays }) {
  return (
    <div data-glass="soft" style={{
      background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 10,
      padding: '10px 12px', fontSize: 14, color: '#9A3412', lineHeight: 1.5,
    }}>
      {futurePlacementDays === 3
        ? 'Your selected appointment will be confirmed. We’ll arrange later visits within 3 days of their new due dates.'
        : 'Heads up — moving this far up shifts your whole plan: your following visits will move to match the new date, keeping your regular schedule.'}
    </div>
  );
}

// ── "Moved for weather" banner ──────────────────────────────────────────
// Renders only when the GET payload carries `weatherMove` (server gate
// GATE_RAINOUT_MOVE_BANNER + the visit still sits on a recent rain-out
// move). Status badge, heading, then matched Was/Now rows — the design spec
// is the owner-approved mock from the 2026-07-30 session. Weather chips are
// the rain blue on BOTH rows (owner call: one weather color, sun icon only
// signals the dry side). The non-weather Quick Move reasons (running late,
// equipment trouble, emergency, no-show) reuse the same banner with a
// "Schedule update" badge, an operational heading, and no chips (the server
// never fetches chances for them).

const WEATHER_MOVE_BLUE = '#0369A1';

const WEATHER_MOVE_LEADS = {
  weather_rain: 'rain moved your',
  weather_lightning: 'thunderstorms and lightning moved your',
  weather_flood: 'flood risk moved your',
  weather_tropical: 'the tropical storm moved your',
  weather_hurricane: 'the hurricane moved your',
  weather_wind: 'high winds moved your',
  weather_heat: 'extreme heat moved your',
};

// The bonding explainer is a RAIN story about exterior liquid PEST sprays —
// the one service family whose products the owner-approved copy (liquid,
// microencapsulated) actually describes. FAIL CLOSED (codex r5): a positive
// allowlist, because a denylist kept letting non-spray work through (rodent
// exclusion, bed-bug heat/steam, lawn fertilizers). Interior/granular/
// termite/WDO/inspection/bait still carve out overlaps like "Interior Pest"
// — same exemption set as the SMS efficacy clause in services/rain-out.js.
// Mosquito is deliberately NOT listed: those visits can be Bti tablets,
// stations, or IGR/larval work (protocols.json), not barrier sprays.
// Cleanouts pass the \bpest\b allowlist by name but run on gel bait,
// vacuuming, and point-source IGR (roach cleanout protocol) — exempted.
// Widening the allowlist to another service family is an owner call.
const WHY_MOVE_LIQUID_SPRAY_SERVICE = /\bpest\b|waveguard/i;
const WHY_MOVE_EXEMPT_SERVICE = /interior|granular|termite|wdo|inspection|bait|cleanout|roach|setup|rodent|appointment/i;

function showsWhyMove(move, serviceType) {
  const st = String(serviceType || '');
  return move?.reasonCode === 'weather_rain'
    && WHY_MOVE_LIQUID_SPRAY_SERVICE.test(st)
    && !WHY_MOVE_EXEMPT_SERVICE.test(st);
}

function WeatherMoveRow({ label, date, windowStart, isNow }) {
  return (
    <div data-glass="soft" style={{
      display: 'flex', alignItems: 'center', gap: 12,
      background: isNow ? S.soft : S.page,
      border: `1px solid ${isNow ? S.softBorder : '#E7E2D7'}`,
      borderRadius: 10, padding: 14, marginTop: isNow ? 8 : 16,
    }}>
      <span style={{
        fontSize: 14, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.06em',
        width: 44, flexShrink: 0, color: isNow ? '#0E7490' : S.body,
      }}>
        {label}
      </span>
      <span style={{
        flex: 1, fontSize: 16, fontWeight: 600, lineHeight: 1.3,
        color: isNow ? S.text : S.body,
        ...(isNow ? {} : { textDecoration: 'line-through', textDecorationColor: '#E7E2D7' }),
      }}>
        {formatDateLabel(date)}
        {windowStart ? (
          <small style={{ display: 'block', fontSize: 14, fontWeight: 500, color: S.body }}>
            Arrival {arrivalWindowLabel(windowStart)}
          </small>
        ) : null}
      </span>
    </div>
  );
}

// Non-weather Quick Move reasons: no "dry/better window" claim, just the
// honest operational story ahead of the was/now rows. Date-neutral on
// purpose — this banner can be opened up to 14 days after the move
// (WEATHER_MOVE_MAX_AGE_DAYS), so "today" would misdate the story; the
// SMS keeps "today" because it goes out in the moment. The was/now rows
// right below carry the actual dates.
const SCHEDULE_MOVE_LEADS = {
  running_late: 'our schedule ran behind',
  equipment_issue: 'an equipment issue came up',
  tech_emergency: 'your technician is unavailable',
  customer_noshow: 'we missed you',
  gate_locked: "we couldn't access your gate",
  // Custom Quick Move: the dispatcher's specific reason lives only in the
  // SMS itself — the banner keeps a generic honest lead (the was/now rows
  // below carry the facts).
  custom: 'our schedule changed',
};

// Mirrors server appointment-reminders.js ADMIN_PAREN_RE so customer-facing
// descriptions like "WDO Inspection (Termite Letter)" stay intact while admin
// cadence/term suffixes like "(Monthly)" or "(1-Year Term)" are stripped.
const ADMIN_SERVICE_PAREN_RE = /\s*\((?:[A-Z][a-z]+(?:-[A-Z][a-z]+)?|Every \d+ \w+|\d+-Year Term)\)/g;

function weatherMoveServiceLabel(serviceType) {
  const cleaned = String(serviceType || '')
    .replace(ADMIN_SERVICE_PAREN_RE, '')
    .replace(/\s+[—–]\s+[^&,]+?(?=\s+&\s+|,\s+|\s*$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || 'service';
}

function weatherMoveHeading({ move, firstName, serviceType }) {
  const hi = firstName ? `Hi ${firstName} — ` : '';
  const svc = weatherMoveServiceLabel(serviceType);
  if (SCHEDULE_MOVE_LEADS[move.reasonCode]) {
    return `${hi}${SCHEDULE_MOVE_LEADS[move.reasonCode]}, so we moved your ${svc} to a new window.`;
  }
  const lead = WEATHER_MOVE_LEADS[move.reasonCode] || 'weather moved your';
  return `${hi}${lead} ${svc} to a new window.`;
}

function WeatherMoveBanner({ move, serviceType }) {
  if (!move) return null;
  return (
    <Card style={{ borderTop: `3px solid ${WEATHER_MOVE_BLUE}` }}>
      <WeatherMoveRow label="Was" date={move.from?.date} windowStart={move.from?.windowStart} isNow={false} />
      <WeatherMoveRow label="Now" date={move.to?.date} windowStart={move.to?.windowStart} isNow />

      {showsWhyMove(move, serviceType) ? (
        <details data-glass="soft" style={{
          marginTop: 12, background: S.soft, border: `1px solid ${S.softBorder}`, borderRadius: 10,
        }}>
          <summary style={{
            listStyle: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8,
            padding: 14, fontSize: 16, fontWeight: 600, color: S.text,
          }}>
            Why the move?
            <Icon name="chevronDown" size={16} style={{ marginLeft: 'auto', color: S.body }} />
          </summary>
          <div style={{ padding: '0 14px 14px', fontSize: 14, color: S.body, lineHeight: 1.5 }}>
            Our liquid treatments need a dry surface and a few hours to bond after
            application. Rain during or right after a visit can wash product away before it
            binds — which means weaker protection for your home. Once a treatment has dried
            and bonded, rain matters much less: select formulations we use are
            microencapsulated — the active ingredient rides in microscopic capsules that
            lock onto treated surfaces and release gradually — adding residual staying power
            against everyday Southwest Florida rain. No application is weatherproof, though,
            which is exactly why we re-time visits around heavy rain — always at no charge
            to you.
          </div>
        </details>
      ) : null}
    </Card>
  );
}

const INELIGIBLE_COPY = {
  completed: 'This visit is already complete, so there is nothing to reschedule.',
  cancelled: 'This appointment was cancelled. Text or call us and we\'ll get you back on the calendar.',
  in_progress: 'Your technician is already on the way for this visit, so it can\'t be moved online.',
  past: 'This visit\'s scheduled time has passed, so it can\'t be moved online.',
  not_available: 'This appointment can\'t be rescheduled online.',
  // C4: the account behind this token is no longer active — a cancelled
  // customer's surviving visits are handled by the office, not self-serve.
  account_inactive: 'This account isn\'t active anymore, so this visit can\'t be moved online.',
  // Self-serve notice window (owner ruling 2026-09-23): this visit starts
  // too soon to move online.
  self_serve_notice: 'This visit is coming up too soon to move online.',
};

// First visit, third online move (owner 2026-10-09, GATE_RESCHEDULE_MOVE_LIMITS):
// the office sets the time. Its own title and body: nothing went wrong.
const MOVE_LIMIT_COPY = 'This visit has been moved a couple of times online, so our team will set the next time with you. Text or call and we\'ll get it sorted.';

// "None of these work": the customer's words go to the office. It never changes the visit.
const REQUEST_FAILED = `We couldn't send that just now. Please text or call us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll help.`;
function RequestCard({ token }) {
  const [message, setMessage] = useState('');
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState(null);
  const send = async () => {
    setStatus('sending');
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/public/reschedule/${token}/request`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: message.trim() }),
      });
      if (res.ok) { setStatus('sent'); return; }
      const body = await res.json().catch(() => ({}));
      setError(res.status >= 500 || res.status === 404 ? REQUEST_FAILED : body.error || REQUEST_FAILED);
    } catch {
      setError(REQUEST_FAILED);
    }
    setStatus('idle');
  };
  if (status === 'sent') {
    return (
      <Card>
        <div role="status" style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
          <strong style={{ color: S.text }}>We got your message.</strong> Our team will call or text you. Your visit has not changed.
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <label htmlFor="reschedule-request" style={{ display: 'block', fontSize: 18, fontWeight: 600, color: S.text, marginBottom: 6 }}>None of these work?</label>
      <div id="reschedule-request-help" style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginBottom: 12 }}>
        Tell us what you need, such as a later week or a pause. Our team will call or text you. This does not change your visit.
      </div>
      <textarea
        id="reschedule-request"
        aria-describedby="reschedule-request-help"
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        maxLength={500}
        rows={3}
        style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', border: '1px solid #E7E2D7', borderRadius: 10, padding: '10px 12px', font: 'inherit', fontSize: 16, color: S.text, background: '#fff' }}
      />
      {error ? <div role="alert" style={{ marginTop: 8, fontSize: 16, color: '#B42318', lineHeight: 1.5 }}>{error}</div> : null}
      <button
        type="button"
        data-glass="chip"
        onClick={send}
        disabled={!message.trim() || status === 'sending'}
        style={{ ...PRIMARY_CTA, background: COLORS.white, color: COLORS.glassNavy, border: '1px solid #E7E2D7', width: 'auto', padding: '0 20px', marginTop: 12 }}
      >
        {status === 'sending' ? 'Sending…' : 'Send to our team'}
      </button>
    </Card>
  );
}

function IneligibleCard({ data }) {
  const reasonCopy = INELIGIBLE_COPY[data?.reason] || INELIGIBLE_COPY.not_available;
  if (data?.reason === 'move_limit') {
    return (
      <Card>
        <CardTitle>{data?.customerFirstName ? `Hi ${data.customerFirstName} — ` : ''}let&apos;s find a time that works</CardTitle>
        <div data-testid="move-limit-card" style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>{MOVE_LIMIT_COPY}</div>
        <ContactRow />
      </Card>
    );
  }
  return (
    <Card>
      <CardTitle>{data?.customerFirstName ? `Hi ${data.customerFirstName} — ` : ''}we can&apos;t move this one online</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        {reasonCopy} Need a hand? Text or call and our team will help.
      </div>
      <ContactRow />
    </Card>
  );
}

// Hero: badge → eyebrow → serif title → meta line (the estimate / contract /
// prep header order), floating on the scene. When the payload carries a
// weather move the banner story IS the greeting (owner ask 2026-07-30): the
// badge + move heading lead, the was/now card follows, and the hero below
// reframes as the optional "different time?" ask — the moved-to slot is
// already confirmed.
// Customer move limits (payload.moveLimit, server gate
// GATE_RESCHEDULE_MOVE_LIMITS). laterByOffice: later days are held back for
// this visit and the office arranges them. noTimeSoon: nothing is open in the
// next 7 days. Each line hands off to the office; the picker below stays
// usable. No date is named: the server sends none.
function MoveLimitNote({ moveLimit }) {
  if (!moveLimit?.laterByOffice && !moveLimit?.noTimeSoon) return null;
  return (
    // 16px: these lines are guidance the customer acts on, not fine print.
    <div data-glass="soft" data-testid="move-limit-note" style={{ ...SOFT_NOTE, fontSize: 16, lineHeight: 1.55, marginTop: 14 }}>
      {moveLimit.noTimeSoon ? (
        <div>Nothing is open in the next 7 days. If you need a sooner visit, text or call the office and we&apos;ll find a time.</div>
      ) : null}
      {moveLimit.laterByOffice ? (
        <div style={moveLimit.noTimeSoon ? { marginTop: 8 } : undefined}>
          Need a later date than the ones shown? Text or call us and we&apos;ll find a time.
        </div>
      ) : null}
      <ContactRow />
    </div>
  );
}

// ── Quick Move "let the customer pick a day" (owner 2026-11-01) ─────────
// payload.customerPick: the office or a technician handed this visit to the
// customer. It has no time until they pick one here, by the pick-by time, or
// Auto-Dispatch books it overnight. The hero asks for the pick, a card lists
// up to 6 route-fit times, and the full picker waits behind "See all open
// times". payload.autoPlacedFromPick: nobody picked and Auto-Dispatch booked
// it; the hero says so above the usual page. New copy uses the service name
// exactly as stored (owner ruling: never lower-cased).

const PICK_H2 = { margin: 0, fontFamily: FONTS.serif, fontSize: 26, fontWeight: 500, lineHeight: 1.15, color: S.text };
// NextVisitNote's orange, for the pick-by time that already passed.
const LATE_NOTE = {
  background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 10,
  padding: '10px 12px', fontSize: 14, color: '#9A3412', lineHeight: 1.5,
};
const NOTE_ROW = { marginTop: 14, display: 'flex', gap: 8, alignItems: 'flex-start' };
const PICK_CHIP_LIMIT = 6;
const MOVE_AGAIN_COPY = 'Use this same link if you need to move it again.';
const MOVE_AGAIN_STYLE = { fontSize: 16, color: S.body, lineHeight: 1.6, marginTop: 12 };
const WE_PICK_BUTTON = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', minHeight: 48,
  marginTop: 16, padding: '0 16px', borderRadius: 10, border: `1px solid ${S.softBorder}`,
  background: S.soft, color: S.text, font: 'inherit', fontSize: 16, fontWeight: 600,
  textAlign: 'center', cursor: 'pointer',
};
const SEE_ALL_BUTTON = {
  display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', minHeight: 44,
  marginTop: 8, padding: 0, border: 0, background: 'transparent', color: COLORS.glassNavy,
  font: 'inherit', fontSize: 14, fontWeight: 700, textDecoration: 'underline', cursor: 'pointer',
};
const BUSY = { opacity: 0.6, cursor: 'default' };

// "8 PM" / "11:15 AM": the pick-by instant's ET clock (the hand-off sets it 24
// hours after its text, on a quarter hour). Null when the instant is unreadable.
function pickByHourLabel(pickBy) {
  const at = new Date(pickBy);
  if (Number.isNaN(at.getTime())) return null;
  const { hour, minute } = etParts(at);
  return `${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function customerPickHeading(pick, name, service) {
  if (pick.deadlinePassed) return `Hi ${name} — you can still pick a time.`;
  const weatherLead = WEATHER_MOVE_LEADS[pick.reasonCode];
  if (weatherLead) return `Hi ${name} — ${weatherLead} ${service}. Pick a new time.`;
  const scheduleLead = SCHEDULE_MOVE_LEADS[pick.reasonCode];
  if (scheduleLead) return `Hi ${name} — ${scheduleLead}, so we need to move your ${service}. Pick a new time.`;
  // No reason on the hand-off row: no weather or schedule claim.
  return `Hi ${name} — we need to move your ${service}. Pick a new time.`;
}

function PickByNote({ pick }) {
  if (pick.deadlinePassed) {
    return (
      <div data-glass="soft" data-testid="pick-by-note" style={{ ...LATE_NOTE, ...NOTE_ROW }}>
        <Icon name="clock" size={16} style={{ marginTop: 2 }} />
        <span>The pick-by time passed at {pickByHourLabel(pick.pickBy) || pick.pickByLabel}. Overnight we’ll book the best open time for you and text you 3 days before.</span>
      </div>
    );
  }
  return (
    <div data-glass="soft" data-testid="pick-by-note" style={{ ...SOFT_NOTE, ...NOTE_ROW }}>
      <Icon name="clock" size={16} style={{ marginTop: 2, color: S.text }} />
      <span>
        <strong style={{ color: S.text }}>Pick by {pick.pickByLabel}.</strong> If we don’t hear from you, we’ll book the best open time on our route and text you 3 days before.
      </span>
    </div>
  );
}

// A "gate locked" hand-off: the moved text's portal nudge (rain-out.js
// GATE_ACCESS_CLAUSE) does not fit the 2-segment pick text, so the page the
// customer opens to pick carries it.
function GateAccessNote({ pick }) {
  if (pick.reasonCode !== 'gate_locked') return null;
  return (
    <div data-glass="soft" data-testid="gate-access-note" style={{ ...SOFT_NOTE, ...NOTE_ROW }}>
      <span>
        Add gate access for next time in <a href="/?tab=property" style={{ color: S.text, fontWeight: 600 }}>your portal</a>, so we can get in.
      </span>
    </div>
  );
}

// Replaces the reschedule hero while the visit waits for the customer's pick,
// before and after the pick-by time.
function CustomerPickHero({ data }) {
  const pick = data.customerPick;
  const service = data.service?.type || 'service';
  return (
    <div style={{ margin: '8px 2px 20px' }}>
      <div data-gt="eyebrow" style={DOC_EYEBROW}>
        {WEATHER_MOVE_LEADS[pick.reasonCode] ? 'Moved for weather' : 'Schedule update'}
      </div>
      <h2 style={PICK_H2}>{customerPickHeading(pick, data.customerFirstName || 'there', service)}</h2>
      <div data-testid="pick-intro" style={{ marginTop: 12, color: S.body, fontSize: 16, lineHeight: 1.55 }}>
        {pick.originalDate ? (
          <>
            Your <strong style={{ color: S.text }}>{service}</strong> visit was set
            for <strong style={{ color: S.text }}>{formatDateLabel(pick.originalDate)}</strong>.{' '}
          </>
        ) : null}
        {pick.deadlinePassed
          ? 'Nothing is booked yet, so any time below is still yours to take.'
          : 'Tap a time below to book it — it’s confirmed right away.'}
      </div>
      <PickByNote pick={pick} />
      <GateAccessNote pick={pick} />
      <MoveLimitNote moveLimit={data.moveLimit} />
    </div>
  );
}

// Nobody picked and Auto-Dispatch booked the visit: the hero says so, then the
// move as Was / Now rows (chips only when the payload carries chances).
// Nothing when the payload has no autoPlacedFromPick.
function AutoPlacedHero({ data }) {
  const placed = data.autoPlacedFromPick;
  if (!placed) return null;
  const heading = `Hi ${data.customerFirstName || 'there'} — we didn’t hear back, so we scheduled your ${data.service?.type || 'service'} for you.`;
  return (
    <>
      <div style={{ margin: '8px 2px 20px' }}>
        <div data-gt="eyebrow" style={DOC_EYEBROW}>Scheduled for you</div>
        <h2 style={PICK_H2}>{heading}</h2>
      </div>
      <Card data-testid="auto-placed-move">
        {placed.from?.date ? (
          <WeatherMoveRow label="Was" date={placed.from.date} windowStart={placed.from.windowStart} chance={placed.fromChance} isNow={false} />
        ) : null}
        <WeatherMoveRow label="Now" date={placed.to?.date} windowStart={placed.to?.windowStart} chance={placed.toChance} isNow />
      </Card>
    </>
  );
}

// "Times that fit our route": up to 6 ranked times shown in date order, each one
// tap to book; "you pick for me" books the best-ranked one; "See all open
// times" reveals the Ask card and the full picker below. The page's confirm()
// does every commit, so its errors and SLOT_TAKEN refresh apply unchanged.
// busy: a search or reset is running, so no time books until it lands.
function CustomerPickTimesCard({ ranked, submitting, busy, error, showError, onBook, onWePick, seeAllOpen, onSeeAll }) {
  const [tapped, setTapped] = useState(null);
  const chips = ranked.slice(0, PICK_CHIP_LIMIT)
    .sort((a, b) => a.day.date.localeCompare(b.day.date) || String(a.s.start_time).localeCompare(String(b.s.start_time)));
  const book = (key, pick, commit) => {
    setTapped(key);
    commit({ ...pick.s, date: pick.day.date, fullDate: pick.day.fullDate });
  };
  const busyLabel = (key, label) => (submitting && tapped === key ? 'Booking…' : label);
  return (
    <Card data-testid="customer-pick-times">
      <SchedulePickerStyles />
      <CardTitle>Times that fit our route</CardTitle>
      <div className="wpk-intro">These fit our route near you best — easiest for everyone. Tap one to book it.</div>
      {showError && error ? <div className="wpk-error" role="alert">{error}</div> : null}
      <div className="wpk-best-row">
        {chips.map((pick) => {
          const key = `${pick.day.date}|${pick.s.start_time}`;
          const arrival = arrivalWindowLabel(pick.s.start_time);
          return (
            <button
              type="button"
              data-glass="chip"
              className="wpk-best-chip"
              key={key}
              aria-label={`Book ${formatDateLabel(pick.day.date)}, arrival ${arrival}`}
              disabled={submitting || busy}
              onClick={() => book(key, pick, onBook)}
              style={submitting || busy ? BUSY : undefined}
            >
              <span>
                <span className="wpk-best-when">{formatDateLabel(pick.day.date)}</span>
                <span className="wpk-best-why">Arrival {arrival}</span>
              </span>
              <span className="wpk-best-go">{busyLabel(key, `Book ${'→'}`)}</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        data-glass="chip"
        disabled={submitting || busy}
        onClick={() => book('we-pick', ranked[0], onWePick)}
        style={submitting || busy ? { ...WE_PICK_BUTTON, ...BUSY } : WE_PICK_BUTTON}
      >
        {busyLabel('we-pick', 'Any of these work — you pick for me')}
      </button>
      {seeAllOpen ? null : (
        <button type="button" onClick={onSeeAll} style={SEE_ALL_BUTTON}>See all open times</button>
      )}
    </Card>
  );
}

// The waiting page's view: the ranked times its card lists, and whether the full
// picker shows (after "See all open times", or at once when there is no time to
// list, so EmptyTimesCard shows as on any page). Null for every other page.
function customerPickView(flow, data, seeAll) {
  if (flow !== 'reschedule' || !data?.customerPick) return null;
  const ranked = rankBestTimes(data.availability?.slots, data.availability?.days);
  return { ranked, showPicker: seeAll || ranked.length === 0 };
}

// The reschedule hero's story. An Auto-Dispatch booking after a hand-off is the
// newer one, so it leads over a weather move; either way the hero below
// reframes, because the visit already has its time.
function rescheduleHeroStory(data) {
  const placed = data.autoPlacedFromPick || null;
  const move = placed ? null : data.weatherMove;
  return { move, reframed: !!(move || placed) };
}

// "Our best times for you": hidden while an AI search narrows the calendar
// (except on the re-service flow, whose search response carries the ranked
// strip over the searched window) and on a page waiting for the customer's
// pick, whose times card already lists the ranked times.
function pickerRankedSlots(availability, aiFiltered, pickView, flow) {
  if (pickView || (aiFiltered && flow !== 'reservice')) return null;
  return availability?.slots;
}

// Renders the page's picker block (children) unchanged when there is no view.
function CustomerPickGate({ view, cardProps, children }) {
  if (!view) return children;
  return (
    <>
      {view.ranked.length ? <CustomerPickTimesCard ranked={view.ranked} {...cardProps} /> : null}
      {view.showPicker ? children : null}
    </>
  );
}

function RescheduleHero({ data, selectedSlot }) {
  // Quick Move customer pick: a visit waiting for the pick gets its own hero.
  if (data.customerPick) return <CustomerPickHero data={data} />;
  const current = data?.current || {};
  const { move, reframed } = rescheduleHeroStory(data);
  return (
    <>
      <AutoPlacedHero data={data} />
      {move ? (
        <div style={{ margin: '8px 2px 20px' }}>
          {/* The move's classification stays, as the eyebrow (no chip —
              owner 2026-09-04): a schedule move must never read as weather. */}
          <div data-gt="eyebrow" style={DOC_EYEBROW}>
            {SCHEDULE_MOVE_LEADS[move.reasonCode] ? 'Schedule update' : 'Moved for weather'}
          </div>
          {/* h2, not h1: the glass type ramp sizes headings by tag, and the
              owner sized the weather flow one step down (2026-07-30). */}
          <h2 style={{ margin: 0, fontFamily: FONTS.serif, fontSize: 26, fontWeight: 500, lineHeight: 1.15, color: S.text }}>
            {weatherMoveHeading({ move, firstName: data.customerFirstName, serviceType: data.service?.type })}
          </h2>
        </div>
      ) : null}
      <WeatherMoveBanner move={move} serviceType={data.service?.type} />
      <div style={{ margin: '8px 2px 20px' }}>
        {reframed ? (
          <h2 style={{ margin: 0, fontFamily: FONTS.serif, fontSize: 26, fontWeight: 500, lineHeight: 1.15, color: S.text }}>
            Want a different time instead?
          </h2>
        ) : (
          <>
            <div data-gt="eyebrow" style={DOC_EYEBROW}>Reschedule</div>
            <h1 style={{ margin: 0, fontFamily: FONTS.serif, fontSize: 'clamp(30px, 5vw, 40px)', fontWeight: 500, lineHeight: 1.1, color: S.text }}>
              Hey {data.customerFirstName || 'there'}, {data.missed ? 'looks like we missed each other' : "let's pick a new time"}
            </h1>
          </>
        )}
        <div style={{ marginTop: 12, color: S.body, fontSize: 16, lineHeight: 1.55 }}>
          {reframed ? (
            <>
              Your new time is confirmed — nothing else to do. Or pick any
              open time below and we&apos;ll move it again.
            </>
          ) : data.missed ? (
            <>
              Your <strong style={{ color: S.text }}>{data.service?.type || 'service'}</strong> visit was set
              for <strong style={{ color: S.text }}>{formatDateLabel(current.date)}</strong> — pick a new time below
              and we&apos;ll get you taken care of.
            </>
          ) : (
            <>
              Your <strong style={{ color: S.text }}>{data.service?.type || 'service'}</strong> visit is currently
              scheduled for <strong style={{ color: S.text }}>{formatDateLabel(current.date)}</strong>
              {current.windowStart ? <>, arrival window <strong style={{ color: S.text }}>{arrivalWindowLabel(current.windowStart)}</strong></> : null}.
            </>
          )}
        </div>
        {data.isRecurring ? (
          <div data-glass="soft" style={{ ...SOFT_NOTE, marginTop: 14 }}>
            {recurringNoteCopy(data, selectedSlot)}
          </div>
        ) : null}
        <MoveLimitNote moveLimit={data.moveLimit} />
      </div>
    </>
  );
}

// A pick for a visit that was waiting for one (payload.customerPick) adds how to
// move it again; "you pick for me" (result.wePicked) says we chose the time.
function RescheduleSuccessCard({ result, service, waitingPick = false }) {
  if (result.wePicked) return <WePickedSuccessCard result={result} />;
  return (
    <Card>
      <CardTitle>You&apos;re all set</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        Your {service?.type || 'service'} visit is now scheduled for{' '}
        <strong style={{ color: S.text }}>{formatDateLabel(result.newDate)}</strong>, arrival window{' '}
        <strong style={{ color: S.text }}>{arrivalWindowLabel(result.window?.start) || result.startLabel}</strong>.
        {result.seriesShifted ? (result.futurePlacementDays === 3
          ? ' We’ll arrange later visits within 3 days of their new due dates. Existing appointment commitments stay unchanged until our team reviews them with you.'
          : ' We also shifted your upcoming visits to follow the new date — your regular schedule now runs from this one.') : ''}
        {' '}We&apos;ll text you a confirmation shortly.
      </div>
      {waitingPick ? <div style={MOVE_AGAIN_STYLE}>{MOVE_AGAIN_COPY}</div> : null}
    </Card>
  );
}

function WePickedSuccessCard({ result }) {
  return (
    <Card>
      <CardTitle>You’re all set</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        We picked <strong style={{ color: S.text }}>{formatDateLabel(result.newDate)}</strong>, arrival
        window <strong style={{ color: S.text }}>{arrivalWindowLabel(result.window?.start) || result.startLabel}</strong>.
        {' '}It’s the best fit on our route near you. We’ll text you a confirmation shortly.
      </div>
      <div style={MOVE_AGAIN_STYLE}>{MOVE_AGAIN_COPY}</div>
    </Card>
  );
}

// ───────────────────────────── re-service flow ─────────────────────────────

function NotEligibleCard({ data }) {
  return (
    <Card>
      <CardTitle>{data?.customerFirstName ? `Hi ${data.customerFirstName} — ` : ''}let&apos;s get you taken care of</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        {data?.check_failed ? (
          <>We couldn&apos;t check your plan just now. Text or call us and we&apos;ll get your visit booked.</>
        ) : (
          <>
            Free re-service visits come with an active recurring plan, and we don&apos;t
            show one on your account right now. Text or call us and we&apos;ll figure
            out the fastest way to help.
          </>
        )}
      </div>
      <ContactRow />
    </Card>
  );
}

// A lane that already has an open callback: show the visit and hand over its
// reschedule link — the tie-in that replaces double-booking.
function AlreadyBookedCard({ lane }) {
  const booked = lane.alreadyBooked || {};
  return (
    <Card>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        Your <strong style={{ color: S.text }}>{booked.serviceType || lane.label}</strong> visit is
        set for <strong style={{ color: S.text }}>{formatDateLabel(booked.date)}</strong>
        {booked.windowStart ? <>, arrival window <strong style={{ color: S.text }}>{arrivalWindowLabel(booked.windowStart)}</strong></> : null}.
        {' '}No need to book another — one free re-service at a time keeps your tech focused on fixing it.
      </div>
      {booked.rescheduleUrl ? (
        <a href={booked.rescheduleUrl} data-glass-accent="" style={{ ...PRIMARY_CTA, marginTop: 14 }}>
          Need a different time? Move that visit
        </a>
      ) : null}
    </Card>
  );
}

// Posts VisitPrepPhotoForm's FormData to the re-service photo route for the
// visit just booked. Same error shape as AppointmentPage's
// submitVisitPrepPhotos so the form maps it the same way.
async function submitReservicePhotos(token, visitId, formData) {
  const res = await fetch(`${API_BASE}/public/reservice/${token}/visits/${visitId}/photos`, {
    method: 'POST',
    body: formData,
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok && body?.ok) return body;
  const err = new Error(body?.error || "We couldn't send that just now.");
  err.status = res.status;
  err.code = body?.code || null;
  throw err;
}

// GATE_RESERVICE_FOLD_LINK: the pick landed within 14 days before the customer's own plan visit, so that visit moved up
// and no re-service was booked. No photo offer (there is no re-service visit to attach photos to).
function ReserviceFoldCard({ result }) {
  return (
    <Card>
      <CardTitle>You&apos;re all set</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        Your regular <strong style={{ color: S.text }}>{result.lane === 'lawn' ? 'lawn' : 'pest'}</strong> visit was coming up
        soon, so we moved it up to <strong style={{ color: S.text }}>{formatDateLabel(result.date)}</strong>, arrival window{' '}
        <strong style={{ color: S.text }}>{arrivalWindowLabel(result.window?.start) || result.startLabel}</strong>.
        {' '}Your tech will take care of what you told us then, so there&apos;s no extra visit.
        {' '}We&apos;ll text you a confirmation shortly.
      </div>
      {result.rescheduleUrl ? (
        <a href={result.rescheduleUrl} data-glass-accent="" style={{ ...PRIMARY_CTA, marginTop: 16 }}>
          Need a different time? Reschedule it
        </a>
      ) : null}
    </Card>
  );
}

function ReserviceSuccessCard({ result }) {
  const { token } = useParams();
  const prepPhotos = result.prepPhotos;
  if (result.reserviceFold) return <ReserviceFoldCard result={result} />;
  return (
    <>
      <Card>
        <CardTitle>You&apos;re all set</CardTitle>
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
          Your free <strong style={{ color: S.text }}>{result.serviceType || 're-service'}</strong> visit is
          scheduled for <strong style={{ color: S.text }}>{formatDateLabel(result.date)}</strong>, arrival window{' '}
          <strong style={{ color: S.text }}>{arrivalWindowLabel(result.window?.start) || result.startLabel}</strong>.
          {' '}We&apos;ll text you a confirmation shortly.
        </div>
        {result.rescheduleUrl ? (
          <a href={result.rescheduleUrl} data-glass-accent="" style={{ ...PRIMARY_CTA, marginTop: 16 }}>
            Need a different time? Reschedule it
          </a>
        ) : null}
      </Card>
      {/* Key absent (GATE_VISIT_PREP_PHOTOS off or visit ineligible) renders
          nothing — the success card is unchanged. Photos are optional. */}
      {prepPhotos?.visitId ? (
        <Card data-testid="reservice-photos-card">
          <VisitPrepPhotoForm
            photosRemaining={prepPhotos.photosRemaining}
            onSubmit={(formData) => submitReservicePhotos(token, prepPhotos.visitId, formData)}
          />
        </Card>
      ) : null}
    </>
  );
}

function ReserviceCoveredView({ data }) {
  return (
    <>
      <Card>
        <CardTitle>{data.customerFirstName ? `Hi ${data.customerFirstName} — ` : ''}you&apos;re covered</CardTitle>
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
          We already have your free re-service on the calendar.
        </div>
      </Card>
      {(data.lanes || []).filter((l) => l.alreadyBooked).map((lane) => (
        <AlreadyBookedCard key={lane.key} lane={lane} />
      ))}
      <HelpCard>Something new going on? Text or call {WAVES_SUPPORT_PHONE_DISPLAY} and our team will help.</HelpCard>
    </>
  );
}

// Hero (eyebrow → title → intro) plus the "what needs another look"
// card: the lane choice when more than one plan family is bookable, the
// one-tap pest chips, and the required details line the tech preps from.
// A customer whose only plan is lawn reads about lawns.
const RESERVICE_COPY = {
  pest: { heading: 'pests back', covered: 'Breakthrough activity', example: 'Ants are back along the kitchen window' },
  lawn: { heading: 'lawn trouble', covered: 'A lawn problem', example: 'Brown patches are spreading by the driveway' },
};
const reserviceCopyFor = (lanes = []) => RESERVICE_COPY[lanes.length && lanes.every((l) => l.key === 'lawn') ? 'lawn' : 'pest'];

function ReserviceHero({
  data, bookableLanes, selectedLane, onSelectLane, details, onDetails,
  selectedPests, onTogglePest, submitting = false,
}) {
  const pestChoices = data?.pestChoices?.[selectedLane] || null;
  const copy = reserviceCopyFor(data?.lanes);
  return (
    <>
      <div style={{ margin: '8px 2px 20px' }}>
        {/* No status badge here (owner 2026-09-04: drop "Free with your plan") —
            the intro line already carries the no-charge promise. */}
        <div data-gt="eyebrow" style={DOC_EYEBROW}>Re-service</div>
        <h1 style={{ margin: 0, fontFamily: FONTS.serif, fontSize: 'clamp(30px, 5vw, 40px)', fontWeight: 500, lineHeight: 1.1, color: S.text }}>
          {data?.customerFirstName ? `Hi ${data.customerFirstName} — ` : ''}{copy.heading} between visits?
        </h1>
        <div style={{ marginTop: 12, color: S.body, fontSize: 16, lineHeight: 1.55 }}>
          {data?.location_review_required ? (
            <>Your re-service is covered at <strong style={{ color: S.text }}>no charge</strong>. We need to confirm the service address before we can schedule it.</>
          ) : (
            <>{copy.covered} between regular visits is covered — pick a time below and we&apos;ll send a tech back out at <strong style={{ color: S.text }}>no charge</strong>.</>
          )}
        </div>
      </div>
      <Card>
        {bookableLanes.length > 1 ? (
          <div style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>What needs another look?</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {bookableLanes.map((lane) => {
                const active = selectedLane === lane.key;
                return (
                  <button
                    key={lane.key}
                    type="button"
                    disabled={submitting}
                    {...(active ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' })}
                    onClick={() => onSelectLane(lane.key)}
                    style={{
                      background: active ? COLORS.glassNavy : '#fff',
                      color: active ? COLORS.white : S.text,
                      border: `2px solid ${active ? COLORS.glassNavy : '#E7E2D7'}`,
                      borderRadius: 999,
                      padding: '9px 16px',
                      cursor: submitting ? 'not-allowed' : 'pointer',
                      opacity: submitting ? 0.65 : 1,
                      fontFamily: FONT_BODY,
                      fontSize: 14,
                      fontWeight: 700,
                    }}
                  >
                    {lane.key === 'lawn' ? 'My lawn' : 'Pests inside or out'}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        {pestChoices ? (
          <div style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>What are you seeing?</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {pestChoices.map((pest) => {
                const active = selectedPests.includes(pest.key);
                return (
                  <button
                    key={pest.key}
                    type="button"
                    aria-pressed={active}
                    {...(active ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' })}
                    onClick={() => onTogglePest(pest.key)}
                    style={{
                      background: active ? COLORS.glassNavy : '#fff',
                      color: active ? COLORS.white : S.text,
                      border: `2px solid ${active ? COLORS.glassNavy : '#E7E2D7'}`,
                      borderRadius: 999,
                      padding: '9px 16px',
                      minHeight: 44,
                      cursor: 'pointer',
                      fontFamily: FONT_BODY,
                      fontSize: 14,
                      fontWeight: 700,
                    }}
                  >
                    {pest.label}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <label htmlFor="reservice-details" style={{ display: 'block', fontSize: 14, fontWeight: 700, marginBottom: 6 }}>
          {pestChoices ? 'Tell us a little more' : 'What are you seeing?'}{' '}
          <span style={{ fontWeight: 500, color: S.body }}>(helps your tech come prepared)</span>
        </label>
        <textarea
          id="reservice-details" name="reservice_details"
          value={details}
          onChange={(e) => onDetails(e.target.value)}
          maxLength={400}
          rows={2}
          required
          aria-required="true"
          placeholder={(RESERVICE_COPY[selectedLane] || copy).example}
          style={{
            width: '100%', boxSizing: 'border-box', resize: 'vertical',
            border: '1px solid #E7E2D7', borderRadius: 10, padding: '10px 12px',
            font: 'inherit', fontSize: 16, color: S.text, background: '#fff',
          }}
        />
      </Card>
    </>
  );
}

// ───────────────────────────── inspection (consultation) flow ─────────────────────────────
// "Book with Adam" — a lead-scoped link to the free Waves Assessment
// (owner ruling 2026-09-08: an assessment is not a win). Same shell as
// re-service; the address-first gate and the out-of-area stop are the two
// pieces neither reschedule nor re-service need.

const INPUT_STYLE = {
  width: '100%', boxSizing: 'border-box',
  minHeight: 48, padding: '12px 14px', font: 'inherit', fontSize: 16,
  color: S.text, background: '#fff', border: `1px solid ${S.softBorder}`, borderRadius: 10,
};

function GoneCard({ title = "We couldn't find that lead" }) {
  return (
    <Card>
      <CardTitle>{title}</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        This link may be out of date. Text or call us and we&apos;ll get a time on the calendar.
      </div>
      <ContactRow />
    </Card>
  );
}

function ExpiredLinkCard() {
  return (
    <Card>
      <CardTitle>This link has expired</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        Consultation links are only good for 14 days. Text or call us and we&apos;ll get a time on the calendar.
      </div>
      <ContactRow />
    </Card>
  );
}

// already_booked / converted: the lead already has a visit on the books
// (their own open assessment, or — once converted — any future visit).
function InspectionCoveredCard({ data, serviceName = 'free consultation' }) {
  const visit = data?.visit;
  const converted = data?.state === 'converted';
  return (
    <Card>
      {/* A converted lead with no upcoming visit is a customer, not "on the
          calendar" (Codex #4737 r4 P2). */}
      <CardTitle>
        {data?.lead?.first_name ? `Hi ${data.lead.first_name} — ` : ''}
        {converted && !visit ? <>you&apos;re already a Waves customer</> : <>you&apos;re already on the calendar</>}
      </CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        {converted ? (
          <>You&apos;re already a Waves customer{visit ? <> with a visit on the books</> : ''}.</>
        ) : (
          <>Your {serviceName} is already scheduled.</>
        )}
        {visit ? (
          <>
            {' '}It&apos;s set for <strong style={{ color: S.text }}>{formatDateLabel(visit.date)}</strong>
            {visit.window?.start ? <>, arrival window <strong style={{ color: S.text }}>{arrivalWindowLabel(visit.window.start)}</strong></> : null}.
          </>
        ) : null}
      </div>
      {data?.rescheduleUrl ? (
        <a href={data.rescheduleUrl} data-glass-accent="" style={{ ...PRIMARY_CTA, marginTop: 14 }}>
          Need a different time? Move that visit
        </a>
      ) : null}
      <HelpCard>Something changed? Text or call {WAVES_SUPPORT_PHONE_DISPLAY} and our team will help.</HelpCard>
    </Card>
  );
}

// Out-of-area stop (owner ruling 2026-09-23): STOP the page entirely and
// offer the one-field expansion-waitlist prompt.
function OutOfAreaCard({ token, county, ticket }) {
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [joined, setJoined] = useState(false);
  const [error, setError] = useState(null);

  const join = async () => {
    const value = email.trim();
    if (!value || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/public/inspection/${token}/waitlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The server-signed ticket from the out_of_area answer carries the
        // region (Codex #4737 r15 P0) — never a client-supplied county.
        body: JSON.stringify({ email: value, waitlist_ticket: ticket || undefined }),
      });
      if (!res.ok) throw new Error('failed');
      setJoined(true);
    } catch {
      setError("Something went wrong. Please try again, or text or call us and we'll add you.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card>
      <CardTitle>We don&apos;t service this area yet</CardTitle>
      {joined ? (
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
          You&apos;re on the list — we&apos;ll let you know as soon as we&apos;re in your area.
        </div>
      ) : (
        <>
          <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginBottom: 12 }}>
            We&apos;re not out that way just yet, but we&apos;re growing. Leave your email and we&apos;ll
            reach out the moment we&apos;re in your area.
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <input
              type="email"
              name="waitlist_email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              aria-label="Email address"
              style={{ ...INPUT_STYLE, flex: '1 1 220px' }}
            />
            <button
              type="button"
              data-glass-accent=""
              data-glass-size="primary"
              onClick={join}
              disabled={submitting || !email.trim()}
              style={{ ...PRIMARY_CTA, width: 'auto', padding: '0 20px' }}
            >
              {submitting ? 'Joining…' : 'Notify me'}
            </button>
          </div>
          {error ? <div className="wpk-error" role="alert" style={{ marginTop: 10 }}>{error}</div> : null}
        </>
      )}
      <ContactRow />
    </Card>
  );
}

// Address-first gate: a lead with no address on file (or one that won't
// resolve) sees this instead of the picker until one geocodes.
function InspectionAddressGate({ data, token, onResolved, onAddressResolved }) {
  const [address, setAddress] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [outOfArea, setOutOfArea] = useState(null);

  const submit = async () => {
    const value = address.trim();
    if (!value || submitting) return;
    setSubmitting(true);
    setError(null);
    setOutOfArea(null);
    try {
      const { res, body } = await postInspectionAvailability(token, value);
      if (res.status === 422 && body.error === 'out_of_area') {
        setOutOfArea({ county: body.county || null, ticket: body.waitlist_ticket || null });
        return;
      }
      // Recoverable: the address text didn't geocode (typo, unparseable
      // input, geocoder hiccup) — never conflated with out_of_area, which
      // means the address DID resolve and is simply outside the service
      // area. Stay on this form with an inline message instead of stopping
      // the page.
      if (res.status === 422 && body.error === 'address_unresolved') {
        setError("We couldn't find that address. Please check it and try again, or text or call us.");
        return;
      }
      // Recoverable: the service-area check itself couldn't run (provider
      // timeout/outage) — not a verdict either way, so stay on the form and
      // let them try again rather than stopping the page.
      if (res.status === 503 && body.error === 'service_area_unavailable') {
        setError("We couldn't confirm your service area just now. Please try again in a moment, or text or call us.");
        return;
      }
      // Online consultation booking is switched off (Codex #4737 r7 P2).
      if (res.status === 503 && body.error === 'booking_unavailable') {
        setError("Online booking isn't available right now. Please text or call us and we'll get you scheduled.");
        return;
      }
      if (!res.ok) throw new Error(body.error || 'failed');
      // A terminal state from the eligibility re-check (Codex #4737 r11 P2)
      // replaces the gate with the same card GET would show.
      if (body.state && body.state !== 'ok') {
        onResolved(body);
        return;
      }
      onAddressResolved?.(value);
      // The hero shows the address being booked, not the stale one on file
      // (Codex #4737 r6 P2).
      onResolved({
        availability: body.availability,
        needs_address: false,
        // The new address resolved in area — any earlier outage flag is
        // stale (Codex #4737 r23 P2).
        service_area_unavailable: false,
        lead: { ...(data?.lead || {}), address_display: value, has_address: true },
      });
    } catch {
      setError("We couldn't look up that address. Please check it and try again, or text or call us.");
    } finally {
      setSubmitting(false);
    }
  };

  if (outOfArea) return <OutOfAreaCard token={token} county={outOfArea.county} ticket={outOfArea.ticket} />;

  return (
    <Card>
      <CardTitle>{data?.lead?.first_name ? `Hi ${data.lead.first_name} — ` : ''}where should we come by?</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginBottom: 12 }}>
        We just need the address for the visit to show you open times.
      </div>
      <label htmlFor="inspection-address" style={{ display: 'block', fontSize: 14, fontWeight: 700, marginBottom: 6 }}>
        Address for the visit
      </label>
      <input
        id="inspection-address"
        name="inspection_address"
        value={address}
        onChange={(e) => setAddress(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
        placeholder="123 Palm Ave, Bradenton, FL 34209"
        style={INPUT_STYLE}
      />
      <button
        type="button"
        data-glass-accent=""
        data-glass-size="primary"
        onClick={submit}
        disabled={submitting || !address.trim()}
        style={{ ...PRIMARY_CTA, marginTop: 14 }}
      >
        {submitting ? 'Looking up…' : 'Show open times'}
      </button>
      {error ? <div className="wpk-error" role="alert" style={{ marginTop: 10 }}>{error}</div> : null}
      <ContactRow />
    </Card>
  );
}

// Inspection only: the time a lead tapped in the new-lead email, shown right
// under the greeting with its own Book button. The picker's inline Book sits
// below the search card, the best-times strip and the day grid — two to three
// phone screens down — and a lead who arrived with Saturday 2 PM already
// picked searched instead and never booked (2026-09-30). Renders only while
// that emailed pick is still the selection; a commit error that cleared it
// (SLOT_TAKEN) keeps the card up with the error, so the reason is never
// rendered only at the bottom of the page.
// busy: a search or reset is running, so the emailed time books only after it lands.
function EmailPickCard({ slot, movedNotice, error: submitError, showError, submitting, busy, onBook, onPickAnother }) {
  const error = showError ? submitError : null;
  if (!slot && !error) return null;
  return (
    <Card data-inspection-email-pick="">
      <div data-gt="eyebrow" style={DOC_EYEBROW}>Your time</div>
      {slot ? (
        <>
          <div style={{ fontSize: 20, fontWeight: 700, fontFamily: FONTS.heading, color: S.text }}>{slot.fullDate || formatDateLabel(slot.date)}</div>
          <div style={{ marginTop: 4, fontSize: 16, color: S.body }}>Arrival {arrivalWindowLabel(slot.start_time)}</div>
          {movedNotice ? <div data-glass="soft" style={{ ...SOFT_NOTE, marginTop: 12 }}>{movedNotice}</div> : null}
          <button
            type="button"
            data-glass-accent=""
            data-glass-size="primary"
            className="wpk-action-btn"
            onClick={onBook}
            disabled={submitting || busy}
            style={{ width: '100%', marginTop: 14 }}
          >
            {submitting ? 'Booking…' : `Book ${shortDayLabel(slot.date)} ${arrivalWindowLabel(slot.start_time)}`}
          </button>
        </>
      ) : null}
      {error ? <div className="wpk-error" role="alert" style={{ marginTop: 12 }}>{error}</div> : null}
      <button
        type="button"
        onClick={onPickAnother}
        style={{ display: 'block', margin: '12px auto 0', background: 'none', border: 0, padding: 0, font: 'inherit', fontSize: 14, fontWeight: 700, color: COLORS.glassNavy, textDecoration: 'underline', cursor: 'pointer' }}
      >
        {slot ? 'Pick a different time' : 'Pick another time'}
      </button>
    </Card>
  );
}

function InspectionHero({ data, details, onDetails, onChangeAddress, topCard = null, eyebrow = 'Free consultation' }) {
  const lead = data?.lead || {};
  return (
    <>
      <div style={{ margin: '8px 2px 20px' }}>
        <div data-gt="eyebrow" style={DOC_EYEBROW}>{eyebrow}</div>
        <h1 style={{ margin: 0, fontFamily: FONTS.serif, fontSize: 'clamp(30px, 5vw, 40px)', fontWeight: 500, lineHeight: 1.1, color: S.text }}>
          {lead.first_name ? `Hi ${lead.first_name} — ` : ''}pick a time for us to stop by
        </h1>
        <div style={{ marginTop: 12, color: S.body, fontSize: 16, lineHeight: 1.55 }}>
          {data?.durationMinutes ? `About ${data.durationMinutes} minutes. ` : ''}We arrive in a 2-hour window.
        </div>
      </div>
      {topCard}
      <Card>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: S.text }}>
            {[lead.first_name, lead.phone_masked].filter(Boolean).join(' · ')}
          </div>
          <a href={WAVES_SUPPORT_SMS_TEL} style={{ fontSize: 14, fontWeight: 700, color: COLORS.glassNavy, textDecoration: 'underline' }}>
            Not you?
          </a>
        </div>
        {/* While the page knows no address (a refusal withdrew the typed one),
            it shows none, and the change action stays (pre-push P1 on a8a0462d10). */}
        {lead.address_display || onChangeAddress ? (
          <div style={{ marginTop: 10, fontSize: 14, color: S.body, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
            {lead.address_display ? <span>{lead.address_display}</span> : null}
            {onChangeAddress ? (
              <button
                type="button"
                onClick={onChangeAddress}
                style={{ background: 'none', border: 0, padding: 0, font: 'inherit', fontSize: 14, fontWeight: 700, color: COLORS.glassNavy, textDecoration: 'underline', cursor: 'pointer' }}
              >
                Different address?
              </button>
            ) : null}
          </div>
        ) : null}
        <label htmlFor="inspection-notes" style={{ display: 'block', fontSize: 14, fontWeight: 700, marginTop: 16, marginBottom: 6 }}>
          Anything we should know? <span style={{ fontWeight: 500, color: S.body }}>(optional)</span>
        </label>
        <textarea
          id="inspection-notes"
          name="inspection_notes"
          value={details}
          onChange={(e) => onDetails(e.target.value)}
          maxLength={400}
          rows={2}
          placeholder="Ants along the kitchen window, a spot in the backyard, etc."
          style={{
            width: '100%', boxSizing: 'border-box', resize: 'vertical',
            border: '1px solid #E7E2D7', borderRadius: 10, padding: '10px 12px',
            font: 'inherit', fontSize: 16, color: S.text, background: '#fff',
          }}
        />
      </Card>
    </>
  );
}

function InspectionSuccessCard({ result, serviceName = 'free consultation' }) {
  const visit = result?.visit || {};
  return (
    <Card>
      <CardTitle>You&apos;re on the calendar</CardTitle>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.6 }}>
        Your {serviceName} is set for <strong style={{ color: S.text }}>{formatDateLabel(visit.date)}</strong>, arrival window{' '}
        <strong style={{ color: S.text }}>{arrivalWindowLabel(visit.window?.start) || result.startLabel}</strong>.
        {/* No delivery promise: a confirmation follows the profile's own
            preferences, and an additional-property profile starts with
            confirmations off (Codex #4737 r4 + r6 P2). */}
      </div>
      {result?.rescheduleUrl ? (
        <a href={result.rescheduleUrl} data-glass-accent="" style={{ ...PRIMARY_CTA, marginTop: 16 }}>
          Need a different time? Reschedule it
        </a>
      ) : null}
    </Card>
  );
}

// ───────────────────────────── the page ─────────────────────────────

// Everything that differs between the two flows lives here, as data — the
// page body below makes no per-flow decisions of its own.
const FLOWS = {
  reschedule: {
    endpoint: 'reschedule',
    notFound: { title: "We couldn't find that appointment", body: "This link may have expired. Text or call us and we'll get you scheduled." },
    loadErrorTitle: "We couldn't load that appointment",
    // A card when the loaded state cannot proceed to the picker, else null.
    blocked: (data, { token }) => (data?.state !== 'reschedulable'
      ? <><IneligibleCard data={data} />{data?.canAsk ? <RequestCard token={token} /> : null}</>
      : null),
    Hero: RescheduleHero,
    Success: ({ result, data }) => <RescheduleSuccessCard result={result} service={data?.service} waitingPick={!!data?.customerPick} />,
    canConfirm: () => true,
    actionLabel: ({ submitting }) => (submitting ? 'Moving…' : `Confirm ${'→'}`),
    payload: ({ slot, data }) => ({
      date: slot.date,
      start_time: slot.start_time,
      end_time: slot.end_time,
      technician_id: slot.technician_id || null,
      // Scope pin: the series behavior this page DISCLOSED, and the anchor
      // date that promise was framed against. A gate flip or a dispatch
      // race between render and commit 409s (SCOPE_CHANGED) instead of
      // silently doing something the customer wasn't told.
      disclosed_collective: !!data?.collectiveAnchor,
      disclosed_future_placement_days: data?.futurePlacementDays ?? null,
      disclosed_current_date: data?.current?.date || null,
      // The lawn rounds size rule this page showed (null for every other visit).
      // The server answers SCOPE_CHANGED when its rule is no longer this one.
      disclosed_rounds_one_off: data?.roundsOneOff || null,
      // The next-visit date the note under Confirm named for this slot
      // (null = none named). The server projects it again under its locks
      // and answers SCOPE_CHANGED when the plan no longer matches.
      disclosed_next_visit_date: data?.collectiveAnchor ? (nextVisitShiftFor(data, slot.date)?.to ?? null) : null,
      disclosed_next_visit_current_date: data?.collectiveAnchor ? (nextVisitShiftFor(data, slot.date)?.from ?? null) : null,
    }),
    // SCOPE_CHANGED: gate flip / dispatch race on the disclosed series scope.
    // SELF_SERVE_NOTICE (owner ruling 2026-09-23): the visit slid inside the
    // notice window between page load and Confirm — reload so the page
    // renders the truthful (now not-reschedulable) state instead of leaving
    // a stale picker up under the error banner.
    // MOVE_LIMIT: a move limit applied since the page loaded (reload shows it).
    stateChangedCodes: ['SCOPE_CHANGED', 'SELF_SERVE_NOTICE', 'MOVE_LIMIT'],
    stateChangedMessage: 'The scheduling details for your plan just updated — here is the latest.',
    // Inside the picked row so the heads-up sits directly under the Confirm
    // it applies to — never below the fold.
    pickedNote: (data, slot) => {
      const shift = data.collectiveAnchor ? nextVisitShiftFor(data, slot.date) : null;
      if (shift) {
        return <div className="wpk-picked-note"><NextVisitNote shift={shift} futurePlacementDays={data.futurePlacementDays} /></div>;
      }
      return !data.collectiveAnchor && slotReanchors(data, slot.date)
        ? <div className="wpk-picked-note"><ReanchorNote futurePlacementDays={data.futurePlacementDays} /></div>
        : null;
    },
  },
  reservice: {
    endpoint: 'reservice',
    notFound: { title: "We couldn't find that link", body: "This link may have expired. Text or call us and we'll get your re-service scheduled." },
    loadErrorTitle: "We couldn't load your re-service options",
    blocked: (data) => {
      if (data?.state === 'not_eligible') return <NotEligibleCard data={data} />;
      if (data?.state === 'already_booked') return <ReserviceCoveredView data={data} />;
      return null;
    },
    Hero: ReserviceHero,
    Success: ({ result }) => <ReserviceSuccessCard result={result} />,
    canConfirm: ({ lane, details }) => !!lane && !!details?.trim(),
    actionLabel: ({ submitting, lane, details }) => {
      if (submitting) return 'Booking…';
      if (!lane) return 'Pick what needs another look above';
      if (!details?.trim()) return 'Tell us what you’re seeing above';
      return `Book ${'→'} free`;
    },
    payload: ({ slot, lane, details, pests }) => ({
      lane,
      date: slot.date,
      start_time: slot.start_time,
      details: details.trim() || undefined,
      // Only sent when at least one chip is selected.
      ...(pests && pests.length ? { pests } : {}),
    }),
    // ALREADY_BOOKED / NOT_ELIGIBLE: office booked one, plan lapsed.
    stateChangedCodes: ['ALREADY_BOOKED', 'NOT_ELIGIBLE', 'DETAILS_REQUIRED'],
    stateChangedMessage: 'Your re-service options just updated — here is the latest.',
    pickedNote: () => null,
  },
  inspection: {
    endpoint: 'inspection',
    notFound: { title: "We couldn't find that link", body: "This link may be out of date. Text or call us and we'll get a time on the calendar." },
    loadErrorTitle: "We couldn't load your consultation options",
    // `data` here is this flow's own GET/availability response, and `ctx`
    // (token, mergeData) is inspection-only — the other flows' `blocked`
    // never reads a second argument.
    blocked: (data, ctx) => {
      if (!data) return null;
      if (data.state === 'gone') return <GoneCard />;
      if (data.state === 'expired') return <ExpiredLinkCard />;
      if (data.state === 'already_booked' || data.state === 'converted') return <InspectionCoveredCard data={data} />;
      // GET's own out-of-area verdict (a stored address that resolves but
      // sits outside the service area) — same stop card the commit-time
      // out_of_area response raises, just sourced from initial load instead
      // of a POST (Codex pre-push P1, 2026-09-24).
      if (data.state === 'out_of_area') return <OutOfAreaCard token={ctx?.token} county={data.county} ticket={data.waitlist_ticket} />;
      if (data.needs_address) {
        return (
          <InspectionAddressGate
            data={data}
            token={ctx?.token}
            onResolved={ctx?.mergeData}
            onAddressResolved={ctx?.setResolvedAddress}
          />
        );
      }
      return null;
    },
    Hero: InspectionHero,
    Success: ({ result }) => <InspectionSuccessCard result={result} />,
    canConfirm: () => true,
    // "Book <Day> <window>" (brief copy contract) — the only flow whose CTA
    // names the picked slot; reschedule/reservice keep their generic label.
    actionLabel: ({ submitting, slot }) => (submitting
      ? 'Booking…'
      : slot ? `Book ${shortDayLabel(slot.date)} ${arrivalWindowLabel(slot.start_time)}` : 'Book free'),
    payload: ({ slot, details, address }) => ({
      date: slot.date,
      time: slot.start_time,
      notes: details.trim() || undefined,
      // Only set when the address gate collected one (needs_address) — the
      // server ignores it (and requires nothing) when the lead already has
      // an address on file.
      ...(address ? { address } : {}),
    }),
    // Every terminal state the commit can answer (already_booked/converted/
    // gone — idempotent replay, or eligibility that changed since page
    // load) is handled uniformly in confirm() itself, straight from the
    // commit's own response body — never routed through stateChangedCodes
    // (unused for this flow; kept as an empty array since confirm() reads
    // it unconditionally for every flow).
    stateChangedCodes: [],
    stateChangedMessage: null,
    // The ?slot= preselect's "we moved you" note lives in EmailPickCard at
    // the top, with the emailed pick it describes — never under the picker.
    pickedNote: () => null,
  },
};
// "Book a free Waves Assessment first" from an estimate: the inspection page itself,
// keyed by the estimate's token (routes/estimate-assessment-public.js answers the same contract). The customer and the
// property come from the estimate, so there is no address to change and no emailed time to preselect.
const ASSESSMENT_NAME = 'free Waves Assessment';
FLOWS.assessment = {
  ...FLOWS.inspection,
  endpoint: 'estimate-assessment',
  notFound: { title: "We couldn't find that estimate", body: "This link may be out of date. Text or call us and we'll get a time on the calendar." },
  loadErrorTitle: "We couldn't load your assessment times",
  // The server answers gone (not offered for this estimate) and already_booked; no address or area states.
  blocked: (data) => {
    if (!data) return null;
    if (data.state === 'gone') return <GoneCard title="This estimate can't book an assessment online" />;
    if (data.state === 'already_booked') return <InspectionCoveredCard data={data} serviceName={ASSESSMENT_NAME} />;
    return null;
  },
  Hero: (props) => <InspectionHero {...props} onChangeAddress={null} eyebrow="Free Waves Assessment" />,
  Success: ({ result }) => <InspectionSuccessCard result={result} serviceName={ASSESSMENT_NAME} />,
};

// One page per link: a link opened in place of another (another token, same
// flow) remounts the page, so nothing from the old link carries over — a
// typed address (the server books a supplied address first), a closed
// search, a result or an out-of-area stop (pre-push P1 on 5ea559c939).
export default function ScheduleFlowRoute(props) {
  const { token } = useParams();
  useNoIndexMeta();
  usePageTitle('Schedule Your Service | Waves Pest Control');
  return <ScheduleFlowPage key={token} {...props} />;
}

function ScheduleFlowPage({ flow }) {
  const cfg = FLOWS[flow];
  // The estimate-token assessment page answers the inspection contract (terminal states, error codes, the service
  // area notice); only the lead-only address and emailed-time features stay inspection's own.
  const inspectionLike = flow === 'inspection' || flow === 'assessment';
  const { token } = useParams();
  useGlassSurface(true);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState(null);
  // Which day's times the picker shows. Kept valid against the current
  // availability by the effect below (initial load, AI filter, SLOT_TAKEN
  // refresh) — always falls back to the first day with openings.
  const [selectedDate, setSelectedDate] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  // The search or reset still running ({ controller, reset }; NO_LIST_REQUEST
  // when none): no booking starts while one runs, and no search while a
  // reset runs (listRequest).
  const [listing, setListing] = useState(NO_LIST_REQUEST);
  const [submitError, setSubmitError] = useState(null);
  // Inspection: a refusal's reload failed, so the page no longer knows which
  // address its next commit books (confirm). The search stays closed until a
  // newly typed address brings an address with its times, or the page opens
  // again (another link remounts it: ScheduleFlowRoute).
  const [searchClosed, setSearchClosed] = useState(false);
  const [result, setResult] = useState(null);
  // True while the calendar shows an AI search's results instead of the full
  // window — gates the "Show all open times" reset.
  const [aiFiltered, setAiFiltered] = useState(false);
  // Bumped on a successful reset; keys the Ask card so its recap clears with
  // the filter — a stale "Two openings Tuesday afternoon" line must not sit
  // above the unfiltered calendar.
  const [aiSession, setAiSession] = useState(0);
  // Re-service only: which plan family, the required details line, and any
  // one-tap pest chips selected. Chips are kept per lane, so a lawn selection
  // can never ride into a pest booking.
  const [selectedLane, setSelectedLane] = useState(null);
  const [details, setDetails] = useState('');
  const [pestsByLane, setPestsByLane] = useState({});
  const selectedPests = pestsByLane[selectedLane] || [];
  // Inspection only: the out-of-area stop (STOPs the page like `blocked`,
  // but it's raised from a POST response rather than the GET's own state)
  // and the ?slot= preselect's "we moved you" notice.
  const [searchParams] = useSearchParams();
  const [outOfArea, setOutOfArea] = useState(null);
  const [slotMovedNotice, setSlotMovedNotice] = useState(null);
  // The ?slot= preselect's own pick (EmailPickCard). Cleared the moment the
  // customer taps any other time; a search that keeps the pick keeps it.
  const [emailPick, setEmailPick] = useState(null);
  // Set when the commit ran from EmailPickCard, so its error shows there. The
  // customer-pick times card uses it the same way.
  const [bookedFromTop, setBookedFromTop] = useState(false);
  // Reschedule, a visit waiting for the customer's pick: "See all open times"
  // was tapped, so the Ask card and the full picker show under the times card.
  const [seeAllTimes, setSeeAllTimes] = useState(false);
  const pickerRef = useRef(null);
  // The "we moved you" note describes the emailed pick only — it goes
  // whenever that pick does (another time picked, search dropped it,
  // SLOT_TAKEN, address change), never left under a later pick.
  useEffect(() => {
    if (!emailPick) setSlotMovedNotice(null);
  }, [emailPick]);
  // The address text the gate resolved (never persisted until commit) —
  // carried into the commit payload alongside the picked slot.
  const [resolvedAddress, setResolvedAddress] = useState('');

  // Abort the in-flight load on unmount/token change — a late response must
  // not setState against an unmounted page (or land under a different token);
  // superseding a still-running load also keeps responses in issue order.
  const loadAbortRef = useRef(null);
  // ?slot=YYYY-MM-DD|HH:MM applies once per page life (the email link) — a
  // later data refresh (AI search, SLOT_TAKEN recovery) must not re-apply it
  // over the customer's own subsequent pick.
  const appliedSlotParamRef = useRef(false);

  const laneQuery = flow === 'reservice' && selectedLane && (data?.lanes || []).filter(lane => !lane.alreadyBooked).length > 1
    ? `?lane=${selectedLane}` : '';
  const availabilityUrl = `${API_BASE}/public/${cfg.endpoint}/${token}${laneQuery}`;

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setNotFound(false);
    setLoadError(false);
    try {
      const res = await fetch(availabilityUrl, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (res.status === 404) {
        setNotFound(true);
        return;
      }
      if (!res.ok) throw new Error('load failed');
      const body = await res.json();
      if (controller.signal.aborted) return;
      setData(body);
    } catch {
      if (controller.signal.aborted) return;
      setLoadError(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [availabilityUrl]);

  useEffect(() => {
    load();
    return () => loadAbortRef.current?.abort();
  }, [load]);

  // Drops every search still running (AI search, "Show all open times"):
  // each reads loadAbortRef's signal when it starts and ignores a late
  // answer. Requests made after this take the fresh controller.
  // The page's rule: each search, reset or change of address supersedes
  // when it starts, so the latest one wins. A booking and a search or reset
  // never overlap: while a booking runs, no search or reset starts (AskCard
  // `busy`, pre-push P1 on 833e0337bd), and while a search or reset runs, no
  // booking starts (`listing`). A reset can bring another address, and a
  // booking from the calendar it replaces would book that address (pre-push
  // P1 on 72a9851828). No search starts while a reset runs either: the reset
  // brings the address on file now and a search only times, so a search
  // must not cancel it (pre-push P1 on 2bb65f3c3a). A reset may cancel a
  // search. A booking's success or terminal state always shows.
  const supersedeSearches = () => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = new AbortController();
    setListing(NO_LIST_REQUEST);
  };

  // Runs a search or reset (`reset`) as the newest list request, with every
  // Book off until it ends, and the search too for a reset. Only the request
  // that set `listing` clears it, so one it superseded never turns them on early.
  const listRequest = (reset, run) => async (...args) => {
    supersedeSearches();
    const controller = loadAbortRef.current;
    setListing({ controller, reset });
    try {
      return await run(controller.signal, ...args);
    } finally {
      setListing((current) => (current.controller === controller ? NO_LIST_REQUEST : current));
    }
  };

  // Keep the pick across an availability swap (AI search, "Show all open
  // times", address merge) when that exact time is still offered — re-stamped
  // from the fresh row — and drop it only when it's gone. A search used to
  // clear the pick unconditionally, so a lead who searched for the very time
  // already picked had to find and tap it again.
  // The emailed pick (EmailPickCard) follows the same rule on its own.
  // A list for another address keeps no pick, even at the same start: the
  // customer picked it, and the email offered it, for the address shown
  // before (pre-push P1 on 72a9851828). That address is the one the page
  // shows (street, city and ZIP). A change of unit alone keeps it, and the
  // pick with it: the commit books the unit on file, at a time it checks
  // again, whether or not the page kept the pick (pre-push P1 on 2bb65f3c3a).
  const selectedSlotRef = useRef(null);
  selectedSlotRef.current = selectedSlot;
  const emailPickRef = useRef(null);
  emailPickRef.current = emailPick;
  const shownAddressRef = useRef(null);
  useEffect(() => {
    const days = data?.availability?.days || [];
    const address = data?.lead?.address_display ?? null;
    const sameAddress = address === shownAddressRef.current;
    shownAddressRef.current = address;
    const held = selectedSlotRef.current;
    const kept = held && sameAddress ? findSlotInDays(days, held) : null;
    if (held && !kept) setSelectedSlot(null);
    else if (kept) setSelectedSlot(kept);
    if (emailPickRef.current) setEmailPick(sameAddress ? findSlotInDays(days, emailPickRef.current) : null);
    if (!days.length) {
      setSelectedDate(null);
      return;
    }
    setSelectedDate((prev) => (kept ? kept.date : days.some((d) => d.date === prev) ? prev : days[0].date));
  }, [data]);

  // Re-service: keep the lane selection valid whenever eligibility changes —
  // a single bookable lane auto-selects (most customers hold one plan family).
  useEffect(() => {
    const bookable = (data?.lanes || []).filter((l) => !l.alreadyBooked);
    setSelectedLane((prev) => {
      if (bookable.some((l) => l.key === prev)) return prev;
      return bookable.length === 1 ? bookable[0].key : null;
    });
  }, [data]);


  // Inspection only: ?slot=YYYY-MM-DD|HH:MM preselect (the new-lead email's
  // three slot buttons link with one). Applies once, the first time real
  // availability shows up — a later refresh (AI search, SLOT_TAKEN recovery)
  // must not override the customer's own subsequent pick. A requested slot
  // that's gone by the time they tap falls to the nearest open slot with a
  // notice, rather than silently landing on a slot nobody asked for.
  useEffect(() => {
    if (flow !== 'inspection' || appliedSlotParamRef.current) return;
    const days = data?.availability?.days || [];
    if (!days.length) return;
    appliedSlotParamRef.current = true;
    const raw = searchParams.get('slot');
    if (!raw) return;
    const [wantDate, wantTime] = raw.split('|');
    const day = days.find((d) => d.date === wantDate);
    const slot = day?.slots?.find((s) => s.start_time === wantTime);
    if (slot) {
      const stamped = { ...slot, date: day.date, fullDate: day.fullDate };
      setSelectedDate(day.date);
      setSelectedSlot(stamped);
      setEmailPick(stamped);
      return;
    }
    // The first opening AT OR AFTER the requested time (Codex #4737 r17
    // P2), never an earlier one; if nothing later remains, the earliest
    // opening with wording that says so.
    const openings = days.flatMap((d) => (d.slots || []).map((sl) => ({ day: d, slot: sl })));
    const later = openings.find(({ day: d, slot: sl }) => d.date > wantDate || (d.date === wantDate && sl.start_time >= wantTime));
    const pick = later || openings[0];
    if (pick) {
      const stamped = { ...pick.slot, date: pick.day.date, fullDate: pick.day.fullDate };
      setSelectedDate(pick.day.date);
      setSelectedSlot(stamped);
      setEmailPick(stamped);
      setSlotMovedNotice(later
        ? 'That time just filled. We moved you to the next open time.'
        : "That time just filled, and there's nothing later this week. Here's the earliest open time.");
    }
  }, [flow, data, searchParams]);

  // Inspection's address gate resolves availability without a full reload —
  // merge it straight into `data` so the picker mounts immediately.
  const mergeData = useCallback((patch) => {
    setData((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);

  const showReserviceLocationReview = useCallback(() => {
    setSelectedSlot(null);
    setAiFiltered(false);
    setAiSession((n) => n + 1);
    mergeData({ availability: null, location_review_required: true });
    setSubmitError(null);
  }, [mergeData]);

  // Inspection only — the ONE client helper that refreshes availability on
  // any post-load path (Codex pre-push P1, 2026-09-24): "Show all open
  // times" after an AI search, and the SLOT_TAKEN recovery fallback, both
  // call this. When a resolvedAddress is held (the address gate already
  // resolved one this page-life — a lead with no address on file), it
  // POSTs that address through postInspectionAvailability (the SAME call
  // the address gate itself makes) and MERGES the result into `data`,
  // never replacing it wholesale — a bare GET on availabilityUrl (no
  // address) would re-answer needs_address:true for an addressless lead
  // and yank the picker back to a blank address form mid-session. When the
  // lead already has an address on file (no resolvedAddress held), the
  // plain GET is correct and unchanged — same as every other flow.
  // ignoreHeldAddress: the held address was just invalidated (an address
  // race — Codex #4737 r10 pre-push P1); this call's closure still holds
  // it, so the plain GET (the customer's current address) is used instead.
  // Every answer is applied, and the call resolves to it (to nothing when
  // superseded): only a refusal's reload (confirm) reads it, and takes no
  // list (listMissing) as a failure. "Show all open times" shows the answer
  // as it is, a changed address with no times included (pre-push P1 on
  // 64c12c96f4).
  const refreshInspectionAvailability = useCallback(async ({ signal, ignoreHeldAddress = false } = {}) => {
    if (flow === 'inspection' && resolvedAddress && !ignoreHeldAddress) {
      const { res, body } = await postInspectionAvailability(token, resolvedAddress, { signal });
      if (signal.aborted) return;
      // The held address is outside the service area now: the stop card the
      // address form and the commit show, with its waitlist ticket (pre-push
      // P1 on b91bb3768f). The answer is the GET's own out_of_area state.
      if (res.status === 422 && body.error === 'out_of_area') {
        setOutOfArea({ county: body.county || null, ticket: body.waitlist_ticket || null });
        return { ...body, state: 'out_of_area' };
      }
      if (res.status === 503 && body.error === 'service_area_unavailable') {
        mergeData({ availability: null, needs_address: false, service_area_unavailable: true });
        return { ...body, state: 'ok', availability: null, service_area_unavailable: true };
      }
      if (!res.ok) throw new Error(body.error || 'availability refresh failed');
      // A terminal state (already_booked / converted / gone) replaces the
      // page, as the gate and the slot search do (Codex #4737 r11 pre-push P1).
      if (body.state && body.state !== 'ok') setData(body);
      else mergeData({
        availability: body.availability,
        needs_address: false,
        service_area_unavailable: Boolean(body.service_area_unavailable),
      });
      return body;
    }
    const res = await fetch(availabilityUrl, { signal });
    if (signal.aborted) return;
    if (!res.ok) throw new Error('availability refresh failed');
    const body = await res.json();
    if (signal.aborted) return;
    setData(body);
    return body;
  }, [flow, resolvedAddress, token, availabilityUrl, mergeData]);

  // Waves AI date/time search — swaps in the matching window's availability
  // (same shape the GET returns) and hands the summary line back to the
  // card. Throwing lets the card show its own call-us fallback line.
  // The newest list request: a reset or an older search still running
  // must not land over this one (listRequest).
  const runAiSearch = listRequest(false, async (signal, query) => {
    const res = await fetch(`${API_BASE}/public/${cfg.endpoint}/${token}/find-slots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        ...(flow === 'reservice' ? { lane: selectedLane } : {}),
        // Inspection only: an addressless lead's search has nothing to
        // geocode against server-side unless the address gate already
        // resolved one this page-life (P1 :457 — find-slots now accepts it
        // the same way the commit and /availability endpoints do).
        ...(flow === 'inspection' && resolvedAddress ? { address: resolvedAddress } : {}),
      }),
      signal,
    });
    const body = await res.json().catch(() => ({}));
    // A superseded search fails as the browser's own abort does (AskCard).
    if (signal.aborted) throw new DOMException('search superseded', 'AbortError');
    if (flow === 'reservice' && body.code === 'LOCATION_REVIEW_REQUIRED') {
      showReserviceLocationReview();
      return { summary: null };
    }
    // Reschedule: a move limit applied since the page loaded (another tab's
    // move, a gate set while the page was open). Reload, as Confirm does, so
    // the page shows the text-or-call card and not a stale picker.
    // SCOPE_CHANGED: the visit changed while the search ran (same reload).
    // SELF_SERVE_NOTICE: the visit slid inside the move-notice window while
    // the page was open. find-slots answers 409 with reason 'self_serve_notice'
    // and no code, so match the reason too; the reload drops the stale times,
    // as Confirm's SELF_SERVE_NOTICE handling does.
    if (body.code === 'MOVE_LIMIT'
      || (flow === 'reschedule' && (
        body.code === 'SCOPE_CHANGED'
        || body.code === 'SELF_SERVE_NOTICE'
        || (res.status === 409 && body.reason === 'self_serve_notice')
      ))) {
      await load();
      return { summary: null };
    }
    if (!res.ok) throw new Error(body.error || 'search failed');
    // Inspection: a terminal state (already_booked / converted / gone) from
    // the server's eligibility re-check replaces the page, exactly as the
    // commit path does (Codex #4737 r11 P2).
    if (inspectionLike && body.state && body.state !== 'ok') {
      setData(body);
      return { summary: null };
    }
    if (body.availability) {
      // The pick survives when the results still offer it (see the
      // availability effect above); otherwise that effect clears it.
      setData((prev) => (prev ? { ...prev, availability: body.availability, service_area_unavailable: false, ...withNextVisit(body, prev) } : prev));
      setSubmitError(null);
      setAiFiltered(true);
    }
    return { summary: body.summary };
  });

  // Back to the full window after a search — quiet refetch (no skeleton
  // flash) so the calendar is fresh. aiFiltered only clears once the
  // full-window response is applied: on failure the filtered calendar is
  // still what's on screen, so the reset link must survive for another try.
  // A refresh starts a new page view, and can change the address: a search
  // still running belongs to the old view (pre-push P1 on b91bb3768f).
  const showAllTimes = listRequest(true, async (signal) => {
    try {
      await refreshInspectionAvailability({ signal });
      if (signal?.aborted) return;
      setAiFiltered(false);
      setAiSession((n) => n + 1); // remount the card → clears its recap/query
    } catch { /* keep the filtered calendar + reset link */ }
  });

  const retryAvailability = () => retryFlowAvailability({
    flow,
    resolvedAddress,
    load,
    listRequest,
    refreshInspectionAvailability,
    onRecovered: () => {
      setSearchClosed(false);
      setSubmitError(null);
      setAiFiltered(false);
      setAiSession((n) => n + 1);
    },
  });

  // The slot is explicit: the inline Book passes the selection, EmailPickCard
  // its own emailed time — still bookable after the customer browsed another
  // day (which clears the selection). fromTop routes errors to that card.
  // resultMarks rides into the success result ({ wePicked: true } from the
  // customer-pick card's "you pick for me").
  // Synchronous lock preventing rapid double-taps from firing two concurrent
  // booking POSTs before React re-renders `submitting: true`.
  const submittingRef = useRef(false);
  const confirm = async (slotToBook, fromTop, resultMarks) => {
    if (submittingRef.current || !slotToBook || listing.controller || !cfg.canConfirm({ lane: selectedLane, data, details })) return;
    submittingRef.current = true;
    setBookedFromTop(fromTop);
    setSubmitting(true);
    setSubmitError(null);
    // The page's requests now. A change of address, a reload or a closed page
    // (another link remounts it) aborts this controller while the booking
    // runs (every replacement aborts the one it replaces): the page moved on,
    // and this booking's refusal or failure belongs to the old page.
    const pageRequests = loadAbortRef.current;
    const payload = cfg.payload({ slot: slotToBook, data, lane: selectedLane, details, pests: selectedPests, address: resolvedAddress });
    try {
      const res = await fetch(`${API_BASE}/public/${cfg.endpoint}/${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.success) {
        setResult({ ...body, ...resultMarks });
        return;
      }
      // Inspection only: the commit answers any of GET's own terminal
      // states (already_booked/converted/gone) when eligibility changed
      // since page load — idempotent replay, or a race with another
      // booking. Replace `data` with the response body itself (it's the
      // SAME shape GET returns) so the existing blocked() rendering path
      // shows the right card immediately, uniformly for every terminal
      // state — not just ALREADY_BOOKED, which previously left converted/
      // gone falling through to a generic "something went wrong" line
      // (Codex pre-push P1, 2026-09-24). The state is the link's, not an
      // address's, so it applies even after the page moved on to another
      // address (pre-push P1 on 0bef4d7e3c).
      if (inspectionLike && res.ok && body.state && body.state !== 'ok') {
        setSelectedSlot(null);
        setData(body);
        return;
      }
      // A refusal that lands after the page moved on belongs to the old page:
      // the new list is on screen, and this answer's times, address and
      // message are not for it (pre-push P1s on 6db4e39ca7 and a8a0462d10).
      // A booking above always shows.
      if (pageRequests.signal.aborted) return;
      // Inspection only: the geocoded address falls outside the service
      // area — STOP with the dedicated card instead of a generic error.
      if (inspectionLike && body.error === 'out_of_area') {
        setOutOfArea({ county: body.county || null, ticket: body.waitlist_ticket || null });
        return;
      }
      // Inspection only: an address that didn't geocode, or a service-area
      // check that couldn't run, stays on the picker (INSPECTION_INLINE_REFUSALS).
      const inlineRefusal = inspectionLike && INSPECTION_INLINE_REFUSALS.get(body.error);
      if (inlineRefusal) {
        setSubmitError(inlineRefusal);
        return;
      }
      if (flow === 'reservice' && body.code === 'LOCATION_REVIEW_REQUIRED') {
        showReserviceLocationReview();
        return;
      }
      if (body.code === 'SLOT_TAKEN') {
        setSelectedSlot(null);
        // The taken time may be the emailed one: drop it here, not only via
        // a later availability update — the refresh is best-effort and can
        // leave `data` untouched, which would re-arm the card's Book button
        // on a known-unavailable time.
        setEmailPick((prev) => (sameSlot(prev, slotToBook) ? null : prev));
        setAiFiltered(false); // refreshed availability spans the full window
        setAiSession((n) => n + 1); // remount the card — its recap is stale too
        // Inspection only: a LOCATION_CHANGED_RETRY/CUSTOMER_CHANGED_RETRY
        // race answers with the customer's CURRENT address (round-10 P2) —
        // drop the held supplied address so the next confirm doesn't
        // resubmit the stale one, and show the address actually on file.
        // A refused booking that moved to the matched profile's address on
        // file says so too, with no address: the page shows none until its
        // reload brings that one (pre-push P1 on a8a0462d10).
        if (flow === 'inspection' && body.address_changed) {
          setResolvedAddress('');
          setData((prev) => (prev ? { ...prev, lead: body.lead || { ...prev.lead, address_display: null } } : prev));
        }
        if (body.availability) {
          setData((prev) => (prev ? { ...prev, availability: body.availability, service_area_unavailable: false, ...withNextVisit(body, prev) } : prev));
        } else if (inspectionLike) {
          // The server's own refresh attempt came back empty — fall back
          // to a client-side refresh through the SAME address-aware helper
          // showAllTimes uses, never the bare load()/GET below: an
          // addressless lead's held resolvedAddress must not be dropped
          // here either (Codex pre-push P1, 2026-09-24). When that refresh
          // fails too, the page clears its times (the emailed pick follows
          // the calendar) and asks for a reload: this answer carried no
          // times, so nothing vouches for the old ones. The address behind
          // them can have changed (`address_changed`, or phase one linked a
          // profile at another address), and the next confirm books what
          // the server resolves now (pre-push P1s on 979f0dbec9 and
          // 8f40c19990). The search closes too (searchClosed): its times
          // would come from the address the server resolves now, under the
          // address the page still shows (pre-push P1s on dda1a52814 and
          // 75054400e5). Main's #5450 test pins this state: the emailed card
          // keeps its "just taken" alert, so it is not the load-error card.
          // The reload runs under the current request controller, so a
          // change of address meanwhile supersedes it: it applies no list,
          // clears nothing and says nothing, as the new address's own list
          // replaces the page (pre-push P1 on 4e9d76bcb1).
          // The search is closed while the reload runs, and opens again only
          // when the reload brings the page's list: a search finishing after
          // a failed reload would put times back (pre-push P1 on 03ceaf92ec).
          const { signal } = loadAbortRef.current;
          setSearchClosed(true);
          const done = await refreshInspectionAvailability({ signal, ignoreHeldAddress: Boolean(body.address_changed) })
            .catch(() => null)
            .then((answer) => {
              if (signal.aborted) return true;
              if (!answer || listMissing(answer)) {
                mergeData({ availability: null });
                setSubmitError('That time was just taken, and we couldn\'t load the latest open times. Please reload this page, or text us and we\'ll help.');
                return true;
              }
              // A time picked from the old calendar while the reload ran is
              // not one of these times (pre-push P1 on f49f71aa78).
              setSelectedSlot(null);
              setSearchClosed(false);
              // An answer with no openings (a terminal state, the address
              // form, booking_unavailable or service_area_unavailable) shows
              // its own card: no "latest open times" (pre-push P1 on 0bef4d7e3c).
              return !answer.availability;
            });
          if (done) return;
        } else {
          await load();
        }
        // SERIES_PROJECTION (reschedule): the chosen WINDOW conflicts with
        // this plan's upcoming visits (a shifted future occurrence at that
        // time would double-book), so "time just taken — try again" would
        // loop the customer through the same refusal. The clash is
        // window-specific — another time on the same day can clear it — so
        // steer to another time or day, never "this day is out".
        setSubmitError(body.subcode === 'SERIES_PROJECTION'
          ? 'That time doesn\'t work with your plan\'s upcoming visits — please try another time or day, or text us and we\'ll sort it out.'
          : 'That time was just taken — here are the latest open times.');
        return;
      }
      // The plan's state changed under us (see each flow's
      // stateChangedCodes) — reload so the page re-renders the truthful state.
      if (cfg.stateChangedCodes.includes(body.code)) {
        setSelectedSlot(null);
        await load();
        setSubmitError(body.error || cfg.stateChangedMessage);
        return;
      }
      setSubmitError(confirmErrorText(res.status, body.error));
    } catch {
      // A failure after the page moved on is the old page's, as a refusal is
      // (pre-push P1 on f49f71aa78).
      if (pageRequests.signal.aborted) return;
      setSubmitError(`Something went wrong. Please try again, or call or text us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll help.`);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (loading) return <Page><SkeletonCard /></Page>;
  if (notFound) return <Page><NotFoundCard title={cfg.notFound.title} body={cfg.notFound.body} /></Page>;
  if (loadError) return <Page><LoadErrorCard title={cfg.loadErrorTitle} onRetry={load} /></Page>;
  // BackToAccountButton: native app + signed in only (never when locked).
  if (result) return <Page><cfg.Success result={result} data={data} /><BackToAccountButton /></Page>;
  // Inspection only: raised from the commit's out_of_area response — a STOP
  // like `blocked` below, just sourced from a POST instead of the GET state.
  if (outOfArea) return <Page><OutOfAreaCard token={token} county={outOfArea.county} ticket={outOfArea.ticket} /></Page>;
  const blocked = cfg.blocked(data, { token, mergeData, setResolvedAddress });
  if (blocked) return <Page>{blocked}<BackToAccountButton /></Page>;

  const lanes = data?.lanes || [];
  const bookableLanes = lanes.filter((l) => !l.alreadyBooked);
  const blockedLanes = lanes.filter((l) => l.alreadyBooked);
  const days = data?.availability?.days || [];
  const selectedDay = days.find((d) => d.date === selectedDate) || days[0] || null;
  // Reschedule, a visit waiting for the customer's pick (payload.customerPick).
  const pickView = customerPickView(flow, data, seeAllTimes);

  return (
    // Single column at every width (owner ask 2026-07-14) — the page keeps
    // the standard flow reading measure on desktop instead of a two-pane
    // split, so the flow reads identically on phone and desktop.
    <Page>
      <cfg.Hero
        data={data}
        selectedSlot={selectedSlot}
        bookableLanes={bookableLanes}
        selectedLane={selectedLane}
        submitting={submitting}
        onSelectLane={(lane) => {
          if (submittingRef.current || lane === selectedLane) return;
          loadAbortRef.current?.abort();
          setSelectedSlot(null);
          setSubmitError(null);
          setAiFiltered(false);
          setAiSession((n) => n + 1);
          setSelectedLane(lane);
        }}
        details={details}
        onDetails={setDetails}
        // Inspection's Hero only; emailPick is only ever set by its ?slot=.
        topCard={(
          <EmailPickCard
            slot={emailPick}
            movedNotice={slotMovedNotice}
            error={submitError}
            showError={bookedFromTop}
            submitting={submitting}
            busy={Boolean(listing.controller)}
            onBook={() => confirm(emailPick, true)}
            onPickAnother={() => pickerRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' })}
          />
        )}
        selectedPests={selectedPests}
        onTogglePest={(key) => setPestsByLane((prev) => {
          const current = prev[selectedLane] || [];
          return {
            ...prev,
            [selectedLane]: current.includes(key) ? current.filter((k) => k !== key) : [...current, key],
          };
        })}
        // Inspection only: re-open the address form to correct the address
        // (Codex #4737 r5 P1 — an explicitly typed address wins on the
        // server, so a corrected retry books there).
        onChangeAddress={() => {
          // An in-flight search for the OLD address must never land after
          // the new one resolves (Codex #4737 r15 P2): abort it and start a
          // fresh controller for the requests that follow.
          supersedeSearches();
          setSearchClosed(false);
          // A reload warning belongs to the old address (pre-push P1 on a488a185ee).
          setSubmitError(null);
          setAiFiltered(false);
          setSelectedSlot(null);
          // The emailed time was offered for the old address.
          setEmailPick(null);
          setBookedFromTop(false);
          mergeData({ needs_address: true });
        }}
      />
      {blockedLanes.map((lane) => (
        <AlreadyBookedCard key={lane.key} lane={lane} />
      ))}
      {/* A visit waiting for the customer's pick: the times card first, and the
          block below (kept at its old indent) only after "See all open times". */}
      <CustomerPickGate
        view={pickView}
        cardProps={{
          submitting,
          busy: Boolean(listing.controller),
          error: submitError,
          showError: bookedFromTop,
          onBook: (slot) => confirm(slot, true),
          onWePick: (slot) => confirm(slot, true, { wePicked: true }),
          seeAllOpen: seeAllTimes,
          onSeeAll: () => setSeeAllTimes(true),
        }}
      >
      {flow === 'reservice' && !selectedLane ? (
        <Card><p style={{ margin: 0, fontSize: 14, color: S.body }}>Choose a service above to see available times.</p></Card>
      ) : (<>
        {flow === 'reservice' && data?.location_review_required
          ? null
          : <AskCard key={aiSession} onSearch={runAiSearch} aiFiltered={aiFiltered} onShowAll={showAllTimes} closed={searchClosed} busy={submitting} resetting={listing.reset} />}
        <div ref={pickerRef} />
        <SchedulePicker
          availability={data?.availability}
          // Every other flow hides "Our best times for you" once an AI
          // search narrows the calendar. Re-service keeps its ranked strip
          // visible for search results too — find-slots' response carries the
          // same rankProfile-ranked `availability.slots` GET does, over the
          // searched window. A visit waiting for the customer's pick lists its
          // ranked times in the card above, so the strip would only repeat them
          // (pickerRankedSlots).
          rankedSlots={pickerRankedSlots(data?.availability, aiFiltered, pickView, flow)}
          selectedDate={selectedDay?.date || null}
          onSelectDay={(date) => {
            setSelectedDate(date);
            setSelectedSlot(null);
            setSubmitError(null);
          }}
          selectedSlot={selectedSlot}
          onSelectSlot={(slot) => {
            setSelectedSlot(slot);
            setSubmitError(null);
            // Another time replaces the emailed one — its top card (and its
            // "we moved you" note) no longer describe what Book will book.
            if (!sameSlot(slot, emailPick)) {
              setEmailPick(null);
              setBookedFromTop(false);
            }
          }}
          submitError={submitError}
          pickedAction
          pickedExtra={(slot) => (
            <>
              <button
                type="button"
                data-glass-accent=""
                data-glass-size="primary"
                className="wpk-action-btn"
                onClick={() => confirm(selectedSlot, false)}
                disabled={submitting || Boolean(listing.controller) || !cfg.canConfirm({ lane: selectedLane, data, details })}
              >
                {cfg.actionLabel({ submitting, lane: selectedLane, slot, data, details })}
              </button>
              {cfg.pickedNote(data, slot)}
            </>
          )}
          empty={(
            <EmptyTimesCard
              aiFiltered={aiFiltered}
              data={data}
              inspectionLike={inspectionLike}
              isReservice={flow === 'reservice'}
              resolvedAddress={resolvedAddress}
              onRetry={retryAvailability}
            />
          )}
        />
      </>)}
      </CustomerPickGate>
      {data?.canAsk ? <RequestCard token={token} /> : null}
      {flow === 'reservice' && data?.location_review_required
        ? null
        : <HelpCard>Don&apos;t see a time that works? Text or call {WAVES_SUPPORT_PHONE_DISPLAY} and our team will fit you in.</HelpCard>}
    </Page>
  );
}
