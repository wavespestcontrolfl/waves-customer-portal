// Mosquito Report V2 — customer-facing, yard-usability visual layer.
//
// Presentational components ONLY, driven by the `mosquitoReportV2` payload key
// (server/services/service-report/mosquito-report-v2.js). Lightweight inline
// CSS/SVG, customer-surface warm tokens (NOT admin monochrome) — mirrors the
// pest V2 layer's visual language (same card geometry, status tones, and the
// branded ripple "waves" motif) with mosquito semantics: the rings read as the
// treatment drifting across the YARD, and the nodes are breeding/harborage
// habitats (standing water, foliage, lanai, gutters) instead of entry points.
//
// Honest-copy: habitat items come from documented findings only, and the
// section renders nothing when its payload is absent (flag off / not a
// mosquito visit).

import { useState, useEffect, useId, useRef } from 'react';
import { COLORS, FONTS } from '../../../theme-brand';
import { CUSTOMER_SURFACE } from '../../../theme-customer';
import ReportText from '../ReportSections';
import ForecastComparison from '../ForecastComparison';
import {
  ProtectionStreakChip,
  TechCareStrip,
} from '../livingVisuals/LivingVisuals';

// ── Surface tokens (shared with the pest / lawn V2 surface) ─────────────────────
const TEXT = 'var(--text)';
const BODY = 'var(--text)';
const MUTED = 'var(--muted)';
const BORDER = CUSTOMER_SURFACE.border;
const CARD = COLORS.white;

// Status tone → accent + soft wash (same triad as pest V2 — one family).
const TONE = {
  good: { color: COLORS.glassNavy, wash: 'rgba(4, 57, 94, 0.08)', border: 'rgba(4, 57, 94, 0.35)' },
  watch: { color: COLORS.glassNavy, wash: 'rgba(4, 57, 94, 0.08)', border: 'rgba(4, 57, 94, 0.38)' },
  attention: { color: COLORS.red, wash: 'rgba(200, 16, 46, 0.06)', border: 'rgba(200, 16, 46, 0.3)' },
};
function tone(key) { return TONE[key] || TONE.watch; }

// Habitat node status → color + word. active = treatment applied / clear = no
// breeding condition found (both reassuring green); watched = documented today.
const NODE_COLOR = { active: COLORS.glassNavy, clear: COLORS.glassNavy, watched: COLORS.glassNavy };
const NODE_WORD = { active: 'Treated', clear: 'Clear', watched: 'Watching' };

// Fixed positions for the habitat spots around the yard diagram.
const NODE_POS = {
  standing_water: { x: 84, y: 168, label: 'Standing water', dy: 15 },
  foliage: { x: 248, y: 160, label: 'Dense foliage', dy: 15 },
  lanai_patio: { x: 236, y: 78, label: 'Lanai & patio', dy: -8 },
  drainage: { x: 92, y: 72, label: 'Gutters & drains', dy: -8 },
};

// Flips true once the element scrolls into view so the ripple entrance plays
// when the customer actually sees it (same rationale as the pest map).
function useInViewOnce(threshold = 0.3) {
  const ref = useRef(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    if (typeof window !== 'undefined' && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setInView(true); return undefined; }
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setInView(true); return undefined; }
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setInView(true); obs.disconnect(); }
    }, { threshold });
    obs.observe(el);
    return () => obs.disconnect();
  }, [threshold]);
  return [ref, inView];
}

// Geometry matches the report's .sr-section cards (24px padding, 20px rhythm).
const card = {
  background: CARD,
  border: `1px solid ${BORDER}`,
  borderRadius: 16,
  padding: '24px 24px',
  marginBottom: 20,
};
const eyebrow = {
  fontSize: 14,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: MUTED,
  fontWeight: 700,
  marginBottom: 8,
};

