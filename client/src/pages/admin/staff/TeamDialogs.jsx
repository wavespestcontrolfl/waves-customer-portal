// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, UiSurface } from "../../../components/ui";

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
