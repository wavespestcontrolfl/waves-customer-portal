// admin-ui-standard: v1
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { BarRow, CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, CHART_SUCCESS, ChartCard, SplitBar, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { formatETDateOnly } from "../../../lib/timezone";
import { dollars } from "../bookCostHeads";
import DashboardFeed from "./DashboardFeed";
import { afterPayHead, keptHead, revenueYearHead, topHead } from "./buyer-heads";
import { isBuyerViewPayload } from "./buyer-view-shape";

// Buyer view (/admin/dashboard/buyer-view): what a buyer of the business asks about that the scorecard above does not already
// show, over the newest 12 stored months. A chart with nothing behind it is left out, never a zero.
function AfterPay({ profit, left }) {
  const { ebitda, fieldPay, officePay, ownerPaidProfit } = profit;
  const most = Math.max(1, Math.abs(ebitda), fieldPay, officePay, Math.abs(ownerPaidProfit));
  const bar = (label, amount, shown, color) => (
    <BarRow as="li" key={label} label={label} thick share={(Math.abs(amount) / most) * 100} color={amount < 0 ? CHART_ALERT : color}
      value={<span className={amount < 0 ? "font-medium text-alert-fg" : "font-medium text-zinc-900"}>{dollars(shown)}</span>} />
  );
  return (
    <ul className="m-0 list-none space-y-3 p-0">
      {bar("EBITDA", ebitda, ebitda, CHART_BAR)}
      {fieldPay > 0 && bar("Your field work", fieldPay, -fieldPay, CHART_BAR_SOFT)}
      {officePay > 0 && bar("Your office work", officePay, -officePay, CHART_BAR_SOFT)}
      {left && bar(left, ownerPaidProfit, ownerPaidProfit, CHART_SUCCESS)}
    </ul>
  );
}

function Share({ pct, label, rest }) {
  const left = Math.max(0, Math.round((100 - pct) * 10) / 10);
  return (
    <SplitBar parts={[
      { label, amount: Math.min(pct, 100), value: `${pct}%`, color: CHART_BAR },
      ...(left > 0 ? [{ label: rest, amount: left, value: `${left}%`, color: CHART_BAR_SOFT }] : []),
    ]} />
  );
}

const revenuePoints = (series) => series.map(({ month, revenue }) => ({
  key: month, name: fmtMonth(month.slice(0, 7)), label: formatETDateOnly(month, { month: "narrow" }), value: revenue, text: dollars(revenue),
}));

// The one or two live reads that can fail by themselves say so in their own card.
const failed = (name, onRetry) => <ChartCard key={name} title={name}><DashboardFeed value={null} pending={false} label={name.toLowerCase()} onRetry={onRetry} /></ChartCard>;

function charts({ revenue, series, planRevenueKept: kept, topCustomers: top, ownerProfit }, onRetry) {
  const pay = ownerProfit.monthsCounted > 0 ? afterPayHead(ownerProfit) : null;
  const months = (series || []).filter((month) => month.revenue != null);
  return [
    pay && <ChartCard key="pay" title={pay.title} sub={pay.sub} animate><AfterPay profit={ownerProfit} left={pay.left} /></ChartCard>,
    months.length > 1 && <ChartCard key="revenue" {...revenueYearHead(revenue, months)} animate><SmoothLine label="Revenue" points={revenuePoints(months)} /></ChartCard>,
    kept.error ? failed("Plan work kept", onRetry) : kept.pct != null && <ChartCard key="kept" {...keptHead(kept)} animate><Share pct={kept.pct} label="Kept" rest="Lost" /></ChartCard>,
    top?.error ? failed("Biggest customers", onRetry) : top?.pct != null && <ChartCard key="top" {...topHead(top, revenue.monthsCounted)} animate><Share pct={top.pct} label="Top 10" rest="Everyone else" /></ChartCard>,
  ].filter(Boolean);
}

export default function BuyerViewRow({ data, pending, onRetry }) {
  const ready = isBuyerViewPayload(data);
  const shown = ready ? charts(data, onRetry) : [];
  const late = (ready && data.pnlIncompleteMonths) || [];
  if (ready && !shown.length && !late.length) return null;
  return (
    <section aria-label="Buyer view" className="mb-6">
      <h3 className="m-0 mb-3 text-18 font-medium leading-[1.35] text-[var(--waves-navy)]">Buyer view</h3>
      <DashboardFeed value={ready ? data : null} pending={pending} label="buyer view" onRetry={onRetry}>
        {late.length > 0 && (
          <div className="mb-3 text-14 text-alert-fg">Card fees and refunds are not up to date for {late.map((month) => fmtMonth(month.slice(0, 7))).join(", ")}.</div>
        )}
        <div className="grid gap-4 lg:grid-cols-2 lg:items-start">{shown}</div>
      </DashboardFeed>
    </section>
  );
}
