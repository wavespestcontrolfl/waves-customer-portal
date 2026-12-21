// admin-ui-standard: v1
import { Suspense, useState } from "react";
import { ActionFeedback, Card, CardBody, CardHeader, CardTitle, UiSurface, cn } from "../../../components/ui";
import { lazyPanel } from "../../../components/LazyPanel";
import { CHART_PRIMARY, Sparkline } from "../../../components/dashboard/chartPrimitives";
import { buildOwnerScorecard, heroChange, scorecardFormat, trendSentence } from "./owner-scorecard";

// Recharts stays out of the first paint: the numbers show at once, the lines follow.
const TrendLine = lazyPanel(() =>
  import("../../../components/dashboard/charts").then((module) => ({ default: module.TrendLine })),
);

const FEEDS = ["recurringPlansBridge", "capAlloc", "opsMetrics", "buyerView", "kpis"];
const TONE_CLASS = {
  good: "text-[var(--waves-ring-quality)]",
  bad: "text-[var(--waves-ring-alert)]",
  neutral: "text-[var(--text-secondary)]",
};
const TOGGLE = "u-focus-ring w-full cursor-pointer appearance-none border-0 bg-transparent p-0 text-left";

function Chart({ item, height }) {
  return (
    <Suspense fallback={<div className="py-6 text-center text-14 text-[var(--text-secondary)]">Loading chart</div>}>
      <TrendLine data={item.series} dataKey="value" label={item.label} format={scorecardFormat(item.format)} height={height} />
    </Suspense>
  );
}

function ItemDetail({ item, chart = true }) {
  const trend = trendSentence(item);
  return (
    <div className="space-y-2 pt-2" aria-live="polite">
      <p className="m-0 text-14 text-[var(--text-secondary)]">{item.meaning}</p>
      {item.detail && <p className="m-0 text-14 text-[var(--text-primary)]">{item.detail}</p>}
      {chart && trend && <p className="m-0 text-14 font-medium text-[var(--waves-ocean)]">{trend}</p>}
      {chart && (item.series
        ? <Chart item={item} height={180} />
        : <p className="m-0 text-14 text-[var(--text-tertiary)]">No monthly history yet.</p>)}
    </div>
  );
}

function Hero({ item, open, onToggle }) {
  const change = heroChange(item);
  return (
    <section aria-label={item.label} className="rounded-[14px] border border-solid border-[var(--border-default)] p-4">
      <button type="button" aria-expanded={open} onClick={() => onToggle(item.id)} className={TOGGLE}>
        <span className="block text-14 font-medium text-[var(--text-secondary)]">{item.label}</span>
        <span className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="u-nums text-[40px] font-semibold leading-none text-[var(--waves-navy)]">{item.value}</span>
          {change && <span className={cn("text-16 font-semibold", TONE_CLASS[change.tone])}>{change.text}</span>}
        </span>
        <span className="mt-1 block text-14 text-[var(--text-secondary)]">{item.sub}</span>
      </button>
      {open && <ItemDetail item={item} chart={false} />}
      {item.series && <div className="mt-3"><Chart item={item} height={150} /></div>}
    </section>
  );
}

function PairNumber({ label, value, sub }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="text-14 font-medium text-[var(--text-secondary)]">{label}</span>
      <span className="u-nums text-28 font-semibold text-[var(--waves-navy)]">{value}</span>
      <span className="text-14 text-[var(--text-secondary)]">{sub}</span>
    </span>
  );
}

const PAIR_EMPTY = {
  loading: "Loading",
  unavailable: "Unavailable right now",
  none: "No customers came from paid ads in the last 90 days.",
};

