import { useEffect, useRef } from "react";
import { AlertTriangle, Archive, ArrowLeft, Ban, Check, Mail, Paperclip, Sparkles, Star, Trash2 } from "lucide-react";
import { Button, buttonStyles } from "../../../components/ui/Button";
import { SearchInput } from "../../../components/ui/SearchInput";
import useIsMobile from "../../../hooks/useIsMobile";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { Input } from "../../../components/ui/Input";
import { Select } from "../../../components/ui/Select";
import { cn } from "../../../components/ui/cn";
import EmailReply from "./EmailReply";
import { autoActionNote } from "./emailAutoAction";

function buildSandboxedEmailHtml(html) {
  return `<!doctype html>
<html><head><base target="_blank"><meta charset="utf-8"><style>
:root { color-scheme: light; }
body { margin: 0; padding: 12px; background: #FFFFFF; color: #27272A; font: 14px/1.6 Roboto, system-ui, sans-serif; overflow-wrap: anywhere; }
img { max-width: 100%; height: auto; } table { max-width: 100%; } a { color: #18181B; }
</style></head><body>${html || ""}</body></html>`;
}

function EmailBody({ html, text }) {
  if (html) return <iframe title="Email body" sandbox="allow-popups allow-popups-to-escape-sandbox"
    srcDoc={buildSandboxedEmailHtml(html)} style={{ backgroundColor: "#FFFFFF" }}
    className="h-[360px] w-full rounded-md border-hairline border-zinc-200" />;
  return <div className="whitespace-pre-wrap break-words text-ui-body text-ink-primary">{text || ""}</div>;
}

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
      <Button variant="danger" onClick={handleBlock} loading={pendingAction === "block"} disabled={Boolean(pendingAction) || !blockInput.trim()}>Block</Button>
    </div>
    <div className="overflow-hidden rounded-md border-hairline border-zinc-200 bg-white">
      {blockedState.loading ? <p className="m-0 min-h-40 p-6 text-ink-secondary" role="status">Loading blocked senders…</p>
        : blockedState.error ? <ActionFeedback error onRetry={loadBlocked} className="min-h-40 p-6">Blocked senders are unavailable.</ActionFeedback>
        : blocked.length === 0 ? <p className="m-0 p-8 text-center text-ink-secondary">No blocked senders</p>
        : <ul className="m-0 list-none p-0">{blocked.map((entry) => <li key={entry.id} className="flex items-start justify-between gap-3 border-b-hairline border-zinc-200 p-4 last:border-b-0">
          <div className="min-w-0 break-words">
            <p className="m-0 font-medium">{entry.domain || entry.email_address}</p>
            <p className="m-0 mt-1 text-ui-caption text-ink-secondary">{entry.reason}{entry.blocked_count > 0 && ` — ${entry.blocked_count} emails caught`} <span className="u-nums">{timeAgo(entry.created_at)}</span></p>
          </div>
          <Button variant="secondary" onClick={() => handleUnblock(entry.id)} disabled={Boolean(pendingAction)} loading={pendingAction === `unblock:${entry.id}`} className="shrink-0">Unblock</Button>
        </li>)}</ul>}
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

