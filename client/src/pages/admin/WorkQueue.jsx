// Read-only admin triage queue: unresolved SMS, active lead follow-ups,
// and recent missed inbound calls (kept distinct from confirmed open work).
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, MessageSquare, PhoneMissed, RefreshCw, UserCheck } from "lucide-react";
import { Badge, Button, Card } from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { etDateString, formatETDateTime } from "../../lib/timezone";
import { isReallyMissed } from "./callClassification";

const PREVIEW = 3;
const SMS_ALL = "/admin/communications?needsResponse=true#tab=sms";
const CALLS_ALL = "/admin/communications#tab=calls";
const LEADS_ALL = "/admin/pipeline?tab=leads&leadsTab=followup";
const IDLE = { status: "loading", items: [], total: 0, hasMore: false, error: "" };
const BUCKETS = [["hotClicks", "Hot click"], ["staleDrafts", "Stale draft"], ["quietCallers", "Quiet caller"]];
const cleanId = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
const smsHref = (m) => (cleanId(m?.twilioSid) ? `/admin/communications?message=${encodeURIComponent(cleanId(m.twilioSid))}#tab=sms` : SMS_ALL);
const callHref = (c) => (cleanId(c?.id) ? `/admin/communications#tab=calls&call=${encodeURIComponent(cleanId(c.id))}` : CALLS_ALL);
const leadHref = (l) => (cleanId(l?.leadId) ? `/admin/pipeline?tab=leads&lead=${encodeURIComponent(cleanId(l.leadId))}` : LEADS_ALL);
function fmtWhen(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  const time = new Date(value);
  return formatETDateTime(time, etDateString(time) === etDateString()
    ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" });
}
const errText = (err, fallback) => (isRateLimitError(err) ? "Rate limited — try again in a few seconds." : err?.message || fallback);

function rows(value) {
  if (!Array.isArray(value)) throw new Error("This list is unavailable.");
  return value;
}

const FEEDS = {
  sms: {
    // excludeHandled: a conversation marked Done on the phone is not open work here either.
    load: (signal) => adminFetch("/admin/communications/log?needsResponse=true&excludeHandled=true&limit=25", { signal }),
    fallbackErr: "Could not load unresolved texts.",
    parse: (d) => {
      const page = rows(d?.messages);
      const items = page.filter((m) => m?.responseNeedsResponse === true);
      // The server lists every waiting text before any history, so a page that reached history has them all.
      return { items, total: items.length, hasMore: Boolean(d?.hasMore) && items.length === page.length };
    },
  },
  leads: {
    load: (signal) => adminFetch("/admin/leads/followup-queue", { signal }),
    fallbackErr: "Could not load lead follow-ups.",
    parse: (d) => {
      const items = BUCKETS.flatMap(([k, label]) => rows(d?.[k]).map((x) => ({ ...x, _bucketLabel: label })));
      return { items, total: items.length, hasMore: false };
    },
  },
  calls: {
    load: (signal) => adminFetch("/ai/admin/calls?days=7&limit=50&include_month=0", { signal }),
    fallbackErr: "Could not load missed calls.",
    parse: (d) => {
      const all = rows(d?.calls);
      const items = all.filter((c) => c?.direction === "inbound" && isReallyMissed(c));
      return { items, total: items.length, hasMore: all.length >= 50 };
    },
  },
};

function QueueRow({ to, primary, badge, secondary, when }) {
  return (
    <li>
      <Link to={to} state={{ fromWorkQueue: true }} className="flex min-h-[48px] items-center justify-between gap-3 px-3 py-2.5 text-14 text-ink-primary no-underline transition-colors hover:bg-zinc-50 u-focus-ring md:px-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium text-ink-primary">{primary}</span>
            {badge && <Badge tone="neutral" className="text-14">{badge}</Badge>}
          </div>
          <div className="truncate text-14 text-ink-secondary">{secondary}</div>
        </div>
        {when && <span className="shrink-0 text-14 text-ink-tertiary">{when}</span>}
      </Link>
    </li>
  );
}

function QueueGroup({ icon: Icon, title, subtitle, state, emptyText, viewAllTo, viewAllLabel, renderRow, onRetry }) {
  const preview = state.items.slice(0, PREVIEW);
  const countLabel = state.status === "ready" ? `${state.total}${state.hasMore ? "+" : ""}` : "—";
  const trimmed = state.status === "ready" && (state.total > preview.length || state.hasMore);
  return (
    <Card className="min-w-0 overflow-hidden bg-white">
      <div className="flex flex-wrap items-center justify-between gap-1 bg-[var(--waves-ice)] px-3 py-1 md:px-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="flex shrink-0 items-center justify-center text-[var(--waves-ocean)]" aria-hidden="true">
            <Icon size={16} strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 text-16 font-semibold text-[var(--waves-navy)]">{title}</h3>
              <Badge tone="neutral" className="text-14">{countLabel}</Badge>
            </div>
          </div>
        </div>
        <Link to={viewAllTo} className="inline-flex min-h-[44px] items-center gap-1 text-14 font-medium text-[var(--waves-ocean)] no-underline u-focus-ring">
          {viewAllLabel}<ChevronRight size={15} aria-hidden="true" />
        </Link>
      </div>
      {subtitle && <p className="m-0 px-3 py-2 text-14 text-ink-secondary">{subtitle}</p>}
      {state.status === "loading" && <div role="status" aria-live="polite" className="border-t border-hairline border-zinc-200 px-3 py-4 text-14 text-ink-secondary md:px-4">Loading {title.toLowerCase()}…</div>}
      {state.status === "error" && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline border-zinc-200 px-3 py-3 text-14 text-alert-fg md:px-4">
          <span className="min-w-0 break-words">{state.error}</span>
          <Button size="sm" variant="ghost" onClick={onRetry} className="min-h-[44px] text-14 md:min-h-0">Retry</Button>
        </div>
      )}
      {state.status === "ready" && preview.length === 0 && <div className="border-t border-hairline border-zinc-200 px-3 py-4 text-14 text-ink-secondary md:px-4">{state.hasMore ? "No matches in the latest results. Check the full list for more." : emptyText}</div>}
      {state.status === "ready" && preview.length > 0 && (
        <>
          <ul className="m-0 list-none divide-y divide-zinc-200 border-t border-hairline border-zinc-200 p-0">{preview.map(renderRow)}</ul>
          {trimmed && (
            <div className="border-t border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-ink-secondary md:px-4">
              Showing {preview.length} of {state.total}{state.hasMore ? "+" : ""}.
            </div>
          )}
        </>
      )}
    </Card>
  );
}

