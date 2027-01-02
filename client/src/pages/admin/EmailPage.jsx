// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { Plus } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { swipeHold } from "../../components/admin/PageSwipe";
import { UiSurface } from "../../components/ui/UiSurface";
import { PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { Button } from "../../components/ui/Button";
import { cn } from "../../components/ui/cn";
import { ActionFeedback } from "../../components/ui/ActionFeedback";
import EmailComposer from "./email/EmailComposer";
import useEmailInbox from "./email/useEmailInbox";
import useEmailEditor from "./email/useEmailEditor";
import { EmailSummary, EmailInbox, BlockedSenders } from "./email/EmailMailbox";
import { useScheduledSection } from "./email/useScheduledEmails";
import ScheduledEmails from "./email/ScheduledEmails";
import UndoSend from "./email/UndoSend";

// Real mail can land in Spam Hold by mistake, so its tab says how many wait there.
function emailSections({ stats, statsState }) {
  const held = !statsState.error && stats?.quarantined;
  return [
    { key: "inbox", label: "Inbox" },
    { key: "spam", label: held ? `Spam Hold (${held})` : "Spam Hold" },
    { key: "blocked", label: "Blocked" },
  ];
}
const NAV_GRID = { 3: "grid-cols-3", 4: "grid-cols-4" };

// Counts for the day, folded under the mail so the inbox starts at the top. On smaller
// screens an open email has the page to itself, but a failure and its retry always show.
function EmailActivityDisclosure({ mailbox, pane }) {
  const [open, setOpen] = useState(false);
  const hasActivityError = Boolean(mailbox.statsState?.error || mailbox.digestState?.error);
  const effectiveOpen = open || hasActivityError;
  const reading = pane === "inbox" && mailbox.selectedEmail && !hasActivityError;
  const showMeta = !effectiveOpen && mailbox.stats && !mailbox.statsState?.error;
  return (
    <details
      open={effectiveOpen}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className={cn("mt-5 rounded-md border-hairline border-zinc-200 bg-white", reading && "max-xl:hidden")}
    >
      <summary className="u-focus-ring flex min-h-[44px] cursor-pointer items-center justify-between gap-2 px-4 py-3 text-14 font-medium">
        <span>Email activity</span>
        {showMeta && (
          <span className="text-14 font-normal text-ink-secondary u-nums">
            {mailbox.stats.unread ?? 0} unread · {mailbox.stats.today ?? 0} today
          </span>
        )}
      </summary>
      <div className="px-4 pb-1"><EmailSummary mailbox={mailbox} /></div>
    </details>
  );
}

// With Gmail disconnected, emails already scheduled stay reachable: Cancel
// send and Back to draft need no Gmail. Composing and sending still do.
function ScheduledWhileDisconnected({ scheduled, editor, mailbox }) {
  if (scheduled.emails.length === 0) return null;
  return <div className="mt-6 text-left">
    <h3 className="mb-2 font-medium">Scheduled emails</h3>
    <ScheduledEmails scheduled={scheduled} editor={editor} mailbox={mailbox} />
  </div>;
}

function EmailWarnings({ editor, connected, pane, mailbox }) {
  const { replies, compose } = editor.sendFeedback;
  const visibleId = connected && pane === "inbox" && !mailbox.messageState.error ? mailbox.selectedEmail?.id : null;
  const hiddenError = Object.values(replies || {}).some((reply) => reply.error && reply.messageId !== visibleId);
  // The email may be far from view by the time its send fails: bring the warning to it.
  const composeError = Boolean(compose?.error) && !editor.showCompose;
  const warningRef = useRef(null);
  useEffect(() => { if (hiddenError || composeError) warningRef.current?.scrollIntoView?.({ block: "center" }); }, [hiddenError, composeError]);
  return <div ref={warningRef}>
    {compose && (!connected || !editor.showCompose) &&
      <ActionFeedback error={compose.error} className="mb-4">{compose.message}</ActionFeedback>}
    {hiddenError && <ActionFeedback error className="mb-4">{mailbox.messageState.error ? "A reply needs attention. Reopen the original email to review it." : "A reply in another conversation needs attention. Open the original email to review it."}</ActionFeedback>}
  </div>;
}

function InboxWithFeedback({ active, mailbox, editor }) {
  const reply = editor.sendFeedback.replies?.[mailbox.selectedEmail?.id];
  const sendFeedback = { ...editor.sendFeedback, reply };
  // With an email open, a swipe does nothing.
  return <>
    <span hidden {...swipeHold(active && Boolean(mailbox.selectedEmail))} />
    <EmailInbox active={active} mailbox={mailbox} editor={{ ...editor, sendFeedback }} />
  </>;
}

export default function EmailPage({ navigation, active }) {
  const { user } = useOutletContext();
  const editor = useEmailEditor(user.id);
  const mailbox = useEmailInbox(active, editor.clearDraftResult);
  const { status, statusState, actionFeedback, tab, setTab, connecting, handleConnectGmail } = mailbox;
  const { setShowCompose, hasDrafts, hasComposeDraft, storageError, recoveryNotice, sendHeldNow } = editor;
  const connected = !statusState.error && Boolean(status?.connected);
  // Schedule send: the arrow menu and the Scheduled tab appear once the
  // Scheduled list has loaded. The list loads even
  // with Gmail disconnected, so queued emails can still be cancelled.
  const { scheduled, sections, pane, mailEditor } = useScheduledSection({ active, tab, editor, baseSections: emailSections(mailbox) });
  // Another Communications tab hides Undo, so the email goes now.
  useEffect(() => { if (!active) sendHeldNow(); }, [active]);
  const action = connected ? {
    key: "compose",
    ...(hasComposeDraft ? { label: "Resume draft" } : { label: "Email", "aria-label": "New email", icon: Plus }),
    disabled: editor.composeSending,
    onClick: (event) => {
      event.currentTarget.focus({ preventScroll: true });
      setShowCompose(true);
    },
  } : status && !statusState.error ? {
    label: "Connect Gmail",
    onClick: handleConnectGmail,
    disabled: connecting,
  } : undefined;

  return <UiSurface density="comfortable" className="mx-auto max-w-[1300px] text-ui-body text-ink-primary">
    <AdminCommandHeader swipe={active} {...navigation}
      secondarySections={connected ? sections : []}
      secondaryActiveKey={tab} onSecondaryChange={setTab}
      secondaryAriaLabel="Email section" secondaryNavGridClassName={NAV_GRID[sections.length]} action={action} />
    {actionFeedback && <ActionFeedback error={actionFeedback.error} className="mb-4">{actionFeedback.message}</ActionFeedback>}
    <EmailWarnings editor={editor} connected={connected} pane={pane} mailbox={mailbox} />
    {statusState.error ? <div className="min-h-64 rounded-md border-hairline border-zinc-200 bg-white p-6">
      <ActionFeedback error onRetry={mailbox.retryStatus}>Email connection status is unavailable.</ActionFeedback>
    </div> : !status ? <PhoneListLoading>Loading email…</PhoneListLoading>
      : !connected ? <div className="mx-auto my-10 max-w-lg rounded-md border-hairline border-zinc-200 bg-white p-6 text-center">
        <h2 className="mb-2 text-18 leading-[1.35] font-medium">Connect Gmail</h2>
        <p className="mb-5 text-ink-secondary">Use the contact@wavespestcontrol.com Google account.</p>
        <Button onClick={handleConnectGmail} loading={connecting} className="w-full md:w-auto">Connect Gmail account</Button>
        <ScheduledWhileDisconnected scheduled={scheduled} editor={editor} mailbox={mailbox} />
      </div> : <>
        {(hasDrafts || storageError) && <ActionFeedback error={storageError} className="mb-4">{recoveryNotice}</ActionFeedback>}
        {{
          blocked: () => <BlockedSenders mailbox={mailbox} />,
          scheduled: () => <ScheduledEmails scheduled={scheduled} editor={editor} mailbox={mailbox} />,
          inbox: () => <InboxWithFeedback active={active} mailbox={mailbox} editor={mailEditor} />,
        }[pane]()}
        <EmailActivityDisclosure mailbox={mailbox} pane={pane} />
      </>}
    <EmailComposer active={active && connected} editor={mailEditor} onSent={mailbox.loadStats} />
    <UndoSend editor={editor} nameFor={(to) => to === mailbox.selectedEmail?.from_address && mailbox.selectedEmail.from_name} />
  </UiSurface>;
}
