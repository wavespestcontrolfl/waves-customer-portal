// admin-ui-standard: v1
import { Suspense, useCallback, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ActionFeedback, Card, CardBody, UiSurface } from "../../components/ui";
import { lazyPanel } from "../../components/LazyPanel";
import useIsMobile from "../../hooks/useIsMobile";
import { useFeatureFlag } from "../../hooks/useFeatureFlag";
import useDashboardData from "./dashboard/useDashboardData";
import { isForbiddenError, isRateLimitError } from "../../utils/admin-fetch";
import { LayoutDashboard } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import PageSwipe from "../../components/admin/PageSwipe";
import DashboardJumpNav from "./dashboard/DashboardJumpNav";
import KeyNumbers from "./dashboard/KeyNumbers";
import TodaySection from "./dashboard/sections/TodaySection";

const AiChartsPanel = lazyPanel(() => import("../../components/dashboard/AiChartsPanel"));
const GrowthSection = lazyPanel(() => import("./dashboard/sections/GrowthSection"));
const ProfitSection = lazyPanel(() => import("./dashboard/sections/ProfitSection"));
const RetentionSection = lazyPanel(() => import("./dashboard/sections/RetentionSection"));
const CashSection = lazyPanel(() => import("./dashboard/sections/CashSection"));

const VIEWS = [{ key: "key", label: "Overview" }, { key: "reports", label: "Reports" }];
// The report sections, in page order. On desktop the tabs scroll to them; a phone shows one at a time (?tab=).
const SECTIONS = [
  { id: "today", label: "Today" },
  { id: "growth", label: "Growth" },
  { id: "profit", label: "Profit" },
  { id: "retention", label: "Retention" },
  { id: "cash", label: "Cash" },
];
// A swipe on a phone goes from Overview straight through the reports.
const SWIPE_ORDER = [VIEWS[0].key, ...SECTIONS.map(({ id }) => id)];

function DashboardAccessState({ forbidden, children }) {
  if (!forbidden) return children;
  return (
    <Card>
      <CardBody>
        <ActionFeedback error>
          Dashboard access requires an admin account.
        </ActionFeedback>
      </CardBody>
    </Card>
  );
}

function KeyNumbersView() {
  const { values, errors, refreshing, refresh } = useDashboardData("key", "");
  const rateLimited = Object.values(errors).some(isRateLimitError);
  return (
    <DashboardAccessState forbidden={Object.entries(errors).some(([key, error]) => key !== "cashForecast" && isForbiddenError(error))}>
      <KeyNumbers values={values} errors={errors} onRetry={rateLimited || refreshing ? undefined : refresh} />
    </DashboardAccessState>
  );
}

// Key numbers is the dashboard's first screen (owner 2026-12-22). A `?tab=` that names a report section opens All reports.
export default function DashboardPage() {
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = SECTIONS.some(({ id }) => id === searchParams.get("tab")) ? "reports" : "key";
  const selectView = (next) => setSearchParams((params) => {
    if (next === "key") params.delete("tab");
    else if (view === "key") params.set("tab", SECTIONS[0].id);
    return params;
  }, { replace: true });
  const swipeTo = (next) => setSearchParams((params) => {
    if (next === "key") params.delete("tab");
    else params.set("tab", next);
    return params;
  }, { replace: true });
  return (
    <PageSwipe sections={SWIPE_ORDER} active={view === "key" ? view : searchParams.get("tab")} onSelect={swipeTo} className="min-h-full">
    <UiSurface density="comfortable" className="dashboard-blackout mx-auto min-h-full max-w-[1300px] text-ui-body text-zinc-900">
      <AdminCommandHeader title="Dashboard" icon={LayoutDashboard} sections={VIEWS} activeKey={view} onSectionChange={selectView}
        ariaLabel="Dashboard views" navGridClassName="grid-cols-2" sticky={false} className="md:!pb-0" />
      {view === "key" ? <KeyNumbersView /> : <DashboardPageV2 isMobile={isMobile} />}
    </UiSurface>
    </PageSwipe>
  );
}

