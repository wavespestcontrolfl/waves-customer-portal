// admin-ui-standard: v1
import React, { useEffect, useMemo, useRef, useState } from "react";
import { X, Trash2 } from "lucide-react";
import { Button, Dialog, DialogBody, DialogHeader, DialogTitle, Input, Select, UiSurface, useConfirmDialog } from "../ui";
import { getAdminAuthToken } from "../../lib/adminAuth";
import { parseHHMMToMin } from "../../lib/arrivalWindowDisplay";
import { etNowMinutes, isETToday } from "../../lib/timezone";
import { minsToHHMM } from "./inlineReminders";
import { NOT_OCCUPYING, occupiedRange } from "./openHours";

const REMINDER_OPTIONS = [
  { value: "15", label: "15 min before (phone + bell)" },
  { value: "30", label: "30 min before (phone + bell)" },
  { value: "60", label: "1 hour before (phone + bell)" },
  { value: "0", label: "At start time (phone + bell)" },
  { value: "", label: "No alert (block schedule only)" },
];

function formatTime12(raw) {
  const m = /^(\d{2}):(\d{2})/.exec(String(raw || ""));
  if (!m) return raw || "";
  const h24 = Number(m[1]);
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

function blockAlertSummary(block) {
  if (block?.source === "lead_callback") {
    return "Reminder only · Callback alert 15m before";
  }
  if (block?.block_type === "reminder") {
    if (block.reminder_minutes_before == null) return "Reminder only";
    return block.reminder_sent_at ? "Reminder only · Alert sent" : `Reminder only · Alert ${block.reminder_minutes_before}m before`;
  }
  if (block?.reminder_minutes_before == null) return "No alert";
  return block.reminder_sent_at ? "Alert sent" : `Alert ${block.reminder_minutes_before}m before`;
}

function UpcomingBlocksSection({ loading, blocks, busy, onEdit, onDelete }) {
  if (!loading && blocks.length === 0) return null;
  return (
    <div className="border-t border-[var(--border-default)] pt-4">
      <h3 className="text-16 font-semibold text-ink-primary mb-2">Upcoming Blocks</h3>
      {loading ? (
        <p className="text-14 text-ink-secondary">Loading blocks...</p>
      ) : (
        <ul className="list-none m-0 p-0 divide-y divide-[var(--border-default)] rounded-[14px] bg-surface-page">
          {blocks.map((b) => (
            <li key={b.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">{b.title}</p>
                <p className="text-14 text-ink-secondary">
                  {b.date} · {formatTime12(b.start_time)}–{formatTime12(b.end_time)} ET · {b.technician_name}
                </p>
                <p className="text-14 text-ink-secondary">
                  {blockAlertSummary(b)}
                </p>
                {b.notes && (
                  <p className="text-14 text-ink-secondary [overflow-wrap:anywhere]">{b.notes}</p>
                )}
              </div>
              <div className="flex shrink-0">
                {/* A booked callback's row follows the callback. */}
                {b.block_type !== "reminder" && (
                  <Button type="button" variant="ghost" onClick={() => onEdit(b)} disabled={busy} aria-label={`Edit ${b.title}`}>Edit</Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => onDelete(b)}
                  disabled={busy}
                  aria-label={`Remove ${b.title}`}
                  className="ui-icon-action shrink-0"
                >
                  <Trash2 className="w-4 h-4" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The form's first half hour: from the open hour that was tapped, the end of the stop whose Block button opened it, or
// 2:00 PM. Opened from an hour or a stop, it goes past time that is gone and past visits that hold the person picked,
// unassigned ones too: the server refuses those.
function firstWindow(stop, technicianId, visits, date) {
  let start = parseHHMMToMin(stop?.openHour) ?? occupiedRange(stop)?.[1] ?? 14 * 60;
  if (stop) {
    if (isETToday(date)) start = Math.max(start, (Math.floor(etNowMinutes() / 15) + 1) * 15);
    const held = visits
      .filter((visit) => (visit.technicianId || technicianId) === technicianId && !NOT_OCCUPYING.has(visit.status))
      .map(occupiedRange).filter(Boolean).sort(([a], [b]) => a - b);
    for (const [from, to] of held) if (from < start + 30 && to > start) start = to;
  }
  return [start, start + 30].map((at) => minsToHHMM(Math.min(at, 23 * 60 + 59)));
}

async function sendBlocks(apiUrl, path, failed, options = {}) {
  const res = await fetch(`${apiUrl}/admin/schedule/blocks${path}`, {
    ...options,
    headers: { ...(options.body && { "Content-Type": "application/json" }), Authorization: `Bearer ${getAdminAuthToken()}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || failed);
  return data;
}

function BlockFormButtons({ editing, saving, ready, onCancel }) {
  return (
    <div className="pt-1 flex flex-wrap items-center justify-end gap-2">
      {editing && <Button variant="ghost" className="flex-1 sm:flex-none" disabled={saving} onClick={onCancel}>Cancel</Button>}
      <Button type="submit" className="flex-1 !px-2 sm:flex-none sm:!px-4" disabled={saving || !ready}>
        {saving ? "Saving..." : editing ? "Save" : "Block"}
      </Button>
    </div>
  );
}

// `stop`: the visit whose Block button opened this, `{ openHour, technicianId }` for a tapped hour, or none. `visits`: that day's.
export default function ScheduleBlockModal({
  open, stop, visits = [],
  onClose,
  onChanged,
  defaultDate,
  technicians = [],
  apiUrl = "/api",
}) {
  const [roster, setRoster] = useState([]);
  const activeStaff = (roster.length > 0 ? roster : technicians).filter((t) => t && t.active !== false);
  const [blocks, setBlocks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [error, setError] = useState("");
  const [technicianId, setTechnicianId] = useState(stop?.technicianId || "");
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(defaultDate || "");
  // The half hour follows the person picked, until a time is typed.
  const [typed, setTyped] = useState(null);
  const free = useMemo(() => firstWindow(stop, technicianId, visits, defaultDate), [technicianId]);
  const [startTime, endTime] = typed || free;
  const [reminderMinutes, setReminderMinutes] = useState("15");
  const [notes, setNotes] = useState("");
  const [editing, setEditing] = useState(null); // the saved block in the form, or none for a new one
  const [confirm, confirmDialog] = useConfirmDialog();
  const formRef = useRef(null);
  const fillForm = (block) => {
    setEditing(block);
    setTitle(block?.title || "");
    setNotes(block?.notes || "");
    setDate(block?.date || defaultDate || "");
    setTyped(block && [block.start_time.slice(0, 5), block.end_time.slice(0, 5)]);
    setReminderMinutes(block ? String(block.reminder_minutes_before ?? "") : "15");
    if (block) setTechnicianId(block.technician_id);
    setError("");
  };

  useEffect(() => {
    if (!open) return;
    fillForm(null);
    if (!technicianId && activeStaff.length > 0) setTechnicianId(activeStaff[0].id);
    let cancelled = false;
    async function load() {
      setLoading(true);
      try {
        const data = await sendBlocks(apiUrl, "", "Could not load schedule blocks.");
        if (!cancelled) {
          setBlocks(Array.isArray(data.blocks) ? data.blocks : []);
          if (Array.isArray(data.staff) && data.staff.length > 0) {
            setRoster(data.staff);
            setTechnicianId((prev) => (data.staff.some((person) => person.id === prev) ? prev : data.staff[0].id));
          }
        }
      } catch (err) {
        if (!cancelled) setError(err.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [open, defaultDate, apiUrl]);

  if (!open) return null;

  async function handleSubmit(e) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await sendBlocks(apiUrl, editing ? `/${editing.id}` : "", "Could not save schedule block.", {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify({
          technician_id: technicianId,
          title: title.trim(),
          date,
          start_time: startTime,
          end_time: endTime,
          reminder_minutes_before: reminderMinutes === "" ? null : Number(reminderMinutes),
          notes: notes.trim() || null,
        }),
      });
      onChanged?.();
      fillForm(null);
      onClose?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  function handleEdit(block) {
    fillForm(block);
    formRef.current?.scrollIntoView?.({ block: "start" });
  }

  async function handleDelete({ id, title: name }) {
    if (deletingId || !(await confirm(`Delete “${name}”?`, { confirmLabel: "Delete" }))) return;
    setDeletingId(id);
    setError("");
    try {
      await sendBlocks(apiUrl, `/${id}`, "Could not remove schedule block.", { method: "DELETE" });
      setBlocks((prev) => prev.filter((b) => b.id !== id));
      if (editing?.id === id) fillForm(null);
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <UiSurface density="touch" className="contents">
      <Dialog
        open={open}
        onClose={onClose}
        size="md"
        className="shadow-lg"
      >
        <DialogHeader className="flex items-center justify-between gap-2 px-4 py-3 border-[var(--border-default)]">
          <DialogTitle id="schedule-block-modal-title" className="font-semibold">
            {editing ? "Edit block" : "Block time"}
          </DialogTitle>
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            aria-label="Close"
            className="ui-icon-action shrink-0"
          >
            <X className="w-4 h-4" />
          </Button>
        </DialogHeader>

        <DialogBody className="p-4 space-y-5 [overflow-wrap:anywhere]">
          {error && (
            <div role="alert" className="text-14 text-alert-fg">
              {error}
            </div>
          )}

          <form ref={formRef} onSubmit={handleSubmit} className="space-y-3">
            <div>
              <label htmlFor="block-staff" className="block text-14 font-medium text-ink-primary mb-1">
                Who
              </label>
              <Select
                id="block-staff"
                value={technicianId}
                onChange={(e) => setTechnicianId(e.target.value)}
                required
              >
                {activeStaff.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label htmlFor="block-title" className="block text-14 font-medium text-ink-primary mb-1">
                Title
              </label>
              <Input
                id="block-title"
                type="text"
                maxLength={80}
                required
                placeholder="e.g. CareerSource OJT call"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 min-[380px]:grid-cols-2 sm:grid-cols-[1.3fr_1fr_1fr] gap-3">
              <div className="min-w-0 min-[380px]:col-span-2 sm:col-span-1">
                <label htmlFor="block-date" className="block text-14 font-medium text-ink-primary mb-1">
                  Date
                </label>
                <Input
                  id="block-date"
                  type="date"
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </div>
              <div className="min-w-0">
                <label htmlFor="block-start" className="block text-14 font-medium text-ink-primary mb-1">
                  Start (ET)
                </label>
                <Input
                  id="block-start"
                  type="time"
                  required
                  value={startTime}
                  onChange={(e) => setTyped([e.target.value, endTime])}
                />
              </div>
              <div className="min-w-0">
                <label htmlFor="block-end" className="block text-14 font-medium text-ink-primary mb-1">
                  End (ET)
                </label>
                <Input
                  id="block-end"
                  type="time"
                  required
                  value={endTime}
                  onChange={(e) => setTyped([startTime, e.target.value])}
                />
              </div>
            </div>

            <div>
              <label htmlFor="block-reminder" className="block text-14 font-medium text-ink-primary mb-1">
                Alert
              </label>
              <Select
                id="block-reminder"
                value={reminderMinutes}
                onChange={(e) => setReminderMinutes(e.target.value)}
              >
                {REMINDER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <label htmlFor="block-notes" className="block text-14 font-medium text-ink-primary mb-1">
                Notes
              </label>
              <Input
                id="block-notes"
                type="text"
                maxLength={255}
                placeholder="Call link, phone number, or prep note"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <BlockFormButtons editing={editing} saving={saving} ready={Boolean(technicianId)} onCancel={() => fillForm(null)} />
          </form>

          <UpcomingBlocksSection
            loading={loading}
            blocks={blocks}
            busy={saving || Boolean(deletingId)}
            onEdit={handleEdit}
            onDelete={handleDelete}
          />
        </DialogBody>
      </Dialog>
      {confirmDialog}
    </UiSurface>
  );
}
