import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Flame,
  FileText,
  MessageSquare,
  Phone,
  RotateCw,
  Send,
  X,
} from "lucide-react";
import { callViaBridge } from "./CallBridgeLink";
import { Badge, Button, Card, CardBody } from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function authHeaders() {
  const token =
    typeof localStorage !== "undefined"
      ? localStorage.getItem("waves_admin_token")
      : "";
  return {
    Authorization: `Bearer ${token || ""}`,
    "Content-Type": "application/json",
  };
}

async function parseJsonOrThrow(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
  return body || {};
}

function fetchFollowUpQueue(signal) {
  return fetch(`${API_BASE}/admin/leads/followup-queue`, {
    method: "GET",
    headers: authHeaders(),
    signal,
  }).then(parseJsonOrThrow);
}

function dismissFollowUpBucketItem(leadId, bucket) {
  return fetch(`${API_BASE}/admin/leads/followup-queue/dismiss`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ leadId, bucket, reason: "handled" }),
  }).then(parseJsonOrThrow);
}

function approveWinbackBatch(leadIds) {
  return fetch(`${API_BASE}/admin/leads/followup-queue/winback/approve`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ leadIds }),
  }).then(parseJsonOrThrow);
}

function formatShortDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "America/New_York",
  });
}

function toLeadShape(item) {
  return {
    id: item.leadId,
    customer_id: item.customerId || null,
    first_name: item.firstName || "",
    last_name: item.lastName || "",
    phone: item.phone || "",
    email: item.email || "",
  };
}

function SectionHeader({ icon: Icon, title, count, subtitle }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border-default)]">
      <div className="flex items-center gap-2 min-w-0">
        <Icon size={16} className="text-[var(--waves-ocean)] shrink-0" aria-hidden />
        <h3 className="text-[15px] font-semibold text-[var(--text-primary)] m-0 break-words">{title}</h3>
        <Badge tone={count > 0 ? "accent" : "neutral"}>{count}</Badge>
      </div>
      {subtitle && <span className="text-14 text-[var(--text-secondary)] break-words">{subtitle}</span>}
    </div>
  );
}

