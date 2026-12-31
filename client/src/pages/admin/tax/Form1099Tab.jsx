// admin-ui-standard: v1
import { swipeHold } from "../../../components/admin/PageSwipe";
import { PayeeName } from "../../../components/admin/BrandLogo";
import React, { useState, useEffect, useCallback, useRef } from "react";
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
import { etParts } from "../../../lib/timezone";
import { requestReason } from "../../../lib/requestReason";

// 1099-NEC and 1099-MISC Box 1 (Rents) worksheets with $0 W-9 and filing-status
// tracking. Reads expenses/bank feeds and writes only tracking metadata to
// tax_1099_payees (no paid e-file API or customer/vendor emails).

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const FIRST_YEAR = 2024;
const T = "/admin/tax";

// Same helper as ReturnTab.jsx / LedgerInboxTab.jsx / TaxPage.jsx (not imported: circular).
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

function money(n) {
  const v = Number(n) || 0;
  const txt = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 ? `-$${txt}` : `$${txt}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2027-02-01" -> "Feb 1, 2027" (a string split: no time zone can move the day)
function readableDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
  if (!m) return String(value || "");
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

const CHANNEL = {
  zelle: "Zelle",
  venmo: "Venmo",
  cash_app: "Cash App",
  paypal: "PayPal",
  wise: "Wise",
  check: "Check",
  cash: "Cash",
  bank_transfer: "Bank transfer",
  unknown: "Not clear",
};
const channelWord = (c) => CHANNEL[c] || "Not clear";
const channelsText = (list) => (list?.length ? list.map(channelWord).join(", ") : "Not clear");

const SCHEDULE_C = {
  "8": "Advertising",
  "11": "Contract labor",
  "17": "Legal and professional",
  "20b": "Rent (business property)",
  "21": "Repairs and maintenance",
};

const ENTITY_OPTIONS = [
  ["unknown", "Entity unknown"],
  ["individual", "Individual / Sole prop"],
  ["llc_disregarded", "Single-member LLC"],
  ["partnership", "Partnership / Multi-LLC"],
  ["s_corp", "S-Corp"],
  ["c_corp", "C-Corp"],
];

const W9_OPTIONS = [
  ["needed", "W-9 needed"],
  ["requested", "W-9 requested"],
  ["received", "W-9 received"],
  ["exempt_corp", "Exempt corporation"],
];

const W9_LABELS = Object.fromEntries(W9_OPTIONS);

// Track W-9 opens the form to work on, so it takes the action look. The shared styles turn
// any button that carries aria-expanded into a view chip, so only the open state carries it.
const TRACK_BUTTON = {
  closed: { variant: "primary", children: "Track W-9" },
  open: { variant: "ghost", "aria-expanded": true, children: "Close W-9" },
};

function PayeeTrackerForm({ year, formType, payee, busy, onSave }) {
  const t = payee.tracking || {};
  const [form, setForm] = useState({
    display_name: t.display_name || "",
    entity_type: t.entity_type || "unknown",
    w9_status: t.w9_status || "needed",
    w9_received_on: t.w9_received_on || "",
    filed_on: t.filed_on || "",
    notes: t.notes || "",
  });
  const set = (k) => (e) => setForm((prev) => ({ ...prev, [k]: e.target.value }));
  const saved = [t.display_name || "", t.entity_type || "unknown", t.w9_status || "needed", t.w9_received_on || "", t.filed_on || "", t.notes || ""];
  const submit = (e) => {
    e.preventDefault();
    onSave({
      tax_year: year,
      form_type: formType,
      payee_key: payee.key,
      display_name: form.display_name || null,
      entity_type: form.entity_type,
      w9_status: form.w9_status,
      w9_received_on: form.w9_received_on || null,
      filed_on: form.filed_on || null,
      notes: form.notes || null,
    });
  };
  return (
    <form data-swipe-free {...swipeHold(Object.values(form).join("\n") !== saved.join("\n"))} onSubmit={submit} className="flex flex-col gap-2 pt-2 border-t border-surface-border" data-testid={`tracker-${formType}-${payee.key}`}>
      <div className="flex flex-wrap items-start gap-2">
        <Field label="Entity type" className="flex-1 min-w-[160px]">
          <Select aria-label={`Entity type for ${payee.name}`} value={form.entity_type} onChange={set("entity_type")} disabled={busy}>
            {ENTITY_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </Select>
        </Field>
        <Field label="W-9 status" className="flex-1 min-w-[160px]">
          <Select aria-label={`W-9 status for ${payee.name}`} value={form.w9_status} onChange={set("w9_status")} disabled={busy}>
            {W9_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Legal name on W-9 (optional)" className="flex-1 min-w-[180px]">
          <Input aria-label={`Legal name on W-9 for ${payee.name}`} value={form.display_name} onChange={set("display_name")} disabled={busy} />
        </Field>
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <Field label="W-9 received date" className="flex-1 min-w-[160px]">
          <Input type="date" aria-label={`W-9 received date for ${payee.name}`} value={form.w9_received_on} onChange={set("w9_received_on")} disabled={busy} />
        </Field>
        <Field label="1099 filed date" className="flex-1 min-w-[160px]">
          <Input type="date" aria-label={`1099 filed date for ${payee.name}`} value={form.filed_on} onChange={set("filed_on")} disabled={busy} />
        </Field>
        <Field label="Notes (optional)" className="flex-1 min-w-[180px]">
          <Input aria-label={`Notes for ${payee.name}`} value={form.notes} onChange={set("notes")} disabled={busy} />
        </Field>
      </div>
      <div>
        <Button type="submit" size="sm" variant="primary" disabled={busy}>Save W-9 / filing</Button>
      </div>
    </form>
  );
}

function PayeeStatusCell({ payee, formType, threshold, open, trackOpen, onToggle, onToggleTrack }) {
  const tracking = payee.tracking;
  const needsBadge = formType === "1099-MISC" ? "Needs a 1099-MISC" : "Needs a 1099-NEC";
  // Every payee comes with a tracking record, "W-9 needed" by default. Over the
  // threshold the status always shows; under it only a status someone saved.
  const showW9 = !!tracking && !tracking.filed_on && (payee.needs_1099 ? !payee.exempt_corp : (tracking.w9_status || "needed") !== "needed");
  return (
    <div className="flex flex-col gap-1 items-start">
      {payee.needs_1099 ? (
        payee.exempt_corp
          ? <Badge>Exempt corp</Badge>
          : <Badge tone="strong">{needsBadge}</Badge>
      ) : (
        <span className="text-sm text-ink-secondary">Under {money(threshold)}</span>
      )}
      {tracking?.filed_on && <span className="text-sm text-ink-secondary">Filed {readableDate(tracking.filed_on)}</span>}
      {showW9 && <span className="text-sm text-ink-secondary">{W9_LABELS[tracking.w9_status] || "W-9 needed"}</span>}
      {payee.unresolved && <span className="text-sm text-ink-secondary">Payee not in the bank text: check who you paid</span>}
      {payee.unclear_method && <span className="text-sm text-ink-secondary">Check how you paid</span>}
      {payee.needs_settlement_review && (
        <span className="text-sm text-ink-secondary">
          Includes Venmo, Cash App or PayPal ({money(payee.app_review_total)}): confirm non-business transfer before filing
        </span>
      )}
      {payee.needs_attorney_review && (
        <span className="text-sm text-ink-secondary">
          Line 17 payment: confirm whether attorney/legal (not corp-exempt) or accounting/CPA
        </span>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={onToggle}>
          {open ? "Hide payments" : "Show payments"}
        </Button>
        {!payee.unresolved && <Button size="sm" onClick={onToggleTrack} {...TRACK_BUTTON[trackOpen ? "open" : "closed"]} />}
      </div>
    </div>
  );
}

function PayeeRows({ year, formType, payee, threshold, open, trackOpen, busy, onToggle, onToggleTrack, onSaveTracking }) {
  const displayName = payee.tracking?.display_name || payee.name;
  return (
    <>
      <TR>
        <TD className="font-medium">
          <div><PayeeName of={displayName} /></div>
          {payee.tracking?.display_name && payee.tracking.display_name !== payee.name && (
            <div className="text-sm font-normal text-ink-secondary">Bank text: {payee.name}</div>
          )}
        </TD>
        <TD data-label="Paid" className="text-right whitespace-nowrap">{money(payee.total)}</TD>
        <TD data-label="Payments" className="text-right">{payee.count}</TD>
        <TD data-label="How paid">{channelsText(payee.channels)}</TD>
        <TD>
          <PayeeStatusCell
            payee={payee}
            formType={formType}
            threshold={threshold}
            open={open}
            trackOpen={trackOpen}
            onToggle={onToggle}
            onToggleTrack={onToggleTrack}
          />
        </TD>
      </TR>
      {open && (
        <TR>
          <TD colSpan={5}>
            <div className="flex flex-col gap-1 text-sm" data-testid={`payments-${payee.key}`}>
              {payee.payments.map((p) => (
                <div key={p.expense_id} className="flex flex-wrap gap-x-3">
                  <span>{readableDate(p.date)}</span>
                  <span>{money(p.amount)}</span>
                  <span>{channelWord(p.channel)}</span>
                  <span>{SCHEDULE_C[p.line] || `Line ${p.line}`}</span>
                  {p.text && <span className="text-ink-secondary">{p.text}</span>}
                </div>
              ))}
            </div>
          </TD>
        </TR>
      )}
      {trackOpen && (
        <TR>
          <TD colSpan={5}>
            <PayeeTrackerForm year={year} formType={formType} payee={payee} busy={busy} onSave={onSaveTracking} />
          </TD>
        </TR>
      )}
    </>
  );
}

function PayeeTable({ year, formType, payees, threshold, openKey, trackKey, busy, setOpenKey, setTrackKey, onSaveTracking }) {
  return (
    <Table layout="records">
      <THead>
        <TR>
          <TH>Payee</TH>
          <TH className="text-right">Paid</TH>
          <TH className="text-right">Payments</TH>
          <TH>How paid</TH>
          <TH>Status</TH>
        </TR>
      </THead>
      <TBody>
        {payees.map((p) => {
          const rowKey = `${formType}:${p.key}`;
          return (
            <PayeeRows
              key={rowKey}
              year={year}
              formType={formType}
              payee={p}
              threshold={threshold}
              open={openKey === rowKey}
              trackOpen={trackKey === rowKey}
              busy={busy}
              onToggle={() => setOpenKey(openKey === rowKey ? null : rowKey)}
              onToggleTrack={() => setTrackKey(trackKey === rowKey ? null : rowKey)}
              onSaveTracking={onSaveTracking}
            />
          );
        })}
      </TBody>
    </Table>
  );
}

// What the list leaves out or cannot place. A payment with no name sits on its
// own row, so several to one person can pass the threshold unseen.
function ListNotes({ data, payees }) {
  const { left_out: left, inbox_pending: inbox } = data;
  const unnamed = payees.filter((p) => p.unresolved);
  return (
    <div className="flex flex-col gap-1 text-sm text-ink-secondary">
      {unnamed.length > 0 && (
        <div>
          Payments that do not say who was paid: {unnamed.length} ({money(unnamed.reduce((sum, p) => sum + p.total, 0))}). Check whether one person got several.
        </div>
      )}
      {left?.count > 0 && (
        <div>
          Left out: {left.count} card, debit card or platform payments ({money(left.total)}). The card network or the platform files a 1099-K for those.
        </div>
      )}
      {inbox?.count > 0 && (
        <div>
          {inbox.count} Zelle, Venmo, Cash App or Wise payments ({money(inbox.total)}) still wait in the Inbox. Book the helper payments as contract labor to complete this list.
        </div>
      )}
      {(data.notes || []).map((n) => <div key={n}>{n}</div>)}
    </div>
  );
}

export default function Form1099Tab() {
  const thisYear = etParts().year;
  const [year, setYear] = useState(thisYear - 1);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const [openKey, setOpenKey] = useState(null);
  const [trackKey, setTrackKey] = useState(null);
  // only the newest year's answer may land: a slow answer for a year the
  // owner already left must not fill the screen under the new year
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    setData(null);
    setError("");
    setSaveError("");
    setOpenKey(null);
    setTrackKey(null);
    adminFetch(`${T}/worksheets/1099?year=${year}`)
      .then((d) => { if (mine === seq.current) setData(d); })
      .catch((e) => { if (mine === seq.current) setError(e.message); });
  }, [year]);
  useEffect(() => { load(); }, [load]);

  const saveTracking = async (payload) => {
    if (busy) return;
    const saveSeq = seq.current;
    setBusy(true);
    setSaveError("");
    try {
      await adminFetch(`${T}/worksheets/1099/payee`, { method: "PUT", body: JSON.stringify(payload) });
      if (saveSeq === seq.current) {
        setTrackKey(null);
        load();
      }
    } catch (e) {
      if (saveSeq === seq.current) setSaveError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const years = [];
  for (let y = thisYear; y >= FIRST_YEAR; y -= 1) years.push(y);
  const miscPayees = Array.isArray(data?.misc_payees) ? data.misc_payees : [];

  return (
    <div className="flex flex-col gap-4 min-w-0">
      <Card>
        <CardBody className="flex flex-col gap-3 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="flex-1 min-w-[160px]">1099-NEC list</strong>
            <Select data-swipe-free aria-label="Year" className="sm:w-28" value={String(year)} onChange={(e) => setYear(Number(e.target.value))}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </Select>
          </div>
          {error && <ActionFeedback error>{error}</ActionFeedback>}
          {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
          {!data && !error && <div className="text-sm text-ink-secondary">Loading the list…</div>}
          {data && (
            <>
              <div className="text-sm text-ink-secondary" data-testid="summary">
                Threshold {money(data.threshold)} per person · 1099-NEC due {readableDate(data.due_date)}
              </div>
              {data.payees.length === 0 ? (
                <div className="text-sm text-ink-secondary">
                  No contract labor or legal and professional payments for {year} that need a 1099 check.
                </div>
              ) : (
                <PayeeTable
                  year={year}
                  formType="1099-NEC"
                  payees={data.payees}
                  threshold={data.threshold}
                  openKey={openKey}
                  trackKey={trackKey}
                  busy={busy}
                  setOpenKey={setOpenKey}
                  setTrackKey={setTrackKey}
                  onSaveTracking={saveTracking}
                />
              )}
              {miscPayees.length > 0 && (
                <div className="flex flex-col gap-2 pt-3 border-t border-surface-border" data-testid="misc-section">
                  <strong>1099-MISC Box 1 (Rents)</strong>
                  <PayeeTable
                    year={year}
                    formType="1099-MISC"
                    payees={miscPayees}
                    threshold={data.threshold}
                    openKey={openKey}
                    trackKey={trackKey}
                    busy={busy}
                    setOpenKey={setOpenKey}
                    setTrackKey={setTrackKey}
                    onSaveTracking={saveTracking}
                  />
                </div>
              )}
              <ListNotes data={data} payees={[...data.payees, ...miscPayees]} />
            </>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
