// admin-ui-standard: v1
import React, { useState, useEffect, useCallback } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input,
  Select,
  cn,
  useConfirmDialog,
} from "../../../components/ui";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { getJson, postJson, patchJson, deleteJson, formatCents, parseDollarsToCents } from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import ActionSlider from "../../../components/admin/ActionSlider";
import { RecordRow, TickRow } from "./LedgerRows";

const RECONCILABLE_SUB_TYPES = new Set([
  "checking", "savings", "stripe_clearing", "undeposited_funds", "credit_card", "loan_payable",
]);

// The bank feed stamps its balance with a day or a full timestamp; the date box takes an Eastern day.
function balanceDay(value, today) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return value;
  const stamp = new Date(value || "");
  return Number.isNaN(stamp.getTime()) ? today : etDateString(stamp);
}

function PlaidBalanceBanner({ snapshot, onApply }) {
  if (!snapshot || snapshot.plaid_balance_cents === null) return null;
  const masksText = snapshot.masks.map((m) => `••${m}`).join(" + ") || "linked";
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--waves-ice-border)] bg-[var(--waves-ice)] px-4 py-3 text-14 text-[var(--waves-navy)]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
        <span>
          Live Plaid balance ({masksText}):{" "}
          <strong className="u-nums">{formatCents(snapshot.plaid_balance_cents)}</strong>
        </span>
        <span>
          Ledger balance: <strong className="u-nums">{formatCents(snapshot.gl_balance_cents)}</strong>
        </span>
        {snapshot.partial_feed ? (
          <Badge>Partial feed (includes non-Plaid cards)</Badge>
        ) : (
          <Badge tone={snapshot.matched ? "strong" : "alert"}>
            {snapshot.matched ? "Matched $0.00" : `Drift ${formatCents(snapshot.drift_cents)}`}
          </Badge>
        )}
      </div>
      {/* A partial feed leaves cards out, so it is not the statement balance. */}
      {snapshot.partial_feed ? null : (
        <Button type="button" size="sm" onClick={onApply}>
          Use Plaid balance
        </Button>
      )}
    </div>
  );
}

