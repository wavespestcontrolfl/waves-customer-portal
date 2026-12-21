// Lawn Report V2 — customer-facing visual insight layer.
//
// Presentational components ONLY: every component is driven by props and renders
// from the live `/api/reports/:token/data` payload's `reportV2` key (the dev
// preview page was removed once V2 went live). Lightweight inline SVG/CSS — no
// charting dependency. Customer-surface warm tokens (NOT the admin monochrome).
//
// Honest-copy rules baked in here are presentation-side guards only — the real
// guards live server-side (rain-unknown gating, no over-diagnosis, "we don't mow"):
//   - A null/undefined score renders as "Tracking", never 0.
//   - Charts hide themselves when their inputs are missing, rather than drawing empty.

import { useRef, useState, useEffect, useContext } from 'react';
import { flushSync } from 'react-dom';
import { formatFrameMeta, resolveProgressionSelection } from '../../../lib/lawn-slider';
import LawnSliderControls from '../../lawn/LawnSliderControls';
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';
import { FS, LH } from '../../../theme-doc';
import { usePrintRequested } from '../usePrintRequested';
import Icon from '../../Icon';
import POLISH_COPY from '../../../../../shared/lawn-report-polish-copy.json';
import RAIN_COPY from '../../../../../shared/lawn-water-rain-copy.json';
import { weekPlanOnCard, rainSensorLineOnCard } from '@lawn-water-card';
import { bannerAtNow, bannerNextChangeMs } from './lawnLayoutRules';
import { scrollBehavior } from '../../../lib/scrollMotion';
import { PrintContext } from './lawnPrintContext';

// Print/PDF mode: components render a static variant (dropdowns open, photo grid
// instead of a slider, no animations) so the Puppeteer PDF matches the screen.
function usePrint() { return useContext(PrintContext); }

// ── Surface tokens (mirror LawnReportViewPage / public estimate surface) ──────
const TEXT = 'var(--text)'; // report ink var — resolves per theme (glass navy / doc ink); was CUSTOMER_SURFACE.text (old marketing navy)
const BODY = 'var(--text)'; // prose uses the same ink as the rest of the report body
// muted was drifted gray-500 #6B7280; normalized to the portal slate-600.
const MUTED = 'var(--muted)'; // single supporting gray, matches the page
const BORDER = CUSTOMER_SURFACE.border;
const CARD = COLORS.white;
const TAN = '#F2EEE0';

// ── Status system ─────────────────────────────────────────────────────────────
// One vocabulary shared by the overall score, the diagnosis cards, water, and
// mowing. Customer-safe words only — never "diseased", "infestation", etc.
export const STATUS = {
  strong: { label: 'Strong', color: COLORS.glassNavy },
  healthy: { label: 'Healthy', color: COLORS.glassNavy },
  good: { label: 'Good', color: COLORS.glassNavy },
  stable: { label: 'Stable', color: COLORS.glassNavy },
  balanced: { label: 'Balanced', color: COLORS.glassNavy },
  ideal: { label: 'Ideal', color: COLORS.glassNavy },
  // Navy accents (#2930 owner ruling: one accent family) + one-word labels
  // (owner 2026-07-21 round 2) — both rulings merged here.
  watch: { label: 'Watch', color: COLORS.glassNavy },
  needs_attention: { label: 'Attention', color: COLORS.red },
  urgent: { label: 'Urgent', color: COLORS.red },
  too_short: { label: 'A bit short', color: COLORS.glassNavy },
  too_tall: { label: 'A bit tall', color: COLORS.glassNavy },
  low: { label: 'Below target', color: COLORS.glassNavy },
  high: { label: 'Above target', color: COLORS.glassNavy },
  // GATE_LAWN_WATER_RAIN: the week's rain alone met the target (a neutral pill, not a schedule change).
  rain_covered: { label: RAIN_COPY.pillLabel, color: COLORS.glassNavy },
  tracking: { label: 'Tracking', color: COLORS.grayMid },
  not_assessed: { label: 'Not assessed', color: COLORS.grayMid },
};

export function statusMeta(key) {
  return STATUS[key] || STATUS.tracking;
}

// Coerce a score to a finite number, treating null / undefined / '' as UNKNOWN
// (NaN) rather than 0. Guards the Number(null) === 0 trap: a DB NULL / unassessed
// category must read "Tracking", never a red 0. (Same lesson as V1 lawnScoreValue.)
export function toScore(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

// Score (0-100) → status band. Matches the existing lawnScoreLabel thresholds
// (85 / 70 / 55) so V1 and V2 never disagree. Null/NaN → "tracking".
export function scoreStatus(value) {
  const n = toScore(value);
  if (!Number.isFinite(n)) return 'tracking';
  if (n >= 85) return 'strong';
  if (n >= 70) return 'healthy';
  if (n >= 55) return 'watch';
  return 'needs_attention';
}

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));

// ── Primitives ────────────────────────────────────────────────────────────────

// Print (the PDF/static render via PrintContext, or the live page's @media
// print pass via beforeprint) and reduced motion skip the animations and
// render the final frame immediately.
function useSettled() {
  const print = usePrint();
  const printing = usePrintRequested();
  return print || printing || (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// Flips true just after mount so CSS transitions animate from an initial state.
// Respects prefers-reduced-motion (starts already-settled).
function useMounted(delay = 40) {
  const reduce = useSettled();
  const [m, setM] = useState(reduce);
  useEffect(() => {
    if (reduce) return undefined;
    const t = setTimeout(() => setM(true), delay);
    return () => clearTimeout(t);
  }, [reduce, delay]);
  return reduce || m;
}


// Scroll-triggered variant: flips true when the element scans into view, so
// gauges fill as the customer reaches them (owner ask 2026-07-09). Print and
// reduced-motion render the final frame immediately.
function useInViewOnce(threshold = 0.35) {
  const reduce = useSettled();
  const ref = useRef(null);
  const [inView, setInView] = useState(reduce);
  useEffect(() => {
    if (reduce || inView) return undefined;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setInView(true); return undefined; }
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setInView(true); obs.disconnect(); }
    }, { threshold });
    obs.observe(el);
    return () => obs.disconnect();
  }, [reduce, inView, threshold]);
  return [ref, reduce || inView];
}

// Counts the displayed number up in step with the ring draw-in; snaps straight
// to the final value for print / reduced motion.
function useCountUp(target, run, duration = 900) {
  const reduce = useSettled();
  const [shown, setShown] = useState(reduce ? target : 0);
  useEffect(() => {
    if (!Number.isFinite(target)) return undefined;
    if (reduce || !run) { setShown(reduce ? target : 0); return undefined; }
    let raf;
    const t0 = performance.now();
    const tick = (t) => {
      const p = Math.min(1, (t - t0) / duration);
      setShown(target * (1 - Math.pow(1 - p, 3)));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, run, reduce, duration]);
  // Settled reads the target directly: the print flush commits synchronously
  // and must not wait on the effect above to copy it into state.
  return reduce ? target : shown;
}

// Circular score ring. value null → renders a muted "—" with the tracking color.
// The arc fills on mount (animated strokeDashoffset).
export function ScoreRing({ value, size = 120, stroke = 10, status }) {
  const [ringRef, ringInView] = useInViewOnce(0.4);
  const printing = usePrintRequested();
  const n = toScore(value);
  const known = Number.isFinite(n);
  const shown = useCountUp(known ? Math.round(n) : 0, known && ringInView);
  const meta = statusMeta(status || (known ? scoreStatus(n) : 'tracking'));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = known ? clamp(n) / 100 : 0;
  const offset = c * (1 - pct);
  return (
    <svg ref={ringRef} width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img"
         aria-label={known ? `Score ${Math.round(n)} of 100` : 'Not yet scored'}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={BORDER} strokeWidth={stroke} />
      {known && (
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none"
          stroke={meta.color} strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={ringInView ? offset : c}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ transition: printing ? 'none' : 'stroke-dashoffset 0.9s cubic-bezier(0.4,0,0.2,1)' }}
        />
      )}
      <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle"
            style={{ fontFamily: FONTS.heading, fontWeight: 700, fill: known ? TEXT : MUTED }}
            fontSize={size * 0.3}>
        {known ? Math.round(shown) : '—'}
      </text>
    </svg>
  );
}

// Watch / Attention / Urgent pills pulse their dot (owner 2026-07-21) so the
// states that need eyes read as live. Reduced-motion users get a steady dot.
const PULSE_STATUSES = new Set(['watch', 'needs_attention', 'urgent']);
export function StatusPill({ status, small = false }) {
  const meta = statusMeta(status);
  const pulse = PULSE_STATUSES.has(String(status || ''));
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 7,
      padding: small ? '3px 9px' : '6px 12px', borderRadius: 999,
      background: CARD, border: `1px solid ${BORDER}`,
      fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: TEXT,
    }}>
      {pulse ? (
        <style>{'@keyframes wavesPillPulse{0%,100%{opacity:1}50%{opacity:.25}}@media (prefers-reduced-motion: reduce){.waves-pill-pulse{animation:none !important}}'}</style>
      ) : null}
      <span
        className={pulse ? 'waves-pill-pulse' : undefined}
        style={{
          width: small ? 8 : 10, height: small ? 8 : 10, borderRadius: 999, background: meta.color, flex: 'none',
          ...(pulse ? { animation: 'wavesPillPulse 1.6s ease-in-out infinite' } : {}),
        }}
      />
      {meta.label}
    </span>
  );
}

export function Card({ children, style, className = '' }) {
  // data-glass is inert without html[data-glass-theme] (set unconditionally on
  // the live report view) — glass-theme.css supplies all material.
  return (
    <section
      data-glass="card"
      className={className || undefined}
      style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 24, marginBottom: 20, ...style }}
    >
      {children}
    </section>
  );
}

export function CardTitle({ children, sub }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <h2 style={{ fontFamily: FONTS.serif, fontSize: 21, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: 0 }}>{children}</h2>
      {sub ? <div style={{ fontSize: 14, color: MUTED, marginTop: 3 }}>{sub}</div> : null}
    </div>
  );
}

function inchLabel(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  // Number() already drops trailing decimal zeros; the old /\.?0+$/ regex
  // also ate integer zeros — 0 rendered as a bare '"' and 10 as '1"'.
  return `${Number(n.toFixed(2))}"`;
}

// ── 1. Lawn Health Snapshot (hero) ──────────────────────────────────────────────
// The next-visit sentence the hero and the lead share: a scheduled label as-is,
// a cadence estimate as "Expected around …", and nothing for a missing or
// 'Invalid Date' label (an older cached payload).
export function nextVisitSentence(nextVisit) {
  const hasNextVisit = nextVisit && nextVisit.label && nextVisit.label !== 'Invalid Date';
  return hasNextVisit
    ? (nextVisit.source === 'estimated'
      ? `Expected around ${nextVisit.label}${nextVisit.cadenceWeeks ? ` (about every ${nextVisit.cadenceWeeks} weeks)` : ''}`
      : nextVisit.label)
    : null;
}

