import React, { useState, useEffect, useCallback } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input,
  Select,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
} from "../../../components/ui";
import { etDateString } from "../../../lib/timezone";
import { getJson, postJson, formatCents, parseDollarsToCents } from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import useIsMobile from "../../../hooks/useIsMobile";

const JOURNAL_PAGE_SIZE = 50;

function JournalPaginationBar({ offset, pageSize, count, total, loading, onPrev, onNext }) {
  if (total <= pageSize && offset === 0) return null;
  const pageStart = total > 0 ? offset + 1 : 0;
  const pageEnd = Math.min(offset + count, total);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-[var(--border-default)] text-14 text-[var(--text-secondary)]">
      <span>Showing {pageStart}–{pageEnd} of {total}</span>
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="sm" disabled={offset === 0 || loading} onClick={onPrev}>
          Previous
        </Button>
        <Button variant="secondary" size="sm" disabled={offset + pageSize >= total || loading} onClick={onNext}>
          Next
        </Button>
      </div>
    </div>
  );
}

function JournalEntriesTableBody({ entries, onStartReverse }) {
  if (entries.length === 0) {
    return (
      <TR><TD colSpan={6} className="text-center text-[var(--text-tertiary)] py-8">No journal entries posted yet.</TD></TR>
    );
  }
  return entries.map((e) => (
    <TR key={e.id}>
      <TD data-label="Date" className="whitespace-nowrap align-top">{e.entry_date}</TD>
      <TD data-label="Journal" className="font-mono text-[var(--text-secondary)] align-top whitespace-nowrap">#{e.entry_number}</TD>
      <TD className="align-top">
        <div className="font-medium text-[var(--text-primary)]">{e.memo}</div>
        <div className="mt-1 space-y-0.5 text-14 text-[var(--text-secondary)]">
          {(e.lines || []).map((l) => (
            <div key={l.id} className="flex items-start justify-between gap-4">
              <span className="min-w-0">
                <span className="font-mono text-[var(--text-tertiary)] mr-1.5">{l.account_code}</span>
                {l.account_name}
              </span>
              <span className="font-mono u-nums whitespace-nowrap">
                {l.debit_cents ? `DR ${formatCents(l.debit_cents)}` : `CR ${formatCents(l.credit_cents)}`}
              </span>
            </div>
          ))}
        </div>
      </TD>
      <TD data-label="Type" className="align-top">
        <Badge tone={e.reversed_by_entry_id ? "warn" : "neutral"}>
          {e.reversed_by_entry_id ? "reversed" : e.entry_type}
        </Badge>
      </TD>
      <TD data-label="Amount" align="right" nums className="font-mono font-medium align-top whitespace-nowrap text-[var(--waves-navy)]">
        {formatCents(e.total_cents)}
      </TD>
      <TD align="right" className="align-top whitespace-nowrap">
        {!e.reversed_by_entry_id && e.entry_type !== "reversal" ? (
          <Button variant="secondary" size="sm" onClick={() => onStartReverse(e)}>
            Reverse
          </Button>
        ) : null}
      </TD>
    </TR>
  ));
}

function blankLine() {
  return { accountId: "", debit: "", credit: "", memo: "" };
}

