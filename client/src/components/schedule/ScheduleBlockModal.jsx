// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { X, Trash2 } from "lucide-react";
import { Button, Card, Input, Select, UiSurface } from "../ui";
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
    <UiSurface density="touch"
      className="ui-dialog fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/40"
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-block-modal-title"
    >
      <Card className="w-full max-w-xl max-h-[90dvh] overflow-y-auto shadow-lg [overflow-wrap:anywhere]">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 px-4 py-2 border-b border-[var(--border-default)] bg-surface-card">
          <h2 id="schedule-block-modal-title" className="text-18 font-semibold text-ink-primary">
            Schedule Block &amp; Reminder
          </h2>
          <Button variant="ghost"
            onClick={onClose}
            aria-label="Close"
            className="ui-icon-action"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="p-4 space-y-5">
          <p className="text-14 text-ink-secondary">
            Blocks auto-dispatch, day-replan, and capacity-mode scheduling during this window and sends a phone push banner and portal bell before it starts.
          </p>

          {error && (
            <div role="alert" className="text-14 text-alert-fg">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-3">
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
              <div>
                <label htmlFor="block-start" className="block text-14 font-medium text-ink-primary mb-1">
                  Start (ET)
                </label>
                <Input
                  id="block-start"
                  type="time"
                  required
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="block-end" className="block text-14 font-medium text-ink-primary mb-1">
                  End (ET)
                </label>
                <Input
                  id="block-end"
                  type="time"
                  required
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                />
              </div>
            </div>

            <div>
              <label htmlFor="block-reminder" className="block text-14 font-medium text-ink-primary mb-1">
                Phone &amp; Bell Alert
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
                Notes (optional)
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

            <div className="pt-1 flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button type="submit" className="flex-1 !px-2 sm:flex-none sm:!px-4" disabled={saving || !technicianId}>
                {saving ? "Saving..." : "Block Time & Set Alert"}
              </Button>
            </div>
          </form>

          <div className="border-t border-[var(--border-default)] pt-4">
            <h3 className="text-16 font-semibold text-ink-primary mb-2">Upcoming Blocks</h3>
            {loading ? (
              <p className="text-14 text-ink-secondary">Loading blocks...</p>
            ) : blocks.length === 0 ? (
              <p className="text-14 text-ink-secondary">No upcoming schedule blocks.</p>
            ) : (
              <ul className="divide-y divide-[var(--border-default)] rounded-[14px] bg-surface-page">
                {blocks.map((b) => (
                  <li key={b.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                    <div className="min-w-0">
                      <p className="text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">{b.title}</p>
                      <p className="text-14 text-ink-secondary">
                        {b.date} · {formatTime12(b.start_time)}–{formatTime12(b.end_time)} ET · {b.technician_name}
                      </p>
                      <p className="text-14 text-ink-secondary">
                        {b.reminder_minutes_before == null
                          ? "No alert"
                          : b.reminder_sent_at
                            ? "Alert sent"
                            : `Alert ${b.reminder_minutes_before}m before`}
                      </p>
                    </div>
                    <Button variant="ghost"
                      onClick={() => handleDelete(b.id)}
                      disabled={deletingId === b.id}
                      aria-label={`Remove ${b.title}`}
                      className="ui-icon-action"
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Card>
    </UiSurface>
  );
}
