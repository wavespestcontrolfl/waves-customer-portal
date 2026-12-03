/**
 * <DispatchBoardPage>— the new "Board" tab content. Owns nothing
 * directly; delegates state to useDispatchBoard() and rendering to
 * the dispatch component family.
 *
 * Phase 2 scope shipped: roster + map + action queue + job drawer +
 * tech drawer + drag-to-reassign on the map. Out of scope (still):
 * color borders on roster cards (green/amber/red), revenue/KPI
 * strips, mobile responsiveness.
 *
 * Drag-to-reassign:
 *   draggingJobId state tracks an in-flight drag started by a job
 *   marker on the map. While set, every TechCard renders a drop-zone
 *   affordance (dashed waves-blue ring). On a successful drop,
 *   handleJobDropOnTech PUTs /api/admin/dispatch/jobs/:id/assign
 *   (PR #320). The dispatch:job_update broadcast (PR #322) re-colors
 *   the pin for every connected dispatcher; this dispatcher's local
 *   board updates the same way.
 *
 *   Errors are surfaced via assignError state (a transient banner at
 *   the top of the page). 409 (terminal job) and 400 (inactive tech)
 *   are normal user-facing conditions — alert via the banner instead
 *   of swallowing.
 *
 * Tier 1 V2 styling.
 */
