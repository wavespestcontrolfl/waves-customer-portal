// admin-ui-standard: v1
import { useState, useEffect, useCallback, useId } from "react";
import { Badge, Button, Card, CardTitle, UiSurface } from "../../../components/ui";
import { CHART_GRID, CHART_PRIMARY, CHART_TICK, CHART_WARN } from "../../../components/dashboard/chartPrimitives";
import useIsMobile from "../../../hooks/useIsMobile";
import { addStaffCalendarDays as addDays } from "../../../lib/staffTimeDate";
import { DAYS, StatList, adminFetch, effectivePayRate, fmt, fmtHrs, fmtPct, paidMinutesOf, ymdOnly } from "./staffShared";

const num = (v) => parseFloat(v) || 0;
const sumOf = (rows, pick) => rows.reduce((s, r) => s + pick(r), 0);
// Minutes of an open shift so far: the daily summary has not counted them yet.
const openMinutes = (shift, nowMs) =>
  shift && shift.clock_in ? Math.max(0, (nowMs - new Date(shift.clock_in).getTime()) / 60000) : 0;

// What an open shift is doing now. A technician viewer gets the service type only: the server never
// sends them a coworker's customer name (techSafeActiveShift).
function activityWords(shift, restricted) {
  if (shift.onBreak) return "On break";
  const job = shift.currentJob;
  if (!job) return "Between jobs";
  const what = restricted ? job.service_type : [job.first_name, job.last_name].filter(Boolean).join(" ");
  return what ? `On a job: ${what}` : "On a job";
}

// One tech: clocked in or off, what they are doing, and today's numbers.
function TechCard({ tech, shift, summary, restricted, nowMs }) {
  const titleId = useId();
  const openMin = openMinutes(shift, nowMs);
  const stats = [["Hours", fmtHrs(paidMinutesOf(summary) + openMin)]];
  // Jobs, revenue and utilization come from office-only fields the server never sends a technician viewer.
  if (!restricted) {
    stats.push(
      ["Jobs", summary.job_count || 0],
      ["Revenue", fmt(num(summary.revenue_generated))],
      ["Utilization", fmtPct(num(summary.utilization_pct))],
    );
  }
  return (
    <Card role="region" aria-labelledby={titleId} className="grid content-start gap-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <CardTitle id={titleId} className="m-0 min-w-0 break-words">{tech.name}</CardTitle>
        <Badge tone={shift ? "accent" : "neutral"}>{shift ? "Clocked in" : "Off"}</Badge>
      </div>
      {shift && (
        <p className="m-0 text-ui-body text-ink-secondary">
          {activityWords(shift, restricted)} · {fmtHrs(openMin)} so far
        </p>
      )}
      <StatList stats={stats} />
    </Card>
  );
}

// Today's team totals, open shifts included. Labor cost is per tech: regular hours at the pay rate (or
// the server's wage fallback, never loaded company overhead), overtime hours at 1.5x.
function TodayCard({ data, restricted, nowMs }) {
  const { activeShifts, todaySummaries, allTechs } = data;
  const rateOf = (id) => effectivePayRate(allTechs.find((t) => t.id === id));
  const openMin = sumOf(activeShifts, (sh) => openMinutes(sh, nowMs));
  const stats = [["Hours", fmtHrs(sumOf(todaySummaries, paidMinutesOf) + openMin)]];
  // Labor cost reveals wages; revenue, jobs and utilization use office-only data.
  if (!restricted) {
    const laborCost =
      sumOf(todaySummaries, (d) => {
        const paidMin = paidMinutesOf(d);
        const otMin = Math.min(paidMin, Math.max(0, num(d.overtime_minutes)));
        return ((paidMin - otMin + otMin * 1.5) / 60) * rateOf(d.technician_id);
      }) + sumOf(activeShifts, (sh) => (openMinutes(sh, nowMs) / 60) * rateOf(sh.technician_id));
    const shiftMin = sumOf(todaySummaries, (d) => num(d.total_shift_minutes)) + openMin;
    const util = shiftMin > 0 ? (sumOf(todaySummaries, (d) => num(d.total_job_minutes)) / shiftMin) * 100 : 0;
    stats.push(
      ["Labor cost", fmt(laborCost)],
      ["Revenue", fmt(sumOf(todaySummaries, (d) => num(d.revenue_generated)))],
      ["Jobs", sumOf(todaySummaries, (d) => d.job_count || 0)],
      ["Utilization", fmtPct(util), util < 50 ? "alert" : util < 70 ? "warn" : undefined],
    );
  }
  return (
    <Card role="region" aria-labelledby="staff-dashboard-today" className="grid gap-3 p-4">
      <CardTitle id="staff-dashboard-today" className="m-0">Today</CardTitle>
      <StatList stats={stats} />
    </Card>
  );
}

