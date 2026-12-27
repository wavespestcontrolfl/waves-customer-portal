// admin-ui-standard: v1
import { Suspense } from "react";
import { ActionFeedback, Card, CardBody, CardHeader, CardTitle, UiSurface, cn } from "../../../components/ui";
import { lazyPanel } from "../../../components/LazyPanel";
import { CHART_PRIMARY, Sparkline } from "../../../components/dashboard/chartPrimitives";
import { buildOwnerScorecard, heroChange, scorecardFormat } from "./owner-scorecard";

// Recharts stays out of the first paint: the numbers show at once, the line follows.
const TrendLine = lazyPanel(() =>
  import("../../../components/dashboard/charts").then((module) => ({ default: module.TrendLine })),
);

const FEEDS = ["recurringPlansBridge", "capAlloc", "opsMetrics", "buyerView"];
const TONE_CLASS = {
  good: "text-[var(--waves-ring-quality)]",
  bad: "text-[var(--waves-ring-alert)]",
  neutral: "text-[var(--text-secondary)]",
};
// A failure is said once, in the red line at the top.
const subOf = (item) => (item.state === "unavailable" ? null : item.sub);
const LINE = "border-0 border-t border-solid border-[var(--border-default)]";

function Hero({ item }) {
  const change = heroChange(item);
  return (
    <section aria-label={item.label}>
      <p className="m-0 text-14 font-medium text-[var(--text-secondary)]">{item.label}</p>
      <p className="m-0 mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="u-nums text-[40px] font-semibold leading-none text-[var(--waves-navy)]">{item.value}</span>
        {change && <span className={cn("text-16 font-semibold", TONE_CLASS[change.tone])}>{change.text}</span>}
      </p>
      <p className="m-0 mt-1 text-14 text-[var(--text-secondary)]">{subOf(item)}</p>
      {item.series && (
        <div className="mt-3">
          <Suspense fallback={<div className="py-6 text-center text-14 text-[var(--text-secondary)]">Loading chart</div>}>
            <TrendLine data={item.series} dataKey="value" label={item.label} format={scorecardFormat(item.format)} height={150} />
          </Suspense>
        </div>
      )}
    </section>
  );
}

function PairNumber({ label, value, sub }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-14 font-medium text-[var(--text-secondary)]">{label}</span>
      <span className="u-nums text-28 font-semibold text-[var(--waves-navy)]">{value}</span>
      <span className="text-14 text-[var(--text-secondary)]">{sub}</span>
    </div>
  );
}

function ValuePair({ pair }) {
  const ready = pair.state === "ready";
  return (
    <section aria-label="LTV and cost to win one" className={cn("grid grid-cols-2 gap-3 pt-4", LINE)}>
      <PairNumber label="LTV" value={ready ? pair.ltv : "—"} sub={ready ? "first year" : null} />
      <PairNumber label="Cost to win one" value={ready ? pair.cac : "—"} sub="last 90 days" />
    </section>
  );
}

function ScoreRow({ item }) {
  return (
    <li className={cn("flex min-h-[56px] items-center gap-3 py-3 lg:first:border-t-0 lg:first:pt-0", LINE)}>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-16 font-medium text-[var(--text-primary)]">{item.label}</span>
        <span className="text-14 text-[var(--text-secondary)]">{subOf(item)}</span>
      </span>
      <span className="flex flex-col items-end gap-1">
        <span className="u-nums text-18 font-semibold text-[var(--waves-navy)]">{item.value}</span>
        {item.series && <Sparkline series={item.series} width={64} height={20} stroke={CHART_PRIMARY} />}
      </span>
    </li>
  );
}

// The numbers a buyer of a pest control company reads first: recurring revenue large with its 12-month line, LTV
// beside the cost to win a customer, then up to eight more in one list (beside them on a wide screen). A number the business
// has no data for yet is left out.
export default function OwnerScorecard({ feeds, errors = {}, pending = {}, onRetry }) {
  const { hero, pair, rows, failed } = buildOwnerScorecard(feeds, errors);
  const known = rows.filter((item) => item.state !== "none");
  const retrying = FEEDS.some((key) => pending[key]);
  return (
    <UiSurface as={Card} density="comfortable" className="mb-4">
      <CardHeader>
        <CardTitle>Scorecard</CardTitle>
      </CardHeader>
      <CardBody className="grid gap-4 lg:grid-cols-2 lg:items-start lg:gap-8">
        {failed && (
          <ActionFeedback error onRetry={retrying ? undefined : onRetry} className="lg:col-span-2">
            {retrying ? "Retrying scorecard numbers…" : "Some scorecard numbers could not be loaded."}
          </ActionFeedback>
        )}
        <div className="space-y-4">
          <Hero item={hero} />
          {pair.state !== "none" && <ValuePair pair={pair} />}
        </div>
        <ul aria-label="More scorecard numbers" className="m-0 list-none p-0">
          {known.map((item) => <ScoreRow key={item.id} item={item} />)}
        </ul>
      </CardBody>
    </UiSurface>
  );
}
