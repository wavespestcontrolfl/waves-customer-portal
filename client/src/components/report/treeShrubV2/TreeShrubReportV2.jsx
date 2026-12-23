// Tree & Shrub Report V2 — customer-facing visual insight layer.
//
// Presentational components ONLY, driven by the `reportV2` payload key for a
// tree_shrub visit (server/services/service-report/tree-shrub-report-v2.js).
// Lightweight inline SVG/CSS — no charting dependency. Customer-surface warm
// tokens (NOT the admin monochrome). Self-contained: mirrors the lawn V2 layer's
// primitives rather than importing them, matching how pestV2 is structured.
//
// Positioning: Waves MONITORS landscape plant health and watches for issues before
// they become bigger problems. So the hero leads with what we found + a
// peace-of-mind line, then the findings, then findings organized by plant group.
//
// Honest-copy guards (presentation-side mirror of the server guards):
//   - No score, rating or grade of any kind (owner 2026-12-22).
//   - Pest/disease rows say "signals", never "infestation"/"diseased".
//   - Charts hide themselves when inputs are missing, rather than drawing empty.

import { outsideSlider } from '../../../lib/lawn-slider';
import { createContext, useContext } from 'react';
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';

export const PrintContext = createContext(false);
function usePrint() { return useContext(PrintContext); }

// ── Surface tokens (shared with the lawn/pest V2 + public estimate surface) ─────
const TEXT = 'var(--text)'; // report ink var — resolves per theme (glass navy / doc ink); was CUSTOMER_SURFACE.text (old marketing navy)
const BODY = 'var(--text)'; // prose uses the same ink as the rest of the report body
// muted was drifted gray-500 #6B7280; normalized to the portal slate-600.
const MUTED = 'var(--muted)'; // single supporting gray, matches the page
const BORDER = CUSTOMER_SURFACE.border;
const CARD = COLORS.white;
const TAN = '#F2EEE0';

// ── Status system — one vocabulary for the insight cards + plant groups. Customer-safe words only. ───────────────────────
export const STATUS = {
  strong: { label: 'Strong', color: COLORS.glassNavy },
  healthy: { label: 'Healthy', color: COLORS.glassNavy },
  good: { label: 'Good', color: COLORS.glassNavy },
  stable: { label: 'Stable', color: COLORS.glassNavy },
  // Navy accents (#2930 owner ruling: one accent family) + one-word labels
  // (owner 2026-07-21 round 2) — both rulings merged here.
  watch: { label: 'Watch', color: COLORS.glassNavy },
  needs_attention: { label: 'Attention', color: COLORS.red },
  urgent: { label: 'Urgent', color: COLORS.red },
  tracking: { label: 'Tracking', color: COLORS.grayMid },
};
export function statusMeta(key) { return STATUS[key] || STATUS.tracking; }

// ── Primitives ──────────────────────────────────────────────────────────────────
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

function Card({ children, style }) {
  // data-glass is inert without html[data-glass-theme] (set unconditionally on
  // the live report view) — glass-theme.css supplies all material.
  return (
    <section data-glass="card" style={{ background: CARD, border: `1px solid ${BORDER}`, borderRadius: 16, padding: 24, marginBottom: 20, ...style }}>
      {children}
    </section>
  );
}
function CardTitle({ children, sub }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <h2 style={{ fontFamily: FONTS.serif, fontSize: 21, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: 0 }}>{children}</h2>
      {sub ? <div style={{ fontSize: 14, color: MUTED, marginTop: 3 }}>{sub}</div> : null}
    </div>
  );
}
function InsightLine({ label, value, strong }) {
  return (
    <div style={{ fontSize: 16, lineHeight: 1.5, color: strong ? TEXT : BODY }}>
      <span style={{ fontWeight: 700, color: COLORS.glassNavy }}>{label}: </span>
      {value}
    </div>
  );
}
function KeyLine({ label, value, dot }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <span style={{ width: 9, height: 9, borderRadius: 999, background: dot, flex: 'none', marginTop: 6 }} />
      <div>
        <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.06em', color: MUTED, fontWeight: 700 }}>{label}</div>
        <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5 }}>{value}</div>
      </div>
    </div>
  );
}

