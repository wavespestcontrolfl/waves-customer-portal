// admin-ui-standard: v1
import React, { useState, useEffect, useCallback, useRef } from "react";
import { swipeHold } from "../../../components/admin/PageSwipe";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Field,
  Input,
  Select,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
} from "../../../components/ui";
import { etParts, formatETDateOnly } from "../../../lib/timezone";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { requestReason } from "../../../lib/requestReason";

// Federal return: the year's inputs, the return the
// server computes from the books, the FreeTaxUSA entry sheet, the carryovers
// it hands to next year, and Mark filed, which freezes the answer.
// The numbers are the server's: this file only shows them. Same shared V2
// primitives and fetch idiom as LedgerInboxTab and SharedBillsPanel.

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const FIRST_YEAR = 2024;
const T = "/admin/tax";

// Same helper as LedgerInboxTab.jsx / TaxPage.jsx (not imported: circular).
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      let detail = "";
      try {
        detail = (await r.json())?.error || "";
      } catch {
        /* non-JSON error body */
      }
      throw new Error(requestReason(detail, r.status, options.method));
    }
    return r.json();
  });
}

const post = (path, body) => adminFetch(path, { method: "POST", body: JSON.stringify(body) });
const put = (path, body) => adminFetch(path, { method: "PUT", body: JSON.stringify(body) });

function money(n) {
  const v = Number(n) || 0;
  const txt = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 ? `-$${txt}` : `$${txt}`;
}

const FILING = [["single", "Single"], ["mfj", "Married filing jointly"], ["hoh", "Head of household"]];
const CARRY = [
  ["nol", "nol_in", "Net operating loss carried in"],
  ["qbi_loss", "qbi_loss_in", "QBI loss carried in"],
  ["sec179", "sec179_carry_in", "Section 179 carried in"],
  ["home_office", "home_office_carry_in", "Home office carried in"],
];
const ADJUSTMENTS = [
  ["outside_gross_receipts", "Outside gross receipts (Line 1)"],
  ["outside_processing_fees", "Outside processing fees (Line 10)"],
  ["other_schedule_c_income", "Other business income (Line 6)"],
  ["startup_amortization", "Start-up amortization (Other expenses)"],
  ["prior_macrs_other", "Prior-year MACRS not in Equipment (Line 13)"],
];

// "2026-04-10" -> "Apr 10, 2026"
const readableDate = (value) => formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" }) || String(value || "");

function formFrom(row) {
  const amount = (v) => (Number(v) ? String(Number(v)) : "");
  // a carry-in of NULL is the default (an empty box); a stored 0 stays "0"
  const carry = (v) => (v == null ? "" : String(Number(v)));
  return {
    filing_status: row.filing_status || "single",
    other_income: amount(row.other_income),
    estimates_paid: amount(row.estimates_paid),
    outside_gross_receipts: amount(row.outside_gross_receipts),
    outside_processing_fees: amount(row.outside_processing_fees),
    other_schedule_c_income: amount(row.other_schedule_c_income),
    startup_amortization: amount(row.startup_amortization),
    prior_macrs_other: amount(row.prior_macrs_other),
    nol_in: carry(row.nol_in),
    qbi_loss_in: carry(row.qbi_loss_in),
    sec179_carry_in: carry(row.sec179_carry_in),
    home_office_carry_in: carry(row.home_office_carry_in),
    notes: row.notes || "",
  };
}

// An empty carry-in box goes up as null (use the default); a typed 0 is kept.
function bodyFrom(form) {
  const num = (v) => (v.trim() === "" ? "0" : v.trim());
  const carry = (v) => (v.trim() === "" ? null : v.trim());
  return {
    filing_status: form.filing_status,
    other_income: num(form.other_income),
    estimates_paid: num(form.estimates_paid),
    outside_gross_receipts: num(form.outside_gross_receipts),
    outside_processing_fees: num(form.outside_processing_fees),
    other_schedule_c_income: num(form.other_schedule_c_income),
    startup_amortization: num(form.startup_amortization),
    prior_macrs_other: num(form.prior_macrs_other),
    nol_in: carry(form.nol_in),
    qbi_loss_in: carry(form.qbi_loss_in),
    sec179_carry_in: carry(form.sec179_carry_in),
    home_office_carry_in: carry(form.home_office_carry_in),
    notes: form.notes,
  };
}

