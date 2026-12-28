// admin-ui-standard: v1
import { useState, useEffect, useCallback, useRef } from "react";
import { Badge, Button, Card, CardHeader, CardTitle, Field, Input, Table, TBody, TD, TH, THead, TR, UiSurface, cn } from "../../../components/ui";
import useIsMobile from "../../../hooks/useIsMobile";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { utilizationWords } from "../../../lib/teamHeadlines";
import { addStaffCalendarDays as addDays } from "../../../lib/staffTimeDate";
import { adminFetch, dayWords, errMessage, fmt, resolveLaborRate, ymdOnly } from "./staffShared";

const formatRateLabel = (rate) => (Number.isInteger(rate) ? `$${rate}` : `$${rate.toFixed(2)}`);
const hrs = (min) => (parseFloat(min || 0) / 60).toFixed(1);

// Colour marks a problem only (the admin tokens have no green): amber to watch, red for a miss; a good number
// stays plain. band(value, okAt, warnAt): at or above okAt is fine, at or above warnAt is amber, below is red.
const TONE_TEXT = { warn: "text-warn-fg", alert: "text-alert-fg" };
const band = (value, okAt, warnAt) => (value == null || value >= okAt ? null : value >= warnAt ? "warn" : "alert");

// Average estimated and actual minutes for a row; the variance only when the row has an estimate.
function minutesOf(row) {
  const hasEst = row.avg_estimated != null && Number.isFinite(parseFloat(row.avg_estimated));
  const est = hasEst ? parseFloat(row.avg_estimated) : null;
  const act = parseFloat(row.avg_actual || 0);
  return { est, act, variance: hasEst ? act - est : null };
}

const signed = (n, unit = "") => `${n > 0 ? "+" : ""}${n.toFixed(0)}${unit}`;

// A number cell: right-aligned figures; amber or red only when its tone says so; a missing value reads "—".
function NumCell({ label, tone, children }) {
  return (
    <TD data-label={label} nums align="right" className={cn(tone && TONE_TEXT[tone], children === "—" && "text-ink-secondary")}>
      {children}
    </TD>
  );
}

// One card per read-out. A phone shows each row as a record under its first column; a wide screen shows a table.
function Section({ title, say, note, empty, children }) {
  return (
    <Card role="region" aria-label={title} className="min-w-0 overflow-hidden">
      <CardHeader className="grid gap-1">
        <CardTitle className="m-0">{say || title}</CardTitle>
        {note && <p className="m-0 text-ui-caption text-ink-secondary">{note}</p>}
      </CardHeader>
      {empty ? <p className="m-0 px-4 py-3 text-ui-body text-ink-secondary">{empty}</p> : children}
    </Card>
  );
}

function ServiceTypeTable({ stats }) {
  return (
    <Section title="Actual vs estimated by service" empty={stats.length ? null : "No job data in this period."}>
      <Table aria-label="Actual vs estimated by service" layout="records">
        <THead>
          <TR>
            <TH>Service</TH><TH align="right">Jobs</TH><TH align="right">Avg est (min)</TH>
            <TH align="right">Avg actual (min)</TH><TH align="right">Variance</TH><TH align="right">Accuracy</TH>
          </TR>
        </THead>
        <TBody>
          {stats.map((s) => {
            const { est, act, variance } = minutesOf(s);
            const accuracy = variance != null && est > 0 ? Math.max(0, Math.min(100, (1 - Math.abs(variance) / est) * 100)) : null;
            return (
              <TR key={s.svc_type}>
                <TD className="font-medium">{s.svc_type}</TD>
                <NumCell label="Jobs">{s.job_count}</NumCell>
                <NumCell label="Avg est (min)">{est == null ? "—" : est.toFixed(0)}</NumCell>
                <NumCell label="Avg actual (min)">{act.toFixed(0)}</NumCell>
                <NumCell label="Variance" tone={variance > 0 ? "alert" : null}>{variance == null ? "—" : signed(variance)}</NumCell>
                <NumCell label="Accuracy" tone={band(accuracy, 80, 60)}>{accuracy == null ? "—" : `${accuracy.toFixed(0)}%`}</NumCell>
              </TR>
            );
          })}
        </TBody>
      </Table>
    </Section>
  );
}

