// admin-ui-standard: v1
import { Suspense } from "react";
import { ActionFeedback, Badge, Card, CardBody, CardHeader, CardTitle, buttonStyles } from "../../../../components/ui";
import { lazyPanel } from "../../../../components/LazyPanel";
import FillOpenHoursPanel from "../../../../components/admin/FillOpenHoursPanel";
import { ChartCard, EmptyState } from "../../../../components/dashboard/chartPrimitives";
import DashboardSection from "../DashboardSection";
import DashboardFeed from "../DashboardFeed";
import WorkdayOverview from "../WorkdayOverview";
import BuyerViewRow from "../BuyerViewRow";
import OpsScoreboardCard from "../OpsScoreboardCard";
import WeeklyBiCard from "../WeeklyBiCard";
import PaidCallbacksCard from "../PaidCallbacksCard";
import AdvisorPrioritiesCard from "../AdvisorPrioritiesCard";
import OwnerScorecard from "../OwnerScorecard";
import { KpiStrip, KpiTile } from "../KpiTile";
import { RowLink } from "../RowLink";
import FoldCard from "../FoldCard";
import Verdict from "../Verdict";
import { completionVerdict } from "../scorecard-metrics";
import { formatETDateOnly } from "../../../../lib/timezone";

const CompletionGauge = lazyPanel(() =>
  import("../../../../components/dashboard/charts").then((module) => ({
    default: module.CompletionGauge,
  })),
);

const CHECK_NAMES = new Map([
  ["ar_overdue_60", "invoices 60+ days overdue"],
  ["payments_failed_today", "failed payments today"],
  ["calls_unmapped_today", "unmapped phone numbers today"],
  ["closeout_gaps_today", "visits not closed out today"],
  ["leads_awaiting_contact", "people waiting for first contact"],
  ["estimates_expiring", "estimates expiring within 3 days"],
  ["estimate_drafts_unsent", "estimate drafts waiting to be sent"],
]);

function failedChecksMessage(failures) {
  if (!Array.isArray(failures) || failures.length === 0) return null;
  const names = failures.map((f) => CHECK_NAMES.get(f?.id)).filter(Boolean);
  const unnamed = failures.length - names.length;
  const count = failures.length === 1 ? "1 check" : `${failures.length} checks`;
  if (names.length === 0) return `${count} couldn't run.`;
  return `${count} couldn't run: ${names.join(", ")}${unnamed > 0 ? ` and ${unnamed} more` : ""}.`;
}

function formatCountPart(loading, unavailable, count, singular, plural, unavailableLabel) {
  if (loading) return `loading ${plural}`;
  if (unavailable) return unavailableLabel;
  return `${count} ${count === 1 ? singular : plural}`;
}

function summarizeAlerts({ alerts, alertsLoading, staleVisits, errors, pending }) {
  const urgent = (Array.isArray(alerts) ? alerts : []).filter((a) => a.tier !== "standing");
  const criticalCount = urgent.filter((a) => a.severity === "critical").length;
  const alertsPending = Boolean(alertsLoading && !alerts);
  const alertsUnavailable = Boolean(errors.alerts && !alerts);
  const stalePending = Boolean(pending.staleVisits && !staleVisits);
  const staleUnavailable = Boolean(errors.staleVisits && !staleVisits);
  const overdueCount = staleVisits?.total ?? 0;

  const summary = alertsPending && stalePending
    ? "Loading"
    : [
      formatCountPart(alertsPending, alertsUnavailable, urgent.length, "open alert", "open alerts", "alerts unavailable"),
      criticalCount > 0 && `${criticalCount} critical`,
      formatCountPart(stalePending, staleUnavailable, overdueCount, "overdue visit", "overdue visits", "overdue visits unavailable"),
    ].filter(Boolean).join(" · ");

  return {
    totalCount: urgent.length + overdueCount,
    criticalCount,
    incomplete: alertsUnavailable || staleUnavailable,
    loading: alertsPending || stalePending,
    summary,
  };
}

const LINK_BUTTON = buttonStyles({ density: "comfortable", className: "w-full no-underline sm:w-auto" });

function AlertsHandoffCard({ alerts, alertFailures, alertsLoading, staleVisits, errors, pending, onRetry }) {
  const stats = summarizeAlerts({ alerts, alertsLoading, staleVisits, errors, pending });
  const failedNote = failedChecksMessage(alertFailures);
  const staleErrorText = staleVisits
    ? "Overdue visits could not be refreshed. Showing last loaded data."
    : "Overdue visits could not be loaded.";

  return (
    <Card className="mb-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CardTitle>Alerts</CardTitle>
          {failedNote || stats.incomplete ? (
            <Badge tone="neutral">incomplete</Badge>
          ) : !stats.loading && (
            <Badge tone={stats.criticalCount > 0 ? "alert" : "neutral"}>{stats.totalCount}</Badge>
          )}
        </div>
        <span className="text-14 u-nums text-ink-secondary">{stats.summary}</span>
      </CardHeader>
      <CardBody className="space-y-3">
        {failedNote && <div className="text-14 text-ink-secondary">{failedNote}</div>}
        {errors.alerts && (
          <ActionFeedback error onRetry={pending.alerts ? undefined : onRetry}>
            {pending.alerts ? "Retrying alerts…" : "Alerts are out of date."}
          </ActionFeedback>
        )}
        {errors.staleVisits && (
          <ActionFeedback error onRetry={pending.staleVisits ? undefined : onRetry}>
            {pending.staleVisits ? "Retrying overdue visits…" : staleErrorText}
          </ActionFeedback>
        )}
        <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
          <RowLink href="/admin/alerts" className={LINK_BUTTON}>Open alerts</RowLink>
          <RowLink href="/admin/alerts?tab=dispatch" className={LINK_BUTTON}>Board alerts</RowLink>
        </div>
      </CardBody>
    </Card>
  );
}

