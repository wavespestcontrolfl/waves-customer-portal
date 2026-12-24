// admin-ui-standard: v1
// client/src/pages/admin/NewsletterPage.jsx
//
// Top-level newsletter dashboard — first-class admin page under the
// Marketing sidebar group. Four tabs:
//   - History       subscriber, open-rate and queue figures, then every send and its results
//   - Subscribers   list + manage
//   - Events        upcoming events, inbox + sources
//   - Automations   drip + trigger flows
//
// There is no manual composer or editorial calendar: the weekly issue is
// drafted by the Wednesday autopilot and sent through the proof flow. Retired
// ?tab=dashboard, compose and calendar links open History (RETIRED_TABS).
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
  Badge,
  Button,
  Card,
  CardBody,
  Select,
  SearchInput,
  Table,
  THead,
  TR,
  TH,
  Checkbox,
  TBody,
  TD,
  UiSurface,
  ActionFeedback,
} from "../../components/ui";
import { CompactStatSummary, CompactStatItem } from "../../components/admin/CompactStatSummary";
import {
  MapPin,
  MailPlus,
  Check,
  X,
  Star,
  GitMerge,
} from "lucide-react";
import { HistoryView, SubscribersView } from "./NewsletterTabs";
import { WavesFace } from "../../components/WavesIcons";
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
  {
    key: "history",
    label: "History",
    desc: "Performance",
  },
  {
    key: "subscribers",
    label: "Subscribers",
    desc: "Audience",
  },
  {
    key: "events",
    label: "Events",
    desc: "Inbox",
  },
  {
    key: "automations",
    label: "Automations",
    desc: "Drips",
  },
];
const TAB_BY_KEY = Object.fromEntries(TABS.map((t) => [t.key, t]));

// Tabs that no longer exist. Old bookmarks, notification links and emailed
// links to them open History, where the weekly issue and its results are.
const RETIRED_TABS = { dashboard: "history", compose: "history", calendar: "history" };

// The 4-tab bar is grouped into parent sections, each revealing its leaf
// tabs in a sub-row. `tab` still holds the LEAF key (URL ?tab=…), so every
// {tab === "..."} render block below is unchanged. Default/primary tab
// (history) is the first group.
const NEWSLETTER_TAB_GROUPS = [
  {
    key: "history",
    label: "History",
    tabs: ["history"],
  },
  {
    key: "automation",
    label: "Automation",
    tabs: ["automations", "events"],
  },
  {
    key: "audience",
    label: "Audience",
    tabs: ["subscribers"],
  },
];
function SectionHeader({ title, hint, action }) {
  return (
    <div className="flex items-start justify-between gap-3 mb-3">
      {" "}
      <div className="min-w-0">
        {" "}
        <h2 className="text-14 font-medium text-ink-primary">{title}</h2>
        {hint && (
          <div className="text-ui-body text-ink-tertiary mt-0.5">{hint}</div>
        )}
      </div>
      {action}
    </div>
  );
}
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

