// admin-ui-standard: v1
import { PayeeName } from "../../../components/admin/BrandLogo";
import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input, SearchInput,
  Select,
  TablePagination,
} from "../../../components/ui";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { getJson, postJson, formatCents, parseDollarsToCents } from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import { DisclosureRow } from "./LedgerRows";
import useIsMobile from "../../../hooks/useIsMobile";

const JOURNAL_PAGE_SIZE = 50;

// "stripe_payout" reads "Stripe payout". Hand-posted entries show their entry type.
function entryKind(entry) {
  const raw = entry.source_type && entry.source_type !== "manual" ? entry.source_type : entry.entry_type;
  const words = String(raw || "").replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function EntryDetails({ entry, onStartReverse }) {
  const canReverse = !entry.reversed_by_entry_id && entry.entry_type !== "reversal";
  return (
    <div className="bg-[var(--surface-hover)] px-4 py-3 text-14">
      <table className="w-full border-collapse">
        <thead>
          <tr className="text-[var(--text-secondary)]">
            <th scope="col" className="pb-1 text-left font-medium">Account</th>
            <th scope="col" className="pb-1 pl-2 text-right font-medium">Debit</th>
            <th scope="col" className="pb-1 pl-2 text-right font-medium">Credit</th>
          </tr>
        </thead>
        <tbody className="text-[var(--text-primary)]">
          {(entry.lines || []).map((line) => (
            <tr key={line.id}>
              <td className="py-1 align-top">
                {line.account_name} <span className="text-[var(--text-secondary)]">{line.account_code}</span>
                {line.vendor_name ? <span className="block text-[var(--text-secondary)]"><PayeeName of={line.vendor_name} /></span> : null}
              </td>
              <td className="py-1 pl-2 text-right align-top u-nums whitespace-nowrap">{line.debit_cents ? formatCents(line.debit_cents) : ""}</td>
              <td className="py-1 pl-2 text-right align-top u-nums whitespace-nowrap">{line.credit_cents ? formatCents(line.credit_cents) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {canReverse ? (
        <div className="mt-2 text-right">
          <Button
            variant="ghost"
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              onStartReverse(entry);
            }}
          >
            Reverse entry
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function entryMeta(entry) {
  const vendors = [...new Set((entry.lines || []).map((line) => line.vendor_name))];
  return [
    `#${entry.entry_number}`,
    entryKind(entry),
    entry.reference && `Ref ${entry.reference}`,
    ...vendors,
    entry.reversed_by_entry_id && "Reversed",
  ].filter(Boolean).join(", ");
}

function JournalRow({ entry, term, onStartReverse }) {
  const [toggled, setToggled] = useState(null);
  const meta = entryMeta(entry);
  const amount = formatCents(entry.total_cents);
  // A search that matched only inside the entry, on an account or one line's amount, opens it to show why.
  const matchHidden = Boolean(term) && ![entry.memo, meta, amount].join(" ").toLowerCase().includes(term.toLowerCase());
  const open = toggled ?? matchHidden;
  return (
    <DisclosureRow title={entry.memo} meta={meta} amount={amount} open={open} onToggle={() => setToggled(!open)}>
      <EntryDetails entry={entry} onStartReverse={onStartReverse} />
    </DisclosureRow>
  );
}

function JournalDays({ entries, term, onStartReverse }) {
  const days = [...new Set(entries.map((entry) => entry.entry_date))];
  return days.map((day) => (
    <section key={day}>
      <h2 className="m-0 mb-1.5 text-14 font-medium text-[var(--text-secondary)]">
        {formatETDateOnly(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
      </h2>
      <Card className="overflow-hidden">
        {entries.filter((entry) => entry.entry_date === day).map((entry) => (
          <JournalRow key={entry.id} entry={entry} term={term} onStartReverse={onStartReverse} />
        ))}
      </Card>
    </section>
  ));
}

function blankLine() {
  return { accountId: "", debit: "", credit: "" };
}

// A typed side must be a number above zero. A blank row is ignored; a started row must be complete.
function entrySide(text) {
  if (!text.trim()) return { cents: 0, bad: false };
  const cents = parseDollarsToCents(text);
  return cents > 0 ? { cents, bad: false } : { cents: 0, bad: true };
}

function lineProblem(line) {
  if (line.badAmount) return `Line ${line.idx + 1}: enter the amount as a number above zero.`;
  if (!line.accountId) return `Line ${line.idx + 1} has an amount but no selected account.`;
  if (!line.hasAmount) return `Line ${line.idx + 1} has an account selected but no debit or credit amount.`;
  return "";
}

function analyzeEntryLines(lines) {
  const started = lines.map((l, idx) => {
    const debit = entrySide(l.debit);
    const credit = entrySide(l.credit);
    return {
      idx,
      accountId: l.accountId,
      debitCents: debit.cents,
      creditCents: credit.cents,
      badAmount: debit.bad || credit.bad,
      hasAmount: debit.cents > 0 || credit.cents > 0,
    };
  }).filter((l) => l.accountId || l.hasAmount || l.badAmount);
  const problem = started.map(lineProblem).find(Boolean) || "";
  const totalDebitCents = started.reduce((sum, l) => sum + l.debitCents, 0);
  const totalCreditCents = started.reduce((sum, l) => sum + l.creditCents, 0);
  const diffCents = totalDebitCents - totalCreditCents;
  const balanced = started.length >= 2 && !problem && totalDebitCents > 0 && diffCents === 0;
  return {
    problem,
    totalDebitCents,
    totalCreditCents,
    balanced,
    // Nothing typed yet is not an error, so it does not read as one.
    tone: balanced ? "strong" : problem || diffCents !== 0 ? "alert" : "neutral",
    label: balanced ? "Balanced ($0.00)" : `Difference: ${formatCents(diffCents)}`,
    payload: started.map(({ accountId, debitCents, creditCents }) => ({ accountId, debitCents, creditCents })),
  };
}

function mintSubmissionKey(prefix) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}:${crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// The period guard answers these two with a 409. A manual entry or a reversal may still post once the
// request carries a reason; a transfer may not.
const CLOSED_PERIOD = {
  PERIOD_SOFT_CLOSED: "This date is in a soft-closed month.",
  PERIOD_RECONCILED: "This date is on or before a finished reconciliation of one of these accounts.",
};

function postFailure(err, closedHint) {
  if (CLOSED_PERIOD[err.code]) return { closed: true, message: `${CLOSED_PERIOD[err.code]} ${closedHint}` };
  if (err.code === "IDEMPOTENCY_CONFLICT") {
    return { conflict: true, message: "This form already posted once, and what it posted differs from what is here now. Check the list before posting again." };
  }
  // No status means no answer: the post may have gone through. The form keeps its key, so it cannot post twice.
  if (!err.status) return { message: "No answer from the server. Post again: this form cannot post the same thing twice." };
  return { message: err.message || "Could not post." };
}

// One post at a time. The error stays in the popup with the draft. A closed-period refusal turns on the
// reason step, and the next post carries the override.
function useLedgerPost({ send, onPosted, onRefused, closedHint, takesReason = true }) {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(null);
  const [reason, setReason] = useState(null);
  const submit = async (event) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try {
      const result = await send(reason === null ? {} : { allowSoftClosed: true, softClosedReason: reason.trim() });
      setReason(null);
      onPosted(result);
    } catch (err) {
      const next = postFailure(err, closedHint);
      setFailure(next);
      if (next.closed && takesReason) setReason((prev) => prev ?? "");
      // Any other refusal may have changed what is posted: show what is there.
      if (!next.closed) onRefused();
    } finally {
      setSaving(false);
    }
  };
  return { saving, failure, reason, setReason, submit, clear: () => { setFailure(null); setReason(null); } };
}

// The post button sits under a long form on a phone, so a refusal is brought into view.
function PostFeedback({ post, startNewLabel, onStartNew }) {
  const box = useRef(null);
  useEffect(() => {
    if (post.failure) box.current?.scrollIntoView?.({ block: "nearest" });
  }, [post.failure]);
  if (!post.failure) return null;
  return (
    <div ref={box} className="space-y-3">
      <ActionFeedback error>{post.failure.message}</ActionFeedback>
      {post.failure.conflict && onStartNew ? <Button onClick={onStartNew}>{startNewLabel}</Button> : null}
    </div>
  );
}

function JournalFilterBar({
  isMobile,
  search,
  fromDate,
  toDate,
  onSearchChange,
  onFromDateChange,
  onToDateChange,
  onClearDates,
  onClearAll,
}) {
  const dateControls = (
    <>
      <label className="grid grid-cols-[42px_1fr] sm:flex items-center gap-2 text-14 text-[var(--text-secondary)]">From
        <Input aria-label="Journal from date" type="date"
          value={fromDate}
          onChange={(e) => onFromDateChange(e.target.value)}
          className="w-full sm:w-40"
        />
      </label>
      <label className="grid grid-cols-[42px_1fr] sm:flex items-center gap-2 text-14 text-[var(--text-secondary)]">To
        <Input aria-label="Journal to date" type="date"
          value={toDate}
          onChange={(e) => onToDateChange(e.target.value)}
          className="w-full sm:w-40"
        />
      </label>
    </>
  );

  if (isMobile) {
    const activeFilterCount = Number(Boolean(fromDate)) + Number(Boolean(toDate));
    return (
      <MobileListFilters
        search={search}
        onSearchChange={onSearchChange}
        searchLabel="Search journal entries"
        activeFilterCount={activeFilterCount}
        onClearFilters={onClearDates}
      >
        <div className="grid grid-cols-1 gap-2">{dateControls}</div>
      </MobileListFilters>
    );
  }

  const hasFilters = Boolean(search.trim() || fromDate || toDate);
  return (
    <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-center gap-2 min-w-0">
      <SearchInput
        aria-label="Search journal entries"
        value={search}
        onChange={(e) => onSearchChange(e.target.value)}
        className="w-full sm:w-56"
      />
      {dateControls}
      {hasFilters ? (
        <Button variant="ghost" size="sm" onClick={onClearAll}>
          Clear
        </Button>
      ) : null}
    </div>
  );
}

export default function JournalEntriesTab({ onChanged }) {
  const isMobile = useIsMobile();
  const today = etDateString(new Date());
  const [entries, setEntries] = useState([]);
  const [totalEntries, setTotalEntries] = useState(0);
  const [offset, setOffset] = useState(0);
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  // The term the list was asked for. It trails the typing, so one request goes out per pause.
  const [term, setTerm] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [notice, setNotice] = useState("");
  const loadSeq = useRef(0);

  // New JE dialog
  const [jeOpen, setJeOpen] = useState(false);
  const [jeKey, setJeKey] = useState(() => mintSubmissionKey("manual-je"));
  const [entryDate, setEntryDate] = useState(today);
  const [entryType, setEntryType] = useState("adjusting");
  const [memo, setMemo] = useState("");
  const [reference, setReference] = useState("");
  const [lines, setLines] = useState([blankLine(), blankLine()]);

  // Quick Transfer dialog
  const [xferOpen, setXferOpen] = useState(false);
  const [xferKey, setXferKey] = useState(() => mintSubmissionKey("manual-xfer"));
  const [xferDate, setXferDate] = useState(today);
  const [xferFrom, setXferFrom] = useState("");
  const [xferTo, setXferTo] = useState("");
  const [xferAmount, setXferAmount] = useState("");
  const [xferMemo, setXferMemo] = useState("Internal bank / credit card transfer");

  // Reverse dialog
  const [reversing, setReversing] = useState(null);
  const [reverseDate, setReverseDate] = useState(today);
  const [reverseReason, setReverseReason] = useState("");

  const loadData = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({
        limit: String(JOURNAL_PAGE_SIZE),
        offset: String(offset),
      });
      if (term) params.set("search", term);
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      const jeRes = await getJson(`/journal-entries?${params.toString()}`);
      // A slower answer to an older question must not replace a newer one.
      if (seq !== loadSeq.current) return;
      const list = jeRes.entries || [];
      setEntries(list);
      setTotalEntries(Number(jeRes.total ?? list.length));
    } catch (err) {
      if (seq === loadSeq.current) setError(err.message || "Could not load journal entries.");
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [term, fromDate, toDate, offset]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const loadAccounts = useCallback(async () => {
    try {
      setAccounts((await getJson("/accounts")).accounts || []);
    } catch (err) {
      setError(err.message || "Could not load accounts.");
    }
  }, []);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    // Only new typing goes back to page one: on opening, this undid a quick tap on Next page.
    if (search.trim() === term) return undefined;
    const timer = setTimeout(() => { setOffset(0); setTerm(search.trim()); }, 250);
    return () => clearTimeout(timer);
  }, [search, term]);

  const check = analyzeEntryLines(lines);

  const updateLine = (idx, patch) => {
    setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const afterPost = async (result) => {
    // The same form posted again returns the first entry: say so, since later edits were not saved.
    setNotice(result.created === false ? `Entry #${result.entry.entry_number} was already posted from this form. Nothing new was added.` : "");
    await loadData();
    onChanged?.();
  };

  const entryPost = useLedgerPost({
    closedHint: "Give a reason to post anyway, or change the date.",
    onRefused: loadData,
    send: (override) => postJson("/journal-entries", {
      idempotencyKey: jeKey,
      entryDate,
      entryType,
      memo: memo.trim(),
      reference: reference.trim() || null,
      lines: check.payload,
      ...override,
    }),
    onPosted: (result) => { setJeOpen(false); startNewEntry(); afterPost(result); },
  });
  const startNewEntry = () => {
    setJeKey(mintSubmissionKey("manual-je"));
    setMemo("");
    setReference("");
    setLines([blankLine(), blankLine()]);
    entryPost.clear();
  };

  const xferPost = useLedgerPost({
    takesReason: false,
    closedHint: "Change the date, or post it as a journal entry with a reason.",
    onRefused: loadData,
    send: () => postJson("/quick-transfer", {
      idempotencyKey: xferKey,
      entryDate: xferDate,
      fromAccountId: xferFrom,
      toAccountId: xferTo,
      amountCents: parseDollarsToCents(xferAmount),
      memo: xferMemo.trim(),
    }),
    onPosted: (result) => { setXferOpen(false); startNewTransfer(); afterPost(result); },
  });
  const startNewTransfer = () => {
    setXferKey(mintSubmissionKey("manual-xfer"));
    setXferAmount("");
    xferPost.clear();
  };

  // The reversal's own reason is recorded as the closed-period reason, so a second post is the override.
  const reversePost = useLedgerPost({
    closedHint: "Post again to reverse on this date for the reason given, or change the date.",
    onRefused: loadData,
    send: (override) => postJson(`/journal-entries/${reversing.id}/reverse`, {
      reversalDate: reverseDate,
      reason: reverseReason.trim(),
      ...(override.allowSoftClosed ? { allowSoftClosed: true } : {}),
    }),
    onPosted: (result) => { setReversing(null); afterPost(result); },
  });

  const openPopup = (post, open) => {
    post.clear();
    setNotice("");
    if (!accounts.length) loadAccounts();
    open();
  };

  const bsAccounts = accounts.filter((a) => a.account_type === "asset" || a.account_type === "liability");
  const filtered = Boolean(term || fromDate || toDate);
  const emptyText = error ? "Journal entries did not load." : filtered ? "No entries match." : "No journal entries posted yet.";

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <JournalFilterBar
          isMobile={isMobile}
          search={search}
          fromDate={fromDate}
          toDate={toDate}
          onSearchChange={setSearch}
          onFromDateChange={(value) => { setOffset(0); setTerm(search.trim()); setFromDate(value); }}
          onToDateChange={(value) => { setOffset(0); setTerm(search.trim()); setToDate(value); }}
          onClearDates={() => { setOffset(0); setTerm(search.trim()); setFromDate(""); setToDate(""); }}
          onClearAll={() => { setOffset(0); setSearch(""); setTerm(""); setFromDate(""); setToDate(""); }}
        />
        <div className="hidden items-center gap-2 md:flex">
          <MobileCreateAction onClick={() => openPopup(entryPost, () => setJeOpen(true))}>New entry</MobileCreateAction>
          <MobileCreateAction onClick={() => openPopup(xferPost, () => setXferOpen(true))}>Record transfer</MobileCreateAction>
        </div>
      </div>

      {error ? <ActionFeedback error onRetry={() => { loadAccounts(); loadData(); }}>{error}</ActionFeedback> : null}
      {notice ? <ActionFeedback>{notice}</ActionFeedback> : null}

      {loading ? <ActionFeedback>Loading journal entries...</ActionFeedback> : null}
      {!loading && entries.length === 0 ? <ActionFeedback>{emptyText}</ActionFeedback> : null}
      {loading ? null : (
        <JournalDays
          entries={entries}
          term={term}
          onStartReverse={(e) => openPopup(reversePost, () => { setReversing(e); setReverseDate(today); setReverseReason(""); })}
        />
      )}
      {totalEntries > 0 ? (
        <TablePagination
          label="Journal"
          itemLabel="entries"
          page={offset / JOURNAL_PAGE_SIZE + 1}
          totalPages={Math.ceil(totalEntries / JOURNAL_PAGE_SIZE)}
          total={totalEntries}
          pageSize={JOURNAL_PAGE_SIZE}
          disabled={loading}
          onPageChange={(page) => setOffset((page - 1) * JOURNAL_PAGE_SIZE)}
        />
      ) : null}

      {/* New Balanced Journal Entry Dialog */}
      <Dialog open={jeOpen} onClose={() => { if (!entryPost.saving) setJeOpen(false); }} size="lg" className="admin-shell-v2">
        <form onSubmit={entryPost.submit}>
          <DialogHeader>
            <DialogTitle>New journal entry</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <PostFeedback post={entryPost} startNewLabel="Start a new entry" onStartNew={startNewEntry} />
            {entryPost.reason !== null ? (
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-closed-reason">Reason for posting into a closed period</label>
                <Input id="je-closed-reason" required autoFocus maxLength={300} value={entryPost.reason} onChange={(e) => entryPost.setReason(e.target.value)} />
              </div>
            ) : null}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-date">Entry date (ET)</label>
                <Input id="je-date" type="date" required value={entryDate} onChange={(e) => { entryPost.clear(); setEntryDate(e.target.value); }} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-type">Entry type</label>
                <Select id="je-type" value={entryType} onChange={(e) => setEntryType(e.target.value)}>
                  <option value="adjusting">Adjusting entry</option>
                  <option value="operational">Operational</option>
                  <option value="depreciation">Depreciation</option>
                  <option value="opening_balance">Opening balance</option>
                  <option value="closing">Period closing</option>
                </Select>
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-ref">Reference</label>
                <Input id="je-ref" placeholder="Optional ref #" value={reference} onChange={(e) => setReference(e.target.value)} />
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-memo">Memo</label>
              <Input id="je-memo" required placeholder="Describe why this entry is being posted" value={memo} onChange={(e) => setMemo(e.target.value)} />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-14 font-medium text-[var(--text-primary)]">Lines</span>
                <Button size="sm" onClick={() => setLines((prev) => [...prev, blankLine()])}>
                  Add line
                </Button>
              </div>
              {lines.map((line, idx) => (
                <div key={idx} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                  <div className="min-w-0 basis-full sm:flex-1">
                    <Select
                      aria-label={`Account line ${idx + 1}`}
                      value={line.accountId}
                      onChange={(e) => updateLine(idx, { accountId: e.target.value })}
                    >
                      <option value="">Select account...</option>
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>{a.code} {a.name}</option>
                      ))}
                    </Select>
                  </div>
                  <div className="min-w-0 flex-1 sm:w-36 sm:flex-none">
                    <Input
                      aria-label={`Debit line ${idx + 1}`}
                      inputMode="decimal"
                      placeholder="Debit $"
                      value={line.debit}
                      onChange={(e) => updateLine(idx, { debit: e.target.value, credit: e.target.value ? "" : line.credit })}
                    />
                  </div>
                  <div className="min-w-0 flex-1 sm:w-36 sm:flex-none">
                    <Input
                      aria-label={`Credit line ${idx + 1}`}
                      inputMode="decimal"
                      placeholder="Credit $"
                      value={line.credit}
                      onChange={(e) => updateLine(idx, { credit: e.target.value, debit: e.target.value ? "" : line.debit })}
                    />
                  </div>
                  {lines.length > 2 ? (
                    <div className="shrink-0">
                      <Button variant="ghost" size="sm" onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}>
                        Remove
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-default)] text-14 text-[var(--text-secondary)]">
              <span>Debits: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(check.totalDebitCents)}</strong></span>
              <span>Credits: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(check.totalCreditCents)}</strong></span>
              <Badge tone={check.tone}>{check.label}</Badge>
            </div>
            {check.problem ? <p role="status" className="text-14 text-alert-fg">{check.problem}</p> : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={entryPost.saving} onClick={() => setJeOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={!check.balanced} loading={entryPost.saving}>Post entry</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Quick Transfer / Card Payment Dialog */}
      <Dialog open={xferOpen} onClose={() => { if (!xferPost.saving) setXferOpen(false); }} size="md" className="admin-shell-v2">
        <form onSubmit={xferPost.submit}>
          <DialogHeader>
            <DialogTitle>Record a transfer or card payment</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <PostFeedback post={xferPost} startNewLabel="Start a new transfer" onStartNew={startNewTransfer} />
            <p className="text-14 text-[var(--text-secondary)]">
              A card payment the bank feed has already imported posts on its own. Record one here only when the feed missed it.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-date">Date</label>
                <Input id="xf-date" type="date" required value={xferDate} onChange={(e) => { xferPost.clear(); setXferDate(e.target.value); }} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-amt">Amount ($)</label>
                <Input id="xf-amt" required inputMode="decimal" placeholder="0.00" value={xferAmount} onChange={(e) => setXferAmount(e.target.value)} />
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-from">From account (credit)</label>
              <Select id="xf-from" required value={xferFrom} onChange={(e) => setXferFrom(e.target.value)}>
                <option value="">Select source account...</option>
                {bsAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-to">To account or card (debit)</label>
              <Select id="xf-to" required value={xferTo} onChange={(e) => setXferTo(e.target.value)}>
                <option value="">Select destination account...</option>
                {bsAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-memo">Memo</label>
              <Input id="xf-memo" required value={xferMemo} onChange={(e) => setXferMemo(e.target.value)} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={xferPost.saving} onClick={() => setXferOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" loading={xferPost.saving}>Post transfer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Reversal Confirmation Dialog */}
      <Dialog open={Boolean(reversing)} onClose={() => { if (!reversePost.saving) setReversing(null); }} size="sm" className="admin-shell-v2">
        <form onSubmit={reversePost.submit}>
          <DialogHeader>
            <DialogTitle>Reverse entry #{reversing?.entry_number}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <PostFeedback post={reversePost} />
            <p className="text-14 text-[var(--text-secondary)]">
              Original entries are never deleted. This posts an exact mirror entry swapping debits and credits.
            </p>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rev-date">Reversal date</label>
              <Input id="rev-date" type="date" required value={reverseDate} onChange={(e) => { reversePost.clear(); setReverseDate(e.target.value); }} />
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rev-reason">Reason</label>
              <Input id="rev-reason" required placeholder="Why is this entry being reversed?" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={reversePost.saving} onClick={() => setReversing(null)}>Cancel</Button>
            <Button type="submit" loading={reversePost.saving}>Post reversal</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
