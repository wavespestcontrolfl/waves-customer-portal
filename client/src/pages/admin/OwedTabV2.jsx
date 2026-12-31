// admin-ui-standard: v1
import AdminLink from "../../components/admin/AdminLink";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
// client/src/pages/admin/OwedTabV2.jsx
// Communications → Owed: every open promise across calls, overdue first.
// Endpoints:
//   GET   /admin/call-recordings/commitments/open?party=…&q=…
//   GET   /admin/call-recordings/commitments/auto-closed?days=7[&before_at=…&before_id=…]
//   PATCH /admin/call-recordings/commitments/:id   (fulfill | dismiss | move | reopen)
// Reads and writes go through the shared admin fetch (429/401 handling).
// V2 zinc system + components/ui; alert-fg is used for OVERDUE only.
import { useCallback, useEffect, useRef, useState } from "react";
import { formatPhone } from "../../lib/formatPhone";
import { ActionFeedback, Badge, Button, buttonStyles, SearchInput, UiSurface, useConfirmDialog } from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import CallBridgeLink from "../../components/admin/CallBridgeLink";
import { useCustomerSms } from "../../components/admin/customer360/CustomerSmsPanel";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AdminFollowThroughCards from "../../components/admin/AdminFollowThroughCards";
import { endingsFor, OwnerOnly, possiblyKept, VisitBooked, withPromiseEnding } from "../../components/follow-through/usePromiseEnding";
import { useCanAccessCalls } from "../../hooks/useStaffCallAccess";
import { leadEstimateHref } from "./quotes/lead-estimate";

const KIND_LABEL = {
  send_estimate: "Send estimate",
  send_appointment_confirmation: "Send appointment confirmation",
  callback: "Call back",
  send_report: "Send report",
  send_paperwork: "Send paperwork",
  technician_follow_up: "Technician follow-up",
  schedule_visit: "Schedule visit",
  send_photos: "Send photos",
  confirm_date: "Confirm date",
  call_back: "Call us back",
  provide_info: "Provide info",
  make_payment: "Make payment",
  other: "Other",
};

// What the portal saw that closed a promise on its own, by proof kind.
const KEPT_LABEL = {
  estimate_sent: "estimate sent",
  appointment_booked: "visit booked",
  appointment_rescheduled: "visit moved",
  visit_completed: "visit completed",
  inbound_call: "customer called us",
  outbound_call: "staff call",
  sms_sent: "text sent",
  email_sent: "email sent",
  invoice_paid: "invoice paid",
  inbound_media: "photos received",
};

function fmtWhen(value, withTime = true) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  });
}

// Card summary when the cards are not on screen.
const NO_CARDS = { open: 0, overdue: 0, hasMore: false };
const PARTIES = [{ key: "waves", label: "Waves" }, { key: "customer", label: "Customer" }, { key: "all", label: "All" }];
const SOURCE_LABEL = (row) => (row.source === "human" ? "office" : row.extractor_version === "relay-v1" ? "AI assistant" : "AI");
const MORE_MARK = { true: "+", false: "" };
const PAGE_SIZE = 200;
const MAX_STABILITY_WALKS = 3;
const AUTO_CLOSED_DAYS = 7;
// One page of the closed-automatically list; `next` is the cursor the page
// before returned (null for the first page).
function autoClosedPage(next) {
  const params = new URLSearchParams({ days: String(AUTO_CLOSED_DAYS) });
  if (next) { params.set("before_at", next.before_at); params.set("before_id", next.before_id); }
  return adminFetch(`/admin/call-recordings/commitments/auto-closed?${params.toString()}`);
}

// True while any of the flags is set.
const anySet = (...flags) => flags.some(Boolean);

function humanize(value) {
  return value ? String(value).replace(/_/g, " ") : "";
}

