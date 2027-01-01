// admin-ui-standard: v1
import { useState } from "react";
import DashboardFeed from "../DashboardFeed";
import { ActionFeedback } from "../../../../components/ui";
import {
  AttributionScorecard,
  CapitalAllocationCard,
  ChartCard,
  KpiSparklineTile,
  RevenueByCity,
  RevenueTrendArea,
  fmtInt,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import { KnownTile, KpiStrip, KpiTile, NumbersFailed } from "../KpiTile";
import FunnelBySource from "../FunnelBySource";
import LeadSourceActions from "../LeadSourceActions";
import { CallProcessingCard, CallsThisMonth } from "../CallReports";
import ServiceLineTiles from "../ServiceLineTiles";
import { attributionHead, cityHead, funnelHead, leadSourceHead, revenueHead, serviceLineHead } from "../section-headlines";

const periodTag = (feed, kpis) => feed?.period?.label || kpis?.periodLabel || "This month";

function googleReviewsHero(k) {
  const rating = k?.googleReviewRating;
  const count = k?.googleReviewCount;
  const unresponded = Number(k?.googleUnresponded) || 0;
  const unanswered = unresponded > 0 ? ` · ${fmtInt(unresponded)} unanswered` : "";
  return {
    label: "Google reviews",
    value: rating != null ? `${Number(rating).toFixed(1)}★` : "—",
    sub: count == null ? null : `${fmtInt(count)} reviews${unanswered}`,
    alert: unresponded > 0,
  };
}

function heroTiles(data) {
  const { kpis: k } = data;
  return [
    {
      label: "Active customers",
      value: fmtInt(k.activeCustomers),
      sub: `+${fmtInt(k.newCustomersThisMonth)} new this month`,
    },
    googleReviewsHero(k),
  ];
}

// The server answered, but could not read one of the numbers in the tiles.
function growthFailed(data, kpis) {
  const { sales = {}, membershipsSold } = kpis || {};
  return Boolean((data && data.kpis.googleReviewCount == null) || (kpis && (sales.error || sales.inboundCalls == null || membershipsSold == null)));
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
      <KnownTile
        {...shared}
        known={down ? 0 : sales.conversion}
        label="Leads booked"
        metricKey="lead_conversion"
        value={text(sales.conversion, "%")}
        sub={down ? null : `${sales.booked ?? 0}/${sales.leads ?? 0} leads`}
        chart={{ kind: "gauge", value: known(sales.conversion), max: 100 }}
      />
      <KnownTile
        known={known(sales.inboundCalls) == null ? 0 : sales.callToBooking}
        label="Calls booked"
        value={text(sales.callToBooking, "%")}
        sub={known(sales.inboundCalls) == null ? null : `${sales.bookedFromCalls ?? 0} booked / ${sales.inboundCalls} calls`}
        chart={{ kind: "gauge", value: known(sales.callToBooking), max: 100 }}
      />
      <KpiTile
        label="Memberships sold"
        value={kpis.membershipsSold != null ? fmtInt(kpis.membershipsSold) : "—"}
        sub={kpis.membershipsSold != null && `new WaveGuard member${kpis.membershipsSold === 1 ? "" : "s"}`}
      />
    </>
  );
}

function RevenueCard({ data, compare }) {
  const { period, against } = compare || {};
  return (
    <ChartCard {...revenueHead(data.kpis.revenueMTD, compare)}>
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

const CARD = "mb-4 md:mb-5";

// A report that was read and has nothing in its `list` gets no card. One not read yet, or not readable, keeps its card and
// says so. So does one with caveats, which name a part that could not be read.
function Report({ head, list, className, children, ...feed }) {
  if (feed.value != null && !feed.value[list]?.length && !feed.value.caveats?.length) return null;
  return <ChartCard {...head} className={className}><DashboardFeed {...feed}>{children}</DashboardFeed></ChartCard>;
}

// GROWTH: is the business growing, and where do leads come from? Speed to lead and estimate results sit in Quotes.
export default function GrowthSection({
  data,
  compare,
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  revenueByCity,
  capAlloc,
  callsBySource,
  leadsBySource,
  channelMix,
  attributionLoading, attributionError,
  leadFunnel, leadReports,
  serviceLines, onDrillSource,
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

      <div className="mb-4 grid grid-cols-1 gap-3 md:mb-5 md:grid-cols-2 md:[&>:only-child]:col-span-2">
        {loaded && <RevenueCard data={data} compare={compare} />}
        <Report list="cities" head={cityHead(revenueByCity, periodTag(revenueByCity, kpis))} {...feed("revenueByCity", revenueByCity, "revenue by city")}>
          <RevenueByCity cities={revenueByCity?.cities} />
        </Report>
      </div>

      <NumbersFailed failed={growthFailed(data, kpis)} what="growth" onRetry={onRetry} />
      {loaded && (
        <div className="mb-4 grid grid-cols-2 gap-3 md:mb-5">
          {heroTiles(data).map((h) => <KpiSparklineTile key={h.label} {...h} />)}
        </div>
      )}

      <div className="mb-4 md:mb-5">
        <KpiStrip section="growth" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && <LeadTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />}
        </KpiStrip>
      </div>

      <StaleNote {...stale("serviceLines", serviceLines, "Service line numbers")} />
      <Report list="lines" head={serviceLineHead(serviceLines, periodTag(serviceLines, kpis))} className={CARD} {...feed("serviceLines", serviceLines, "service line numbers")}>
        <ServiceLineTiles data={serviceLines} />
      </Report>

      {/* Last 90 days whatever the period: server/services/capital-allocation.js. */}
      <Report list="channels" head={leadSourceHead(capAlloc)} className={CARD} {...feed("capAlloc", capAlloc, "lead sources")}>
        <CapitalAllocationCard data={capAlloc} />
      </Report>

      <ChartCard {...attributionHead(attribution, periodTag(callsBySource, kpis))} className={CARD}>
        <DashboardFeed value={attribution} pending={attributionLoading} label="marketing attribution" onRetry={onRetry}>
          <AttributionScorecard
            callsBySource={callsBySource} leadsBySource={leadsBySource} channelMix={channelMix}
            onDrillSource={onDrillSource}
          />
        </DashboardFeed>
        <CallsThisMonth reports={leadReports} feed={feed} />
        <LeadSourceActions onSaved={onRetry} />
      </ChartCard>

      <StaleNote {...stale("leadFunnel", leadFunnel, "Lead funnel")} />
      <Report list="sources" head={funnelHead(leadFunnel, periodTag(leadFunnel, kpis))} className={CARD} {...feed("leadFunnel", leadFunnel, "lead funnel")}>
        <FunnelBySource data={leadFunnel} view={funnelView} onView={setFunnelView} />
      </Report>
      <CallProcessingCard reports={leadReports} feed={feed} />
    </DashboardSection>
  );
}
