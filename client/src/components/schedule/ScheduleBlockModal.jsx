// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Input, Select } from "../ui";
import { getAdminAuthToken } from "../../lib/adminAuth";

const REMINDER_OPTIONS = [
  { value: "15", label: "15 min before (phone + bell)" },
  { value: "30", label: "30 min before (phone + bell)" },
  { value: "60", label: "1 hour before (phone + bell)" },
  { value: "0", label: "At start time (phone + bell)" },
  { value: "", label: "No alert (block schedule only)" },
];

const LABEL = "block text-14 font-medium text-zinc-800 mb-1";

function formatTime12(raw) {
  const m = /^(\d{2}):(\d{2})/.exec(String(raw || ""));
  if (!m) return raw || "";
  const h24 = Number(m[1]);
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

export default function ScheduleBlockModal({
  open,
  onClose,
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
  const [technicianId, setTechnicianId] = useState("");
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(defaultDate || "");
  const [startTime, setStartTime] = useState("14:00");
  const [endTime, setEndTime] = useState("14:30");
  const [reminderMinutes, setReminderMinutes] = useState("15");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    if (!open) return;
    setDate(defaultDate || "");
    if (!technicianId && activeStaff.length > 0) {
      setTechnicianId(activeStaff[0].id);
    }
    setError("");
    let cancelled = false;
    async function load() {
      setLoading(true);
      try {
        const res = await fetch(`${apiUrl}/admin/schedule/blocks`, {
          headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Could not load schedule blocks.");
        if (!cancelled) {
          setBlocks(Array.isArray(data.blocks) ? data.blocks : []);
          if (Array.isArray(data.staff) && data.staff.length > 0) {
            setRoster(data.staff);
            setTechnicianId((prev) => prev || data.staff[0].id);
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
      const res = await fetch(`${apiUrl}/admin/schedule/blocks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getAdminAuthToken()}`,
        },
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
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save schedule block.");
      setBlocks((prev) =>
        [...prev, data.block].sort((a, b) => `${a.date} ${a.start_time}`.localeCompare(`${b.date} ${b.start_time}`)),
      );
      setTitle("");
      setNotes("");
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id) {
    if (deletingId) return;
    setDeletingId(id);
    setError("");
    try {
      const res = await fetch(`${apiUrl}/admin/schedule/blocks/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not remove schedule block.");
      setBlocks((prev) => prev.filter((b) => b.id !== id));
    } catch (err) {
      setError(err.message);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <Dialog open onClose={onClose} size="lg">
      <DialogHeader className="flex items-start justify-between gap-3">
        <DialogTitle>Schedule Block &amp; Reminder</DialogTitle>
        <Button variant="ghost" density="comfortable" onClick={onClose}>
          Close
        </Button>
      </DialogHeader>
      <DialogBody className="space-y-5 text-zinc-900">
        <p className="text-14 text-ink-secondary">
          Blocks auto-dispatch, day-replan, and capacity-mode scheduling during this window and sends a phone push banner and portal bell before it starts.
        </p>

        {error && (
          <div role="alert" className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-14 text-red-800">
            {error}
          </div>
        )}

        <form id="schedule-block-form" onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label htmlFor="block-staff" className={LABEL}>Who</label>
            <Select
              id="block-staff"
              density="comfortable"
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
            <label htmlFor="block-title" className={LABEL}>Title</label>
            <Input
              id="block-title"
              density="comfortable"
              maxLength={80}
              required
              placeholder="e.g. CareerSource OJT call"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="min-w-0">
              <label htmlFor="block-date" className={LABEL}>Date</label>
              <Input
                id="block-date"
                type="date"
                density="comfortable"
                required
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="block-start" className={LABEL}>Start (ET)</label>
              <Input
                id="block-start"
                type="time"
                density="comfortable"
                required
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="block-end" className={LABEL}>End (ET)</label>
              <Input
                id="block-end"
                type="time"
                density="comfortable"
                required
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label htmlFor="block-reminder" className={LABEL}>Phone &amp; Bell Alert</label>
            <Select
              id="block-reminder"
              density="comfortable"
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
            <label htmlFor="block-notes" className={LABEL}>Notes (optional)</label>
            <Input
              id="block-notes"
              density="comfortable"
              maxLength={255}
              placeholder="Call link, phone number, or prep note"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </form>

        <div className="border-t border-zinc-200 pt-4">
          <h3 className="text-14 font-semibold text-zinc-900 mb-2">Upcoming Blocks</h3>
          {loading ? (
            <p className="text-14 text-zinc-500">Loading blocks...</p>
          ) : blocks.length === 0 ? (
            <p className="text-14 text-zinc-500">No upcoming schedule blocks.</p>
          ) : (
            <ul className="divide-y divide-zinc-200 border-hairline border-solid border-zinc-200 rounded-sm">
              {blocks.map((b) => (
                <li key={b.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-14 font-medium text-zinc-900 [overflow-wrap:anywhere]">{b.title}</p>
                    <p className="text-14 text-zinc-600">
                      {b.date} · {formatTime12(b.start_time)}–{formatTime12(b.end_time)} ET · {b.technician_name}
                    </p>
                    <p className="text-14 text-zinc-500">
                      {b.reminder_minutes_before == null
                        ? "No alert"
                        : b.reminder_sent_at
                          ? "Alert sent"
                          : `Alert ${b.reminder_minutes_before}m before`}
                    </p>
                  </div>
                  <Button variant="ghost" density="comfortable"
                    onClick={() => handleDelete(b.id)}
                    disabled={deletingId === b.id}
                    aria-label={`Remove ${b.title}`}
                    className="w-11 shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogBody>
      <DialogFooter className="max-md:portrait:pb-[140px] max-md:!grid max-md:grid-cols-2">
        <Button variant="ghost" density="comfortable" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" form="schedule-block-form" density="comfortable" disabled={saving || !technicianId}>
          {saving ? "Saving..." : "Block Time & Set Alert"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
