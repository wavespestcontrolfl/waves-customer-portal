// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { Textarea } from "../../../components/ui/Textarea";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { useUiDensity } from "../../../components/ui/UiSurface";
import useDictationPending from "../../../hooks/dictationPending";
import useIsMobile from "../../../hooks/useIsMobile";
import useModalFocus from "../../../hooks/useModalFocus";
import { appendStaticLinkClause } from "../../../lib/composerLinks";
import EmailBody from "./EmailBody";
import EmailSendOutcome from "./EmailSendOutcome";
import EmailSignature from "./EmailSignature";
import MessageEditor from "./MessageEditor";
import { replyAddress } from "./replyAddress";
import ScheduleSendMenu from "./ScheduleSendMenu";
import ScheduleUnconfirmed from "./ScheduleUnconfirmed";

function ReplyStatus({ email, editor }) {
  const attemptKey = `reply:${email.id}`, feedback = editor.sendFeedback.reply;
  return <>
    {!editor.sending && <EmailSendOutcome attempt={editor.sendAttempts[attemptKey]} onResolve={outcome => editor.reconcileSend(attemptKey, outcome)} />}
    {feedback?.messageId === email.id && <ActionFeedback error={feedback.error} className="mt-2">{feedback.message}</ActionFeedback>}
    <ScheduleUnconfirmed editor={editor} replyId={email.id} className="mt-2" />
    {editor.draftError?.messageId === email.id && <ActionFeedback error className="mt-2">Could not create an AI draft. Your text is still here.</ActionFeedback>}
    {editor.draftResult && <ActionFeedback className="mt-2">AI draft loaded. Review and edit it before sending.</ActionFeedback>}
  </>;
}

// Send waits for dictated words still on their way, or the email would go out without them.
function ReplySend({ email, mailbox, editor, busy, wordsPending, opensDown }) {
  const blocked = wordsPending || Boolean(editor.sendAttempts[`reply:${email.id}`])
    || !(editor.drafts.replies[email.id] || "").trim() || Boolean(editor.scheduling);
  return <div className="flex min-w-0 gap-px">
    <Button onClick={() => editor.handleReply(email, mailbox.loadThread)} loading={busy} disabled={blocked || editor.scheduleUnconfirmed(email.id)} className="min-w-0 flex-1">
      Send reply
    </Button>
    {editor.scheduleEnabled && <ScheduleSendMenu label="Schedule reply options" opensDown={opensDown} disabled={editor.sending || blocked}
      onSchedule={(sendAt) => editor.handleReplySchedule(email, sendAt, editor.onScheduled)} />}
  </div>;
}

function ReplyEditor({ active, email, mailbox, editor, busy, wordsPending, rows }) {
  const text = editor.drafts.replies[email.id] || "";
  const setText = (next) => editor.setReplyDraft(email.id, next);
  return <MessageEditor active={active} busy={busy} text={text} setText={setText} customerId={email.customer_id} recipient={replyAddress(email)}
    onInsertLink={(link) => setText(appendStaticLinkClause(text, link))}
    tools={<Button onClick={() => editor.handleAiDraft(email, mailbox.isSelected)} loading={editor.drafting === email.id} disabled={busy || wordsPending || Boolean(editor.drafting)}>AI draft</Button>}>
    <Textarea value={text} aria-label="Reply" onChange={(event) => setText(event.target.value)} placeholder="Type your reply, or tap the mic and talk" rows={rows} />
  </MessageEditor>;
}

function DiscardReply({ email, editor, disabled }) {
  if (!editor.drafts.replies[email.id]) return null;
  return <Button variant="ghost" onClick={() => editor.setReplyDraft(email.id, "")} disabled={disabled}>Discard reply</Button>;
}

