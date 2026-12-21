// Dashboard charts. Colours come from the theme variables in chartPrimitives:
// green = revenue and healthy, blue = main data, amber = soft warning, red = failing only.

import { useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  RadialBar,
  RadialBarChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Badge, Button, Card, CardBody, Field, Select, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from '../ui';
import {
  CHART_INK,
  CHART_GRID,
  CHART_TICK,
  CHART_PRIOR,
  CHART_ALERT,
  CHART_PRIMARY,
  CHART_SUCCESS,
  CHART_WARN,
  CHART_SERIES,
  CHART_TICK_STYLE,
  CHART_TOOLTIP_STYLE,
  fmtMoney,
  fmtMoneyCompact,
  fmtInt,
  fmtMonth,
  BarRow,
  ChartCard,
  EmptyState,
  Sparkline,
} from './chartPrimitives';

export {
  CHART_INK,
  CHART_GRID,
  CHART_TICK,
  CHART_PRIMARY,
  CHART_SUCCESS,
  fmtMoney,
  fmtMoneyCompact,
  fmtInt,
  fmtMonth,
  BarRow,
  ChartCard,
  EmptyState,
  Sparkline,
};

const RESPONSIVE_INITIAL_DIMENSION = { width: 1, height: 1 };

// ─── KPI tile w/ sparkline + delta ────────────────────────────────

// Big number, small sparkline, period-over-period delta.
// Pass `series` as an array of numbers (oldest → newest). If `delta`
// is null, the chip is suppressed.
export function KpiSparklineTile({ label, value, sub, delta, deltaSuffix, alert, series }) {
  return (
    <Card className="max-md:min-h-[128px]">
      <CardBody className="p-4 max-md:p-4">
        <div className="text-14 font-medium text-ink-secondary">
          {label}
        </div>
        {/* The sparkline drops under the number when the card is too narrow
            for both side by side, instead of colliding with it. */}
        <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2 mt-2 max-md:block">
          {/* Two tiles share a phone row: below ~360px a six-digit amount
              would outrun its card at 28px, so the number scales with the
              viewport there (never under 22px). */}
          <div
            className={cn(
              'u-nums text-28 max-md:text-[length:clamp(22px,7.8vw,28px)] font-medium tracking-tight leading-none',
              alert ? 'text-alert-fg' : 'text-zinc-900'
            )}
          >
            {value}
          </div>
          <Sparkline series={(series || []).map((v) => ({ value: Number(v) || 0 }))} width={88} height={28} stroke={CHART_PRIMARY} />
        </div>
        {delta != null && (
          <div
            className={cn(
              'mt-2 text-ui-caption font-medium',
              delta < 0 ? 'text-alert-fg' : 'text-ink-secondary'
            )}
          >
            {delta >= 0 ? '↑' : '↓'} {Math.abs(delta)}{deltaSuffix || '% vs prior'}
          </div>
        )}
        {sub && delta == null && (
          <div className="mt-2 text-ui-caption text-ink-secondary">{sub}</div>
        )}
      </CardBody>
    </Card>
  );
}

// ─── Revenue trend area (current vs prior overlay) ────────────────

// `current`/`prior` are arrays of { date, total }, one row per calendar day. We
// zip them by index (day-of-period), not by calendar date, so a 31-day "this
// month" overlays cleanly on a 30-day "last month."
export function RevenueTrendArea({ current = [], prior = [], height = 240 }) {
  const len = Math.max(current.length, prior.length);
  const data = Array.from({ length: len }, (_, i) => ({
    day: i + 1,
    current: current[i]?.total ?? null,
    prior: prior[i]?.total ?? null,
  }));
  return (
    <div role="img" aria-label="Revenue by day against the month before" style={{ height }}>
      <ResponsiveContainer
        width="100%"
        height="100%"
        minWidth={0}
        initialDimension={RESPONSIVE_INITIAL_DIMENSION}
      >
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
          <defs>
            <linearGradient id="rev-current" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={CHART_SUCCESS} stopOpacity={0.28} />
              <stop offset="100%" stopColor={CHART_SUCCESS} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis
            dataKey="day"
            interval="equidistantPreserveStart"
            tick={CHART_TICK_STYLE}
            tickLine={false}
            tickMargin={8}
            axisLine={{ stroke: CHART_GRID }}
          />
          <YAxis
            tick={CHART_TICK_STYLE}
            tickFormatter={fmtMoneyCompact}
            tickLine={false}
            axisLine={false}
            width={56}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_STYLE}
            formatter={(v, name) => [fmtMoney(v), name === 'current' ? 'Current' : 'Prior']}
            labelFormatter={(d) => `Day ${d}`}
          />
          <Area
            type="monotone"
            dataKey="prior"
            stroke={CHART_PRIOR}
            strokeWidth={1}
            strokeDasharray="3 3"
            fill="none"
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="current"
            stroke={CHART_SUCCESS}
            strokeWidth={1.75}
            fill="url(#rev-current)"
            dot={current.length === 1}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// ─── One line over time ───────────────────────────────────────────

// `data` rows carry a `label` for the axis. A null point breaks the line instead of drawing a false zero.
export function TrendLine({ data, dataKey, label, format, color = CHART_PRIMARY, height = 160, domain }) {
  return (
    <div role="img" aria-label={label} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={RESPONSIVE_INITIAL_DIMENSION}>
        <LineChart data={data} margin={{ top: 8, right: 24, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis dataKey="label" tick={CHART_TICK_STYLE} tickLine={false} tickMargin={8} axisLine={{ stroke: CHART_GRID }} interval="equidistantPreserveStart" />
          <YAxis tick={CHART_TICK_STYLE} tickFormatter={format} tickLine={false} axisLine={false} width={60} domain={domain} />
          <Tooltip contentStyle={CHART_TOOLTIP_STYLE} formatter={(v) => [v == null ? 'none' : format(v), label]} />
          <Line
            type="monotone"
            dataKey={dataKey}
            stroke={color}
            strokeWidth={1.75}
            dot={{ r: 2, fill: color, strokeWidth: 0 }}
            activeDot={{ r: 4 }}
            connectNulls={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

// ─── Review trend area (monthly Google-review count) ──────────────

// `trend` is an array of { month:'YYYY-MM', label:'Jul 2025', count, avgRating }.
// Reviews are a positive metric, so the area is filled with CHART_SUCCESS like
// the revenue trend. X-axis = the short month (e.g. 'Jul'), Y = monthly count.
export function ReviewTrendChart({ trend = [], height = 240 }) {
  if (!trend.length) return <EmptyState>No reviews yet</EmptyState>;
  const data = trend.map((t) => ({
    // Strip 'Jul 2025' → 'Jul'; fall back to the label or month key as-is.
    month: (t.label || t.month || '').split(' ')[0] || t.month,
    count: Number(t.count) || 0,
    avgRating: t.avgRating ?? null,
  }));
  return (
    <div style={{ height }}>
      <ResponsiveContainer
        width="100%"
        height="100%"
        minWidth={0}
        initialDimension={RESPONSIVE_INITIAL_DIMENSION}
      >
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
          <defs>
            <linearGradient id="review-count" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={CHART_SUCCESS} stopOpacity={0.28} />
              <stop offset="100%" stopColor={CHART_SUCCESS} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis
            dataKey="month"
            tick={{ fill: CHART_TICK, fontSize: 14 }}
            tickLine={false}
            axisLine={{ stroke: CHART_GRID }}
          />
          <YAxis
            tick={{ fill: CHART_TICK, fontSize: 14 }}
            allowDecimals={false}
            tickLine={false}
            axisLine={false}
            width={32}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_STYLE}
            formatter={(v, _name, p) => {
              const r = p?.payload?.avgRating;
              return [r != null ? `${v} reviews · ${r}★` : `${v} reviews`, 'Reviews'];
            }}
          />
          <Area
            type="monotone"
            dataKey="count"
            stroke={CHART_SUCCESS}
            strokeWidth={1.75}
            fill="url(#review-count)"
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// ─── Service mix ──────────────────────────────────────────────────

// `mix` is an array of { category, service_count, pct_of_total }.
export function ServiceMixBars({ mix = [] }) {
  if (!mix.length) return <EmptyState>No completed services this period</EmptyState>;
  return (
    <ul className="m-0 list-none space-y-3 p-0">
      {mix.map((m) => (
        <BarRow as="li" key={m.category} label={m.category} value={`${fmtInt(m.service_count)} · ${m.pct_of_total}%`} share={m.pct_of_total} />
      ))}
    </ul>
  );
}

// ─── Estimate funnel (horizontal bars) ────────────────────────────

// `funnel` { sent, viewed, accepted, declined, pending } counts what happened in
// the period; `cohort` counts only the quotes SENT in it. Every row shows the
// sent quotes' own count with its own share. The period's other views and
// decisions (older quotes, or quotes never sent) follow as "+N other", so a
// count and its percent always describe the same quotes.
function buildEstimateFunnelStages(funnel, cohort) {
  const all = funnel || {};
  // `pending` already counts only the sent quotes, so the cohort does not carry it.
  const own = cohort ? { ...cohort, pending: all.pending } : all;
  const sent = all.sent || 0;
  const stage = (label, key, dim) => {
    const count = own[key] || 0;
    return {
      label,
      count,
      other: Math.max(0, (all[key] || 0) - count),
      pct: sent > 0 && count <= sent ? Math.round((count / sent) * 100) : null,
      dim,
    };
  };
  return [
    stage('Sent', 'sent'),
    stage('Viewed', 'viewed'),
    stage('Accepted', 'accepted'),
    stage('Declined', 'declined', true),
    // Neither won nor lost yet — these are the follow-up work, so they earn a
    // visible row instead of hiding in the sent-minus-decided arithmetic.
    stage('Pending', 'pending', true),
  ];
}

export function EstimateFunnel({ funnel = {}, cohort = null, byService }) {
  // A short window like Today can have accepted/declined activity from quotes
  // sent on an earlier day even when sent === 0; only show empty when every
  // stage is zero.
  const stages = buildEstimateFunnelStages(funnel, cohort);
  if (!stages.some((s) => s.count + s.other > 0)) return <EmptyState>No estimates sent this period</EmptyState>;
  return (
    <div className="space-y-3">
      {stages.map((s) => (
        <BarRow
          key={s.label}
          label={s.label}
          value={(
            <>
              <span className="font-medium text-zinc-900">{s.count}</span>
              {s.pct != null && <span className="ml-2">{s.pct}%</span>}
              {s.other > 0 && <span className="ml-2">+{s.other} other</span>}
            </>
          )}
          share={s.pct}
          color={s.dim ? CHART_PRIOR : CHART_PRIMARY}
        />
      ))}

      {/* What leads asked for: the sent quotes by requested service, with how each stands now. */}
      {Array.isArray(byService) && byService.length > 0 && (
        <div className="border-0 border-t border-solid border-[var(--border-default)] pt-3">
          <div className="mb-2 text-14 font-medium text-ink-secondary">What leads asked for</div>
          <ul className="m-0 list-none space-y-2 p-0">
            {byService.map((s) => (
              <li key={s.service} className="flex flex-wrap items-baseline justify-between gap-x-3 text-14">
                <span className="min-w-0 text-zinc-900 [overflow-wrap:anywhere]">{s.service}</span>
                <span className="u-nums shrink-0 whitespace-nowrap text-ink-secondary">{serviceOutcome(s)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const serviceOutcome = ({ sent, won, lost, open }) => [
  `${fmtInt(sent)} sent`, `${fmtInt(won)} won`, `${fmtInt(lost)} lost`, open > 0 && `${fmtInt(open)} open`,
].filter(Boolean).join(' · ');

// ─── AR aging stacked bar ─────────────────────────────────────────

// `aging` { current, days_30, days_60, days_90, days_120, days_120_plus }. Six
// ST-style stacked segments on a green→red severity ramp so the oldest, least-
// collectible debt (91–120, 121+) stands out for collections triage; those two
// oldest buckets render in alert red.
export function AgingBar({ aging = {}, totalOutstanding, totalOverdue, height = 180 }) {
  const buckets = [
    { key: 'current',       label: 'Current',     amount: aging.current       || 0, fill: CHART_SUCCESS },
    { key: 'days_30',       label: '1–30 days',   amount: aging.days_30       || 0, fill: CHART_PRIMARY },
    { key: 'days_60',       label: '31–60 days',  amount: aging.days_60       || 0, fill: CHART_WARN },
    { key: 'days_90',       label: '61–90 days',  amount: aging.days_90        || 0, fill: '#FB923C' },
    { key: 'days_120',      label: '91–120 days', amount: aging.days_120      || 0, fill: '#F87171', severe: true },
    { key: 'days_120_plus', label: '121+ days',   amount: aging.days_120_plus || 0, fill: CHART_ALERT, severe: true },
  ];
  const total = buckets.reduce((s, b) => s + b.amount, 0);
  if (total === 0) return <EmptyState>No outstanding invoices</EmptyState>;
  return (
    <div>
      <div className="flex items-baseline justify-between mb-3">
        <div>
          <div className="u-nums text-22 font-medium tracking-tight">{fmtMoney(totalOutstanding ?? total)}</div>
          <div className="mt-1 text-ui-caption text-ink-secondary">Outstanding</div>
        </div>
        {totalOverdue != null && totalOverdue > 0 && (
          <div className="text-right">
            <div className="u-nums text-14 font-medium text-alert-fg">{fmtMoney(totalOverdue)}</div>
            <div className="mt-1 text-ui-caption text-ink-secondary">Overdue</div>
          </div>
        )}
      </div>
      <div className="h-3 flex rounded-sm overflow-hidden">
        {buckets.map((b) => b.amount > 0 && (
          <div key={b.key} style={{ width: `${(b.amount / total) * 100}%`, background: b.fill }} />
        ))}
      </div>
      <ul className="mt-4 grid grid-cols-3 gap-3 text-ui-caption md:grid-cols-6">
        {buckets.map((b) => (
          <li key={b.key} className="min-w-0">
            <div className="ui-label flex items-center gap-2 text-ink-secondary">
              <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: b.fill }} />
              <span className="truncate">{b.label}</span>
            </div>
            <div className={cn('u-nums mt-1 font-medium', b.severe && b.amount > 0 ? 'text-alert-fg' : 'text-zinc-900')}>
              {fmtMoneyCompact(b.amount)}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─── Revenue by city ──────────────────────────────────────────────

export function RevenueByCity({ cities = [] }) {
  if (!cities.length) return <EmptyState>No completed-service revenue this period</EmptyState>;
  const top = Math.max(...cities.map((c) => c.revenue || 0), 1);
  return (
    <ul className="m-0 list-none space-y-3 p-0">
      {cities.map((c) => (
        <BarRow as="li" key={c.city} label={c.city} value={`${fmtMoneyCompact(c.revenue)} · ${c.jobs} jobs`} share={(c.revenue / top) * 100} />
      ))}
    </ul>
  );
}

// ─── Today's completion gauge (radial) ────────────────────────────

export function CompletionGauge({ completed = 0, total = 0, remaining = 0, cancelled = 0, noShow = 0, skipped = 0 }) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const data = [{ name: 'Completed', value: pct, fill: CHART_SUCCESS }];
  return (
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(8rem,auto)] gap-4 items-center">
      <div style={{ height: 180 }}>
        <ResponsiveContainer
          width="100%"
          height="100%"
          minWidth={0}
          initialDimension={RESPONSIVE_INITIAL_DIMENSION}
        >
          <RadialBarChart
            innerRadius="68%"
            outerRadius="100%"
            data={data}
            startAngle={90}
            endAngle={90 - (pct / 100) * 360}
          >
            <RadialBar
              dataKey="value"
              background={{ fill: CHART_GRID }}
              cornerRadius={2}
              isAnimationActive={false}
            />
            <text
              x="50%" y="50%"
              textAnchor="middle"
              dominantBaseline="middle"
              fill="#18181B"
              style={{ fontSize: 28, fontWeight: 500, letterSpacing: '-0.02em' }}
            >
              {total === 0 ? '—' : `${pct}%`}
            </text>
          </RadialBarChart>
        </ResponsiveContainer>
      </div>
      <ul className="space-y-2 text-ui-caption">
        <Row label="Completed" value={completed} fill={CHART_SUCCESS} />
        <Row label="Remaining" value={remaining} fill={CHART_PRIMARY} />
        {skipped > 0 ? <Row label="Skipped" value={skipped} fill={CHART_PRIOR} dim /> : null}
        {noShow > 0 ? <Row label="No-show" value={noShow} fill={CHART_PRIOR} dim /> : null}
        {/* The rows above add up to this one. Cancelled visits are off the day, so they sit below it. */}
        <li className="pt-2 mt-2 flex items-baseline justify-between">
          <span className="ui-label text-ink-secondary">Scheduled today</span>
          <span className="u-nums font-medium">{total}</span>
        </li>
        {cancelled > 0 ? <Row label="Cancelled" value={cancelled} fill={CHART_PRIOR} dim /> : null}
      </ul>
    </div>
  );
}

function Row({ label, value, fill, dim }) {
  return (
    <li className="flex items-center gap-2 min-w-0">
      <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: fill }} />
      <span className={cn('truncate', dim && 'text-ink-tertiary')}>{label}</span>
      <span className="ml-auto u-nums">{value}</span>
    </li>
  );
}

// ─── Sales-capture speedometer (semicircle gauge) ─────────────────
//
// A 180° arc split into three zones (red 0–40, amber 40–70, green 70–100) with a
// needle at the capture rate. The money and the counts are in the line below the card.

// Map a gauge fraction t∈[0,1] to a point on the semicircle. The arc spans the
// TOP half: t=0 is the left end (180°), t=1 the right end (0°), so the angle
// sweeps 180°→0°. SVG y grows downward, so a point above the center has y < cy
// (we subtract the sin term).
function gaugePoint(cx, cy, radius, t) {
  const angle = Math.PI * (1 - t); // 0→π as t goes 1→0; here t→angle = (1−t)π
  return {
    x: cx + radius * Math.cos(angle),
    y: cy - radius * Math.sin(angle),
  };
}

// SVG path for the arc segment between two fractions (t0 → t1) along the
// semicircle. Uses a single arc command (sweep-flag 1 = clockwise across the
// top from left toward right as t increases).
function gaugeArcPath(cx, cy, radius, t0, t1) {
  const a = gaugePoint(cx, cy, radius, t0);
  const b = gaugePoint(cx, cy, radius, t1);
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} A ${radius} ${radius} 0 0 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
}

// Zone tone for the rate text + needle: <40 red, 40–69 amber, ≥70 green.
function captureZoneColor(rate) {
  if (rate == null || !Number.isFinite(rate)) return CHART_PRIOR;
  if (rate < 40) return CHART_ALERT;
  if (rate < 70) return CHART_WARN;
  return CHART_SUCCESS;
}

export function CaptureGauge({ captureRate, wonCount = 0, lostCount = 0 }) {
  const present = captureRate != null && Number.isFinite(Number(captureRate));
  const rate = present ? Math.max(0, Math.min(100, Number(captureRate))) : 0;
  const t = rate / 100;

  // Geometry: a 220-wide viewBox, center near the bottom so the semicircle
  // fills the top. Stroke width gives the colored band thickness.
  const W = 220;
  const cx = W / 2;
  const cy = 120;
  const radius = 92;
  const band = 16;

  // Three colored zones along the arc (fractions of the 0–100 scale).
  const zones = [
    { from: 0, to: 0.4, color: CHART_ALERT },
    { from: 0.4, to: 0.7, color: CHART_WARN },
    { from: 0.7, to: 1, color: CHART_SUCCESS },
  ];

  // Needle: a thin line from the hub to the rim at the current fraction,
  // pulled slightly inside the band so the tip sits on the colored arc.
  const needleColor = captureZoneColor(present ? rate : null);
  const tip = gaugePoint(cx, cy, radius - band - 4, t);

  return (
    <div className="flex flex-col items-center">
      <svg
        viewBox={`0 0 ${W} 140`}
        width="100%"
        style={{ maxWidth: 320 }}
        role="img"
        aria-label={`Capture rate ${present ? `${Math.round(rate)} percent` : 'unavailable'}`}
      >
        {/* Track underlay so the band reads as a continuous arc even at the
            zone seams. */}
        <path
          d={gaugeArcPath(cx, cy, radius, 0, 1)}
          fill="none"
          stroke={CHART_GRID}
          strokeWidth={band}
        />
        {/* Colored risk zones. */}
        {zones.map((z) => (
          <path
            key={z.from}
            d={gaugeArcPath(cx, cy, radius, z.from, z.to)}
            fill="none"
            stroke={present ? z.color : CHART_PRIOR}
            strokeWidth={band}
            opacity={present ? 1 : 0.35}
          />
        ))}
        {/* Needle + hub. */}
        {present && (
          <>
            <line
              x1={cx}
              y1={cy}
              x2={tip.x.toFixed(2)}
              y2={tip.y.toFixed(2)}
              stroke={needleColor}
              strokeWidth={3}
              strokeLinecap="round"
            />
            <circle cx={cx} cy={cy} r={5} fill={needleColor} />
          </>
        )}
        {/* Endpoint labels: 0% (left) and 100% (right). */}
        <text x={cx - radius} y={cy + 16} textAnchor="middle" fill={CHART_TICK} style={{ fontSize: 14, fontWeight: 400 }}>0%</text>
        <text x={cx + radius} y={cy + 16} textAnchor="middle" fill={CHART_TICK} style={{ fontSize: 14, fontWeight: 400 }}>100%</text>
      </svg>

      <div className="mt-1 text-center">
        <div className="u-nums text-28 font-medium leading-none text-zinc-900">{present ? `${Math.round(rate)}%` : '—'}</div>
        <div className="mt-1 text-14 text-ink-secondary">Capture rate</div>
        {/* Without a rate there is no sentence below that names these two. */}
        {!present && <div className="mt-1 text-14 text-ink-secondary">{fmtInt(wonCount)} won · {fmtInt(lostCount)} lost</div>}
      </div>
    </div>
  );
}

// ─── MRR trend (line + customer-count bars) ───────────────────────

// `trend` is an array of { month, mrr, customer_count }.
export function MrrTrendChart({ trend = [], height = 220 }) {
  if (!trend.length) return <EmptyState>No MRR history yet</EmptyState>;
  return (
    <div style={{ height }}>
      <ResponsiveContainer
        width="100%"
        height="100%"
        minWidth={0}
        initialDimension={RESPONSIVE_INITIAL_DIMENSION}
      >
        <LineChart data={trend} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis dataKey="month" tick={{ fill: CHART_TICK, fontSize: 14 }} tickLine={false} axisLine={{ stroke: CHART_GRID }} />
          <YAxis
            tick={{ fill: CHART_TICK, fontSize: 14 }}
            tickFormatter={fmtMoneyCompact}
            tickLine={false}
            axisLine={false}
            width={56}
          />
          <Tooltip
            contentStyle={CHART_TOOLTIP_STYLE}
            formatter={(v, name) => name === 'mrr' ? [fmtMoney(v), 'MRR'] : [v, 'Customers']}
          />
          <Line
            type="monotone"
            dataKey="mrr"
            stroke={CHART_SUCCESS}
            strokeWidth={1.75}
            dot={{ r: 2, fill: CHART_SUCCESS, strokeWidth: 0 }}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

// ─── Lead source attribution (horizontal bars) ────────────────────

// `bySource` is an array of { source, count, mrr_added }, ranked by count.
export function LeadSourceBars({ bySource = [], maxRows = 8 }) {
  if (!bySource.length) return <EmptyState>No new customers acquired this period</EmptyState>;
  const top = bySource.slice(0, maxRows);
  const max = Math.max(...top.map(r => r.count), 1);
  return (
    <ul className="space-y-2">
      {top.map((r) => (
        <li key={r.source}>
          <div className="mb-1 flex items-baseline justify-between text-ui-caption">
            <span className="text-zinc-900 truncate pr-2">{r.source}</span>
            <span className="u-nums">
              <span className="font-medium">{r.count}</span>
              <span className="text-ink-tertiary ml-2">{fmtMoneyCompact(r.mrr_added)} MRR</span>
            </span>
          </div>
          <div className="h-2 bg-surface-sunken rounded-sm overflow-hidden">
            <div className="h-full" style={{ width: `${(r.count / max) * 100}%`, background: CHART_PRIMARY }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

// ─── Retention cohort grid ────────────────────────────────────────

// Signup-cohort retention heatmap. Rows = the month a customer converted,
// columns = whole months since signup (M0 = signup month = 100% base), cell =
// % of that cohort still a live customer. Monochrome zinc heat (darker = higher
// retention); the % is always printed so small differences in the high range
// stay legible. Future cells (a cohort hasn't aged that far yet) are blank.
export function RetentionCohortGrid({ cohorts = [], maxOffset = 0 }) {
  // Toggle between headcount retention (% of customers still active) and
  // MRR-weighted retention (% of the cohort's recurring revenue still active).
  const [weight, setWeight] = useState("customers");
  if (!cohorts.length) return <EmptyState>Not enough customer history yet</EmptyState>;
  const mrrAvailable = cohorts.some(
    (c) => Array.isArray(c.retentionMrr) && c.retentionMrr.some((v) => v != null),
  );
  const byMrr = weight === "mrr" && mrrAvailable;
  const cols = Array.from({ length: maxOffset + 1 }, (_, i) => i);
  // Zinc-900 wash whose opacity tracks retention; text flips to white once the
  // wash is dark enough to keep contrast readable. Net MRR retention can exceed
  // 100% (expansion), so the fill is capped — the number still shows the real value.
  const cellStyle = (pct) => {
    const fill = Math.min(Math.max(pct, 0), 100) / 100;
    return {
      backgroundColor: `rgba(24, 24, 27, ${0.06 + fill * 0.84})`,
      color: pct >= 45 ? "#fff" : "#3f3f46",
    };
  };
  return (
    <UiSurface density="comfortable">
      {mrrAvailable && (
        // The explanation wraps under the switch on a narrow phone; the
        // switch itself never shrinks, so both labels stay whole.
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-3">
          <div className="inline-flex shrink-0 border-hairline border-zinc-300 rounded-sm overflow-hidden">
            {[["customers", "Customers"], ["mrr", "Net MRR"]].map(([k, lbl]) => (
              <Button
                key={k}
                type="button"
                onClick={() => setWeight(k)}
                variant={weight === k ? "primary" : "secondary"}
                className="px-3"
              >
                {lbl}
              </Button>
            ))}
          </div>
          <span className="text-ui-caption text-ink-secondary">
            {byMrr ? "net revenue retained — >100% = expansion" : "share of customers retained"}
          </span>
        </div>
      )}
      <div className="overflow-x-auto">
        <div className="min-w-max">
          <div className="flex items-center gap-1 mb-1">
            <div className="ui-label w-20 shrink-0 text-ink-secondary">Cohort</div>
            <div className="ui-label w-12 shrink-0 text-right text-ink-secondary">N</div>
            {cols.map((m) => (
              <div key={m} className="ui-label w-12 shrink-0 text-center text-ink-secondary">{`M${m}`}</div>
            ))}
          </div>
          {cohorts.map((c) => {
            const series = byMrr ? c.retentionMrr : c.retention;
            return (
              <div key={c.month} className="flex items-center gap-1 mb-1">
                <div className="w-20 shrink-0 truncate text-ui-caption text-ink-secondary">{c.label}</div>
                <div className="w-12 shrink-0 text-right u-nums text-ui-caption text-ink-secondary">{fmtInt(c.size)}</div>
                {cols.map((m) => {
                  const pct = series?.[m];
                  if (pct == null) return <div key={m} className="h-11 w-12 shrink-0" />;
                  const title = byMrr
                    ? `${c.label} · month ${m}: ${pct}% net revenue retention vs ${fmtMoney(c.baseMrr)} at signup${pct > 100 ? ' (expansion)' : ''}`
                    : `${c.label} · month ${m}: ${pct}% of ${c.size} retained`;
                  return (
                    <div
                      key={m}
                      className="flex h-11 w-12 shrink-0 items-center justify-center rounded-xs text-ui-caption u-nums"
                      style={cellStyle(pct)}
                      title={title}
                    >
                      {Math.round(pct)}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </UiSurface>
  );
}

// ─── Tech leaderboard ─────────────────────────────────────────────

// The unassigned row is work nobody is credited for (visits saved without a technician), so it is red.
export function TechLeaderboardBars({ leaderboard = [] }) {
  if (!leaderboard.length) return <EmptyState>No technician activity this period</EmptyState>;
  const top = Math.max(...leaderboard.map((t) => t.revenue || 0), 1);
  return (
    <ul className="m-0 list-none space-y-4 p-0">
      {leaderboard.map((t, i) => (
        <BarRow
          as="li"
          key={t.techId || `unassigned-${i}`}
          label={<span className={cn(t.unassigned && 'text-alert-fg')}>{i + 1}. {t.name} · {t.jobs} jobs</span>}
          value={fmtMoney(t.revenue)}
          share={(t.revenue / top) * 100}
          color={t.unassigned ? CHART_ALERT : CHART_SUCCESS}
        >
          <div className="mt-1 flex flex-wrap justify-between gap-x-3 text-14 text-ink-secondary u-nums">
            <span>{fmtMoney(t.rpmh)} per man-hour</span>
            <span className={cn(t.margin < 40 && 'font-medium text-alert-fg')}>{t.margin}% margin</span>
            <span className={cn(t.callbackRate >= 6 && 'font-medium text-alert-fg')}>{t.callbackRate}% callbacks</span>
          </div>
        </BarRow>
      ))}
    </ul>
  );
}

// ─── Where to put ad dollars ──────────────────────────────────────

// Channels banded by lifetime gross profit per marketing dollar (server/services/capital-allocation.js).
const CAP_TONE_COLOR = { great: CHART_SUCCESS, good: CHART_SUCCESS, warn: CHART_WARN, bad: CHART_ALERT, neutral: CHART_PRIOR };
const capColor = (tone) => CAP_TONE_COLOR[tone] || CHART_PRIOR;
const fmtRatio = (v) => (v == null ? '—' : `${v}:1`);
// The ratio covers 12 months of gross profit, so a longer payback has no exact number.
function fmtPaybackShort(m) {
  if (m == null || !Number.isFinite(Number(m))) return null;
  if (m > 12) return '>12 mo payback';
  if (m < 1) return '<1 mo payback';
  return `${Math.round(Number(m) * 10) / 10} mo payback`;
}
// The warning is the badge itself, never a tooltip.
function LowSamplePill({ n }) {
  return (
    <Badge tone="warn" className="shrink-0 whitespace-nowrap">
      Low sample · n={fmtInt(n)}
    </Badge>
  );
}

function CapitalHeadline({ h }) {
  const known = h.blendedLtvCac != null;
  const facts = [
    h.blendedCac != null && `CAC ${fmtMoney(h.blendedCac)}`,
    fmtPaybackShort(h.blendedPaybackMonths),
    h.blendedCustomers != null && `${fmtInt(h.blendedCustomers)} paid customers`,
  ].filter(Boolean).join(' · ');
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className="text-14 text-ink-secondary">Blended LTV : CAC</div>
        <div className="mt-1 u-nums text-28 font-medium leading-none" style={{ color: known ? capColor(h.blendedTone) : undefined }}>
          {fmtRatio(h.blendedLtvCac)}
        </div>
        {known && <div className="mt-2 text-14 text-ink-secondary">{facts}</div>}
      </div>
      <div className="flex flex-wrap gap-2">
        {h.blendedBandLabel && <Badge tone="neutral">{h.blendedBandLabel}</Badge>}
        {known && h.blendedConfidence === 'low' && <LowSamplePill n={h.blendedCustomers} />}
      </div>
    </div>
  );
}

function CapitalChannel({ c }) {
  const spend = c.allInSpend ?? c.adSpend;
  const facts = [
    c.bandLabel,
    c.cac > 0 && `CAC ${fmtMoney(c.cac)}`,
    fmtPaybackShort(c.paybackMonths),
    spend > 0 && `${fmtMoney(spend)} spend`,
    `${fmtInt(c.customers)} customer${c.customers === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' · ');
  return (
    <li className="border-0 border-t border-solid border-[var(--border-default)] py-3">
      <div className="flex items-center gap-2 text-14">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: capColor(c.tone) }} />
        <span className="min-w-0 truncate text-zinc-900">{c.source}</span>
        {c.confidence === 'low' && c.ltvCac != null && <LowSamplePill n={c.customers} />}
        <span className="ml-auto shrink-0 u-nums font-medium text-zinc-900">{fmtRatio(c.ltvCac)}</span>
      </div>
      <div className="mt-1 pl-4 text-14 text-ink-secondary">{facts}</div>
    </li>
  );
}

export function CapitalAllocationCard({ data }) {
  const channels = data?.channels || [];
  if (!channels.length) return <EmptyState>No ad spend tracked yet</EmptyState>;
  return (
    <UiSurface density="comfortable">
      <CapitalHeadline h={data.headline || {}} />
      <ul className="m-0 mt-3 list-none p-0">
        {channels.map((c) => <CapitalChannel key={c.sourceKey} c={c} />)}
      </ul>
    </UiSurface>
  );
}

// ─── Marketing attribution ────────────────────────────────────────

function ChannelChip({ channel }) {
  if (!channel) return null;
  return <Badge className="shrink-0">{channel}</Badge>;
}

// Merge calls-by-source + leads-by-source into one record per source name. A
// source can have calls but no leads (a tracking DID / "Unmapped — …") or leads
// but no calls (web "Unattributed"); hasCalls / hasLeads keep those distinct so
// the table shows "—" rather than a misleading 0.
function mergeAttributionRows(calls, leads) {
  const byName = new Map();
  const ensure = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        channel: null,
        sourceType: null,
        isActive: null,
        calls: 0,
        uniqueCallers: 0,
        leads: 0,
        booked: 0,
        conversionPct: null,
        revenue: null,
        cost: null,
        roi: null,
        hasCalls: false,
        hasLeads: false,
        hasRevenue: false,
      });
    }
    return byName.get(name);
  };
  // /calls-by-source groups by name + dialed number, and source names are not
  // unique, so one source can arrive as several rows — AGGREGATE them rather
  // than overwrite, or the table undercounts vs the funnel total. A NULL name
  // (call_log.to_phone IS NULL → COALESCE concat yields NULL) collapses to one
  // 'Unmapped' bucket so it never crashes the name sort.
  for (const c of calls) {
    const row = ensure(c.name || 'Unmapped');
    row.calls += c.calls || 0;
    row.uniqueCallers += c.uniqueCallers || 0;
    row.hasCalls = true;
    if (row.channel == null) row.channel = c.channel || null;
    if (row.sourceType == null) row.sourceType = c.sourceType ?? null;
    if (c.isActive === true) row.isActive = true;
    else if (row.isActive == null) row.isActive = c.isActive ?? null;
  }
  for (const l of leads) {
    const row = ensure(l.name || 'Unattributed');
    row.leads += l.leads || 0;
    row.booked += l.booked || 0;
    row.hasLeads = true;
    if (row.channel == null) row.channel = l.channel || null;
    if (row.sourceType == null) row.sourceType = l.sourceType ?? null;
    // Revenue/cost/ROI are already aggregated by source NAME server-side, so the
    // same value rides on every duplicate-named lead row — SET (not add) to avoid
    // double-counting when the client also merges those rows by name.
    if (l.revenue != null) {
      row.revenue = l.revenue;
      row.hasRevenue = true;
    }
    if (l.cost != null) row.cost = l.cost;
    if (l.roi != null) row.roi = l.roi;
  }
  // Recompute conversion from aggregated totals (a per-row pct can't be summed);
  // null for sources with no leads so the cell shows "—" and sorts as absent.
  for (const row of byName.values()) {
    row.conversionPct = row.hasLeads && row.leads > 0
      ? Math.round((row.booked / row.leads) * 1000) / 10
      : null;
  }
  return [...byName.values()];
}

// Sortable value for a metric, treating a metric the row doesn't have (a
// call-only DID has no leads; a lead-only web source has no calls) as null so
// it sorts last in BOTH directions — matching the "—" the cell renders.
const freeRevenue = (r) => r.roi != null && r.revenue > 0 && !r.cost; // a free Google listing has no finite ROI
function attributionMetric(row, key) {
  if (key === 'roi' && freeRevenue(row)) return Infinity;
  if ((key === 'calls' || key === 'uniqueCallers') && !row.hasCalls) return null;
  if ((key === 'leads' || key === 'booked' || key === 'conversionPct') && !row.hasLeads) return null;
  if (key === 'revenue' && !row.hasRevenue) return null;
  return row[key]; // roi is already null when absent
}

const DASH = '—';
const whenKnown = (known, text) => (known ? text : DASH);
function roiText(r) {
  if (r.roi == null) return DASH;
  if (freeRevenue(r)) return '∞';
  return `${Math.round(r.roi).toLocaleString()}%`;
}
const SCORECARD_COLUMNS = [
  { key: 'calls', label: 'Calls', text: (r) => whenKnown(r.hasCalls, fmtInt(r.calls)) },
  { key: 'uniqueCallers', label: 'Unique callers', text: (r) => whenKnown(r.hasCalls, fmtInt(r.uniqueCallers)) },
  { key: 'leads', label: 'Leads', text: (r) => whenKnown(r.hasLeads, fmtInt(r.leads)) },
  { key: 'booked', label: 'Booked', text: (r) => whenKnown(r.hasLeads, fmtInt(r.booked)) },
  { key: 'conversionPct', label: 'Booked %', text: (r) => whenKnown(r.conversionPct != null, `${r.conversionPct}%`) },
  { key: 'revenue', label: 'Revenue', text: (r) => whenKnown(r.hasRevenue, fmtMoneyCompact(r.revenue)) },
  { key: 'roi', label: 'ROI', text: roiText },
];

function sortAttributionRows(rows, key, dir) {
  const m = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === 'name') return (a.name || '').localeCompare(b.name || '') * m;
    // Absent metrics (a row that has no calls, or no leads) always sort last so
    // "—" cells don't float to the top of an ascending sort.
    const av = attributionMetric(a, key);
    const bv = attributionMetric(b, key);
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return av === bv ? 0 : (av - bv) * m; // ∞ - ∞ is not a number
  });
}

// Four numbers, not a funnel: web leads never call, so leads are not a share of calls.
function AttributionTotals({ calls, leads }) {
  const count = (n) => whenKnown(n != null, fmtInt(n));
  const tiles = [
    ['Calls', count(calls?.total_inbound_calls)],
    ['Leads', count(leads?.total_leads)],
    ['Booked', count(leads?.total_booked), leads?.overall_conversion_pct != null && `${leads.overall_conversion_pct}% of leads`],
    ['Won revenue', whenKnown(leads?.total_revenue != null, fmtMoneyCompact(leads?.total_revenue))],
  ];
  return (
    <dl className="m-0 mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
      {tiles.map(([label, value, note]) => (
        <div key={label} className="waves-surface-tile p-3 text-14 text-ink-secondary">
          <dt>{label}</dt>
          <dd className="m-0 mt-1">
            <span className="u-nums text-22 font-medium text-zinc-900">{value}</span>
            {note && <span className="ml-2 u-nums">{note}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// Rows without a real lead_sources.name cannot be filtered in the Leads list, so they do not open it.
const DRILL_BLOCKED_SOURCE_TYPES = new Set(['unattributed', 'unmapped']);
const canDrill = (r) => !!r.sourceType && !DRILL_BLOCKED_SOURCE_TYPES.has(r.sourceType) && r.hasLeads;

function SourceName({ r, onDrillSource }) {
  const name = canDrill(r) && onDrillSource
    ? <Button variant="ghost" className="min-w-0 justify-start px-0 text-left" aria-label={`View ${r.name} leads`} onClick={() => onDrillSource(r.name)}><span className="[overflow-wrap:anywhere]">{r.name}</span></Button>
    : <span className="min-w-0 [overflow-wrap:anywhere]">{r.name}</span>;
  return (
    <span className="flex min-w-0 items-center gap-2">
      {name}
      <ChannelChip channel={r.channel} />
      {r.sourceType === 'unmapped' && <Badge tone="alert" className="shrink-0">unmapped</Badge>}
    </span>
  );
}

// Every source with every number. On a phone each source is a short record of the numbers it has, and the
// column headings are hidden, so a Sort by list ranks the records there.
function SourceTable({ rows, sort, setSort, onDrillSource }) {
  const firstDir = (key) => (key === 'name' ? 'asc' : 'desc');
  const onSort = (key) => setSort((was) => (was.key === key ? { key, dir: was.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: firstDir(key) }));
  const columns = [{ key: 'name', label: 'Source' }, ...SCORECARD_COLUMNS];
  const heading = ({ key, label }) => (
    <TH key={key} align={key === 'name' ? 'left' : 'right'} aria-sort={sort.key === key ? `${sort.dir}ending` : undefined}>
      <Button variant="ghost" className="min-w-11 whitespace-nowrap px-1 max-[1100px]:invisible" onClick={() => onSort(key)}>
        {label}{sort.key === key && (sort.dir === 'desc' ? ' ↓' : ' ↑')}
      </Button>
    </TH>
  );
  return (
    <>
      <Field label="Sort by" className="mb-3 min-[1101px]:hidden">
        <Select value={sort.key} onChange={(e) => setSort({ key: e.target.value, dir: firstDir(e.target.value) })}>
          {columns.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
      <Table layout="records" aria-label="All sources">
        <THead><TR>{columns.map(heading)}</TR></THead>
        <TBody>
          {sortAttributionRows(rows, sort.key, sort.dir).map((r) => (
            <TR key={r.name}>
              <TD className="!align-middle"><SourceName r={r} onDrillSource={onDrillSource} /></TD>
              {SCORECARD_COLUMNS.map((c) => {
                const text = c.text(r);
                const low = c.key === 'conversionPct' && r.leads >= 5 && r.conversionPct < 20;
                return <TD key={c.key} data-label={c.label} align="right" nums className={cn('!align-middle', low && 'text-alert-fg', text === DASH && 'max-[1100px]:!hidden')}>{text}</TD>;
              })}
            </TR>
          ))}
        </TBody>
      </Table>
    </>
  );
}

const TOP_SOURCES = 6;

export function AttributionScorecard({ callsBySource, leadsBySource, channelMix, onDrillSource }) {
  const [showAll, setShowAll] = useState(false);
  const [sort, setSort] = useState({ key: 'leads', dir: 'desc' });
  const rows = mergeAttributionRows(callsBySource?.sources || [], leadsBySource?.sources || []);
  if (!rows.length) return <EmptyState>No attribution data in this window</EmptyState>;
  const byLeads = rows.filter((r) => r.leads > 0).sort((a, b) => b.leads - a.leads);
  const channels = channelMix?.channels || [];
  return (
    <UiSurface density="comfortable">
      <AttributionTotals calls={callsBySource} leads={leadsBySource} />
      {showAll ? <SourceTable rows={rows} sort={sort} setSort={setSort} onDrillSource={onDrillSource} /> : (
        <ul className="m-0 list-none space-y-3 p-0">
          {byLeads.slice(0, TOP_SOURCES).map((r) => (
            <BarRow
              as="li"
              key={r.name}
              label={<SourceName r={r} onDrillSource={onDrillSource} />}
              value={[`${fmtInt(r.leads)} leads`, r.booked > 0 && `${fmtInt(r.booked)} booked`, r.booked > 0 && r.hasRevenue && fmtMoneyCompact(r.revenue)].filter(Boolean).join(' · ')}
              share={(r.leads / byLeads[0].leads) * 100}
            />
          ))}
        </ul>
      )}
      <Button variant="ghost" className="mt-3" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
        {showAll ? 'Show top sources' : `Show all ${rows.length} sources`}
      </Button>
      {channels.length > 0 && (
        <div className="mt-4 border-0 border-t border-solid border-[var(--border-default)] pt-4">
          <div className="mb-3 text-14 font-medium text-ink-secondary">Channel mix · first contact</div>
          <ul className="m-0 list-none space-y-3 p-0">
            {channels.map((c) => (
              <BarRow as="li" key={c.channel} label={<span className="capitalize">{c.channel}</span>} value={`${fmtInt(c.leads)} · ${c.pctOfTotal}%`} share={c.pctOfTotal} />
            ))}
          </ul>
        </div>
      )}
    </UiSurface>
  );
}
