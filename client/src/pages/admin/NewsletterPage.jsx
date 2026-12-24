// admin-ui-standard: v1
// client/src/pages/admin/NewsletterPage.jsx
//
// Top-level newsletter dashboard — first-class admin page under the
// Marketing sidebar group. Four tabs:
//   - History       every send and its results
//   - Subscribers   list + manage
//   - Events        the events list and its queues
//   - Automations   drip + trigger flows
//
// There is no manual composer or editorial calendar. Retired ?tab=dashboard,
// compose and calendar links open History (RETIRED_TABS).
//
// Per-tab URL state via ?tab=history|subscribers|events|automations
// so a refresh or a shared link lands on the right view. Default = history.
//
// History / Subscribers render named exports from ./NewsletterTabs.
// Automations renders EmailAutomationsPanelV2 directly.

import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { AdminMobileActionSlot } from "../../components/admin/AdminMobileActionSlot";
import {
  ActionFeedback,
  Badge,
  Button,
  SearchInput,
  Table,
  THead,
  TR,
  TH,
  Checkbox,
  TBody,
  TD,
  UiSurface,
} from "../../components/ui";
import {
  MailPlus,
  Check,
  X,
  Star,
  GitMerge,
} from "lucide-react";
import { HistoryView, SubscribersView } from "./NewsletterTabs";
import EmailAutomationsPanelV2 from "./EmailAutomationsPanelV2";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
    return data;
  });
}
const TABS = [
  { key: "history", label: "History" },
  { key: "subscribers", label: "Subscribers" },
  { key: "events", label: "Events" },
  { key: "automations", label: "Automations" },
];
// The queues of the Events list: the second row of sections while Events is open.
const EVENT_QUEUES = [
  { key: "pending", label: "Pending" },
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Rejected" },
  { key: "featured", label: "Featured" },
  { key: "all", label: "All" },
];

// Tabs that no longer exist. Old bookmarks, notification links and emailed
// links to them open History, where the weekly issue and its results are.
const RETIRED_TABS = { dashboard: "history", compose: "history", calendar: "history" };
// Allowlist URL protocols on the render side too — events_raw rows
// pre-dating the ingestion-side validation could still contain a
// `javascript:` URL, and rendering that into <a href>would execute
// on click. Server already filters at ingestion (event-ingestion.js
// safeHttpUrl); this is the second layer.
function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

// ── Event Inbox ──────────────────────────────────────────────────────