export function LawnSnapshotHero({ snapshot = {}, children }) {
  const { overallScore, statusHeadline, scoreExplanation, rootCause, seasonalNote, todaysFocus = [], watching = [], wavesNext, customerAction, noActionNeeded, nextVisit } = snapshot;
  const status = snapshot.status || scoreStatus(overallScore);
  const nextVisitText = nextVisitSentence(nextVisit);
  return (
    <Card style={{ background: TAN }}>
      <div className="report-template-column" style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ flex: 'none' }}>
          <ScoreRing value={overallScore} status={status} size={116} />
        </div>
        {/* flex-basis 220 (not min-width 220) keeps the "wrap under the ring
            below ~220px of room" behavior while letting the column shrink once
            it HAS wrapped — a hard 220px floor overflowed the card on a 320px
            phone. */}
        <div style={{ flex: '1 1 220px', minWidth: 0 }}>
          <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.08em', color: MUTED, fontWeight: 700, marginBottom: 4 }}>
            Overall Lawn Status
          </div>
          <h2 className="sr-v2-hero-title" style={{ fontFamily: FONTS.serif, fontSize: 20, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: '0 0 8px' }}>
            {statusHeadline || statusMeta(status).label}
          </h2>
          {scoreExplanation ? (
            <p style={{ fontSize: 14, color: BODY, lineHeight: 1.5, margin: '0 0 6px' }}>{scoreExplanation}</p>
          ) : null}
          {todaysFocus.length ? (
            <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.5 }}>
              <strong style={{ color: BODY }}>Today&apos;s focus:</strong> {todaysFocus.join(' · ')}
            </div>
          ) : null}
        </div>
      </div>

      {/* Root cause — the connected "what's driving it" read. */}
      {rootCause ? (
        <div className="lawn-glass-inner" style={{ marginTop: 14, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
          <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>What’s driving it</div>
          <div style={{ fontSize: 14.5, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{rootCause}</div>
        </div>
      ) : null}

      {/* What we applied today — the tech-chosen solutions in plain language
          (owner 2026-07-21, same block as the T&S hero). */}
      {snapshot.treatmentSummary ? (
        <div className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
          <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>What we applied today</div>
          <div style={{ fontSize: 14.5, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{snapshot.treatmentSummary}</div>
        </div>
      ) : null}

      {/* The "story": what we're watching, what Waves does next, what (if anything) you do. */}
      {watching.length ? (
        <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${BORDER}` }}>
          <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.06em', color: MUTED, fontWeight: 700, marginBottom: 8 }}>Main things we’re watching</div>
          <ol style={{ margin: 0, padding: '0 0 0 20px', display: 'grid', gap: 5 }}>
            {watching.map((w, i) => (
              <li key={i} style={{ fontSize: 14.5, color: BODY, lineHeight: 1.45 }}>{w}</li>
            ))}
          </ol>
        </div>
      ) : null}

      <div style={{ marginTop: 14, paddingTop: 14, borderTop: `1px solid ${BORDER}`, display: 'grid', gap: 10 }}>
        {wavesNext ? <KeyLine label="What Waves will do next" value={wavesNext} dot={COLORS.glassNavy} /> : null}
        {customerAction
          ? <KeyLine label="Your next step" value={customerAction} dot={COLORS.glassNavy} />
          : (noActionNeeded ? <KeyLine label="Your next step" value="No action is needed from you right now — we’ve got it covered." dot={COLORS.glassNavy} /> : null)}
        {nextVisitText ? <KeyLine label="Next lawn visit" value={nextVisitText} dot={COLORS.glassNavy} /> : null}
      </div>
      {seasonalNote ? (
        <div style={{ marginTop: 14, fontSize: 14, color: MUTED, fontStyle: 'italic', lineHeight: 1.5 }}>{seasonalNote}</div>
      ) : null}
      {children}
    </Card>
  );
}

// "Aug 1" from the server's YYYY-MM-DD (a calendar day, so it is read at noon
// UTC and printed in UTC: no viewer time zone can move it a day).
function shortDay(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return null;
  const date = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// "Since your last visit, Oct 2" (the prior visit's day when the lead carries it), else the bare label.
// The lead card and the lawn layout print this one label.
export function sinceLastLabel(sinceLast) {
  const day = shortDay(sinceLast?.priorDate);
  return day ? `Since your last visit, ${day}` : 'Since your last visit';
}

// ── 1b. Lead ────────────────────────────────────────────
// The above-the-fold block when the payload carries reportV2.lead (server:
// lawn-report-lead.js). One owner per fact: the score ring + headline, why, an
// what we applied, the homeowner's part, and ONE next
// visit line (date + the lead's reason). It replaces the hero AND the follow-up
// card, so there is no Today's focus, "What's driving it" box, watching list,
// "What Waves will do next", seasonal note or "no action needed" line here. The
// watering banner (rendered above the report) owns the watering task.
// lead.sinceLast is the "Since your last visit" block:
// server-selected sentences printed as given, above what was applied today.
// lead.techParagraph (GATE_LAWN_TECH_PARAGRAPH) is "From your technician": a
// frozen paragraph printed as given, right under what was applied today.
export function LawnLeadCard({ lead = {}, snapshot = {}, style = null }) {
  const status = snapshot.status || scoreStatus(snapshot.overallScore);
  const yourPart = Array.isArray(lead.yourPart) ? lead.yourPart.filter(Boolean) : [];
  const visitDate = nextVisitSentence(snapshot.nextVisit);
  const nextVisit = [visitDate, lead.next].filter(Boolean).join(' — ');
  const sinceLastLines = Array.isArray(lead.sinceLast?.lines) ? lead.sinceLast.lines.filter(Boolean) : [];
  return (
    <div data-testid="lawn-lead-region">
      <Card style={{ background: TAN, ...(style || {}) }}>
        <div className="report-template-column" style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ flex: 'none' }}>
            <ScoreRing value={snapshot.overallScore} status={status} size={116} />
          </div>
          <div style={{ flex: '1 1 220px', minWidth: 0 }}>
            <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.08em', color: MUTED, fontWeight: 700, marginBottom: 4 }}>
              Overall Lawn Status
            </div>
            <h2 className="sr-v2-hero-title" style={{ fontFamily: FONTS.serif, fontSize: 20, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: '0 0 8px' }}>
              {lead.headline || statusMeta(status).label}
            </h2>
            {lead.why ? <p style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '0 0 6px' }}>{lead.why}</p> : null}
          </div>
        </div>

        {sinceLastLines.length ? (
          <div data-testid="lawn-since-last" className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
            <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              {sinceLastLabel(lead.sinceLast)}
            </div>
            <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>
              {sinceLastLines.map((line, i) => <div key={i} style={i ? { marginTop: 4 } : null}>{line}</div>)}
            </div>
          </div>
        ) : null}

        {lead.applied ? (
          <div className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
            <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>What we applied today</div>
            <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{lead.applied}</div>
          </div>
        ) : null}

        {/* GATE_LAWN_TECH_PARAGRAPH: the technician's paragraph, written once at
            completion and frozen server-side; printed as given, right under the
            fixed "what we applied" line. Absent key renders nothing. */}
        {lead.techParagraph ? (
          <div data-testid="lawn-lead-tech" className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
            <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>From your technician</div>
            <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{lead.techParagraph}</div>
          </div>
        ) : null}

        {/* Lawn v6 copy: approved expectation sentences (selected, never
            model-written) and the short guarded "watching" line. Absent keys render nothing. */}
        {lead.whatToExpect ? (
          <div data-testid="lawn-lead-expect" className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
            <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>What to expect</div>
            <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{lead.whatToExpect}</div>
          </div>
        ) : null}

        {lead.watching ? (
          <div data-testid="lawn-lead-watching" className="lawn-glass-inner" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
            <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Watching</div>
            <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{lead.watching}</div>
          </div>
        ) : null}

        {yourPart.length || nextVisit ? (
          <div style={{ marginTop: 14, paddingTop: 14, borderTop: `1px solid ${BORDER}`, display: 'grid', gap: 10 }}>
            {yourPart.length ? (
              <KeyLine
                label="Your part this week"
                value={yourPart.map((task, i) => <div key={i} style={i ? { marginTop: 4 } : null}>{task}</div>)}
                dot={COLORS.glassNavy}
                valueSize={16}
              />
            ) : null}
            {nextVisit ? <KeyLine label="Next visit" value={nextVisit} dot={COLORS.glassNavy} valueSize={16} /> : null}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

// Reassurance card: a planned/scheduled follow-up, surfaced instead of buried in prose.
export function LawnFollowUpCard({ followUp = null, showYourPart = true }) {
  if (!followUp || !followUp.scheduled) return null;
  return (
    <Card style={{ background: 'rgba(4, 57, 94, 0.10)', border: `1px solid ${COLORS.glassNavy}` }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <span style={{ flex: 'none', width: 30, height: 30, borderRadius: 999, background: COLORS.glassNavy, color: '#fff', display: 'grid', placeItems: 'center' }}><Icon name="check" size={16} strokeWidth={2.5} /></span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16.5, color: TEXT }}>{followUp.headline || 'Follow-up already planned'}</div>
          {followUp.reason ? <p style={{ margin: '4px 0 0', fontSize: 14, color: BODY, lineHeight: 1.5 }}>{followUp.reason}</p> : null}
          {showYourPart && followUp.customerAction ? (
            <p style={{ margin: '8px 0 0', fontSize: 14.5, color: BODY, lineHeight: 1.5 }}>
              <strong style={{ color: TEXT }}>Your part:</strong> {followUp.customerAction}
            </p>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

// Lead layout program line: the month's program sentence, rendered
// once beside the trends. The server marks the line with
// snapshot.seasonalNoteSource === 'program'; any other seasonalNote is the old
// season note, which the lead layout has never rendered.
export function LawnProgramLine({ snapshot = null }) {
  const text = snapshot && snapshot.seasonalNoteSource === 'program' ? String(snapshot.seasonalNote || '').trim() : '';
  if (!text) return null;
  return (
    <Card>
      <CardTitle>This time of year</CardTitle>
      <p className="sr-v2-body" style={{ margin: 0, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{text}</p>
      {snapshot.seasonalDetail ? <ProgramDetail detail={snapshot.seasonalDetail} /> : null}
    </Card>
  );
}

// GATE_LAWN_PROGRAM_DETAIL (owner 2026-10-06): the month's "Why now", under
// the program line. The server
// sends snapshot.seasonalDetail only while the gate is live.
function ProgramDetail({ detail }) {
  const paragraph = (text) => <p className="sr-v2-body" style={{ margin: 0, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{text}</p>;
  const section = (label, body) => (
    <div style={{ marginTop: 14 }}>
      <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.06em', color: MUTED, fontWeight: 700, marginBottom: 4 }}>{label}</div>
      {body}
    </div>
  );
  return (
    <>
      {detail.whyNow ? section('Why now', paragraph(detail.whyNow)) : null}
    </>
  );
}

export function KeyLine({ label, value, dot, valueSize = 14.5 }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <span style={{ width: 9, height: 9, borderRadius: 999, background: dot, flex: 'none', marginTop: 6 }} />
      <div>
        <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.06em', color: MUTED, fontWeight: 700 }}>{label}</div>
        <div style={{ fontSize: valueSize, color: BODY, lineHeight: 1.5 }}>{value}</div>
      </div>
    </div>
  );
}

// ── 2. Photo diagnosis cards ────────────────────────────────────────────────────
// Field photos as a horizontal strip + ONE consolidated analysis across all photos
// (never the per-photo vision blurbs). Renders above the Photo Diagnosis scores.
function SliderArrow({ dir, onClick, disabled }) {
  return (
    <button
      type="button" aria-label={dir === 'prev' ? 'Previous photo' : 'Next photo'} onClick={onClick} disabled={disabled}
      className="lawn-photo-arrow"
      style={{
        position: 'absolute', top: '42%', [dir === 'prev' ? 'left' : 'right']: 8, transform: 'translateY(-50%)',
        width: 48, height: 48, borderRadius: 999, border: 'none', background: 'rgba(4,57,94,0.82)', color: '#fff',
        fontSize: 20, fontWeight: 700, lineHeight: 1, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.3 : 1,
        display: 'grid', placeItems: 'center',
      }}
    ><Icon name="chevronRight" size={20} aria-hidden="true" style={dir === 'prev' ? { transform: 'rotate(180deg)' } : undefined} /></button>
  );
}

// GATE_LAWN_REPORT_PHOTO_SET (P23): the visit's photos as a labeled grid in
// shot order, every photo on screen at once (the strip below shows one at a
// time). The server sends the fixed customer label with each photo; nothing
// here writes words about a photo. Tap a photo to open it full size.
function LawnPhotoSetGrid({ set, print }) {
  return (
    <div className="lawn-photo-set-grid report-template-stack report-template-photos" data-testid="lawn-photo-set" style={{ display: 'grid', gridTemplateColumns: set.length === 1 ? '1fr' : '1fr 1fr', gap: 10 }}>
      {set.map((p, i) => {
        const img = (
          <img
            src={p.url}
            alt={p.label || 'Lawn photo'}
            loading="lazy"
            style={{ width: '100%', height: 150, objectFit: 'cover', borderRadius: 10, border: `1px solid ${BORDER}`, display: 'block' }}
          />
        );
        return (
          <figure key={i} style={{ margin: 0 }}>
            {print ? img : <a href={p.url} target="_blank" rel="noopener noreferrer" style={{ display: 'block' }}>{img}</a>}
            {p.label ? <figcaption style={{ fontSize: 14, color: MUTED, marginTop: 5 }}>{p.label}</figcaption> : null}
          </figure>
        );
      })}
    </div>
  );
}

// "What the photos showed" (P23b, GATE_LAWN_REPORT_PHOTO_SET): the technician-
// reviewed findings with the thumbnail(s) each links to. Every word of a finding
// is chosen by the server (an allowlisted condition label and, only where the
// photos cannot settle a finding, one fixed "photo can confirm" sentence); this
// component adds only the heading. A finding with no linked photo prints with no
// thumbnail. A thumbnail opens full size on the web; print (PDF, ?mode=static and
// the browser's own print of the live page) has no links.
export function LawnPhotoFindings({ findings = [] }) {
  const print = usePrint();
  const printRequested = usePrintRequested();
  const printOpen = print || printRequested;
  const rows = (Array.isArray(findings) ? findings : []).filter((f) => f && typeof f.label === 'string' && f.label);
  if (!rows.length) return null;
  return (
    <Card>
      <CardTitle>What the photos showed</CardTitle>
      <div data-testid="lawn-photo-findings" style={{ display: 'grid', gap: 14 }}>
        {rows.map((finding, i) => {
          const pics = (Array.isArray(finding.photos) ? finding.photos : []).filter((p) => p && p.url);
          return (
            <div key={i} className="lawn-photo-finding">
              <div style={{ fontSize: 16, fontWeight: 700, color: TEXT }}>{finding.label}</div>
              {pics.length ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
                  {pics.map((p, j) => {
                    const img = (
                      <img
                        src={p.url}
                        alt={p.label ? `${finding.label}: ${p.label}` : finding.label}
                        style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 8, border: `1px solid ${BORDER}`, display: 'block' }}
                      />
                    );
                    return (
                      <figure key={j} style={{ margin: 0, width: 96 }}>
                        {printOpen ? img : <a href={p.url} target="_blank" rel="noopener noreferrer" style={{ display: 'block' }}>{img}</a>}
                        {p.label ? <figcaption style={{ fontSize: 14, color: MUTED, marginTop: 4 }}>{p.label}</figcaption> : null}
                      </figure>
                    );
                  })}
                </div>
              ) : null}
              {finding.confirm ? <p className="sr-v2-body" style={{ margin: '8px 0 0', fontSize: 16, color: BODY, lineHeight: 1.5 }}>{finding.confirm}</p> : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function BaselinePhotoCaption({ show, count }) {
  if (!show || !count) return null;
  return (
    <p data-testid="lawn-baseline-photo-note" style={{ margin: '10px 0 0', fontSize: 14, color: MUTED, lineHeight: 1.45 }}>
      These photos are your starting point. Your before-and-after starts next visit.
    </p>
  );
}

export function LawnPhotoStrip({ photos = [], summary = null, embedded = false, lead = false, photoSet = null, baselineNote }) {
  const print = usePrint();
  // The browser print pass (Report Tools "Print", Cmd+P) over the live page
  // opens the expanders too, not only ?mode=pdf/static (codex P1 #5517 r1).
  const printRequested = usePrintRequested();
  const printOpen = print || printRequested;
  const set = (Array.isArray(photoSet) ? photoSet : []).filter((p) => p && p.url);
  // A photo set replaces the strip; without one the strip below is unchanged.
  const pics = set.length ? [] : (photos || []).filter((p) => p && p.url);
  const scroller = useRef(null);
  const [idx, setIdx] = useState(0);
  if (!pics.length && !set.length && !summary) return null;
  const multi = pics.length > 1;
  const go = (d) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollBy({ left: d * el.clientWidth, behavior: scrollBehavior() });
  };
  const onScroll = () => {
    const el = scroller.current;
    if (el && el.clientWidth) setIdx(Math.round(el.scrollLeft / el.clientWidth));
  };
  const Frame = embedded ? 'div' : Card;
  return (
    <Frame>
      {!embedded && <CardTitle>Lawn photos</CardTitle>}
      {set.length ? <LawnPhotoSetGrid set={set} print={printOpen} /> : null}
      {pics.length && print ? (
        /* Static grid for PDF/print — no slider/arrows. */
        <div style={{ display: 'grid', gridTemplateColumns: pics.length === 1 ? '1fr' : '1fr 1fr', gap: 10 }}>
          {pics.map((p, i) => (
            <figure key={i} style={{ margin: 0 }}>
              <img src={p.url} alt={p.label || 'Lawn photo'} style={{ width: '100%', height: 170, objectFit: 'cover', borderRadius: 10, border: `1px solid ${BORDER}`, display: 'block' }} />
              {p.label ? <figcaption style={{ fontSize: 14, color: MUTED, marginTop: 5 }}>{p.label}</figcaption> : null}
            </figure>
          ))}
        </div>
      ) : null}
      {pics.length && !print ? (
        <div style={{ position: 'relative' }}>
          <div
            ref={scroller}
            onScroll={onScroll}
            style={{ display: 'flex', overflowX: 'auto', scrollSnapType: 'x mandatory', borderRadius: 12, scrollbarWidth: 'none' }}
          >
            {pics.map((p, i) => (
              <figure key={i} style={{ margin: 0, flex: '0 0 100%', scrollSnapAlign: 'center' }}>
                {/* Eager on purpose: these are presigned URLs, and lazy
                    deferred the fetch until after they expired — swiped-to
                    slides rendered blank (owner-reported). ≤8 photos. */}
                <img
                  src={p.url}
                  alt={p.label || 'Lawn photo'}
                  style={{ width: '100%', height: 240, objectFit: 'cover', borderRadius: 12, border: `1px solid ${BORDER}`, display: 'block' }}
                />
                {p.label ? <figcaption style={{ fontSize: 14, color: MUTED, marginTop: 6 }}>{p.label}</figcaption> : null}
              </figure>
            ))}
          </div>
          {multi ? (
            <>
              <SliderArrow dir="prev" onClick={() => go(-1)} disabled={idx <= 0} />
              <SliderArrow dir="next" onClick={() => go(1)} disabled={idx >= pics.length - 1} />
              <div style={{ display: 'flex', justifyContent: 'center', gap: 6, marginTop: 10 }}>
                {pics.map((_, i) => (
                  <span key={i} style={{ width: 7, height: 7, borderRadius: 999, background: i === idx ? TEXT : BORDER }} />
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {summary && lead ? (
        <details open={printOpen} style={{ marginTop: 12 }}>
          <summary className="lawn-detail-summary" style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, color: MUTED }}>Technician notes</summary>
          <p className="sr-v2-body" style={{ margin: '8px 0 0', fontSize: 16, color: BODY, lineHeight: 1.5 }}>{summary}</p>
        </details>
      ) : null}
      {summary && !lead ? <p className="sr-v2-body" style={{ margin: '12px 0 0', fontSize: 16, color: BODY, lineHeight: 1.5 }}>{summary}</p> : null}
      <BaselinePhotoCaption show={baselineNote} count={set.length + pics.length} />
    </Frame>
  );
}

// Plain-English definition of each category — shown in an expandable "What this means".
// Damage Signals explicitly states it's PATTERNS to watch, never a confirmed diagnosis.
// Richer per-category detail for the dropdown: what it measures + what drives it.
// The plain-language per-visit read (c.explanation) is shown above these.
const CATEGORY_DETAIL = {
  coverage: {
    measures: 'How full and evenly covered the lawn is — thick turf with few bare or thinning spots scores high.',
    affects: 'Thinning usually traces back to shade, foot traffic, mowing too short, or pests. Even coverage is the foundation the rest of the lawn builds on.',
  },
  color_vigor: {
    measures: 'How healthy and consistent the lawn’s color looks. Yellowing, browning, or patchy color lowers it.',
    affects: 'Color responds to nitrogen, iron, water, and temperature — and naturally fades in the cooler months, so we read it against the season before flagging anything.',
  },
  weed_pressure: {
    measures: 'How clear the lawn is of weeds — fewer weeds competing with the turf scores higher.',
    affects: 'Weeds move in wherever turf is thin or stressed, so weed pressure and coverage tend to move together. Thick, healthy turf is the best long-term weed control.',
  },
  water_moisture_stress: {
    measures: 'Whether the lawn looks too wet or too dry — read from visible moisture signs (mushrooms, algae, damp or dry patches) alongside the week’s rain-plus-irrigation balance.',
    affects: 'Both extremes hurt: too much water invites fungus and weeds, too little browns the turf. Uneven sprinkler coverage often shows as dry spots even when the weekly total looks fine.',
  },
  damage_disease_signals: {
    measures: 'Visual stress patterns worth keeping an eye on — irregular dead or thinning patches, fungus-like rings, or insect-type damage.',
    affects: 'These are early signals to monitor, not a confirmed problem. Your technician confirms the cause on site before any treatment, so we never diagnose from a photo alone.',
  },
};

export function VisualDiagnosisCards({ categories = [], lead = false, scoreExplanation = null }) {
  const print = usePrint();
  const [barsRef, mounted] = useInViewOnce(0.25);
  const cats = categories.filter(Boolean);
  if (!cats.length) return null;
  return (
    <Card>
      <CardTitle sub={lead ? (scoreExplanation || 'Scored from today’s photos. Tap a row for details.') : 'Five diagnostic categories scored from today’s field photos with AI-assisted image analysis and verified by your technician. Tap a row for details.'}>Turf Health Analysis</CardTitle>
      {/* Visual-primary rows: the score ring + bar + status carry the read at a glance;
          the plain-language detail lives in the dropdown. */}
      {/* minmax(0, 1fr), not the implicit auto track: an auto track is sized to
          its items' MIN-CONTENT width, and the header row's floor (ring + the
          label's longest word + the nowrap status pill) is ~255px — wider than
          the ~229px a phone-width card offers. The track won the sizing, so the
          rows overflowed the card's right padding and the whole block read as
          shoved right (owner iPhone report 2026-08-02). */}
      <div ref={barsRef} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
        {cats.map((c, i) => {
          const status = c.status || scoreStatus(c.score);
          const meta = statusMeta(status);
          const known = Number.isFinite(toScore(c.score));
          const pct = known ? Math.max(4, Math.min(100, toScore(c.score))) : 0;
          const detail = CATEGORY_DETAIL[c.key];
          const sawValue = c.explanation || (known ? null : 'Not clearly visible in today’s photos.');
          // Header row — the visual read: ring + label + status pill + score bar.
          // alignItems flex-start + flex:none on the pill so a two-line label
          // ("Stress / Damage Signals" at phone widths) doesn't shove the pill
          // out of alignment (owner iPhone report 2026-07-28).
          const headerRow = (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 14px' }}>
              <div style={{ flex: 'none' }}>
                <ScoreRing value={c.score} status={status} size={54} stroke={6} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 auto', minWidth: 0, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16, color: TEXT, lineHeight: 1.15 }}>{c.label}</div>
                  <div style={{ flex: 'none' }}><StatusPill status={status} small /></div>
                </div>
                {/* score bar — the primary visual read of where this sits 0–100 */}
                <div style={{ marginTop: 10, height: 7, borderRadius: 999, background: '#F1EEE6', overflow: 'hidden' }}>
                  {known ? <div style={{ width: mounted ? `${pct}%` : '0%', height: '100%', background: meta.color, borderRadius: 999, transition: `width 0.8s cubic-bezier(0.34,1.56,0.64,1) ${0.15 + i * 0.09}s` }} /> : null}
                </div>
              </div>
            </div>
          );
          if (!detail) {
            return (
              <div key={c.key} className="lawn-glass-inner lawn-glass-accent-left" style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD }}>
                {headerRow}
              </div>
            );
          }
          // The whole row is the toggle: the card title says "Tap a row for
          // details", but only the small "What this means" line used to be
          // tappable — on a phone the row read as broken (owner iPhone report
          // 2026-07-28). The summary now wraps the full header.
          return (
            <details key={c.key} open={print} className="lawn-glass-inner lawn-glass-accent-left" style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD }}>
              <summary style={{ cursor: 'pointer', listStyle: 'none', WebkitTapHighlightColor: 'transparent' }}>
                {headerRow}
                <div style={{ borderTop: `1px solid ${BORDER}`, padding: '9px 14px', fontSize: 14, fontWeight: 700, color: MUTED }}>
                  What this means
                  {/* listStyle:none removes the native disclosure triangle —
                      keep a visible expand affordance in its place. */}
                  <span aria-hidden="true" style={{ marginLeft: 6, fontSize: 14 }}>▾</span>
                </div>
              </summary>
              <div style={{ display: 'grid', gap: 8, padding: '2px 14px 12px' }}>
                {sawValue ? <InsightLine label="What we saw" value={sawValue} strong /> : null}
                <InsightLine label="What this measures" value={detail.measures} />
                <InsightLine label="What affects it" value={detail.affects} />
              </div>
            </details>
          );
        })}
      </div>
    </Card>
  );
}

// ── 2b. Top insights (cause → effect → action) ──────────────────────────────────
const INSIGHT_CONFIDENCE = {
  measured: 'Measured on site',
  tech_confirmed: 'Confirmed by your technician',
  ai_supported: 'Seen in today’s photos',
  area_estimated: 'Estimated for your area',
};

// In lead mode the top-ranked card leaves out the step and next-visit plan the
// lead already shows (same text, or one sentence containing the other); anything
// the lead did not carry stays on the card.
const sameText = (a, b) => {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  return Boolean(x && y && (x === y || x.includes(y) || y.includes(x)));
};

export function LawnInsightCards({ insights = [], limit = 3, lead = null }) {
  const print = usePrint();
  // The browser print pass (Report Tools "Print", Cmd+P) over the live page
  // opens the expanders too, not only ?mode=pdf/static (codex P1 #5517 r1).
  const printRequested = usePrintRequested();
  const printOpen = print || printRequested;
  const top = [...insights.filter(Boolean)]
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .slice(0, limit);
  if (!top.length) return null;
  // Lead mode: a healthy report's only card is the 'overall' reassurance, which
  // the lead's headline already says, so the whole card is left out.
  if (lead && top.every((card) => card.category === 'overall')) return null;
  return (
    <Card>
      <CardTitle sub={lead ? null : 'Your technician’s key findings from today’s inspection, ranked by priority — what we found, why it matters, and the treatment plan for each.'}>{lead ? 'Priority findings' : 'Priority Findings & Action Plan'}</CardTitle>
      {/* minmax(0, 1fr) for the same reason as the diagnosis rows: an auto track
          sized to the headline's longest word + the status pill blew past the
          card on a 320px phone. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
        {top.map((card, i) => {
          const meta = statusMeta(card.status || 'tracking');
          const inLead = lead && i === 0;
          const it = inLead ? {
            ...card,
            customerAction: (lead.yourPart || []).some((task) => sameText(task, card.customerAction)) ? null : card.customerAction,
            // The lead's "Next visit" line owns the plan whenever it has one,
            // so the card never prints a second, different "Next visit".
            nextVisitPlan: (lead.next || sameText(lead.next, card.nextVisitPlan)) ? null : card.nextVisitPlan,
          } : card;
          if (lead) {
            // A finding is its headline, status and what we saw. The reason it
            // matters stays inline only for needs_attention; a step or plan the
            // lead could not carry stays visible; the rest folds into "More
            // about this" (opened in print/PDF).
            const showWhy = it.status === 'needs_attention';
            const showPlan = inLead && Boolean(it.nextVisitPlan);
            const more = [
              !showWhy && it.whyItMatters ? <InsightLine key="why" label="Why it matters" value={it.whyItMatters} size={16} /> : null,
              it.wavesAction ? <InsightLine key="did" label="What Waves did" value={it.wavesAction} size={16} /> : null,
              !showPlan && it.nextVisitPlan ? <InsightLine key="next" label="Next visit" value={it.nextVisitPlan} size={16} /> : null,
            ].filter(Boolean);
            const confidenceLabel = it.confidence && INSIGHT_CONFIDENCE[it.confidence] ? INSIGHT_CONFIDENCE[it.confidence] : null;
            return (
              <div key={i} className="lawn-glass-inner lawn-glass-accent-left" style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD, padding: '14px 16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 auto', minWidth: 0, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16.5, color: TEXT, lineHeight: 1.25 }}>{it.headline}</div>
                  <StatusPill status={it.status || 'tracking'} small />
                </div>
                <div style={{ display: 'grid', gap: 6 }}>
                  {it.whatWeSaw ? <InsightLine label="What we saw" value={it.whatWeSaw} size={16} /> : null}
                  {showWhy && it.whyItMatters ? <InsightLine label="Why it matters" value={it.whyItMatters} size={16} /> : null}
                  {it.customerAction ? <InsightLine label="Your next step" value={it.customerAction} strong size={16} /> : null}
                  {showPlan ? <InsightLine label="Next visit" value={it.nextVisitPlan} size={16} /> : null}
                </div>
                {more.length || confidenceLabel ? (
                  <details open={printOpen} style={{ marginTop: 10 }}>
                    <summary className="lawn-detail-summary" aria-label={it.headline ? `More about this: ${it.headline}` : undefined} style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, color: MUTED }}>More about this</summary>
                    <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                      {more}
                      {confidenceLabel ? <div style={{ fontSize: 14, color: MUTED, fontStyle: 'italic' }}>{confidenceLabel}</div> : null}
                    </div>
                  </details>
                ) : null}
              </div>
            );
          }
          return (
            <div key={i} className="lawn-glass-inner lawn-glass-accent-left" style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD, padding: '14px 16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 auto', minWidth: 0, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 16.5, color: TEXT, lineHeight: 1.25 }}>{it.headline}</div>
                <StatusPill status={it.status || 'tracking'} small />
              </div>
              <div style={{ display: 'grid', gap: 6 }}>
                {it.whatWeSaw ? <InsightLine label="What we saw" value={it.whatWeSaw} size={lead ? 16 : 14.5} /> : null}
                {it.whyItMatters ? <InsightLine label="Why it matters" value={it.whyItMatters} size={lead ? 16 : 14.5} /> : null}
                {it.wavesAction ? <InsightLine label="What Waves did" value={it.wavesAction} size={lead ? 16 : 14.5} /> : null}
                {it.customerAction ? <InsightLine label="Your next step" value={it.customerAction} strong size={lead ? 16 : 14.5} /> : null}
                {/* In lead mode a plan the lead could not show (filtered under the
                    banner or over its cap) prints beside the step, so the
                    report still says a follow-up is planned (codex P2 #5496 r6). */}
                {(inLead || !it.customerAction) && it.nextVisitPlan ? <InsightLine label="Next visit" value={it.nextVisitPlan} size={lead ? 16 : 14.5} /> : null}
              </div>
              {it.confidence && INSIGHT_CONFIDENCE[it.confidence] ? (
                <div style={{ marginTop: 8, fontSize: 14, color: MUTED, fontStyle: 'italic' }}>{INSIGHT_CONFIDENCE[it.confidence]}</div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function InsightLine({ label, value, strong, size = 14.5 }) {
  return (
    <div style={{ fontSize: size, lineHeight: 1.5, color: strong ? TEXT : BODY }}>
      <span style={{ fontWeight: 700, color: COLORS.glassNavy }}>{label}: </span>
      {value}
    </div>
  );
}

// ── Watering banner (GATE_LAWN_WATERING_RULE) ────────────────────────────────
// The server-built instruction for THIS visit (reportV2.banner): up to three
// finished lines with absolute clock times. Live view: once expiresAt passes
// the lines give way to a fine-print "ended" note (report links are permanent).
// Print / PDF always keeps the lines — a printed record is read later and its
// clock times stay true. No animation anywhere in this block.
const BANNER_HOLD_STATES = ['hold', 'hold_then_water_in'];
// Where the customer adds sprinkler details (the portal's property tab): the
// water block's "Add your watering schedule" link and the banner's invitation.
const IRRIGATION_SETUP_HREF = '/?tab=property';
// GATE_LAWN_REPORT_POLISH: the water card's button lands on the Irrigation section of that tab (the portal gives the
// section id="irrigation" and scrolls to it). Used only while the payload carries water.scheduleKind (the gate is live).
export const IRRIGATION_SECTION_HREF = '/?tab=property#irrigation';
// The watering note as it reads now. An open tab crosses a deadline too: re-render when the short water-in's
// deadline passes (banner.later: from then on only the long line) and again when the note ends (setTimeout's
// ceiling is ~24.8 days; a later moment re-arms on reload). Printing keeps the lines as written at the visit.
function useBannerNow(frozenBanner, printing) {
  const expiresAt = frozenBanner?.expiresAt || null;
  const laterAt = frozenBanner?.later?.at || null;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const nextMs = bannerNextChangeMs({ expiresAt, later: { at: laterAt } });
    if (nextMs == null) return undefined;
    const wait = nextMs - Date.now() + 1000;
    if (wait > 2147483647) return undefined;
    const timer = setTimeout(() => setTick((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [expiresAt, laterAt, tick]);
  return bannerAtNow(frozenBanner, Date.now(), printing);
}

function activeWateringBanner(banner, printed, hideExpired) {
  if (!banner || !hideExpired) return banner;
  const expiresMs = banner.expiresAt ? Date.parse(banner.expiresAt) : NaN;
  const ended = Array.isArray(banner.lines) && banner.lines.length > 0 && !printed && Number.isFinite(expiresMs) && Date.now() > expiresMs;
  if (!ended) return banner;
  return banner.mowHold?.line ? { ...banner, lines: [] } : null;
}

export function LawnWateringBanner({ banner: frozenBanner, style = null, setupHref = IRRIGATION_SETUP_HREF, hideExpired }) {
  const print = usePrint();
  const printing = usePrintRequested();
  const printed = print || printing;
  const banner = activeWateringBanner(useBannerNow(frozenBanner, printed), printed, hideExpired);
  const expiresMs = banner?.expiresAt ? Date.parse(banner.expiresAt) : NaN;
  const watering = !!banner && Array.isArray(banner.lines) && banner.lines.length > 0;
  // A label mow hold (banner.mowHold.line) is its own last line. It is part of
  // the visit record, so it stays after the watering note has ended.
  const mowLine = typeof banner?.mowHold?.line === 'string' && banner.mowHold.line ? banner.mowHold.line : null;
  if (!watering && !mowLine) return null;
  const [heading, ...rest] = watering ? banner.lines : [mowLine];
  const ended = watering && !printed && Number.isFinite(expiresMs) && Date.now() > expiresMs;
  const hold = watering && BANNER_HOLD_STATES.includes(banner.state);
  const mowAsBody = watering && mowLine;
  // GATE_LAWN_WATERING_FORECAST. Both lines are LIVE-VIEW additions the server
  // only sends to the live payload (never for a hold); the client also keeps
  // them off anything printed, off a banner whose note has ended, and off a
  // hold. The measured-rain note sits UNDER the instruction (never replaces
  // it: the customer may still need it) and, once it exists, supersedes the
  // forecast sentence. lawn-report-lead.js leadWords() counts exactly one of
  // the two with this same rule.
  const live = watering && !ended && !printed && !hold;
  const observedLine = live && typeof banner.observedRain?.line === 'string' && banner.observedRain.line ? banner.observedRain.line : null;
  // GATE_LAWN_WATERING_TEXT_FORECAST: a hold-then-water-in may carry a forecast
  // sentence for rain after the hold (the server freezes one only for a hold
  // with a printed end); a plain hold never shows one.
  const forecastLive = watering && !ended && !printed && banner.state !== 'hold';
  const forecastLine = forecastLive && !observedLine && typeof banner.forecastLine === 'string' && banner.forecastLine ? banner.forecastLine : null;
  // GATE_LAWN_REPORT_CLARITY: the invitation under a water-in that gives the
  // amount and no minutes (no sprinkler setup on file). Live view only, like the
  // lines above, but it also shows under a hold-then-water-in; the server only
  // sends it for a water-in.
  const setupLine = watering && !ended && !printed && typeof banner.setupLine === 'string' && banner.setupLine ? banner.setupLine : null;
  return (
    <Card className="lawn-watering-banner-card" style={{ ...(hold ? { background: COLORS.sand } : {}), ...(style || {}) }}>
      <div data-testid="lawn-watering-banner" data-state={banner.state ?? 'mow'} data-ended={ended ? 'true' : 'false'}>
        <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>
          {watering ? 'Watering after today’s visit' : 'Mowing after today’s visit'}
        </div>
        {ended ? (
          <div data-testid="lawn-watering-banner-ended" style={{ fontSize: 14, color: MUTED, lineHeight: 1.5 }}>
            This watering note was for the day of your visit.
          </div>
        ) : (
          <>
            <h2 data-testid="lawn-watering-banner-heading" style={{ fontFamily: FONTS.serif, fontSize: 21, fontWeight: 500, lineHeight: 1.25, color: TEXT, margin: 0 }}>{heading}</h2>
            {rest.map((line) => (
              <p key={line} style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '8px 0 0' }}>{line}</p>
            ))}
            {observedLine && (
              <p data-testid="lawn-watering-banner-observed" style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '8px 0 0' }}>{observedLine}</p>
            )}
            {forecastLine && (
              <p data-testid="lawn-watering-banner-forecast" style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '8px 0 0' }}>{forecastLine}</p>
            )}
            {setupLine && (
              <p data-testid="lawn-watering-banner-setup" style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '8px 0 0' }}>
                <a href={setupHref} style={{ color: COLORS.glassNavy, fontWeight: 600, textDecoration: 'underline' }}>{setupLine}</a>
              </p>
            )}
          </>
        )}
        {mowAsBody && (
          <p data-testid="lawn-watering-banner-mow" style={{ fontSize: 16, color: BODY, lineHeight: 1.5, margin: '8px 0 0' }}>{mowLine}</p>
        )}
      </div>
    </Card>
  );
}

const PLAN_CONDITION_COPY = {
  review: 'Confirm the product watering directions with your technician before applying the plan below. Any recorded restriction must also have ended; use only the plan’s listed days and watering windows.',
  hold: 'The recorded product watering restriction comes first. Use the plan below only after that restriction has ended, and only within the plan’s listed days and watering windows.',
};
// Mirror of the server's fail-closed aftercare table
// (server/services/service-report/lawn-aftercare.js aftercareVerdict): only a
// recorded instruction with verified product-instruction evidence escapes
// review, and only that can hold or credit a watering-in.
const VERIFIED_AFTERCARE_SOURCE = 'product_instruction';
function aftercareVerdict(care) {
  if (!care || typeof care !== 'object') return 'none';
  const claimed = care.waterInRequired === true || care.creditableWaterIn === true
    || care.wateringHold === true || care.needsReview === true || Boolean(care.evidenceSource);
  if (care.neutral === true && !claimed) return 'none';
  const instruction = typeof care.watering === 'string' ? care.watering.trim() : '';
  if (!instruction) return claimed ? 'review' : 'none';
  if (care.evidenceSource !== VERIFIED_AFTERCARE_SOURCE || care.needsReview === true) return 'review';
  if (care.wateringHold === true) return 'hold';
  if (care.creditableWaterIn === true) return 'credit';
  return 'none';
}
const PLAN_CREDIT_COPY = {
  run: 'Today’s treatment comes first — follow the after-visit watering note below. That watering counts as one of this week’s runs (a one-run plan is covered by it); only pick the plan back up if it called for more.',
  hold: 'Today’s treatment comes first — follow the after-visit watering note below. Beyond that one watering-in, this week’s plan stands: no extra runs.',
};

function WeekPlanCallout({ weekPlan, aftercare }) {
  if (!weekPlan?.title) return null;
  const care = aftercare || {};
  const verdict = aftercareVerdict(care);
  const canCreditWaterIn = verdict === 'credit';
  // Week membership cannot establish whether a timed restriction has ended,
  // but an explicitly historical visit cannot qualify this week's plan with
  // that old restriction. Legacy payloads without membership keep the safer
  // current-week interpretation. The note itself remains visible below.
  const aftercareAppliesToPlanWeek = weekPlan.visitInPlanWeek !== false;
  const planCondition = aftercareAppliesToPlanWeek && !(verdict === 'hold' && weekPlan.afterHold?.title) ? PLAN_CONDITION_COPY[verdict] : null;
  const visitCredit = canCreditWaterIn && weekPlan.visitInPlanWeek === true;
  const credited = visitCredit && weekPlan.prescribesRun === true && weekPlan.afterTreatment;
  // Mirror of the server's renderedWeekPlan (lawn-aftercare.js): a credited
  // water-in shows the reduced plan; a product hold shows the plan with its
  // "not before" sentence (afterHold) when the server sent one.
  const holdOverlay = !credited && aftercareAppliesToPlanWeek && verdict === 'hold' && weekPlan.afterHold?.title
    ? weekPlan.afterHold : null;
  const shown = credited ? weekPlan.afterTreatment : (holdOverlay || weekPlan);
  const planCreditState = weekPlan.prescribesRun === true ? 'run' : 'hold';

  return (
    <div className="lawn-callout-plan" data-testid="lawn-week-plan" style={{ marginTop: 12, padding: '11px 13px', background: COLORS.sand, border: `1px solid ${COLORS.glassNavy}`, borderRadius: 8, fontSize: 14.5, color: BODY, lineHeight: 1.5 }}>
      {planCondition ? (
        <div data-testid="lawn-week-plan-condition" style={{ marginBottom: 6, fontSize: 14, color: BODY }}>
          {care.watering ? <div>{care.watering}</div> : null}
          <strong>{planCondition}</strong>
        </div>
      ) : null}
      {visitCredit ? (
        <div data-testid="lawn-week-plan-aftercare-note" data-plan-credit={planCreditState} style={{ marginBottom: 6, fontSize: 14, color: MUTED }}>
          {PLAN_CREDIT_COPY[planCreditState]}
        </div>
      ) : null}
      <div data-testid="lawn-week-plan-title" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14.5, color: TEXT }}>{shown.title}</div>
      {shown.detail ? <div data-testid="lawn-week-plan-detail" style={{ marginTop: 3 }}>{shown.detail}</div> : null}
    </div>
  );
}

// ── The card's irrigation states (GATE_LAWN_REPORT_POLISH) ──────────────────────
// A: inches known. B (water.scheduleKind 'runtime_only'): a schedule is on file but weekly inches are not, so the row
// prints what IS on file and the call to action asks for the weekly inches. C: nothing on file, today's card. The
// payload carries scheduleKind only while the gate is live, so without it these print exactly what they always did.

// The Irrigation row when no irrigation inches print: the schedule on file (B), else "Not on file" (C).
function IrrigationOnFileRow({ water }) {
  const onFile = water.scheduleKind === 'runtime_only' && typeof water.scheduleText === 'string' && water.scheduleText ? water.scheduleText : null;
  return (
    <div className="lawn-fact">
      <span style={{ color: MUTED }}>Irrigation</span>
      {onFile
        ? <strong data-testid="lawn-water-schedule-on-file" style={{ textAlign: 'right', color: TEXT }}>{onFile}</strong>
        : <span style={{ textAlign: 'right', color: MUTED, fontStyle: 'italic' }}>Not on file</span>}
    </div>
  );
}

// The confidence line's override when the schedule is not usable: weekly inches missing (B), or the whole
// irrigation schedule (C), only when the rain reading is solid.
function irrigationConfidenceLabel(water, irrOnFile, hasRain) {
  if (irrOnFile || !hasRain) return null;
  return water.scheduleKind === 'runtime_only' ? POLISH_COPY.confidenceLabel : 'Irrigation not on file';
}

// A derived irrigation figure says where it came from (the server's basis line); nothing otherwise.
function WaterBasisNote({ water }) {
  if (typeof water.irrigationBasis !== 'string' || !water.irrigationBasis) return null;
  return <span data-testid="lawn-water-basis" style={{ gridColumn: '1 / -1', color: MUTED, fontSize: 14, lineHeight: 1.45 }}>{water.irrigationBasis}</span>;
}

// The call to action under the card when the irrigation figure is missing: the weekly inches when a schedule is on
// file (B), the watering schedule when nothing is (C). Keyed off the same effective irrOnFile as the row above, so a
// card showing inches never claims the schedule is missing (codex P2 r4).
// The body for state B follows what the customer gave us: watering days alone are not "minutes" (owner 2026-10-09).
function scheduleCtaBody(water) {
  return water.scheduleParts === 'days_only' ? POLISH_COPY.ctaBodyDaysOnly : POLISH_COPY.ctaBodyMinutes;
}

// The button's target: the Irrigation section while the gate is live (the payload carries scheduleKind), else as before.
function scheduleCtaHref(water, href) {
  return water.scheduleKind && href === IRRIGATION_SETUP_HREF ? IRRIGATION_SECTION_HREF : href;
}

function WaterScheduleCta({ water, irrOnFile, href }) {
  if (irrOnFile || !href) return null;
  const inches = water.scheduleKind === 'runtime_only';
  return (
    <div className="lawn-water-cta" style={{ marginTop: 14, padding: '13px 15px', background: COLORS.sand, border: `1px solid ${BORDER}`, borderRadius: 12 }}>
      <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14.5, color: TEXT }}>{inches ? POLISH_COPY.ctaTitle : 'Get a water reading built for your lawn'}</div>
      {/* Running prose is 16px (customer-surface policy); state C keeps today's 14px paragraph byte for byte. */}
      <div style={{ fontSize: inches ? 16 : 14, color: BODY, lineHeight: 1.5, margin: '4px 0 11px' }}>
        {inches
          ? scheduleCtaBody(water)
          : 'We’re estimating right now because we don’t have your watering schedule yet. Add it once and every report is tailored to exactly what your lawn gets.'}
      </div>
      <a
        data-glass-accent=""
        href={scheduleCtaHref(water, href)}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 7,
          background: COLORS.glassNavy, color: '#fff', textDecoration: 'none',
          fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14,
          padding: '11px 18px', borderRadius: 999,
        }}
      >
        {inches ? POLISH_COPY.ctaButton : 'Add your watering schedule →'}
      </a>
    </div>
  );
}

// GATE_LAWN_WATER_RAIN: once, in a rain-covered week, for a property whose rain sensor field is not true. The server
// sets water.rainSensorLine; the sentence is fixed (shared/lawn-water-rain-copy.json) and prints on the card only.
function WaterRainSensorLine({ water }) {
  if (!rainSensorLineOnCard(water)) return null;
  return <p data-testid="lawn-water-rain-sensor" style={{ margin: '10px 0 0', fontSize: 16, color: BODY, lineHeight: 1.5 }}>{RAIN_COPY.sensorLine}</p>;
}

// GATE_LAWN_REPORT_POLISH: the longer-cycles advice, one fixed sentence, once, only when the server sets
// water.longerCycles (3 or more watering days on file, no banner / weekly plan / after-visit watering note, no new sod).
function LongerCyclesLine({ water }) {
  if (water.longerCycles !== true) return null;
  return <div data-testid="lawn-water-longer-cycles" style={{ marginTop: 12, fontSize: 16, color: BODY, lineHeight: 1.5 }}>{POLISH_COPY.longerCyclesLine}</div>;
}

// Whether the card prints the server's explanation. A weekly plan on the card is the sole watering instruction; with no
// schedule on file the irrigation-flavored prose is withheld alongside the "Not on file" row. The rain card's sentences
// (water.rainCard, GATE_LAWN_WATER_RAIN) are about the week's rain and stand without a schedule.
function explanationPrinted(water, irrOnFile) {
  if (!water.explanation || weekPlanOnCard(water)) return false;
  return water.rainCard === true || irrOnFile || !/irrigat|schedul|sprinkler|total|combined/i.test(water.explanation);
}

// Where the explanation prints: 'card' (under the status line), 'details' (the lead layout folds an ordinary explanation
// into "Why this reading"), or null. The rain card's sentences (water.rainCard) are the card's main statement after a wet
// or dry week, so they stay on the card in the lead layout too.
function explanationPlace(water, irrOnFile, lead) {
  if (!explanationPrinted(water, irrOnFile)) return null;
  return lead && water.rainCard !== true ? 'details' : 'card';
}

// Running prose is 16px (customer-surface policy); the rain card's sentences are new prose, every other explanation keeps 14px.
const explanationSize = (water) => (water.rainCard === true ? 16 : 14);
const chartTransition = (instant, value) => (instant ? 'none' : value);
function useChartPrintState() {
  const print = usePrint();
  const browserPrint = usePrintRequested();
  return { print, instant: print || browserPrint };
}

// ── 3. Water This Week (stacked bar vs target band) ──────────────────────────────
function CareContainer({ embedded, children }) {
  return embedded ? <div className="lawn-weekly-care-row">{children}</div> : <Card>{children}</Card>;
}

export function hasWaterIntakeContent(water) {
  if (!water) return false;
  const known = (v) => v != null && v !== '' && Number.isFinite(Number(v));
  return known(water.rainInches) || known(water.irrigationInches) || water.scheduleOnFile === false;
}

export function WaterIntakeBar({ water = {}, irrigationHref = IRRIGATION_SETUP_HREF, aftercare = null, lead = false, coverageCardShown = false, embedded }) {
  const [barRef, mounted] = useInViewOnce(0.25);
  const print = usePrint();
  // The browser print pass (Report Tools "Print", Cmd+P) over the live page
  // opens the expanders too, not only ?mode=pdf/static (codex P1 #5517 r1).
  const printRequested = usePrintRequested();
  const printOpen = print || printRequested;
  if (!water) return null;
  // Missing readings stay missing card-wide: Number(null)/Number('') are a
  // finite 0, and a rain-unknown payload must not render a false `Rain 0"`
  // row/bar or divert the confidence tag (codex P2 r6).
  const known = (v) => v != null && v !== '' && Number.isFinite(Number(v));
  const rain = Number(water.rainInches);
  const irrigation = Number(water.irrigationInches);
  const target = Number(water.targetInches);
  const hasRain = known(water.rainInches);
  const hasIrr = known(water.irrigationInches);
  // No usable schedule on file → the server still sends irrigation as a
  // finite 0, which rendered as `Irrigation 0"` — a claim the customer didn't
  // water, not the truth that we don't know (owner 2026-08-04). Show "Not on
  // file" instead and keep the zero-width segment out of the bar/legend.
  // scheduleOnFile undefined (older cached payloads) keeps the numeric row.
  // An explicit false is AUTHORITATIVE, even over a stale positive prefs-only
  // inches value — the customer disabling their irrigation system must not be
  // reversed by leftover numbers (codex P2 r30). The r3 concern this clause
  // once served ("Not on file" beside a Total that includes those inches) is
  // closed by hasTotal requiring irrOnFile (codex P2 r9): with the schedule
  // off, the Total row is suppressed alongside the numeric irrigation row.
  const irrOnFile = water.scheduleOnFile !== false;
  // Nothing measurable → don't draw an empty chart… unless the missing
  // schedule is the reason: the add-schedule CTA + explanation must survive
  // an all-missing payload or the customer never learns how to fix it
  // (codex P2 r8).
  const hasAnyReading = hasRain || hasIrr;
  if (!hasAnyReading && water.scheduleOnFile !== false) return null;
  // The chart draws only VISIBLE readings — a not-on-file irrigation zero
  // renders as a text row, not a segment, so it must not conjure an empty
  // bar + target legend for a week with no actual water reading
  // (codex P2 r12).
  const hasVisibleReading = hasRain || (hasIrr && irrOnFile);

  // A weekly Total is only claimable when the server computed one or rain is
  // known — summing the leftovers when rain is missing would tell the
  // customer rainfall was zero rather than unavailable (codex P2 r7) — AND
  // the irrigation side is accounted for: with no schedule on file the
  // server's total is rain-only, and a "Total" beside "Not on file" would
  // read as complete weekly water (codex P2 r9).
  const hasTotal = (known(water.totalInches) || hasRain) && irrOnFile;
  const total = known(water.totalInches)
    ? Number(water.totalInches)
    : (hasRain ? rain : 0) + (hasIrr ? irrigation : 0);
  const hasTarget = known(water.targetInches);
  const status = water.status || 'unknown';
  const meta = statusMeta(status === 'unknown' ? 'tracking' : status);
  // The bar scales to what it DRAWS: the stacked visible segments count even
  // when the Total row is suppressed, or a lone rain segment clamps to a full
  // bar and misplaces the target marker (codex P2 r10).
  const stackedExtent = (hasRain ? rain : 0) + (hasIrr && irrOnFile ? irrigation : 0);
  const axisMax = Math.max(hasTotal ? total : 0, stackedExtent, hasTarget ? target : 0) * 1.25 || 2;
  const pctOf = (v) => `${clamp((v / axisMax) * 100)}%`;
  const place = explanationPlace(water, irrOnFile, lead);
  const afterNote = Boolean(aftercare && aftercare.watering);

  return (
    <CareContainer embedded={embedded}>
      <CardTitle>Water This Week</CardTitle>
      <div className="lawn-fact-list lawn-water-facts" role="group" aria-label="Weekly water readings" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 16, fontSize: 14, color: BODY, marginBottom: 16 }}>
        {hasRain ? <div className="lawn-fact"><span style={{ color: MUTED }}>Rain</span><strong style={{ color: TEXT }}>{inchLabel(rain)}</strong></div> : null}
        {hasIrr && irrOnFile ? <div className="lawn-fact"><span style={{ color: MUTED }}>Irrigation</span><strong style={{ color: TEXT }}>{inchLabel(irrigation)}</strong></div> : null}
        {/* "Not on file" keys off !irrOnFile alone — the no-schedule payload
            can carry irrigationInches: null, and gating on a finite amount
            hid the promised row exactly when the schedule was missing
            (codex P2 r24). */}
        {!irrOnFile ? <IrrigationOnFileRow water={water} /> : null}
        {hasTotal ? <div className="lawn-fact"><span style={{ color: MUTED }}>Total</span><strong style={{ color: TEXT }}>{inchLabel(total)}</strong></div> : null}
        {hasTarget ? <div className="lawn-fact"><span style={{ color: MUTED }}>Target range</span><strong style={{ color: TEXT }}>~{inchLabel(Math.max(0, target - 0.25))}–{inchLabel(target + 0.25)}/wk</strong></div> : null}
        {/* GATE_LAWN_REPORT_COPY_FIXES: one fixed sentence from the server naming where the
            target came from. Absent key (gate off, or a target with no honest source) prints nothing. */}
        {hasTarget && typeof water.targetNote === 'string' && water.targetNote.trim() ? (
          <span data-testid="lawn-water-target-note" style={{ gridColumn: '1 / -1', color: MUTED, fontSize: 14, lineHeight: 1.45 }}>{water.targetNote}</span>
        ) : null}
        <WaterBasisNote water={water} />
      </div>
      {/* Stacked bar with a target marker — segments grow on mount. Skipped
          entirely when nothing is measurable (all-missing payload kept alive
          for the CTA). */}
      {hasVisibleReading ? (
        <div ref={barRef} style={{ position: 'relative', height: 26, borderRadius: 8, background: '#F1EEE6', overflow: 'hidden' }}>
          {hasRain ? <div title="Rain" style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: mounted ? pctOf(rain) : '0%', background: COLORS.glassNavy, transition: chartTransition(printOpen, 'width 0.8s cubic-bezier(0.4,0,0.2,1)') }} /> : null}
          {hasIrr && irrOnFile ? <div title="Irrigation" style={{ position: 'absolute', left: hasRain ? (mounted ? pctOf(rain) : '0%') : 0, top: 0, bottom: 0, width: mounted ? pctOf(irrigation) : '0%', background: 'rgba(4, 57, 94, 0.35)', transition: chartTransition(printOpen, 'width 0.8s cubic-bezier(0.4,0,0.2,1) 0.1s, left 0.8s cubic-bezier(0.4,0,0.2,1)') }} /> : null}
          {hasTarget ? (
            <div style={{ position: 'absolute', left: pctOf(target), top: -3, bottom: -3, width: 3, background: TEXT, borderRadius: 2, opacity: mounted ? 1 : 0, transition: chartTransition(printOpen, 'opacity 0.4s ease 0.7s') }} title="Target" />
          ) : null}
        </div>
      ) : null}
      {hasVisibleReading ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 8, fontSize: 14, color: MUTED }}>
          {hasRain ? <Legend color={COLORS.glassNavy} label="Rain" /> : null}
          {hasIrr && irrOnFile ? <Legend color='rgba(4, 57, 94, 0.35)' label="Irrigation" /> : null}
          {hasTarget ? <Legend color={TEXT} label="Target" /> : null}
        </div>
      ) : null}
      <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <StatusPill status={status === 'unknown' ? 'tracking' : status} small />
        {/* When the rain reading is solid and only the schedule is missing,
            "Limited data this week" blamed the rain — name the actual gap.
            hasRain is a strict known() check, so a rain-unknown report keeps
            the low-confidence label warning about the rain (codex P2 r2/r6). */}
        {water.confidence ? <ConfidenceTag confidence={water.confidence} overrideLabel={irrigationConfidenceLabel(water, irrOnFile, hasRain)} /> : null}
      </div>
      {/* The server-built explanation was composed assuming the irrigation
          figure is real — with no schedule on file it can claim a schedule,
          a 0" irrigation add, or a rain-only "total", contradicting the
          "Not on file" row above (codex P2 r22). Irrigation/total-flavored
          prose is suppressed with the row; a pure rain narrative stays. */}
      {/* With a weekly plan on the card the legal-first plan is the SOLE
          watering instruction — the legacy balance explanation ("more
          irrigation time will help") can contradict a hold or a
          rain-conditional plan (codex gh-r21). */}
      {place === 'card' ? (
        <p style={{ margin: '12px 0 0', fontSize: explanationSize(water), color: BODY, lineHeight: 1.55 }}>{water.explanation}</p>
      ) : null}
      <WaterRainSensorLine water={water} />
      {water.scheduleUnconfirmed ? (
        <p data-testid="lawn-schedule-unconfirmed" style={{ margin: '10px 0 0', fontSize: 14, color: MUTED, lineHeight: 1.5 }}>
          Your address changed after your sprinkler settings were saved, so they aren’t counted here. Re-enter your zone minutes, watering days and head type (and your weekly inches, if you use them) under Irrigation in your portal to bring your irrigation figure back.
        </p>
      ) : null}
      {/* This week's watering plan (server-gated): the same decision the Monday
          email sent, so the card and the inbox never disagree. */}
      {/* Treatment aftercare outranks the weekly plan (lawn-diagnostic-plan:
          the post-application label directive wins first) — when today's
          visit carries a watering instruction, the plan is qualified as
          what to return to afterwards, never a competing instruction.
          The run credit is stated ONLY for a label-REQUIRED watering-in
          (the neutral "keep your schedule" fallback is not a watering) and
          only when this visit falls inside the snapshot's plan week — a
          reopened older report never credits a past treatment against the
          current week's runs (codex gh-r14). A HOLD plan has no run to
          cover — treatment-first still, but no "counts as a run" claim
          (codex gh-r16). */}
      <WeekPlanCallout weekPlan={water.weekPlan} aftercare={aftercare} />
      {/* Lead mode: the reading, the plan and the label note fold into one
          expander (opened in print/PDF) under the plan. The static "Coverage
          watch" callout is dropped there only when the coverage finding card
          says it; a surplus week with a dry photo read has no coverage card,
          so the callout stays as the one place that says it (Fable P2 #5517). */}
      {lead && (place === 'details' || afterNote) ? (
        <details open={printOpen} style={{ marginTop: 12 }}>
          <summary className="lawn-detail-summary" style={{ cursor: 'pointer', fontSize: 14, fontWeight: 700, color: MUTED }}>Why this reading</summary>
          {place === 'details' ? <p style={{ margin: '8px 0 0', fontSize: explanationSize(water), color: BODY, lineHeight: 1.55 }}>{water.explanation}</p> : null}
          {afterNote ? (
            <div className="lawn-callout-after" style={{ marginTop: 10, fontSize: 14.5, color: BODY, lineHeight: 1.5 }}>
              <strong style={{ color: TEXT }}>After today’s visit:</strong> {aftercare.watering}
              {aftercare.reentry ? <div style={{ marginTop: 4, fontSize: 14, color: MUTED }}>{aftercare.reentry}</div> : null}
            </div>
          ) : null}
        </details>
      ) : null}
      {/* Amount-adequate but a localized dry/uneven area → coverage, not "water more". */}
      {(!lead || !coverageCardShown) && water.coverageWatch ? (
        <div className="lawn-callout-watch" style={{ marginTop: 10, padding: '9px 12px', background: COLORS.sand, border: `1px solid ${COLORS.glassNavy}`, borderRadius: 8, fontSize: 14, color: BODY, lineHeight: 1.5 }}>
          <strong style={{ color: TEXT }}>Coverage watch:</strong> total weekly water looks adequate, but a few areas may not be getting even coverage — worth checking that your sprinklers reach those spots rather than watering the whole lawn more.
        </div>
      ) : null}
      {/* Watering after today, from the product label (or a safe default). */}
      {!lead && afterNote ? (
        <div className="lawn-callout-after" style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${BORDER}`, fontSize: 14.5, color: BODY, lineHeight: 1.5 }}>
          <strong style={{ color: TEXT }}>After today’s visit:</strong> {aftercare.watering}
          {aftercare.reentry ? <div style={{ marginTop: 4, fontSize: 14, color: MUTED }}>{aftercare.reentry}</div> : null}
        </div>
      ) : null}
      {/* No usable irrigation schedule on file → a real CTA (not a text link)
          explaining the payoff (a precise reading) and deep-linking to the portal to
          add it. Keyed off water.scheduleOnFile alone (the server treats a
          0/absent/disabled schedule as "not on file"), so a finite-zero irrigation
          with a known rain status still shows the CTA; once a real schedule is
          added, scheduleOnFile flips true and this hides. */}
      {/* Keyed off the same effective irrOnFile as the row above — a card
          showing `Irrigation 1.25"` must not also claim "we don't have your
          watering schedule yet" (codex P2 r4). */}
      <LongerCyclesLine water={water} />
      <WaterScheduleCta water={water} irrOnFile={irrOnFile} href={irrigationHref} />
    </CareContainer>
  );
}

function Legend({ color, label }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
      <span style={{ width: 10, height: 10, borderRadius: 3, background: color }} />{label}
    </span>
  );
}

function ConfidenceTag({ confidence, overrideLabel = null }) {
  const map = { high: 'Verified data', medium: 'Estimated for your area', low: 'Limited data this week' };
  return <span style={{ fontSize: 14, color: MUTED, fontStyle: 'italic' }}>{overrideLabel || map[confidence] || ''}</span>;
}

// ── 4. Rain in your area — last 7 days ───────────────────────────────────────────
// Attribution for a radar/gauge-measured week. Shown ONLY for an MRMS-sourced
// series: NOAA's gauge-corrected radar resolves rain at the property rather
// than at a city cell, but a summer cell can still drop an inch more on one
// yard than the next — measured 2026-08-01 against a volunteer rain gauge a
// few miles from one SWFL property, where the week's totals differed by ~2".
// The customer is told where the number comes from and that their own yard can
// differ, instead of a bare figure implying gauge-in-the-lawn precision.
function measuredSourceNote(source) {
  if (!source || !String(source).startsWith('mrms')) return null;
  return 'Based on NOAA radar and rain-gauge data — local totals may vary.';
}

export function RainLast7DaysChart({ days = [], confidence = null, source = null, embedded }) {
  const { instant } = useChartPrintState();
  const [chartRef, mounted] = useInViewOnce(0.25);
  const [active, setActive] = useState(null);
  const data = (days || []).filter((d) => d && Number.isFinite(Number(d.in)));
  if (!data.length) return null;
  const max = Math.max(0.25, ...data.map((d) => Number(d.in)));
  return (
    <CareContainer embedded={embedded}>
      <CardTitle sub="Why we’re talking about watering. Tap a bar for the day’s total.">Rain in Your Area — Last 7 Days</CardTitle>
      <div ref={chartRef} style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 116, marginTop: 4 }}>
        {data.map((d, i) => {
          const v = Number(d.in);
          const h = Math.round((v / max) * 74);
          const on = active === i;
          return (
            <div
              key={i}
              role="button"
              tabIndex={0}
              aria-pressed={on}
              aria-label={`${d.d}: ${inchLabel(v) || '0"'} of rain`}
              onMouseEnter={() => setActive(i)} onMouseLeave={() => setActive(null)} onClick={() => setActive((a) => (a === i ? null : i))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setActive((a) => (a === i ? null : i));
                }
              }}
              style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, cursor: 'pointer' }}
            >
              <div style={{ fontSize: 14, color: on ? TEXT : MUTED, fontWeight: on ? 700 : 400 }}>{(on || v) ? inchLabel(v) || '0"' : ''}</div>
              <div style={{
                width: '100%', maxWidth: 26, height: Math.max(2, mounted ? h : 0),
                background: v ? (on ? COLORS.glassNavy : COLORS.glassNavy) : BORDER, borderRadius: 4,
                transition: chartTransition(instant, `height 0.7s cubic-bezier(0.4,0,0.2,1) ${i * 45}ms, background 0.15s ease`),
              }} />
              <div style={{ fontSize: 14, color: on ? TEXT : MUTED, fontWeight: on ? 700 : 400 }}>{d.d}</div>
            </div>
          );
        })}
      </div>
      {/* City-collective fallback week (a single-cell model spike was smoothed out) →
          be honest that this is an area estimate, not a precise per-address reading. */}
      {confidence === 'low' ? (
        <div style={{ marginTop: 10 }}><ConfidenceTag confidence="low" /></div>
      ) : null}
      {measuredSourceNote(source) ? (
        <div style={{ marginTop: 10, fontSize: 14, color: MUTED, fontStyle: 'italic' }}>
          {measuredSourceNote(source)}
        </div>
      ) : null}
    </CareContainer>
  );
}

