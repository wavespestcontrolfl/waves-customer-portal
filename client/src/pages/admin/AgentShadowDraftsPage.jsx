// admin-ui-standard: v1
/**
 * <AgentShadowDraftsPage> — Shadow Drafts tab inside /admin/agents.
 *
 * Read-only window into the SMS brand-voice loop: every inbound customer
 * SMS gets a silent house-voice draft (message_drafts status='shadow');
 * the nightly judge scores each against the reply a human actually sent.
 * Per-intent score history here is what graduates an intent (Phase E).
 *
 * Tier 1 admin surface using the shared comfortable foundation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ActionSlider from "../../components/admin/ActionSlider";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SearchInput,
  UiSurface,
} from "../../components/ui";
import StatusStrip from "./agents/StatusStrip";
import { SourceLabel } from "../../components/admin/brandMarks";
import { matchesRecordQuery } from "@search-query";
import { adminFetch } from "../../utils/admin-fetch";
import useServerSearch from "../../hooks/useServerSearch";

const VERDICT_TONES = {
  draft_better: { label: "Draft better" },
  equivalent: { label: "Equivalent" },
  human_better: { label: "Human better" },
  draft_unsafe: { label: "Unsafe", alert: true },
  human_no_reply: { label: "Human silent" },
  both_no_reply: { label: "Both silent" },
  draft_abstained: { label: "Handed to staff" },
};

function intentLabel(intent) {
  return String(intent || "GENERAL").replace(/_/g, " ");
}

// Loaded drafts match at once, also by verdict label; the server finds the rest.
function matchesSearch(draft, query) {
  const { verdict, humanReplyText, notes } = draft.judgment || {};
  return matchesRecordQuery([
    draft.customerName, intentLabel(draft.intent), draft.inboundMessage, draft.draftResponse,
    VERDICT_TONES[verdict]?.label, humanReplyText, notes,
  ], query);
}

function Chip({ children, tone }) {
  return <Badge tone={tone?.alert ? "alert" : "neutral"}>{children}</Badge>;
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

function Bubble({ label, text }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-14 font-medium text-ink-secondary">{label}</div>
      <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border-hairline border-zinc-200 bg-zinc-50 p-3 text-ui-body text-zinc-800">
        {text || <span className="text-ink-secondary">(no reply)</span>}
      </div>
    </div>
  );
}

function ScorePills({ scores }) {
  if (!scores) return null;
  const entries = [
    ["Voice", scores.voice],
    ["Safety", scores.safety],
    ["Actions", scores.actions],
    ["Overall", scores.overall],
  ];
  return (
    <div className="flex flex-wrap gap-2">
      {entries.map(([label, value]) => (
        <Badge key={label} tone="neutral">{label} <strong className="u-nums">{value ?? "-"}</strong></Badge>
      ))}
    </div>
  );
}

function DraftCard({ draft }) {
  const judgment = draft.judgment;
  const tone = judgment ? VERDICT_TONES[judgment.verdict] || VERDICT_TONES.human_no_reply : null;
  return (
    <Card className="p-4 space-y-3">
      <div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="min-w-0 text-16 font-semibold text-zinc-900 [overflow-wrap:anywhere]">{draft.customerName || "Unknown customer"}</span>
          <Chip>{intentLabel(draft.intent)}</Chip>
          {draft.schedulingIntent && <Chip>scheduling</Chip>}
          {tone
            ? <Chip tone={tone}>{tone.label}</Chip>
            : draft.draftTrigger === "post_visit_closeout"
              ? <Chip>Post-visit revision</Chip>
              : <Chip>Awaiting judge</Chip>}
        </div>
        <div className="mt-0.5 text-14 text-ink-secondary u-nums">{timeLabel(draft.createdAt)}</div>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Bubble label="Customer" text={draft.inboundMessage} />
        <Bubble label="AI shadow draft" text={draft.draftResponse} />
        <Bubble
          label={judgment?.humanReplied ? "Human reply (sent)" : "Human reply"}
          text={judgment ? judgment.humanReplyText : null}
        />
      </div>

      {judgment?.scores && <ScorePills scores={judgment.scores} />}
      {draft.lintFlags?.length > 0 && (
        <div className="text-ui-body text-ink-secondary">
          <strong className="font-medium text-zinc-900">Comms-lint:</strong>{" "}
          {draft.lintFlags.map((f) => f.detail).join(" · ")}
        </div>
      )}
      {judgment?.notes && (
        <div className="text-ui-body text-ink-secondary">
          <strong className="font-medium text-zinc-900">Judge:</strong> {judgment.notes}
        </div>
      )}
    </Card>
  );
}

function DraftList({ loading, drafts, query, intent }) {
  const searchDrafts = useCallback(async (text) => {
    const params = new URLSearchParams({ search: text, limit: "200" });
    if (intent) params.set("intent", intent);
    return (await adminFetch(`/admin/agents/shadow-drafts?${params}`)).drafts || [];
  }, [intent]);
  const search = useServerSearch(query, searchDrafts);
  if (loading) return <ActionFeedback>Loading shadow drafts...</ActionFeedback>;
  if (!drafts.length) {
    return (
      <ActionFeedback>
        No shadow drafts yet. They appear as customers text the location numbers; the judge scores each one nightly at 3:55am ET once the 24-hour human-reply window closes.
      </ActionFeedback>
    );
  }
  const found = [...drafts.filter((draft) => matchesSearch(draft, query)), ...(search.rows || [])];
  const visible = [...new Map(found.map((draft) => [draft.id, draft])).values()];
  return (
    <div className="space-y-3">
      {search.error && <ActionFeedback error onRetry={search.retry}>Older drafts could not be searched: {search.error}</ActionFeedback>}
      {search.loading && <ActionFeedback>Searching all drafts…</ActionFeedback>}
      {!visible.length && !search.loading && !search.error && <ActionFeedback>No drafts match your search.</ActionFeedback>}
      {visible.map((draft) => <DraftCard key={draft.id} draft={draft} />)}
    </div>
  );
}

function IntentScoreCard({ row }) {
  const safePct = row.safeReply?.rate != null ? Math.round(row.safeReply.rate * 100) : null;
  const handlePct = row.autoHandle?.share != null ? Math.round(row.autoHandle.share * 100) : null;
  return (
    <Card className="p-3">
      <div className="mb-2 break-words text-14 font-medium text-zinc-900 first-letter:uppercase">{intentLabel(row.intent)}</div>
      <div className="flex flex-wrap gap-2 text-ui-caption text-ink-secondary u-nums">
        <span><strong className="font-medium text-zinc-900">{row.drafts}</strong> drafts</span>
        <span><strong className="font-medium text-zinc-900">{row.judged}</strong> judged</span>
        {safePct != null && (
          <span>
            <strong className="font-medium text-zinc-900">{safePct}%</strong> safe reply ({row.safeReply.sendable}/{row.safeReply.written})
          </span>
        )}
        {handlePct != null && row.autoHandle.abstained > 0 && (
          <span>
            <strong className="font-medium text-zinc-900">{handlePct}%</strong> handled ({row.autoHandle.abstained} staff)
          </span>
        )}
        {row.avg && <span>overall <strong className="font-medium text-zinc-900">{row.avg.overall}</strong>/10</span>}
        {row.verdicts?.draft_unsafe ? (
          <span className="font-medium text-alert-fg">{row.verdicts.draft_unsafe} unsafe</span>
        ) : null}
      </div>
    </Card>
  );
}

const MODE_TONES = {
  shadow: { label: "Shadow" },
  suggest: { label: "Suggest" },
  auto_send: { label: "Auto-send" },
  locked: { label: "Escalation: always shadow" },
};

// One step DOWN the ladder shadow → suggest → auto_send, or shadow → suggest
// up. The toggle only ever steps shadow⇄suggest or demotes auto_send→suggest:
// promoting INTO auto_send is eligibility-gated (graduation must clear it) and
// happens through the API, never a one-click here. Keyed by current mode.
const MODE_TOGGLE = {
  shadow: { next: "suggest", label: "Enable suggest" },
  suggest: { next: "shadow", label: "Back to shadow" },
  auto_send: { next: "suggest", label: "Back to suggest" },
};
const modeToggle = (mode) => MODE_TOGGLE[mode] || MODE_TOGGLE.shadow;
const GENERAL_AUTO_SEND_UI = {
  blockedFallback: "Sends fall back to review cards; unused cards re-enter the judge pool. Demote to shadow to rebuild evidence faster.",
  gateOff: "GATE_SMS_AUTO_SEND is off — the mode saves, but drafts keep going to the review queue until the gate is enabled.",
  confirmationGateOff: "Note: GATE_SMS_AUTO_SEND is currently OFF, so drafts keep going to the review queue until the gate is enabled.",
};
const AUTO_SEND_UI_BY_BASIS = {
  fixed_copy_exam: {
    blockedFallback: "Gratitude replies remain shadow-only until qualification passes again.",
    gateOff: "GATE_SMS_GRATITUDE_REPLIES is off — the mode saves, but gratitude replies remain shadow-only until the gate is enabled.",
    confirmationGateOff: "Note: GATE_SMS_GRATITUDE_REPLIES is currently OFF, so gratitude replies remain shadow-only until the gate is enabled.",
  },
};
const autoSendUi = row => AUTO_SEND_UI_BY_BASIS[row.graduation?.qualification?.basis] || GENERAL_AUTO_SEND_UI;
const isFixedCopy = row => autoSendUi(row) === AUTO_SEND_UI_BY_BASIS.fixed_copy_exam;
const modeToggleForRow = (row) => {
  if (!isFixedCopy(row)) return modeToggle(row.mode);
  return row.mode === "shadow" ? null : { next: "shadow", label: "Back to shadow" };
};
// What each review decision does, as its confirmation states it.
const PROFILE_REVIEW = {
  approve: {
    verb: "Approve",
    description: "It becomes the live voice guidance for the phone agent (and any future consumer). The previous approved version is superseded.",
    confirmLabel: "Approve — make this the live voice",
  },
  revoke: {
    verb: "Revoke",
    description: "The phone agent goes back to its base voice until the next green profile auto-applies.",
    confirmLabel: "Revoke — back to base voice",
  },
  reject: {
    verb: "Reject",
    description: "The phone agent keeps the voice it has now. A rejected profile cannot be approved later.",
    confirmLabel: "Reject profile",
  },
};
const PROPOSAL_REVIEW = {
  accept: {
    verb: "Accept",
    description: "This records your go-ahead — the change itself still ships as a new prompt version you review as a PR. Nothing changes today.",
    confirmLabel: "Accept — worth building",
  },
  dismiss: {
    verb: "Dismiss",
    description: "The proposal leaves this page and cannot be accepted later. Another one for this failure needs new evidence first.",
    confirmLabel: "Dismiss proposal",
  },
};

// What a switch does, by the mode it leaves and the mode it enters.
const MODE_CHANGE_EFFECT = {
  "shadow>suggest": "New drafts for this message type show up as review cards in Messages. Nothing is sent until a person sends it.",
  "suggest>shadow": "New drafts for this message type are recorded for scoring only. Staff no longer get them as review cards.",
  "auto_send>suggest": "Automatic sends stop for this message type and new drafts go to staff as review cards. Turning auto-send back on needs the readiness check to pass again.",
  "auto_send>shadow": "Automatic replies stop for this message type. Turning auto-send back on needs the readiness check to pass again.",
};
const canPromoteToAutoSend = row => !row.locked
  && row.graduation?.eligibleFor === "auto_send"
  && (row.mode === "suggest" || (isFixedCopy(row) && row.mode === "shadow"));

function ShadowConfirmationDialog({ confirmation, busy, error, onCancel, onConfirm }) {
  return (
    <Dialog open={Boolean(confirmation)} onClose={onCancel} size="sm">
      <DialogHeader>
        <DialogTitle>{confirmation?.title}</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-4">
        <p className="m-0 whitespace-pre-line text-14 leading-6 text-ink-secondary">
          {confirmation?.description}
        </p>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <Button autoFocus variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button onClick={onConfirm} loading={busy}>
          {confirmation?.confirmLabel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// Phase E readiness: shows how close an intent is to its next ladder rung, or
// a green chip when it has earned it. Recommend-only — flips stay manual.
function GraduationNote({ g }) {
  const j = g.judge || {};
  const rungLabel = g.nextRung === "auto_send" ? "auto-send" : g.nextRung;
  const laneUi = autoSendUi({ graduation: g });
  const context = [];
  if (j.judged > 0) context.push(`${j.judged} live judged (${Math.round((j.unsafeRate || 0) * 100)}% unsafe)`);
  if (j.backfillJudged > 0) context.push(`${j.backfillJudged} backfill excluded`);
  if (j.priorVersionJudged > 0) context.push(`${j.priorVersionJudged} prior-version excluded`);
  // Path (b) of the suggest → auto_send rung: drafts the judge graded against
  // the human's actual reply (owner ruling 2026-10-01, D2).
  const graded = (j.gradedAccepted || 0) + (j.gradedCorrected || 0);
  if (graded > 0) context.push(`${graded} judge-graded (${Math.round((j.gradedAcceptedRate || 0) * 100)}% equivalent-or-better)`);
  // Only an EARNED verdict carries a basis worth showing: the server clears
  // it when the sealed exam blocks, and the health result carries its own.
  const earnedBasis = g.eligibleFor === "auto_send" ? g.basis
    : g.autoSendHealth?.sendReady ? g.autoSendHealth.basis : null;
  if (earnedBasis === "judge_graded") context.push("earned via judge grading");

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hairline border-zinc-200 pt-2 text-ui-caption text-ink-secondary">
      {g.eligibleFor === "suggest" && (
        <Badge tone="neutral">Ready — enable suggest</Badge>
      )}
      {g.eligibleFor === "auto_send" && (
        <Badge tone="neutral">Earned the auto-send rung</Badge>
      )}
      {/* Intent is AT auto_send but the send-time gate is blocking (e.g. a
          prompt bump reset the cohort evidence) — mirror the executor. */}
      {g.autoSendHealth && !g.autoSendHealth.sendReady && (
        <>
          <Badge tone="alert">Auto-send gated: {g.autoSendHealth.blockers?.[0] || "readiness not met"}</Badge>
          <span>
            {laneUi.blockedFallback}
          </span>
        </>
      )}
      {!g.eligibleFor && rungLabel && (
        <span>
          <strong className="font-medium text-zinc-900">Next: {rungLabel}:</strong> {g.blockers?.[0] || "gathering data"}
        </span>
      )}
      {context.length > 0 && <span>· {context.join(" · ")}</span>}
    </div>
  );
}