function commitmentParams(party, query, offset = null) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (party !== "all") params.set("party", party);
  params.set("limit", String(PAGE_SIZE));
  if (offset != null) params.set("offset", String(offset));
  return params;
}

async function readCommitmentWalk({ party, query, pageCount, isCurrent }) {
  const params = commitmentParams(party, query);
  let body = await adminFetch(`/admin/call-recordings/commitments/open?${params.toString()}`);
  if (!isCurrent()) return null;
  const commitments = [...(body.commitments || [])];
  let pagesRead = 1;
  while (pagesRead < pageCount && body.has_more && body.next_offset != null) {
    params.set("offset", String(body.next_offset));
    const next = await adminFetch(`/admin/call-recordings/commitments/open?${params.toString()}`);
    if (!isCurrent()) return null;
    commitments.push(...(next.commitments || []));
    pagesRead += 1;
    const progressed = next.next_offset !== body.next_offset && (next.commitments || []).length > 0;
    body = { ...body, ...next };
    if (!progressed) break;
  }
  return { body: { ...body, commitments }, pagesRead };
}

// The endpoint has mutable offset pages and no snapshot token. Two consecutive
// matching walks detect boundary drift that a duplicate-ID cleanup would miss;
// callers bound the retries and retain the last rendered rows if it stays busy.
function walksMatch(previous, current) {
  const ids = current.body.commitments.map((row) => row.id);
  return (
    new Set(ids).size === ids.length &&
    current.body.has_more === previous.body.has_more &&
    current.body.next_offset === previous.body.next_offset &&
    ids.length === previous.body.commitments.length &&
    ids.every((id, index) => id === previous.body.commitments[index]?.id)
  );
}

// The record an AI-check close rests on, by the ledger's record type.
const AI_CHECK_RECORD = { sms_log: "staff text", call_log: "staff call", email: "staff email", email_message: "email sent", estimate: "estimate sent", scheduled_service: "visit booked or moved", invoice: "invoice sent" };

// The stored proof of an automatic close, in one phrase.
export function proofLabel(row) {
  const proof = row.fulfillment || {};
  if (proof.kind === "customer_left") return `Customer left ${fmtWhen(proof.matched_at, false) || ""}`.trim();
  // The nightly age-out dismissed it (server/services/promise-age-out.js): nothing kept it.
  if (proof.kind === "aged_out") return `Expired: no action in ${proof.days || 30} days`;
  // A model judged that a person's text or call back delivered the promise.
  if (proof.kind === "person_contact") {
    const how = proof.record_type === "call_log" ? "staff call back" : "staff text";
    return `Kept: ${how}${proof.matched_at ? ` ${fmtWhen(proof.matched_at)}` : ""}`;
  }
  // The AI check found the record that kept the promise, on any line.
  if (proof.kind === "ai_check") {
    const how = proof.witness === "customer" ? "customer confirmed by text" : AI_CHECK_RECORD[proof.record_type] || "follow-up";
    return `Kept (AI check): ${how}${proof.matched_at ? ` ${fmtWhen(proof.matched_at)}` : ""}`;
  }
  return `Kept: ${KEPT_LABEL[proof.kind] || humanize(proof.kind) || "follow-up"}${proof.matched_at ? ` ${fmtWhen(proof.matched_at)}` : ""}`;
}

// The words a model quoted from the record that kept the promise, if any.
export function proofQuote(row) {
  const proof = row.fulfillment || {};
  return proof.kind === "person_contact" && proof.quote ? String(proof.quote).slice(0, 240) : null;
}

// Null for a customer whose profile this login cannot open (the server marks it).
const profileHref = (row) => (row.customer_id && !row.profile_closed ? `/admin/customers?customerId=${encodeURIComponent(row.customer_id)}` : null);

const phoneOf = (row) => (String(row.direction || "").startsWith("outbound") ? row.to_phone : row.from_phone);

