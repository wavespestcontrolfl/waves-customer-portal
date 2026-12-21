// admin-ui-standard: v1
// Recharts-free Dashboard palette, formatters, card wrappers, and pure-SVG
// KPI primitives. Re-exported from charts.jsx so TodaySection and its cards
// paint immediately without blocking on the ~430 kB Recharts bundle.

import { Card, CardBody, CardHeader, CardTitle, UiSurface } from '../ui';
import { formatETDateOnly } from '../../lib/timezone';

// ─── Palette ──────────────────────────────────────────────────────
// Theme variables, so every chart follows the light and dark look by itself.
export const CHART_INK = 'var(--text-primary)';           // neutral fills and big numbers
export const CHART_GRID = 'var(--border-default)';        // gridlines, empty tracks
export const CHART_TICK = 'var(--text-secondary)';        // axis labels
export const CHART_PRIOR = 'var(--text-tertiary)';        // prior period, side rows
export const CHART_PRIMARY = 'var(--waves-ocean)';        // main data fill
export const CHART_SUCCESS = 'var(--waves-ring-quality)'; // revenue, healthy, completed
export const CHART_WARN = 'var(--waves-ring-reports)';    // aging, soft warnings
export const CHART_ALERT = 'var(--waves-ring-alert)'; // failing only

// Two older charts still take their colours from this list. It goes with them.
export const CHART_SERIES = [CHART_PRIMARY, CHART_SUCCESS, CHART_WARN, '#A855F7', '#EC4899', '#14B8A6'];

export const CHART_TICK_STYLE = { fill: CHART_TICK, fontSize: 14 };
export const CHART_TOOLTIP_STYLE = {
  background: 'var(--surface-primary)',
  border: '1px solid var(--border-default)',
  borderRadius: 6,
  color: CHART_INK,
  fontSize: 14,
  padding: '6px 10px',
};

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

// "2026-08-01" or "2026-08" → "Aug ’26". The mark keeps the year apart from a day ("Aug 26").
export function fmtMonth(ym) {
  const month = String(ym).slice(0, 7);
  return `${formatETDateOnly(`${month}-01`, { month: 'short' })} ’${month.slice(2, 4)}`;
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

// One labelled bar: name left, number right, bar under both. `tick` marks a target on the same scale.
export function BarRow({ as: Component = 'div', label, value, share, color = CHART_PRIMARY, tick = null, children }) {
  const width = (pct) => `${Math.max(0, Math.min(100, pct || 0))}%`;
  return (
    <Component>
      <div className="mb-1 flex items-baseline justify-between gap-3 text-14">
        <span className="min-w-0 break-words text-zinc-900">{label}</span>
        <span className="u-nums shrink-0 whitespace-nowrap text-ink-secondary">{value}</span>
      </div>
      <div className="waves-progress-track relative h-2 overflow-hidden">
        <div className="h-full rounded-full" style={{ width: width(share), background: color }} />
        {tick != null && (
          <div className="absolute inset-y-0 w-0.5" style={{ left: `min(${width(tick)}, calc(100% - 2px))`, background: CHART_INK }} aria-hidden="true" />
        )}
      </div>
      {children}
    </Component>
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

function ringInk(color, present) {
  if (color === CHART_ALERT) return 'currentColor';
  if (color === CHART_SUCCESS) return color;
  return present ? CHART_INK : CHART_PRIOR;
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
        className={color === CHART_ALERT ? 'text-alert-fg' : undefined}
        fill={ringInk(color, present)}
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
    <div className="waves-progress-track relative h-2 overflow-hidden">
      <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${valFrac * 100}%`, background: color }} />
      {tgtFrac != null && (
        <div className="absolute inset-y-0 w-0.5" style={{ left: `${tgtFrac * 100}%`, background: CHART_INK }} title={`target ${target}`} />
      )}
    </div>
  );
}

export function KpiDivergingBar({ positive = 0, negative = 0 }) {
  const p = Math.abs(Number(positive) || 0);
  const n = Math.abs(Number(negative) || 0);
  const tot = p + n;
  if (tot === 0) return <div className="waves-progress-track h-2" />;
  return (
    <div className="waves-progress-track flex h-2 overflow-hidden">
      <div style={{ width: `${(p / tot) * 100}%`, background: CHART_SUCCESS }} title={`+${positive} new`} />
      <div style={{ width: `${(n / tot) * 100}%`, background: CHART_ALERT }} title={`${negative} lost`} />
    </div>
  );
}
