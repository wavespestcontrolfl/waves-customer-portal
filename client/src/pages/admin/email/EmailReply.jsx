// admin-ui-standard: v1
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { useUiDensity } from "../../../components/ui/UiSurface";
import useDictationPending from "../../../hooks/dictationPending";
import useIsMobile from "../../../hooks/useIsMobile";
import useModalFocus from "../../../hooks/useModalFocus";
import { appendStaticLinkClause } from "../../../lib/composerLinks";
import CopyFields from "./CopyFields";
import EmailSendOutcome from "./EmailSendOutcome";
import EmailSignature from "./EmailSignature";
import MessageBody from "./MessageBody";
import MessageEditor from "./MessageEditor";
import { draftNote, everyoneElse, replyAddress } from "./replyAddress";
import ScheduleSendMenu from "./ScheduleSendMenu";
import ScheduleUnconfirmed from "./ScheduleUnconfirmed";

// What the AI wrote replaces the text in the box, so words typed before it can come back.
function DraftLoaded({ draft: { check, replyId, typed, files_in_gmail: files, office_note: open }, editor, disabled }) {
  return <>
    {files?.length > 0 && <ActionFeedback error className="mt-2">Only in the Gmail draft, not in this reply: {files.join(", ")}. Attach it here, or send the draft from Gmail.</ActionFeedback>}
    {open && <ActionFeedback error className="mt-2">Not answered: {open}</ActionFeedback>}
    <ActionFeedback className="mt-2">
      AI draft loaded. {check?.length > 0 ? `Check before sending, not in this conversation or our records: ${check.join(", ")}.` : "Review and edit it before sending."}
    </ActionFeedback>
    {typed?.trim() && <Button className="mt-2" disabled={disabled} onClick={() => { editor.setReplyDraft(replyId, typed); editor.clearDraftResult(); }}>Undo AI draft</Button>}
  </>;
}

function ReplyStatus({ email, editor, busy, wordsPending }) {
  const attemptKey = `reply:${email.id}`, feedback = editor.sendFeedback.reply;
  const draftWaits = draftNote(email, editor.drafts.replies) === "Draft ready" && !feedback && !busy;
  return <>
    {!editor.replySending(email.id) && <EmailSendOutcome attempt={editor.sendAttempts[attemptKey]} onResolve={outcome => editor.reconcileSend(attemptKey, outcome)} />}
    {feedback?.messageId === email.id && <ActionFeedback error={feedback.error} className="mt-2">{feedback.message}</ActionFeedback>}
    <ScheduleUnconfirmed editor={editor} replyId={email.id} className="mt-2" />
    {editor.draftError?.messageId === email.id && <ActionFeedback error className="mt-2">Could not create an AI draft. Your text is still here.</ActionFeedback>}
    {draftWaits && <ActionFeedback className="mt-2">Draft ready. Tap the box, then AI draft, to put it in your reply.{email.draft_office_note && ` Not answered: ${email.draft_office_note}`}</ActionFeedback>}
    {editor.draftResult && <DraftLoaded draft={editor.draftResult} editor={editor} disabled={busy || wordsPending} />}
  </>;
}

// Send waits for dictated words still on their way, or the email would go out without them.
function ReplySend({ email, mailbox, editor, busy, wordsPending, opensDown }) {
  const blocked = wordsPending || Boolean(editor.sendAttempts[`reply:${email.id}`])
    || editor.uploadsOf(email.id).length > 0 || !(editor.drafts.replies[email.id] || "").trim() || Boolean(editor.scheduling);
  return <div className="flex min-w-0 gap-px">
    <Button onClick={() => editor.handleReply(email, mailbox.loadThread)} loading={busy} disabled={blocked || editor.scheduleUnconfirmed(email.id)} className="min-w-0 flex-1">
      Send
    </Button>
    {editor.scheduleEnabled && <ScheduleSendMenu label="Schedule reply options" opensDown={opensDown} disabled={busy || blocked}
      onSchedule={(sendAt) => editor.handleReplySchedule(email, sendAt, () => Promise.all([editor.onScheduled(), mailbox.refreshEmail(email.id)]))} />}
  </div>;
}

function ReplyEditor({ active, email, mailbox, editor, busy, wordsPending }) {
  const text = editor.drafts.replies[email.id] || "";
  const setText = (next) => editor.setReplyDraft(email.id, next);
  return <MessageEditor active={active} busy={busy} text={text} setText={setText} customerId={email.customer_id} recipient={replyAddress(email)}
    onInsertLink={(link) => setText(appendStaticLinkClause(text, link))}
    editor={editor} replyId={email.id}
    tools={<Button onClick={() => editor.handleAiDraft(email, mailbox.isSelected)} loading={editor.drafting === email.id} disabled={busy || wordsPending || Boolean(editor.drafting)}>AI draft</Button>}
    placeholder="Type your reply…" aria-label="Reply" />;
}

