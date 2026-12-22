// Expanded Visit Brief for one stop on the tech route (TechHomePage
// StopRow accordion). Everything here is READ-ONLY display of data the
// server already derived:
//   - day-payload row fields (phone, address, alerts, line-scoped
//     last-visit previews, prepaid, billingLane.prediction)
//   - GET /admin/schedule/:id/estimate-source  → the Quoted section
//   - GET /admin/schedule/:id/visit-brief      → access codes + history
//     (+ `accessFlags` with GATE_VISIT_ACCESS_FLAGS=on: the "Before you go in"
//     cards; their Right / Wrong tap is POST /admin/schedule/:id/access-flags/:questionId)
//     (LLM prose only when GATE_PREVISIT_BRIEF serves a brief; the
//     deterministic `facts` block when GATE_VISIT_FACTS is on; silent
//     degrade to day-row alerts alone when both are dark)
// Grouped stops fetch and render PER MEMBER: siblings keep their own
// line-scoped history, billing lanes, and possibly separate estimate
// provenance — the panel dedupes what is genuinely shared (property
// access, an estimate both lines came from) and shows the rest per
// service. Money labels are deliberately distinct — Quoted / Paid ·
// prepaid / Amount due today — and never show a catalog price. Checkout
// math stays in MobileCheckoutSheet; this panel displays, checkout
// charges.
//
// One exception to read-only: when the tech holds their own Twilio line
// (GET /api/tech/line → techLine prop), Call and Text go through the line
// instead of the personal phone — POST /api/tech/line/call (press-1 bridge
// to the tech's cell, then the customer) and POST /api/tech/line/sms (an
// inline compose). Without a line the tel:/sms: links stay as they were.
// With GATE_TECH_SET_TEXTS on, the line also lists set texts (fixed wording
// the server renders) — POST /api/tech/line/set-text — and a Last reply card
// reads the customer's answer — GET /api/tech/line/replies.
//
// Tech portal style rule (CLAUDE.md): inline styles, no Tailwind, no
// components/ui.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Camera, ClipboardCheck, ClipboardList, CreditCard, FileText, Flag, Map, MessageSquare, Phone } from 'lucide-react';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { DEAD_ASSIGNMENT_STATUSES, stopPropertyAlerts, TERMINAL_STATUSES } from './routeStops';
import { withPassLinks } from './passLinks';
import CustomerAskedSection from './CustomerAskedSection';
import VisitBriefOnSiteSection from './VisitBriefOnSiteSection';
import { canRecordConsultationOutcome } from '../../lib/consultationVisit';
import { isProjectBackedCompletion, projectReportClosed } from '../../lib/dispatchCompletionRouting';
import { isMlUnit, mlToFlOz } from '../../lib/measure-units';
import { formatETDateTime, formatETTime } from '../../lib/timezone';
import {
  fmtMoney,
  lawnGateLabels,
  prepaidLine,
  quotedLineLabel,
  quotedTermsLabel,
  recordlessVisitNeedsCloseout,
  smsHref,
  telHref,
  visitMoneySummary,
} from './visitBrief';
import { useVisitPrepPhotoUrls } from '../../hooks/useVisitPrepPhotoUrls';
import PropertyFertilizerMap from '../../components/tech/PropertyFertilizerMap';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import VisitTextsSection from './VisitTextsSection';
import { detectServiceCategory } from '../../lib/service-colors';
import HomeNoteSection from './HomeNoteSection';
import CustomerInfoCard from '../../components/visit/CustomerInfoCard';
import PastVisitsSection from './PastVisitsSection';
import LawnPreSprayPhotoCard from '../../components/tech/LawnPreSprayPhotoCard';

// Inside the field workspace (.tech-field, tech-field.css) these resolve to the
// Waves Admin look; the fallbacks are the same light values, for a render
// outside it.
const DARK = {
  bg: 'var(--tfx-bg, #fafaf9)',
  card: 'var(--tfx-card, #ffffff)',
  border: 'var(--tfx-border, #d6d3d1)',
  teal: 'var(--tfx-accent, #1c1917)',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
  onAccent: 'var(--tfx-on-accent, #ffffff)',
  ok: 'var(--tfx-ok, #1c1917)',
};

const sectionLabelStyle = {
  fontSize: 14,
  fontWeight: 500,
  lineHeight: 1.4,
  color: DARK.text,
  margin: '16px 0 6px',
  fontFamily: "var(--tfx-font, 'Roboto', system-ui, sans-serif)",
};

const factRowStyle = { fontSize: 14, color: DARK.text, margin: '3px 0 0' };
const factMutedStyle = { fontSize: 14, color: DARK.muted, margin: '3px 0 0' };

function SectionLabel({ children }) {
  return <div style={sectionLabelStyle}>{children}</div>;
}

// Member service-type sub-label inside a section, shown only on grouped
// stops where per-member blocks need telling apart.
function MemberLabel({ service, show }) {
  if (!show) return null;
  return (
    <p style={{ ...factMutedStyle, margin: '6px 0 0' }}>
      {service.serviceType || service.service_type || 'Service'}
    </p>
  );
}

// tel:/sms: anchors styled like the visit's .tf-button — real links so iOS hands them
// to the dialer/Messages without a tap-through.
function LinkBtn({ href, icon, label, onClick, disabled = false }) {
  const style = { flex: 1 };
  if (href) {
    return <a className="tf-button" href={href} style={style}>{icon} {label}</a>;
  }
  return (
    <button type="button" className="tf-button" onClick={onClick} disabled={disabled} style={style}>
      {icon} {label}
    </button>
  );
}

// The exact code rows the day payload never carries (redacted there by
// design) — only non-null codes render.
// The access-code kind each profile code field is (for the dedupe below).
const PROFILE_CODE_KIND = { neighborhoodGate: 'neighborhood_gate', propertyGate: 'property_gate', garage: 'garage', lockbox: 'lockbox' };

const CODE_LABELS = [
  ['neighborhoodGate', 'Neighborhood gate'],
  ['propertyGate', 'Property gate'],
  ['garage', 'Garage'],
  ['lockbox', 'Lockbox'],
];

const gateBtnStyle = {
  minHeight: 36, padding: '4px 12px', borderRadius: 6, fontSize: 14, cursor: 'pointer',
  border: `1px solid ${DARK.border}`, background: 'transparent', color: DARK.text,
};

// A visitor or QR pass the server marks as kind pass is a button that opens
// the pass in a new tab; free-form notes and alerts keep their raw text.
const passButtonStyle = { ...gateBtnStyle, display: 'inline-flex', alignItems: 'center', textDecoration: 'none', margin: '0 2px' };
const passLinks = (text) => withPassLinks(text, { style: passButtonStyle });

