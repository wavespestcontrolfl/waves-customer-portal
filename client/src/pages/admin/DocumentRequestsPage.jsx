// admin-ui-standard: v1
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Bell,
  Link2,
  Mail,
  MessageSquare,
  PenLine,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  SearchInput,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  UiSurface,
  cn,
} from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { adminFetch as rawAdminFetch } from "../../lib/adminFetch";
import { thirdPartyRoleLabel } from "./contractSendFields";
import { requestReason } from "../../lib/requestReason";

const STATUS_TABS = [
  { key: "open", label: "Open" },
  { key: "viewed", label: "Viewed" },
  { key: "signed", label: "Signed" },
  { key: "expired", label: "Expired" },
  { key: "cancelled", label: "Cancelled" },
  { key: "all", label: "All" },
];

const PAGE_SIZE = 100;

function api(path, options = {}) {
  return rawAdminFetch(path, options).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(requestReason(body.error || body.reason, res.status, options?.method));
    return body;
  });
}

function fmtDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
}

function customerName(request) {
  return request?.customer?.name || request?.recipientName || "Customer";
}

function statusTone(status) {
  if (status === "signed") return "strong";
  if (status === "expired" || status === "cancelled" || status === "voided") return "alert";
  return "neutral";
}

function statusLabel(status) {
  return String(status || "draft").replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function canAct(request) {
  return request?.contractType === "document_template" && !["signed", "cancelled", "voided"].includes(request.status);
}

const TERMITE_ANNUAL_TEMPLATE_KEY = "service_agreement.termite_annual_protection";

function isExecutedAgreement(request) {
  return !!request?.signedAt && ["signed", "cancelled"].includes(request?.status);
}

function canCountersign(request) {
  return request?.contractType === "document_template"
    && request?.documentTemplateKey === TERMITE_ANNUAL_TEMPLATE_KEY
    && isExecutedAgreement(request)
    && !request?.countersignedAt;
}

function recipientSubtitle(request, isThirdParty, isLegacyUnverified) {
  if (isThirdParty) {
    const summary = [request.recipientName, thirdPartyRoleLabel(request.recipientRole), request.recipientEmail].filter(Boolean).join(" · ");
    return `Sent to: ${summary || "Third-party recipient"}`;
  }
  if (isLegacyUnverified) {
    const sentTo = request.recipientEmail ? ` (${request.recipientEmail})` : "";
    return `Quarantined alternate email${sentTo} — cancel and resend`;
  }
  return [request.customer?.phone, request.customer?.email].filter(Boolean).join(" · ");
}

function RequestRecipientCell({ request }) {
  const isThirdParty = request?.recipientType === "third_party";
  const isLegacyUnverified = request?.recipientType === "legacy_unverified";
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <Link
          to={`/admin/customers?customerId=${encodeURIComponent(request.customerId || "")}`}
          className="break-words text-ui-body font-medium text-zinc-900 underline-offset-2 hover:underline"
        >
          {customerName(request)}
        </Link>
        {isThirdParty ? <Badge tone="neutral">Third party</Badge> : null}
        {isLegacyUnverified ? <Badge tone="alert">Unverified recipient</Badge> : null}
      </div>
      <div className="break-words text-ui-body text-ink-secondary">
        {recipientSubtitle(request, isThirdParty, isLegacyUnverified)}
      </div>
    </div>
  );
}

