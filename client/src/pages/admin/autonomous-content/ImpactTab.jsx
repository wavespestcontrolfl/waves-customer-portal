// admin-ui-standard: v1
import ChartsTab from "../../../components/dashboard/ChartsTab";
import { Card, cn } from "../../../components/ui";
import { Tag, formatDay, Empty } from "./shared";
import { blogSlides } from "./blog-slides";
import { NO_VERDICT, VERDICTS } from "./verdicts";

const verdictOf = (it) => (it.latest_window && VERDICTS[it.verdict]) || NO_VERDICT;

const rank = (position, none) => (position != null ? `#${Math.round(position)}` : none);

// A page with no stored title is named by its address less what every row
// shares: the scheme, "www." and, on the main site, the site's name. The SEO
// screens show a page as its path the same way. Another site keeps its name.
function pageName(it) {
  if (it.title) return it.title;
  try {
    const url = new URL(it.page_url);
    const site = url.hostname.replace(/^www\./, "");
    const path = url.pathname.replace(/\/+$/, "");
    return site === "wavespestcontrol.com" ? path || site : site + path;
  } catch {
    return it.page_url;
  }
}

function QueryImpact({ tq }) {
  return (
    <div key={tq.query} className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-14 text-ink-secondary">
      <span className="truncate font-medium text-ink-primary">“{tq.query}”</span>
      {(tq.after_position != null || tq.before_position != null) && (
        <span className="tabular-nums">
          {rank(tq.before_position, "not ranking")}
          {" → "}
          {rank(tq.after_position, "not ranking")}
        </span>
      )}
      {tq.position_delta != null && tq.position_delta !== 0 && (
        <span className={cn("tabular-nums", tq.position_delta > 0 ? "text-[var(--waves-ring-quality)]" : "text-alert-fg")}>
          {tq.position_delta > 0 ? `↑${tq.position_delta}` : `↓${Math.abs(tq.position_delta)}`}
        </span>
      )}
      {tq.clicks != null && (
        <span className="text-14 text-ink-secondary">
          {tq.clicks} clicks · {tq.impressions} impressions
        </span>
      )}
    </div>
  );
}

function ImpactArticle({ it }) {
  const verdict = verdictOf(it);
  return (
    <div key={it.id} data-qa="impact-page" className="p-4">
      <div className="flex items-center justify-between gap-2">
        {/* The title opens the page; its address is not printed a second time. */}
        <a
          href={it.page_url}
          target="_blank"
          rel="noreferrer"
          className="flex min-h-11 min-w-0 items-center text-16 font-medium text-[var(--waves-ocean)] u-focus-ring"
        >
          <span className="truncate">{pageName(it)}</span>
        </a>
        <Tag tone={verdict.tone} className="shrink-0">{verdict.text}</Tag>
      </div>

      {(it.target_queries?.length ? it.target_queries : it.target_query ? [{ query: it.target_query }] : []).map(
        (tq) => (
          <QueryImpact key={tq.query} tq={tq} />
        ),
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-14 text-ink-secondary">
        <span>Live {formatDay(it.deployed_at)}</span>
        {it.latest_window && (
          <span className="tabular-nums">
            Page: {rank(it.baseline.position, "no data")} →{" "}
            {rank(it.latest_window.position, "no data")} ·{" "}
            {it.latest_window.clicks} clicks / {it.latest_window.impressions} impressions in {it.latest_window.days}d
          </span>
        )}
        {it.estimated_lift_position != null && (
          <span className="tabular-nums">
            Against similar pages: {it.estimated_lift_position > 0 ? "+" : ""}
            {it.estimated_lift_position} pos · {it.estimated_lift_clicks_pct > 0 ? "+" : ""}
            {it.estimated_lift_clicks_pct}% clicks
          </span>
        )}
      </div>
    </div>
  );
}

export default function ImpactTab({ impactData, impactLoading }) {
  const impactItems = impactData?.items || [];
  const totals = impactData?.totals || {};
  return (
    <div className="grid gap-4 pt-4">
      <ChartsTab path="/admin/content/charts" usual="6m" slides={blogSlides} />
      {impactLoading ? (
        <Empty>Loading…</Empty>
      ) : (
        impactItems.length > 0 && (
          <div className="grid gap-3">
            <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
              {impactItems.map((it) => (
                <ImpactArticle key={it.id} it={it} />
              ))}
            </Card>
            {/* The list stops at the newest pages; say so when more are tracked. */}
            {totals.tracked > impactItems.length && (
              <span role="status" className="u-nums text-14 text-ink-secondary">
                Newest {impactItems.length} of {totals.tracked}
              </span>
            )}
          </div>
        )
      )}
    </div>
  );
}
