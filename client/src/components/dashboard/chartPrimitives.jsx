// admin-ui-standard: v1
// Recharts-free Dashboard palette, formatters, card wrappers, and pure-SVG
// KPI primitives. Re-exported from charts.jsx so TodaySection and its cards
// paint immediately without blocking on the ~430 kB Recharts bundle.

import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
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
export const CHART_WAITING = 'var(--waves-sky)'; // planned, not done yet
export const CHART_BAR = 'var(--waves-bar)'; // rounded bars: the point being made
export const CHART_BAR_SOFT = 'var(--waves-bar-soft)'; // rounded bars: what it is compared with
export const CHART_WARN = 'var(--waves-ring-reports)';    // aging, soft warnings
export const CHART_ALERT = 'var(--waves-ring-alert)'; // failing only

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
// Draws the marks inside when they come into view, and again each time a chart is swiped back to. Scrolling the page past
// a chart does not redraw it. The numbers never wait for it. Reduced motion, print and old browsers get the finished chart.
const SEEN = [0, 0.05, 0.1, 0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1];
// A chart inside another DrawIn draws with it.
const Drawing = createContext(false);
export function DrawIn({ as: Component = 'div', children }) {
  const ref = useRef(null);
  const inside = useContext(Drawing);
  const [draw, setDraw] = useState(undefined);
  useLayoutEffect(() => {
    if (inside || typeof IntersectionObserver === 'undefined') return undefined;
    setDraw('wait');
    const observer = new IntersectionObserver((entries) => {
      const { boundingClientRect: box, intersectionRect, intersectionRatio } = entries.at(-1);
      const across = intersectionRect.width / (box.width || 1);
      const level = box.bottom > 0 && box.top < window.innerHeight;
      if (across > 0.6 && intersectionRatio >= 0.1) setDraw('go');
      else if (across < 0.3 && level) setDraw('wait');
    }, { threshold: SEEN });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [inside]);
  return <Drawing.Provider value><Component ref={ref} data-chart-draw={draw}>{children}</Component></Drawing.Provider>;
}

// Marks start one after another within 250ms and draw for 450ms, so a chart is finished within the 700ms the contract allows.
export const stagger = (i, total) => ({ '--delay': `${Math.round((i / total) * 250)}ms` });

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
      <CardBody><DrawIn>{children}</DrawIn></CardBody>
    </UiSurface>
  );
}

// One labelled bar: name left, number right, bar under both. `tick` marks a point on the same scale;
// `start` moves the bar right, for steps that begin where the last one ended.
export function BarRow({ as: Component = 'div', label, value, share, color = CHART_BAR, tick = null, start = 0, children }) {
  const width = (pct) => `${Math.max(0, Math.min(100, pct || 0))}%`;
  return (
    <DrawIn as={Component}>
      <div className="mb-1 flex items-baseline justify-between gap-3 text-14">
        <span className="min-w-0 break-words text-zinc-900">{label}</span>
        <span className="u-nums shrink-0 whitespace-nowrap text-ink-secondary">{value}</span>
      </div>
      <div className="waves-bar-track relative h-3.5 overflow-hidden rounded-full">
        <div className="waves-chart-mark h-full rounded-full" style={{ marginLeft: width(start), width: width(share), background: color }} />
        {tick != null && (
          <div className="absolute inset-y-0 w-0.5" style={{ left: `min(${width(tick)}, calc(100% - 2px))`, background: CHART_INK }} aria-hidden="true" />
        )}
      </div>
      {children}
    </DrawIn>
  );
}

// Bars on one shared scale: the longest `amount` fills the track unless `max` is given.
export function BarList({ rows, max = Math.max(...rows.map((row) => Number(row.amount) || 0)), label }) {
  return (
    <DrawIn>
      <ul className="m-0 list-none space-y-3 p-0" aria-label={label}>
        {rows.map((row) => (
          <BarRow as="li" key={row.key || row.label} label={row.label} value={row.value} color={row.color}
            share={max > 0 ? (row.amount / max) * 100 : 0}>
            {row.note && <div className="mt-1 text-14 text-ink-secondary u-nums">{row.note}</div>}
          </BarRow>
        ))}
      </ul>
    </DrawIn>
  );
}

// One bar split into the parts of a whole, each named with its own figure below.
export function SplitBar({ parts }) {
  return (
    <DrawIn>
      <div aria-hidden="true" className="waves-chart-mark flex h-3.5 gap-0.5 overflow-hidden rounded-full">
        {parts.filter((part) => part.amount > 0).map((part) => (
          <div key={part.label} className="min-w-[3px]" style={{ flex: part.amount, background: part.color }} />
        ))}
      </div>
      <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-14 text-ink-secondary">
        {parts.map((part) => (
          <li key={part.label} className="flex items-center gap-1.5">
            <span aria-hidden="true" className="h-2.5 w-2.5 rounded-xs" style={{ background: part.color }} />
            {part.label} <span className="font-medium text-zinc-900 u-nums">{part.value ?? part.amount}</span>
          </li>
        ))}
      </ul>
    </DrawIn>
  );
}

// The figures under a chart that are not worth a bar of their own.
export function ChartFigures({ items }) {
  return (
    <dl className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-14 text-ink-secondary u-nums">
      {items.map(([label, value, tone]) => (
        <div key={label} className="flex gap-1.5">
          <dt>{label}</dt>
          <dd className={`m-0 font-medium ${tone || "text-zinc-900"}`}>{value}</dd>
        </div>
      ))}
    </dl>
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
