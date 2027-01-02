// admin-ui-standard: v1
// Dashboard charts. Colours come from the theme variables in chartPrimitives: full blue for the point, pale blue for what
// it is compared with, red only for what failed or was lost.

import { useState } from 'react';
import { channelHeadline } from '../../lib/adsHeadlines';
import { formatETDateOnly } from '../../lib/timezone';
import { BarRows, Exhibit } from './exhibits';
import SmoothLine from './SmoothLine';
import { leader } from './slide-parts';
import { Badge, Button, Card, CardBody, Field, Select, Table, TBody, TD, TH, THead, TR, Tab, TabList, Tabs, UiSurface, cn } from '../ui';
import {
  CHART_INK,
  CHART_GRID,
  CHART_TICK,
  CHART_PRIOR,
  CHART_ALERT,
  CHART_BAR,
  CHART_BAR_SOFT,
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
} from './chartPrimitives';
import useIsMobile from '../../hooks/useIsMobile';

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

// ─── Revenue by day ───────────────────────────────────────────────

// `current`/`prior` are arrays of { date, total }, one row per calendar day, side by side by day of the period. The server
// sends as many days of the earlier month as have passed in this one. `names` are the two lines in the key.
export function RevenueTrendArea({ current = [], prior = [], names = [] }) {
  if (!current.length) return <EmptyState>No revenue this period</EmptyState>;
  const many = current.length > 1;
  const points = current.map(({ date, total }, i) => {
    const before = prior[i]?.total;
    const name = formatETDateOnly(date, { month: 'short', day: 'numeric' });
    return {
      key: date, name, label: name, value: total ?? null, text: total == null ? "no figure" : fmtMoneyCompact(total),
      spoken: before == null ? fmtMoney(total) : `${fmtMoney(total)}, ${fmtMoney(before)} the month before`,
      ...(prior.length > 0 && { soft: before ?? null }),
    };
  });
  return (
    <>
      <SmoothLine points={points} label="Revenue by day against the month before" />
      {many && prior.length > 0 && names[1] && <ChartKey items={[[names[0], CHART_BAR], [names[1], CHART_BAR_SOFT]]} />}
    </>
  );
}

// Which line is which, as the key of a split bar reads.
function ChartKey({ items }) {
  return (
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-14 text-ink-secondary">
      {items.map(([words, color]) => (
        <span key={words} className="flex items-center gap-1.5">
          <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[3px]" style={{ background: color }} />{words}
        </span>
      ))}
    </div>
  );
}

// The one that leads in full blue, the rest pale; all in full blue when two share the lead.
const rankColor = (item, top) => (!top || item === top ? CHART_BAR : CHART_BAR_SOFT);

// ─── Revenue by city ──────────────────────────────────────────────