export function hasMowingContent(mowing) {
  if (!mowing) return false;
  const measured = mowing.measuredHeightInches == null ? NaN : Number(mowing.measuredHeightInches);
  const hasGauge = Number.isFinite(measured) && Number.isFinite(Number(mowing.idealMinInches)) && Number.isFinite(Number(mowing.idealMaxInches));
  return hasGauge || Boolean(mowing.photoUrl);
}

// ── 5. Mowing height gauge ───────────────────────────────────────────────────────
export function MowingHeightGauge({ mowing = {}, embedded }) {
  if (!mowing) return null; // explicit null bypasses the default — e.g. no turf reading this visit
  // Photo-only rows send measuredHeightInches: null — guard the null BEFORE Number()
  // (Number(null) === 0 would otherwise render a false 0-inch / "too short" gauge).
  const measured = mowing.measuredHeightInches == null ? NaN : Number(mowing.measuredHeightInches);
  const lo = Number(mowing.idealMinInches);
  const hi = Number(mowing.idealMaxInches);
  const hasGauge = Number.isFinite(measured) && Number.isFinite(lo) && Number.isFinite(hi);
  const photoUrl = mowing.photoUrl || null;
  // Nothing to show this visit — no numeric reading and no on-site lawn-length photo.
  if (!hasGauge && !photoUrl) return null;
  const axisMin = 0;
  const axisMax = hasGauge ? Math.max(hi + 1, measured + 0.5) : 0;
  const pct = (v) => `${clamp(((v - axisMin) / (axisMax - axisMin)) * 100)}%`;
  const status = hasGauge ? (mowing.status || (measured < lo ? 'too_short' : measured > hi ? 'too_tall' : 'ideal')) : null;
  return (
    <CareContainer embedded={embedded}>
      <CardTitle>Mowing Height</CardTitle>
      {hasGauge ? (
        <>
          <div className="lawn-fact-list lawn-mowing-facts" role="group" aria-label="Mowing height readings" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 16, fontSize: 14, color: BODY, marginBottom: 16 }}>
            <div className="lawn-fact"><span style={{ color: MUTED }}>Measured</span><strong style={{ color: TEXT }}>{inchLabel(measured)}</strong></div>
            <div className="lawn-fact"><span style={{ color: MUTED }}>Ideal range</span><strong style={{ color: TEXT }}>{inchLabel(lo)}–{inchLabel(hi)}</strong></div>
          </div>
          <div style={{ position: 'relative', height: 34 }}>
            <div style={{ position: 'absolute', left: 0, right: 0, top: 13, height: 8, borderRadius: 6, background: '#F1EEE6' }} />
            {/* ideal band */}
            <div style={{ position: 'absolute', left: pct(lo), width: `calc(${pct(hi)} - ${pct(lo)})`, top: 13, height: 8, borderRadius: 6, background: 'rgba(4, 57, 94, 0.10)', border: `1px solid ${COLORS.glassNavy}` }} />
            {/* measured marker */}
            <div style={{ position: 'absolute', left: pct(measured), top: 4, transform: 'translateX(-50%)', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
              <div style={{ width: 3, height: 26, background: statusMeta(status).color, borderRadius: 2 }} />
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, color: MUTED, marginTop: 4 }}>
            <span>Too short</span><span>Ideal</span><span>Too tall</span>
          </div>
          <div style={{ marginTop: 12 }}><StatusPill status={status} small /></div>
        </>
      ) : null}
      {photoUrl ? (
        <figure style={{ margin: hasGauge ? '16px 0 0' : 0 }}>
          {/* Eager: presigned URL — see LawnPhotoStrip. */}
          <img src={photoUrl} alt="On-site lawn length"
            style={{ width: '100%', borderRadius: 10, display: 'block', border: `1px solid ${'rgba(4, 57, 94, 0.10)'}` }} />
          <figcaption style={{ marginTop: 6, fontSize: 14, color: MUTED }}>On-site lawn length</figcaption>
        </figure>
      ) : null}
      {mowing.recommendation ? (
        <p className="sr-v2-body" style={{ margin: '12px 0 0', fontSize: FS.bodyLg, color: BODY, lineHeight: LH.body }}>{mowing.recommendation}</p>
      ) : null}
    </CareContainer>
  );
}

