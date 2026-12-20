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

function formatSnapshotMonth(isoMonth) {
  if (!isoMonth || !/^\d{4}-\d{2}-\d{2}/.test(String(isoMonth))) return null;
  const d = new Date(`${String(isoMonth).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const month = d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const yr = String(d.getUTCFullYear()).slice(2);
  return `${month} \u2019${yr}`;
}

// Two separate facts: work customers already paid for, and invoices nobody sent.
function PrepaidAndDraftTiles({ staleDrafts, buyerView }) {
  const owed = buyerView?.prepaidOwed?.value;
  const month = formatSnapshotMonth(buyerView?.prepaidOwed?.month);
  return (
    <>
      <KpiTile
        label="Prepaid Owed"
        value={owed != null ? fmtMoneyCompact(owed) : "—"}
        sub={owed == null ? "unavailable" : month ? `${month} snapshot` : "monthly snapshot"}
      />
      <KpiTile
        label="Unsent Drafts"
        value={staleDrafts ? fmtMoneyCompact(staleDrafts.total) : "—"}
        sub={staleDrafts ? `${staleDrafts.count} invoice${staleDrafts.count === 1 ? "" : "s"}, 3+ days old` : "unavailable"}
        alert={staleDrafts?.count > 0}
      />
    </>
  );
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
  if (billing?.customerBase == null) return "unavailable";
  const unit = AUTOPAY_UNIT[billing.autopayScope] || "customers";
  return billing.customerBase ? `${billing.autopayCount} of ${billing.customerBase} ${unit}` : `no ${unit}`;
}

function collectionSub(billing) {
  if (!billing || billing.collectionFailed) return "unavailable";
  if (!billing.issuedCount) return "no invoices issued";
  return `${fmtMoneyCompact(billing.collected)} / ${fmtMoneyCompact(billing.billed)} · ${billing.collectedCount}/${billing.issuedCount} paid`;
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
                sub={collectionSub(kpis.billing)}
                chart={{ kind: "gauge", value: kpis.billing?.collectionRate, max: 100 }}
              />
              <KpiTile
                label="AR Days"
                metricKey="ar_days"
                targets={kpiTargets}
                history={kpiHistory}
                value={kpis.ar.days != null ? `${kpis.ar.days}d` : "—"}
                sub={kpis.ar.open == null ? "unavailable" : `${fmtMoneyCompact(kpis.ar.open)} open · ${kpis.ar.overdueCount} overdue`}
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
              <PrepaidAndDraftTiles staleDrafts={kpis.billing?.staleDrafts} buyerView={buyerView} />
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
