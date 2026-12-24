// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionFeedback, Button, Card, SearchInput, UiSurface } from "../../components/ui";
import { BarList, CHART_GRID, CHART_SUCCESS, CHART_WARN, ChartFigures, SplitBar } from "../../components/dashboard/chartPrimitives";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";
import { aiSources, rankingRows, rankingTotals, searchRows } from "./seo/seoRankings";

// SEO -> Dashboard: where Waves stands on Google for the searches it tracks,
// and what moved since the check before. Read-only.

const PAGE_SIZE = 20;
const DAY = { month: "short", day: "numeric" };
const TITLE = "m-0 text-18 font-medium text-ink-primary";
// Rows share one rule line each. The list clips the line above its first row,
// so the same row works in one column on a phone and two on a desktop.
const LIST = "m-0 list-none overflow-hidden p-0";
const ROW = "-mt-px border-t border-zinc-200 py-3";

// The answer, or the server's own words for why there is none.
async function answer(res) {
  if (res.ok) return res.json();
  const body = await res.json().catch(() => null);
  throw new Error(body?.error || `${res.status} ${res.statusText}`);
}

// Both reads or neither: half a Dashboard would show zeros as if they were facts.
function useDashboard() {
  const [state, setState] = useState({ status: "loading" });
  const latest = useRef(0);
  const load = useCallback(() => {
    const mine = ++latest.current;
    setState({ status: "loading" });
    Promise.all([
      adminFetch("/admin/seo/rankings?days=7").then(answer),
      adminFetch("/admin/seo/ai-overview").then(answer),
    ])
      .then(([rank, ai]) => {
        if (mine === latest.current) setState({ status: "ready", rank, ai });
      })
      .catch((error) => {
        if (mine === latest.current) setState({ status: "error", message: error?.message || "Request failed" });
      });
  }, []);
  useEffect(() => {
    load();
    return () => {
      latest.current += 1;
    };
  }, [load]);
  return [state, load];
}

function RankingsCard({ totals }) {
  const figures = [
    ["Top three", totals.topThree],
    ["Map pack", totals.mapPack],
    ["With AI Overview", totals.aiOverview],
    totals.up > 0 && ["Up", totals.up, "text-green-700"],
    totals.down > 0 && ["Down", totals.down, "text-alert-fg"],
  ].filter(Boolean);
  return (
    <Card className="flex flex-col gap-3 p-4" data-qa="seo-rankings-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={TITLE}>Rankings</h2>
        {totals.checkedOn && (
          <span className="text-ui-body text-ink-secondary">Checked {formatETDateOnly(totals.checkedOn, DAY)}</span>
        )}
      </div>
      {totals.total > 0 && (
        <>
          <SplitBar parts={[
            { label: "Page one", amount: totals.onPageOne, color: CHART_SUCCESS },
            { label: "Not on page one", amount: totals.notOnPageOne, color: CHART_WARN },
            { label: "Not checked", amount: totals.notChecked, color: CHART_GRID },
          ]} />
          <ChartFigures items={figures} />
        </>
      )}
    </Card>
  );
}

function KeywordRow({ row }) {
  const facts = [row.city, row.mapPack && `Map pack #${row.mapPack}`, row.aiCited && "Cited in AI Overview"].filter(Boolean);
  return (
    <li className={`${ROW} flex items-start justify-between gap-3`}>
      <div className="min-w-0">
        <div className="break-words text-ui-body font-medium text-ink-primary">{row.keyword}</div>
        {facts.length > 0 && <div className="text-ui-body text-ink-secondary">{facts.join(" · ")}</div>}
      </div>
      <div className="shrink-0 text-right text-ui-body u-nums">
        <div className="font-medium text-ink-primary">{row.standing}</div>
        {row.change && <div className={row.tone}>{row.change}</div>}
      </div>
    </li>
  );
}

function KeywordList({ rows }) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const found = useMemo(() => searchRows(rows, query), [rows, query]);
  const search = (event) => {
    setQuery(event.target.value);
    setShown(PAGE_SIZE);
  };
  return (
    <Card className="flex flex-col gap-3 p-4" data-qa="seo-keyword-list">
      <SearchInput aria-label="Search keywords" value={query} onChange={search} />
      <ul className={`${LIST} grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10`} aria-label="Keywords">
        {found.slice(0, shown).map((row) => <KeywordRow key={row.key} row={row} />)}
      </ul>
      {found.length === 0 && <p role="status" className="m-0 text-ui-body text-ink-secondary">No matching keywords.</p>}
      {found.length > shown && (
        <Button density="comfortable" onClick={() => setShown((count) => count + PAGE_SIZE)}>Load</Button>
      )}
    </Card>
  );
}

function AiSourcesCard({ sources }) {
  return (
    <Card className="flex flex-col gap-3 p-4" data-qa="seo-ai-sources-card">
      <h2 className={TITLE}>AI Overview sources</h2>
      <SplitBar parts={[
        { label: "Waves cited", amount: sources.wavesCited, color: CHART_SUCCESS },
        { label: "Others only", amount: sources.othersOnly, color: CHART_WARN },
      ]} />
      <div className="grid grid-cols-1 gap-x-10 gap-y-4 lg:grid-cols-2">
        {sources.sites.length > 0 && <BarList rows={sources.sites} label="Sites cited in AI Overviews" />}
        {sources.missing.length > 0 && (
          <div>
            <h3 className="m-0 text-ui-body font-medium text-ink-secondary">Waves not cited</h3>
            <ul className={LIST} aria-label="Waves not cited">
              {sources.missing.map((row) => (
                <li key={row.key} className={ROW}>
                  <div className="break-words text-ui-body font-medium text-ink-primary">{row.keyword}</div>
                  <div className="text-ui-body text-ink-secondary">
                    {[row.city, row.cited && `Cited: ${row.cited}`].filter(Boolean).join(" · ")}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Card>
  );
}

function DashboardBody({ rank, ai }) {
  const rows = useMemo(() => rankingRows(rank.rankings), [rank]);
  const totals = useMemo(() => rankingTotals(rank.rankings, rank.summary), [rank]);
  const sources = useMemo(() => aiSources(ai), [ai]);
  return (
    <>
      <RankingsCard totals={totals} />
      {rows.length > 0 && <KeywordList rows={rows} />}
      {sources.read > 0 && <AiSourcesCard sources={sources} />}
    </>
  );
}

export default function SEODashboardPage() {
  const [state, reload] = useDashboard();
  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4">
      {state.status === "loading" && <div className="text-ui-body text-ink-secondary">Loading.</div>}
      {state.status === "error" && (
        <ActionFeedback error onRetry={reload}>SEO dashboard unavailable: {state.message}</ActionFeedback>
      )}
      {state.status === "ready" && <DashboardBody rank={state.rank} ai={state.ai} />}
    </UiSurface>
  );
}
