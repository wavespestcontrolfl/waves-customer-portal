import { Button } from "../../components/ui";
import { AgentDraftRichExtras } from "./AiDraftMetaPanel";

// Short reviewer-facing labels for an Agent Review draft's intended_actions
// (Codex r3 P1) — the promise a reviewer must see BEFORE sending copy that
// commits to it. "none" carries no promise and is never shown; an unknown
// type (a future action the drafter added) falls back to its raw string
// rather than disappearing silently.
const INTENDED_ACTION_LABELS = {
  escalate: "escalate to staff",
  book_appointment: "book appointment",
  send_payment_link: "send payment link",
  send_portal_link: "send portal link",
  send_estimate_link: "send estimate link",
};
// An escalation's note names the actual work the outgoing copy promises, so
// the reviewer sees it (Codex r7): known notes get their own instruction,
// any other note is shown as written.
const INTENDED_ACTION_NOTE_LABELS = {
  send_reservice_link: "text their free re-service booking link",
  cancel_request: "process the cancellation request",
  followup_promised: "own the promised follow-up",
};
const draftActions = (draft) => (draft?.intendedActions || []).filter((a) => a?.type && a.type !== "none");

/** Whether the suggested reply may go out in one tap: nothing to check or do first, and nothing of the writer's own to lose. */
export function agentDraftSendsAsIs(draft, { msgBody, attachments, loadedMessageDraft, sendTiming }) {
  if (!draft?.suggestedMessage || draft.lintFailures?.length || draftActions(draft).length) return false;
  return !loadedMessageDraft && !attachments.length && sendTiming === "now" && (!msgBody.trim() || msgBody === draft.suggestedMessage);
}

function intendedActionLabel(action) {
  const type = typeof action === "string" ? action : action?.type;
  const note = typeof action === "string" ? "" : String(action?.note || "").trim();
  const base = INTENDED_ACTION_LABELS[type] || type;
  if (!note) return base;
  return `${base}: ${INTENDED_ACTION_NOTE_LABELS[note] || note}`;
}

const WORDS = "min-w-0 flex-1 text-left text-16 md:text-ui-body text-zinc-900 leading-normal whitespace-pre-wrap [overflow-wrap:anywhere]";

/**
 * The AI's suggested reply: its words and one button. Send when it may go out as written (a tap on the
 * words edits them first), else Edit. In an open chat it sits under the customer's text.
 */
export default function SuggestedReply({ draft, className, question, problem, sendsAsIs, sending, sendBusy, linkBusy, onEdit, onSend, onRunAction }) {
  const actions = draftActions(draft);
  return (
    <div role="group" aria-label="Suggested reply" data-testid="agent-draft"
      className={`px-3 py-2.5 bg-white border-hairline border-zinc-300 rounded-[14px] ${className}`}>
      {question && <div className="mb-2 text-ui-body text-ink-secondary line-clamp-2 [overflow-wrap:anywhere]">“{question}”</div>}
      <div className="flex items-center gap-3">
        {sendsAsIs
          ? <button type="button" title="Edit" className={`${WORDS} min-h-11`} disabled={sending} onClick={onEdit}>{draft.suggestedMessage}</button>
          : <div className={WORDS}>{draft.suggestedMessage}</div>}
        {sendsAsIs && <Button size="sm" className="shrink-0" aria-label="Send suggested reply" disabled={sendBusy} onClick={onSend}>{sending ? "Sending…" : "Send"}</Button>}
        {!sendsAsIs && draft.suggestedMessage && <Button size="sm" className="shrink-0" disabled={sending} onClick={onEdit}>Edit</Button>}
      </div>
      {problem && <div role="alert" className="mt-2 text-ui-body text-alert-fg">{problem}</div>}
      {draft.lintFailures?.length > 0 && (
        <div className="mt-2 text-ui-body text-alert-fg">
          <div className="font-medium">Check before sending</div>
          {draft.lintFailures.map((f) => <div key={f.rule}>{f.reason}</div>)}
        </div>
      )}
      {actions.length > 0 && (
        <div className="mt-2 pt-2 border-t border-hairline border-zinc-200 text-ui-label md:text-ui-caption">
          <span className="font-medium text-zinc-900">Actions: </span>
          <span className="text-ink-secondary">{actions.map(intendedActionLabel).join(", ")}</span>
        </div>
      )}
      <AgentDraftRichExtras draft={draft} busy={linkBusy} onRunAction={onRunAction} />
    </div>
  );
}
