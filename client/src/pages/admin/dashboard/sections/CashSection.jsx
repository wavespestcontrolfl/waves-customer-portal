// admin-ui-standard: v1
import DashboardFeed from "../DashboardFeed";
import {
  fmtMoneyCompact,
  fmtMonth,
} from "../../../../components/dashboard/charts";
import DashboardSection from "../DashboardSection";
import BillingHealthPanel from "../BillingHealthPanel";
import { ReportCard } from "../BusinessChart";
import { KpiStrip, NumbersFailed, TileCharts } from "../KpiTile";
import { cashCharts } from "../tile-charts";
import { billingHead } from "../section-headlines";

// Unsent drafts first: it can turn red. Months of cash is the owner's alone; the forecast itself is in Banking.
function cashFigures(drafts, buyerView, forecast) {
  const { value: owed, month } = buyerView?.prepaidOwed || {};
  const cash = forecast?.months_of_cash;
  const months = (value) => (value == null ? "—" : value.toFixed(1));
  return [
    { label: "Unsent drafts", value: drafts ? fmtMoneyCompact(drafts.total) : "—", sub: drafts ? `${drafts.count} invoice${drafts.count === 1 ? "" : "s"}, 3+ days old` : null, alert: drafts?.count > 0 },
    (!buyerView || owed != null) && { label: "Prepaid work owed", value: owed != null ? fmtMoneyCompact(owed) : "—", sub: owed == null ? null : month ? `${fmtMonth(month)} snapshot` : "monthly snapshot" },
    forecast && { label: "Months of cash", value: months(cash?.months), sub: cash ? cash.with_hire != null ? `${months(cash.with_hire)} with the planned hire` : null : "balances not fully known" },
  ].filter(Boolean);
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
      <div>
        <KpiStrip gridClassName="charts" section="cash" loading={kpisLoading} error={kpisError} ready={!!kpis}>
          {kpis && (
            <TileCharts groups={cashCharts(kpis, { targets: kpiTargets, history: kpiHistory })} figures={cashFigures(kpis.billing?.staleDrafts, buyerView, cashForecast)} />
          )}
        </KpiStrip>
      </div>

      <ReportCard {...billingHead(billing)}>
        <DashboardFeed value={billing} pending={pending.billing} label="billing health" onRetry={onRetry}>
          <BillingHealthPanel summary={billing} />
        </DashboardFeed>
      </ReportCard>
    </DashboardSection>
  );
}
