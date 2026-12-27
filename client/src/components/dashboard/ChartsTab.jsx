// admin-ui-standard: v1
// A section's Dashboard tab: one card for each chart, and one time for all of them.
import { useCallback } from "react";
import { ActionFeedback, Select, cn } from "../ui";
import SliderCard from "./SliderCard";
import { PERIODS, readCharts, usePeriod, useRead, useSaves } from "./useCharts";

export function PeriodSelect({ period, onPick }) {
  return (
    <span className="w-[132px] shrink-0">
      <Select data-swipe-free className="waves-ice-select" aria-label="Time" value={period} onChange={(event) => onPick(event.target.value)}>
        {PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
    </span>
  );
}

/** The cards. `old` fades them while another time is being read. A card is as tall as its own chart when `fit`. */
export function ChartGrid({ slides, old, fit }) {
  return (
    <div aria-busy={old} className={cn("grid gap-3 md:grid-cols-2", fit && "items-start", old && "opacity-60")}>
      {slides.map((slide) => <SliderCard key={slide.name} slides={[slide]} />)}
    </div>
  );
}

/** `path` is the feed. `slides({ value, error })` answers its cards, also before it is read and when it cannot be. `after(value)` goes below them. */
export default function ChartsTab({ path, usual, slides, after }) {
  const [period, setPeriod] = usePeriod(usual);
  const charts = useRead(`${path}:${period}`, useCallback(() => readCharts(path, period), [path, period]), useSaves());
  const cards = slides(charts);
  if (!cards.length && !charts.error && period === usual) return null;
  return (
    <div className="grid gap-3">
      <div className="flex justify-end"><PeriodSelect period={period} onPick={setPeriod} /></div>
      {charts.error && <ActionFeedback error onRetry={charts.retry}>The charts could not be loaded.</ActionFeedback>}
      <ChartGrid slides={cards} old={charts.old} fit />
      {charts.value && after?.(charts.value)}
    </div>
  );
}
