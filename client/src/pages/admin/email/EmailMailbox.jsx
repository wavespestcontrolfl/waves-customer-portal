// admin-ui-standard: v1
import { PayeeName } from "../../../components/admin/BrandLogo";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Clock, Flag, Paperclip, Star } from "lucide-react";
import { Button, buttonStyles } from "../../../components/ui/Button";
import { CloseButton } from "../../../components/ui/CloseButton";
import { SearchInput } from "../../../components/ui/SearchInput";
import useIsMobile from "../../../hooks/useIsMobile";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { Input } from "../../../components/ui/Input";
import { Sheet, SheetBody, SheetHeader } from "../../../components/ui/Sheet";
import { cn } from "../../../components/ui/cn";
import { decodeHtmlEntities } from "../../../lib/decodeHtmlEntities";
import { formatETListTime } from "../../../lib/timezone";
import EmailLike from "./EmailLike";
import MessageBody from "./MessageBody";
import EmailReply from "./EmailReply";
import { autoActionNote } from "./emailAutoAction";
import { draftNote, wentOut } from "./replyAddress";
import { formatSendAt, snoozePresets } from "./scheduleSend";
import TimeChoices from "./TimeChoices";

const CATEGORY_LABELS = {
  lead_inquiry: "Lead", customer_request: "Customer", complaint: "Complaint", vendor_invoice: "Invoice",
  vendor_communication: "Vendor", scheduling: "Scheduling", review_notification: "Review", regulatory: "Regulatory",
  marketing_newsletter: "Newsletter", internal: "Internal", spam: "Spam", other: "Other",
  // A known vendor domain, stored at sync before (or without) the classifier.
  vendor: "Vendor",
};

function timeAgo(dateStr) {
  const date = new Date(dateStr), seconds = (Date.now() - date) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });
}

