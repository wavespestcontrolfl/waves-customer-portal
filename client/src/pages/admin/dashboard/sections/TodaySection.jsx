import { Suspense } from "react";
import { ActionFeedback } from "../../../../components/ui";
import { lazyPanel } from "../../../../components/LazyPanel";
import {
  ChartCard,
  EmptyState,
} from "../../../../components/dashboard/chartPrimitives";

const CompletionGauge = lazyPanel(() =>
  import("../../../../components/dashboard/charts").then((module) => ({
    default: module.CompletionGauge,
  })),
);
import DashboardSection from "../DashboardSection";
import DashboardFeed from "../DashboardFeed";
import WorkdayOverview from "../WorkdayOverview";
import ActionInbox from "../ActionInbox";
import StaleVisitsCard from "../StaleVisitsCard";
import FillOpenHoursPanel from "../../../../components/admin/FillOpenHoursPanel";
import BuyerViewRow from "../BuyerViewRow";
import OpsScoreboardCard from "../OpsScoreboardCard";
import WeeklyBiCard from "../WeeklyBiCard";
import { KpiStrip, KpiTile } from "../KpiTile";
import Verdict from "../Verdict";
import { completionVerdict } from "../scorecard-metrics";

function TodayOpsAndBriefing({ opsScoreboard, weeklyBi, pending, onRetry }) {
  const opsSub = opsScoreboard?.window
    ? `${opsScoreboard.window.from} → ${opsScoreboard.window.to}`
    : "last 7 completed days";
  return (
    <div className="mt-4 space-y-3">
      <ChartCard title="Weekly ops scoreboard" sub={opsSub}>
        <DashboardFeed value={opsScoreboard} pending={pending.opsScoreboard} label="weekly ops scoreboard" onRetry={onRetry}>
          <OpsScoreboardCard data={opsScoreboard} />
        </DashboardFeed>
      </ChartCard>
      <ChartCard title="Weekly Monday BI briefing" sub="executive summary & action items">
        <DashboardFeed value={weeklyBi} pending={pending.weeklyBi} label="weekly BI briefing" onRetry={onRetry}>
          <WeeklyBiCard data={weeklyBi} />
        </DashboardFeed>
      </ChartCard>
    </div>
  );
}

// TODAY — what needs attention right now: the ranked Action Inbox, today's
// schedule completion, and the period's service-execution tiles.
export default function TodaySection({
  alerts,
  alertsStale,
  alertFailures,
  alertsLoading,
  errors = {},
  pending = {},
  onRetry,
  today,
  staleVisits,
  buyerView,
  opsScoreboard,
  weeklyBi,
  kpis, kpisLoading, kpisError,
  kpiTargets,
  kpiHistory,
}) {
  return (
    <DashboardSection
      id="today"
      title="Today"
      caption="What needs attention right now"
      about="Live operations for the current day: the Action Inbox ranks what to fix first (stale leads, expiring estimates, at-risk recurring revenue), Today's Completion tracks the schedule as it happens, and the tiles show service execution for the selected period. Start here each morning — clear the inbox, then check the other tabs."
    >
      {alertsLoading ? <ActionFeedback className="mb-4">Loading action inbox…</ActionFeedback>
        : <ActionInbox alerts={alerts} stale={alertsStale} failures={alertFailures} />}
      {errors.alerts && <ActionFeedback error onRetry={pending.alerts ? undefined : onRetry} className="mb-4">
        {pending.alerts ? "Retrying action inbox…" : "Action inbox is out of date."}
      </ActionFeedback>}
      <WorkdayOverview today={today} kpis={kpis} errors={errors} />
      <StaleVisitsCard data={staleVisits} error={errors.staleVisits} pending={pending.staleVisits} onRetry={onRetry} />
      <FillOpenHoursPanel />
      {/* Buyer view: the six numbers a buyer asks about, under the alerts. AR days is the core-KPI feed's own figure. */}
      <BuyerViewRow data={buyerView} pending={pending.buyerView} onRetry={onRetry} arDays={kpis?.ar?.days ?? null} />
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <ChartCard
          title="Today's Completion"
          sub={
            // today.date is an ET calendar date (YYYY-MM-DD). Anchor at UTC
            // noon and format in UTC so the weekday can't drift in a viewer
            // timezone far from ET (browser-local parsing would).
            today?.date
              ? new Date(today.date + "T12:00:00Z").toLocaleDateString(
                  "en-US",
                  { weekday: "long", timeZone: "UTC" },
                )
              : ""
          }
        >
          {errors.today && <ActionFeedback error onRetry={pending.today ? undefined : onRetry} className="mb-3">
            {today ? "Completion could not be refreshed. Showing last loaded data." : "Today's completion could not be loaded."}
          </ActionFeedback>}
          {today ? (
            <>
              <Suspense fallback={<EmptyState>Loading…</EmptyState>}>
                <CompletionGauge
                  completed={today.completed}
                  total={today.total}
                  remaining={today.remaining}
                  cancelled={today.cancelled}
                  noShow={today.noShow}
                />
              </Suspense>
              <Verdict verdict={completionVerdict(today)} />
            </>
          ) : !errors.today ? (
            <EmptyState>Loading…</EmptyState>
          ) : null}
        </ChartCard>
        <div className="md:col-span-2">
          {/* 2-up even at 390px — full-width tiles for two small numbers read
              as empty space on a phone (owner feedback). */}
          <KpiStrip
            loading={kpisLoading}
            error={kpisError}
            ready={!!kpis}
            gridClassName="grid grid-cols-2 gap-2 sm:gap-3"
          >
            {kpis && (
              <>
                {/* Targets/tones come from the kpi_targets store via metricKey
                    (DEFAULT_KPI_TARGETS preserves the old thresholds as the
                    fallback), so tiles no longer hardcode alert conditions. */}
                <KpiTile
                  label="Service Completion"
                  metricKey="completion_rate"
                  targets={kpiTargets}
                  history={kpiHistory}
                  value={
                    kpis.service.completionRate != null
                      ? `${kpis.service.completionRate}%`
                      : "—"
                  }
                  sub={`${kpis.service.completed}/${kpis.service.scheduled} jobs`}
                  chart={{ kind: "gauge", value: kpis.service.completionRate, max: 100 }}
                />
                <KpiTile
                  label="Callback Rate"
                  metricKey="callback_rate"
                  targets={kpiTargets}
                  history={kpiHistory}
                  value={
                    kpis.service.callbackRate != null
                      ? `${kpis.service.callbackRate}%`
                      : "—"
                  }
                  sub={`${kpis.service.callbacks} callbacks`}
                  chart={{ kind: "gauge", value: kpis.service.callbackRate, max: 12 }}
                />
              </>
            )}
          </KpiStrip>
        </div>
      </div>
      <TodayOpsAndBriefing
        opsScoreboard={opsScoreboard}
        weeklyBi={weeklyBi}
        pending={pending}
        onRetry={onRetry}
      />
    </DashboardSection>
  );
}
