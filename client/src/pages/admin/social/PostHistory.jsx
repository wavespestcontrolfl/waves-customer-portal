// admin-ui-standard: v1
import React from "react";
import { SourceLabel } from "../../../components/admin/brandMarks";
import { Badge, Card } from "../../../components/ui";
import { formatETDateTime } from "../../../lib/timezone";
import { platformLabel, safeHttpHref, words } from "./labels";

// Draft and scheduled posts are routine. compliance_rejected is a real failure:
// the compliance judge parked a scheduled post.
const FAILED = ["failed", "error", "expired", "rejected", "compliance_rejected"];

function platformResults(stored) {
  try {
    const list = typeof stored === "string" ? JSON.parse(stored) : stored;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// A saved draft stores plain channel names: targets not tried yet, not failures.
function outcome(result) {
  if (typeof result === "string") return { platform: result };
  const { platform, location, success, skipped, error } = result || {};
  const place = { platform, location };
  if (success) return { ...place, text: "posted" };
  if (skipped) return { ...place, text: typeof skipped === "string" ? `skipped, ${skipped.replace(/_/g, " ")}` : "skipped" };
  return { ...place, text: error || "failed", failed: true };
}

function PlatformResult({ result }) {
  const { platform, location, text, failed } = outcome(result);
  const name = [platformLabel(platform), location && `(${location})`].filter(Boolean).join(" ");
  return (
    <li className={failed ? "text-alert-fg" : "text-ink-secondary"}>
      <SourceLabel kind={platform}>{text ? `${name}: ${text}` : name}</SourceLabel>
    </li>
  );
}

function PostRow({ post }) {
  const href = safeHttpHref(post.source_url);
  return (
    <Card className="grid grid-cols-1 gap-2 p-4 text-14">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 text-16 font-medium text-ink-primary [overflow-wrap:anywhere]">{post.title}</div>
        {post.status !== "published" && (
          <Badge tone={FAILED.includes(post.status) ? "alert" : "neutral"} className="shrink-0">{words(post.status)}</Badge>
        )}
      </div>
      <div className="text-ink-secondary">{formatETDateTime(post.created_at, { dateStyle: "medium", timeStyle: "short" })}</div>
      <ul className="m-0 grid list-none gap-1 p-0">
        {platformResults(post.platforms_posted).map((result, index) => <PlatformResult key={index} result={result} />)}
      </ul>
      {href && (
        <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-h-11 items-center text-[var(--waves-ocean)] u-focus-ring">
          <span className="truncate">{href}</span>
        </a>
      )}
    </Card>
  );
}

// `posts` is null until the first read lands, so a slow or failed read is never shown as an empty history.
export default function PostHistory({ posts, stats, failed }) {
  if (!posts) return failed ? null : <p role="status" className="m-0 py-8 text-center text-14 text-ink-secondary">Loading posts...</p>;
  return (
    <div className="grid grid-cols-1 gap-3">
      {stats?.total > 0 && (
        <p className="u-nums m-0 text-14 text-ink-secondary">
          {stats.total} posts: {stats.published} published, {stats.failed} failed, {stats.last7d} in the last 7 days
        </p>
      )}
      {posts.length === 0 && <p className="m-0 py-8 text-center text-14 text-ink-secondary">No posts yet</p>}
      {posts.map((post) => <PostRow key={post.id} post={post} />)}
    </div>
  );
}
