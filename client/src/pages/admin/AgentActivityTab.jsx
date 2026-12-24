// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Badge, Button, Card, SearchInput, UiSurface, buttonStyles, cn, useUiDensity } from "../../components/ui";
import { readRunSearch, runMatches } from "./agents/runSearch";
import { adminFetch } from "../../utils/admin-fetch";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { etDateString, formatETDate, formatETTime } from "../../lib/timezone";

// Agents → Activity: one timeline of agent runs, parked drafts and cron
// jobs, from GET /admin/agents/activity (server/services/agent-activity.js).
// Read-only in this PR; the Review affordance links to the surface that owns
// the decision. Dark behind GATE_AGENT_ACTIVITY — the endpoint answers
// { available: false } and this tab explains itself instead of rendering.

// Status → badge tone + label. Only failed / blocked use alert-fg (genuine
// alerts).
const STATUS_META = {
  running: { label: "Running", tone: "accent" },
  awaiting_review: { label: "Awaiting review", tone: "warn" },
  blocked: { label: "Blocked", tone: "alert" },
  failed: { label: "Failed", tone: "alert" },
  completed: { label: "Completed", tone: "neutral" },
  skipped: { label: "Skipped", tone: "neutral" },
};

// Wall-clock in Eastern (client/src/lib/timezone.js), never the browser zone.
function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return formatETTime(d);
}

// Day label only when the event is not ET-today.
function fmtDay(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (etDateString(d) === etDateString()) return "";
  return formatETDate(d, { month: "short", day: "numeric" });
}

