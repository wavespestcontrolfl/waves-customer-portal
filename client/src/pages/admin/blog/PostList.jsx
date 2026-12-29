// admin-ui-standard: v1
import React, { useRef } from "react";
import { ChevronRight } from "lucide-react";
import { ActionFeedback, Button, Card, SearchInput, UiSurface } from "../../../components/ui";
import useKeptRead from "../../../hooks/useKeptRead";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { adminFetch } from "../../../utils/admin-fetch";

// One page of the Posts list. The API caps a response at 500 rows, so the
// list pages by offset instead of trusting one response to hold every match.
const POSTS_PAGE_SIZE = 200;
const ANY_WIDTH = { anyWidth: true };
const NO_FILTERS = { search: "" };

// blog_posts.publish_date is a pg DATE: knex hydrates it as a JS Date and the
// API serializes a full ISO string ("2026-07-15T00:00:00.000Z"), while seeded
// or legacy rows can carry a bare "YYYY-MM-DD". Take the stored date part for
// either shape.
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

// The town and the day tell one post from the next; the rest is in the post.
function PostRow({ post, onOpen }) {
  const facts = [post.city, publishDateLabel(post.publish_date)].filter(Boolean);
  return (
    <button
      type="button"
      onClick={() => onOpen(post)}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-16 font-medium text-ink-primary">{post.title}</span>
        {facts.length > 0 && (
          <span className="u-nums mt-1 flex flex-wrap gap-x-3 text-14 text-ink-secondary">
            {facts.map((fact) => <span key={fact}>{fact}</span>)}
          </span>
        )}
      </span>
      <ChevronRight size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </button>
  );
}

function PostPager({ offset, shown, total, onPage }) {
  if (total == null || (offset === 0 && shown >= total)) return null;
  return (
    <div className="flex w-full gap-2 md:w-auto">
      <Button className="min-w-0 flex-1 md:flex-none" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - POSTS_PAGE_SIZE))}>Previous</Button>
      <Button className="min-w-0 flex-1 md:flex-none" disabled={offset + shown >= total} onClick={() => onPage(offset + shown)}>Next</Button>
    </div>
  );
}

// `rows` are the posts on screen: this search's, or the search before it, locked, until this one has answered.
function PostResults({ read, rows, onOpen }) {
  if (read.error) return <ActionFeedback error onRetry={read.reread}>Couldn&apos;t load posts: {read.error.message || "Request failed"}</ActionFeedback>;
  if (!rows) return <PhoneListLoading>Loading posts…</PhoneListLoading>;
  return (
    <HoldUntilFresh held={!read.known}>
      {rows.length ? (
        <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
          {rows.map((post) => <PostRow key={post.id} post={post} onOpen={onOpen} />)}
        </Card>
      ) : <p className="m-0 py-8 text-center text-14 text-ink-secondary">No posts found</p>}
    </HoldUntilFresh>
  );
}

// `place` is the search and page, kept by the page that shows this list.
export default function PostList({ status, onSelectPost, place, onPlace }) {
  const { filters = NO_FILTERS, offset = 0 } = place || {};
  const path = postsUrl(status, filters, offset);
  const read = useKeptRead(`blog:${path}`, () => adminFetch(path), ANY_WIDTH);
  const before = useRef({});
  if (read.value) before.current = { status, answer: read.value };
  const { posts, total } = (before.current.status === status && before.current.answer) || {};
  const shown = posts?.length || 0;

  // Search stays mounted while a request is in flight: unmounting it took
  // keyboard focus out of the box after the first letter (BLOG-08).
  // The status line stays quiet while the results area says what happened.
  const settled = read.known && !read.error;
  return (
    <UiSurface density="comfortable" className="grid gap-4">
      <SearchInput
        aria-label="Search posts"
        value={filters.search}
        // A new search starts again from the first page.
        onChange={(event) => onPlace({ filters: { search: event.target.value }, offset: 0 })}
      />
      <PostResults read={read} rows={posts} onOpen={onSelectPost} />
      {/* The range and total sit under the list, beside the page buttons when there is a second page. */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span role="status" className="u-nums text-14 text-ink-secondary">
          {settled && shown ? postRangeLabel({ offset, shown, total }) : ""}
        </span>
        {settled && <PostPager offset={offset} shown={shown} total={total} onPage={(next) => onPlace({ filters, offset: next })} />}
      </div>
    </UiSurface>
  );
}
