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
import StatementView from "./StatementView";
import { getJson, downloadCsv, formatCents, ACCOUNT_TYPE_LABELS } from "./api";
import { STATEMENT_MODELS } from "./statementModels";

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

const asOf = (date) => `As of ${formatETDateOnly(date)}`;

function SectionRow({ label }) {
  return (
    <TR className="bg-[var(--surface-hover)] hover:bg-[var(--surface-hover)]">
      <TD colSpan={2} className="font-medium text-[var(--waves-ocean)]">{label}</TD>
    </TR>
  );
}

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
      {loading && !activeData ? <ActionFeedback>Loading statement...</ActionFeedback> : null}
      {activeData && reportType === "trial-balance" ? <TrialBalanceView data={activeData} /> : null}
      {activeData && STATEMENT_MODELS[reportType] ? <StatementView key={reportType} model={STATEMENT_MODELS[reportType](activeData)} /> : null}
    </div>
  );
}
