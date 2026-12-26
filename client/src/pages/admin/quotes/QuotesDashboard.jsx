// admin-ui-standard: v1
// The Dashboard tab in Quotes (owner 2026-12-25): its charts, one time for all of them, and a search that narrows them.
// docs/design/decisions/2026-12-25-quotes-charts-on-their-own-tab.md
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import SliderCard from "../../../components/dashboard/SliderCard";
import { ActionFeedback, SearchInput, Select, cn } from "../../../components/ui";
import { subscribeApiWrites, writesInFlight } from "../../../lib/portalVersion";
import { adminFetch } from "../../../utils/admin-fetch";
import { quoteSlides, slideMatches } from "./quote-slides";

const PERIODS = [["month", "This month"], ["30d", "30 days"], ["90d", "90 days"], ["6m", "6 months"], ["year", "This year"], ["last_year", "Last year"]];
const USUAL = "6m";

// Counts the saves made anywhere in the portal, the Intelligence Bar's too. Saves in a row count once, when the last is in.
function useSaves() {
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    let timer;
    const stop = subscribeApiWrites(() => {
      clearTimeout(timer);
      if (!writesInFlight()) timer = setTimeout(() => setSaves((n) => n + 1), 500);
    });
    return () => { clearTimeout(timer); stop(); };
  }, []);
  return saves;
}

// Reads again when `read` changes or something is saved, and keeps what it last showed until the new answer is in.
function useRead(read, saves) {
  const [answer, setAnswer] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    read().then((value) => alive && setAnswer({ value, read }), (error) => alive && setAnswer((last) => (last.value && last.read === read ? last : { error, read })));
    return () => { alive = false; };
  }, [read, attempt, saves]);
  const retry = () => { setAnswer({}); setAttempt((n) => n + 1); };
  return { ...answer, old: Boolean(answer.read) && answer.read !== read, retry };
}

async function readCharts(period) {
  const feed = await adminFetch(`/admin/leads/analytics/quotes?period=${period}`);
  if (!Array.isArray(feed?.buckets)) throw new Error("unexpected answer");
  return feed;
}

function usePeriod() {
  const [params, setParams] = useSearchParams();
  const asked = params.get("period");
  const period = PERIODS.some(([key]) => key === asked) ? asked : USUAL;
  const setPeriod = (next) => setParams((now) => {
    const kept = new URLSearchParams(now);
    if (next === USUAL) kept.delete("period");
    else kept.set("period", next);
    return kept;
  }, { replace: true });
  return [period, setPeriod];
}

/** `readEstimates` answers { rows, truncated }, the open estimates. `onList(list)` opens the list a row of Open counts, `onLead(id)` one lead. */
export default function QuotesDashboard({ readEstimates, onList, onLead }) {
  const [period, setPeriod] = usePeriod();
  const [typed, setTyped] = useState("");
  const saves = useSaves();
  const charts = useRead(useCallback(() => readCharts(period), [period]), saves);
  const open = useRead(useCallback(async () => {
    const [{ rows, truncated }, leads] = await Promise.all([readEstimates(), adminFetch("/admin/leads?status=new&limit=1")]);
    return { estimates: rows, truncated, newLeads: Number(leads.total) || 0 };
  }, [readEstimates]), saves);
  const shown = quoteSlides(charts, open, { onList, onLead }).filter((slide) => slideMatches(slide, typed));
  const failed = [charts, open].filter((feed) => feed.error);
  return (
    <div className="grid gap-3">
      <div className="flex gap-2">
        <SearchInput className="flex-1" aria-label="Search charts" value={typed} onChange={(event) => setTyped(event.target.value)} />
        <span className="w-[132px] shrink-0">
          <Select className="waves-ice-select" aria-label="Time" value={period} onChange={(event) => setPeriod(event.target.value)}>
            {PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
        </span>
      </div>
      {failed.length > 0 && (
        <ActionFeedback error onRetry={() => failed.forEach((feed) => feed.retry())}>Some charts could not be loaded.</ActionFeedback>
      )}
      {shown.length === 0 && <p role="status" className="m-0 text-14 text-ink-secondary">No charts match.</p>}
      <div aria-busy={charts.old} className={cn("grid gap-3 md:grid-cols-2", charts.old && "opacity-60")}>
        {shown.map((slide) => <SliderCard key={slide.name} slides={[slide]} />)}
      </div>
    </div>
  );
}
