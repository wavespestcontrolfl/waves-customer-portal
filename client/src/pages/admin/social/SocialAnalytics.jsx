// admin-ui-standard: v1
import React, { useCallback, useEffect, useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import {
  BarRow, CHART_ALERT, CHART_PRIMARY, CHART_PRIOR, CHART_WAITING, ChartCard, SplitBar,
} from "../../../components/dashboard/chartPrimitives";
import YouTubeShortsCard from "../../../components/social/YouTubeShortsCard";
import { ActionFeedback, UiSurface } from "../../../components/ui";
import { formatETDate, formatETDateOnly } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";
import { platformLabel } from "./labels";

const LIST = "m-0 grid list-none grid-cols-1 gap-4 p-0";
const WEEKS_SHOWN = 12;
const counted = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const weekLabel = (week) => formatETDateOnly(week, { month: "short", day: "numeric" });

// Every platform's posts are split by how they ended, so each bar is one whole.
function PlatformResults({ byPlatform, summary }) {
  const rows = Object.entries(byPlatform).sort((a, b) => b[1].total - a[1].total);
  return (
    <ChartCard animate title="Platforms" sub={`${counted(summary.totalPosts || 0, "post")}, ${summary.successRate || 0}% published`}>
      <ul className={LIST}>
        {rows.map(([platform, { total, success, failed, skipped, draft, scheduled }]) => (
          <li key={platform}>
            <div className="mb-1 flex justify-between gap-3 text-14">
              <SourceLabel kind={platform}>{platformLabel(platform)}</SourceLabel>
              <span className="u-nums text-ink-secondary">{total}</span>
            </div>
            <SplitBar
              parts={[
                { label: "Posted", amount: success, color: CHART_PRIMARY },
                { label: "Failed", amount: failed, color: CHART_ALERT },
                { label: "Scheduled", amount: scheduled, color: CHART_WAITING },
                { label: "Draft", amount: draft, color: "var(--border-strong)" },
                { label: "Skipped", amount: skipped, color: CHART_PRIOR },
              ].filter(({ amount }) => amount > 0)}
            />
          </li>
        ))}
      </ul>
    </ChartCard>
  );
}

// The server sends only weeks that had a post. A quiet week is put back as
// zero, so the chart cannot hide a gap.
function everyWeek(trend) {
  const totals = new Map(trend.map(({ week, total }) => [week, total]));
  const weeks = [];
  const day = new Date(`${trend.at(-1).week}T12:00:00Z`);
  while (weeks.length < WEEKS_SHOWN) {
    const week = day.toISOString().slice(0, 10);
    if (week < trend[0].week) break;
    weeks.unshift({ week, total: totals.get(week) || 0 });
    day.setUTCDate(day.getUTCDate() - 7);
  }
  return weeks;
}

function WeeklyPosts({ trend, perWeek }) {
  const weeks = everyWeek(trend);
  const most = Math.max(1, ...weeks.map(({ total }) => total));
  // The top fifth of the plot is left for the highest point's number.
  const height = (total) => (total / most) * 80;
  const line = weeks.map(({ total }, i) => `${((i + 0.5) / weeks.length) * 100},${100 - height(total)}`).join(" ");
  return (
    <ChartCard animate title="Posts each week" sub={perWeek ? `${perWeek} a week over the last 12 weeks` : undefined}>
      <div className="relative h-36 border-0 border-b border-solid border-[var(--border-default)]">
        <svg className="waves-chart-mark absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline points={line} fill="none" stroke={CHART_PRIMARY} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        <ul className="absolute inset-0 m-0 flex list-none p-0">
          {weeks.map(({ week, total }) => (
            <li key={week} className="relative flex-1" aria-label={`Week of ${weekLabel(week)}: ${counted(total, "post")}`}>
              <span aria-hidden="true" className="u-nums absolute inset-x-0 flex flex-col items-center gap-1 text-14 text-ink-primary" style={{ bottom: `calc(${height(total)}% - 4px)` }}>
                {total > 0 && total}
                <span className="h-2 w-2 rounded-full bg-[var(--waves-ocean)]" />
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className="mt-2 flex justify-between text-14 text-ink-secondary">
        <span>{weekLabel(weeks[0].week)}</span>
        {weeks.length > 1 && <span>{weekLabel(weeks.at(-1).week)}</span>}
      </div>
    </ChartCard>
  );
}

function reactions({ likes, comments, shares }) {
  return [
    counted(likes, "like"),
    counted(comments, "comment"),
    shares != null && counted(shares, "share"),
  ].filter(Boolean).join(", ");
}

function PostRanking({ posts, ranked }) {
  const best = Math.max(1, ...posts.map(({ engagement }) => engagement?.score || 0));
  return (
    <ChartCard animate title={ranked ? "Top posts" : "Recent posts"} sub={ranked ? "Ranked by likes, comments and shares" : "No likes or comments collected yet"}>
      <ul className={LIST}>
        {posts.map(({ id, title, publishedAt, engagement }) => {
          const label = title || "Untitled";
          const date = publishedAt && formatETDate(publishedAt);
          if (!engagement) {
            return (
              <li key={id} className="flex justify-between gap-3 text-14">
                <span className="min-w-0 break-words text-ink-primary">{label}</span>
                <span className="shrink-0 text-ink-secondary">{date}</span>
              </li>
            );
          }
          return (
            <BarRow as="li" key={id} label={label} value={date} share={(engagement.score / best) * 100}>
              <div className="mt-1 text-14 text-ink-secondary">{reactions(engagement)}</div>
            </BarRow>
          );
        })}
      </ul>
    </ChartCard>
  );
}

function Charts({ data }) {
  const { byPlatform = {}, weeklyTrend = [], summary = {}, topPosts = [] } = data;
  return (
    <>
      {Object.keys(byPlatform).length > 0 && <PlatformResults byPlatform={byPlatform} summary={summary} />}
      {weeklyTrend.length > 0 && <WeeklyPosts trend={weeklyTrend} perWeek={summary.postsPerWeek} />}
      {topPosts.length > 0 && <PostRanking posts={topPosts} ranked={summary.engagementRanked} />}
      <YouTubeShortsCard />
    </>
  );
}

export default function SocialAnalytics() {
  const [{ data, loading, error }, setState] = useState({ loading: true });
  const load = useCallback(() => {
    setState({ loading: true });
    adminFetch("/admin/social-media/analytics")
      .then((result) => setState({ data: result }))
      .catch((failure) => setState({ error: failure.message || "request failed" }));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  if (loading) return <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">Loading analytics...</p>;
  if (error) return <ActionFeedback error onRetry={load}>Analytics unavailable: {error}</ActionFeedback>;
  if (!data) return <p className="m-0 py-8 text-center text-14 text-ink-secondary">No analytics data yet</p>;
  return <UiSurface className="grid grid-cols-1 gap-4"><Charts data={data} /></UiSurface>;
}