function defaultText(c) {
  return c.default_source === "prior_year"
    ? `${money(c.default_value)} from the ${c.default_from_year} filed return`
    : "$0.00";
}

function sourceText(c) {
  if (!c || (c.source !== "entered" && c.default_source !== "prior_year")) return ""; // the empty box already shows Default $0.00
  if (c.source === "entered") return `Your number. Clear the box to use the default: ${defaultText(c)}.`;
  return `Default: ${defaultText(c)}.`;
}

function Row({ label, value, strong, testId }) {
  return (
    <TR>
      <TD className={strong ? "font-semibold" : ""}>{label}</TD>
      <TD className={`text-right whitespace-nowrap ${strong ? "font-semibold" : ""}`} data-testid={testId}>{value}</TD>
    </TR>
  );
}

function Lines({ ret }) {
  const rows = [
    ["Self-employment tax (Schedule SE)", ret.se_tax],
    ["Half of self-employment tax (deduction)", -ret.half_se_deduction],
    ["Net operating loss deduction (Schedule 1 line 8a)", -ret.nol_used],
    ["Adjusted gross income", ret.agi, true],
    [`Standard deduction (${ret.filing_status})`, -ret.standard_deduction],
    ["Qualified business income deduction", -ret.qbi_deduction],
    ["Taxable income", ret.taxable_income, true],
    ["Income tax", ret.income_tax],
  ];
  if (ret.additional_medicare_tax) rows.push(["Additional Medicare Tax", ret.additional_medicare_tax]);
  return (
    <Table>
      <THead>
        <TR>
          <TH>Line</TH>
          <TH className="text-right">Amount</TH>
        </TR>
      </THead>
      <TBody>
        {ret.schedule_c.filter((l) => l.line === "31" || Number(l.amount) !== 0).map((l, i) => (
          <Row key={`c${l.line}-${i}`} label={`Schedule C line ${l.line}: ${l.label}`} value={money(l.amount)} strong={l.line === "31"} />
        ))}
        {rows.filter(([, v, strong]) => strong || Number(v) !== 0).map(([label, v, strong]) => <Row key={label} label={label} value={money(v)} strong={strong} />)}
        <Row label="Total tax (income tax + self-employment tax)" value={money(ret.total_tax)} strong testId="total-tax" />
        {Number(ret.estimates_paid) !== 0 && <Row label="Estimated payments made" value={money(-ret.estimates_paid)} />}
        <Row label={ret.owed < 0 ? "Refund" : "Balance due"} value={money(Math.abs(ret.owed))} strong testId="owed" />
      </TBody>
    </Table>
  );
}

function Carryouts({ ret }) {
  const co = ret.carry_out;
  const carried = [["Net operating loss", co.nol], ["QBI loss", co.qbi_loss], ["Section 179", co.sec179], ["Home office", co.home_office]]
    .filter(([, amount]) => Number(amount) !== 0);
  if (!carried.length) return null;
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="carry-out">
      <strong>Carried to {ret.year + 1}</strong>
      {carried.map(([label, amount]) => <div key={label}>{label}: {money(amount)}</div>)}
    </div>
  );
}

function Planning({ ret }) {
  const r = ret.reserve;
  return (
    <div className="flex flex-col gap-1 text-sm">
      <strong>Looking ahead</strong>
      <div>{ret.estimates.note}</div>
      {r.amount > 0 && (
        <div>
          Balance on this return: {money(r.amount)}. Set aside about {money(r.monthly)} a month ({r.basis}).
        </div>
      )}
    </div>
  );
}