// ── 5b. What Waves did today (solutions / products applied) ──────────────────────
// Product dots are list bullets, not statuses — one navy family (owner
// 2026-07-21); red stays reserved for needs-attention chrome only.
const KIND_DOT = {
  fungicide: COLORS.glassNavy, herbicide: COLORS.glassNavy, pre_emergent: COLORS.glassNavy,
  insecticide: COLORS.glassNavy, fertilizer: COLORS.glassNavy, supplement: COLORS.glassNavy, other: COLORS.grayMid,
};

export function LawnTreatmentCard({ treatment = {} }) {
  const products = Array.isArray(treatment.products) ? treatment.products : [];
  const focus = Array.isArray(treatment.focus) ? treatment.focus : [];
  if (!products.length && !focus.length) return null;
  return (
    <Card>
      <CardTitle sub="The treatment and products applied on this visit.">What Waves did today</CardTitle>
      {focus.length ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: products.length ? 14 : 0 }}>
          {focus.map((f, i) => (
            <span key={i} style={{ padding: '5px 11px', borderRadius: 999, background: TAN, border: `1px solid ${BORDER}`, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14.5, color: TEXT }}>{f}</span>
          ))}
        </div>
      ) : null}
      {products.length ? (
        <div style={{ display: 'grid', gap: 10 }}>
          {products.map((p, i) => (
            <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', border: `1px solid ${BORDER}`, borderRadius: 10, padding: '11px 13px', background: CARD }}>
              <span style={{ width: 9, height: 9, borderRadius: 999, background: KIND_DOT[p.kind] || COLORS.grayMid, flex: 'none', marginTop: 6 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14.5, color: TEXT }}>
                  {p.name}
                  {p.activeIngredient ? <span style={{ fontWeight: 500, color: MUTED, fontSize: 14.5 }}> · {p.activeIngredient}</span> : null}
                </div>
                {p.whatItDoes ? <div style={{ fontSize: 14.5, color: BODY, lineHeight: 1.5, marginTop: 2 }}>{p.whatItDoes}</div> : null}
                {(p.targets && p.targets.length) || p.area ? (
                  <div style={{ fontSize: 14, color: MUTED, marginTop: 4 }}>
                    {p.targets && p.targets.length ? `Targets: ${p.targets.join(', ')}` : ''}
                    {p.targets && p.targets.length && p.area ? ' · ' : ''}
                    {p.area ? `Area: ${p.area}` : ''}
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

// ── 5c. Visit timeline (visual, animated) ────────────────────────────────────────
// Crafted inline-SVG glyphs for the event rows (replaces emoji — glass language,
// thin white strokes on the status disc).
function TimelineGlyph({ type }) {
  const stroke = { fill: 'none', stroke: '#fff', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
  const kind = /en_route/.test(type) ? 'route'
    : /on_site|arrived/.test(type) ? 'pin'
    : /completed|reviewed/.test(type) ? 'check'
    : /inspection/.test(type) ? 'scan'
    : /service_started/.test(type) ? 'leaf'
    : /report/.test(type) ? 'doc' : 'dot';
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" style={{ display: 'block' }}>
      {kind === 'route' && <path d="M2 7 h8 M7 3.5 L10.5 7 L7 10.5" {...stroke} />}
      {kind === 'pin' && <><path d="M7 12.5 C7 12.5 2.8 8.6 2.8 5.8 A4.2 4.2 0 1 1 11.2 5.8 C11.2 8.6 7 12.5 7 12.5 Z" {...stroke} /><circle cx="7" cy="5.8" r="1.4" {...stroke} /></>}
      {kind === 'check' && <path d="M2.8 7.4 L5.8 10.2 L11.2 3.8" {...stroke} />}
      {kind === 'scan' && <><circle cx="6" cy="6" r="3.4" {...stroke} /><path d="M8.6 8.6 L11.6 11.6" {...stroke} /></>}
      {kind === 'leaf' && <path d="M7 12 C3 9 3.4 4 11 2.4 C11.4 9 9 11 7 12 Z M7 12 C7 9 8 6.4 9.8 4.6" {...stroke} />}
      {kind === 'doc' && <><rect x="3.4" y="2" width="7.2" height="10" rx="1.2" {...stroke} /><path d="M5.4 5 h3.2 M5.4 7.4 h3.2" {...stroke} /></>}
      {kind === 'dot' && <circle cx="7" cy="7" r="2" fill="#fff" />}
    </svg>
  );
}

export function LawnVisitTimeline({ timeline = {} }) {
  const mounted = useMounted();
  const events = timeline && Array.isArray(timeline.events) ? timeline.events.filter(Boolean) : [];
  // Honor the admin timeline config like the standard layout's
  // ServiceTimelineSection does — the server still ships populated events[]
  // when the config disables the timeline; `enabled` carries the gate.
  if (timeline?.enabled === false) return null;
  if (!events.length) return null;
  return (
    <Card>
      <CardTitle sub={timeline.intro || 'How today’s visit went, step by step.'}>{timeline.title || 'Visit Timeline'}</CardTitle>
      <div style={{ position: 'relative' }}>
        {events.map((e, i) => {
          const desc = e.customerVisibleDescription || e.customerDescription || '';
          const isLast = i === events.length - 1;
          return (
            <div
              key={e.id || i}
              style={{
                display: 'flex', gap: 14, position: 'relative', paddingBottom: isLast ? 0 : 20,
                opacity: mounted ? 1 : 0, transform: mounted ? 'none' : 'translateY(6px)',
                transition: `opacity 0.45s ease ${i * 90}ms, transform 0.45s ease ${i * 90}ms`,
              }}
            >
              {!isLast ? <span style={{ position: 'absolute', left: 13, top: 28, bottom: 0, width: 2, background: BORDER }} /> : null}
              <span style={{ flex: 'none', width: 28, height: 28, borderRadius: 999, background: COLORS.glassNavy, color: '#fff', display: 'grid', placeItems: 'center', fontSize: 14, fontWeight: 700, zIndex: 1 }}>
                <TimelineGlyph type={e.type || ''} />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                  <span style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14.5, color: TEXT }}>{e.label}</span>
                  {e.displayTime ? <span style={{ fontFamily: FONTS.mono, fontSize: 14.5, color: MUTED, flex: 'none' }}>{e.displayTime}</span> : null}
                </div>
                {desc ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.45, marginTop: 2 }}>{desc}</div> : null}
              </div>
            </div>
          );
        })}
      </div>
      {timeline.footnote || timeline.disclaimer ? (
        <div style={{ fontSize: 14, color: MUTED, marginTop: 12, lineHeight: 1.45 }}>{timeline.footnote || timeline.disclaimer}</div>
      ) : null}
    </Card>
  );
}

// Score badge overlaid on a corner of the comparison image.
function ScoreBadge({ score, side }) {
  if (!Number.isFinite(toScore(score))) return null;
  return (
    <div className="lawn-photo-score" style={{
      position: 'absolute', bottom: 10, [side]: 10, zIndex: 3,
      background: 'rgba(4,57,94,0.86)', color: '#fff', borderRadius: 999, padding: '3px 10px',
      fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, lineHeight: 1,
    }}>{Math.round(toScore(score))}</div>
  );
}
function CornerLabel({ text, side }) {
  return (
    <div style={{
      position: 'absolute', top: 10, [side]: 10, zIndex: 3, boxSizing: 'border-box',
      background: 'rgba(0,0,0,0.56)', color: '#fff', borderRadius: 6, padding: '3px 8px',
      fontSize: 14, fontWeight: 600, lineHeight: 1.25, maxWidth: 'calc(50% - 18px)',
      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    }}>{text}</div>
  );
}

// Same-lawn BEFORE/AFTER wipe slider — drag the divider to reveal the first vs the
// latest treatment of the same lawn (with each photo's score). One image slides into
function ProgressionMetaFooter({ view, print }) {
  const showMetaRow = !print && Boolean(view.before.timeEt || view.before.lightLabel || view.after.timeEt || view.after.lightLabel);
  const delta = Math.round(toScore(view.after.score)) - Math.round(toScore(view.before.score));
  return (
    <>
      {showMetaRow ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6, marginTop: 8, fontSize: 14, color: MUTED }}>
          <span>Left: {formatFrameMeta(view.before, true)}</span>
          <span>Right: {formatFrameMeta(view.after, true)}</span>
        </div>
      ) : null}
      {Number.isFinite(delta) && delta !== 0 ? (
        <div style={{ marginTop: 12, fontSize: 14.5, color: BODY }}>
          <strong style={{ color: COLORS.glassNavy }}>{delta > 0 ? '+' : ''}{delta} points</strong> overall since {view.activeIdx === 0 ? 'your first assessment' : (view.before.label || 'that visit')}.
        </div>
      ) : null}
    </>
  );
}