function mintSubmissionKey(prefix) {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}:${crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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
      <Input
        aria-label="Search journal entries" placeholder="Search memo or reference..."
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
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  // New JE dialog
  const [jeOpen, setJeOpen] = useState(false);
  const [jeKey, setJeKey] = useState(() => mintSubmissionKey("manual-je"));
  const [entryDate, setEntryDate] = useState(today);
  const [entryType, setEntryType] = useState("adjusting");
  const [memo, setMemo] = useState("");
  const [reference, setReference] = useState("");
  const [lines, setLines] = useState([blankLine(), blankLine()]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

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
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({
        limit: String(JOURNAL_PAGE_SIZE),
        offset: String(offset),
      });
      if (search.trim()) params.set("search", search.trim());
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      const [jeRes, acctRes] = await Promise.all([
        getJson(`/journal-entries?${params.toString()}`),
        getJson("/accounts"),
      ]);
      const list = jeRes.entries || [];
      setEntries(list);
      setTotalEntries(Number(jeRes.total ?? list.length));
      setAccounts(acctRes.accounts || []);
    } catch (err) {
      setError(err.message || "Could not load journal entries.");
    } finally {
      setLoading(false);
    }
  }, [search, fromDate, toDate, offset]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const analyzedLines = lines.map((l, idx) => {
    const debitCents = parseDollarsToCents(l.debit) || 0;
    const creditCents = parseDollarsToCents(l.credit) || 0;
    const hasAmount = debitCents > 0 || creditCents > 0;
    const hasMemo = Boolean(l.memo && l.memo.trim());
    const hasAnyValue = Boolean(l.accountId) || hasAmount || hasMemo;
    return {
      idx,
      accountId: l.accountId,
      debitCents,
      creditCents,
      memo: l.memo.trim() || null,
      hasAmount,
      hasAnyValue,
      missingAccount: (hasAmount || hasMemo) && !l.accountId,
      missingAmount: Boolean(l.accountId) && !hasAmount,
      dualSided: debitCents > 0 && creditCents > 0,
    };
  });
  const populatedLines = analyzedLines.filter((l) => l.hasAnyValue);
  const invalidLine = populatedLines.find((l) => l.missingAccount || l.missingAmount || l.dualSided) || null;
  const totalDebitCents = populatedLines.reduce((sum, l) => sum + l.debitCents, 0);
  const totalCreditCents = populatedLines.reduce((sum, l) => sum + l.creditCents, 0);
  const diffCents = totalDebitCents - totalCreditCents;
  const balanced = populatedLines.length >= 2 && !invalidLine && totalDebitCents > 0 && diffCents === 0;

  const updateLine = (idx, patch) => {
    setLines((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handlePostJe = async (e) => {
    e.preventDefault();
    setFormError("");
    if (invalidLine) {
      if (invalidLine.missingAccount) {
        setFormError(`Line ${invalidLine.idx + 1} has an amount or memo but no selected account.`);
      } else if (invalidLine.dualSided) {
        setFormError(`Line ${invalidLine.idx + 1} cannot have both a debit and a credit.`);
      } else {
        setFormError(`Line ${invalidLine.idx + 1} has an account selected but no debit or credit amount.`);
      }
      return;
    }
    if (populatedLines.length < 2 || !balanced) {
      setFormError("A journal entry requires at least 2 balanced lines where debits equal credits.");
      return;
    }
    setSaving(true);
    try {
      const payloadLines = populatedLines.map((l) => ({
        accountId: l.accountId,
        debitCents: l.debitCents,
        creditCents: l.creditCents,
        memo: l.memo,
      }));
      await postJson("/journal-entries", {
        idempotencyKey: jeKey,
        entryDate,
        entryType,
        memo: memo.trim(),
        reference: reference.trim() || null,
        lines: payloadLines,
      });
      setJeOpen(false);
      setJeKey(mintSubmissionKey("manual-je"));
      setMemo("");
      setReference("");
      setLines([blankLine(), blankLine()]);
      await loadData();
      onChanged?.();
    } catch (err) {
      setFormError(err.message || "Could not post journal entry.");
      if (err.status === 409) {
        loadData();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleQuickTransfer = async (e) => {
    e.preventDefault();
    setSaving(true);
    setFormError("");
    try {
      const amountCents = parseDollarsToCents(xferAmount);
      await postJson("/quick-transfer", {
        idempotencyKey: xferKey,
        entryDate: xferDate,
        fromAccountId: xferFrom,
        toAccountId: xferTo,
        amountCents,
        memo: xferMemo.trim(),
      });
      setXferOpen(false);
      setXferKey(mintSubmissionKey("manual-xfer"));
      setXferAmount("");
      await loadData();
      onChanged?.();
    } catch (err) {
      setFormError(err.message || "Could not post transfer.");
      if (err.status === 409) {
        loadData();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleReverse = async (e) => {
    e.preventDefault();
    if (!reversing) return;
    setSaving(true);
    setFormError("");
    try {
      await postJson(`/journal-entries/${reversing.id}/reverse`, {
        reversalDate: reverseDate,
        reason: reverseReason.trim(),
      });
      setReversing(null);
      setReverseReason("");
      await loadData();
      onChanged?.();
    } catch (err) {
      setFormError(err.message || "Could not reverse entry.");
    } finally {
      setSaving(false);
    }
  };

  const bsAccounts = accounts.filter((a) => a.account_type === "asset" || a.account_type === "liability");

  return (
    <div className="space-y-4">
      <Card>
        <CardBody className="flex flex-col lg:flex-row lg:flex-wrap lg:items-center lg:justify-between gap-3">
          <JournalFilterBar
            isMobile={isMobile}
            search={search}
            fromDate={fromDate}
            toDate={toDate}
            onSearchChange={(value) => { setOffset(0); setSearch(value); }}
            onFromDateChange={(value) => { setOffset(0); setFromDate(value); }}
            onToDateChange={(value) => { setOffset(0); setToDate(value); }}
            onClearDates={() => { setOffset(0); setFromDate(""); setToDate(""); }}
            onClearAll={() => { setOffset(0); setSearch(""); setFromDate(""); setToDate(""); }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => { setFormError(""); setXferOpen(true); }} className="flex-1 sm:flex-none">
              Record Transfer / Card Payment
            </Button>
            <MobileCreateAction variant="primary" onClick={() => { setFormError(""); setJeOpen(true); }} className="flex-1 sm:flex-none">
              New Journal Entry
            </MobileCreateAction>
          </div>
        </CardBody>
      </Card>

      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}

      <Card>
        <CardHeader>
          <CardTitle>General Journal ({totalEntries})</CardTitle>
        </CardHeader>
        <CardBody className="p-0">
          {loading ? (
            <div className="p-6 text-14 text-[var(--text-tertiary)]">Loading journal entries...</div>
          ) : (
            <Table layout="records">
              <THead>
                <TR>
                  <TH>Date</TH>
                  <TH>JE #</TH>
                  <TH>Memo &amp; Split Lines</TH>
                  <TH>Type</TH>
                  <TH align="right">Total</TH>
                  <TH align="right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                <JournalEntriesTableBody
                  entries={entries}
                  onStartReverse={(e) => { setFormError(""); setReversing(e); setReverseDate(today); }}
                />
              </TBody>
            </Table>
          )}
          <JournalPaginationBar
            offset={offset}
            pageSize={JOURNAL_PAGE_SIZE}
            count={entries.length}
            total={totalEntries}
            loading={loading}
            onPrev={() => setOffset((prev) => Math.max(0, prev - JOURNAL_PAGE_SIZE))}
            onNext={() => setOffset((prev) => prev + JOURNAL_PAGE_SIZE)}
          />
        </CardBody>
      </Card>

      {/* New Balanced Journal Entry Dialog */}
      <Dialog open={jeOpen} onClose={() => setJeOpen(false)} size="lg" className="admin-shell-v2">
        <form onSubmit={handlePostJe}>
          <DialogHeader>
            <DialogTitle>New Double-Entry Journal Entry</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-4">
            {formError ? <ActionFeedback error>{formError}</ActionFeedback> : null}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-date">Entry Date (ET)</label>
                <Input id="je-date" type="date" required value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="je-type">Entry Type</label>
                <Select id="je-type" value={entryType} onChange={(e) => setEntryType(e.target.value)}>
                  <option value="adjusting">Adjusting Entry</option>
                  <option value="operational">Operational</option>
                  <option value="depreciation">Depreciation</option>
                  <option value="opening_balance">Opening Balance</option>
                  <option value="closing">Period Closing</option>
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
                <Button variant="secondary" size="sm" onClick={() => setLines((prev) => [...prev, blankLine()])}>
                  Add Line
                </Button>
              </div>
              {lines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                  <div className="sm:col-span-5">
                    <Select
                      aria-label={`Account line ${idx + 1}`}
                      value={line.accountId}
                      onChange={(e) => updateLine(idx, { accountId: e.target.value })}
                    >
                      <option value="">Select account...</option>
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                      ))}
                    </Select>
                  </div>
                  <div className="sm:col-span-3">
                    <Input
                      aria-label={`Debit line ${idx + 1}`}
                      placeholder="Debit $"
                      value={line.debit}
                      onChange={(e) => updateLine(idx, { debit: e.target.value, credit: e.target.value ? "" : line.credit })}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Input
                      aria-label={`Credit line ${idx + 1}`}
                      placeholder="Credit $"
                      value={line.credit}
                      onChange={(e) => updateLine(idx, { credit: e.target.value, debit: e.target.value ? "" : line.debit })}
                    />
                  </div>
                  <div className="sm:col-span-1 text-right">
                    {lines.length > 2 ? (
                      <Button variant="ghost" size="sm" onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}>
                        Remove
                      </Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-default)] text-14 text-[var(--text-secondary)]">
              <span>Debits: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(totalDebitCents)}</strong></span>
              <span>Credits: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(totalCreditCents)}</strong></span>
              <Badge tone={balanced ? "strong" : "alert"}>
                {invalidLine
                  ? `Line ${invalidLine.idx + 1} incomplete`
                  : (balanced ? "Balanced ($0.00)" : `Difference: ${formatCents(diffCents)}`)}
              </Badge>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setJeOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={!balanced} loading={saving}>Post Journal Entry</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Quick Transfer / Card Payment Dialog */}
      <Dialog open={xferOpen} onClose={() => setXferOpen(false)} size="md" className="admin-shell-v2">
        <form onSubmit={handleQuickTransfer}>
          <DialogHeader>
            <DialogTitle>Record Internal Transfer or Credit Card Payment</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {formError ? <ActionFeedback error>{formError}</ActionFeedback> : null}
            <p className="text-14 text-[var(--text-secondary)]">
              Moves cash between balance-sheet accounts (e.g., Capital One to Mercury or Credit Card payoff) with zero P&amp;L impact.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-date">Date</label>
                <Input id="xf-date" type="date" required value={xferDate} onChange={(e) => setXferDate(e.target.value)} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-amt">Amount ($)</label>
                <Input id="xf-amt" required placeholder="0.00" value={xferAmount} onChange={(e) => setXferAmount(e.target.value)} />
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-from">From Account (Credit)</label>
              <Select id="xf-from" required value={xferFrom} onChange={(e) => setXferFrom(e.target.value)}>
                <option value="">Select source account...</option>
                {bsAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-to">To Account / Card Paid (Debit)</label>
              <Select id="xf-to" required value={xferTo} onChange={(e) => setXferTo(e.target.value)}>
                <option value="">Select destination account...</option>
                {bsAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
              </Select>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="xf-memo">Memo</label>
              <Input id="xf-memo" required value={xferMemo} onChange={(e) => setXferMemo(e.target.value)} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setXferOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" loading={saving}>Post Transfer</Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Reversal Confirmation Dialog */}
      <Dialog open={Boolean(reversing)} onClose={() => setReversing(null)} size="sm" className="admin-shell-v2">
        <form onSubmit={handleReverse}>
          <DialogHeader>
            <DialogTitle>Reverse Journal Entry #{reversing?.entry_number}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {formError ? <ActionFeedback error>{formError}</ActionFeedback> : null}
            <p className="text-14 text-[var(--text-secondary)]">
              Original entries are never deleted. This posts an exact mirror entry swapping debits and credits.
            </p>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rev-date">Reversal Date</label>
              <Input id="rev-date" type="date" required value={reverseDate} onChange={(e) => setReverseDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rev-reason">Reason</label>
              <Input id="rev-reason" required placeholder="Why is this entry being reversed?" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setReversing(null)}>Cancel</Button>
            <Button variant="danger" type="submit" loading={saving}>Post Reversal</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