export default function WorkQueue() {
  const [feeds, setFeeds] = useState({ sms: IDLE, leads: IDLE, calls: IDLE });
  const seqRef = useRef({ sms: 0, leads: 0, calls: 0 });
  const abortRef = useRef({});

  const loadFeed = useCallback((key) => {
    abortRef.current[key]?.abort();
    const controller = new AbortController();
    abortRef.current[key] = controller;
    const seq = ++seqRef.current[key];
    const { signal } = controller;
    const { load, fallbackErr, parse } = FEEDS[key];
    setFeeds((prev) => ({ ...prev, [key]: IDLE }));
    load(signal)
      .then((data) => {
        if (seq !== seqRef.current[key] || signal.aborted) return;
        const result = parse(data);
        setFeeds((prev) => ({ ...prev, [key]: { status: "ready", ...result, error: "" } }));
      })
      .catch((err) => { if (seq === seqRef.current[key] && !signal.aborted && err?.name !== "AbortError") setFeeds((prev) => ({ ...prev, [key]: { status: "error", items: [], total: 0, hasMore: false, error: errText(err, fallbackErr) } })); });
  }, []);

  const loadAll = useCallback(() => { loadFeed("sms"); loadFeed("leads"); loadFeed("calls"); }, [loadFeed]);

  useEffect(() => {
    loadAll();
    return () => { for (const k of Object.keys(FEEDS)) { seqRef.current[k] += 1; abortRef.current[k]?.abort(); } };
  }, [loadAll]);

  const refreshing = Object.values(feeds).some((f) => f.status === "loading");

  return (
    <div className="min-w-0 max-w-full space-y-5 overflow-x-hidden pb-6">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <h2 className="m-0 text-16 font-semibold text-[var(--waves-navy)]">Work queue</h2>
        </div>
        <Link className="u-focus-ring order-last flex w-full min-h-11 items-center justify-between gap-1 rounded-md bg-[var(--waves-ice)] px-3 text-14 font-medium text-[var(--waves-navy)] no-underline hover:underline md:order-none md:ml-auto md:w-auto" to="/admin/pipeline?tab=estimates&filter=awaiting_approval">
          Quotes awaiting approval <ChevronRight size={16} aria-hidden="true" />
        </Link>
        <Button size="sm" variant="secondary" onClick={loadAll} className="min-h-[44px] gap-1.5 text-14 md:min-h-0">
          <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />Refresh
        </Button>
      </div>
      <section aria-label="Confirmed open work" className="space-y-2">
        <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
          <QueueGroup icon={MessageSquare} title="Needs a reply" state={feeds.sms} emptyText="No unresolved texts right now." viewAllTo={SMS_ALL} viewAllLabel="View texts" onRetry={() => loadFeed("sms")}
            renderRow={(m) => <QueueRow key={m.id || m.twilioSid} to={smsHref(m)} primary={m.customerName || m.from || "Unknown sender"} secondary={(m.body || "").trim() || (m.media?.length ? "Media attachment" : "No text")} when={fmtWhen(m.createdAt)} />} />
          <QueueGroup icon={UserCheck} title="Lead follow-ups" state={feeds.leads} emptyText="No lead follow-ups waiting right now." viewAllTo={LEADS_ALL} viewAllLabel="View leads" onRetry={() => loadFeed("leads")}
            renderRow={(x) => <QueueRow key={`${x.bucket || x._bucketLabel}-${x.hotClickId || x.leadId || x.estimateId}`} to={leadHref(x)} primary={x.name || "Lead"} badge={x._bucketLabel} secondary={[x.serviceLabel, x.city].filter(Boolean).join(" · ") || "Open lead"} when={fmtWhen(x.sortAt || x.clickedAt || x.draftCreatedAt || x.createdAt)} />} />
        </div>
      </section>
      <section aria-label="Missed calls for review" className="space-y-2">
        <QueueGroup icon={PhoneMissed} title="Missed calls" subtitle="Last 7 days. Staff may have returned these calls." state={feeds.calls} emptyText="No missed calls in recent activity." viewAllTo={CALLS_ALL} viewAllLabel="All calls" onRetry={() => loadFeed("calls")}
          renderRow={(c) => <QueueRow key={c.id} to={callHref(c)} primary={[c.first_name, c.last_name].filter(Boolean).join(" ").trim() || c.from_phone || "Unknown caller"} secondary="Missed inbound call" when={fmtWhen(c.created_at)} />} />
      </section>
    </div>
  );
}