function formatEntrySheetText(sheet) {
  const lines = [`=== ${sheet.tax_year} FreeTaxUSA Entry Sheet (${sheet.filing_status}) ===`, "", "Schedule C:"];
  for (const l of sheet.schedule_c.lines) {
    lines.push(`  Line ${l.line} (${l.label}): ${money(l.amount)}`);
  }
  if (sheet.schedule_c.outside_gross_receipts > 0) {
    lines.push(`  Note: Line 1 = ${money(sheet.schedule_c.books_gross_receipts)} portal + ${money(sheet.schedule_c.outside_gross_receipts)} outside sales`);
  }
  if (sheet.form_8829) {
    const h = sheet.form_8829;
    lines.push("", `Form 8829 Home Office (${h.method}):`);
    if (h.method === "actual") {
      lines.push(`  Area: ${h.sq_ft} / ${h.home_sq_ft} sq ft (${h.business_pct}%) · ${h.months} months`);
      lines.push(`  Indirect totals: Rent ${money(h.rent)}, Utilities ${money(h.utilities)}, Insurance ${money(h.insurance)}, Other ${money(h.other)}`);
    }
    lines.push(`  Current year: ${money(h.current_year_full)} · Carry-in: ${money(h.carry_in)} · Allowed: ${money(h.allowed)} · Carry-out: ${money(h.carry_out)}`);
  }
  const d = sheet.form_4562;
  const otherLine = d.startup_amortization_line || sheet.other_expenses_line || (sheet.tax_year >= 2025 ? "27b" : "27a");
  lines.push("", "Form 4562 Depreciation & Section 179:");
  lines.push(`  Regular depreciation: ${money(d.regular_depreciation_total)} (equipment ${money(d.equipment_regular_depreciation)} + prior MACRS ${money(d.prior_macrs_other)})`);
  lines.push(`  Section 179: Elected ${money(d.sec179_elected)} · Carry-in ${money(d.sec179_carry_in)} · Allowed ${money(d.sec179_allowed)} · Carry-out ${money(d.sec179_carry_out)}`);
  if (d.startup_amortization > 0) lines.push(`  Start-up amortization (IRC 195 / Line ${otherLine}): ${money(d.startup_amortization)}`);
  const f = sheet.form_1040;
  lines.push("", "Form 1040 / Schedule SE:");
  lines.push(`  Schedule C Net Profit: ${money(f.schedule_c_net_profit)} · Other income: ${money(f.other_income)}`);
  lines.push(`  Half SE deduction: ${money(f.half_se_deduction)} · NOL deduction: ${money(f.nol_deduction)} · AGI: ${money(f.agi)}`);
  lines.push(`  Standard deduction: ${money(f.standard_deduction)} · QBI deduction: ${money(f.qbi_deduction)} · Taxable income: ${money(f.taxable_income)}`);
  lines.push(`  Income tax: ${money(f.income_tax)} · SE tax: ${money(f.se_tax)} · Total tax: ${money(f.total_tax)}`);
  lines.push(`  Estimates paid: ${money(f.estimates_paid)} · Balance due: ${money(f.balance_due)} · Refund: ${money(f.refund)}`);
  const c = sheet.carryovers_out;
  lines.push("", `Carryovers to ${sheet.tax_year + 1}:`);
  lines.push(`  NOL: ${money(c.nol)} · QBI loss: ${money(c.qbi_loss)} · Sec 179: ${money(c.sec179)} · Home office: ${money(c.home_office)}`);
  return lines.join("\n");
}

