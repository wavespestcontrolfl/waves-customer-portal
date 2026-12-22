import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardBody,
  Checkbox,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input,
  Select,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
  useConfirmDialog,
} from "../../../components/ui";
import { addETDays, etDateString } from "../../../lib/timezone";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import { getJson, postJson, patchJson, downloadCsv, formatCents } from "./api";

const ENTITY_OPTIONS = [
  ["unknown", "Unknown"],
  ["individual", "Individual / Contractor"],
  ["sole_prop", "Sole Proprietorship"],
  ["single_member_llc", "Single-Member LLC"],
  ["partnership", "Partnership"],
  ["s_corp", "S-Corporation"],
  ["c_corp", "C-Corporation"],
  ["government", "Government Agency"],
];

const EMPTY_VENDOR = {
  displayName: "",
  legalName: "",
  entityType: "sole_prop",
  is1099Eligible: true,
  w9ReceivedAt: "",
  tin: "",
  email: "",
};

const vendorFormOf = (v) => ({
  displayName: v.display_name || "",
  legalName: v.legal_name || "",
  entityType: v.entity_type || "unknown",
  is1099Eligible: Boolean(v.is_1099_eligible),
  w9ReceivedAt: v.w9_received_at || "",
  tin: "",
  email: v.email || "",
});

// What a step does is said before it happens: a closed month changes where postings can land.
const PERIOD_STEPS = {
  close: {
    title: "Soft close", confirmLabel: "Soft close month", done: "soft closed",
    warning: "Manual entries dated in this month will then need a reason. Automatic postings dated in it move to the next open date.",
  },
  lock: {
    title: "Lock", confirmLabel: "Lock month", done: "locked",
    warning: "Nothing can be posted with a date in this month until it is reopened. Automatic postings dated in it fail and show as sync errors.",
  },
  reopen: {
    title: "Reopen", confirmLabel: "Reopen month", done: "open again",
    warning: "Entries can then be posted into this month again.", input: "Reason for reopening",
  },
};

// Counts shown per bucket: [field, label, shown even at zero].
const DRY_RUN_COUNTS = [["would_post", "would post", true], ["would_adjust", "would adjust"], ["would_reverse", "would reverse"], ["would_link_vendors", "would link vendors"], ["skipped", "skipped", true]];
const POSTED_COUNTS = [["posted", "posted", true], ["adjusted", "adjusted"], ["reversed", "reversed"], ["linked_vendors", "linked vendors"], ["skipped", "skipped", true]];
const SYNC_ERRORS_SHOWN = 5;

// Every bucket the sync reports, with the text of its errors: a count alone cannot be acted on.
function SyncResults({ result }) {
  const counts = result.dry_run ? DRY_RUN_COUNTS : POSTED_COUNTS;
  const buckets = Object.entries(result).filter(([, bucket]) => Array.isArray(bucket?.errors));
  const unmatched = result.expenses?.unmatched_contractor_vendors || [];
  const shifted = result.shifted_entries || [];
  return (
    <div className="rounded-[12px] border border-[var(--border-default)] bg-[var(--surface-hover)] p-3 text-14 text-[var(--text-primary)] space-y-1">
      <div className="font-medium text-[var(--waves-navy)]">
        {result.dry_run ? "Dry Run Preview" : "Sync Results"} ({result.from} to {result.to})
      </div>
      {buckets.map(([key, bucket]) => (
        <div key={key}>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[var(--text-secondary)]">
            <span className="sm:w-36 shrink-0 font-sans font-medium text-[var(--text-primary)]">{key.replace(/_/g, " ")}:</span>
            <span>
              {counts.filter(([field, , always]) => always || bucket[field]).map(([field, label]) => `${label} ${bucket[field]}`).join(" · ")}
              {` · errors ${bucket.errors.length}`}
              {bucket.needs_review?.length ? ` · needs review ${bucket.needs_review.length}` : ""}
            </span>
          </div>
          {bucket.errors.slice(0, SYNC_ERRORS_SHOWN).map((e, i) => <div key={i} className="text-alert-fg">{e.message || String(e)}</div>)}
          {bucket.errors.length > SYNC_ERRORS_SHOWN ? <div className="text-alert-fg">and {bucket.errors.length - SYNC_ERRORS_SHOWN} more</div> : null}
        </div>
      ))}
      {shifted.length ? (
        <div className="text-[var(--text-secondary)]">
          {shifted.length} dated in a closed or reconciled period {result.dry_run ? "would move" : "moved"} to the next open date.
        </div>
      ) : null}
      {unmatched.length ? (
        <div className="mt-2 rounded-[10px] border border-warn-fg/25 bg-warn-bg px-3 py-2 text-14 text-warn-fg">
          Unlinked contractor vendors ({unmatched.length}): {unmatched.map((u) => `${u.vendor_name} (${formatCents(u.total_cents)})`).join(", ")}. Add them in Vendor Master so 1099-NEC totals are complete.
        </div>
      ) : null}
    </div>
  );
}

