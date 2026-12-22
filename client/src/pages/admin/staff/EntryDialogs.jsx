// admin-ui-standard: v1
import { useState } from "react";
import {
  Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Textarea, UiSurface,
} from "../../../components/ui";
import { staffMondayET as getMonday } from "../../../lib/staffTimeDate";
import { etDateString, etDatetimeLocalToISO, etDatetimeLocalValue, formatETDateTime } from "../../../lib/timezone";
import { sentenceCase } from "./staffShared";

export const ENTRY_TYPES = ["shift", "job", "break", "drive", "admin_time"];
// A clock time in plain words: "Tue, Jul 7, 7:30 AM".
const whenWords = (iso) =>
  formatETDateTime(iso, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// An untouched clock field sends back the exact stored instant: a wall-clock
// string cannot tell the two 1 AM instants of a DST fall-back day apart, so
// re-deriving it would shift a repeated-hour entry by an hour.
const clockValue = (typed, stored) => {
  if (typed !== etDatetimeLocalValue(stored)) return etDatetimeLocalToISO(typed);
  return stored ? new Date(stored).toISOString() : null;
};

// Edit one time entry. The server refuses an entry in an approved or paid week, or
// one changed meanwhile: its reason shows here and the draft stays as typed.
export function EditEntryDialog({ entry, onClose, onSave, onOpenApprovals }) {
  const [form, setForm] = useState(() => ({
    id: entry.id, entry_type: entry.entry_type, notes: entry.notes || "", edit_reason: "",
    clock_in: etDatetimeLocalValue(entry.clock_in), clock_out: etDatetimeLocalValue(entry.clock_out),
  }));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));
  const approved = entry.approval_status === "approved";
  // The payroll week the server checks (staffWeekStartForWorkDate): the clock-in's Eastern Monday.
  const weekStart = entry.clock_in ? getMonday(new Date(entry.clock_in)) : null;
  const weekLink = onOpenApprovals && weekStart && (
    <Button type="button" variant="ghost" onClick={() => onOpenApprovals(weekStart)}>Open in Approvals</Button>
  );

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    const failure = await onSave({
      ...form,
      clock_in: clockValue(form.clock_in, entry.clock_in),
      clock_out: clockValue(form.clock_out, entry.clock_out),
    });
    if (failure) {
      setError(failure);
      setSaving(false);
    }
  };

  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={onClose}>
        <form onSubmit={save} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>Edit time entry</DialogTitle>
          </DialogHeader>
          <DialogBody className="grid gap-4">
            {approved && (
              <div className="grid justify-items-start gap-2 text-ui-caption text-warn-fg">
                <p>This entry&apos;s week is approved. Unlock the week in Approvals before you change it.</p>
                {weekLink}
              </div>
            )}
            {entry.original_clock_in && (
              <p className="text-ui-caption text-ink-secondary">
                Original: {whenWords(entry.original_clock_in)}
                {entry.original_clock_out ? ` to ${whenWords(entry.original_clock_out)}` : ", no clock-out"}
              </p>
            )}
            <Field label="Type">
              <Select value={form.entry_type} onChange={set("entry_type")}>
                {ENTRY_TYPES.map((type) => <option key={type} value={type}>{sentenceCase(type)}</option>)}
              </Select>
            </Field>
            <Field label="Clock in">
              <Input type="datetime-local" value={form.clock_in} onChange={set("clock_in")} />
            </Field>
            <Field label="Clock out">
              <Input type="datetime-local" value={form.clock_out} onChange={set("clock_out")} />
            </Field>
            <Field label="Notes">
              <Textarea rows={2} value={form.notes} onChange={set("notes")} />
            </Field>
            <Field label="Reason for the change" required>
              <Input autoComplete="off" value={form.edit_reason} onChange={set("edit_reason")} />
            </Field>
            {error && (
              <div role="alert" className="grid justify-items-start gap-2 text-ui-caption text-alert-fg">
                <p>{error}</p>
                {!approved && weekLink}
              </div>
            )}
          </DialogBody>
          <DialogFooter className="max-md:portrait:pb-[140px]">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!form.edit_reason || saving}>{saving ? "Saving…" : "Save changes"}</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </UiSurface>
  );
}

// A shift the technician never clocked: the office enters the Eastern date and the
// start and end times. They become instants here (the server takes instants only),
// and the server refuses overlaps and approved or paid weeks.
export function AddShiftDialog({ techs, defaultTechId, onClose, onSave }) {
  const [form, setForm] = useState(() => ({
    technician_id: defaultTechId || "", date: etDateString(), start: "08:00", end: "17:00", notes: "", edit_reason: "",
  }));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));
  const complete = form.technician_id && form.date && form.start && form.end && form.edit_reason.trim();

  const submit = async (event) => {
    event.preventDefault();
    const clockIn = etDatetimeLocalToISO(`${form.date}T${form.start}`);
    const clockOut = etDatetimeLocalToISO(`${form.date}T${form.end}`);
    if (!clockIn || !clockOut) {
      setError("Enter a valid date, start time and end time.");
      return;
    }
    setSaving(true);
    setError("");
    const failure = await onSave({
      technician_id: form.technician_id,
      clock_in: clockIn,
      clock_out: clockOut,
      notes: form.notes.trim() || undefined,
      edit_reason: form.edit_reason.trim(),
    });
    if (failure) {
      setError(failure);
      setSaving(false);
    }
  };

  return (
    <UiSurface density="comfortable">
      <Dialog open onClose={onClose}>
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>Add missed shift</DialogTitle>
          </DialogHeader>
          <DialogBody className="grid grid-cols-2 gap-4">
            <Field label="Tech" className="col-span-2">
              <Select value={form.technician_id} onChange={set("technician_id")}>
                <option value="">Choose a tech</option>
                {techs.map((tech) => <option key={tech.id} value={tech.id}>{tech.name}</option>)}
              </Select>
            </Field>
            <Field label="Date" className="col-span-2">
              <Input type="date" value={form.date} onChange={set("date")} />
            </Field>
            <Field label="Start time">
              <Input type="time" value={form.start} onChange={set("start")} />
            </Field>
            <Field label="End time">
              <Input type="time" value={form.end} onChange={set("end")} />
            </Field>
            <Field label="Notes" className="col-span-2">
              <Textarea rows={2} value={form.notes} onChange={set("notes")} />
            </Field>
            <Field label="Reason" required className="col-span-2">
              <Input autoComplete="off" value={form.edit_reason} onChange={set("edit_reason")} />
            </Field>
            {error && <p role="alert" className="col-span-2 text-ui-caption text-alert-fg">{error}</p>}
          </DialogBody>
          <DialogFooter className="max-md:portrait:pb-[140px]">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!complete || saving}>{saving ? "Adding…" : "Add shift"}</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </UiSurface>
  );
}
