// admin-ui-standard: v1
import { PayeeName } from "../../../components/admin/BrandLogo";
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Checkbox,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input,
  Select,
  useConfirmDialog,
} from "../../../components/ui";
import { etDateString, formatETDateOnly } from "../../../lib/timezone";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import ActionSlider from "../../../components/admin/ActionSlider";
import { getJson, postJson, patchJson, downloadCsv, formatCents } from "./api";
import ClosePacket from "./ClosePacket";
import { DisclosureRow, RecordRow } from "./LedgerRows";
import { previousMonth } from "./statementPeriods";

const ENTITY_OPTIONS = [
  ["unknown", "Unknown"],
  ["individual", "Individual or contractor"],
  ["sole_prop", "Sole proprietorship"],
  ["single_member_llc", "Single-member LLC"],
  ["partnership", "Partnership"],
  ["s_corp", "S corporation"],
  ["c_corp", "C corporation"],
  ["government", "Government agency"],
];
const ENTITY_LABEL = Object.fromEntries(ENTITY_OPTIONS);
const PERIOD_STATUS = { open: "Open", soft_closed: "Soft closed", locked: "Locked" };
// A month reads as the header's status line writes it ("October 2026"). Text that is not a month shows as typed.
const monthName = (month, options = { month: "long", year: "numeric" }) =>
  (/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? formatETDateOnly(`${month}-01`, options) : month);

