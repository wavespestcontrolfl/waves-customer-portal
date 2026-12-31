import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Field, Input, Select, useConfirmDialog } from "../../components/ui";
import { swipeHold } from "../../components/admin/PageSwipe";
import { adminFetch } from "../../lib/adminFetch";
import { requestReason } from "../../lib/requestReason";
// admin-ui-standard: v1

// Saves or deletes one record, one request at a time. A refusal stays on the open form.
export function useRecordSave({ onDone, onPendingChange }) {
  const actionRef = useRef(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onPendingChange?.(saving);
    return () => onPendingChange?.(false);
  }, [saving, onPendingChange]);
  const send = async (method, path, body, message) => {
    if (actionRef.current) return;
    actionRef.current = true;
    setError("");
    setSaving(true);
    try {
      const reply = await adminFetch(path, { method, body });
      if (!reply.ok) throw new Error(requestReason((await reply.json().catch(() => ({})))?.error, reply.status, method));
      onDone(message);
    } catch (e) {
      setError(`${method === "DELETE" ? "Delete" : "Save"} failed: ${e.message || "Request failed"}`);
    } finally {
      setSaving(false);
      actionRef.current = false;
    }
  };
  return { error, saving, send };
}

const WHOLE = { type: "number", min: "1", step: "1" };
const FIELDS = [
  ["interval_miles", "Every (miles)", WHOLE], ["interval_hours", "Every (hours)", WHOLE],
  ["interval_months", "Every (months)", WHOLE], ["interval_days", "Every (days)", WHOLE],
  ["next_due_miles", "Next due (miles)", WHOLE], ["next_due_hours", "Next due (hours)", { type: "number", min: "0", step: "0.1" }],
  ["next_due_at", "Next due (date)", { type: "date" }], ["estimated_cost", "Estimated cost ($)", { type: "number", min: "0", step: "0.01" }],
];
const PRIORITIES = [["low", "Low"], ["normal", "Normal"], ["high", "High"], ["critical", "Critical"]];
// A vehicle counts miles and anything else counts hours, unless the schedule already counts the other.
const shownFields = (vehicle, record) => FIELDS.filter(([key]) => record?.[key] || !key.endsWith(vehicle ? "_hours" : "_miles"));
const scheduleForm = record => ({
  task_name: record?.task_name || "",
  priority: record?.priority || "normal",
  ...Object.fromEntries(FIELDS.map(([key]) => [key, key === "next_due_at" ? String(record?.[key] || "").slice(0, 10) : record?.[key] ?? ""])),
});

export default function MaintenanceScheduleForm({ record, equipmentId, vehicle, onDone, onPendingChange }) {
  const { error, saving, send } = useRecordSave({ onDone, onPendingChange });
  const [form, setForm] = useState(() => scheduleForm(record));
  const [confirm, confirmDialog] = useConfirmDialog();
  const set = (key, value) => setForm(now => ({ ...now, [key]: value }));
  const own = `/admin/equipment-maintenance/schedules/${record?.id}`;
  const save = () => record
    ? send("PUT", own, form, "Schedule saved")
    : send("POST", `/admin/equipment-maintenance/${equipmentId}/schedules`, form, "Schedule added");
  const remove = async () => {
    if (await confirm(`Delete the “${record.task_name}” schedule? Its alerts close. Past maintenance stays.`, { confirmLabel: "Delete" })) send("DELETE", own, undefined, "Schedule deleted");
  };
  return <div {...swipeHold(true)} className="mt-4">
      {error && <ActionFeedback error className="mb-4">{error}</ActionFeedback>}
      {confirmDialog}
      {!record && <h2 className="mb-3 text-18 font-medium text-ink-primary">Add schedule</h2>}
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="Task" required className="col-span-2 min-w-0">
          <Input value={form.task_name} onChange={e => set("task_name", e.target.value)} disabled={saving} maxLength={200} />
        </Field>
        {shownFields(vehicle, record).map(([key, label, input]) => <Field key={key} label={label} className="min-w-0">
          <Input {...input} value={form[key]} onChange={e => set(key, e.target.value)} disabled={saving} />
        </Field>)}
        <Field label="Priority" className="col-span-2 min-w-0">
          <Select value={form.priority} onChange={e => set("priority", e.target.value)} disabled={saving}>
            {PRIORITIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>
      </div>
      <div className="mt-3 flex gap-2 [&>*]:flex-1 md:[&>*]:flex-none">
        <Button type="button" variant="primary" disabled={saving || !form.task_name.trim()} loading={saving} onClick={save}>Save</Button>
        {record && <Button type="button" variant="ghost" disabled={saving} onClick={remove}>Delete</Button>}
      </div>
    </div>;
}