function EntrySheetCard({ sheet }) {
  const [copied, setCopied] = useState(false);
  const copySheet = async () => {
    try {
      await navigator.clipboard.writeText(formatEntrySheetText(sheet));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable in headless environments */
    }
  };
  const h = sheet.form_8829;
  const d = sheet.form_4562;
  const otherLine = d.startup_amortization_line || sheet.other_expenses_line || (sheet.tax_year >= 2025 ? "27b" : "27a");
  return (
    <Card>
      <CardBody className="flex flex-col gap-3 min-w-0" data-testid="entry-sheet">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="flex-1 min-w-[200px]">{sheet.tax_year} FreeTaxUSA entry sheet</strong>
          <Button size="sm" onClick={copySheet}>{copied ? "Copied" : "Copy entry sheet"}</Button>
          <Button size="sm" onClick={() => window.print()}>Print</Button>
        </div>
        <Table>
          <THead>
            <TR>
              <TH>Schedule C line</TH>
              <TH className="text-right">Amount</TH>
            </TR>
          </THead>
          <TBody>
            {sheet.schedule_c.lines.map((l, i) => (
              <Row key={`es-${l.line}-${i}`} label={`Line ${l.line}: ${l.label}`} value={money(l.amount)} strong={["7", "28", "29", "31"].includes(l.line)} />
            ))}
          </TBody>
        </Table>
        {sheet.schedule_c.outside_gross_receipts > 0 && (
          <div className="text-sm text-ink-secondary">
            Line 1 breakdown: {money(sheet.schedule_c.books_gross_receipts)} portal books + {money(sheet.schedule_c.outside_gross_receipts)} outside gross receipts.
          </div>
        )}
        {h && (
          <div className="flex flex-col gap-1 text-sm">
            <strong>Form 8829 Home Office ({h.method})</strong>
            {h.method === "actual" && (
              <div>
                Office {h.sq_ft} sq ft / Home {h.home_sq_ft} sq ft ({h.business_pct}%) · Rent {money(h.rent)} · Utilities {money(h.utilities)} · Insurance {money(h.insurance)} · Other {money(h.other)}
              </div>
            )}
            <div>
              Current year {money(h.current_year_full)} · Carry-in {money(h.carry_in)} · Allowed {money(h.allowed)} · Carry-out {money(h.carry_out)}
            </div>
          </div>
        )}
        <div className="flex flex-col gap-1 text-sm">
          <strong>Form 4562 Depreciation &amp; Section 179</strong>
          <div>
            Regular depreciation {money(d.regular_depreciation_total)} (equipment register {money(d.equipment_regular_depreciation)} + prior-year MACRS {money(d.prior_macrs_other)})
          </div>
          <div>
            Section 179: Elected {money(d.sec179_elected)} · Carry-in {money(d.sec179_carry_in)} · Allowed {money(d.sec179_allowed)} · Carry-out {money(d.sec179_carry_out)}
          </div>
          {d.startup_amortization > 0 && (
            <div>Start-up amortization (IRC 195, included in Line {otherLine}): {money(d.startup_amortization)}</div>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

function YearForm({ detail, disabled, busy, onSave, onDirty }) {
  const [form, setForm] = useState(() => formFrom(detail.row));
  useEffect(() => { setForm(formFrom(detail.row)); }, [detail]);
  // dirty = what would be saved differs from what is saved (a reverted edit is clean)
  const dirty = JSON.stringify(bodyFrom(form)) !== JSON.stringify(bodyFrom(formFrom(detail.row)));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = (e) => { e.preventDefault(); onSave(bodyFrom(form)); };
  return (
    <form data-swipe-free {...swipeHold(dirty)} onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-start gap-2">
        <Field label="Filing status" className="flex-1 min-w-[180px]">
          <Select value={form.filing_status} disabled={disabled} onChange={set("filing_status")}>
            {FILING.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Other income (wages, interest)" className="flex-1 min-w-[180px]">
          <Input inputMode="decimal" disabled={disabled} value={form.other_income} onChange={set("other_income")} />
        </Field>
        <Field label="Estimated payments made" className="flex-1 min-w-[180px]">
          <Input inputMode="decimal" disabled={disabled} value={form.estimates_paid} onChange={set("estimates_paid")} />
        </Field>
      </div>
      <strong className="pt-2">Outside sales &amp; filing adjustments (optional)</strong>
      <div className="flex flex-wrap items-start gap-2">
        {ADJUSTMENTS.map(([col, label]) => (
          <Field key={col} label={label} className="flex-1 min-w-[200px]">
            <Input inputMode="decimal" disabled={disabled} value={form[col]} onChange={set(col)} />
          </Field>
        ))}
      </div>
      <strong className="pt-2">Carried in from {detail.year - 1}</strong>
      {CARRY.map(([key, col, label]) => (
        <div key={key} className="flex flex-col gap-1">
          <Field label={label}>
            <Input placeholder={`Default ${money(detail.carry_in[key]?.default_value)}`} inputMode="decimal" disabled={disabled} value={form[col]} onChange={set(col)} />
          </Field>
          {sourceText(detail.carry_in[key]) && <div className="text-sm text-ink-secondary" data-testid={`source-${key}`}>{sourceText(detail.carry_in[key])}</div>}
        </div>
      ))}
      <Field label="Year notes">
        <Input disabled={disabled} value={form.notes} onChange={set("notes")} />
      </Field>
      <div>
        <Button type="submit" variant="primary" disabled={disabled || busy}>Save year</Button>
      </div>
    </form>
  );
}

export default function ReturnTab() {
  const thisYear = etParts().year;
  const [year, setYear] = useState(thisYear);
  const [detail, setDetail] = useState(null);
  const [ret, setRet] = useState(null);
  const [retError, setRetError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // unsaved edits in the year form: the return on screen is not for them
  const [dirty, setDirty] = useState(false);
  // only the newest year's answers may land: a slow answer for a year the
  // owner already left must not fill the screen under the new year
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    setDirty(false);
    setDetail(null);
    setRet(null);
    setRetError("");
    setError("");
    adminFetch(`${T}/tax-years/${year}`)
      .then((d) => { if (mine === seq.current) setDetail(d); })
      .catch((e) => { if (mine === seq.current) setError(e.message); });
    adminFetch(`${T}/tax-years/${year}/return`)
      .then((d) => { if (mine === seq.current) setRet(d); })
      .catch((e) => { if (mine === seq.current) setRetError(e.message); });
  }, [year]);
  useEffect(() => { load(); }, [load]);

  const run = async (fn) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  // Unmarking deletes the saved copy of the filed return and its filed date,
  // and next year's default carry-ins are read from that copy: ask first.
  const { ask, dialog } = useAdminDialogs(year);
  const unmark = async () => {
    const yes = await ask(`Unmark ${year} as filed? The saved copy of the filed return and its filed date are removed. The ${year + 1} default carry-ins come from that copy and can change.`, { confirmLabel: "Unmark filed" });
    if (yes) run(() => post(`${T}/tax-years/${year}/unfile`, {}));
  };

  const filed = detail?.row?.status === "filed";
  const years = [];
  for (let y = thisYear; y >= FIRST_YEAR; y -= 1) years.push(y);

  return (
    <div className="flex flex-col gap-4 min-w-0">
      <Card>
        <CardBody className="flex flex-col gap-3 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="flex-1 min-w-[160px]">Federal return</strong>
            <Select data-swipe-free aria-label="Tax year" className="sm:w-32" value={String(year)} disabled={busy} onChange={(e) => setYear(Number(e.target.value))}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </Select>
            {filed && <Badge tone="strong">Filed {readableDate(detail.row.filed_on)}</Badge>}
          </div>
          <div className="text-sm text-ink-secondary">Review it with your tax preparer before you file.</div>
          {detail && (
            <YearForm detail={detail} disabled={filed} busy={busy} onSave={(body) => run(() => put(`${T}/tax-years/${year}`, body))} onDirty={setDirty} />
          )}
          {error && <ActionFeedback error>{error}</ActionFeedback>}
        </CardBody>
      </Card>

      <Card>
        <CardBody className="flex flex-col gap-3 min-w-0">
          <strong>{year} return</strong>
          {retError && <ActionFeedback error>{retError}</ActionFeedback>}
          {!ret && !retError && <div className="text-sm text-ink-secondary">Loading the return…</div>}
          {ret && (
            <>
              <Lines ret={ret} />
              <Carryouts ret={ret} />
              <Planning ret={ret} />
              {ret.warnings.length > 0 && (
                <div className="flex flex-col gap-1 text-sm" data-testid="warnings">
                  <strong>Check these</strong>
                  {ret.warnings.map((w) => <div key={w.code + w.message}>{w.message}</div>)}
                </div>
              )}
              {/* on a phone the line about what the button does reads before the button */}
              <div className="flex flex-col-reverse items-start gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                {filed ? (
                  <Button variant="ghost" disabled={busy} onClick={unmark}>Unmark filed</Button>
                ) : (
                  <Button variant="primary" disabled={busy || !detail || dirty} onClick={() => run(() => post(`${T}/tax-years/${year}/file`, { fingerprint: ret.fingerprint }))}>Mark filed</Button>
                )}
                {!filed && <div className="text-sm text-ink-secondary">{dirty ? "Save the year first. The return above does not include your changes." : "Marking a year filed freezes these numbers and passes the carryovers to the next year."}</div>}
              </div>
            </>
          )}
        </CardBody>
      </Card>

      {ret?.entry_sheet && <EntrySheetCard sheet={ret.entry_sheet} />}
      {dialog}
    </div>
  );
}
