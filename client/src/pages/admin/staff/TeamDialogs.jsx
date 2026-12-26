// admin-ui-standard: v1
import { useEffect, useId, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Tab, TabList, Tabs, UiSurface } from "../../../components/ui";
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

// The six groups, in the order of their tabs: [group, the tab's word].
const SKILL_TABS = [
  ["general", "Pest"], ["mosquito", "Mosquito"], ["lawn", "Lawn"], ["rodent", "Rodent"], ["exclusion", "Exclusion"], ["termite", "Termite"],
];

// One line: the name left, its setting right.
function SkillLine({ label, strong = false, value, choices, onChange }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className={`min-w-0 text-ui-body text-ink-primary ${strong ? "font-semibold" : "font-medium"}`}>{label}</span>
      <div className="w-40 shrink-0">
        <Select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
          {choices.map(([key, word]) => <option key={key} value={key} disabled={key === "mixed"}>{word}</option>)}
        </Select>
      </div>
    </div>
  );
}

// The tabs, and the open one: a line that sets every job, a line per job, and the tab's note. A clearance (WDO, Arborjet) keeps its own
// setting when "All" changes.
function SkillTabs({ group, setGroup, rows, setRows }) {
  const word = SKILL_TABS.find(([key]) => key === group)[1];
  const lines = rows.filter((r) => r.group === group && r.service_category !== group);
  const jobs = lines.filter((r) => !r.clearance);
  const note = rows.find((r) => r.service_category === group);
  const mixed = jobs.some((r) => r.state !== jobs[0].state);
  const set = (picked, patch) => setRows((prev) => prev.map((r) => (picked.some((p) => p.service_category === r.service_category) ? { ...r, ...patch } : r)));
  return (
    <>
      <Tabs value={group} onValueChange={setGroup} variant="section">
        <TabList scrollable aria-label="Skill groups">
          {SKILL_TABS.map(([key, label]) => <Tab key={key} value={key}>{label}</Tab>)}
        </TabList>
      </Tabs>
      <SkillLine
        strong
        label={`All ${word.toLowerCase()} jobs`}
        value={mixed ? "mixed" : jobs[0]?.state}
        choices={mixed ? [["mixed", "Mixed"], ...CAPABILITY_CHOICES] : CAPABILITY_CHOICES}
        onChange={(state) => set(jobs, { state })}
      />
      <hr className="m-0 w-full border-0 border-t border-hairline border-zinc-200" />
      <div className="grid gap-2">
        {lines.map((r) => (
          <SkillLine key={r.service_category} label={r.label} value={r.state} choices={r.clearance ? CLEARANCE_CHOICES : CAPABILITY_CHOICES} onChange={(state) => set([r], { state })} />
        ))}
      </div>
      {note && <Input aria-label={`${word} note`} placeholder="Note" maxLength={500} value={note.notes} onChange={(e) => set([note], { notes: e.target.value })} />}
    </>
  );
}

// What changed in a row since it was read, as the save sends it, or null. A group's own row carries only the tab's
// note: the server works out its setting from the jobs. Each entry is pinned to the updated_at it was edited from.
function changedSkill(row, was) {
  const notes = row.notes.trim();
  const isGroup = row.service_category === row.group;
  if (isGroup ? (was.notes || "") === notes : was.state === row.state) return null;
  return {
    service_category: row.service_category,
    ...(isGroup ? { notes: notes || null } : { state: row.state }),
    expected_updated_at: was.updated_at ? new Date(was.updated_at).toISOString() : null,
  };
}

// What auto-dispatch may give this person, by job. Saving stamps the signed-in admin as verifier.
// A job turned Off never moves a visit: the toast counts the upcoming ones to reassign on the
// Schedule.
export function CapabilitiesDialog({ tech, onClose, onSaved, showToast }) {
  // `loaded` is what the server sent: changed rows and the stale-save check are worked out against it.
  const [loaded, setLoaded] = useState(null);
  const [rows, setRows] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  // A new attempt reads again: Retry, and after a save someone else beat.
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState("general");

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setLoadError("");
    adminFetch(`/admin/timetracking/technicians/${tech.id}/capabilities`)
      .then((res) => {
        if (cancelled) return;
        setLoaded(res.capabilities || []);
        // Every unset job starts at "Needs review", so a save without touching a row still gives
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
    // Only the rows this admin changed (and jobs that had no row yet) are sent: a save by someone else on
    // another job is never reverted, and one on the same job is refused (409) and read again.
    const byKey = new Map(loaded.map((c) => [c.service_category, c]));
    const capabilities = rows.map((r) => changedSkill(r, byKey.get(r.service_category))).filter(Boolean);
    if (!capabilities.length) {
      showToast("No skill changes to save");
      onClose();
      return;
    }
    setSaving(true);
    try {
      const res = await adminFetch(`/admin/timetracking/technicians/${tech.id}/capabilities`, { method: "PUT", body: JSON.stringify({ capabilities }) });
      const count = res?.futureAssignedVisits?.length || 0;
      showToast(count ? `Skills saved — ${count} upcoming visit${count === 1 ? "" : "s"} for a job now off; reassign on the Schedule` : "Skills saved");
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
        <DialogBody className="grid grid-cols-[minmax(0,1fr)] content-start gap-4">
          {loadError && (
            <div role="alert" className="grid justify-items-start gap-3">
              <p className="m-0 text-ui-body text-alert-fg">Could not load skills: {loadError}</p>
              <Button onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
            </div>
          )}
          {!loadError && !rows && <p role="status" className="m-0 text-ui-body text-ink-secondary">Loading skills…</p>}
          {rows && <SkillTabs group={tab} setGroup={setTab} rows={rows} setRows={setRows} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving || !rows} aria-busy={saving || undefined}>{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