// Trend arrow. The seasonal forecast emits up/down/flat; an activity reading
// emits improving / stable / worsening. UP = more pests (red), DOWN = fewer
// (green); a non-directional state renders nothing.
const TREND_UP = new Set(['up', 'worsening', 'increasing', 'significant_increase']);
const TREND_DOWN = new Set(['down', 'improving', 'decreasing', 'significant_decrease']);
function TrendArrow({ trend }) {
  const up = TREND_UP.has(trend);
  if (!up && !TREND_DOWN.has(trend)) return null;
  return (
    <span style={{ color: up ? COLORS.red : COLORS.glassNavy, fontSize: 14, marginLeft: 4 }}>
      {up ? '▲' : '▼'}
    </span>
  );
}

// ── Hero: protection status first ───────────────────────────────────────────────
export function MosquitoStatusHero({ status, supportingMetric, aiSummary, reportSections = null, nextVisitLabel = null, protectionStreak = null, techCareCard = null }) {
  if (!status) return null;
  const narrative = aiSummary?.body;
  if (![narrative, supportingMetric, protectionStreak, techCareCard].some(Boolean)) return null;
  const t = tone(status.tone);
  return (
    <section data-glass="card" style={{ ...card, background: t.wash, border: `1px solid ${t.border}` }}>
      {/* What the visit found and did, in the technician's reviewed words. No status word, no "strong position"
          line and no house badge (owner 2026-12-24). A four-section report brings its own headings. */}
      <ProtectionStreakChip streak={protectionStreak} />
      <TechCareStrip techCare={techCareCard} />
      {supportingMetric ? <SupportingMetric metric={supportingMetric} /> : null}
      <ReportText
        heading="What we found and did"
        text={narrative}
        sections={reportSections}
        nextVisitLabel={nextVisitLabel}
        className="sr-v2-body"
        style={{ fontSize: 16, color: MUTED, lineHeight: 1.5, margin: '12px 0 0' }}
        titleStyle={{ color: TEXT }}
      />
    </section>
  );
}

function SupportingMetric({ metric }) {
  const value = metric.score != null ? metric.score : (metric.label || '—');
  const showOutOf = metric.score != null && metric.max;
  return (
    <div style={{
      display: 'inline-flex', alignItems: 'center', gap: 8,
      marginTop: 14, padding: '8px 14px', background: CARD,
      border: `1px solid ${BORDER}`, borderRadius: 999, lineHeight: 1.2,
    }}>
      <span style={{ fontSize: 14, color: MUTED, fontWeight: 600 }}>{metric.caption}</span>
      {/* Score and its scale read as one unit, "1.4/5" (owner 2026-10-22: the
          spaced "1.4 / 5" rendered weird). */}
      <span style={{ fontFamily: FONTS.body, fontWeight: 700, fontSize: 16, color: TEXT, whiteSpace: 'nowrap' }}>
        {value}
        {showOutOf ? <span style={{ fontSize: 14, fontWeight: 600, color: MUTED }}>/{metric.max}</span> : null}
      </span>
      {metric.label && metric.score != null ? <span style={{ fontSize: 14, color: MUTED }}>· {metric.label}</span> : null}
      <TrendArrow trend={metric.trend} />
    </div>
  );
}

