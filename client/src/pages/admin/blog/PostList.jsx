// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ActionFeedback, Button, Card, SearchInput, UiSurface } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

// One page of the Posts list. The API caps a response at 500 rows, so the
// list pages by offset instead of trusting one response to hold every match.
const POSTS_PAGE_SIZE = 200;
const NO_FILTERS = { search: "" };

// blog_posts.publish_date is a pg DATE: knex hydrates it as a JS Date and the
// API serializes a full ISO string ("2026-07-15T00:00:00.000Z"), while seeded
// or legacy rows can carry a bare "YYYY-MM-DD". Take the stored date part for
// either shape (same defense as ContentCalendar's calendarDateKey).
function publishDateLabel(value) {
  if (!value) return "";
  const parsed = new Date(`${String(value).slice(0, 10)}T12:00:00`);
  return Number.isNaN(parsed.getTime())
    ? ""
    : parsed.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function postsUrl(status, { search }, offset) {
  let url = `/admin/content/blog?status=${status}&limit=${POSTS_PAGE_SIZE}`;
  if (offset) url += `&offset=${offset}`;
  if (search) url += `&search=${encodeURIComponent(search)}`;
  if (status === "published") url += "&sort=publish_date&order=desc";
  return url;
}

function postRangeLabel({ offset, shown, total }) {
  if (total == null || total <= shown) return `${shown} ${shown === 1 ? "post" : "posts"}`;
  if (shown === 0) return `${total} posts`;
  return `${offset + 1}–${offset + shown} of ${total} posts`;
}

function PostRow({ post, onOpen }) {
  const score = post.seo_score;
  const facts = [
    post.tag, post.city, post.keyword, publishDateLabel(post.publish_date),
    post.word_count > 0 && `${post.word_count} words`,
  ].filter(Boolean);
  return (
    <button
      type="button"
      onClick={() => onOpen(post)}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary">{post.title}</span>
        <span className="u-nums mt-1 flex flex-wrap gap-x-3 text-14 text-ink-secondary">
          {score != null && (
            <span className={score < 50 ? "font-medium text-alert-fg" : undefined}>
              SEO {score} of 100{score < 50 && ", needs optimization"}
            </span>
          )}
          {[...new Set(facts)].map((fact) => <span key={fact}>{fact}</span>)}
        </span>
      </span>
      <ChevronRight size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </button>
  );
}

function PostPager({ offset, shown, total, onPage }) {
  if (total == null || (offset === 0 && shown >= total)) return null;
  return (
    <div className="flex justify-end gap-2">
      <Button disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - POSTS_PAGE_SIZE))}>Previous</Button>
      <Button disabled={offset + shown >= total} onClick={() => onPage(offset + shown)}>Next</Button>
    </div>
  );
}

function PostResults({ loading, error, posts, onRetry, onOpen }) {
  if (loading) return <p className="m-0 py-8 text-center text-14 text-ink-secondary">Loading posts...</p>;
  if (error) return <ActionFeedback error onRetry={onRetry}>Couldn&apos;t load posts: {error}</ActionFeedback>;
  if (!posts.length) return <p className="m-0 py-8 text-center text-14 text-ink-secondary">No posts found</p>;
  return (
    <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
      {posts.map((post) => <PostRow key={post.id} post={post} onOpen={onOpen} />)}
    </Card>
  );
}

// `place` is the search and page, kept by the page that shows this list.
export default function PostList({ status, onSelectPost, place, onPlace }) {
  const [posts, setPosts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { filters = NO_FILTERS, offset = 0 } = place || {};
  const [total, setTotal] = useState(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    adminFetch(postsUrl(status, filters, offset))
      .then((data) => {
        if (!active) return;
        setPosts(data.posts || []);
        setTotal(Number.isFinite(data.total) ? data.total : null);
      })
      .catch((requestError) => {
        if (active) setError(requestError.message || "Request failed");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [status, filters, retry, offset]);

  // Search stays mounted while a request is in flight: unmounting it took
  // keyboard focus out of the box after the first letter (BLOG-08).
  // The status line stays quiet while the results area says what happened.
  const settled = !loading && !error;
  return (
    <UiSurface density="comfortable" className="grid gap-4">
      <div className="grid gap-2">
        <SearchInput
          aria-label="Search posts"
          value={filters.search}
          // A new search starts again from the first page.
          onChange={(event) => onPlace({ filters: { search: event.target.value }, offset: 0 })}
        />
        <span role="status" className="u-nums text-14 text-ink-secondary">
          {settled && posts.length ? postRangeLabel({ offset, shown: posts.length, total }) : ""}
        </span>
      </div>
      <PostResults
        loading={loading}
        error={error}
        posts={posts}
        onRetry={() => setRetry((value) => value + 1)}
        onOpen={onSelectPost}
      />
      {settled && <PostPager offset={offset} shown={posts.length} total={total} onPage={(next) => onPlace({ filters, offset: next })} />}
    </UiSurface>
  );
}
