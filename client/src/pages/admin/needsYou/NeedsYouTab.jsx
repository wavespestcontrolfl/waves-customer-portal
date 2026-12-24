// admin-ui-standard: v1
// Messages > Needs you: every text, voicemail, missed call, portal request and lead still waiting, longest wait first
// (owner 2026-12-22). A row starts with its own kind of answer, then Done, then the rest.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import ActionSlider from "../../../components/admin/ActionSlider";
import AuthenticatedCallAudio from "../../../components/admin/AuthenticatedCallAudio";
import { callViaBridge } from "../../../components/admin/CallBridgeLink";
import { useCustomerSms } from "../../../components/admin/customer360/CustomerSmsPanel";
import { ActionFeedback, Button, Card, cn } from "../../../components/ui";
import { useIsTechnicianLogin } from "../../../hooks/useStaffCallAccess";
import { formatWaitTime } from "../../../lib/sms-inbox-order";
import { adminFetch } from "../../../utils/admin-fetch";
import { DETAILS, PortalReply, noticeLine } from "../PortalInboxTabV2";
import { FEEDS, isLate } from "./needsYouFeeds";

const POLL_MS = 60_000;
const ORDER = {
  text: ["text", "open", "done", "call", "quote", "book"],
  missed: ["call", "done", "text", "book"],
  voicemail: ["call", "done", "text", "listen", "book"],
  portal: ["reply", "done", "text", "call", "book"],
};

// Each source loads on its own: one that fails keeps the rows it had and says so.
function useWaiting(active) {
  const [feeds, setFeeds] = useState({});
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    Object.entries(FEEDS).forEach(async ([key, { path, rows, load: read = adminFetch, more, failed }]) => {
      const next = await read(path)
        .then((data) => ({ rows: rows(data).map((row) => ({ ...row, loaded: mine })), more: more?.(data), error: "" }))
        .catch(() => ({ error: failed }));
      if (mine === seq.current) setFeeds((prev) => ({ ...prev, [key]: { ...prev[key], ...next } }));
    });
  }, []);
  useEffect(() => {
    if (!active) return undefined;
    load();
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") load(); }, POLL_MS);
    return () => { clearInterval(timer); seq.current += 1; };
  }, [active, load]);
  return { feeds, load, seq };
}

// Done takes a row off at once. A row that fails, or one the caller undoes, comes back with its reason.
function useDone({ load, seq }) {
  const [gone, setGone] = useState(() => new Map());
  const [busyKey, setBusyKey] = useState("");
  const [notice, setNotice] = useState(null);
  const run = async (row, work, after) => {
    if (busyKey) return;
    setBusyKey(row.key);
    try {
      await work();
      after();
      load();
    } catch (err) {
      setNotice({ error: true, text: `${row.name}: ${err?.message || "could not save. Try again."}` });
    } finally {
      setBusyKey("");
    }
  };
  // Hidden only until the next good load, which says whether it still waits: someone wrote again, or another person
  // opened the call back up.
  const leave = (row) => { const next = seq.current + 1; setGone((prev) => new Map(prev).set(row.key, next)); };
  const done = (row) => run(row, row.done, () => { leave(row); setNotice({ text: `${row.name} is done.`, undo: row.undo && row }); });
  const undo = (row) => run(row, row.undo, () => {
    setGone((prev) => { const next = new Map(prev); next.delete(row.key); return next; });
    setNotice(null);
  });
  const isGone = (row) => gone.has(row.key) && row.loaded < gone.get(row.key);
  return { done, undo, isGone, leave, busyKey, notice, setNotice };
}

function useRowActions({ done, busyKey, open, setOpen, sending }) {
  const navigate = useNavigate();
  const isAdmin = !useIsTechnicianLogin();
  const openMessages = useCustomerSms();
  // An admin's text to a lead goes out as that lead's, so it counts as their first answer.
  const text = (row) => {
    const [firstName = "", ...last] = row.customerId ? row.name.split(" ") : [];
    openMessages?.({ id: row.customerId || null, firstName, lastName: last.join(" "), phone: row.phone }, { layout: "sheet", ...(isAdmin && row.leadId ? { leadId: row.leadId } : {}), ...(row.line ? { fromNumber: row.line } : {}) });
  };
  // A portal answer on its way keeps its box: opening another row, or this one again, waits for it.
  const toggle = (row, panel) => { if (!sending) setOpen(open?.key === row.key && open.panel === panel ? null : { key: row.key, panel }); };
  const actionsFor = (row) => {
    const all = {
      text: row.phone && { label: "Text", onClick: () => text(row) },
      call: row.phone && { label: "Call", onClick: () => { void callViaBridge(row.phone, row.name, row.line, row.customerId, undefined, undefined, row.callId); } },
      done: { label: "Done", disabled: busyKey === row.key || (sending && open?.key === row.key), onClick: () => done(row) },
      reply: row.reply && { label: "Reply", disabled: sending, onClick: () => toggle(row, "reply") },
      listen: row.recordingId && { label: "Listen", disabled: sending, onClick: () => toggle(row, "listen") },
      // A lead with no phone number is answered from its own page.
      open: isAdmin && row.leadId && !row.phone && { label: "Open", onClick: () => navigate(`/admin/pipeline?tab=leads&lead=${encodeURIComponent(row.leadId)}`) },
      // A draft nobody sent. The Quotes screens are the office's.
      quote: isAdmin && row.quoteId && { label: "Quote", onClick: () => navigate(`/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(row.quoteId)}`) },
      // Schedule opens with the person filled in; someone with no profile starts a blank visit.
      book: !row.closed && { label: "Book", onClick: () => navigate(`/admin/dispatch?tab=schedule&${row.customerId ? `customer=${encodeURIComponent(row.customerId)}&chooseTime=1` : "book=1"}`) },
    };
    return ORDER[row.type].filter((key) => all[key]).map((key) => ({ key, ...all[key] }));
  };
  return { actionsFor, text, toggle };
}

