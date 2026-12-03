import React, { useState, useEffect, useCallback, useRef } from "react";
import { cleanSearchInput, matchesRecordQuery, tokenizeSearch } from "@search-query";
import {
  Award,
  Building2,
  CalendarDays,
  MessageSquareText,
  CheckCircle2,
  Download,
  RefreshCw,
  Search,
  Send,
  Star,
  UserCheck,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import {
  Badge,
  Button,
  buttonStyles,
  Card,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select as UiSelect,
  Textarea,
  UiSurface,
} from "../../components/ui";
import ReviewVelocityEngine from "./ReviewVelocityEngine";
import ReviewDraftsPanel from "./ReviewDraftsPanel";
import GBPManagementPanel from "./GBPManagement";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
const API_BASE = import.meta.env.VITE_API_URL || "/api";

// Flat leaf sections (one per content tab). `activeTab` holds a LEAF key, so
// every {activeTab === "..."} render block below is unchanged.
const REVIEWS_LEAF_SECTIONS = [
  {
    key: "reviews",
    label: "Reviews",
    Icon: Star,
  },
  {
    key: "gbp",
    label: "GBP",
    Icon: Building2,
  },
  {
    key: "outreach",
    label: "Requests",
    Icon: Send,
  },
  {
    key: "incentives",
    label: "Incentives",
    Icon: Award,
  },
  {
    key: "drafts",
    label: "Tech-voice texts",
    Icon: MessageSquareText,
  },
];

// The flat leaf bar is grouped into parent sections, each revealing its leaf
// tabs in a sub-row. The primary "reviews" group stays first.
const REVIEWS_TAB_GROUPS = [
  {
    key: "reviews",
    label: "Reviews",
    Icon: Star,
    tabs: ["reviews"],
  },
  {
    key: "outreach",
    label: "Outreach",
    Icon: Send,
    tabs: ["outreach", "incentives", "drafts"],
  },
  {
    key: "gbp",
    label: "GBP",
    Icon: Building2,
    tabs: ["gbp"],
  },
];
const REVIEWS_LEAF_BY_KEY = Object.fromEntries(
  REVIEWS_LEAF_SECTIONS.map((s) => [s.key, s]),
);
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const text = await r.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON body (proxy/gateway error page, stale cached bundle, timeout).
        // Surface the HTTP status instead of a raw "Unexpected token" parse error.
        throw new Error(
          r.ok
            ? "Unexpected non-JSON response from server"
            : `HTTP ${r.status}`,
        );
      }
    }
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  });
}
function timeAgo(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  const mins = Math.floor((Date.now() - d) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  if (months === 1) return "1 month ago";
  return `${months} months ago`;
}
function Stars({ count, size = 16 }) {
  return (
    <span className="inline-flex items-center gap-[2px]">
      {Array.from(
        {
          length: 5,
        },
        (_, i) => (
          <Star
            key={i}
            size={size}
            className={
              i < count ? "fill-current text-warn-fg" : "text-zinc-300"
            }
            strokeWidth={1.8}
          />
        ),
      )}
    </span>
  );
}

// --- Stat Card ---
function StatCard({ label, value, sub, color }) {
  return (
    <Card className="min-w-[150px] flex-1 p-5">
      {" "}
      <div className="text-ink-secondary text-ui-body mb-[8px]">
        {label}
      </div>{" "}
      <div className={`text-[28px] font-medium${color ? ` ${color}` : ""}`}>
        {value}
      </div>
      {sub && (
        <div className="text-ink-secondary text-ui-body mt-[4px]">{sub}</div>
      )}
    </Card>
  );
}

// --- Star Breakdown Bar ---
function BreakdownBar({ star, count, max }) {
  const pct = max > 0 ? (count / max) * 100 : 0;
  return (
    <div className="flex items-center gap-[8px] mb-[4px]">
      {" "}
      <span className="text-ui-body text-ink-secondary w-[16px] text-right">
        {star}
      </span>{" "}
      <Star size={14} className="fill-current text-warn-fg" />{" "}
      <progress
        className="h-2 flex-1 accent-zinc-900"
        value={pct}
        max="100"
        aria-label={`${star} star reviews`}
      />{" "}
      <span className="text-ui-body text-ink-secondary w-[24px] text-right">
        {count}
      </span>{" "}
    </div>
  );
}

// --- Location Card ---
function LocationCard({ loc, breakdown, onRequestReview }) {
  const maxCount = breakdown ? Math.max(...Object.values(breakdown), 1) : 1;
  return (
    <Card className="w-full p-5 sm:max-w-[300px]">
      {" "}
      <div className="text-ui-body font-medium text-zinc-900 mb-[4px]">
        {loc.name}
      </div>{" "}
      <div className="flex items-center gap-[8px] mb-[12px]">
        {" "}
        <span className="text-[20px] font-medium text-zinc-900">
          {loc.avgRating}
        </span>{" "}
        <Stars count={Math.round(Number(loc.avgRating))} size={14} />{" "}
        <span className="text-ui-body text-ink-secondary">
          ({loc.count})
        </span>{" "}
      </div>{" "}
      <div className="mb-[16px]">
        {[5, 4, 3, 2, 1].map((s) => (
          <BreakdownBar
            key={s}
            star={s}
            count={breakdown?.[String(s)] || 0}
            max={maxCount}
          />
        ))}
      </div>{" "}
      <div className="flex gap-[8px]">
        {" "}
        <Button
          onClick={() => onRequestReview(loc)}
          variant="primary"
          className="flex-[1]"
        >
          Request Review
        </Button>
        {loc.reviewUrl && (
          <a
            href={loc.reviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonStyles({
              variant: "secondary",
              density: "comfortable",
            })}
          >
            Google
          </a>
        )}
      </div>{" "}
    </Card>
  );
}

// --- Auto-reply pipeline chip (review.autoReply from the list API) ---
function autoReplyLabel(a) {
  switch (a.status) {
    case "queued":
      return "Auto-reply queued";
    case "drafted":
      return "Shadow draft";
    case "posted":
      return "Auto-replied";
    case "parked":
      return a.reason === "low_rating"
        ? "Needs you (low rating)"
        : a.reason === "unrated"
          ? "Needs you (unrated)"
          : a.reason === "low_rating_requested"
            ? "Needs you (low rating — draft you asked for)"
            : a.reason === "unrated_requested"
              ? "Needs you (unrated — draft you asked for)"
              : a.reason === "below_threshold"
                ? "Needs you (below auto-post threshold)"
                : a.reason === "agent_ops_draft"
                  ? "Needs you (Agent Ops draft — Post now re-checks it)"
                  : "Needs you";
    case "failed":
      return "Auto-reply retrying";
    case "skipped":
      return "Auto-reply skipped";
    case "retracted":
      return "Reply retracted";
    default:
      return `Auto-reply: ${a.status}`;
  }
}
// Mapping onto the kit's 4 Badge tones (neutral | strong | warn | alert).
// Main distinguished 7 statuses by color; "posted" (done) gets strong,
// "parked" (routine — needs staff review, not an error: low rating,
// unrated, below threshold, or an Agent Ops draft) gets warn, "failed" (a
// genuine send failure, currently retrying) gets alert, everything else
// stays neutral.
function autoReplyTone(a) {
  if (a.status === "posted") return "strong";
  if (a.status === "parked") return "warn";
  if (a.status === "failed") return "alert";
  return "neutral";
}
function autoReplyTitle(a) {
  const bits = [];
  if (a.reason) bits.push(`reason: ${a.reason.replace(/_/g, " ")}`);
  if (a.mode) bits.push(`mode: ${a.mode.replace(/_/g, " ")}`);
  if (a.dueAt && a.status === "queued")
    bits.push(
      `due ${new Date(a.dueAt).toLocaleString("en-US", {
        timeZone: "America/New_York",
      })} ET`,
    );
  if (a.publishedAt)
    bits.push(
      `posted ${new Date(a.publishedAt).toLocaleString("en-US", {
        timeZone: "America/New_York",
      })} ET`,
    );
  return bits.join(" · ") || "Automatic reply pipeline";
}

function ConfirmActionDialog({
  open,
  title,
  confirmLabel,
  confirmVariant = "primary",
  busy = false,
  busyLabel = "Working...",
  disabled = false,
  onCancel,
  onConfirm,
  children,
}) {
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onCancel();
      }}
      size="sm"
      className="admin-shell-v2 font-sans"
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <DialogBody>{children}</DialogBody>
      <DialogFooter>
        <Button onClick={onCancel} disabled={busy} variant="secondary">
          Cancel
        </Button>
        <Button
          onClick={onConfirm}
          disabled={busy || disabled}
          variant={confirmVariant}
        >
          {busy ? busyLabel : confirmLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

const ET_SHORT_TIME_OPTS = {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  day: "numeric",
};

function autoReplyStatusNote(autoReply) {
  const formattedDue = autoReply.dueAt
    ? new Date(autoReply.dueAt).toLocaleString("en-US", ET_SHORT_TIME_OPTS)
    : "";
  if (autoReply.status === "parked") {
    return autoReply.reason === "persist_failed"
      ? "This reply is LIVE on Google but was not recorded here — confirm it after the next sync, or post / rewrite it."
      : "Google did not answer in time — this reply MAY be live. Check the review after the next sync, or post / rewrite it.";
  }
  if (autoReply.status === "failed") {
    const reasonBit = autoReply.reason
      ? ` (${autoReply.reason.replace(/_/g, " ")})`
      : "";
    const dueBit = formattedDue ? `, next attempt ${formattedDue} ET` : "";
    return `Auto-reply retrying${reasonBit}${dueBit}.`;
  }
  return `Auto-reply scheduled${formattedDue ? ` for ${formattedDue} ET` : ""}.`;
}

const POSTABLE_DRAFT_STATUSES = new Set(["drafted", "parked", "failed", "queued"]);
const RECONCILE_PARK_REASONS = new Set(["google_uncertain", "persist_failed"]);

function shouldShowAutoReplyBanner(review, autoReply) {
  if (!autoReply || review.draftReply) return false;
  if (autoReply.status === "queued" || autoReply.status === "failed") {
    return true;
  }
  return (
    autoReply.status === "parked" &&
    RECONCILE_PARK_REASONS.has(autoReply.reason)
  );
}

function ReviewAutoReplyPanel({
  review,
  autoReply,
  editing,
  autoBusy,
  hasVisibleDraft,
  onUseDraft,
  onRequestPostNow,
  onSkipAuto,
}) {
  if (review.missingSince || review.reply) return null;
  const postNowDisabled = autoBusy || !hasVisibleDraft;
  const postNowLabel = autoBusy ? "Working..." : "Post now";
  const postNowTitle = hasVisibleDraft
    ? "Post to Google now (skips the delay and shadow mode)"
    : "No draft text is ready to preview — wait for a draft or write a reply below";
  if (review.draftReply && !editing) {
    const showAutoActions = Boolean(
      autoReply && POSTABLE_DRAFT_STATUSES.has(autoReply.status),
    );
    return (
      <Card className="p-[10px] mb-[10px]">
        {" "}
        <div className="text-ui-body text-ink-secondary mb-[4px]">
          Saved draft
        </div>{" "}
        <div className="text-ui-body text-zinc-900 whitespace-pre-wrap">
          {review.draftReply}
        </div>{" "}
        {review.draftStale && (
          <div className="mt-[6px] text-ui-body">
            This draft was written before the reviewer changed the review — read
            the current review and edit it before posting.
          </div>
        )}
        <Button onClick={onUseDraft} variant="secondary" className="mt-[8px]">
          Use Draft
        </Button>{" "}
        {showAutoActions && (
          <>
            <Button
              onClick={onRequestPostNow}
              disabled={postNowDisabled}
              title={postNowTitle}
              variant="primary"
              className="mt-[8px] ml-[8px]"
            >
              {postNowLabel}
            </Button>{" "}
            <Button
              onClick={onSkipAuto}
              disabled={autoBusy}
              title="Take this review out of the automatic reply pipeline"
              variant="secondary"
              className="mt-[8px] ml-[4px]"
            >
              Skip auto
            </Button>
          </>
        )}
      </Card>
    );
  }
  if (!shouldShowAutoReplyBanner(review, autoReply)) return null;
  return (
    <div className="text-ui-body text-ink-secondary mb-[8px]">
      {autoReply.draft && (
        <Card className="p-[10px] mb-[8px] text-zinc-900 whitespace-pre-wrap">
          <div className="text-ink-secondary mb-[4px]">
            {autoReply.status === "parked"
              ? "Auto-reply text attempted (needs reconciling)"
              : "Auto-reply draft (publish retrying)"}
          </div>
          {autoReply.draft}
        </Card>
      )}
      {autoReplyStatusNote(autoReply)}{" "}
      <Button
        onClick={onRequestPostNow}
        disabled={postNowDisabled}
        title={postNowTitle}
        variant="primary"
      >
        {postNowLabel}
      </Button>{" "}
      ·{" "}
      <Button onClick={onSkipAuto} disabled={autoBusy} variant="secondary">
        Skip auto
      </Button>
    </div>
  );
}

const LOCATION_LABELS = {
  bradenton: "Lakewood Ranch",
  parrish: "Parrish",
  sarasota: "Sarasota",
  venice: "Venice",
};

function canDismissReview(review, onDismiss) {
  if (!onDismiss || review.missingSince) return false;
  if (
    review.autoReply?.status === "posted" &&
    !["human", "agent_ops"].includes(review.autoReply?.version)
  ) {
    return false;
  }
  if (
    review.autoReply?.status === "parked" &&
    review.autoReply?.reason === "review_edited_after_post"
  ) {
    return false;
  }
  return true;
}

// --- Review Card ---
function ReviewCard({ review, onReplySubmit, onDismiss, onAutoReplyAction }) {
  const [autoBusy, setAutoBusy] = useState(false);
  const autoBusyRef = useRef(false);
  const [dismissBusy, setDismissBusy] = useState(false);
  const dismissBusyRef = useRef(false);
  const [confirmPostOpen, setConfirmPostOpen] = useState(false);
  const [confirmDismissOpen, setConfirmDismissOpen] = useState(false);
  const [cardError, setCardError] = useState(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);
  const autoReply = review.autoReply || null;
  const visibleDraft = review.draftReply || autoReply?.draft || null;
  const hasVisibleDraft = Boolean(visibleDraft && visibleDraft.trim());

  const [editing, setEditing] = useState(false);
  const [replyText, setReplyText] = useState(review.reply || "");
  const dirtyRef = useRef(false);
  // Set by "Use Draft": the pipeline draft's identity, sent with the reply so
  // the server can refuse a draft the sync invalidated after it was loaded.
  const [draftToken, setDraftToken] = useState(null);
  // Set by "AI Reply": binds the generated text to the review + account facts
  // it was grounded on (validated at publish time).
  const [groundingToken, setGroundingToken] = useState(null);
  // Set by "Use Draft" on a machine-authored draft (Agent Ops, or a restored
  // attempt from an AI draft): the server checks its app name strictly.
  const [fromAgentDraft, setFromAgentDraft] = useState(false);
  // The draft, reply, and review identities this editor session was seeded
  // from (sent as expectedDraft / expectedReply / expectedReview so a refresh
  // while the editor is dirty never hides a server-side reply or review edit).
  const [observedDraft, setObservedDraft] = useState(review.draftReply || null);
  const [observedReply, setObservedReply] = useState(review.reply || null);
  const [observedReview, setObservedReview] = useState(review.reviewToken || null);
  const prevSyncRef = useRef({
    id: review.id,
    reply: review.reply,
    draftReply: review.draftReply,
    reviewToken: review.reviewToken,
  });

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  // The card keeps its key across reloads; when the live reply or saved draft
  // changes underneath it (retract, sync, Google-side edit) a clean editor
  // follows. Never wipe unsaved manual edits during a mount or background
  // refresh for the same review (keep observed conflict tokens pinned to the
  // seeded review/reply until the operator cancels or submits).
  useEffect(() => {
    const prev = prevSyncRef.current;
    const idChanged = prev.id !== review.id;
    const serverChanged =
      prev.reply !== review.reply ||
      prev.draftReply !== review.draftReply ||
      prev.reviewToken !== review.reviewToken;
    prevSyncRef.current = {
      id: review.id,
      reply: review.reply,
      draftReply: review.draftReply,
      reviewToken: review.reviewToken,
    };
    if (!idChanged && !serverChanged) return;
    if (!idChanged && dirtyRef.current) return;
    setReplyText(review.reply || "");
    setEditing(false);
    dirtyRef.current = false;
    setDraftToken(null);
    setGroundingToken(null);
    setFromAgentDraft(false);
    setObservedDraft(review.draftReply || null);
    setObservedReply(review.reply || null);
    setObservedReview(review.reviewToken || null);
  }, [review.id, review.reply, review.draftReply, review.reviewToken]);

  const runAuto = async (action) => {
    if (!onAutoReplyAction || autoBusyRef.current) return;
    if (action === "post-now" && !hasVisibleDraft) return;
    if (action === "retract" && !window.confirm("Delete this reply on Google?"))
      return;
    autoBusyRef.current = true;
    setAutoBusy(true);
    setCardError(null);
    try {
      // Post now is bound to the draft this card displayed:
      // the server refuses if a different draft is on the row by then.
      await onAutoReplyAction(
        review.id,
        action,
        action === "post-now" ? { expectedDraft: visibleDraft } : undefined,
      );
      if (action === "retract") {
        dirtyRef.current = false;
        setReplyText("");
        setEditing(false);
        setObservedReply(null);
        setObservedReview(review.reviewToken || null);
        setObservedDraft(review.draftReply || null);
      }
      if (action === "post-now") setConfirmPostOpen(false);
    } catch (e) {
      const label =
        action === "retract"
          ? "Retract"
          : action === "post-now"
            ? "Post now"
            : "Skip";
      setCardError(`${label} failed: ${e.message}`);
      if (action === "post-now") setConfirmPostOpen(false);
    } finally {
      autoBusyRef.current = false;
      setAutoBusy(false);
    }
  };

  const runDismiss = async () => {
    if (!onDismiss || dismissBusyRef.current) return;
    dismissBusyRef.current = true;
    setDismissBusy(true);
    setCardError(null);
    try {
      const result = await onDismiss(review.id);
      if (result && result.ok === false) {
        setCardError(`Could not dismiss review: ${result.error}`);
      }
    } catch (e) {
      setCardError(`Could not dismiss review: ${e.message}`);
    } finally {
      dismissBusyRef.current = false;
      setDismissBusy(false);
      setConfirmDismissOpen(false);
    }
  };

  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const handleSubmit = async () => {
    if (!replyText.trim() || submitting) return;
    setSubmitting(true);
    setCardError(null);
    try {
      await onReplySubmit(review.id, replyText.trim(), {
        draftToken,
        groundingToken,
        fromAgentDraft,
        expectedReply: observedReply,
        expectedDraft: observedDraft,
        expectedReview: observedReview,
      });
      dirtyRef.current = false;
      setEditing(false);
      setObservedReply(replyText.trim());
      setObservedReview(review.reviewToken || null);
      setObservedDraft(review.draftReply || null);
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    } catch (e) {
      setCardError("Failed to post reply: " + e.message);
    } finally {
      setSubmitting(false);
    }
  };
  const handleAiReply = async () => {
    setAiLoading(true);
    setCardError(null);
    try {
      const data = await adminFetch(`/admin/reviews/${review.id}/ai-reply`, {
        method: "POST",
      });
      if (data.reply) {
        dirtyRef.current = true;
        setReplyText(data.reply);
        setObservedReply(review.reply || null);
        setObservedReview(review.reviewToken || null);
        setObservedDraft(review.draftReply || null);
        setGroundingToken(data.groundingToken || null);
        setDraftToken(null);
        setFromAgentDraft(false);
        setEditing(true);
      }
    } catch (e) {
      setCardError("AI reply failed: " + e.message);
    } finally {
      setAiLoading(false);
    }
  };
  const handleCopyReply = () => {
    if (!navigator.clipboard?.writeText) {
      setCardError("Clipboard unavailable — copy the text manually.");
      return;
    }
    navigator.clipboard
      .writeText(replyText)
      .then(() => {
        setCopied(true);
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {
        setCardError("Could not copy to clipboard — copy the text manually.");
      });
  };
  const canRetract = Boolean(
    autoReply &&
      (autoReply.status === "posted" ||
        (autoReply.status === "parked" &&
          autoReply.reason === "review_edited_after_post")),
  );
  return (
    <Card id={`review-${review.id}`} className="p-[20px] mb-[12px]">
      {/* Header */}
      <div className="flex justify-between items-start mb-[8px] flex-wrap gap-[8px]">
        {" "}
        <div className="flex items-center gap-[10px]">
          {review.reviewerPhoto ? (
            <img
              src={review.reviewerPhoto}
              alt=""
              className="w-[36px] h-[36px] rounded-sm"
            />
          ) : (
            <div className="w-[36px] h-[36px] rounded-sm flex items-center justify-center text-ui-body font-medium text-ink-secondary">
              {(review.reviewerName || "?")[0]}
            </div>
          )}
          <div>
            {" "}
            <div className="text-ui-body font-medium text-zinc-900">
              {review.reviewerName}
            </div>{" "}
            <div className="flex items-center gap-[8px] mt-[2px]">
              {" "}
              <Stars count={review.starRating} size={14} />{" "}
              <Badge tone="neutral">
                {LOCATION_LABELS[review.locationId] || review.locationId}
              </Badge>{" "}
              {review.missingSince && (
                <Badge
                  tone="warn"
                  title={`No longer returned by Google as of ${new Date(
                    review.missingSince,
                  ).toLocaleDateString("en-US", {
                    timeZone: "America/New_York",
                  })}. The full text is retained here as evidence for a missing-reviews support case.`}
                >
                  Removed from Google
                </Badge>
              )}{" "}
              {autoReply && !review.missingSince && (
                <Badge
                  title={autoReplyTitle(autoReply)}
                  tone={autoReplyTone(autoReply)}
                >
                  {autoReplyLabel(autoReply)}
                </Badge>
              )}{" "}
            </div>{" "}
          </div>{" "}
        </div>{" "}
        <div className="text-ui-body text-ink-secondary">
          {timeAgo(review.reviewCreatedAt)}
        </div>{" "}
      </div>
      {/* Review text */}
      {review.reviewText && (
        <div className="text-ui-body text-zinc-900">{review.reviewText}</div>
      )}

      {/* Matched customer */}
      {review.matchedCustomer && (
        <div className="text-ui-body text-zinc-900 mb-[12px]">
          Matched: {review.matchedCustomer.name} — {review.matchedCustomer.tier}
        </div>
      )}

      {/* Reply section */}
      <div className="border-t border-hairline border-zinc-200 pt-[12px] mt-[8px]">
        {cardError && (
          <div
            role="alert"
            className="text-alert-fg text-ui-body mb-[8px] rounded-md border-hairline border-zinc-200 p-[10px]"
          >
            {cardError}
          </div>
        )}
        {review.missingSince && (
          <div className="text-ui-body text-ink-secondary mb-[8px]">
            Removed from Google — replying is disabled. The review is retained
            here as evidence for a missing-reviews support case.
          </div>
        )}
        <ReviewAutoReplyPanel
          review={review}
          autoReply={autoReply}
          editing={editing}
          autoBusy={autoBusy}
          hasVisibleDraft={hasVisibleDraft}
          onUseDraft={() => {
            dirtyRef.current = true;
            setReplyText(review.draftReply);
            setObservedReply(review.reply || null);
            setObservedReview(review.reviewToken || null);
            setObservedDraft(review.draftReply || null);
            setDraftToken(review.draftToken || null);
            setGroundingToken(null);
            setFromAgentDraft(Boolean(review.draftFromAgent));
            setEditing(true);
          }}
          onRequestPostNow={() => {
            if (!hasVisibleDraft || autoBusyRef.current) return;
            setCardError(null);
            setConfirmPostOpen(true);
          }}
          onSkipAuto={() => runAuto("skip")}
        />
        {success && (
          <div className="text-zinc-900 text-ui-body mb-[8px]">
            Reply posted successfully
          </div>
        )}

        {review.reply && !editing ? (
          <div>
            {" "}
            <div className="text-ui-body text-ink-secondary mb-[4px]">
              Your reply{" "}
              {review.replyUpdatedAt && (
                <span>· {timeAgo(review.replyUpdatedAt)}</span>
              )}
            </div>{" "}
            <div className="text-ui-body text-zinc-900 mb-[8px]">
              {review.reply}
            </div>{" "}
            {!review.missingSince && (
              <div className="flex gap-[8px]">
                {" "}
                <Button
                  onClick={() => {
                    // An ordinary manual edit carries no draft identity (codex r55).
                    dirtyRef.current = true;
                    setObservedReply(review.reply || null);
                    setObservedReview(review.reviewToken || null);
                    setObservedDraft(review.draftReply || null);
                    setDraftToken(null);
                    setGroundingToken(null);
                    setFromAgentDraft(false);
                    setEditing(true);
                    setReplyText(review.reply);
                  }}
                  variant="secondary"
                  className="min-h-[44px]"
                >
                  Edit
                </Button>{" "}
                <Button
                  onClick={handleAiReply}
                  disabled={aiLoading}
                  variant="secondary"
                >
                  {aiLoading ? "Generating..." : "AI Reply"}
                </Button>{" "}
                {canRetract && (
                  <Button
                    onClick={() => runAuto("retract")}
                    disabled={autoBusy}
                    title="Delete this automatically posted reply on Google"
                    variant="danger"
                  >
                    {autoBusy ? "Working..." : "Retract"}
                  </Button>
                )}
              </div>
            )}{" "}
          </div>
        ) : !review.missingSince && (editing || !review.reply) ? (
          <div>
            {" "}
            <Textarea
              value={replyText}
              onChange={(e) => {
                dirtyRef.current = true;
                setEditing(true);
                setReplyText(e.target.value);
              }}
              placeholder="Write your reply..."
              rows={3}
              className="w-full resize-y box-border"
            />{" "}
            <div className="flex gap-[8px] mt-[8px]">
              {" "}
              <Button
                onClick={handleSubmit}
                disabled={submitting || !replyText.trim()}
                variant="primary"
              >
                {submitting
                  ? "Posting..."
                  : review.reply
                    ? "Update Reply"
                    : "Reply"}
              </Button>{" "}
              <Button
                onClick={handleAiReply}
                disabled={aiLoading}
                variant="secondary"
              >
                {aiLoading ? "Generating..." : "AI Reply"}
              </Button>
              {replyText.trim() && (
                <Button onClick={handleCopyReply} variant="secondary">
                  {copied ? "Copied" : "Copy"}
                </Button>
              )}
              {editing && (
                <Button
                  onClick={() => {
                    // Cancel discards the draft AND its identity: a later
                    // manual reply on this card must not carry the tokens of
                    // a draft that was thrown away (codex r55).
                    dirtyRef.current = false;
                    setEditing(false);
                    setReplyText(review.reply || "");
                    setObservedDraft(review.draftReply || null);
                    setObservedReply(review.reply || null);
                    setObservedReview(review.reviewToken || null);
                    setDraftToken(null);
                    setGroundingToken(null);
                    setFromAgentDraft(false);
                  }}
                  variant="secondary"
                >
                  Cancel
                </Button>
              )}
            </div>{" "}
          </div>
        ) : null}
      </div>
      {/* Dismiss — hidden on removed rows and pipeline-posted replies (server 409s). */}
      {canDismissReview(review, onDismiss) && (
        <div className="text-right mt-[8px]">
          {" "}
          <Button
            onClick={() => {
              if (dismissBusyRef.current) return;
              setCardError(null);
              setConfirmDismissOpen(true);
            }}
            disabled={dismissBusy || autoBusy}
            variant="secondary"
            className="opacity-[0.6]"
          >
            {dismissBusy ? "Dismissing..." : "Dismiss"}
          </Button>{" "}
        </div>
      )}
      <ConfirmActionDialog
        open={confirmPostOpen}
        title="Post reply to Google?"
        confirmLabel="Post to Google"
        busy={autoBusy}
        busyLabel="Posting..."
        disabled={!hasVisibleDraft}
        onCancel={() => setConfirmPostOpen(false)}
        onConfirm={() => runAuto("post-now")}
      >
        <p className="text-ui-body text-zinc-900 mb-[10px]">
          This reply to{" "}
          <strong>{review.reviewerName || "this reviewer"}</strong> will be
          published live on Google immediately:
        </p>
        <Card className="p-[12px] text-ui-body text-zinc-900 whitespace-pre-wrap">
          {visibleDraft}
        </Card>
      </ConfirmActionDialog>
      <ConfirmActionDialog
        open={confirmDismissOpen}
        title="Dismiss this review?"
        confirmLabel="Dismiss Review"
        confirmVariant="danger"
        busy={dismissBusy}
        busyLabel="Dismissing..."
        onCancel={() => setConfirmDismissOpen(false)}
        onConfirm={runDismiss}
      >
        <p className="text-ui-body text-zinc-900">
          Dismiss the review from{" "}
          <strong>{review.reviewerName || "this reviewer"}</strong>? It will be
          hidden from the active queue (it does not delete the review on
          Google).
        </p>
      </ConfirmActionDialog>
    </Card>
  );
}

// --- Select input ---
function ReviewSelect({ value, onChange, options }) {
  return (
    <UiSelect
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-full sm:!w-auto sm:min-w-[170px] bg-white border-hairline border-zinc-200 rounded-md text-zinc-900 text-ui-body cursor-pointer"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </UiSelect>
  );
}
function money(cents) {
  const value = (Number(cents) || 0) / 100;
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}
function fmtShortDate(value) {
  if (!value) return "";
  try {
    return new Date(value).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}
function fmtDateTime(value) {
  if (!value) return "";
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
      timeZoneName: "short",
    });
  } catch {
    return "";
  }
}
// Owner 2026-11-20 D4: the monthly cap on paid reviews per technician (null = none).
// "No monthly cap" only for a policy that loaded; a failed load shows "Unavailable", never a guess.
function monthlyCapLabel(policy, readFailed) {
  // A failed policy read, first or a later refresh, means the policy on screen may be stale: say so.
  if (!policy || readFailed) return "Unavailable";
  return policy.monthlyCapCount
    ? `${policy.monthlyCapCount} reviews a month`
    : "No monthly cap";
}
// Owner 2026-11-20 D4: say so when the server skipped payouts over the monthly cap.
function paidNoticeFor(result) {
  if (!(result?.skippedOverCap > 0)) return null;
  return `Marked ${result.updated || 0} paid; ${result.skippedOverCap} skipped (over the monthly cap)`;
}
function PaidNotice({ text }) {
  if (!text) return null;
  return (
    <Card className="p-[12px] mb-[14px] text-ui-body text-zinc-900" role="status">
      {text}
    </Card>
  );
}
// A fresh dashboard response carries the policy: the cap card takes it and drops any earlier failure.
function applyCapPolicy(dashboard, setCapPolicy, setCapReadFailed) {
  setCapPolicy(dashboard?.policy || null);
  setCapReadFailed(false);
}
function payoutStatusLabel(p) {
  if (p.status === "paid") return "Paid";
  return p.overMonthlyCap ? "Over monthly cap — not paid" : "Pending";
}
function PolicyInfoCard({ Icon, label, value, sub, color }) {
  return (
    <Card className="p-[14px] grid grid-cols-[20px_minmax(0,1fr)] items-start gap-[10px]">
      <Icon size={18} className={`mt-[1px]${color ? ` ${color}` : ""}`} />
      <div className="min-w-[0px]">
        <div className="text-ui-body font-medium text-ink-secondary mb-[4px]">
          {label}
        </div>
        <div className="text-ui-body font-medium text-zinc-900">{value}</div>
        {sub && (
          <div className="text-ui-body text-ink-secondary mt-[5px]">{sub}</div>
        )}
      </div>
    </Card>
  );
}