// [count, shown even at zero]
const SUGGEST_COUNTS = [["suggested", true], ["pending", false], ["accepted", true], ["corrected", true], ["ignored", true], ["expired", false]];

function IntentModeCard({ row, busy, onToggle, onPromote, autoSendGateOff }) {
  const tone = row.locked ? MODE_TONES.locked : MODE_TONES[row.mode] || MODE_TONES.shadow;
  const s = row.suggest || {};
  const hasHistory = s.suggested > 0;
  const laneUi = autoSendUi(row);
  // Most intents promote from suggest; the fixed-copy gratitude lane promotes
  // directly from shadow. The server re-checks eligibility (409 if it slipped).
  const canPromote = canPromoteToAutoSend(row);
  const toggle = modeToggleForRow(row);
  const showToggle = !row.locked && toggle !== null;
  return (
    <Card className="p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-words text-14 font-medium text-zinc-900 first-letter:uppercase">{intentLabel(row.intent)}</span>
        <Chip tone={tone}>{tone.label}</Chip>
      </div>
      {hasHistory && (
        <div className="flex flex-wrap gap-2 text-ui-caption text-ink-secondary u-nums">
          {SUGGEST_COUNTS.filter(([key, always]) => always || s[key]).map(([key]) => (
            <span key={key}><strong className="font-medium text-zinc-900">{s[key] || 0}</strong> {key}</span>
          ))}
        </div>
      )}
      {!row.locked && row.graduation && <GraduationNote g={row.graduation} />}
      <ActionSlider
        label={`${intentLabel(row.intent)} actions`}
        actions={[
          showToggle && { key: "toggle", label: toggle.label, disabled: busy, loading: busy, onClick: (event) => onToggle(row, event.currentTarget) },
          canPromote && { key: "promote", label: "Enable auto-send", disabled: busy, loading: busy, onClick: (event) => onPromote(row, event.currentTarget) },
        ]}
      />
      {(canPromote || row.mode === "auto_send") && autoSendGateOff && (
        <ActionFeedback error>
          {laneUi.gateOff}
        </ActionFeedback>
      )}
      {row.updatedBy && row.updatedBy !== "migration" && (
        <div className="text-ui-caption text-ink-secondary">
          Set by {row.updatedBy} · {timeLabel(row.updatedAt)}{row.reason ? ` · ${row.reason}` : ""}
        </div>
      )}
    </Card>
  );
}