// A column segment drawn from its top: 4 px round where it ends the column, square on the baseline.
function columnPath(x, y, w, h, roundTop) {
  const r = roundTop ? Math.min(4, h, w / 2) : 0;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

const PLOT_H = 120;
const TOP = 18; // room above a full column for its hours
const BAR_W = 24; // thin columns, centred in each day's slot

// Paid hours by day, with overtime on top for the office. A technician viewer gets no overtime split:
// the server never sends them overtime_minutes (techSafeDailySummary).
function WeekChart({ weekDailies, weekStart, restricted }) {
  const step = useIsMobile(640) ? 42 : 64;
  const width = DAYS.length * step + 20;
  const base = TOP + PLOT_H;
  const days = DAYS.map((day, i) => {
    const rows = weekDailies.filter((d) => ymdOnly(d.work_date) === addDays(weekStart, i));
    const paid = sumOf(rows, paidMinutesOf);
    const ot = restricted ? 0 : Math.min(paid, sumOf(rows, (d) => num(d.overtime_minutes)));
    const words = `${day} ${fmtHrs(paid)}${ot > 0 ? ` (${fmtHrs(ot)} overtime)` : ""}`;
    return { day, paid, reg: paid - ot, ot, words };
  });
  const max = Math.max(480, ...days.map((d) => d.paid));
  const scale = (min) => (min / max) * PLOT_H;
  return (
    <svg role="img" aria-label={`Paid hours by day: ${days.map((d) => d.words).join(", ")}`} width="100%" height={base + 30} viewBox={`0 0 ${width} ${base + 30}`} preserveAspectRatio="xMinYMid meet">
      <line x1={0} x2={width} y1={base + 0.5} y2={base + 0.5} stroke={CHART_GRID} />
      {days.map(({ day, paid, reg, ot, words }, i) => {
        const slot = i * step + 10;
        const x = slot + (step - BAR_W) / 2;
        const regH = scale(reg);
        const otTop = base - regH - (reg > 0 && ot > 0 ? 2 : 0) - scale(ot);
        return (
          <g key={day}>
            <title>{words}</title>
            <rect x={slot} y={0} width={step} height={base + 30} fill="transparent" />
            {reg > 0 && <path d={columnPath(x, base - regH, BAR_W, regH, ot === 0)} fill={CHART_PRIMARY} />}
            {ot > 0 && <path data-series="overtime" d={columnPath(x, otTop, BAR_W, scale(ot), true)} fill={CHART_WARN} />}
            {paid > 0 && (
              <text x={slot + step / 2} y={(ot > 0 ? otTop : base - regH) - 4} textAnchor="middle" fontSize={14} fill={CHART_TICK}>
                {(paid / 60).toFixed(1)}
              </text>
            )}
            <text x={slot + step / 2} y={base + 20} textAnchor="middle" fontSize={14} fill={CHART_TICK}>{day}</text>
          </g>
        );
      })}
    </svg>
  );
}

// The week: paid hours, revenue and overtime, then paid hours by day. Overtime is per technician per
// week: the server puts each tech's minutes past 40 h on that tech's days (overtime_minutes, the same
// field the chart stacks). One 40 h line on the whole team's hours reported overtime nobody worked.
function WeekCard({ data, restricted }) {
  const { weekDailies } = data;
  const otMin = sumOf(weekDailies, (d) => num(d.overtime_minutes));
  const stats = [["Hours", fmtHrs(sumOf(weekDailies, paidMinutesOf))]];
  if (!restricted) {
    stats.push(
      ["Revenue", fmt(sumOf(weekDailies, (d) => num(d.revenue_generated)))],
      ["Overtime", fmtHrs(otMin), otMin > 0 ? "warn" : undefined],
    );
  }
  return (
    <Card role="region" aria-labelledby="staff-dashboard-week" className="grid gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <CardTitle id="staff-dashboard-week" className="m-0">This week</CardTitle>
        {!restricted && otMin > 0 && (
          <ul className="m-0 flex list-none gap-4 p-0 text-ui-caption text-ink-secondary">
            {[["Regular", CHART_PRIMARY], ["Overtime", CHART_WARN]].map(([label, color]) => (
              <li key={label} className="flex items-center gap-1.5">
                <span aria-hidden className="size-2.5 rounded-sm" style={{ background: color }} />
                {label}
              </li>
            ))}
          </ul>
        )}
      </div>
      <StatList stats={stats} />
      <WeekChart weekDailies={weekDailies} weekStart={data.weekStart} restricted={restricted} />
    </Card>
  );
}

export function DashboardTab({ showToast }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      setData(await adminFetch("/admin/timetracking"));
    } catch {
      showToast("Failed to load dashboard");
    }
    setLoading(false);
  }, [showToast]);

  useEffect(() => {
    load();
    const iv = setInterval(load, 30000);
    return () => clearInterval(iv);
  }, [load]);

  if (loading || !data) {
    return (
      <UiSurface density="comfortable">
        {loading ? (
          <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading…</p>
        ) : (
          <p role="alert" className="m-0 flex flex-wrap items-center gap-3 text-alert-fg">
            Could not load the dashboard.
            <Button variant="ghost" onClick={load}>Retry</Button>
          </p>
        )}
      </UiSurface>
    );
  }

  const { activeShifts, todaySummaries, weekDailies, allTechs } = data;
  // A technician response's summaries carry no jobs, job minutes, revenue, utilization or overtime
  // (server-side projection, admin-timetracking.js GET /): hide those numbers, never show them as 0.
  const restricted = data.viewerRole === "technician";
  const nowMs = Date.now();
  const shiftOf = (id) => activeShifts.find((s) => s.technician_id === id);
  const summaryOf = (id) => todaySummaries.find((s) => s.technician_id === id);
  // Only techs with activity: clocked in now, or time today or this week.
  const liveTechs = allTechs.filter((t) => shiftOf(t.id) || summaryOf(t.id) || weekDailies.some((d) => d.technician_id === t.id));

  if (liveTechs.length === 0) {
    return (
      <UiSurface density="comfortable">
        <Card className="p-8 text-center text-ui-body text-ink-secondary">No one has clocked in this week.</Card>
      </UiSurface>
    );
  }

  return (
    <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="grid gap-4 sm:grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
        {liveTechs.map((tech) => (
          <TechCard key={tech.id} tech={tech} shift={shiftOf(tech.id)} summary={summaryOf(tech.id) || {}} restricted={restricted} nowMs={nowMs} />
        ))}
      </div>
      <TodayCard data={data} restricted={restricted} nowMs={nowMs} />
      <WeekCard data={data} restricted={restricted} />
    </UiSurface>
  );
}
