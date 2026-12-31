// admin-ui-standard: v1
// The Dashboard tab in Quotes (owner 2026-12-25): its charts, one time for all of them, and a search that narrows them.
// docs/design/decisions/2026-12-25-quotes-charts-on-their-own-tab.md
import { useCallback, useState } from "react";
import { ChartGrid, PeriodSelect } from "../../../components/dashboard/ChartsTab";
import { readCharts, usePeriod, useRead, useSaves } from "../../../components/dashboard/useCharts";
import { ActionFeedback, SearchInput } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";
import { readable } from "../dashboard/key-numbers";
import { quoteSlides, slideMatches } from "./quote-slides";

const FEED = "/admin/leads/analytics/quotes";

/** `readEstimates` answers { rows, truncated }, the open estimates. `onList(list)` opens the list a row of Open counts, `onLead(id)` one lead. */
export default function QuotesDashboard({ readEstimates, onList, onLead }) {
  const [period, setPeriod] = usePeriod("6m");
  const [typed, setTyped] = useState("");
  const saves = useSaves();
  const charts = useRead(`${FEED}:${period}`, useCallback(() => readCharts(FEED, period), [period]), saves);
  const open = useRead("quotes-open", useCallback(async () => {
    const [{ rows, truncated }, leads] = await Promise.all([readEstimates(), adminFetch("/admin/leads?status=new&limit=1")]);
    return { estimates: rows, truncated, newLeads: Number(leads.total) || 0 };
  }, [readEstimates]), saves);
  const matching = quoteSlides(charts, open, { onList, onLead }).filter((slide) => slideMatches(slide, typed));
  const failed = [charts, open].filter((feed) => feed.error);
  return (
    <div className="grid gap-3">
      <div className="flex gap-2">
        <SearchInput className="flex-1" aria-label="Search charts" value={typed} onChange={(event) => setTyped(event.target.value)} />
        <PeriodSelect period={period} onPick={setPeriod} />
      </div>
      {failed.length > 0 && (
        <ActionFeedback error onRetry={() => failed.forEach((feed) => feed.retry())}>Some charts could not be loaded.</ActionFeedback>
      )}
      {matching.length === 0 && <p role="status" className="m-0 text-14 text-ink-secondary">No charts match.</p>}
      <ChartGrid slides={matching.filter(readable)} old={charts.old || open.old} />
    </div>
  );
}
