// admin-ui-standard: v1
/**
 * <PendingDraftsTab> — "Pending Drafts" tab inside /admin/agents.
 *
 * The owner-approval queue for message_drafts rows parked at
 * status='pending' (click follow-ups, campaign/upsell drafts, seasonal
 * reactivation, estimate clarify asks, photo-text triage replies, legacy
 * webhook drafts). The
 * approve/revise/reject API (/api/admin/drafts) has existed since the
 * lanes shipped — this is its first list surface; until now a pending
 * draft was reachable only through a ?draftId= deep link nothing
 * generated. Approving or revising SENDS the SMS through the full
 * messaging gate server-side; both actions confirm first. Mutations are
 * owner-only at the route (requireAdmin) — a 403 here means a
 * technician session.
 */
import AdminLink from "../../components/admin/AdminLink";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ActionSlider from "../../components/admin/ActionSlider";
import { ActionFeedback, Badge, Button, Card, CardBody, SearchInput, Textarea, UiSurface, cn } from "../../components/ui";
import StatusStrip from "./agents/StatusStrip";
import { matchesRecordQuery } from "@search-query";
import { adminFetch } from "../../utils/admin-fetch";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";

const LINK_CLASS = "inline-flex min-h-11 items-center text-14 font-medium text-[var(--waves-ocean)] no-underline hover:underline u-focus-ring";

// Lane = which pipeline parked the draft. campaign_type is authoritative
// when present (the campaign writers: 'reactivation' | 'upsell'); the
// click-followup, estimate-clarify and photo-triage writers store NO
// campaign_type and identify their rows by intent alone (click-followup.js,
// estimate-clarify-asks.js, photo-text-triage.js), and the webhook/reply
// drafter rows carry only a classifier intent — those fall through to the
// reply lane.
const INTENT_LANES = {
  click_followup: "click_followup",
  estimate_clarify: "estimate_clarify",
  photo_triage: "photo_triage",
  visit_hold_checkin: "visit_hold_checkin",
};

function laneOf(draft) {
  if (draft.campaignType) return draft.campaignType;
  return INTENT_LANES[draft.intent] || "reply_draft";
}

const LANE_LABELS = {
  click_followup: "Click follow-up",
  upsell: "Upsell",
  reactivation: "Seasonal",
  estimate_clarify: "Estimate clarify",
  photo_triage: "Photo triage",
  visit_hold_checkin: "Hold check-in",
  reply_draft: "Reply draft",
};

function laneLabel(lane) {
  return LANE_LABELS[lane] || String(lane).replace(/_/g, " ");
}

function intentLabel(draft) {
  return String(draft.intent || "").replace(/_/g, " ");
}

// Search covers the loaded drafts: who it goes to, what it says and its lane.
function matchesSearch(draft, query) {
  return matchesRecordQuery([
    draft.customerName, laneLabel(laneOf(draft)), intentLabel(draft),
    draft.inboundMessage, draft.draftResponse, draft.contextSummary,
  ], query, { phones: [draft.recipientPhone || draft.customerPhone] });
}

// Deep link that keeps the composer on the draft's own thread: phone pins
// the recipient; the From comes from the composer's own draft fetch
// (resolvedFromNumber/-Label are server-config-resolved on GET /:id), so
// the link carries no number literal and the client's hardcoded list is
// never the authority.
function communicationsHref(draft) {
  const params = new URLSearchParams({ draftId: draft.id });
  const to = draft.recipientPhone || draft.customerPhone;
  if (to) params.set("phone", to);
  return `/admin/communications?${params.toString()}`;
}

// Matches the assessments page's own ASSESSMENT_TYPES
// (client/src/pages/admin/PhotoAssessmentsPage.jsx), which already handles
// ?open=tree_shrub:<id>.
const ASSESSMENT_TYPES = new Set(["lawn", "pest", "tree_shrub"]);