function EmailMessageRow({ email, mailbox, editor, onOpen, conversationOpen }) {
  const { selectedEmail, handleStar, pendingAction } = mailbox;
  const isSelected = selectedEmail?.id === email.id;
  // The row only "controls" a conversation that is actually rendered; a
  // retained selection whose refresh failed shows the recovery panel instead.
  const expanded = isSelected && conversationOpen;
  const extractedData = emailDetails(email);
  const categoryLabel = CATEGORY_LABELS[email.classification], autoAction = autoActionNote(email);
  const sender = email.from_name || email.from_address;
  return (
    <div className={cn("flex border-b-hairline border-zinc-200 last:border-b-0", isSelected ? "bg-zinc-100" : "bg-white hover:bg-zinc-50")}>
      <Button variant="ghost" onClick={(event) => handleStar(event, email)} disabled={Boolean(pendingAction)} loading={pendingAction === `star:${email.id}`} aria-label={`${email.is_starred ? "Unstar" : "Star"} ${email.subject || "email"}`} aria-pressed={Boolean(email.is_starred)} className="my-2 ml-1 shrink-0 self-start px-2">
        <Star size={18} fill={email.is_starred ? "currentColor" : "none"} aria-hidden />
      </Button>
      <button type="button" onClick={(event) => onOpen(event, email)} aria-expanded={expanded} aria-controls={expanded ? `email-conversation-${email.id}` : undefined}
        className="u-focus-ring min-w-0 flex-1 appearance-none border-0 bg-transparent px-3 py-4 text-left text-ui-body">
        <span className="sr-only">Open email:</span>
        <span className="flex flex-col items-start gap-1">
          <span className={cn("min-w-0 truncate", !email.is_read && "font-medium")}>
            {!email.is_read && <span className="mr-2 inline-block h-2 w-2 rounded-full bg-zinc-900" aria-label="Unread" />}{sender}
            {editor.drafts.replies[email.id] && <span className="ml-2 text-ink-secondary">Draft</span>}
          </span>
          <span className="flex flex-wrap items-center gap-2 text-ui-caption text-ink-secondary">
            {categoryLabel && <span className="rounded-sm border-hairline border-zinc-300 px-2">{categoryLabel}</span>}
            <span className="u-nums">{timeAgo(email.received_at)}</span>
          </span>
        </span>
        <span className={cn("mt-1 flex items-center gap-2", !email.is_read && "font-medium")}>
          <span className="truncate">{email.subject || "(no subject)"}</span>{email.has_attachments && <Paperclip size={16} className="shrink-0" aria-label="Has attachments" />}
        </span>
        <span className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-ink-secondary">
          <span className="min-w-0 flex-1 truncate">{email.snippet}</span>
          {extractedData?.vendor_name && <span>{extractedData.vendor_name}</span>}
        </span>
        {autoAction && <span className="mt-1 flex items-center gap-1 text-ui-caption text-ink-secondary">{autoAction.needsReview ? <AlertTriangle size={14} aria-hidden /> : <Check size={14} aria-hidden />}{autoAction.text}</span>}
      </button>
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
    <Button variant="secondary" onClick={trash} disabled={Boolean(pendingAction)} loading={pendingAction === `trash:${email.id}`} className="gap-2"><Trash2 size={16} aria-hidden />Trash</Button>
    {email.from_address && handleBlockSender && <Button variant="secondary" onClick={block} disabled={Boolean(pendingAction)} loading={pendingAction === `block:${email.id}`} className="gap-2"><Ban size={16} aria-hidden />Block sender</Button>}
  </>;
}

function EmailConversation({ active, mailbox, editor, onBack }) {
  const { selectedEmail: email, thread, threadState, loadThread, removeEmail, handleReclassify, reclassifyLabels, handleDownloadAttachment, pendingAction } = mailbox;
  const headingRef = useRef(null), historyRef = useRef(null);
  const previousThreadRef = useRef(null), followLatestRef = useRef(true);
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [email.id]);
  useEffect(() => {
    const history = historyRef.current;
    if (!history) return;
    if (previousThreadRef.current !== email.gmail_thread_id) followLatestRef.current = true;
    if (followLatestRef.current) history.scrollTop = history.scrollHeight;
    previousThreadRef.current = email.gmail_thread_id;
  }, [email.gmail_thread_id, thread]);
  const extractedData = emailDetails(email), category = email.classification, categoryLabel = CATEGORY_LABELS[category];
  const sender = email.from_name || email.from_address;
  return <section id={`email-conversation-${email.id}`} aria-label="Selected email" className="min-w-0 overflow-hidden rounded-md border-hairline border-zinc-200 bg-white">
    <div className="space-y-3 border-b-hairline border-zinc-200 p-4">
      <Button variant="ghost" onClick={onBack} className="gap-2 xl:hidden"><ArrowLeft size={16} aria-hidden />Back to inbox</Button>
      <h2 ref={headingRef} tabIndex={-1} className="m-0 u-focus-ring break-words text-18 font-medium leading-[1.35]">{email.subject || "(no subject)"}</h2>
      <p className="m-0 break-words text-ink-secondary">{sender}{email.from_name && ` · ${email.from_address}`}</p>
    </div>
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap gap-2">
        {!email.is_archived && <Button variant="secondary" onClick={() => removeEmail(email.id, "archive")} disabled={Boolean(pendingAction)} loading={pendingAction === `archive:${email.id}`} className="gap-2"><Archive size={16} aria-hidden />Archive</Button>}
        {active && <AskFirstEmailActions key={email.id} email={email} mailbox={mailbox} />}
        <Button variant="secondary" onClick={() => handleReclassify(email.id)} disabled={Boolean(pendingAction)} loading={pendingAction === `reclassify:${email.id}`} className="gap-2"><Sparkles size={16} aria-hidden />Reclassify</Button>
        {reclassifyLabels?.length > 0 && <div className="w-full sm:w-48">
          <Select aria-label="Set email label" value="" onChange={(event) => { if (event.target.value) handleReclassify(email.id, event.target.value); }} disabled={Boolean(pendingAction)}>
            <option value="">Set label…</option>
            {reclassifyLabels.map((label) => <option key={label} value={label}>{CATEGORY_LABELS[label] || label}</option>)}
          </Select>
        </div>}
      </div>
      {extractedData && (() => {
        const extracted = extractedData.extracted && typeof extractedData.extracted === "object" && !Array.isArray(extractedData.extracted) ? extractedData.extracted : {};
        const urgencyValue = extractedData.is_urgent === true
          ? (scalarText(extracted.urgency_reason) || "High")
          : scalarText(extractedData.urgency);
        const isUrgent = extractedData.is_urgent === true || urgencyValue.toLowerCase() === "high";
        const personName = scalarText(extracted.person_name) || scalarText(extractedData.person_name);
        const phone = scalarText(extracted.phone) || scalarText(extractedData.phone);
        const serviceInterest = scalarText(extracted.service_interest) || scalarText(extractedData.service_interest);
        const invoiceAmount = scalarText(extracted.invoice_amount) || scalarText(extractedData.invoice_amount);
        const invoicePrefix = invoiceAmount && invoiceAmount.startsWith("$") ? "" : "$";
        return <div className="flex flex-wrap gap-x-4 gap-y-2 rounded-md border-hairline border-zinc-200 bg-white p-4 text-ui-body">
          <span className="text-ink-secondary">AI classification:</span><span className="font-medium">{categoryLabel || category}</span>
          {[
            { key: "urgency", value: urgencyValue, prefix: "Urgency: ", alert: isUrgent },
            { key: "person", value: personName }, { key: "phone", value: phone },
            { key: "service", value: serviceInterest }, { key: "invoice", value: invoiceAmount, prefix: invoicePrefix },
          ].filter((detail) => detail.value).map((detail) => <span key={detail.key} className={cn("break-words", detail.alert && "text-alert-fg")}>{detail.prefix}{detail.value}</span>)}
        </div>;
      })()}
      {threadState.loading && <p className="m-0 min-h-32 text-ink-secondary" role="status">Loading conversation…</p>}
      {threadState.error && <ActionFeedback error onRetry={() => loadThread(email)}>The email conversation is unavailable.</ActionFeedback>}
      <div ref={historyRef} role="region" aria-label="Email history" tabIndex={0}
        aria-busy={threadState.loading}
        className="u-focus-ring max-h-[420px] space-y-4 overflow-y-auto overscroll-contain xl:max-h-[480px]"
        onScroll={(event) => {
          const node = event.currentTarget;
          followLatestRef.current = node.scrollHeight - node.clientHeight - node.scrollTop < 64;
        }}>
      {!threadState.loading && !threadState.error && thread.length === 0 && <p className="m-0 p-4 text-ink-secondary">No messages in this conversation.</p>}
      {thread.map((message) => <article key={message.id} className="rounded-md border-hairline border-zinc-200 bg-white p-4">
        <div className="mb-2 flex flex-wrap justify-between gap-x-4 gap-y-1">
          <div className="min-w-0 break-words"><span className="font-medium">{message.from_name || message.from_address}</span>{message.from_address && <span className="text-ink-secondary"> &lt;{message.from_address}&gt;</span>}</div>
          <span className="u-nums text-ui-caption text-ink-secondary">{new Date(message.received_at).toLocaleString("en-US", { timeZone: "America/New_York" })}</span>
        </div>
        {message.to_address && <p className="m-0 mb-3 break-words text-ui-caption text-ink-secondary">To: {message.to_address}</p>}
        <EmailBody html={message.body_html} text={message.body_text} />
        {message.attachments?.length > 0 && <div className="mt-3 flex flex-wrap gap-2">
          {message.attachments.map((attachment) => <button type="button" key={attachment.id}
            onClick={() => handleDownloadAttachment(message, attachment)}
            className={buttonStyles({ variant: "secondary", density: "comfortable", className: "max-w-full gap-2 whitespace-normal break-words text-left" })}>
            <Paperclip size={16} className="shrink-0" aria-hidden /><span>{attachment.filename} ({Math.round((attachment.size_bytes || 0) / 1024)} KB)</span>
          </button>)}
        </div>}
      </article>)}
      </div>
      <EmailReply active={active} sender={sender} mailbox={mailbox} editor={editor} />
    </div>
  </section>;
}

