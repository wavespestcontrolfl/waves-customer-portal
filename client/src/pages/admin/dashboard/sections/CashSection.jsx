// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  ChartCard,
  fmtMoneyCompact,
  fmtMonth,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import BillingHealthPanel from "../BillingHealthPanel";
import { KnownTile, KpiStrip, KpiTile, NumbersFailed } from "../KpiTile";
import { billingHead } from "../section-headlines";

// Two separate facts: work customers already paid for, and invoices nobody sent.
function PrepaidAndDraftTiles({ staleDrafts, buyerView }) {
  const { value: owed, month } = buyerView?.prepaidOwed || {};
  return (
    <>
      <KnownTile
        known={buyerView ? owed : 0}
        label="Prepaid work owed"
        value={owed != null ? fmtMoneyCompact(owed) : "—"}
        sub={owed == null ? null : month ? `${fmtMonth(month)} snapshot` : "monthly snapshot"}
      />
      <KpiTile
        label="Unsent drafts"
        value={staleDrafts ? fmtMoneyCompact(staleDrafts.total) : "—"}
        sub={staleDrafts ? `${staleDrafts.count} invoice${staleDrafts.count === 1 ? "" : "s"}, 3+ days old` : null}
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
  return <KpiTile label="Months of cash" value={months(cash?.months)} sub={cash ? cash.with_hire != null && `${months(cash.with_hire)} with the planned hire` : "balances not fully known"} />;
}

const AUTOPAY_UNIT = { recurring_plans: "recurring plans" };

function autopaySub(billing) {
  if (billing?.customerBase == null) return null;
  const unit = AUTOPAY_UNIT[billing.autopayScope] || "customers";
  return `${billing.autopayCount} of ${billing.customerBase} ${unit}`;
}

function collectionSub(billing) {
  if (!billing || billing.collectionFailed) return null;
  return `${fmtMoneyCompact(billing.collected)} / ${fmtMoneyCompact(billing.billed)} · ${billing.collectedCount}/${billing.issuedCount} paid`;
}

// Three tiles with a saved target (kpi_targets, by metricKey). A collection rate on few invoices fades (`n`).
function CollectionTiles({ kpis, kpiTargets, kpiHistory }) {
  const { billing, ar } = kpis;
  const pct = (value) => (value != null ? `${value}%` : "—");
  const tile = { targets: kpiTargets, history: kpiHistory };
  return (
    <>
      <KnownTile
        {...tile}
        known={billing?.issuedCount === 0 && !billing.collectionFailed ? null : 0}
        label="Collection rate"
        metricKey="collection_rate"
        n={billing?.issuedCount || null}
        value={pct(billing?.collectionRate)}
        sub={collectionSub(billing)}
        chart={{ kind: "gauge", value: billing?.collectionRate, max: 100 }}
      />
      <KpiTile
        {...tile}
        label="Average days unpaid"
        metricKey="ar_days"
        value={ar.days != null ? `${ar.days} day${ar.days === 1 ? "" : "s"}` : "—"}
        sub={ar.open == null ? null : `${fmtMoneyCompact(ar.open)} open · ${ar.overdueCount} overdue`}
        chart={{ kind: "bullet", value: ar.days }}
      />
      <KnownTile
        {...tile}
        known={billing?.customerBase === 0 ? null : 0}
        label="On autopay"
        metricKey="recurring_autopay_pct"
        value={pct(billing?.autopayPct)}
        sub={autopaySub(billing)}
        chart={{ kind: "gauge", value: billing?.autopayPct, max: 100 }}
      />
    </>
  );
}

// The server answered, but could not read one of the numbers in the tiles.
const cashFailed = ({ billing, ar }) => !billing || billing.collectionFailed || billing.customerBase == null || !billing.staleDrafts || ar.open == null;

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
      <NumbersFailed failed={kpis && (cashFailed(kpis) || (!buyerView && !pending.buyerView))} what="cash" onRetry={onRetry} />
      <div className="mb-4 md:mb-5">
        <KpiStrip section="cash" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <>
              <CollectionTiles kpis={kpis} kpiTargets={kpiTargets} kpiHistory={kpiHistory} />
              <PrepaidAndDraftTiles staleDrafts={kpis.billing?.staleDrafts} buyerView={buyerView} />
              <MonthsOfCashTile forecast={cashForecast} />
            </>
          )}
        </KpiStrip>
      </div>

      <ChartCard {...billingHead(billing)}>
        <DashboardFeed value={billing} pending={pending.billing} label="billing health" onRetry={onRetry}>
          <BillingHealthPanel summary={billing} />
        </DashboardFeed>
      </ChartCard>
    </DashboardSection>
  );
}