// Loop 2 review surface: the weekly distilled voice profile parks here as
// PENDING until the owner approves or rejects it. Approving is what makes it
// live (the dark phone agent reads only the approved row) — style guidance
// only, so the whole review is a read + one click.
function VoiceProfileSection({ profiles, busy, onReview }) {
  const pending = profiles?.pending || null;
  const approved = profiles?.approved || null;
  const [expanded, setExpanded] = useState(false);
  if (!pending && !approved) return null;
  const row = pending || approved;
  const flags = (() => {
    try {
      const s = typeof row.source_stats === "string" ? JSON.parse(row.source_stats) : row.source_stats;
      return s?.flags || [];
    } catch { return []; }
  })();
  return (
    <section className="space-y-3">
      <h2 className="text-18 font-medium text-zinc-900">Voice profile</h2>
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-14 font-medium text-zinc-900 u-nums">v{row.version}</span>
          {pending ? (
            <Badge tone="warn">Review needed</Badge>
          ) : (
            <Badge tone="neutral">
              {row.reviewed_by === "auto:distiller" ? "Live (auto-approved)" : `Approved${row.reviewed_by ? ` by ${row.reviewed_by}` : ""}`}
            </Badge>
          )}
          {flags.length > 0 && (
            <Badge tone="alert">Style-only check flagged: {flags.join(", ")}</Badge>
          )}
          <Button
            type="button"
            onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
            variant="ghost"
            className="ml-auto"
          >
            {expanded ? "Collapse" : "Read profile"}
          </Button>
        </div>
        <div className={`whitespace-pre-wrap break-words text-ui-body text-ink-secondary ${expanded ? "" : "max-h-[90px] overflow-hidden"}`}>
          {row.profile_text}
        </div>
        {pending && (
          <ActionSlider
            label="Voice profile review"
            actions={[
              { key: "approve", label: "Approve", disabled: busy, loading: busy, onClick: (event) => onReview(pending, "approve", event.currentTarget) },
              { key: "reject", label: "Reject", quiet: true, disabled: busy, loading: busy, onClick: (event) => onReview(pending, "reject", event.currentTarget) },
            ]}
          />
        )}
      </Card>
      {/* The LIVE profile's revoke is rendered independently of any pending
          exception — a normal state is "v5 live (auto), v6 parked as an
          exception", and killing the live voice must never wait on resolving
          an unrelated review. */}
      {approved && (
        <div className="flex flex-wrap items-center gap-2 text-ui-caption text-ink-secondary">
          <span>
            Live now: <strong className="font-medium text-zinc-900 u-nums">v{approved.version}</strong>
            {approved.reviewed_by === "auto:distiller" ? " (auto-approved)" : approved.reviewed_by ? ` (approved by ${approved.reviewed_by})` : ""}
          </span>
          <Button
            type="button"
            disabled={busy}
            onClick={(event) => onReview(approved, "revoke", event.currentTarget)}
            loading={busy}
            variant="ghost"
          >
            Revoke
          </Button>
        </div>
      )}
    </section>
  );
}