export function whoLabel(row) {
  const name = [row.customer_first_name, row.customer_last_name].filter(Boolean).join(" ");
  if (name) return name;
  return formatPhone(phoneOf(row)) || "Unknown caller";
}

// The promised quote's own step: Review opens its draft, Estimate opens the builder filled in. Null when this login has none.
function quoteStep(row) {
  if (!row.quote) return null;
  const { draft, lead } = row.quote;
  if (draft) return { label: "Review", href: draft.proposal ? `/admin/estimates/${draft.id}/proposal` : `/admin/estimates?editEstimateId=${draft.id}` };
  if (lead) return { label: "Estimate", href: leadEstimateHref(lead) };
  return row.customer_id && { label: "Estimate", href: `/admin/estimates?tab=new&customerId=${row.customer_id}` };
}

const DraftPrice = ({ quote }) => (quote?.draft?.price ? <div className="text-ink-primary">Draft: {quote.draft.price}</div> : null);

// The promise's own buttons. The first is the yellow one: the quote's step, then Call, or Done for a login that cannot call.
function PromiseButtons({ row, canCall, enabled, busy, on }) {
  const openMessages = useCustomerSms();
  // The number the caller asked to be reached on, else the one on the call.
  const phone = row.phone || phoneOf(row);
  const call = canCall && phone;
  const endings = endingsFor(row, enabled);
  const step = quoteStep(row);
  const look = (first) => (first ? "primary" : "row");
  // A customer's conversation only sends to the number on file; any other number is texted by itself.
  const customer = { id: (row.phone_on_file && row.customer_id) || null, firstName: row.customer_first_name || "", lastName: row.customer_last_name || "", phone };
  return (
    <div className="flex md:flex-wrap gap-2 u-mobile-slider u-action-row">
      {step && <AdminLink className={buttonStyles({ density: "comfortable", className: "no-underline" })} href={step.href}>{step.label}</AdminLink>}
      {call && <CallBridgeLink styledButton className={buttonStyles({ variant: look(!step), density: "comfortable" })} phone={phone} customerName={whoLabel(row)} customerIdHint={row.customer_id}>Call</CallBridgeLink>}
      {endings.includes("fulfill") && <Button variant={look(!anySet(step, call))} disabled={busy} onClick={() => on.end("fulfill")}>Done</Button>}
      {call && openMessages && <Button variant="row" onClick={() => openMessages(customer, { layout: "sheet" })}>Text</Button>}
      {canCall && <Button variant="row" onClick={() => on.openCall(row)}>Open call</Button>}
      {endings.includes("move") && <Button variant="row" disabled={busy} onClick={() => on.end("move")}>Move</Button>}
      {endings.includes("dismiss") && <Button variant="ghost" disabled={busy} onClick={() => on.dismiss(row)}>Dismiss</Button>}
    </div>
  );
}

export function isOverdueNow(row, now = Date.now()) {
  if (!row || row.party === "customer") return false;
  const due = row.effective_due_at || row.due_at;
  return Boolean(row.overdue) || (Boolean(due) && new Date(due).getTime() < now);
}

export function dueLabel(row, now = Date.now()) {
  // effective_due_at is the server's judged deadline: the staffed one,
  // pushed out to the end of an active snooze.
  const due = row.effective_due_at || row.due_at;
  // A human-recorded promise is open since it was RECORDED — the instant its
  // implicit deadline ages from — not since a call that may be weeks older.
  const openSince = row.source === "human" ? row.created_at : (row.call_started_at || row.created_at);
  // The server's overdue flag is a snapshot; a stated deadline that passed
  // while the tab stayed open is overdue NOW (Codex #3725 r19 P2).
  if (isOverdueNow(row, now)) return { text: due ? `Overdue · was due ${fmtWhen(due)}` : `Overdue · open since ${fmtWhen(openSince, false)}`, tone: "alert" };
  // A snooze label only when the snooze IS the judged deadline; a snooze
  // that ends before the deadline changes nothing about when work is due.
  if (row.snoozed_until && due && new Date(row.snoozed_until).getTime() === new Date(due).getTime() && new Date(due).getTime() > now) {
    return { text: `Snoozed until ${fmtWhen(row.snoozed_until)}`, tone: "neutral" };
  }
  if (due) {
    const soon = new Date(due).getTime() - now < 24 * 60 * 60 * 1000;
    return { text: `Due ${fmtWhen(due)}`, tone: soon ? "strong" : "neutral" };
  }
  return { text: "No due time", tone: "neutral" };
}

