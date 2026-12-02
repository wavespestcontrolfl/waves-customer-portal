// Recharts-free Dashboard palette, formatters, card wrappers, and pure-SVG
// KPI primitives. Re-exported from charts.jsx so TodaySection and its cards
// paint immediately without blocking on the ~430 kB Recharts bundle.

import { Card, CardBody, CardHeader, CardTitle, UiSurface } from '../ui';

// ─── Palette ──────────────────────────────────────────────────────
export const CHART_INK = '#18181B';            // zinc-900 — neutral text fills
export const CHART_INK_DIM = '#52525B';        // zinc-600 — secondary lines
export const CHART_GRID = '#E4E4E7';           // zinc-200 — gridlines / dividers
export const CHART_TICK = '#71717A';           // zinc-500 — axis ticks
export const CHART_PRIOR = '#A1A1AA';          // zinc-400 — prior-period overlay / dim
export const CHART_ALERT = '#C8312F';          // alert-fg — failing buckets only

// Semantic accents — used by data fills, not by text or chrome.
export const CHART_PRIMARY = '#0EA5E9';        // sky-500 — Waves brand, primary data fills
export const CHART_SUCCESS = '#10B981';        // emerald-500 — revenue / healthy / completed
export const CHART_WARN    = '#F59E0B';        // amber-500 — aging / soft warnings
export const CHART_INFO    = '#A855F7';        // purple-500 — secondary categorical
export const CHART_PINK    = '#EC4899';        // pink-500 — categorical
export const CHART_TEAL    = '#14B8A6';        // teal-500 — categorical

export const CHART_SERIES = [
  CHART_PRIMARY, // sky
  CHART_SUCCESS, // emerald
  CHART_WARN,    // amber
  CHART_INFO,    // purple
  CHART_PINK,    // pink
  CHART_TEAL,    // teal
];

// ─── Formatters ───────────────────────────────────────────────────
export function fmtMoney(n, opts = {}) {
  const v = Number(n || 0);
  return '$' + v.toLocaleString(undefined, {
    minimumFractionDigits: opts.cents ? 2 : 0,
    maximumFractionDigits: opts.cents ? 2 : 0,
  });
}

export function fmtMoneyCompact(n) {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
  if (Math.abs(v) >= 1_000) return '$' + (v / 1_000).toFixed(1) + 'k';
  return '$' + Math.round(v).toLocaleString();
}

export function fmtInt(n) {
  return Number(n || 0).toLocaleString();
}

// ─── Chart-card wrapper & Empty state ─────────────────────────────
export function ChartCard({ title, sub, action, children, className }) {
  return (
    <UiSurface as={Card} density="comfortable" className={className}>
      <CardHeader className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <CardTitle>{title}</CardTitle>
          {sub && <div className="mt-1 text-ui-caption text-ink-secondary">{sub}</div>}
        </div>
        {action}
      </CardHeader>
      <CardBody>{children}</CardBody>
    </UiSurface>
  );
}

export function EmptyState({ children }) {
  return (
    <div className="py-10 text-center text-ui-body text-ink-secondary">{children}</div>
  );
}

// ─── Compact KPI visuals (pure SVG/HTML) ──────────────────────────
function kpiTone(value, target, lowerIsBetter, alert, warn = false) {
  if (alert) return CHART_ALERT;
  if (warn) return CHART_WARN;
  if (target != null && Number.isFinite(value)) {
    const meets = lowerIsBetter ? value <= target : value >= target;
    if (meets) return CHART_SUCCESS;
  }
  return CHART_PRIMARY;
}

export function Sparkline({ series = [], width = 96, height = 20, stroke = CHART_PRIOR }) {
  const vals = series.map((p) => (p?.value == null ? null : Number(p.value)));
  const present = vals.filter((v) => v != null && Number.isFinite(v));
  if (present.length < 2) return null;
  const min = Math.min(...present);
  const max = Math.max(...present);
  const span = max - min || 1;
  const stepX = width / Math.max(1, vals.length - 1);
  const pad = 2;
  const y = (v) => pad + (1 - (v - min) / span) * (height - pad * 2);
  const segments = [];
  let seg = [];
  vals.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) {
      if (seg.length > 1) segments.push(seg);
      seg = [];
      return;
    }
    seg.push(`${(i * stepX).toFixed(1)},${y(v).toFixed(1)}`);
  });
  if (seg.length > 1) segments.push(seg);
  if (!segments.length) return null;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" className="block">
      {segments.map((pts, i) => (
        <polyline
          key={i}
          points={pts.join(' ')}
          fill="none"
          stroke={stroke}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

export function KpiRing({ value, max = 100, target = null, lowerIsBetter = false, alert = false, warn = false, display }) {
  const v = value == null || value === '' ? NaN : Number(value);
  const present = Number.isFinite(v);
  const frac = present && max > 0 ? Math.max(0, Math.min(1, v / max)) : 0;
  const size = String(display ?? '').length > 4 ? 72 : 58;
  const stroke = 6;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const color = present ? kpiTone(v, target, lowerIsBetter, alert, warn) : CHART_PRIOR;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="flex-shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={CHART_GRID} strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={`${frac * c} ${c}`}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text
        x="50%"
        y="50%"
        textAnchor="middle"
        dominantBaseline="central"
        fill={color === CHART_SUCCESS || color === CHART_ALERT ? color : present ? '#18181B' : CHART_PRIOR}
        style={{ fontSize: 14, fontWeight: 500 }}
      >
        {display}
      </text>
    </svg>
  );
}

export function KpiBullet({ value, target = null, max = null, lowerIsBetter = false, alert = false, warn = false }) {
  const present = value != null && value !== '' && Number.isFinite(Number(value));
  const v = present ? Number(value) : 0;
  const t = target != null ? Number(target) : null;
  const ceiling = max || Math.max(v, t || 0) * 1.25 || 1;
  const valFrac = present ? Math.max(0, Math.min(1, v / ceiling)) : 0;
  const tgtFrac = t != null ? Math.max(0, Math.min(1, t / ceiling)) : null;
  const color = present ? kpiTone(v, t, lowerIsBetter, alert, warn) : CHART_PRIOR;
  return (
    <div className="relative h-2 rounded-sm bg-zinc-200 overflow-hidden">
      <div className="absolute inset-y-0 left-0 rounded-sm" style={{ width: `${valFrac * 100}%`, background: color }} />
      {tgtFrac != null && (
        <div className="absolute inset-y-0 w-px bg-zinc-900" style={{ left: `${tgtFrac * 100}%` }} title={`target ${target}`} />
      )}
    </div>
  );
}

export function KpiDivergingBar({ positive = 0, negative = 0 }) {
  const p = Math.abs(Number(positive) || 0);
  const n = Math.abs(Number(negative) || 0);
  const tot = p + n;
  if (tot === 0) return <div className="h-2 rounded-sm bg-zinc-200" />;
  return (
    <div className="flex h-2 rounded-sm overflow-hidden bg-zinc-200">
      <div style={{ width: `${(p / tot) * 100}%`, background: CHART_SUCCESS }} title={`+${positive} new`} />
      <div style={{ width: `${(n / tot) * 100}%`, background: CHART_ALERT }} title={`${negative} lost`} />
    </div>
  );
}
