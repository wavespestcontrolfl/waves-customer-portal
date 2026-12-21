// admin-ui-standard: v1
import { useState } from "react";
import DashboardFeed from "../DashboardFeed";
import { ActionFeedback } from "../../../../components/ui";
import {
  AttributionScorecard,
  CapitalAllocationCard,
  CaptureGauge,
  ChartCard,
  EstimateFunnel,
  KpiSparklineTile,
  RevenueByCity,
  RevenueTrendArea,
  fmtInt,
  fmtMoney,
  fmtMoneyCompact,
} from "../../../../components/dashboard/charts";
import { formatETDate } from "../../../../lib/timezone";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import { KpiStrip, KpiTile } from "../KpiTile";
import Verdict from "../Verdict";
import FunnelBySource from "../FunnelBySource";
import ChannelROI from "../ChannelROI";
import ServiceLineTiles from "../ServiceLineTiles";
import OrganicTrafficCard from "../OrganicTrafficCard";
import {
  capitalVerdict,
  captureVerdict,
  funnelVerdict,
} from "../scorecard-metrics";

const periodTag = (feed, kpis) => feed?.period?.label || kpis?.periodLabel || "This month";

function googleReviewsHero(k) {
  const rating = k?.googleReviewRating;
  const count = k?.googleReviewCount;
  const unresponded = Number(k?.googleUnresponded) || 0;
  const unanswered = unresponded > 0 ? ` · ${fmtInt(unresponded)} unanswered` : "";
  return {
    label: "Google Reviews",
    value: rating != null ? `${Number(rating).toFixed(1)}★` : "—",
    sub: count == null ? "unavailable" : `${fmtInt(count)} reviews${unanswered}`,
    alert: unresponded > 0,
  };
}

function heroTiles(data, compare) {
  const { kpis: k, mrr, recurringPlans: plans } = data;
  const { atRisk, committed } = data.mrrBreakdown || {};
  return [
    {
      label: "Revenue this month",
      value: fmtMoney(k.revenueMTD),
      delta: compare?.deltas?.revenue ?? k.revenueChangePercent,
      deltaSuffix: "% vs same days last month",
      series: (data.revenueChart?.daily || []).map((d) => d.total),
    },
    {
      label: "Active Customers",
      value: fmtInt(k.activeCustomers),
      sub: `+${fmtInt(k.newCustomersThisMonth)} new this month`,
    },
    {
      label: "MRR",
      value: fmtMoney(mrr),
      // Paused-autopay and overdue accounts will not bill, so name the part of MRR at risk.
      sub: atRisk > 0
        ? `${fmtMoneyCompact(committed)} committed · ${fmtMoneyCompact(atRisk)} at risk`
        : `ARR ${fmtMoneyCompact(mrr * 12)}`,
    },
    {
      // Every WaveGuard plan member whatever the billing type. MRR counts the monthly-dues lane only.
      label: "Recurring plans",
      value: plans ? fmtMoney(plans.monthly) : "—",
      sub: plans ? `${fmtInt(plans.customers)} members · every billing type` : "every billing type",
    },
    googleReviewsHero(k),
  ];
}

// `alert` is the unavailable-data red only; the kpi_targets store sets every other tone.
function LeadTiles({ kpis, kpiTargets, kpiHistory }) {
  const sales = kpis.sales || {};
  const down = !!sales.error;
  const known = (value) => (down ? null : value);
  const text = (value, unit) => (known(value) == null ? "—" : `${value}${unit}`);
  const shared = { targets: kpiTargets, history: kpiHistory, alert: down };
  return (
    <>
      <KpiTile
        {...shared}
        label="Lead → Booked"
        metricKey="lead_conversion"
        value={text(sales.conversion, "%")}
        sub={down ? "lead metrics unavailable" : `${sales.booked ?? 0}/${sales.leads ?? 0} leads`}
        chart={{ kind: "gauge", value: known(sales.conversion), max: 100 }}
      />
      <KpiTile
        {...shared}
        label="Response Speed"
        metricKey="response_speed_min"
        value={text(sales.avgResponseMin, "m")}
        sub={down ? "lead metrics unavailable" : "lead → first contact"}
        chart={{ kind: "bullet", value: known(sales.avgResponseMin) }}
      />
      <KpiTile
        label="Call → Booking"
        value={text(sales.callToBooking, "%")}
        sub={known(sales.inboundCalls) == null ? "unavailable" : `${sales.bookedFromCalls ?? 0} booked / ${sales.inboundCalls} calls`}
        chart={{ kind: "gauge", value: known(sales.callToBooking), max: 100 }}
      />
      <KpiTile
        label="Memberships Sold"
        value={kpis.membershipsSold != null ? fmtInt(kpis.membershipsSold) : "—"}
        sub={`new WaveGuard member${kpis.membershipsSold === 1 ? "" : "s"}`}
      />
    </>
  );
}

function RevenueCard({ data, compare }) {
  const { deltas, period, against } = compare || {};
  const delta = deltas?.revenue;
  return (
    <ChartCard
      title={`Revenue — ${formatETDate(new Date(), { month: "long", year: "numeric" })}`}
      sub={delta != null ? `${delta >= 0 ? "↑" : "↓"} ${Math.abs(delta)}% vs ${against.label.toLowerCase()}` : "vs same days last month"}
    >
      <RevenueTrendArea current={period?.series || data.revenueChart?.daily} prior={against?.series} />
    </ChartCard>
  );
}

