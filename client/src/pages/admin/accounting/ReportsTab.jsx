import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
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
import { getJson, downloadCsv, formatCents } from "./api";

const REPORT_TYPES = [
  { value: "pnl", label: "Profit & Loss" },
  { value: "balance-sheet", label: "Balance Sheet" },
  { value: "trial-balance", label: "Trial Balance" },
  { value: "cash-flow", label: "Statement of Cash Flows" },
  { value: "sales-tax", label: "FL Sales Tax Liability (DR-15)" },
  { value: "monthly-packet", label: "Monthly Close Packet" },
];

function defaultPacketMonth(today) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  return `${prevY}-${String(prevM).padStart(2, "0")}`;
}

function reportQueryString(reportType, { from, to, basis, month }) {
  if (reportType === "monthly-packet") return `?month=${encodeURIComponent(month)}`;
  if (reportType === "balance-sheet" || reportType === "trial-balance") return `?asOf=${encodeURIComponent(to)}`;
  if (reportType === "pnl") return `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&basis=${encodeURIComponent(basis)}`;
  return `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
}

function SectionRow({ label }) {
  return (
    <TR className="bg-[var(--surface-hover)] hover:bg-[var(--surface-hover)]">
      <TD colSpan={2} className="font-medium text-[var(--waves-ocean)]">{label}</TD>
    </TR>
  );
}

function MonthlyPacketView({ data }) {
  if (!data) return null;
  const exceptions = Array.isArray(data.exceptions) ? data.exceptions : [];
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>
          Monthly Close Packet &mdash; {data.month} ({data.from} to {data.to})
        </CardTitle>
        <Badge tone={exceptions.length ? "alert" : "strong"}>
          {exceptions.length ? `${exceptions.length} Exception${exceptions.length === 1 ? "" : "s"}` : "Ready for Close"}
        </Badge>
      </CardHeader>
      <CardBody className="space-y-4">
        {exceptions.length > 0 ? (
          <div className="rounded-[12px] border border-warn-fg/25 bg-warn-bg p-3 text-14 text-warn-fg space-y-1">
            <div className="font-medium">Close Exceptions</div>
            <ul className="list-disc pl-5 space-y-0.5">
              {exceptions.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </div>
        ) : null}
        <Table>
          <THead>
            <TR><TH>Close Check / Statement</TH><TH align="right">Amount / Status</TH></TR>
          </THead>
          <TBody>
            <MoneyRow label="Accrual P&L Net Income" amount={data.pnlAccrual?.totals?.net_income_cents || 0} grand />
            <MoneyRow label="Cash P&L Net Income" amount={data.pnlCash?.totals?.net_income_cents || 0} />
            <MoneyRow label="FL DR-15 Ending Sales Tax Payable (2100)" amount={data.salesTax?.ending_payable_cents || 0} />
            <MoneyRow label={`Stripe Clearing (${data.stripeClearing?.code || "1050"}) Balance`} amount={data.stripeClearing?.balanceCents || 0} />
            <TR>
              <TD className="text-[var(--text-primary)]">Unreviewed Bank Transactions</TD>
              <TD align="right" nums className="font-mono whitespace-nowrap text-[var(--text-primary)]">{data.unreviewedBankCount || 0}</TD>
            </TR>
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

function MoneyRow({ label, code, amount, strong = false, grand = false, subtle = false }) {
  const rowClass = grand
    ? "bg-[var(--waves-ice)] hover:bg-[var(--waves-ice)] border-t border-[var(--waves-ice-border)]"
    : strong
      ? "bg-[var(--surface-hover)] border-t border-[var(--border-default)]"
      : undefined;
  const textClass = grand ? "font-medium text-[var(--waves-navy)]" : strong ? "font-medium" : "";
  return (
    <TR className={rowClass}>
      <TD className={subtle ? "text-[var(--text-secondary)]" : textClass}>
        {code ? <span className="font-mono text-[var(--text-tertiary)] mr-2">{code}</span> : null}
        {label}
      </TD>
      <TD align="right" nums className={`font-mono whitespace-nowrap ${textClass}`}>
        {formatCents(amount)}
      </TD>
    </TR>
  );
}

function PnlView({ data }) {
  if (!data) return null;
  const { sections, totals } = data;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>
          Profit &amp; Loss ({data.basis === "cash" ? "Cash Basis" : "Accrual Basis"}) — {data.from} to {data.to}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="neutral">Gross Margin: {totals.gross_margin_pct}%</Badge>
          <Badge tone={totals.net_income_cents >= 0 ? "strong" : "alert"}>
            Net Income: {formatCents(totals.net_income_cents)}
          </Badge>
        </div>
      </CardHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR>
              <TH>Account</TH>
              <TH align="right">Amount</TH>
            </TR>
          </THead>
          <TBody>
            <SectionRow label="Revenue" />
            {sections.revenue.map((r) => (
              <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />
            ))}
            <MoneyRow label="Total Revenue" amount={totals.revenue_cents} strong />

            <SectionRow label="Cost of Goods Sold" />
            {sections.cogs.map((r) => (
              <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />
            ))}
            <MoneyRow label="Total COGS" amount={totals.cogs_cents} strong />
            <MoneyRow label={`Gross Profit (${totals.gross_margin_pct}%)`} amount={totals.gross_profit_cents} strong />

            <SectionRow label="Operating Expenses" />
            {sections.expenses.map((r) => (
              <MoneyRow
                key={r.id}
                code={r.code}
                label={`${r.name}${r.schedule_c_line ? ` (Line ${r.schedule_c_line})` : ""}${r.deductible_pct < 100 ? ` — ${r.deductible_pct}% deductible` : ""}`}
                amount={r.amount_cents}
              />
            ))}
            <MoneyRow label="Total Operating Expenses" amount={totals.operating_expenses_cents} strong />
            <MoneyRow label="EBITDA (Before Interest & Depreciation)" amount={totals.ebitda_cents} subtle />
            <MoneyRow label={`Net Income (${totals.net_margin_pct}%)`} amount={totals.net_income_cents} grand />
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

function BalanceSheetView({ data }) {
  if (!data) return null;
  const { sections, totals } = data;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Balance Sheet — As of {data.as_of}</CardTitle>
        <Badge tone={totals.balanced ? "strong" : "alert"}>
          {totals.balanced ? "Balanced (Assets = Liabilities + Equity)" : `Out of balance by ${formatCents(totals.discrepancy_cents)}`}
        </Badge>
      </CardHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR>
              <TH>Account</TH>
              <TH align="right">Balance</TH>
            </TR>
          </THead>
          <TBody>
            <SectionRow label="Current Assets" />
            {sections.current_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total Current Assets" amount={totals.current_assets_cents} strong />

            <SectionRow label="Fixed Assets (Net of Accumulated Depreciation)" />
            {sections.fixed_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total Fixed Assets (Net)" amount={totals.fixed_assets_net_cents} strong />

            {sections.other_assets?.length ? (
              <>
                <SectionRow label="Other Assets" />
                {sections.other_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
                <MoneyRow
                  label="Total Other Assets"
                  amount={sections.other_assets.reduce((s, r) => s + r.amount_cents, 0)}
                  strong
                />
              </>
            ) : null}

            <MoneyRow label="TOTAL ASSETS" amount={totals.total_assets_cents} grand />

            <SectionRow label="Current Liabilities" />
            {sections.current_liabilities.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total Current Liabilities" amount={totals.current_liabilities_cents} strong />

            <SectionRow label="Long-Term Liabilities" />
            {sections.long_term_liabilities.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total Liabilities" amount={totals.total_liabilities_cents} strong />

            <SectionRow label="Equity" />
            {sections.equity.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Current Period Net Income" amount={totals.net_income_cents} />
            <MoneyRow label="Total Equity" amount={totals.total_equity_cents} strong />
            <MoneyRow label="TOTAL LIABILITIES & EQUITY" amount={totals.liabilities_and_equity_cents} grand />
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

function TrialBalanceView({ data }) {
  if (!data) return null;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Trial Balance — As of {data.as_of}</CardTitle>
        <Badge tone={data.balanced ? "strong" : "alert"}>
          {data.balanced ? "Balanced ($0.00 difference)" : `Out of balance: ${formatCents(data.out_of_balance_cents)}`}
        </Badge>
      </CardHeader>
      <CardBody className="p-0">
        <Table layout="records">
          <THead>
            <TR>
              <TH>Code</TH>
              <TH>Account</TH>
              <TH>Type</TH>
              <TH align="right">Debit</TH>
              <TH align="right">Credit</TH>
            </TR>
          </THead>
          <TBody>
            {data.rows.length === 0 ? (
              <TR><TD colSpan={5} className="text-[var(--text-tertiary)] text-center py-6">No posted activity as of {data.as_of}.</TD></TR>
            ) : data.rows.map((r) => (
              <TR key={r.id}>
                <TD data-label="Code" className="font-mono text-[var(--text-secondary)] whitespace-nowrap">{r.code}</TD>
                <TD className="text-[var(--text-primary)]">{r.name}</TD>
                <TD data-label="Type" className="capitalize text-[var(--text-secondary)]">{r.account_type}</TD>
                <TD data-label="Debit" align="right" nums className="font-mono whitespace-nowrap">{r.debit_balance_cents ? formatCents(r.debit_balance_cents) : ""}</TD>
                <TD data-label="Credit" align="right" nums className="font-mono whitespace-nowrap">{r.credit_balance_cents ? formatCents(r.credit_balance_cents) : ""}</TD>
              </TR>
            ))}
            <TR className="bg-[var(--waves-ice)] hover:bg-[var(--waves-ice)] border-t border-[var(--waves-ice-border)] font-medium text-[var(--waves-navy)]">
              <TD colSpan={3}>Totals</TD>
              <TD data-label="Debit" align="right" nums className="font-mono whitespace-nowrap">{formatCents(data.total_debit_cents)}</TD>
              <TD data-label="Credit" align="right" nums className="font-mono whitespace-nowrap">{formatCents(data.total_credit_cents)}</TD>
            </TR>
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

function CashFlowView({ data }) {
  if (!data) return null;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Statement of Cash Flows — {data.from} to {data.to}</CardTitle>
        <Badge tone={data.summary.reconciles_to_cash ? "strong" : "alert"}>
          {data.summary.reconciles_to_cash ? "Reconciles to Cash" : `Cash variance: ${formatCents(data.summary.discrepancy_cents)}`}
        </Badge>
      </CardHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR><TH>Cash Flow Category</TH><TH align="right">Amount</TH></TR>
          </THead>
          <TBody>
            <SectionRow label="Operating Activities" />
            <MoneyRow label="Net Income" amount={data.operating.net_income_cents} />
            <MoneyRow label="Non-Cash Depreciation Add-Back" amount={data.operating.depreciation_addback_cents} />
            {Boolean(data.operating.disposal_gain_loss_adjustment_cents) && (
              <MoneyRow label="Loss / (Gain) on Fixed Asset Disposals" amount={data.operating.disposal_gain_loss_adjustment_cents} />
            )}
            {Boolean(data.operating.owner_contributed_expense_adjustment_cents) && (
              <MoneyRow label="Non-Cash Owner-Paid Expenses" amount={data.operating.owner_contributed_expense_adjustment_cents} />
            )}
            {data.operating.working_capital.map((w) => (
              <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />
            ))}
            <MoneyRow label="Net Cash Provided by Operating Activities" amount={data.operating.total_cents} strong />

            <SectionRow label="Investing Activities" />
            {data.investing.items.map((w) => <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />)}
            <MoneyRow label="Net Cash Used in Investing Activities" amount={data.investing.total_cents} strong />

            <SectionRow label="Financing Activities" />
            {data.financing.items.map((w) => <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />)}
            <MoneyRow label="Net Cash from Financing Activities" amount={data.financing.total_cents} strong />

            <MoneyRow label="Net Change in Cash" amount={data.summary.net_cash_change_cents} strong />
            <MoneyRow label="Beginning Cash & Clearing" amount={data.summary.beginning_cash_cents} />
            <MoneyRow label="Ending Cash & Clearing" amount={data.summary.ending_cash_cents} grand />
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

function SalesTaxView({ data }) {
  if (!data) return null;
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Florida DR-15 Sales Tax Liability (Accrual) — {data.from} to {data.to}</CardTitle>
        <Badge tone={data.ending_payable_cents > 0 ? "warn" : "strong"}>
          Ending Payable: {formatCents(data.ending_payable_cents)}
        </Badge>
      </CardHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR><TH>Line</TH><TH align="right">Amount</TH></TR>
          </THead>
          <TBody>
            <MoneyRow label="Opening FL Sales Tax Payable (Account 2100)" amount={data.opening_payable_cents} />
            <MoneyRow label="Sales Tax Accrued on Taxable Invoices" amount={data.tax_accrued_cents} />
            <MoneyRow label="Less: Sales Tax Reversed on Refunds" amount={-data.tax_reversed_on_refunds_cents} />
            <MoneyRow label="Net Period DR-15 Tax Due" amount={data.net_tax_due_for_period_cents} strong />
            <MoneyRow label="Less: FL DOR Remittances Paid" amount={-data.tax_remitted_cents} />
            <MoneyRow label="Ending Sales Tax Payable" amount={data.ending_payable_cents} grand />
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

const REPORT_VIEWS = {
  pnl: PnlView,
  "balance-sheet": BalanceSheetView,
  "trial-balance": TrialBalanceView,
  "cash-flow": CashFlowView,
  "sales-tax": SalesTaxView,
  "monthly-packet": MonthlyPacketView,
};

function ReportBody({ reportType, activeData, loading }) {
  if (loading && !activeData) {
    return (
      <Card>
        <CardBody className="text-14 text-[var(--text-tertiary)] py-6">Loading financial statement...</CardBody>
      </Card>
    );
  }
  const View = REPORT_VIEWS[reportType];
  return View ? <View data={activeData} /> : null;
}

function ReportControlsCard(props) {
  const {
    reportType, onReportTypeChange, basis, onBasisChange, month, onMonthChange,
    from, onFromChange, to, onToChange, isPointInTime, isPacket,
    loading, exporting, onExportCsv, onRefresh,
  } = props;
  return (
    <Card>
      <CardBody className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-end gap-3">
        <div className="min-w-0 sm:col-span-2 lg:min-w-[220px] lg:flex-1">
          <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-type">Report</label>
          <Select id="gl-report-type" value={reportType} onChange={(e) => onReportTypeChange(e.target.value)}>
            {REPORT_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </Select>
        </div>
        {reportType === "pnl" ? (
          <div className="min-w-0 lg:min-w-[160px]">
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-basis">Basis</label>
            <Select id="gl-report-basis" value={basis} onChange={(e) => onBasisChange(e.target.value)}>
              <option value="accrual">Accrual Basis</option>
              <option value="cash">Cash Basis</option>
            </Select>
          </div>
        ) : null}
        {isPacket ? (
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-month">Month</label>
            <Input id="gl-report-month" type="month" value={month} onChange={(e) => onMonthChange(e.target.value)} />
          </div>
        ) : null}
        {!isPointInTime && !isPacket ? (
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-from">From</label>
            <Input id="gl-report-from" type="date" value={from} onChange={(e) => onFromChange(e.target.value)} />
          </div>
        ) : null}
        {!isPacket ? (
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-to">
              {isPointInTime ? "As of" : "To"}
            </label>
            <Input id="gl-report-to" type="date" value={to} onChange={(e) => onToChange(e.target.value)} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-1 lg:ml-auto">
          {!isPacket ? (
            <>
              <Button variant="secondary" onClick={() => onExportCsv(reportType)} loading={exporting === reportType} disabled={loading || Boolean(exporting)} className="flex-1 sm:flex-none">
                Export CSV
              </Button>
              <Button variant="secondary" onClick={() => onExportCsv("journal-entries")} loading={exporting === "journal-entries"} disabled={loading || Boolean(exporting)} className="flex-1 sm:flex-none">
                GL Detail CSV
              </Button>
            </>
          ) : null}
          <Button variant="primary" onClick={onRefresh} loading={loading} className="w-full sm:w-auto">Refresh</Button>
        </div>
      </CardBody>
    </Card>
  );
}

export default function ReportsTab({ initialReportType = "pnl", initialMonth = null } = {}) {
  const today = etDateString(new Date());
  const [reportType, setReportType] = useState(initialReportType || "pnl");
  const [basis, setBasis] = useState("accrual");
  const [month, setMonth] = useState(initialMonth || defaultPacketMonth(today));
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [result, setResult] = useState({ key: null, reportType: null, data: null });
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState("");
  const [error, setError] = useState("");
  const requestSeqRef = useRef(0);

  const isPointInTime = reportType === "balance-sheet" || reportType === "trial-balance";
  const isPacket = reportType === "monthly-packet";
  const requestKey = isPacket ? `${reportType}|${month}` : `${reportType}|${from}|${to}|${basis}`;

  const handleExportCsv = useCallback(async (targetType = reportType) => {
    setExporting(targetType);
    setError("");
    try {
      const qs = targetType === "journal-entries"
        ? (isPointInTime ? `?to=${encodeURIComponent(to)}` : `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
        : reportQueryString(targetType, { from, to, basis, month });
      await downloadCsv(`/reports/${targetType}/export.csv${qs}`, `waves-gl-${targetType}-${to}.csv`);
    } catch (err) {
      setError(err.message || "Could not export CSV.");
    } finally {
      setExporting("");
    }
  }, [reportType, isPointInTime, from, to, basis, month]);

  const loadReport = useCallback(async () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setLoading(true);
    setError("");
    try {
      const qs = reportQueryString(reportType, { from, to, basis, month });
      const res = await getJson(`/reports/${reportType}${qs}`);
      if (seq !== requestSeqRef.current) return;
      setResult({ key: requestKey, reportType, data: res });
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(err.message || "Could not load report.");
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [reportType, from, to, basis, month, requestKey]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  const activeData = result.reportType === reportType && result.key === requestKey ? result.data : null;

  return (
    <div className="space-y-4">
      <ReportControlsCard
        reportType={reportType}
        onReportTypeChange={setReportType}
        basis={basis}
        onBasisChange={setBasis}
        month={month}
        onMonthChange={setMonth}
        from={from}
        onFromChange={setFrom}
        to={to}
        onToChange={setTo}
        isPointInTime={isPointInTime}
        isPacket={isPacket}
        loading={loading}
        exporting={exporting}
        onExportCsv={handleExportCsv}
        onRefresh={loadReport}
      />

      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
      <ReportBody reportType={reportType} activeData={activeData} loading={loading} />
    </div>
  );
}
