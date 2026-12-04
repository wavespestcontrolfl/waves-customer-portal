import React, { useEffect, useState } from "react";
import { X, Bell, Trash2 } from "lucide-react";
import { Button } from "../ui";
import { getAdminAuthToken } from "../../lib/adminAuth";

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
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/40"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-block-modal-title"
    >
      <div className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-md border-hairline border-solid border-zinc-200 bg-white shadow-lg">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-zinc-200 bg-white">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-zinc-700" />
            <h2 id="schedule-block-modal-title" className="text-15 font-semibold text-zinc-900">
              Schedule Block &amp; Reminder
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-sm inline-flex items-center justify-center text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-5">
          <p className="text-14 text-zinc-600">
            Blocks auto-dispatch, day-replan, and capacity-mode scheduling during this window and sends a phone push banner and portal bell before it starts.
          </p>

          {error && (
            <div role="alert" className="rounded-sm border border-red-200 bg-red-50 px-3 py-2 text-14 text-red-800">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <label htmlFor="block-staff" className="block text-14 font-medium text-zinc-800 mb-1">
                Who
              </label>
              <select
                id="block-staff"
                value={technicianId}
                onChange={(e) => setTechnicianId(e.target.value)}
                required
                className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
              >
                {activeStaff.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="block-title" className="block text-14 font-medium text-zinc-800 mb-1">
                Title
              </label>
              <input
                id="block-title"
                type="text"
                maxLength={80}
                required
                placeholder="e.g. CareerSource OJT call"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor="block-date" className="block text-14 font-medium text-zinc-800 mb-1">
                  Date
                </label>
                <input
                  id="block-date"
                  type="date"
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
                />
              </div>
              <div>
                <label htmlFor="block-start" className="block text-14 font-medium text-zinc-800 mb-1">
                  Start (ET)
                </label>
                <input
                  id="block-start"
                  type="time"
                  required
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
                />
              </div>
              <div>
                <label htmlFor="block-end" className="block text-14 font-medium text-zinc-800 mb-1">
                  End (ET)
                </label>
                <input
                  id="block-end"
                  type="time"
                  required
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
                />
              </div>
            </div>

            <div>
              <label htmlFor="block-reminder" className="block text-14 font-medium text-zinc-800 mb-1">
                Phone &amp; Bell Alert
              </label>
              <select
                id="block-reminder"
                value={reminderMinutes}
                onChange={(e) => setReminderMinutes(e.target.value)}
                className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
              >
                {REMINDER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="block-notes" className="block text-14 font-medium text-zinc-800 mb-1">
                Notes (optional)
              </label>
              <input
                id="block-notes"
                type="text"
                maxLength={255}
                placeholder="Call link, phone number, or prep note"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full h-10 rounded-sm border-hairline border-solid border-zinc-300 bg-white px-3 text-14 text-zinc-900"
              />
            </div>

            <div className="pt-1 flex justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                Close
              </Button>
              <Button type="submit" size="sm" disabled={saving || !technicianId}>
                {saving ? "Saving..." : "Block Time & Set Alert"}
              </Button>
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
                      <p className="text-14 font-medium text-zinc-900 truncate">{b.title}</p>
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
                    <button
                      type="button"
                      onClick={() => handleDelete(b.id)}
                      disabled={deletingId === b.id}
                      aria-label={`Remove ${b.title}`}
                      className="p-2 rounded-sm text-zinc-500 hover:text-red-700 hover:bg-zinc-100 disabled:opacity-50 flex-shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
