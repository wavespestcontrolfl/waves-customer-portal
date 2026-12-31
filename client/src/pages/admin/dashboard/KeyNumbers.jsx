// admin-ui-standard: v1
// The dashboard's first screen: today, then the cards that show whether Waves is growing and making money.
import KeptRoom from "../../../components/KeptRoom";
import { ActionFeedback, Card, cn } from "../../../components/ui";
import PinnedCharts from "../../../components/dashboard/PinnedCharts";
import SliderCard from "../../../components/dashboard/SliderCard";
import { useFeatureFlag } from "../../../hooks/useFeatureFlag";
import { buildToday, readable } from "./key-numbers";
import { buildMoneyCards } from "./money-cards";
import { withWritten } from "./written-headlines";

function stopsText(stops) {
  if (!stops) return "—";
  if (stops.total === 0) return "No stops today";
  return <><b className="u-nums font-semibold text-zinc-900">{stops.done} of {stops.total}</b> stops done</>;
}

function TodayStrip({ perTech, stops }) {
  return (
    <Card>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-5 p-4">
        <div>
          <div className="u-nums text-28 font-semibold leading-none text-[var(--waves-navy)]">{perTech}</div>
          <div className="mt-1.5 text-14 text-ink-secondary">per tech today</div>
        </div>
        <div>
          {stops?.total > 0 && (
            <div className={cn("mb-1.5 flex", stops.total > 16 ? "gap-0.5" : "gap-1")} aria-hidden>
              {Array.from({ length: stops.total }, (_, i) => (
                <span key={i} className="h-3 min-w-0 flex-1 rounded-[3px]" style={{ background: i < stops.done ? "var(--waves-ocean)" : "var(--border-default)" }} />
              ))}
            </div>
          )}
          <div className="text-14 text-ink-secondary">{stopsText(stops)}</div>
        </div>
      </div>
    </Card>
  );
}

const FEEDS = ["recurringPlansBridge", "opsMetrics", "capAlloc", "buyerView", "today", "compare", "revenueByMonth", "revenueByService", "cashForecast"];

export default function KeyNumbers({ values, errors, onRetry }) {
  const canPin = useFeatureFlag("dashboard-ai-charts");
  const failed = FEEDS.some((key) => errors[key] && !(key === "cashForecast" && errors[key].status === 403)) || values.opsMetrics?.errors?.routeDays;
  const cards = withWritten(buildMoneyCards(values, errors), values)
    .map((card) => ({ ...card, slides: card.slides.filter(readable) }))
    .filter((card) => card.slides.length > 0);
  return (
    <div className="space-y-4">
      {failed && <ActionFeedback error onRetry={onRetry}>Some numbers could not be refreshed.</ActionFeedback>}
      <TodayStrip {...buildToday(values)} />
      <div className="grid gap-4 md:grid-cols-2">
        {cards.map((card) => (
          <KeptRoom key={card.id} id={`dashboard|${card.id}`} waiting={card.slides.some((slide) => slide.state === "loading")}>
            <SliderCard title={card.title} slides={card.slides} />
          </KeptRoom>
        ))}
      </div>
      {canPin && <PinnedCharts />}
    </div>
  );
}