// The result of a period step, brought into view: the row that started it can be far down the list.
function PeriodOutcome({ outcome }) {
  const box = useRef(null);
  useEffect(() => {
    if (outcome) box.current?.scrollIntoView?.({ block: "nearest" });
  }, [outcome]);
  return outcome ? <div ref={box} className="scroll-mt-24"><ActionFeedback error={outcome.error}>{outcome.text}</ActionFeedback></div> : null;
}

// Contract labor paid with no vendor on the entry: the 1099 summary cannot count it for anyone.
function UnlinkedEntries({ summary }) {
  const entries = summary?.unlinked_contractor_entries || [];
  if (!entries.length) return null;
  return (
    <div className="border-t border-[var(--border-default)] px-4 py-3 text-14 space-y-1">
      <div className="font-medium text-[var(--text-primary)]">
        Contract labor entries with no vendor ({entries.length}, {formatCents(summary.unlinked_contractor_cents)})
      </div>
      {entries.map((u) => (
        <div key={u.entry_id} className="flex flex-wrap gap-x-3 text-[var(--text-secondary)]">
          <span className="font-mono">#{u.entry_number}</span>
          <span>{u.entry_date}</span>
          <span className="min-w-0">{u.memo}</span>
          <span className="font-mono u-nums">{formatCents(u.amount_cents)}</span>
        </div>
      ))}
    </div>
  );
}