export function EmailSummary({ mailbox }) {
  const { stats, digest, statsState, digestState, loadStats, loadDigest } = mailbox;
  return <div className="mb-5 space-y-3">
    {digestState.error && <ActionFeedback error onRetry={loadDigest}>Today's email activity is unavailable.</ActionFeedback>}
    {statsState.error && <ActionFeedback error onRetry={loadStats}>Email counts are unavailable.</ActionFeedback>}
    {!digestState.error && digest && digest.total_received > 0 && <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-md border-hairline border-zinc-200 bg-white p-4 text-ui-body text-ink-secondary">
      <span className="font-medium text-ink-primary">Today</span>
      <span><span className="u-nums text-ink-primary">{digest.total_received}</span> received</span>
      {[
        { label: "leads created", value: digest.leads_created },
        { label: "spam quarantined", value: digest.spam_quarantined ?? digest.spam_blocked },
        { label: "invoices", value: digest.invoices_processed },
        { label: "domains blocked", value: digest.domains_blocked_today },
      ].filter((item) => item.value > 0).map((item) => <span key={item.label}><span className="u-nums text-ink-primary">{item.value}</span> {item.label}</span>)}
    </div>}
    <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-4">
      {[
        { label: "Unread", value: stats?.unread }, { label: "Today", value: stats?.today },
        { label: "Vendor", value: stats?.vendor }, { label: "Total", value: stats?.total },
      ].map((item) => <div key={item.label} className="rounded-md border-hairline border-zinc-200 bg-white p-4">
        <dt className="text-ui-caption text-ink-secondary">{item.label}</dt>
        <dd className="u-nums m-0 mt-1 text-18 leading-[1.35] font-medium">{statsState.error ? "—" : item.value ?? "—"}</dd>
      </div>)}
    </dl>
  </div>;
}

export function BlockedSenders({ mailbox }) {
  const { blocked, blockInput, setBlockInput, handleBlock, handleUnblock, blockedState, loadBlocked, pendingAction } = mailbox;
  return <section aria-label="Blocked senders" className="space-y-4">
    <div className="flex flex-wrap items-end gap-2 rounded-md border-hairline border-zinc-200 bg-white p-4">
      <Input disabled={Boolean(pendingAction)} value={blockInput} onChange={(event) => setBlockInput(event.target.value)}
        onKeyDown={(event) => event.key === "Enter" && handleBlock()}
        aria-label="Domain or email to block" className="min-w-0 flex-1"
        placeholder="Block domain or email (e.g. spammer.com or bad@example.com)" />
      <Button onClick={handleBlock} loading={pendingAction === "block"} disabled={Boolean(pendingAction) || !blockInput.trim()}>Block</Button>
    </div>
    <div className="overflow-hidden rounded-md border-hairline border-zinc-200 bg-white">
      {blockedState.error ? <ActionFeedback error onRetry={loadBlocked} className="min-h-40 p-6">Blocked senders are unavailable.</ActionFeedback>
        : blockedState.empty ? <PhoneListLoading>Loading blocked senders…</PhoneListLoading>
        : <HoldUntilFresh held={blockedState.held}>{blocked.length === 0 ? <p className="m-0 p-8 text-center text-ink-secondary">No blocked senders</p>
        : <ul className="m-0 list-none p-0">{blocked.map((entry) => <li key={entry.id} className="flex items-start justify-between gap-3 border-b-hairline border-zinc-200 p-4 last:border-b-0">
          <div className="min-w-0 break-words">
            <p className="m-0 font-medium">{entry.domain || entry.email_address}</p>
            <p className="m-0 mt-1 text-ui-caption text-ink-secondary">{entry.reason}{entry.blocked_count > 0 && ` · ${entry.blocked_count} emails caught`} <span className="u-nums">{timeAgo(entry.created_at)}</span></p>
          </div>
          <Button onClick={() => handleUnblock(entry.id)} disabled={Boolean(pendingAction)} loading={pendingAction === `unblock:${entry.id}`} className="shrink-0">Unblock</Button>
        </li>)}</ul>}</HoldUntilFresh>}
    </div>
  </section>;
}

function emailDetails(email) {
  try { return typeof email.extracted_data === "string" ? JSON.parse(email.extracted_data) : email.extracted_data || null; }
  catch { return null; }
}

function scalarText(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

// The files on an email, by name: the first two, then how many more. Opening the email opens them.
function FileChips({ names }) {
  if (!names?.length) return null;
  return <span className="mt-2 flex min-w-0 items-center gap-2 text-ui-caption text-ink-secondary">
    {names.slice(0, 2).map((name, index) => <span key={`${index}-${name}`} className="flex min-w-0 max-w-[45%] items-center gap-1 rounded-full border-hairline border-zinc-300 bg-white px-3 py-1">
      <Paperclip size={14} className="shrink-0" aria-hidden /><span className="sr-only">Attachment: </span><span className="truncate">{name}</span>
    </span>)}
    {names.length > 2 && <span className="shrink-0">+{names.length - 2}</span>}
  </span>;
}

const isImportant = (email) => Boolean(email.label_ids?.includes?.("IMPORTANT"));

// Gmail's Important mark, in front of the sender.
function ImportantFlag({ email }) {
  return isImportant(email) && <Flag size={14} fill="currentColor" className="mr-1.5 inline-block align-[-1px] text-[var(--waves-gold)]" role="img" aria-label="Important" />;
}

const isSnoozed = (email) => Boolean(email.snoozed_until) && new Date(email.snoozed_until) > new Date();

// Why an older email stands on top, or when a snoozed one comes back.
function SnoozeNote({ email }) {
  return email.snoozed_until && <span className="mt-1 flex items-center gap-1 text-ui-caption text-ink-secondary"><Clock size={14} aria-hidden />
    {isSnoozed(email) ? `Snoozed until ${formatSendAt(email.snoozed_until)}` : "Back from snooze"}</span>;
}

// A sent email in the inbox: nobody has answered it.
function NoReplyNote({ email }) {
  return email.no_reply && <span className="mt-1 flex items-center gap-1 text-ui-caption text-ink-secondary"><Clock size={14} aria-hidden />Sent {timeAgo(email.received_at)}. No reply yet</span>;
}

// Who the row is about: the sender, or who we wrote to.
const rowName = (email) => (email.to_address && (email.no_reply || wentOut(email)) ? `To: ${email.to_address}` : email.from_name || email.from_address);

function StarButton({ email, mailbox, className }) {
  const { handleStar, pendingAction } = mailbox;
  return <Button variant="ghost" onClick={(event) => handleStar(event, email)} disabled={Boolean(pendingAction)} loading={pendingAction === `star:${email.id}`} aria-label={`${email.is_starred ? "Unstar" : "Star"} ${email.subject || "email"}`} aria-pressed={Boolean(email.is_starred)} className={cn("min-w-11 shrink-0 px-2", className)}>
    <Star size={18} fill={email.is_starred ? "currentColor" : "none"} aria-hidden />
  </Button>;
}

function EmailMessageRow({ email, mailbox, editor, onOpen, conversationOpen }) {
  const { selectedEmail } = mailbox;
  const isSelected = selectedEmail?.id === email.id;
  // The row only "controls" a conversation that is actually rendered; a
  // retained selection whose refresh failed shows the recovery panel instead.
  const expanded = isSelected && conversationOpen;
  const extractedData = emailDetails(email);
  const categoryLabel = CATEGORY_LABELS[email.classification], autoAction = autoActionNote(email);
  const sender = rowName(email), waiting = draftNote(email, editor.drafts.replies);
  return (
    <div className={cn("relative flex border-b-hairline border-zinc-200 last:border-b-0", isSelected ? "bg-zinc-100" : "bg-white hover:bg-zinc-50")}>
      <button type="button" onClick={(event) => onOpen(event, email)} aria-expanded={expanded} aria-controls={expanded ? `email-conversation-${email.id}` : undefined}
        className="u-focus-ring flex min-w-0 flex-1 appearance-none items-start border-0 bg-transparent px-4 py-3 text-left text-ui-body">
        <span className="sr-only">Open email:</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-16", !email.is_read && "font-bold")}><ImportantFlag email={email} />{sender}</span>
            <span className={cn("u-nums shrink-0 text-ui-caption", email.is_read ? "text-ink-secondary" : "font-bold text-ink-primary")}>{formatETListTime(email.received_at)}</span>
            {!email.is_read && <span className="h-2 w-2 shrink-0 self-center rounded-full bg-[var(--waves-ocean)]" aria-label="Unread" />}
          </span>
          <span className={cn("block truncate pr-8", !email.is_read && "font-bold")}>{email.subject || "(no subject)"}</span>
          <span className="block truncate pr-8 text-ink-secondary">{waiting && <span className="mr-2 font-medium text-ink-primary">{waiting}</span>}{decodeHtmlEntities(email.snippet)}</span>
          <SnoozeNote email={email} />
          <NoReplyNote email={email} />
          <FileChips names={email.attachment_names} />
          {(categoryLabel || extractedData?.vendor_name) && <span className="mt-1 flex flex-wrap items-center gap-2 text-ui-caption text-ink-secondary">
            {categoryLabel && <span className="rounded-sm border-hairline border-zinc-300 px-2">{categoryLabel}</span>}
            {extractedData?.vendor_name && <span><PayeeName of={extractedData.vendor_name} /></span>}
          </span>}
          {autoAction && <span className="mt-1 flex items-center gap-1 text-ui-caption text-ink-secondary">{autoAction.needsReview ? <AlertTriangle size={14} aria-hidden /> : <Check size={14} aria-hidden />}{autoAction.text}</span>}
        </span>
      </button>
      <StarButton email={email} mailbox={mailbox} className="absolute right-1 top-10" />
    </div>
  );
}

// Trash and Block sender can drop a customer's mail, so each asks first, in the page.
// Mounted only while the Email tab shows, and keyed by email: leaving the tab or the
// email dismisses an open question unanswered.
function AskFirstEmailActions({ email, mailbox }) {
  const { removeEmail, handleBlockSender, pendingAction } = mailbox;
  const { ask, dialog } = useAdminDialogs(email.id);
  const trash = async () => {
    if (await ask("Move this email to Trash? Gmail deletes Trash for good after 30 days.", { confirmLabel: "Move to Trash" })) removeEmail(email.id, "trash");
  };
  const block = async () => {
    if (await ask(`Block ${email.from_address}? Future emails from this sender go to Trash.`, { confirmLabel: "Block sender" })) handleBlockSender(email);
  };
  return <>
    {dialog}
    <Button variant="ghost" onClick={trash} disabled={Boolean(pendingAction)} loading={pendingAction === `trash:${email.id}`}>Trash</Button>
    {email.from_address && handleBlockSender && <Button variant="ghost" onClick={block} disabled={Boolean(pendingAction)} loading={pendingAction === `block:${email.id}`}>Block</Button>}
  </>;
}

// What the classifier read from the email, on one wrapping line.
function EmailDetails({ email }) {
  const extractedData = emailDetails(email);
  if (!extractedData) return null;
  const extracted = extractedData.extracted && typeof extractedData.extracted === "object" && !Array.isArray(extractedData.extracted) ? extractedData.extracted : {};
  const read = (key) => scalarText(extracted[key]) || scalarText(extractedData[key]);
  const urgency = extractedData.is_urgent === true ? (scalarText(extracted.urgency_reason) || "High") : scalarText(extractedData.urgency);
  const invoiceAmount = read("invoice_amount");
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-ui-body">
    <span className="text-ink-secondary">AI classification:</span><span className="font-medium">{CATEGORY_LABELS[email.classification] || email.classification}</span>
    {[
      { key: "urgency", value: urgency, prefix: "Urgency: ", alert: extractedData.is_urgent === true || urgency.toLowerCase() === "high" },
      { key: "person", value: read("person_name") }, { key: "phone", value: read("phone") },
      { key: "service", value: read("service_interest") }, { key: "invoice", value: invoiceAmount, prefix: invoiceAmount.startsWith("$") ? "" : "$" },
    ].filter((detail) => detail.value).map((detail) => <span key={detail.key} className={cn("break-words", detail.alert && "text-alert-fg")}>{detail.prefix}{detail.value}</span>)}
  </div>;
}

// What kind of email this is: the staff member's own pick, or the AI's second look.
function LabelSheet({ email, labels, onClose, onPick }) {
  return <Sheet open onClose={onClose} ariaLabel="Label" width="sm" swipeToClose>
    <SheetHeader><h2 className="m-0 text-18 font-medium leading-[1.35]">Label</h2><CloseButton onClick={onClose} /></SheetHeader>
    <SheetBody className="space-y-4">
      <Button className="w-full" onClick={() => onPick()}>Let AI choose</Button>
      {labels.length > 0 && <div role="group" aria-label="Labels" className="grid grid-cols-2 gap-2">
        {labels.map((label) => <Button key={label} aria-pressed={label === email.classification} onClick={() => onPick(label)}>{CATEGORY_LABELS[label] || label}</Button>)}
      </div>}
    </SheetBody>
  </Sheet>;
}

function SnoozeButton({ active, email, mailbox }) {
  const { handleSnooze, pendingAction } = mailbox;
  const [openFor, setOpenFor] = useState(null);
  const close = () => setOpenFor(null);
  if (email.is_archived) return null;
  const snoozed = isSnoozed(email);
  return <>
    <Button aria-haspopup={snoozed ? undefined : "dialog"} onClick={() => (snoozed ? handleSnooze(email, null) : setOpenFor(email.id))} disabled={Boolean(pendingAction)} loading={pendingAction === `snooze:${email.id}`}>{snoozed ? "Unsnooze" : "Snooze"}</Button>
    {active && openFor === email.id && <Sheet open onClose={close} ariaLabel="Snooze until" width="sm" swipeToClose>
      <SheetHeader><h2 className="m-0 text-18 font-medium leading-[1.35]">Snooze until</h2><CloseButton onClick={close} /></SheetHeader>
      <SheetBody><TimeChoices presets={snoozePresets()} action="Snooze" onChoose={(until) => { close(); handleSnooze(email, until); }} /></SheetBody>
    </Sheet>}
  </>;
}

function EmailActions({ active, email, mailbox }) {
  const { removeEmail, handleReclassify, handleImportant, reclassifyLabels, pendingAction } = mailbox;
  const [labelsFor, setLabelsFor] = useState(null);
  return <div className="u-scroll-strip -m-1 flex items-center gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
    {!email.is_archived && <Button onClick={() => removeEmail(email.id, "archive")} disabled={Boolean(pendingAction)} loading={pendingAction === `archive:${email.id}`}>Archive</Button>}
    {email.no_reply && <Button onClick={() => removeEmail(email.id, "no-reply-done")} disabled={Boolean(pendingAction)} loading={pendingAction === `no-reply-done:${email.id}`}>Dismiss</Button>}
    <SnoozeButton active={active} email={email} mailbox={mailbox} />
    <Button aria-pressed={isImportant(email)} onClick={() => handleImportant(email, !isImportant(email))} disabled={Boolean(pendingAction)} loading={pendingAction === `important:${email.id}`}>Important</Button>
    {active && <AskFirstEmailActions key={email.id} email={email} mailbox={mailbox} />}
    <Button aria-haspopup="dialog" onClick={() => setLabelsFor(email.id)} disabled={Boolean(pendingAction)} loading={pendingAction === `reclassify:${email.id}`}>Label</Button>
    {active && labelsFor === email.id && <LabelSheet email={email} labels={reclassifyLabels || []} onClose={() => setLabelsFor(null)}
      onPick={(label) => { setLabelsFor(null); handleReclassify(email.id, label); }} />}
  </div>;
}

function ThreadMessage({ message, onDownload, onForward }) {
  return <article className="border-t-hairline border-zinc-200 py-4">
    <div className="mb-2 flex flex-wrap justify-between gap-x-4 gap-y-1">
      <div className="min-w-0 break-words"><span className="font-medium">{message.from_name || message.from_address}</span>{message.from_address && <span className="text-ink-secondary"> &lt;{message.from_address}&gt;</span>}</div>
      <span className="u-nums text-ui-caption text-ink-secondary">{new Date(message.received_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" })}</span>
    </div>
    {[["To", message.to_address], ["Cc", message.cc_address], ["Bcc", message.bcc_address]].map(([label, line]) => line
      && <p key={label} className="m-0 mb-1 break-words text-ui-caption text-ink-secondary last-of-type:mb-3">{label}: {line}</p>)}
    <MessageBody message={message} />
    {message.attachments?.length > 0 && <div className="mt-3 flex flex-wrap gap-2">
      {message.attachments.map((attachment) => <button type="button" key={attachment.id} disabled={String(message.id).startsWith("sent:")}
        onClick={() => onDownload(message, attachment)}
        className={buttonStyles({ density: "comfortable", className: "max-w-full whitespace-normal break-words text-left" })}>
        <span>{attachment.filename} ({Math.round((attachment.size_bytes || 0) / 1024)} KB)</span>
      </button>)}
    </div>}
    {/* A reply just sent has no saved copy to forward until the mail sync brings it. */}
    {!String(message.id).startsWith("sent:") && <EmailLike message={message}><Button variant="ghost" className="-ml-4" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onForward(message); }}>Forward</Button></EmailLike>}
  </article>;
}

// The thread opens at the last message from the other side, with our answers
// under it. Anything older folds away, but never the email that was opened, or the one an opened reaction is on.
function firstShownIndex(thread, openedId) {
  const ours = (message) => String(message.id).startsWith("sent:") || wentOut(message);
  const lastReceived = thread.findLastIndex((message) => !ours(message));
  const opened = thread.findIndex((message) => [message, ...(message.reactions || [])].some(({ id }) => id === openedId));
  const start = lastReceived < 0 ? thread.length - 1 : lastReceived;
  return Math.max(0, opened < 0 ? start : Math.min(start, opened));
}

function EmailHistory({ email, mailbox, onForward }) {
  const { thread, threadState, loadThread, handleDownloadAttachment } = mailbox;
  const [showEarlier, setShowEarlier] = useState(false);
  const earlier = firstShownIndex(thread, email.id);
  return <>
    {threadState.loading && thread.length === 0 && <p className="m-0 min-h-32 text-ink-secondary" role="status">Loading conversation…</p>}
    {threadState.error && <ActionFeedback error onRetry={() => loadThread(email)}>The email conversation is unavailable.</ActionFeedback>}
    <div role="region" aria-label="Email history" aria-busy={threadState.loading}><HoldUntilFresh held={Boolean(threadState.held)}>
      {!threadState.loading && !threadState.error && thread.length === 0 && <p className="m-0 p-4 text-ink-secondary">No messages in this conversation.</p>}
      {earlier > 0 && <Button variant="ghost" aria-expanded={showEarlier} onClick={() => setShowEarlier((shown) => !shown)} className="mb-2 w-full">
        {showEarlier ? "Hide earlier messages" : `${earlier} earlier ${earlier === 1 ? "message" : "messages"}`}
      </Button>}
      {(showEarlier ? thread : thread.slice(earlier)).map((message) => <ThreadMessage key={message.id} message={message} onDownload={handleDownloadAttachment} onForward={onForward} />)}
    </HoldUntilFresh></div>
  </>;
}

function EmailConversation({ active, mailbox, editor, onBack }) {
  const { selectedEmail: email } = mailbox;
  const headingRef = useRef(null), sectionRef = useRef(null);
  const mobile = useIsMobile();
  // Below xl the email takes the inbox's place in the page scroll, so a row opened far down the
  // list would land mid-email. Bring its top (Back, subject) into view, clear of the top bar.
  // A phone always does, past the page's own sections, so the email has the screen.
  // Keyed on the email alone: a resize must not scroll the page.
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
    if (mobile || sectionRef.current?.getBoundingClientRect().top < 80) sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, [email.id]);
  const sender = email.from_name || email.from_address;
  return <section ref={sectionRef} id={`email-conversation-${email.id}`} aria-label="Selected email" className="min-w-0 scroll-mt-20 rounded-md border-hairline border-zinc-200 bg-white max-md:min-h-screen">
    <div className="space-y-3 p-4">
      <Button variant="ghost" onClick={onBack} className="-ml-4 xl:hidden">Back</Button>
      <EmailActions active={active} email={email} mailbox={mailbox} />
      <h2 ref={headingRef} tabIndex={-1} className="m-0 u-focus-ring break-words text-18 font-medium leading-[1.35]">{email.subject || "(no subject)"}</h2>
      <EmailDetails email={email} />
      <EmailHistory key={email.id} email={email} mailbox={mailbox} onForward={editor.openForward} />
      <EmailReply key={`reply-${email.id}`} active={active} sender={sender} mailbox={mailbox} editor={editor} />
    </div>
  </section>;
}

function LinkedEmailError({ mailbox, onBack }) {
  return <div className="min-h-48 space-y-3 rounded-md border-hairline border-zinc-200 bg-white p-6">
    {mailbox.selectedEmail && <Button variant="ghost" onClick={onBack}>Back</Button>}
    <ActionFeedback error onRetry={mailbox.retrySelection}>The linked email is unavailable.</ActionFeedback>
  </div>;
}

function EmailConversationPane({ active, mailbox, editor, selected, onBack }) {
  if (mailbox.messageState.error) return <LinkedEmailError mailbox={mailbox} onBack={onBack} />;
  if (selected) return <EmailConversation active={active} mailbox={mailbox} editor={editor} onBack={onBack} />;
  return mailbox.messageState.loading ? <PhoneListLoading>Loading linked email…</PhoneListLoading> : <div className="hidden min-h-80 flex-col items-center justify-center rounded-md border-hairline border-zinc-200 bg-white p-8 text-center xl:flex">
    <h2 className="m-0 mb-2 text-18 font-medium leading-[1.35]">Choose an email</h2>
  </div>;
}

export function EmailInbox({ active, mailbox, editor }) {
  const { total, list, search, setSearch, searching, inboxState } = mailbox;
  const mobile = useIsMobile();
  const title = list === "spam" ? "Spam Hold" : "Inbox";
  const counted = searching && !inboxState.error && !inboxState.held;
  const lastOpenedRef = useRef(null), searchRef = useRef(null), wasSelectedRef = useRef(false);
  const searchBox = <div ref={searchRef}><SearchInput aria-label="Search emails" value={search} onChange={(event) => setSearch(event.target.value)} /></div>;
  const selected = Boolean(mailbox.selectedEmail);
  const conversationOpen = selected && !mailbox.messageState.error;
  const openEmail = (event, email) => {
    lastOpenedRef.current = event.currentTarget;
    mailbox.openEmail(email);
  };
  // Whatever closed the conversation (Back to inbox, browser Back, archive),
  // its focused heading unmounts, so focus returns to the opened row or search.
  useEffect(() => {
    const wasSelected = wasSelectedRef.current;
    wasSelectedRef.current = selected;
    if (selected || !wasSelected) return undefined;
    const frame = requestAnimationFrame(() => {
      const target = lastOpenedRef.current?.isConnected ? lastOpenedRef.current : searchRef.current?.querySelector("input");
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  const backToInbox = () => mailbox.closeEmail(mailbox.selectedEmail.id, true);
  return <div className="space-y-4">
    {mobile && !selected && searchBox}
    <div className="grid items-start gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <section aria-label="Email inbox" className={cn("min-w-0 overflow-hidden rounded-md border-hairline border-zinc-200 bg-white", selected && "max-xl:hidden")}>
        <div className="space-y-3 border-b-hairline border-zinc-200 p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="m-0 text-18 font-medium leading-[1.35]">{title}</h2>
            {counted && <span className="u-nums text-ui-caption text-ink-secondary">{total} found</span>}
          </div>
          {!mobile && searchBox}
        </div>
        <EmailInboxResults mailbox={mailbox} editor={editor} onOpen={openEmail} conversationOpen={conversationOpen} />
      </section>
      <EmailConversationPane active={active} mailbox={mailbox} editor={editor} selected={selected} onBack={backToInbox} />
    </div>
  </div>;
}

function EmailInboxResults({ mailbox, editor, onOpen, conversationOpen }) {
  const { visibleEmails, total, page, setPage } = mailbox;
  return <>
    <div className="xl:max-h-[680px] xl:overflow-y-auto xl:overscroll-contain">
      {mailbox.inboxState.error ? <ActionFeedback error onRetry={mailbox.loadEmails} className="min-h-48 p-6">The email inbox is unavailable.</ActionFeedback>
        : mailbox.inboxState.empty ? <PhoneListLoading>Loading inbox…</PhoneListLoading>
        : <HoldUntilFresh held={mailbox.inboxState.held}>
          {visibleEmails.length === 0 && <p className="m-0 p-8 text-center text-ink-secondary">No emails found</p>}
          {visibleEmails.map((email) => <EmailMessageRow key={email.id} email={email} mailbox={mailbox} editor={editor} onOpen={onOpen} conversationOpen={conversationOpen} />)}
        </HoldUntilFresh>}
    </div>
    {total > 50 && <div className="grid grid-cols-2 gap-2 border-t-hairline border-zinc-200 p-3">
      <span className="u-nums col-span-2 text-center text-ui-caption text-ink-secondary">Page {page} of {Math.ceil(total / 50)}</span>
      <Button variant="ghost" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page === 1 || mailbox.inboxState.held || mailbox.inboxState.error}>Previous</Button>
      <Button variant="ghost" onClick={() => setPage((current) => current + 1)} disabled={page >= Math.ceil(total / 50) || mailbox.inboxState.held || mailbox.inboxState.error}>Next</Button>
    </div>}
  </>;
}