function LinkedEmailError({ mailbox, onBack }) {
  return <div className="min-h-48 space-y-3 rounded-md border-hairline border-zinc-200 bg-white p-6">
    {mailbox.selectedEmail && <Button variant="ghost" onClick={onBack} className="gap-2"><ArrowLeft size={16} aria-hidden />Back to inbox</Button>}
    <ActionFeedback error onRetry={mailbox.retrySelection}>The linked email is unavailable.</ActionFeedback>
  </div>;
}

function EmailConversationPane({ active, mailbox, editor, selected, onBack }) {
  if (mailbox.messageState.error) return <LinkedEmailError mailbox={mailbox} onBack={onBack} />;
  if (mailbox.messageState.loading && !selected) return <div role="status" className="min-h-48 rounded-md border-hairline border-zinc-200 bg-white p-6">Loading linked email…</div>;
  if (selected) return <EmailConversation active={active} mailbox={mailbox} editor={editor} onBack={onBack} />;
  return <div className="hidden min-h-80 flex-col items-center justify-center rounded-md border-hairline border-zinc-200 bg-white p-8 text-center xl:flex">
    <Mail size={24} className="mb-3 text-ink-secondary" aria-hidden />
    <h2 className="m-0 mb-2 text-18 font-medium leading-[1.35]">Choose an email</h2>
    <p className="m-0 max-w-sm text-ink-secondary">Select a message from the inbox to read the conversation and reply.</p>
  </div>;
}

