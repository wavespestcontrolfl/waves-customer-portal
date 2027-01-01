// admin-ui-standard: v1
import { swipeHold } from "../../../components/admin/PageSwipe";
import { MobileCreateAction, MobileInlineFormReveal } from "../../../components/admin/AdminMobileActionSlot";
import { PayeeName } from "../../../components/admin/BrandLogo";
import { MoneySectionCard } from "../../../components/admin/MoneyLayout";
import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  ActionFeedback,
  Button,
  CloseButton,
  Switch,
  Field,
  FormGrid,
  FormWide,
  Input,
  Select,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
} from "../../../components/ui";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { etParts } from "../../../lib/timezone";
import { requestReason } from "../../../lib/requestReason";

// Shared bills + home office. A shared bill is a
// payee that is part business (a phone plan with business lines, home
// internet): Bank Import books it at the business share. The home office is
// one row per tax year, simplified or actual method. Same shared V2 primitives and fetch idiom as LedgerInboxTab.

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const RATE = 5;
const MAX_SQ_FT = 300;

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
const del = (path) => adminFetch(path, { method: "DELETE" });

const T = "/admin/tax";

function money(n) {
  return `$${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// The same arithmetic the server uses (the server's number is the one stored
// and exported; this one only previews what the owner is typing).
function previewDeduction(form) {
  if (form.method === "actual") {
    const office = Number(form.sq_ft) || 0;
    const home = Number(form.home_sq_ft) || 0;
    if (office <= 0 || home <= 0) return 0;
    const cents = ["rent", "utilities", "insurance", "other"].reduce(
      (sum, k) => sum + Math.round((Number(form[k]) || 0) * 100),
      0,
    );
    return Math.round((cents * Math.min(office, home)) / home) / 100;
  }
  const sq = Math.min(Math.max(Number(form.sq_ft) || 0, 0), MAX_SQ_FT);
  const m = Math.min(Math.max(Number(form.months) || 0, 0), 12);
  return Math.round((RATE * 100 * sq * m) / 12) / 100;
}

const EMPTY_HOME = {
  method: "simplified", sq_ft: "", months: "12", home_sq_ft: "", rent: "", utilities: "", insurance: "", other: "", notes: "",
};
const amountText = (v) => (v == null ? "" : String(Number(v)));

function homeForm(row) {
  if (!row) return EMPTY_HOME;
  return {
    method: row.method || "simplified",
    sq_ft: String(row.sq_ft),
    months: String(row.months),
    home_sq_ft: row.home_sq_ft == null ? "" : String(row.home_sq_ft),
    rent: amountText(row.rent),
    utilities: amountText(row.utilities),
    insurance: amountText(row.insurance),
    other: amountText(row.other),
    notes: row.notes || "",
  };
}

// "1200.00" as typed and "1200" as saved are the same figure.
// what goes up is what was typed, never silently changed: the server decides
function homeBody(form) {
  if (form.method === "actual") {
    return {
      method: "actual",
      sq_ft: form.sq_ft.trim(),
      home_sq_ft: form.home_sq_ft.trim(),
      rent: form.rent.trim(),
      utilities: form.utilities.trim(),
      insurance: form.insurance.trim(),
      other: form.other.trim(),
      notes: form.notes,
    };
  }
  return { method: "simplified", sq_ft: form.sq_ft.trim(), months: form.months.trim(), notes: form.notes };
}

// Whether a save would change the row. "1200.00" as typed and "1200" as saved are the same figure.
function homeChanged(form, row) {
  const [typed, kept] = [homeBody(form), homeBody(homeForm(row))];
  return Object.keys(typed).some((k) => typed[k] !== kept[k] && !(typed[k] && kept[k] && Number(typed[k]) === Number(kept[k])));
}

function BillsTable({ bills, categories, busy, onChange, onDelete }) {
  if (bills.length === 0) return null;
  return (
    <Table layout="records">
      <THead>
        <TR>
          <TH>Bill</TH>
          <TH>Bank text</TH>
          <TH>Business %</TH>
          <TH>Category</TH>
          <TH>On</TH>
          <TH><span className="sr-only">Remove</span></TH>
        </TR>
      </THead>
      <TBody>
        {bills.map((b) => (
          <TR key={b.id}>
            <TD className="font-medium [overflow-wrap:anywhere]"><PayeeName of={b.label} /></TD>
            <TD data-label="Bank text" className="[overflow-wrap:anywhere]">{b.pattern}</TD>
            <TD data-label="Business %">{Number(b.business_pct)}%</TD>
            <TD data-label="Category">
              <Select
                aria-label={`Category for ${b.label}`}
                value={b.category_id || ""}
                disabled={busy}
                onChange={(e) => onChange(b, { category_id: e.target.value || null })}
              >
                <option value="">None</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </TD>
            <TD data-label="On">
              <Switch
                aria-label={`Enable ${b.label}`}
                checked={!!b.enabled}
                disabled={busy}
                onChange={() => onChange(b, { enabled: !b.enabled })}
              />
            </TD>
            <TD>
              <Button variant="ghost" aria-label={`Remove ${b.label}`} disabled={busy} onClick={() => onDelete(b)}>
                Remove
              </Button>
            </TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

const EMPTY_BILL = { label: "", pattern: "", business_pct: "", category_id: "" };

function BillForm({ form, set, categories, busy, error, onSubmit, onClose }) {
  const box = (key, label, extra) => (
    <Field label={label}>
      <Input value={form[key]} disabled={busy} onChange={set(key)} {...extra} />
    </Field>
  );
  return (
    <MoneySectionCard title="Add shared bill" className="md:max-w-[640px]" right={<CloseButton disabled={busy} onClick={onClose} />}>
      <form onSubmit={onSubmit} className="space-y-4 p-4">
        <FormGrid>
          <FormWide>{box("label", "Bill name")}</FormWide>
          <FormWide>{box("pattern", "Bank text (whole words)")}</FormWide>
          {box("business_pct", "Business %", { placeholder: "0 to 100", inputMode: "decimal" })}
          <Field label="Category">
            <Select value={form.category_id} disabled={busy} onChange={set("category_id")}>
              <option value="">None</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
        </FormGrid>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <Button type="submit" className="min-w-[88px]" disabled={busy}>Save</Button>
      </form>
    </MoneySectionCard>
  );
}

function BillsBox({ categories, ask }) {
  const [bills, setBills] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");
  const [form, setForm] = useState(EMPTY_BILL);

  const load = useCallback(() => {
    adminFetch(`${T}/shared-bills`)
      .then((d) => setBills(d.bills || []))
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, say = setError) => {
    setBusy(true);
    setError("");
    say("");
    try {
      await fn();
      load();
    } catch (e) {
      say(e.message);
    } finally {
      setBusy(false);
    }
  };

  const change = (bill, patch) => run(() => put(`${T}/shared-bills/${bill.id}`, patch));
  // The share stops applying once the bill is gone: ask first.
  const remove = async (bill) => {
    const yes = await ask(`Remove the shared bill "${bill.label}"? Its business share (${Number(bill.business_pct)}%) is no longer applied to expenses made from its bank rows.`, { confirmLabel: "Remove bill" });
    if (yes) run(() => del(`${T}/shared-bills/${bill.id}`));
  };

  const add = async (e) => {
    e.preventDefault();
    if (!form.label.trim()) { setAddError("Enter a name for the bill."); return; }
    if (!form.pattern.trim()) { setAddError("Enter the text the bank prints for this bill."); return; }
    if (form.business_pct.trim() === "") { setAddError("Enter the business share, from 0 to 100."); return; }
    const body = { label: form.label.trim(), pattern: form.pattern.trim(), business_pct: form.business_pct.trim() };
    if (form.category_id) body.category_id = form.category_id;
    await run(async () => {
      await post(`${T}/shared-bills`, body);
      setForm(EMPTY_BILL);
      setAdding(false);
    }, setAddError);
  };

  const openForm = (open) => { setAddError(""); setAdding(open); };
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <>
      {adding && (
        <MobileInlineFormReveal>
          <BillForm form={form} set={set} categories={categories} busy={busy} error={addError} onSubmit={add} onClose={() => openForm(false)} />
        </MobileInlineFormReveal>
      )}
      <MoneySectionCard
        title="Shared bills"
        right={<MobileCreateAction aria-label="Add shared bill" className="min-w-[88px]" disabled={busy || adding} onClick={() => openForm(true)}>+ Bill</MobileCreateAction>}
      >
        <div data-swipe-free className="contents"><BillsTable bills={bills} categories={categories} busy={busy} onChange={change} onDelete={remove} /></div>
        {error && <ActionFeedback error className="p-4">{error}</ActionFeedback>}
      </MoneySectionCard>
    </>
  );
}

function HomeOfficeBox({ ask }) {
  const thisYear = etParts().year;
  const [year, setYear] = useState(thisYear);
  const [form, setForm] = useState(EMPTY_HOME);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  // only the newest year's response may fill the form: a slower answer for a
  // year the operator already left must not land under the new year's Save
  const loadSeq = useRef(0);

  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError("");
    setNotice("");
    adminFetch(`${T}/home-office/${year}`)
      .then((d) => {
        if (seq !== loadSeq.current) return;
        setSaved(d.row);
        setForm(homeForm(d.row));
        setLoading(false);
      })
      .catch((e) => { if (seq === loadSeq.current) setError(e.message); });
  }, [year]);
  useEffect(() => { load(); }, [load]);

  const save = async (e) => {
    e.preventDefault();
    if (busy || loading) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const d = await put(`${T}/home-office/${year}`, homeBody(form));
      setSaved(d.row);
      setNotice(`Saved. ${year} home office deduction: ${money(d.deduction)}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // The year's figures are deleted, and its deduction with them: ask first.
  const remove = async () => {
    if (busy || loading || !(await ask(`Remove the ${year} home office? Its saved figures are deleted, and ${year} has no home office deduction until you save one again.`, { confirmLabel: `Remove ${year}` }))) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await del(`${T}/home-office/${year}`);
      setSaved(null);
      setForm(EMPTY_HOME);
      setNotice(`Removed the ${year} home office.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const years = [];
  for (let y = thisYear + 1; y >= 2020; y -= 1) years.push(y);

  return (
    <MoneySectionCard title="Home office">
      <div className="flex min-w-0 flex-col gap-3 p-4">
        {form.method !== "actual" && (
          <div className="text-sm text-ink-secondary">Only for an original return filed on time. A late return needs the actual method.</div>
        )}
        <form data-swipe-free {...swipeHold(!loading && homeChanged(form, saved))} onSubmit={save} className="flex flex-col gap-2">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Tax year" className="flex-1 min-w-[120px]">
              <Select value={String(year)} disabled={busy} onChange={(e) => setYear(Number(e.target.value))}>
                {years.map((y) => <option key={y} value={y}>{y}</option>)}
              </Select>
            </Field>
            <Field label="Method" className="flex-1 min-w-[140px]">
              <Select value={form.method} onChange={set("method")}>
                <option value="simplified">Simplified</option>
                <option value="actual">Actual</option>
              </Select>
            </Field>
            <Field label="Office square feet" className="flex-1 min-w-[140px]">
              <Input placeholder={form.method === "actual" ? undefined : `Up to ${MAX_SQ_FT}`} inputMode="numeric" value={form.sq_ft} onChange={set("sq_ft")} />
            </Field>
            {form.method === "actual" ? (
              <Field label="Home square feet" className="flex-1 min-w-[140px]">
                <Input inputMode="numeric" value={form.home_sq_ft} onChange={set("home_sq_ft")} />
              </Field>
            ) : (
              <Field label="Months used" className="flex-1 min-w-[120px]">
                <Input placeholder="1 to 12" inputMode="numeric" value={form.months} onChange={set("months")} />
              </Field>
            )}
          </div>
          {form.method === "actual" && (
            <div className="flex flex-wrap items-end gap-2">
              {[["rent", "Rent for the year"], ["utilities", "Utilities for the year"], ["insurance", "Insurance for the year"], ["other", "Other home costs for the year"]].map(([k, label]) => (
                <Field key={k} label={label} className="flex-1 min-w-[160px]">
                  <Input inputMode="decimal" value={form[k]} onChange={set(k)} />
                </Field>
              ))}
            </div>
          )}
          <Field label="Notes" className="min-w-0">
            <Input value={form.notes} onChange={set("notes")} />
          </Field>
          <div className="text-sm" data-testid="home-office-deduction">
            Deduction for {year}: <strong>{money(previewDeduction(form))}</strong>
          </div>
          <div className="u-mobile-slider flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" disabled={busy || loading}>Save home office</Button>
            {saved && <Button variant="ghost" disabled={busy || loading} onClick={remove}>Remove {year}</Button>}
            {loading && error && <Button onClick={load}>Retry</Button>}
          </div>
        </form>
        {notice && <ActionFeedback>{notice}</ActionFeedback>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
      </div>
    </MoneySectionCard>
  );
}

export default function SharedBillsPanel() {
  const [categories, setCategories] = useState([]);
  const { ask, dialog } = useAdminDialogs();

  useEffect(() => {
    adminFetch(`${T}/expense-categories`)
      .then((d) => setCategories(d.categories || []))
      .catch(() => setCategories([]));
  }, []);

  return (
    <div className="min-w-0">
      <BillsBox categories={categories} ask={ask} />
      <HomeOfficeBox ask={ask} />
      {dialog}
    </div>
  );
}
