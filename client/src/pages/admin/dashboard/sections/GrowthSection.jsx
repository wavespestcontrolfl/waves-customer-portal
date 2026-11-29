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
import DashboardSection from "../DashboardSection";
import MobileFold from "../MobileFold";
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

function googleReviewsHero(k) {
  const rating = k?.googleReviewRating;
  const count = k?.googleReviewCount;
  const unresponded = Number(k?.googleUnresponded) || 0;
  return {
    label: "Google Reviews",
    value: rating != null ? `${Number(rating).toFixed(1)}★` : "—",
    sub: count
      ? `${fmtInt(count)} reviews${unresponded > 0 ? ` · ${fmtInt(unresponded)} need reply` : ""}`
      : "Google Business Profile",
    alert: unresponded > 0,
  };
}

function OrganicTrafficSection({ isMobile, organicTraffic, pending, onRetry }) {
  if (isMobile) {
    return (
      <MobileFold title="Organic Search & Traffic" sub="GSC + GA4 · trailing 30d">
        <div className="px-1 pt-1">
          <DashboardFeed value={organicTraffic} pending={pending} label="organic traffic" onRetry={onRetry}>
            <OrganicTrafficCard data={organicTraffic} />
          </DashboardFeed>
        </div>
      </MobileFold>
    );
  }
  return (
    <div className="mt-4">
      <ChartCard title="Organic search & website traffic" sub="Google Search Console + GA4 · trailing 30 days vs prior 30 days">
        <DashboardFeed value={organicTraffic} pending={pending} label="organic traffic" onRetry={onRetry}>
          <OrganicTrafficCard data={organicTraffic} />
        </DashboardFeed>
      </ChartCard>
    </div>
  );
}

// Build a daily-revenue sparkline series from the array of { date, total }
// returned by /admin/dashboard. Pad to at least 2 points so the sparkline
// renders even on day 1 of the month.
function sparkSeries(daily) {
  if (!Array.isArray(daily) || daily.length === 0) return [];
  if (daily.length === 1) return [0, daily[0].total];
  return daily.map((d) => Number(d.total) || 0);
}

const periodTag = (feed) => feed?.period?.label || "MTD";