function VendorFields({ form, tinOnFile, set }) {
  return (
    <>
      <div>
        <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-name">Display Name</label>
        <Input id="v-name" required value={form.displayName} onChange={(e) => set("displayName", e.target.value)} />
      </div>
      <div>
        <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-legal">Legal Name (per W-9)</label>
        <Input id="v-legal" value={form.legalName} onChange={(e) => set("legalName", e.target.value)} />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-entity">Entity Type</label>
          <Select id="v-entity" value={form.entityType} onChange={(e) => set("entityType", e.target.value)}>
            {ENTITY_OPTIONS.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
          </Select>
        </div>
        <div>
          <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-w9">W-9 Received Date</label>
          <Input id="v-w9" type="date" value={form.w9ReceivedAt} onChange={(e) => set("w9ReceivedAt", e.target.value)} />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-tin">TIN / EIN (Encrypted, optional)</label>
          <Input id="v-tin" placeholder={tinOnFile ? `On file: ***-${tinOnFile}` : "9 digits"} value={form.tin} onChange={(e) => set("tin", e.target.value)} />
        </div>
        <div>
          <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="v-email">Email</label>
          <Input id="v-email" type="email" value={form.email} onChange={(e) => set("email", e.target.value)} />
        </div>
      </div>
      <div className="flex items-center gap-2 pt-1">
        <Checkbox id="v-1099" checked={form.is1099Eligible} onChange={(e) => set("is1099Eligible", e.target.checked)} />
        <label htmlFor="v-1099" className="text-14 text-[var(--text-primary)]">Track for Form 1099-NEC reporting</label>
      </div>
    </>
  );
}

// Add or edit one vendor. A refusal shows inside the popup, which stays open while it saves.
// A blank TIN on an edit keeps the one on file.
function VendorDialog({ vendor, onClose, onSaved }) {
  const [form, setForm] = useState(() => (vendor.id ? vendorFormOf(vendor) : EMPTY_VENDOR));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    const body = {
      displayName: form.displayName.trim(),
      legalName: form.legalName.trim() || null,
      entityType: form.entityType,
      is1099Eligible: form.is1099Eligible,
      w9ReceivedAt: form.w9ReceivedAt || null,
      tin: form.tin.trim() || null,
      email: form.email.trim() || null,
    };
    try {
      await (vendor.id ? patchJson(`/vendors/${vendor.id}`, body) : postJson("/vendors", body));
      onSaved();
    } catch (err) {
      setError(err.message || "Could not save vendor.");
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={() => { if (!saving) onClose(); }} size="md" className="admin-shell-v2">
      <form onSubmit={save}>
        <DialogHeader>
          <DialogTitle>{vendor.id ? "Edit" : "Add"} Vendor (1099 &amp; W-9 Profile)</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
          <VendorFields form={form} tinOnFile={vendor.tin_last4} set={(field, value) => setForm({ ...form, [field]: value })} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={saving}>Save Vendor</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export default function VendorsAndPeriodsTab({ onChanged }) {
  const today = etDateString(new Date());
  const currentYear = today.slice(0, 4);

  const [vendors, setVendors] = useState([]);
  const [summary1099, setSummary1099] = useState(null);
  const [periods, setPeriods] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Subledger sync controls
  const [syncFrom, setSyncFrom] = useState(`${currentYear}-01-01`);
  const [syncTo, setSyncTo] = useState(today);
  const [syncRunning, setSyncRunning] = useState(null);
  const [syncResult, setSyncResult] = useState(null);

  // Period lock controls
  // Books close for a month that has ended, so the month box starts on last month.
  const [lockMonth, setLockMonth] = useState(() => etDateString(addETDays(new Date(`${today.slice(0, 7)}-01T12:00:00Z`), -1)).slice(0, 7));
  const [lockNotes, setLockNotes] = useState("");
  const [periodBusy, setPeriodBusy] = useState(false);
  const [periodOutcome, setPeriodOutcome] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();

  // Vendor popup: null is closed, an empty object is a new vendor.
  const [vendorOpen, setVendorOpen] = useState(null);
  const [taxYear, setTaxYear] = useState(currentYear);
  const [exporting, setExporting] = useState(false);

  // Each load asks for the year now on screen, and a late answer to an older ask is dropped.
  const asked = useRef(0);
  const yearShown = useRef(taxYear);
  yearShown.current = taxYear;
  const loadAll = useCallback(async () => {
    const mine = ++asked.current;
    setLoading(true);
    setError("");
    try {
      const [vRes, repRes, pRes] = await Promise.all([
        getJson("/vendors"),
        getJson(`/reports/1099?year=${yearShown.current}`),
        getJson("/periods"),
      ]);
      if (mine !== asked.current) return;
      setVendors(vRes.vendors || []);
      setSummary1099(repRes);
      setPeriods(pRes.periods || []);
    } catch (err) {
      if (mine === asked.current) setError(err.message || "Could not load vendors and accounting periods.");
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll, taxYear]);

  const handleSync = async (dryRun) => {
    setSyncRunning(dryRun ? "preview" : "sync");
    setError("");
    setNotice("");
    try {
      const res = await postJson("/sync", { fromDate: syncFrom, toDate: syncTo, dryRun });
      setSyncResult(res);
      if (!dryRun) {
        await loadAll();
        onChanged?.();
        const failed = Object.values(res).reduce((n, bucket) => n + (bucket?.errors?.length || 0), 0);
        if (failed) setError(`Subledger sync finished with errors (${failed}). The results below name each one.`);
        else setNotice("Subledger sync completed.");
      }
    } catch (err) {
      setError(err.message || "Subledger sync failed.");
    } finally {
      setSyncRunning(null);
    }
  };

  // A blank note keeps the month's existing note; a reopen sends the reason typed in the question.
  const handlePeriodAction = async (month, action, notes = "") => {
    const step = PERIOD_STEPS[action];
    const answer = await confirm(step.warning, { title: `${step.title} ${month}?`, confirmLabel: step.confirmLabel, input: step.input });
    if (!answer) return;
    setPeriodBusy(true);
    setPeriodOutcome(null);
    try {
      await postJson(`/periods/${encodeURIComponent(month)}/${action}`, { notes: step.input ? answer : notes });
      setPeriodOutcome({ text: `${month} is ${step.done}.` });
      if (notes) setLockNotes("");
      await loadAll();
      onChanged?.();
    } catch (err) {
      setPeriodOutcome({ error: true, text: err.message || `Could not ${action} period ${month}.` });
    } finally {
      setPeriodBusy(false);
    }
  };

  const handleExport1099 = async () => {
    setExporting(true);
    setError("");
    try {
      await downloadCsv(`/reports/1099/export.csv?year=${taxYear}`, `waves-gl-1099-${taxYear}.csv`);
    } catch (err) {
      setError(err.message || "Could not export the 1099 summary.");
    } finally {
      setExporting(false);
    }
  };

  // What the 1099 summary counts as reportable for each vendor in the chosen year.
  const reportable = useMemo(() => new Map((summary1099?.vendors || []).map((v) => [v.id, v])), [summary1099]);

  const handleVendorSaved = async () => {
    setVendorOpen(null);
    setNotice("Vendor saved.");
    await loadAll();
  };

  return (
    <div className="space-y-4">
      {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
      {notice ? <ActionFeedback>{notice}</ActionFeedback> : null}

      {/* 1. Subledger -> GL Sync */}
      <Card>
        <CardHeader>
          <CardTitle>Subledger Sync to General Ledger (Idempotent)</CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          <p className="text-14 text-[var(--text-secondary)]">
            Posts balanced journal entries from Waves invoices, payments, Stripe payouts, expenses, and finalized pay runs into the General Ledger. Re-running skips already-posted items safely.
          </p>
          <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-end gap-3">
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="sync-from">From</label>
              <Input id="sync-from" type="date" value={syncFrom} onChange={(e) => setSyncFrom(e.target.value)} />
            </div>
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="sync-to">To</label>
              <Input id="sync-to" type="date" value={syncTo} onChange={(e) => setSyncTo(e.target.value)} />
            </div>
            <Button loading={syncRunning === "preview"} disabled={Boolean(syncRunning)} onClick={() => handleSync(true)}>Preview Dry Run</Button>
            <Button variant="primary" loading={syncRunning === "sync"} disabled={Boolean(syncRunning)} onClick={() => handleSync(false)}>Sync to GL</Button>
          </div>
          {syncResult ? <SyncResults result={syncResult} /> : null}
        </CardBody>
      </Card>

      {/* 2. Close & Lock Books */}
      <Card>
        <CardHeader>
          <CardTitle>Close &amp; Lock Accounting Periods</CardTitle>
        </CardHeader>
        <CardBody className="space-y-4">
          <PeriodOutcome outcome={periodOutcome} />
          <div className="grid grid-cols-1 sm:flex sm:flex-wrap sm:items-end gap-3">
            <div>
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="lock-month">Month</label>
              <Input id="lock-month" type="month" placeholder="YYYY-MM" value={lockMonth} onChange={(e) => setLockMonth(e.target.value)} className="w-full sm:w-44" />
            </div>
            <div className="min-w-0 sm:flex-1 sm:min-w-[200px]">
              <label className="block text-14 font-medium text-[var(--text-secondary)] mb-1" htmlFor="lock-notes">Close / Lock Note</label>
              <Input id="lock-notes" placeholder="e.g. Oct 2026 bank & card statements reconciled" value={lockNotes} onChange={(e) => setLockNotes(e.target.value)} />
            </div>
            <Button disabled={periodBusy || !lockMonth} onClick={() => handlePeriodAction(lockMonth, "close", lockNotes)}>
              Soft Close
            </Button>
            <Button disabled={periodBusy || !lockMonth} onClick={() => handlePeriodAction(lockMonth, "lock", lockNotes)}>
              Lock Period
            </Button>
          </div>

          <Table layout="records">
            <THead>
              <TR>
                <TH>Period</TH>
                <TH>Status</TH>
                <TH align="right">Posted JEs</TH>
                <TH>Notes</TH>
                <TH align="right">Actions</TH>
              </TR>
            </THead>
            <TBody>
              {periods.length === 0 ? (
                <TR><TD colSpan={5} className="text-center text-[var(--text-tertiary)] py-6">No accounting periods recorded yet.</TD></TR>
              ) : periods.map((p) => (
                <TR key={p.period_month}>
                  <TD data-label="Month" className="font-mono font-medium whitespace-nowrap text-[var(--waves-navy)]">{p.period_month}</TD>
                  <TD data-label="Status">
                    <Badge tone={p.status === "locked" ? "strong" : p.status === "soft_closed" ? "warn" : "neutral"}>
                      {p.status}
                    </Badge>
                  </TD>
                  <TD data-label="Entries" align="right" nums className="font-mono whitespace-nowrap">{p.entry_count}</TD>
                  <TD data-label="Notes" className="text-[var(--text-secondary)]">{p.notes || "—"}</TD>
                  <TD align="right" className="space-x-2 whitespace-nowrap">
                    {p.status !== "locked" ? (
                      <Button size="sm" disabled={periodBusy} onClick={() => handlePeriodAction(p.period_month, "lock")}>
                        Lock
                      </Button>
                    ) : null}
                    {p.status !== "open" ? (
                      <Button size="sm" variant="ghost" disabled={periodBusy} onClick={() => handlePeriodAction(p.period_month, "reopen")}>
                        Reopen
                      </Button>
                    ) : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardBody>
      </Card>

      {/* 3. Vendor Master & 1099-NEC Readiness */}
      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Vendor Master &amp; {taxYear} 1099-NEC Readiness</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {summary1099 ? (
              <Badge tone={summary1099.missing_w9_count > 0 || summary1099.unlinked_contractor_count > 0 ? "alert" : "neutral"}>
                Threshold: {formatCents(summary1099.threshold_cents)} · Missing W-9s: {summary1099.missing_w9_count}
                {summary1099.unlinked_contractor_count > 0 ? ` · Unlinked contractor JEs: ${summary1099.unlinked_contractor_count}` : ""}
              </Badge>
            ) : null}
            <Select aria-label="Tax year" value={taxYear} onChange={(e) => setTaxYear(e.target.value)} className="w-auto">
              {[0, 1, 2].map((back) => <option key={back}>{Number(currentYear) - back}</option>)}
            </Select>
            <Button size="sm" loading={exporting} onClick={handleExport1099}>Export CSV</Button>
            <MobileCreateAction size="sm" onClick={() => setVendorOpen({})}>Add Vendor</MobileCreateAction>
          </div>
        </CardHeader>
        <CardBody className="p-0">
          {loading ? (
            <div className="p-6 text-14 text-[var(--text-tertiary)]">Loading vendors...</div>
          ) : (
            <Table layout="records">
              <THead>
                <TR>
                  <TH>Vendor</TH>
                  <TH>Entity Type</TH>
                  <TH>1099 Eligible</TH>
                  <TH>W-9 / TIN</TH>
                  <TH align="right">Reportable {taxYear}</TH>
                  <TH align="right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                {vendors.length === 0 ? (
                  <TR><TD colSpan={6} className="text-center text-[var(--text-tertiary)] py-6">No vendors added yet.</TD></TR>
                ) : vendors.map((v) => (
                  <TR key={v.id}>
                    <TD>
                      <div className="font-medium text-[var(--text-primary)]">{v.display_name}</div>
                      {v.legal_name ? <div className="text-14 text-[var(--text-tertiary)]">{v.legal_name}</div> : null}
                    </TD>
                    <TD data-label="Entity" className="text-[var(--text-secondary)]">{v.entity_type}</TD>
                    <TD data-label="1099">{v.is_1099_eligible ? <Badge tone="warn">1099-NEC</Badge> : <Badge tone="neutral">No</Badge>}</TD>
                    <TD className="text-[var(--text-secondary)]">
                      {v.w9_received_at ? `W-9 ${v.w9_received_at}` : "Missing W-9"}
                      {v.tin_last4 ? ` · ***-${v.tin_last4}` : ""}
                    </TD>
                    <TD data-label={`Reportable ${taxYear}`} align="right" nums className="font-mono whitespace-nowrap">
                      {formatCents(reportable.get(v.id)?.total_paid_cents || 0)}
                      {reportable.get(v.id)?.filing_required ? <Badge tone="warn" className="ml-2 font-sans">File 1099</Badge> : null}
                    </TD>
                    <TD align="right"><Button size="sm" onClick={() => setVendorOpen(v)}>Edit</Button></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
          <UnlinkedEntries summary={summary1099} />
        </CardBody>
      </Card>

      {confirmDialog}
      {vendorOpen && <VendorDialog vendor={vendorOpen} onClose={() => setVendorOpen(null)} onSaved={handleVendorSaved} />}
    </div>
  );
}
