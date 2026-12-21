import { useEffect, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { Inbox, Mail, Plus, Send } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { UiSurface } from "../../components/ui/UiSurface";
import { Button } from "../../components/ui/Button";
import { ActionFeedback } from "../../components/ui/ActionFeedback";
import EmailComposer from "./email/EmailComposer";
import useEmailInbox from "./email/useEmailInbox";
import useEmailEditor from "./email/useEmailEditor";
import { EmailSummary, EmailInbox, BlockedSenders } from "./email/EmailMailbox";
import { useScheduledSection } from "./email/useScheduledEmails";
import ScheduledEmails from "./email/ScheduledEmails";

const EMAIL_SECTIONS = [
  { key: "inbox", label: "Inbox" },
  { key: "blocked", label: "Blocked" },
];
const NAV_GRID = { 2: "grid-cols-2", 3: "grid-cols-3" };

function defaultDesktopExpanded() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 768px)").matches;
}

function EmailActivityDisclosure({ mailbox }) {
  const [open, setOpen] = useState(defaultDesktopExpanded);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (event) => { if (event.matches) setOpen(true); };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);
  const hasActivityError = Boolean(mailbox.statsState?.error || mailbox.digestState?.error);
  const effectiveOpen = open || hasActivityError;
  const showMeta = !effectiveOpen && mailbox.stats && !mailbox.statsState?.error;
  return (
    <details
      open={effectiveOpen}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group mb-5 rounded-md border-hairline border-zinc-200 bg-white"
    >
      <summary className="u-focus-ring flex min-h-[44px] cursor-pointer items-center justify-between gap-2 px-4 py-3 text-14 font-medium">
        <span>Email activity</span>
        {showMeta && (
          <span className="text-14 md:text-12 font-normal text-ink-secondary u-nums">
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

function OtherReplyWarning({ replies, connected, pane, mailbox }) {
  const visibleId = connected && pane === "inbox" && !mailbox.messageState.error ? mailbox.selectedEmail?.id : null;
  const hiddenError = Object.values(replies || {}).some((reply) => reply.error && reply.messageId !== visibleId);
  if (!hiddenError) return null;
  return <ActionFeedback error className="mb-4">{mailbox.messageState.error ? "A reply needs attention. Reopen the original email to review it." : "A reply in another conversation needs attention. Open the original email to review it."}</ActionFeedback>;
}

function InboxWithFeedback({ active, mailbox, editor }) {
  const reply = editor.sendFeedback.replies?.[mailbox.selectedEmail?.id];
  const sendFeedback = { ...editor.sendFeedback, reply };
  return <>
    {editor.draftError && editor.draftError.messageId === mailbox.selectedEmail?.id &&
      <ActionFeedback error className="mb-4">Could not create an AI draft. Your text is still here.</ActionFeedback>}
    <EmailInbox active={active} mailbox={mailbox} editor={{ ...editor, sendFeedback }} />
  </>;
}

export default function EmailPage({ navigation, active }) {
  const { user } = useOutletContext();
  const editor = useEmailEditor(user.id);
  const mailbox = useEmailInbox(active, editor.clearDraftResult);
  const { status, statusState, actionFeedback, tab, setTab, connecting, handleConnectGmail } = mailbox;
  const { setShowCompose, hasDrafts, hasComposeDraft, storageError, recoveryNotice } = editor;
  const connected = !statusState.error && Boolean(status?.connected);
  // Schedule send: the arrow menu and the Scheduled tab appear once the
  // Scheduled list has loaded. The list loads even
  // with Gmail disconnected, so queued emails can still be cancelled.
  const { scheduled, sections, pane, mailEditor } = useScheduledSection({ active, tab, editor, baseSections: EMAIL_SECTIONS });
  const action = connected ? {
    key: "compose",
    label: hasComposeDraft ? "Resume draft" : "New email",
    icon: Plus,
    variant: mailbox.selectedEmail ? "secondary" : "primary",
    onClick: (event) => {
      event.currentTarget.focus({ preventScroll: true });
      setShowCompose(true);
    },
  } : status && !statusState.error ? {
    label: "Connect Gmail",
    icon: Send,
    onClick: handleConnectGmail,
    disabled: connecting,
  } : undefined;

  return <UiSurface density="comfortable" className="mx-auto max-w-[1300px] text-ui-body text-ink-primary">
    <AdminCommandHeader {...navigation}
      secondarySections={connected ? sections : []}
      secondaryActiveKey={tab} onSecondaryChange={setTab}
      secondaryAriaLabel="Email section" secondaryNavGridClassName={NAV_GRID[sections.length]} action={action} />
    {actionFeedback && <ActionFeedback error={actionFeedback.error} className="mb-4">{actionFeedback.message}</ActionFeedback>}
    <OtherReplyWarning replies={editor.sendFeedback.replies} connected={connected} pane={pane} mailbox={mailbox} />
    {editor.sendFeedback.compose && (!connected || !editor.showCompose) && <ActionFeedback error={editor.sendFeedback.compose.error} className="mb-4">{editor.sendFeedback.compose.message}</ActionFeedback>}
    {statusState.error ? <div className="min-h-64 rounded-md border-hairline border-zinc-200 bg-white p-6">
      <ActionFeedback error onRetry={mailbox.retryStatus}>Email connection status is unavailable.</ActionFeedback>
    </div> : !status ? <div className="min-h-64 rounded-md border-hairline border-zinc-200 bg-white p-6" role="status">Loading email…</div>
      : !connected ? <div className="mx-auto my-10 max-w-lg rounded-md border-hairline border-zinc-200 bg-white p-6 text-center">
        <Mail size={28} className="mx-auto mb-4 text-ink-secondary" aria-hidden />
        <h2 className="mb-2 text-18 leading-[1.35] font-medium">Connect Gmail</h2>
        <p className="mb-5 text-ink-secondary">Connect your contact@wavespestcontrol.com inbox to view, reply, and manage emails directly from the portal.</p>
        <Button onClick={handleConnectGmail} loading={connecting}>Connect Gmail account</Button>
        <ScheduledWhileDisconnected scheduled={scheduled} editor={editor} mailbox={mailbox} />
      </div> : <>
        {(hasDrafts || storageError) && <ActionFeedback error={storageError} className="mb-4">{recoveryNotice}</ActionFeedback>}
        <EmailActivityDisclosure mailbox={mailbox} />
        {{
          blocked: () => <BlockedSenders mailbox={mailbox} />,
          scheduled: () => <ScheduledEmails scheduled={scheduled} editor={editor} mailbox={mailbox} />,
          inbox: () => <InboxWithFeedback active={active} mailbox={mailbox} editor={mailEditor} />,
        }[pane]()}
      </>}
    <EmailComposer active={active && connected} editor={mailEditor} onSent={mailbox.loadStats} />
  </UiSurface>;
}
