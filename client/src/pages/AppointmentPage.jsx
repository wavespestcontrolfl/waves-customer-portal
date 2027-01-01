/**
 * Public appointment page — /appointment/:token.
 *
 * The destination the 24-hour reminder and the booking-confirmation texts
 * link to (owner direction 2026-07-30: short text, detail on the page).
 * Token-gated, no login: fetch GET /api/public/appointment/:token, render
 * by state. Layout and copy are the owner-approved mock from that session:
 * status pill -> service-naming heading -> appointment row with the
 * 2-hour window -> plain-language window line -> storm heads-up (stormy
 * days only) -> tech block -> plan note -> Confirm (new bookings) -> Add
 * to calendar, then "Need a different time?" and "Questions?".
 *
 * Styling follows TrackPage / ReschedulePage: WavesShell customer variant,
 * the glass scene, and the same warm-surface inline palette. The owner
 * explicitly removed the app-download block from this family of pages —
 * do not re-add it.
 *
 * GATE_VISIT_PREP_PHOTOS (customer-visit-photos-scope-20260928.md): when
 * the payload's `prepPhotos.eligible` is true, a quiet "Anything you want
 * your technician to look at?" block renders between Add to calendar and
 * "Need a different time?" (VisitPrepPhotoForm, owns its own submit/ack/
 * error states). Gate off / field absent: no block, page unchanged.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { COLORS, FONTS } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { WavesShell, CustomerColumn, PublicStateCard } from '../components/brand';
import Icon from '../components/Icon';
import VisitPrepPhotoForm from '../components/visit-prep/VisitPrepPhotoForm';
import NestAddon from '../components/nest-addon/NestAddon';
import { LAWN_PREP_COPY, LAWN_PREP_PETS_HREF } from '../components/visit-prep/lawnPrepCopy';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import {
  WAVES_SUPPORT_PHONE_DISPLAY,
  WAVES_SUPPORT_PHONE_TEL,
  WAVES_SUPPORT_SMS_TEL,
} from '../constants/business';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const apptUrl = (tok, suffix = '') => `${API_BASE}/public/appointment/${encodeURIComponent(tok || '')}${suffix}`;

const FONT_BODY = "'Inter', system-ui, sans-serif";
const S = {
  surface: '#FFFFFF',
  page: '#FAF8F3',
  border: '#E7E2D7',
  soft: '#F8FCFE',
  softBorder: '#CFE7F5',
  text: '#04395E',
  body: '#3F4A65',
  muted: CUSTOMER_SURFACE.muted,
};

// One weather colour across the customer surfaces (owner ruling
// 2026-07-30) — the icon, not the colour, carries wet vs dry.
const WEATHER_BLUE = '#0369A1';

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
  borderRadius: 8,
  fontFamily: FONTS.ui,
  fontWeight: 700,
  fontSize: 16,
  cursor: 'pointer',
  textDecoration: 'none',
};
const QUIET_CTA = { ...PRIMARY_CTA, background: S.surface, color: COLORS.glassNavy, border: `1px solid ${S.border}` };
// The visit's facts under the date: a plain list with thin lines, no boxes.
const FACT_ROW = { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '14px 0', borderTop: `1px solid ${S.softBorder}` };

// "Before your lawn visit": the server sends `lawnPrep` only for an upcoming lawn treatment at the customer's home. It
// says whether pets are on file, plus `wateringLine` (one server-chosen, owner-approved sentence that follows the live
// watering rule; the key is absent when there is none, and the page never builds hour words itself). The pets ask and its link (the portal's Pets section; sign-in happens
// there) show only while no pet is on file: once pets are added, the card carries no pets link (owner 2026-11-14).
function LawnPrepCard({ data }) {
  if (!data?.lawnPrep) return null;
  const { petsOnFile, wateringLine } = data.lawnPrep;
  return (
    <Card data-testid="lawn-prep-card">
      <div data-gt="h3x" style={{ fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, lineHeight: 1.3, marginBottom: 8 }}>
        {LAWN_PREP_COPY.heading}
      </div>
      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 16, color: S.body, lineHeight: 1.55 }}>
        {LAWN_PREP_COPY.lines.map((line) => <li key={line} style={{ marginBottom: 6 }}>{line}</li>)}
        {typeof wateringLine === 'string' && wateringLine ? <li data-testid="lawn-prep-watering-line" style={{ marginBottom: 6 }}>{wateringLine}</li> : null}
      </ul>
      {petsOnFile === true ? null : (
        <div style={{ borderTop: `1px solid ${S.border}`, marginTop: 16, paddingTop: 16 }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: S.text, marginBottom: 4 }}>{LAWN_PREP_COPY.petsHeading}</div>
          <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>{LAWN_PREP_COPY.noPets.text}</div>
          <a href={LAWN_PREP_PETS_HREF} data-glass-accent="" data-glass-size="primary" style={{ ...PRIMARY_CTA, marginTop: 12 }}>
            {LAWN_PREP_COPY.noPets.button}
          </a>
        </div>
      )}
    </Card>
  );
}

function Page({ children }) {
  return (
    <WavesShell variant="customer" topBar="solid">
      <CustomerColumn column="flow" data-glass-clear="" style={{ fontFamily: FONT_BODY, color: S.text }}>
        {children}
      </CustomerColumn>
    </WavesShell>
  );
}

// Mud dauber nests: the server sends `nests` only while this visit can take them.
function VisitNests({ data, token, onChanged }) {
  const save = async (count, was) => {
    const res = await fetch(apptUrl(token, '/nests'), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count, was }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error || ''), { status: res.status });
  };
  return <NestAddon nests={data.nests} date={data.appointment.date} isRecurring={!!data.plan?.isRecurring} onSave={save} onChanged={onChanged} />;
}

function Card({ children, style, ...rest }) {
  return (
    <div data-glass="card" {...rest} style={{ background: S.surface, border: `1px solid ${S.border}`, borderRadius: 8, padding: 24, marginBottom: 16, ...style }}>
      {children}
    </div>
  );
}

// `quiet`: the page already has its one gold button.
function ContactRow({ quiet = false }) {
  return (
    <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
      <a href={WAVES_SUPPORT_SMS_TEL} {...(quiet ? { 'data-glass': 'chip', style: { ...QUIET_CTA, flex: 1 } } : { 'data-glass-accent': '', style: { ...PRIMARY_CTA, flex: 1 } })}>Text Waves</a>
      <a href={WAVES_SUPPORT_PHONE_TEL} data-glass="chip" style={{ ...QUIET_CTA, flex: 1 }}>Call Waves</a>
    </div>
  );
}

// date is 'YYYY-MM-DD'; render the ET calendar day as written so the
// customer sees exactly the day scheduled, regardless of device timezone.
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

// The quoted arrival window (start + 2 hours, owner rule) is derived
// SERVER-side by arrivalWindowRange() in sms-time-format and arrives on the
// payload as `appointment.arrivalWindow`. Do not recompute it here — a
// second implementation is how this page drifts from the reminders and
// reports that quote the same window.

function SkeletonCard() {
  return (
    <Card>
      <div style={{ height: 18, width: '55%', background: S.page, borderRadius: 6, marginBottom: 12 }} />
      <div style={{ height: 14, width: '80%', background: S.page, borderRadius: 6, marginBottom: 8 }} />
      <div style={{ height: 14, width: '65%', background: S.page, borderRadius: 6 }} />
    </Card>
  );
}

// The hour under the visit's date: the time first, its label on the line below (owner 2026-12-28).
function ArrivalWindowLines({ appt }) {
  const small = { display: 'block', fontSize: 14, fontWeight: 500, color: S.body };
  if (appt.arrivalWindow) {
    return (
      <>
        <span style={{ display: 'block' }}>{appt.arrivalWindow}</span>
        <small style={small}>2-hour arrival window</small>
      </>
    );
  }
  // GATE_DAY_ONLY_PROMISE: the customer was told only the day, so the server sends no hour.
  return appt.day_only ? <small data-testid="appointment-day-only-note" style={small}>Arrival window: texted the day before</small> : null;
}

function MessageCard({ title, body, action }) {
  return (
    <Card>
      <div data-gt="h3x" style={{ fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, marginBottom: 8 }}>
        {title}
      </div>
      <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>{body}</div>
      {action ? (
        <a href={action.href} data-glass-accent="" data-glass-size="primary" style={{ ...PRIMARY_CTA, marginTop: 16 }}>
          {action.label}
        </a>
      ) : null}
      <ContactRow />
    </Card>
  );
}

const STATE_COPY = {
  completed: { title: 'This visit is complete', body: 'Thanks for having us out. Questions about the service? Text or call and our team will help.' },
  cancelled: { title: 'This appointment was cancelled', body: "Want to get back on the calendar? Text or call and we'll find you a time." },
  // in_progress copy is phase-aware: the server distinguishes en_route from
  // on_site, and telling someone their tech is "on the way" while he stands
  // in their driveway reads as stale information.
  in_progress: { title: 'Your technician is on the way', body: "This visit is already underway, so it can't be changed online. Need us? Text or call." },
  in_progress_on_site: { title: 'Your technician has arrived', body: "This visit is underway, so it can't be changed online. Need us? Text or call." },
  past: { title: "This visit's time has passed", body: "If we missed each other, pick a new time below - or text or call and we'll sort it out." },
  // Grouped visit: /reschedule/:token refuses every grouped visit while the
  // unit move is staff-only (#3609), so the past-state recovery is the
  // call/text path, never a "Pick a new time" link that dead-ends.
  past_grouped: { title: "This visit's time has passed", body: "If we missed each other, text or call and we'll move the whole visit together for you." },
  // Staff are choosing the replacement slot; the old date/window on the row
  // is stale and deliberately not shown as booked.
  pending_rebook: { title: "We're finding you a new time", body: "Your reschedule request is in - our office is picking the new slot and we'll text you as soon as it's set." },
  on_hold: { title: 'We will call to set a time', body: "This visit is on hold until we talk. Text or call and our team will help." },
  not_available: { title: "We can't show this appointment", body: 'This link may be out of date. Text or call and our team will help.' },
};


function WeatherChip({ weather }) {
  if (!weather || weather.rainChance == null) return null;
  return (
    <span data-glass="chip" data-glass-pill="" style={{
      display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0, whiteSpace: 'nowrap',
      fontSize: 14, fontWeight: 700, color: WEATHER_BLUE, background: `${WEATHER_BLUE}1A`,
      padding: '4px 10px', borderRadius: 9999,
    }}>
      <Icon name={weather.stormy ? 'cloudRain' : 'sun'} size={12} style={{ verticalAlign: '-2px' }} />
      {' '}{weather.rainChance}% rain
    </span>
  );
}

function TechBlock({ tech }) {
  if (!tech) return null;
  const name = tech.firstName || 'Your technician';
  return (
    <div style={{ ...FACT_ROW, alignItems: 'center', gap: 12 }}>
      {tech.photoUrl ? (
        <img
          src={tech.photoUrl}
          alt=""
          referrerPolicy="no-referrer"
          style={{ width: 56, height: 56, borderRadius: '50%', objectFit: 'cover', flexShrink: 0, border: `2px solid ${S.border}` }}
        />
      ) : (
        <div style={{
          width: 56, height: 56, borderRadius: '50%', flexShrink: 0,
          background: COLORS.glassNavy, color: COLORS.white,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 22, fontWeight: 600,
        }}>
          {name.charAt(0).toUpperCase()}
        </div>
      )}
      <div>
        <div style={{ fontSize: 17, fontWeight: 600, color: S.text, lineHeight: 1.3 }}>
          {tech.firstName ? `${tech.firstName} is your technician` : 'Your Waves technician'}
        </div>
        {tech.sameAsLastVisit ? (
          <div style={{ fontSize: 14, color: S.body, marginTop: 2 }}>The same technician as your last visit.</div>
        ) : tech.isNewTechForCustomer && tech.firstName ? (
          <div style={{ fontSize: 14, color: S.body, marginTop: 2 }}>
            First visit with {tech.firstName}. Glad to care for your home.
          </div>
        ) : null}
        <div style={{ fontSize: 14, color: S.body, marginTop: 2 }}>
          On service day we'll text you a live tracking link — watch them arrive in real time.
        </div>
      </div>
    </div>
  );
}

function PlanNote({ plan, grouped }) {
  if (!plan) return null;
  // A grouped one-time row shares its stop with other services — "a single
  // scheduled service" would contradict the visit list right above (codex
  // #3609 r34). The recurring copy talks about the plan, not the visit's
  // service count, so it stays; the one-time sentence is suppressed.
  if (grouped && !plan.isRecurring) return null;
  return (
    <div style={{ ...FACT_ROW, fontSize: 14, color: S.body, lineHeight: 1.5 }}>
      <Icon name="refresh" size={16} style={{ flexShrink: 0, color: WEATHER_BLUE, marginTop: 1 }} />
      <span>
        {plan.isRecurring ? (
          <>
            <strong style={{ color: S.text, fontWeight: 600 }}>Part of your regular plan.</strong>{' '}
            {plan.collectiveAnchor
              ? 'If this visit moves to a different day, your later visits re-anchor around the new date — your schedule always follows your last treatment.'
              // Neutral on purpose: with the collective gate off, the legacy
              // reschedule path still re-anchors a recurring series on a big
              // pull-forward, so "only this visit is affected" would be an
              // unconditional promise the system doesn't keep (codex).
              : "If this visit moves, we'll keep the rest of your plan on track."}
          </>
        ) : (
          <>
            {/* No guarantee language here: coverage varies by service — some
                one-time work (e.g. Bora-Care) carries a SIGNED no-retreatment
                agreement, and this page has no authoritative coverage signal
                to key on. A blanket "if activity comes back, so do we" would
                contradict that contract. Neutral copy until the payload
                carries real per-service coverage. */}
            <strong style={{ color: S.text, fontWeight: 600 }}>One-time treatment.</strong>{' '}
            A single scheduled service — your service report will cover what we found and any recommended next steps.
          </>
        )}
      </span>
    </div>
  );
}