function fmtMs(ms) {
  if (ms == null) return null;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 60000)}m`;
}

// Digest bodies are the email's text: their URLs (absolute, or portal
// routes written as /admin/…) must stay followable now that the email is
// suppressed. Only http(s) and /admin paths become links; nothing is
// rendered as HTML.
const LINK_RE = /(https?:\/\/[^\s<>"')\]]+|(?<![\w/])\/admin\/[^\s<>"')\]]*)/g;
function linkify(text) {
  const out = [];
  let last = 0;
  let key = 0;
  for (const m of String(text).matchAll(LINK_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const href = m[0];
    const external = /^https?:/i.test(href) && !/^https?:\/\/(portal\.)?wavespestcontrol\.com\/admin\//i.test(href);
    out.push(
      external ? (
        <a key={key++} href={href} target="_blank" rel="noreferrer" className="underline text-zinc-900 break-all">
          {href}
        </a>
      ) : (
        <Link key={key++} to={href.replace(/^https?:\/\/[^/]+/i, "")} className="underline text-zinc-900 break-all">
          {href}
        </Link>
      ),
    );
    last = m.index + href.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function StepRow({ step }) {
  const glyph = { done: "✓", blocked: "!", running: "…" }[step.status] || "○";
  const blocked = step.status === "blocked";
  const pending = step.status === "not_started";
  return (
    <li className="flex items-start gap-2 text-14">
      <span aria-hidden className={cn("w-4 flex-shrink-0 text-center u-nums", blocked ? "text-alert-fg" : pending ? "text-ink-disabled" : "text-zinc-900")}>
        {glyph}
      </span>
      <span className="min-w-0 flex-1">
        <span className={pending ? "text-ink-tertiary" : "text-zinc-900"}>{step.label}</span>
        {step.detail && <span className={cn("block", blocked ? "text-alert-fg" : "text-ink-secondary")}>{step.detail}</span>}
      </span>
      {step.ms != null && <span className="u-nums text-ink-secondary">{fmtMs(step.ms)}</span>}
    </li>
  );
}

// An ACT digest is "awaiting review" until its bell row is read; following
// Review from here is that read, so the row clears on the next refresh.
async function markDigestRead(item) {
  if (item.kind !== "digest" || !item.notificationId) return;
  try {
    await adminFetch(`/admin/notifications/${item.notificationId}/read`, { method: "PUT" });
  } catch {
    // best effort — the destination still opens
  }
}

// Review: the owner owes a decision. A digest of any status keeps its link
// too (a FIX: digest's remediation page) — its email was suppressed, so this
// row is the only way to reach it. Done: Review/Open only marks the row read,
// and read is not done — an ACT/REVIEW (or FIX) digest stays pinned here until
// a person closes it. The server sends `version` only for a row that can
// still be marked done.
function RowActions({ item, onReview, onDone, doneBusy }) {
  const density = useUiDensity();
  const needsAction = !!item.link && (item.status === "awaiting_review" || item.kind === "digest");
  const canDone = item.kind === "digest" && !!item.notificationId && !!item.version;
  if (!needsAction && !canDone) return null;
  return (
    <div className="flex gap-2 px-4 pb-3 md:justify-end">
      {canDone && (
        <Button className="flex-1 md:flex-none" onClick={() => onDone?.(item)} disabled={doneBusy}>
          Done
        </Button>
      )}
      {needsAction && (
        <Link to={item.link} onClick={() => onReview?.(item)} className={buttonStyles({ density, className: "flex-1 no-underline md:flex-none" })}>
          {item.status === "awaiting_review" ? "Review" : "Open"}
        </Link>
      )}
    </div>
  );
}

function RowDetail({ item }) {
  const alert = ["failed", "blocked"].includes(item.status);
  return (
    <div className="mt-3 flex flex-col gap-2">
      {item.detail && (
        <div className={cn("text-14 whitespace-pre-wrap break-words", alert ? "text-alert-fg" : "text-ink-secondary")}>
          {item.kind === "digest" ? linkify(item.detail) : item.detail}
        </div>
      )}
      {item.steps?.length > 0 && (
        <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
          {item.steps.map((step) => (
            <StepRow key={step.key} step={step} />
          ))}
        </ol>
      )}
    </div>
  );
}

function metaLine(item) {
  const at = item.eventAt || item.startedAt;
  return [
    [fmtDay(at), fmtTime(at)].filter(Boolean).join(" "),
    item.agent,
    item.subtitle,
    item.resolution,
    // A one-step item's count only repeats its status badge.
    item.stepsTotal > 1 ? `${item.stepsDone} of ${item.stepsTotal} steps` : null,
    item.durationMs != null ? fmtMs(item.durationMs) : null,
  ].filter(Boolean).join(" · ");
}

function ActivityRow({ item, onReview, onDone, doneBusy, focused }) {
  const [open, setOpen] = useState(() => !!focused);
  const rowRef = useRef(null);
  // The bell's ops_digest rows deep-link here with &focus=<notification id>
  // (client/src/components/NotificationBell.jsx) when their own link is
  // this shared feed — open and scroll to the exact row rather than landing
  // on the top of a long list.
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focused]);
  // A done digest (a person's, or its condition cleared) reads "Done" and
  // carries its one-line resolution.
  const meta = item.doneAt ? { label: "Done", tone: "neutral" } : STATUS_META[item.status] || STATUS_META.completed;
  const expandable = item.steps?.length > 0 || item.detail;
  return (
    <li ref={rowRef} className={cn("border-t border-hairline border-zinc-200 first:border-t-0", focused && "bg-surface-hover")}>
      <div className="flex items-start gap-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-16 font-semibold text-zinc-900">{item.title}</span>
            <Badge tone={meta.tone}>{meta.label}</Badge>
          </div>
          <div className="mt-0.5 text-14 text-ink-secondary">{metaLine(item)}</div>
          {open && <RowDetail item={item} />}
        </div>
        {expandable && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={open ? "Collapse" : "Expand"}
            className="inline-flex h-11 w-11 flex-shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-surface-hover u-focus-ring"
          >
            {open ? <ChevronUp size={18} strokeWidth={2} /> : <ChevronDown size={18} strokeWidth={2} />}
          </button>
        )}
      </div>
      <RowActions item={item} onReview={onReview} onDone={onDone} doneBusy={doneBusy} />
    </li>
  );
}

// The feed read plus Done. Only the latest request may write state: two
// quick window changes can resolve out of order and the 24h rows would
// overwrite the 7d view.
function useActivityFeed(hours, focusParam) {
  const [read, setRead] = useState(null); // { hours, feed }
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const requestRef = useRef(0);
  // Done: the id being closed (disables its button) and a short inline note
  // after a stale or failed Done.
  const [doneBusyId, setDoneBusyId] = useState(null);
  const [doneNote, setDoneNote] = useState(null);

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    const isCurrent = () => requestId === requestRef.current;
    setLoading(true);
    setError(null);
    try {
      // Pass ?focus= through so the server can load that ONE row even when
      // it's read and older than the window (server/routes/admin-agents.js
      // -> agent-activity.js's loadDigestRows) — otherwise the bell's deep
      // link can point at a row this fetch would never otherwise return.
      const focusQuery = focusParam ? `&focus=${encodeURIComponent(focusParam)}` : "";
      const next = await adminFetch(`/admin/agents/activity?hours=${hours}${focusQuery}`);
      if (isCurrent()) setRead({ hours, feed: next });
    } catch (e) {
      if (isCurrent()) setError(e?.message || "Failed to load activity");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [hours, focusParam]);

  useEffect(() => {
    load();
  }, [load]);
  useVisiblePageRefresh(load, { intervalMs: 30_000, enabled: !loading });

  // Done sends the content version the feed served, so a row rewritten in
  // place since it was loaded answers 409 instead of being closed unseen.
  const markDone = useCallback(async (item) => {
    if (!item?.notificationId || !item?.version) return;
    setDoneBusyId(item.id);
    setDoneNote(null);
    try {
      await adminFetch(`/admin/notifications/${item.notificationId}/done`, { method: "PUT", body: JSON.stringify({ version: item.version }) });
    } catch (e) {
      setDoneNote(e?.status === 409 ? "That item changed — the feed was refreshed." : "Could not mark that done — try again.");
    } finally {
      setDoneBusyId(null);
    }
    await load();
  }, [load]);

  return { feed: read?.hours === hours ? read.feed : null, loading, error, load, markDone, doneBusyId, doneNote };
}

const NEEDS_ATTENTION = ["failed", "blocked", "awaiting_review"];

// What needs a person first, then what is going, then the rest. A search for a status or a name is one list.
function groupRuns(runs, ask) {
  if (ask.statuses.length || ask.words.length) return [["Results", runs]];
  const attention = runs.filter((r) => NEEDS_ATTENTION.includes(r.status));
  const running = runs.filter((r) => r.status === "running");
  const finished = runs.filter((r) => r.status !== "running" && !NEEDS_ATTENTION.includes(r.status));
  return [["Needs attention", attention], ["Running", running], ["Finished", finished]].filter(([, list]) => list.length > 0);
}

function RunGroup({ title, runs, rowProps, focusTarget }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="m-0 text-16 font-semibold text-zinc-900">{title}</h2>
        <span className="text-14 text-ink-secondary u-nums">{runs.length}</span>
      </div>
      <Card className="overflow-hidden">
        <ol className="m-0 list-none p-0">
          {runs.map((item) => (
            <ActivityRow key={item.id} item={item} {...rowProps} doneBusy={rowProps.doneBusyId === item.id} focused={focusTarget != null && item.id === focusTarget} />
          ))}
        </ol>
      </Card>
    </section>
  );
}

// `feed` is null until the period asked for has loaded, so runs never sit under another period's label.
function Runs({ feed, loading, ask, rowProps, focusTarget }) {
  if (!feed) return loading ? <div className="py-6 text-14 text-ink-secondary" role="status">Loading…</div> : null;
  if (feed.available === false) {
    return (
      <Card className="p-5 text-14 text-ink-secondary">
        The Activity feed is not enabled on this deployment. Set <code>GATE_AGENT_ACTIVITY=true</code> to turn it on.
      </Card>
    );
  }
  const runs = feed.items.filter((item) => runMatches(item, ask));
  return (
    <>
      <p className="m-0 text-14 text-ink-secondary">
        {ask.label}
        {feed.summary?.healthyJobs > 0 && <> · <span className="u-nums">{feed.summary.healthyJobs}</span> scheduled jobs healthy</>}
      </p>
      {runs.length === 0 && <p className="m-0 text-14 text-ink-secondary">{ask.statuses.length || ask.words.length ? "Nothing matches." : "No runs."}</p>}
      {runs.length > 0 && groupRuns(runs, ask).map(([title, list]) => <RunGroup key={title} title={title} runs={list} rowProps={rowProps} focusTarget={focusTarget} />)}
    </>
  );
}

export default function AgentActivityTab() {
  // One search box for status, period and name (agents/runSearch.js).
  const [query, setQuery] = useState("");
  const ask = useMemo(() => readRunSearch(query), [query]);
  // ?focus=<notification id> — the bell's deep link into this feed (a
  // digest item's id is `digest:<that same id>` — see digestItem in
  // services/agent-activity.js).
  const [searchParams] = useSearchParams();
  const focusParam = searchParams.get("focus");
  const { feed, loading, error, load, markDone, doneBusyId, doneNote } = useActivityFeed(ask.hours, focusParam);

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-4 pb-6">
      <SearchInput value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search runs" />
      {doneNote && <div className="text-14 text-ink-secondary" role="status">{doneNote}</div>}
      {error && (
        <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
          <span>{error}</span>
          <Button onClick={load} disabled={loading}>
            {loading ? "Retrying…" : "Retry"}
          </Button>
        </div>
      )}
      {feed?.unavailableSources?.length > 0 && (
        <div className="text-14 text-alert-fg" role="alert">
          Not migrated on this deployment, so not shown: {feed.unavailableSources.join(", ")}.
        </div>
      )}
      <Runs feed={feed} loading={loading} ask={ask} rowProps={{ onReview: markDigestRead, onDone: markDone, doneBusyId }} focusTarget={focusParam ? `digest:${focusParam}` : null} />
    </UiSurface>
  );
}