// Owns the start form, so an error stays in the popup and the popup cannot close mid-request.
function StartReconciliationDialog({ accounts, plaidSnapshots, today, onClose, onStarted }) {
  const [accountId, setAccountId] = useState(accounts[0]?.id || "");
  const [endDate, setEndDate] = useState(today);
  const [endingBalance, setEndingBalance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const plaid = plaidSnapshots.find((s) => s.account_id === accountId) || null;

  const handleStart = async (e) => {
    e.preventDefault();
    const endingBalanceCents = parseDollarsToCents(endingBalance);
    if (endingBalanceCents === null) {
      setError("Enter a valid statement ending balance.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      onStarted(await postJson("/reconciliations", { accountId, statementEndDate: endDate, endingBalanceCents }));
    } catch (err) {
      setError(err.message || "Could not start reconciliation.");
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={() => { if (!busy) onClose(); }} size="md" className="admin-shell-v2">
      <form onSubmit={handleStart}>
        <DialogHeader><DialogTitle>Start reconciliation</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-acct">Account</label>
            {/* A balance typed for one account is not the next account's balance. */}
            <Select id="rec-acct" value={accountId} onChange={(e) => { setAccountId(e.target.value); setEndingBalance(""); }}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-date">Statement ending date</label>
              <Input id="rec-date" type="date" required value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-end">Statement ending balance ($)</label>
              <Input id="rec-end" required inputMode="decimal" placeholder="0.00" value={endingBalance} onChange={(e) => setEndingBalance(e.target.value)} />
            </div>
          </div>
          <PlaidBalanceBanner
            snapshot={plaid}
            onApply={() => {
              setEndingBalance((plaid.plaid_balance_cents / 100).toFixed(2));
              // The balance is as of the feed's last update, which is not always today.
              setEndDate(balanceDay(plaid.balance_as_of, today));
            }}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!accountId} loading={busy}>Start</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// One row of actions for a statement in progress. Finish waits for a zero difference and for open edits.
// The labels stay short: the row gives every button the width of the longest one.
function WorkspaceActionBar({ workspace, busy, editingStmt, unclearedPlaidCount, unclearedCount, onFinish, onBulkClear, onEdit, onCancel }) {
  const rec = workspace.reconciliation;
  if (rec.status !== "in_progress") return null;
  return (
    <ActionSlider
      label="Reconciliation actions"
      className="px-4 pb-3"
      actions={[
        { key: "finish", label: "Finish", disabled: rec.difference_cents !== 0 || editingStmt, loading: busy, onClick: onFinish },
        unclearedPlaidCount > 0 && { key: "plaid", label: `Mark Plaid (${unclearedPlaidCount})`, disabled: busy, onClick: () => onBulkClear(true) },
        unclearedCount > 0 && { key: "all", label: `Mark all (${unclearedCount})`, disabled: busy, onClick: () => onBulkClear(false) },
        { key: "edit", label: "Edit statement", disabled: busy, onClick: onEdit },
        // Discarding deletes the session. A reopened statement would lose its finished record with it.
        !rec.reopened_at && { key: "discard", label: "Discard session", quiet: true, disabled: busy, onClick: onCancel },
      ]}
    />
  );
}

function Figure({ label, cents, alert = false }) {
  return (
    <div>
      <dt className="text-[var(--text-secondary)]">{label}</dt>
      <dd className={cn("m-0 font-medium u-nums", alert ? "text-alert-fg" : "text-[var(--waves-navy)]")}>{formatCents(cents)}</dd>
    </div>
  );
}

// The open statement: whose it is, its four figures and the way back to the list.
function StatementHeader({ workspace, busy, onBack }) {
  const rec = workspace.reconciliation;
  return (
    <>
      <CardHeader className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>{workspace.account.name}</CardTitle>
          <p className="m-0 mt-0.5 text-14 text-[var(--text-secondary)]">
            {workspace.account.code}, statement ending {formatETDateOnly(rec.statement_end_date)}
            {rec.status === "in_progress" ? "" : ", reconciled"}
          </p>
        </div>
        <Button variant="ghost" className="shrink-0 whitespace-nowrap" disabled={busy} onClick={onBack}>Back to list</Button>
      </CardHeader>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-3 text-14 sm:grid-cols-4">
        <Figure label="Opening balance" cents={rec.opening_balance_cents} />
        <Figure label="Ending balance" cents={rec.ending_balance_cents} />
        <Figure label="Cleared" cents={rec.cleared_balance_cents} />
        <Figure label="Difference" cents={rec.difference_cents} alert={rec.difference_cents !== 0} />
      </dl>
    </>
  );
}

function lineMeta(line) {
  const feed = line.plaid_backed && (line.source_type === "stripe_payout" ? "settled" : "Plaid");
  return [formatETDateOnly(line.entry_date), `Entry #${line.entry_number}`, feed].filter(Boolean).join(", ");
}

// One row per ledger line, ticked as a whole. Only a statement in progress can be ticked.
function StatementLines({ workspace, busy, onToggle }) {
  const rec = workspace.reconciliation;
  if (!workspace.lines.length) {
    return <p className="m-0 border-0 border-t border-solid border-[var(--border-subtle)] px-4 py-6 text-center text-14 text-[var(--text-secondary)]">No uncleared lines on or before {formatETDateOnly(rec.statement_end_date)}.</p>;
  }
  return (
    <div className="border-0 border-t border-solid border-[var(--border-subtle)]">
      {workspace.lines.map((line) => (
        <TickRow
          key={line.id}
          label={`Mark entry #${line.entry_number} cleared`}
          title={line.memo}
          meta={lineMeta(line)}
          amount={`${formatCents(line.debit_cents || line.credit_cents)} ${line.debit_cents ? "debit" : "credit"}`}
          checked={line.cleared}
          disabled={busy || rec.status !== "in_progress"}
          onChange={(cleared) => onToggle(line.id, cleared)}
        />
      ))}
    </div>
  );
}

// A difference still open is the reason a statement is on the list, so it reads in the alert colour.
function statementMeta(r) {
  const facts = `${r.account_code}, statement ending ${formatETDateOnly(r.statement_end_date)}`;
  if (!Number(r.difference_cents)) return facts;
  return <>{facts}, <span className="text-alert-fg">difference {formatCents(r.difference_cents)}</span></>;
}

// Statements still in progress come first: they are the work waiting. A row opens its statement.
function StatementList({ reconciliations, busy, onOpen }) {
  if (!reconciliations.length) return <ActionFeedback>No statement reconciliations recorded yet.</ActionFeedback>;
  const groups = [
    ["In progress", reconciliations.filter((r) => r.status === "in_progress")],
    ["Reconciled", reconciliations.filter((r) => r.status !== "in_progress")],
  ];
  return groups.filter(([, list]) => list.length).map(([heading, list]) => (
    <section key={heading}>
      <h2 className="m-0 mb-1.5 text-14 font-medium text-[var(--text-secondary)]">{heading}</h2>
      <Card className="overflow-hidden">
        {list.map((r) => (
          <RecordRow key={r.id} title={r.account_name} meta={statementMeta(r)} amount={formatCents(r.ending_balance_cents)} disabled={busy} onOpen={() => onOpen(r.id)} />
        ))}
      </Card>
    </section>
  ));
}

export default function ReconcileTab({ onChanged }) {
  const today = etDateString(new Date());
  const [accounts, setAccounts] = useState([]);
  const [reconciliations, setReconciliations] = useState([]);
  const [plaidSnapshots, setPlaidSnapshots] = useState([]);
  const [workspace, setWorkspace] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [starting, setStarting] = useState(false);
  const [confirm, confirmDialog] = useConfirmDialog();

  // Edit in-progress statement form
  const [editingStmt, setEditingStmt] = useState(false);
  const [editEndDate, setEditEndDate] = useState("");
  const [editEndingBalance, setEditEndingBalance] = useState("");

  const loadList = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [acctRes, recRes, plaidRes] = await Promise.all([
        getJson("/accounts"),
        getJson("/reconciliations"),
        getJson("/reconciliations/plaid-balances").catch(() => ({ accounts: [] })),
      ]);
      const reconcilable = (acctRes.accounts || []).filter((a) => RECONCILABLE_SUB_TYPES.has(a.sub_type));
      setAccounts(reconcilable);
      setReconciliations(recRes.reconciliations || []);
      setPlaidSnapshots(Array.isArray(plaidRes?.accounts) ? plaidRes.accounts : []);
    } catch (err) {
      setError(err.message || "Could not load reconciliations.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const openWorkspace = async (recId) => {
    setBusy(true);
    setError("");
    try {
      const ws = await getJson(`/reconciliations/${recId}`);
      setWorkspace(ws);
    } catch (err) {
      setError(err.message || "Could not open reconciliation.");
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLine = async (lineId, nextCleared) => {
    if (!workspace) return;
    setBusy(true);
    setError("");
    try {
      const ws = await patchJson(`/reconciliations/${workspace.reconciliation.id}/lines`, {
        lineIds: [lineId],
        cleared: nextCleared,
      });
      setWorkspace(ws);
    } catch (err) {
      setError(err.message || "Could not update cleared status.");
    } finally {
      setBusy(false);
    }
  };

  const handleBulkClear = async (plaidOnly) => {
    if (!workspace) return;
    const targetIds = (workspace.lines || [])
      .filter((l) => !l.cleared && (!plaidOnly || l.plaid_backed))
      .map((l) => l.id);
    if (!targetIds.length) {
      setSuccess(plaidOnly ? "All Plaid-backed lines are already cleared." : "All lines are already cleared.");
      return;
    }
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      const ws = await patchJson(`/reconciliations/${workspace.reconciliation.id}/lines`, {
        lineIds: targetIds,
        cleared: true,
      });
      setWorkspace(ws);
      setSuccess(`Cleared ${targetIds.length} ${plaidOnly ? "Plaid-backed " : ""}line${targetIds.length === 1 ? "" : "s"}.`);
    } catch (err) {
      setError(err.message || "Could not bulk-clear lines.");
    } finally {
      setBusy(false);
    }
  };

  const uncleared = (workspace?.lines || []).filter((l) => !l.cleared);
  const unclearedCount = uncleared.length;
  const unclearedPlaidCount = uncleared.filter((l) => l.plaid_backed).length;

  const openEditStatement = () => {
    if (!workspace) return;
    setEditEndDate(workspace.reconciliation.statement_end_date || today);
    setEditEndingBalance((Number(workspace.reconciliation.ending_balance_cents || 0) / 100).toFixed(2));
    setEditingStmt(true);
    setError("");
  };

  const handleSaveStatement = async (e) => {
    e.preventDefault();
    if (!workspace) return;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      const endingBalanceCents = parseDollarsToCents(editEndingBalance);
      if (endingBalanceCents === null) throw new Error("Enter a valid statement ending balance.");
      const ws = await patchJson(`/reconciliations/${workspace.reconciliation.id}`, {
        statementEndDate: editEndDate,
        endingBalanceCents,
      });
      setWorkspace(ws);
      setEditingStmt(false);
      setSuccess("Statement details updated.");
      await loadList();
    } catch (err) {
      setError(err.message || "Could not update statement details.");
    } finally {
      setBusy(false);
    }
  };

  const handleCancelSession = async () => {
    if (!workspace) return;
    const sure = await confirm("Every line ticked in this session goes back to unticked.", {
      title: "Discard this reconciliation session?",
      confirmLabel: "Discard session",
      cancelLabel: "Keep session",
    });
    if (!sure) return;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      await deleteJson(`/reconciliations/${workspace.reconciliation.id}`, {
        reason: "Canceled unfinished reconciliation session",
      });
      setWorkspace(null);
      setEditingStmt(false);
      setSuccess("In-progress reconciliation canceled and cleared lines released.");
      await loadList();
    } catch (err) {
      setError(err.message || "Could not cancel reconciliation.");
    } finally {
      setBusy(false);
    }
  };

  const handleFinish = async () => {
    if (!workspace) return;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      const ws = await postJson(`/reconciliations/${workspace.reconciliation.id}/finish`, {});
      setWorkspace(ws);
      setSuccess("Statement reconciliation finalized and locked.");
      await loadList();
      onChanged?.();
    } catch (err) {
      setError(err.message || "Could not finalize reconciliation.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {error ? <ActionFeedback error onRetry={workspace ? undefined : loadList}>{error}</ActionFeedback> : null}
      {success ? <ActionFeedback>{success}</ActionFeedback> : null}
      {confirmDialog}

      {workspace ? (
        <Card className="overflow-hidden">
          <StatementHeader workspace={workspace} busy={busy} onBack={() => { setWorkspace(null); setEditingStmt(false); }} />
          <WorkspaceActionBar
            workspace={workspace}
            busy={busy}
            editingStmt={editingStmt}
            unclearedPlaidCount={unclearedPlaidCount}
            unclearedCount={unclearedCount}
            onFinish={handleFinish}
            onBulkClear={handleBulkClear}
            onEdit={openEditStatement}
            onCancel={handleCancelSession}
          />
          {editingStmt && workspace.reconciliation.status === "in_progress" ? (
            <form onSubmit={handleSaveStatement} className="grid grid-cols-1 gap-3 border-0 border-t border-solid border-[var(--border-subtle)] bg-[var(--surface-hover)] px-4 py-3 sm:flex sm:flex-wrap sm:items-end">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-edit-date">Statement ending date</label>
                <Input id="rec-edit-date" type="date" required value={editEndDate} onChange={(e) => setEditEndDate(e.target.value)} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-edit-end">Statement ending balance ($)</label>
                <Input id="rec-edit-end" required value={editEndingBalance} onChange={(e) => setEditEndingBalance(e.target.value)} />
              </div>
              <Button variant="primary" type="submit" loading={busy}>Save statement</Button>
              <Button variant="ghost" type="button" onClick={() => setEditingStmt(false)}>Cancel</Button>
            </form>
          ) : null}
          <StatementLines workspace={workspace} busy={busy} onToggle={handleToggleLine} />
        </Card>
      ) : (
        <>
          <div className="flex justify-end empty:hidden">
            <MobileCreateAction variant="primary" disabled={busy || !accounts.length} onClick={() => { setError(""); setSuccess(""); setStarting(true); }}>
              Start reconciliation
            </MobileCreateAction>
          </div>
          {starting ? (
            <StartReconciliationDialog
              accounts={accounts}
              plaidSnapshots={plaidSnapshots}
              today={today}
              onClose={() => setStarting(false)}
              onStarted={(ws) => { setStarting(false); setWorkspace(ws); loadList(); }}
            />
          ) : null}
          {loading ? <ActionFeedback>Loading reconciliations...</ActionFeedback> : <StatementList reconciliations={reconciliations} busy={busy} onOpen={openWorkspace} />}
        </>
      )}
    </div>
  );
}
