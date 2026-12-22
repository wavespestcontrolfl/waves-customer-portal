// admin-ui-standard: v1
import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  ActionFeedback,
  Badge,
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
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import ActionSlider from "../../../components/admin/ActionSlider";
import { getJson, downloadCsv, formatCents, ACCOUNT_TYPE_LABELS } from "./api";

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

const fromTo = (from, to) => `${formatETDateOnly(from)} to ${formatETDateOnly(to)}`;
const monthName = (month) => formatETDateOnly(`${month}-01`, { month: "long", year: "numeric" });
const asOf = (date) => `As of ${formatETDateOnly(date)}`;

// One title, the dates under it, and the statement's own marks beside them.
function ReportHeader({ title, dates, children }) {
  return (
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <CardTitle>{title}</CardTitle>
        <div className="text-14 text-[var(--text-secondary)] u-nums">{dates}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </CardHeader>
  );
}

function MonthlyPacketView({ data }) {
  if (!data) return null;
  const exceptions = Array.isArray(data.exceptions) ? data.exceptions : [];
  return (
    <Card>
      <ReportHeader title={`Monthly close packet, ${monthName(data.month)}`} dates={fromTo(data.from, data.to)}>
        <Badge tone={exceptions.length ? "alert" : "strong"}>
          {exceptions.length ? `${exceptions.length} exception${exceptions.length === 1 ? "" : "s"}` : "Ready for close"}
        </Badge>
      </ReportHeader>
      <CardBody className="space-y-4">
        {exceptions.length > 0 ? (
          <div className="rounded-[12px] border border-warn-fg/25 bg-warn-bg p-3 text-14 text-warn-fg space-y-1">
            <div className="font-medium">Close exceptions</div>
            <ul className="list-disc pl-5 space-y-0.5">
              {exceptions.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </div>
        ) : null}
        <Table>
          <THead>
            <TR><TH>Close check</TH><TH align="right">Amount</TH></TR>
          </THead>
          <TBody>
            <MoneyRow label="Net income, accrual" amount={data.pnlAccrual?.totals?.net_income_cents || 0} grand />
            <MoneyRow label="Net income, cash" amount={data.pnlCash?.totals?.net_income_cents || 0} />
            <MoneyRow label="Ending Florida sales tax payable (2100)" amount={data.salesTax?.ending_payable_cents || 0} />
            <MoneyRow label={`Stripe clearing balance (${data.stripeClearing?.code || "1050"})`} amount={data.stripeClearing?.balanceCents || 0} />
            <TR>
              <TD className="text-[var(--text-primary)]">Unreviewed bank transactions</TD>
              <TD align="right" nums className="whitespace-nowrap text-[var(--text-primary)]">{data.unreviewedBankCount || 0}</TD>
            </TR>
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

// `side` adds the word debit or credit after the amount, as the account register does. The word
// has a slot of its own (kept when blank), so a column of amounts lines up on the decimal.
function MoneyRow({ label, code, amount, side, strong = false, grand = false, subtle = false }) {
  const rowClass = grand
    ? "bg-[var(--waves-ice)] hover:bg-[var(--waves-ice)] border-t border-[var(--waves-ice-border)]"
    : strong
      ? "bg-[var(--surface-hover)] border-t border-[var(--border-default)]"
      : undefined;
  const textClass = grand ? "font-medium text-[var(--waves-navy)]" : strong ? "font-medium" : "";
  return (
    <TR className={rowClass}>
      <TD className={subtle ? "text-[var(--text-secondary)]" : textClass}>
        {code ? <span className="u-nums text-[var(--text-secondary)] mr-2">{code}</span> : null}
        {label}
      </TD>
      <TD align="right" nums className={`whitespace-nowrap ${textClass}`}>
        {formatCents(amount)}
        {side === undefined ? null : <>{" "}<span className="inline-block w-11 text-left">{side}</span></>}
      </TD>
    </TR>
  );
}

function PnlView({ data }) {
  if (!data) return null;
  const { sections, totals } = data;
  return (
    <Card>
      <ReportHeader title={`Profit & loss, ${data.basis === "cash" ? "cash" : "accrual"} basis`} dates={fromTo(data.from, data.to)}>
        <Badge tone="neutral">Gross margin: {totals.gross_margin_pct}%</Badge>
        <Badge tone={totals.net_income_cents >= 0 ? "strong" : "alert"}>
          Net income: {formatCents(totals.net_income_cents)}
        </Badge>
      </ReportHeader>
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
            <MoneyRow label="Total revenue" amount={totals.revenue_cents} strong />

            <SectionRow label="Cost of goods sold" />
            {sections.cogs.map((r) => (
              <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />
            ))}
            <MoneyRow label="Total cost of goods sold" amount={totals.cogs_cents} strong />
            <MoneyRow label={`Gross profit (${totals.gross_margin_pct}%)`} amount={totals.gross_profit_cents} strong />

            <SectionRow label="Operating expenses" />
            {sections.expenses.map((r) => (
              <MoneyRow
                key={r.id}
                code={r.code}
                label={`${r.name}${r.schedule_c_line ? ` (line ${r.schedule_c_line})` : ""}${r.deductible_pct < 100 ? `, ${r.deductible_pct}% deductible` : ""}`}
                amount={r.amount_cents}
              />
            ))}
            <MoneyRow label="Total operating expenses" amount={totals.operating_expenses_cents} strong />
            <MoneyRow label="EBITDA (before interest and depreciation)" amount={totals.ebitda_cents} subtle />
            <MoneyRow label={`Net income (${totals.net_margin_pct}%)`} amount={totals.net_income_cents} grand />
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
      <ReportHeader title="Balance sheet" dates={asOf(data.as_of)}>
        <Badge tone={totals.balanced ? "strong" : "alert"}>
          {totals.balanced ? "Balanced: assets = liabilities + equity" : `Out of balance by ${formatCents(totals.discrepancy_cents)}`}
        </Badge>
      </ReportHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR>
              <TH>Account</TH>
              <TH align="right">Balance</TH>
            </TR>
          </THead>
          <TBody>
            <SectionRow label="Current assets" />
            {sections.current_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total current assets" amount={totals.current_assets_cents} strong />

            <SectionRow label="Fixed assets (net of accumulated depreciation)" />
            {sections.fixed_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total fixed assets (net)" amount={totals.fixed_assets_net_cents} strong />

            {sections.other_assets?.length ? (
              <>
                <SectionRow label="Other assets" />
                {sections.other_assets.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
                <MoneyRow
                  label="Total other assets"
                  amount={sections.other_assets.reduce((s, r) => s + r.amount_cents, 0)}
                  strong
                />
              </>
            ) : null}

            <MoneyRow label="Total assets" amount={totals.total_assets_cents} grand />

            <SectionRow label="Current liabilities" />
            {sections.current_liabilities.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total current liabilities" amount={totals.current_liabilities_cents} strong />

            <SectionRow label="Long-term liabilities" />
            {sections.long_term_liabilities.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Total liabilities" amount={totals.total_liabilities_cents} strong />

            <SectionRow label="Equity" />
            {sections.equity.map((r) => <MoneyRow key={r.id} code={r.code} label={r.name} amount={r.amount_cents} />)}
            <MoneyRow label="Current period net income" amount={totals.net_income_cents} />
            <MoneyRow label="Total equity" amount={totals.total_equity_cents} strong />
            <MoneyRow label="Total liabilities & equity" amount={totals.liabilities_and_equity_cents} grand />
          </TBody>
        </Table>
      </CardBody>
    </Card>
  );
}

// One line per account at every width: the amount carries the word debit or credit, and a
// heading row starts each account type. The two totals close the list.
function TrialBalanceView({ data }) {
  if (!data) return null;
  return (
    <Card>
      <ReportHeader title="Trial balance" dates={asOf(data.as_of)}>
        <Badge tone={data.balanced ? "strong" : "alert"}>
          {data.balanced ? "Balanced" : `Out of balance: ${formatCents(data.out_of_balance_cents)}`}
        </Badge>
      </ReportHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR>
              <TH>Account</TH>
              <TH align="right">Balance</TH>
            </TR>
          </THead>
          <TBody>
            {data.rows.length === 0 ? (
              <TR><TD colSpan={2} className="text-[var(--text-secondary)] text-center py-6">No posted activity as of {formatETDateOnly(data.as_of)}.</TD></TR>
            ) : data.rows.map((r, i) => (
              <React.Fragment key={r.id}>
                {r.account_type !== data.rows[i - 1]?.account_type ? <SectionRow label={ACCOUNT_TYPE_LABELS[r.account_type] || r.account_type} /> : null}
                <MoneyRow
                  code={r.code}
                  label={r.name}
                  amount={r.debit_balance_cents || r.credit_balance_cents || 0}
                  side={r.debit_balance_cents ? "debit" : r.credit_balance_cents ? "credit" : ""}
                />
              </React.Fragment>
            ))}
            <MoneyRow label="Total debits" amount={data.total_debit_cents} side="" strong />
            <MoneyRow label="Total credits" amount={data.total_credit_cents} side="" grand />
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
      <ReportHeader title="Statement of cash flows" dates={fromTo(data.from, data.to)}>
        <Badge tone={data.summary.reconciles_to_cash ? "strong" : "alert"}>
          {data.summary.reconciles_to_cash ? "Reconciles to cash" : `Cash variance: ${formatCents(data.summary.discrepancy_cents)}`}
        </Badge>
      </ReportHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR><TH>Cash flow category</TH><TH align="right">Amount</TH></TR>
          </THead>
          <TBody>
            <SectionRow label="Operating activities" />
            <MoneyRow label="Net income" amount={data.operating.net_income_cents} />
            <MoneyRow label="Non-cash depreciation add-back" amount={data.operating.depreciation_addback_cents} />
            {Boolean(data.operating.disposal_gain_loss_adjustment_cents) && (
              <MoneyRow label="Loss / (gain) on fixed asset disposals" amount={data.operating.disposal_gain_loss_adjustment_cents} />
            )}
            {Boolean(data.operating.owner_contributed_expense_adjustment_cents) && (
              <MoneyRow label="Non-cash owner-paid expenses" amount={data.operating.owner_contributed_expense_adjustment_cents} />
            )}
            {data.operating.working_capital.map((w) => (
              <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />
            ))}
            <MoneyRow label="Net cash provided by operating activities" amount={data.operating.total_cents} strong />

            <SectionRow label="Investing activities" />
            {data.investing.items.map((w) => <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />)}
            <MoneyRow label="Net cash used in investing activities" amount={data.investing.total_cents} strong />

            <SectionRow label="Financing activities" />
            {data.financing.items.map((w) => <MoneyRow key={w.code} code={w.code} label={w.name} amount={w.amount_cents} />)}
            <MoneyRow label="Net cash from financing activities" amount={data.financing.total_cents} strong />

            <MoneyRow label="Net change in cash" amount={data.summary.net_cash_change_cents} strong />
            <MoneyRow label="Beginning cash & clearing" amount={data.summary.beginning_cash_cents} />
            <MoneyRow label="Ending cash & clearing" amount={data.summary.ending_cash_cents} grand />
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
      <ReportHeader title="Florida sales tax liability (DR-15, accrual)" dates={fromTo(data.from, data.to)}>
        <Badge tone={data.ending_payable_cents > 0 ? "warn" : "strong"}>
          Ending payable: {formatCents(data.ending_payable_cents)}
        </Badge>
      </ReportHeader>
      <CardBody className="p-0">
        <Table>
          <THead>
            <TR><TH>Line</TH><TH align="right">Amount</TH></TR>
          </THead>
          <TBody>
            <MoneyRow label="Opening Florida sales tax payable (account 2100)" amount={data.opening_payable_cents} />
            <MoneyRow label="Sales tax accrued on taxable invoices" amount={data.tax_accrued_cents} />
            <MoneyRow label="Less: sales tax reversed on refunds" amount={-data.tax_reversed_on_refunds_cents} />
            <MoneyRow label="Net DR-15 tax due for the period" amount={data.net_tax_due_for_period_cents} strong />
            <MoneyRow label="Less: Florida DOR remittances paid" amount={-data.tax_remitted_cents} />
            <MoneyRow label="Ending sales tax payable" amount={data.ending_payable_cents} grand />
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
    reportType, basis, onBasisChange, month, onMonthChange,
    from, onFromChange, to, onToChange, isPointInTime, isPacket,
    loading, exporting, onExportCsv, onRefresh,
  } = props;
  return (
    <Card>
      <CardBody className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:flex-wrap lg:items-end gap-3">
        {reportType === "pnl" ? (
          <div className="min-w-0 lg:min-w-[160px]">
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-basis">Basis</label>
            <Select id="gl-report-basis" value={basis} onChange={(e) => onBasisChange(e.target.value)}>
              <option value="accrual">Accrual basis</option>
              <option value="cash">Cash basis</option>
            </Select>
          </div>
        ) : null}
        {isPacket ? (
          <div>
            <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-month">Month</label>
            <Input id="gl-report-month" type="month" value={month} onChange={(e) => onMonthChange(e.target.value)} />
          </div>
        ) : null}
        {!isPacket ? (
          // From and To share a phone row. From 640 px up they are two cells of the card's own layout.
          <div className={isPointInTime ? undefined : "grid grid-cols-2 gap-3 sm:contents"}>
            {!isPointInTime ? (
              <div className="min-w-0">
                <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-from">From</label>
                <Input id="gl-report-from" type="date" value={from} onChange={(e) => onFromChange(e.target.value)} />
              </div>
            ) : null}
            <div className="min-w-0">
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="gl-report-to">
                {isPointInTime ? "As of" : "To"}
              </label>
              <Input id="gl-report-to" type="date" value={to} onChange={(e) => onToChange(e.target.value)} />
            </div>
          </div>
        ) : null}
        <ActionSlider
          label="Statement actions"
          className="sm:col-span-2 lg:col-span-1 lg:ml-auto"
          actions={[
            !isPacket && { key: "export", label: "Export CSV", loading: exporting === reportType, disabled: loading || Boolean(exporting), onClick: () => onExportCsv(reportType) },
            // Every journal line behind the statement, for the same dates.
            !isPacket && { key: "detail", label: "Ledger CSV", loading: exporting === "journal-entries", disabled: loading || Boolean(exporting), onClick: () => onExportCsv("journal-entries") },
            { key: "refresh", label: "Refresh", loading, onClick: onRefresh },
          ]}
        />
      </CardBody>
    </Card>
  );
}

export default function ReportsTab({ reportType = "pnl", linkedMonth = null }) {
  const today = etDateString(new Date());
  const [basis, setBasis] = useState("accrual");
  const [month, setMonth] = useState(linkedMonth || defaultPacketMonth(today));
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [result, setResult] = useState({ key: null, reportType: null, data: null });
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState("");
  const [error, setError] = useState("");
  const requestSeqRef = useRef(0);
  useEffect(() => { if (linkedMonth) setMonth(linkedMonth); }, [linkedMonth]);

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
