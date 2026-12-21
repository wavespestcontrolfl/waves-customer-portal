// admin-ui-standard: v1
import { useState } from "react";
import {
  Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Textarea, UiSurface,
} from "../../../components/ui";
import { staffMondayET as getMonday } from "../../../lib/staffTimeDate";
import { etDatetimeLocalToISO, etDatetimeLocalValue, formatETDateTime } from "../../../lib/timezone";
import { sentenceCase } from "./staffShared";

const ENTRY_TYPES = ["shift", "job", "break", "drive", "admin_time"];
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
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!form.edit_reason || saving}>{saving ? "Saving…" : "Save changes"}</Button>
          </DialogFooter>
        </form>
      </Dialog>
    </UiSurface>
  );
}