function ComparisonTable({ rows }) {
  return (
    <Section title="Service time by tech" empty={rows.length ? null : "No comparison data."}>
      <Table aria-label="Service time by tech" layout="records">
        <THead>
          <TR>
            <TH>Tech</TH><TH>Service</TH><TH align="right">Jobs</TH>
            <TH align="right">Avg est</TH><TH align="right">Avg actual</TH><TH align="right">Variance</TH>
          </TR>
        </THead>
        <TBody>
          {rows.map((c, i) => {
            const { est, act, variance } = minutesOf(c);
            return (
              <TR key={i}>
                <TD className="font-medium">{c.tech_name}</TD>
                <TD data-label="Service">{c.svc_type}</TD>
                <NumCell label="Jobs">{c.job_count}</NumCell>
                <NumCell label="Avg est">{est == null ? "—" : `${est.toFixed(0)} min`}</NumCell>
                <NumCell label="Avg actual">{act.toFixed(0)} min</NumCell>
                <NumCell label="Variance" tone={variance > 0 ? "alert" : null}>{variance == null ? "—" : signed(variance, " min")}</NumCell>
              </TR>
            );
          })}
        </TBody>
      </Table>
    </Section>
  );
}

function EfficiencyTable({ rows }) {
  return (
    <Section
      title="Efficiency"
      empty={rows.length ? null : "No efficiency data yet."}
    >
      <Table aria-label="Efficiency" layout="records">
        <THead>
          <TR>
            <TH>Tech</TH><TH align="right">Budget hrs</TH><TH align="right">Clocked hrs</TH>
            <TH align="right">Efficiency</TH><TH align="right">Jobs with a budget</TH>
          </TR>
        </THead>
        <TBody>
          {rows.map((e) => (
            <TR key={e.technician_id}>
              <TD className="font-medium">{e.tech_name}</TD>
              <NumCell label="Budget hrs">{hrs(e.budget_minutes)}</NumCell>
              <NumCell label="Clocked hrs">{hrs(e.shift_minutes)}</NumCell>
              <NumCell label="Efficiency" tone={band(e.efficiency_pct, 70, 50)}>{e.efficiency_pct == null ? "—" : `${e.efficiency_pct}%`}</NumCell>
              <NumCell label="Jobs with a budget">{e.jobs_with_budget || 0} of {e.jobs || 0}</NumCell>
            </TR>
          ))}
        </TBody>
      </Table>
    </Section>
  );
}

function LoadAheadTable({ weeks, trailing }) {
  const note = trailing && trailing.avg_job_minutes_per_week != null
    ? `Last ${trailing.weeks || 4} weeks averaged ${hrs(trailing.avg_job_minutes_per_week)} job hours and ${hrs(trailing.avg_shift_minutes_per_week)} shift hours a week.`
    : null;
  return (
    <Section title="Booked ahead" note={note} empty={weeks.length ? null : "No booked-ahead data."}>
      <Table aria-label="Booked ahead" layout="records">
        <THead>
          <TR><TH>Week of</TH><TH align="right">Stops</TH><TH align="right">Planned hours</TH></TR>
        </THead>
        <TBody>
          {weeks.map((w) => (
            <TR key={w.week_start}>
              <TD className="font-medium">{dayWords(w.week_start)}</TD>
              <NumCell label="Stops">{w.stops || 0}</NumCell>
              <NumCell label="Planned hours">{hrs(w.planned_minutes)}</NumCell>
            </TR>
          ))}
        </TBody>
      </Table>
    </Section>
  );
}

