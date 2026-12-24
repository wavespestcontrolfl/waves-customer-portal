// admin-ui-standard: v1
import { PayeeName } from "../../../components/admin/BrandLogo";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Field, Input, Sheet, SheetBody, SheetHeader, TablePagination } from "../../../components/ui";
import { formatETDateOnly } from "../../../lib/timezone";
import { getJson, formatCents } from "./api";

const REGISTER_PAGE_SIZE = 100;

function registerStatus(row) {
  if (row.reconciled) return "Reconciled";
  return row.cleared ? "Cleared" : null;
}

function RegisterRow({ row }) {
  const side = row.debit_cents ? "debit" : "credit";
  const meta = [formatETDateOnly(row.entry_date), `Entry #${row.entry_number}`, row.vendor_name, registerStatus(row)];
  return (
    <li className="flex items-start justify-between gap-3 border-0 border-t border-solid border-[var(--border-subtle)] py-2.5 text-14">
      <span className="min-w-0">
        <span className="block font-medium text-[var(--text-primary)]"><PayeeName of={row.vendor_name || row.memo}>{row.memo}</PayeeName></span>
        <span className="block text-[var(--text-secondary)]">{meta.filter(Boolean).join(", ")}</span>
      </span>
      <span className="shrink-0 text-right u-nums">
        <span className="block text-[var(--text-primary)]">{formatCents(row.debit_cents || row.credit_cents)} {side}</span>
        <span className="block text-[var(--text-secondary)]">Balance {formatCents(row.running_balance_cents)}</span>
      </span>
    </li>
  );
}

// With a start date the total is what happened in those dates, so it matches the statement it opened from.
// A profit and loss register covers its dates only, so it has a total and no closing balance.
function RegisterTotal({ register, dated, periodOnly }) {
  const closing = formatCents(register.closing_balance_cents);
  const showTotal = dated || periodOnly;
  return (
    <div>
      <div className="text-14 text-[var(--text-secondary)]">{showTotal ? "Total for these dates" : "Closing balance"}</div>
      <div className="u-nums text-28 font-semibold text-[var(--waves-navy)]">
        {showTotal ? formatCents(register.closing_balance_cents - register.opening_balance_cents) : closing}
      </div>
      {showTotal && !periodOnly ? <div className="text-14 text-[var(--text-secondary)]">Closing balance {closing}</div> : null}
    </div>
  );
}

// Mount with key={account.id}, so another account starts clean. `statement` is the statement it was opened from:
// the server then counts only the entries that statement counts.
export default function AccountRegisterSheet({ account, statement, initialFrom = "", initialTo = "", onClose }) {
  const [draft, setDraft] = useState({ from: initialFrom, to: initialTo });
  const [query, setQuery] = useState({ from: initialFrom, to: initialTo, offset: 0 });
  const [register, setRegister] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ limit: String(REGISTER_PAGE_SIZE), offset: String(query.offset) });
      if (statement) params.set("statement", statement);
      if (query.from) params.set("from", query.from);
      if (query.to) params.set("to", query.to);
      const data = await getJson(`/accounts/${account.id}/register?${params}`);
      if (request === requestRef.current) setRegister(data);
    } catch (err) {
      if (request !== requestRef.current) return;
      setRegister(null);
      setError(err.message || "Could not load account register.");
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [account.id, statement, query]);

  useEffect(() => {
    load();
    return () => { requestRef.current += 1; };
  }, [load]);

  const rows = register?.transactions || [];
  const total = Number(register?.total || 0);
  return (
    <Sheet swipeToClose open onClose={onClose} width="lg" className="admin-shell-v2" ariaLabel={`${account.name} register`}>
      <SheetHeader className="gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-18 font-medium text-[var(--waves-navy)]">{account.name}</h2>
          <div className="text-14 text-[var(--text-secondary)]">Account {account.code}</div>
        </div>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </SheetHeader>
      <SheetBody className="space-y-4">
        {register ? <RegisterTotal register={register} dated={Boolean(query.from)} periodOnly={statement === "pnl"} /> : null}
        <form
          className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            setQuery({ ...draft, offset: 0 });
          }}
        >
          <Field label="From"><Input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></Field>
          <Field label="To"><Input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></Field>
          <Button type="submit" disabled={loading} className="col-span-2 sm:col-span-1">Apply dates</Button>
        </form>
        {error ? <ActionFeedback error onRetry={load}>{error}</ActionFeedback> : null}
        {loading ? <ActionFeedback>Loading register...</ActionFeedback> : null}
        {!loading && register && rows.length === 0 ? <ActionFeedback>No posted entries for these dates.</ActionFeedback> : null}
        {!loading && rows.length > 0 ? (
          <>
            <ul className="m-0 list-none p-0">{rows.map((row) => <RegisterRow key={row.id} row={row} />)}</ul>
            <TablePagination
              label="Register"
              itemLabel="entries"
              page={query.offset / REGISTER_PAGE_SIZE + 1}
              totalPages={Math.ceil(total / REGISTER_PAGE_SIZE)}
              total={total}
              pageSize={REGISTER_PAGE_SIZE}
              onPageChange={(page) => setQuery({ ...query, offset: (page - 1) * REGISTER_PAGE_SIZE })}
            />
          </>
        ) : null}
      </SheetBody>
    </Sheet>
  );
}
