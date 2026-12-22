// admin-ui-standard: v1
import React, { useState, useEffect, useCallback } from "react";
import {
  ActionFeedback,
  Button,
  Card,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input, SearchInput,
  Select,
} from "../../../components/ui";
import {
  getJson,
  postJson,
  formatCents,
  ACCOUNT_TYPE_LABELS,
  ACCOUNT_TYPE_ORDER,
} from "./api";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import AccountRegisterSheet from "./AccountRegisterSheet";
import { AccountRow, DisclosureRow } from "./LedgerRows";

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
    { value: "owner_draw", label: "Owner Draws (Contra)" },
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

// A subtype names its own deductible rate, so the rate box follows the subtype until it is retyped.
const DEDUCTIBLE_PCT_BY_SUBTYPE = { meals: "50", nondeductible: "0" };
const withSubType = (form, subType) => ({ ...form, subType, deductiblePct: DEDUCTIBLE_PCT_BY_SUBTYPE[subType] || "100" });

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
  if (loading) return <ActionFeedback>Loading accounts...</ActionFeedback>;
  return empty ? <ActionFeedback>No accounts found.</ActionFeedback> : null;
}

const DEBIT_NORMAL_TYPES = new Set(["asset", "cogs", "expense"]);
const ALL_TIME_TYPES = new Set(["revenue", "cogs", "expense"]);

// Signed in the direction of the section, as the statements do, so accounts such
// as Accumulated Depreciation subtract from their group.
function sectionCents(account) {
  const net = Number(account.debit_cents || 0) - Number(account.credit_cents || 0);
  return DEBIT_NORMAL_TYPES.has(account.account_type) ? net : -net;
}

function accountMeta(account) {
  return [
    account.code,
    account.schedule_c_line && `Schedule C line ${account.schedule_c_line}`,
    account.deductible_pct < 100 && `${account.deductible_pct}% deductible`,
    account.active === false && "Inactive",
  ].filter(Boolean).join(", ");
}

function matchesSearch(account, query) {
  const text = [account.code, account.name, account.sub_type, account.schedule_c_line, account.description, ACCOUNT_TYPE_LABELS[account.account_type]];
  return text.filter(Boolean).join(" ").toLowerCase().includes(query);
}

function AccountGroups({ accounts, query, showUnused, onOpenAccount }) {
  const [openTypes, setOpenTypes] = useState({ asset: true });
  return ACCOUNT_TYPE_ORDER.map((type) => {
    const all = accounts.filter((a) => a.account_type === type);
    const rows = all.filter((a) => (query ? matchesSearch(a, query) : showUnused || a.line_count !== 0));
    if (!rows.length) return null;
    return (
      <Card key={type} className="overflow-hidden">
        <DisclosureRow
          title={ACCOUNT_TYPE_LABELS[type]}
          meta={ALL_TIME_TYPES.has(type) ? "All time" : null}
          amount={query ? null : formatCents(all.reduce((sum, a) => sum + sectionCents(a), 0))}
          open={Boolean(query) || Boolean(openTypes[type])}
          onToggle={() => setOpenTypes((prev) => ({ ...prev, [type]: !prev[type] }))}
        >
          {rows.map((a) => (
            <AccountRow key={a.id} title={a.name} meta={accountMeta(a)} amount={formatCents(sectionCents(a))} onOpen={() => onOpenAccount(a)} />
          ))}
        </DisclosureRow>
      </Card>
    );
  });
}

export default function ChartOfAccountsTab({ onChanged }) {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [showUnused, setShowUnused] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState(null);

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

  const query = search.trim().toLowerCase();
  const unusedCount = accounts.filter((a) => a.line_count === 0).length;
  const empty = query ? !accounts.some((a) => matchesSearch(a, query)) : accounts.length === 0;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <SearchInput aria-label="Search accounts" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <MobileCreateAction onClick={() => { setSaveError(""); setCreateOpen(true); }}>New account</MobileCreateAction>
      </div>

      <AccountListFeedback error={error} loading={loading} empty={empty} />
      {loading ? null : (
        <AccountGroups accounts={accounts} query={query} showUnused={showUnused} onOpenAccount={setSelectedAccount} />
      )}
      {!loading && !query && unusedCount > 0 ? (
        <Button variant="ghost" className="w-full" onClick={() => setShowUnused((prev) => !prev)}>
          {showUnused ? "Hide accounts with no activity" : `Show ${unusedCount} with no activity`}
        </Button>
      ) : null}
      {selectedAccount ? (
        <AccountRegisterSheet key={selectedAccount.id} account={selectedAccount} onClose={() => setSelectedAccount(null)} />
      ) : null}

      <Dialog open={createOpen} onClose={() => { if (!saving) setCreateOpen(false); }} size="md" className="admin-shell-v2">
        <form onSubmit={handleCreate}>
          <DialogHeader>
            <DialogTitle>New account</DialogTitle>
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
                    setForm(withSubType({ ...form, accountType: nextType }, defaultSubTypeFor(nextType)));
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
                onChange={(e) => setForm(withSubType(form, e.target.value))}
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
                <Input id="coa-ded" type="number" min="0" max="100" required value={form.deductiblePct} onChange={(e) => setForm({ ...form, deductiblePct: e.target.value })} />
              </div>
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="coa-desc">Description</label>
              <Input id="coa-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button variant="primary" type="submit" loading={saving}>Create account</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
