// admin-ui-standard: v1
import React, { useState, useRef, useCallback, useEffect } from "react";
import { ActionFeedback, UiSurface } from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import ContentTab, { blogHoldDismissable } from "./autonomous-content/ActivityTab";
import ImpactTab from "./autonomous-content/ImpactTab";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  return fetch(`${API_BASE}${path}`, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    body,
  }).then(async (r) => {
    if (!r.ok) {
      let message = `${r.status} ${r.statusText}`;
      try {
        const data = await r.clone().json();
        message = data?.error || message;
      } catch {
        /* keep default */
      }
      throw new Error(message);
    }
    return r.json();
  });
}

const initialStatus = (view) => (view === "review" ? "pending_review" : "all");

// `view` is content, review or impact. The Blog header owns the choice,
// so its sections stay in reach if this page's code fails to load.
export default function AutonomousContentReviewPage({ view }) {
  const [data, setData] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [contentError, setContentError] = useState("");
  // A refused decision: { id, text }. It answers beside that run's own buttons.
  const [decisionError, setDecisionError] = useState(null);
  const [impactError, setImpactError] = useState("");
  const error = view === "impact" ? impactError : contentError;
  const [reviewNote, setReviewNote] = useState("");
  const [actionPending, setActionPending] = useState("");
  const [impactData, setImpactData] = useState(null);
  const [impactLoading, setImpactLoading] = useState(true);
  // On phones the list and the detail can't share the screen — tapping a row
  // opens the detail; "Back" returns to the list. Desktop shows both columns.
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState(() => initialStatus(view));
  const [detailVersion, setDetailVersion] = useState(0);
  const listRequest = useRef(0);
  const impactRequest = useRef(0);
  const listInFlight = useRef(null);
  const currentLoad = useRef(null);
  const detailInFlight = useRef(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const actionType = view === "review" ? "other" : "new_supporting_blog";

  const load = useCallback(
    async (background = false) => {
      const request = ++listRequest.current;
      listInFlight.current = request;
      if (!background) setLoading(true);
      setContentError("");
      try {
        const next = await adminFetch(
          `/admin/content/autonomous/review?status=${status}&limit=50&offset=${offset}&actionType=${actionType}`,
        );
        if (request !== listRequest.current) return;
        setData(next);
        if (!detailInFlight.current) setDetailVersion((version) => version + 1);
        const retained = next.items?.some((item) => item.id === selectedIdRef.current);
        if (background && !retained) {
          setSelectedId(null);
          setDetail(null);
          setMobileDetailOpen(false);
        } else {
          setSelectedId((current) => (retained ? current : next.items?.[0]?.id || null));
        }
      } catch (err) {
        if (request !== listRequest.current) return;
        setContentError(err.message);
        if (!background) {
          setData(null);
          setSelectedId(null);
          setDetail(null);
        }
      } finally {
        if (listInFlight.current === request) listInFlight.current = null;
        if (request === listRequest.current) setLoading(false);
      }
    },
    [offset, status, actionType],
  );
  currentLoad.current = load;

  const loadImpact = useCallback(async (background = false) => {
    const request = ++impactRequest.current;
    if (!background) setImpactLoading(true);
    setImpactError("");
    try {
      const next = await adminFetch("/admin/content/autonomous/impact?limit=100");
      if (request !== impactRequest.current) return;
      setImpactData(next);
    } catch (err) {
      if (request !== impactRequest.current) return;
      setImpactError(err.message);
    } finally {
      if (request === impactRequest.current) setImpactLoading(false);
    }
  }, []);

  useEffect(() => {
    loadImpact();
  }, []);

  useEffect(() => {
    void load();
    return () => {
      listRequest.current += 1;
    };
  }, [load]);

  useEffect(() => {
    setReviewNote("");
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return undefined;
    }
    // Stale-response guard: clicking row A then B can resolve A's fetch last,
    // leaving A's draft rendered while B is highlighted (decisions were
    // already safe server-side via the run-id 409; this fixes the display).
    let stale = false;
    const request = { id: selectedId };
    detailInFlight.current = request;
    setDetail((current) => (current?.id === selectedId ? current : null));
    setDetailLoading(true);
    adminFetch(`/admin/content/autonomous/review/${selectedId}`)
      .then((next) => {
        if (stale) return;
        setDetail(next.item);
      })
      .catch((err) => {
        if (!stale) setContentError(err.message);
      })
      .finally(() => {
        if (detailInFlight.current === request) detailInFlight.current = null;
        if (!stale) setDetailLoading(false);
      });
    return () => {
      stale = true;
      if (detailInFlight.current === request) detailInFlight.current = null;
    };
  }, [selectedId, detailVersion]);

  const submitDecision = async (decision) => {
    const holdDismiss = decision === "dismiss" && blogHoldDismissable(selected);
    if ((!holdDismiss && (view !== "review" || selected?.action_type === "new_supporting_blog")) || !selectedId || actionPending || loading)
      return;
    listRequest.current += 1;
    setActionPending(decision);
    setDecisionError(null);
    try {
      const next = await adminFetch(`/admin/content/autonomous/review/${selectedId}/decision`, {
        method: "POST",
        // Bind the decision to the run currently displayed — the server rejects
        // it if a requeue/re-run replaced it since this view loaded.
        body: { decision, note: reviewNote, run_id: selected?.run?.id || null },
      });
      if (currentLoad.current !== load || selectedIdRef.current !== selectedId) return;
      setDetail(next.item);
      setReviewNote("");
      await load();
    } catch (err) {
      setDecisionError({ id: selectedId, text: err.message });
    } finally {
      setActionPending("");
    }
  };

  const items = data?.items || [];
  const selected = detail || items.find((item) => item.id === selectedId);

  const busy = loading || impactLoading;

  useVisiblePageRefresh(
    () => {
      if (busy || actionPending) return undefined;
      return Promise.all([load(true), loadImpact(true)]);
    },
    { intervalMs: 120_000 },
  );
  // A new view starts from its own first page. Resetting while rendering means
  // no request goes out for the new view with the old one's filters.
  const [shownView, setShownView] = useState(view);
  if (view !== shownView) {
    setShownView(view);
    setMobileDetailOpen(false);
    setOffset(0);
    setStatus(initialStatus(view));
    setDetail(null);
    setReviewNote("");
  }
  const openContent = (id) => {
    setSelectedId(id);
    setMobileDetailOpen(true);
  };
  const retryCurrent = () => {
    if (busy) return undefined;
    if (view === "impact") return loadImpact();
    return load();
  };

  return (
    <UiSurface>
      {error && <ActionFeedback error onRetry={retryCurrent}>{error}</ActionFeedback>}

      {/* ── Content Queue ── */}
      {(view === "content" || view === "review") && (
        <ContentTab
          data={data}
          items={items}
          mobileDetailOpen={mobileDetailOpen}
          status={status}
          setStatus={setStatus}
          setOffset={setOffset}
          loading={loading}
          selectedId={selectedId}
          openContent={openContent}
          offset={offset}
          setMobileDetailOpen={setMobileDetailOpen}
          selected={selected}
          detailLoading={detailLoading}
          view={view}
          reviewNote={reviewNote}
          setReviewNote={setReviewNote}
          actionPending={actionPending}
          decisionError={decisionError?.id === selectedId ? decisionError.text : ""}
          submitDecision={submitDecision}
        />
      )}

      {/* ── Ranking Impact ── */}
      {view === "impact" && <ImpactTab impactData={impactData} impactLoading={impactLoading} />}
    </UiSurface>
  );
}