// One customer row in the attribution repair panel — used by both the
// click-correlated "likely reviewers" list (with a badge) and the plain
// name/phone/address search results.
// Queue reasons that always render (no 25-row cap): probabilistic links and the review matcher's
// open decisions (server review-name-match.js).
const UNCAPPED_QUEUE_REASONS = new Set([
  "click_auto_confirm",
  "name_match_link",
  "name_match_confirm",
  "name_match_pause",
  "name_match_household",
  "name_match_disputed",
]);

// Rows whose match may be confirmed with no visit on file (the server relaxes the payout rules for
// exactly these): click auto-links and the matcher's suggestions on unlinked reviews. A disputed link
// is kept with Keep link, or moved under the usual rules.
const NO_VISIT_CONFIRM_REASONS = new Set([
  "click_auto_confirm",
  "name_match_link",
  "name_match_confirm",
  "name_match_pause",
  "name_match_household",
]);

function nameMatchReasonText(review) {
  const name = review.suggestedCustomerName || "a customer";
  switch (review.reason) {
    case "name_match_link":
      return `Same name as ${name}`;
    case "name_match_confirm":
      return `Likely ${name}: close name, with recent activity`;
    case "name_match_pause":
      return `Possibly ${name}: close name`;
    case "name_match_household":
      return `Possibly a family member of ${name}`;
    case "name_match_disputed":
      return `Linked to ${name}, but their first contact came after this review`;
    default:
      return null;
  }
}