// GROWTH — is the business growing? Revenue capture, hero KPIs, lead-to-booked
// conversion, the estimate funnel, and where the leads/dollars come from.
export default function GrowthSection({
  data,
  loadError,
  onRetry,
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
  leadFunnel,
  channelRoi,
  attributionLoading,
  attributionError,
  leadFunnelLoading,
  leadFunnelError,
  channelRoiLoading,
  channelRoiError,
  serviceLines,
  serviceLinesError,
  onDrillSource,
  isMobile,
  pending = {},
}) {
  const k = data?.kpis || {};
  const dailySpark = sparkSeries(data?.revenueChart?.daily);
  const sales = kpis?.sales || {};
  const salesUnavailable = !!sales.error;

  // Hero KPI tiles. Google Rating tile intentionally removed. Review Index
  // uses /rate/:token submissions and is not a standard NPS calculation.
  const HERO = [
    {
      label: "Revenue MTD",
      value: fmtMoney(k.revenueMTD),
      delta: compare?.deltas?.revenue ?? k.revenueChangePercent,
      deltaSuffix: "% vs same days last month",
      series: dailySpark,
    },
    {
      label: "Active Customers",
      value: fmtInt(k.activeCustomers),
      sub: `+${fmtInt(k.newCustomersThisMonth)} new MTD`,
    },
    {
      label: "MRR",
      value: fmtMoney(data?.mrr),
      // Headline MRR counts every recurring account, but paused-autopay and
      // overdue accounts aren't actually going to bill. When any MRR is at
      // risk, surface the committed-vs-at-risk split instead of ARR so the
      // headline doesn't silently overstate the run-rate.
      sub:
        data?.mrrBreakdown?.atRisk > 0
          ? `${fmtMoneyCompact(data.mrrBreakdown.committed)} committed · ${fmtMoneyCompact(data.mrrBreakdown.atRisk)} at risk`
          : `ARR ${fmtMoneyCompact(data?.mrr * 12)}`,
    },
    {
      // Every WaveGuard plan member whatever the billing type, at the plan's
      // monthly average. MRR above counts the monthly-dues lane only, so it
      // leaves most plan members out.
      label: "Recurring plans",
      value: data?.recurringPlans ? fmtMoney(data.recurringPlans.monthly) : "—",
      sub: data?.recurringPlans
        ? `${fmtInt(data.recurringPlans.customers)} members · every billing type`
        : "every billing type",
    },
    googleReviewsHero(k),
  ];

  return (
    <DashboardSection
      id="growth"
      title="Growth"
      caption="Is the business growing?"
      about="Top of the funnel to closed revenue: how much estimated work you're capturing, revenue vs the same days last month, lead-to-booked conversion, and where customers actually come from. The ad-dollars card banding is 12-month gross-profit LTV against all-in acquisition cost — 3:1 is the floor; cut what's below it, feed what's far above it."
    >
      {(!data?.kpis || loadError) && <ActionFeedback error={!!loadError} onRetry={loadError ? onRetry : undefined} className="mb-4">
        {loadError
          ? data?.kpis ? "Growth data could not be refreshed. Showing last loaded data." : "Growth data could not be loaded."
          : "Loading growth…"}
      </ActionFeedback>}
      {/* Sales Capture gauge + Revenue trend — capture rate next to the
          revenue it drives. */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4 md:mb-5">
        {salesCapture && (
          <ChartCard
            title="Sales capture"
            sub={`${fmtMoney(salesCapture.captured)} captured of ${fmtMoney(
              (salesCapture.captured || 0) + (salesCapture.missed || 0),
            )} estimated · ${periodTag(salesCapture)}`}
          >
            <CaptureGauge
              captureRate={salesCapture.captureRate}
              captured={salesCapture.captured}
              missed={salesCapture.missed}
              wonCount={salesCapture.wonCount}
              lostCount={salesCapture.lostCount}
            />
            <Verdict verdict={captureVerdict(salesCapture)} />
          </ChartCard>
        )}
        {data?.kpis && <ChartCard
          title={`Revenue — ${new Date().toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "America/New_York" })}`}
          sub={
            compare?.deltas?.revenue != null
              ? `${compare.deltas.revenue >= 0 ? "↑" : "↓"} ${Math.abs(compare.deltas.revenue)}% vs ${compare.against?.label?.toLowerCase() || "prior period"}`
              : "vs same days last month"
          }
          action={
            <span className="text-ui-caption text-ink-secondary">
              MRR{" "}
              <span className="u-nums font-medium text-zinc-900 ml-1">
                {fmtMoney(data.mrr)}
              </span>
            </span>
          }
        >
          <RevenueTrendArea
            current={compare?.period?.series || data.revenueChart?.daily || []}
            prior={compare?.against?.series || []}
          />
        </ChartCard>}
      </div>

      {/* Hero KPI row — sparkline + delta. Column steps follow the pane, not
          the viewport: the fixed sidebar takes 220-240px from md up. */}
      {data?.kpis && <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3 mb-4 md:mb-5 max-lg:[&>:last-child:nth-child(odd)]:col-span-2">
        {HERO.map((h) => (
          <KpiSparklineTile key={h.label} {...h} />
        ))}
      </div>}

      {/* Lead-conversion tiles for the selected period */}
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              {/* Threshold tones come from the kpi_targets store via
                  metricKey; `alert` keeps only the unavailable-data red. */}
              <KpiTile
                label="Lead → Booked"
                metricKey="lead_conversion"
                targets={kpiTargets}
                history={kpiHistory}
                value={
                  !salesUnavailable && sales.conversion != null
                    ? `${sales.conversion}%`
                    : "—"
                }
                sub={
                  salesUnavailable
                    ? "lead metrics unavailable"
                    : `${sales.booked ?? 0}/${sales.leads ?? 0} leads`
                }
                alert={salesUnavailable}
                chart={{ kind: "gauge", value: salesUnavailable ? null : sales.conversion, max: 100 }}
              />
              <KpiTile
                label="Response Speed"
                metricKey="response_speed_min"
                targets={kpiTargets}
                history={kpiHistory}
                value={
                  !salesUnavailable && sales.avgResponseMin != null
                    ? `${sales.avgResponseMin}m`
                    : "—"
                }
                sub={
                  salesUnavailable
                    ? "lead metrics unavailable"
                    : "lead → first contact"
                }
                alert={salesUnavailable}
                chart={{ kind: "bullet", value: salesUnavailable ? null : sales.avgResponseMin }}
              />
              <KpiTile
                label="Call → Booking"
                value={
                  !salesUnavailable && sales.callToBooking != null
                    ? `${sales.callToBooking}%`
                    : "—"
                }
                sub={
                  salesUnavailable
                    ? "lead metrics unavailable"
                    : `${sales.booked ?? 0} booked / ${sales.inboundCalls ?? 0} calls`
                }
                chart={{ kind: "gauge", value: salesUnavailable ? null : sales.callToBooking, max: 100 }}
              />
              <KpiTile
                label="Memberships Sold"
                value={
                  kpis.membershipsSold != null
                    ? fmtInt(kpis.membershipsSold)
                    : "—"
                }
                sub="new WaveGuard members"
              />
            </>
          )}
        </KpiStrip>
      </div>

      {/* Estimate funnel + revenue by city */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4 md:mb-5">
        <ChartCard
          title="Estimate funnel"
          sub={
            funnel?.period ? `${funnel.period.from} → ${funnel.period.to}` : ""
          }
        >
          <DashboardFeed value={funnel} pending={pending.funnel} label="estimate funnel" onRetry={onRetry}>
            <EstimateFunnel
              funnel={funnel?.funnel}
              rates={funnel?.rates}
              cohort={funnel?.cohort}
              totalAcceptedValue={funnel?.total_accepted_value}
              byService={funnel?.by_service}
            />
          </DashboardFeed>
          <Verdict verdict={funnelVerdict(funnel)} />
        </ChartCard>
        {revenueByCity ? (
          <ChartCard
            title="Revenue by city"
            sub={`${fmtMoney(revenueByCity.total || 0)} · ${periodTag(revenueByCity)}`}
          >
            <RevenueByCity
              cities={revenueByCity.cities || []}
              total={revenueByCity.total || 0}
            />
          </ChartCard>
        ) : (
          <div />
        )}
      </div>

      {/* By service line — close rate, aging backlog, 90-day retention and ad
          cost per new customer for each line, same period selector as the
          attribution cards below. */}
      {serviceLines && serviceLinesError && <ActionFeedback error onRetry={onRetry} className="mb-3">
        Service line numbers could not be refreshed. Showing last loaded data.
      </ActionFeedback>}
      {isMobile ? (
        <MobileFold
          title="By Service Line"
          sub={serviceLines?.period?.label || kpis?.periodLabel || "Month to Date"}
        >
          <div className="px-1 pt-1">
            <ServiceLineTiles data={serviceLines} pending={pending.serviceLines} onRetry={onRetry} />
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard
            title="By service line"
            sub={serviceLines?.period?.label || kpis?.periodLabel || "Month to Date"}
          >
            <ServiceLineTiles data={serviceLines} pending={pending.serviceLines} onRetry={onRetry} />
          </ChartCard>
        </div>
      )}

      {/* Capital allocation — acquisition channels banded by LTV:CAC. Basis
          (stated on the card itself): 12-mo lifetime GROSS PROFIT ÷ all-in
          marketing cost (ad spend + retainers + referral rewards) — see
          server/services/capital-allocation.js. Trailing 90 days. */}
      {isMobile ? (
        <MobileFold
          title="Where to Put Ad Dollars"
          sub="gross-profit LTV : all-in CAC · 90 days"
        >
          {/* No inner ChartCard — the fold's summary already carries the
              title/sub, and repeating them read as a rendering bug. */}
          <div className="px-1 pt-1">
            <DashboardFeed value={capAlloc} pending={pending.capAlloc} label="ad spend" onRetry={onRetry}>
              <CapitalAllocationCard data={capAlloc} />
            </DashboardFeed>
            <Verdict verdict={capitalVerdict(capAlloc)} />
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard
            title="Where to put ad dollars"
            sub="acquisition channels by gross-profit LTV : all-in CAC · last 90 days"
          >
            <DashboardFeed value={capAlloc} pending={pending.capAlloc} label="ad spend" onRetry={onRetry}>
              <CapitalAllocationCard data={capAlloc} />
            </DashboardFeed>
            <Verdict verdict={capitalVerdict(capAlloc)} />
          </ChartCard>
        </div>
      )}

      {/* Channel ROI — the ad-dollars card's tabular twin: money in vs all-in
          money out per channel (attribution-row + job-cost basis, stated on
          the card; same period selector as the attribution panels below,
          unlike the fixed-90-day banding card above). */}
      {channelRoi && channelRoiError && <ActionFeedback error onRetry={onRetry} className="mb-3">
        Channel ROI could not be refreshed. Showing last loaded data.
      </ActionFeedback>}
      {isMobile ? (
        <MobileFold
          title="Channel ROI"
          sub={channelRoi?.period?.label || kpis?.periodLabel || "Month to Date"}
        >
          <div className="px-1 pt-1">
            <ChannelROI
              data={channelRoi}
              loading={channelRoiLoading}
              error={channelRoiError}
            />
          </div>
        </MobileFold>
      ) : (
        <div className="mb-5">
          <ChartCard
            title="Channel ROI"
            sub={channelRoi?.period?.label || kpis?.periodLabel || "Month to Date"}
          >
            <ChannelROI
              data={channelRoi}
              loading={channelRoiLoading}
              error={channelRoiError}
            />
          </ChartCard>
        </div>
      )}

      {/* Upstream lead-attribution row.
          - Calls by Source: call_log JOIN lead_sources by dialed number
          - Leads by Source: leads GROUP BY lead_source_id
          - Channel Mix:     leads.first_contact_channel breakdown
          Uses the same period selector as the KPI tiles. */}
      {isMobile ? (
        <MobileFold
          title="Marketing Attribution"
          sub={
            callsBySource?.period?.label || kpis?.periodLabel || "Month to Date"
          }
        >
          <AttributionScorecard
            callsBySource={callsBySource}
            leadsBySource={leadsBySource}
            channelMix={channelMix}
            loading={attributionLoading}
            error={attributionError}
            onDrillSource={onDrillSource}
          />
        </MobileFold>
      ) : (
        <ChartCard
          title="Marketing attribution"
          sub={
            callsBySource?.period?.label || kpis?.periodLabel || "Month to Date"
          }
        >
          <AttributionScorecard
            callsBySource={callsBySource}
            leadsBySource={leadsBySource}
            channelMix={channelMix}
            loading={attributionLoading}
            error={attributionError}
            onDrillSource={onDrillSource}
          />
        </ChartCard>
      )}

      {/* Lead funnel by source — how far each channel's leads actually get
          (attribution-row basis, stated on the card; same period selector). */}
      {leadFunnel && leadFunnelError && <ActionFeedback error onRetry={onRetry} className="mb-3">
        Lead funnel could not be refreshed. Showing last loaded data.
      </ActionFeedback>}
      {isMobile ? (
        <MobileFold
          title="Lead Funnel"
          sub={leadFunnel?.period?.label || kpis?.periodLabel || "Month to Date"}
        >
          <div className="px-1 pt-1">
            <FunnelBySource
              data={leadFunnel}
              loading={leadFunnelLoading}
              error={leadFunnelError}
            />
          </div>
        </MobileFold>
      ) : (
        <div className="mt-4">
          <ChartCard
            title="Lead funnel"
            sub={leadFunnel?.period?.label || kpis?.periodLabel || "Month to Date"}
          >
            <FunnelBySource
              data={leadFunnel}
              loading={leadFunnelLoading}
              error={leadFunnelError}
            />
          </ChartCard>
        </div>
      )}
      <OrganicTrafficSection
        isMobile={isMobile}
        organicTraffic={organicTraffic}
        pending={pending.organicTraffic}
        onRetry={onRetry}
      />
    </DashboardSection>
  );
}