function WaitingRow({ row, actions, onOpen, onRead, panel, onSent, onCancel, onSending }) {
  const Details = DETAILS[row.item?.kind];
  const whole = panel === "read" || panel === "reply";
  return (
    <li className="px-3 py-3 md:px-4">
      <div className="flex items-center justify-between gap-3">
        <button type="button" disabled={!row.phone} onClick={onOpen} className="min-h-11 min-w-0 truncate border-0 bg-transparent p-0 text-left text-16 font-medium text-ink-primary u-focus-ring">{row.name}</button>
        <span className={cn("shrink-0 text-14 u-nums", isLate(row) ? "font-medium text-alert-fg" : "text-ink-tertiary")}>
          <span className="sr-only">Waiting </span>{formatWaitTime(row.at).replace("waiting ", "")}
        </span>
      </div>
      {row.kind && <div className="text-14 text-ink-secondary">{row.kind}</div>}
      {/* The words are cut at three lines; a tap opens them whole, and a portal request with its thread. */}
      {whole && Details ? (
        <div className="mb-3">
          <Details item={row.item} />
          {panel === "read" && <Button density="comfortable" variant="ghost" className="mt-2" onClick={onRead}>Less</Button>}
        </div>
      ) : (
        <button type="button" aria-expanded={whole} onClick={onRead} className="mb-2 block min-h-11 w-full border-0 bg-transparent p-0 text-left text-16 text-ink-primary u-focus-ring md:text-14">
          <span className={cn("break-words", whole ? "whitespace-pre-wrap" : "line-clamp-3")}>{row.text}</span>
        </button>
      )}
      <ActionSlider label={`Actions for ${row.name}`} actions={actions} />
      {panel === "listen" && <AuthenticatedCallAudio recordingId={row.recordingId} aria-label={`Voicemail from ${row.name}`} playOnLoad className="mt-2 w-full" />}
      {panel === "reply" && <PortalReply item={row.item} answerByText={row.reply.answerByText} onSent={onSent} onCancel={onCancel} onSending={onSending} />}
    </li>
  );
}

export default function NeedsYouTab({ active = true, onOpenTab }) {
  const { feeds, load, seq } = useWaiting(active);
  const [open, setOpen] = useState(null);
  const [sending, setSending] = useState(false);
  const { done, undo, isGone, leave, busyKey, notice, setNotice } = useDone({ load, seq });
  const { actionsFor, text, toggle } = useRowActions({ done, busyKey, open, setOpen, sending });
  const rows = useMemo(() => Object.values(feeds).flatMap((feed) => feed.rows || []).sort((a, b) => a.at - b.at), [feeds]);
  const waiting = rows.filter((row) => !isGone(row));
  const errors = Object.values(feeds).map((feed) => feed.error).filter(Boolean);
  const loading = Object.keys(feeds).length < Object.keys(FEEDS).length;
  const sent = (row, res) => {
    leave(row);
    setOpen(null);
    setNotice({ text: noticeLine(row.name, res?.notice) });
    load();
  };
  return (
    <div className="space-y-3">
      {errors.length > 0 && <ActionFeedback error onRetry={load}>{errors.join(" ")}</ActionFeedback>}
      {notice && (
        <ActionFeedback error={notice.error}>
          {notice.text}
          {notice.undo && <Button size="sm" className="ml-2" disabled={Boolean(busyKey)} onClick={() => undo(notice.undo)}>Undo</Button>}
        </ActionFeedback>
      )}
      <Card className="overflow-hidden">
        <ul className="m-0 list-none divide-y divide-zinc-200 p-0">
          {waiting.map((row) => (
            <WaitingRow key={row.key} row={row} actions={actionsFor(row)} onOpen={() => text(row)} onRead={() => toggle(row, "read")} panel={open?.key === row.key ? open.panel : null}
              onSent={(_item, res) => sent(row, res)} onCancel={() => setOpen(null)} onSending={setSending} />
          ))}
          {!waiting.length && (loading || !errors.length) && <li className="px-4 py-6 text-16 text-ink-secondary">{loading ? "Loading…" : "Nothing is waiting."}</li>}
        </ul>
      </Card>
      {Object.entries(feeds).map(([key, { more }]) => more && (
        <Button key={key} className="w-full md:w-auto" onClick={() => onOpenTab(FEEDS[key].tab)}>{more}</Button>
      ))}
    </div>
  );
}
