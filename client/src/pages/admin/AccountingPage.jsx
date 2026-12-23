// admin-ui-standard: v1
import React, { useState, useEffect, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, BookOpen, Check } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import {
  ActionFeedback,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
  UiSurface,
} from "../../components/ui";
import { formatETDateOnly } from "../../lib/timezone";
import { getJson } from "./accounting/api";
import ReportsTab from "./accounting/ReportsTab";
import ChartOfAccountsTab from "./accounting/ChartOfAccountsTab";
import JournalEntriesTab from "./accounting/JournalEntriesTab";
import ReconcileTab from "./accounting/ReconcileTab";
import VendorsAndPeriodsTab from "./accounting/VendorsAndPeriodsTab";

const SECTIONS = [
  { key: "reports", label: "Statements" },
  { key: "coa", label: "Accounts" },
  { key: "journal", label: "Journal" },
  { key: "reconcile", label: "Reconcile" },
  { key: "close", label: "Close" },
];
const STATEMENTS = [
  { key: "pnl", label: "Income" },
  { key: "balance-sheet", label: "Balance" },
  { key: "cash-flow", label: "Cashflow" },
  { key: "sales-tax", label: "Tax" },
  { key: "trial-balance", label: "Trial" },
];
const BASES = new Set(["accrual", "cash", "tax"]);
const SECTION_PANELS = { coa: ChartOfAccountsTab, journal: JournalEntriesTab, reconcile: ReconcileTab, close: VendorsAndPeriodsTab };
const MONTH_PARAM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const knownKey = (items, key) => (items.some((item) => item.key === key) ? key : items[0].key);

function readLedgerQuery(params) {
  const month = params.get("month") || "";
  // The close packet used to be a statement, and alerts already sent link to it there.
  const tab = params.get("report") === "monthly-packet" ? "close" : params.get("tab");
  return {
    tab: knownKey(SECTIONS, tab),
    report: knownKey(STATEMENTS, params.get("report")),
    basis: BASES.has(params.get("basis")) ? params.get("basis") : "accrual",
    month: MONTH_PARAM_RE.test(month) ? month : null,
  };
}

function LedgerStatus({ overview }) {
  if (!overview.trial_balance_ok || !overview.balance_sheet_ok) {
    return (
      <p role="alert" className="m-0 flex items-center gap-1.5 pb-2 text-14 font-medium text-alert-fg">
        <AlertTriangle size={16} strokeWidth={1.9} aria-hidden className="shrink-0" />
        Out of balance. Check the trial balance.
      </p>
    );
  }
  const locked = overview.locked_through
    ? `locked through ${formatETDateOnly(`${overview.locked_through}-01`, { month: "long", year: "numeric" })}`
    : "no months locked";
  return (
    <p className="m-0 flex items-center gap-1.5 pb-2 text-14 text-[var(--text-secondary)]">
      <Check size={16} strokeWidth={1.9} aria-hidden className="shrink-0" />
      Balanced, {locked}
    </p>
  );
}

export default function AccountingPage() {
  const [params, setParams] = useSearchParams();
  const { tab, report, basis, month } = readLedgerQuery(params);
  const openView = (view) => setParams(month ? { ...view, month } : view);
  // Accrual is the plain address.
  const openStatement = (key, on) => openView({ tab: "reports", report: key, ...(on === "accrual" ? {} : { basis: on }) });
  const [status, setStatus] = useState(null);
  const [overview, setOverview] = useState(null);
  const [error, setError] = useState("");

  const loadOverview = useCallback(async () => {
    setError("");
    try {
      const data = await getJson("/overview");
      setOverview(data);
    } catch (err) {
      setOverview(null);
      setError(err.message || "Could not load accounting overview.");
    }
  }, []);

  useEffect(() => {
    if (status) return;
    let active = true;
    (async () => {
      try {
        const s = await getJson("/status");
        if (!active) return;
        setStatus({ enabled: Boolean(s.enabled) });
        if (s.enabled) await loadOverview();
      } catch (err) {
        if (!active) return;
        setStatus({ error: err.message || "Could not check accounting status." });
      }
    })();
    return () => { active = false; };
  }, [status, loadOverview]);

  if (!status) return <UiSurface role="status">Loading ledger...</UiSurface>;
  if (status.error) {
    return <UiSurface><ActionFeedback error onRetry={() => setStatus(null)}>{status.error}</ActionFeedback></UiSurface>;
  }
  if (!status.enabled) {
    return (
      <UiSurface className="max-w-4xl mx-auto">
        <Card>
          <CardHeader><CardTitle>Ledger is disabled</CardTitle></CardHeader>
          <CardBody className="text-14 text-[var(--text-secondary)]">
            An administrator can enable the ledger with <code>GATE_ACCOUNTING_GL=true</code>.
          </CardBody>
        </Card>
      </UiSurface>
    );
  }

  const Panel = SECTION_PANELS[tab];
  return (
    <UiSurface
      density="compact"
      className="max-w-7xl mx-auto [overflow-wrap:anywhere] [&_td]:[overflow-wrap:anywhere]
        [&_h3]:min-w-0 [&_h3]:text-[var(--waves-navy)] [&_.ui-records-table_td[data-label]::before]:text-[var(--text-secondary)]"
    ><MobileActionScope className="space-y-4">
      <AdminCommandHeader
        title="Ledger"
        icon={BookOpen}
        sticky={false}
        className="md:!mb-0 md:!pb-0"
        ariaLabel="Ledger sections"
        beforeSections={overview ? <LedgerStatus overview={overview} /> : null}
        sections={SECTIONS}
        activeKey={tab}
        onSectionChange={(key) => openView({ tab: key })}
        secondarySections={tab === "reports" ? STATEMENTS : []}
        secondaryAriaLabel="Statements"
        secondaryActiveKey={report}
        onSecondaryChange={(key) => openStatement(key, basis)}
      />
      {error ? <ActionFeedback error onRetry={loadOverview}>{error}</ActionFeedback> : null}
      {Panel ? <Panel onChanged={loadOverview} linkedMonth={month} /> : (
        <ReportsTab reportType={report} basis={basis} onBasisChange={(next) => openStatement(report, next)} />
      )}
    </MobileActionScope></UiSurface>
  );
}