export function RevenueByCity({ cities = [] }) {
  if (!cities.length) return <EmptyState>No completed-service revenue this period</EmptyState>;
  const top = leader(cities.filter((c) => !['Other', 'Unknown'].includes(c.city)), (c) => c.revenue);
  return (
    <BarRows rows={cities.map((c) => (
      { key: c.city, label: c.city, amount: c.revenue || 0, value: `${fmtMoneyCompact(c.revenue)} · ${c.jobs} jobs`, color: rankColor(c, top) }
    ))} />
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
const cohortFill = (pct) => `color-mix(in srgb, ${CHART_BAR} ${Math.round(Math.max(0, Math.min(pct, 100)) * 0.45)}%, transparent)`;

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
  const first = leader(leaderboard.filter((t) => !t.unassigned), (t) => t.revenue || 0);
  return (
    <ul className="m-0 list-none space-y-4 p-0">
      {leaderboard.map((t, i) => (
        <BarRow
          as="li"
          thick
          key={t.techId || `unassigned-${i}`}
          label={<span className={cn(t.unassigned && 'text-alert-fg')}>{i + 1}. {t.name} · {t.jobs} jobs</span>}
          value={fmtMoney(t.revenue)}
          share={(t.revenue / top) * 100}
          color={t.unassigned ? CHART_ALERT : rankColor(t, first)}
        >
          <div className="mt-1 flex flex-wrap justify-between gap-x-3 text-14 text-ink-secondary u-nums">
            <span>{t.rpmh == null ? '—' : fmtMoney(t.rpmh)} per man-hour</span>
            <span className={cn(t.margin != null && t.margin < 40 && 'font-medium text-alert-fg')}>{t.margin == null ? '—' : `${t.margin}%`} margin</span>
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

function LeadSourceRow({ c, top, most }) {
  const spend = c.allInSpend ?? c.adSpend ?? 0;
  // Non-breaking spaces keep each number with its word, and each dot with the words
  // before it, so a wrapped phone line never starts with a dot.
  const leads = c.leads > 0 ? `${c.closeRate}%\u00a0close\u00a0· ${fmtInt(c.leads)}\u00a0lead${c.leads === 1 ? '' : 's'}` : 'No leads';
  const loss = c.profitAfterCost < 0;
  const name = (
    <span className="flex flex-wrap items-center gap-2">
      {c.source}
      {c.confidence === 'low' && spend > 0 && c.customers > 0 && <LowSamplePill n={c.customers} />}
    </span>
  );
  return (
    <BarRow as="li" thick label={name} value={<span className={cn(loss && 'text-alert-fg')}>{signedMoney(c.profitAfterCost)}</span>}
      share={(Math.abs(c.profitAfterCost) / most) * 100} color={loss ? CHART_ALERT : rankColor(c, top)}>
      <div className="mt-1 text-14 text-ink-secondary">{planCostText(c, spend)}&nbsp;· {leads}</div>
    </BarRow>
  );
}

export function CapitalAllocationCard({ data }) {
  const channels = data?.channels || [];
  if (!channels.length) return <EmptyState>No leads in the last 90 days</EmptyState>;
  const top = leader(channels, (c) => c.profitAfterCost);
  const most = Math.max(1, ...channels.map((c) => Math.abs(c.profitAfterCost || 0)));
  return (
    <UiSurface density="comfortable">
      <div className="flex justify-between gap-3 text-14 text-ink-secondary">
        <span>Lead source</span>
        <span>First-year profit after cost</span>
      </div>
      <ul className="m-0 mt-3 list-none space-y-4 p-0">
        {channels.map((c) => <LeadSourceRow key={c.sourceKey} c={c} top={top} most={most} />)}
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
    <dl className="m-0 mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
      {tiles.map(([label, value, note]) => (
        <div key={label} className="text-14 text-ink-secondary">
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
        <Select data-swipe-free value={sort.key} onChange={(e) => setSort({ key: e.target.value, dir: firstDir(e.target.value) })}>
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
  if (!rows.length) return null;
  const byLeads = rows.filter((r) => r.leads > 0).sort((a, b) => b.leads - a.leads);
  const first = leader(byLeads.filter((r) => r.name !== 'Unattributed'), (r) => r.leads);
  const channels = channelMix?.channels || [];
  return (
    <UiSurface density="comfortable">
      <AttributionTotals calls={callsBySource} leads={leadsBySource} />
      {showAll ? <SourceTable rows={rows} sort={sort} setSort={setSort} onDrillSource={onDrillSource} /> : (
        <ul className="m-0 list-none space-y-3 p-0 [&_button]:-my-3 [&_button]:!text-[var(--text-primary)]">
          {byLeads.slice(0, TOP_SOURCES).map((r) => (
            <BarRow
              as="li"
              thick
              color={rankColor(r, first)}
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
        <div className="mt-6">
          <Exhibit card={false} headline={channelHeadline(channels)}>
            <BarRows max={100} rows={channels.map((c) => (
              { key: c.channel, label: <span className="capitalize">{c.channel.replace(/_/g, ' ')}</span>, amount: c.pctOfTotal, color: rankColor(c, leader(channels, (x) => x.leads)), value: `${fmtInt(c.leads)} · ${c.pctOfTotal}%` }
            ))} />
          </Exhibit>
        </div>
      )}
    </UiSurface>
  );
}