function TodayCompletionCard({ today, errors, pending, onRetry }) {
  const weekday = today?.date
    ? new Date(`${today.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })
    : "";
  return (
    <ChartCard title="Today's Completion" sub={weekday} className="md:col-span-2">
      {errors.today && (
        <ActionFeedback error onRetry={pending.today ? undefined : onRetry} className="mb-3">
          {today ? "Completion could not be refreshed. Showing last loaded data." : "Today's completion could not be loaded."}
        </ActionFeedback>
      )}
      {today ? (
        <>
          <Suspense fallback={<EmptyState>Loading</EmptyState>}>
            <CompletionGauge {...today} />
          </Suspense>
          <Verdict verdict={completionVerdict(today)} />
        </>
      ) : !errors.today ? (
        <EmptyState>Loading</EmptyState>
      ) : null}
    </ChartCard>
  );
}

function TodayExtraReports({ buyerView, opsScoreboard, weeklyBi, arDays, pending, onRetry }) {
  const day = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
  const opsSub = opsScoreboard?.window && `${day(opsScoreboard.window.from)} to ${day(opsScoreboard.window.to)}`;
  return (
    <FoldCard title="Weekly & buyer numbers" folded>
      <div className="space-y-3">
        <BuyerViewRow data={buyerView} pending={pending.buyerView} onRetry={onRetry} arDays={arDays} />
        <ChartCard title="Weekly ops scoreboard" sub={opsSub}>
          <DashboardFeed value={opsScoreboard} pending={pending.opsScoreboard} label="weekly ops scoreboard" onRetry={onRetry}>
            <OpsScoreboardCard data={opsScoreboard} />
          </DashboardFeed>
        </ChartCard>
        <ChartCard title="Weekly Monday BI briefing">
          <DashboardFeed value={weeklyBi} pending={pending.weeklyBi} label="weekly BI briefing" onRetry={onRetry}>
            <WeeklyBiCard data={weeklyBi} />
          </DashboardFeed>
        </ChartCard>
      </div>
    </FoldCard>
  );
}

export default function TodaySection({
  alerts,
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
  recurringPlansBridge, capAlloc, opsMetrics,
  kpis, kpisLoading, kpisError, kpiTargets, kpiHistory,
}) {
  return (
    <DashboardSection id="today" title="Today">
      <PaidCallbacksCard
        items={weeklyBi?.advisorPriorities?.paidCallbacks}
        error={errors.weeklyBi || (weeklyBi != null && !weeklyBi.advisorPriorities)}
        pending={pending.weeklyBi} onRetry={onRetry} />
      <AlertsHandoffCard
        alerts={alerts}
        alertFailures={alertFailures}
        alertsLoading={alertsLoading}
        staleVisits={staleVisits}
        errors={errors}
        pending={pending}
        onRetry={onRetry}
      />
      <OwnerScorecard feeds={{ recurringPlansBridge, capAlloc, opsMetrics, buyerView, kpis }} errors={errors} pending={pending} kpiTargets={kpiTargets} onRetry={onRetry} />
      <WorkdayOverview today={today} kpis={kpis} errors={errors} />
      <AdvisorPrioritiesCard
        data={weeklyBi?.advisorPriorities ?? null}
        feedLoaded={weeklyBi != null}
        error={errors.weeklyBi}
        pending={pending.weeklyBi}
        onRetry={onRetry}
      />
      <FillOpenHoursPanel />
      <div className="mb-4 grid grid-cols-1 gap-3 md:grid-cols-3">
        <TodayCompletionCard today={today} errors={errors} pending={pending} onRetry={onRetry} />
        <div>
          <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis} gridClassName="grid grid-cols-2 gap-2 sm:gap-3 md:h-full md:grid-cols-1">
            {kpis && (
              <>
                <KpiTile
                  label="Service Completion"
                  metricKey="completion_rate"
                  targets={kpiTargets}
                  history={kpiHistory}
                  value={kpis.service.completionRate != null ? `${kpis.service.completionRate}%` : "—"}
                  sub={`${kpis.service.completed}/${kpis.service.scheduled} jobs`}
                  chart={{ kind: "gauge", value: kpis.service.completionRate, max: 100 }}
                />
                <KpiTile
                  label="Callback Rate"
                  metricKey="callback_rate"
                  targets={kpiTargets}
                  history={kpiHistory}
                  value={kpis.service.callbackRate != null ? `${kpis.service.callbackRate}%` : "—"}
                  sub={`${kpis.service.callbacks} callback${kpis.service.callbacks === 1 ? "" : "s"}`}
                  chart={{ kind: "gauge", value: kpis.service.callbackRate, max: 12 }}
                />
              </>
            )}
          </KpiStrip>
        </div>
      </div>
      <TodayExtraReports
        buyerView={buyerView}
        opsScoreboard={opsScoreboard}
        weeklyBi={weeklyBi}
        arDays={kpis?.ar?.days}
        pending={pending}
        onRetry={onRetry}
      />
    </DashboardSection>
  );
}