import React, { useCallback, useState } from "react";
import { useDispatchBoard } from "../../hooks/useDispatchBoard";
import DispatchBoardLayout from "../../components/dispatch/DispatchBoardLayout";
import TechRosterPane from "../../components/dispatch/TechRosterPane";
import DispatchMap from "../../components/dispatch/DispatchMap";
import ActionQueuePane from "../../components/dispatch/ActionQueuePane";
import JobDrawer from "../../components/dispatch/JobDrawer";
import TechDrawer from "../../components/dispatch/TechDrawer";
import { ActionFeedback } from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminAuthHeaders() {
  const token = localStorage.getItem("waves_admin_token");
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

export default function DispatchBoardPage({ onOpenCloseout: onOpenCloseoutProp = null } = {}) {
  const feedbackRetryEnabled =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("feedback") === "1";
  const {
    techs,
    jobs,
    jobsById,
    selectedTechId,
    setSelectedTechId,
    selectedJobId,
    setSelectedJobId,
    loading,
    error,
    refreshTechs,
    boardStatus,
  } = useDispatchBoard();

  // Stable callback so memoized <TechCard>doesn't see a new prop on
  // every parent render.
  const handleSelectTech = useCallback(
    (id) => setSelectedTechId((cur) => (cur === id ? null : id)),
    [setSelectedTechId],
  );

  const handleSelectJob = useCallback(
    (id) => setSelectedJobId(id),
    [setSelectedJobId],
  );

  const handleOpenCloseout = useCallback(
    (alert) => {
      if (!alert?.job_id) return;
      if (typeof onOpenCloseoutProp === "function") {
        onOpenCloseoutProp(alert);
        return;
      }
      const expectedPrefix = "/admin/dispatch?tab=schedule&";
      const closeoutUrl = typeof alert.closeout_url === "string" && alert.closeout_url.startsWith(expectedPrefix)
        ? alert.closeout_url
        : (() => {
            const params = new URLSearchParams({ tab: "schedule" });
            const rawDate = String(alert.scheduled_date || alert.payload?.scheduled_date || "").slice(0, 10);
            if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) params.set("date", rawDate);
            params.set("completeService", String(alert.job_id));
            return `/admin/dispatch?${params.toString()}`;
          })();
      if (typeof window !== "undefined") window.location.assign(closeoutUrl);
    },
    [onOpenCloseoutProp],
  );

  const handleCloseJob = useCallback(
    () => setSelectedJobId(null),
    [setSelectedJobId],
  );

  const handleCloseTech = useCallback(
    () => setSelectedTechId(null),
    [setSelectedTechId],
  );

  // ---- Drag-to-reassign ----
  // draggingJobId is the source of truth for "a drag is currently
  // happening." Used by TechRosterPane to flip every TechCard into
  // drop-zone mode. Reset to null on dragend regardless of drop
  // outcome (success refetches via broadcast; miss is a no-op).
  const [draggingJobId, setDraggingJobId] = useState(null);
  const [boardRetrying, setBoardRetrying] = useState(false);
  const [assignError, setAssignError] = useState(null);
  // Plain notes the server sent with a SAVED drag-reassign (e.g. a tech who does not work that day).
  const [assignNotice, setAssignNotice] = useState(null);
  // Bumped after a successful drag-reassign of the job currently
  // open in JobDrawer. The drawer's own state is independent of the
  // board's jobs[] array, so the dispatch:job_update broadcast that
  // re-colors the pin doesn't refresh the drawer. Bumping this
  // counter makes JobDrawer refetch /jobs/:id so the displayed
  // assignee tracks the new tech without close/reopen.
  // Codex P2 on PR #327.
  const [drawerRefetchSignal, setDrawerRefetchSignal] = useState(0);

  const handleJobDragStart = useCallback((jobId) => {
    setDraggingJobId(jobId);
    setAssignError(null);
    setAssignNotice(null);
  }, []);
  const handleJobDragEnd = useCallback(() => {
    setDraggingJobId(null);
  }, []);

  const handleBoardRetry = useCallback(async () => {
    if (boardRetrying) return;
    setBoardRetrying(true);
    try {
      await refreshTechs();
    } finally {
      setBoardRetrying(false);
    }
  }, [boardRetrying, refreshTechs]);

  // Fire the assignment PUT. The endpoint already enforces the same
  // validations the JobDrawer dropdown uses (404 / 409 / 400) and
  // emits dispatch:job_update on success — so the local board AND
  // every other dispatcher's board re-color the pin. We don't
  // optimistically mutate jobs[] here because the broadcast handles it.
  const handleJobDropOnTech = useCallback(
    async (jobId, techId) => {
      if (!jobId || !techId) return;
      try {
        const res = await fetch(
          `${API_BASE}/admin/dispatch/jobs/${jobId}/assign`,
          {
            method: "PUT",
            headers: adminAuthHeaders(),
            body: JSON.stringify({ technicianId: techId }),
          },
        );
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        // Saved. Show any warning lines the server sent (the save is not undone).
        const saved = await res.json().catch(() => null);
        const warnings = Array.isArray(saved?.warnings) ? saved.warnings.filter((w) => typeof w === "string" && w) : [];
        setAssignNotice(warnings.length ? warnings.join(" ") : null);
        // Refresh roster/job counts immediately so TechCard totals don't wait on a socket round-trip (P2).
        refreshTechs();
        // If the drawer is open on the same job we just reassigned,
        // bump its refetch signal so it re-pulls the enriched job
        // detail and shows the new assignee. The board pin re-colors
        // via dispatch:job_update broadcast (PR #322), but the drawer
        // owns its own /jobs/:id state and isn't on that broadcast.
        if (jobId === selectedJobId) {
          setDrawerRefetchSignal((c) => c + 1);
        }
      } catch (err) {
        setAssignError(err.message || "Reassignment failed");
      }
    },
    [selectedJobId, refreshTechs],
  );

  if (loading) {
    return (
      <div className="bg-surface-page text-14 text-ink-tertiary p-10 text-center">
        Loading dispatch board…
      </div>
    );
  }
  if (error) {
    if (feedbackRetryEnabled) {
      return (
        <ActionFeedback
          error
          onRetry={boardRetrying ? undefined : handleBoardRetry}
          className="justify-center bg-surface-page p-10 text-center"
        >
          {boardRetrying
            ? "Retrying dispatch board…"
            : `Failed to load dispatch board: ${error}`}
        </ActionFeedback>
      );
    }
    return (
      <div className="bg-surface-page text-14 text-alert-fg p-10 text-center">
        Failed to load dispatch board: {error}
      </div>
    );
  }

  return (
    <>
      {(boardStatus === "reconnecting" || boardStatus === "stale") && (
        <div
          role="status"
          className="shrink-0 bg-surface-page text-ink-secondary text-14 px-4 py-2 border-b border-zinc-200"
        >
          {boardStatus === "reconnecting"
            ? "Reconnecting… The board may be out of date."
            : "Updating the board…"}
        </div>
      )}
      {assignNotice && (
        <div
          role="status"
          className="shrink-0 bg-surface-page text-ink-secondary text-12 px-4 py-2 border-b border-zinc-200 cursor-pointer"
          onClick={() => setAssignNotice(null)}
          title="Click to dismiss"
        >
          {assignNotice}
        </div>
      )}
      {assignError && (
        <div
          role="alert"
          className="shrink-0 bg-alert-fg text-white text-12 px-4 py-2 cursor-pointer"
          onClick={() => setAssignError(null)}
          title="Click to dismiss"
        >
          Reassignment failed: {assignError}
        </div>
      )}
      <DispatchBoardLayout
        left={
          <TechRosterPane
            techs={techs}
            jobsById={jobsById}
            selectedTechId={selectedTechId}
            onSelect={handleSelectTech}
            draggingJobId={draggingJobId}
          />
        }
        center={
          <DispatchMap
            techs={techs}
            jobs={jobs}
            selectedTechId={selectedTechId}
            onSelectTech={handleSelectTech}
            onSelectJob={handleSelectJob}
            onJobDragStart={handleJobDragStart}
            onJobDragEnd={handleJobDragEnd}
            onJobDropOnTech={handleJobDropOnTech}
          />
        }
        right={(
          <ActionQueuePane
            onOpenJob={handleSelectJob}
            onOpenCloseout={handleOpenCloseout}
            feedbackRetryEnabled={feedbackRetryEnabled}
          />
        )}
      />{" "}
      <JobDrawer
        jobId={selectedJobId}
        onClose={handleCloseJob}
        refetchSignal={drawerRefetchSignal}
      />{" "}
      <TechDrawer
        techId={selectedTechId}
        onClose={handleCloseTech}
        onAbsenceChanged={refreshTechs}
      />{" "}
    </>
  );
}