function LeadMetaBadges({ item, extraBadges = [] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1">
      {item.tech2Priority && <Badge tone="accent">Tech #2 Pest</Badge>}
      {item.serviceLabel && <Badge tone="neutral">{item.serviceLabel}</Badge>}
      {item.city && <span className="text-14 text-[var(--text-secondary)] break-words">{item.city}</span>}
      {extraBadges}
    </div>
  );
}

function HotClicksSection({ items, onMessageLead, onOpenLead, onDismiss, busyId }) {
  return (
    <Card>
      <CardBody className="space-y-3">
        <SectionHeader
          icon={Flame}
          title="1. Hot Clicks"
          count={items.length}
          subtitle="Clicked quote or assessment link 2+ hours ago without finishing"
        />
        {items.length === 0 ? (
          <p className="text-14 text-[var(--text-secondary)] m-0">No unanswered hot clicks right now.</p>
        ) : (
          <div className="space-y-2.5">
            {items.map((item) => (
              <div
                key={item.hotClickId || item.leadId}
                data-testid={`hot-click-row-${item.leadId}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] p-3 bg-[var(--surface-primary)]"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--text-primary)] text-14 [overflow-wrap:anywhere]">{item.name}</div>
                  <LeadMetaBadges
                    item={item}
                    extraBadges={[
                      <Badge key="cta" tone="neutral">
                        Clicked {item.ctaKind === "assessment" ? "Assessment" : "Quote"} · {formatShortDate(item.clickedAt)}
                      </Badge>,
                    ]}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5 [&>button]:px-2 [&>button]:min-w-11">
                  {item.phone && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => callViaBridge(item.phone, item.name, undefined, item.customerId)}
                    >
                      <Phone size={14} className="mr-1" aria-hidden />
                      Call
                    </Button>
                  )}
                  {item.phone && onMessageLead && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => onMessageLead(toLeadShape(item), item.suggestedSms)}
                    >
                      <MessageSquare size={14} className="mr-1" aria-hidden />
                      Text
                    </Button>
                  )}
                  {onOpenLead && (
                    <Button type="button" size="sm" variant="secondary" onClick={() => onOpenLead(item.leadId)}>
                      View
                    </Button>
                  )}
                  <Button
                    type="button" size="sm" variant="secondary"
                    aria-label={`Dismiss ${item.name}`}
                    disabled={busyId === `hot_click:${item.leadId}`}
                    onClick={() => onDismiss(item.leadId, "hot_click")}
                  >
                    <X size={14} aria-hidden />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function StaleDraftsSection({ items, openEstimateSend, navigate, onRefresh, onDismiss, busyId }) {
  return (
    <Card>
      <CardBody className="space-y-3">
        <SectionHeader
          icon={FileText}
          title="2. Unsent Drafts (>24h)"
          count={items.length}
          subtitle="Draft quotes sitting unsent — drip stays active until sent"
        />
        {items.length === 0 ? (
          <p className="text-14 text-[var(--text-secondary)] m-0">No stale unsent drafts over 24 hours old.</p>
        ) : (
          <div className="space-y-2.5">
            {items.map((item) => (
              <div
                key={`${item.leadId}-${item.estimateId}`}
                data-testid={`stale-draft-row-${item.leadId}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] p-3 bg-[var(--surface-primary)]"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--text-primary)] text-14 [overflow-wrap:anywhere]">{item.name}</div>
                  <LeadMetaBadges
                    item={item}
                    extraBadges={[
                      <Badge key="price" tone={item.priced ? "accent" : "neutral"}>
                        {item.priced ? `$${item.quotedAmount.toLocaleString("en-US")}` : "Needs pricing"} · {formatShortDate(item.draftCreatedAt)}
                      </Badge>,
                    ]}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5 [&>button]:px-2 [&>button]:min-w-11">
                  {item.priced && openEstimateSend ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={async () => {
                        const res = await openEstimateSend(item.estimateId);
                        if (res && onRefresh) onRefresh();
                      }}
                    >
                      <Send size={14} className="mr-1" aria-hidden />
                      Send Quote
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => navigate(`/admin/pipeline?tab=new&editEstimateId=${encodeURIComponent(item.estimateId)}`)}
                    >
                      Open Draft
                    </Button>
                  )}
                  {item.phone && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => callViaBridge(item.phone, item.name, undefined, item.customerId)}
                    >
                      <Phone size={14} className="mr-1" aria-hidden />
                      Call
                    </Button>
                  )}
                  <Button
                    type="button" size="sm" variant="secondary"
                    aria-label={`Dismiss ${item.name}`}
                    disabled={busyId === `stale_draft:${item.leadId}`}
                    onClick={() => onDismiss(item.leadId, "stale_draft")}
                  >
                    <X size={14} aria-hidden />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function QuietCallersSection({ items, onMessageLead, onDismiss, busyId }) {
  return (
    <Card>
      <CardBody className="space-y-3">
        <SectionHeader
          icon={Phone}
          title="3. Quiet Callers & Priority Pest (2–14d)"
          count={items.length}
          subtitle="Approve-First 1-tap Call or plain Waves inquiry text (zero auto-texts)"
        />
        {items.length === 0 ? (
          <p className="text-14 text-[var(--text-secondary)] m-0">No quiet unquoted callers in the last 2–14 days.</p>
        ) : (
          <div className="space-y-2.5">
            {items.map((item) => (
              <div
                key={item.leadId}
                data-testid={`quiet-caller-row-${item.leadId}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] p-3 bg-[var(--surface-primary)]"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--text-primary)] text-14 [overflow-wrap:anywhere]">{item.name}</div>
                  <LeadMetaBadges
                    item={item}
                    extraBadges={[
                      item.phoneOnly ? <Badge key="po" tone="neutral">Phone-only</Badge> : null,
                      <span key="dt" className="text-14 text-[var(--text-secondary)]">
                        {formatShortDate(item.createdAt)}
                      </span>,
                    ].filter(Boolean)}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5 [&>button]:px-2 [&>button]:min-w-11">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => callViaBridge(item.phone, item.name, undefined, item.customerId)}
                  >
                    <Phone size={14} className="mr-1" aria-hidden />
                    Call
                  </Button>
                  {onMessageLead && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => onMessageLead(toLeadShape(item), item.suggestedSms)}
                    >
                      <MessageSquare size={14} className="mr-1" aria-hidden />
                      1-Tap Text
                    </Button>
                  )}
                  <Button
                    type="button" size="sm" variant="secondary"
                    aria-label={`Dismiss ${item.name}`}
                    disabled={busyId === `quiet_caller:${item.leadId}`}
                    onClick={() => onDismiss(item.leadId, "quiet_caller")}
                  >
                    <X size={14} aria-hidden />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function WinbackSection({
  items,
  totalPool,
  gateLive,
  selected,
  onToggle,
  onSelectAll,
  confirming,
  onRequestConfirm,
  onCancelConfirm,
  onApproveSend,
  sending,
  lastResult,
  sendError,
  onDismiss,
  busyId,
}) {
  return (
    <Card>
      <CardBody className="space-y-3">
        <SectionHeader
          icon={Send}
          title="4. Weekly 90-Day Win-Back (Approve-First)"
          count={items.length}
          subtitle={`Capped 20/week · Pest first for Tech #2${totalPool > items.length ? ` (${totalPool} eligible)` : ""}`}
        />

        {!gateLive && (
          <div role="status" className="flex items-start gap-2 rounded-lg border waves-tint-warn px-3 py-2 text-14">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden />
            <span className="break-words">Preview mode — Win-Back sending switch is OFF. Zero emails can send until enabled.</span>
          </div>
        )}

        {lastResult && (
          <div role="status" className="flex items-start gap-2 rounded-lg border waves-tint-success px-3 py-2 text-14">
            <CheckCircle2 size={16} className="shrink-0 mt-0.5" aria-hidden />
            <span className="break-words">
              Win-Back batch complete — Sent: {lastResult.sent || 0} · Skipped: {lastResult.skipped || 0} · Failed: {lastResult.failed || 0}
            </span>
          </div>
        )}

        {sendError && (
          <div role="alert" className="rounded-lg border border-alert-fg bg-alert-bg px-3 py-2 text-14 text-alert-fg break-words">
            {sendError}
          </div>
        )}

        {items.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" size="sm" variant="secondary" onClick={onSelectAll}>
              {selected.size === items.length ? "Clear selection" : `Select all (${items.length})`}
            </Button>
            {!confirming ? (
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!gateLive || selected.size === 0 || sending}
                onClick={onRequestConfirm}
              >
                <Send size={14} className="mr-1" aria-hidden />
                Send {selected.size || ""} Selected Win-Back Email{selected.size === 1 ? "" : "s"}
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-14 font-medium text-[var(--text-primary)]">
                  Send check-in email to {selected.size} lead{selected.size === 1 ? "" : "s"}?
                </span>
                <Button type="button" size="sm" variant="primary" disabled={sending} onClick={onApproveSend}>
                  {sending ? "Sending..." : "Confirm Send"}
                </Button>
                <Button type="button" size="sm" variant="secondary" disabled={sending} onClick={onCancelConfirm}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        )}

        {items.length === 0 ? (
          <p className="text-14 text-[var(--text-secondary)] m-0">No eligible 14–90 day quiet leads waiting for win-back.</p>
        ) : (
          <div className="space-y-2">
            {items.map((item) => (
              <div
                key={item.leadId}
                data-testid={`winback-row-${item.leadId}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] p-3 bg-[var(--surface-primary)]"
              >
                <label className="flex items-start gap-2.5 min-w-0 flex-1 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-1 h-4 w-4 accent-[var(--waves-ocean)] shrink-0"
                    checked={selected.has(item.leadId)}
                    onChange={() => onToggle(item.leadId)}
                    aria-label={`Select ${item.name}`}
                  />
                  <div className="min-w-0">
                    <div className="font-semibold text-[var(--text-primary)] text-14 [overflow-wrap:anywhere]">{item.name}</div>
                    <div className="text-14 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{item.email}</div>
                    <LeadMetaBadges
                      item={item}
                      extraBadges={[
                        <span key="age" className="text-14 text-[var(--text-secondary)]">
                          Lead {formatShortDate(item.createdAt)}
                        </span>,
                      ]}
                    />
                  </div>
                </label>
                <Button
                  type="button" size="sm" variant="secondary"
                  aria-label={`Dismiss ${item.name}`}
                  disabled={busyId === `winback:${item.leadId}`}
                  onClick={() => onDismiss(item.leadId, "winback")}
                >
                  <X size={14} aria-hidden />
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

export default function LeadFollowUpPanel({
  onMessageLead,
  openEstimateSend,
  navigate,
  onOpenLead,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [lastResult, setLastResult] = useState(null);
  const [sendError, setSendError] = useState(null);

  const load = useCallback((signal) => {
    setLoading(true);
    setError(null);
    return fetchFollowUpQueue(signal)
      .then((res) => {
        setData(res);
        setSelected(new Set());
        setConfirming(false);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        setError(err?.message || "Failed to load Follow-Up queue");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleDismiss = async (leadId, bucket) => {
    const key = `${bucket}:${leadId}`;
    setBusyId(key);
    try {
      await dismissFollowUpBucketItem(leadId, bucket);
      await load();
    } catch (err) {
      setError(err?.message || "Could not dismiss item");
    } finally {
      setBusyId(null);
    }
  };

  const toggleWinback = (leadId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(leadId)) next.delete(leadId);
      else next.add(leadId);
      return next;
    });
  };

  const toggleSelectAllWinback = () => {
    const list = data?.winback || [];
    if (selected.size === list.length) setSelected(new Set());
    else setSelected(new Set(list.map((i) => i.leadId)));
  };

  const handleApproveWinback = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    setSending(true);
    setSendError(null);
    setLastResult(null);
    try {
      const res = await approveWinbackBatch(ids);
      setLastResult(res);
      setConfirming(false);
      await load();
    } catch (err) {
      setSendError(err?.message || "Win-Back send failed");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="lead-followup-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold text-[var(--waves-navy)] m-0">Daily Lead Follow-Up</h2>
          <p className="text-14 text-[var(--text-secondary)] m-0 break-words">
            Ranked top-to-bottom · Pest leads prioritized first for Tech #2
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 [&>button]:px-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => navigate(data?.secondLookPath || "/admin/pipeline?tab=estimates&secondLook=1")}
          >
            Expired Quotes (Second-Look)
            <ExternalLink size={14} className="ml-1" aria-hidden />
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={loading} onClick={() => load()}>
            <RotateCw size={14} className={`mr-1 ${loading ? "animate-spin" : ""}`} aria-hidden />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-alert-fg bg-alert-bg px-3 py-2 text-14 text-alert-fg break-words">
          {error}
        </div>
      )}

      {loading && !data ? (
        <Card>
          <CardBody>
            <p className="text-14 text-[var(--text-secondary)] m-0">Loading Follow-Up queue…</p>
          </CardBody>
        </Card>
      ) : (
        <>
          <HotClicksSection
            items={data?.hotClicks || []}
            onMessageLead={onMessageLead}
            onOpenLead={onOpenLead}
            onDismiss={handleDismiss}
            busyId={busyId}
          />
          <StaleDraftsSection
            items={data?.staleDrafts || []}
            openEstimateSend={openEstimateSend}
            navigate={navigate}
            onRefresh={() => load()}
            onDismiss={handleDismiss}
            busyId={busyId}
          />
          <QuietCallersSection
            items={data?.quietCallers || []}
            onMessageLead={onMessageLead}
            onDismiss={handleDismiss}
            busyId={busyId}
          />
          <WinbackSection
            items={data?.winback || []}
            totalPool={data?.counts?.winbackTotalPool || 0}
            gateLive={data?.winbackGateLive === true}
            selected={selected}
            onToggle={toggleWinback}
            onSelectAll={toggleSelectAllWinback}
            confirming={confirming}
            onRequestConfirm={() => setConfirming(true)}
            onCancelConfirm={() => setConfirming(false)}
            onApproveSend={handleApproveWinback}
            sending={sending}
            lastResult={lastResult}
            sendError={sendError}
            onDismiss={handleDismiss}
            busyId={busyId}
          />
        </>
      )}
    </div>
  );
}
