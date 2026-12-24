// admin-ui-standard: v1
import React, { useCallback, useEffect, useState } from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { BarRow, ChartCard } from "../../../components/dashboard/chartPrimitives";
import YouTubeShortsCard from "../../../components/social/YouTubeShortsCard";
import { ActionFeedback, UiSurface } from "../../../components/ui";
import { formatETDate, formatETDateOnly } from "../../../lib/timezone";
import { adminFetch } from "../../../utils/admin-fetch";
import { platformLabel } from "./labels";

const LIST = "m-0 grid list-none grid-cols-1 gap-4 p-0";
const WEEKS_SHOWN = 12;
const counted = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const weekLabel = (week) => formatETDateOnly(week, { month: "short", day: "numeric" });

function PlatformBars({ byPlatform }) {
  const rows = Object.entries(byPlatform).sort((a, b) => b[1].total - a[1].total);
  const most = Math.max(1, ...rows.map(([, stats]) => stats.total));
  return (
    <ChartCard title="Platforms">
      <ul className={LIST}>
        {rows.map(([platform, { total, success, failed, skipped, draft, scheduled }]) => {
          const rest = [skipped && `${skipped} skipped`, draft && counted(draft, "draft"), scheduled && `${scheduled} scheduled`].filter(Boolean);
          return (
            <BarRow
              as="li"
              key={platform}
              label={<SourceLabel kind={platform}>{platformLabel(platform)}</SourceLabel>}
              value={`${success} of ${total} posted`}
              share={(success / most) * 100}
            >
              {failed > 0 && <div className="mt-1 text-14 text-alert-fg">{failed} failed</div>}
              {rest.length > 0 && <div className="mt-1 text-14 text-ink-secondary">{rest.join(", ")}</div>}
            </BarRow>
          );
        })}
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

function WeeklyPosts({ trend }) {
  const weeks = everyWeek(trend);
  const most = Math.max(1, ...weeks.map(({ total }) => total));
  return (
    <ChartCard title="Posts each week">
      <div style={{ maxWidth: weeks.length * 64 }}>
        <ul className="m-0 flex h-32 list-none items-end gap-1 p-0">
          {weeks.map(({ week, total }) => (
            <li key={week} className="flex h-full min-w-0 flex-1 flex-col justify-end" aria-label={`Week of ${weekLabel(week)}: ${counted(total, "post")}`}>
              <span className="u-nums text-center text-14 text-ink-secondary" aria-hidden="true">{total}</span>
              <span className="min-h-px rounded-xs bg-[var(--waves-ocean)]" style={{ height: `${(total / most) * 80}%` }} />
            </li>
          ))}
        </ul>
        <div className="mt-2 flex justify-between text-14 text-ink-secondary">
          <span>{weekLabel(weeks[0].week)}</span>
          {weeks.length > 1 && <span>{weekLabel(weeks.at(-1).week)}</span>}
        </div>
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
    <ChartCard title={ranked ? "Top posts" : "Recent posts"} sub={ranked ? undefined : "No likes or comments collected yet"}>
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
      <p className="u-nums m-0 text-14 text-ink-secondary">
        {counted(summary.totalPosts || 0, "post")}, {summary.successRate || 0}% published, {summary.postsPerWeek || 0} a week
      </p>
      {Object.keys(byPlatform).length > 0 && <PlatformBars byPlatform={byPlatform} />}
      {weeklyTrend.length > 0 && <WeeklyPosts trend={weeklyTrend} />}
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