// Loaded numbers stay on screen when a refresh fails. This line says that they are old.
function StaleNote({ label, value, error, onRetry }) {
  if (!value || !error) return null;
  return (
    <ActionFeedback error onRetry={onRetry} className="mb-3">
      {label} could not be refreshed. Showing last loaded data.
    </ActionFeedback>
  );
}

// GROWTH: is the business growing? What was captured, which quotes and leads convert, and where they come from.
export default function GrowthSection({
  data,
  compare,
  salesCapture,
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  funnel,
  revenueByCity,
  organicTraffic,
  capAlloc,
  callsBySource,
  leadsBySource,
  channelMix,
  attributionLoading,
  attributionError,
  leadFunnel,
  channelRoi,
  serviceLines,
  onDrillSource,
  pending = {},
  errors = {},
  onRetry,
}) {
  const feed = (key, value, label) => ({ value, label, onRetry, pending: pending[key] });
  const stale = (key, value, label) => ({ value, label, onRetry, error: errors[key] });
  const loaded = !!data?.kpis;
  const [funnelView, setFunnelView] = useState("source"); // kept here: the card reloads with each period
  const attribution = attributionLoading || attributionError ? null : leadsBySource;
  return (
    <DashboardSection id="growth" title="Growth">
      {!loaded && (
        <ActionFeedback error={!!errors.data} onRetry={errors.data ? onRetry : undefined} className="mb-4">
          {errors.data ? "Growth data could not be loaded." : "Loading growth…"}
        </ActionFeedback>
      )}
      <StaleNote {...stale("data", data?.kpis, "Growth data")} />

      <div className="mb-4 grid grid-cols-1 gap-3 md:mb-5 md:grid-cols-2">
        <ChartCard title="Sales capture" sub={periodTag(salesCapture, kpis)}>
          <DashboardFeed {...feed("salesCapture", salesCapture, "sales capture")}>
            <CaptureGauge {...salesCapture} />
            <Verdict verdict={captureVerdict(salesCapture)} />
          </DashboardFeed>
        </ChartCard>
        {loaded && <RevenueCard data={data} compare={compare} />}
      </div>

      {/* Column steps follow the pane, not the viewport: the fixed sidebar takes 220-240px from md up. */}
      {loaded && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:mb-5 lg:grid-cols-3 xl:grid-cols-5 max-lg:[&>:last-child:nth-child(odd)]:col-span-2">
          {heroTiles(data, compare).map((h) => <KpiSparklineTile key={h.label} {...h} />)}
        </div>
      )}

      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && <LeadTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />}
        </KpiStrip>
      </div>

      <div className="mb-4 grid grid-cols-1 gap-3 md:mb-5 md:grid-cols-2">
        <ChartCard title="Estimate funnel" sub={periodTag(funnel, kpis)}>
          <DashboardFeed {...feed("funnel", funnel, "estimate funnel")}>
            <EstimateFunnel funnel={funnel?.funnel} cohort={funnel?.cohort} byService={funnel?.by_service} />
            <Verdict verdict={funnelVerdict(funnel)} />
          </DashboardFeed>
        </ChartCard>
        <ChartCard
          title="Revenue by city"
          sub={revenueByCity && `${fmtMoney(revenueByCity.total || 0)} · ${periodTag(revenueByCity, kpis)}`}
        >
          <DashboardFeed {...feed("revenueByCity", revenueByCity, "revenue by city")}>
            <RevenueByCity cities={revenueByCity?.cities} />
          </DashboardFeed>
        </ChartCard>
      </div>

      <StaleNote {...stale("serviceLines", serviceLines, "Service line numbers")} />
      <FoldCard title="By service line" sub={periodTag(serviceLines, kpis)}>
        <ServiceLineTiles data={serviceLines} pending={pending.serviceLines} onRetry={onRetry} />
      </FoldCard>

      {/* Last 90 days whatever the period: server/services/capital-allocation.js. */}
      <FoldCard title="Where to put ad dollars" sub="gross-profit LTV : all-in CAC · last 90 days">
        <DashboardFeed {...feed("capAlloc", capAlloc, "ad spend")}>
          <CapitalAllocationCard data={capAlloc} />
          <Verdict verdict={capitalVerdict(capAlloc)} />
        </DashboardFeed>
      </FoldCard>

      <StaleNote {...stale("channelRoi", channelRoi, "Channel ROI")} />
      <FoldCard title="Channel ROI" sub={periodTag(channelRoi, kpis)}>
        <DashboardFeed {...feed("channelRoi", channelRoi, "channel ROI")}>
          <ChannelROI data={channelRoi} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="Marketing attribution" sub={periodTag(callsBySource, kpis)}>
        <DashboardFeed value={attribution} pending={attributionLoading} label="marketing attribution" onRetry={onRetry}>
          <AttributionScorecard
            callsBySource={callsBySource}
            leadsBySource={leadsBySource}
            channelMix={channelMix}
            onDrillSource={onDrillSource}
          />
        </DashboardFeed>
      </FoldCard>

      <StaleNote {...stale("leadFunnel", leadFunnel, "Lead funnel")} />
      <FoldCard title="Lead funnel" sub={periodTag(leadFunnel, kpis)}>
        <DashboardFeed {...feed("leadFunnel", leadFunnel, "lead funnel")}>
          <FunnelBySource data={leadFunnel} view={funnelView} onView={setFunnelView} />
        </DashboardFeed>
      </FoldCard>

      <FoldCard title="Organic search & website traffic" sub="last 30 days vs prior 30 days">
        <DashboardFeed {...feed("organicTraffic", organicTraffic, "organic traffic")}>
          <OrganicTrafficCard data={organicTraffic} />
        </DashboardFeed>
      </FoldCard>
    </DashboardSection>
  );
}