// What the portal closed on its own in the last week (kept on a record, the
// customer left, or expired after 30 days): who, what was promised, the
// proof it stored, and a one-click Reopen; pages of 100 with Load more.
// Waves promises only, so the customer-party view has none.
function AutoClosedList({ hidden, rows, canReopen, busyId, onReopen, hasMore, loadingMore, onLoadMore }) {
  if (hidden || !rows.length) return null;
  return (
    <section className="space-y-2" aria-label="Closed automatically">
      <h3 className="text-14 font-semibold text-ink-primary">Closed automatically (last {AUTO_CLOSED_DAYS} days)</h3>
      <ul className="m-0 list-none space-y-2 p-0">
        {rows.map((row) => (
          <li key={row.id} className="border-hairline border-zinc-200 rounded-md bg-white p-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-14">
            <span className="text-ink-primary">{whoLabel(row)}</span>
            <span className="text-ink-tertiary">· {KIND_LABEL[row.kind] || humanize(row.kind)}</span>
            <span className="text-ink-secondary">· {proofLabel(row)}</span>
            {row.description && <span className="basis-full text-ink-primary">{row.description}</span>}
            {proofQuote(row) && <span className="basis-full text-ink-secondary">Judged kept from: "{proofQuote(row)}"</span>}
            {canReopen && (
              <Button disabled={busyId === row.id} onClick={() => onReopen(row)} className="mt-1 w-full md:ml-auto md:w-auto">Reopen</Button>
            )}
          </li>
        ))}
      </ul>
      {hasMore && <Button className="w-full md:w-auto" onClick={onLoadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load"}</Button>}
    </section>
  );
}

// Promises the portal closed on its own in the last week, each with its
// proof and a Reopen. Secondary to the open list: a failed read leaves the
// last list on screen rather than raising an error over the real queue.
// Load more walks back with the cursor each page returns; a refresh reads
// again as many pages as are on screen, from the top.
function useAutoClosedCommitments() {
  const [list, setList] = useState({ rows: [], next: null, pages: 1 });
  const [loadingMore, setLoadingMore] = useState(false);
  const seqRef = useRef(0);
  const load = useCallback(async (pages = 1) => {
    const seq = ++seqRef.current;
    try {
      let body = await autoClosedPage(null);
      let rows = body.commitments || [];
      let read = 1;
      while (read < pages && body.has_more && body.next) {
        body = await autoClosedPage(body.next);
        rows = [...rows, ...(body.commitments || [])];
        read += 1;
      }
      if (seq === seqRef.current) setList({ rows, next: body.has_more ? body.next : null, pages: read });
    } catch {
      // Keep the list already on screen.
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  const loadMore = async () => {
    if (loadingMore || !list.next) return;
    const seq = ++seqRef.current;
    setLoadingMore(true);
    try {
      const body = await autoClosedPage(list.next);
      if (seq === seqRef.current) {
        setList((s) => ({ rows: [...s.rows, ...(body.commitments || [])], next: body.has_more ? body.next : null, pages: s.pages + 1 }));
      }
    } catch {
      // Keep the list already on screen.
    } finally {
      setLoadingMore(false);
    }
  };
  return { rows: list.rows, next: list.next, pages: list.pages, loadingMore, load, loadMore };
}

// What staff typed, and the words the list was asked for once typing pauses.
function usePromiseSearch() {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);
  return { text, setText, query };
}

function NothingOwed({ ready, count, query, onClear }) {
  if (!ready || count) return null;
  if (!query) return <p className="m-0 py-6 text-center text-ink-secondary">Nothing owed.</p>;
  return (
    <div className="flex flex-col items-start gap-2 text-ink-secondary">
      No open promise matches this search.
      <Button variant="ghost" size="sm" onClick={onClear}>Clear</Button>
    </div>
  );
}

function OpenSummary({ ready, counted, open, overdue }) {
  if (!ready || !counted) return null;
  return <p className="m-0 text-ink-secondary">{`${open} open${overdue ? ` · ${overdue} overdue` : ""}`}</p>;
}

export default withPromiseEnding(OwedTabV2);
function OwedTabV2({ navigation, end }) {
  // Promises are staff-wide; the call behind one is admin-only.
  const canOpenCall = useCanAccessCalls();
  const [party, setParty] = useState("waves");
  const { text, setText, query } = usePromiseSearch();
  const [confirm, confirmDialog] = useConfirmDialog();
  // The shared callback cards above the list: shown only while the selected
  // party includes Waves, counted with the list so the summary reflects
  // everything on screen.
  const [cardSummary, setCardSummary] = useState({ enabled: false, open: 0, overdue: 0, hasMore: false });
  const [proposalCount, setProposalCount] = useState(0);
  const [cardRefresh, setCardRefresh] = useState(0);
  const [state, setState] = useState({ status: "loading", rows: [], error: null, enabled: true, hasMore: false, nextOffset: null, loadedPages: 1 });
  const [loadingMore, setLoadingMore] = useState(false);
  // A minute tick so a deadline that passes while the tab is open re-renders
  // as overdue without a reload.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60 * 1000); return () => clearInterval(t); }, []);
  const [busyId, setBusyId] = useState(null);
  const [actionError, setActionError] = useState(null);
  const closed = useAutoClosedCommitments();
  // Only the latest request may paint: a filter change while an earlier
  // load (or a post-action reload) is in flight would otherwise let the
  // older response overwrite the newer selection.
  const requestSeq = useRef(0);

  const load = useCallback(async ({ background = false, pageCount = 1 } = {}) => {
    const seq = ++requestSeq.current;
    if (!background) setState((s) => ({ ...s, status: "loading", error: null }));
    try {
      const walkOptions = { party, query, pageCount, isCurrent: () => seq === requestSeq.current };
      let candidate = await readCommitmentWalk(walkOptions);
      if (!candidate) return;
      if (pageCount > 1) {
        let stable = false;
        for (let walk = 1; walk < MAX_STABILITY_WALKS; walk += 1) {
          const verified = await readCommitmentWalk(walkOptions);
          if (!verified) return;
          const stablePair = walksMatch(candidate, verified);
          candidate = verified;
          if (stablePair) {
            stable = true;
            break;
          }
        }
        if (!stable) {
          if (seq !== requestSeq.current) return;
          setState((s) => ({
            ...s,
            status: "error",
            error: "The owed queue changed while refreshing. Try again when updates settle.",
          }));
          return;
        }
      }
      const { body, pagesRead } = candidate;
      if (seq !== requestSeq.current) return;
      setState({ status: "ready", rows: body.commitments || [], error: null, enabled: body.enabled !== false, hasMore: body.has_more === true, nextOffset: body.next_offset ?? null, loadedPages: pagesRead });
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setState((s) => ({
        ...s,
        status: "error",
        error: isRateLimitError(err) ? "You're going too fast. Try again in a few seconds." : (err.message || "Could not load the owed queue."),
      }));
    }
  }, [party, query]);

  useEffect(() => { load(); return () => { requestSeq.current += 1; }; }, [load]);
  useVisiblePageRefresh(() => { closed.load(closed.pages); return load({ background: true, pageCount: state.loadedPages }); }, {
    intervalMs: 60000, enabled: state.status !== "loading" && !busyId && !anySet(loadingMore, closed.loadingMore),
  });

  // The server pages at 200: walk the queue with the offset it returned and
  // append, under the same latest-request guard (a filter change while a
  // page is in flight drops the stale page). An action reloads page one.
  const loadMore = async () => {
    if (loadingMore || state.nextOffset == null) return;
    const seq = ++requestSeq.current;
    setLoadingMore(true);
    try {
      const params = commitmentParams(party, query, state.nextOffset);
      const body = await adminFetch(`/admin/call-recordings/commitments/open?${params.toString()}`);
      if (seq !== requestSeq.current) return;
      setState((s) => ({ ...s, rows: [...s.rows, ...(body.commitments || [])], hasMore: body.has_more === true, nextOffset: body.next_offset ?? null, loadedPages: s.loadedPages + 1 }));
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setState((s) => ({ ...s, error: isRateLimitError(err) ? "You're going too fast. Try again in a few seconds." : (err.message || "Could not load more of the owed queue.") }));
    } finally {
      setLoadingMore(false);
    }
  };

  // An action reloads through the LATEST load: a filter change while the
  // PATCH is pending would otherwise let the old closure's reload take the
  // newest sequence number and paint the old filters' rows.
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; }, [load]);
  const act = async (row, change) => {
    if (busyId) return;
    requestSeq.current += 1;
    // The action just invalidated any foreground filter/Retry read that owned
    // `loading`. Release only that state now; a newer read can set it again.
    setState((s) => s.status === "loading" ? { ...s, status: "ready" } : s);
    setActionError(null);
    setBusyId(row.id);
    try {
      await adminFetch(`/admin/call-recordings/commitments/${encodeURIComponent(row.id)}`, { method: "PATCH", body: JSON.stringify({ ...change, expected_at: row.updated_at }) });
      // A search lists callbacks as rows, so acting on one there changes the hidden cards too.
      if (change.action === "reopen" || row.kind === "callback") setCardRefresh((n) => n + 1);
      await loadRef.current();
      await closed.load();
    } catch (err) {
      setActionError(err.message || "That change did not save.");
    } finally {
      setBusyId(null);
    }
  };

  const dismiss = async (row) => {
    if (row.party !== "customer" || await confirm(`Dismiss “${row.description || KIND_LABEL[row.kind] || humanize(row.kind)}”?`, { confirmLabel: "Dismiss" })) end(row, "dismiss", act);
  };

  const openCall = (row) => {
    // The Calls tab reads `call` from the hash and opens that call's
    // intelligence panel. Coming back to Owed through the header changes
    // only React state, so the hash can still hold this exact target — an
    // identical assignment fires no hashchange, and both listeners (the tab
    // switch and the Calls focus) re-read the hash only on that event.
    const next = `#tab=calls&call=${encodeURIComponent(row.call_log_id)}`;
    if (window.location.hash === next) window.dispatchEvent(new Event("hashchange"));
    else window.location.hash = next;
  };

  // While callback cards are on, the cards above own Waves' callbacks; the
  // ledger list keeps every other promise. The cards' own successful load
  // decides that (not this feed's flag): if the card request fails, the
  // ledger rows stay visible rather than vanishing behind a card error.
  // The cards are not searched: while staff search, the list shows every match itself.
  const cardsShown = party !== "customer" && cardSummary.enabled && !query;
  const cards = cardsShown ? cardSummary : NO_CARDS;
  const rows = state.rows.filter((r) => !cardsShown || r.kind !== "callback" || r.party !== "waves");
  const openCount = rows.length + cards.open;
  const overdueCount = rows.filter((r) => isOverdueNow(r, now)).length + cards.overdue;
  const moreMark = MORE_MARK[state.hasMore || cards.hasMore];

  return (
    <>
    <AdminCommandHeader swipe {...navigation} secondarySections={PARTIES} secondaryActiveKey={party} onSecondaryChange={setParty} secondaryAriaLabel="Whose promises" />
    <UiSurface className="space-y-3 text-14">
      <SearchInput aria-label="Search promises" maxLength={100} value={text} onChange={(e) => setText(e.target.value)} />
      <OpenSummary ready={state.status === "ready"} counted={anySet(state.enabled, openCount)} open={`${openCount}${moreMark}`} overdue={overdueCount} />
      {party !== "customer" && <div hidden={Boolean(query)}><AdminFollowThroughCards onSummary={setCardSummary} onProposalCount={setProposalCount} refreshKey={cardRefresh} /></div>}

      {state.status === "loading" && rows.length === 0 && (
        <div className="text-ink-secondary" role="status" aria-live="polite">Loading promises…</div>
      )}
      {state.error && <ActionFeedback error onRetry={() => load({ pageCount: state.loadedPages })}>{state.error}</ActionFeedback>}
      {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
      {state.status === "ready" && state.enabled === false && (
        <p className="m-0 text-ink-secondary">Promise tracking is off</p>
      )}
      <NothingOwed ready={state.status === "ready"} count={query ? rows.length : openCount + proposalCount} query={query} onClear={() => setText("")} />

      <ul className="m-0 list-none space-y-2 p-0">
        {rows.map((row) => {
          const due = dueLabel(row, now);
          const hint = possiblyKept(row);
          return (
            <li key={row.id} className="border-hairline border-zinc-200 rounded-md bg-white p-3 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={due.tone} dot>{due.text}</Badge>
                {party === "all" && <Badge tone={row.party === "waves" ? "strong" : "neutral"}>{row.party === "waves" ? "Waves" : "Customer"}</Badge>}
                <span className="text-ink-secondary">{KIND_LABEL[row.kind] || humanize(row.kind)}</span>
                <span className="text-ink-tertiary">{SOURCE_LABEL(row)}</span>
              </div>
              <div className="text-ink-primary">{row.description}</div>
              <div className="text-ink-secondary flex flex-wrap items-center gap-x-2">
                {profileHref(row) ? (
                  <AdminLink className="inline-flex min-h-11 items-center font-medium text-[var(--waves-ocean)] no-underline u-focus-ring" href={profileHref(row)}>{whoLabel(row)}</AdminLink>
                ) : (
                  <span className="font-mono u-nums">{whoLabel(row)}</span>
                )}
                <span className="text-ink-tertiary">· call {fmtWhen(row.call_started_at)}</span>
                {row.human_note && <span className="text-ink-tertiary">· note: {row.human_note}</span>}
              </div>
              {hint && (
                <div className="text-ink-secondary">
                  Possibly kept: {humanize(hint.kind)}{hint.matched_at ? ` on ${fmtWhen(hint.matched_at)}` : ""}
                  <span className="text-ink-tertiary"> · {humanize(hint.basis)}, confirm with Done</span>
                </div>
              )}
              <VisitBooked row={row} /><DraftPrice quote={row.quote} /><OwnerOnly row={row} /><PromiseButtons row={row} canCall={canOpenCall} enabled={state.enabled} busy={busyId === row.id} on={{ end: (action) => end(row, action, act), openCall, dismiss }} />
            </li>
          );
        })}
      </ul>
      {state.status === "ready" && state.hasMore && (
        <Button className="w-full md:w-auto" onClick={loadMore} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load"}</Button>
      )}
      <AutoClosedList hidden={anySet(party === "customer", query)} rows={closed.rows} canReopen={state.enabled} busyId={busyId} onReopen={(row) => act(row, { action: "reopen" })}
        hasMore={Boolean(closed.next)} loadingMore={closed.loadingMore} onLoadMore={closed.loadMore} />
      {confirmDialog}
    </UiSurface>
    </>
  );
}