const HEADING = "m-0 mb-1.5 text-14 font-medium text-[var(--text-secondary)]";
const FIELD_LABEL = "block text-14 font-medium text-[var(--text-secondary)] mb-1";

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
        {result.dry_run ? "Preview" : "Sync results"}, {formatETDateOnly(result.from)} to {formatETDateOnly(result.to)}
      </div>
      {buckets.map(([key, bucket]) => (
        <div key={key}>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[var(--text-secondary)]">
            <span className="sm:w-36 shrink-0 font-medium text-[var(--text-primary)]">{key.replace(/_/g, " ")}:</span>
            <span className="u-nums">
              {counts.filter(([field, , always]) => always || bucket[field]).map(([field, label]) => `${label} ${bucket[field]}`).join(", ")}
              {`, errors ${bucket.errors.length}`}
              {bucket.needs_review?.length ? `, needs review ${bucket.needs_review.length}` : ""}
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
          Contractors with no vendor record ({unmatched.length}): {unmatched.map((u) => `${u.vendor_name} (${formatCents(u.total_cents)})`).join(", ")}. Add them under Vendors so 1099-NEC totals are complete.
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
    <div className="mb-3">
      <h3 className={HEADING}>Contract labor entries with no vendor ({entries.length}, {formatCents(summary.unlinked_contractor_cents)})</h3>
      <Card className="overflow-hidden">
        {entries.map((u) => (
          <div key={u.entry_id} className="flex items-start justify-between gap-3 border-0 border-t border-solid border-[var(--border-subtle)] px-4 py-2 text-14 first:border-t-0">
            <span className="min-w-0">
              <span className="block text-[var(--text-primary)]">{u.memo}</span>
              <span className="block text-[var(--text-secondary)]">{formatETDateOnly(u.entry_date)}, Entry #{u.entry_number}</span>
            </span>
            <span className="shrink-0 u-nums text-[var(--text-primary)]">{formatCents(u.amount_cents)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}

function VendorFields({ form, tinOnFile, set }) {
  return (
    <>
      <div>
        <label className={FIELD_LABEL} htmlFor="v-name">Display name</label>
        <Input id="v-name" required value={form.displayName} onChange={(e) => set("displayName", e.target.value)} />
      </div>
      <div>
        <label className={FIELD_LABEL} htmlFor="v-legal">Legal name (per W-9)</label>
        <Input id="v-legal" value={form.legalName} onChange={(e) => set("legalName", e.target.value)} />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className={FIELD_LABEL} htmlFor="v-entity">Entity type</label>
          <Select id="v-entity" value={form.entityType} onChange={(e) => set("entityType", e.target.value)}>
            {ENTITY_OPTIONS.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
          </Select>
        </div>
        <div>
          <label className={FIELD_LABEL} htmlFor="v-w9">W-9 received date</label>
          <Input id="v-w9" type="date" value={form.w9ReceivedAt} onChange={(e) => set("w9ReceivedAt", e.target.value)} />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className={FIELD_LABEL} htmlFor="v-tin">TIN / EIN (encrypted, optional)</label>
          <Input id="v-tin" placeholder="9 digits" aria-describedby={tinOnFile ? "v-tin-on-file" : undefined} value={form.tin} onChange={(e) => set("tin", e.target.value)} />
          {tinOnFile ? <p id="v-tin-on-file" className="m-0 mt-1 text-14 text-[var(--text-secondary)]">On file, ending {tinOnFile}. Leave blank to keep it.</p> : null}
        </div>
        <div>
          <label className={FIELD_LABEL} htmlFor="v-email">Email</label>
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
          <DialogTitle>{vendor.id ? "Edit vendor" : "Add vendor"}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ActionFeedback error>{error}</ActionFeedback> : null}
          <VendorFields form={form} tinOnFile={vendor.tin_last4} set={(field, value) => setForm({ ...form, [field]: value })} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={saving}>Save</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

// One row per month. It opens to the month's note and the steps the month can take.
function MonthRows({ periods, busy, onStep }) {
  const [open, setOpen] = useState(null);
  if (!periods.length) {
    return <p className="m-0 px-4 py-6 text-center text-14 text-[var(--text-secondary)]">No accounting periods recorded yet.</p>;
  }
  return (
    <div>
      {periods.map((p) => (
        <DisclosureRow
          key={p.period_month}
          open={open === p.period_month}
          onToggle={() => setOpen(open === p.period_month ? null : p.period_month)}
          title={monthName(p.period_month)}
          meta={`${PERIOD_STATUS[p.status] || p.status}, ${p.entry_count} posted ${Number(p.entry_count) === 1 ? "entry" : "entries"}`}
        >
          <div className="space-y-2 bg-[var(--surface-hover)] px-4 py-3 text-14">
            <p className="m-0 text-[var(--text-secondary)]">{p.notes || "No note."}</p>
            <ActionSlider
              label={`Steps for ${monthName(p.period_month)}`}
              actions={[
                // Each step names its month: the month box above can hold a different one.
                p.status !== "locked" && { key: "lock", label: `Lock ${monthName(p.period_month, { month: "long" })}`, disabled: busy, onClick: () => onStep(p.period_month, "lock") },
                // Reopening asks for a reason first.
                p.status !== "open" && { key: "reopen", label: `Reopen ${monthName(p.period_month, { month: "long" })}`, quiet: true, disabled: busy, onClick: () => onStep(p.period_month, "reopen") },
              ]}
            />
          </div>
        </DisclosureRow>
      ))}
    </div>
  );
}

// Closing a month: which month, whether it is ready, and the steps it can take.
function CloseMonths({ periods, linkedMonth, syncs, onStepped }) {
  const today = etDateString(new Date());
  // Books close for a month that has ended, so the month box starts on last month, or on the month the link names.
  const [lockMonth, setLockMonth] = useState(linkedMonth || previousMonth(today));
  useEffect(() => { if (linkedMonth) setLockMonth(linkedMonth); }, [linkedMonth]);
  const [lockNotes, setLockNotes] = useState("");
  const [periodBusy, setPeriodBusy] = useState(false);
  const [periodOutcome, setPeriodOutcome] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();

  // A blank note keeps the month's existing note; a reopen sends the reason typed in the question.
  const handlePeriodAction = async (month, action, notes = "") => {
    const step = PERIOD_STEPS[action];
    const answer = await confirm(step.warning, { title: `${step.title} ${monthName(month)}?`, confirmLabel: step.confirmLabel, input: step.input });
    if (!answer) return;
    setPeriodBusy(true);
    setPeriodOutcome(null);
    try {
      await postJson(`/periods/${encodeURIComponent(month)}/${action}`, { notes: step.input ? answer : notes });
      setPeriodOutcome({ text: `${monthName(month)} is ${step.done}.` });
      if (notes) setLockNotes("");
      await onStepped();
    } catch (err) {
      setPeriodOutcome({ error: true, text: err.message || `Could not ${action} ${monthName(month)}.` });
    } finally {
      setPeriodBusy(false);
    }
  };

  return (
    <section>
      <h2 className={HEADING}>Close and lock months</h2>
      <div className="space-y-3">
        <Card>
          <CardBody className="space-y-3">
            <PeriodOutcome outcome={periodOutcome} />
            <div className="grid grid-cols-1 gap-3 sm:flex sm:flex-wrap sm:items-end">
              <div>
                <label className={FIELD_LABEL} htmlFor="lock-month">Month</label>
                <Input id="lock-month" type="month" placeholder="YYYY-MM" value={lockMonth} onChange={(e) => setLockMonth(e.target.value)} className="w-full sm:w-44" />
              </div>
              <div className="min-w-0 sm:flex-1 sm:min-w-[200px]">
                <label className={FIELD_LABEL} htmlFor="lock-notes">Close or lock note</label>
                <Input id="lock-notes" placeholder="e.g. Statements reconciled" value={lockNotes} onChange={(e) => setLockNotes(e.target.value)} />
              </div>
              <ActionSlider
                label="Steps for the month in the box"
                actions={[
                  { key: "close", label: "Soft close", disabled: periodBusy || !lockMonth, onClick: () => handlePeriodAction(lockMonth, "close", lockNotes) },
                  { key: "lock", label: "Lock month", disabled: periodBusy || !lockMonth, onClick: () => handlePeriodAction(lockMonth, "lock", lockNotes) },
                ]}
              />
            </div>
          </CardBody>
        </Card>
        <ClosePacket key={syncs} month={lockMonth} />
        <Card className="overflow-hidden">
          <MonthRows periods={periods} busy={periodBusy} onStep={handlePeriodAction} />
        </Card>
      </div>
      {confirmDialog}
    </section>
  );
}

// A missing W-9 blocks a filing only for a vendor who is due a 1099, so only there is it an alert.
// The W-9 comes first: it is the fact that gets acted on.
function vendorMeta(v, due) {
  const facts = [
    v.is_1099_eligible ? "1099-NEC" : "not tracked for 1099",
    ENTITY_LABEL[v.entity_type] || v.entity_type,
    v.tin_last4 && `TIN ending ${v.tin_last4}`,
    v.legal_name && v.legal_name !== v.display_name && `legal name ${v.legal_name}`,
  ].filter(Boolean).join(", ");
  if (v.w9_received_at) return `W-9 ${formatETDateOnly(v.w9_received_at)}, ${facts}`;
  return <><span className={due ? "text-alert-fg" : undefined}>Missing W-9</span>, {facts}</>;
}

// Vendors due a 1099 for the year come first: they are the filing list. A row opens the vendor,
// and its amount is what the year's 1099 summary counts for that vendor.
function VendorList({ vendors, reportable, taxYear, onOpen }) {
  if (!vendors.length) return <ActionFeedback>No vendors added yet.</ActionFeedback>;
  const due = (v) => Boolean(reportable.get(v.id)?.filing_required);
  const groups = [
    [`File a 1099 for ${taxYear}`, vendors.filter(due)],
    [`No 1099 due for ${taxYear}`, vendors.filter((v) => !due(v))],
  ];
  return groups.filter(([, list]) => list.length).map(([heading, list]) => (
    <div key={heading} className="mt-3 first:mt-0">
      <h3 className={HEADING}>{heading}</h3>
      <Card className="overflow-hidden">
        {list.map((v) => (
          <RecordRow key={v.id} popup title={<PayeeName of={v.display_name} />} meta={vendorMeta(v, due(v))} amount={formatCents(reportable.get(v.id)?.total_paid_cents || 0)} onOpen={() => onOpen(v)} />
        ))}
      </Card>
    </div>
  ));
}

// What stands between the books and a clean 1099 filing, in one line. Only what is open reads as an alert.
function Summary1099({ summary }) {
  if (!summary) return null;
  return (
    <p className="m-0 mb-2 text-14 text-[var(--text-secondary)]">
      1099-NEC threshold {formatCents(summary.threshold_cents)}
      {summary.missing_w9_count > 0 ? <span className="text-alert-fg">, due a 1099 with no W-9: {summary.missing_w9_count}</span> : null}
      {summary.unlinked_contractor_count > 0 ? <span className="text-alert-fg">, contract labor entries with no vendor: {summary.unlinked_contractor_count}</span> : null}
    </p>
  );
}

export default function VendorsAndPeriodsTab({ onChanged, linkedMonth = null }) {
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

  // Counts finished syncs. A sync changes the figures, so the packet loads again.
  const [syncs, setSyncs] = useState(0);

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
        setSyncs((count) => count + 1);
        await loadAll();
        onChanged?.();
        const failed = Object.values(res).reduce((n, bucket) => n + (bucket?.errors?.length || 0), 0);
        if (failed) setError(`Sync finished with errors (${failed}). The results below name each one.`);
        else setNotice("Sync completed.");
      }
    } catch (err) {
      setError(err.message || "Sync failed.");
    } finally {
      setSyncRunning(null);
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

      <CloseMonths
        periods={periods}
        linkedMonth={linkedMonth}
        syncs={syncs}
        onStepped={async () => { await loadAll(); onChanged?.(); }}
      />

      <section>
        <h2 className={HEADING}>Sync billing, expenses and payroll</h2>
        <Card>
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
              <div className="min-w-0">
                <label className={FIELD_LABEL} htmlFor="sync-from">From</label>
                <Input id="sync-from" type="date" value={syncFrom} onChange={(e) => setSyncFrom(e.target.value)} />
              </div>
              <div className="min-w-0">
                <label className={FIELD_LABEL} htmlFor="sync-to">To</label>
                <Input id="sync-to" type="date" value={syncTo} onChange={(e) => setSyncTo(e.target.value)} />
              </div>
              <ActionSlider
                label="Sync actions"
                className="col-span-2"
                actions={[
                  { key: "preview", label: "Preview", loading: syncRunning === "preview", disabled: Boolean(syncRunning), onClick: () => handleSync(true) },
                  { key: "sync", label: "Sync to ledger", loading: syncRunning === "sync", disabled: Boolean(syncRunning), onClick: () => handleSync(false) },
                ]}
              />
            </div>
            {syncResult ? <SyncResults result={syncResult} /> : null}
          </CardBody>
        </Card>
      </section>

      <section>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="m-0 text-14 font-medium text-[var(--text-secondary)]">Vendors</h2>
          <div className="flex items-center gap-2">
            {/* The select's own class is full width, and it comes later in the stylesheet than w-auto. */}
            <Select data-swipe-free aria-label="Tax year" value={taxYear} onChange={(e) => setTaxYear(e.target.value)} className="!w-auto">
              {[0, 1, 2].map((back) => <option key={back}>{Number(currentYear) - back}</option>)}
            </Select>
            <Button className="shrink-0 whitespace-nowrap" loading={exporting} onClick={handleExport1099}>Export</Button>
            <MobileCreateAction onClick={() => setVendorOpen({})}>Add vendor</MobileCreateAction>
          </div>
        </div>
        <Summary1099 summary={summary1099} />
        <UnlinkedEntries summary={summary1099} />
        {loading ? <ActionFeedback>Loading vendors...</ActionFeedback> : <VendorList vendors={vendors} reportable={reportable} taxYear={taxYear} onOpen={setVendorOpen} />}
      </section>

      {vendorOpen && <VendorDialog vendor={vendorOpen} onClose={() => setVendorOpen(null)} onSaved={handleVendorSaved} />}
    </div>
  );
}