// Renders one ingested event from /admin/newsletter/events. Shape:
//   { id, title, description, startAt, endAt, venueName, venueAddress,
//     city, geoLat, geoLng, eventUrl, imageUrl, categories, sourceName }
// startAt + city + sourceName + description + venue fields may be
// null for some feeds — render gracefully.
function EventCard({ event }) {
  const dateLabel = event.startAt
    ? new Date(event.startAt).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "Ongoing";
  const cityLabel = event.city
    ? event.city.replace(/(?:^|\s)\S/g, (s) => s.toUpperCase())
    : null;
  const sourceLabel =
    (event.sourceName || "").split("·")[0].trim().slice(0, 18) || "Source";
  const safeUrl = safeHttpUrl(event.eventUrl);

  // Map deep-link. Prefer geocoded lat/lng (precise) over the raw
  // venue_address string fallback (Google still resolves it server-side
  // but precision is better with coords). Only render the link when at
  // least one of those is present.
  const mapUrl =
    event.geoLat != null && event.geoLng != null
      ? `https://www.google.com/maps?q=${encodeURIComponent(`${event.geoLat},${event.geoLng}`)}`
      : event.venueAddress
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(event.venueAddress)}`
        : null;
  return (
    <div className="bg-white border-hairline border-zinc-200 rounded-sm p-3 flex flex-col gap-2">
      {" "}
      <div className="flex items-start justify-between gap-2">
        {" "}
        <div className="flex-1 min-w-0">
          {" "}
          <div className="text-ui-body font-medium text-ink-primary truncate">
            {event.title}
          </div>{" "}
          <div className="text-ui-body text-ink-tertiary mt-0.5 u-nums">
            {dateLabel}
            {cityLabel ? ` · ${cityLabel}` : ""}
          </div>{" "}
        </div>{" "}
        <Badge tone="neutral">{sourceLabel}</Badge>{" "}
      </div>
      {(event.venueName || event.venueAddress) && (
        <div className="flex items-start gap-1.5 text-ui-body text-ink-tertiary leading-snug">
          {" "}
          <MapPin
            size={11}
            strokeWidth={1.75}
            aria-hidden
            className="mt-0.5 flex-shrink-0"
          />{" "}
          <div className="min-w-0">
            {event.venueName && (
              <div className="text-ink-secondary truncate">
                {event.venueName}
              </div>
            )}
            {event.venueAddress && (
              <div className="truncate">{event.venueAddress}</div>
            )}
          </div>{" "}
        </div>
      )}
      {event.description && (
        <div className="text-ui-body text-ink-secondary leading-snug line-clamp-2">
          {event.description}
        </div>
      )}
      <div className="flex justify-end gap-2 mt-1">
        {mapUrl && (
          <a
            href={mapUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center text-ui-body font-medium text-zinc-700 hover:text-zinc-900 underline underline-offset-2"
          >
            View on map
          </a>
        )}
        {safeUrl && (
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center text-ui-body font-medium text-zinc-700 hover:text-zinc-900 underline underline-offset-2"
          >
            View source
          </a>
        )}
      </div>{" "}
    </div>
  );
}
// Subscribers, the latest open rate and what is queued, above the campaigns they describe. The figures come from the
// page's own reads, so they move with the list.
function HistorySummary({ sendsData, subscribersActive }) {
  // The latest sent row, even one nobody received: its rate then reads "—" rather than an older issue's.
  const lastSent = (sendsData?.sends || []).find((s) => s.status === "sent");
  const openRate = lastSent?.delivered_count > 0
    ? `${((lastSent.opened_count / lastSent.delivered_count) * 100).toFixed(0)}%`
    : "—";
  return (
    <CompactStatSummary columns={3}>
      <CompactStatItem label="Subscribers" value={subscribersActive != null ? subscribersActive.toLocaleString() : "—"} sub="active list" />
      <CompactStatItem label="Last open rate" value={openRate} sub="most recent send" />
      <CompactStatItem label="Scheduled" value={sendsData ? (sendsData.counts?.scheduled ?? 0) : "—"} sub="queued sends" />
    </CompactStatSummary>
  );
}

// The next 14 days from the event feeds, under the inbox where they are approved.
function UpcomingEvents() {
  const [events, setEvents] = useState([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [eventsError, setEventsError] = useState("");
  const eventsRequest = useRef(0);
  const loadEvents = useCallback((background = false) => {
    const request = ++eventsRequest.current;
    if (!background) setLoadingEvents(true);
    return adminFetch("/admin/newsletter/events?days=14&limit=12")
      .then((d) => {
        if (request !== eventsRequest.current) return;
        setEvents(d.events || []);
        setEventsError("");
      })
      .catch((error) => {
        if (request !== eventsRequest.current) return;
        setEventsError(error.message || "Upcoming events could not be loaded.");
      })
      .finally(() => {
        if (request === eventsRequest.current) setLoadingEvents(false);
      });
  }, []);
  useEffect(() => {
    void loadEvents();
    return () => {
      eventsRequest.current += 1;
    };
  }, [loadEvents]);
  useVisiblePageRefresh(
    () => (loadingEvents ? undefined : loadEvents(true)),
    { intervalMs: 120_000 },
  );
  return (
      <div>
        {" "}
        <SectionHeader
          title="Upcoming events"
          hint="Pulled from local SWFL feeds (Tampa.gov, Bay News 9, Manatee Chamber, Sarasota Magazine, The Gabber, Lakewood Ranch). Refreshes daily 4am ET."
        />
        {eventsError && (
          <ActionFeedback
            error
            onRetry={loadingEvents ? undefined : () => loadEvents()}
            className="mb-3"
          >
            {eventsError}
          </ActionFeedback>
        )}
        {loadingEvents && events.length === 0 ? (
          <div className="text-ui-body text-ink-tertiary p-3">
            Loading events…
          </div>
        ) : events.length === 0 && !eventsError ? (
          <Card>
            {" "}
            <CardBody className="text-center">
              {" "}
              <div className="text-14 text-ink-primary mb-1">
                No upcoming events
              </div>{" "}
              <div className="text-ui-body text-ink-tertiary">
                The next ingestion run is at 4am ET. Sources can be inspected in
                the event_sources table.
              </div>{" "}
            </CardBody>{" "}
          </Card>
        ) : events.length > 0 ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            {events.map((e) => (
              <EventCard key={e.id} event={e} />
            ))}
          </div>
        ) : null}
      </div>
  );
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
const STATUS_FILTERS = ["all", "pending", "approved", "rejected", "featured"];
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
function bulkActionNotice(action, requested, updated, failure) {
  const left = requested - updated;
  if (!failure && left === 0) return `${plural(updated, "event")} updated.`;
  const done = `${updated} of ${plural(requested, "event")} updated.`;
  if (failure) {
    return `${done} Bulk ${action} failed: ${failure.message}. ${left} still selected.`;
  }
  return `${done} ${left} could not be updated and ${left === 1 ? "is" : "are"} still selected.`;
}

// The route serves at most this many events per request.
const EVENT_PAGE = 100;

// Reads the pages from row `first` up to row `until`, stopping at a short page.
async function readEventPages(params, first, until, controller) {
  const rows = [];
  let counts = {};
  let more = true;
  for (let offset = first; more && offset < until; offset += EVENT_PAGE) {
    if (offset) params.set("offset", String(offset));
    const page = await adminFetch(`/admin/newsletter/events/inbox?${params}`, { signal: controller.signal });
    rows.push(...(page.events || []));
    counts = page.counts || {};
    more = (page.events || []).length === EVENT_PAGE;
  }
  return { rows, counts, more };
}

// The Events list and its ticks. A read is one of three kinds:
//   "fresh": another queue or search. First page only, and the ticks go at
//            once, so no button can act on rows that are no longer shown.
//   "same":  after an action or on the timer. Every page already shown is
//            read again in place; a tick stays only on a row still listed.
//   "more":  the next page is added under the rows already shown.
function useEventList(filters, searchQuery) {
  const [events, setEvents] = useState([]);
  const [counts, setCounts] = useState({});
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState(new Set());
  const abortRef = useRef(null);
  const requestRef = useRef(0);
  const shown = useRef(0);
  shown.current = events.length;
  // The box holds a draft until Enter. Every read of the rows shown uses the
  // search they were listed for, never text typed since.
  const searchRef = useRef(searchQuery);
  searchRef.current = searchQuery;
  const applied = useRef(searchQuery);
  const { status, freshness, zone } = filters;
  const read = useCallback((kind = "fresh") => {
    const request = ++requestRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const live = () => !controller.signal.aborted && request === requestRef.current;
    if (kind === "fresh") { setLoading(true); setSelected(new Set()); applied.current = searchRef.current; }
    setLoadingMore(kind === "more");
    setLoadError("");
    const params = new URLSearchParams({ limit: String(EVENT_PAGE) });
    if (status && status !== "all") params.set("status", status);
    if (freshness) params.set("freshness", freshness);
    if (zone) params.set("zone", zone);
    if (applied.current) params.set("q", applied.current);
    const first = kind === "more" ? shown.current : 0;
    const until = kind === "fresh" ? EVENT_PAGE : Math.max(shown.current, 1) + (kind === "more" ? EVENT_PAGE : 0);
    return readEventPages(params, first, until, controller)
      .then((answer) => {
        if (!live()) return;
        setCounts(answer.counts);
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
  }, [freshness, status, zone]);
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
  return { events, counts, hasMore, loading, loadingMore, loadError, selected, setSelected, read, cancel };
}

function EventInboxView() {
  const [sources, setSources] = useState([]);
  const [statusFilter, setStatusFilter] = useState("pending");
  const [freshnessFilter, setFreshnessFilter] = useState("");
  const [zoneFilter, setZoneFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const { events, counts, hasMore, loading, loadingMore, loadError, selected, setSelected, read: fetchEvents, cancel: cancelPendingEventRead } =
    useEventList({ status: statusFilter, freshness: freshnessFilter, zone: zoneFilter }, searchQuery);
  // A yes counts for the ticked rows as they stood when it was asked: their
  // state, and the details a merge is decided on.
  const { ask, dialog } = useAdminDialogs(JSON.stringify(events.filter((e) => selected.has(e.id))
    .map((e) => [e.id, e.adminStatus, e.title, e.startAt, e.city, e.venueName, e.eventUrl, e.imageUrl])));
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [actionStatus, setActionStatus] = useState("");
  const fetchSources = useCallback(() => {
    return adminFetch("/admin/newsletter/events/sources")
      .then((d) => setSources(d.sources || []))
      .catch(() => {});
  }, []);
  useEffect(() => {
    void fetchSources();
  }, [fetchSources]);
  // The timer re-reads only a list still on its first page; a longer one is
  // re-read after each action instead.
  useVisiblePageRefresh(
    () => {
      if (loading || actionStatus === "Saving event…" || actionStatus.endsWith("in progress…")) return undefined;
      return Promise.all([fetchEvents("same"), fetchSources()]);
    },
    { intervalMs: 120_000, enabled: events.length <= EVENT_PAGE && !loadingMore },
  );
  const doSearch = () => fetchEvents();
  // Asks about the ticked rows, and says so when they changed under the question.
  const confirmSelected = async (message, confirmLabel) => {
    const yes = await ask(message, { confirmLabel });
    if (yes === null) setActionStatus("The selected events changed while you were asked. Nothing was done.");
    return yes === true;
  };
  const patchEvent = async (id, body) => {
    cancelPendingEventRead();
    setActionStatus("Saving event…");
    try {
      await adminFetch(`/admin/newsletter/events/${id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      setActionStatus("Event updated.");
      fetchEvents("same");
    } catch (e) {
      setActionStatus("Event update failed: " + e.message);
    }
  };
  const bulkAction = async (action) => {
    if (selected.size === 0) return;
    if (action === "reject" && !(await confirmSelected(`Reject ${plural(selected.size, "selected event")}?`, "Reject events"))) return;
    cancelPendingEventRead();
    setActionStatus(`${action} in progress…`);
    // The route takes at most EVENT_BULK_BATCH ids, so a larger selection
    // goes in batches. Only ids the server reports as updated leave the
    // selection; the rest stay selected and the notice says so.
    const ids = [...selected];
    const updated = new Set();
    let failure = null;
    for (let i = 0; i < ids.length && !failure; i += EVENT_BULK_BATCH) {
      try {
        const result = await adminFetch("/admin/newsletter/events/bulk-action", {
          method: "POST",
          body: JSON.stringify({ action, ids: ids.slice(i, i + EVENT_BULK_BATCH) }),
        });
        (result.updatedIds || []).forEach((id) => updated.add(id));
      } catch (e) {
        failure = e;
      }
    }
    const remaining = ids.filter((id) => !updated.has(id));
    setSelected(new Set(remaining));
    setActionStatus(bulkActionNotice(action, ids.length, updated.size, failure));
    fetchEvents("same");
  };

  // Merge duplicates. The survivor is chosen by a visible, deterministic rule
  // (most complete — has image, then has link — ties broken by table order),
  // NOT by click order, and the confirm names it so the admin can cancel if
  // it's not the one they meant to keep.
  const mergeSelected = async () => {
    if (selected.size < 2) return;
    // events is in displayed table order; filter preserves it. Stable sort
    // keeps table order for equally-complete rows.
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
      setActionStatus(
        `Merge up to ${EVENT_BULK_BATCH + 1} events at a time. ${selected.size} are selected.`,
      );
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
      setActionStatus(
        `Merged ${plural(result.merged ?? 0, "duplicate")} into "${primary.title}".`,
      );
      fetchEvents("same");
    } catch (e) {
      setActionStatus("Merge failed: " + e.message);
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
    <div className="space-y-4 mt-4">
      {dialog}
      {/* Source Health Strip */}
      <div className="bg-white border-hairline border-zinc-200 rounded-sm">
        <Button
          type="button"
          onClick={() => setSourcesOpen(!sourcesOpen)}
          className="w-full text-left"
          variant="ghost"
        >
          <span className="text-ui-body font-medium text-ink-primary">
            Event Sources ({sources.length})
          </span>
          <span className="text-ui-body text-ink-tertiary">
            {sourcesOpen ? "Hide" : "Show"}
          </span>
        </Button>
        {sourcesOpen && (
          <div className="px-4 pb-3 flex flex-wrap gap-2">
            {sources.map((s) => {
              // A source can "succeed" while yielding nothing for days —
              // that's a broken feed, not a healthy one. Amber once the
              // empty streak passes a week.
              const zeroYieldDegraded =
                s.lastPullStatus === "success" &&
                (s.consecutiveZeroYields ?? 0) >= 7;
              return (
                <div
                  key={s.id}
                  title={
                    zeroYieldDegraded
                      ? `Pulls succeed but 0 events for ${s.consecutiveZeroYields} runs`
                      : s.lastError || undefined
                  }
                  className="flex items-center gap-1.5 px-2 py-1 bg-zinc-50 border-hairline border-zinc-200 rounded text-ui-body"
                >
                  <span
                    className={`inline-block w-1.5 h-1.5 rounded-full bg-current ${s.lastPullStatus === "error" ? "text-alert-fg" : zeroYieldDegraded ? "text-warn-fg" : s.lastPullStatus === "success" ? "text-green-500" : "text-zinc-300"}`}
                  />
                  <span className="text-ink-primary font-medium truncate max-w-[140px]">
                    {s.name.split("—")[0].trim()}
                  </span>
                  <span className="text-ink-tertiary">{s.eventCount}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="bg-white border-hairline border-zinc-200 rounded-sm p-4 space-y-3">
        {/* Status tabs */}
        <div className="u-mobile-slider flex flex-wrap gap-1">
          {STATUS_FILTERS.map((s) => (
            <Button
              key={s}
              type="button"
              onClick={() => setStatusFilter(s)}
              className="rounded-sm"
              aria-pressed={statusFilter === s}
            >
              {s}
              {counts[s] != null ? ` (${counts[s]})` : ""}
            </Button>
          ))}
        </div>

        {/* Secondary filters */}
        <div className="flex flex-wrap gap-2 items-end">
          <div>
            <label className="block text-ui-body text-ink-tertiary mb-0.5">
              Freshness
            </label>
            <Select
              value={freshnessFilter}
              onChange={(e) => setFreshnessFilter(e.target.value)}
              className=""
              aria-label="Freshness"
            >
              <option value="">All</option>
              <option value="fresh">Fresh</option>
              <option value="stale">Stale</option>
              <option value="needs_review">Needs Review</option>
            </Select>
          </div>
          <div>
            <label className="block text-ui-body text-ink-tertiary mb-0.5">
              Zone
            </label>
            <Select
              value={zoneFilter}
              onChange={(e) => setZoneFilter(e.target.value)}
              className=""
              aria-label="Zone"
            >
              <option value="">All zones</option>
              <option value="south_sarasota">South Sarasota</option>
              <option value="sarasota">Sarasota</option>
              <option value="manatee">Manatee</option>
              <option value="pinellas">Pinellas</option>
              <option value="tampa">Tampa</option>
            </Select>
          </div>
          <div className="flex-1 min-w-[160px]">
            <label className="block text-ui-body text-ink-tertiary mb-0.5">
              Search
            </label>
            <div className="flex gap-1">
              <SearchInput
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && doSearch()}
                className="flex-1"
                aria-label="Search"
              />
              <Button
                type="button"
                onClick={doSearch}
                aria-label="Search"
                className=""
              >
                <WavesFace size={20} />
              </Button>
            </div>
          </div>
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

      {actionStatus && (
        <div className="bg-zinc-50 border-hairline border-zinc-200 rounded-sm px-3 py-2 text-ui-body text-ink-secondary">
          {actionStatus}
        </div>
      )}

      {loadError && (
        <div className="flex items-center justify-between gap-3 rounded-sm border-hairline border-zinc-200 bg-white px-3 py-2 text-ui-body text-alert-fg">
          <span>{loadError}</span>
          <Button type="button" onClick={() => fetchEvents(events.length ? "same" : "fresh")}>
            Retry
          </Button>
        </div>
      )}

      {/* Event Table */}
      <div className="bg-white border-hairline border-zinc-200 rounded-sm">
        {loading ? (
          <div className="p-8 text-center text-ui-body text-ink-tertiary">
            Loading events...
          </div>
        ) : events.length === 0 ? (
          !loadError && <div className="p-8 text-center text-ui-body text-ink-tertiary">
            No events match the current filters.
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

  // Sends + subscribers are fetched once at the page level and shared with
  // History. Tab counts and History's figures are derived from the same payloads.
  //   - sendsLoading=true   → badges hidden, History shows "Loading…"
  //   - sendsData present   → counts.sent ?? 0 (empty bucket → "(0)")
  //   - fetch failed        → loading clears, sendsData stays null, badges hidden
  // /sends and /subscribers group rows by status, so absent keys mean zero —
  // coalesce missing keys to 0 on success rather than null, otherwise a
  // brand-new install with no sent campaigns would silently drop the badge.
  const [sendsData, setSendsData] = useState(null);
  const [sendsLoading, setSendsLoading] = useState(true);
  // Completed /sends reads (success or failure). History shows only rows
  // from a read that finished after it opened.
  const [sendsReads, setSendsReads] = useState(0);
  const [subscribersActive, setSubscribersActive] = useState(null);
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
      // Clear sendsData on error so a failed refresh doesn't silently keep
      // showing stale History counts and figures — the badge/stats
      // disappearance signals to the admin that the refresh didn't land.
      .catch(() => {
        if (request === summaryRequest.current) {
          setSendsData(null);
          setSendsLoading(false);
          setSendsReads((n) => n + 1);
        }
      });
    adminFetch("/admin/newsletter/subscribers?limit=1")
      .then((d) => {
        if (request === summaryRequest.current) setSubscribersActive(d.counts?.active ?? 0);
      })
      // Clear on error for the same reason as /sends — a failed refresh
      // would otherwise keep the prior count in both the stats tile and
      // the Subscribers tab badge with no signal that the refresh failed.
      .catch(() => {
        if (request === summaryRequest.current) setSubscribersActive(null);
      });
    return () => {
      if (request === summaryRequest.current) summaryRequest.current += 1;
    };
  }, [refreshKey]);

  useVisiblePageRefresh(
    () => {
      if (sendsLoading) return undefined;
      const request = ++summaryRequest.current;
      return Promise.allSettled([
        adminFetch("/admin/newsletter/sends"),
        adminFetch("/admin/newsletter/subscribers?limit=1"),
      ]).then(([sends, subscribers]) => {
        if (request !== summaryRequest.current) return;
        setSendsLoading(false);
        setSendsData(
          sends.status === "fulfilled"
            ? sends.value || { sends: [], counts: {} }
            : null,
        );
        setSendsReads((n) => n + 1);
        setSubscribersActive(
          subscribers.status === "fulfilled"
            ? subscribers.value.counts?.active ?? 0
            : null,
        );
      });
    },
    { intervalMs: 120_000 },
  );

  // Refetch on History entry — mirrors the prior per-tab remounts so a send that changed state, or a subscriber added in
  // Subscribers, is reflected when the user lands there. Skips refetch on
  // tab switches that land elsewhere (e.g. Events → Subscribers).
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (tab === "history" && prevTabRef.current !== tab) {
      setRefreshKey((k) => k + 1);
    }
    prevTabRef.current = tab;
  }, [tab]);

  // History badge is null while loading AND on fetch error — only show
  // (0) when /sends actually succeeded with no sent rows, so an outage
  // isn't read as "no sent campaigns".
  const tabCounts = {
    history: sendsData ? (sendsData.counts?.sent ?? 0) : null,
    subscribers: subscribersActive,
  };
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

  // `tab` holds the LEAF key; resolve its parent group for the top-level nav.
  const activeGroup =
    NEWSLETTER_TAB_GROUPS.find((g) => g.tabs.includes(tab)) ||
    NEWSLETTER_TAB_GROUPS[0];

  // Dynamic header badges (history "sent" count, subscribers "active" count)
  // live on leaves — surface them on their owning parent group's label.
  const groupBadgeLabel = (g) => {
    const badged = g.tabs.find((k) => tabCounts[k] != null);
    return badged != null ? `${g.label} (${Number(tabCounts[badged]).toLocaleString()})`
      : g.label;
  };
  return (
    <UiSurface density="comfortable" className="space-y-4">
      <div className="space-y-0">
        <AdminMobileActionSlot slotRef={setMobileActionSlot} />
        <AdminCommandHeader
          title="Newsletter"
          icon={MailPlus}
          sections={NEWSLETTER_TAB_GROUPS.map((g) => ({
            key: g.key,
            label: groupBadgeLabel(g),
          }))}
          activeKey={activeGroup.key}
          onSectionChange={(key) => {
            const g = NEWSLETTER_TAB_GROUPS.find((x) => x.key === key);
            if (g) setTab(g.tabs[0]);
          }}
          ariaLabel="Newsletter section"
          secondarySections={
            activeGroup.tabs.length > 1
              ? activeGroup.tabs.filter((leafKey) => TAB_BY_KEY[leafKey]).map((leafKey) => ({
                  key: leafKey,
                  label: tabCounts[leafKey] != null
                    ? `${TAB_BY_KEY[leafKey].label} (${Number(tabCounts[leafKey]).toLocaleString()})`
                    : TAB_BY_KEY[leafKey].label,
                }))
              : []
          }
          secondaryActiveKey={tab}
          onSecondaryChange={setTab}
          navGridClassName="grid-cols-2 md:grid-cols-4"
          variant="workspace"
        />
        {/* Tab content */}
        {tab === "history" && <div className="space-y-4">
          <HistorySummary sendsData={sendsData} subscribersActive={subscribersActive} />
          <HistoryView
            sendsData={sendsData}
            sendsLoading={sendsLoading}
            sendsReads={sendsReads}
            onRefresh={() => setRefreshKey((k) => k + 1)}
          />
        </div>}
        {tab === "subscribers" && <SubscribersView mobileActionTarget={mobileActionSlot} />}
        {tab === "events" && <div className="space-y-6"><EventInboxView /><UpcomingEvents /></div>}
        {tab === "automations" && <EmailAutomationsPanelV2 />}
      </div>
    </UiSurface>
  );
}