export function EmailInbox({ active, mailbox, editor }) {
  const { stats, total, filter, setFilter, search, setSearch, setPage, showArchived, setShowArchived } = mailbox;
  const mobile = useIsMobile();
  const counts = mailbox.statsState.error ? {} : stats || {};
  const lastOpenedRef = useRef(null), searchRef = useRef(null), wasSelectedRef = useRef(false);
  const searchBox = <SearchInput aria-label="Search emails" ref={searchRef} value={search} onChange={(event) => setSearch(event.target.value)} />;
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
      const target = lastOpenedRef.current?.isConnected ? lastOpenedRef.current : searchRef.current;
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  const backToInbox = () => mailbox.closeEmail(mailbox.selectedEmail.id, true);
  const filters = [
    { key: "all", label: "All", count: counts.total }, { key: "unread", label: "Unread", count: counts.unread },
    { key: "starred", label: "Starred", count: counts.starred }, { key: "business", label: "Business & Billing", count: counts.business },
    { key: "leads", label: "Leads" },
    { key: "invoices", label: "Invoices" }, { key: "customer", label: "Customer" },
    { key: "complaints", label: "Complaints" }, { key: "vendor", label: "Vendor", count: counts.vendor },
    { key: "quarantine", label: "Spam Hold", count: counts.quarantined },
  ];
  return <div className="space-y-4">
    {mobile && !selected && searchBox}
    <div role="group" aria-label="Email filters" className={cn("flex gap-2 overflow-x-auto pb-1", selected && "max-xl:hidden")}>
      {filters.map((item) => <Button key={item.key} variant={filter === item.key ? "secondary" : "ghost"} aria-pressed={filter === item.key} className="shrink-0"
        onClick={() => {
          setFilter(item.key);
          if (item.key === "quarantine") setShowArchived(false);
          setPage(1);
        }}>{item.label}{item.count != null ? ` (${item.count})` : ""}</Button>)}
      <Button variant={showArchived ? "secondary" : "ghost"} aria-pressed={showArchived} className="shrink-0"
        onClick={() => {
          const next = !showArchived;
          setShowArchived(next);
          if (next && filter === "quarantine") setFilter("all");
          setPage(1);
        }}>Archived</Button>
    </div>
    <div className="grid items-start gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <section aria-label="Email inbox" className={cn("min-w-0 overflow-hidden rounded-md border-hairline border-zinc-200 bg-white", selected && "max-xl:hidden")}>
        <div className="space-y-3 border-b-hairline border-zinc-200 p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="m-0 text-18 font-medium leading-[1.35]">Inbox</h2>
            <span className="u-nums text-ui-caption text-ink-secondary">{mailbox.inboxState.error || mailbox.inboxState.loading ? "—" : total} matching messages</span>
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
    <div className="max-h-[680px] overflow-y-auto overscroll-contain">
      {mailbox.inboxState.loading ? <p className="m-0 min-h-48 p-6 text-ink-secondary" role="status">Loading inbox…</p>
        : mailbox.inboxState.error ? <ActionFeedback error onRetry={mailbox.loadEmails} className="min-h-48 p-6">The email inbox is unavailable.</ActionFeedback>
        : visibleEmails.length === 0 ? <p className="m-0 p-8 text-center text-ink-secondary">No emails found</p>
        : visibleEmails.map((email) => <EmailMessageRow key={email.id} email={email} mailbox={mailbox} editor={editor} onOpen={onOpen} conversationOpen={conversationOpen} />)}
    </div>
    {total > 50 && <div className="flex flex-wrap items-center justify-between gap-2 border-t-hairline border-zinc-200 p-3">
      <span className="u-nums w-full text-center text-ui-caption text-ink-secondary">Page {page} of {Math.ceil(total / 50)}</span>
      <Button variant="secondary" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page === 1 || mailbox.inboxState.loading || mailbox.inboxState.error}>Previous</Button>
      <Button variant="secondary" onClick={() => setPage((current) => current + 1)} disabled={page >= Math.ceil(total / 50) || mailbox.inboxState.loading || mailbox.inboxState.error}>Next</Button>
    </div>}
  </>;
}