function SourceTable({ rows }) {
  if (!rows?.length) return null;
  const cell = "border-0 border-t border-solid border-[var(--waves-ice-border)] py-2 text-14";
  return (
    <table className="mt-2 w-full border-collapse">
      <caption className="pb-1 text-left text-14 font-semibold text-[var(--waves-navy)]">Where it comes from</caption>
      <thead>
        <tr className="text-[var(--text-secondary)]">
          <th scope="col" className="pb-1 text-left text-14 font-medium">Source</th>
          <th scope="col" className="pb-1 text-right text-14 font-medium">Value</th>
          <th scope="col" className="pb-1 text-right text-14 font-medium">Cost</th>
          <th scope="col" className="pb-1 text-right text-14 font-medium">Return</th>
        </tr>
      </thead>
      <tbody className="u-nums text-[var(--text-primary)]">
        {rows.map((row) => (
          <tr key={row.key}>
            <th scope="row" className={cn(cell, "pr-2 text-left font-medium [overflow-wrap:anywhere]")}>{row.source}</th>
            <td className={cn(cell, "text-right")}>{row.value}</td>
            <td className={cn(cell, "pl-2 text-right")}>{row.cost}</td>
            <td className={cn(cell, "pl-2 text-right")}>{row.ret}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ValuePair({ pair, open, onToggle }) {
  const ready = pair.state === "ready";
  return (
    <section aria-label="LTV and cost to win one" className="rounded-[14px] border border-solid border-[var(--waves-ice-border)] bg-[var(--waves-ice)] p-4">
      <button type="button" aria-expanded={open} onClick={() => onToggle(pair.id)} className={TOGGLE}>
        <span className="grid grid-cols-2 gap-3">
          <PairNumber label="LTV" value={ready ? pair.ltv : "—"} sub="first-year profit per paid customer" />
          <PairNumber label="Cost to win one" value={ready ? pair.cac : "—"} sub="last 90 days" />
        </span>
        <span className="mt-3 block text-16 font-semibold text-[var(--waves-navy)]">{ready ? pair.sentence : PAIR_EMPTY[pair.state]}</span>
      </button>
      {open && <ItemDetail item={pair} chart={false} />}
      {open && ready && <SourceTable rows={pair.sources} />}
    </section>
  );
}

function ScoreRow({ item, open, onToggle }) {
  return (
    <li className="border-0 border-t border-solid border-[var(--border-default)] first:border-t-0">
      <button type="button" aria-expanded={open} onClick={() => onToggle(item.id)} className={cn(TOGGLE, "flex min-h-[56px] items-center gap-3 px-4 py-3")}>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-16 font-medium text-[var(--text-primary)]">{item.label}</span>
          <span className="text-14 text-[var(--text-secondary)]">{item.sub}</span>
        </span>
        <span className="flex flex-col items-end gap-1">
          <span className="u-nums text-18 font-semibold text-[var(--waves-navy)]">{item.value}</span>
          {item.series && <Sparkline series={item.series} width={64} height={20} stroke={CHART_PRIMARY} />}
        </span>
      </button>
      {open && <div className="px-4 pb-4"><ItemDetail item={item} /></div>}
    </li>
  );
}

// The numbers a buyer of a pest control company reads first: recurring revenue large with its 12-month line, lifetime
// value beside the cost to win a customer, then six more in one list (beside them on a wide screen). Tap any of them for
// what it means and its trend.
export default function OwnerScorecard({ feeds, errors = {}, pending = {}, kpiTargets, onRetry }) {
  const { hero, pair, rows } = buildOwnerScorecard(feeds, errors, kpiTargets);
  const [openId, setOpenId] = useState(null);
  const toggle = (id) => setOpenId((current) => (current === id ? null : id));
  const failed = FEEDS.some((key) => errors[key] && !feeds[key]);
  const retrying = FEEDS.some((key) => pending[key]);
  return (
    <UiSurface as={Card} density="comfortable" className="mb-4">
      <CardHeader>
        <CardTitle>Scorecard</CardTitle>
      </CardHeader>
      <CardBody className="grid gap-3 lg:grid-cols-2 lg:items-start">
        {failed && (
          <ActionFeedback error onRetry={retrying ? undefined : onRetry} className="lg:col-span-2">
            {retrying ? "Retrying scorecard numbers…" : "Some scorecard numbers could not be loaded."}
          </ActionFeedback>
        )}
        <div className="space-y-3">
          <Hero item={hero} open={openId === hero.id} onToggle={toggle} />
          <ValuePair pair={pair} open={openId === pair.id} onToggle={toggle} />
        </div>
        <ul aria-label="More scorecard numbers" className="m-0 list-none rounded-[14px] border border-solid border-[var(--border-default)] p-0">
          {rows.map((item) => (
            <ScoreRow key={item.id} item={item} open={openId === item.id} onToggle={toggle} />
          ))}
        </ul>
      </CardBody>
    </UiSurface>
  );
}
