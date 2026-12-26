// admin-ui-standard: v1
import { useEffect, useId, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Radio, Select, UiSurface } from "../../../components/ui";
import { formatETDate } from "../../../lib/timezone";
import { StatList, adminFetch, errMessage, fmt, weekWords } from "./staffShared";

// Hire turns a prospective placeholder into an active staff account that signs in with its linked
// company Google address and nothing else: no password and no email. Email and first day are
// required; the rest is prefilled from the row. The parent sends the request; a refusal shows here
// and keeps the dialog open.
export function HireStaffDialog({ tech, error, submitting, onCancel, onConfirm }) {
  const [form, setForm] = useState(() => ({
    name: tech.name || "", email: tech.email || "", phone: tech.phone || "",
    hireDate: tech.hire_date ? String(tech.hire_date).split("T")[0] : "",
    payRate: tech.pay_rate != null ? String(tech.pay_rate) : "",
    jobTitle: tech.job_title || "", employmentType: tech.employment_type || "",
  }));
  const [showRequired, setShowRequired] = useState(false);
  const missing = !form.name.trim() || !form.email.trim() || !form.hireDate;
  const set = (key) => (event) => {
    const value = event.target.value;
    setForm((f) => ({ ...f, [key]: value }));
  };
  const close = () => {
    if (!submitting) onCancel();
  };
  // Only a tap on Hire hires: the dialog has no form, so the phone's return key sends nothing.
  const submit = () => {
    if (missing) {
      setShowRequired(true);
      return;
    }
    // googleEmail is the Google address this form showed as the sign-in: the server refuses the press
    // when the row no longer holds exactly that.
    onConfirm({ ...Object.fromEntries(Object.entries(form).map(([key, v]) => [key, v.trim()])), googleEmail: tech.google_email });
  };
  const problem = (showRequired && missing && "Name, email and first day are required.") || error;
  const problemRef = useRef(null);
  // The message sits under the last field, where the pinned buttons can hide it on a phone.
  useEffect(() => {
    if (problem) problemRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [problem]);
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={close}>
        <DialogHeader>
          <DialogTitle>Hire {tech.name}</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-4">
          <p className="m-0 text-ui-body text-ink-secondary">
            They sign in with Google as {tech.google_email}. They get no password and no email is sent.
          </p>
          <Field label="Name" required>
            <Input value={form.name} onChange={set("name")} />
          </Field>
          <Field label="Email" required>
            <Input type="email" value={form.email} onChange={set("email")} />
          </Field>
          {/* The server keeps the number as typed: the example shows the form texts need. */}
          <Field label="Mobile phone">
            <Input type="tel" value={form.phone} onChange={set("phone")} placeholder="+19415551234" />
          </Field>
          <Field label="First day" required>
            <Input type="date" value={form.hireDate} onChange={set("hireDate")} />
          </Field>
          <Field label="Pay rate per hour">
            <Input type="number" min="0" step="0.01" inputMode="decimal" value={form.payRate} onChange={set("payRate")} />
          </Field>
          <Field label="Job title">
            <Input value={form.jobTitle} onChange={set("jobTitle")} />
          </Field>
          <Field label="Employment type">
            <Select value={form.employmentType} onChange={set("employmentType")}>
              <option value="">Not set</option>
              <option value="w2">W-2 employee</option>
              <option value="1099">1099 contractor</option>
            </Select>
          </Field>
          {problem && <p ref={problemRef} role="alert" className="m-0 text-ui-body text-alert-fg">{problem}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={submitting}>Cancel</Button>
          <Button onClick={submit} disabled={submitting} aria-busy={submitting || undefined}>
            {submitting ? "Hiring…" : "Hire"}
          </Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}

// Deactivate a staff member: they lose access, and every record stays. The parent sends the request;
// a refusal shows here and keeps the dialog open.
export function DeactivateStaffDialog({ tech, error, submitting, onCancel, onConfirm }) {
  const close = () => {
    if (!submitting) onCancel();
  };
  return (
    <UiSurface density="comfortable">
      <Dialog open size="sm" onClose={close}>
        <DialogHeader>
          <DialogTitle>Deactivate {tech.name}?</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-3">
          <p className="m-0 text-ui-body text-ink-primary">
            They will be signed out and can no longer access Staff tools. Historical time, payroll, job, and audit
            records will be kept.
          </p>
          {error && <p role="alert" className="m-0 text-ui-body text-alert-fg">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={submitting}>Cancel</Button>
          <Button onClick={onConfirm} disabled={submitting} aria-busy={submitting || undefined}>
            {submitting ? "Deactivating…" : "Deactivate"}
          </Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}

// One week of pay: its dates, then hours and days, then pay. Overtime hours show amber when there are any.
function EarningsWeek({ label, week }) {
  const headingId = useId();
  const hours = (minutes) => `${(minutes / 60).toFixed(2)}h`;
  return (
    <div role="group" aria-labelledby={headingId} className="grid gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 id={headingId} className="m-0 text-ui-body font-semibold text-ink-primary">{label}</h3>
        <span className="text-ui-caption text-ink-secondary">{weekWords(week.from)}</span>
      </div>
      <StatList
        stats={[
          ["Regular", hours(week.regularMinutes)],
          ["Overtime", hours(week.overtimeMinutes), week.overtimeMinutes > 0 ? "warn" : undefined],
          ["Days", week.daysWorked],
          ["Regular pay", fmt(week.regularPay)],
          ["Overtime pay", fmt(week.overtimePay)],
          ["Gross", fmt(week.grossPay)],
        ]}
      />
    </div>
  );
}

// Pay for this week and last week, read when the dialog opens. The server anchors both weeks on
// Eastern time and does the maths: paid hours at the person's rate, overtime at 1.5 times. With no
// rate on file it uses a default rate, which the note names.
export function EarningsDialog({ tech, onClose, showToast }) {
  const [weeks, setWeeks] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // The parent makes a new showToast on every render: the ref keeps the read keyed on the person, so a
  // failure that re-renders the parent does not read again.
  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);
  useEffect(() => {
    let cancelled = false;
    setWeeks(null);
    setLoadError("");
    const read = (period) => adminFetch(`/admin/timetracking/technicians/${tech.id}/earnings?period=${period}`);
    Promise.all([read("this-week"), read("last-week")])
      .then((both) => {
        if (!cancelled) setWeeks(both);
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = errMessage(e);
        setLoadError(msg);
        showToastRef.current("Earnings failed: " + msg);
      });
    return () => {
      cancelled = true;
    };
  }, [tech.id, attempt]);
  const defaultRate = weeks?.[0]?.payRateSource === "default" ? weeks[0].payRate : null;
  return (
    <UiSurface density="comfortable">
      {/* A card at every width: two short weeks would leave a phone-sized sheet mostly empty. */}
      <Dialog open size="sm" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>Earnings for {tech.name}</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-6">
          {!weeks && !loadError && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading earnings…</p>}
          {loadError && (
            <div role="alert" className="grid justify-items-start gap-3">
              <p className="m-0 text-ui-body text-alert-fg">Could not load earnings: {loadError}</p>
              <Button onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
            </div>
          )}
          {weeks && (
            <>
              <EarningsWeek label="This week" week={weeks[0]} />
              <EarningsWeek label="Last week" week={weeks[1]} />
            </>
          )}
          {defaultRate != null && (
            <p className="m-0 text-ui-body text-warn-fg">No pay rate set: these use the default {fmt(defaultRate)}/hr. Set one with Edit.</p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Close</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}

const CAPABILITY_CHOICES = [
  ["qualified", "Qualified"],
  ["review_required", "Needs review"],
  ["off", "Off"],
];
// WDO inspection and Arborjet injection: a person is cleared or not.
const CLEARANCE_CHOICES = [
  ["qualified", "Cleared"],
  ["off", "Off"],
];

// One dispatch category or clearance: its name and who verified it, the choices, and an optional note.
function CapabilityRow({ row, onChange }) {
  const name = `capability-${row.service_category}`;
  const when = row.verified_at && formatETDate(row.verified_at, { month: "short", day: "numeric", year: "numeric" });
  const unverified = row.source === "system_default" ? "Default, not verified yet" : "Not verified";
  return (
    <fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
      <legend className="p-0 text-ui-body font-medium text-ink-primary">{row.label}</legend>
      <p className="m-0 text-ui-caption text-ink-secondary">
        {when ? `Verified ${when}${row.verified_by_name ? ` by ${row.verified_by_name}` : ""}` : unverified}
      </p>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {(row.clearance ? CLEARANCE_CHOICES : CAPABILITY_CHOICES).map(([value, label]) => (
          <Radio key={value} id={`${name}-${value}`} name={name} label={label} checked={row.state === value} onChange={() => onChange({ state: value })} />
        ))}
      </div>
      <Input aria-label={`${row.label} note`} placeholder="Note (optional)" maxLength={500} value={row.notes} onChange={(e) => onChange({ notes: e.target.value })} />
    </fieldset>
  );
}

// What auto-dispatch may give this person, by category. Saving stamps the signed-in admin as verifier.
// A category turned Off never moves a visit: the toast counts the upcoming ones to reassign on the
// Schedule.
export function CapabilitiesDialog({ tech, onClose, onSaved, showToast }) {
  // `loaded` is what the server sent: changed rows and the stale-save check are worked out against it.
  const [loaded, setLoaded] = useState(null);
  const [rows, setRows] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  // A new attempt reads again: Retry, and after a save someone else beat.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setLoadError("");
    adminFetch(`/admin/timetracking/technicians/${tech.id}/capabilities`)
      .then((res) => {
        if (cancelled) return;
        setLoaded(res.capabilities || []);
        // Every unset category starts at "Needs review", so a save without touching a row still gives
        // auto-dispatch a real answer instead of the half credit of unset. An unset clearance blocks
        // nothing, so it shows as cleared.
        setRows((res.capabilities || []).map((c) => ({ ...c, state: c.state !== "unset" ? c.state : c.clearance ? "qualified" : "review_required", notes: c.notes || "" })));
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errMessage(e));
      });
    return () => (cancelled = true);
  }, [tech.id, attempt]);

  const save = async () => {
    // Only the rows this admin changed (and categories that had no row yet) are sent, each pinned to
    // the updated_at it was edited from: a save by someone else on another category is never reverted,
    // and one on the same category is refused (409) and read again.
    const byCat = new Map(loaded.map((c) => [c.service_category, c]));
    const dirty = rows.filter((r) => {
      const was = byCat.get(r.service_category);
      return !was || was.state === "unset" || was.state !== r.state || (was.notes || "") !== r.notes.trim();
    });
    if (!dirty.length) {
      showToast("No skill changes to save");
      onClose();
      return;
    }
    setSaving(true);
    try {
      const capabilities = dirty.map((r) => {
        const stamp = byCat.get(r.service_category)?.updated_at;
        return { service_category: r.service_category, state: r.state, notes: r.notes.trim() || null, expected_updated_at: stamp ? new Date(stamp).toISOString() : null };
      });
      const res = await adminFetch(`/admin/timetracking/technicians/${tech.id}/capabilities`, { method: "PUT", body: JSON.stringify({ capabilities }) });
      const count = res?.futureAssignedVisits?.length || 0;
      showToast(count ? `Skills saved — ${count} upcoming visit${count === 1 ? "" : "s"} in a category now off; reassign on the Schedule` : "Skills saved");
      onSaved();
      onClose();
    } catch (e) {
      const stale = e?.status === 409;
      showToast(stale ? "Someone else changed this technician's skills — reloaded, please review and save again" : "Failed: " + errMessage(e), { error: true });
      if (stale) setAttempt((n) => n + 1);
    }
    setSaving(false);
  };

  const close = () => !saving && onClose();
  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={close}>
        <DialogHeader>
          <DialogTitle>Skills for {tech.name}</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-6">
          {loadError && (
            <div role="alert" className="grid justify-items-start gap-3">
              <p className="m-0 text-ui-body text-alert-fg">Could not load skills: {loadError}</p>
              <Button onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
            </div>
          )}
          {!loadError && !rows && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading skills…</p>}
          {rows?.map((r) => (
            <CapabilityRow key={r.service_category} row={r} onChange={(patch) => setRows((prev) => prev.map((x) => (x.service_category === r.service_category ? { ...x, ...patch } : x)))} />
          ))}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving || !rows} aria-busy={saving || undefined}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
