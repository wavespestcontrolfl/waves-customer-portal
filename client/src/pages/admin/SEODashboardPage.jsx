// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionFeedback, Button, Card, SearchInput, UiSurface } from "../../components/ui";
import { ChartFigures } from "../../components/dashboard/chartPrimitives";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly } from "../../lib/timezone";
import { AiAnswersExhibit, GoogleCharts } from "./seo/SeoExhibits";
import { leftOutRows, rankingRows, rankingTotals, searchRows } from "./seo/seoRankings";

// SEO -> Dashboard: the report charts (rankings, AI answers, Google clicks),
// then every tracked keyword with what moved since the check before. Read-only.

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

function KeywordRow({ row, hideStanding }) {
  const facts = [row.city, row.mapPack && `Map pack #${row.mapPack}`, row.aiCited && "Named in the AI answer"].filter(Boolean);
  return (
    <li className={`${ROW} flex items-start justify-between gap-3`}>
      <div className="min-w-0">
        <div className="break-words text-ui-body font-medium text-ink-primary">{row.keyword}</div>
        {facts.length > 0 && <div className="text-ui-body text-ink-secondary">{facts.join(" · ")}</div>}
      </div>
      <div className="shrink-0 text-right text-ui-body u-nums">
        {!hideStanding && <div className="font-medium text-ink-primary">{row.standing}</div>}
        {row.change && <div className={row.tone}>{row.change}</div>}
      </div>
    </li>
  );
}

function KeywordList({ rows, totals }) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const found = useMemo(() => searchRows(rows, query), [rows, query]);
  const search = (event) => {
    setQuery(event.target.value);
    setShown(PAGE_SIZE);
  };
  const noneChecked = rows.length > 0 && totals.notChecked >= rows.length;
  const figures = [
    ["Map pack", totals.mapPack],
    totals.notChecked > 0 && ["Not checked", totals.notChecked, "text-amber-700"],
    totals.checkedOn && ["Checked", formatETDateOnly(totals.checkedOn, DAY)],
  ].filter(Boolean);
  return (
    <Card className="flex flex-col gap-3 p-4" data-qa="seo-keyword-list">
      <SearchInput aria-label="Search keywords" value={query} onChange={search} />
      {noneChecked
        ? <p className="m-0 text-ui-body text-ink-secondary">None of the {rows.length} searches has been checked yet</p>
        : <ChartFigures items={figures} />}
      <ul className={`${LIST} grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10`} aria-label="Keywords">
        {found.slice(0, shown).map((row) => <KeywordRow key={row.key} row={row} hideStanding={noneChecked} />)}
      </ul>
      {found.length === 0 && <p role="status" className="m-0 text-ui-body text-ink-secondary">No matching keywords.</p>}
      {found.length > shown && (
        <Button density="comfortable" onClick={() => setShown((count) => count + PAGE_SIZE)}>Load</Button>
      )}
    </Card>
  );
}

// The detail under the AI answers chart's "Leaves us out": which searches, and who is named instead.
function LeftOutCard({ rows }) {
  return (
    <Card className="flex flex-col gap-3 p-4" data-qa="seo-left-out">
      <h2 className={TITLE}>Leaves us out</h2>
      <ul className={`${LIST} grid grid-cols-1 lg:grid-cols-2 lg:gap-x-10`} aria-label="Leaves us out">
        {rows.map((row) => (
          <li key={row.key} className={ROW}>
            <div className="break-words text-ui-body font-medium text-ink-primary">{row.keyword}</div>
            <div className="text-ui-body text-ink-secondary">
              {[row.city, row.named && `Names ${row.named}`].filter(Boolean).join(" · ")}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function DashboardBody({ rank, ai }) {
  const rows = useMemo(() => rankingRows(rank.rankings), [rank]);
  const totals = useMemo(() => rankingTotals(rank.rankings, rank.summary), [rank]);
  const leftOut = useMemo(() => leftOutRows(ai), [ai]);
  return (
    <>
      <GoogleCharts positions={totals.positions} up={totals.up} down={totals.down} />
      <AiAnswersExhibit total={ai.total} checked={ai.checked} withAIO={ai.withAIO} withSources={ai.withSources} wavesCited={ai.wavesCited} />
      {rows.length > 0 && <KeywordList rows={rows} totals={totals} />}
      {leftOut.length > 0 && <LeftOutCard rows={leftOut} />}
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
