// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionFeedback, Badge, Button, Card, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, cn } from "../ui";
import useIsMobile from "../../hooks/useIsMobile";
import { adminFetch } from "../../utils/admin-fetch";
import { useSwipeHold } from "./PageSwipe";
import { SmsThreadSectionHeader } from "./SmsInboxTriageControls";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useMicOffWhenHidden, useStaffChatRead, useVisiblePoll } from "./StaffChat";

// The owner's side of Message office: a technician's thread sits in the SMS list beside customer texts (owner 2026-12-22,
// "like text messages from customer"), and the owner can write to one first. The server answers enabled:false to every other login, and nothing shows.

const LIST_MS = 30 * 1000;
const THREAD_MS = 10 * 1000;
// How many messages a thread opens with, and how many more each "Show earlier" adds.
const THREAD_PAGE = 200;
const THREAD_MAX = 2000;
const INBOX = "/admin/communications#tab=sms";
const NOTHING = { threads: [], technicians: [] };

const hashParam = (hash, name) => new URLSearchParams(String(hash || "").replace(/^#/, "")).get(name) || "";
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
  const { threads, technicians } = { ...NOTHING, ...(enabled ? data : null) };
  const listed = plainList ? threads : [];
  return {
    active,
    // An open thread stays mounted behind another Messages tab, so a half-written reply is still there on return.
    openId: allowed && live ? hashParam(hash, "staff") : "",
    open: (id) => navigate(`${INBOX}&staff=${encodeURIComponent(id)}`),
    // "Message tech": the thread opens on a new message, even while a question in it waits.
    technicians,
    startNew: Boolean(hashParam(hash, "new")),
    openNew: (id) => navigate(`${INBOX}&staff=${encodeURIComponent(id)}&new=1`),
    close: () => { navigate(INBOX); load(); },
    waiting: listed.filter((thread) => thread.needsReply),
    handled: listed.filter((thread) => !thread.needsReply),
  };
}

// The office writes first: pick a technician, and their thread opens on a new message.
// On a phone it stands beside Text (`phone`), and on a computer over the list.
export function MessageTechnicianButton({ chat, phone = false }) {
  const [open, setOpen] = useState(false);
  const onPhone = useIsMobile();
  const close = () => setOpen(false);
  if (onPhone !== phone || !chat.technicians?.length) return null;
  return <>
    <Button className={phone ? "staff-message-tech" : "mb-3"} aria-haspopup="dialog" onClick={() => setOpen(true)}>Message tech</Button>
    <Dialog open={open} onClose={close} size="sm">
      <DialogHeader><DialogTitle>Message tech</DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-2">
        {chat.technicians.map(({ id, name }) => (
          <Button key={id} className="min-h-11 w-full" onClick={() => { close(); chat.openNew(id); }}>{name}</Button>
        ))}
      </DialogBody>
      <DialogFooter><Button variant="ghost" className="min-h-11" onClick={close}>Cancel</Button></DialogFooter>
    </Dialog>
  </>;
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
function StaffWaitingRows({ chat, waiting, updating }) {
  if (!chat.waiting.length) return null;
  return <>
    <SmsThreadSectionHeader waiting={waiting + chat.waiting.length} index={0} updating={updating} />
    <StaffChatRows threads={chat.waiting} onOpen={chat.open} />
  </>;
}

// Starts a section of the text list: the waiting technicians first of all, the heading, and the answered
// technicians right after the texts that wait.
export function InboxSectionStart({ chat, waiting, index, updating }) {
  return <>
    {index === 0 && <StaffWaitingRows chat={chat} waiting={waiting} updating={updating} />}
    <SmsThreadSectionHeader waiting={waiting} index={index} staffWaiting={chat.waiting.length} updating={updating} />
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
  useSwipeHold(Boolean(chat.openId));
  return (
    <div className={className}>
      {chat.openId ? <StaffChatThread key={chat.openId} technicianId={chat.openId} active={chat.active} startNew={chat.startNew} onBack={chat.close} /> : children}
    </div>
  );
}

const wordsOf = (message) => message?.body || "Photo";

function Bubble({ message, note }) {
  const mine = message.sender === "owner";
  return (
    <div id={`sms-message-${message.id}`} className={cn("flex", mine ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[75%] rounded-md border-hairline px-3.5 py-2.5", mine ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-200 bg-zinc-50 text-zinc-900")}>
        {note && <div className="truncate text-14 opacity-80">{note}</div>}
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

const lastAsk = (messages) => messages.filter((message) => message.sender === "technician").at(-1);
const isAnswered = (ask, messages) => messages.some((message) => message.replyToId === ask.id);

// What an office message would otherwise be taken for: an answer to the question right above it.
function officeNote(messages, index) {
  const { sender, replyToId } = messages[index];
  const before = messages.slice(0, index);
  const above = lastAsk(before);
  if (sender !== "owner" || !above) return null;
  if (!replyToId) return isAnswered(above, before) ? null : "New message";
  const asked = above.id === replyToId ? null : messages.find((message) => message.id === replyToId);
  return asked ? `Answer to: ${wordsOf(asked)}` : null;
}

// What the words in the composer are: an answer to the newest question while it waits, or a new message (question unset).
// That is settled when the writing starts. A question that lands meanwhile does not take the words over: the owner is told
// where they go, and can switch.
function useAddressee(messages, startNew) {
  const newest = lastAsk(messages);
  const waiting = newest && !isAnswered(newest, messages) ? newest : null;
  const [wantsNew, setWantsNew] = useState(startNew);
  const [held, setHeld] = useState(null); // { id } while a draft is under way
  const nextId = wantsNew || !waiting ? null : waiting.id;
  const latest = useRef(null);
  latest.current = nextId;
  const onDraft = useCallback((drafting) => setHeld(drafting ? { id: latest.current } : null), []);
  const id = held ? held.id : nextId;
  const point = (to) => { setWantsNew(!to); setHeld((now) => now && { id: to }); };
  return {
    question: id && messages.find((message) => message.id === id), waiting, drafting: Boolean(held), onDraft,
    toWaiting: () => point(waiting.id), toNew: () => point(null), onSent: () => setWantsNew(false),
  };
}

// Where the words go, and the one other place they could. Nothing to say when no question is involved.
function AddresseeNote({ addressee, canMessage, disabled }) {
  const { question, waiting, toWaiting, toNew } = addressee;
  if (!question && !waiting) return null;
  const moves = waiting && question?.id !== waiting.id;
  const words = question ? `Answering: ${wordsOf(question)}` : `Not an answer to: ${wordsOf(waiting)}`;
  return (
    <div role="status" className="mb-2 flex items-center gap-2 text-14 text-ink-primary">
      <span className="line-clamp-2 min-w-0 flex-1 break-words">{words}</span>
      {moves && <Button size="sm" variant="primary" className="min-h-11" disabled={disabled} onClick={toWaiting}>{question ? "Answer the new one" : "Answer"}</Button>}
      {!moves && canMessage && <Button size="sm" className="min-h-11" disabled={disabled} onClick={toNew}>Write new</Button>}
    </div>
  );
}

function ThreadComposer({ base, addressee, technician, active, sending, onSending, onSent }) {
  const canMessage = technician.canMessage !== false;
  // Who the owner opened the thread to write to. The server refuses a new message once the staff record is someone else's.
  const [technicianName] = useState(technician.name);
  const { question, waiting } = addressee;
  const kind = question ? "Send answer" : "Send new message";
  if (!canMessage && !question && !addressee.drafting) {
    return <p className="text-14 text-ink-secondary">{technician.name} is not an active technician, so a new message cannot be sent.</p>;
  }
  return <>
    <AddresseeNote addressee={addressee} canMessage={canMessage} disabled={sending} />
    <StaffChatComposer
      path={`${base}/${question ? "reply" : "message"}`} fields={question ? { replyToId: question.id } : { technicianName }} active={active} sendLabel={question || waiting ? kind : "Send"}
      onDraft={addressee.onDraft} onSending={onSending} onSent={(message) => { addressee.onSent(); onSent(message); }}
    />
  </>;
}

function ThreadMessages({ messages, limit, onEarlier }) {
  return <>
    {messages.length >= limit && limit < THREAD_MAX && <Button variant="primary" className="min-h-11 self-center" onClick={onEarlier}>Show earlier</Button>}
    {messages.map((message, i) => <Bubble key={message.id} message={message} note={officeNote(messages, i)} />)}
  </>;
}

export function StaffChatThread({ technicianId, active = true, startNew = false, onBack }) {
  const base = `/admin/staff-chat/threads/${encodeURIComponent(technicianId)}`;
  const [limit, setLimit] = useState(THREAD_PAGE);
  const { data, failed, load, addSent } = useStaffChatRead(limit > THREAD_PAGE ? `${base}?limit=${limit}` : base);
  useVisiblePoll(load, THREAD_MS, active);
  const messages = data?.messages || [];
  const newest = messages.at(-1);
  const asks = messages.filter((message) => message.sender === "technician");
  const askIds = asks.map((ask) => ask.id).join();
  const addressee = useAddressee(messages, startNew);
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
        {data && !messages.length && <p className="text-14 text-ink-secondary">No messages yet.</p>}
        <ThreadMessages messages={messages} limit={limit} onEarlier={() => setLimit(limit + THREAD_PAGE)} />
      </div>
      {data && (
        <div ref={endRef} className="mt-4 scroll-mb-36">
          <ThreadComposer
            base={base} addressee={addressee} technician={data.technician} active={active} sending={sending}
            onSending={setSending} onSent={(message) => { addSent(message); load(); }}
          />
        </div>
      )}
    </Card>
  );
}
