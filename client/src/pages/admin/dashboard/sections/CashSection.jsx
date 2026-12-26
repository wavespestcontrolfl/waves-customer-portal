// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  fmtInt,
  fmtMoneyCompact,
  fmtMonth,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import FoldCard from "../FoldCard";
import BillingHealthPanel from "../BillingHealthPanel";
import { KpiStrip, KpiTile } from "../KpiTile";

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

// Owner only: another admin gets a 403 and no tile. The forecast itself is in Banking.
function MonthsOfCashTile({ forecast }) {
  if (!forecast) return null;
  const { months_of_cash: cash } = forecast;
  const months = (value) => (value == null ? "—" : value.toFixed(1));
  return <KpiTile label="Months of Cash" value={months(cash?.months)} sub={cash ? cash.with_hire != null && `${months(cash.with_hire)} with the planned hire` : "balances not fully known"} />;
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

// CASH: are we collecting what we earned? Collections, and the autopay machinery that turns MRR into money. Late money is in
// Invoices, and the cash forecast is in Banking.
export default function CashSection({
  kpis,
  kpisLoading,
  kpisError,
  kpiTargets,
  kpiHistory,
  billing,
  buyerView,
  cashForecast,
  pending = {},
  onRetry,
}) {
  return (
    <DashboardSection id="cash" title="Cash">
      <div className="mb-4 md:mb-5">
        <KpiStrip loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              <CollectionTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />
              <PrepaidAndDraftTiles staleDrafts={kpis.billing?.staleDrafts} buyerView={buyerView} />
              <MonthsOfCashTile forecast={cashForecast} />
            </>
          )}
        </KpiStrip>
      </div>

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
