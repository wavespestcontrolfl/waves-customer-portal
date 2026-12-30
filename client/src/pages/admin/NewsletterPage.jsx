// admin-ui-standard: v1
// client/src/pages/admin/NewsletterPage.jsx
//
// Top-level newsletter dashboard — first-class admin page under the
// Marketing sidebar group. Five tabs:
//   - History       every send and its results
//   - Subscribers   list + manage
//   - Events        the events list and its queues
//   - Automations   drip + trigger flows
//   - Dashboard     its charts
//
// There is no manual composer or editorial calendar. Retired ?tab=compose
// and calendar links open History (RETIRED_TABS).
//
// Per-tab URL state via ?tab=history|subscribers|events|automations|dashboard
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
  Card,
  Checkbox,
  SearchInput,
  UiSurface,
} from "../../components/ui";
import { MailPlus } from "lucide-react";
import { HistoryView, SubscribersView } from "./NewsletterTabs";
import ChartsTab from "../../components/dashboard/ChartsTab";
import { newsletterSlides } from "./newsletter-slides";
import { formatETDate } from "../../lib/timezone";
import EmailAutomationsPanelV2 from "./EmailAutomationsPanelV2";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { requestReason } from "../../lib/requestReason";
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
    if (!r.ok) throw new Error(requestReason(data?.error, r.status, options.method));
    return data;
  });
}
const TABS = [
  { key: "history", label: "History" },
  { key: "subscribers", label: "Subscribers" },
  { key: "events", label: "Events" },
  { key: "automations", label: "Automations" },
  { key: "dashboard", label: "Dashboard" },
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
const RETIRED_TABS = { compose: "history", calendar: "history" };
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

// A row is marked only for a freshness that needs a look.
const FRESHNESS_MARKS = { stale_recurring: "Stale", expired: "Expired", needs_review: "Needs review" };
// In the All queue a row says which queue it is in. Pending is the plain case.
const EVENT_STATE_WORDS = { approved: "Approved", rejected: "Rejected", featured: "Featured" };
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

// The feeds stored a town as a lowercase code ("st-petersburg", "north-port"): a row writes it as a name.
const townName = (code) => code && code.replace(/-/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());

// One event: its name, when and where, a mark only for what needs a look, and its actions in one row that
// swipes when it is too narrow. When the event has a page, the name and its facts are one link to it.
function EventRow({ event: ev, showState, ticked, onTick, onPatch }) {
  const page = safeHttpUrl(ev.eventUrl);
  const Text = page ? "a" : "div";
  const state = showState && EVENT_STATE_WORDS[ev.adminStatus];
  const mark = FRESHNESS_MARKS[ev.freshnessStatus];
  // The day is what an event is decided on, so a row without one says so.
  const day = ev.startAt ? formatETDate(ev.startAt, { weekday: "short", month: "short", day: "numeric" }) : "No date";
  return (
    <li className="flex gap-3 border-b border-hairline border-zinc-200 px-4 py-3 last:border-b-0">
      <Checkbox aria-label={ev.title} checked={ticked} onChange={onTick} className="mt-1" />
      <div className="min-w-0 flex-1 md:flex md:items-center md:gap-3">
        <Text {...(page ? { href: page, target: "_blank", rel: "noopener noreferrer" } : {})}
          className="u-focus-ring group block min-h-[44px] min-w-0 flex-1 no-underline [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-x-2 text-ui-body font-medium text-zinc-900 [&>.ui-tag]:whitespace-nowrap">
            <span className={page ? "group-hover:underline" : undefined}>{ev.title}</span>
            {state && <Badge tone="neutral">{state}</Badge>}
            {mark && <Badge tone="warn">{mark}</Badge>}
          </div>
          <div className="text-ui-body text-ink-tertiary">{[day, townName(ev.city), ev.venueName].filter(Boolean).join(" · ")}</div>
        </Text>
        <div className="u-scroll-strip -m-1 mt-1 flex gap-2 p-1 [&>*]:shrink-0 md:mt-0">
          {ev.adminStatus !== "approved" && ev.adminStatus !== "featured" && <Button onClick={() => onPatch({ adminStatus: "approved" })}>Approve</Button>}
          {ev.adminStatus !== "featured" && <Button onClick={() => onPatch({ adminStatus: "featured" })}>Feature</Button>}
          {ev.adminStatus !== "rejected" && <Button variant="ghost" onClick={() => onPatch({ adminStatus: "rejected", suppressionReason: "manual_reject" })}>Reject</Button>}
        </div>
      </div>
    </li>
  );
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
  return (
    <Card className="p-0 overflow-hidden">
      {dialog}
      <div className="border-b border-hairline border-zinc-200 p-4">
        <div className="md:w-72">
          <SearchInput value={typed} onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && setSearch(typed.trim())} aria-label="Search events" />
        </div>
      </div>
      {notice && <ActionFeedback error={notice.error} className="mx-4 mt-3">{notice.text}</ActionFeedback>}
      {loadError && (
        <ActionFeedback error onRetry={() => fetchEvents(events.length ? "same" : "fresh")} className="m-4">{loadError}</ActionFeedback>
      )}
      {loading ? (
        <div className="p-6 text-center text-ui-body text-ink-secondary">Loading…</div>
      ) : events.length === 0 ? (
        !loadError && <div className="p-8 text-center text-ui-body text-ink-secondary">No events found.</div>
      ) : (
        <>
          {/* Ticking a row turns "Select all" into the count, with what can be done to the ticked rows beside it.
              The tick box stays at the left, over the rows' own, whether or not the row of buttons fits. */}
          <div className="u-scroll-strip flex items-center justify-start gap-2 border-b border-hairline border-zinc-200 px-4 py-2 [&>*]:shrink-0">
            <Checkbox label={selected.size ? `${selected.size} selected` : "Select all"}
              checked={selected.size === events.length} onChange={toggleAll} />
            {selected.size > 0 && (
              <>
                <Button onClick={() => bulkAction("approve")}>Approve</Button>
                <Button onClick={() => bulkAction("feature")}>Feature</Button>
                {selected.size >= 2 && <Button onClick={mergeSelected}>Merge</Button>}
                <Button variant="ghost" onClick={() => bulkAction("reject")}>Reject</Button>
              </>
            )}
          </div>
          <ul className="m-0 list-none p-0">
            {events.map((ev) => (
              <EventRow key={ev.id} event={ev} showState={queue === "all"} ticked={selected.has(ev.id)}
                onTick={() => toggleSelect(ev.id)} onPatch={(body) => patchEvent(ev.id, body)} />
            ))}
          </ul>
        </>
      )}
      {hasMore && !loading && !loadError && (
        <div className="border-t border-hairline border-zinc-200 px-5 py-4 text-center">
          <Button disabled={loadingMore} onClick={() => fetchEvents("more")}>Load</Button>
        </div>
      )}
    </Card>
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
  // r16). A retired ?tab=compose or calendar link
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
    setSearchParams(newParams, { replace: true });
  };

  return (
    <UiSurface density="comfortable" className="space-y-4">
      <div>
        <AdminMobileActionSlot slotRef={setMobileActionSlot} />
        <AdminCommandHeader
          title="Newsletter" swipe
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
        {tab === "dashboard" && <ChartsTab path="/admin/newsletter/charts" usual="6m" slides={newsletterSlides} />}
      </div>
    </UiSurface>
  );
}