// Transient browser print lifecycle: switches synchronously on beforeprint so
// the printed snapshot uses untouched originals, then restores the slider on afterprint.
function useActiveBrowserPrint() {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onBefore = () => flushSync(() => setPrinting(true));
    const onAfter = () => setPrinting(false);
    const mql = window.matchMedia?.('print');
    const onMedia = (e) => setPrinting(Boolean(e.matches));
    window.addEventListener('beforeprint', onBefore);
    window.addEventListener('afterprint', onAfter);
    mql?.addEventListener?.('change', onMedia);
    return () => {
      window.removeEventListener('beforeprint', onBefore);
      window.removeEventListener('afterprint', onAfter);
      mql?.removeEventListener?.('change', onMedia);
    };
  }, []);
  return printing;
}

function ProgressionSliderOverlay({ pos, interacted }) {
  return (
    <>
      <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${pos}%`, width: 2, background: '#fff', boxShadow: '0 0 4px rgba(0,0,0,0.5)', zIndex: 4 }} />
      <div
        data-testid="lawn-slider-handle"
        aria-hidden="true"
        style={{
          position: 'absolute', top: '50%', left: `${pos}%`, transform: 'translate(-50%,-50%)', zIndex: 5,
          minWidth: 44, height: 44, padding: '0 10px', borderRadius: 999,
          background: '#fff', border: `2px solid ${COLORS.glassNavy}`,
          boxShadow: '0 2px 10px rgba(4,57,94,0.34)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
          color: COLORS.glassNavy, fontSize: 16, fontWeight: 700, pointerEvents: 'none',
        }}
      >
        <span>‹</span>
        <span style={{ width: 2, height: 14, borderRadius: 1, background: 'rgba(4,57,94,0.3)' }} />
        <span>›</span>
      </div>
      {!interacted ? (
        <div
          data-testid="lawn-slider-hint"
          aria-hidden="true"
          style={{
            position: 'absolute', bottom: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 5,
            background: 'rgba(4,57,94,0.84)', color: '#fff', borderRadius: 999,
            padding: '4px 12px', fontSize: 14, fontWeight: 600, lineHeight: 1.2,
            whiteSpace: 'nowrap', pointerEvents: 'none',
          }}
        >
          Drag to compare
        </div>
      ) : null}
    </>
  );
}

// the other. In print it falls back to a side-by-side pair (no drag in a PDF).
export function LawnProgressionSlider({ frames = [], note = null }) {
  const printStatic = usePrint();
  const printActive = useActiveBrowserPrint();
  const print = printStatic || printActive;
  const [pos, setPos] = useState(50);
  const [interacted, setInteracted] = useState(false);
  const [selectedBeforeIdx, setSelectedBeforeIdx] = useState(null);
  const [showLightMatched, setShowLightMatched] = useState(true);
  useEffect(() => { setSelectedBeforeIdx(null); setInteracted(false); }, [frames]);
  const ref = useRef(null);
  const dragging = useRef(false);
  const pendingPos = useRef(50);
  const rafId = useRef(0);
  useEffect(() => () => cancelAnimationFrame(rafId.current), []);

  const view = resolveProgressionSelection(frames, { selectedBeforeIdx, showLightMatched, print });
  if (!view) return null;
  const beforeTag = view.activeIdx === 0 ? 'First visit' : 'Earlier visit';

  const setFromX = (clientX) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    pendingPos.current = Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100));
    if (!rafId.current) {
      rafId.current = requestAnimationFrame(() => {
        rafId.current = 0;
        setPos(pendingPos.current);
      });
    }
  };
  const onDown = (e) => { dragging.current = true; setInteracted(true); try { ref.current.setPointerCapture(e.pointerId); } catch (err) { /* noop */ } setFromX(e.clientX); };
  const onMove = (e) => { if (dragging.current) setFromX(e.clientX); };
  const onUp = () => { dragging.current = false; };
  const onKeyDown = (e) => {
    const map = { ArrowLeft: -5, ArrowRight: 5 };
    if (e.key in map) { e.preventDefault(); setInteracted(true); setPos((p) => Math.max(0, Math.min(100, p + map[e.key]))); }
    else if (e.key === 'Home') { e.preventDefault(); setInteracted(true); setPos(0); }
    else if (e.key === 'End') { e.preventDefault(); setInteracted(true); setPos(100); }
  };

  return (
    <Card>
      <CardTitle sub={print ? 'The first and latest look at the same lawn.' : 'Drag the slider to compare your lawn across visits.'}>Your progress</CardTitle>

      {!print ? (
        <LawnSliderControls
          priors={view.priors}
          activeIdx={view.activeIdx}
          onSelectIdx={setSelectedBeforeIdx}
          formatLabel={(frame, idx) => (idx === 0 ? `Visit 1${frame.label ? ` · ${frame.label}` : ''}` : (frame.label || `Visit ${idx + 1}`))}
          hasLightMatch={view.hasLightMatch}
          showLightMatched={showLightMatched}
          onToggleLightMatch={() => setShowLightMatched((v) => !v)}
          accentColor={COLORS.glassNavy}
          borderColor={BORDER}
          textColor={TEXT}
          mutedColor={MUTED}
          showPrefix
        />
      ) : null}

      {print ? (
        <div className="report-template-stack report-template-photos" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          {[['First visit', view.before], ['Now', view.after]].map(([lbl, f], i) => (
            <figure key={i} style={{ margin: 0, position: 'relative' }}>
              <img src={f.originalUrl || f.url} alt={lbl} style={{ width: '100%', height: 180, objectFit: 'cover', borderRadius: 10, border: `1px solid ${BORDER}`, display: 'block' }} />
              <figcaption style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, color: MUTED, marginTop: 6 }}>
                <span>{lbl}{f.label ? ` · ${f.label}` : ''}</span>
                {Number.isFinite(toScore(f.score)) ? <span style={{ fontWeight: 700, color: statusMeta(scoreStatus(f.score)).color }}>{Math.round(toScore(f.score))}</span> : null}
              </figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <div
          ref={ref}
          role="slider"
          tabIndex={0}
          aria-label="Earlier visit vs now photo comparison divider"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pos)}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onPointerLeave={onUp}
          onKeyDown={onKeyDown}
          /* touchAction pan-y (not none): keeps vertical page scroll on phones */
          style={{ position: 'relative', width: '100%', aspectRatio: '4 / 3', minHeight: 240, maxHeight: 420, borderRadius: 12, overflow: 'hidden', border: `1px solid ${BORDER}`, cursor: 'ew-resize', touchAction: 'pan-y', userSelect: 'none' }}
        >
          <img src={view.afterSrc} alt="Now" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
          <img src={view.beforeSrc} alt={beforeTag} draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', clipPath: `inset(0 ${100 - pos}% 0 0)` }} />

          <CornerLabel text={view.before.label || beforeTag} side="left" />
          <CornerLabel text={view.after.label || 'Now'} side="right" />
          <ScoreBadge score={view.before.score} side="left" />
          <ScoreBadge score={view.after.score} side="right" />

          <ProgressionSliderOverlay pos={pos} interacted={interacted} />
        </div>
      )}

      <ProgressionMetaFooter view={view} print={print} />
      {note ? (
        <div style={{ marginTop: 10, padding: '9px 12px', background: COLORS.sand, border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 14, color: BODY, lineHeight: 1.5 }}>{note}</div>
      ) : null}
    </Card>
  );
}

// ── 6. Trends across visits ──────────────────────────────────────────────────────
// Reusable line chart. points = [{ label, value }]. Needs 2+ scored points to draw
// (a single visit has no trend — matches V1, which hides the trend until 2+ visits).
export function LawnTrendChart({ title, sub, points = [], domain, unit = '', accent = COLORS.glassNavy, zeroLine = false, band = null, compact = false, footnote = null, explanation = null }) {
  const { print, instant } = useChartPrintState();
  const [chartRef, mounted] = useInViewOnce(0.25);
  const [active, setActive] = useState(null);
  const gidRef = useRef(`lg-${Math.random().toString(36).slice(2)}`);
  const pts = (points || []).map((p) => ({ label: p.label, value: toScore(p.value) }))
    .filter((p) => Number.isFinite(p.value));
  if (pts.length < 2) return null;

  const W = 300;
  const H = compact ? 96 : 132;
  const padX = 12;
  const padTop = 16;
  const padBottom = 22;
  const vals = pts.map((p) => p.value);
  let lo = domain ? domain[0] : Math.min(...vals);
  let hi = domain ? domain[1] : Math.max(...vals);
  if (zeroLine) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (lo === hi) { lo -= 1; hi += 1; }
  if (!domain) { const pad = (hi - lo) * 0.18 || 1; lo -= pad; hi += pad; }

  const x = (i) => padX + (i * (W - 2 * padX)) / (pts.length - 1);
  const y = (v) => padTop + (1 - (v - lo) / (hi - lo)) * (H - padTop - padBottom);
  const fmt = (v) => `${Number.isInteger(v) ? v : Number(v.toFixed(2))}${unit}`;
  const last = pts[pts.length - 1];
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const baseY = H - padBottom;
  const area = `${line} L${x(pts.length - 1).toFixed(1)},${baseY} L${x(0).toFixed(1)},${baseY} Z`;
  const gid = gidRef.current;
  const activePt = active != null ? pts[active] : null;
  const labelX = (i) => Math.max(padX + 14, Math.min(W - padX - 14, x(i)));

  return (
    <Card style={compact ? { marginBottom: 0, padding: 16 } : undefined}>
      <CardTitle sub={compact ? undefined : sub}>{title}</CardTitle>
      {compact ? <div style={{ fontSize: 14, color: MUTED, marginTop: -8, marginBottom: 8 }}>{sub}</div> : null}
      {/* role="group", NOT "img": an img role makes every descendant
          presentational, which would strip the keyboard-focusable point
          buttons back out of the accessibility tree (codex P2 #2824 r2). */}
      <svg ref={chartRef} viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="group" aria-label={`${title} trend`} onMouseLeave={() => setActive(null)} style={{ touchAction: 'pan-y' }}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={accent} stopOpacity="0.28" />
            <stop offset="100%" stopColor={accent} stopOpacity="0" />
          </linearGradient>
        </defs>
        {band && Number.isFinite(band[0]) && Number.isFinite(band[1]) ? (
          <rect x={padX} y={y(Math.min(band[1], hi))} width={W - 2 * padX}
                height={Math.max(0, y(Math.max(band[0], lo)) - y(Math.min(band[1], hi)))}
                fill={'rgba(4, 57, 94, 0.10)'} opacity="0.7" />
        ) : null}
        {zeroLine ? <line x1={padX} x2={W - padX} y1={y(0)} y2={y(0)} stroke={BORDER} strokeDasharray="3 3" /> : null}
        {/* gradient area fades in; line draws on mount */}
        <path d={area} fill={`url(#${gid})`} opacity={mounted ? 1 : 0} style={{ transition: chartTransition(instant, 'opacity 0.6s ease 0.25s') }} />
        <path
          d={line} fill="none" stroke={accent} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
          pathLength="1" strokeDasharray="1" strokeDashoffset={mounted ? 0 : 1}
          style={{ transition: chartTransition(instant, 'stroke-dashoffset 1s cubic-bezier(0.4,0,0.2,1)') }}
        />
        {active != null ? <line x1={x(active)} x2={x(active)} y1={padTop - 4} y2={baseY} stroke={accent} strokeOpacity="0.3" strokeDasharray="3 3" /> : null}
        {pts.map((p, i) => (
          <g key={i}>
            <circle
              cx={x(i)} cy={y(p.value)} r={active === i ? 6 : (i === pts.length - 1 ? 4.5 : 3)}
              fill={active === i || i === pts.length - 1 ? accent : CARD} stroke={accent} strokeWidth="2"
              style={{ transition: 'r 0.15s ease' }}
            />
            {/* generous transparent hit target for hover/tap/keyboard */}
            <circle cx={x(i)} cy={y(p.value)} r="13" fill="transparent" style={{ cursor: 'pointer' }}
              role="button" tabIndex={0} aria-label={`${p.label}: ${fmt(p.value)}`}
              onMouseEnter={() => setActive(i)} onClick={() => setActive((a) => (a === i ? null : i))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setActive((a) => (a === i ? null : i));
                }
              }} />
          </g>
        ))}
        {activePt ? (
          <text x={labelX(active)} y={y(activePt.value) - 11} textAnchor="middle" style={{ fontFamily: FONTS.heading, fontWeight: 700, fill: accent }} fontSize="14">{fmt(activePt.value)}</text>
        ) : (
          <text x={x(pts.length - 1)} y={y(last.value) - 9} textAnchor="end" style={{ fontFamily: FONTS.heading, fontWeight: 700, fill: accent }} fontSize="14">{fmt(last.value)}</text>
        )}
        {pts.map((p, i) => (
          <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'} style={{ fontFamily: FONTS.body, fill: active === i ? TEXT : MUTED, fontWeight: active === i ? 700 : 400 }} fontSize="14">{p.label}</text>
        ))}
      </svg>
      {explanation && <details open={print || undefined} style={{ marginTop: 12, fontSize: 16, color: BODY, lineHeight: 1.5 }}>
        <summary className="lawn-detail-summary" aria-label={`What this means: ${title}`} style={{ cursor: 'pointer', fontSize: 14 }}>What this means</summary>
        <p className="sr-v2-body" style={{ margin: '8px 0' }}>{explanation}</p>
        <p className="sr-v2-body" style={{ margin: '8px 0' }}>Latest reading: {fmt(last.value)}. Previous reading: {fmt(pts[pts.length - 2].value)}.</p>
      </details>}
      {footnote ? (
        <div style={{ marginTop: 8, padding: '8px 11px', background: COLORS.sand, border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 14.5, color: BODY, lineHeight: 1.5 }}>{footnote}</div>
      ) : null}
    </Card>
  );
}

