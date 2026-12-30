// admin-ui-standard: v1
// Net income from the tax records (GET /admin/tax/pnl). The Ledger shows it as the Tax basis of its
// income statement; Taxes shows it itself while the Ledger is off.
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Card, Field, Input, Select } from "../../../components/ui";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { adminFetch } from "../../../lib/adminFetch";
import { etDateString } from "../../../lib/timezone";
import { formatCents } from "../accounting/api";
import StatementView from "../accounting/StatementView";
import { taxIncome } from "../accounting/statementModels";
import { requestReason } from "../../../lib/requestReason";

const PERIODS = [
  ["mtd", "This month"],
  ["last_month", "Last month"],
  ["quarterly", "This quarter"],
  ["ytd", "Year to date"],
  ["last_year", "Last year"],
  ["custom", "Custom dates"],
];
const METHODS = [
  ["", "Not elected"],
  ["standard_mileage", "Standard mileage"],
  ["actual_expenses", "Actual vehicle expenses"],
];

async function readJson(path, options) {
  const response = await adminFetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(requestReason(body.error, response.status, options?.method));
  return body;
}

// null while Custom is missing a date: nothing is asked, and the statement on screen stays.
function periodQuery(period, { start, end }) {
  if (period !== "custom") return `?period=${period}`;
  return start && end ? `?period=custom&start_date=${start}&end_date=${end}` : null;
}

function useTaxPnl(query) {
  const [read, setRead] = useState({ loading: Boolean(query) });
  const readSeq = useRef(0);
  const load = useCallback(async () => {
    if (!query) return;
    const seq = ++readSeq.current;
    setRead({ loading: true });
    let next;
    try {
      next = { pnl: await readJson(`/admin/tax/pnl${query}`) };
    } catch (err) {
      next = { error: err.message };
    }
    if (seq === readSeq.current) setRead(next);
  }, [query]);
  useEffect(() => { load(); }, [load]);
  return { ...read, load };
}

function PeriodFields({ period, onPeriod, dates, onDates }) {
  return (
    <>
      <Field label="Period" className="col-span-2">
        <Select value={period} onChange={(e) => onPeriod(e.target.value)}>
          {PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
      {period === "custom" ? (
        <>
          <Field label="Start date"><Input type="date" value={dates.start} onChange={(e) => onDates({ ...dates, start: e.target.value })} /></Field>
          <Field label="End date"><Input type="date" value={dates.end} onChange={(e) => onDates({ ...dates, end: e.target.value })} /></Field>
        </>
      ) : null}
    </>
  );
}

function DownloadPnl({ query, period }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const download = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await adminFetch(`/admin/tax/export/pnl${query}`);
      // Never save an error page as a .csv a CPA might open.
      if (!response.ok) throw new Error(requestReason("", response.status));
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await response.blob());
      link.download = `waves-pnl-${period}-${etDateString()}.csv`;
      link.click();
    } catch (err) {
      setError(`Download failed: ${err.message}`);
    }
    setBusy(false);
  };
  return (
    <div className="col-span-2 space-y-2 md:ml-auto">
      <Button variant="primary" className="w-full md:w-auto" onClick={download} loading={busy} disabled={busy || !query}>Download</Button>
      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
    </div>
  );
}

// The vehicle method on record. It never changes these totals, which always hold actual costs.
function VehicleMethod({ vehicle, onSaved }) {
  const { ask, dialog } = useAdminDialogs();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mileage = Math.round(Number(vehicle.standardMileageComputed || 0) * 100);
  const save = async (value) => {
    const label = METHODS.find(([key]) => key === value)[1];
    setSaving(true);
    setError("");
    try {
      const yes = await ask(
        `Record your intended vehicle deduction method as "${label}"? This P&L always reports ACTUAL vehicle costs — the setting doesn't change the totals; if you choose standard mileage it just discloses the mileage figure to apply manually with your CPA (line 9 allows one method, not both).`,
        { confirmLabel: "Save method" },
      );
      if (yes) {
        await readJson("/admin/revenue/settings", { method: "PUT", body: JSON.stringify({ vehicleDeductionMethod: value || null }) });
        onSaved();
      }
    } catch (err) {
      setError(`Could not save election: ${err.message}`);
    }
    setSaving(false);
  };
  return (
    <Card className="space-y-3 p-4 text-14 text-[var(--text-secondary)]">
      {dialog}
      <Field label="Vehicle method">
        <Select data-swipe-free value={vehicle.method || ""} disabled={saving} onChange={(e) => save(e.target.value)}>
          {METHODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
      {vehicle.methodConflict ? <p role="alert" className="m-0 text-alert-fg">{vehicle.methodConflict.note}</p> : null}
      {mileage > 0 && !vehicle.methodConflict ? (
        <p className="m-0">
          This P&amp;L deducts actual vehicle costs. Standard mileage for the period would be {formatCents(mileage)}. It is not
          added here (Schedule&nbsp;C line 9 allows actual expenses OR mileage, not both). Apply it with your CPA in place of the
          actual vehicle costs only if you use the standard method.
        </p>
      ) : null}
    </Card>
  );
}

function TaxStatement({ pnl, onSaved }) {
  return (
    <>
      {/* Refunds and fees come from the synced payout records: while those lag, the figures are not final. */}
      {pnl.coverage?.note ? (
        <div className="text-14 text-alert-fg">
          {pnl.coverage.lastBalanceSyncAt ? "Refunds and card fees are not up to date." : "Refunds and card fees are missing."} Sync them in Banking.
        </div>
      ) : null}
      <StatementView model={taxIncome(pnl)} />
      {pnl.depreciationDisclosure?.note ? (
        <Card className="p-4 text-14 text-[var(--text-secondary)]">{pnl.depreciationDisclosure.note}</Card>
      ) : null}
      {pnl.vehicleDeduction ? <VehicleMethod vehicle={pnl.vehicleDeduction} onSaved={onSaved} /> : null}
    </>
  );
}

// Taxes shows this while the Ledger is off, with its own period list.
export default function TaxIncome() {
  const [period, setPeriod] = useState("mtd");
  // Custom opens on this year so far, like the Exports tab's date range.
  const [dates, setDates] = useState(() => ({ start: `${etDateString().slice(0, 4)}-01-01`, end: etDateString() }));
  return (
    <TaxReport
      query={periodQuery(period, dates)}
      period={period}
      controls={<PeriodFields period={period} onPeriod={setPeriod} dates={dates} onDates={setDates} />}
    />
  );
}

export function TaxReport({ query, period, controls, note }) {
  const { pnl, error, loading, load } = useTaxPnl(query);
  return (
    <div className="space-y-3">
      <div data-swipe-free className="grid grid-cols-2 items-end gap-3 md:flex md:flex-wrap">
        {controls}
        <DownloadPnl query={query} period={period} />
      </div>
      {note ? <p className="m-0 text-14 text-[var(--text-secondary)]">{note}</p> : null}
      {loading ? <ActionFeedback>Loading P&amp;L...</ActionFeedback> : null}
      {error ? <ActionFeedback error onRetry={load}>Could not load P&amp;L: {error}</ActionFeedback> : null}
      {pnl ? <TaxStatement pnl={pnl} onSaved={load} /> : null}
    </div>
  );
}
