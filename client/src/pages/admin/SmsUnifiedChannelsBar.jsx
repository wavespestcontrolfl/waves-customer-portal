// Unified SMS channel switcher + incoming Portal & Messenger strip (owner 2026-12-19).
// Keeps SmsTab's phone-keyed SMS composer & polling untouched while surfacing incoming
// Portal requests/messages/chats (admin-only) and Facebook Messenger threads inside SMS.
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, UiSurface } from "../../components/ui";
import { formatETDateTime } from "../../lib/timezone";
import {
  CHANNEL_SUMMARIES, fetchPortalInbox, fetchUnansweredMessengerPreview,
  hashForSmsChannel, parseInitialSmsHash, PORTAL_KIND_LABEL,
  portalItemCustomerName, portalItemSnippet,
} from "../../lib/unified-inbox-channels";

const MAX_INCOMING_PREVIEW = 8;
const channelLabel = (base, count) => (count > 0 ? `${base} (${count})` : base);
const toTimestamp = (value) => { const ms = new Date(value).getTime(); return Number.isFinite(ms) ? ms : 0; };
function formatWhen(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : formatETDateTime(d, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function IncomingRow({ row, onOpen }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={row.testId}
      className="w-full text-left px-3.5 py-3 border-b border-zinc-200 last:border-b-0 flex items-start justify-between gap-3 cursor-pointer hover:bg-zinc-50 transition-colors min-h-[44px]"
    >
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-14 font-semibold text-ink-primary break-words min-w-0">{row.name}</span>
          <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-14 font-medium shrink-0 ${row.badgeClass}`}>
            {row.badgeText}
          </span>
          {row.unread > 0 && <Badge tone="neutral">{row.unread} new</Badge>}
        </div>
        {row.snippet && <div className="text-14 text-ink-secondary line-clamp-2 break-words">{row.snippet}</div>}
      </div>
      <div className="shrink-0 flex flex-col items-end gap-1">
        <span className="text-14 text-ink-tertiary whitespace-nowrap">{formatWhen(row.when)}</span>
        <span className="text-14 font-medium waves-heading">Reply</span>
      </div>
    </button>
  );
}

function buildIncomingRows(portalItems, messengerThreads) {
  const portalRows = portalItems.map((item) => ({
    channel: "portal",
    key: `portal:${item.kind}:${item.id}`,
    testId: `unified-portal-row-${item.kind}-${item.id}`,
    ts: toTimestamp(item.createdAt),
    when: item.createdAt,
    name: portalItemCustomerName(item.customer),
    badgeText: `Portal · ${PORTAL_KIND_LABEL[item.kind] || "Message"}`,
    badgeClass: "waves-tint-warn border",
    unread: 0,
    snippet: portalItemSnippet(item),
    target: item,
  }));
  const messengerRows = messengerThreads.map((t) => ({
    channel: "messenger",
    key: `messenger:${t.id}`,
    testId: `unified-messenger-row-${t.id}`,
    ts: toTimestamp(t.lastMessageAt),
    when: t.lastMessageAt,
    name: t.name,
    badgeText: "Messenger",
    badgeClass: "waves-pill-selected",
    unread: t.unread || 0,
    snippet: t.snippet || "",
    target: t.id,
  }));
  return [...portalRows, ...messengerRows].sort((a, b) => b.ts - a.ts);
}

function useIncomingChannels({ active, channel, isAdminRole, portalCount, messengerCount, refreshTick }) {
  const [portalItems, setPortalItems] = useState([]);
  const [messengerThreads, setMessengerThreads] = useState([]);
  const [messengerTotal, setMessengerTotal] = useState(0);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!active || channel !== "all") return undefined;
    let alive = true;
    const seq = ++seqRef.current;
    const isCurrent = () => alive && seq === seqRef.current;

    if (isAdminRole && portalCount > 0) {
      // Unfinished-booking alerts stay in notifications/Quotes, not mixed into SMS chats.
      fetchPortalInbox()
        .then((d) => isCurrent() && setPortalItems((Array.isArray(d?.items) ? d.items : []).filter((i) => i.kind !== "booking")))
        .catch(() => isCurrent() && setPortalItems([]));
    } else {
      setPortalItems([]);
    }

    if (messengerCount > 0) {
      fetchUnansweredMessengerPreview(MAX_INCOMING_PREVIEW, isCurrent)
        .then((r) => { if (r && isCurrent()) { setMessengerThreads(r.threads); setMessengerTotal(r.total); } })
        .catch(() => { if (isCurrent()) { setMessengerThreads([]); setMessengerTotal(0); } });
    } else {
      setMessengerThreads([]);
      setMessengerTotal(0);
    }

    return () => { alive = false; };
  }, [active, channel, isAdminRole, portalCount, messengerCount, refreshTick]);

  const sorted = useMemo(() => buildIncomingRows(portalItems, messengerThreads), [portalItems, messengerThreads]);
  return { items: sorted.slice(0, MAX_INCOMING_PREVIEW), total: portalItems.length + Math.max(messengerThreads.length, messengerTotal) };
}

function useChannelCounts(isAdminRole, fetchJson) {
  const [counts, setCounts] = useState({});
  const seqRef = useRef({});
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const countSetters = useMemo(() => Object.fromEntries(CHANNEL_SUMMARIES.map(({ key }) => [
    key, (n) => {
      seqRef.current[key] = (seqRef.current[key] || 0) + 1;
      setCounts((prev) => (prev[key] === n ? prev : { ...prev, [key]: n }));
    },
  ])), []);

  const refreshCounts = useCallback(() => {
    CHANNEL_SUMMARIES.filter(({ adminOnly }) => isAdminRole || !adminOnly).forEach(async ({ key, summary, countField }) => {
      const seq = (seqRef.current[key] || 0) + 1;
      seqRef.current[key] = seq;
      try {
        const answer = await fetchJson(summary);
        if (mountedRef.current && seqRef.current[key] === seq) {
          const n = Number(answer?.[countField]) || 0;
          setCounts((prev) => (prev[key] === n ? prev : { ...prev, [key]: n }));
        }
      } catch { /* no count when summary cannot be read */ }
    });
  }, [isAdminRole, fetchJson]);

  useEffect(() => { refreshCounts(); }, [refreshCounts]);
  return { counts, countSetters, refreshCounts };
}

export function useUnifiedSmsChannels({ isAdminRole, activeTab, location, navigate, fetchJson }) {
  const initial = useMemo(() => parseInitialSmsHash(location.hash, isAdminRole), []);
  const [smsChannel, setSmsChannel] = useState(initial.channel);
  const [portalFocusKey, setPortalFocusKey] = useState("");
  const [messengerThreadId, setMessengerThreadId] = useState(initial.messengerThread);
  const [refreshTick, setRefreshTick] = useState(0);
  const { counts, countSetters, refreshCounts } = useChannelCounts(isAdminRole, fetchJson);

  const bumpRefresh = useCallback(() => { refreshCounts(); setRefreshTick((n) => n + 1); }, [refreshCounts]);
  const goHash = useCallback((hash) => navigate({ pathname: location.pathname, search: location.search, hash }), [location.pathname, location.search, navigate]);

  useEffect(() => {
    if (activeTab !== "sms") return undefined;
    const tick = () => { if (document.visibilityState === "visible") bumpRefresh(); };
    const timer = setInterval(tick, 60 * 1000);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [activeTab, bumpRefresh]);

  const selectChannel = useCallback((next) => {
    if (!isAdminRole && next === "portal") return;
    setSmsChannel(next);
    if (next !== "portal") setPortalFocusKey("");
    if (next !== "messenger") setMessengerThreadId("");
    bumpRefresh();
    goHash(hashForSmsChannel(next));
  }, [isAdminRole, bumpRefresh, goHash]);

  const openPortalItem = useCallback((item) => {
    if (!isAdminRole || !item) return;
    setPortalFocusKey(`${item.kind}:${item.id}`);
    setSmsChannel("portal");
    goHash("#tab=portal");
  }, [isAdminRole, goHash]);

  const openMessengerThread = useCallback((threadId) => {
    if (!threadId) return;
    setMessengerThreadId(threadId);
    setSmsChannel("messenger");
    goHash(`#tab=messenger&thread=${encodeURIComponent(threadId)}`);
  }, [goHash]);

  const syncFromParsedHash = useCallback((parsed) => {
    if (!parsed?.smsChannel) return;
    setSmsChannel(parsed.smsChannel);
    if (parsed.smsChannel !== "portal") setPortalFocusKey("");
    setMessengerThreadId(parsed.smsChannel === "messenger" ? (parsed.messengerThread || "") : "");
  }, []);

  const resetToAll = useCallback(() => { setSmsChannel("all"); setPortalFocusKey(""); setMessengerThreadId(""); }, []);
  const effectiveChannel = !isAdminRole && smsChannel === "portal" ? "all" : smsChannel;
  const smsPaneActive = activeTab === "sms" && (effectiveChannel === "all" || effectiveChannel === "sms");
  return {
    effectiveChannel, smsPaneActive, portalFocusKey, messengerThreadId, refreshTick, counts, countSetters,
    refreshCounts, bumpRefresh, selectChannel, openPortalItem, openMessengerThread, syncFromParsedHash, resetToAll,
  };
}

