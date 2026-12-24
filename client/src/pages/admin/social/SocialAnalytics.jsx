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
const counted = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const weekLabel = (week) => formatETDateOnly(week, { month: "short", day: "numeric" });

function totals({ totalPosts = 0, published = 0, successRate = 0, postsPerWeek = 0, mostActivePlatform }) {
  const busiest = mostActivePlatform ? `, most on ${platformLabel(mostActivePlatform)}` : "";
  return `${counted(totalPosts, "post")}, ${published} published (${successRate}%), ${postsPerWeek} a week${busiest}`;
}

// Every platform's posts are split by how they ended, so each bar is one whole.
function PlatformResults({ byPlatform, summary }) {
  const rows = Object.entries(byPlatform).sort((a, b) => b[1].total - a[1].total);
  return (
    <ChartCard animate title="Platforms" sub={totals(summary)}>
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

// Every place we post has a row, so a platform with no posts shows as empty, not missing.
const CHANNELS = ["gbp", "facebook", "instagram", "linkedin", "twitter", "youtube", "tiktok"];

function WeeklyLine({ weeks }) {
  const most = Math.max(1, ...weeks.map(({ posts }) => posts));
  // The top fifth of the plot is left for the highest point's number.
  const height = (posts) => (posts / most) * 80;
  const line = weeks.map(({ posts }, i) => `${((i + 0.5) / weeks.length) * 100},${100 - height(posts)}`).join(" ");
  return (
    <div className="relative h-36 border-0 border-b border-solid border-[var(--border-default)]">
      <svg className="waves-chart-mark absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <polyline points={line} fill="none" stroke={CHART_PRIMARY} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <ul className="absolute inset-0 m-0 flex list-none p-0">
        {weeks.map(({ week, posts }) => (
          <li key={week} className="relative flex-1" aria-label={`Week of ${weekLabel(week)}: ${counted(posts, "post")}`}>
            <span aria-hidden="true" className="u-nums absolute inset-x-0 flex flex-col items-center gap-1 text-14 text-ink-primary" style={{ bottom: `calc(${height(posts)}% - 4px)` }}>
              {posts > 0 && <span className="bg-[var(--surface-primary)] px-0.5 leading-none">{posts}</span>}
              <span className="h-2 w-2 rounded-full bg-[var(--waves-ocean)]" />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// One tile a week, under the same week on the line above.
function ChannelWeeks({ channel, weeks }) {
  const counts = weeks.map(({ week, platforms }) => ({ week, count: platforms[channel] || 0 }));
  const total = counts.reduce((sum, { count }) => sum + count, 0);
  const active = counts.filter(({ count }) => count > 0).map(({ week, count }) => `${weekLabel(week)}: ${count}`);
  // The portal cannot post to TikTok yet. Its row fills in once it can.
  const waiting = channel === "tiktok" && total === 0;
  return (
    <li>
      <div className="mb-1 flex justify-between gap-3 text-14">
        <SourceLabel kind={channel}>{platformLabel(channel)}</SourceLabel>
        <span className="u-nums text-ink-secondary">{waiting ? "Not connected yet" : total}</span>
      </div>
      <div className="waves-chart-mark flex" role="img" aria-label={`${platformLabel(channel)} by week: ${active.join(", ") || "no posts"}`}>
        {counts.map(({ week, count }) => (
          <span key={week} className="min-w-0 flex-1 px-0.5">
            <span className={`u-nums flex h-6 items-center justify-center rounded-xs text-14 ${count ? "bg-[var(--waves-ocean)] text-[color:var(--surface-primary)]" : "bg-[var(--border-subtle)]"}`}>
              {count > 0 && count}
            </span>
          </span>
        ))}
      </div>
    </li>
  );
}

function WeeklyPosts({ weeks }) {
  return (
    <ChartCard animate title="Posts each week" sub="Sent from the portal in the last 12 weeks">
      <WeeklyLine weeks={weeks} />
      <div className="mb-4 mt-2 flex justify-between text-14 text-ink-secondary">
        <span>{weekLabel(weeks[0].week)}</span>
        <span>{weekLabel(weeks.at(-1).week)}</span>
      </div>
      <ul className={LIST}>
        {CHANNELS.map((channel) => <ChannelWeeks key={channel} channel={channel} weeks={weeks} />)}
      </ul>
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

// The weights are the server's (social-engagement.js, scoreCounts).
function PostRanking({ posts, measured }) {
  const ranked = measured > 0;
  const best = Math.max(1, ...posts.map(({ engagement }) => engagement?.score || 0));
  return (
    <ChartCard animate title={ranked ? "Top posts" : "Recent posts"} sub={ranked ? `${counted(measured, "post")} with data. A like scores 1, a comment 3, a share 5.` : "No likes or comments collected yet"}>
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
            <BarRow as="li" key={id} label={label} value={`Score ${engagement.score}`} share={(engagement.score / best) * 100}>
              <div className="mt-1 text-14 text-ink-secondary">{[date, reactions(engagement)].filter(Boolean).join(", ")}</div>
            </BarRow>
          );
        })}
      </ul>
    </ChartCard>
  );
}

function Charts({ data }) {
  const { byPlatform = {}, weeklyPosts = [], summary = {}, topPosts = [] } = data;
  return (
    <>
      {Object.keys(byPlatform).length > 0 && <PlatformResults byPlatform={byPlatform} summary={summary} />}
      {weeklyPosts.length > 0 && <WeeklyPosts weeks={weeklyPosts} />}
      {topPosts.length > 0 && <PostRanking posts={topPosts} measured={summary.engagementSyncedPosts || 0} />}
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
