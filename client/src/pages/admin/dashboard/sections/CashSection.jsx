import DashboardFeed from "../DashboardFeed";
import {
  AgingBar,
  ChartCard,
  fmtMoneyCompact,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import MobileFold from "../MobileFold";
import BillingHealthPanel from "../BillingHealthPanel";
import CashRunwayCard from "../CashRunwayCard";
import { KpiStrip, KpiTile } from "../KpiTile";
import Verdict from "../Verdict";
import { agingVerdict } from "../scorecard-metrics";

function PrepaidAndDraftsTile({ staleDrafts, buyerView }) {
  const prepaid = buyerView?.prepaidOwed?.value;
  const draftCount = staleDrafts?.count ?? null;
  const draftTotal = staleDrafts?.total ?? 0;
  const hasDrafts = draftCount != null && draftCount > 0;
  const value = prepaid != null
    ? fmtMoneyCompact(prepaid)
    : draftCount != null
      ? fmtMoneyCompact(draftTotal)
      : "—";
  const label = prepaid != null ? "Prepaid Owed" : "Stale Draft Invoices";
  const sub = prepaid != null
    ? draftCount == null
      ? "unearned prepay · draft count unavailable"
      : hasDrafts
        ? `${draftCount} unsent draft${draftCount === 1 ? "" : "s"} (${fmtMoneyCompact(draftTotal)}) 3d+`
        : "unearned prepay · 0 stale drafts"
    : draftCount != null
      ? `${draftCount} unsent 3+ days · invisible to dunning`
      : "unavailable";
  return <KpiTile label={label} value={value} sub={sub} alert={hasDrafts} />;
}

function CashRunwaySection({ cashForecast, forbidden, pending, onRetry }) {
  if (forbidden) return null;
  return (
    <div className="mb-5">
      <ChartCard title="Cash forecast & runway" sub="live bank pool & 13-week lowest projected balance">
        <DashboardFeed value={cashForecast} pending={pending} label="cash forecast" onRetry={onRetry}>
          <CashRunwayCard data={cashForecast} />
        </DashboardFeed>
      </ChartCard>
    </div>
  );
}

// CASH — are we collecting what we earned? Collections, AR aging, and the
// autopay/billing machinery that turns MRR into money.
const AUTOPAY_UNIT = { recurring_plans: "recurring plans" };

function autopaySub(billing) {
  const unit = AUTOPAY_UNIT[billing?.autopayScope] || "customers";
  return billing?.customerBase ? `${billing.autopayCount} of ${billing.customerBase} ${unit}` : `no ${unit}`;
}

export default function CashSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  aging,
  billing,
  buyerView,
  cashForecast,
  cashForecastForbidden = false,
  isMobile,
  pending = {},
  onRetry,
}) {
  return (
    <DashboardSection
      id="cash"
      title="Cash"
      caption="Are we collecting what we earned?"
      about="Earned revenue isn't cash until it's collected. Collection rate shows how much billed work actually got paid, AR aging shows what's outstanding and for how long (chase the 90+ buckets first — collectability falls off a cliff), and Billing Health shows the autopay coverage that prevents AR from forming at all."
    >
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              {/* Threshold tones come from the kpi_targets store via
                  metricKey; Collection Rate's old issuedCount>=5 alert guard
                  is now the tile's generic small-N fade (`n`). */}
              <KpiTile
                label="Collection Rate"
                metricKey="collection_rate"
                targets={kpiTargets}
                history={kpiHistory}
                n={kpis.billing?.issuedCount || null}
                value={
                  kpis.billing?.collectionRate != null
                    ? `${kpis.billing.collectionRate}%`
                    : "—"
                }
                sub={
                  kpis.billing?.issuedCount
                    ? `${fmtMoneyCompact(kpis.billing.collected)} / ${fmtMoneyCompact(kpis.billing.billed)} · ${kpis.billing.collectedCount}/${kpis.billing.issuedCount} paid`
                    : "no invoices issued"
                }
                chart={{ kind: "gauge", value: kpis.billing?.collectionRate, max: 100 }}
              />
              <KpiTile
                label="AR Days"
                metricKey="ar_days"
                targets={kpiTargets}
                history={kpiHistory}
                value={kpis.ar.days != null ? `${kpis.ar.days}d` : "—"}
                sub={`${fmtMoneyCompact(kpis.ar.open)} open · ${kpis.ar.overdueCount} overdue`}
                chart={{ kind: "bullet", value: kpis.ar.days }}
              />
              <KpiTile
                label="Autopay Coverage"
                metricKey="recurring_autopay_pct"
                targets={kpiTargets}
                history={kpiHistory}
                value={
                  kpis.billing?.autopayPct != null
                    ? `${kpis.billing.autopayPct}%`
                    : "—"
                }
                sub={autopaySub(kpis.billing)}
                chart={{ kind: "gauge", value: kpis.billing?.autopayPct, max: 100 }}
              />
              <PrepaidAndDraftsTile staleDrafts={kpis.billing?.staleDrafts} buyerView={buyerView} />
            </>
          )}
        </KpiStrip>
      </div>

      {/* 13-week Cash Forecast summary — owner-only (hidden on 403 for non-owner admins) */}
      <CashRunwaySection
        cashForecast={cashForecast}
        forbidden={cashForecastForbidden}
        pending={pending.cashForecast}
        onRetry={onRetry}
      />

      {/* AR aging — the 90+ buckets are the only place alert-fg */}
      <div className="mb-5">
        <ChartCard
          title="Accounts receivable aging"
          sub={
            aging?.invoice_count != null
              ? `${aging.invoice_count} open invoices`
              : ""
          }
        >
          <DashboardFeed value={aging} pending={pending.aging} label="accounts receivable" onRetry={onRetry}>
            <AgingBar
              aging={aging?.aging || {}}
              totalOutstanding={aging?.total_outstanding}
              totalOverdue={aging?.total_overdue}
            />
          </DashboardFeed>
          <Verdict verdict={agingVerdict(aging)} />
        </ChartCard>
      </div>

      {/* Billing Health — autopay coverage + won't-bill states */}
      <DashboardFeed value={billing} pending={pending.billing} label="billing health" onRetry={onRetry}>
        {billing && (isMobile ? (
            <MobileFold
              title="Billing Health"
              sub={`${billing.total_billable} billable`}
            >
              <BillingHealthPanel summary={billing} embedded />
            </MobileFold>
          ) : (
            <BillingHealthPanel summary={billing} />
          ))}
      </DashboardFeed>
    </DashboardSection>
  );
}