// The evidence the review matcher weighs (server review-link-evidence.js), so a person sees why a
// candidate fits this review or not before matching it.
const NAME_EVIDENCE = {
  exact: "Same name",
  variant: "Nickname or one-letter spelling",
  // A surname one letter off, or a shortened first name with the same surname.
  near: "Close name, not the same",
  initial: "Last initial only",
  household: "Same surname, different first name",
  first_only: "First name only",
};

function linkEvidenceFacts(evidence) {
  const facts = [NAME_EVIDENCE[evidence.nameKind] || "Name does not match"];
  if (evidence.nameKind && evidence.role === "contact") facts.push("a listed contact");
  if (evidence.dates === "unknown" || !evidence.firstContactAt) {
    facts.push("First contact unknown");
  } else {
    const firstContact = new Date(evidence.firstContactAt).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "America/New_York",
    });
    facts.push(`First contact ${firstContact}${evidence.contactAfterReview ? ", after this review" : ""}`);
  }
  if (evidence.tap) facts.push("Tapped the review link within 3 hours");
  if (evidence.recent) facts.push("Visit or review text in the 14 days before");
  if (evidence.saidReviewed) facts.push('Texted "I left a review"');
  if (evidence.alreadyLinkedHere) facts.push("Already linked to another review on this profile");
  return facts;
}