function ReplyCopies({ email, mailbox, editor, busy }) {
  return <CopyFields id="email-reply" copies={editor.drafts.copies?.[email.id]} everyone={everyoneElse(email, mailbox.status?.address)} disabled={busy}
    onChange={(copies) => editor.setReplyCopies(email.id, copies)} />;
}

function DiscardReply({ email, editor, disabled }) {
  if (!editor.drafts.replies[email.id]) return null;
  return <Button variant="ghost" onClick={() => editor.setReplyDraft(email.id, "", null)} disabled={disabled}>Discard</Button>;
}

// The whole phone screen is the reply. Send sits at the top, clear of the
// keyboard and of the strip at the bottom of the screen that takes no taps.
function PhoneReply({ label, onClose, shared }) {
  const { email, mailbox, editor, busy, wordsPending } = shared;
  const density = useUiDensity();
  const [showOriginal, setShowOriginal] = useState(false);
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
      <ReplyCopies {...shared} />
      <ReplyEditor {...shared} active />
      <ReplyStatus {...shared} />
      {editor.storageError && <ActionFeedback error>{editor.recoveryNotice}</ActionFeedback>}
      <EmailSignature active />
      {original && <details onToggle={(event) => setShowOriginal(event.currentTarget.open)}>
        <summary className="u-focus-ring flex min-h-11 cursor-pointer items-center text-ink-secondary">Show their message</summary>
        {showOriginal && <MessageBody message={original} />}
      </details>}
      <DiscardReply email={email} editor={editor} disabled={locked} />
    </div>
  </div>, document.body);
}

// Turning the phone can switch between the phone and desktop reply. That would drop
// words the mic is still writing down, so the layout holds until they land.
function usePhoneLayout(wordsPending) {
  const narrow = useIsMobile();
  const layout = useRef(narrow);
  if (!wordsPending) layout.current = narrow;
  return layout.current;
}

// Mounted per email (keyed by the caller), so an open reply never moves to another one.
export default function EmailReply({ active, sender, mailbox, editor }) {
  const { selectedEmail: email } = mailbox;
  const wordsPending = useDictationPending();
  const phone = usePhoneLayout(wordsPending);
  const [open, setOpen] = useState(false);
  // A reply that went out or was queued closes the phone screen; its result shows on the
  // conversation. With words still in the box there is more to do, so it stays.
  // While it is being sent the screen is only out of the way: Undo or a refusal brings it back.
  const feedback = editor.sendFeedback.reply, hasDraft = Boolean(editor.drafts.replies[email.id]);
  const sending = editor.replySending(email.id), shown = open && !sending;
  useLayoutEffect(() => { if (feedback && !feedback.error && !hasDraft) setOpen(false); }, [feedback, hasDraft]);
  // The text must not change while it is being sent or scheduled.
  const busy = sending || editor.scheduling === "reply";
  const recipient = replyAddress(email);
  const relayed = recipient === email.reply_to ? ` (via ${sender})` : "";
  const label = recipient === email.from_address ? `Reply to ${sender}` : `Reply to ${recipient}${relayed}`;
  const shared = { email, mailbox, editor, busy, wordsPending };
  // An open reply keeps the screen until it is closed, whichever way the phone is held.
  if (phone || open) return <>
    {!shown && <section aria-label="Email reply" className="pb-32"><ReplyStatus {...shared} /></section>}
    {active && !shown && !sending && <div className="admin-sticky-action-bar fixed bottom-[140px] right-9 z-[80]">
      <Button className="px-6" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); }}>
        {hasDraft ? "Resume reply" : "Reply"}
      </Button>
    </div>}
    {active && shown && <PhoneReply label={label} onClose={() => setOpen(false)} shared={shared} />}
  </>;
  return <section aria-label="Email reply" className="space-y-3 rounded-md border-hairline border-zinc-200 bg-white p-4">
    <p className="m-0 break-words font-medium">{label}</p>
    <ReplyCopies {...shared} />
    <ReplyEditor {...shared} active={active} />
    <ReplyStatus {...shared} />
    <div className="flex flex-wrap items-center gap-2">
      <ReplySend {...shared} />
      <DiscardReply email={email} editor={editor} disabled={busy || wordsPending} />
    </div>
    <EmailSignature active={active} />
  </section>;
}
