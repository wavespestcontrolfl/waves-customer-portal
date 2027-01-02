// admin-ui-standard: v1
import { useState } from "react";
import DashboardFeed from "../DashboardFeed";
import { ActionFeedback } from "../../../../components/ui";
import {
  AttributionScorecard,
  CapitalAllocationCard,
  RevenueByCity,
  RevenueTrendArea,
  fmtInt,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import { ReportCard, Swipe } from "../BusinessChart";
import { KpiStrip, NumbersFailed, TileCharts } from "../KpiTile";
import { growthCharts } from "../tile-charts";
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
  return {
    label: "Google reviews",
    value: rating != null ? `${Number(rating).toFixed(1)}★` : "—",
    sub: count == null ? null : <>{fmtInt(count)} reviews{unresponded > 0 && <> · <span className="whitespace-nowrap font-medium text-alert-fg">{fmtInt(unresponded)} unanswered</span></>}</>,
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

function RevenueCard({ data, compare }) {
  const { period, against } = compare || {};
  return (
    <ReportCard {...revenueHead(data.kpis.revenueMTD, compare)}>
      <RevenueTrendArea current={period?.series || data.revenueChart?.daily} prior={against?.series} names={[period?.label || "This month", against?.label]} />
    </ReportCard>
  );
}

// Loaded numbers stay on screen when a refresh fails. This line says that they are old.
function StaleNote({ label, value, error, onRetry }) {
  if (!value || !error) return null;
  return (
    <ActionFeedback error onRetry={onRetry}>
      {label} could not be refreshed. Showing last loaded data.
    </ActionFeedback>
  );
}

// A report that was read and has nothing in its `list` gets no card. One not read yet, or not readable, keeps its card and
// says so. So does one with caveats, which name a part that could not be read.
const hasNone = (feed, list) => feed != null && !feed[list]?.length && !feed.caveats?.length;
function Report({ head, list, children, ...feed }) {
  if (hasNone(feed.value, list)) return null;
  return <ReportCard {...head}><DashboardFeed {...feed}>{children}</DashboardFeed></ReportCard>;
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
  const nothing = [attribution, callsBySource, leadReports?.callsThisMonth].every((report) => report && !report.sources?.length); // only the buttons
  return (
    <DashboardSection id="growth" title="Growth">
      {!loaded && (
        <ActionFeedback error={!!errors.data} onRetry={errors.data ? onRetry : undefined}>
          {errors.data ? "Growth data could not be loaded." : "Loading growth…"}
        </ActionFeedback>
      )}
      <StaleNote {...stale("data", data?.kpis, "Growth data")} />

      <Swipe label="Revenue" cards={[
        loaded && { key: "revenue", node: <RevenueCard data={data} compare={compare} /> },
        !hasNone(revenueByCity, "cities") && { key: "city", urgent: !revenueByCity, node: (
          <Report list="cities" head={cityHead(revenueByCity, periodTag(revenueByCity, kpis))} {...feed("revenueByCity", revenueByCity, "revenue by city")}>
            <RevenueByCity cities={revenueByCity?.cities} />
          </Report>
        ) },
      ]} />

      <NumbersFailed failed={growthFailed(data, kpis)} what="growth" onRetry={onRetry} />
      <div>
        <KpiStrip gridClassName="charts" section="growth" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <TileCharts groups={growthCharts(kpis, { targets: kpiTargets, history: kpiHistory })}
              figures={[...(loaded ? heroTiles(data).reverse() : []), { label: "Memberships sold", value: kpis.membershipsSold != null ? fmtInt(kpis.membershipsSold) : "—", sub: kpis.membershipsSold != null ? `new WaveGuard member${kpis.membershipsSold === 1 ? "" : "s"}` : null }]} />
          )}
        </KpiStrip>
      </div>

      <StaleNote {...stale("serviceLines", serviceLines, "Service line numbers")} />
      <Report list="lines" head={serviceLineHead(serviceLines, periodTag(serviceLines, kpis))} {...feed("serviceLines", serviceLines, "service line numbers")}>
        <ServiceLineTiles data={serviceLines} />
      </Report>

      {/* Last 90 days whatever the period: server/services/capital-allocation.js. */}
      <Report list="channels" head={leadSourceHead(capAlloc)} {...feed("capAlloc", capAlloc, "lead sources")}>
        <CapitalAllocationCard data={capAlloc} />
      </Report>

      <ReportCard {...attributionHead(attribution, periodTag(callsBySource, kpis))}>
        <DashboardFeed value={attribution} pending={attributionLoading} label="marketing attribution" onRetry={onRetry}>
          <AttributionScorecard
            callsBySource={callsBySource} leadsBySource={leadsBySource} channelMix={channelMix}
            onDrillSource={onDrillSource}
          />
        </DashboardFeed>
        <CallsThisMonth reports={leadReports} feed={feed} />
        <div className={nothing ? "-mt-4" : undefined}><LeadSourceActions onSaved={onRetry} /></div>
      </ReportCard>

      <StaleNote {...stale("leadFunnel", leadFunnel, "Lead funnel")} />
      <Report list="sources" head={funnelHead(leadFunnel, periodTag(leadFunnel, kpis))} {...feed("leadFunnel", leadFunnel, "lead funnel")}>
        <FunnelBySource data={leadFunnel} view={funnelView} onView={setFunnelView} />
      </Report>
      <CallProcessingCard reports={leadReports} feed={feed} />
    </DashboardSection>
  );
}