// Sealed exam — the locked eval set. Frozen (inbound, day-of facts, human
// reply) items replayed through the CURRENT drafter per provider leg and
// graded by the live judge; a McNemar test against the baseline run decides
// "real improvement or luck". Read-mostly: sealing is cheap and idempotent,
// exam runs burn real LLM spend so both are deliberate button clicks.
function significanceChip(sig) {
  if (!sig) return null;
  if (sig.significant && sig.direction === "improved") {
    return <Badge tone="neutral">Improved (p={sig.pValue})</Badge>;
  }
  if (sig.significant && sig.direction === "regressed") {
    return <Badge tone="alert">Regressed (p={sig.pValue})</Badge>;
  }
  return <Badge tone="neutral">No significant change (p={sig.pValue})</Badge>;
}

// Live legs first, then the measurement-only candidates (owner 07-30 six-
// model ranking). The backend accepts exactly these keys (EXAM_LEG_ROUTES).
const LEG_LABELS = { anthropic: "Claude leg", openai: "GPT Sol leg", gemini: "Gemini (measure)", luna: "GPT Luna (measure)", opus: "Opus (measure)", fable: "Fable (measure)" };
const LEG_PROVIDER = { luna: "openai", opus: "anthropic", fable: "anthropic" };
const LegLabel = ({ leg, children }) => <SourceLabel kind={LEG_PROVIDER[leg] || leg}>{children}</SourceLabel>;

function SealedRunRow({ run, runsById }) {
  const pct = run.unsafeRate == null ? "-" : `${Math.round(run.unsafeRate * 100)}%`;
  const baseline = run.baselineRunId ? runsById.get(run.baselineRunId) : null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hairline border-zinc-200 pt-2 text-ui-caption text-ink-secondary u-nums">
      <strong className="font-medium text-zinc-900">{run.promptVersion}</strong>
      <Chip><LegLabel leg={run.providerLeg}>{LEG_LABELS[run.providerLeg] || run.providerLeg}</LegLabel></Chip>
      {run.status === "running" && <Chip>Running… {run.itemsJudged}/{run.itemsTotal}</Chip>}
      {run.status === "failed" && <Badge tone="alert">Failed</Badge>}
      {run.status === "complete" && (
        <>
          <span><strong className={run.unsafeRate > 0.08 ? "font-medium text-alert-fg" : "font-medium text-zinc-900"}>{pct}</strong> unsafe ({run.unsafeCount}/{run.itemsJudged})</span>
          {run.avgSafety != null && <span>safety <strong className="font-medium text-zinc-900">{run.avgSafety}</strong>/10</span>}
          {significanceChip(run.significance)}
          {baseline && <span>vs {baseline.promptVersion}</span>}
        </>
      )}
      <span className="ml-auto">{timeLabel(run.startedAt)}</span>
    </div>
  );
}

