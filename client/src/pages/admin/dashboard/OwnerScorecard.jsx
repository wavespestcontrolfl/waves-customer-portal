// admin-ui-standard: v1
import { ActionFeedback } from "../../../components/ui";
import { CHART_BAR, CHART_BAR_SOFT, Sparkline } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";
import SmoothLine from "../../../components/dashboard/SmoothLine";
import { row } from "../../../components/dashboard/slide-parts";
import { NumberBoxes, ReportCard, Swipe } from "./BusinessChart";
import { buildOwnerScorecard, heroChange, scorecardFormat } from "./owner-scorecard";
import { recurringHead, worthHead } from "./section-headlines";

const FEEDS = ["recurringPlansBridge", "capAlloc", "opsMetrics", "buyerView"];
// A failure is said once, in the red line at the top.
const subOf = (item) => (item.state === "unavailable" ? null : item.sub);

const headOf = (item) => recurringHead(heroChange(item), `${item.value} a month`, subOf(item));

function Recurring({ item }) {
  const show = scorecardFormat(item.format);
  const points = (item.series || [])
    .map(({ label, value }) => ({ key: label, name: label, label: label.slice(0, 3), value, text: value == null ? "no figure" : show(value) }));
  return (
    <ReportCard {...headOf(item)}>
      {points.length > 1 && <SmoothLine points={points} label={item.label} />}
    </ReportCard>
  );
}

function Worth({ pair, headline }) {
  return (
    <ReportCard {...worthHead(headline)}>
      <BarRows rows={[row("ltv", "LTV, first year", headline.blendedLtv, CHART_BAR, pair.ltv), row("cac", "Cost to win one", headline.blendedCac, CHART_BAR_SOFT, pair.cac)]} />
    </ReportCard>
  );
}

const box = (item) => ({
  key: item.id, label: item.label, value: item.value, sub: subOf(item),
  extra: item.series && <div className="mt-2"><Sparkline series={item.series} width={96} height={24} stroke={CHART_BAR} /></div>,
});

// The numbers a buyer of a pest control company reads first: recurring revenue with its 12-month line, what a customer is
// worth beside the cost to win one, then up to eight more in boxes. A number the business has no data for yet is left out.
export default function OwnerScorecard({ feeds, errors = {}, pending = {}, onRetry }) {
  const { hero, pair, rows, failed } = buildOwnerScorecard(feeds, errors);
  const known = rows.filter((item) => item.state !== "none").map(box);
  const ready = pair.state === "ready";
  const unread = ready || pair.state === "none" ? [] : [{ label: "LTV", value: "—" }, { label: "Cost to win one", value: "—", sub: "last 90 days" }];
  const retrying = FEEDS.some((key) => pending[key]);
  return (
    <section aria-label="Scorecard" className="grid grid-cols-1 gap-3">
      {failed && (
        <ActionFeedback error onRetry={retrying ? undefined : onRetry}>
          {retrying ? "Retrying scorecard numbers…" : "Some scorecard numbers could not be loaded."}
        </ActionFeedback>
      )}
      <Swipe label="Recurring revenue and what a customer is worth" cards={[
        { key: "recurring", urgent: headOf(hero).bad || hero.state === "unavailable", node: <Recurring item={hero} /> },
        ready && { key: "worth", node: <Worth pair={pair} headline={feeds.capAlloc.headline} /> },
      ]} />
      <NumberBoxes items={[...unread, ...known]} />
    </section>
  );
}
