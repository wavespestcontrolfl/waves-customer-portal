import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Send,
  XCircle,
  RotateCcw,
  AlertTriangle,
  X,
} from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import PriceMatchDraft, { DraftRow } from "../../components/admin/PriceMatchDraft";
import PriceMatchWeek from "../../components/admin/PriceMatchWeek";
import {
  UiSurface,
  Button,
  Card,
  CardHeader,
  CardBody,
  ActionFeedback,
} from "../../components/ui";
import { adminFetch } from "../../utils/admin-fetch";

// status query -> human label. 'active' = pending + sending (a stuck send stays visible).
const FILTERS = [
  { key: "active", label: "Active" },
  { key: "sent", label: "Sent" },
  { key: "dismissed", label: "Dismissed" },
  { key: "all", label: "All" },
];

const isWaiting = (draft) => draft.status === "pending" || draft.status === "sending";

// The server frees a stuck send only when its claim is older than this. A claim with no time is never freed.
const STALE_CLAIM_MS = 10 * 60 * 1000;
const claimAge = (draft) => (draft.claimed_at ? Date.now() - new Date(draft.claimed_at).getTime() : NaN);

// What can be done with a waiting draft.
// The backend protects a fresh claim: reset/dismiss only act once claimed_at is
// older than the stale window (server STALE_CLAIM_MS). Gate the recovery controls
// on the same window so a fresh 'sending' row shows a wait state instead of a
// button that just 409s. (Recomputed as the draft list updates.)
function DraftActions({ draft, busy, confirmSend, setConfirmSend, act }) {
  const age = claimAge(draft);
  const staleElapsed = age > STALE_CLAIM_MS;
  const staleInMin = Math.max(1, Math.ceil((STALE_CLAIM_MS - age) / 60000)) || 10;
  return (
    <>
      {draft.status === "pending" && !confirmSend && (
        <>
          <Button disabled={busy} onClick={() => setConfirmSend(true)}>
            <Send size={16} aria-hidden="true" />
            Send to rep…
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => act(draft.id, "dismiss")}>
            <XCircle size={16} aria-hidden="true" />
            Dismiss
          </Button>
        </>
      )}
      {draft.status === "pending" && confirmSend && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="basis-full break-words text-ui-body font-medium">
            Email this price-match request to {draft.recipient}?
          </span>
          <Button disabled={busy} onClick={() => act(draft.id, "send")}>
            <Send size={16} aria-hidden="true" />
            {busy ? "Sending…" : "Confirm send"}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirmSend(false)}>
            Cancel
          </Button>
        </div>
      )}
      {draft.status === "sending" && !draft.send_attempted_at && (
        <>
          <span className="flex items-start gap-2 text-ui-body font-medium text-alert-fg">
            <AlertTriangle
              size={18}
              aria-hidden="true"
              className="shrink-0"
            />{" "}
            Claimed but the send wasn't attempted
            {staleElapsed
              ? " — if it's stuck, reset to re-review."
              : ` — a send may be in progress. Reset becomes available in ~${staleInMin}m.`}
          </span>
          {staleElapsed && (
            <Button variant="ghost" disabled={busy} onClick={() => act(draft.id, "reset")}>
              <RotateCcw size={16} aria-hidden="true" />
              Reset
            </Button>
          )}
        </>
      )}
      {draft.status === "sending" && draft.send_attempted_at && (
        <>
          <span className="flex items-start gap-2 text-ui-body font-medium text-alert-fg">
            <AlertTriangle
              size={18}
              aria-hidden="true"
              className="shrink-0"
            />{" "}
            A send was attempted — it may already have reached{" "}
            {draft.recipient}. Verify in SendGrid before acting; if
            it went out, dismiss it (never resend).
            {staleElapsed
              ? ""
              : ` Dismiss becomes available in ~${staleInMin}m.`}
          </span>
          {staleElapsed && (
            <Button variant="ghost" disabled={busy} onClick={() => act(draft.id, "dismiss")}>
              <XCircle size={16} aria-hidden="true" />
              Dismiss
            </Button>
          )}
        </>
      )}
    </>
  );
}