function RequestRowActions({ request, acting, thirdPartyEnabled, onDelivery, onReissue, onCancel, onCountersign, onError }) {
  const isThirdParty = request?.recipientType === "third_party";
  const isLegacyUnverified = request?.recipientType === "legacy_unverified";
  const isNonCustomer = isThirdParty || isLegacyUnverified;
  const allowDelivery = !isNonCustomer || (isThirdParty && thirdPartyEnabled);
  return (
    <div className="u-mobile-slider u-action-row flex md:flex-wrap gap-1.5">
      {canAct(request) && (
        <>
          {allowDelivery && (
            <Button size="sm" variant="primary" disabled={acting} onClick={() => onDelivery(request, "email")}>
              <Mail size={13} className="mr-1" />
              Email
            </Button>
          )}
          {!isNonCustomer && (
            <Button size="sm" variant="primary" disabled={acting} onClick={() => onDelivery(request, "sms")}>
              <MessageSquare size={13} className="mr-1" />
              SMS
            </Button>
          )}
          {allowDelivery && (
            <Button size="sm" variant="primary" disabled={acting} onClick={() => onDelivery(request, "email", "reminder")}>
              <Bell size={13} className="mr-1" />
              Remind
            </Button>
          )}
          {allowDelivery && (
            <Button size="sm" variant="primary" disabled={acting} onClick={() => onReissue(request)} title="Creates a replacement link and invalidates any earlier link">
              <RotateCcw size={13} className="mr-1" />
              New link
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={acting} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onCancel(request); }}>
            <XCircle size={13} className="mr-1" />
            Cancel
          </Button>
        </>
      )}
      <CountersignButton request={request} disabled={acting} onClick={onCountersign} />
      <SignedPdfButton request={request} disabled={acting} onError={onError} />
    </div>
  );
}

function CountersignBadge({ request }) {
  if (request.countersignedAt) return <Badge tone="strong" className="ml-1">Countersigned</Badge>;
  if (canCountersign(request)) return <Badge tone="alert" className="ml-1">Needs countersignature</Badge>;
  return null;
}