// The "All reports" view: every section the dashboard had before Key numbers.
function DashboardPageV2({ isMobile }) {
  const aiChartsEnabled = useFeatureFlag("dashboard-ai-charts");
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const mobileTab = SECTIONS.some(({ id }) => id === requestedTab) ? requestedTab : SECTIONS[0].id;
  const [period, setPeriod] = useState("mtd");
  // Custom lookback: a START date through today, driving Core KPIs + attribution
  // when period==='custom'. End is always today, so every metric stays valid.
  const [customRange, setCustomRange] = useState(null); // { from } | null
  const applyCustomRange = useCallback((from) => {
    setCustomRange({ from });
    setPeriod("custom");
  }, []);
  const selectNamedPeriod = useCallback((id) => {
    setPeriod(id);
    setCustomRange(null);
  }, []);
  const periodQS = period === "custom" && customRange
    ? `period=custom&from=${customRange.from}` : `period=${period}`;
  const { values, errors, pending, refreshing, refresh } = useDashboardData(
    isMobile ? mobileTab : "all", periodQS,
  );
  const {
    data, kpis, compare, aging, mrrTrend, cohort, capAlloc,
    callsBySource, leadsBySource, channelMix, leadFunnel, serviceLines, mix,
    revenueByCity, reviewTrend, today, billing, kpiHistory, ebitda, officeCost, crossSell, opsMetrics,
    mrrBridge, recurringPlansBridge, revenueOverview, profitByZip, churnReasons, buyerView,
    opsScoreboard, paidCallbacks, reportEngagement, cashForecast,
  } = values;
  const kpiTargets = useMemo(() => Object.fromEntries(
    (values.kpiTargets?.targets || []).map((row) => [row.metric, row]),
  ), [values.kpiTargets]);
  const kpisLoading = pending.kpis && !kpis;
  const kpisError = kpis ? null : errors.kpis;
  const attributionKeys = ["callsBySource", "leadsBySource", "channelMix"];
  const attributionReady = attributionKeys.every((key) => values[key]);
  const attributionLoading = !attributionReady && attributionKeys.some((key) => pending[key] && !values[key]);
  const attributionError = attributionReady ? null : attributionKeys.map((key) => errors[key]).find(Boolean);
  // cashForecast is owner-only (requireFullAccess); a 403 there must hide that
  // card for non-owner admins rather than locking them out of the dashboard.
  const forbidden = Object.entries(errors).some(([key, err]) => key !== "cashForecast" && isForbiddenError(err));
  const rateLimited = Object.values(errors).some(isRateLimitError);
  const retryFeed = rateLimited || refreshing ? undefined : refresh;
  const hasMetricErrors = Object.entries(errors).some(
    ([key, error]) => error && key !== "today" && !(key === "cashForecast" && isForbiddenError(error)),
  );

  const navigate = useNavigate();
  // Phone tab switch: swap the visible section and snap the admin scroll container back to the top. The tab lives in
  // the URL, so Back from a card's link returns to the same section.
  const selectMobileTab = useCallback((id) => {
    setSearchParams((params) => { params.set("tab", id); return params; }, { replace: true });
    const scroller = document.querySelector(".admin-main");
    if (scroller && typeof scroller.scrollTo === "function") {
      // "instant" opts out of the shell's smooth scroll-behavior — the
      // content swaps at the same moment, so animating would be jarring.
      scroller.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [setSearchParams]);
  // On mobile only the active tab's section mounts (five sections of recharts
  // is heavy on a phone); on desktop every section renders for the one-page scroll.
  const sectionVisible = (id) => !isMobile || mobileTab === id;
  // Drill-down: open the Leads list filtered to this attribution source, scoped
  // to the same period window the panel is showing so the list matches the count.
  const drillToSource = useCallback(
    (name) => {
      if (!name) return;
      const p = new URLSearchParams({ source_name: name });
      const w = leadsBySource?.period;
      if (w?.from) p.set("from", w.from);
      if (w?.to) p.set("to", w.to);
      if (w?.label) p.set("period_label", w.label);
      navigate(`/admin/leads?${p.toString()}`);
    },
    [navigate, leadsBySource],
  );
  // Sparklines are daily MONTH-TO-DATE snapshots (kpi-snapshot cron) — under
  // any other period the tile's number and the trend would silently disagree
  // on basis, so the series only render while the selector is on MTD.
  const kpiStripProps = {
    kpis,
    kpisLoading,
    kpisError,
    kpiTargets,
    kpiHistory: period === "mtd" ? kpiHistory?.series : null,
  };

  return (
    <DashboardAccessState forbidden={forbidden}>
      {/* Sticky jump-nav + period selector. The period drives the KPI tiles
          (distributed across sections) and the Marketing Attribution panels;
          everything else keeps its fixed window (labeled per card). */}
      <DashboardJumpNav
        sections={SECTIONS}
        period={period}
        customRange={customRange}
        onSelectPeriod={selectNamedPeriod}
        onApplyCustomRange={applyCustomRange}
        activeSection={isMobile ? mobileTab : undefined}
        onSelectSection={isMobile ? selectMobileTab : undefined}
      />

      {rateLimited && <ActionFeedback error className="mb-4">
        Too many requests. The dashboard will retry automatically.
      </ActionFeedback>}

      {sectionVisible("today") && (
        <TodaySection today={today}
          buyerView={buyerView} opsScoreboard={opsScoreboard} paidCallbacks={paidCallbacks} recurringPlansBridge={recurringPlansBridge} capAlloc={capAlloc} opsMetrics={opsMetrics} compare={compare}
          errors={errors} pending={pending} onRetry={retryFeed} {...kpiStripProps} />
      )}

      {/* AI chart builder — describe a metric, the AI builds + pins it. Gated off
          by default; the model only proposes SQL, the server sandboxes it. On
          mobile it stays mounted but hidden outside Today, so a section switch
          keeps the prompt, the preview and a request still in flight. */}
      {aiChartsEnabled && (
        <div className="mb-5" hidden={!sectionVisible("today")}>
          <Suspense fallback={null}>
            <AiChartsPanel active={sectionVisible("today")} />
          </Suspense>
        </div>
      )}

      {hasMetricErrors && !rateLimited && (
        <ActionFeedback error onRetry={retryFeed} className="mb-4">
          Some dashboard data could not be refreshed. Previously loaded values may be out of date.
        </ActionFeedback>
      )}

      <Suspense fallback={<div className="py-6 text-center text-14 text-ink-secondary">Loading section…</div>}>
      {sectionVisible("growth") && (
        <GrowthSection
          data={data}
          pending={pending}
          errors={errors}
          onRetry={retryFeed}
          compare={compare}
          revenueByCity={revenueByCity}
          capAlloc={capAlloc}
          callsBySource={callsBySource}
          leadsBySource={leadsBySource}
          channelMix={channelMix}
          leadFunnel={leadFunnel} leadReports={values}
          attributionLoading={attributionLoading}
          attributionError={attributionError}
          serviceLines={serviceLines}
          onDrillSource={drillToSource}
          {...kpiStripProps}
        />
      )}

      {sectionVisible("profit") && (
        <ProfitSection
          pending={pending}
          onRetry={retryFeed}
          mix={mix}
          ebitda={ebitda}
          officeCost={officeCost}
          crossSell={crossSell}
          opsMetrics={opsMetrics}
          profitByZip={profitByZip} revenueOverview={revenueOverview}
          {...kpiStripProps}
        />
      )}

      {sectionVisible("retention") && (
        <RetentionSection
          pending={pending}
          onRetry={retryFeed}
          mrrTrend={mrrTrend}
          mrrBridge={mrrBridge}
          recurringPlansBridge={recurringPlansBridge}
          churnReasons={churnReasons}
          cohort={cohort}
          reviewTrend={reviewTrend}
          reportEngagement={reportEngagement}
          {...kpiStripProps}
        />
      )}

      {sectionVisible("cash") && (
        <CashSection
          pending={pending}
          onRetry={retryFeed}
          aging={aging}
          billing={billing?.summary}
          buyerView={buyerView}
          cashForecast={cashForecast}
          cashForecastForbidden={isForbiddenError(errors.cashForecast)}
          {...kpiStripProps}
        />
      )}
      </Suspense>
    </DashboardAccessState>
  );
}
