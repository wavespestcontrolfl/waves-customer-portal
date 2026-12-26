// admin-ui-standard: v1
import React, { useState } from "react";
import { ActionFeedback, Field, Input, Select } from "../../../components/ui";
import { etDateString } from "../../../lib/timezone";
import ActionSlider from "../../../components/admin/ActionSlider";
import AccountRegisterSheet from "./AccountRegisterSheet";
import StatementView, { StatementFeedback } from "./StatementView";
import { downloadCsv } from "./api";
import { STATEMENT_MODELS } from "./statementModels";
import { statementPeriods } from "./statementPeriods";
import useReport from "./useReport";
import { TaxReport } from "../tax/TaxIncome";

const POINT_IN_TIME = new Set(["balance-sheet", "trial-balance"]);

function reportQueryString(reportType, { from, to, basis }) {
  if (POINT_IN_TIME.has(reportType)) return `?asOf=${encodeURIComponent(to)}`;
  const range = `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  return reportType === "pnl" ? `${range}&basis=${encodeURIComponent(basis)}` : range;
}

function BasisField({ basis, onChange }) {
  return (
    <Field label="Basis">
      <Select value={basis} onChange={(e) => onChange(e.target.value)}>
        <option value="accrual">Accrual</option>
        <option value="cash">Cash</option>
        <option value="tax">Tax worksheet</option>
      </Select>
    </Field>
  );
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
      {reportType === "pnl" ? <BasisField basis={basis} onChange={onBasisChange} /> : null}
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

function hasDates(reportType, { from, to }) {
  return Boolean(to && (from || POINT_IN_TIME.has(reportType)));
}

// The income statement has a third basis, built from the tax records instead of the journal. One set of dates serves
// every statement and basis, so a change of basis compares the same days.
export default function ReportsTab({ reportType = "pnl", basis = "accrual", onBasisChange }) {
  const periods = statementPeriods(etDateString(new Date()));
  // A link straight to the tax worksheet opens on this month, as the Taxes screen did.
  const [period, setPeriod] = useState(basis === "tax" ? "this-month" : periods[0].key);
  const [customRange, setCustomRange] = useState({ from: "", to: "" });
  const range = periods.find((option) => option.key === period) || customRange;
  const ready = hasDates(reportType, range);

  const changePeriod = (next) => {
    if (next === "custom") setCustomRange({ from: range.from, to: range.to });
    setPeriod(next);
  };
  const controls = (
    <PeriodControls
      reportType={reportType}
      period={period}
      periods={periods}
      onPeriodChange={changePeriod}
      range={range}
      onRangeChange={setCustomRange}
      basis={basis}
      onBasisChange={onBasisChange}
    />
  );
  if (reportType === "pnl" && basis === "tax") {
    return (
      <TaxReport
        note="The tax worksheet adds up payments, expenses and the equipment list, not the journal, so its totals can differ from Accrual and Cash."
        query={ready ? `?period=custom&start_date=${range.from}&end_date=${range.to}` : null}
        period={`${range.from}-to-${range.to}`}
        controls={controls}
      />
    );
  }
  return <LedgerReport reportType={reportType} basis={basis} range={range} ready={ready} controls={controls} />;
}

function LedgerReport({ reportType, basis, range, ready, controls }) {
  const [exportError, setExportError] = useState("");
  const [account, setAccount] = useState(null);

  const query = reportQueryString(reportType, { ...range, basis });
  const { data, error, reload } = useReport(reportType, query, ready);
  // A register can show accrual entries only, so cash-basis figures have none that match them.
  const canOpenAccounts = !(reportType === "pnl" && basis === "cash");

  return (
    <div className="space-y-3">
      <div data-swipe-free className="grid grid-cols-2 items-end gap-3 md:flex md:flex-wrap">
        {controls}
        <ExportActions reportType={reportType} range={range} basis={basis} disabled={!ready} onError={setExportError} />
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
