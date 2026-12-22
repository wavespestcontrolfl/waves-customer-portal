// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, buttonStyles } from "../../../components/ui";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import { notifyUnreadChanged } from "../../../hooks/useUnreadConversations";
import { areaChipLabel, customerNameFor, displayTitle, linkFor, titleWithoutArea } from "../../../lib/adminAlertRow";
import { adminFetch } from "../../../utils/admin-fetch";
import { RowLink } from "../dashboard/RowLink";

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

function FeedItemMeta({ item, area }) {
  const customer = customerNameFor(item, "admin");
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-14 text-ink-secondary">
      {!item.read_at && <Badge tone="accent">Unread</Badge>}
      {area && <Badge tone="neutral">{area}</Badge>}
      {customer && <span className="[overflow-wrap:anywhere]">{customer}</span>}
      <span>{timeAgo(item.created_at)}</span>
    </div>
  );
}

function FeedItemCard({ item, busyId, onOpen, onDone }) {
  const link = linkFor(item);
  const href = typeof link === "string" && link.startsWith("/") ? link : null;
  const canMarkDone = !String(item.id || "").startsWith("live:");
  const area = areaChipLabel(item) || item?.metadata?.area || null;
  return (
    <Card className={item.read_at ? "" : "border-l-4 !border-l-[var(--waves-ocean)]"}>
      <CardBody className="space-y-2">
        <div className="min-w-0">
          <div className="text-14 font-bold text-zinc-900 [overflow-wrap:anywhere]">{titleWithoutArea(displayTitle(item), area) || "Notification"}</div>
          <FeedItemMeta item={item} area={area} />
        </div>
        {item.source_text && <p className="m-0 text-14 text-zinc-900 [overflow-wrap:anywhere]">&ldquo;{item.source_text}&rdquo;</p>}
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
  // id -> the newest read already sent when that row was closed here: such a read still lists the row as open.
  const closedAtReadRef = useRef(new Map());
  itemsCountRef.current = items.length;

  const removeRow = useCallback((id) => {
    closedAtReadRef.current.set(id, reqIdRef.current);
    setItems((prev) => prev.filter((row) => row.id !== id));
  }, []);

  const applyPage = useCallback((res, reqId, append, nextPage = 1) => {
    const rows = res.rows.filter((row) => !(closedAtReadRef.current.get(row.id) >= reqId));
    const mode = append && !res.restart ? "append" : "replace";
    setItems((prev) => mergeRows(prev, rows, mode));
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
      if (reqId === reqIdRef.current) applyPage(res, reqId, opts.append, opts.nextPage);
    } catch (err) {
      if (reqId === reqIdRef.current && !opts.silent) setError(err);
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

  return { items, setItems, removeRow, nextCursor, page, hasMore, loading, loadingMore, error, loadFeed };
}

// "30 loaded" while older rows wait behind Load more; no count for a feed that never loaded.
function feedCount({ error, items, hasMore }, shown) {
  if (error && items.length === 0) return "unavailable";
  return hasMore ? `${shown} loaded` : shown;
}

function FeedBody({ loading, failed, hasMore, visible, normalizedQuery, busyId, onOpen, onDone }) {
  if (loading) return <div className="py-4 text-14 text-ink-secondary">Loading</div>;
  if (visible.length === 0) {
    // A failed read is not an empty feed: the error above says what happened.
    if (failed) return null;
    const noMatch = hasMore ? "No loaded alerts match your search. Load more to search older alerts." : "No alerts match your search.";
    return (
      <div className="py-4 text-14 text-ink-secondary">
        {normalizedQuery ? noMatch : "No open notifications."}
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
      // The bell in the header re-reads its count once the server has the read.
      adminFetch(`/admin/notifications/${encodeURIComponent(item.id)}/read`, { method: "PUT" }).then(notifyUnreadChanged).catch(() => {});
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
      feed.removeRow(item.id);
      notifyUnreadChanged();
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
      notifyUnreadChanged();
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
        <div className="flex items-center gap-2"><CardTitle>Feed</CardTitle><Badge tone="neutral">{feedCount(feed, visible.length)}</Badge></div>
        <div className="flex items-center gap-2">
          {unreadCount > 0 && <Button type="button" variant="ghost" disabled={markingAll} onClick={handleMarkAllRead}>{markingAll ? "Saving…" : "Mark all read"}</Button>}
          <RowLink href="/admin/today/more#notifications" className={buttonStyles({ variant: "ghost", density: "comfortable" })}>Settings</RowLink>
        </div>
      </CardHeader>
      <CardBody className="space-y-3">
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        {feed.error && <ActionFeedback error onRetry={() => feed.loadFeed()}>{feed.items.length > 0 ? "Some alerts could not be loaded." : "Alerts could not be loaded."}</ActionFeedback>}
        <FeedBody loading={feed.loading} failed={Boolean(feed.error)} hasMore={feed.hasMore} visible={visible} normalizedQuery={normalizedQuery} busyId={busyId} onOpen={handleOpen} onDone={handleDone} />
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
