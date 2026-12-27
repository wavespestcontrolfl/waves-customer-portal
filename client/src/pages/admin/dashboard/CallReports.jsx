// admin-ui-standard: v1
import LeadSourceCell from "../../../components/admin/LeadSourceCell";
import { ChartCard } from "../../../components/dashboard/chartPrimitives";
import { UiSurface } from "../../../components/ui";
import { formatETDateOnly } from "../../../lib/timezone";
import DashboardFeed from "./DashboardFeed";

const count = (value) => Number(value) || 0;

function MonthSources({ title, sources }) {
  if (!sources.length) return null;
  const total = sources.reduce((sum, source) => sum + source.count, 0);
  return (
    <section className="mt-4">
      <h4 className="m-0 flex items-baseline justify-between gap-3 pb-2 text-14 font-medium text-ink-primary">
        {title}<span className="u-nums">{total}</span>
      </h4>
      <ul className="m-0 grid list-none gap-x-5 p-0 sm:grid-cols-2 lg:grid-cols-3">
        {sources.map((source) => (
          <li key={JSON.stringify([source.kind, source.label, source.detail])} className="flex min-w-0 items-center justify-between gap-3 border-t border-zinc-200 py-2">
            <LeadSourceCell evidence={source} />
            <span className="text-14 font-medium u-nums">{source.count}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Always this calendar month, whatever the period buttons say, so the titles name the month. Every call is in one list.
export function CallsThisMonth({ reports = {}, feed }) {
  const month = reports.callsThisMonth;
  const name = month && formatETDateOnly(month.start, { month: "long" });
  const inSegment = (isNew) => (month?.sources || []).filter((source) => (source.segment === "new_lead") === isNew);
  return (
    <UiSurface className="mb-4">
      <DashboardFeed {...feed("callsThisMonth", month, "this month's calls")}>
        <MonthSources title={`New-lead calls in ${name}`} sources={inSegment(true)} />
        <MonthSources title={`All other calls in ${name}`} sources={inSegment(false)} />
      </DashboardFeed>
    </UiSurface>
  );
}

function Facts({ title, facts }) {
  if (!facts.length) return null;
  return (
    <section>
      <h4 className="m-0 pb-2 text-14 font-medium text-ink-primary">{title}</h4>
      <dl className="m-0 grid gap-x-5 sm:grid-cols-2 lg:grid-cols-3">
        {facts.map(([label, value, warn]) => (
          <div key={label} className="flex items-baseline justify-between gap-3 border-t border-zinc-200 py-2 text-14">
            <dt className="text-ink-secondary">{label}</dt>
            <dd className={`m-0 font-medium u-nums ${warn ? "text-warn-fg" : "text-ink-primary"}`}>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function pipelineFacts(stats) {
  const failed = count(stats.failed);
  const oldest = stats.oldestUnfinishedMinutes;
  const typical = stats.p50PassMs7d;
  return [
    count(stats.processing) > 0 && ["Processing now", count(stats.processing)],
    count(stats.stalledClaims) > 0 && ["Stuck", count(stats.stalledClaims), true],
    failed > 0 && ["Failed", `${failed} (${count(stats.retrying)} retrying)`, true],
    count(stats.reviewOpen) > 0 && ["In review", count(stats.reviewOpen)],
    count(stats.parkedRecordings) > 0 && ["Recordings set aside", count(stats.parkedRecordings)],
    oldest != null && ["Oldest unfinished", `${Math.round(oldest)} min`, oldest > 30],
    typical != null && ["Typical time, last 7 days", `${Math.round(typical / 1000)} sec`],
  ].filter(Boolean);
}

function routingFacts(report) {
  if (!count(report.total)) return [];
  const wrong = count(report.denied);
  const actions = report.byAction.slice(0, 6).map((row) => {
    const name = String(row.key || "pending review").replace(/_/g, " ");
    return [name[0].toUpperCase() + name.slice(1), `${count(row.denied)} wrong of ${count(row.total)}`];
  });
  return [
    ["Reviewed", count(report.total)],
    ["Right", count(report.accepted)],
    wrong > 0 && ["Wrong", `${wrong} (${Math.round(count(report.denyRate) * 100)}%)`],
    ...actions,
  ].filter(Boolean);
}

// How the call system itself is doing: recordings being written up, and how often staff marked the AI's routing wrong.
export function CallProcessingCard({ reports = {}, feed }) {
  const { callPipeline, routeCalibration } = reports;
  if (callPipeline && routeCalibration && !pipelineFacts(callPipeline).length && !routingFacts(routeCalibration).length) return null;
  return (
    <ChartCard title="Call processing" className="mb-4">
      <div className="space-y-5">
        <DashboardFeed {...feed("callPipeline", callPipeline, "call recordings")}>
          {callPipeline && <Facts title="Recordings" facts={pipelineFacts(callPipeline)} />}
        </DashboardFeed>
        <DashboardFeed {...feed("routeCalibration", routeCalibration, "AI routing reviews")}>
          {routeCalibration && <Facts title={`AI routing, last ${routeCalibration.windowDays || 30} days`} facts={routingFacts(routeCalibration)} />}
        </DashboardFeed>
      </div>
    </ChartCard>
  );
}
