// admin-ui-standard: v1
import { Button } from "../../../components/ui/Button";
import { Field } from "../../../components/ui/Field";
import { Textarea } from "../../../components/ui/Textarea";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import EmailQuickLinks from "../../../components/admin/EmailQuickLinks";
import { appendStaticLinkClause } from "../../../lib/composerLinks";
import EmailSendOutcome from "./EmailSendOutcome";
import { replyAddress } from "./replyAddress";
import ScheduleSendMenu from "./ScheduleSendMenu";
import ScheduleUnconfirmed from "./ScheduleUnconfirmed";

export default function EmailReply({ active, sender, mailbox, editor }) {
  const { selectedEmail } = mailbox;
  const { drafts, setReplyDraft, sending, drafting, draftResult } = editor;
  const replyText = drafts.replies[selectedEmail.id] || "";
  const attemptKey = `reply:${selectedEmail.id}`;
  const attempt = editor.sendAttempts[attemptKey];
  // The text must not change while it is being sent or scheduled.
  const busy = sending || editor.scheduling === "reply";
  const effectiveRecipient = replyAddress(selectedEmail);
  const relayed = effectiveRecipient === selectedEmail.reply_to ? ` (via ${sender})` : "";
  const replyLabel = effectiveRecipient === selectedEmail.from_address ? `Reply to ${sender}` : `Reply to ${effectiveRecipient}${relayed}`;
  return <section aria-label="Email reply" className="rounded-md border-hairline border-zinc-200 bg-white p-4">
    <Field label={replyLabel}>
      <Textarea value={replyText} aria-label="Reply" onChange={(event) => setReplyDraft(selectedEmail.id, event.target.value)} placeholder="Type your reply..." rows={4} />
    </Field>
    {!sending && <EmailSendOutcome attempt={attempt} onResolve={outcome => editor.reconcileSend(attemptKey, outcome)} />}
    {editor.sendFeedback.reply?.messageId === selectedEmail.id && <ActionFeedback error={editor.sendFeedback.reply.error} className="mt-2">{editor.sendFeedback.reply.message}</ActionFeedback>}
    <ScheduleUnconfirmed editor={editor} replyId={selectedEmail.id} className="mt-2" />
    {draftResult && <ActionFeedback className="mt-2">AI draft loaded. Review and edit it before sending.</ActionFeedback>}
    {/* Tools, then the pair: AI draft beside Send reply, whose schedule arrow opens toward the screen. */}
    <div className="mt-3 flex items-center gap-2">
      <EmailQuickLinks key={selectedEmail.id} active={active} recipient={effectiveRecipient} disabled={busy}
        onInsert={(link) => setReplyDraft(selectedEmail.id, appendStaticLinkClause(replyText, link))} />
      {replyText && <Button variant="ghost" onClick={() => setReplyDraft(selectedEmail.id, "")} disabled={busy} className="ml-auto">Discard reply</Button>}
    </div>
    <div className="mt-2 grid grid-cols-2 gap-2">
      <Button onClick={() => editor.handleAiDraft(selectedEmail, mailbox.isSelected)} loading={drafting === selectedEmail.id} disabled={busy || Boolean(drafting)}>
        AI draft
      </Button>
      <div className="flex min-w-0 gap-px">
        <Button onClick={() => editor.handleReply(selectedEmail, mailbox.loadThread)} loading={busy} disabled={Boolean(attempt) || !replyText.trim() || Boolean(editor.scheduling) || editor.scheduleUnconfirmed(selectedEmail.id)} className="min-w-0 flex-1">
          Send reply
        </Button>
        {editor.scheduleEnabled && <ScheduleSendMenu label="Schedule reply options" disabled={sending || Boolean(attempt) || !replyText.trim() || Boolean(editor.scheduling)}
          onSchedule={(sendAt) => editor.handleReplySchedule(selectedEmail, sendAt, editor.onScheduled)} />}
      </div>
    </div>
  </section>;
}