const FRESHNESS_LABELS = {
  fresh_one_time: "One-Time",
  fresh_annual: "Annual",
  fresh_limited_run_opening: "Opening Week",
  fresh_limited_run_closing: "Closing Week",
  fresh_series_launch: "Series Launch",
  fresh_special_edition: "Special Edition",
  stale_recurring: "Stale Recurring",
  expired: "Expired",
  needs_review: "Needs Review",
};
function FreshnessBadge({ status }) {
  const label = FRESHNESS_LABELS[status] || status;
  const isFresh = status?.startsWith("fresh_");
  const isStale = status === "stale_recurring" || status === "expired";
  const cls = isFresh
    ? "bg-[var(--waves-tint-success-bg)] text-zinc-900"
    : isStale
      ? "bg-zinc-200 text-zinc-600"
      : "bg-zinc-100 text-zinc-500 border border-dashed border-zinc-300";
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded text-ui-body font-medium ${cls}`}
    >
      {label}
    </span>
  );
}
function AdminStatusBadge({ status }) {
  const highlighted = status === "approved" || status === "featured";
  return (
    <Badge tone={highlighted ? "accent" : "neutral"} className={status === "rejected" ? "line-through" : undefined}>
      {status === "featured" && "★ "}
      {status}
    </Badge>
  );
}
// The bulk-action and merge routes refuse more ids than this per request.
const EVENT_BULK_BATCH = 50;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The notice reports what the server actually updated, never the selection.
function bulkActionNotice(requested, updated) {
  const left = requested - updated;
  if (left === 0) return `${plural(updated, "event")} updated.`;
  return `${updated} of ${plural(requested, "event")} updated. ${left} could not be updated and ${left === 1 ? "is" : "are"} still selected.`;
}

// The route serves at most this many events per request.
const EVENT_PAGE = 100;

// Reads the pages from row `first` up to row `until`, stopping at a short page.
async function readEventPages(params, first, until, controller) {
  const rows = [];
  let more = true;
  for (let offset = first; more && offset < until; offset += EVENT_PAGE) {
    if (offset) params.set("offset", String(offset));
    const page = await adminFetch(`/admin/newsletter/events/inbox?${params}`, { signal: controller.signal });
    rows.push(...(page.events || []));
    more = (page.events || []).length === EVENT_PAGE;
  }
  return { rows, more };
}

// The Events list and its ticks. A read is one of three kinds:
//   "fresh": another queue or search. First page only, and the ticks go at
//            once, so no button can act on rows that are no longer shown.
//   "same":  after an action or on the timer. Every page already shown is
//            read again in place; a tick stays only on a row still listed.
//   "more":  the next page is added under the rows already shown.
function useEventList(queue, search) {
  const [events, setEvents] = useState([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState(new Set());
  const abortRef = useRef(null);
  const requestRef = useRef(0);
  const shown = useRef(0);
  shown.current = events.length;
  // Every read of the rows shown uses the queue and search they were listed
  // for: a new one of either makes a new `read`, and the effect below starts fresh.
  const read = useCallback((kind = "fresh") => {
    const request = ++requestRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const live = () => !controller.signal.aborted && request === requestRef.current;
    if (kind === "fresh") { setLoading(true); setSelected(new Set()); }
    setLoadingMore(kind === "more");
    setLoadError("");
    const params = new URLSearchParams({ limit: String(EVENT_PAGE) });
    if (queue !== "all") params.set("status", queue);
    if (search) params.set("q", search);
    const first = kind === "more" ? shown.current : 0;
    const until = kind === "fresh" ? EVENT_PAGE : Math.max(shown.current, 1) + (kind === "more" ? EVENT_PAGE : 0);
    return readEventPages(params, first, until, controller)
      .then((answer) => {
        if (!live()) return;
        setHasMore(answer.more);
        if (kind === "more") {
          setEvents((current) => [...current, ...answer.rows.filter((row) => !current.some((event) => event.id === row.id))]);
          return;
        }
        setEvents(answer.rows);
        const listed = new Set(answer.rows.map((event) => event.id));
        setSelected((current) => new Set([...current].filter((id) => listed.has(id))));
      })
      .catch((e) => {
        if (request !== requestRef.current || e.name === "AbortError") return;
        if (kind === "fresh") setEvents([]);
        setLoadError("Events could not be loaded.");
      })
      .finally(() => {
        if (live()) { setLoading(false); setLoadingMore(false); }
      });
  }, [queue, search]);
  useEffect(() => {
    void read();
    return () => {
      requestRef.current += 1;
      abortRef.current?.abort();
    };
  }, [read]);
  const cancel = useCallback(() => {
    requestRef.current += 1;
    abortRef.current?.abort();
    setLoading(false);
    setLoadingMore(false);
  }, []);
  return { events, hasMore, loading, loadingMore, loadError, selected, setSelected, read, cancel };
}

function EventInboxView({ queue }) {
  // The box holds what is typed. The list is read for it once the typing
  // pauses, or at once on Enter.
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  const { events, hasMore, loading, loadingMore, loadError, selected, setSelected, read: fetchEvents, cancel: cancelPendingEventRead } =
    useEventList(queue, search);
  // A yes counts for the ticked rows as they stood when it was asked: their
  // state, and the details a merge is decided on.
  const { ask, dialog } = useAdminDialogs(JSON.stringify(events.filter((e) => selected.has(e.id))
    .map((e) => [e.id, e.adminStatus, e.title, e.startAt, e.city, e.venueName, e.eventUrl, e.imageUrl])));
  // What the last action did: { text, error, busy }. `busy` holds the timer
  // off while an action is still saving.
  const [notice, setNotice] = useState(null);
  // The timer re-reads only a list still on its first page; a longer one is
  // re-read after each action instead.
  useVisiblePageRefresh(
    () => (loading || notice?.busy ? undefined : fetchEvents("same")),
    { intervalMs: 120_000, enabled: events.length <= EVENT_PAGE && !loadingMore },
  );
  // Asks about the ticked rows, and says so when they changed under the question.
  const confirmSelected = async (message, confirmLabel) => {
    const yes = await ask(message, { confirmLabel });
    if (yes === null) setNotice({ text: "The selected events changed while you were asked. Nothing was done.", error: true });
    return yes === true;
  };
  const patchEvent = async (id, body) => {
    cancelPendingEventRead();
    setNotice({ text: "Saving…", busy: true });
    try {
      await adminFetch(`/admin/newsletter/events/${id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setNotice({ text: "Event updated." });
      fetchEvents("same");
    } catch {
      setNotice({ text: "The event was not saved. Try again.", error: true });
    }
  };
  const bulkAction = async (action) => {
    if (selected.size === 0) return;
    if (action === "reject" && !(await confirmSelected(`Reject ${plural(selected.size, "selected event")}?`, "Reject events"))) return;
    cancelPendingEventRead();
    setNotice({ text: "Saving…", busy: true });
    // The route takes at most EVENT_BULK_BATCH ids, so a larger selection
    // goes in batches. Only ids the server reports as updated leave the
    // selection; the rest stay selected and the notice says so.
    const ids = [...selected];
    const updated = new Set();
    let failed = false;
    for (let i = 0; i < ids.length && !failed; i += EVENT_BULK_BATCH) {
      try {
        const result = await adminFetch("/admin/newsletter/events/bulk-action", {
          method: "POST",
          body: JSON.stringify({ action, ids: ids.slice(i, i + EVENT_BULK_BATCH) }),
        });
        (result.updatedIds || []).forEach((id) => updated.add(id));
      } catch {
        failed = true;
      }
    }
    const remaining = ids.filter((id) => !updated.has(id));
    setSelected(new Set(remaining));
    setNotice({ text: bulkActionNotice(ids.length, updated.size), error: remaining.length > 0 });
    fetchEvents("same");
  };

  // Merge duplicates. The survivor is chosen by a visible, deterministic rule
  // (most complete — has image, then has link — ties broken by list order),
  // NOT by click order, and the confirm names it so the admin can cancel if
  // it's not the one they meant to keep.
  const mergeSelected = async () => {
    if (selected.size < 2) return;
    // events is in displayed order; filter preserves it. Stable sort keeps
    // that order for equally-complete rows.
    const chosen = events.filter((e) => selected.has(e.id));
    const completeness = (e) => (e.imageUrl ? 2 : 0) + (e.eventUrl ? 1 : 0);
    const primary = [...chosen].sort(
      (a, b) => completeness(b) - completeness(a),
    )[0];
    if (!primary) return;
    const primaryId = primary.id;
    const duplicateIds = chosen
      .filter((e) => e.id !== primaryId)
      .map((e) => e.id);
    // The merge route refuses more duplicates than one batch; say so before
    // the confirm instead of promising a merge of the whole selection.
    if (duplicateIds.length > EVENT_BULK_BATCH) {
      setNotice({ text: `Merge up to ${EVENT_BULK_BATCH + 1} events at a time. ${selected.size} are selected.`, error: true });
      return;
    }
    if (!(await confirmSelected(
      `Keep "${primary.title}" and merge ${duplicateIds.length} duplicate${duplicateIds.length === 1 ? "" : "s"} into it?\n\n` +
        `Kept because it's the most complete (image / link). The others will be rejected (removed from the queue) and any planned calendars repointed to the kept event.`,
      "Merge events",
    ))) return;
    cancelPendingEventRead();
    try {
      const result = await adminFetch("/admin/newsletter/events/merge", {
        method: "POST",
        body: JSON.stringify({ primaryId, duplicateIds }),
      });
      setSelected(new Set());
      setNotice({ text: `Merged ${plural(result.merged ?? 0, "duplicate")} into "${primary.title}".` });
      fetchEvents("same");
    } catch {
      setNotice({ text: "The events were not merged. Try again.", error: true });
    }
  };
  const toggleSelect = (id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    if (selected.size === events.length) setSelected(new Set());
    else setSelected(new Set(events.map((e) => e.id)));
  };
  const fmtDate = (d) => {
    if (!d) return "—";
    return new Date(d).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      weekday: "short",
      timeZone: "America/New_York",
    });
  };
  return (
    <div className="space-y-4">
      {dialog}
      <div className="bg-white border-hairline border-zinc-200 rounded-sm p-4 space-y-3">
        <div className="md:w-72">
          <SearchInput value={typed} onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && setSearch(typed.trim())} aria-label="Search events" />
        </div>

        {/* Bulk actions */}
        {selected.size > 0 && (
          <div className="flex items-center gap-2 pt-1">
            <span className="text-ui-body text-ink-secondary">
              {selected.size} selected
            </span>
            <Button size="sm" onClick={() => bulkAction("approve")}>
              <Check size={12} className="mr-1" />
              Approve
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => bulkAction("reject")}
            >
              <X size={12} className="mr-1" />
              Reject
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => bulkAction("feature")}
            >
              <Star size={12} className="mr-1" />
              Feature
            </Button>
            {selected.size >= 2 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={mergeSelected}
                title="Merge duplicates — the most complete event (image/link) is kept; the confirm names it"
              >
                <GitMerge size={12} className="mr-1" />
                Merge {selected.size}
              </Button>
            )}
          </div>
        )}
      </div>

      {notice && <ActionFeedback error={notice.error}>{notice.text}</ActionFeedback>}
      {loadError && (
        <ActionFeedback error onRetry={() => fetchEvents(events.length ? "same" : "fresh")}>{loadError}</ActionFeedback>
      )}

      {/* Event Table */}
      <div className="bg-white border-hairline border-zinc-200 rounded-sm">
        {loading ? (
          <div className="p-8 text-center text-ui-body text-ink-tertiary">
            Loading…
          </div>
        ) : events.length === 0 ? (
          !loadError && <div className="p-8 text-center text-ui-body text-ink-tertiary">
            No events found.
          </div>
        ) : (
          <Table layout="records" className="w-full text-left">
            <THead>
              <TR className="border-b border-zinc-100">
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-8">
                  <Checkbox
                    checked={
                      selected.size === events.length && events.length > 0
                    }
                    onChange={toggleAll}
                    className="shrink-0"
                  />
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary">
                  Event
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-24">
                  Date
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-24">
                  City
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-28">
                  Freshness
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-20">
                  Status
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-20">
                  Score
                </TH>
                <TH className="px-3 py-2 text-ui-body font-medium text-ink-tertiary w-28">
                  Actions
                </TH>
              </TR>
            </THead>
            <TBody>
              {events.map((ev) => (
                <TR
                  key={ev.id}
                  className={`border-b border-zinc-50 hover:bg-zinc-25 ${ev.adminStatus === "rejected" ? "opacity-50" : ""}`}
                >
                  <TD className="px-3 py-2">
                    <Checkbox
                      checked={selected.has(ev.id)}
                      onChange={() => toggleSelect(ev.id)}
                      className="shrink-0"
                    />
                  </TD>
                  <TD data-label="Event" className="px-3 py-2">
                    <div className="text-ui-body font-medium text-ink-primary leading-snug line-clamp-1">
                      {(() => {
                        const safe = safeHttpUrl(ev.eventUrl);
                        return safe ? (
                          <a
                            href={safe}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:underline"
                          >
                            {ev.title}
                          </a>
                        ) : (
                          ev.title
                        );
                      })()}
                    </div>
                    {ev.venueName && (
                      <div className="text-ui-body text-ink-tertiary mt-0.5 line-clamp-1">
                        {ev.venueName}
                      </div>
                    )}
                    <div className="text-ui-body text-ink-tertiary mt-0.5">
                      {ev.sourceName?.split("—")[0]?.trim()}
                    </div>
                  </TD>
                  <TD data-label="Date" className="px-3 py-2 text-ui-body text-ink-secondary">
                    {fmtDate(ev.startAt)}
                  </TD>
                  <TD data-label="City" className="px-3 py-2 text-ui-body text-ink-secondary">
                    {ev.city || "—"}
                  </TD>
                  <TD data-label="Freshness" className="px-3 py-2">
                    <div><FreshnessBadge status={ev.freshnessStatus} /></div>
                  </TD>
                  <TD data-label="Status" className="px-3 py-2">
                    <div className="flex items-center gap-1.5">
                      <AdminStatusBadge status={ev.adminStatus} />
                      {ev.approvedVia === "auto_curation" && (
                        <span
                          title={ev.curationNote || "Approved by auto-curation"}
                          className="text-ui-body text-ink-tertiary border-hairline border-zinc-200 rounded px-1 py-0.5"
                        >
                          Auto
                        </span>
                      )}
                      {!ev.approvedVia &&
                        ev.curatedAt &&
                        ev.adminStatus === "pending" && (
                          <span
                            title={
                              ev.curationNote ||
                              "Examined by auto-curation, left for human review"
                            }
                            className="text-ui-body text-ink-tertiary border-hairline border-zinc-200 rounded px-1 py-0.5"
                          >
                            Held
                          </span>
                        )}
                    </div>
                  </TD>
                  <TD data-label="Score" className="px-3 py-2 text-ui-body text-ink-secondary u-nums">
                    {ev.compositeScore ?? "—"}
                  </TD>
                  <TD className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      {ev.adminStatus !== "approved" &&
                        ev.adminStatus !== "featured" && (
                          <Button
                            type="button"
                            onClick={() =>
                              patchEvent(ev.id, {
                                adminStatus: "approved",
                              })
                            }
                            className=""
                            title="Approve"
                            aria-label="Approve"
                          >
                            <Check size={13} strokeWidth={2} />
                          </Button>
                        )}
                      {ev.adminStatus !== "rejected" && (
                        <Button
                          type="button"
                          onClick={() =>
                            patchEvent(ev.id, {
                              adminStatus: "rejected",
                              suppressionReason: "manual_reject",
                            })
                          }
                          className=""
                          title="Reject"
                          variant="ghost"
                          aria-label="Reject"
                        >
                          <X size={13} strokeWidth={2} />
                        </Button>
                      )}
                      {ev.adminStatus !== "featured" && (
                        <Button
                          type="button"
                          onClick={() =>
                            patchEvent(ev.id, {
                              adminStatus: "featured",
                            })
                          }
                          className=""
                          title="Feature"
                          aria-label="Feature"
                        >
                          <Star size={13} strokeWidth={2} />
                        </Button>
                      )}
                    </div>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
        {hasMore && !loading && !loadError && (
          <div className="p-3"><Button className="w-full" disabled={loadingMore} onClick={() => fetchEvents("more")}>Load</Button></div>
        )}
      </div>
    </div>
  );
}

export default function NewsletterPage() {
  const [mobileActionSlot, setMobileActionSlot] = useState(null);
  const [eventQueue, setEventQueue] = useState("pending");
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = useMemo(() => {
    const requested = searchParams.get("tab");
    const key = RETIRED_TABS[requested] || requested;
    return TABS.find((t) => t.key === key)?.key || "history";
  }, [searchParams]);

  // Usage beacon for the leaf that actually RENDERS: the ordinary
  // query-less landing resolves to 'history' here, which the layout's
  // raw ?tab= beacon can't see — without this, explicit ?tab= leaves
  // outrank the actual default in the Portal Usage report (Codex #2961
  // r16). A retired ?tab=dashboard, compose or calendar link
  // beacons as 'history', the tab it opens. There is deliberately NO active-re-click
  // guard on setTab below: the lib's dedupe absorbs repeated beacon
  // assertions instead.
  useRenderedTabBeacon("/admin/newsletter", tab, [searchParams]);

  // The campaigns are read at the page level and handed to History.
  //   - sendsLoading=true   → History shows "Loading…"
  //   - fetch failed        → loading clears, sendsData is null
  const [sendsData, setSendsData] = useState(null);
  const [sendsLoading, setSendsLoading] = useState(true);
  // Completed /sends reads (success or failure). History shows only rows
  // from a read that finished after it opened.
  const [sendsReads, setSendsReads] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const summaryRequest = useRef(0);
  useEffect(() => {
    const request = ++summaryRequest.current;
    setSendsLoading(true);
    adminFetch("/admin/newsletter/sends")
      .then((d) => {
        if (request === summaryRequest.current) {
          setSendsData(
            d || {
              sends: [],
              counts: {},
            },
          );
          setSendsLoading(false);
          setSendsReads((n) => n + 1);
        }
      })
      // Clear sendsData on error, so History says the read failed and never
      // shows an older list as current.
      .catch(() => {
        if (request === summaryRequest.current) {
          setSendsData(null);
          setSendsLoading(false);
          setSendsReads((n) => n + 1);
        }
      });
    return () => {
      if (request === summaryRequest.current) summaryRequest.current += 1;
    };
  }, [refreshKey]);

  useVisiblePageRefresh(
    () => {
      if (sendsLoading) return undefined;
      const request = ++summaryRequest.current;
      // A failed read clears the list, as the first read does.
      const read = adminFetch("/admin/newsletter/sends").then((d) => d || { sends: [], counts: {} }, () => null);
      return read.then((sends) => {
        if (request !== summaryRequest.current) return;
        setSendsLoading(false);
        setSendsData(sends);
        setSendsReads((n) => n + 1);
      });
    },
    { intervalMs: 120_000 },
  );

  // Refetch on History entry, so a send that changed state while another
  // section was open is current when the user lands there.
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (tab === "history" && prevTabRef.current !== tab) {
      setRefreshKey((k) => k + 1);
    }
    prevTabRef.current = tab;
  }, [tab]);

  const setTab = (next) => {
    const newParams = new URLSearchParams(searchParams);
    if (next === "history") newParams.delete("tab");
    else newParams.set("tab", next);
    // Retired composer deep-link params must not follow the user to another tab.
    newParams.delete("draftId");
    newParams.delete("autopilotType");
    setSearchParams(newParams, {
      replace: true,
    });
  };

  return (
    <UiSurface density="comfortable" className="space-y-4">
      <div>
        <AdminMobileActionSlot slotRef={setMobileActionSlot} />
        <AdminCommandHeader
          title="Newsletter"
          icon={MailPlus}
          sections={TABS}
          activeKey={tab}
          onSectionChange={setTab}
          ariaLabel="Newsletter section"
          secondarySections={tab === "events" ? EVENT_QUEUES : []}
          secondaryActiveKey={eventQueue}
          onSecondaryChange={setEventQueue}
          secondaryAriaLabel="Events queue"
        />
        {/* Tab content */}
        {tab === "history" && (
          <HistoryView
            sendsData={sendsData}
            sendsLoading={sendsLoading}
            sendsReads={sendsReads}
            onRefresh={() => setRefreshKey((k) => k + 1)}
          />
        )}
        {tab === "subscribers" && <SubscribersView mobileActionTarget={mobileActionSlot} />}
        {tab === "events" && <EventInboxView queue={eventQueue} />}
        {tab === "automations" && <EmailAutomationsPanelV2 />}
      </div>
    </UiSurface>
  );
}
