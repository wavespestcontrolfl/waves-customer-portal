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
import { getJson, postJson, formatCents, ACCOUNT_TYPE_LABELS, ACCOUNT_TYPE_ORDER } from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";

const REGISTER_PAGE_SIZE = 100;

const SUBTYPE_OPTIONS_BY_TYPE = {
  asset: [
    { value: "checking", label: "Checking Bank Account (Reconcilable)" },
    { value: "savings", label: "Savings Account (Reconcilable)" },
    { value: "stripe_clearing", label: "Payment Clearing (Reconcilable)" },
    { value: "undeposited_funds", label: "Undeposited Funds (Reconcilable)" },
    { value: "ar", label: "Accounts Receivable" },
    { value: "prepaid", label: "Prepaid / Other Current Asset" },
    { value: "inventory", label: "Inventory / Materials on Hand" },
    { value: "fixed_asset", label: "Fixed Asset (Vehicle / Equipment)" },
    { value: "accum_depreciation", label: "Accumulated Depreciation (Contra)" },
    { value: "other_asset", label: "Other Long-Term Asset" },
  ],
  liability: [
    { value: "credit_card", label: "Credit Card (Reconcilable)" },
    { value: "loan_payable", label: "Loan / Note Payable (Reconcilable)" },
    { value: "ap", label: "Accounts Payable / Other Current Liability" },
    { value: "sales_tax_payable", label: "Sales Tax Payable" },
    { value: "payroll_liability", label: "Payroll Tax / Benefit Liability" },
    { value: "net_pay_clearing", label: "Net Pay Clearing" },
    { value: "unearned_revenue", label: "Unearned Revenue / Deposits" },
    { value: "customer_credits", label: "Customer Account Credits" },
    { value: "other_liability", label: "Other Long-Term Liability" },
  ],
  equity: [
    { value: "owner_equity", label: "Owner Equity / Capital" },
    { value: "owner_draws", label: "Owner Draws (Contra)" },
    { value: "retained_earnings", label: "Retained Earnings" },
  ],
  revenue: [
    { value: "service_revenue", label: "Service Revenue" },
    { value: "surcharge_revenue", label: "Processing Surcharge Revenue" },
    { value: "contra_revenue", label: "Refunds & Allowances (Contra)" },
    { value: "other_revenue", label: "Other Revenue" },
  ],
  cogs: [
    { value: "field_labor", label: "Field Labor" },
    { value: "materials", label: "Materials & Chemicals" },
    { value: "subcontractors", label: "Subcontractors (1099)" },
    { value: "merchant_fees", label: "Merchant Processing Fees" },
    { value: "other_cogs", label: "Other Cost of Goods Sold" },
  ],
  expense: [
    { value: "operating_expense", label: "Operating Expense" },
    { value: "depreciation_expense", label: "Depreciation Expense (EBITDA Add-Back)" },
    { value: "interest_expense", label: "Interest Expense (EBITDA Add-Back)" },
    { value: "meals", label: "Business Meals (50% Deductible)" },
    { value: "nondeductible", label: "Non-Deductible Expense (0%)" },
  ],
};

function defaultSubTypeFor(accountType) {
  return SUBTYPE_OPTIONS_BY_TYPE[accountType]?.[0]?.value || "operating_expense";
}

const EMPTY_FORM = {
  code: "",
  name: "",
  accountType: "expense",
  subType: "operating_expense",
  scheduleCLine: "",
  deductiblePct: "100",
  description: "",
};

function AccountListFeedback({ loading, error, empty }) {
  if (error) return <ActionFeedback error>{error}</ActionFeedback>;
  if (loading) return <ActionFeedback>Loading Chart of Accounts...</ActionFeedback>;
  return empty ? <ActionFeedback>No accounts found.</ActionFeedback> : null;
}

