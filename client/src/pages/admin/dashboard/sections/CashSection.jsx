// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  AgingBar,
  ChartCard,
  fmtInt,
  fmtMoneyCompact,
  fmtMonth,
} from "../../../../components/dashboard/charts";
import { formatETDateOnly } from "../../../../lib/timezone";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import BillingHealthPanel from "../BillingHealthPanel";
import CashRunwayCard from "../CashRunwayCard";
import { KpiStrip, KpiTile } from "../KpiTile";
import Verdict from "../Verdict";
import { agingVerdict } from "../scorecard-metrics";

// Two separate facts: work customers already paid for, and invoices nobody sent.
function PrepaidAndDraftTiles({ staleDrafts, buyerView }) {
  const { value: owed, month } = buyerView?.prepaidOwed || {};
  return (
    <>
      <KpiTile
        label="Prepaid Owed"
        value={owed != null ? fmtMoneyCompact(owed) : "—"}
        sub={owed == null ? "unavailable" : month ? `${fmtMonth(month)} snapshot` : "monthly snapshot"}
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

// Three tiles with a saved target (kpi_targets, by metricKey). A collection rate on few invoices fades (`n`).
function CollectionTiles({ kpis, kpiTargets, kpiHistory }) {
  const { billing, ar } = kpis;
  const pct = (value) => (value != null ? `${value}%` : "—");
  const tile = { targets: kpiTargets, history: kpiHistory };
  return (
    <>
      <KpiTile
        {...tile}
        label="Collection Rate"
        metricKey="collection_rate"
        n={billing?.issuedCount || null}
        value={pct(billing?.collectionRate)}
        sub={collectionSub(billing)}
        chart={{ kind: "gauge", value: billing?.collectionRate, max: 100 }}
      />
      <KpiTile
        {...tile}
        label="AR Days"
        metricKey="ar_days"
        value={ar.days != null ? `${ar.days}d` : "—"}
        sub={ar.open == null ? "unavailable" : `${fmtMoneyCompact(ar.open)} open · ${ar.overdueCount} overdue`}
        chart={{ kind: "bullet", value: ar.days }}
      />
      <KpiTile
        {...tile}
        label="Autopay Coverage"
        metricKey="recurring_autopay_pct"
        value={pct(billing?.autopayPct)}
        sub={autopaySub(billing)}
        chart={{ kind: "gauge", value: billing?.autopayPct, max: 100 }}
      />
    </>
  );
}

// CASH: are we collecting what we earned? Collections, AR aging, and the autopay machinery that turns MRR into money.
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
  pending = {},
  onRetry,
}) {
  const through = cashForecast?.window_end;
  return (
    <DashboardSection id="cash" title="Cash">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              <CollectionTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />
              <PrepaidAndDraftTiles staleDrafts={kpis.billing?.staleDrafts} buyerView={buyerView} />
            </>
          )}
        </KpiStrip>
      </div>

      {/* Owner only: another admin gets a 403 and no card. */}
      {!cashForecastForbidden && (
        <ChartCard
          title="Cash forecast & runway"
          sub={through && `13 weeks, through ${formatETDateOnly(through, { month: "short", day: "numeric" })}`}
          className="mb-4 md:mb-5"
        >
          <DashboardFeed value={cashForecast} pending={pending.cashForecast} label="cash forecast" onRetry={onRetry}>
            <CashRunwayCard data={cashForecast} />
          </DashboardFeed>
        </ChartCard>
      )}

      <ChartCard
        title="Accounts receivable aging"
        sub={aging?.invoice_count != null && `${aging.invoice_count} open invoices`}
        className="mb-4 md:mb-5"
      >
        <DashboardFeed value={aging} pending={pending.aging} label="accounts receivable" onRetry={onRetry}>
          <AgingBar aging={aging?.aging} totalOutstanding={aging?.total_outstanding} totalOverdue={aging?.total_overdue} />
        </DashboardFeed>
        <Verdict verdict={agingVerdict(aging)} />
      </ChartCard>

      <FoldCard
        title="Billing health"
        sub={billing && `${fmtInt(billing.total_billable)} billable · ${fmtInt(billing.charged_this_month)} charged this month`}
      >
        <DashboardFeed value={billing} pending={pending.billing} label="billing health" onRetry={onRetry}>
          <BillingHealthPanel summary={billing} />
        </DashboardFeed>
      </FoldCard>
    </DashboardSection>
  );
}