// Photo-triage drafts carry the assessment they were written from
// (flags.assessment_type / assessment_id, stamped server-side by
// photo-text-triage.js); the link opens its detail sheet on the
// assessments page (?open=<type>:<id>). Every other draft renders nothing.
function AssessmentLink({ draft }) {
  const type = draft.flags?.assessment_type;
  const id = draft.flags?.assessment_id;
  if (draft.intent !== "photo_triage" || !ASSESSMENT_TYPES.has(type) || !id) return null;
  const params = new URLSearchParams({ open: `${type}:${id}` });
  return (
    <AdminLink href={`/admin/lawn-assessments?${params.toString()}`} className={LINK_CLASS}>
      View assessment
    </AdminLink>
  );
}

function timeLabel(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function Bubble({ label, text, reply = false }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-14 font-medium text-ink-secondary">{label}</div>
      <div
        className={cn(
          "rounded-md border-hairline border-zinc-200 px-3 py-2 text-16 text-zinc-900 whitespace-pre-wrap [overflow-wrap:anywhere]",
          reply ? "bg-[var(--surface-active)]" : "bg-surface-hover"
        )}
      >
        {text || <span className="text-ink-secondary">(none)</span>}
      </div>
    </div>
  );
}

function DraftHeader({ draft }) {
  const lane = laneOf(draft);
  const toPhone = draft.recipientPhone || draft.customerPhone;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 text-16 font-semibold text-zinc-900 [overflow-wrap:anywhere]">{draft.customerName || "Unknown customer"}</span>
        <Badge>{laneLabel(lane)}</Badge>
        {draft.intent && lane === "reply_draft" && <Badge tone="accent">{intentLabel(draft)}</Badge>}
      </div>
      <div className="mt-0.5 flex flex-wrap gap-x-3 text-14 text-ink-secondary u-nums">
        {toPhone && <span>{toPhone}</span>}
        <span>{timeLabel(draft.createdAt)}</span>
      </div>
    </div>
  );
}

function RevisionEditor({ text, busy, onChange, onSend, onCancel }) {
  return (
    <div className="flex flex-col gap-2">
      <Textarea aria-label="Revised text" value={text} onChange={(e) => onChange(e.target.value)} rows={4} />
      <ActionSlider
        label="Revision actions"
        actions={[
          { key: "send", label: "Send revised", disabled: busy || !text.trim(), onClick: onSend },
          { key: "cancel", label: "Cancel", quiet: true, disabled: busy, onClick: onCancel },
        ]}
      />
    </div>
  );
}