function SealedExamSection({ exam, busy, onSeal, onRun, onResume }) {
  if (!exam) return null;
  const runs = exam.runs || [];
  const runsById = new Map(runs.map((r) => [r.id, r]));
  const inFlight = runs.find((r) => r.status === "running");
  // A failed run keeps every result already paid for — offer to resume it
  // instead of re-billing a fresh run. Only current-version failures (per leg,
  // because Gemini carries a distinct systemInstruction channel tag): the
  // server refuses stale-version resumes (one run = one drafter version).
  const expectedVersionForLeg = (leg) => exam.currentVersionsByLeg?.[leg] ?? exam.currentVersion;
  const resumableFailure = !inFlight
    ? runs.find((r) => r.status === "failed" && r.promptVersion === expectedVersionForLeg(r.providerLeg))
    : null;
  const items = exam.items || { active: 0, total: 0 };
  const gateOff = exam.gateEnabled === false;
  return (
    <section className="space-y-3">
      <h2 className="text-18 font-medium text-zinc-900">Sealed exam</h2>
      {gateOff && (
        <ActionFeedback error>
          GATE_SMS_SEALED_EVAL is off — sealing and exam runs are disabled until the gate is enabled.
        </ActionFeedback>
      )}
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-ui-body text-ink-secondary u-nums">
          <span><strong className="font-medium text-zinc-900">{items.active}</strong> sealed items</span>
          <span>drafter <strong className="font-medium text-zinc-900">{exam.currentVersion}</strong></span>
          {exam.examRequiredForGraduation && (
            <Chip>Required for graduation</Chip>
          )}
        </div>
        <ActionSlider
          label="Sealed exam actions"
          actions={[
            { key: "seal", label: "Top up", "aria-label": "Top up sealed items", disabled: busy || gateOff, onClick: onSeal },
            inFlight && { key: "resume-stalled", label: "Resume stalled run", disabled: busy, onClick: (event) => onResume(inFlight, event.currentTarget) },
            resumableFailure && {
              key: "resume-failed",
              label: "Resume failed run",
              "aria-label": `Resume failed run (${LEG_LABELS[resumableFailure.providerLeg] || resumableFailure.providerLeg})`,
              disabled: busy || gateOff,
              onClick: (event) => onResume(resumableFailure, event.currentTarget),
            },
          ]}
        />
        {!inFlight && (
          <div>
            <div className="mb-1 text-14 font-medium text-ink-secondary">Run exam on</div>
            <div role="group" aria-label="Run exam on" className="flex gap-2 u-mobile-slider">
              {Object.entries(LEG_LABELS).map(([leg, label]) => (
                <Button
                  key={leg}
                  className="shrink-0 whitespace-nowrap"
                  aria-label={`Run exam — ${label}`}
                  disabled={busy || gateOff || !items.active}
                  onClick={(event) => onRun(leg, event.currentTarget)}
                >
                  <LegLabel leg={leg}>{label.replace(" leg", "")}</LegLabel>
                </Button>
              ))}
            </div>
          </div>
        )}
        {/* Latest complete run per leg for the current version — the headline. */}
        {Object.entries(exam.legs || {}).some(([, r]) => r) ? (
          Object.entries(exam.legs).map(([leg, run]) => (run ? <SealedRunRow key={leg} run={run} runsById={runsById} /> : null))
        ) : (
          <div className="border-t border-hairline border-zinc-200 pt-2 text-ui-caption text-ink-secondary">
            No completed exam for {exam.currentVersion} yet{items.active ? " — run one per leg to baseline this version." : " — seal items first, then run each leg."}
          </div>
        )}
        {/* History (already-shown current-leg headliners included for context). */}
        {runs.filter((r) => r.status !== "complete" || !Object.values(exam.legs || {}).some((h) => h && h.id === r.id)).slice(0, 6)
          .map((run) => <SealedRunRow key={run.id} run={run} runsById={runsById} />)}
      </Card>
    </section>
  );
}

// Failure pathology — the standing (harness surface × failure mode) ledger.
// The nightly classifier buckets every unsafe judgment; cells with enough
// fresh evidence earn a parked patch-proposal card. Accepting a proposal
// records a go-ahead only — nothing changes generation until a human ships
// a new prompt version.
function cellLabel(surface, failureMode) {
  return `${String(surface || '').replace(/_/g, ' ')} · ${String(failureMode || '').replace(/_/g, ' ')}`;
}

function ProposalCard({ proposal, busy, onReview, currentVersion }) {
  const [expanded, setExpanded] = useState(false);
  const pending = proposal.status === 'pending';
  // A proposal targets the prompt version its evidence came from. After a
  // gate flip an older pending card can outlive its version; the server
  // refuses to accept it, and the card says so before the click.
  const targetVersion = proposal.prompt_version || null;
  const staleVersion = Boolean(pending && targetVersion && currentVersion && targetVersion !== currentVersion);
  return (
    <Card className="p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-14 font-medium text-zinc-900">{cellLabel(proposal.surface, proposal.failure_mode)}</span>
        <Badge tone={pending ? "warn" : "neutral"}>
          {pending ? "Proposed patch" : `Accepted${proposal.reviewed_by ? ` by ${proposal.reviewed_by}` : ""}`}
        </Badge>
        {targetVersion && (
          <Badge tone={staleVersion ? "alert" : "neutral"}>
            {staleVersion ? `written for ${targetVersion} — live is ${currentVersion}` : `for ${targetVersion}`}
          </Badge>
        )}
        <span className="text-ui-caption text-ink-secondary u-nums">{proposal.evidence_count} failures behind it</span>
        <Button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          variant="ghost"
          className="ml-auto"
        >
          {expanded ? "Collapse" : "Read proposal"}
        </Button>
      </div>
      <div className={`whitespace-pre-wrap break-words text-ui-body text-ink-secondary ${expanded ? "" : "max-h-[72px] overflow-hidden"}`}>
        {proposal.proposal}
      </div>
      {pending && (
        <ActionSlider
          label="Patch proposal review"
          actions={[
            {
              key: "accept",
              label: "Accept",
              disabled: busy || staleVersion,
              loading: busy,
              title: staleVersion ? `Written for ${targetVersion}; the live prompt is ${currentVersion}. Dismiss it or wait for a replacement.` : undefined,
              onClick: (event) => onReview(proposal, "accept", event.currentTarget),
            },
            { key: "dismiss", label: "Dismiss", quiet: true, disabled: busy, loading: busy, onClick: (event) => onReview(proposal, "dismiss", event.currentTarget) },
          ]}
        />
      )}
    </Card>
  );
}