// Neighborhood gate codes from the visit.
// `gate` ({ visitId, request, onChanged }) is set when this stop's
// neighborhood can take them: a neighborhood code alert then offers "Wrong
// code" (the office checks it; it is never removed here) and the section
// offers "Add gate code" (live for every stop in the neighborhood).
function useGateCodeActions(gate) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const post = async (suffix, body, ok) => {
    setBusy(true);
    setNote(null);
    try {
      const saved = await gate.request(`/admin/neighborhood-access/visits/${gate.visitId}/entries${suffix}`, { method: 'POST', body: JSON.stringify(body) });
      setNote({ ok: typeof ok === 'function' ? ok(saved) : ok });
      gate.onChanged?.();
      return true;
    } catch (err) {
      setNote({ error: err?.message || 'Could not save. Try again.' });
      // The code changed under this screen: show the route's current one.
      if (err?.code === 'entry_changed') gate.onChanged?.();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const busyRef = useRef(false);
  return {
    busy,
    note,
    clearNote: () => setNote(null),
    markWrong: async (alert) => {
      if (busyRef.current) return;
      busyRef.current = true;
      try {
        const ok = await gate.confirm(`Report "${alert.text}" as not working? The office will check it.`, {
          title: 'Report gate code?',
          confirmLabel: 'Report wrong',
        });
        if (!ok) return;
        await post(`/${alert.neighborhoodEntryId}/wrong`, { code: alert.neighborhoodEntryCode }, 'Reported. The office will check that code.');
      } finally {
        busyRef.current = false;
      }
    },
    // A home in no neighborhood keeps the code itself (the server says which).
    add: (code) => post('', { code }, (saved) => (saved?.scope === 'home' ? 'Saved to this home.' : "Saved to this neighborhood's gate codes.")),
  };
}

function GateAlertControl({ alert, actions }) {
  if (alert.reportedWrong) return <span style={{ color: DARK.muted, flexShrink: 0 }}>Reported wrong</span>;
  return (
    <button type="button" disabled={actions.busy} onClick={() => actions.markWrong(alert)} style={{ ...gateBtnStyle, flexShrink: 0, opacity: actions.busy ? 0.6 : 1 }}>
      Wrong code
    </button>
  );
}

function GateAddCode({ actions }) {
  const [adding, setAdding] = useState(false);
  const [code, setCode] = useState('');
  const typed = code.trim();
  const close = () => { setAdding(false); setCode(''); };
  const submit = async (e) => {
    e.preventDefault();
    if (typed && await actions.add(typed)) close();
  };
  return (
    <>
      {adding ? (
        <form onSubmit={submit} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
          <input
            aria-label="Neighborhood gate code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="tel"
            autoComplete="off"
            maxLength={12}
            placeholder="Gate code"
            style={{ ...gateBtnStyle, cursor: 'text', flex: '1 1 120px', minWidth: 0 }}
          />
          <button type="submit" disabled={actions.busy || !typed} style={{ ...gateBtnStyle, opacity: actions.busy || !typed ? 0.6 : 1 }}>
            {actions.busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" disabled={actions.busy} onClick={() => { close(); actions.clearNote(); }} style={gateBtnStyle}>Cancel</button>
        </form>
      ) : (
        <div style={{ marginTop: 8 }}>
          <button type="button" disabled={actions.busy} onClick={() => { setAdding(true); actions.clearNote(); }} style={gateBtnStyle}>Add gate code</button>
        </div>
      )}
      {actions.note?.ok && <p role="status" style={factMutedStyle}>{actions.note.ok}</p>}
      {actions.note?.error && <p role="alert" style={{ ...factMutedStyle, color: DARK.red }}>{actions.note.error}</p>}
    </>
  );
}

const alertRowStyle = (a, split) => {
  const accent = a?.type === 'chemical' ? DARK.red : a?.type === 'no_card_on_file' ? DARK.amber : null;
  return {
    fontSize: 14,
    color: accent || DARK.text,
    fontWeight: a?.type === 'no_card_on_file' ? 500 : undefined,
    marginBottom: 3,
    paddingLeft: 8,
    borderLeft: `2px solid ${accent || DARK.teal}`,
    ...(split ? { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } : {}),
  };
};

// "Before you go in": the access and safety flags the hourly AI read found for
// this visit (visit-brief `accessFlags`, GATE_VISIT_ACCESS_FLAGS=on). Each card
// quotes the customer's own words; Right / Wrong teaches the reader, and Right on a
// dog flag with no pets on file saves a pet line to the profile. A wrong flag
// stays as its one line for this view and is gone on reload.
const FLAG_AMBER = { border: '#fcd34d', title: '#854d0e', badge: '#fef3c7' };
const flagButtonStyle = (filled, busy) => ({
  minHeight: 44, flex: 1, padding: '8px 12px', borderRadius: 8, fontSize: 14, fontWeight: 500, cursor: busy ? 'default' : 'pointer',
  border: `1px solid ${filled ? DARK.teal : DARK.border}`, background: filled ? DARK.teal : 'transparent',
  color: filled ? DARK.onAccent : DARK.text, opacity: busy ? 0.6 : 1,
});

function flagLine(status, saved) {
  if (status === 'wrong') return 'Marked wrong. Hidden for this visit.';
  return saved ? 'Saved to Pets. Thanks.' : 'Marked right. Thanks.';
}

function AccessFlagCard({ flag, serviceId, request, onChanged }) {
  // The server's answer decides what shows on every refresh; local state only covers a tap on THIS card (the section
  // keys it by visit, question and evidence) that has been answered but not yet read back.
  const [tap, setTap] = useState({ busy: false, status: null, saved: false, error: '' });
  const amber = flag.tone === 'amber';
  const shownStatus = flag.status === 'right' ? 'right' : tap.status;
  const answered = shownStatus === 'right' || shownStatus === 'wrong';
  async function send(verdict) {
    setTap((t) => ({ ...t, busy: true, error: '' }));
    try {
      const out = await request(`/admin/schedule/${encodeURIComponent(serviceId)}/access-flags/${encodeURIComponent(flag.questionId)}`, { method: 'POST', body: JSON.stringify({ verdict, evidenceId: flag.evidenceId }) });
      // Only an explicit answer counts: an empty 2xx leaves the outcome unknown, so the buttons stay.
      const status = out?.status === 'right' || out?.status === 'wrong' ? out.status : (out?.saved === true ? 'right' : null);
      if (!status) throw new Error('Could not save. Try again.');
      setTap({ busy: false, status, saved: out?.saved === true, error: '' });
    } catch (err) {
      // The evidence moved (a newer read, or someone already answered): read the brief again.
      if (err?.status === 409) onChanged?.();
      setTap((t) => ({ ...t, busy: false, error: err?.status === 409 ? 'This flag changed. Check it again.' : (err?.message || 'Could not save. Try again.') }));
    }
  }
  return (
    <div
      data-testid={`access-flag-${flag.questionId}`}
      style={{ background: DARK.card, border: `1px solid ${amber ? FLAG_AMBER.border : DARK.border}`, borderRadius: 10, padding: 12, margin: '6px 0 0' }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <span
          aria-hidden="true"
          style={{ flexShrink: 0, width: 24, height: 24, borderRadius: '50%', background: amber ? FLAG_AMBER.badge : DARK.bg, border: amber ? 'none' : `1px solid ${DARK.border}`, color: amber ? FLAG_AMBER.title : DARK.muted, fontSize: 14, fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          {amber ? '!' : 'i'}
        </span>
        <div style={{ minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: 15, fontWeight: 500, lineHeight: 1.35, color: amber ? FLAG_AMBER.title : DARK.text }}>{flag.title}</p>
          {flag.quote && <p style={{ margin: '4px 0 0', fontSize: 14, color: DARK.muted }}>{`\u201C${flag.quote}\u201D`}</p>}
          {flag.source && <p style={{ margin: '2px 0 0', fontSize: 14, color: DARK.muted }}>{flag.source}</p>}
        </div>
      </div>
      {answered ? (
        <p role="status" style={{ ...factMutedStyle, margin: '10px 0 0' }}>{flagLine(shownStatus, tap.saved)}</p>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button type="button" disabled={tap.busy} onClick={() => send('right')} style={flagButtonStyle(true, tap.busy)}>
              {flag.saveToFile === 'pets' ? 'Right \u00B7 save to file' : 'Right'}
            </button>
            <button type="button" disabled={tap.busy} onClick={() => send('wrong')} style={flagButtonStyle(false, tap.busy)}>Wrong</button>
          </div>
          {tap.error && <p role="alert" style={{ ...factMutedStyle, color: DARK.red, margin: '8px 0 0' }}>{tap.error}</p>}
        </>
      )}
    </div>
  );
}

// Flags are per visit and each visit keeps its own evidence and verdict, so a grouped stop lists every service's flags
// under its own label: a confirmed flag on one service never hides an open one on a sibling.
function collectAccessFlags(services, byService) {
  return services
    .map((service) => {
      const list = byService[service.id]?.brief?.accessFlags;
      return { service, flags: (Array.isArray(list) ? list : []).filter((flag) => flag?.questionId) };
    })
    .filter((member) => member.flags.length);
}

function AccessFlagsSection({ members, grouped, request, onChanged }) {
  if (!request || !members.length) return null;
  return (
    <div data-testid="visit-brief-access-flags">
      <div style={{ ...sectionLabelStyle, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <span>Before you go in</span>
        <span style={{ fontWeight: 400, color: DARK.muted }}>Read by AI</span>
      </div>
      {members.map(({ service, flags }) => (
        <div key={service.id}>
          <MemberLabel service={service} show={grouped} />
          {flags.map((f) => <AccessFlagCard key={`${service.id}:${f.questionId}:${f.evidenceId}`} flag={f} serviceId={service.id} request={request} onChanged={onChanged} />)}
        </div>
      ))}
    </div>
  );
}

function accessNoteRows(access, alerts) {
  if (!access) return [];
  const repeated = alerts.some((alert) => (typeof alert === 'string' ? alert : alert.text) === access.accessNotes);
  return [
    ['Pets', access.pets],
    ['Pets secured', access.petsSecuredPlan],
    ['Chemical sensitivity', access.chemicalSensitivities],
    ['Parking', access.parkingNotes],
    ['Access', repeated ? null : access.accessNotes],
    ['Instructions', access.specialInstructions],
  ].filter(([, value]) => value);
}

function AccessSection({ alerts, access, gate = null, leadAlertsShown }) {
  const gateActions = useGateCodeActions(gate);
  // Keep reportable gate codes beside their Wrong code control.
  const visibleAlerts = leadAlertsShown ? alerts.filter((a) => Boolean(gate && a?.neighborhoodEntryId)) : alerts;
  const codeRows = access
    ? CODE_LABELS.map(([key, label]) => (access.codes?.[key] ? [label, access.codes[key]] : null)).filter(Boolean)
    : [];
  const noteRows = accessNoteRows(access, alerts);
  if (!visibleAlerts.length && !codeRows.length && !noteRows.length && !gate) return null;
  return (
    <>
      <SectionLabel>Access</SectionLabel>
      {visibleAlerts.map((a, i) => {
        const text = typeof a === 'string' ? a : a?.text;
        if (!text) return null;
        const canReport = !!gate && !!a?.neighborhoodEntryId;
        return (
          <div key={i} style={alertRowStyle(a, canReport)}>
            {canReport ? <span>{text}</span> : text}
            {canReport && <GateAlertControl alert={a} actions={gateActions} />}
          </div>
        );
      })}
      {codeRows.map(([label, code]) => (
        <p key={label} style={factRowStyle}>
          <span style={{ color: DARK.muted }}>{label}: </span>
          <span style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: 500 }}>{code}</span>
        </p>
      ))}
      {noteRows.map(([label, value]) => (
        <p key={label} style={factRowStyle}>
          <span style={{ color: DARK.muted }}>{label}: </span>{value}
        </p>
      ))}
      {gate && <GateAddCode actions={gateActions} />}
    </>
  );
}

// Label warnings for the animal kinds on the customer's Pets form (facts.labelAnimalWarnings, lawn treatment visits
// only; the server picks the fixed lines). Shown as given; a shape this panel does not know renders nothing.
function firstLabelWarnings(memberBits) {
  return memberBits.map((m) => m.facts?.labelAnimalWarnings).find((w) => Array.isArray(w) && w.length) || null;
}

function firstGrassWarnings(memberBits) {
  return memberBits.map((m) => m.facts?.labelGrassWarnings).find((w) => w && typeof w.heading === 'string' && Array.isArray(w.lines) && w.lines.length) || null;
}

function validPreSprayAlert(alert) {
  return alert && typeof alert.text === 'string' && alert.text.trim().length > 0;
}

function firstLawnPreSprayBrief(memberBits) {
  return memberBits.map((m) => m.facts?.lawnPreSprayBrief).find((b) => (
    b && ((typeof b.summary === 'string' && b.summary.trim().length > 0) || (Array.isArray(b.alerts) && b.alerts.some(validPreSprayAlert)))
  )) || null;
}

function lawnPreSprayPhotoContext(stop, memberBits, request) {
  const isLawn = (m) => m?.id && detectServiceCategory(m.serviceType || m.service_type) === 'lawn';
  const activeLawn = stop.services.find((m) => isLawn(m) && !TERMINAL_STATUSES.has(m.status)) || null;
  const service = activeLawn || stop.services.find(isLawn) || null;
  const initialBrief = memberBits.map((m) => m.facts?.lawnPreSprayBrief?.photoBrief).find(Boolean) || null;
  return { service, request: activeLawn ? request : null, initialBrief };
}

function LawnPreSprayBriefSection({ stop, memberBits, request, onPhotoBusyChange }) {
  const brief = firstLawnPreSprayBrief(memberBits);
  const photo = stop ? lawnPreSprayPhotoContext(stop, memberBits, request) : null;
  const summary = typeof brief?.summary === 'string' ? brief.summary.trim() : '';
  const alerts = (Array.isArray(brief?.alerts) ? brief.alerts : []).filter(validPreSprayAlert);
  const showRules = Boolean(summary || alerts.length);
  const showPhoto = Boolean(photo?.service);
  if (!showRules && !showPhoto) return null;
  return (
    <>
      {showRules && (
        <div data-testid="visit-brief-lawn-prespray">
          <SectionLabel>{typeof brief.heading === 'string' && brief.heading.trim() ? brief.heading : 'Pre-spray checks'}</SectionLabel>
          {summary && <p data-testid="visit-brief-lawn-prespray-summary" style={{ ...factRowStyle, fontWeight: 500 }}>{summary}</p>}
          {alerts.map((alert, idx) => (
            <p
              key={alert.code || `${idx}-${alert.text.slice(0, 24)}`}
              data-testid={alert.code ? `visit-brief-prespray-${alert.code}` : 'visit-brief-prespray-alert'}
              style={{ ...factRowStyle, margin: '6px 0 0', paddingLeft: 10, borderLeft: `3px solid ${alert.severity === 'warn' ? DARK.amber : DARK.border}` }}
            >
              {alert.text}
            </p>
          ))}
        </div>
      )}
      {showPhoto && <LawnPreSprayPhotoCard service={photo.service} request={photo.request} initialBrief={photo.initialBrief} onBusyChange={onPhotoBusyChange} />}
    </>
  );
}

function GrassWarningsSection({ warning }) {
  if (!warning || typeof warning.heading !== 'string' || !Array.isArray(warning.lines) || !warning.lines.length) return null;
  return (
    <div data-testid="visit-brief-grass-warnings">
      <SectionLabel>Grass &amp; product warnings</SectionLabel>
      <p style={{ ...factRowStyle, fontWeight: 500 }}>{warning.heading}</p>
      {warning.lines.map((line) => <p key={line} style={factRowStyle}>{line}</p>)}
    </div>
  );
}

function LabelWarningsSection({ warnings }) {
  const rows = (Array.isArray(warnings) ? warnings : []).filter((w) => w && typeof w.label === 'string' && Array.isArray(w.lines) && w.lines.length);
  if (!rows.length) return null;
  return (
    <div data-testid="visit-brief-label-warnings">
      <SectionLabel>Label warnings</SectionLabel>
      {rows.map((w) => (
        <div key={w.kind || w.label} style={{ margin: '6px 0 0' }}>
          <p style={{ ...factRowStyle, fontWeight: 500 }}>{w.label} on file ({(Array.isArray(w.names) ? w.names : []).join(', ') || 'no name'})</p>
          {w.lines.map((line) => <p key={line} style={factRowStyle}>{line}</p>)}
        </div>
      ))}
    </div>
  );
}

// Access codes the customer gave (access codes section, read only): the
// active standing codes plus one-visit codes tied to a visit of this stop.
// Read per visit (owner 2026-10-05: a technician sees the codes of a visit
// assigned to them); a 404 or 403 hides the block.
const ACCESS_KIND_LABELS = {
  neighborhood_gate: 'Neighborhood gate', property_gate: 'Property gate', door: 'Door or lock',
  lockbox: 'Lockbox', garage: 'Garage', call_box: 'Call box', pass: 'Visitor pass', other: 'Access code',
};

function VisitAccessCodes({ request, customerId, visitIds, shownCodes }) {
  // Rows are kept with the stop they were read for and shown only for that
  // stop, so the first render of a new stop never shows the last stop's codes.
  const [loaded, setLoaded] = useState({ key: '', rows: [] });
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const visitKey = visitIds.join(',');
  const stopKey = `${customerId || ''}|${visitKey}`;
  const rows = loaded.key === stopKey ? loaded.rows : [];
  useEffect(() => {
    if (!request || !customerId) return undefined;
    let cancelled = false;
    const ids = visitKey ? visitKey.split(',') : [];
    setFailed(false);
    // Not found (404) or not this technician's visit (403) hides the block; any
    // other failure says so, so a technician never takes "no codes" for an
    // outage and can try again.
    Promise.all(ids.map((id) => request(`/admin/access-codes/visits/${encodeURIComponent(id)}`)
      .then((data) => (Array.isArray(data?.accessCodes) ? data.accessCodes : []))
      .catch((err) => {
        if (err && (err.status === 404 || err.status === 403)) return [];
        throw err;
      })))
      .then((lists) => {
        if (cancelled) return;
        const seen = new Set();
        setLoaded({ key: stopKey, rows: lists.flat().filter((r) => (seen.has(r.id) ? false : seen.add(r.id))) });
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [request, customerId, visitKey, stopKey, attempt]);
  const ids = visitKey ? visitKey.split(',') : [];
  // Already shown above for the SAME access point; equal values at different
  // points (a gate and a door both 1234) are both shown.
  // Codes compare as the server does: case and every space ignored ("# 4821" = "#4821").
  const canon = (c) => String(c || '').replace(/\s+/g, '').toLowerCase();
  const shown = new Set(shownCodes.map(([kind, c]) => `${kind}:${canon(c)}`));
  // A one-home customer's gate, garage and lockbox rows come marked
  // `profileBacked`. The brief's profile codes may be off, fail soft or come
  // from a stale cached brief, so a row is hidden only when the card already
  // shows that exact code for the same access point (the dedupe below); a row
  // whose code differs is the current one and is always shown.
  const mine = rows.filter((r) => (r.life === 'standing' || ids.includes(r.scheduledServiceId))
    && !(r.code && !r.instructions && shown.has(`${r.kind}:${canon(r.code)}`)));
  if (failed) {
    return (
      <>
        <SectionLabel>Access codes</SectionLabel>
        <p role="alert" style={factRowStyle}>
          Could not load this stop's access codes.{' '}
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </p>
      </>
    );
  }
  if (!mine.length) return null;
  return (
    <>
      <SectionLabel>Access codes</SectionLabel>
      {mine.map((r) => (
        <p key={r.id} style={factRowStyle}>
          <span style={{ color: DARK.muted }}>{ACCESS_KIND_LABELS[r.kind] || 'Access code'}{r.shared ? ' (neighborhood)' : ''}{r.life === 'visit' ? ' (this visit)' : ''}: </span>
          {r.code && <span style={{ fontFamily: "'JetBrains Mono', monospace", fontWeight: 500 }}>{r.code}</span>}
          {r.code && r.instructions ? ' · ' : ''}
          {r.kind === 'pass' ? passLinks(r.instructions) : r.instructions}
        </p>
      ))}
    </>
  );
}

// Customer photos sent before the visit (PR 3a, GATE_VISIT_PREP_PHOTOS —
// facts.customerFlagged). Stop-level, not per-member: deterministicVisitFacts
// resolves the CURRENT stop membership server-side, so every member's own
// facts carry the SAME list — the caller (the main render below) passes
// whichever member's brief answered it, and its service.id doubles as the
// id for the thumbnails fetch (the server resolves the same stop from any
// of its member ids). PR 5 (GATE_VISIT_PREP_PEST_READ) adds `entry.read` —
// built server-side from ONLY fixed pest-engine fields (never free model
// text) — rendered by formatVisitPrepReadLine/renderVisitPrepRead below.
const VISIT_PREP_TOPIC_LABELS = {
  pest: 'Pest',
  lawn: 'Lawn',
  tree_shrub: 'Tree & shrub',
  other: 'Something else',
};

// Same VALID_LOCATIONS set the customer service-request form's picker
// uses (PortalPage.jsx's ReportIssueOverlay locationOptions) — kept as a
// small local map rather than importing that component-local array.
const VISIT_PREP_LOCATION_LABELS = {
  front_yard: 'Front yard',
  back_yard: 'Back yard',
  side_yard: 'Side yard',
  inside_home: 'Inside home',
  garage_lanai: 'Garage / lanai',
  garden_beds: 'Garden beds',
  other: 'Other',
};

// PR 5 (GATE_VISIT_PREP_PEST_READ) — the automatic pest read on a customer
// visit-prep submission. `entry.read` carries ONLY fixed server-computed
// fields (see visit-prep.js's readFactsFromContract): a wording tier (a
// fixed enum), an APPROVED catalog common name, the catalog's own
// matched/still-needed trait strings, a referral kind, and boolean hazard
// flags. This module authors every LABEL below itself — no free text from
// the model ever reaches this line, and no product or rate guidance rides
// here.
const VISIT_PREP_READ_WORDING_LABELS = {
  pretty_sure: "We're pretty sure",
  likely: 'Likely',
  group_only: 'Looks like',
  unknown: "Couldn't tell",
};

const VISIT_PREP_READ_HAZARD_LABELS = {
  stinging: 'stinging',
  venomous: 'venomous',
  structural_threat: 'structural threat',
  disease_vector: 'disease vector',
};

function formatVisitPrepReadLine(read) {
  if (!read || read.status !== 'done') return null;
  const parts = [];
  const wordingLabel = VISIT_PREP_READ_WORDING_LABELS[read.wordingTier] || 'AI read';
  if (read.commonName) parts.push(`${wordingLabel}: ${read.commonName}.`);
  else if (read.groupLabel) parts.push(`Looks like: ${read.groupLabel}.`);
  else if (read.groupHeadline) parts.push(`${read.groupHeadline}.`);
  else parts.push('No species named from these photos.');
  if (read.matches?.length) parts.push(`Matches: ${read.matches.join('; ')}.`);
  if (read.stillNeed?.length) parts.push(`Still need: ${read.stillNeed.join('; ')}.`);
  const hazards = Object.keys(VISIT_PREP_READ_HAZARD_LABELS).filter((k) => read.hazards?.[k]).map((k) => VISIT_PREP_READ_HAZARD_LABELS[k]);
  if (hazards.length) parts.push(`Hazard: ${hazards.join(', ')}.`);
  if (read.referralKind) parts.push(`Refer: ${String(read.referralKind).replace(/_/g, ' ')}.`);
  return parts.join(' ');
}

// GATE_VISIT_PREP_PLANT_READ — the lawn / tree & shrub counterpart of the
// pest read above. `entry.read.kind === 'plant'` carries ONLY fixed
// server-computed fields too (see visit-prep.js's plantReadFactsFromResult):
// a wording tier, APPROVED catalog common names, a fixed headline template,
// the catalog's own `fits`/`notYet` strings, the catalog's own fixed
// every catalog `safetyLines` entry, and fixed next-step/referral text. Same rule as the pest
// line: every label here is this module's own, no free model text.
function formatVisitPrepPlantReadLine(read) {
  if (!read || read.status !== 'done') return null;
  const parts = [];
  parts.push(`${read.headline || "We couldn't tell from these photos"}.`);
  if (read.plantCommonName && read.plantCommonName !== read.conditionName) parts.push(`Plant: ${read.plantCommonName}.`);
  if (read.weedNames?.length) parts.push(`Weeds: ${read.weedNames.join(', ')}.`);
  if (read.fits?.length) parts.push(`Fits: ${read.fits.join('; ')}.`);
  if (read.notYet?.length) parts.push(`Not yet seen: ${read.notYet.join('; ')}.`);
  for (const line of read.safetyLines || []) parts.push(line);
  if (read.nextStepText) parts.push(read.nextStepText);
  if (read.referralKind) parts.push(`Refer: ${String(read.referralKind).replace(/_/g, ' ')}.`);
  return parts.join(' ');
}

// A combined Lawn & Pest visit (owner ruling 2026-09-30) carries BOTH notes on
// one read: `read.kind === 'combo'`, `read.pest` (a pest read's fixed fields)
// and `read.plant` (a plant read's), either of which is null when that part
// produced nothing. Each renders as its own line under the same rules as the
// single reads above, labelled with what it is a read of.
const VISIT_PREP_PLANT_SUBJECT_LABELS = { lawn: 'lawn', tree_shrub: 'tree & shrub' };

function VisitPrepReadLine({ read }) {
  if (!read) return null;
  if (read.status === 'done' && read.kind === 'combo') {
    const pestLine = formatVisitPrepReadLine(read.pest ? { ...read.pest, status: 'done' } : null);
    const plantLine = formatVisitPrepPlantReadLine(read.plant ? { ...read.plant, status: 'done' } : null);
    const plantLabel = VISIT_PREP_PLANT_SUBJECT_LABELS[read.plant?.subjectType] || 'lawn';
    if (!pestLine && !plantLine) return null;
    return (
      <>
        {pestLine && <p style={{ ...factRowStyle, color: DARK.teal }}>Photo read — pest (AI suggestion, not confirmed): {pestLine}</p>}
        {plantLine && <p style={{ ...factRowStyle, color: DARK.teal }}>Photo read — {plantLabel} (AI suggestion, not confirmed): {plantLine}</p>}
      </>
    );
  }
  if (read.status === 'done') {
    const line = read.kind === 'plant' ? formatVisitPrepPlantReadLine(read) : formatVisitPrepReadLine(read);
    if (!line) return null;
    return <p style={{ ...factRowStyle, color: DARK.teal }}>Photo read (AI suggestion, not confirmed): {line}</p>;
  }
  if (read.status === 'pending') return <p style={factMutedStyle}>Photo read pending</p>;
  // none / unsupported / failed: stay quiet — no line at all (scope doc
  // §5.4: the mock's "pending for lawn" wording only covers a topic with
  // no engine adapter, and the owner's "keep it simple and truthful"
  // steer landed on omitting the line entirely rather than a hedge for
  // every non-done state).
  return null;
}

function formatFlaggedSentAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return formatETDateTime(d, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// Signed thumbnail links for the customer's photos: fetched from the
// ownership-scoped GET /:id/visit-prep-photos, refreshed before they expire
// and withheld on resume once stale (hooks/useVisitPrepPhotoUrls.js, shared
// with the admin job card).
// While a photo read is running the brief says "Photo read pending"; nothing
// pushes the finished read, so re-read the brief every 30 s (the parent's
// retry keeps the loaded data on screen) for at most the 15 minutes after
// which the server stops calling a read pending (Codex #5305 r1 P2).
const READ_PENDING_POLL_MS = 30 * 1000;
const READ_PENDING_MAX_POLLS = 30;
const READ_START_GRACE_MS = 2 * 60 * 1000;
// A read the server says the recovery sweep may still start (`awaiting`)
// is waited on at a slower pace: the sweep runs every 15 minutes, so 30
// polls a minute apart cover its next two passes (Codex #5320 r10 P2).
const READ_AWAITING_POLL_MS = 60 * 1000;

function useRefreshWhileReadPending(customerFlagged, onRefresh) {
  // The budget belongs to the set of reads being waited on: a new pending
  // read (another submission, another visit) starts a fresh 30 polls.
  // A submission sent in the last two minutes whose read has not started
  // yet ('none' — the deferred trigger hasn't claimed a slot) is waited on
  // too, so a brief fetched in that gap still picks up the result
  // (Codex #5305 r11). Nothing extra is shown for it.
  const now = Date.now();
  const soon = (entry) => entry.read?.status === 'pending'
    || (entry.read?.status === 'none' && now - new Date(entry.sentAt).getTime() < READ_START_GRACE_MS);
  const entries = customerFlagged || [];
  const waited = entries.filter((entry) => soon(entry) || (entry.read?.status === 'none' && entry.read?.awaiting));
  // Keyed by status too: an awaited read the sweep claims (none → pending)
  // starts a fresh budget at the faster pace (Codex #5320 r11 P2).
  const pendingKey = waited.map((entry) => `${entry.id}:${entry.read?.status}`).join(',');
  const pollMs = waited.some(soon) ? READ_PENDING_POLL_MS : READ_AWAITING_POLL_MS;
  const polls = useRef({ key: '', count: 0 });
  if (polls.current.key !== pendingKey) polls.current = { key: pendingKey, count: 0 };
  // The latest callback in a ref: parent re-renders (inline retry callbacks,
  // socket-driven refreshes) must not restart the 30 s timer, or a busy
  // screen would never poll (Codex #5305 r10 P2).
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  // `refreshTick` re-arms the timer after each fired poll for the same set.
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    if (!pendingKey || polls.current.count >= READ_PENDING_MAX_POLLS) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      polls.current.count += 1;
      // Re-arm only after this refresh settles, so a slow connection never
      // stacks refreshes (Codex #5305 r18 P2).
      Promise.resolve(typeof refreshRef.current === 'function' ? refreshRef.current() : null)
        .catch(() => {})
        .finally(() => { if (!cancelled) setRefreshTick((n) => n + 1); });
    }, pollMs);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [pendingKey, refreshTick, pollMs]);
}

function CustomerFlaggedSection({ serviceId, customerFlagged, request, onRefresh, showHeading = true, serviceLabel = '' }) {
  const photoSignature = (customerFlagged || []).flatMap((entry) => entry.photoIds || []).join(',');
  const photoUrls = useVisitPrepPhotoUrls(serviceId, !!customerFlagged?.length, request, photoSignature);
  useRefreshWhileReadPending(customerFlagged, onRefresh);
  if (!customerFlagged?.length) return null;
  return (
    <>
      {showHeading && <SectionLabel>Customer flagged</SectionLabel>}
      {serviceLabel && <p style={{ ...factMutedStyle, fontWeight: 600, marginBottom: 4 }}>{serviceLabel}</p>}
      {customerFlagged.map((entry) => {
        const meta = [VISIT_PREP_LOCATION_LABELS[entry.locationOnProperty], VISIT_PREP_TOPIC_LABELS[entry.topic]]
          .filter(Boolean).join(' · ');
        return (
          <div key={entry.id} style={{ marginBottom: 10 }}>
            <p style={factMutedStyle}>sent {formatFlaggedSentAt(entry.sentAt)}</p>
            {entry.note && <p style={{ ...factRowStyle, fontStyle: 'italic' }}>&ldquo;{entry.note}&rdquo;</p>}
            {meta && <p style={factMutedStyle}>{meta}</p>}
            <VisitPrepReadLine read={entry.read} />
            {entry.photoIds?.length > 0 && (
              <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                {entry.photoIds.map((photoId) => {
                  const url = photoUrls[photoId];
                  if (!url) {
                    return (
                      <div key={photoId} aria-hidden="true" style={{
                        width: 56, height: 56, borderRadius: 6, background: DARK.card, border: `1px solid ${DARK.border}`,
                      }} />
                    );
                  }
                  return (
                    <button
                      key={photoId}
                      type="button"
                      onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
                      aria-label="Open customer photo"
                      style={{ padding: 0, border: `1px solid ${DARK.border}`, borderRadius: 6, background: 'transparent', cursor: 'pointer', lineHeight: 0 }}
                    >
                      <img src={url} alt="Customer-sent photo" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 5, display: 'block' }} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

// Quote lines + the ESTIMATE-LEVEL deposit ledger (paid / credit
// remaining) — one deposit exists per estimate, so it renders once here
// even when grouped siblings share the quote (repeating it per member
// would make a single credit look available multiple times).
// Service-scoped posture (payerBilled, the required/exempt verdict,
// payment term) stays per member in MemberMoney.
function QuotedSection({ estimate }) {
  if (!estimate?.linked) return null;
  const lines = Array.isArray(estimate.lines) ? estimate.lines : [];
  const deposit = estimate.deposit || null;
  return (
    <>
      <SectionLabel>Quoted{estimate.estimateSlug ? ` · ${estimate.estimateSlug}` : ''}</SectionLabel>
      {lines.map((line, i) => {
        const label = quotedLineLabel(line);
        return (
          <p key={i} style={factRowStyle}>
            {line.estimateLabel || line.name || 'Service'}
            {label ? <span style={{ color: DARK.teal, fontWeight: 500 }}> — {label}</span> : null}
          </p>
        );
      })}
      {Number(deposit?.paid) > 0 && (
        <p style={factRowStyle}>
          Deposit paid {fmtMoney(deposit.paid)}
          {Number(deposit.creditRemaining) > 0 ? ` · ${fmtMoney(deposit.creditRemaining)} credit remaining` : ''}
        </p>
      )}
    </>
  );
}

// One member service's Paid · prepaid / Amount due today rows. Grouped
// stops render one block per member (siblings keep separate invoices and
// billing lanes — a prepaid primary must not hide a sibling's amount due).
function MemberPrepayRows({ payment }) {
  if (!payment) return null;
  if (payment.annualPrepayCovered === true && !payment.annualPrepay) {
    return <p style={factRowStyle}>Annual prepay plan — do not collect at the visit</p>;
  }
  const prepayLive = payment.billingTerm === 'prepay_annual' && payment.annualPrepay;
  const prepayDead = !!payment.annualPrepay && payment.billingTerm !== 'prepay_annual';
  return (
    <>
      {prepayLive && (
        <p style={factRowStyle}>
          Annual prepay plan
          {payment.annualPrepay.coversThisVisit === false ? (
            <span style={{ color: DARK.amber, fontWeight: 500 }}> — does not cover this visit</span>
          ) : null}
        </p>
      )}
      {prepayDead && (
        <p style={{ ...factRowStyle, color: DARK.amber }}>
          Annual prepay {payment.annualPrepay.refunded ? 'refunded' : 'not active'} — bill normally
        </p>
      )}
      {payment.billingTerm && payment.billingTerm !== 'prepay_annual' && (
        <p style={factMutedStyle}>Billing: {String(payment.billingTerm).replace(/_/g, ' ')}</p>
      )}
    </>
  );
}

function MemberMoney({ service, estimate, showType, onTakePayment = null }) {
  const summary = visitMoneySummary(service);
  const prepaid = prepaidLine(service);
  // SERVICE-scoped posture only (resolved per requested
  // scheduledServiceId): payerBilled, the required/exempt verdict, and
  // the payment term. The estimate-level deposit LEDGER (paid/credit)
  // renders once in QuotedSection — repeating it per member would make a
  // single credit look available multiple times.
  const deposit = estimate?.linked ? estimate.deposit : null;
  const payment = estimate?.linked ? estimate.payment : null;
  const rows = [];
  if (prepaid || summary.invoice?.settled) {
    rows.push(['Paid · prepaid', prepaid || summary.note, null]);
  }
  if (summary.headline) {
    rows.push(['Amount due today', summary.headline, summary.collectNeeded ? DARK.amber : null]);
  }
  const canTakePayment = Boolean(onTakePayment && summary.invoice?.open && summary.invoice.amountDue > 0);
  const hasDepositInfo = Boolean(deposit?.payerBilled || deposit?.required
    || payment?.annualPrepay || payment?.annualPrepayCovered || payment?.billingTerm);
  if (!rows.length && !hasDepositInfo && !canTakePayment) return null;
  return (
    <>
      <MemberLabel service={service} show={showType} />
      {rows.map(([label, value, accent]) => (
        <p key={label} style={{ ...factRowStyle, color: accent || DARK.text, fontWeight: accent ? 500 : undefined }}>
          <span style={{ color: DARK.muted, fontWeight: 400 }}>{label}: </span>{value}
        </p>
      ))}
      {deposit?.payerBilled && (
        <p style={{ ...factRowStyle, color: DARK.amber, fontWeight: 500 }}>
          Bills to a payer — do not collect from the homeowner.
        </p>
      )}
      {deposit?.required && !(Number(deposit?.paid) > 0) && (
        <p style={{ ...factRowStyle, color: DARK.amber }}>
          Deposit required{Number(deposit.policyAmount) > 0 ? ` (${fmtMoney(deposit.policyAmount)})` : ''}
        </p>
      )}
      <MemberPrepayRows payment={payment} />
      {summary.invoice && !summary.invoice.settled && summary.note && (
        <p style={factMutedStyle}>{summary.note}</p>
      )}
      {(summary.invoice?.lines || []).map((li, i) => (
        <p key={i} style={factMutedStyle}>• {li.description} — {fmtMoney(li.amount)}</p>
      ))}
      {canTakePayment && (
        <div style={{ marginTop: 8 }}>
          <button
            type="button"
            className="tf-button"
            onClick={() => onTakePayment(service, summary.invoice)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <CreditCard size={16} aria-hidden="true" />
            Take payment ({fmtMoney(summary.invoice.amountDue)})
          </button>
        </div>
      )}
    </>
  );
}

// Customer-level open balance from billingLane (owner ruling 2026-11-04:
// balance due stays visible to technicians on the visit card). Deduplicated
// once per stop so grouped visits at the same home do not repeat it.
function stopOpenBalance(memberBits) {
  let best = null;
  for (const m of memberBits || []) {
    const lane = m?.service?.billingLane;
    const amount = Number(lane?.openBalance);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    if (!best || amount > best.amount) {
      best = {
        amount,
        count: Number(lane?.openInvoiceCount) || 0,
        hasOverdue: Boolean(lane?.hasOverdue),
      };
    }
  }
  return best;
}

function MoneySection({ memberBits, quotedEstimate, grouped, onTakePayment = null }) {
  // Honest framing (never a blended monthly+one-time number): unit-aware
  // terms when the lines prove their units, the legacy total otherwise.
  const quoted = quotedTermsLabel(quotedEstimate);
  const openBalance = stopOpenBalance(memberBits);
  const memberHasMoney = memberBits.some((m) => {
    const s = visitMoneySummary(m.service);
    return s.headline || s.invoice || prepaidLine(m.service)
      || (m.estimate?.linked && (m.estimate.deposit || m.estimate.payment));
  });
  if (!quoted && !openBalance && !memberHasMoney) return null;
  return (
    <>
      <SectionLabel>Money</SectionLabel>
      {openBalance && (
        <p
          data-testid="visit-brief-open-balance"
          style={{ ...factRowStyle, color: openBalance.hasOverdue ? DARK.amber : DARK.text, fontWeight: openBalance.hasOverdue ? 500 : undefined }}
        >
          <span style={{ color: DARK.muted, fontWeight: 400 }}>Open balance: </span>
          {fmtMoney(openBalance.amount)}
          {openBalance.count > 0 ? ` across ${openBalance.count} unpaid invoice${openBalance.count === 1 ? '' : 's'}` : ''}
          {openBalance.hasOverdue ? ' — includes overdue' : ''}
        </p>
      )}
      {quoted && (
        <p style={factRowStyle}>
          <span style={{ color: DARK.muted }}>Quoted: </span>{quoted}
        </p>
      )}
      {memberBits.map((m) => (
        <MemberMoney key={m.service.id} service={m.service} estimate={m.estimate} showType={grouped} onTakePayment={onTakePayment} />
      ))}
    </>
  );
}

// The WDO pre-inspection brief (appointment-tagger's shape: risk_score,
// risk_reason, top_3_priorities, top_3_unknowns, vulnerabilities,
// homeowner_questions) — a different schema from the generic visit brief,
// rendered on its own so the guidance is not silently dropped.
function WdoBriefSection({ brief }) {
  const list = (v) => (Array.isArray(v) ? v : []).filter(Boolean);
  const priorities = list(brief.top_3_priorities);
  const unknowns = list(brief.top_3_unknowns);
  const vulnerabilities = list(brief.vulnerabilities);
  const questions = list(brief.homeowner_questions);
  if (!brief.risk_score && !priorities.length && !unknowns.length && !vulnerabilities.length && !questions.length) return null;
  return (
    <>
      <SectionLabel>WDO pre-inspection</SectionLabel>
      {brief.risk_score && (
        <p style={{ ...factRowStyle, fontWeight: 500 }}>
          Risk: {brief.risk_score}
          {brief.risk_reason ? <span style={{ color: DARK.muted, fontWeight: 400 }}> — {brief.risk_reason}</span> : null}
        </p>
      )}
      {priorities.map((p, i) => <p key={`p${i}`} style={factRowStyle}>• {p}</p>)}
      {vulnerabilities.map((v, i) => <p key={`v${i}`} style={{ ...factRowStyle, color: DARK.amber }}>• {v}</p>)}
      {unknowns.length > 0 && (
        <>
          <p style={{ ...factMutedStyle, marginTop: 6 }}>Unknowns:</p>
          {unknowns.map((u, i) => <p key={`u${i}`} style={factMutedStyle}>• {u}</p>)}
        </>
      )}
      {questions.length > 0 && (
        <>
          <p style={{ ...factMutedStyle, marginTop: 6 }}>Ask the homeowner:</p>
          {questions.map((q, i) => <p key={`q${i}`} style={factRowStyle}>• {q}</p>)}
        </>
      )}
    </>
  );
}

// One protocol-window / history product line — label facts only, exactly
// as the brief stored them, but never in mL (rateText).
function productLine(p) {
  const bits = [p?.name];
  if (p?.ratePer1000 != null && p?.rateUnit) bits.push(`${rateText(p.ratePer1000, p.rateUnit)}/1000 sq ft`);
  else if (p?.rate != null && p?.rateUnit) bits.push(rateText(p.rate, p.rateUnit));
  if (p?.role) bits.push(p.role);
  return bits.filter(Boolean).join(' · ');
}

// A stored rate in its stored unit, except a rate in mL, which reads in fl oz
// on its own basis ("5 ml/gal" is "0.169 fl oz/gal"): nothing a tech sees is
// in mL (owner ruling 2026-09-29).
function rateText(value, unit) {
  if (!isMlUnit(unit)) return `${value} ${unit}`;
  const basis = String(unit).split('/').slice(1).join('/').trim();
  return `${mlToFlOz(value)} fl oz${basis ? `/${basis}` : ''}`;
}

// The served generic visit brief's guidance the tech actually preps from:
// visit scope prose, customer context, and the deterministic product
// guidance (lawn protocol window with its fixed-vs-conditional split and
// protocol gates, or same-line product history + companion lines). The
// LLM never wrote the product lists — they render verbatim.
function BriefGuidanceSection({ brief, service, showType }) {
  if (!brief) return null;
  const guidance = brief.product_guidance || null;
  const lawn = guidance?.source === 'lawn_protocol_window' ? guidance : null;
  // FAIL-CLOSED lawn guidance (unknown grass track, unresolved assigned
  // protocol, no active protocol) arrives as available:false with a
  // reason — silence would read as a gate-free visit, so it renders as
  // an explicit hold/review warning instead of vanishing.
  const lawnUnavailable = lawn && lawn.available === false;
  const historyProducts = guidance?.source === 'service_history' && Array.isArray(guidance.products)
    ? guidance.products.filter((p) => p?.name)
    : [];
  const companions = Array.isArray(guidance?.companions) ? guidance.companions : [];
  const fixed = lawn && Array.isArray(lawn.products) ? lawn.products.filter((p) => p?.name) : [];
  const conditional = lawn && Array.isArray(lawn.conditional_products) ? lawn.conditional_products.filter((p) => p?.name) : [];
  const held = lawn && Array.isArray(lawn.held_products) ? lawn.held_products.filter((p) => p?.name) : [];
  const protocolGates = lawn && Array.isArray(lawn.protocol_gates) ? lawn.protocol_gates.filter((g) => g?.title || g?.ruleText) : [];
  // priorities/watch_items are THIS visit's action items and quirks (the
  // brief schema's definition) — they belong here, not under Last visit.
  const priorities = Array.isArray(brief.priorities) ? brief.priorities.filter(Boolean) : [];
  const watchItems = Array.isArray(brief.watch_items) ? brief.watch_items.filter(Boolean) : [];
  const hasContent = brief.open_scope || brief.customer_context
    || priorities.length || watchItems.length
    || fixed.length || conditional.length || held.length || protocolGates.length
    || historyProducts.length || companions.length || lawnUnavailable;
  if (!hasContent) return null;
  return (
    <>
      <SectionLabel>Visit guidance</SectionLabel>
      <MemberLabel service={service} show={showType} />
      {brief.open_scope && <p style={factRowStyle}>{brief.open_scope}</p>}
      {brief.customer_context && <p style={factMutedStyle}>{brief.customer_context}</p>}
      {priorities.map((p, i) => <p key={`pr${i}`} style={factRowStyle}>• {p}</p>)}
      {watchItems.map((w, i) => <p key={`wi${i}`} style={{ ...factRowStyle, color: DARK.amber }}>• {w}</p>)}
      {lawnUnavailable && (
        <p style={{ ...factRowStyle, color: DARK.amber, fontWeight: 500 }}>
          ⚠ No protocol product guidance available
          {lawn.reason ? ` (${String(lawn.reason).replace(/_/g, ' ')})` : ''} — confirm the plan before applying products.
        </p>
      )}
      {lawn?.window && (
        <p style={{ ...factRowStyle, fontWeight: 500 }}>
          {lawn.window.title || 'Protocol window'}
          {lawn.window.goal ? <span style={{ color: DARK.muted, fontWeight: 400 }}> — {lawn.window.goal}</span> : null}
        </p>
      )}
      {protocolGates.map((g, i) => (
        <p key={`g${i}`} style={{ ...factRowStyle, color: DARK.amber }}>
          ⚠ {g.title || 'Protocol gate'}{g.ruleText ? ` — ${g.ruleText}` : ''}
        </p>
      ))}
      {held.map((p, i) => (
        <p key={`h${i}`} style={{ ...factRowStyle, color: DARK.amber }}>
          ⚠ {p.message || `${p.name}: do not apply this product at this visit.`}
        </p>
      ))}
      {fixed.map((p, i) => <p key={`f${i}`} style={factRowStyle}>• {productLine(p)}</p>)}
      {conditional.map((p, i) => {
        // The COMPLETE gate object in operational wording — many rows
        // carry structured gates (premiumTier, maxTempF, soil thresholds)
        // with no convenience trigger, and bare "conditional" tells the
        // tech nothing.
        const conditions = lawnGateLabels(p.gates);
        if (!conditions.length && p.trigger) conditions.push(String(p.trigger).replace(/_/g, ' '));
        return (
          <p key={`c${i}`} style={factMutedStyle}>
            • {productLine(p)} — conditional{conditions.length ? `: ${conditions.join('; ')}` : ''}
          </p>
        );
      })}
      {historyProducts.length > 0 && (
        <p style={factRowStyle}>
          <span style={{ color: DARK.muted }}>Prior products: </span>
          {historyProducts.map((p) => p.name).join(', ')}
        </p>
      )}
      {companions.map((c, i) => (
        <p key={`co${i}`} style={factMutedStyle}>
          {String(c.line || 'companion').replace(/_/g, ' ')}: {(c.products || []).map((p) => p?.name).filter(Boolean).join(', ') || 'no prior products'}
        </p>
      ))}
    </>
  );
}

function LastVisitSection({ service, visitBrief, facts, showType }) {
  // LIVE facts win over the cached brief's sweep-time last_visit (a
  // same-line visit completed after generation must show); the brief's
  // LLM summary attaches only when it describes the SAME record as the
  // chosen history — never paired with a newer visit's date. Day-row
  // fallbacks use the LINE-SCOPED fields only (lastLineService*): the
  // any-line lastService* fields would label another line's visit — a
  // recent pest stop on a lawn visit — as this stop's history.
  const briefLast = facts?.last_visit || visitBrief?.last_visit || null;
  const date = briefLast?.date || service.lastLineServiceDate || null;
  const type = briefLast?.type || service.lastLineServiceType || null;
  const notes = service.lastLineServiceNotes || null;
  const cachedLast = visitBrief?.last_visit || null;
  const summary = cachedLast?.summary
    && (!facts?.last_visit || String(cachedLast.date || '') === String(facts.last_visit.date || ''))
    ? cachedLast.summary
    : null;
  const products = Array.isArray(briefLast?.products) ? briefLast.products : [];
  if (!date && !notes && !products.length) return null;
  return (
    <>
      <MemberLabel service={service} show={showType} />
      {date && (
        <p style={factRowStyle}>
          {String(date).slice(0, 10)}{type ? ` · ${type}` : ''}
        </p>
      )}
      {summary && <p style={factRowStyle}>{summary}</p>}
      {!summary && notes && <p style={factMutedStyle}>{notes}</p>}
      {products.length > 0 && (
        <p style={factRowStyle}>
          <span style={{ color: DARK.muted }}>Products: </span>
          {products.map((p) => p?.name).filter(Boolean).join(', ')}
        </p>
      )}
    </>
  );
}

// Waves Assessment only: the consultation read (warm/cold/lost).
// Independent of the report button — it stays editable after the visit
// completes, until a sale converts it to won.
function ConsultationOutcomeAction({ service, onOutcome, style }) {
  if (!onOutcome || !canRecordConsultationOutcome(service)) return null;
  return <button className="tf-button" onClick={() => onOutcome(service)} style={style}><ClipboardCheck aria-hidden="true" />Outcome</button>;
}

// Active On Site Waves Assessment (GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT):
// 1-tap default-OFF toggle so the tech can arm or disarm the 30-min "Treat today
// as Visit 1" option directly from the job card without leaving the stop.
function OnsiteTreatTodayAction({ service, style }) {
  const offer = service?.onsiteTreatTodayOffer;
  const [active, setActive] = useState(Boolean(offer?.active));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    setActive(Boolean(offer?.active));
    setErr('');
  }, [offer?.active, offer?.estimateId]);
  if (!offer?.estimateId || service?.status !== 'on_site') return null;
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const apiBase = import.meta.env.VITE_API_URL || '/api';
      const token = typeof localStorage !== 'undefined' ? localStorage.getItem('waves_admin_token') : null;
      const res = await fetch(`${apiBase}/admin/schedule/${encodeURIComponent(service.id)}/onsite-treat-today`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ estimateId: offer.estimateId, enabled: !active }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setActive(Boolean(data.active));
      } else {
        setErr(data.error || 'Could not update Treat today switch.');
      }
    } catch {
      setErr('Could not reach server. Try again.');
    } finally { setBusy(false); }
  };
  const activeStyle = active
    ? { ...style, background: '#ecfdf5', borderColor: '#059669', color: '#065f46' }
    : style;
  return (
    <>
      <button type="button" className="tf-button" aria-pressed={active} disabled={busy} onClick={toggle} style={activeStyle}>
        {busy ? 'Updating…' : active ? 'Treat today: ON' : 'Offer treat today'}
      </button>
      {err ? <span role="alert" style={{ flexBasis: '100%', fontSize: 12, color: '#b91c1c' }}>{err}</span> : null}
    </>
  );
}

// Per-service actions keep terminal reports read-only and preserve the
// trace-eligibility guard — one row per member service on a grouped stop.
function ServiceActions({ service, showType, onPhotos, onProject, onZone, onLead, onOutcome, onEstimate = null }) {
  const closeoutAvailable = !!service.visitCloseoutPacket || recordlessVisitNeedsCloseout(service);
  // A linked report speaks for the button only on a visit that completes
  // through its project: a service-report visit with a leftover legacy project
  // opens its own sheet or form, as the page routes it.
  const project = isProjectBackedCompletion(service) ? service.linkedProject : null;
  const reportDisabled = !closeoutAvailable && (TERMINAL_STATUSES.has(service.status) || projectReportClosed(service));
  // One swipe row (admin contract: 3+ actions scroll, never wrap); every tool the same width.
  const btn = { flex: '0 0 168px', whiteSpace: 'nowrap' };
  return (
    <div style={{ marginTop: 8 }}>
      {showType && (
        <p style={{ ...factMutedStyle, margin: '0 0 4px' }}>
          {service.serviceType || service.service_type || 'Service'}
          {/* Member status so a partially fanned-out grouped transition
              is visible per service (the collapsed row can only say
              "mixed"). */}
          <span style={{ textTransform: 'capitalize' }}>
            {' · '}{String(service.status || 'pending').replace(/_/g, ' ')}
          </span>
        </p>
      )}
      <div className="u-scroll-strip" style={{ display: 'flex', gap: 8 }}>
        <button
          className="tf-button"
          disabled={reportDisabled}
          onClick={(event) => { event.currentTarget.focus(); onProject(service); }}
          style={btn}
        >
          <FileText aria-hidden="true" />
          {/* A visit with an existing linked report continues it (in-place
              editor) instead of creating a duplicate; a sent/closed report
              or completed visit is terminal (openProjectOrContinue no-ops). */}
          {closeoutAvailable ? 'Open closeout' : project?.status === 'sent'
            ? 'Sent'
            : project?.status === 'closed' || service.status === 'completed'
              ? 'Completed'
              : project?.id ? 'Continue' : 'Report'}
        </button>
        <button className="tf-button" onClick={(event) => { event.currentTarget.focus(); onPhotos(service); }} style={btn}><Camera aria-hidden="true" />Photos</button>
        {/* Hidden when the schedule feed marks the service trace-ineligible
            (GATE_TRACE_ELIGIBILITY): nothing is sprayed on bait/trapping/
            inspection stops. Absent flag keeps the button — the write route
            enforces the same registry either way. */}
        {service.traceEligible !== false && (
          <button className="tf-button" onClick={() => onZone(service)} aria-label="Trace treatment zone" style={btn}><Map aria-hidden="true" />Zone</button>
        )}
        <button className="tf-button" onClick={() => onLead(service)} style={btn}><Flag aria-hidden="true" />Flag opportunity</button>
        {/* The technician estimate tool (GATE_TECH_ESTIMATES): present only when the tool's setup answered. */}
        {onEstimate && <button className="tf-button" onClick={() => onEstimate(service)} style={btn}><ClipboardList aria-hidden="true" />Estimate</button>}
        <ConsultationOutcomeAction service={service} onOutcome={onOutcome} style={btn} />
        <OnsiteTreatTodayAction service={service} style={btn} />
      </div>
    </div>
  );
}

// "Text from my line": a compose box under the action row (and under Reply on
// Today's text card, TechNoticeFeed). The server texts the VISIT's customer
// (never a number the client picks) from the tech's line; the office sees the
// thread in /admin/communications.
const LINE_TEXT_MAX = 600;
// While a send is in flight the compose cannot be closed (nor collapsed
// from the Text toggle — onBusyChange tells the panel): unmounting it
// would drop the pending state and invite a second POST on a slow
// connection, and the server has no idempotency key (codex #4072 r5 P2).
export function LineTextCompose({ line, heading, onSend, onClose, onBusyChange }) {
  const [body, setBody] = useState('');
  const [state, setState] = useState({ busy: false, error: '', sent: false });
  async function send() {
    const text = body.trim();
    if (!text || state.busy) return;
    setState({ busy: true, error: '', sent: false });
    onBusyChange?.(true);
    try {
      await onSend(text);
      setState({ busy: false, error: '', sent: true });
      setBody('');
    } catch (err) {
      setState({ busy: false, error: String(err?.message || err).slice(0, 160), sent: false });
    } finally {
      onBusyChange?.(false);
    }
  }
  return (
    <div data-testid="line-text-compose" style={{ marginTop: 8, padding: 10, borderRadius: 4, border: `1px solid ${DARK.border}`, background: DARK.bg }}>
      <div style={{ ...factMutedStyle, margin: '0 0 6px' }}>{heading || `Text from your line ${line.formatted}`}</div>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value.slice(0, LINE_TEXT_MAX))}
        placeholder="On my way — about 15 minutes out."
        rows={3}
        aria-label="Message"
        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 6, border: `1px solid ${DARK.border}`, background: DARK.card, color: DARK.text, fontSize: 16, resize: 'vertical' }}
      />
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
        <button type="button" onClick={send} disabled={state.busy || !body.trim()} style={{ minHeight: 48, minWidth: 88, padding: '8px 14px', borderRadius: 4, border: 'none', background: DARK.teal, color: DARK.onAccent, fontSize: 14, fontWeight: 500, cursor: 'pointer', opacity: state.busy || !body.trim() ? 0.6 : 1 }}>
          {state.busy ? 'Sending…' : 'Send'}
        </button>
        <button type="button" onClick={onClose} disabled={state.busy} style={{ minHeight: 48, minWidth: 88, padding: '8px 14px', borderRadius: 4, border: `1px solid ${DARK.border}`, background: 'transparent', color: DARK.muted, fontSize: 14, cursor: 'pointer', opacity: state.busy ? 0.6 : 1 }}>Close</button>
        <span style={{ ...factMutedStyle, margin: 0, marginLeft: 'auto' }}>{body.length}/{LINE_TEXT_MAX}</span>
      </div>
      {state.sent && <p role="status" style={{ ...factMutedStyle, color: DARK.ok, marginTop: 6 }}>Sent.</p>}
      {state.error && <p role="alert" style={{ ...factMutedStyle, color: DARK.red, marginTop: 6 }}>{state.error}</p>}
    </div>
  );
}

// Set texts (GATE_TECH_SET_TEXTS): one tap texts the visit's customer fixed
// wording from the tech's line. The panel names only the kind; the server
// renders the words and keeps one duplicate check per visit and kind. The
// confirm names the customer and the text first, like the line Call does.
const setTextBtnStyle = {
  minHeight: 48, padding: '8px 12px', borderRadius: 4, border: `1px solid ${DARK.border}`,
  background: 'transparent', color: DARK.text, fontSize: 14,
};
function SetTextRow({ options, line, customerName, onSend, onBusyChange, onSent, confirm }) {
  const [state, setState] = useState({ busyKind: '', sent: '', error: '' });
  const sendLockRef = useRef(false);
  async function send(option) {
    if (state.busyKind || sendLockRef.current) return;
    sendLockRef.current = true;
    try {
      const ok = await confirm(`Text ${customerName} "${option.label}" from ${line.formatted}?`, {
        title: 'Send customer text?',
        confirmLabel: 'Send text',
      });
      if (!ok) return;
      setState({ busyKind: option.kind, sent: '', error: '' });
      onBusyChange?.(true);
      try {
        const out = await onSend(option.kind);
        setState({ busyKind: '', sent: out?.body || option.label, error: '' });
        onSent?.();
      } catch (err) {
        setState({ busyKind: '', sent: '', error: String(err?.message || err).slice(0, 160) });
      } finally {
        onBusyChange?.(false);
      }
    } finally {
      sendLockRef.current = false;
    }
  }
  return (
    <div data-testid="set-text-row" style={{ marginTop: 8 }}>
      <div style={{ ...factMutedStyle, margin: '0 0 6px' }}>Set texts from your line</div>
      <div className="u-scroll-strip" style={{ display: 'flex', gap: 8 }}>
        {options.map((o) => (
          <button key={o.kind} type="button" onClick={() => send(o)} disabled={Boolean(state.busyKind)} style={{ ...setTextBtnStyle, flex: '0 0 160px', whiteSpace: 'nowrap' }}>
            {state.busyKind === o.kind ? 'Sending…' : o.label}
          </button>
        ))}
      </div>
      {state.sent && <p role="status" style={{ ...factMutedStyle, color: DARK.ok, marginTop: 6 }}>Sent: {state.sent}</p>}
      {state.error && <p role="alert" style={{ ...factMutedStyle, color: DARK.red, marginTop: 6 }}>{state.error}</p>}
    </div>
  );
}

// Last reply: the customer's answer to the newest set text for THIS stop. All
// the stop's visit ids go up, so the card holds when the member the panel
// leads with finishes. The server shows a reply only when it cannot belong to
// another visit of the same customer; otherwise it says so and the tech checks
// the thread. Check again stays on the card: a customer often answers twice.
function SetTextReply({ request, visitIds, customerName, refreshKey }) {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState({ data: null, error: '' });
  const idsKey = visitIds.join(',');
  useEffect(() => {
    let live = true;
    request(`/tech/line/replies?scheduledServiceIds=${encodeURIComponent(idsKey)}`)
      .then((data) => { if (live) setState({ data, error: '' }); })
      .catch((err) => { if (live) setState({ data: null, error: String(err?.message || err).slice(0, 160) }); });
    return () => { live = false; };
  }, [request, idsKey, refreshKey, tick]);
  const again = <button type="button" onClick={() => setTick((t) => t + 1)} style={{ ...setTextBtnStyle, minHeight: 40, marginLeft: 8 }}>Check again</button>;
  if (state.error) return <p role="alert" style={{ ...factMutedStyle, color: DARK.amber, marginTop: 6 }}>Couldn't check for a reply.{again}</p>;
  const d = state.data;
  if (!d?.setText) return null;
  const sent = `${d.setText.label || 'Set text'} sent ${formatETTime(d.setText.sentAt)}.`;
  if (d.ambiguous) {
    return <p data-testid="set-text-reply" style={{ ...factMutedStyle, marginTop: 6 }}>{sent} A reply can't be matched to one visit — check your texts.</p>;
  }
  if (!d.reply) {
    return <p data-testid="set-text-reply" style={{ ...factMutedStyle, marginTop: 6 }}>{sent} No reply yet.{again}</p>;
  }
  const photos = d.reply.mediaCount > 0 ? ` (${d.reply.mediaCount} photo${d.reply.mediaCount === 1 ? '' : 's'})` : '';
  return (
    <div data-testid="set-text-reply" style={{ marginTop: 6, padding: 10, borderRadius: 4, border: `1px solid ${DARK.border}`, background: DARK.bg }}>
      <div style={{ ...factMutedStyle, margin: 0 }}>Reply from {customerName} · {formatETTime(d.reply.receivedAt)}{photos}</div>
      <p style={{ ...factRowStyle, whiteSpace: 'pre-wrap' }}>{d.reply.body}</p>
      <div style={{ marginTop: 6 }}>{again}</div>
    </div>
  );
}

// The set texts the line lists, for a visit still to be done, and the Last
// reply card under them. Renders nothing while the gate is off (no list).
function SetTextsSection({ line, service, visitIds, request, onBusyChange, confirm }) {
  const [sends, setSends] = useState(0);
  const options = Array.isArray(line.setTexts) ? line.setTexts : [];
  if (!options.length || TERMINAL_STATUSES.has(service.status)) return null;
  const customerName = service.customer_name || service.customerName || 'the customer';
  return (
    <>
      <SetTextRow
        options={options}
        line={line.line}
        customerName={customerName}
        onSend={(kind) => request('/tech/line/set-text', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id, kind }) })}
        onBusyChange={onBusyChange}
        onSent={() => setSends((n) => n + 1)}
        confirm={confirm}
      />
      <SetTextReply request={request} visitIds={visitIds} customerName={customerName} refreshKey={sends} />
    </>
  );
}

// After Twilio accepts a bridge the tech's phone rings for up to ~40s and
// only then is the customer dialed: Call stays locked for that window so a
// second tap cannot originate a second bridge (codex #4072 r6 P2).
const CALL_LOCK_MS = 45000;

function firstAddonPromptMember(memberBits) {
  const match = memberBits.find((m) => m.facts?.addon_prompt) || null;
  return match ? { prompt: match.facts.addon_prompt, service: match.service } : null;
}

function AddonPromptBanner({ detail, memberBits, fallbackService, onLead, onSpotFlag }) {
  if (detail?.status !== 'ready') return null;
  const match = firstAddonPromptMember(memberBits);
  if (!match) return null;
  const { prompt, service } = match;
  const targetService = service || fallbackService;
  const useSpotFlag = Boolean(prompt.spotFlagBarEnabled === true && onSpotFlag && prompt.targetFamily);
  return (
    <div
      data-testid="visit-brief-addon-prompt"
      style={{
        marginTop: 12, padding: 12, borderRadius: 6,
        border: `1px solid ${DARK.border}`, background: DARK.bg,
      }}
    >
      <div style={{ fontSize: 14, fontWeight: 600, color: DARK.text }}>
        Add-on opportunity · {prompt.headline}
      </div>
      <p style={{ ...factMutedStyle, margin: '4px 0 8px' }}>{prompt.detail}</p>
      {useSpotFlag ? (
        <button
          type="button"
          className="tf-button"
          onClick={() => onSpotFlag(targetService, prompt.targetFamily, prompt.fieldLeadServiceType)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <Flag aria-hidden="true" size={14} /> Flag {prompt.targetLabel} + Photo
        </button>
      ) : onLead && (
        <button
          type="button"
          className="tf-button"
          onClick={() => onLead(targetService, prompt.fieldLeadServiceType)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <Flag aria-hidden="true" size={14} /> Flag {prompt.targetLabel} Lead
        </button>
      )}
    </div>
  );
}

function customerFlaggedGroupsOf(memberBits, isDrivewayGroup) {
  const withFlagged = memberBits.filter((m) => m.facts?.customerFlagged?.length);
  if (!withFlagged.length) return [];
  if (!isDrivewayGroup) {
    return [{ serviceId: withFlagged[0].service?.id, customerFlagged: withFlagged[0].facts.customerFlagged, showHeading: true, serviceLabel: '' }];
  }
  const seen = new Set();
  const out = [];
  for (const m of withFlagged) {
    const entries = m.facts.customerFlagged.filter((e) => !e?.id || (!seen.has(e.id) && Boolean(seen.add(e.id))));
    if (!entries.length) continue;
    out.push({
      serviceId: m.service?.id,
      customerFlagged: entries,
      showHeading: out.length === 0,
      serviceLabel: withFlagged.length > 1 ? (m.service?.serviceTypeDisplay || m.service?.serviceType || m.service?.service_type || '') : '',
    });
  }
  return out;
}

// The home note, then one "Customer info" card per home on the stop (a same-driveway stop holds neighbours), opened on
// that home's live visit.
function HomeSections({ stop, byService, request, onSaved, onInfoChanged }) {
  // A plain object: `Map` is an icon in this file.
  const homes = {};
  for (const member of stop.services.filter((m) => m.id)) {
    const key = [member.customer_id || member.customerId, member.property_id || member.propertyId].filter(Boolean).join(':') || member.id;
    if (!homes[key] || (TERMINAL_STATUSES.has(homes[key].status) && !TERMINAL_STATUSES.has(member.status))) homes[key] = member;
  }
  const members = Object.values(homes);
  return (
    <>
      <HomeNoteSection request={request} stopKey={stop.key} services={stop.services} byService={byService} onSaved={onSaved} />
      {members.map((member) => (
        <div key={member.id}>
          {members.length > 1 && <SectionLabel>{member.customerName || member.customer_name}</SectionLabel>}
          <CustomerInfoCard request={request} serviceId={member.id} onChanged={onInfoChanged} style={{ margin: '14px 0' }} />
        </div>
      ))}
    </>
  );
}

export default function VisitBriefPanel({ stop, detail, onRetry, onPhotos, onProject, onZone, onLead, onSpotFlag, onOutcome = null, onEstimate = null, onTakePayment = null, techLine = null, request = null, onBusyChange = null, onGateChanged = null, leadAlertsShown }) {
  const isAdmin = useIsStaffAdmin();
  const service = stop.primary;
  const estimateService = stop.services.find((member) => !DEAD_ASSIGNMENT_STATUSES.has(member.status));
  const phone = service.customerPhone || service.customer_phone || null;
  // Own-line mode: Call bridges through the line, Text composes from it.
  // `{ unknown: true }` = the line lookup has not succeeded (it failed on
  // first load): neither the line buttons nor the personal-phone links
  // render — a tech who holds a line must never reach the customer from
  // their handset on a lookup error (codex #4072 r5 P2). The home page
  // re-reads the line on every schedule refresh.
  const liveLineUnknown = Boolean(techLine?.unknown);
  const liveLine = techLine?.line && request ? techLine : null;
  const [composeOpen, setComposeOpen] = useState(false);
  const [textBusy, setTextBusy] = useState(false);
  const [callState, setCallState] = useState({ busy: false, note: '', error: '' });
  const [presetBusy, setPresetBusy] = useState(false); const [onSiteBusy, setOnSiteBusy] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false); const [confirmAndRun, confirmDialog, confirm] = useLockedConfirm();
  const callLockTimer = useRef(null);
  useEffect(() => () => clearTimeout(callLockTimer.current), []);
  const lineBusy = [textBusy, callState.busy, presetBusy, onSiteBusy].some(Boolean);
  // …and the panel itself keeps the line mode the action started in while
  // it is in flight: a schedule refresh answering { line: null } (gate off,
  // assignment cleared) or a failed lookup mid-send must not unmount the
  // composer or swap the disabled own-line actions for enabled personal
  // tel:/sms: links — the request can still succeed and a bridge stays
  // locked (codex #4072 r12 P2). The latch clears when the action settles;
  // the newest answer applies from then on. Only a phone-line action latches
  // line mode; photo analysis locks parent navigation without exposing tel:/sms:.
  const heldLine = useRef(null);
  if (lineBusy) { if (!heldLine.current) heldLine.current = liveLine; } else heldLine.current = null;
  const line = lineBusy ? heldLine.current : liveLine;
  const lineUnknown = lineBusy ? false : liveLineUnknown;
  // Publish the lock before a swipe can follow the Sending paint.
  useLayoutEffect(() => { onBusyChange?.(lineBusy || photoBusy); }, [lineBusy, photoBusy, onBusyChange]);
  // A dispatch refresh can remove or reassign the stop while its action is
  // in flight; the panel then unmounts without ever reporting false, and
  // the list's busy lock would refuse every header for the rest of the
  // session (codex #4072 r20 P2). Latest callback through a ref — the
  // parent passes a fresh arrow each render — cleanup on unmount only.
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  useEffect(() => () => { onBusyChangeRef.current?.(false); }, []);
  const callFromLine = () => !callState.busy && void confirmAndRun(
    `Ring your phone, then connect you to ${service.customer_name || service.customerName || 'the customer'} from ${line.line.formatted}?`,
    { title: 'Start bridge call?', confirmLabel: 'Call now' },
    async () => {
      setCallState({ busy: true, note: '', error: '' });
      try {
        await request('/tech/line/call', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id }) });
        setCallState({ busy: true, note: 'Ringing your phone — press 1 to connect.', error: '' });
        clearTimeout(callLockTimer.current);
        callLockTimer.current = setTimeout(() => setCallState((s) => ({ ...s, busy: false })), CALL_LOCK_MS);
      } catch (err) { setCallState({ busy: false, note: '', error: String(err?.message || err).slice(0, 160) }); }
    },
  );
  const alerts = stopPropertyAlerts(stop);
  // The day row marks a member whose neighborhood takes gate codes from the visit.
  const gateVisit = request ? stop.services.find((m) => m.neighborhoodGateActions === true) : null;
  const grouped = stop.services.length > 1;
  const mappedProperties = new Set();
  const fertilizerVisits = stop.services.filter(member => {
    if (!member.id || !['tree', 'lawn'].includes(detectServiceCategory(member.serviceType || member.service_type))) return false;
    const propertyKey = member.propertyId || member.property_id || member.id;
    if (mappedProperties.has(propertyKey)) return false;
    mappedProperties.add(propertyKey);
    return true;
  });
  const loading = detail?.status === 'loading';
  const failed = detail?.status === 'error';
  const byService = detail?.byService || {};

  // Per-member view of the two detail fetches. The endpoint serves briefs
  // of different SHAPES by type: the generic visit brief carries
  // access/last_visit/priorities/guidance; the WDO brief is the
  // pre-inspection schema and gets its own section — reading visit-brief
  // keys off it would silently drop all of its guidance.
  const memberBits = stop.services.map((s) => {
    const d = byService[s.id] || {};
    const briefType = d.brief?.type || null;
    const servedBrief = d.brief?.brief || null;
    const wdo = briefType === 'wdo_inspection' ? servedBrief : null;
    return {
      service: s,
      estimate: d.estimate || null,
      wdo,
      visitBrief: wdo ? null : servedBrief,
      facts: d.brief?.facts || null,
      awayWatch: d.brief?.awayWatch || null,
    };
  });
  const accessFlags = collectAccessFlags(stop.services, byService);
  // GATE_AWAY_WATCH: the member's Away Watch lines (3 outside photos; Welcome Home sweep) are per member, the same on
  // every service of the stop, so the first member that answered carries them.
  const awayWatchLines = memberBits.map((m) => m.awayWatch?.lines).find((lines) => Array.isArray(lines) && lines.length) || null;
  // Property access is shared across the stop — first member that
  // answered carries it. The live deterministic facts WIN over a cached
  // brief's copy: the brief regenerates on the :19/:49 sweep, so a gate
  // code changed since generation would otherwise show stale next to the
  // freshly-built alert text.
  const access = memberBits.map((m) => m.facts?.access || m.visitBrief?.access).find(Boolean) || null;
  // Customer-sent prep notes & photos: legacy visit_id groups share ONE stop-level
  // list (take first member); independent same-driveway groups keep distinct per-service
  // lists and thumbnail endpoints, so preserve every member's submissions.
  const customerFlaggedGroups = customerFlaggedGroupsOf(memberBits, stop.isDrivewayGroup === true);
  // Estimates dedupe by id: siblings booked from ONE estimate render it
  // once; separately-quoted siblings each render their own.
  const estimates = [];
  for (const m of memberBits) {
    if (m.estimate?.linked && !estimates.some((e) => e.estimateId && e.estimateId === m.estimate.estimateId)) {
      estimates.push(m.estimate);
    }
  }
  const tel = telHref(phone); const sms = smsHref(phone);

  return (
    <div data-testid="visit-brief-panel">
      <VisitBriefOnSiteSection service={service} services={stop.services} line={line} lineUnknown={lineUnknown} request={request} onBusyChange={setOnSiteBusy} />
      {(tel || sms) && (
        <div style={{ display: 'flex', gap: 8 }}>
          {tel && !lineUnknown && (line
            ? (line.canCall && <LinkBtn icon={<Phone aria-hidden="true" />} label={callState.busy ? 'Calling…' : 'Call'} disabled={callState.busy} onClick={callFromLine} />)
            : <LinkBtn href={tel} icon={<Phone aria-hidden="true" />} label="Call" />)}
          {sms && !lineUnknown && (line
            ? <LinkBtn icon={<MessageSquare aria-hidden="true" />} label="Text" disabled={textBusy} onClick={() => setComposeOpen((o) => !o)} />
            : <LinkBtn href={sms} icon={<MessageSquare aria-hidden="true" />} label="Text" />)}
        </div>
      )}
      {lineUnknown && (tel || sms) && (
        <p role="alert" style={{ ...factMutedStyle, color: DARK.amber, marginTop: 6 }}>Your line couldn't be checked — refresh your route to call or text.</p>
      )}
      {line && callState.note && <p role="status" style={{ ...factMutedStyle, marginTop: 6 }}>{callState.note}</p>}
      {line && callState.error && <p role="alert" style={{ ...factMutedStyle, color: DARK.red, marginTop: 6 }}>{callState.error}</p>}
      {line && composeOpen && (
        <LineTextCompose
          line={line.line}
          onSend={(body) => request('/tech/line/sms', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id, body }) })}
          onClose={() => setComposeOpen(false)}
          onBusyChange={setTextBusy}
        />
      )}
      {line && <SetTextsSection line={line} service={service} visitIds={stop.services.map((m) => m.id).filter(Boolean)} request={request} onBusyChange={setPresetBusy} confirm={confirm} />}
      <HomeSections stop={stop} byService={byService} request={request} onSaved={onRetry} onInfoChanged={() => { onRetry?.(); onGateChanged?.(); }} />
      <CustomerAskedSection memberBits={memberBits} />
      <AccessFlagsSection members={accessFlags} grouped={stop.services.length > 1} request={request} onChanged={onRetry} />
      <AccessSection alerts={alerts} access={access} gate={gateVisit ? { visitId: gateVisit.id, request, onChanged: onGateChanged, confirm } : null} leadAlertsShown={leadAlertsShown} />
      {request && fertilizerVisits.map(member => <div key={member.id}>
        {fertilizerVisits.length > 1 && <strong>{member.serviceType || member.service_type}</strong>}
        <PropertyFertilizerMap request={request} endpoint={`/admin/schedule/${member.id}/property-areas/fertilizer-map`} />
      </div>)}
      <VisitAccessCodes
        request={request}
        customerId={service.customer_id || service.customerId || null}
        visitIds={stop.services
          .filter((m) => m.id && (isAdmin || !TERMINAL_STATUSES.has(m.status)))
          .map((m) => m.id)}
        shownCodes={CODE_LABELS.map(([key]) => [PROFILE_CODE_KIND[key], access?.codes?.[key]]).filter(([, v]) => Boolean(v))}
      />
      <LabelWarningsSection warnings={firstLabelWarnings(memberBits)} />
      <GrassWarningsSection warning={firstGrassWarnings(memberBits)} />
      <LawnPreSprayBriefSection stop={stop} memberBits={memberBits} request={request} onPhotoBusyChange={setPhotoBusy} />

      {awayWatchLines && (
        <div data-testid="visit-brief-away-watch">
          <SectionLabel>Away Watch</SectionLabel>
          {awayWatchLines.map((line) => <p key={line} style={factRowStyle}>{line}</p>)}
        </div>
      )}

      {customerFlaggedGroups.map((group) => (
        <CustomerFlaggedSection
          key={group.serviceId || 'flagged'}
          serviceId={group.serviceId}
          customerFlagged={group.customerFlagged}
          showHeading={group.showHeading}
          serviceLabel={group.serviceLabel}
          request={request}
          onRefresh={onRetry}
        />
      ))}

      <VisitTextsSection service={service} byService={byService} request={request} />

      {memberBits.map((m) => (m.wdo ? (
        <div key={`wdo-${m.service.id}`}>
          <WdoBriefSection brief={m.wdo} />
        </div>
      ) : null))}

      {loading && <p style={{ ...factMutedStyle, marginTop: 10 }}>Loading estimate & visit details…</p>}
      {estimates.map((est) => (
        <QuotedSection key={est.estimateId || est.estimateSlug || 'est'} estimate={est} />
      ))}

      {/* Quoted = only what a linked estimate proved — never a catalog
          price. The headline Quoted row renders only when the whole
          stop traces to ONE estimate; separately-quoted siblings keep
          their terms inside their own Quoted sections. */}
      <MoneySection
        memberBits={memberBits}
        quotedEstimate={estimates.length === 1 ? estimates[0] : null}
        grouped={grouped}
        onTakePayment={onTakePayment}
      />

      {/* facts.past_visits (last five visits, every line) replaces the single Last visit block; absent = the children. */}
      <PastVisitsSection memberBits={memberBits}>
      {memberBits.some((m) => {
        const bl = m.visitBrief?.last_visit || m.facts?.last_visit;
        return bl || m.service.lastLineServiceDate || m.service.lastLineServiceNotes;
      }) && (
        <>
          <SectionLabel>Last visit</SectionLabel>
          {memberBits.map((m) => (
            <LastVisitSection
              key={m.service.id}
              service={m.service}
              visitBrief={m.visitBrief}
              facts={m.facts}
              showType={grouped}
            />
          ))}
        </>
      )}
      </PastVisitsSection>

      {memberBits.map((m) => (
        <BriefGuidanceSection
          key={`guide-${m.service.id}`}
          brief={m.visitBrief}
          service={m.service}
          showType={grouped}
        />
      ))}

      {failed && (
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            onClick={onRetry}
            style={{
              border: `1px solid ${DARK.border}`, background: 'transparent', color: DARK.muted,
              borderRadius: 6, padding: '6px 10px', fontSize: 14, fontWeight: 500, cursor: 'pointer',
            }}
          >
            Couldn't load estimate & access details — retry
          </button>
        </div>
      )}

      <AddonPromptBanner detail={detail} memberBits={memberBits} fallbackService={service} onLead={onLead} onSpotFlag={onSpotFlag} />

      <SectionLabel>Actions</SectionLabel>
      {stop.services.map((s) => (
        <ServiceActions
          key={s.id}
          // One estimate button for the visit's customer, on the first service of the stop the server still calls his
          // (a skipped or cancelled member cannot be quoted through: the tool would answer "not on your route").
          onEstimate={s.id === estimateService?.id ? onEstimate : null}
          service={s}
          showType={grouped}
          onPhotos={onPhotos}
          onProject={onProject}
          onZone={onZone}
          onLead={onLead}
          onOutcome={onOutcome}
        />
      ))}
      {confirmDialog}
    </div>
  );
}
