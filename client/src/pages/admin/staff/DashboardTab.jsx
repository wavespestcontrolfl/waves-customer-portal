// admin-ui-standard: v1
import { useEffect, useId } from "react";
import { Badge, Card, CardTitle, UiSurface } from "../../../components/ui";
import KeptRows from "../../../components/admin/KeptRows";
import ChartsTab from "../../../components/dashboard/ChartsTab";
import SliderCard from "../../../components/dashboard/SliderCard";
import useKeptRead from "../../../hooks/useKeptRead";
import { HoldUntilFresh } from "../../../hooks/usePhoneListReturn";
import { etDateString } from "../../../lib/timezone";
import { staffSlides, weekHours } from "../staff-slides";
import { ANY_WIDTH, LoadFailed, StatList, adminFetch, effectivePayRate, fmt, fmtHrs, fmtPct, paidMinutesOf } from "./staffShared";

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

// Job time out of clocked time, the open shift included. No clocked time has no share.
const utilizationOf = (rows, openMin) => {
  const shiftMin = sumOf(rows, (d) => num(d.total_shift_minutes)) + openMin;
  return shiftMin > 0 ? Math.min(100, (sumOf(rows, (d) => num(d.total_job_minutes)) / shiftMin) * 100) : null;
};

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
      ["Utilization", fmtPct(utilizationOf([summary], openMin))],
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
    const util = utilizationOf(todaySummaries, openMin);
    stats.push(
      ["Labor cost", fmt(laborCost)],
      ["Revenue", fmt(sumOf(todaySummaries, (d) => num(d.revenue_generated)))],
      ["Jobs", sumOf(todaySummaries, (d) => d.job_count || 0)],
      ["Utilization", fmtPct(util), util == null ? undefined : util < 50 ? "alert" : util < 70 ? "warn" : undefined],
    );
  }
  return (
    <Card role="region" aria-labelledby="staff-dashboard-today" className="grid gap-3 p-4">
      <CardTitle id="staff-dashboard-today" className="m-0">Today</CardTitle>
      <StatList stats={stats} />
    </Card>
  );
}

// The hours of the week by day, and for the office its revenue and overtime. Overtime is per technician per week: the
// server puts each tech's minutes past 40 h on that tech's days (overtime_minutes).
function WeekCard({ data, restricted }) {
  return (
    <section aria-label="This week" className="grid min-w-0">
      <SliderCard slides={[weekHours(data, restricted)]} />
    </section>
  );
}

const ofTech = (rows, id) => rows.find((row) => row.technician_id === id);

// One card a tech, then today and the week.
function ThisWeek({ data, techs, restricted, nowMs }) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-[repeat(auto-fill,minmax(280px,1fr))]">
        {techs.map((tech) => (
          <TechCard key={tech.id} tech={tech} shift={ofTech(data.activeShifts, tech.id)} summary={ofTech(data.todaySummaries, tech.id) || {}} restricted={restricted} nowMs={nowMs} />
        ))}
      </div>
      <div className="grid items-start gap-4 md:grid-cols-2">
        <TodayCard data={data} restricted={restricted} nowMs={nowMs} />
        <WeekCard data={data} restricted={restricted} />
      </div>
    </>
  );
}

// readAt: a last copy counts its open shifts to when it was read, not to now.
const readDashboard = () => adminFetch("/admin/timetracking").then((data) => ({ ...data, readAt: Date.now() }));

export function DashboardTab({ showToast }) {
  const read = useKeptRead(`staff:dashboard:${etDateString()}`, readDashboard, ANY_WIDTH);
  const { value: data, known, error, reread } = read;

  useEffect(() => {
    const iv = setInterval(reread, 30000);
    return () => clearInterval(iv);
  }, [reread]);

  // With nothing on screen yet, the page itself says so.
  useEffect(() => {
    if (error && data) showToast("Failed to load dashboard");
  }, [error, showToast]);

  if (!data) {
    return (
      <UiSurface density="comfortable">
        <KeptRows read={read} what="the dashboard" failed={(_why, retry) => <LoadFailed onRetry={retry}>Could not load the dashboard.</LoadFailed>} />
      </UiSurface>
    );
  }

  const { activeShifts, todaySummaries, weekDailies, allTechs } = data;
  // A technician response's summaries carry no jobs, job minutes, revenue, utilization or overtime
  // (server-side projection, admin-timetracking.js GET /): hide those numbers, never show them as 0.
  const restricted = data.viewerRole === "technician";
  // Only techs with activity: clocked in now, or time today or this week.
  const liveTechs = allTechs.filter((t) => [activeShifts, todaySummaries, weekDailies].some((rows) => ofTech(rows, t.id)));

  return (
    <UiSurface density="comfortable" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <HoldUntilFresh held={!known}>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
          {liveTechs.length === 0 ? (
            <Card className="p-8 text-center text-ui-body text-ink-secondary">No one has clocked in this week.</Card>
          ) : (
            <ThisWeek data={data} techs={liveTechs} restricted={restricted} nowMs={known ? Date.now() : data.readAt} />
          )}
        </div>
      </HoldUntilFresh>
      {!restricted && <ChartsTab path="/admin/timetracking/charts" usual="6m" slides={staffSlides} />}
    </UiSurface>
  );
}
