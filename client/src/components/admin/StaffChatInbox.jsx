// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionFeedback, Badge, Button, Card, cn } from "../ui";
import { adminFetch } from "../../utils/admin-fetch";
import { SmsThreadSectionHeader } from "./SmsInboxTriageControls";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useMicOffWhenHidden, useStaffChatRead, useVisiblePoll } from "./StaffChat";

// The owner's side of Message office: a technician's thread sits in the SMS list beside customer texts (owner 2026-12-22,
// "like text messages from customer"). The server answers enabled:false to every other login, and nothing shows.

const LIST_MS = 30 * 1000;
const THREAD_MS = 10 * 1000;
// How many messages a thread opens with, and how many more each "Show earlier" adds.
const THREAD_PAGE = 200;
const THREAD_MAX = 2000;
const INBOX = "/admin/communications#tab=sms";

const staffFromHash = (hash) => new URLSearchParams(String(hash || "").replace(/^#/, "")).get("staff") || "";
const initialsOf = (name) => String(name || "").split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();

// Technicians are listed in the All pile with no search: the other piles and the search are for texts.
export function useStaffChatInbox({ active, customer, isAdmin, hash, pile = "all", search = "" }) {
  const allowed = Boolean(!customer && isAdmin);
  const enabled = Boolean(active && allowed);
  const plainList = pile === "all" && !search.trim();
  const navigate = useNavigate();
  const { data, load } = useStaffChatRead(enabled ? "/admin/staff-chat/threads" : null);
  const live = data?.enabled !== false;
  useVisiblePoll(load, LIST_MS, enabled && live);
  const threads = (enabled && plainList && data?.threads) || [];
  return {
    active,
    // An open thread stays mounted behind another Messages tab, so a half-written reply is still there on return.
    openId: allowed && live ? staffFromHash(hash) : "",
    open: (id) => navigate(`${INBOX}&staff=${encodeURIComponent(id)}`),
    close: () => { navigate(INBOX); load(); },
    waiting: threads.filter((thread) => thread.needsReply),
    handled: threads.filter((thread) => !thread.needsReply),
  };
}

export function StaffChatRows({ threads, onOpen }) {
  return threads.map((thread) => (
    <button
      key={thread.technicianId}
      type="button"
      onClick={() => onOpen(thread.technicianId)}
      className={cn("staff-inbox-row flex w-full items-center gap-3 border-b border-hairline border-zinc-200 px-3.5 py-3 text-left hover:bg-zinc-50", thread.unread > 0 && "bg-zinc-50")}
    >
      <span aria-hidden className="flex h-10 w-10 flex-shrink-0 items-center justify-center text-14 font-bold">{initialsOf(thread.name)}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("truncate text-16 text-zinc-900 md:text-14", thread.unread > 0 && "font-semibold")}>{thread.name}</span>
            <Badge tone="neutral">Tech</Badge>
          </span>
          <span className="flex-shrink-0 text-14 text-ink-tertiary">{staffChatTime(thread.lastMessageAt)}</span>
        </span>
        <span className="block truncate text-14 text-ink-secondary">{thread.snippet}</span>
      </span>
      <span className="flex w-2 flex-shrink-0 justify-center">
        {thread.unread > 0 && <span className="block rounded-full" aria-label="Unread" />}
      </span>
    </button>
  ));
}

// Technicians waiting on the owner come first, under the same heading as the texts that wait for a reply.
function StaffWaitingRows({ chat, waiting }) {
  if (!chat.waiting.length) return null;
  return <>
    <SmsThreadSectionHeader waiting={waiting + chat.waiting.length} index={0} />
    <StaffChatRows threads={chat.waiting} onOpen={chat.open} />
  </>;
}

// Starts a section of the text list: the waiting technicians first of all, the heading, and the answered
// technicians right after the texts that wait.
export function InboxSectionStart({ chat, waiting, index }) {
  return <>
    {index === 0 && <StaffWaitingRows chat={chat} waiting={waiting} />}
    <SmsThreadSectionHeader waiting={waiting} index={index} staffWaiting={chat.waiting.length} />
    {index === waiting && <StaffChatRows threads={chat.handled} onOpen={chat.open} />}
  </>;
}

// Below the last text: the answered technicians, when every text above still waits, under their own heading.
export function InboxListEnd({ chat, waiting, count }) {
  if (count !== waiting || !chat.handled.length) return null;
  return <>
    <SmsThreadSectionHeader waiting={waiting} index={waiting} staffWaiting={chat.waiting.length} />
    <StaffChatRows threads={chat.handled} onOpen={chat.open} />
  </>;
}

// No texts to list: the waiting technicians alone (the answered ones follow from InboxListEnd), or the empty note.
export function EmptyTextList({ chat, loadError }) {
  if (chat.waiting.length + chat.handled.length) return <StaffWaitingRows chat={chat} waiting={0} />;
  return (
    <div className="p-5 text-center text-14 text-ink-secondary">
      {loadError ? "Messages are unavailable. Try refreshing the inbox." : "No conversations found."}
    </div>
  );
}

// An open technician thread takes the place of the text list and its composer, so the customer mic stops too,
// whether a row or a notification link opened it. Words already spoken still land in the customer draft.
export function StaffInboxPane({ chat, dictation, className, children }) {
  useMicOffWhenHidden(!chat.openId, dictation);
  return (
    <div className={className}>
      {chat.openId ? <StaffChatThread key={chat.openId} technicianId={chat.openId} active={chat.active} onBack={chat.close} /> : children}
    </div>
  );
}

const wordsOf = (message) => message?.body || "Photo";

// `asked` is set on an answer whose question is not the one right above it.
function Bubble({ message, asked }) {
  const mine = message.sender === "owner";
  return (
    <div id={`sms-message-${message.id}`} className={cn("flex", mine ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[75%] rounded-md border-hairline px-3.5 py-2.5", mine ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-zinc-50 text-zinc-900")}>
        {asked && <div className="truncate text-14 opacity-80">Answer to: {wordsOf(asked)}</div>}
        {message.visitLabel && <div className="text-14 font-semibold">At {message.visitLabel}</div>}
        {message.body && <div className="whitespace-pre-wrap break-words text-ui-body leading-normal">{message.body}</div>}
        <StaffChatPhotos photos={message.photos} />
        <div className="mt-1 text-14 opacity-80">
          {staffChatTime(message.createdAt)}{mine && (message.gotItAt ? " · Got it" : " · Sent")}
        </div>
      </div>
    </div>
  );
}

// The question each answer is for, where a newer question sits between the two.
function askedAbove(messages, index) {
  const { replyToId } = messages[index];
  const above = messages.slice(0, index).filter((message) => message.sender === "technician").at(-1);
  return replyToId && above?.id !== replyToId ? messages.find((message) => message.id === replyToId) : null;
}

// An answer belongs to the newest question on screen when it was begun. One that lands meanwhile does not take it over;
// the owner is told which question the answer goes to, and can move it to the new one.
function useAnswering(asks) {
  const newest = asks.at(-1);
  const newestId = useRef(null);
  newestId.current = newest?.id || null;
  const [heldId, setHeldId] = useState(null);
  const onDraft = useCallback((drafting) => setHeldId(drafting ? newestId.current : null), []);
  const held = asks.find((ask) => ask.id === heldId);
  return { question: held || newest, late: Boolean(held && held !== newest), onDraft, moveToNewest: () => setHeldId(newestId.current) };
}

function AnsweringNote({ answering, disabled }) {
  if (!answering.late) return null;
  return (
    <div role="status" className="mb-2 flex items-center gap-2 text-14 text-ink-secondary">
      <span className="min-w-0 flex-1 truncate">Answering: {wordsOf(answering.question)}</span>
      <Button size="sm" variant="primary" className="min-h-11" disabled={disabled} onClick={answering.moveToNewest}>Answer the new one</Button>
    </div>
  );
}

function ThreadMessages({ messages, limit, onEarlier }) {
  return <>
    {messages.length >= limit && limit < THREAD_MAX && <Button variant="primary" className="min-h-11 self-center" onClick={onEarlier}>Show earlier</Button>}
    {messages.map((message, i) => <Bubble key={message.id} message={message} asked={askedAbove(messages, i)} />)}
  </>;
}

export function StaffChatThread({ technicianId, active = true, onBack }) {
  const base = `/admin/staff-chat/threads/${encodeURIComponent(technicianId)}`;
  const [limit, setLimit] = useState(THREAD_PAGE);
  const { data, failed, load, addSent } = useStaffChatRead(limit > THREAD_PAGE ? `${base}?limit=${limit}` : base);
  useVisiblePoll(load, THREAD_MS, active);
  const messages = data?.messages || [];
  const newest = messages.at(-1);
  const asks = messages.filter((message) => message.sender === "technician");
  const askIds = asks.map((ask) => ask.id).join();
  const answering = useAnswering(asks);
  const [sending, setSending] = useState(false);
  const listRef = useRef(null);
  const endRef = useRef(null);
  // The messages scroll in their own box on a computer, and with the page on a phone. Nothing scrolls behind another tab.
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [newest?.id, active]);
  // Read means on screen: a poll can answer behind another tab or app. Coming back makes the read, or a failed one again.
  const markRead = useCallback(() => {
    adminFetch(`${base}/read`, { method: "POST", body: JSON.stringify({ messageIds: askIds.split(",") }) }).catch(() => {});
  }, [base, askIds]);
  useVisiblePoll(markRead, null, active && Boolean(askIds));
  return (
    <Card className="p-5">
      <div className="staff-conversation-header mb-4 flex items-center gap-2 border-b border-hairline border-zinc-200 pb-3">
        <Button size="sm" variant="ghost" className="min-w-11" disabled={sending} onClick={onBack}>Back</Button>
        <h2 className="min-w-0 truncate text-16 font-semibold text-[color:var(--waves-ocean)]">{data?.technician.name}</h2>
        {data && <Badge tone="neutral">Tech</Badge>}
      </div>
      {failed && !data && <ActionFeedback error onRetry={load}>Could not open this thread.</ActionFeedback>}
      <div ref={listRef} className="flex flex-col gap-2 md:max-h-[500px] md:overflow-y-auto">
        <ThreadMessages messages={messages} limit={limit} onEarlier={() => setLimit(limit + THREAD_PAGE)} />
      </div>
      {data && (
        <div ref={endRef} className="mt-4 scroll-mb-36">
          <AnsweringNote answering={answering} disabled={sending} />
          <StaffChatComposer
            path={`${base}/reply`} fields={{ replyToId: answering.question?.id }} active={active} paragraphBreak
            onDraft={answering.onDraft} onSending={setSending} onSent={(message) => { addSent(message); load(); }}
          />
        </div>
      )}
    </Card>
  );
}