function SignedPdfButton({ request, disabled, onError }) {
  if (request?.contractType !== "document_template" || !isExecutedAgreement(request)) return null;
  const openPdf = async () => {
    const tab = window.open("", "_blank");
    try {
      const res = await rawAdminFetch(`/admin/contracts/${request.id}/pdf`);
      if (!res.ok) throw new Error(`Could not load the signed PDF (HTTP ${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      if (tab) tab.location.href = url;
      else window.location.assign(url);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      if (tab) tab.close();
      onError(err.message || "Could not load the signed PDF");
    }
  };
  return (
    <Button size="sm" variant="primary" disabled={disabled} onClick={openPdf}>
      Signed PDF
    </Button>
  );
}

function RequestsPager({ meta, shown, loading, onPage }) {
  if (meta.total <= 0) return null;
  const first = (meta.page - 1) * PAGE_SIZE + 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t-hairline border-zinc-200 px-4 py-3">
      <div className="u-nums text-ui-body text-ink-secondary">
        Showing {first}–{first + shown - 1} of {meta.total}
      </div>
      {meta.totalPages > 1 && (
        <div className="flex gap-2">
          <Button size="sm" variant="primary" disabled={loading || meta.page <= 1} onClick={() => onPage(meta.page - 1)}>
            Previous
          </Button>
          <Button size="sm" variant="primary" disabled={loading || meta.page >= meta.totalPages} onClick={() => onPage(meta.page + 1)}>
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

function CountersignButton({ request, disabled, onClick }) {
  if (!canCountersign(request)) return null;
  return (
    <Button size="sm" variant="primary" disabled={disabled} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onClick(request); }}>
      <PenLine size={13} className="mr-1" />
      Countersign
    </Button>
  );
}

// Stays open, with the typed name, until the countersignature is recorded: a refusal shows here.
function CountersignDialog({ request, onClose, onConfirm }) {
  const [name, setName] = useState("");
  const [refusal, setRefusal] = useState("");
  const [pending, setPending] = useState(false);
  useEffect(() => { setName(""); setRefusal(""); }, [request]);
  const ready = name.trim().length >= 2;
  const sign = async () => {
    setPending(true);
    setRefusal(await onConfirm(request, name));
    setPending(false);
  };
  const close = () => { if (!pending) onClose(); };
  return (
    <Dialog open={Boolean(request)} onClose={close} size="sm">
      <DialogHeader><DialogTitle>Countersign agreement</DialogTitle></DialogHeader>
      <DialogBody>
        <p>
          Countersign {request?.title || "this agreement"} for {customerName(request)} as the certified operator on
          record? This records your countersignature only — it does not change billing, scheduling, or activation.
        </p>
        <Field label="Type your full name" className="mt-3">
          <Input value={name} maxLength={180} autoComplete="name" onChange={(event) => setName(event.target.value)} />
        </Field>
        {refusal && <ActionFeedback error className="mt-3">{refusal}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={pending} onClick={close}>Cancel</Button>
        <Button variant="primary" loading={pending} disabled={!ready} onClick={sign}>Countersign</Button>
      </DialogFooter>
    </Dialog>
  );
}

// One action at a time on this page. The buttons go grey a render after a press, so the lock
// itself is a ref: a second press, on this row or another, does nothing until the first is back.
function useOneAction() {
  const [key, setKey] = useState("");
  const running = useRef(false);
  const begin = (next) => {
    if (running.current) return false;
    running.current = true;
    setKey(next);
    return true;
  };
  const end = () => {
    running.current = false;
    setKey("");
  };
  return [key, begin, end];
}

export default function DocumentRequestsPage() {
  const [cancelTarget, setCancelTarget] = useState(null);
  const [countersignTarget, setCountersignTarget] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedStatus = searchParams.get("status");
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState(() => (
    STATUS_TABS.some((tab) => tab.key === requestedStatus) ? requestedStatus : "open"
  ));

  useEffect(() => {
    setStatus(STATUS_TABS.some((tab) => tab.key === requestedStatus) ? requestedStatus : "open");
    setPage(1);
  }, [requestedStatus]);

  const selectStatus = useCallback((key) => {
    setStatus(key);
    setPage(1);
    setSearchParams((prev) => {
      if (prev.get("status") === key) return prev;
      const next = new URLSearchParams(prev);
      next.set("status", key);
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const [search, setSearch] = useState("");
  const [requests, setRequests] = useState([]);
  const [thirdPartyEnabled, setThirdPartyEnabled] = useState(false);
  const [meta, setMeta] = useState({ page: 1, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [actionKey, beginAction, endAction] = useOneAction();
  const [latestLink, setLatestLink] = useState("");
  const listRequestRef = useRef(0);
  const listPendingRef = useRef(null);

  const query = useMemo(() => {
    const params = new URLSearchParams({ status, limit: String(PAGE_SIZE), page: String(page) });
    if (search.trim()) params.set("search", search.trim());
    return params.toString();
  }, [status, search, page]);

  const loadRequests = useCallback(async ({ background = false } = {}) => {
    if (background && listPendingRef.current === listRequestRef.current) return;
    const request = ++listRequestRef.current;
    listPendingRef.current = request;
    if (!background) {
      setError("");
      setLoading(true);
      setLoadError("");
    }
    try {
      const data = await api(`/admin/contracts/requests?${query}`);
      if (request !== listRequestRef.current) return;
      const totalPages = Math.max(1, Number(data.totalPages) || 1);
      if (page > totalPages) {
        setPage(totalPages);
        return;
      }
      setRequests(data.requests || []);
      setThirdPartyEnabled(Boolean(data.thirdPartyEnabled));
      setMeta({ page, total: Number(data.total) || 0, totalPages });
      setLoadError("");
    } catch (err) {
      if (request === listRequestRef.current) {
        setLoadError(err.message || "Could not load document requests");
      }
    } finally {
      if (listPendingRef.current === request) listPendingRef.current = null;
      if (request === listRequestRef.current) setLoading(false);
    }
  }, [query, page]);

  useEffect(() => {
    loadRequests();
    return () => { listRequestRef.current += 1; };
  }, [loadRequests]);

  useVisiblePageRefresh(() => loadRequests({ background: true }));

  const loadRequestsRef = useRef(loadRequests);
  loadRequestsRef.current = loadRequests;

  const runDeliveryAction = async (request, channel, action = "send") => {
    if (!request?.id || !beginAction(`${request.id}:${channel}:${action}`)) return;
    setError("");
    setToast("");
    setLatestLink("");
    try {
      const endpoint = action === "reminder"
        ? `/admin/contracts/${request.id}/remind`
        : `/admin/contracts/${request.id}/send-${channel}`;
      const result = await api(endpoint, {
        method: "POST",
        body: action === "reminder" ? { channel } : {},
      });
      setLatestLink(result.signingUrl || result.contract?.signingUrl || "");
      setToast(action === "reminder" ? `${channel.toUpperCase()} reminder sent` : `${channel.toUpperCase()} sent`);
      await loadRequestsRef.current();
    } catch (err) {
      setError(err.message || "Document delivery failed");
    } finally {
      endAction();
    }
  };

  const reissueLink = async (request) => {
    if (!request?.id || !beginAction(`${request.id}:link`)) return;
    setError("");
    setToast("");
    setLatestLink("");
    try {
      const result = await api(`/admin/contracts/${request.id}/share-link`, { method: "POST" });
      setLatestLink(result.signingUrl || result.contract?.signingUrl || "");
      setToast("Replacement signing link created (previous link replaced)");
      await loadRequestsRef.current();
    } catch (err) {
      setError(err.message || "Could not create signing link");
    } finally {
      endAction();
    }
  };

  const cancelRequest = async (request) => {
    if (!request?.id || !beginAction(`${request.id}:cancel`)) return;
    setCancelTarget(null);
    setError("");
    setToast("");
    try {
      await api(`/admin/contracts/${request.id}/cancel`, {
        method: "POST",
        body: { reason: "Cancelled from document requests queue" },
      });
      setToast("Document request cancelled");
      await loadRequestsRef.current();
    } catch (err) {
      setError(err.message || "Could not cancel document request");
    } finally {
      endAction();
    }
  };

  // Answers why it was refused, or "" once it is recorded and the pop-up may go.
  const countersignRequest = async (request, name) => {
    if (!request?.id || name.trim().length < 2 || !beginAction(`${request.id}:countersign`)) return "";
    setError("");
    setToast("");
    try {
      await api(`/admin/contracts/${request.id}/countersign`, { method: "POST", body: { name: name.trim() } });
      setCountersignTarget(null);
      setToast("Countersigned");
      await loadRequestsRef.current();
      return "";
    } catch (err) {
      return err.message || "Could not countersign this agreement";
    } finally {
      endAction();
    }
  };

  const copyLatestLink = async () => {
    if (!latestLink) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(latestLink);
      setError("");
      setToast("Signing link copied");
    } catch {
      setToast("");
      setError("Could not copy the link. Select the link above and copy it.");
    }
  };

  return (
    <UiSurface density="comfortable" className="mx-auto min-w-0 max-w-[1500px] text-ui-body">
      <div className="mb-3 space-y-2.5">
        <div className="relative min-w-0">
          <SearchInput
            className="[&_input]:!pr-12 [&_input::-webkit-search-cancel-button]:hidden"
            value={search}
            onChange={(event) => { setSearch(event.target.value); setPage(1); }}
            aria-label="Search requests"
          />
          {search && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Clear"
              onClick={() => { setSearch(""); setPage(1); }}
              className="absolute right-0 top-1/2 min-h-11 min-w-11 -translate-y-1/2 px-2 text-ink-secondary hover:text-zinc-900"
            >
              <X size={16} />
            </Button>
          )}
        </div>

        <nav aria-label="Request status" className="u-scroll-strip flex gap-1.5 overflow-x-auto pb-0.5">
          {STATUS_TABS.map(({ key, label }) => {
            const active = key === status;
            return (
              <button
                key={key}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => selectStatus(key)}
                className={cn(
                  "inline-flex min-h-[44px] shrink-0 items-center rounded-sm border-hairline px-3.5 text-ui-body font-medium u-focus-ring",
                  active
                    ? "border-[var(--waves-ice-border,#b8e3fa)] bg-[var(--waves-ice,#e3f5fd)] font-semibold text-[var(--waves-ocean,#065a8c)]"
                    : "border-zinc-200 bg-white text-ink-secondary hover:bg-zinc-50 hover:text-zinc-900",
                )}
              >
                {label}
              </button>
            );
          })}
        </nav>
      </div>

      {loadError && (
        <ActionFeedback error onRetry={() => loadRequests()} className="mb-3">{loadError}</ActionFeedback>
      )}
      {error && (
        <ActionFeedback error className="mb-3">{error}</ActionFeedback>
      )}
      {toast && (
        <ActionFeedback className="mb-3">{toast}</ActionFeedback>
      )}
      {latestLink && (
        <div className="mb-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2">
          <div className="mb-1 flex items-center gap-2 text-ui-body font-medium text-zinc-900">
            <Link2 size={14} />
            Replacement link ready
          </div>
          <div className="break-all text-ui-body text-ink-secondary">{latestLink}</div>
          <Button size="sm" variant="primary" className="mt-2" onClick={copyLatestLink}>
            Copy
          </Button>
        </div>
      )}

      <Card>
        <CardBody className="p-0">
          <div className="overflow-x-auto">
            <Table layout="records">
              <THead>
                <TR>
                  <TH>Status</TH>
                  <TH>Document</TH>
                  <TH>Customer</TH>
                  <TH>Created</TH>
                  <TH>Expires</TH>
                  <TH>Delivery</TH>
                  <TH>Actions</TH>
                </TR>
              </THead>
              <TBody>
                {requests.map((request) => {
                  const delivery = request.deliverySummary || {};
                  const acting = Boolean(actionKey);
                  return (
                    <TR key={request.id}>
                      <TD data-label="Status">
                        <Badge tone={statusTone(request.requestStatus || request.status)}>
                          {statusLabel(request.requestStatus || request.status)}
                        </Badge>
                        {delivery.deliveryFailures ? (
                          <Badge tone="alert" className="ml-1">Failed</Badge>
                        ) : null}
                        <CountersignBadge request={request} />
                      </TD>
                      <TD data-label="Document">
                        <div className="min-w-0 break-words text-ui-body font-medium text-zinc-900">
                          {request.title || "Document request"}
                        </div>
                      </TD>
                      <TD data-label="Customer">
                        <RequestRecipientCell request={request} />
                      </TD>
                      <TD data-label="Created" className="u-nums">{fmtDate(request.createdAt)}</TD>
                      <TD data-label="Expires" className="u-nums">{fmtDate(request.shareTokenExpiresAt)}</TD>
                      <TD data-label="Delivery">
                        <div className="flex flex-wrap gap-1">
                          <Badge tone={delivery.emailSent ? "strong" : "neutral"}>Email {delivery.emailSent || 0}</Badge>
                          {(!request.recipientType || request.recipientType === "customer" || delivery.smsSent > 0) ? (
                            <Badge tone={delivery.smsSent ? "strong" : "neutral"}>SMS {delivery.smsSent || 0}</Badge>
                          ) : null}
                          {delivery.remindersSent ? (
                            <Badge tone="strong">Remind {delivery.remindersSent}</Badge>
                          ) : null}
                          {delivery.deliveryFailures ? (
                            <Badge tone="alert">Failed {delivery.deliveryFailures}</Badge>
                          ) : null}
                        </div>
                      </TD>
                      <TD>
                        <RequestRowActions
                          request={request}
                          acting={acting}
                          thirdPartyEnabled={thirdPartyEnabled}
                          onDelivery={runDeliveryAction}
                          onReissue={reissueLink}
                          onCancel={setCancelTarget}
                          onCountersign={setCountersignTarget}
                          onError={setError}
                        />
                      </TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
          </div>
          {!loading && !loadError && !error && requests.length === 0 && (
            <div className="px-4 py-10 text-center text-ui-body text-ink-secondary">
              No document requests match this view.
            </div>
          )}
          {loading && (
            <div className="px-4 py-10 text-center text-ui-body text-ink-secondary">
              Loading document requests...
            </div>
          )}
          <RequestsPager meta={meta} shown={requests.length} loading={loading} onPage={setPage} />
        </CardBody>
      </Card>

      <Dialog open={Boolean(cancelTarget)} onClose={() => setCancelTarget(null)} size="sm">
        <DialogHeader><DialogTitle>Cancel document request</DialogTitle></DialogHeader>
        <DialogBody>Cancel {cancelTarget?.title || "this document request"}?</DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setCancelTarget(null)}>Keep request</Button>
          <Button variant="primary" onClick={() => cancelRequest(cancelTarget)}>Cancel request</Button>
        </DialogFooter>
      </Dialog>

      <CountersignDialog
        request={countersignTarget}
        onClose={() => setCountersignTarget(null)}
        onConfirm={countersignRequest}
      />
    </UiSurface>
  );
}
