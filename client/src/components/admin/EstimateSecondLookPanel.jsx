import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RotateCw, Send, AlertTriangle, CheckCircle2, X } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardBody,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
} from "../ui";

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

function fetchSecondLookQueue(signal) {
  return fetch(`${API_BASE}/admin/estimates/second-look`, {
    method: "GET",
    headers: authHeaders(),
    signal,
  }).then(parseJsonOrThrow);
}

function approveSecondLookQueue(estimateIds) {
  return fetch(`${API_BASE}/admin/estimates/second-look/approve`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ estimateIds }),
  }).then(parseJsonOrThrow);
}

function formatQuotedAmount(candidate) {
  const value = Number(candidate?.quotedValue || 0);
  if (!Number.isFinite(value) || value <= 0) return "—";
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  })}`;
}

function formatSentDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
}

function SecondLookRow({ candidate, checked, onToggle }) {
  const isReviewPrice = candidate.priceStatus === "review_price";
  const viewsText = candidate.viewed
    ? `Viewed (${Math.max(1, Number(candidate.viewCount || 1))}x)`
    : "Never viewed";

  return (
    <TR data-testid={`second-look-row-${candidate.estimateId}`}>
      <TD>
        <input
          type="checkbox"
          aria-label={`Select ${candidate.customerName}`}
          checked={checked}
          onChange={() => onToggle(candidate.estimateId)}
          className="h-4 w-4 rounded border-zinc-300 text-zinc-900 focus:ring-zinc-900"
        />
      </TD>
      <TD>
        <div className="font-medium text-ink-primary">
          {candidate.customerName}
        </div>
        <div className="text-12 text-ink-tertiary">
          {candidate.customerEmail}
        </div>
      </TD>
      <TD>{candidate.city || "—"}</TD>
      <TD>
        <div className="flex flex-wrap items-center gap-1.5">
          <span>{candidate.serviceLabel}</span>
          {candidate.isTech2Pest && (
            <Badge tone="strong">Tech #2 Pest</Badge>
          )}
          {candidate.retryDelivery && (
            <Badge tone="warn">Retry delivery</Badge>
          )}
        </div>
        <div className="text-12 text-ink-tertiary">
          Quoted {formatSentDate(candidate.sentAt)}
        </div>
      </TD>
      <TD>{viewsText}</TD>
      <TD align="right" nums>
        {formatQuotedAmount(candidate)}
      </TD>
      <TD>
        {isReviewPrice ? (
          <div className="space-y-1">
            <Badge tone="alert">Check price before approving</Badge>
            {candidate.priceNote && (
              <div className="text-12 text-ink-tertiary">
                {candidate.priceNote}
              </div>
            )}
          </div>
        ) : (
          <Badge tone="neutral">Current price</Badge>
        )}
      </TD>
    </TR>
  );
}

function SecondLookStatusBanners({ loading, error, gateLive, lastResult, sendError }) {
  return (
    <>
      {!loading && !error && !gateLive && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-sm border border-hairline border-zinc-300 bg-zinc-50 px-3 py-2 text-13 text-ink-primary"
        >
          <AlertTriangle size={16} className="shrink-0 text-amber-700" aria-hidden />
          <span>
            Preview mode — Second-Look switch is OFF. Zero emails can send
            until enabled.
          </span>
        </div>
      )}

      {lastResult && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-sm border border-hairline border-zinc-300 bg-zinc-50 px-3 py-2 text-13 text-ink-primary"
        >
          <CheckCircle2 size={16} className="shrink-0 text-emerald-700" aria-hidden />
          <span>
            Second-Look batch complete — Sent: {lastResult.sent || 0} ·
            Skipped: {lastResult.skipped || 0} · Failed:{" "}
            {lastResult.failed || 0}
          </span>
        </div>
      )}

      {sendError && (
        <div
          role="alert"
          className="rounded-sm border border-hairline border-alert-fg bg-alert-bg px-3 py-2 text-13 text-alert-fg"
        >
          {sendError}
        </div>
      )}
    </>
  );
}

function SecondLookToolbar({
  candidateCount,
  totalEligiblePool,
  selectedCount,
  gateLive,
  sending,
  onSelectCurrent,
  onClear,
  onRequestSend,
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-y border-hairline border-zinc-200 py-2.5">
      <div className="text-13 text-ink-secondary">
        Showing {candidateCount} of {totalEligiblePool} eligible expired
        estimates
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={onSelectCurrent}
          disabled={candidateCount === 0 || sending}
        >
          Select current-price rows
        </Button>
        {selectedCount > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onClear}
            disabled={sending}
          >
            Clear ({selectedCount})
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          disabled={!gateLive || selectedCount === 0 || sending}
          onClick={onRequestSend}
        >
          <Send size={14} className="mr-1.5" aria-hidden />
          Approve &amp; Send Selected
          {selectedCount > 0 ? ` (${selectedCount})` : ""}
        </Button>
      </div>
    </div>
  );
}

function SecondLookConfirmBar({ selectedCount, selectedReviewCount, sending, onCancel, onConfirm }) {
  const plural = selectedCount === 1 ? "" : "s";
  const reviewPlural = selectedReviewCount === 1 ? "" : "s";
  return (
    <div
      role="region"
      aria-label="Confirm Second-Look send"
      className="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-hairline border-zinc-900 bg-zinc-50 px-3 py-2.5 text-13"
    >
      <div>
        Reopen {selectedCount} quote{plural} for 14 days and send Second-Look
        email{plural}? Zero SMS will be sent.
        {selectedReviewCount > 0 && (
          <span className="ml-1 font-medium text-alert-fg">
            Includes {selectedReviewCount} price-review row{reviewPlural}.
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel} disabled={sending}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" loading={sending} onClick={onConfirm}>
          Confirm &amp; Send
        </Button>
      </div>
    </div>
  );
}

function SecondLookTable({ candidates, selectedSet, onToggle }) {
  if (candidates.length === 0) {
    return (
      <div className="py-8 text-center text-13 text-ink-secondary">
        No eligible expired estimates are waiting in the Second-Look queue right
        now.
      </div>
    );
  }
  return (
    <Table aria-label="Second-Look expired estimates">
      <THead>
        <TR>
          <TH className="w-10">Pick</TH>
          <TH>Homeowner</TH>
          <TH>City</TH>
          <TH>Service</TH>
          <TH>Views</TH>
          <TH align="right">Original Quote</TH>
          <TH>Price Check</TH>
        </TR>
      </THead>
      <TBody>
        {candidates.map((candidate) => (
          <SecondLookRow
            key={candidate.estimateId}
            candidate={candidate}
            checked={selectedSet.has(candidate.estimateId)}
            onToggle={onToggle}
          />
        ))}
      </TBody>
    </Table>
  );
}

export default function EstimateSecondLookPanel({ onClose }) {
  const [queue, setQueue] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedSet, setSelectedSet] = useState(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [lastResult, setLastResult] = useState(null);

  const loadQueue = useCallback((signal) => {
    setLoading(true);
    setError("");
    return fetchSecondLookQueue(signal)
      .then((data) => {
        if (signal?.aborted) return;
        setQueue(data);
        setSelectedSet(new Set());
        setConfirming(false);
      })
      .catch((err) => {
        if (signal?.aborted || err?.name === "AbortError") return;
        setError(err?.message || "Failed to load Second-Look queue.");
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadQueue(controller.signal);
    return () => controller.abort();
  }, [loadQueue]);

  const candidates = useMemo(
    () => (Array.isArray(queue?.candidates) ? queue.candidates : []),
    [queue],
  );
  const gateLive = queue?.gateLive === true;
  const selectedIds = useMemo(
    () => candidates.filter((c) => selectedSet.has(c.estimateId)).map((c) => c.estimateId),
    [candidates, selectedSet],
  );
  const selectedReviewCount = useMemo(
    () =>
      candidates.filter(
        (c) => selectedSet.has(c.estimateId) && c.priceStatus === "review_price",
      ).length,
    [candidates, selectedSet],
  );

  const toggleRow = useCallback((estimateId) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(estimateId)) next.delete(estimateId);
      else next.add(estimateId);
      return next;
    });
    setConfirming(false);
  }, []);

  const selectCurrentPriceRows = useCallback(() => {
    const ids = candidates
      .filter((c) => c.priceStatus !== "review_price")
      .map((c) => c.estimateId);
    setSelectedSet(new Set(ids));
    setConfirming(false);
  }, [candidates]);

  const clearSelection = useCallback(() => {
    setSelectedSet(new Set());
    setConfirming(false);
  }, []);

  const handleConfirmSend = useCallback(async () => {
    if (!gateLive || selectedIds.length === 0 || sending) return;
    setSending(true);
    setSendError("");
    setLastResult(null);
    try {
      const res = await approveSecondLookQueue(selectedIds);
      setLastResult(res);
      setConfirming(false);
      setSelectedSet(new Set());
      await loadQueue();
    } catch (err) {
      setSendError(err?.message || "Approve & send failed.");
    } finally {
      setSending(false);
    }
  }, [gateLive, selectedIds, sending, loadQueue]);

  const ready = !loading && !error;

  return (
    <Card className="mb-6" data-testid="estimate-second-look-panel">
      <CardBody className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-16 font-semibold text-ink-primary">
              Second-Look Queue
            </h2>
            <p className="text-13 text-ink-secondary">
              Expired residential non-termite estimates ranked for Tech #2 pest
              priority first. Approved rows reopen silently for 14 days (email
              only, zero texts).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => loadQueue()}
              disabled={loading || sending}
            >
              <RotateCw size={14} className="mr-1.5" aria-hidden />
              Refresh
            </Button>
            {onClose && (
              <Button variant="ghost" size="sm" onClick={onClose}>
                <X size={14} className="mr-1" aria-hidden />
                Close
              </Button>
            )}
          </div>
        </div>

        <SecondLookStatusBanners
          loading={loading}
          error={error}
          gateLive={gateLive}
          lastResult={lastResult}
          sendError={sendError}
        />

        {loading && (
          <div className="py-8 text-center text-13 text-ink-secondary">
            Loading Second-Look candidates…
          </div>
        )}

        {!loading && error && (
          <div className="py-6 text-center space-y-3">
            <div className="text-13 text-alert-fg">{error}</div>
            <Button variant="secondary" size="sm" onClick={() => loadQueue()}>
              Retry
            </Button>
          </div>
        )}

        {ready && (
          <>
            <SecondLookToolbar
              candidateCount={candidates.length}
              totalEligiblePool={queue?.totalEligiblePool || 0}
              selectedCount={selectedIds.length}
              gateLive={gateLive}
              sending={sending}
              onSelectCurrent={selectCurrentPriceRows}
              onClear={clearSelection}
              onRequestSend={() => setConfirming(true)}
            />

            {confirming && gateLive && selectedIds.length > 0 && (
              <SecondLookConfirmBar
                selectedCount={selectedIds.length}
                selectedReviewCount={selectedReviewCount}
                sending={sending}
                onCancel={() => setConfirming(false)}
                onConfirm={handleConfirmSend}
              />
            )}

            <SecondLookTable
              candidates={candidates}
              selectedSet={selectedSet}
              onToggle={toggleRow}
            />
          </>
        )}
      </CardBody>
    </Card>
  );
}
