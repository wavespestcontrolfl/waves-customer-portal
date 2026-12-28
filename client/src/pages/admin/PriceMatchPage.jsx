import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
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
import PriceMatchHistory from "../../components/admin/PriceMatchHistory";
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

// The server frees a stuck send only when its claim is older than this. A claim with no time is never freed.
const STALE_CLAIM_MS = 10 * 60 * 1000;
const claimAge = (draft) => (draft.claimed_at ? Date.now() - new Date(draft.claimed_at).getTime() : NaN);

// Send and Dismiss ask first: one emails an outside rep, the other keeps the draft's items off the next ones.
// Reset only puts a draft back in line, so it has no question.
const QUESTIONS = {
  send: (draft) => [`Email this price-match request to ${draft.recipient}?`, { confirmLabel: "Send" }],
  dismiss: () => ["Dismiss this draft? Its items stay off new drafts for 90 days, unless the saving grows by 3 cents on the dollar.", { confirmLabel: "Dismiss" }],
};

// What can be done with a waiting draft. `busy` names the action in flight; `run` takes the next one.
function DraftActions({ draft, busy, run }) {
  // The backend protects a fresh claim: reset/dismiss only act once claimed_at is
  // older than the stale window (server STALE_CLAIM_MS). Gate the recovery controls
  // on the same window so a fresh 'sending' row shows a wait state instead of a
  // button that just 409s. (Recomputed as the draft list updates.)
  const age = claimAge(draft);
  const staleElapsed = age > STALE_CLAIM_MS;
  const staleInMin = Math.max(1, Math.ceil((STALE_CLAIM_MS - age) / 60000)) || 10;
  const button = (action) => ({ loading: busy === action, disabled: Boolean(busy), onClick: () => run(draft, action) });
  return (
    <>
      {draft.status === "pending" && (
        <>
          <Button {...button("send")}>
            <Send size={16} aria-hidden="true" />
            Send to rep…
          </Button>
          <Button variant="ghost" {...button("dismiss")}>
            <XCircle size={16} aria-hidden="true" />
            Dismiss
          </Button>
        </>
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
            <Button variant="ghost" {...button("reset")}>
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
            <Button variant="ghost" {...button("dismiss")}>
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
  const [drafts, setDrafts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [busy, setBusy] = useState(false); // what is in flight: "asking" while a question is open, then send, dismiss or reset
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

  // Monotonic load id — a slow earlier request must not overwrite a newer list
  // when it lands last.
  const loadSeqRef = useRef(0);

  const foregroundRead = useRef(0);
  const loadDrafts = useCallback(async ({ background = false } = {}) => {
    const seq = ++loadSeqRef.current;
    if (!background) { foregroundRead.current = seq; setLoading(true); setReadError(null); }
    try {
      const data = await adminFetch("/admin/price-match/drafts?status=active");
      if (seq !== loadSeqRef.current) return; // superseded by a newer load
      const nextDrafts = data?.drafts || [];
      // The open draft left the list: its pane goes with it. Clearing an empty selection changes nothing.
      if (!nextDrafts.some((draft) => draft.id === selectedIdRef.current)) selectDraft(null);
      setDrafts(nextDrafts);
      setReadError(null);
      if (background && selectedIdRef.current)
        await refreshDetail(selectedIdRef.current);
    } catch (err) {
      if (seq === loadSeqRef.current)
        setReadError(err.message || "Failed to load drafts");
    } finally {
      if (!background && seq === foregroundRead.current) setLoading(false);
    }
  }, [selectDraft, refreshDetail]);

  useEffect(() => {
    loadDrafts();
  }, [loadDrafts]);
  // The draft to act on opens by itself once the screen has its first list. Never later: a draft
  // that opened after a send would put its own Send button where the last one was.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || loading || readError) return;
    opened.current = true;
    if (drafts[0] && !selectedIdRef.current) selectDraft(drafts[0].id);
  }, [loading, readError, drafts, selectDraft]);
  useVisiblePageRefresh(() => loadDrafts({ background: true }), {
    intervalMs: 60000, enabled: !loading && !busy && !scanning,
  });
  useEffect(() => {
    if (busy || scanning) {
      loadSeqRef.current += 1;
      interactionVersion.current += 1;
    }
  }, [busy, scanning]);
  // A draft that left the waiting list is an earlier email from then on: that list reads again.
  const waitingIds = useRef([]);
  const [moved, setMoved] = useState(0);
  useEffect(() => {
    if (waitingIds.current.some((id) => !drafts.some((draft) => draft.id === id))) setMoved((count) => count + 1);
    waitingIds.current = drafts.map((draft) => draft.id);
  }, [drafts]);

  // Selection and poll reads share a sequence so an older response cannot
  // restore stale controls after a newer read or mutation.
  useEffect(() => {
    if (!selectedId) return;
    void refreshDetail(selectedId, { foreground: true });
    return () => { detailRequest.current += 1; };
  }, [selectedId, refreshDetail]);

  // send | dismiss | reset, once its question (if it has one) is answered yes.
  const act = useCallback(
    async (id, action) => {
      setBusy(action);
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
      }
    },
    [loadDrafts, refreshDetail],
  );

  // An answer counts only for the draft as it was read when asked: a read that replaced it drops the answer.
  const { ask, dialog } = useAdminDialogs(detail);
  // One action at a time, held here as well as on the buttons. While a question is open nothing may change the
  // draft under it (no poll, no late read), and only an explicit yes goes on to the server.
  const working = useRef(false);
  const run = useCallback(async (draft, action) => {
    if (working.current) return;
    working.current = true;
    try {
      const question = QUESTIONS[action];
      if (question) {
        setBusy("asking");
        if ((await ask(...question(draft))) !== true) return;
      }
      await act(draft.id, action);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }, [ask, act]);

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
        Lower prices at other stores, each with a proof link, ready to send to Mark. The list is emailed to you every
        Monday. Mark gets nothing unless you forward it or send it here.
      </p>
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
                  No drafts waiting.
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
                <DraftActions draft={detail} busy={busy} run={run} />
              </PriceMatchDraft>
            </CardBody>
          )}
        </Card>
      </div>
      <PriceMatchHistory moved={moved} />
      {dialog}
    </UiSurface>
  );
}