// ── "Waves across the yard" — the where-we-treated centerpiece ───────────────────
// The same branded ripple language as the pest map, reframed for a yard-wide
// service: rings = the treatment drifting outward across the yard (solid when a
// yard application was logged today, dashed when it wasn't), nodes = the habitat
// spots that can support mosquito breeding/resting. Static / pdf / print /
// reduced-motion paths render the finished frame with zero animation.
export function MosquitoHabitatMap({ habitat, print = false }) {
  const [sectionRef, inView] = useInViewOnce();
  const gradId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!habitat?.items?.length) return null;
  const items = habitat.items;
  const treatment = items.find((i) => i.key === 'yard_treatment');
  const treated = treatment ? treatment.status === 'active' : false;
  const nodes = items.filter((i) => i.key !== 'yard_treatment');
  const placed = nodes.map((node, idx) => {
    const pos = NODE_POS[node.key];
    if (pos) return { ...node, ...pos };
    const angle = (Math.PI * 2 * idx) / Math.max(nodes.length, 1) - Math.PI / 2;
    return { ...node, x: 160 + Math.cos(angle) * 96, y: 120 + Math.sin(angle) * 66, label: node.label, dy: 15 };
  });
  const ringColor = COLORS.glassNavy;
  const rings = [
    { rx: 48, ry: 34, o: 0.85 }, { rx: 84, ry: 58, o: 0.5 },
    { rx: 120, ry: 82, o: 0.3 }, { rx: 150, ry: 100, o: 0.16 },
  ];
  const ringDelay = (i) => 0.15 + i * 0.22;
  const nodeDelay = (i) => 1.2 + i * 0.16;

  return (
    <section data-glass="card" style={card} ref={sectionRef} className={print ? undefined : (inView ? 'mosq-live' : 'mosq-await')}>
      <style>{`
        .mosq-ring, .mosq-ring-field { transform-box: view-box; transform-origin: 160px 120px; }
        .mosq-node-dot, .mosq-node-halo, .mosq-node-pulse { transform-box: fill-box; transform-origin: center; }
        @keyframes mosqRingRipple {
          from { opacity: 0; transform: scale(0.55); }
          to { opacity: 1; transform: scale(1); }
        }
        @keyframes mosqGlowIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes mosqNodePop {
          0% { opacity: 0; transform: scale(0); }
          60% { opacity: 1; transform: scale(1.18); }
          100% { opacity: 1; transform: scale(1); }
        }
        @keyframes mosqNodeFade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes mosqHaloPulse {
          0%, 100% { opacity: 0; transform: scale(1); }
          50% { opacity: 0.22; transform: scale(1.3); }
        }
        @keyframes mosqLegendIn {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .mosq-await .mosq-seal-glow, .mosq-await .mosq-ring-field,
        .mosq-await .mosq-node, .mosq-await .mosq-legend-row { opacity: 0; }
        .mosq-live .mosq-ring { animation: mosqRingRipple 0.9s cubic-bezier(0.34, 1.56, 0.64, 1) both; }
        .mosq-live .mosq-seal-glow { animation: mosqGlowIn 0.6s ease-out both; }
        .mosq-live .mosq-node .mosq-node-dot { animation: mosqNodePop 0.55s cubic-bezier(0.34, 1.56, 0.64, 1) both; animation-delay: inherit; }
        .mosq-live .mosq-node .mosq-node-halo, .mosq-live .mosq-node text { animation: mosqNodeFade 0.5s ease-out both; animation-delay: inherit; }
        .mosq-live .mosq-node-pulse { animation: mosqHaloPulse 2.4s ease-in-out infinite; }
        .mosq-live .mosq-legend-row { animation: mosqLegendIn 0.5s ease-out both; }
        @media (print), (prefers-reduced-motion: reduce) {
          .mosq-live .mosq-ring, .mosq-live .mosq-seal-glow, .mosq-live .mosq-node .mosq-node-dot,
          .mosq-live .mosq-node .mosq-node-halo, .mosq-live .mosq-node-pulse, .mosq-live .mosq-node text,
          .mosq-live .mosq-legend-row { animation: none !important; }
          .mosq-await .mosq-seal-glow, .mosq-await .mosq-ring-field,
          .mosq-await .mosq-node, .mosq-await .mosq-legend-row { opacity: 1 !important; }
        }
      `}</style>
      <div data-gt="eyebrow" style={eyebrow}>Where we protected</div>
      <h3 style={{ fontFamily: FONTS.serif, fontWeight: 500, fontSize: 18, color: TEXT, margin: '0 0 2px' }}>
        {/* Observational, not an efficacy promise — say what we DID, not that
            the treatment "is working" (same standard the AI copy guard enforces). */}
        {treated ? 'We treated the key areas across your yard today' : 'We’re watching the spots mosquitoes use'}
      </h3>
      {habitat.summary ? <p style={{ fontSize: 14, color: MUTED, margin: '0 0 6px' }}>{habitat.summary}</p> : null}

      <div style={{ width: '100%', maxWidth: 360, margin: '0 auto' }}>
        <svg viewBox="0 0 320 232" width="100%" role="img" aria-label="Diagram of mosquito treatment coverage across your yard" style={{ display: 'block' }}>
          <defs>
            <linearGradient id={`mosqRing-${gradId}`} gradientUnits="userSpaceOnUse" x1="40" y1="10" x2="290" y2="225">
              <stop offset="0%" stopColor="#AFE1FF" />
              <stop offset="45%" stopColor="#38AAE1" />
              <stop offset="78%" stopColor="#04395E" />
              <stop offset="100%" stopColor="#FFBE78" />
            </linearGradient>
            <radialGradient id={`mosqGlow-${gradId}`} cx="0.5" cy="0.5" r="0.5">
              <stop offset="0%" stopColor='rgba(4, 57, 94, 0.35)' stopOpacity="0.4" />
              <stop offset="100%" stopColor='rgba(4, 57, 94, 0.35)' stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* soft glow under the home — the origin the treatment ripples from */}
          <ellipse cx="160" cy="120" rx="52" ry="36" fill={`url(#mosqGlow-${gradId})`} className="mosq-seal-glow" />

          <g className="mosq-ring-field">
            {rings.map((r, i) => {
              const dim = treated ? 1 : 0.6;
              return (
                <g key={i} className="mosq-ring" style={{ animationDelay: `${ringDelay(i)}s` }}>
                  <ellipse
                    cx="160" cy="120" rx={r.rx} ry={r.ry} fill="none"
                    stroke={`url(#mosqRing-${gradId})`}
                    strokeOpacity={r.o * dim}
                    strokeWidth={2.4}
                    strokeDasharray={treated ? undefined : '4 5'}
                  />
                </g>
              );
            })}
          </g>

          {/* home */}
          <polygon points="160,84 134,106 186,106" fill={COLORS.glassNavy} />
          <rect x="138" y="106" width="44" height="30" rx="3" fill={COLORS.glassNavy} />
          <rect x="155" y="118" width="10" height="18" rx="1.5" fill={COLORS.white} />

          {/* habitat nodes — bloom on with a soft status glow */}
          {placed.map((n, i) => {
            const color = NODE_COLOR[n.status] || COLORS.grayMid;
            const watch = n.status === 'watched';
            return (
              <g key={n.key} className="mosq-node" style={{ animationDelay: `${nodeDelay(i)}s` }}>
                <circle cx={n.x} cy={n.y} r="12" fill={color} opacity="0.16" className="mosq-node-halo" />
                {!print && watch ? (
                  <circle
                    cx={n.x} cy={n.y} r="12" fill={color} opacity="0"
                    className="mosq-node-pulse" style={{ animationDelay: `${nodeDelay(i) + 0.7}s` }}
                  />
                ) : null}
                <g className="mosq-node-dot">
                  <circle cx={n.x} cy={n.y} r="6.5" fill={COLORS.white} stroke={color} strokeWidth="2.5" />
                  <circle cx={n.x} cy={n.y} r="2.5" fill={color} />
                </g>
                <text x={n.x} y={n.y + (n.dy > 0 ? n.dy + 4 : n.dy)} textAnchor="middle" fontSize="14" fontWeight="700" fill={TEXT} fontFamily={FONTS.body}>{n.label}</text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* legend — what we did / found per habitat; rows fade in synced to their
          node landing in live mode */}
      <div style={{ display: 'grid', gap: 6, marginTop: 4 }}>
        {treatment ? (
          <div className="mosq-legend-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14, animationDelay: '0.35s' }}>
            <span style={{ color: ringColor, fontWeight: 700, lineHeight: 1.2 }} aria-hidden="true">〰</span>
            <span style={{ color: BODY }}><strong style={{ color: TEXT }}>{treatment.label}</strong> — <span style={{ color: treated ? COLORS.glassNavy : COLORS.glassNavy, fontWeight: 700 }}>{treated ? 'Applied' : 'Monitored'}</span>{treatment.detail ? ` · ${treatment.detail}` : ''}</span>
          </div>
        ) : null}
        {placed.map((n, i) => {
          const color = NODE_COLOR[n.status] || COLORS.grayMid;
          return (
            <div key={n.key} className="mosq-legend-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14, animationDelay: `${nodeDelay(i) + 0.1}s` }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: color, marginTop: 4, flexShrink: 0 }} aria-hidden="true" />
              <span style={{ color: BODY }}><strong style={{ color: TEXT }}>{n.label}</strong> — <span style={{ color, fontWeight: 700 }}>{NODE_WORD[n.status] || 'Tracking'}</span>{n.detail ? ` · ${n.detail}` : ''}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ── Outlook: the weather-driven mosquito picture ─────────────────────────────────
const LEVEL_COLOR = { high: COLORS.red, elevated: COLORS.glassNavy, moderate: COLORS.glassNavy, low: COLORS.glassNavy };

export function MosquitoOutlook({ outlook }) {
  if (!outlook || (!outlook.mosquito && !outlook.conditions)) return null;
  const title = outlook.monthName ? `Mosquito outlook for ${outlook.monthName}` : 'Mosquito outlook';
  const m = outlook.mosquito;
  return (
    <section data-glass="card" style={card}>
      <div data-gt="eyebrow" style={eyebrow}>Seasonal outlook</div>
      <h3 style={{ fontFamily: FONTS.serif, fontWeight: 500, fontSize: 18, color: TEXT, margin: '0 0 4px' }}>{title}</h3>
      {outlook.weatherSummary ? (
        <div style={{ fontSize: 14, color: MUTED, marginBottom: 10 }}>{outlook.weatherSummary}{outlook.locationLabel ? ` · ${outlook.locationLabel}` : ''}</div>
      ) : null}
      {m ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '10px 12px' }}>
          {/* No emoji fallback — a plain accent dot matches the V2 marker
              system when the outlook payload doesn't carry its own icon. */}
          {m.emoji
            ? <span style={{ fontSize: 22, lineHeight: 1, flexShrink: 0 }} aria-hidden="true">{m.emoji}</span>
            : <span style={{ width: 12, height: 12, borderRadius: '50%', background: COLORS.glassNavy, flexShrink: 0 }} aria-hidden="true" />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: TEXT }}>{m.label}</span>
            </div>
            <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.4 }}><ForecastComparison forecast={m} /></div>
            {m.note ? <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.4 }}>{m.note}</div> : null}
          </div>
          {m.level ? (
            <span style={{ fontSize: 14, fontWeight: 700, color: LEVEL_COLOR[m.level] || COLORS.grayMid, textTransform: 'capitalize', flexShrink: 0 }}>{m.level}</span>
          ) : null}
        </div>
      ) : null}
      {outlook.conditions ? (
        <div style={{ marginTop: m ? 10 : 0, fontSize: 14, color: BODY, lineHeight: 1.5 }}>
          {outlook.conditions.headline ? <strong style={{ color: TEXT }}>{outlook.conditions.headline}</strong> : null}
          {outlook.conditions.headline && outlook.conditions.body ? ' ' : ''}
          {outlook.conditions.body || ''}
          {outlook.conditions.factsLine ? (
            <div style={{ fontSize: 14, color: MUTED, marginTop: 4 }}>At service time: {outlook.conditions.factsLine}</div>
          ) : null}
        </div>
      ) : null}
      {outlook.disclaimer ? <div style={{ fontSize: 14, color: MUTED, marginTop: 10, fontStyle: 'italic' }}>{outlook.disclaimer}</div> : null}
    </section>
  );
}