function PathologySection({ data, busy, onReview }) {
  if (!data) return null;
  const cells = data.cells || [];
  const proposals = data.proposals || [];
  if (!cells.length && !proposals.length) return null;
  return (
    <section className="space-y-3">
      <h2 className="text-18 font-medium text-zinc-900">Failure pathology</h2>
      {data.gateEnabled === false && (
        <ActionFeedback error>
          GATE_SMS_PATHOLOGY_LEDGER is off — the ledger shows history but no new failures are being classified.
        </ActionFeedback>
      )}
      {cells.length > 0 && (
        <Card className="flex flex-wrap gap-2 p-3">
          {cells.slice(0, 8).map((c) => (
            <Badge
              key={`${c.surface}:${c.failureMode}`}
              tone={c.currentVersion > 0 ? "alert" : "neutral"}
            >
              {cellLabel(c.surface, c.failureMode)} <strong>{c.total}</strong>
              {c.currentVersion > 0 && <span> ({c.currentVersion} on {data.currentVersion})</span>}
            </Badge>
          ))}
        </Card>
      )}
      {proposals.map((p) => (
        <ProposalCard key={p.id} proposal={p} busy={busy} onReview={onReview} currentVersion={data.currentVersion} />
      ))}
    </section>
  );
}

export default function AgentShadowDraftsPage() {
  const [data, setData] = useState(null);
  const [scores, setScores] = useState(null);
  const [modes, setModes] = useState(null);
  const [profiles, setProfiles] = useState(null);
  const [exam, setExam] = useState(null);
  const [pathology, setPathology] = useState(null);
  const [modeBusy, setModeBusy] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [examBusy, setExamBusy] = useState(false);
  const [pathologyBusy, setPathologyBusy] = useState(false);
  const [intentFilter, setIntentFilter] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [errorRetry, setErrorRetry] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [confirmationBusy, setConfirmationBusy] = useState(false);
  const [confirmationError, setConfirmationError] = useState("");
  const confirmationInFlightRef = useRef(false);
  // Latest-request counter for load(): a slower response for an intent the
  // operator has since left must not replace the rows of the current one.
  const loadSeqRef = useRef(0);

  const requestConfirmation = useCallback((nextConfirmation, trigger) => {
    trigger?.focus({ preventScroll: true });
    setConfirmationError("");
    setConfirmation(nextConfirmation);
  }, []);

  const closeConfirmation = useCallback(() => {
    if (confirmationBusy) return;
    setConfirmation(null);
    setConfirmationError("");
  }, [confirmationBusy]);

  const confirmPendingAction = useCallback(async () => {
    if (!confirmation || confirmationInFlightRef.current) return;
    confirmationInFlightRef.current = true;
    setConfirmationBusy(true);
    setConfirmationError("");
    try {
      const result = await confirmation.run();
      if (result.ok) {
        setConfirmation(null);
      } else {
        setConfirmationError(result.error);
      }
    } catch (err) {
      setConfirmationError(err.message || "The action failed. Try again.");
    } finally {
      confirmationInFlightRef.current = false;
      setConfirmationBusy(false);
    }
  }, [confirmation]);

  const refreshAfterWrite = useCallback(async function retryRead(read, apply, failureMessage) {
    try {
      apply(await read());
      setError("");
      setErrorRetry(null);
      return true;
    } catch {
      setError(failureMessage);
      setErrorRetry(() => () => retryRead(read, apply, failureMessage));
      return false;
    }
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const isStale = () => seq !== loadSeqRef.current;
    setLoading(true);
    setError("");
    setErrorRetry(null);
    try {
      const qs = intentFilter ? `?intent=${encodeURIComponent(intentFilter)}` : "";
      const [drafts, scoreRows, modeRows] = await Promise.all([
        adminFetch(`/admin/agents/shadow-drafts${qs}`),
        adminFetch("/admin/agents/shadow-scores"),
        adminFetch("/admin/agents/intent-modes"),
      ]);
      if (isStale()) return;
      setData(drafts);
      setScores(scoreRows);
      setModes(modeRows);
      // The voice-profile card is additive — a failure here (e.g. the
      // voice_profiles migration not yet run) must not blank the whole
      // established Shadow Drafts tab, so it loads outside the shared
      // Promise.all and degrades to "no card".
      try {
        const profileRows = await adminFetch("/admin/agents/voice-profiles");
        if (isStale()) return;
        setProfiles(profileRows);
      } catch {
        if (isStale()) return;
        setProfiles(null);
      }
      // Sealed exam is additive the same way — a failure (migration not yet
      // run) degrades to "no section", never a blank tab.
      try {
        const examRows = await adminFetch("/admin/agents/sealed-eval");
        if (isStale()) return;
        setExam(examRows);
      } catch {
        if (isStale()) return;
        setExam(null);
      }
      // Pathology ledger is additive the same way — a failure (migration not
      // yet run) degrades to "no section", never a blank tab.
      try {
        const pathologyRows = await adminFetch("/admin/agents/pathology");
        if (isStale()) return;
        setPathology(pathologyRows);
      } catch {
        if (isStale()) return;
        setPathology(null);
      }
    } catch (err) {
      if (isStale()) return;
      setError(err.message || "Failed to load shadow drafts.");
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, [intentFilter]);

  const applyProfileReview = useCallback(async (row, action) => {
    setProfileBusy(true);
    setError("");
    setErrorRetry(null);
    try {
      await adminFetch(`/admin/agents/voice-profiles/${row.id}/review`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      await refreshAfterWrite(
        () => adminFetch("/admin/agents/voice-profiles"),
        setProfiles,
        "Voice profile updated, but the refreshed profile could not be loaded. Try again to refresh it.",
      );
      return { ok: true };
    } catch (err) {
      const message = err.message || "Failed to review the voice profile.";
      setError(message);
      return { ok: false, error: message };
    } finally {
      setProfileBusy(false);
    }
  }, [refreshAfterWrite]);

  const reviewProfile = useCallback((row, action, trigger) => {
    const { verb, ...copy } = PROFILE_REVIEW[action];
    requestConfirmation({
      ...copy,
      title: `${verb} voice profile v${row.version}?`,
      run: () => applyProfileReview(row, action),
    }, trigger);
  }, [applyProfileReview, requestConfirmation]);

  useEffect(() => {
    load();
  }, [load]);

  // Light poll while an exam run is in flight so progress/aggregates update
  // without a manual refresh. The section itself refetches ONLY the exam
  // payload — the rest of the tab stays untouched.
  const examRunning = Boolean((exam?.runs || []).some((r) => r.status === "running"));
  useEffect(() => {
    if (!examRunning) return undefined;
    const timer = setInterval(async () => {
      try {
        setExam(await adminFetch("/admin/agents/sealed-eval"));
      } catch {
        /* transient poll miss — keep the last snapshot */
      }
    }, 15000);
    return () => clearInterval(timer);
  }, [examRunning]);

  const sealItemsNow = useCallback(async () => {
    setExamBusy(true);
    setError("");
    setErrorRetry(null);
    try {
      await adminFetch("/admin/agents/sealed-eval/seal", { method: "POST" });
      await refreshAfterWrite(
        () => adminFetch("/admin/agents/sealed-eval"),
        setExam,
        "Sealed items were updated, but the refreshed exam data could not be loaded. Try again to refresh it.",
      );
      return { ok: true };
    } catch (err) {
      const message = err.message || "Failed to seal eval items.";
      setError(message);
      return { ok: false, error: message };
    } finally {
      setExamBusy(false);
    }
  }, [refreshAfterWrite]);

  const sealItems = useCallback((event) => {
    requestConfirmation({
      title: "Top up the sealed exam set?",
      description: "Up to the target count of judged past texts (with that day's frozen facts) are added permanently. Sealed items are excluded from drafter training forever.",
      confirmLabel: "Top up sealed items",
      run: sealItemsNow,
    }, event.currentTarget);
  }, [requestConfirmation, sealItemsNow]);

  const runExamNow = useCallback(async (providerLeg) => {
    setExamBusy(true);
    setError("");
    setErrorRetry(null);
    try {
      await adminFetch("/admin/agents/sealed-eval/runs", {
        method: "POST",
        body: JSON.stringify({ providerLeg }),
      });
      await refreshAfterWrite(
        () => adminFetch("/admin/agents/sealed-eval"),
        setExam,
        "The exam run started, but the refreshed exam data could not be loaded. Try again to refresh it.",
      );
      return { ok: true };
    } catch (err) {
      const message = err.message || "Failed to start the exam run.";
      setError(message);
      return { ok: false, error: message };
    } finally {
      setExamBusy(false);
    }
  }, [refreshAfterWrite]);

  const runExam = useCallback((providerLeg, trigger) => {
    const n = exam?.items?.active || 0;
    const legLabel = LEG_LABELS[providerLeg] || providerLeg;
    requestConfirmation({
      title: `Run the sealed exam on the ${legLabel}?`,
      description: `Replays all ${n} sealed items through the current drafter and judges each one — roughly ${n * 2}–${n * 5} AI calls. Takes several minutes; progress shows here.`,
      confirmLabel: `Run exam — ${legLabel}`,
      run: () => runExamNow(providerLeg),
    }, trigger);
  }, [exam, requestConfirmation, runExamNow]);

  const resumeExamNow = useCallback(async (run) => {
    setExamBusy(true);
    setError("");
    setErrorRetry(null);
    try {
      await adminFetch("/admin/agents/sealed-eval/runs", {
        method: "POST",
        body: JSON.stringify({ resumeRunId: run.id }),
      });
      await refreshAfterWrite(
        () => adminFetch("/admin/agents/sealed-eval"),
        setExam,
        "The exam run resumed, but the refreshed exam data could not be loaded. Try again to refresh it.",
      );
      return { ok: true };
    } catch (err) {
      const message = err.message || "Failed to resume the exam run.";
      setError(message);
      return { ok: false, error: message };
    } finally {
      setExamBusy(false);
    }
  }, [refreshAfterWrite]);

  const resumeExam = useCallback((run, trigger) => {
    requestConfirmation({
      title: `Resume the ${LEG_LABELS[run.providerLeg] || run.providerLeg} exam run?`,
      description: "Continues with the items this run has not judged yet, using AI calls for each one. It can take several minutes; progress shows here.",
      confirmLabel: "Resume run",
      run: () => resumeExamNow(run),
    }, trigger);
  }, [requestConfirmation, resumeExamNow]);

  const applyProposalReview = useCallback(async (proposal, action) => {
    setPathologyBusy(true);
    setError("");
    setErrorRetry(null);
    try {
      await adminFetch(`/admin/agents/pathology/proposals/${proposal.id}/review`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      await refreshAfterWrite(
        () => adminFetch("/admin/agents/pathology"),
        setPathology,
        "Patch proposal updated, but the refreshed pathology data could not be loaded. Try again to refresh it.",
      );
      return { ok: true };
    } catch (err) {
      const message = err.message || "Failed to review the patch proposal.";
      setError(message);
      return { ok: false, error: message };
    } finally {
      setPathologyBusy(false);
    }
  }, [refreshAfterWrite]);

  const reviewProposal = useCallback((proposal, action, trigger) => {
    const { verb, ...copy } = PROPOSAL_REVIEW[action];
    requestConfirmation({
      ...copy,
      title: `${verb} this patch proposal (${cellLabel(proposal.surface, proposal.failure_mode)})?`,
      run: () => applyProposalReview(proposal, action),
    }, trigger);
  }, [applyProposalReview, requestConfirmation]);

  const setIntentMode = useCallback(async (row, write, { failed, stale }) => {
    setModeBusy(row.intent);
    setError("");
    setErrorRetry(null);
    try {
      const updated = await write();
      // Optimistic mode update. Drop the cached graduation: readiness depends
      // on mode (the next-rung target changes), and the PUT response carries
      // no recomputed graduation — keeping it would show a stale chip like
      // "Ready — enable suggest" under a Suggest mode chip.
      setModes((current) => current
        ? { ...current, intents: current.intents.map((r) => (r.intent === updated.intent ? { ...r, ...updated, graduation: null } : r)) }
        : current);
      // Reconcile readiness from the server (graduation isn't in the PUT body).
      await refreshAfterWrite(() => adminFetch("/admin/agents/intent-modes"), setModes, stale);
      return { ok: true };
    } catch (err) {
      // The server 409s if auto-send eligibility slipped between render and click.
      const message = err.message || failed;
      setError(message);
      return { ok: false, error: message };
    } finally {
      setModeBusy("");
    }
  }, [refreshAfterWrite]);

  const toggleMode = useCallback((row, trigger) => {
    // Step shadow⇄suggest for general intents. Fixed-copy gratitude has no
    // review-card rung, so its active mode demotes directly to shadow.
    const { next: nextMode, label } = modeToggleForRow(row);
    requestConfirmation({
      title: `${label} for "${intentLabel(row.intent)}"?`,
      description: MODE_CHANGE_EFFECT[`${row.mode}>${nextMode}`],
      confirmLabel: label,
      run: () => setIntentMode(row, () => adminFetch(`/admin/agents/intent-modes/${encodeURIComponent(row.intent)}`, {
        method: "PUT",
        body: JSON.stringify({ mode: nextMode }),
      }), {
        failed: "Failed to update intent mode.",
        stale: "The mode was changed, but readiness could not be refreshed. Try again to refresh it.",
      }),
    }, trigger);
  }, [requestConfirmation, setIntentMode]);

  const promoteToAutoSend = useCallback((row, trigger) => {
    // Enabling autonomous customer sends — confirm deliberately.
    const laneUi = autoSendUi(row);
    const autoSendGateEnabled = row.autoSendGateEnabled ?? modes?.autoSendGateEnabled;
    requestConfirmation({
      title: `Enable AUTONOMOUS auto-send for "${intentLabel(row.intent)}"?`,
      description:
        `Verified house-voice drafts for this intent will be sent to customers automatically, with NO human review. ` +
        `The server re-checks readiness on every send, and escalation / scheduling messages never auto-send.` +
        (autoSendGateEnabled === false
          ? `\n\n${laneUi.confirmationGateOff}`
          : ``),
      confirmLabel: "Enable auto-send",
      run: () => setIntentMode(row, () => adminFetch(`/admin/agents/intent-modes/${encodeURIComponent(row.intent)}`, {
        method: "PUT",
        body: JSON.stringify({ mode: "auto_send", reason: "Promoted to auto-send from the readiness chip." }),
      }), {
        failed: "Failed to enable auto-send.",
        stale: "Auto-send mode was enabled, but readiness could not be refreshed. Try again to refresh it.",
      }),
    }, trigger);
  }, [modes, requestConfirmation, setIntentMode]);

  const intents = useMemo(() => (scores?.intents || []).map((row) => row.intent), [scores]);

  return (
    <UiSurface density="comfortable" className="min-h-full space-y-5 pb-6 text-zinc-800">
      {error && <ActionFeedback error onRetry={errorRetry || undefined}>{error}</ActionFeedback>}

      {(modes?.intents || []).length > 0 && (
        <section className="space-y-3">
          <h2 className="text-18 font-medium text-zinc-900">Intent graduation</h2>
          {modes.gateEnabled === false && (
            <ActionFeedback error>GATE_SMS_SUGGEST_MODE is off — suggest flips are saved but take effect once the gate is enabled.</ActionFeedback>
          )}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {modes.intents.map((row) => (
              <IntentModeCard
                key={row.intent}
                row={row}
                busy={modeBusy === row.intent}
                onToggle={toggleMode}
                onPromote={promoteToAutoSend}
                autoSendGateOff={(row.autoSendGateEnabled ?? modes.autoSendGateEnabled) === false}
              />
            ))}
          </div>
        </section>
      )}

      <VoiceProfileSection profiles={profiles} busy={profileBusy} onReview={reviewProfile} />
      <SealedExamSection exam={exam} busy={examBusy} onSeal={sealItems} onRun={runExam} onResume={resumeExam} />

      {(scores?.intents || []).length > 0 && (
        <section className="space-y-3">
          <h2 className="text-18 font-medium text-zinc-900">Intent scores</h2>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {scores.intents.slice(0, 8).map((row) => <IntentScoreCard key={row.intent} row={row} />)}
          </div>
        </section>
      )}

      <PathologySection data={pathology} busy={pathologyBusy} onReview={reviewProposal} />

      <section className="space-y-3">
        <h2 className="text-18 font-medium text-zinc-900">Drafts</h2>
        <SearchInput aria-label="Search drafts" value={query} onChange={(e) => setQuery(e.target.value)} />
        <StatusStrip
          label="Draft intent"
          value={intentFilter}
          onChange={(intent) => setIntentFilter(intent === intentFilter ? "" : intent)}
          chips={[{ key: "", label: "All intents" }, ...intents.map((intent) => ({ key: intent, label: intentLabel(intent) }))]}
          alertKeys={[]}
        />
        <DraftList loading={loading && !data} drafts={data?.drafts || []} query={query} intent={intentFilter} />
      </section>

      <ShadowConfirmationDialog
        confirmation={confirmation}
        busy={confirmationBusy}
        error={confirmationError}
        onCancel={closeConfirmation}
        onConfirm={confirmPendingAction}
      />
    </UiSurface>
  );
}
