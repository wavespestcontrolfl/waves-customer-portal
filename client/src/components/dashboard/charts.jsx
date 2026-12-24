// admin-ui-standard: v1
// Dashboard charts. Colours come from the theme variables in chartPrimitives:
// green = revenue and healthy, blue = main data, amber = soft warning, red = failing only.

import { useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Badge, Button, Card, CardBody, Field, Select, Table, TBody, TD, TH, THead, TR, Tab, TabList, Tabs, UiSurface, cn } from '../ui';
import {
  CHART_INK,
  CHART_GRID,
  CHART_TICK,
  CHART_PRIOR,
  CHART_ALERT,
  CHART_PRIMARY,
  CHART_SUCCESS,
  CHART_WARN,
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
import useIsMobile from '../../hooks/useIsMobile';
import { AGING_LABELS } from '../../lib/aging-buckets';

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
export function TrendLine({ data, dataKey, label, format, tickFormat = format, color = CHART_PRIMARY, height = 160, domain }) {
  return (
    <div role="img" aria-label={label} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={RESPONSIVE_INITIAL_DIMENSION}>
        <LineChart data={data} margin={{ top: 8, right: 24, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={CHART_GRID} vertical={false} />
          <XAxis dataKey="label" tick={CHART_TICK_STYLE} tickLine={false} tickMargin={8} axisLine={{ stroke: CHART_GRID }} interval="equidistantPreserveStart" />
          <YAxis tick={CHART_TICK_STYLE} tickFormatter={tickFormat} tickLine={false} axisLine={false} width={60} domain={domain} />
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
    <div role="img" aria-label="Reviews by month" style={{ height }}>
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
            tick={CHART_TICK_STYLE}
            tickLine={false}
            tickMargin={8}
            axisLine={{ stroke: CHART_GRID }}
          />
          <YAxis
            tick={CHART_TICK_STYLE}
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

// ─── AR aging stacked bar ─────────────────────────────────────────

// Open invoices by age, green for current to red for the oldest, which are the hardest to collect.
const agingTone = (redPct) => `color-mix(in srgb, ${CHART_ALERT} ${redPct}%, ${CHART_WARN})`;
const AGING_FILLS = { current: CHART_SUCCESS, days_30: CHART_PRIMARY, days_60: CHART_WARN, days_90: agingTone(50), over_90: CHART_ALERT };

export function AgingBar({ aging = {}, totalOutstanding, totalOverdue }) {
  const buckets = AGING_LABELS.map(([key, label]) => ({ key, label, fill: AGING_FILLS[key], amount: aging[key] || 0 }));
  const total = buckets.reduce((sum, b) => sum + b.amount, 0);
  if (total === 0) return <EmptyState>No outstanding invoices</EmptyState>;
  return (
    <div className="text-14 text-ink-secondary">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <div>
          <div className="u-nums text-22 font-medium text-zinc-900">{fmtMoney(totalOutstanding ?? total)}</div>
          <div className="mt-1">Outstanding</div>
        </div>
        {totalOverdue > 0 && (
          <div className="text-right">
            <div className="u-nums text-22 font-medium text-alert-fg">{fmtMoney(totalOverdue)}</div>
            <div className="mt-1">Overdue</div>
          </div>
        )}
      </div>
      <div className="waves-progress-track flex h-3 overflow-hidden">
        {buckets.map((b) => b.amount > 0 && (
          <div key={b.key} style={{ width: `${(b.amount / total) * 100}%`, background: b.fill }} />
        ))}
      </div>
      <ul className="m-0 mt-4 grid list-none grid-cols-2 gap-3 p-0 md:grid-cols-5">
        {buckets.map((b) => (
          <li key={b.key} className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: b.fill }} />
              <span className="whitespace-nowrap">{b.label}</span>
            </div>
            <div className={cn('u-nums mt-1 font-medium', b.key === 'over_90' && b.amount > 0 ? 'text-alert-fg' : 'text-zinc-900')}>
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

// ─── Retention cohort grid ────────────────────────────────────────

// Rows are the month customers joined, columns the whole months since (M0 = the month itself), cells the share still
// active, darker for more. A phone shows four milestone months, so the grid never scrolls sideways inside the page.
function cohortColumns(maxOffset, isMobile) {
  const all = Array.from({ length: maxOffset + 1 }, (_, m) => m);
  if (!isMobile) return all;
  const milestones = [Math.min(1, maxOffset), 3, 6, maxOffset];
  return all.filter((m) => milestones.includes(m));
}

// Stays under half strength, so the theme's own text colour is readable on every cell. Revenue kept can pass 100%.
const cohortFill = (pct) => `color-mix(in srgb, ${CHART_PRIMARY} ${Math.round(Math.max(0, Math.min(pct, 100)) * 0.45)}%, transparent)`;

const COHORT_WEIGHTS = [
  ['retention', 'Customers'],
  ['retentionMrr', 'Net MRR'],
];

export function RetentionCohortGrid({ cohorts = [], maxOffset = 0 }) {
  const isMobile = useIsMobile();
  const [weight, setWeight] = useState('retention');
  if (!cohorts.length) return <EmptyState>Not enough customer history yet</EmptyState>;
  const hasRevenue = cohorts.some((c) => c.retentionMrr?.some((v) => v != null));
  const shown = hasRevenue ? weight : 'retention'; // a refresh can come back without revenue
  const cols = cohortColumns(maxOffset, isMobile);
  const cellTitle = (c, m, pct) => (shown === 'retentionMrr'
    ? `${c.label} · month ${m}: ${pct}% net revenue retention vs ${fmtMoney(c.baseMrr)} at signup`
    : `${c.label} · month ${m}: ${pct}% of ${c.size} retained`);
  return (
    <UiSurface className="text-14 text-ink-secondary">
      {hasRevenue && (
        <Tabs value={weight} onValueChange={setWeight} variant="section" className="mb-3">
          <TabList scrollable aria-label="Retention of">
            {COHORT_WEIGHTS.map(([key, label]) => <Tab key={key} value={key}>{label}</Tab>)}
          </TabList>
        </Tabs>
      )}
      {shown === 'retentionMrr' && <div className="mb-3">Net revenue retained. Over 100% = expansion.</div>}
      <table aria-label="Retention by month joined" className="-mx-1 w-[calc(100%+8px)] table-fixed border-separate border-spacing-1">
        <thead>
          <tr>
            <th scope="col" className="w-16 p-0 text-left font-medium">Joined</th>
            <th scope="col" className="w-8 p-0 text-right font-medium">N</th>
            {cols.map((m) => <th key={m} scope="col" className="p-0 text-center font-medium">{`M${m}`}</th>)}
          </tr>
        </thead>
        <tbody>
          {cohorts.map((c) => (
            <tr key={c.month}>
              <th scope="row" className="whitespace-nowrap p-0 text-left font-normal">{c.label}</th>
              <td className="p-0 text-right u-nums">{fmtInt(c.size)}</td>
              {cols.map((m) => {
                const pct = c[shown]?.[m];
                if (pct == null) return <td key={m} className="p-0" />;
                return (
                  <td
                    key={m}
                    className="h-9 rounded-[6px] p-0 text-center u-nums text-zinc-900"
                    style={{ background: cohortFill(pct) }}
                    title={cellTitle(c, m, pct)}
                  >
                    {Math.round(pct)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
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

// ─── Lead sources ─────────────────────────────────────────────────

// Lead sources ranked by first-year profit after the cost to win, last 90 days
// (server/services/capital-allocation.js, dashboard plan step 3).
const signedMoney = (v) => (v < 0 ? `−${fmtMoney(-v)}` : fmtMoney(v));
function profitColor(v) {
  if (v < 0) return CHART_ALERT;
  return v > 0 ? CHART_SUCCESS : CHART_PRIOR;
}

// The warning is the badge itself, never a tooltip.
function LowSamplePill({ n }) {
  return (
    <Badge tone="warn" className="shrink-0 whitespace-nowrap">
      Low sample · n={fmtInt(n)}
    </Badge>
  );
}

// Cost per new plan customer, or why there is none. Only the costs recorded for
// a source without ad spend count, so its true cost is at least that much.
function planCostText(c, spend) {
  if (!(spend > 0)) return 'No cost recorded';
  const floor = c.partialCost ? 'At least ' : '';
  if (c.costPerPlanCustomer == null) return `${floor}${fmtMoney(spend)} spent, no plan customer`;
  return `${floor}${fmtMoney(c.costPerPlanCustomer)} per new plan customer`;
}

function LeadSourceRow({ c }) {
  const spend = c.allInSpend ?? c.adSpend ?? 0;
  // Non-breaking spaces keep each number with its word, and each dot with the words
  // before it, so a wrapped phone line never starts with a dot.
  const leads = c.leads > 0 ? `${c.closeRate}%\u00a0close\u00a0· ${fmtInt(c.leads)}\u00a0lead${c.leads === 1 ? '' : 's'}` : 'No leads';
  return (
    <li className="border-0 border-t border-solid border-[var(--border-default)] py-3">
      <div className="flex items-center gap-2 text-14">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: profitColor(c.profitAfterCost) }} />
        <span className="min-w-0 truncate text-zinc-900">{c.source}</span>
        {c.confidence === 'low' && spend > 0 && c.customers > 0 && <LowSamplePill n={c.customers} />}
        <span className="ml-auto shrink-0 u-nums font-medium text-zinc-900">{signedMoney(c.profitAfterCost)}</span>
      </div>
      <div className="mt-1 pl-4 text-14 text-ink-secondary">{planCostText(c, spend)}&nbsp;· {leads}</div>
    </li>
  );
}

export function CapitalAllocationCard({ data }) {
  const channels = data?.channels || [];
  if (!channels.length) return <EmptyState>No leads in the last 90 days</EmptyState>;
  return (
    <UiSurface density="comfortable">
      <div className="flex justify-between gap-3 text-14 text-ink-secondary">
        <span>Lead source</span>
        <span>First-year profit after cost</span>
      </div>
      <ul className="m-0 mt-2 list-none p-0">
        {channels.map((c) => <LeadSourceRow key={c.sourceKey} c={c} />)}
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