function RepairCandidateCard({
  review,
  candidate,
  matching,
  onAttribute,
  badge,
}) {
  // A first contact after the review asks for a second click before matching (review matching plan:
  // "a manual match warns on a date clash").
  const lateContact = Boolean(candidate.evidence?.contactAfterReview);
  const [confirmLate, setConfirmLate] = useState(false);
  const attribute = (service) => {
    if (lateContact && !confirmLate) {
      setConfirmLate(true);
      return;
    }
    onAttribute(review, candidate, service);
  };
  return (
    <Card className="p-[10px]">
      <div className="flex items-center gap-[8px] flex-wrap">
        <span className="text-ui-body font-medium text-zinc-900">
          {candidate.name}
        </span>
        {badge}
      </div>
      <div className="text-ui-body text-ink-secondary mt-[2px]">
        {[candidate.address, candidate.city, candidate.phone]
          .filter(Boolean)
          .join(" | ")}
      </div>
      {candidate.evidence && (
        <div
          className="text-ui-body text-zinc-900 mt-[4px]"
          data-testid="link-evidence"
        >
          {linkEvidenceFacts(candidate.evidence).join(" | ")}
        </div>
      )}
      {confirmLate && (
        <div className="text-ui-body font-medium text-zinc-900 mt-[6px]" role="status">
          This customer's first contact came after the review. Click the same button again to match anyway.
        </div>
      )}
      <div className="flex gap-[8px] flex-wrap mt-[10px]">
        {(candidate.services || []).length === 0 ? (
          NO_VISIT_CONFIRM_REASONS.has(review.reason) ? (
            // Click-auto rows must stay correctable even with no recent
            // technician visit: the payout stays unminted server-side, so a
            // technician-less confirm is allowed for exactly these rows
            // (GH codex #3483 r2 P1).
            <Button
              onClick={() => attribute(null)}
              disabled={Boolean(matching[`${review.id}:${candidate.id}:none`])}
              variant="primary"
              className="inline-flex items-center gap-[6px]"
            >
              <UserCheck size={14} />
              {matching[`${review.id}:${candidate.id}:none`]
                ? "Matching..."
                : "Confirm match (no visit on file)"}
            </Button>
          ) : (
            <span className="text-ink-secondary text-ui-body">
              No recent technician visits.
            </span>
          )
        ) : (
          candidate.services.map((service) => {
            const matchKey = `${review.id}:${candidate.id}:${service.id}`;
            return (
              <Button
                key={service.id}
                onClick={() => attribute(service)}
                disabled={Boolean(matching[matchKey]) || !service.technicianId}
                variant="primary"
                className="inline-flex items-center gap-[6px]"
              >
                <UserCheck size={14} />
                {matching[matchKey]
                  ? "Matching..."
                  : `${service.technicianName} | ${fmtShortDate(service.serviceDate)}`}
              </Button>
            );
          })
        )}
      </div>
    </Card>
  );
}
const PAYOUT_LEDGER_INITIAL_LIMIT = 50;

function PayoutLedgerCard({
  payouts,
  pendingCount,
  pendingTotalCents,
  markingPaid,
  showAllPayouts,
  onToggleShowAll,
  onRequestMarkPaid,
}) {
  const hasMoreRows = payouts.length > PAYOUT_LEDGER_INITIAL_LIMIT;
  const visiblePayouts = showAllPayouts
    ? payouts
    : payouts.slice(0, PAYOUT_LEDGER_INITIAL_LIMIT);
  const hiddenCount = payouts.length - visiblePayouts.length;
  return (
    <Card className="p-[16px]">
      <div className="flex justify-between items-center gap-[10px] mb-[12px] flex-wrap">
        <div className="text-ui-body font-medium text-zinc-900">
          Payout Ledger
        </div>
        <Button
          onClick={onRequestMarkPaid}
          disabled={markingPaid || pendingCount === 0}
          variant="secondary"
          className="inline-flex items-center gap-[6px]"
        >
          <CheckCircle2 size={15} />
          {markingPaid ? "Updating..." : "Mark Pending Paid"}
        </Button>
      </div>

      {hasMoreRows && (
        <div className="flex justify-between items-center gap-[8px] flex-wrap rounded-md border-hairline border-zinc-200 p-[10px] mb-[10px] text-ui-body text-ink-secondary">
          <span>
            Showing {visiblePayouts.length} of {payouts.length} payouts.
            {hiddenCount > 0 && pendingCount > 0
              ? ` Mark Pending Paid includes all ${pendingCount} pending (${money(pendingTotalCents)}).`
              : ""}
          </span>
          <Button onClick={onToggleShowAll} variant="secondary">
            {showAllPayouts
              ? `Show first ${PAYOUT_LEDGER_INITIAL_LIMIT}`
              : `Show all ${payouts.length}`}
          </Button>
        </div>
      )}

      {payouts.length === 0 ? (
        <div className="text-ink-secondary text-ui-body">
          No payout rows in this period.
        </div>
      ) : (
        <div className="grid gap-[8px]">
          {visiblePayouts.map((p) => (
            <Card
              key={p.id}
              className="grid grid-cols-1 md:grid-cols-[1fr_auto_auto] gap-1.5 md:gap-3 items-center px-3 py-2.5"
            >
              <div>
                <div className="text-ui-body font-medium text-zinc-900">
                  {p.technicianName}
                </div>
                <div className="text-ui-body text-ink-secondary mt-[2px]">
                  {[
                    p.customerName,
                    p.source?.replace("_", " "),
                    fmtShortDate(p.earnedAt),
                  ]
                    .filter(Boolean)
                    .join(" | ")}
                </div>
              </div>
              <div className="text-ui-body font-medium">
                {/* The summary calls unpaid bonuses "Pending Payroll";
                    keep the ledger vocab aligned (status is 'earned'). */}
                {payoutStatusLabel(p)}
              </div>
              <div className="font-medium">{money(p.amountCents)}</div>
            </Card>
          ))}
        </div>
      )}
    </Card>
  );
}