export default function ChartOfAccountsTab({ onChanged }) {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");

  // Register drawer / panel state (paginated + date filterable)
  const [selectedAccount, setSelectedAccount] = useState(null);
  const [register, setRegister] = useState(null);
  const [registerLoading, setRegisterLoading] = useState(false);
  const [registerOffset, setRegisterOffset] = useState(0);
  const [registerFrom, setRegisterFrom] = useState("");
  const [registerTo, setRegisterTo] = useState("");

  // New account modal
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await getJson("/accounts?includeInactive=true");
      setAccounts(res.accounts || []);
    } catch (err) {
      setError(err.message || "Could not load Chart of Accounts.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  const fetchRegisterPage = async (acct, { offset = 0, from = registerFrom, to = registerTo } = {}) => {
    setSelectedAccount(acct);
    setRegisterOffset(offset);
    setRegisterLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ limit: String(REGISTER_PAGE_SIZE), offset: String(offset) });
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const res = await getJson(`/accounts/${acct.id}/register?${params.toString()}`);
      setRegister(res);
    } catch (err) {
      setError(err.message || "Could not load account register.");
    } finally {
      setRegisterLoading(false);
    }
  };

  const openRegister = (acct) => {
    setRegister(null);
    setRegisterFrom("");
    setRegisterTo("");
    fetchRegisterPage(acct, { offset: 0, from: "", to: "" });
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    setSaving(true);
    setSaveError("");
    try {
      await postJson("/accounts", {
        code: form.code.trim(),
        name: form.name.trim(),
        accountType: form.accountType,
        subType: form.subType || defaultSubTypeFor(form.accountType),
        scheduleCLine: form.scheduleCLine.trim() || null,
        deductiblePct: Number(form.deductiblePct),
        description: form.description.trim() || null,
      });
      setCreateOpen(false);
      setForm(EMPTY_FORM);
      await loadAccounts();
      onChanged?.();
    } catch (err) {
      setSaveError(err.message || "Could not create account.");
    } finally {
      setSaving(false);
    }
  };

  const q = search.trim().toLowerCase();
  const filtered = accounts.filter((a) => {
    if (typeFilter !== "all" && a.account_type !== typeFilter) return false;
    if (!q) return true;
    return `${a.code} ${a.name} ${a.sub_type} ${a.schedule_c_line || ""}`.toLowerCase().includes(q);
  });

  const grouped = ACCOUNT_TYPE_ORDER
    .map((type) => ({ type, items: filtered.filter((a) => a.account_type === type) }))
    .filter((g) => g.items.length > 0);

  return (
    <div className="space-y-4">
      <Card>
        <CardBody className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-3">
          <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-center gap-3 min-w-0">
            <Input
              aria-label="Filter accounts"
              placeholder="Filter code, name, or IRS line..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full sm:w-64"
            />
            <Select aria-label="Filter by account type" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="w-full sm:w-52">
              <option value="all">All Account Types</option>
              {ACCOUNT_TYPE_ORDER.map((t) => (
                <option key={t} value={t}>{ACCOUNT_TYPE_LABELS[t]}</option>
              ))}
            </Select>
          </div>
          <MobileCreateAction variant="primary" onClick={() => setCreateOpen(true)}>New Account</MobileCreateAction>
        </CardBody>
      </Card>

      <AccountListFeedback error={error} loading={loading} empty={grouped.length === 0} />

      {selectedAccount ? (
        <Card>
          <CardHeader className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>
              Account Register — {selectedAccount.code} {selectedAccount.name}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              {register ? (
                <Badge tone="strong">Closing Balance: {formatCents(register.closing_balance_cents)}</Badge>
              ) : null}
              <Button variant="secondary" size="sm" onClick={() => setSelectedAccount(null)}>Close Register</Button>
            </div>
          </CardHeader>
          <CardBody className="p-0">
            <div className="flex flex-col lg:flex-row lg:flex-wrap lg:items-end lg:justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-hover)] px-4 py-3 text-14">
              <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-end gap-2">
                <div>
                  <label className="block text-14 text-[var(--text-secondary)] mb-1" htmlFor="reg-from">From</label>
                  <Input id="reg-from" type="date" value={registerFrom} onChange={(e) => setRegisterFrom(e.target.value)} />
                </div>
                <div>
                  <label className="block text-14 text-[var(--text-secondary)] mb-1" htmlFor="reg-to">To</label>
                  <Input id="reg-to" type="date" value={registerTo} onChange={(e) => setRegisterTo(e.target.value)} />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={registerLoading}
                  onClick={() => fetchRegisterPage(selectedAccount, { offset: 0 })}
                >
                  Apply Dates
                </Button>
              </div>
              {register && Number(register.total) > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-full sm:w-auto text-[var(--text-secondary)]">
                    Showing {registerOffset + 1}–{Math.min(registerOffset + (register.transactions?.length || 0), register.total)} of {register.total}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={registerLoading || registerOffset <= 0}
                    onClick={() => fetchRegisterPage(selectedAccount, { offset: Math.max(0, registerOffset - REGISTER_PAGE_SIZE) })}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={registerLoading || registerOffset + REGISTER_PAGE_SIZE >= register.total}
                    onClick={() => fetchRegisterPage(selectedAccount, { offset: registerOffset + REGISTER_PAGE_SIZE })}
                  >
                    Next
                  </Button>
                </div>
              ) : null}
            </div>
            {registerLoading ? (
              <div className="p-6 text-14 text-[var(--text-tertiary)]">Loading register...</div>
            ) : (
              <Table layout="records">
                <THead>
                  <TR>
                    <TH>Date</TH>
                    <TH>JE #</TH>
                    <TH>Memo / Vendor</TH>
                    <TH>Status</TH>
                    <TH align="right">Debit</TH>
                    <TH align="right">Credit</TH>
                    <TH align="right">Balance</TH>
                  </TR>
                </THead>
                <TBody>
                  {!register?.transactions?.length ? (
                    <TR><TD colSpan={7} className="text-center text-[var(--text-tertiary)] py-6">No posted entries for this account yet.</TD></TR>
                  ) : register.transactions.map((t) => (
                    <TR key={t.id}>
                      <TD data-label="Date" className="whitespace-nowrap">{t.entry_date}</TD>
                      <TD data-label="Journal" className="font-mono text-[var(--text-secondary)] whitespace-nowrap">#{t.entry_number}</TD>
                      <TD>
                        <div className="text-[var(--text-primary)]">{t.memo}</div>
                        {t.vendor_name ? <div className="text-14 text-[var(--text-tertiary)]">{t.vendor_name}</div> : null}
                      </TD>
                      <TD data-label="Status">
                        {t.reconciled ? <Badge tone="strong">R</Badge> : t.cleared ? <Badge tone="neutral">C</Badge> : null}
                      </TD>
                      <TD data-label="Debit" align="right" nums className="font-mono whitespace-nowrap">{t.debit_cents ? formatCents(t.debit_cents) : ""}</TD>
                      <TD data-label="Credit" align="right" nums className="font-mono whitespace-nowrap">{t.credit_cents ? formatCents(t.credit_cents) : ""}</TD>
                      <TD data-label="Balance" align="right" nums className="font-mono font-medium whitespace-nowrap text-[var(--waves-navy)]">{formatCents(t.running_balance_cents)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      {!loading && (
        grouped.map(({ type, items }) => (
          <Card key={type}>
            <CardHeader>
              <CardTitle>{ACCOUNT_TYPE_LABELS[type]} ({items.length})</CardTitle>
            </CardHeader>
            <CardBody className="p-0">
              <Table layout="records">
                <THead>
                  <TR>
                    <TH>Code</TH>
                    <TH>Account Name</TH>
                    <TH>Schedule C</TH>
                    <TH align="right">Balance</TH>
                    <TH align="right">Actions</TH>
                  </TR>
                </THead>
                <TBody>
                  {items.map((a) => (
                    <TR key={a.id}>
                      <TD data-label="Code" className="font-mono text-[var(--text-secondary)] whitespace-nowrap">{a.code}</TD>
                      <TD>
                        <div className="font-medium text-[var(--text-primary)]">{a.name}</div>
                        {a.description ? <div className="text-14 text-[var(--text-tertiary)]">{a.description}</div> : null}
                      </TD>
                      <TD data-label="Schedule C" className="text-[var(--text-secondary)] whitespace-nowrap">
                        <span>{a.schedule_c_line ? `Line ${a.schedule_c_line}` : "—"}{a.deductible_pct < 100 ? ` (${a.deductible_pct}%)` : ""}</span>
                      </TD>
                      <TD data-label="Balance" align="right" nums className="font-mono font-medium whitespace-nowrap text-[var(--waves-navy)]">{formatCents(a.balance_cents)}</TD>
                      <TD align="right" className="whitespace-nowrap">
                        <Button variant="secondary" size="sm" onClick={() => openRegister(a)}>
                          View Register
                        </Button>
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </CardBody>
          </Card>
        ))
      )}

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} size="md" className="admin-shell-v2">
        <form onSubmit={handleCreate}>
          <DialogHeader>
            <DialogTitle>Add Account to Chart of Accounts</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {saveError ? <ActionFeedback error>{saveError}</ActionFeedback> : null}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-code">Account Code</label>
                <Input id="coa-code" required placeholder="e.g. 6420" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-type">Account Type</label>
                <Select
                  id="coa-type"
                  value={form.accountType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setForm({ ...form, accountType: nextType, subType: defaultSubTypeFor(nextType) });
                  }}
                >
                  {ACCOUNT_TYPE_ORDER.map((t) => <option key={t} value={t}>{ACCOUNT_TYPE_LABELS[t]}</option>)}
                </Select>
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-subtype">Account Subtype</label>
              <Select
                id="coa-subtype"
                value={form.subType}
                onChange={(e) => setForm({ ...form, subType: e.target.value })}
              >
                {(SUBTYPE_OPTIONS_BY_TYPE[form.accountType] || []).map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-name">Account Name</label>
              <Input id="coa-name" required placeholder="e.g. Storage Unit Rent" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-line">Schedule C Line (Optional)</label>
                <Input id="coa-line" placeholder="e.g. 20b" value={form.scheduleCLine} onChange={(e) => setForm({ ...form, scheduleCLine: e.target.value })} />
              </div>
              <div>
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-ded">Tax Deductible %</label>
                <Input id="coa-ded" type="number" min="0" max="100" value={form.deductiblePct} onChange={(e) => setForm({ ...form, deductiblePct: e.target.value })} />
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-desc">Description</label>
              <Input id="coa-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" loading={saving}>Create Account</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