// The customer's whole day (GATE_DAY_REMINDER_FIRST_STOP): one reminder goes out about the first stop, so the page it
// links to lists every visit that day, in order. The server decides when; an absent key renders nothing.
const DAY_VISIT_STATE = { en_route: 'On the way', on_property: 'Here now', complete: 'Done', past: 'This time has passed' };

// When this visit is not coming up (cancelled, say), the rest of the day is what the customer needs to know.
function dayVisitsHeading({ dayVisits: visits, state, isTomorrow, appointment }) {
  const date = appointment?.date ? `on ${formatDateLabel(appointment.date)}` : 'that day';
  const day = state === 'upcoming' && isTomorrow ? 'tomorrow' : date;
  if (visits.some((v) => v.thisVisit)) return `Your visits ${day}`;
  const left = visits.filter((v) => !['complete', 'past'].includes(v.state)).length;
  if (!left) return `Your other visits ${day}`;
  return left > 1 ? `Your other visits ${day} are still on` : `Your other visit ${day} is still on`;
}

function DayVisitsCard({ data }) {
  const visits = data?.dayVisits;
  if (!Array.isArray(visits) || !visits.length) return null;
  const windowsLater = visits.every((v) => !DAY_VISIT_STATE[v.state] && v.dayOnly);
  // No line for a visit whose window the office has not set: only a day-only promise has a window that comes later.
  const whenLine = (v) => DAY_VISIT_STATE[v.state] || v.arrivalWindow || (v.dayOnly ? 'Arrival window comes the day before' : null);
  return (
    <Card data-testid="day-visits">
      <h2 data-gt="h3x" style={{ margin: 0, fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, lineHeight: 1.3 }}>
        {dayVisitsHeading(data)}
      </h2>
      {windowsLater ? <div style={{ fontSize: 14, color: S.body, marginTop: 4, lineHeight: 1.5 }}>Arrival windows come the day before.</div> : null}
      <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
        {visits.map((v, i) => (
          <li key={i} style={{ padding: '12px 0', borderTop: i ? `1px solid ${S.border}` : 'none' }}>
            {v.address ? <div style={{ fontSize: 16, fontWeight: 600, color: S.text, lineHeight: 1.4 }}>{v.address}</div> : null}
            {v.service ? <div style={{ fontSize: 14, color: S.body, marginTop: 4, lineHeight: 1.5 }}>{v.service}</div> : null}
            {!windowsLater && whenLine(v) ? <div style={{ fontSize: 14, color: S.body, marginTop: 4, lineHeight: 1.5 }}>{whenLine(v)}</div> : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

// The signed key of a day reminder's own link: the server lists the day only for it.
function dayQuery() {
  const key = new URLSearchParams(window.location.search).get('day');
  return key ? `?day=${encodeURIComponent(key)}` : '';
}

// The rest of the page is about the one visit this link is for, so a page that lists several says which one.
const ownDayVisit = (visits) => (Array.isArray(visits) && visits.length > 1 ? visits.find((v) => v.thisVisit) : null);

// Under the headline: which home it is about, and that there is more to read below.
function DayVisitIntro({ visits, isTomorrow }) {
  const own = ownDayVisit(visits);
  if (!own) return null;
  return (
    <div style={{ marginTop: 8, fontSize: 16, lineHeight: 1.5, color: S.body }}>
      {own.address ? <div style={{ fontWeight: 600, color: S.text }}>At {own.address}</div> : null}
      This is 1 of your {visits.length} visits {isTomorrow ? 'tomorrow' : 'that day'}. They are all listed below.
    </div>
  );
}

// Plain-text confirmation (no chip, owner 2026-09-04): mounts when the Confirm POST flips `confirmed`, so the tap has
// visible and announced feedback instead of a button that just disappears.
function ConfirmedLine({ data }) {
  if (!data.confirmed) return null;
  return (
    <div role="status" data-testid="appointment-confirmed" style={{ marginTop: 8, fontSize: 14, lineHeight: 1.5, color: S.muted }}>
      {ownDayVisit(data.dayVisits) ? 'This visit is confirmed' : 'Confirmed'}. We&apos;ll see you then.
    </div>
  );
}

// Every service of the stop, one per line.
function ServiceNames({ names }) {
  if (!names) return null;
  return (
    <ul data-testid="visit-services" style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, fontSize: 16, fontWeight: 600, color: S.text, lineHeight: 1.5 }}>
      {names.map((name) => <li key={name}>{name}</li>)}
    </ul>
  );
}

// The promise needs a window on the card: the server sends none for a missing
// or malformed start, and the sentence dangles without a range above it.
function ArrivalLine({ window: range, tech }) {
  if (!range) return null;
  return (
    <div style={{ fontSize: 16, color: S.body, lineHeight: 1.5, marginTop: 12 }}>
      {tech?.firstName || 'Your technician'} arrives any time in this 2-hour window.
    </div>
  );
}

function MoveNote({ visits }) {
  const own = ownDayVisit(visits);
  if (!own) return null;
  const name = [own.service, own.address].filter(Boolean).join(' at ');
  return (
    <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
      This moves your {name}. If another job goes with it, we&apos;ll ask about that one too. For any other visit that day, text or call us.
    </div>
  );
}

export default function AppointmentPage() {
  const { token } = useParams();
  useGlassSurface(true);
  useNoIndexMeta();
  usePageTitle('Your Appointment | Waves Pest Control');
  return <AppointmentPageInner key={token} token={token} />;
}

function AppointmentPageInner({ token }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState(null);

  // A late response must not setState against an unmounted page or land
  // under a different token.
  const loadAbortRef = useRef(null);

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    setNotFound(false);
    setLoadError(false);
    try {
      const res = await fetch(`${apptUrl(token)}${dayQuery()}`, { signal: controller.signal });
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
  }, [token]);

  useEffect(() => {
    load();
    return () => loadAbortRef.current?.abort();
  }, [load]);

  // Posts VisitPrepPhotoForm's FormData to this token's own upload route.
  // No Content-Type header — the browser sets the multipart boundary for a
  // FormData body, and the server's own pre-parser guard (visitPrepPreParser
  // Guard) 404s anything that isn't multipart/form-data. Throws an Error
  // carrying `.status`/`.code` (from the server's `{ error, code }` shape;
  // a plain 404 carries no code) so the form can map it to a customer line.
  const submitVisitPrepPhotos = useCallback(async (formData) => {
    const res = await fetch(`${apptUrl(token)}/photos`, {
      method: 'POST',
      body: formData,
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && body?.ok) return body;
    const err = new Error(body?.error || "We couldn't send that just now.");
    err.status = res.status;
    err.code = body?.code || null;
    throw err;
  }, [token]);

  const confirm = async () => {
    if (confirming) return;
    setConfirming(true);
    setConfirmError(null);
    try {
      // Send the slot this page is actually showing. The server confirms
      // ONLY that slot: an office bulk reschedule can move the visit while
      // leaving it pending, and without this the tap would silently bless a
      // replacement slot the customer was never shown.
      const res = await fetch(`${apptUrl(token)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: data?.appointment?.date ?? null,
          windowStart: data?.appointment?.windowStart ?? null,
          // Identity of the member set this page showed as one appointment:
          // the server confirms exactly that set (never siblings the page
          // did not render); null = the single-service page.
          membershipKey: data?.service?.visit?.membershipKey ?? null,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.success) {
        // Grouped: the server reports the VISIT's state after the fan-out —
        // a dispatch-owned sibling can stay pending, so the pill follows the
        // answer a reload would give, not an assumed "Confirmed".
        // confirmable is cleared either way: the tap did its work (a
        // dispatch-owned sibling that stays pending is the office's, not a
        // reason to keep offering the button).
        setData((prev) => (prev ? { ...prev, confirmed: body.confirmed !== false, confirmable: false } : prev));
        return;
      }
      // The visit changed under us (cancelled, moved, started) — reload so
      // the page tells the truth instead of retrying a stale action.
      if (body.code === 'CHANGED' || body.code === 'NOT_CONFIRMABLE') {
        await load();
        setConfirmError('This appointment just changed — here are the latest details.');
        return;
      }
      setConfirmError("We couldn't confirm that just now. Please try again, or text us and we'll help.");
    } catch {
      setConfirmError("We couldn't confirm that just now. Please try again, or text us and we'll help.");
    } finally {
      setConfirming(false);
    }
  };

  if (loading) return <Page><SkeletonCard /></Page>;
  if (notFound) {
    return (
      <Page>
        <PublicStateCard state="not-found" resource="appointment" />
      </Page>
    );
  }
  if (loadError) {
    return (
      <Page>
        <PublicStateCard state="error" resource="appointment" onRetry={load} />
      </Page>
    );
  }

  if (data?.state !== 'upcoming') {
    const grouped = !!data?.service?.visit;
    const stateKey = data?.state === 'in_progress' && data?.phase === 'on_site'
      ? 'in_progress_on_site'
      : data?.state === 'past' && grouped
        ? 'past_grouped'
        : data?.state;
    const copy = STATE_COPY[stateKey] || STATE_COPY.not_available;
    // A missed pending/confirmed visit stays self-service rebookable
    // (reschedule-public deliberately allows it) - the token in this URL is
    // the same reschedule token, so the recovery path costs one link.
    // Not for a grouped visit: the reschedule route rejects it (reason
    // 'grouped'), so the link would be a deterministic dead end (codex r12).
    const action = data?.state === 'past' && !grouped
      ? { href: `/reschedule/${token}`, label: 'Pick a new time' }
      : null;
    return <Page><MessageCard title={copy.title} body={copy.body} action={action} /><DayVisitsCard data={data} /><LawnPrepCard data={data} /></Page>;
  }

  const appt = data.appointment || {};
  const serviceLabel = (data.service?.type || 'service').toLowerCase();
  const names = data.service?.names; // several services at this stop
  // Server-computed in Eastern time — the visit date is an ET calendar day,
  // and the device clock can already disagree with it.
  const isTomorrow = !!data.isTomorrow;
  // Dead-link guard (C3/C6): a token alone isn't enough — canMoveOnline is
  // false for a visit that already starts inside the self-serve move-notice
  // window, where /reschedule/:token would just refuse the move. Defaults
  // true so an older cached payload (no canMoveOnline field yet) keeps
  // today's behavior rather than hiding the card.
  const canPickOnline = !!data.rescheduleToken && data.canMoveOnline !== false;

  return (
    <Page>
      <Card style={{ borderTop: `3px solid ${WEATHER_BLUE}` }}>
        <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, lineHeight: 1.3 }}>
          {/* No greeting by name. The token is per-VISIT, not per-recipient:
              appointment notifications fan out to a spouse, tenant, buyer or
              other service contact, each SMS personalized to THAT contact,
              while this page only ever knew the account holder. Jane would
              get "Hello Jane" and open a page headed "Hi John" (codex r9).
              The text carrying the link already greets the right person. */}
          Your {names ? 'services are' : `${serviceLabel} is`} {isTomorrow ? 'tomorrow' : 'booked'}.
        </h1>
        <ServiceNames names={names} />
        <DayVisitIntro visits={data.dayVisits} isTomorrow={isTomorrow} />
        <ConfirmedLine data={data} />

        <div data-glass="soft" style={{
          display: 'flex', alignItems: 'center', gap: 12, marginTop: 16,
          background: S.soft, border: `1px solid ${S.softBorder}`, borderRadius: 8, padding: 14,
        }}>
          <span style={{ flex: 1, fontSize: 16, fontWeight: 600, color: S.text, lineHeight: 1.3 }}>
            {formatDateLabel(appt.date)}
            <ArrivalWindowLines appt={appt} />
          </span>
          <WeatherChip weather={data.weather} />
        </div>

        <ArrivalLine window={appt.arrivalWindow} tech={data.tech} />

        {/* The server's confirmable flag mirrors the POST guard exactly
            (pending only, not dispatch-owned) — rendering on anything less
            offers a button that deterministically 409s. */}
        {!data.confirmable || data.confirmed ? null : (
          <button
            type="button"
            data-glass-accent=""
            data-glass-size="primary"
            onClick={confirm}
            disabled={confirming}
            style={{ ...PRIMARY_CTA, marginTop: 16, opacity: confirming ? 0.5 : 1, cursor: confirming ? 'default' : 'pointer' }}
          >
            {confirming ? 'Confirming…' : 'Confirm this appointment'}
          </button>
        )}
        {confirmError ? (
          <div style={{
            background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8,
            padding: '10px 12px', fontSize: 14, color: '#9A3412', marginTop: 12, lineHeight: 1.45,
          }}>
            {confirmError}
          </div>
        ) : null}

        <div style={{ marginTop: 16 }}>
          {data.weather?.stormy ? (
            <div style={{ ...FACT_ROW, fontSize: 14, color: S.body, lineHeight: 1.5 }}>
              <Icon name="cloudRain" size={16} style={{ flexShrink: 0, color: WEATHER_BLUE, marginTop: 1 }} />
              <span>
                <strong style={{ color: S.text, fontWeight: 600 }}>Storms are possible that day.</strong>{' '}
                If we need to re-time your visit around heavy rain, you'll get a text with your new
                time — treatments need a few dry hours to bond and work as designed.
              </span>
            </div>
          ) : null}

          <TechBlock tech={data.tech} />
          <PlanNote plan={data.plan} grouped={!!data.service?.visit} />
        </div>

        {data.calendarEligible ? (
          <a
            data-glass="soft"
            href={`${apptUrl(token)}/calendar.ics`}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              marginTop: 12, padding: '12px 16px', borderRadius: 8,
              background: S.soft, border: `1px solid ${S.softBorder}`,
              fontSize: 16, fontWeight: 600, color: S.text, textDecoration: 'none',
            }}
          >
            <Icon name="calendar" size={16} />
            Add to calendar
          </a>
        ) : null}
        <VisitNests data={data} token={token} onChanged={load} />
      </Card>

      <DayVisitsCard data={data} />

      {/* GATE_VISIT_PREP_PHOTOS: key absent (gate off) or eligible:false renders nothing. */}
      {data.prepPhotos?.eligible ? (
        <Card data-testid="visit-prep-card">
          <VisitPrepPhotoForm
            photosRemaining={data.prepPhotos.photosRemaining}
            onSubmit={submitVisitPrepPhotos}
          />
        </Card>
      ) : null}

      <LawnPrepCard data={data} />

      {canPickOnline ? (
        <Card>
          <div data-gt="h3x" style={{ fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, marginBottom: 8 }}>
            Need a different time?
          </div>
          <MoveNote visits={data.dayVisits} />
          <a href={`/reschedule/${data.rescheduleToken}${dayQuery()}`} data-glass="chip" style={{ ...QUIET_CTA, marginTop: 8 }}>
            See open times
          </a>
        </Card>
      ) : data.service?.visit ? (
        /* Grouped visit: self-serve moves are staff-only for now (#3609) —
           say so here instead of offering a slot picker that would refuse. */
        <Card>
          <div data-gt="h3x" style={{ fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, marginBottom: 8 }}>
            Need a different time?
          </div>
          <div data-testid="visit-grouped-reschedule" style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
            This visit includes more than one service, so we'll move the whole visit together for you — just text or call.
          </div>
        </Card>
      ) : null}

      <Card>
        <div data-gt="h3x" style={{ fontSize: 22, fontWeight: 700, fontFamily: FONTS.heading, marginBottom: 8 }}>
          Questions?
        </div>
        <div style={{ fontSize: 16, color: S.body, lineHeight: 1.55 }}>
          Text or call {WAVES_SUPPORT_PHONE_DISPLAY} and our team will help.
        </div>
        <ContactRow quiet />
      </Card>
    </Page>
  );
}