// Revenue per man-hour: the latest week, and the 4-week average weighted by shift hours (a plain mean of the weekly
// figures when no shift minutes came back), against the configured labor rate.
function RpmhTable({ rows, rate }) {
  const byTech = new Map();
  for (const r of rows) {
    if (!byTech.has(r.technician_id)) byTech.set(r.technician_id, { name: r.tech_name, weeks: [] });
    byTech.get(r.technician_id).weeks.push(r);
  }
  const benchmark = `vs ${formatRateLabel(rate)} benchmark`;
  return (
    <Section title="Revenue per man-hour" empty={byTech.size ? null : "No revenue per man-hour data yet."}>
      <Table aria-label="Revenue per man-hour" layout="records">
        <THead>
          <TR>
            <TH>Tech</TH><TH align="right">Latest week</TH><TH align="right">4-week avg</TH>
            <TH align="right">{benchmark}</TH><TH>Status</TH>
          </TR>
        </THead>
        <TBody>
          {[...byTech.entries()].map(([id, { name, weeks }]) => {
            const sorted = [...weeks].sort((a, b) => ymdOnly(a.week_start).localeCompare(ymdOnly(b.week_start)));
            const revenue = sorted.reduce((s, w) => s + parseFloat(w.total_revenue || 0), 0);
            const shiftMin = sorted.reduce((s, w) => s + parseFloat(w.total_shift_minutes || 0), 0);
            const meanOfWeeks = sorted.length ? sorted.reduce((s, w) => s + parseFloat(w.avg_rpmh || 0), 0) / sorted.length : 0;
            const avg4 = shiftMin > 0 ? revenue / (shiftMin / 60) : meanOfWeeks;
            const vs = avg4 - rate;
            const tone = band(vs, 0, -10);
            return (
              <TR key={id}>
                <TD className="font-medium">{name}</TD>
                <NumCell label="Latest week">{fmt(sorted[sorted.length - 1]?.avg_rpmh)}</NumCell>
                <NumCell label="4-week avg">{fmt(avg4)}</NumCell>
                <NumCell label={benchmark} tone={tone}>{vs >= 0 ? "+" : "−"}{fmt(Math.abs(vs))}</NumCell>
                <TD data-label="Status"><Badge tone={tone || "strong"}>{vs >= 0 ? "Above benchmark" : "Below benchmark"}</Badge></TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
    </Section>
  );
}

// The team's job time out of its clocked time each week, oldest week first. Only people who did jobs that week: an office
// week has none.
function utilizationWeeks(trend) {
  const byWeek = new Map();
  for (const o of trend) {
    const week = ymdOnly(o.week_start);
    const [job, shift] = [parseFloat(o.total_job_minutes || 0), parseFloat(o.total_shift_minutes || 0)];
    if (!(job > 0 && shift > 0)) continue;
    const all = byWeek.get(week) || { job: 0, shift: 0 };
    byWeek.set(week, { job: all.job + job, shift: all.shift + shift });
  }
  return [...byWeek.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([week, { job, shift }]) => ({
    week,
    util: Math.min(100, (job / shift) * 100),
  }));
}

// One series, so no legend. The theme variables repaint the line, grid and text in the dark theme. The readout above
// the plot shows the latest week; hovering or tapping a week shows that week under a guide line.
function UtilizationChart({ weeks }) {
  const isMobile = useIsMobile(640);
  const [active, setActive] = useState(null);
  const w = isMobile ? 300 : 600;
  const h = 160;
  const pad = { t: 30, r: 20, b: 30, l: 44 };
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const step = innerW / Math.max(weeks.length - 1, 1);
  const yOf = (pct) => pad.t + innerH - (pct / 100) * innerH;
  const points = weeks.map((wk, i) => ({ ...wk, x: pad.l + i * step, y: yOf(wk.util) }));
  const last = points[points.length - 1];
  const hovered = active == null ? null : points[active];
  const shown = hovered || last;
  return (
    <svg role="img" aria-label={`Utilization by week over ${points.length} weeks; latest ${last.util.toFixed(0)}%`} width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMinYMid meet" className="block" onMouseLeave={() => setActive(null)}>
      <text x={pad.l} y={16} fontSize={14} fontWeight={500} fill="var(--text-primary)">
        {`Week of ${formatETDateOnly(shown.week, { month: "short", day: "numeric" })}: ${shown.util.toFixed(0)}%`}
      </text>
      {[0, 50, 100].map((v) => (
        <g key={v}>
          <line x1={pad.l} y1={yOf(v)} x2={w - pad.r} y2={yOf(v)} stroke="var(--border-default)" strokeWidth={1} />
          <text x={pad.l - 4} y={yOf(v) + 5} textAnchor="end" fontSize={14} fill="var(--text-secondary)">{v}%</text>
        </g>
      ))}
      <line x1={pad.l} y1={yOf(70)} x2={w - pad.r} y2={yOf(70)} stroke="var(--text-secondary)" strokeWidth={1} strokeDasharray="4 3" />
      {/* Inside the plot, above the line: a 14px label past the right edge would widen the page on a phone. */}
      <text x={pad.l + 4} y={yOf(70) - 4} fontSize={14} fill="var(--text-secondary)">70% target</text>
      {hovered && <line x1={hovered.x} y1={pad.t} x2={hovered.x} y2={pad.t + innerH} stroke="var(--text-secondary)" strokeWidth={1} />}
      <path d={points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ")} fill="none" stroke="var(--waves-ocean)" strokeWidth={2} />
      {points.map((p, i) => (
        <g key={p.week}>
          <circle cx={p.x} cy={p.y} r={4} fill="var(--waves-ocean)" stroke="var(--surface-primary)" strokeWidth={2} />
          {i % (isMobile ? 3 : 2) === 0 && (
            <text x={p.x} y={h - 5} textAnchor="middle" fontSize={14} fill="var(--text-secondary)">{p.week.slice(5).replace("-", "/")}</text>
          )}
        </g>
      ))}
      {/* A hit area one column wide per week, so a thumb finds a week without landing on its dot. */}
      {points.map((p, i) => (
        <rect key={`hit-${p.week}`} data-week={p.week} x={p.x - step / 2} y={pad.t} width={step} height={innerH} fill="transparent" onMouseEnter={() => setActive(i)} onClick={() => setActive(i)} />
      ))}
    </svg>
  );
}

function UtilizationSection({ trend }) {
  const weeks = utilizationWeeks(trend);
  return (
    <Section title="Utilization, last 12 weeks" say={weeks.length > 0 && utilizationWords(weeks.at(-1).util)} note={weeks.length > 0 && "Utilization, last 12 weeks"} empty={weeks.length ? null : "No trend data yet."}>
      <div className="px-4 py-3"><UtilizationChart weeks={weeks} /></div>
    </Section>
  );
}

// Weeks with overtime only, grouped by tech in the order the server lists them. Over 5 hours is high.
function OvertimeTable({ trend }) {
  const byTech = new Map();
  for (const o of trend) {
    const name = o.tech_name || "Unknown";
    if (!byTech.has(name)) byTech.set(name, []);
    byTech.get(name).push(o);
  }
  const rows = [...byTech.entries()].flatMap(([name, list]) =>
    list.filter((r) => parseFloat(r.overtime_minutes || 0) > 0).map((r) => ({ name, week: r.week_start, ot: parseFloat(r.overtime_minutes) / 60 })),
  );
  const empty = rows.length ? null : trend.length ? "No overtime recorded." : "No overtime data.";
  return (
    <Section title="Weekly overtime" empty={empty}>
      <Table aria-label="Weekly overtime" layout="records">
        <THead>
          <TR><TH>Tech</TH><TH>Week of</TH><TH align="right">OT hours</TH><TH>Flag</TH></TR>
        </THead>
        <TBody>
          {rows.map((r, i) => (
            <TR key={`${r.name}-${i}`}>
              <TD className="font-medium">{r.name}</TD>
              <TD data-label="Week of">{dayWords(r.week)}</TD>
              <NumCell label="OT hours" tone={r.ot > 5 ? "alert" : "warn"}>{r.ot.toFixed(1)}</NumCell>
              <TD data-label="Flag"><Badge tone={r.ot > 5 ? "alert" : "warn"}>{r.ot > 5 ? "High OT" : "OT"}</Badge></TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </Section>
  );
}

export function AnalyticsTab() {
  const [data, setData] = useState(null);
  const [comparison, setComparison] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const reqSeqRef = useRef(0);
  const [range, setRange] = useState({
    start: addDays(etDateString(), -30),
    end: etDateString(),
  });

  const load = useCallback(() => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError("");
    Promise.all([
      adminFetch(
        `/admin/timetracking/analytics?startDate=${range.start}&endDate=${range.end}`,
      ),
      adminFetch(
        `/admin/timetracking/analytics/comparison?startDate=${range.start}&endDate=${range.end}`,
      ),
    ])
      .then(([ana, cmp]) => {
        if (seq !== reqSeqRef.current) return;
        setData(ana);
        setComparison(cmp);
      })
      .catch((e) => {
        if (seq !== reqSeqRef.current) return;
        setLoadError(errMessage(e, "Failed to load analytics"));
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setLoading(false);
      });
  }, [range]);

  useEffect(() => {
    load();
  }, [load]);

  // The dates stay on screen while a new range loads, so a date picker is never pulled away mid-change.
  const loadAhead = data?.loadAhead || {};
  return (
    <UiSurface density="comfortable" className="grid gap-4">
      <div data-swipe-free className="grid grid-cols-2 gap-3 sm:max-w-md">
        <Field label="Start"><Input type="date" value={range.start} onChange={(e) => setRange((r) => ({ ...r, start: e.target.value }))} /></Field>
        <Field label="End"><Input type="date" value={range.end} onChange={(e) => setRange((r) => ({ ...r, end: e.target.value }))} /></Field>
      </div>
      {loadError && (
        <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
          {data ? `Could not refresh analytics: ${loadError}` : loadError}
          <Button variant="ghost" onClick={load}>Retry</Button>
        </p>
      )}
      {loading && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading…</p>}
      {!loading && data && (
        <>
          <ServiceTypeTable stats={data.serviceTypeStats || []} />
          <ComparisonTable rows={comparison} />
          <EfficiencyTable rows={data.efficiencyByTech || []} />
          {/* Older server responses carry no loadAhead. */}
          <LoadAheadTable weeks={loadAhead.weeks || []} trailing={loadAhead.trailing} />
          <RpmhTable rows={data.rpmhByTech || []} rate={resolveLaborRate(data.defaultLaborRate)} />
          <UtilizationSection trend={data.overtimeTrend || []} />
          <OvertimeTable trend={data.overtimeTrend || []} />
        </>
      )}
    </UiSurface>
  );
}
