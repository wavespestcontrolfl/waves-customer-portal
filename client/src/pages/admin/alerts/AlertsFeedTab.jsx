import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, buttonStyles } from "../../../components/ui";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { adminFetch } from "../../../utils/admin-fetch";

const PAGE_LIMIT = 30;
const MAX_REVALIDATE_LIMIT = 100;
const REFRESH_MS = 60000;

function timeAgo(iso) {
  if (!iso) return "";
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function matchesNotification(item, query) {
  if (!query) return true;
  const hay = [
    item?.title,
    item?.body,
    item?.source_text,
    item?.category,
    item?.customer?.name,
    item?.metadata?.area,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

function mergeRows(prev, rows, mode) {
  if (mode === "append") return [...prev, ...rows.filter((r) => !prev.some((p) => p.id === r.id))];
  return rows;
}

function FeedItemActions({ item, href, canMarkDone, isBusy, onOpen, onDone }) {
  if (!href && !canMarkDone) return null;
  const paired = Boolean(href && canMarkDone);
  const btnClass = paired ? "w-full sm:w-auto" : "";
  return (
    <div className={paired ? "grid grid-cols-2 gap-2 pt-1 sm:flex sm:justify-end" : "flex justify-end pt-1"}>
      {href && (
        <Button type="button" variant="primary" className={btnClass} onClick={() => onOpen(item, href)}>
          Open
        </Button>
      )}
      {canMarkDone && (
        <Button type="button" variant="ghost" className={btnClass} disabled={isBusy} onClick={() => onDone(item)}>
          {isBusy ? "Saving…" : "Done"}
        </Button>
      )}
    </div>
  );
}

function FeedItemCard({ item, busyId, onOpen, onDone }) {
  const href = typeof item.link === "string" && item.link.startsWith("/") ? item.link : null;
  const canMarkDone = !String(item.id || "").startsWith("live:");
  const area = item?.metadata?.area || null;
  return (
    <Card className={item.read_at ? "" : "border-l-4 border-l-[#065A8C]"}>
      <CardBody className="space-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-14 font-bold text-zinc-900">{item.title || "Notification"}</span>
            {area && <Badge tone="neutral">{area}</Badge>}
          </div>
          <div className="text-14 text-ink-secondary">{timeAgo(item.created_at)}</div>
        </div>
        {item.source_text && <p className="m-0 text-14 text-zinc-900">&ldquo;{item.source_text}&rdquo;</p>}
        {item.body && <p className="m-0 text-14 text-ink-secondary [overflow-wrap:anywhere]">{item.body}</p>}
        <FeedItemActions item={item} href={href} canMarkDone={canMarkDone} isBusy={busyId === item.id} onOpen={onOpen} onDone={onDone} />
      </CardBody>
    </Card>
  );
}

async function fetchFeedPage({ before = null, page = 1, limit = PAGE_LIMIT } = {}) {
  const qs = new URLSearchParams({ limit: String(limit), page: String(page) });
  if (before) qs.set("before", before);
  const data = await adminFetch(`/admin/notifications?${qs.toString()}`);
  return {
    rows: Array.isArray(data?.notifications) ? data.notifications : [],
    next: data?.next || null,
    hasMore: data?.hasMore === true,
    restart: data?.restart === true,
  };
}

function useAlertsFeed() {
  const [items, setItems] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const reqIdRef = useRef(0);
  const inFlightRef = useRef(false);
  const itemsCountRef = useRef(0);
  itemsCountRef.current = items.length;

  const applyPage = useCallback((res, append, nextPage = 1) => {
    const mode = append && !res.restart ? "append" : "replace";
    setItems((prev) => mergeRows(prev, res.rows, mode));
    setNextCursor(res.next);
    setPage(mode === "append" ? nextPage : Math.max(1, Math.ceil(res.rows.length / PAGE_LIMIT)));
    setHasMore(res.hasMore);
    setError(null);
  }, []);

  const loadFeed = useCallback(async (opts = {}) => {
    if (opts.silent && inFlightRef.current) return;
    const reqId = ++reqIdRef.current;
    inFlightRef.current = true;
    if (!opts.silent) {
      setLoadingMore(Boolean(opts.append));
      setLoading(!opts.append);
      setError(null);
    }
    try {
      const res = await fetchFeedPage({ before: opts.before, page: opts.nextPage, limit: opts.limit });
      if (reqId === reqIdRef.current) applyPage(res, opts.append, opts.nextPage);
    } catch (err) {
      if (reqId === reqIdRef.current && !opts.silent) setError(err?.message || "Notifications could not be loaded.");
    } finally {
      if (reqId === reqIdRef.current) {
        inFlightRef.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [applyPage]);

  useEffect(() => {
    loadFeed();
  }, [loadFeed]);

  const revalidate = useCallback(() => {
    loadFeed({ silent: true, limit: Math.min(MAX_REVALIDATE_LIMIT, Math.max(PAGE_LIMIT, itemsCountRef.current)) });
  }, [loadFeed]);
  useVisiblePageRefresh(revalidate, { intervalMs: REFRESH_MS });

  return { items, setItems, nextCursor, page, hasMore, loading, loadingMore, error, loadFeed };
}

function FeedBody({ loading, visible, normalizedQuery, busyId, onOpen, onDone }) {
  if (loading) return <div className="py-4 text-14 text-ink-secondary">Loading</div>;
  if (visible.length === 0) {
    return (
      <div className="py-4 text-14 text-ink-secondary">
        {normalizedQuery ? "No alerts match your search." : "No open notifications."}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {visible.map((item) => (
        <FeedItemCard key={item.id} item={item} busyId={busyId} onOpen={onOpen} onDone={onDone} />
      ))}
    </div>
  );
}

export default function AlertsFeedTab({ query = "" }) {
  const navigate = useNavigate();
  const feed = useAlertsFeed();
  const [actionError, setActionError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [markingAll, setMarkingAll] = useState(false);

  const handleOpen = useCallback((item, href) => {
    if (!item.read_at) {
      adminFetch(`/admin/notifications/${encodeURIComponent(item.id)}/read`, { method: "PUT" }).catch(() => {});
      feed.setItems((prev) => prev.map((row) => (row.id === item.id ? { ...row, read_at: new Date().toISOString() } : row)));
    }
    navigate(href);
  }, [feed, navigate]);

  const handleDone = useCallback(async (item) => {
    if (!item?.id || busyId) return;
    setBusyId(item.id);
    setActionError(null);
    try {
      await adminFetch(`/admin/notifications/${encodeURIComponent(item.id)}/done`, {
        method: "PUT",
        body: JSON.stringify({ version: item.version }),
      });
      feed.setItems((prev) => prev.filter((row) => row.id !== item.id));
    } catch (err) {
      if (err?.status === 409) feed.loadFeed();
      setActionError(err?.status === 409 ? "That alert changed — reloaded the latest version." : (err?.message || "Could not mark alert done."));
    } finally {
      setBusyId(null);
    }
  }, [busyId, feed]);

  const handleMarkAllRead = useCallback(async () => {
    if (markingAll) return;
    setMarkingAll(true);
    setActionError(null);
    try {
      await adminFetch("/admin/notifications/read-all", { method: "PUT" });
      const now = new Date().toISOString();
      feed.setItems((prev) => prev.map((row) => (row.read_at ? row : { ...row, read_at: now })));
    } catch (err) {
      setActionError(err?.message || "Could not mark all read.");
    } finally {
      setMarkingAll(false);
    }
  }, [feed, markingAll]);

  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(() => feed.items.filter((item) => matchesNotification(item, normalizedQuery)), [feed.items, normalizedQuery]);
  const unreadCount = useMemo(() => feed.items.filter((item) => !item.read_at).length, [feed.items]);

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><CardTitle>Feed</CardTitle><Badge tone="neutral">{visible.length}</Badge></div>
        <div className="flex items-center gap-2">
          {unreadCount > 0 && <Button type="button" variant="ghost" disabled={markingAll} onClick={handleMarkAllRead}>{markingAll ? "Saving…" : "Mark all read"}</Button>}
          <a href="/admin/settings" className={buttonStyles({ variant: "ghost", density: "comfortable" })}>Settings</a>
        </div>
      </CardHeader>
      <CardBody className="space-y-3">
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        {feed.error && <ActionFeedback error onRetry={() => feed.loadFeed()}>{feed.error}</ActionFeedback>}
        <FeedBody loading={feed.loading} visible={visible} normalizedQuery={normalizedQuery} busyId={busyId} onOpen={handleOpen} onDone={handleDone} />
        {feed.hasMore && !feed.loading && (
          <div className="pt-2">
            <Button type="button" variant="primary" className="w-full sm:w-auto" disabled={feed.loadingMore} onClick={() => feed.loadFeed({ before: feed.nextCursor, nextPage: feed.page + 1, append: true })}>
              {feed.loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