// Picks an accent color for a trend's latest point so the line reads at a glance.
function scoreAccent(v) { return statusMeta(scoreStatus(v)).color; }
function bandAccent(v, lo, hi) { return v >= lo && v <= hi ? COLORS.glassNavy : COLORS.glassNavy; }
function gapAccent(v) { return Math.abs(Number(v)) <= 0.25 ? COLORS.glassNavy : COLORS.glassNavy; }
const lastVal = (pts = []) => { const f = [...pts].reverse().find((p) => Number.isFinite(toScore(p.value))); return f ? toScore(f.value) : NaN; };

export function LawnTrends({ trends = {}, baselineScore = null, hasNextVisit = false }) {
  const { overall, waterGap, mowing, weed, stress, coverage, color, seasonalNote } = trends;
  // The server emits [null, null] when no ideal band is known for the grass —
  // a destructure default only covers undefined, so [null, null] used to ride
  // through bandAccent (v >= null && v <= null → false) and paint a false
  // orange "off-target" accent with no band drawn. Unknown band → neutral
  // accent, no band overlay, honest subtitle.
  const rawBand = Array.isArray(trends.mowingBand) ? trends.mowingBand : [3.5, 4.0];
  // null-check BEFORE Number(): Number(null) === 0 is finite — the exact trap
  // that produced the false accent in the first place
  const mowingBand = (rawBand[0] != null && rawBand[1] != null
    && Number.isFinite(Number(rawBand[0])) && Number.isFinite(Number(rawBand[1]))) ? rawBand : null;
  const hasOverall = (overall || []).filter((p) => Number.isFinite(toScore(p.value))).length >= 2;
  const minis = [
    waterGap && { key: 'water', title: 'Water Gap', explanation: 'This compares recorded water with the weekly target. Zero is on target; negative values indicate a shortfall and positive values indicate a surplus.', sub: 'vs. weekly target', points: waterGap, unit: '"', zeroLine: true, accent: gapAccent(lastVal(waterGap)) },
    mowing && {
      key: 'mow',
      title: 'Mowing Height',
      explanation: 'These are the lawn-length readings recorded during service. Compare them with the ideal band for your grass variety.',
      sub: mowingBand ? 'vs. ideal band' : 'recent readings',
      points: mowing,
      unit: '"',
      band: mowingBand || undefined,
      // COLORS.blue does not exist in theme-brand (codex P2) — unknown band
      // takes the neutral slate used for 'tracking' states
      accent: mowingBand ? bandAccent(lastVal(mowing), mowingBand[0], mowingBand[1]) : COLORS.grayMid,
    },
    weed && { key: 'weed', title: 'Weed control', explanation: 'This score tracks how clear the lawn is of weeds. A rising score means less visible weed coverage.', points: weed, domain: [0, 100], accent: scoreAccent(lastVal(weed)) },
    coverage && { key: 'cov', title: 'Turf Coverage', explanation: 'This score tracks how full and evenly covered the lawn is. A rising score means fewer bare or thin areas.', points: coverage, domain: [0, 100], accent: scoreAccent(lastVal(coverage)) },
    color && { key: 'color', title: 'Color & Vigor', explanation: 'This score tracks the lawn’s color and visible vigor. A drop can reflect seasonal changes or stress; color alone does not identify the cause.', points: color, domain: [0, 100], accent: scoreAccent(lastVal(color)) },
    stress && { key: 'stress', title: 'Stress / Damage', explanation: 'This is a condition score: a rising score means fewer visible stress or damage signs. It does not confirm a disease or insect diagnosis.', points: stress, domain: [0, 100], accent: scoreAccent(lastVal(stress)) },
  ].filter(Boolean).filter((m) => (m.points || []).filter((p) => Number.isFinite(toScore(p.value))).length >= 2);

  // First scored visit: nothing charts yet (every series needs 2+ visits — a
  // single point is not a trend), but silence read as "the charts went away"
  // (owner 2026-08-04). Tell the customer the baseline is set and trends
  // start next visit. Only with a real score — an unscored visit stays silent.
  if (!hasOverall && !minis.length) {
    // null-check BEFORE Number(): Number(null) === 0 is finite — the same
    // trap the mowing band guard above documents.
    if (baselineScore == null || baselineScore === '' || !Number.isFinite(Number(baselineScore))) return null;
    // "Starting with your next visit" only when the payload backs a real
    // next visit (the server omits snapshot.nextVisit when it can't) — a
    // one-time visit must not promise a visit that isn't scheduled
    // (codex P2 r3).
    return (
      <Card>
        <CardTitle sub="Visit-to-visit progress for your lawn.">Progress Tracking</CardTitle>
        <p style={{ margin: 0, fontSize: 14, color: BODY, lineHeight: 1.55 }}>
          Today’s visit sets your lawn’s baseline at {Math.round(Number(baselineScore))}/100.
          {hasNextVisit
            ? ' Starting with your next visit, this section will chart how your overall score, color, coverage, weeds, and stress signals move over time.'
            : ' When your lawn is next assessed, this section will chart how your overall score, color, coverage, weeds, and stress signals move over time.'}
        </p>
      </Card>
    );
  }
  return (
    <>
      {hasOverall ? (
        <LawnTrendChart title="Lawn Health Trend" explanation="This combines the recorded lawn-condition scores into an overall score out of 100. Compare changes over time alongside the individual categories below."
          points={overall} domain={[0, 100]} accent={scoreAccent(lastVal(overall))}
          footnote={seasonalNote} />
      ) : null}
      {minis.length ? (
        /* Keep one metric per row at every viewport width. */
        <div className="lawn-trend-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, marginBottom: 16 }}>
          {minis.map((m) => (
            <LawnTrendChart key={m.key} title={m.title} sub={m.sub} explanation={m.explanation} points={m.points}
              domain={m.domain} unit={m.unit} zeroLine={m.zeroLine} band={m.band} accent={m.accent} />
          ))}
        </div>
      ) : null}
    </>
  );
}