export default function PriceMatchPage() {
  const [filter, setFilter] = useState("active");
  const [recipient, setRecipient] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [busy, setBusy] = useState(false); // an action (send/dismiss/reset) is in flight
  const [confirmSend, setConfirmSend] = useState(false);
  const [scanning, setScanning] = useState(false); // a manual scan trigger is in flight

  // Always-current selection, so an in-flight refresh can't clobber the pane after
  // the operator has moved on to a different draft.
  const selectedIdRef = useRef(null);
  const detailRequest = useRef(0);
  const interactionVersion = useRef(0);
  const selectDraft = useCallback((id) => {
    if (selectedIdRef.current !== id) {
      detailRequest.current += 1;
      setDetail(null);
    }
    selectedIdRef.current = id;
    setSelectedId(id);
    if (!id) {
      setDetail(null);
      setDetailLoading(false);
      setConfirmSend(false);
    }
  }, []);

  const refreshDetail = useCallback(async (id, { foreground = false } = {}) => {
    if (selectedIdRef.current !== id) return;
    const request = ++detailRequest.current;
    const interaction = interactionVersion.current;
    if (foreground) setDetailLoading(true);
    try {
      const data = await adminFetch(`/admin/price-match/drafts/${id}`);
      if (request === detailRequest.current && selectedIdRef.current === id &&
          (foreground || interaction === interactionVersion.current))
        setDetail(data?.draft || null);
    } catch {
      if (foreground && request === detailRequest.current && selectedIdRef.current === id)
        setDetail(null);
    } finally {
      if (request === detailRequest.current && selectedIdRef.current === id)
        setDetailLoading(false);
    }
  }, []);

  // Monotonic load id — a slow earlier request (e.g. operator switched tabs) must
  // not overwrite the list with the wrong filter's results when it lands last.
  const loadSeqRef = useRef(0);

  const foregroundRead = useRef(0);
  const loadDrafts = useCallback(async ({ background = false } = {}) => {
    const seq = ++loadSeqRef.current;
    if (!background) { foregroundRead.current = seq; setLoading(true); setReadError(null); }
    try {
      const data = await adminFetch(`/admin/price-match/drafts?status=${filter}`);
      if (seq !== loadSeqRef.current) return; // superseded by a newer load
      const { drafts: nextDrafts = [], recipient: to = null } = data || {};
      const currentSelectedId = selectedIdRef.current;
      if (
        currentSelectedId &&
        !nextDrafts.some((draft) => draft.id === currentSelectedId)
      ) {
        selectDraft(null);
      }
      setDrafts(nextDrafts);
      setRecipient(to);
      setReadError(null);
      if (background && selectedIdRef.current)
        await refreshDetail(selectedIdRef.current);
    } catch (err) {
      if (seq === loadSeqRef.current)
        setReadError(err.message || "Failed to load drafts");
    } finally {
      if (!background && seq === foregroundRead.current) setLoading(false);
    }
  }, [filter, selectDraft, refreshDetail]);

  useEffect(() => {
    loadDrafts();
  }, [loadDrafts]);
  // The draft to act on opens by itself once the screen has its first list. Never later: a draft
  // that opened after a send would put its own Send button where the last one was.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || loading || readError) return;
    opened.current = true;
    const first = drafts.find(isWaiting);
    if (first && !selectedIdRef.current) selectDraft(first.id);
  }, [loading, readError, drafts, selectDraft]);
  useVisiblePageRefresh(() => loadDrafts({ background: true }), {
    intervalMs: 60000, enabled: !loading && !busy && !scanning && !confirmSend,
  });
  useEffect(() => {
    if (busy || scanning || confirmSend) {
      loadSeqRef.current += 1;
      interactionVersion.current += 1;
    }
  }, [busy, scanning, confirmSend]);

  // Selection and poll reads share a sequence so an older response cannot
  // restore stale controls after a newer read or mutation.
  useEffect(() => {
    if (!selectedId) return;
    setConfirmSend(false);
    void refreshDetail(selectedId, { foreground: true });
    return () => { detailRequest.current += 1; };
  }, [selectedId, refreshDetail]);

  // send | dismiss | reset. The send target is an external rep, so send is two-step.
  const act = useCallback(
    async (id, action) => {
      setBusy(true);
      setActionError(null);
      setNotice(null);
      try {
        const res = await adminFetch(`/admin/price-match/drafts/${id}/${action}`, { method: "POST" });
        // Resync first so the success message describes the current record.
        await loadDrafts();
        await refreshDetail(id);
        if (action === "send") {
          setNotice(
            res && res.reconcile
              ? "Email sent, but its status couldn't be recorded automatically — verify in SendGrid before any resend."
              : `Price-match request sent to ${res?.draft?.recipient || "the rep"}.`,
          );
        } else if (action === "dismiss") {
          setNotice("Draft dismissed.");
        } else if (action === "reset") {
          setNotice("Draft reset to pending for re-review.");
        }
      } catch (err) {
        // ACTIONABLE send failures (config/recipient) — the email did NOT go out and
        // the draft is still actionable; show the real problem instead of hiding it as
        // a stale race, or the operator just keeps clicking Send into the same failure.
        const actionable =
          action === "send" &&
          ["not_configured", "rejected", "too_soon", "send_attempt_unrecorded"].includes(err.code);
        // Resync FIRST (the backend may have advanced the draft, e.g. pending ->
        // sending), then report any action failure against the current record.
        await loadDrafts();
        await refreshDetail(id);
        if (actionable) {
          setActionError(err.message || "The email could not be sent.");
        } else if (err.status === 409) {
          // Benign state race (already sent/sending, claim lost, or not stale enough
          // to reset/dismiss) — resynced above; just note it.
          setNotice("That draft already changed state — showing the latest.");
        } else {
          // Ambiguous failure (e.g. a transport error left the backend holding the
          // draft in 'sending'); surface it (resynced above so the pane reflects it).
          setActionError(err.message || `Could not ${action} the draft`);
        }
      } finally {
        setBusy(false);
        setConfirmSend(false);
      }
    },
    [loadDrafts, refreshDetail],
  );

  // Manually trigger the weekly scan to validate it before the cron is enabled.
  // 'select' = fast preview of which products would be scanned; 'run' = full live
  // scan + draft, which runs in the background (poll/refresh for the new draft).
  const triggerScan = useCallback(async (mode) => {
    setScanning(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await adminFetch(`/admin/price-match/scan`, { method: "POST", body: JSON.stringify({ mode }) });
      if (mode === "select") {
        const names = (res && res.products) || [];
        const vendorList = (res && res.vendors) || [];
        const preview = names.length
          ? ` — ${names.slice(0, 8).join(", ")}${names.length > 8 ? "…" : ""}`
          : "";
        const across = vendorList.length
          ? ` across ${vendorList.join(", ")}`
          : "";
        setNotice(
          `Selection preview: ${(res && res.evaluated) || 0} product${res && res.evaluated === 1 ? "" : "s"} would be scanned${across}${preview}.`,
        );
      } else {
        setNotice(
          "Scan started — new drafts will appear here automatically.",
        );
      }
    } catch (err) {
      setActionError(err.message || "Could not start the scan");
    } finally {
      setScanning(false);
    }
  }, []);

  return (
    <UiSurface density="comfortable" className="mx-auto max-w-[1300px]">
      <PriceMatchWeek />
      <ActionSlider
        label="Scan actions"
        className="mb-4"
        actions={[
          { key: "run", label: scanning ? "Starting…" : "Run scan", disabled: scanning, onClick: () => triggerScan("run") },
          { key: "preview", label: "Preview scan", quiet: true, disabled: scanning, onClick: () => triggerScan("select") },
        ]}
      />
      <p className="mb-5 max-w-[720px] text-ui-body text-ink-secondary">
        Lower prices at other stores, each with a proof link, ready to send to{" "}
        {recipient ? <strong className="font-medium">{recipient}</strong> : "Mark"}. The list is emailed to you every
        Monday. Mark gets nothing unless you forward it or send it here.
      </p>
      <div
        className="mb-5 flex md:flex-wrap gap-2 u-mobile-slider"
        role="group"
        aria-label="Draft status"
      >
        {FILTERS.map((f) => (
          <Button
            key={f.key}
            aria-pressed={filter === f.key}
            onClick={() => {
              setFilter(f.key);
              selectDraft(null);
            }}
          >
            {f.label}
          </Button>
        ))}
      </div>
      {readError && (
        <ActionFeedback error onRetry={busy || scanning ? undefined : loadDrafts} className="mb-4">
          {readError}
        </ActionFeedback>
      )}
      {actionError && (
        <ActionFeedback error className="mb-4">{actionError}</ActionFeedback>
      )}
      {notice && (
        <div className="mb-4 flex items-start justify-between gap-3">
          <ActionFeedback>{notice}</ActionFeedback>
          <Button
            variant="ghost"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
          >
            <X size={18} aria-hidden="true" />
          </Button>
        </div>
      )}
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <Card className="min-w-0 overflow-hidden">
          <CardHeader>
            <h2 className="text-ui-body font-medium">Drafts</h2>
          </CardHeader>
          {loading ? (
            <CardBody>
              <p role="status" className="text-ui-body text-ink-secondary">
                Loading…
              </p>
            </CardBody>
          ) : drafts.length === 0 ? (
            !readError && (
              <CardBody>
                <p className="text-ui-body text-ink-secondary">
                  No drafts in this view.
                </p>
              </CardBody>
            )
          ) : (
            drafts.map((d) => (
              <DraftRow key={d.id} draft={d} pressed={selectedId === d.id} onClick={() => selectDraft(d.id)} />
            ))
          )}
        </Card>
        <Card className="min-w-0 overflow-hidden" aria-label="Draft review">
          <CardHeader>
            <h2 className="text-ui-body font-medium">Review</h2>
          </CardHeader>
          {!selectedId ? (
            <CardBody>
              <p className="text-ui-body text-ink-secondary">
                Select a draft to review what will be sent.
              </p>
            </CardBody>
          ) : detailLoading ? (
            <CardBody>
              <p role="status" className="text-ui-body text-ink-secondary">
                Loading…
              </p>
            </CardBody>
          ) : !detail ? (
            <CardBody>
              <ActionFeedback error onRetry={() => refreshDetail(selectedId, { foreground: true })}>
                Couldn't load this draft.
              </ActionFeedback>
            </CardBody>
          ) : (
            <CardBody>
              <PriceMatchDraft draft={detail}>
                <DraftActions draft={detail} busy={busy} confirmSend={confirmSend} setConfirmSend={setConfirmSend} act={act} />
              </PriceMatchDraft>
            </CardBody>
          )}
        </Card>
      </div>
    </UiSurface>
  );
}
