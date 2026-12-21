// admin-ui-standard: v1
import React, { useState, useEffect, useCallback } from "react";
import { BookOpen } from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
import {
  ActionFeedback,
  Badge,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
  Tabs,
  TabList,
  Tab,
  TabPanel,
  UiSurface,
} from "../../components/ui";
import { getJson, formatCents } from "./accounting/api";
import ReportsTab from "./accounting/ReportsTab";
import ChartOfAccountsTab from "./accounting/ChartOfAccountsTab";
import JournalEntriesTab from "./accounting/JournalEntriesTab";
import ReconcileTab from "./accounting/ReconcileTab";
import VendorsAndPeriodsTab from "./accounting/VendorsAndPeriodsTab";

const VALID_TABS = new Set(["reports", "coa", "journal", "reconcile", "close"]);
const VALID_REPORTS = new Set(["pnl", "balance-sheet", "trial-balance", "cash-flow", "sales-tax", "monthly-packet"]);
const MONTH_PARAM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function readInitialAccountingQuery() {
  if (typeof window === "undefined") return { tab: "reports", report: "pnl", month: null };
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab");
  const rawReport = params.get("report");
  const rawMonth = params.get("month");
  return {
    tab: VALID_TABS.has(rawTab) ? rawTab : "reports",
    report: VALID_REPORTS.has(rawReport) ? rawReport : "pnl",
    month: MONTH_PARAM_RE.test(rawMonth || "") ? rawMonth : null,
  };
}

function LedgerSummary({ overview }) {
  const balanced = overview.trial_balance_ok && overview.balance_sheet_ok;
  const kpis = [
    { label: "Cash & Clearing", value: formatCents(overview.cash_total_cents) },
    { label: "Accounts Receivable", value: formatCents(overview.accounts_receivable_cents) },
    { label: "Sales Tax Payable", value: formatCents(overview.sales_tax_payable_cents) },
    { label: "Unearned Revenue", value: formatCents(overview.unearned_revenue_cents) },
    { label: "YTD Net Income", value: formatCents(overview.ytd?.net_income_cents || 0) },
  ];

  return (
    <section aria-label="Ledger summary" className="overflow-hidden rounded-[14px] border border-[var(--waves-ice-border)] shadow-[var(--waves-shadow-panel)]">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--waves-ice)] px-4 py-2.5">
        <span className="text-14 font-medium text-[var(--waves-navy)]">
          {overview.as_of ? `As of ${overview.as_of}` : "Ledger summary"}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={balanced ? "accent" : "alert"}>{balanced ? "Books Balanced" : "Ledger Out of Balance"}</Badge>
          <Badge tone="neutral">{overview.locked_through ? `Locked through ${overview.locked_through}` : "No Locked Periods"}</Badge>
        </div>
      </div>
      <dl className="grid grid-cols-2 xl:grid-cols-5 gap-px bg-[var(--border-subtle)] m-0">
        {kpis.map(({ label, value }) => (
          <div key={label} className="min-w-0 bg-[var(--surface-primary)] px-3 py-2.5 last:col-span-2 xl:last:col-span-1">
            <dt className="text-14 text-[var(--text-secondary)]">{label}</dt>
            <dd className="m-0 mt-0.5 font-mono u-nums text-16 sm:text-18 font-medium text-[var(--waves-navy)]">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export default function AccountingPage() {
  const [initialQuery] = useState(readInitialAccountingQuery);
  const [status, setStatus] = useState(null);
  const [overview, setOverview] = useState(null);
  const [tab, setTab] = useState(initialQuery.tab);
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

  if (!status) return <UiSurface role="status">Loading General Ledger...</UiSurface>;
  if (status.error) {
    return <UiSurface><ActionFeedback error onRetry={() => setStatus(null)}>{status.error}</ActionFeedback></UiSurface>;
  }
  if (!status.enabled) {
    return (
      <UiSurface className="max-w-4xl mx-auto">
        <Card>
          <CardHeader><CardTitle>General Ledger is disabled</CardTitle></CardHeader>
          <CardBody className="text-14 text-[var(--text-secondary)]">
            An administrator can enable the ledger with <code>GATE_ACCOUNTING_GL=true</code>.
          </CardBody>
        </Card>
      </UiSurface>
    );
  }

  return (
    <UiSurface
      density="compact"
      className="max-w-7xl mx-auto [overflow-wrap:anywhere] [&_td]:[overflow-wrap:anywhere]
        [&_h3]:min-w-0 [&_h3]:text-[var(--waves-navy)] [&_.ui-records-table_td[data-label]::before]:text-[var(--text-secondary)]"
    ><MobileActionScope className="space-y-4">
      <AdminCommandHeader title="General Ledger" icon={BookOpen} sticky={false} className="max-md:sr-only md:!mb-0 md:!pb-0" />
      {error ? <ActionFeedback error onRetry={loadOverview}>{error}</ActionFeedback> : null}
      {overview ? <LedgerSummary overview={overview} /> : null}

      <Tabs variant="section" value={tab} onValueChange={setTab}>
        <TabList scrollable>
          <Tab value="reports">Financial Statements</Tab>
          <Tab value="coa">Chart of Accounts</Tab>
          <Tab value="journal">Journal Entries</Tab>
          <Tab value="reconcile">Reconcile</Tab>
          <Tab value="close">Vendors &amp; Close Books</Tab>
        </TabList>

        <TabPanel value="reports" className="pt-4">
          <ReportsTab initialReportType={initialQuery.report} initialMonth={initialQuery.month} />
        </TabPanel>
        <TabPanel value="coa" className="pt-4">
          <ChartOfAccountsTab onChanged={loadOverview} />
        </TabPanel>
        <TabPanel value="journal" className="pt-4">
          <JournalEntriesTab onChanged={loadOverview} />
        </TabPanel>
        <TabPanel value="reconcile" className="pt-4">
          <ReconcileTab onChanged={loadOverview} />
        </TabPanel>
        <TabPanel value="close" className="pt-4">
          <VendorsAndPeriodsTab onChanged={loadOverview} />
        </TabPanel>
      </Tabs>
    </MobileActionScope></UiSurface>
  );
}