// GATE_TS_TECH_PARAGRAPH: the technician's paragraph, written once at completion
// and frozen server-side; printed as given, right under the "what we applied"
// line. An absent, empty or non-string value renders nothing.
function TechParagraphCard({ text }) {
  if (typeof text !== 'string' || !text.trim()) return null;
  return (
    <div data-testid="ts-tech-paragraph" style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
      <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>From your technician</div>
      <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{text}</div>
    </div>
  );
}

// ── 1. Tree & Shrub Health Snapshot (hero) ──────────────────────────────────────
export function TreeShrubSnapshotHero({ snapshot = {}, techParagraph }) {
  const {
    statusHeadline, peaceOfMind, todaysFocus = [],
    watching = [], wavesNext, customerAction, noActionNeeded, nextVisit,
  } = snapshot;
  const hasNextVisit = nextVisit && nextVisit.label && nextVisit.label !== 'Invalid Date';
  const nextVisitText = hasNextVisit
    ? (nextVisit.source === 'estimated'
      ? `Expected around ${nextVisit.label}${nextVisit.cadenceWeeks ? ` (about every ${nextVisit.cadenceWeeks} weeks)` : ''}`
      : nextVisit.label)
    : null;
  return (
    <Card style={{ background: TAN }}>
      <div style={{ minWidth: 0 }}>
        {statusHeadline ? (
          <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.08em', color: MUTED, fontWeight: 700, marginBottom: 4 }}>
            What we found today
          </div>
        ) : null}
        <h2 className="sr-v2-hero-title" style={{ fontFamily: FONTS.serif, fontSize: 20, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: '0 0 8px' }}>
          {statusHeadline || 'What we found today'}
        </h2>
        {todaysFocus.length ? (
          <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.5 }}>
            <strong style={{ color: BODY }}>Today&apos;s focus:</strong> {todaysFocus.join(' · ')}
          </div>
        ) : null}
      </div>

      {/* Peace of mind — the reassurance line that frames the whole report. */}
      {peaceOfMind ? (
        <div style={{ marginTop: 14, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
          <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>Peace of mind</div>
          <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{peaceOfMind}</div>
        </div>
      ) : null}

      {/* What we applied today — the tech-chosen solutions in plain language
          (owner 2026-07-21: the summary must summarize the actual treatment,
          not leave it to the product cards at the bottom of the page). */}
      {snapshot.treatmentSummary ? (
        <div style={{ marginTop: 10, padding: '11px 13px', background: CARD, border: `1px solid ${BORDER}`, borderRadius: 10 }}>
          <div data-gt="eyebrow" style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: MUTED, textTransform: 'uppercase', letterSpacing: '0.06em' }}>What we applied today</div>
          <div style={{ fontSize: 16, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{snapshot.treatmentSummary}</div>
        </div>
      ) : null}

      <TechParagraphCard text={techParagraph} />

      {watching.length ? (
        <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${BORDER}` }}>
          <div data-gt="eyebrow" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.06em', color: MUTED, fontWeight: 700, marginBottom: 8 }}>What we’re monitoring</div>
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
          : (noActionNeeded ? <KeyLine label="Your next step" value="No action is needed from you right now — we completed today’s treatment and did not identify an urgent plant health issue." dot={COLORS.glassNavy} /> : null)}
        {nextVisitText ? <KeyLine label="Next visit" value={nextVisitText} dot={COLORS.glassNavy} /> : null}
      </div>
    </Card>
  );
}

// ── 2. Top plant insights (cause → effect → action) ─────────────────────────────
const INSIGHT_CONFIDENCE = {
  tech_confirmed: 'Confirmed by your technician',
  protocol_confirmed: 'Confirmed on the service protocol',
  ai_supported: 'Seen in today’s photos',
  area_estimated: 'Estimated for your area',
  monitoring: 'Monitoring on future visits',
};

// Every finding prints: no other part of the report lists the ones past the third (owner 2026-12-22).
export function TreeShrubInsightCards({ insights = [] }) {
  const top = [...insights.filter(Boolean)]
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  if (!top.length) return null;
  return (
    <Card>
      <CardTitle sub="Your technician’s key findings from today’s inspection, ranked by priority — what we found, why it matters, and the treatment plan for each.">Priority Findings & Action Plan</CardTitle>
      <div style={{ display: 'grid', gap: 12 }}>
        {top.map((it, i) => {
          const meta = statusMeta(it.status || 'tracking');
          return (
            <div key={i} style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD, padding: '14px 16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', marginBottom: 6 }}>
                <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 15.5, color: TEXT, lineHeight: 1.25 }}>{it.headline}</div>
                <StatusPill status={it.status || 'tracking'} small />
              </div>
              <div style={{ display: 'grid', gap: 6 }}>
                {it.whatWeSaw ? <InsightLine label="What we saw" value={it.whatWeSaw} /> : null}
                {it.whyItMatters ? <InsightLine label="Why it matters" value={it.whyItMatters} /> : null}
                {it.wavesAction ? <InsightLine label="What Waves did" value={it.wavesAction} /> : null}
                {it.customerAction ? <InsightLine label="Your next step" value={it.customerAction} strong /> : null}
                {!it.customerAction && it.nextVisitPlan ? <InsightLine label="Next visit" value={it.nextVisitPlan} /> : null}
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

// ── 4. Plant group / zone cards ─────────────────────────────────────────────────
export function PlantGroupStatusCards({ plantGroups = [] }) {
  const groups = (plantGroups || []).filter((g) => g && g.label);
  if (!groups.length) return null;
  return (
    <Card>
      <CardTitle sub="Organized by area so you can see exactly where things stand.">Plant groups</CardTitle>
      <div style={{ display: 'grid', gap: 10 }}>
        {groups.map((g, i) => {
          const meta = statusMeta(g.status || 'stable');
          return (
            <div key={g.key || i} style={{ border: `1px solid ${BORDER}`, borderLeft: `4px solid ${meta.color}`, borderRadius: 12, background: CARD, padding: '13px 15px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: g.finding ? 6 : 0 }}>
                <div style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 15, color: TEXT }}>{g.label}</div>
                <StatusPill status={g.status || 'stable'} small />
              </div>
              {g.finding ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.5 }}>{g.finding}</div> : null}
              {g.wavesAction ? <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.5, marginTop: 5 }}><strong style={{ color: BODY }}>Waves:</strong> {g.wavesAction}</div> : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

// ── 5. Landscape water context (softer than lawn) ───────────────────────────────
function inchLabel(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  // Number() already drops trailing decimal zeros; the old /\.?0+$/ regex
  // also ate integer zeros — 0 rendered as a bare '"' and 10 as '1"'.
  return `${Number(n.toFixed(2))}"`;
}
// Server water vocabulary (surplus/deficit/balanced/unknown) → status pill word.
const WATER_PILL = { surplus: 'watch', deficit: 'watch', balanced: 'stable', unknown: 'tracking' };
export function LandscapeWaterContextCard({ water = null }) {
  if (!water || !water.explanation) return null;
  const rain = Number(water.rainInches);
  const irrigation = Number(water.irrigationInches);
  const total = Number(water.totalInches);
  const status = WATER_PILL[water.status]
    || (STATUS[water.status] ? water.status : (water.localizedDry ? 'watch' : 'stable'));
  return (
    <Card>
      <CardTitle sub="Landscape beds may use spray, drip, micro-spray, bubblers, or hand watering, so we read this softly.">Landscape Water Context</CardTitle>
      {(Number.isFinite(rain) || Number.isFinite(irrigation) || Number.isFinite(total)) ? (
        <div className="report-template-stack report-template-facts" style={{ display: 'grid', gridTemplateColumns: 'auto auto', gap: '4px 18px', fontSize: 14, color: BODY, marginBottom: 14 }}>
          {Number.isFinite(rain) ? <><span style={{ color: MUTED }}>Rain this week</span><strong style={{ textAlign: 'right', color: TEXT }}>{inchLabel(rain)}</strong></> : null}
          {Number.isFinite(irrigation) ? <><span style={{ color: MUTED }}>Irrigation</span><strong style={{ textAlign: 'right', color: TEXT }}>{inchLabel(irrigation)}</strong></> : null}
          {water.irrigationType ? <><span style={{ color: MUTED }}>Watering type</span><strong style={{ textAlign: 'right', color: TEXT }}>{water.irrigationType}</strong></> : null}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        <StatusPill status={status} small />
      </div>
      <p style={{ margin: 0, fontSize: 14, color: BODY, lineHeight: 1.55 }}>{water.explanation}</p>
    </Card>
  );
}

// ── 5b. What Waves did today (products applied) ─────────────────────────────────
// Product dots are list bullets, not statuses — one navy family (owner
// 2026-07-21); red stays reserved for needs-attention chrome only.
const KIND_DOT = {
  fungicide: COLORS.glassNavy, insecticide: COLORS.glassNavy, miticide: COLORS.glassNavy,
  systemic: COLORS.glassNavy, fertilizer: COLORS.glassNavy, supplement: COLORS.glassNavy, other: COLORS.grayMid,
};
export function TreeShrubTreatmentCard({ treatment = {} }) {
  const products = Array.isArray(treatment.products) ? treatment.products : [];
  const focus = Array.isArray(treatment.focus) ? treatment.focus : [];
  if (!products.length && !focus.length) return null;
  return (
    <Card>
      <CardTitle sub="The treatment and products applied to your trees, shrubs, palms, and ornamentals this visit.">What Waves did today</CardTitle>
      {focus.length ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: products.length ? 14 : 0 }}>
          {focus.map((f, i) => (
            <span key={i} style={{ padding: '5px 11px', borderRadius: 999, background: TAN, border: `1px solid ${BORDER}`, fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: TEXT }}>{f}</span>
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
                  {p.activeIngredient ? <span style={{ fontWeight: 500, color: MUTED, fontSize: 14 }}> · {p.activeIngredient}</span> : null}
                </div>
                {p.whatItDoes ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.5, marginTop: 2 }}>{p.whatItDoes}</div> : null}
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

// ── 6. Photos with AI/tech captions ─────────────────────────────────────────────
export function TreeShrubPhotoCards({ photos = [], summary = null }) {
  const print = usePrint();
  const pics = outsideSlider(photos);
  if (!pics.length && !summary) return null;
  return (
    <Card>
      <CardTitle sub="Conditions your technician identified and photographed during today’s inspection — each one is tracked visit to visit as part of your plant health program.">Plant Health Documentation</CardTitle>
      <div className="report-template-stack report-template-photos" style={{ display: 'grid', gridTemplateColumns: print ? '1fr 1fr' : 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
        {pics.map((p, i) => (
          <figure key={i} style={{ margin: 0 }}>
            {/* Eager: presigned URLs — lazy deferred fetches past expiry
                (same class as the lawn strip; owner-reported). */}
            <img src={p.url} alt={p.label || 'Plant photo'}
              style={{ width: '100%', height: 180, objectFit: 'cover', borderRadius: 12, border: `1px solid ${BORDER}`, display: 'block' }} />
            {p.label ? <figcaption style={{ fontFamily: FONTS.heading, fontWeight: 700, fontSize: 14, color: TEXT, marginTop: 7 }}>{p.label}</figcaption> : null}
            {p.caption ? <div style={{ fontSize: 14, color: BODY, lineHeight: 1.5, marginTop: 3 }}>{p.caption}</div> : null}
          </figure>
        ))}
      </div>
      {summary ? <p style={{ margin: '14px 0 0', fontSize: 14, color: BODY, lineHeight: 1.55 }}>{summary}</p> : null}
    </Card>
  );
}