function ReviewIncentivesPanel() {
  const [days, setDays] = useState("30");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [markingPaid, setMarkingPaid] = useState(false);
  const markingPaidRef = useRef(false);
  const [confirmPayOpen, setConfirmPayOpen] = useState(false);
  const [showAllPayouts, setShowAllPayouts] = useState(false);
  const [readError, setReadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [paidNotice, setPaidNotice] = useState(null);
  // The cap card follows the policy read alone, so a failed attribution-queue read never hides the cap.
  const [capPolicy, setCapPolicy] = useState(null);
  const [capReadFailed, setCapReadFailed] = useState(false);
  const [queue, setQueue] = useState([]);
  const [queueLoading, setQueueLoading] = useState(false);
  const [activeRepairId, setActiveRepairId] = useState(null);
  const [candidateSearch, setCandidateSearch] = useState("");
  const [candidateResults, setCandidateResults] = useState([]);
  const [likelyReviewers, setLikelyReviewers] = useState([]);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [matching, setMatching] = useState({});
  const [dismissing, setDismissing] = useState({});
  // Monotonic guard: candidate state is shared across repair panels, so a
  // slow response for review A must never land after review B's panel opened
  // — the rendered candidates would belong to A while the attribute POST
  // carries B's review id (pre-push codex P1).
  const candidateReqRef = useRef(0);
  const loadGen = useRef(0);
  const load = useCallback((background = false) => {
    const gen = ++loadGen.current;
    if (!background) setLoading(true);
    if (!background) setQueueLoading(true);
    if (!background) setReadError(null);
    const incentivesRead = adminFetch(`/admin/reviews/incentives?days=${days}`).then(
      (d) => {
        if (gen === loadGen.current) applyCapPolicy(d, setCapPolicy, setCapReadFailed);
        return d;
      },
      (e) => {
        if (gen === loadGen.current) setCapReadFailed(true);
        throw e;
      },
    );
    return Promise.all([
      incentivesRead,
      adminFetch(`/admin/reviews/incentives/attribution-queue?days=${days}`),
    ])
      .then(([d, q]) => {
        if (gen !== loadGen.current) return;
        setReadError(null);
        setData(d);
        setQueue(q.items || []);
        setLoading(false);
        setQueueLoading(false);
      })
      .catch((e) => {
        if (gen !== loadGen.current) return;
        setReadError(e.message);
        setLoading(false);
        setQueueLoading(false);
      });
  }, [days]);
  useEffect(() => {
    setShowAllPayouts(false);
    load();
  }, [load]);
  useVisiblePageRefresh(
    () => {
      if (loading || queueLoading || running || markingPaid || candidateLoading || Object.values(matching).some(Boolean)) return undefined;
      return load(true);
    },
    { intervalMs: 120_000 },
  );
  const runSync = async () => {
    loadGen.current += 1;
    setLoading(false);
    setQueueLoading(false);
    setRunning(true);
    setActionError(null);
    try {
      const d = await adminFetch("/admin/reviews/incentives/sync", {
        method: "POST",
        body: JSON.stringify({ days: Number(days) || 30 }),
      });
      // The sync's response is a fresh dashboard: its policy replaces the card's, before the queue read.
      applyCapPolicy(d, setCapPolicy, setCapReadFailed);
      const q = await adminFetch(`/admin/reviews/incentives/attribution-queue?days=${days}`);
      setData(d);
      setQueue(q.items || []);
      setReadError(null);
    } catch (e) {
      setActionError(e.message);
    } finally {
      setRunning(false);
    }
  };
  const markPendingPaid = async () => {
    // The same list that enabled the button: over-cap rows never go in (owner 2026-11-20 D4).
    const ids = pendingIds;
    if (!ids.length || markingPaidRef.current) return;
    markingPaidRef.current = true;
    loadGen.current += 1;
    setLoading(false);
    setQueueLoading(false);
    setMarkingPaid(true);
    setActionError(null);
    setPaidNotice(null);
    try {
      const result = await adminFetch("/admin/reviews/incentives/mark-paid", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      setPaidNotice(paidNoticeFor(result));
      setConfirmPayOpen(false);
      load();
    } catch (e) {
      setActionError(e.message);
      setConfirmPayOpen(false);
    } finally {
      markingPaidRef.current = false;
      setMarkingPaid(false);
    }
  };
  const downloadCsv = async () => {
    setActionError(null);
    try {
      const res = await fetch(
        `${API_BASE}/admin/reviews/incentives/export?days=${days}`,
        {
          headers: {
            Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          },
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "waves-review-incentives.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setActionError(e.message);
    }
  };
  const openRepair = (review) => {
    const isOpen = activeRepairId === review.id;
    // Invalidate any in-flight candidate request — its response belongs to a
    // panel that is no longer the active one.
    candidateReqRef.current += 1;
    setActiveRepairId(isOpen ? null : review.id);
    setCandidateSearch(isOpen ? "" : review.reviewerName || "");
    setCandidateResults([]);
    setLikelyReviewers([]);
    setCandidateLoading(false);
    // Auto-search on open so the click-correlated "likely reviewers" show up
    // without a keystroke. No q: the server falls back to the reviewer name
    // AND expands its surnames ("slim northgate" finds Sam Northgate); an
    // explicit q is plain field matching (GH codex r6 P2).
    if (!isOpen) searchCandidates(review, "");
  };
  const searchCandidates = async (review, qOverride) => {
    const reqId = ++candidateReqRef.current;
    setCandidateLoading(true);
    setActionError(null);
    try {
      // The box opens holding the reviewer name; sent untouched it would be
      // an explicit q and lose the surname expansion — only what the admin
      // changed is a query.
      const params = new URLSearchParams({
        reviewId: review.id,
        q:
          qOverride ??
          (candidateSearch === (review.reviewerName || "")
            ? ""
            : candidateSearch),
      });
      const result = await adminFetch(`/admin/reviews/incentives/attribution-candidates?${params.toString()}`);
      if (candidateReqRef.current !== reqId) return; // superseded — drop stale response
      setCandidateResults(result.candidates || []);
      setLikelyReviewers(result.likelyReviewers || []);
    } catch (e) {
      if (candidateReqRef.current === reqId) setActionError(e.message);
    } finally {
      if (candidateReqRef.current === reqId) setCandidateLoading(false);
    }
  };
  // Rule the matcher's suggested customer out for this review (or keep a disputed link). The server
  // checks the suggestion is still the one shown and answers 409 when it moved.
  const dismissNameMatch = async (review) => {
    loadGen.current += 1;
    setLoading(false);
    setQueueLoading(false);
    setDismissing((prev) => ({ ...prev, [review.id]: true }));
    setActionError(null);
    try {
      await adminFetch(`/admin/reviews/${review.id}/name-match/dismiss`, {
        method: "POST",
        body: JSON.stringify({ customerId: review.suggestedCustomerId, result: review.nameMatchResult }),
      });
      if (activeRepairId === review.id) setActiveRepairId(null);
      load();
    } catch (e) {
      setActionError(e.message);
    } finally {
      setDismissing((prev) => ({ ...prev, [review.id]: false }));
    }
  };
  const attributeCandidate = async (review, candidate, service) => {
    loadGen.current += 1;
    setLoading(false);
    setQueueLoading(false);
    // service = null → technician-less click_auto confirm (payout stays
    // unminted server-side; only allowed for click_auto rows there).
    const matchKey = `${review.id}:${candidate.id}:${service ? service.id : "none"}`;
    setMatching((prev) => ({
      ...prev,
      [matchKey]: true,
    }));
    setActionError(null);
    try {
      await adminFetch("/admin/reviews/incentives/attribute", {
        method: "POST",
        body: JSON.stringify({
          reviewId: review.id,
          customerId: candidate.id,
          technicianId: service ? service.technicianId : null,
          serviceRecordId: service ? service.serviceRecordId : null,
          // Explicit no-visit intent: without it the server's technician
          // resolver could turn this confirm into a paid 'manual' link.
          noVisit: !service,
        }),
      });
      setActiveRepairId(null);
      setCandidateSearch("");
      setCandidateResults([]);
      load();
    } catch (e) {
      setActionError(e.message);
    } finally {
      setMatching((prev) => ({
        ...prev,
        [matchKey]: false,
      }));
    }
  };
  const summary = data?.summary || {};
  const payouts = data?.payouts || [];
  const pendingPayouts = payouts.filter(
    (p) => p.status !== "paid" && !p.overMonthlyCap,
  );
  const pendingIds = pendingPayouts.map((p) => p.id);
  const pendingTotalCents = pendingPayouts.reduce(
    (sum, p) => sum + (Number(p.amountCents) || 0),
    0,
  );
  const policy = data?.policy || {};

  const needsAttributionCount = queueLoading
    ? "..."
    : queue.length ||
      (summary.unattributedGoogleReviews || 0) +
        (summary.unattributedReviewRequests || 0);
  const confirmedGoogleReviews = Number(summary.confirmedGoogleReviews || 0);
  const programStartsAt =
    policy.programStartsAt || data?.period?.programStartsAt || null;
  const programStartLabel = fmtDateTime(programStartsAt) || "Not configured";
  const policyEnabled = policy.enabled !== false;
  const noEligiblePostLaunchReviews =
    policyEnabled &&
    confirmedGoogleReviews === 0 &&
    payouts.length === 0 &&
    queue.length === 0;
  return (
    <div>
      <div className="flex justify-between items-center gap-[12px] mb-[16px] flex-wrap">
        <div>
          <div className="text-[18px] font-medium text-zinc-900">
            Technician Review Incentives
          </div>
          <div className="text-ui-body text-ink-secondary mt-[2px]">
            Flat {money(policy.amountCents ?? 1500)} bonus per confirmed Google
            review.
          </div>
        </div>
        <div className="flex gap-[8px] items-center flex-wrap">
          <ReviewSelect
            value={days}
            onChange={setDays}
            options={[
              {
                value: "7",
                label: "7 Days",
              },
              {
                value: "30",
                label: "30 Days",
              },
              {
                value: "90",
                label: "90 Days",
              },
            ]}
          />
          <Button
            onClick={runSync}
            disabled={running}
            variant="primary"
            className="inline-flex items-center gap-[6px]"
          >
            <RefreshCw size={15} />
            {running ? "Running..." : "Run Attribution"}
          </Button>
          <Button
            onClick={downloadCsv}
            variant="secondary"
            className="inline-flex items-center gap-[6px]"
          >
            <Download size={15} />
            Export
          </Button>
        </div>
      </div>

      {readError && (
        <Card className="text-alert-fg p-[12px] mb-[14px] text-ui-body flex items-center justify-between gap-[12px]">
          <span>{readError}</span>
          <Button onClick={() => load()} disabled={loading || running} variant="secondary">
            Retry
          </Button>
        </Card>
      )}
      {actionError && (
        <Card className="text-alert-fg p-[12px] mb-[14px] text-ui-body">
          {actionError}
        </Card>
      )}
      <PaidNotice text={paidNotice} />

      {loading ? (
        <div className="text-ink-secondary p-[48px] text-center">
          Loading review incentives...
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-[10px] mb-[14px]">
            <PolicyInfoCard
              Icon={Award}
              label="Program active since"
              value={programStartLabel}
              sub="Reviews before this cutoff stay excluded from payouts and attribution repair."
            />
            <PolicyInfoCard
              Icon={CheckCircle2}
              label="Payout trigger"
              value="Confirmed public Google reviews after activation"
              sub="A bonus row is created only after the review is synced from Google and matched to a technician."
              color="text-green-700"
            />
            <PolicyInfoCard
              Icon={CalendarDays}
              label="Monthly cap"
              value={monthlyCapLabel(capPolicy, capReadFailed)}
              sub="Per technician, by Eastern calendar month. Reviews past the cap are not paid."
            />
            <PolicyInfoCard
              Icon={Search}
              label="Attribution context"
              value="Rate page and review requests are not payout triggers"
              sub="They only help connect a confirmed Google review to the right customer and technician."
              color="text-warn-fg"
            />
          </div>

          {noEligiblePostLaunchReviews && (
            <Card className="grid grid-cols-[22px_minmax(0,1fr)] items-start gap-[10px] p-[14px] mb-[14px]">
              <CheckCircle2 size={18} className="mt-[1px]" />
              <div>
                <div className="text-ui-body font-medium text-zinc-900">
                  No eligible post-launch Google reviews yet.
                </div>
                <div className="text-ui-body text-zinc-900 mt-[4px]">
                  Old reviews are intentionally ignored. The first public Google
                  review after activation will either create an earned payout or
                  appear in the attribution queue.
                </div>
              </div>
            </Card>
          )}

          <div className="flex gap-[12px] mb-[18px] flex-wrap">
            <StatCard
              label="Post-Launch Reviews"
              value={confirmedGoogleReviews}
              sub="public Google reviews since activation"
            />
            <StatCard
              label="Earned"
              value={money(summary.earnedCents)}
              sub={`${summary.payoutCount || 0} technician bonuses`}
            />
            <StatCard
              label="Pending Payroll"
              value={money(summary.pendingCents)}
              sub={`${summary.pendingCount || 0} unpaid bonuses`}
              color={
                summary.pendingCents > 0 ? "text-warn-fg" : "text-green-700"
              }
            />
            <StatCard
              label="Paid"
              value={money(summary.paidCents)}
              sub={`${summary.paidCount || 0} closed bonuses`}
              color="text-green-700"
            />
            <StatCard
              label="Needs Attribution"
              value={needsAttributionCount}
              sub="post-launch reviews missing a customer or technician match"
              color="text-alert-fg"
            />
          </div>

          <Card className="p-[16px] mb-[14px]">
            <div className="flex justify-between items-center gap-[10px] mb-[12px] flex-wrap">
              <div>
                <div className="text-ui-body font-medium text-zinc-900">
                  Attribution Queue
                </div>
                <div className="text-ui-body text-ink-secondary mt-[2px]">
                  Confirmed Google reviews without a technician bonus row.
                </div>
              </div>
            </div>

            {queueLoading && !queue.length ? (
              <div className="text-ink-secondary text-ui-body">
                Loading attribution queue...
              </div>
            ) : queue.length === 0 ? (
              <div className="text-ink-secondary text-ui-body">
                {confirmedGoogleReviews === 0
                  ? "No eligible post-launch Google reviews in this period."
                  : "No unmatched post-launch Google reviews in this period."}
              </div>
            ) : (
              <div className="grid gap-[10px]">
                {/* Every click_auto_confirm row must render — the render cap
                    must never hide a probabilistic link from its only
                    correction surface (GH codex #3483 r4) — and auto rows
                    render IN ADDITION to the 25-row allowance for ordinary
                    repairs, never consuming it: a full confirm backlog must
                    not hide missing_customer/missing_technician rows the
                    backend returned (GH codex #3483 r10). */}
                {/* The review matcher's open decisions render uncapped too: a
                    pause can only be settled here. */}
                {queue
                  .filter((r) => UNCAPPED_QUEUE_REASONS.has(r.reason))
                  .concat(
                    queue
                      .filter((r) => !UNCAPPED_QUEUE_REASONS.has(r.reason))
                      .slice(0, 25),
                  )
                  .map((review) => {
                    const isOpen = activeRepairId === review.id;
                    return (
                      <Card key={review.id} className="p-[12px]">
                        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_auto] gap-[10px] items-center">
                          <div>
                            <div className="flex items-center gap-[8px] flex-wrap">
                              <span className="text-ui-body font-medium text-zinc-900">
                                {review.reviewerName}
                              </span>
                              <Stars
                                count={Number(review.starRating) || 0}
                                size={13}
                              />
                              <span className="text-ui-body text-ink-secondary">
                                {[
                                  fmtShortDate(review.reviewCreatedAt),
                                  review.locationId,
                                ]
                                  .filter(Boolean)
                                  .join(" | ")}
                              </span>
                            </div>
                            <div className="text-ui-body text-ink-secondary mt-[4px]">
                              {nameMatchReasonText(review) ||
                                review.customerName ||
                                review.reason?.replace("_", " ")}
                            </div>
                            {review.reviewText && (
                              <div className="text-zinc-900 text-ui-body mt-[6px] max-w-[760px]">
                                {review.reviewText.length > 220
                                  ? `${review.reviewText.slice(0, 220)}...`
                                  : review.reviewText}
                              </div>
                            )}
                          </div>
                          <div className="flex gap-[8px] flex-wrap">
                            <Button
                              onClick={() => openRepair(review)}
                              variant="secondary"
                              className="inline-flex items-center justify-center gap-[6px] whitespace-nowrap"
                            >
                              <Search size={14} />
                              Match
                            </Button>
                            {nameMatchReasonText(review) && (
                              <Button
                                onClick={() => dismissNameMatch(review)}
                                disabled={Boolean(dismissing[review.id])}
                                variant="secondary"
                                className="whitespace-nowrap"
                              >
                                {review.reason === "name_match_disputed"
                                  ? "Keep link"
                                  : "Not this customer"}
                              </Button>
                            )}
                          </div>
                        </div>

                        {isOpen && (
                          <div className="mt-[12px] border-t border-hairline border-zinc-200 pt-[12px]">
                            <div className="flex gap-[8px] items-center flex-wrap mb-[10px]">
                              <Input
                                value={candidateSearch}
                                onChange={(e) =>
                                  setCandidateSearch(e.target.value)
                                }
                                placeholder="Customer name, phone, address, or city"
                                className="flex-[1_1_280px] min-w-[0px]"
                              />
                              <Button
                                onClick={() => searchCandidates(review)}
                                disabled={candidateLoading}
                                variant="primary"
                                className="inline-flex items-center gap-[6px]"
                              >
                                <Search size={14} />
                                Search
                              </Button>
                            </div>

                            {candidateLoading ? (
                              <div className="text-ink-secondary text-ui-body">
                                Searching...
                              </div>
                            ) : (
                              <div className="grid gap-[8px]">
                                {likelyReviewers.length > 0 && (
                                  <>
                                    <div className="text-ui-body font-medium text-zinc-900">
                                      Likely reviewers
                                      <span className="text-ink-secondary">
                                        {
                                          " — tapped their review link near this review's timestamp"
                                        }
                                      </span>
                                    </div>
                                    {likelyReviewers.map((candidate) => (
                                      <RepairCandidateCard
                                        key={`likely-${candidate.id}`}
                                        review={review}
                                        candidate={candidate}
                                        matching={matching}
                                        onAttribute={attributeCandidate}
                                        badge={
                                          <span className="text-ui-body font-medium text-zinc-900 border-hairline border-zinc-200 rounded-md">
                                            Tapped link{" "}
                                            {candidate.clickOffsetLabel}
                                            {candidate.locationMatch
                                              ? " | same location"
                                              : ""}
                                            {candidate.nameMatch
                                              ? " | last name matches"
                                              : ""}
                                          </span>
                                        }
                                      />
                                    ))}
                                    {candidateResults.length > 0 && (
                                      <div className="text-ui-body font-medium text-zinc-900 mt-[4px]">
                                        Name search
                                      </div>
                                    )}
                                  </>
                                )}
                                {candidateResults.length === 0 &&
                                likelyReviewers.length === 0 ? (
                                  <div className="text-ink-secondary text-ui-body">
                                    No candidate results.
                                  </div>
                                ) : (
                                  candidateResults.map((candidate) => (
                                    <RepairCandidateCard
                                      key={candidate.id}
                                      review={review}
                                      candidate={candidate}
                                      matching={matching}
                                      onAttribute={attributeCandidate}
                                    />
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </Card>
                    );
                  })}
              </div>
            )}
          </Card>

          <div className="grid grid-cols-1 md:grid-cols-[minmax(260px,0.8fr)_minmax(0,1.4fr)] items-start gap-[14px]">
            <Card className="p-[16px]">
              <div className="text-ui-body font-medium text-zinc-900 mb-[12px]">
                Leaderboard
              </div>
              {(data?.leaderboard || []).length === 0 ? (
                <div className="text-ink-secondary text-ui-body">
                  No attributed review bonuses yet.
                </div>
              ) : (
                <div className="grid gap-[8px]">
                  {data.leaderboard.map((row, index) => (
                    <div
                      key={row.technicianId || index}
                      className="grid grid-cols-[24px_1fr_auto] gap-[10px] items-center py-[10px] border-b border-hairline border-zinc-200"
                    >
                      <div className="font-medium text-ink-secondary">
                        {index + 1}
                      </div>
                      <div>
                        <div className="text-ui-body font-medium text-zinc-900">
                          {row.technicianName}
                        </div>
                        <div className="text-ui-body text-ink-secondary">
                          {row.reviewCount} review
                          {row.reviewCount === 1 ? "" : "s"}
                        </div>
                      </div>
                      <div className="font-medium">
                        {money(row.earnedCents)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <PayoutLedgerCard
              payouts={payouts}
              pendingCount={pendingIds.length}
              pendingTotalCents={pendingTotalCents}
              markingPaid={markingPaid}
              showAllPayouts={showAllPayouts}
              onToggleShowAll={() => setShowAllPayouts((v) => !v)}
              onRequestMarkPaid={() => {
                if (markingPaidRef.current || pendingIds.length === 0) return;
                setConfirmPayOpen(true);
              }}
            />
          </div>
        </>
      )}
      <ConfirmActionDialog
        open={confirmPayOpen}
        title="Mark pending payouts as paid?"
        confirmLabel="Confirm Mark Paid"
        busy={markingPaid}
        busyLabel="Updating..."
        disabled={pendingIds.length === 0}
        onCancel={() => setConfirmPayOpen(false)}
        onConfirm={markPendingPaid}
      >
        <p className="text-ui-body text-zinc-900">
          Mark{" "}
          <strong>
            {pendingIds.length} pending payout
            {pendingIds.length === 1 ? "" : "s"}
          </strong>{" "}
          totaling <strong>{money(pendingTotalCents)}</strong> as paid?
        </p>
        {!showAllPayouts && payouts.length > PAYOUT_LEDGER_INITIAL_LIMIT && (
          <p className="text-ui-body text-ink-secondary mt-[8px]">
            This includes all {pendingIds.length} pending payouts across all{" "}
            {payouts.length} ledger rows (including rows past the first{" "}
            {PAYOUT_LEDGER_INITIAL_LIMIT} currently displayed).
          </p>
        )}
      </ConfirmActionDialog>
    </div>
  );
}

// =============================================================================
// MAIN COMPONENT
// =============================================================================

function readReviewsDeepLink() {
  try {
    const q = new URLSearchParams(window.location.search);
    const responded = q.get("responded");
    return {
      responded: ["responded", "needs-reply", "all", "removed"].includes(
        responded,
      )
        ? responded
        : null,
      review: q.get("review") || null,
    };
  } catch {
    return {
      responded: null,
      review: null,
    };
  }
}

function applyReplyToReviewsData(prev, reviewId, replyText) {
  const target = (prev.reviews || []).find((r) => r.id === reviewId);
  const wasUnresponded = Boolean(target && !target.reply);
  return {
    ...prev,
    stats:
      wasUnresponded && prev.stats
        ? {
            ...prev.stats,
            unresponded: Math.max(0, (prev.stats.unresponded || 0) - 1),
            responded: (prev.stats.responded || 0) + 1,
          }
        : prev.stats,
    reviews: prev.reviews.map((r) =>
      r.id === reviewId
        ? {
            ...r,
            reply: replyText,
            replyUpdatedAt: new Date().toISOString(),
            // The saved draft slot is consumed by the post (server-side the
            // "[DRAFT]" became the reply): clear it and its identity so a
            // follow-up edit does not report the obsolete draft as observed.
            draftReply: null,
            draftToken: null,
            draftFromAgent: false,
            draftStale: false,
            // A manual post closes out the auto-reply state server-side
            // (skipped/manual_reply); mirror it so Retract — which deletes
            // whatever reply is live — is not offered on a human's reply.
            autoReply: r.autoReply
              ? {
                  ...r.autoReply,
                  status: "skipped",
                  reason: "manual_reply",
                }
              : null,
          }
        : r,
    ),
  };
}

function matchesReviewFilters(
  r,
  { filterLocation, filterRating, filterResponded, trimmedSearch },
) {
  if (filterLocation !== "all" && r.locationId !== filterLocation) return false;
  if (filterRating !== "all" && r.starRating !== Number(filterRating))
    return false;
  if (filterResponded === "responded" && !r.reply) return false;
  // Needs Reply keeps stamped (removed-from-Google) rows visible even when
  // replied — mirrors the server-side inclusion; the removal alert links here.
  if (filterResponded === "needs-reply" && r.reply && !r.missingSince)
    return false;
  if (filterResponded === "removed" && !r.missingSince) return false;
  if (trimmedSearch) {
    const cleaned = cleanSearchInput(trimmedSearch).toLowerCase();
    const fields = [r.reviewerName, r.reviewText, r.matchedCustomer?.name];
    const matches = tokenizeSearch(cleaned).length
      ? matchesRecordQuery(fields, cleaned)
      : fields.some((value) => String(value || "").toLowerCase().includes(cleaned));
    if (!matches) return false;
  }
  return true;
}

export default function ReviewsPage() {
  const [activeTab, setActiveTab] = useState("reviews");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Filters
  const [filterLocation, setFilterLocation] = useState("all");
  const [filterRating, setFilterRating] = useState("all");
  // Default to "needs-reply" so the queue shows only the reviews still
  // waiting on a portal response. Deep links from auto-reply bells:
  // ?responded=responded|needs-reply|all picks the view and ?review=<id>
  // pins/scrolls to that card until the user changes any filter or search.
  const initialDeepLinkRef = useRef(null);
  if (initialDeepLinkRef.current === null) {
    initialDeepLinkRef.current = readReviewsDeepLink();
  }
  const [pinnedReviewId, setPinnedReviewId] = useState(
    () => initialDeepLinkRef.current.review,
  );
  const [filterResponded, setFilterResponded] = useState(
    () => initialDeepLinkRef.current.responded || "needs-reply",
  );
  const [search, setSearch] = useState("");
  const scrolledToRef = useRef(false);
  useEffect(() => {
    if (!pinnedReviewId || scrolledToRef.current || !data?.reviews?.length)
      return;
    const el = document.getElementById(`review-${pinnedReviewId}`);
    if (el) {
      scrolledToRef.current = true;
      el.scrollIntoView?.({
        block: "center",
      });
    }
  }, [data, pinnedReviewId]);
  const loadSeqRef = useRef(0);
  // Server pages at 200 rows; without a pager a large profile wipe would
  // leave older stamped reviews unreachable from the Removed filter (only
  // notification metadata would name them). pageRef tracks the last page
  // appended; hasMore = the last fetch returned a full page.
  const PAGE_SIZE = 200;
  const pageRef = useRef(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Append failures stay OUT of the page-level `error`: replacing the whole
  // page with the failed state would discard the evidence already loaded and
  // restart pagination from page 1 on retry.
  const [loadMoreError, setLoadMoreError] = useState(null);
  const buildParams = useCallback(
    (pageNum) => {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
      });
      if (pageNum > 1) params.set("page", String(pageNum));
      if (filterLocation !== "all") params.set("location", filterLocation);
      if (filterRating !== "all") params.set("rating", filterRating);
      if (filterResponded === "responded") params.set("responded", "true");
      if (filterResponded === "needs-reply") params.set("responded", "false");
      if (filterResponded === "removed") params.set("missing", "true");
      if (search.trim()) params.set("search", search.trim());
      // A notification deep link names one review; the server pins it into the
      // first page so an old row (beyond the page size) is still reached.
      if (pageNum === 1 && pinnedReviewId)
        params.set("review", pinnedReviewId);
      return params;
    },
    [filterLocation, filterRating, filterResponded, search, pinnedReviewId],
  );
  const loadData = useCallback(() => {
    const loadSeq = loadSeqRef.current + 1;
    loadSeqRef.current = loadSeq;
    setLoading(true);
    setError(null);
    pageRef.current = 1;
    setHasMore(false);
    // A base load supersedes any in-flight append (its response is discarded
    // by the sequence check without ever clearing this flag) — reset it so
    // the new result's Load More button isn't permanently disabled.
    setLoadingMore(false);
    setLoadMoreError(null);
    // Returns the fetch chain so callers that must not re-enable an action
    // before the new row state is installed can await it (Post now on a
    // 1-3★ review that just drafted: the card must render the draft first).
    return adminFetch(`/admin/reviews?${buildParams(1).toString()}`)
      .then((d) => {
        if (loadSeq !== loadSeqRef.current) return;
        setError(null);
        setData(d);
        setHasMore(
          d.hasMore != null
            ? !!d.hasMore
            : (d.reviews || []).length === PAGE_SIZE,
        );
        setLoading(false);
      })
      .catch((e) => {
        if (loadSeq !== loadSeqRef.current) return;
        setError(e.message);
        setLoading(false);
      });
  }, [buildParams]);
  const loadMore = useCallback(() => {
    // Capture the sequence so a filter change mid-flight discards this append.
    const loadSeq = loadSeqRef.current;
    const nextPage = pageRef.current + 1;
    setLoadingMore(true);
    setLoadMoreError(null);
    adminFetch(`/admin/reviews?${buildParams(nextPage).toString()}`)
      .then((d) => {
        if (loadSeq !== loadSeqRef.current) return;
        pageRef.current = nextPage;
        setHasMore(
          d.hasMore != null
            ? !!d.hasMore
            : (d.reviews || []).length === PAGE_SIZE,
        );
        setLoadingMore(false);
        setData((prev) => {
          if (!prev) return d;
          // Rows can shift between pages as the hourly sync inserts — dedupe
          // by id so a shifted row isn't rendered twice.
          const seen = new Set(prev.reviews.map((r) => r.id));
          return {
            ...prev,
            reviews: [
              ...prev.reviews,
              ...(d.reviews || []).filter((r) => !seen.has(r.id)),
            ],
          };
        });
      })
      .catch((e) => {
        if (loadSeq !== loadSeqRef.current) return;
        setLoadingMore(false);
        setLoadMoreError(e.message);
      });
  }, [buildParams]);
  useEffect(() => {
    const t = setTimeout(loadData, search.trim() ? 250 : 0);
    return () => clearTimeout(t);
  }, [loadData, search]);
  // Auto-reply pipeline actions: retract (delete on Google), post-now
  // (publish the pending draft immediately), skip (leave the pipeline). The
  // row's reply / autoReply state changes server-side, so reload the list.
  const handleAutoReplyAction = async (reviewId, action, body) => {
    const path =
      action === "retract"
        ? `/admin/reviews/${reviewId}/retract-reply`
        : `/admin/reviews/${reviewId}/auto-reply/${action}`;
    const result = await adminFetch(path, body ? { method: "POST", body: JSON.stringify(body) } : { method: "POST" });
    // Post now on a 1-3★ / unrated review with no surfaced draft: the server
    // drafted + parked instead of posting; reload so the draft is rendered.
    if (result && result.message) alert(result.message);
    await loadData();
  };
  const handleReply = async (
    reviewId,
    replyText,
    {
      draftToken = null,
      groundingToken = null,
      fromAgentDraft = false,
      expectedReply = null,
      expectedDraft = null,
      expectedReview = null,
    } = {},
  ) => {
    await adminFetch(`/admin/reviews/${reviewId}/reply`, {
      method: "POST",
      body: JSON.stringify({
        replyText,
        expectedReply,
        expectedDraft,
        ...(expectedReview ? { expectedReview } : {}),
        ...(draftToken ? { draftToken } : {}),
        ...(groundingToken ? { groundingToken } : {}),
        ...(fromAgentDraft ? { fromAgentDraft: true } : {}),
      }),
    });
    // A reply removes the row from the server-side "needs reply" result set.
    // With more pages still on the server, keeping the mutable page offset
    // would skip one never-loaded row per reply (the set shrank underneath
    // the offset) — restart from page 1 instead. When everything is already
    // loaded (the common case), the cheap local update stands.
    if (filterResponded === "needs-reply" && hasMore) {
      loadData();
      return;
    }
    // Update local state (including unresponded/responded stats)
    setData((prev) => applyReplyToReviewsData(prev, reviewId, replyText));
  };
  const handleDismiss = async (reviewId) => {
    try {
      await adminFetch(`/admin/reviews/${reviewId}/dismiss`, { method: "POST" });
      // Dismissed rows are excluded from every view except Removed, so the same
      // shrinking-result-set offset skew as handleReply applies here.
      if (filterResponded !== "removed" && hasMore) {
        loadData();
        return { ok: true };
      }
      setData((prev) => ({
        ...prev,
        reviews: prev.reviews.filter((r) => r.id !== reviewId),
      }));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || "Failed to dismiss review" };
    }
  };
  const handleRequestReview = (loc) => {
    if (loc.reviewUrl) {
      navigator.clipboard
        .writeText(loc.reviewUrl)
        .then(() => {
          alert(`Review link for ${loc.name} copied to clipboard!`);
        })
        .catch(() => {
          window.open(loc.reviewUrl, "_blank");
        });
    }
  };

  // --- Compute reviews data (without early returns, so tabs always render) ---
  const reviews = data?.reviews || [];
  const stats = data?.stats || {};
  const locations = data?.locations || [];
  const {
    totalReviews = 0,
    avgRating = 0,
    unresponded = 0,
    responded = 0,
    newThisMonth = 0,
    locationBreakdown = {},
    perLocation = [],
  } = stats;

  // Response rate must use locally synced review rows only. Google's
  // user_ratings_total includes older reviews that Places does not return in
  // the review list, so mixing that total with local reply rows overstates
  // replies.
  const ratedTotal = responded + unresponded;
  const respondedCount = responded;
  const responseRate =
    ratedTotal > 0 ? Math.round((respondedCount / ratedTotal) * 100) : 0;

  // --- Filtering ---
  const trimmedSearch = search.trim().toLowerCase();
  const filtered = reviews.filter((r) =>
    matchesReviewFilters(r, {
      filterLocation,
      filterRating,
      filterResponded,
      trimmedSearch,
    }),
  );

  // Build per-location lookup merging API locations with stats
  const locLookup = {};
  locations.forEach((l) => {
    locLookup[l.id] = {
      ...l,
      count: 0,
      avgRating: "0.0",
    };
  });
  perLocation.forEach((p) => {
    if (locLookup[p.locationId]) {
      locLookup[p.locationId].count = p.count;
      locLookup[p.locationId].avgRating = p.avgRating;
    }
  });
  const locationOptions = [
    {
      value: "all",
      label: "All Locations",
    },
    {
      value: "bradenton",
      label: "Lakewood Ranch",
    },
    {
      value: "parrish",
      label: "Parrish",
    },
    {
      value: "sarasota",
      label: "Sarasota",
    },
    {
      value: "venice",
      label: "Venice",
    },
  ];
  const ratingOptions = [
    {
      value: "all",
      label: "All Ratings",
    },
    {
      value: "5",
      label: "5 Stars",
    },
    {
      value: "4",
      label: "4 Stars",
    },
    {
      value: "3",
      label: "3 Stars",
    },
    {
      value: "2",
      label: "2 Stars",
    },
    {
      value: "1",
      label: "1 Star",
    },
  ];
  const respondedOptions = [
    {
      value: "all",
      label: "All Reviews",
    },
    {
      value: "responded",
      label: "Responded",
    },
    {
      value: "needs-reply",
      label: "Needs Reply",
    },
    {
      value: "removed",
      label: "Removed from Google",
    },
  ];
  const activeGroup =
    REVIEWS_TAB_GROUPS.find((g) => g.tabs.includes(activeTab)) ||
    REVIEWS_TAB_GROUPS[0];
  const fallbackLocations = locations.filter(
    (l) => l.reviewsSource === "places_fallback",
  );
  // 'none' = no GBP access AND no Places key — review tracking is fully
  // offline for these locations; saying "fallback" would overstate it.
  const offlineLocations = locations.filter((l) => l.reviewsSource === "none");
  return (
    <UiSurface density="comfortable">
      {" "}
      <AdminCommandHeader
        variant="workspace"
        title="Reviews"
        icon={Star}
        sections={REVIEWS_TAB_GROUPS.map((g) => ({
          key: g.key,
          label: g.label,
          Icon: g.Icon,
        }))}
        activeKey={activeGroup.key}
        onSectionChange={(key) => {
          const g = REVIEWS_TAB_GROUPS.find((x) => x.key === key);
          if (g) setActiveTab(g.tabs[0]);
        }}
        ariaLabel="Reviews section"
        navGridClassName="grid-cols-1 md:grid-cols-3"
      />
      {activeGroup.tabs.length > 1 && (
        <div className="flex flex-wrap justify-center gap-[8px] mb-[16px]">
          {activeGroup.tabs.map((key) => {
            const leaf = REVIEWS_LEAF_BY_KEY[key];
            const active = activeTab === key;
            const LeafIcon = leaf.Icon;
            return (
              <Button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                variant={active ? "primary" : "secondary"}
              >
                <LeafIcon size={14} strokeWidth={1.9} />
                {leaf.label}
              </Button>
            );
          })}
        </div>
      )}
      {/* ====================== TAB: REVIEWS ====================== */}
      {activeTab === "reviews" && (
        <div>
          {/* Loading + error pages are for the FIRST load only. A refresh (a
              filter or search change, a visible-page refresh) keeps the list,
              the filter bar and every unsaved reply editor mounted. */}
          {loading && !data && (
            <div className="text-ink-secondary p-[60px] text-center text-ui-body">
              Loading reviews...
            </div>
          )}

          {/* Error state */}
          {!loading && error && !data && (
            <div className="text-alert-fg p-[60px] text-center">
              {" "}
              <div className="text-ui-body mb-[12px]">
                Failed to load reviews
              </div>{" "}
              <div className="text-ui-body text-ink-secondary mb-[16px]">
                {error}
              </div>{" "}
              <Button onClick={loadData} variant="primary">
                Retry
              </Button>{" "}
            </div>
          )}

          {/* Reviews content */}
          {data && (
            <>
              {!loading && error && (
                <div
                  role="alert"
                  className="border-hairline border-zinc-200 text-alert-fg rounded-md mb-[14px] text-ui-body flex flex-wrap items-center justify-between gap-[8px] p-[12px]"
                >
                  <span>
                    Could not refresh reviews: {error}. The list below is
                    from the last successful load.
                  </span>
                  <Button onClick={loadData} variant="secondary">
                    Retry
                  </Button>
                </div>
              )}
              {fallbackLocations.length > 0 && (
                <div className="border-hairline border-zinc-200 text-zinc-900 rounded-md mb-[14px] text-ui-body">
                  {fallbackLocations.map((l) => l.name).join(", ")} currently
                  use Places review fallback until GBP Reviews API access is
                  available.
                </div>
              )}
              {offlineLocations.length > 0 && (
                <div className="border-hairline border-zinc-200 text-alert-fg rounded-md mb-[14px] text-ui-body">
                  Review tracking is offline for{" "}
                  {offlineLocations.map((l) => l.name).join(", ")} — no GBP
                  Reviews API access and no Places API key, so new reviews and
                  removals are not being detected.
                </div>
              )}
              {/* Page header + Sync Reviews button removed: the page tab
                  ("Reviews") already labels this surface, and the hourly
                  cron added in PR #382 (services/scheduler.js) keeps
                  google_reviews fresh without anyone clicking sync. */}

              {/* Stats bar */}
              <div className="flex gap-[12px] mb-[24px] flex-wrap">
                {" "}
                <StatCard
                  label="Total Reviews"
                  value={totalReviews}
                  sub={
                    <span>
                      <span>{Number(avgRating).toFixed(1)}</span>{" "}
                      <Stars count={Math.round(avgRating)} size={13} />
                    </span>
                  }
                />{" "}
                <StatCard
                  label="No Portal Reply"
                  value={unresponded}
                  color={unresponded > 0 ? "text-warn-fg" : "text-green-700"}
                  sub={
                    unresponded > 0 ? "reply via AI Reply below" : "all replied"
                  }
                />{" "}
                <StatCard label="New This Month" value={newThisMonth} />{" "}
                <StatCard
                  label="Response Rate"
                  value={`${responseRate}%`}
                  color={
                    responseRate >= 90
                      ? "text-green-700"
                      : responseRate >= 70
                        ? "text-warn-fg"
                        : "text-alert-fg"
                  }
                  sub={`${respondedCount} of ${ratedTotal} replied`}
                />{" "}
              </div>
              {/* Per-location cards */}
              <div className="flex gap-[12px] mb-[24px] flex-wrap">
                {Object.values(locLookup).map((loc) => (
                  <LocationCard
                    key={loc.id}
                    loc={loc}
                    // A location with no synced reviews (e.g. a brand-new GBP)
                    // has no locationBreakdown entry — show zero bars, never
                    // the all-locations breakdown, which painted 178 5-star
                    // rows under a "0.0 (0)" Venice card.
                    breakdown={
                      locationBreakdown[loc.id] || {
                        5: 0,
                        4: 0,
                        3: 0,
                        2: 0,
                        1: 0,
                      }
                    }
                    onRequestReview={handleRequestReview}
                  />
                ))}
              </div>
              {/* Filter bar */}
              <Card className="mb-5 flex flex-wrap items-center gap-3 rounded-md border border-hairline border-zinc-200 bg-white p-3">
                {" "}
                <ReviewSelect
                  value={filterLocation}
                  onChange={(v) => {
                    setPinnedReviewId(null);
                    setFilterLocation(v);
                  }}
                  options={locationOptions}
                />{" "}
                <ReviewSelect
                  value={filterRating}
                  onChange={(v) => {
                    setPinnedReviewId(null);
                    setFilterRating(v);
                  }}
                  options={ratingOptions}
                />{" "}
                <ReviewSelect
                  value={filterResponded}
                  onChange={(v) => {
                    setPinnedReviewId(null);
                    setFilterResponded(v);
                  }}
                  options={respondedOptions}
                />{" "}
                <Input
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setPinnedReviewId(null);
                    setSearch(e.target.value);
                  }}
                  placeholder="Search reviews..."
                  className="flex-[1_1_180px] min-w-[160px]"
                />{" "}
                <span className="text-ui-body text-ink-secondary" role="status">
                  {loading
                    ? "Updating..."
                    : `${filtered.length} review${filtered.length !== 1 ? "s" : ""}`}
                </span>{" "}
              </Card>
              {/* Reviews feed */}
              {filtered.length === 0 ? (
                <Card className="p-[48px] text-center text-ink-secondary">
                  {" "}
                  <Star size={32} className="mb-[12px]" />{" "}
                  <div className="text-ui-body">
                    No reviews match your filters
                  </div>{" "}
                  <div className="text-ui-body mt-[4px]">
                    Try adjusting your search or filter criteria
                  </div>{" "}
                </Card>
              ) : (
                filtered.map((r) => (
                  <ReviewCard
                    key={r.id}
                    review={r}
                    onReplySubmit={handleReply}
                    onDismiss={handleDismiss}
                    onAutoReplyAction={handleAutoReplyAction}
                  />
                ))
              )}
              {hasMore && (
                <div className="text-center mt-[12px]">
                  {loadMoreError && (
                    <div className="text-alert-fg text-ui-body mb-[8px]">
                      Couldn&apos;t load more reviews ({loadMoreError}) — the
                      reviews above are still loaded; retry below.
                    </div>
                  )}
                  <Button
                    onClick={loadMore}
                    disabled={loadingMore}
                    variant="secondary"
                    className="min-h-[44px]"
                  >
                    {loadingMore ? "Loading..." : "Load more reviews"}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {/* ====================== TAB: REVIEW OUTREACH ====================== */}
      {activeTab === "gbp" && <GBPManagementPanel />}
      {activeTab === "outreach" && <ReviewVelocityEngine />}
      {activeTab === "incentives" && <ReviewIncentivesPanel />}
      {activeTab === "drafts" && <ReviewDraftsPanel />}
    </UiSurface>
  );
}
