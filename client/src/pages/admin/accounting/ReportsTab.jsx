// admin-ui-standard: v1
import React, { useState, useEffect, useCallback, useRef } from "react";
import { ActionFeedback, Field, Input, Select } from "../../../components/ui";
import { etDateString } from "../../../lib/timezone";
import ActionSlider from "../../../components/admin/ActionSlider";
import AccountRegisterSheet from "./AccountRegisterSheet";
import StatementView from "./StatementView";
import { getJson, downloadCsv } from "./api";
import { STATEMENT_MODELS } from "./statementModels";
import { previousMonth, statementPeriods } from "./statementPeriods";

const POINT_IN_TIME = new Set(["balance-sheet", "trial-balance"]);
const PACKET = "monthly-packet";

function reportQueryString(reportType, { from, to, basis, month }) {
  if (reportType === PACKET) return `?month=${encodeURIComponent(month)}`;
  if (POINT_IN_TIME.has(reportType)) return `?asOf=${encodeURIComponent(to)}`;
  const range = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  return reportType === "pnl" ? `${range}&basis=${encodeURIComponent(basis)}` : range;
}

function CustomDates({ range, pointInTime, onChange }) {
  return (
    <>
      {pointInTime ? null : (
        <Field label="From"><Input type="date" value={range.from} onChange={(e) => onChange({ ...range, from: e.target.value })} /></Field>
      )}
      <Field label={pointInTime ? "As of" : "To"}>
        <Input type="date" value={range.to} onChange={(e) => onChange({ ...range, to: e.target.value })} />
      </Field>
    </>
  );
}

function PeriodControls({ reportType, period, periods, onPeriodChange, range, onRangeChange, basis, onBasisChange }) {
  return (
    <>
      <Field label="Period" className={reportType === "pnl" ? undefined : "col-span-2"}>
        <Select value={period} onChange={(e) => onPeriodChange(e.target.value)}>
          {periods.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
          <option value="custom">Custom dates</option>
        </Select>
      </Field>
      {reportType === "pnl" ? (
        <Field label="Basis">
          <Select value={basis} onChange={(e) => onBasisChange(e.target.value)}>
            <option value="accrual">Accrual</option>
            <option value="cash">Cash</option>
          </Select>
        </Field>
      ) : null}
      {period === "custom" ? <CustomDates range={range} pointInTime={POINT_IN_TIME.has(reportType)} onChange={onRangeChange} /> : null}
    </>
  );
}

function ExportActions({ reportType, range, basis, disabled, onError }) {
  const [exporting, setExporting] = useState("");
  const exportCsv = async (type, query) => {
    setExporting(type);
    onError("");
    try {
      await downloadCsv(`/reports/${type}/export.csv${query}`, `waves-gl-${type}-${range.to}.csv`);
    } catch (err) {
      onError(err.message || "Could not export CSV.");
    } finally {
      setExporting("");
    }
  };
  const detailQuery = POINT_IN_TIME.has(reportType) ? `?to=${encodeURIComponent(range.to)}` : reportQueryString("journal-entries", range);
  const action = (label, type, query) => ({
    key: type, label, loading: exporting === type, disabled: disabled || Boolean(exporting), onClick: () => exportCsv(type, query),
  });
  return (
    <ActionSlider
      label="Statement actions"
      className="col-span-2 md:ml-auto"
      actions={[
        action("Export CSV", reportType, reportQueryString(reportType, { ...range, basis })),
        // Every journal line behind the statement, for the same dates.
        action("Ledger CSV", "journal-entries", detailQuery),
      ]}
    />
  );
}

// Loads one report for one query. A response that arrives after the query changed is dropped.
function useReport(reportType, query, ready) {
  const key = `${reportType}${query}`;
  const [result, setResult] = useState({ key: null });
  const requestRef = useRef(0);
  const load = useCallback(async () => {
    const request = ++requestRef.current;
    if (!ready) return;
    setResult({ key: null });
    let next;
    try {
      next = { key, data: await getJson(`/reports/${reportType}${query}`) };
    } catch (err) {
      next = { key, error: err.message || "Could not load statement." };
    }
    if (request === requestRef.current) setResult(next);
  }, [key, reportType, query, ready]);
  useEffect(() => {
    load();
    return () => { requestRef.current += 1; };
  }, [load]);
  return { ...(result.key === key ? result : {}), reload: load };
}

function StatementFeedback({ ready, data, error, onRetry }) {
  if (!ready) return <ActionFeedback>Choose the dates to see this statement.</ActionFeedback>;
  if (error) return <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>;
  return data ? null : <ActionFeedback>Loading statement...</ActionFeedback>;
}

function hasDates(reportType, { from, to, month }) {
  if (reportType === PACKET) return Boolean(month);
  return Boolean(to && (from || POINT_IN_TIME.has(reportType)));
}

export default function ReportsTab({ reportType = "pnl", linkedMonth = null }) {
  const today = etDateString(new Date());
  const periods = statementPeriods(today);
  const [period, setPeriod] = useState(periods[0].key);
  const [customRange, setCustomRange] = useState({ from: "", to: "" });
  const [basis, setBasis] = useState("accrual");
  const [month, setMonth] = useState(linkedMonth || previousMonth(today));
  const [exportError, setExportError] = useState("");
  const [account, setAccount] = useState(null);
  useEffect(() => { if (linkedMonth) setMonth(linkedMonth); }, [linkedMonth]);

  const range = periods.find((option) => option.key === period) || customRange;
  const ready = hasDates(reportType, { ...range, month });
  const query = reportQueryString(reportType, { ...range, basis, month });
  const { data, error, reload } = useReport(reportType, query, ready);
  // A register can show accrual entries only, so cash-basis figures have none that match them.
  const canOpenAccounts = !(reportType === "pnl" && basis === "cash");

  const changePeriod = (next) => {
    if (next === "custom") setCustomRange({ from: range.from, to: range.to });
    setPeriod(next);
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 items-end gap-3 md:flex md:flex-wrap">
        {reportType === PACKET ? (
          <Field label="Month" className="col-span-2"><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></Field>
        ) : (
          <>
            <PeriodControls
              reportType={reportType}
              period={period}
              periods={periods}
              onPeriodChange={changePeriod}
              range={range}
              onRangeChange={setCustomRange}
              basis={basis}
              onBasisChange={setBasis}
            />
            <ExportActions reportType={reportType} range={range} basis={basis} disabled={!ready} onError={setExportError} />
          </>
        )}
      </div>
      {exportError ? <ActionFeedback error>{exportError}</ActionFeedback> : null}
      <StatementFeedback ready={ready} data={data} error={error} onRetry={reload} />
      {data ? (
        <StatementView key={reportType} model={STATEMENT_MODELS[reportType](data)} onOpenAccount={canOpenAccounts ? setAccount : null} />
      ) : null}
      {account ? (
        <AccountRegisterSheet
          key={account.id}
          account={account}
          statement={reportType}
          initialFrom={POINT_IN_TIME.has(reportType) ? "" : range.from}
          initialTo={range.to}
          onClose={() => setAccount(null)}
        />
      ) : null}
    </div>
  );
}
