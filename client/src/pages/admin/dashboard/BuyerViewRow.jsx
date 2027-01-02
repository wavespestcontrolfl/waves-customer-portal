// admin-ui-standard: v1
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, fmtMonth } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";
import { formatETDateOnly } from "../../../lib/timezone";
import { dollars } from "../bookCostHeads";
import { PAIR, PartOfWhole, ReportCard } from "./BusinessChart";
import DashboardFeed from "./DashboardFeed";
import { afterPayHead, keptHead, revenueYearHead, topHead } from "./buyer-heads";
import { isBuyerViewPayload } from "./buyer-view-shape";

// Buyer view (/admin/dashboard/buyer-view): what a buyer of the business asks about that the scorecard above does not already
// show, over the newest 12 stored months. A chart with nothing behind it is left out, never a zero.
function AfterPay({ profit, left }) {
  const { ebitda, fieldPay, officePay, ownerPaidProfit } = profit;
  const bar = (label, amount, shown, color) => ({
    key: label, label, amount: Math.abs(amount), color: amount < 0 ? CHART_ALERT : color,
    value: amount < 0 ? <span className="text-alert-fg">{dollars(shown)}</span> : dollars(shown),
  });
  return (
    <BarRows rows={[
      bar("EBITDA", ebitda, ebitda, CHART_BAR),
      fieldPay > 0 && bar("Your field work", fieldPay, -fieldPay, CHART_BAR_SOFT),
      officePay > 0 && bar("Your office work", officePay, -officePay, CHART_BAR_SOFT),
      left && bar(left, ownerPaidProfit, ownerPaidProfit, CHART_BAR),
    ].filter(Boolean)} />
  );
}

const revenuePoints = (series) => series.map(({ month, revenue }) => ({
  key: month, name: fmtMonth(month.slice(0, 7)), label: formatETDateOnly(month, { month: "narrow" }), value: revenue, text: dollars(revenue),
}));

// The one or two live reads that can fail by themselves say so in their own card.
const failed = (name, onRetry) => <ReportCard key={name} title={name}><DashboardFeed value={null} pending={false} label={name.toLowerCase()} onRetry={onRetry} /></ReportCard>;

function charts({ revenue, series, planRevenueKept: kept, topCustomers: top, ownerProfit }, onRetry) {
  const pay = ownerProfit.monthsCounted > 0 ? afterPayHead(ownerProfit) : null;
  const months = (series || []).filter((month) => month.revenue != null);
  return [
    pay && <ReportCard key="pay" title={pay.title} sub={pay.sub} bad={pay.bad}><AfterPay profit={ownerProfit} left={pay.left} /></ReportCard>,
    months.length > 1 && <ReportCard key="revenue" {...revenueYearHead(revenue, months)}><SmoothLine label="Revenue" points={revenuePoints(months)} /></ReportCard>,
    kept.error ? failed("Plan work kept", onRetry) : kept.pct != null && <ReportCard key="kept" {...keptHead(kept)}><PartOfWhole pct={kept.pct} label="Kept" rest="Lost" /></ReportCard>,
    top?.error ? failed("Biggest customers", onRetry) : top?.pct != null && <ReportCard key="top" {...topHead(top, revenue.monthsCounted)}><PartOfWhole pct={top.pct} label="Top 10" rest="Everyone else" /></ReportCard>,
  ].filter(Boolean);
}

export default function BuyerViewRow({ data, pending, onRetry }) {
  const ready = isBuyerViewPayload(data);
  const shown = ready ? charts(data, onRetry) : [];
  const late = (ready && data.pnlIncompleteMonths) || [];
  if (ready && !shown.length && !late.length) return null;
  return (
    <section aria-label="Buyer view">
      <h3 className="sr-only">Buyer view</h3>
      <DashboardFeed value={ready ? data : null} pending={pending} label="buyer view" onRetry={onRetry}>
        {late.length > 0 && (
          <div className="mb-3 text-14 text-alert-fg">Card fees and refunds are not up to date for {late.map((month) => fmtMonth(month.slice(0, 7))).join(", ")}.</div>
        )}
        <div className={PAIR}>{shown}</div>
      </DashboardFeed>
    </section>
  );
}
