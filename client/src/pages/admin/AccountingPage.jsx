// admin-ui-standard: v1
import React from "react";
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
import useKeptRead from "../../hooks/useKeptRead";
import { PhoneListLoading } from "../../hooks/usePhoneListReturn";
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

const ANY_WIDTH = { anyWidth: true };
const readStatus = () => getJson("/status").then((status) => ({ enabled: Boolean(status.enabled) }));
const readOverview = () => getJson("/overview");
const STATUS_LINE = "m-0 flex items-center gap-1.5 pb-2 text-14";

// The line keeps its place while the books are checked. The answer from last time is never shown as this one.
function LedgerStatus({ read }) {
  const overview = read.value;
  if (!read.known || read.error) return <p className={`${STATUS_LINE} text-[var(--text-secondary)]`}>{read.error ? "Not checked" : "Checking the balance…"}</p>;
  if (!overview.trial_balance_ok || !overview.balance_sheet_ok) {
    return (
      <p role="alert" className={`${STATUS_LINE} font-medium text-alert-fg`}>
        <AlertTriangle size={16} strokeWidth={1.9} aria-hidden className="shrink-0" />
        Out of balance. Check the trial balance.
      </p>
    );
  }
  const locked = overview.locked_through
    ? `locked through ${formatETDateOnly(`${overview.locked_through}-01`, { month: "long", year: "numeric" })}`
    : "no months locked";
  return (
    <p className={`${STATUS_LINE} text-[var(--text-secondary)]`}>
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
  const gate = useKeptRead("ledger:status", readStatus, ANY_WIDTH);
  const on = gate.value?.enabled;
  const overview = useKeptRead("ledger:overview", readOverview, { ...ANY_WIDTH, enabled: on === true });

  if (gate.error && !gate.value) {
    return <UiSurface><ActionFeedback error onRetry={gate.reread}>{gate.error.message || "Could not check accounting status."}</ActionFeedback></UiSurface>;
  }
  if (on === false) {
    return (
      <UiSurface className="max-w-4xl mx-auto">
        <Card>
          <CardHeader><CardTitle>Ledger</CardTitle></CardHeader>
          <CardBody className="text-14 text-[var(--text-secondary)]">
            Turned off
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
      <AdminCommandHeader swipe
        title="Ledger"
        icon={BookOpen}
        sticky={false}
        className="md:!mb-0 md:!pb-0"
        ariaLabel="Ledger sections"
        beforeSections={<LedgerStatus read={overview} />}
        sections={SECTIONS}
        activeKey={tab}
        onSectionChange={(key) => openView({ tab: key })}
        secondarySections={tab === "reports" ? STATEMENTS : []}
        secondaryAriaLabel="Statements"
        secondaryActiveKey={report}
        onSecondaryChange={(key) => openStatement(key, basis)}
      />
      {overview.error ? <ActionFeedback error onRetry={overview.reread}>{overview.error.message || "Could not load accounting overview."}</ActionFeedback> : null}
      {!on && <PhoneListLoading>Loading the ledger…</PhoneListLoading>}
      {on && Panel && <Panel onChanged={overview.reread} linkedMonth={month} />}
      {on && !Panel && (
        <ReportsTab reportType={report} basis={basis} onBasisChange={(next) => openStatement(report, next)} />
      )}
    </MobileActionScope></UiSurface>
  );
}