export function ChannelIntroBar({ text, onBack = null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="m-0 text-14 text-ink-secondary">{text}</p>
      {onBack && <Button type="button" density="comfortable" variant="secondary" onClick={onBack}>Back to all messages</Button>}
    </div>
  );
}

export function SmsUnifiedChannelPanel({ active, isAdminRole, unified, routeHash, PortalInboxTab, MessengerTab }) {
  if (!active) return null;
  if (unified.effectiveChannel === "portal" && isAdminRole) {
    return (
      <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading portal inbox…</div>}>
        <PortalInboxTab key={unified.portalFocusKey || "portal-channel"} initialReplyKey={unified.portalFocusKey} onBack={() => unified.selectChannel("all")} onCount={unified.countSetters.portal} onMutate={unified.bumpRefresh} />
      </Suspense>
    );
  }
  if (unified.effectiveChannel === "messenger") {
    return (
      <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading Messenger…</div>}>
        <MessengerTab key="messenger-channel" initialThreadId={unified.messengerThreadId} onBack={() => unified.selectChannel("all")} onCount={unified.countSetters.messenger} onMutate={unified.bumpRefresh} routeHash={routeHash} />
      </Suspense>
    );
  }
  return null;
}

export default function SmsUnifiedChannelsBar({ active, isAdminRole, unified }) {
  const channel = unified.effectiveChannel;
  const portalCount = isAdminRole ? Number(unified.counts?.portal) || 0 : 0;
  const messengerCount = Number(unified.counts?.messenger) || 0;
  const { items: mergedIncoming, total: totalIncoming } = useIncomingChannels({
    active, channel, isAdminRole, portalCount, messengerCount, refreshTick: unified.refreshTick,
  });
  const channels = [
    { key: "all", label: "All" },
    { key: "sms", label: "Texts" },
    ...(isAdminRole ? [{ key: "portal", label: channelLabel("Portal", portalCount) }] : []),
    { key: "messenger", label: channelLabel("Messenger", messengerCount) },
  ];
  if (!active) return null;

  return (
    <UiSurface density="comfortable" className="mb-3 space-y-3" data-testid="sms-channel-bar">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Message channel">
        {channels.map((opt) => (
          <button
            key={opt.key}
            type="button"
            aria-pressed={channel === opt.key}
            onClick={() => unified.selectChannel(opt.key)}
            className={`min-h-[44px] md:min-h-[36px] px-3.5 rounded-md text-14 transition-colors cursor-pointer ${channel === opt.key ? "waves-pill-selected" : "waves-seg-btn font-medium"}`}
          >
            {opt.label}
          </button>
        ))}
      </div>
      {channel === "all" && mergedIncoming.length > 0 && (
        <Card className="overflow-hidden" data-testid="sms-incoming-channels">
          <div className="px-3.5 py-2.5 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-2 waves-surface-tile">
            <span className="text-14 font-semibold waves-heading">Incoming · Portal &amp; Messenger ({totalIncoming})</span>
            <span className="text-14 text-ink-secondary">
              {totalIncoming > mergedIncoming.length
                ? `Showing newest ${mergedIncoming.length} of ${totalIncoming} — pick a channel above for all`
                : "Select a message to reply from here"}
            </span>
          </div>
          <div>
            {mergedIncoming.map((row) => (
              <IncomingRow
                key={row.key}
                row={row}
                onOpen={() => (row.channel === "portal" ? unified.openPortalItem(row.target) : unified.openMessengerThread(row.target))}
              />
            ))}
          </div>
        </Card>
      )}
    </UiSurface>
  );
}