// The whole phone screen is the reply. Send sits at the top, clear of the
// keyboard and of the strip at the bottom of the screen that takes no taps.
function PhoneReply({ label, onClose, shared }) {
  const { email, mailbox, editor, busy, wordsPending } = shared;
  const density = useUiDensity();
  // Closing would drop words still on their way; the talk bar has its own Cancel.
  const locked = busy || wordsPending;
  const close = () => { if (!locked) onClose(); };
  const screenRef = useModalFocus(true, close);
  const original = mailbox.thread.find((message) => message.id === email.id);
  return createPortal(<div ref={screenRef} role="dialog" aria-modal="true" aria-label={label} data-ui-density={density}
    className="ui-dialog fixed inset-0 z-[1000] box-border flex flex-col bg-white text-ui-body text-ink-primary"
    style={{ paddingTop: "env(safe-area-inset-top, 0px)", paddingBottom: "env(safe-area-inset-bottom, 0px)" }}>
    <div className="flex shrink-0 items-center justify-between gap-2 border-b-hairline border-zinc-200 px-2 py-2">
      <Button variant="ghost" onClick={close} disabled={locked} aria-label="Close reply" className="min-w-11 px-2"><X size={20} aria-hidden /></Button>
      <ReplySend {...shared} opensDown />
    </div>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 pb-[140px]">
      <p className="m-0 break-words font-medium">{label}</p>
      <ReplyEditor {...shared} active rows={9} />
      <ReplyStatus email={email} editor={editor} />
      {editor.storageError && <ActionFeedback error>{editor.recoveryNotice}</ActionFeedback>}
      <EmailSignature active />
      {original && <details>
        <summary className="u-focus-ring flex min-h-11 cursor-pointer items-center text-ink-secondary">Show their message</summary>
        <EmailBody html={original.body_html} text={original.body_text} />
      </details>}
      <DiscardReply email={email} editor={editor} disabled={locked} />
    </div>
  </div>, document.body);
}

// Mounted per email (keyed by the caller), so an open reply never moves to another one.
export default function EmailReply({ active, sender, mailbox, editor }) {
  const { selectedEmail: email } = mailbox;
  const mobile = useIsMobile();
  const wordsPending = useDictationPending();
  const [open, setOpen] = useState(false);
  // A reply that went out or was queued closes the phone screen; its result shows on the conversation.
  const feedback = editor.sendFeedback.reply;
  useEffect(() => { if (feedback && !feedback.error) setOpen(false); }, [feedback]);
  // The text must not change while it is being sent or scheduled.
  const busy = editor.sending || editor.scheduling === "reply";
  const recipient = replyAddress(email);
  const relayed = recipient === email.reply_to ? ` (via ${sender})` : "";
  const label = recipient === email.from_address ? `Reply to ${sender}` : `Reply to ${recipient}${relayed}`;
  const shared = { email, mailbox, editor, busy, wordsPending };
  if (mobile) return <>
    {!open && <section aria-label="Email reply" className="pb-20"><ReplyStatus email={email} editor={editor} /></section>}
    {active && !open && <div className="admin-sticky-action-bar fixed inset-x-0 z-[80] border-t-hairline border-zinc-200 bg-white px-4 py-3"
      style={{ bottom: "calc(56px + env(safe-area-inset-bottom, 0px))" }}>
      <Button className="w-full" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); }}>
        {editor.drafts.replies[email.id] ? "Resume reply" : "Reply"}
      </Button>
    </div>}
    {active && open && <PhoneReply label={label} onClose={() => setOpen(false)} shared={shared} />}
  </>;
  return <section aria-label="Email reply" className="space-y-3 rounded-md border-hairline border-zinc-200 bg-white p-4">
    <p className="m-0 break-words font-medium">{label}</p>
    <ReplyEditor {...shared} active={active} rows={7} />
    <ReplyStatus email={email} editor={editor} />
    <div className="flex flex-wrap items-center gap-2">
      <ReplySend {...shared} />
      <DiscardReply email={email} editor={editor} disabled={busy || wordsPending} />
    </div>
    <EmailSignature active={active} />
  </section>;
}