function DraftCard({ draft, busy, onApprove, onRevise, onReject, onRevisionStateChange }) {
  const [revising, setRevising] = useState(false);
  const [revisedText, setRevisedText] = useState("");

  useEffect(() => () => {
    onRevisionStateChange(draft.id, false);
  }, [draft.id, onRevisionStateChange]);

  const startRevision = () => {
    onRevisionStateChange(draft.id, true);
    setRevising(true);
    setRevisedText(draft.draftResponse || "");
  };
  const cancelRevision = () => {
    onRevisionStateChange(draft.id, false);
    setRevising(false);
    setRevisedText("");
  };
  // Gauge-written photo-triage drafts (flags.gauge_version) are
  // approve-as-written or reject — the server refuses a revision
  // (PHOTO_TRIAGE_NOT_REVISABLE). Older ones stay revisable.
  const revisable = !(draft.intent === "photo_triage" && draft.flags?.gauge_version);
  const grow = revisable ? "whitespace-nowrap max-md:!flex-auto" : "whitespace-nowrap max-md:!flex-1";

  return (
    <Card>
      <CardBody className="flex flex-col gap-3">
        <DraftHeader draft={draft} />
        <div className={cn("grid gap-3", draft.inboundMessage && "lg:grid-cols-2")}>
          {draft.inboundMessage && <Bubble label="Customer" text={draft.inboundMessage} />}
          <Bubble label="Draft to send" text={draft.draftResponse} reply />
        </div>
        {draft.contextSummary && <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">{draft.contextSummary}</div>}
        {revising ? (
          <RevisionEditor
            text={revisedText}
            busy={busy}
            onChange={setRevisedText}
            onSend={() => onRevise(draft, revisedText.trim())}
            onCancel={cancelRevision}
          />
        ) : (
          <div className="flex flex-col gap-1 md:flex-row md:items-center md:justify-between md:gap-4">
            {/* Natural widths, so all three fit a phone without a swipe. */}
            <div role="group" aria-label="Draft actions" className="flex min-w-0 gap-2 u-mobile-slider">
              <Button className={grow} disabled={busy} onClick={() => onApprove(draft)}>Approve &amp; send</Button>
              {revisable && <Button className={grow} disabled={busy} onClick={startRevision}>Revise</Button>}
              <Button variant="ghost" className={grow} disabled={busy} onClick={() => onReject(draft)}>Reject</Button>
            </div>
            <div className="flex flex-wrap gap-x-4">
              <a href={communicationsHref(draft)} className={LINK_CLASS}>
                Open in Communications
              </a>
              <AssessmentLink draft={draft} />
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function approvalQuestion(draft) {
  const to = draft.recipientPhone || draft.customerPhone || "the customer";
  // Clarify drafts may be narrowed at dispatch: if the customer already
  // answered some questions, the lane's deterministic composer trims the
  // copy to what's STILL missing before sending (designed behavior —
  // estimate-clarify-asks.js claimClarifyDispatch).
  return draft.intent === "estimate_clarify"
      ? `Send this clarify ask to ${to}? If the customer already answered part of it, only the still-missing questions are sent.`
      : `Send this draft to ${to} as-is?`;
}

export default function PendingDraftsTab() {
  const [drafts, setDrafts] = useState([]);
  const { ask, dialog } = useAdminDialogs(drafts);
  const [pendingCount, setPendingCount] = useState(0);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [laneFilter, setLaneFilter] = useState("all");
  const [query, setQuery] = useState("");
  // Monotonic load sequence: a mutation bumps it, and a GET that started
  // before the bump throws its response away — otherwise a background read in
  // flight across an approve could resolve late and restore the actioned
  // card (already sent/rejected) to the list.
  const loadSeq = useRef(0);
  const revisionEditRef = useRef({ epoch: 0, openIds: new Set() });
  const [openRevisionIds, setOpenRevisionIds] = useState(() => new Set());

  const setRevisionOpen = useCallback((draftId, open) => {
    const current = revisionEditRef.current;
    if (current.openIds.has(draftId) === open) return;
    const openIds = new Set(current.openIds);
    if (open) openIds.add(draftId);
    else openIds.delete(draftId);
    revisionEditRef.current = { epoch: current.epoch + 1, openIds };
    setOpenRevisionIds(openIds);
  }, []);

  const load = useCallback(async ({ background = false, visibleCount = 0 } = {}) => {
    const editEpoch = revisionEditRef.current.epoch;
    const revisionBlocksRefresh = () => background && (
      editEpoch !== revisionEditRef.current.epoch || revisionEditRef.current.openIds.size > 0
    );
    if (revisionBlocksRefresh()) return;
    const seq = ++loadSeq.current;
    if (!background) setLoading(true);
    setError(null);
    try {
      let data = await adminFetch("/admin/drafts?status=pending");
      const refreshed = [...(Array.isArray(data?.drafts) ? data.drafts : [])];
      const seen = new Set(refreshed.map((draft) => draft.id));
      while (background && refreshed.length < visibleCount && data?.nextCursor) {
        if (seq !== loadSeq.current || revisionBlocksRefresh()) return;
        const cursor = data.nextCursor;
        const next = await adminFetch(`/admin/drafts?status=pending&before=${encodeURIComponent(cursor)}`);
        const older = Array.isArray(next?.drafts) ? next.drafts : [];
        for (const draft of older) {
          if (!seen.has(draft.id)) {
            seen.add(draft.id);
            refreshed.push(draft);
          }
        }
        data = next;
        if (next?.nextCursor === cursor || older.length === 0) break;
      }
      if (seq !== loadSeq.current || revisionBlocksRefresh()) return;
      setDrafts(refreshed);
      setPendingCount(Number(data?.pendingCount) || 0);
      setNextCursor(data?.nextCursor || null);
    } catch (err) {
      if (seq === loadSeq.current && !revisionBlocksRefresh()) {
        setError(err.message || "Failed to load drafts");
      }
    } finally {
      // The winning read also finishes any foreground load it superseded.
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  // The API pages newest-first, 50 at a time, by a server-issued
  // (created_at, id) cursor — a client-derived offset would shift under
  // concurrent inserts/approvals and could loop on duplicates forever.
  // Without paging, older drafts past the first page silently starve.
  const loadOlder = useCallback(async () => {
    if (!nextCursor) return;
    const seq = ++loadSeq.current;
    setLoadingMore(true);
    try {
      const data = await adminFetch(`/admin/drafts?status=pending&before=${encodeURIComponent(nextCursor)}`);
      if (seq !== loadSeq.current) return; // superseded by a mutation
      const older = Array.isArray(data?.drafts) ? data.drafts : [];
      setPendingCount(Number(data?.pendingCount) || 0);
      setNextCursor(data?.nextCursor || null);
      setDrafts((current) => {
        const seen = new Set(current.map((d) => d.id));
        return [...current, ...older.filter((d) => !seen.has(d.id))];
      });
    } catch (err) {
      setNotice({ tone: "err", text: err.message || "Failed to load older drafts" });
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor]);

  useEffect(() => {
    load();
  }, [load]);

  const hasOpenRevision = drafts.some((draft) => openRevisionIds.has(draft.id));
  useVisiblePageRefresh(() => load({ background: true, visibleCount: drafts.length }), {
    intervalMs: 30_000,
    enabled: busyId === null && ![loading, loadingMore, hasOpenRevision, dialog].some(Boolean),
  });

  const lanes = useMemo(() => {
    const seen = new Map();
    for (const d of drafts) {
      const lane = laneOf(d);
      seen.set(lane, (seen.get(lane) || 0) + 1);
    }
    return [...seen.entries()];
  }, [drafts]);

  // A filtered lane whose last draft was just actioned would otherwise
  // strand the tab on an empty view (the chips row hides itself when only
  // one lane remains) — a vanished selection falls back to All.
  const effectiveFilter = lanes.some(([lane]) => lane === laneFilter) ? laneFilter : "all";
  // A card with an open revision stays listed: hiding it would drop the typed text.
  const visible = drafts.filter((d) => ["all", laneOf(d)].includes(effectiveFilter)
    && (openRevisionIds.has(d.id) || matchesSearch(d, query)));

  // 409 = another session (or an auto-send race) already actioned the
  // draft; 422 = a campaign gate retired the row as terminally ineligible.
  // Both mean the card no longer reflects reality — reload the live queue.
  // 503 = the pre-send gate was unreachable and the draft was left
  // pending; the card stays for a retry.
  const runAction = useCallback(async (draft, label, fn) => {
    loadSeq.current += 1; // invalidate any in-flight list read
    setBusyId(draft.id);
    setNotice(null);
    try {
      await fn();
      setNotice({ tone: "ok", text: `${label} — ${draft.customerName || "draft"}` });
      setDrafts((current) => current.filter((d) => d.id !== draft.id));
      setPendingCount((n) => Math.max(0, n - 1));
    } catch (err) {
      setNotice({ tone: "err", text: err.message || `${label} failed` });
      if (err.status === 409 || err.status === 422) load();
    } finally {
      setBusyId(null);
    }
  }, [load]);

  const approve = useCallback(async (draft) => {
    const ok = await ask(approvalQuestion(draft), { confirmLabel: "Send draft" });
    if (!ok) return;
    runAction(draft, "Sent", () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/approve`, { method: "PUT" }));
  }, [ask, runAction]);

  const revise = useCallback(async (draft, revisedResponse) => {
    const to = draft.recipientPhone || draft.customerPhone || "the customer";
    const ok = await ask(`Send the revised text to ${to}?`, { confirmLabel: "Send revision" });
    if (!ok) return;
    runAction(draft, "Sent (revised)", () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/revise`, {
      method: "PUT",
      body: JSON.stringify({ revisedResponse }),
    }));
  }, [ask, runAction]);

  const reject = useCallback(async (draft) => {
    const ok = await ask("Reject this draft? Nothing is sent.", { confirmLabel: "Reject draft" });
    if (!ok) return;
    runAction(draft, "Rejected", () => adminFetch(`/admin/drafts/${encodeURIComponent(draft.id)}/reject`, { method: "PUT" }));
  }, [ask, runAction]);

  return (
    <UiSurface density="comfortable" className="flex flex-col gap-3 pb-6">
      {dialog}
      <SearchInput value={query} onChange={(e) => setQuery(e.target.value)} />
      {lanes.length > 1 && (
        <StatusStrip
          label="Draft type"
          value={effectiveFilter}
          onChange={setLaneFilter}
          chips={[{ key: "all", label: "All" }, ...lanes.map(([lane]) => ({ key: lane, label: laneLabel(lane) }))]}
          counts={{ all: drafts.length, ...Object.fromEntries(lanes) }}
          alertKeys={[]}
        />
      )}
      <div className="text-14 font-semibold text-zinc-900 u-nums">
        {loading && drafts.length === 0 ? "Loading pending drafts" : `${pendingCount} pending draft${pendingCount === 1 ? "" : "s"}`}
        {!loading && drafts.length < pendingCount && (
          <span className="font-normal text-ink-secondary"> (showing {drafts.length})</span>
        )}
      </div>

      {notice && <ActionFeedback error={notice.tone === "err"}>{notice.text}</ActionFeedback>}
      {error && (
        <div className="flex items-center justify-between gap-3 text-14 text-alert-fg" role="alert">
          <span>{error}</span>
          <Button onClick={load} disabled={loading || busyId !== null}>
            Retry
          </Button>
        </div>
      )}

      {!loading && !error && visible.length === 0 && (
        <Card>
          <CardBody className="text-14 text-ink-secondary">{drafts.length ? "No loaded drafts match your search." : "No pending drafts."}</CardBody>
        </Card>
      )}

      {visible.map((draft) => (
        <DraftCard
          // draftResponse participates in the key: a server-side clarify
          // rewrite (409 -> reload) must REMOUNT the card so stale
          // revising/revisedText state can't send the old multi-question
          // copy against the narrowed missing set.
          key={`${draft.id}:${draft.draftResponse || ""}`}
          draft={draft}
          // EVERY card locks while any mutation is in flight: busyId can
          // name only one draft, so a second action started meanwhile
          // would overwrite it and whichever request finished first would
          // re-enable the other cards with one request still pending — reopening
          // the stale-reload window the seq guard closes.
          busy={busyId !== null || loading || loadingMore}
          onApprove={approve}
          onRevise={revise}
          onReject={reject}
          onRevisionStateChange={setRevisionOpen}
        />
      ))}

      {!loading && nextCursor && (
        <Button className="w-full md:w-auto md:self-start" onClick={loadOlder} disabled={loadingMore || busyId !== null}>
          {loadingMore ? "Loading older drafts" : "Load older drafts"}
        </Button>
      )}
    </UiSurface>
  );
}
