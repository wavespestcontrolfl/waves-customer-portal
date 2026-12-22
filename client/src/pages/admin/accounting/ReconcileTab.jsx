import React, { useState, useEffect, useCallback } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
  Checkbox,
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
  useConfirmDialog,
} from "../../../components/ui";
import { etDateString } from "../../../lib/timezone";
import { getJson, postJson, patchJson, deleteJson, formatCents, parseDollarsToCents } from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";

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
          Live Plaid Balance ({masksText}):{" "}
          <strong className="font-mono u-nums">{formatCents(snapshot.plaid_balance_cents)}</strong>
        </span>
        <span>
          GL Balance: <strong className="font-mono u-nums">{formatCents(snapshot.gl_balance_cents)}</strong>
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
          Use Plaid Balance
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
        <DialogHeader><DialogTitle>Start New Statement Reconciliation</DialogTitle></DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-acct">Account</label>
            {/* A balance typed for one account is not the next account's balance. */}
            <Select id="rec-acct" value={accountId} onChange={(e) => { setAccountId(e.target.value); setEndingBalance(""); }}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-date">Statement Ending Date</label>
              <Input id="rec-date" type="date" required value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-end">Statement Ending Balance ($)</label>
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
          <Button variant="primary" type="submit" disabled={!accountId} loading={busy}>Start Reconciling</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function WorkspaceActionBar({
  workspace,
  busy,
  editingStmt,
  unclearedPlaidCount,
  unclearedCount,
  onFinish,
  onBulkClear,
  onEdit,
  onCancel,
  onBack,
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge tone={workspace.reconciliation.difference_cents === 0 ? "strong" : "alert"}>
        Difference: {formatCents(workspace.reconciliation.difference_cents)}
      </Badge>
      {workspace.reconciliation.status === "in_progress" ? (
        <>
          <Button
            disabled={workspace.reconciliation.difference_cents !== 0 || editingStmt}
            loading={busy}
            onClick={onFinish}
          >
            Finish Reconciliation
          </Button>
          {unclearedPlaidCount > 0 ? (
            <Button disabled={busy} onClick={() => onBulkClear(true)}>
              Auto-Clear Plaid Lines ({unclearedPlaidCount})
            </Button>
          ) : null}
          {unclearedCount > 0 ? (
            <Button variant="ghost" disabled={busy} onClick={() => onBulkClear(false)}>
              Clear All ({unclearedCount})
            </Button>
          ) : null}
          <Button disabled={busy} onClick={onEdit}>
            Edit Statement
          </Button>
          {/* Discarding deletes the session. A reopened statement would lose its finished record with it. */}
          {workspace.reconciliation.reopened_at ? null : (
            <Button variant="ghost" disabled={busy} onClick={onCancel}>
              Cancel Session
            </Button>
          )}
        </>
      ) : (
        <Badge tone="strong">Reconciled</Badge>
      )}
      <Button variant="ghost" disabled={busy} onClick={onBack}>Back to List</Button>
    </div>
  );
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
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <CardTitle>
                Reconcile: {workspace.account.code} {workspace.account.name} (Statement Ending {workspace.reconciliation.statement_end_date})
              </CardTitle>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-14 text-[var(--text-secondary)]">
                <span>Opening: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(workspace.reconciliation.opening_balance_cents)}</strong></span>
                <span>Statement Ending: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(workspace.reconciliation.ending_balance_cents)}</strong></span>
                <span>Cleared Balance: <strong className="font-mono u-nums text-[var(--waves-navy)]">{formatCents(workspace.reconciliation.cleared_balance_cents)}</strong></span>
              </div>
            </div>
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
              onBack={() => { setWorkspace(null); setEditingStmt(false); }}
            />
          </CardHeader>
          {editingStmt && workspace.reconciliation.status === "in_progress" ? (
            <div className="border-b border-[var(--border-default)] bg-[var(--surface-hover)] px-4 sm:px-5 py-3">
              <form onSubmit={handleSaveStatement} className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-end gap-3">
                <div>
                  <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-edit-date">Statement Ending Date</label>
                  <Input id="rec-edit-date" type="date" required value={editEndDate} onChange={(e) => setEditEndDate(e.target.value)} />
                </div>
                <div>
                  <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="rec-edit-end">Statement Ending Balance ($)</label>
                  <Input id="rec-edit-end" required value={editEndingBalance} onChange={(e) => setEditEndingBalance(e.target.value)} />
                </div>
                <Button variant="primary" type="submit" loading={busy}>Save Statement</Button>
                <Button variant="ghost" type="button" onClick={() => setEditingStmt(false)}>Cancel</Button>
              </form>
            </div>
          ) : null}
          <CardBody className="p-0">
            <Table layout="records">
              <THead>
                <TR>
                  <TH>Cleared</TH>
                  <TH>Date</TH>
                  <TH>JE #</TH>
                  <TH>Memo</TH>
                  <TH align="right">Debit</TH>
                  <TH align="right">Credit</TH>
                </TR>
              </THead>
              <TBody>
                {workspace.lines.length === 0 ? (
                  <TR><TD colSpan={6} className="text-center text-[var(--text-tertiary)] py-6">No uncleared lines on or before {workspace.reconciliation.statement_end_date}.</TD></TR>
                ) : workspace.lines.map((line) => (
                  <TR key={line.id}>
                    <TD data-label="Cleared">
                      <Checkbox
                        aria-label={`Clear JE #${line.entry_number}`}
                        checked={line.cleared}
                        disabled={busy || workspace.reconciliation.status !== "in_progress"}
                        onChange={(e) => handleToggleLine(line.id, e.target.checked)}
                      />
                    </TD>
                    <TD data-label="Date" className="whitespace-nowrap">{line.entry_date}</TD>
                    <TD data-label="Journal" className="font-mono text-[var(--text-secondary)] whitespace-nowrap">#{line.entry_number}</TD>
                    <TD>
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{line.memo}</span>
                        {line.plaid_backed ? (
                          <Badge tone="strong">
                            {line.source_type === "stripe_payout" ? "Settled" : "Plaid"}
                          </Badge>
                        ) : null}
                      </div>
                    </TD>
                    <TD data-label="Debit" align="right" nums className="font-mono whitespace-nowrap">{line.debit_cents ? formatCents(line.debit_cents) : ""}</TD>
                    <TD data-label="Credit" align="right" nums className="font-mono whitespace-nowrap">{line.credit_cents ? formatCents(line.credit_cents) : ""}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardBody>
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

          <Card>
            <CardHeader>
              <CardTitle>Reconciliation History</CardTitle>
            </CardHeader>
            <CardBody className="p-0">
              {loading ? (
                <div className="p-6 text-14 text-[var(--text-tertiary)]">Loading reconciliations...</div>
              ) : (
                <Table layout="records">
                  <THead>
                    <TR>
                      <TH>Account</TH>
                      <TH>Statement End</TH>
                      <TH>Status</TH>
                      <TH align="right">Ending Balance</TH>
                      <TH align="right">Difference</TH>
                      <TH align="right">Action</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {reconciliations.length === 0 ? (
                      <TR><TD colSpan={6} className="text-center text-[var(--text-tertiary)] py-6">No statement reconciliations recorded yet.</TD></TR>
                    ) : reconciliations.map((r) => (
                      <TR key={r.id}>
                        <TD><span className="font-mono text-[var(--text-tertiary)] mr-2">{r.account_code}</span>{r.account_name}</TD>
                        <TD data-label="End date" className="whitespace-nowrap">{r.statement_end_date}</TD>
                        <TD data-label="Status">
                          <Badge tone={r.status === "reconciled" ? "strong" : "warn"}>
                            {r.status}
                          </Badge>
                        </TD>
                        <TD data-label="Ending balance" align="right" nums className="font-mono whitespace-nowrap">{formatCents(r.ending_balance_cents)}</TD>
                        <TD data-label="Difference" align="right" nums className="font-mono whitespace-nowrap">{formatCents(r.difference_cents)}</TD>
                        <TD align="right" className="whitespace-nowrap">
                          <Button size="sm" disabled={busy} onClick={() => openWorkspace(r.id)}>
                            {r.status === "in_progress" ? "Resume" : "View"}
                          </Button>
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}
