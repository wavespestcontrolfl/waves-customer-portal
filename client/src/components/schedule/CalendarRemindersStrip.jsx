import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Check,
  Clock,
  ExternalLink,
  MapPin,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { filterOutInlinedReminders } from "./inlineReminders";

function formatTime12(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return "";
  const [hStr, mStr] = hhmm.split(":");
  const h = Number(hStr);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${suffix}`;
}

function mapsUrl(address) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

function partitionReminders(items, currentUserId, isAdmin) {
  const pending = [];
  const active = [];
  const completed = [];
  for (const item of items) {
    if (item.status === "pending_approval") {
      pending.push(item);
    } else if (item.status === "completed") {
      completed.push(item);
    } else if (item.status === "active") {
      const ownOrAdmin = isAdmin || !currentUserId || String(item.assignedToId) === String(currentUserId);
      if (ownOrAdmin) active.push(item);
    }
  }
  return { pending, active, completed };
}

function ReminderMetaLine({ item, selectedDate }) {
  const timeLabel = formatTime12(item.reminderTime);
  const showDate = item.reminderDate && selectedDate && item.reminderDate !== selectedDate;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-zinc-600">
      {timeLabel && (
        <span className="inline-flex items-center gap-1">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
          {timeLabel}
        </span>
      )}
      {showDate && <span>Date: {item.reminderDate}</span>}
      <span>For {item.assignedToName}</span>
      {item.createdById !== item.assignedToId && <span>From {item.createdByName}</span>}
    </div>
  );
}

function ReminderEditButton({ item, isBusy, onEdit }) {
  if (!onEdit) return null;
  return (
    <button type="button" disabled={isBusy} onClick={() => onEdit(item)} aria-label={`Edit ${item.title}`} className="inline-flex min-h-[44px] items-center rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50">Edit</button>
  );
}

function ReminderCard({
  item,
  selectedDate,
  isAdmin,
  busyId,
  onApprove,
  onStatusChange,
  onEdit,
}) {
  const isBusy = busyId === item.id;
  const isDriveBy = item.kind === "drive_by";
  const isPending = item.status === "pending_approval";
  const isCompleted = item.status === "completed";

  return (
    <div
      className={`rounded-lg border px-3 py-2.5 ${
        isPending
          ? "border-amber-300 bg-amber-50/70"
          : isCompleted
            ? "border-zinc-200 bg-zinc-50 text-zinc-500"
            : "border-zinc-200 bg-white"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[14px] font-medium ${
                isDriveBy ? "bg-sky-100 text-sky-900" : "bg-zinc-100 text-zinc-800"
              }`}
            >
              {isDriveBy ? (
                <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Bell className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {isDriveBy ? "Drive-by" : "Reminder"}
            </span>
            {isPending && (
              <span className="rounded-full bg-amber-200/80 px-2 py-0.5 text-[14px] font-medium text-amber-950">
                {isAdmin ? "Needs approval" : "Waiting on office"}
              </span>
            )}
          </div>
          <p
            className={`mt-1 text-[15px] font-medium ${
              isCompleted ? "line-through text-zinc-500" : "text-zinc-900"
            }`}
          >
            {item.title}
          </p>
          <ReminderMetaLine item={item} selectedDate={selectedDate} />
          {item.address && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[14px]">
              <span className="text-zinc-700">{item.address}</span>
              <a
                href={mapsUrl(item.address)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center gap-1 font-medium text-sky-700 underline underline-offset-2"
              >
                Open Maps
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
          )}
          {item.notes && <p className="mt-1 text-[14px] text-zinc-600">{item.notes}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {isPending && isAdmin && (
            <>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onApprove(item.id, "approve")}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-lg bg-emerald-700 px-3 py-2 text-[14px] font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <Check className="h-4 w-4" aria-hidden="true" />
                Approve
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onApprove(item.id, "decline")}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
              >
                <X className="h-4 w-4" aria-hidden="true" />
                Decline
              </button>
            </>
          )}
          {isPending && !isAdmin && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(item.id, "dismissed")}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              Cancel
            </button>
          )}
          {!isPending && !isCompleted && (
            <>
              <ReminderEditButton item={item} isBusy={isBusy} onEdit={onEdit} />
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onStatusChange(item.id, "completed")}
                className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-emerald-600 bg-white px-3 py-2 text-[14px] font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
              >
                <Check className="h-4 w-4" aria-hidden="true" />
                Done
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onStatusChange(item.id, "dismissed")}
                aria-label={`Dismiss ${item.title}`}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-50"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </>
          )}
          {isCompleted && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(item.id, "active")}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] text-zinc-700 hover:bg-zinc-50 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Reopen
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function normalizeTimeInput(value) {
  if (!value || typeof value !== "string") return "";
  const match = value.match(/^(\d{2}:\d{2})/);
  return match ? match[1] : "";
}

const DURATION_OPTIONS = [15, 30, 45, 60, 90, 120];

function buildInitialReminderState(initialValues, { date, defaultTime, defaultAssignedToId, currentUserId }) {
  const src = initialValues || {};
  const rawTime = src.reminderTime !== undefined ? src.reminderTime : defaultTime;
  const dur = Number(src.durationMinutes);
  return {
    kind: src.kind || "reminder",
    title: src.title || "",
    reminderDate: src.reminderDate || date,
    reminderTime: normalizeTimeInput(rawTime),
    durationMinutes: Number.isFinite(dur) && dur >= 15 ? dur : 30,
    address: src.address || "",
    notes: src.notes || "",
    assignedToId: src.assignedToId || defaultAssignedToId || currentUserId || "",
  };
}

function ReminderKindButtons({ kind, onChange }) {
  const btnCls = (active, activeCls) =>
    `inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 py-2 text-[14px] font-medium ${active ? activeCls : "border-zinc-300 bg-white text-zinc-700"}`;
  return (
    <div className="flex flex-wrap gap-2">
      <button type="button" onClick={() => onChange("reminder")} className={btnCls(kind === "reminder", "border-zinc-900 bg-zinc-900 text-white")}>
        <Bell className="h-4 w-4" aria-hidden="true" />
        Reminder
      </button>
      <button type="button" onClick={() => onChange("drive_by")} className={btnCls(kind === "drive_by", "border-sky-700 bg-sky-700 text-white")}>
        <MapPin className="h-4 w-4" aria-hidden="true" />
        Drive-by
      </button>
    </div>
  );
}

function ReminderFormFields({ state, setField, allowReassign, teammates }) {
  const { kind, title, reminderDate, reminderTime, durationMinutes, address, notes, assignedToId } = state;
  const durationOpts = DURATION_OPTIONS.includes(durationMinutes)
    ? DURATION_OPTIONS
    : [...DURATION_OPTIONS, durationMinutes].sort((a, b) => a - b);
  return (
    <div className="grid grid-cols-2 gap-3">
      <label className="col-span-2 block text-[14px] font-medium text-zinc-800">
        What is the reminder?
        <input
          type="text" required maxLength={160} value={title} onChange={(e) => setField("title", e.target.value)}
          placeholder={kind === "drive_by" ? "Drive-by address check or yard look" : "Call or supply reminder"}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-[15px] text-zinc-900"
        />
      </label>
      <label className="block text-[14px] font-medium text-zinc-800">
        Date
        <input
          type="date" required value={reminderDate} onChange={(e) => setField("reminderDate", e.target.value)}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2.5 text-[15px] text-zinc-900"
        />
      </label>
      <label className="block text-[14px] font-medium text-zinc-800">
        Time (optional)
        <input
          type="time" value={reminderTime} onChange={(e) => setField("reminderTime", e.target.value)}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2.5 text-[15px] text-zinc-900"
        />
      </label>
      <label className="block text-[14px] font-medium text-zinc-800">
        Duration
        <select
          value={durationMinutes} onChange={(e) => setField("durationMinutes", Number(e.target.value))}
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2.5 text-[15px] text-zinc-900"
        >
          {durationOpts.map((mins) => <option key={mins} value={mins}>{mins} min</option>)}
        </select>
      </label>
      {allowReassign && teammates.length > 0 && (
        <label className="block text-[14px] font-medium text-zinc-800">
          For teammate
          <select
            value={assignedToId} onChange={(e) => setField("assignedToId", e.target.value)}
            className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-2.5 text-[15px] text-zinc-900"
          >
            {teammates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
      )}
      <label className="col-span-2 block text-[14px] font-medium text-zinc-800">
        Address {kind === "drive_by" ? "(recommended for Maps)" : "(optional)"}
        <input
          type="text" maxLength={240} value={address} onChange={(e) => setField("address", e.target.value)}
          placeholder="Street address for Maps link"
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-[15px] text-zinc-900"
        />
      </label>
      <label className="col-span-2 block text-[14px] font-medium text-zinc-800">
        Notes (optional)
        <input
          type="text" maxLength={500} value={notes} onChange={(e) => setField("notes", e.target.value)}
          placeholder="Helpful context — never texted to customers"
          className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-[15px] text-zinc-900"
        />
      </label>
    </div>
  );
}

function AddReminderForm({
  date,
  defaultTime = "",
  defaultAssignedToId = "",
  initialValues = null,
  allowReassign = true,
  submitLabel = null,
  isAdmin,
  currentUserId,
  teammates,
  submitting,
  error,
  onSubmit,
  onDismiss = null,
  onCancel,
}) {
  const [form, setForm] = useState(() => buildInitialReminderState(initialValues, { date, defaultTime, defaultAssignedToId, currentUserId }));
  const setField = useCallback((key, val) => setForm((prev) => ({ ...prev, [key]: val })), []);

  useEffect(() => {
    if (!initialValues) setField("reminderDate", date);
  }, [date, initialValues, setField]);

  useEffect(() => {
    if (!form.assignedToId && teammates.length > 0) {
      const own = teammates.find((t) => String(t.id) === String(currentUserId));
      setField("assignedToId", own?.id || teammates[0].id);
    }
  }, [form.assignedToId, currentUserId, teammates, setField]);

  const needsApproval = Boolean(!initialValues && !isAdmin && form.assignedToId && currentUserId && String(form.assignedToId) !== String(currentUserId));
  const submitText = submitLabel || (needsApproval ? "Send for Approval" : "Save Reminder");

  const handleFormSubmit = (e) => {
    e.preventDefault();
    const trimmedTitle = form.title.trim();
    if (!trimmedTitle) return;
    onSubmit({
      kind: form.kind, title: trimmedTitle, reminderDate: form.reminderDate, reminderTime: form.reminderTime || null,
      durationMinutes: Number(form.durationMinutes) || 30, address: form.address.trim() || null, notes: form.notes.trim() || null,
      ...(allowReassign ? { assignedToId: form.assignedToId || currentUserId } : {}),
    });
  };

  return (
    <form onSubmit={handleFormSubmit} className="mt-3 space-y-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3">
      <ReminderKindButtons kind={form.kind} onChange={(k) => setField("kind", k)} />
      <ReminderFormFields state={form} setField={setField} allowReassign={allowReassign} teammates={teammates} />
      {needsApproval && <div role="note" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[14px] text-amber-950">Assigning to a teammate sends this to the office bell for approval first.</div>}
      {error && <div role="alert" className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-[14px] text-rose-900">{error}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={submitting || !form.title.trim()} className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-2 text-[14px] font-medium text-white hover:bg-zinc-800 disabled:opacity-50">{submitText}</button>
        <button type="button" disabled={submitting} onClick={onCancel} className="inline-flex min-h-[44px] items-center rounded-lg border border-zinc-300 bg-white px-4 py-2 text-[14px] font-medium text-zinc-700 hover:bg-zinc-100">Cancel</button>
        {onDismiss && <button type="button" disabled={submitting} onClick={onDismiss} className="ml-auto inline-flex min-h-[44px] items-center rounded-lg border border-rose-300 bg-white px-3.5 py-2 text-[14px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50">Dismiss</button>}
      </div>
    </form>
  );
}

function ReminderSectionList({
  pending,
  active,
  completed,
  showCompleted,
  onToggleCompleted,
  selectedDate,
  isAdmin,
  busyId,
  onApprove,
  onStatusChange,
  onEdit = null,
}) {
  const openItems = [...pending, ...active];
  return (
    <>
      {openItems.length > 0 && (
        <div className="mt-2.5 space-y-2">
          {openItems.map((item) => (
            <ReminderCard
              key={item.id}
              item={item}
              selectedDate={selectedDate}
              isAdmin={isAdmin}
              busyId={busyId}
              onApprove={onApprove}
              onStatusChange={onStatusChange}
              onEdit={onEdit}
            />
          ))}
        </div>
      )}
      {completed.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            onClick={onToggleCompleted}
            className="min-h-[44px] text-[14px] font-medium text-zinc-600 underline underline-offset-2"
          >
            {showCompleted ? `Hide completed (${completed.length})` : `Show completed (${completed.length})`}
          </button>
          {showCompleted && (
            <div className="mt-1.5 space-y-2">
              {completed.map((item) => (
                <ReminderCard
                  key={item.id}
                  item={item}
                  selectedDate={selectedDate}
                  isAdmin={isAdmin}
                  busyId={busyId}
                  onApprove={onApprove}
                  onStatusChange={onStatusChange}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

export function ReminderModalPanel({
  date,
  defaultTime = "",
  defaultAssignedToId = "",
  isAdmin = false,
  currentUserId = null,
  request,
  onCreated,
  onCancel,
  onSubmittingChange,
}) {
  const [teammates, setTeammates] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!request) return undefined;
    let cancelled = false;
    Promise.resolve(request("/admin/schedule/reminders/teammates"))
      .then((data) => {
        if (!cancelled) {
          setTeammates(Array.isArray(data?.teammates) ? data.teammates : []);
        }
      })
      .catch(() => {
        if (!cancelled) setTeammates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [request]);

  const handleSubmit = async (payload) => {
    if (!request) return;
    setSubmitting(true);
    onSubmittingChange?.(true);
    setError(null);
    try {
      const data = await request("/admin/schedule/reminders", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      onCreated?.(data?.reminder || data);
    } catch (err) {
      setError(err?.message || "Could not save reminder.");
    } finally {
      setSubmitting(false);
      onSubmittingChange?.(false);
    }
  };

  return (
    <div className="space-y-2">
      <p className="text-[14px] text-zinc-600">
        30 min on schedule · timed stops reserve their slot · no customer texts
      </p>
      <AddReminderForm
        date={date}
        defaultTime={defaultTime}
        defaultAssignedToId={defaultAssignedToId}
        isAdmin={isAdmin}
        currentUserId={currentUserId}
        teammates={teammates}
        submitting={submitting}
        error={error}
        onSubmit={handleSubmit}
        onCancel={onCancel}
      />
    </div>
  );
}

export function patchCalendarReminder(request, id, patch) {
  return request(`/admin/schedule/reminders/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function EditReminderModal({
  reminder,
  isAdmin = false,
  currentUserId = null,
  technicians = [],
  request,
  onSaved,
  onClose,
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => { setError(null); }, [reminder?.id]);
  useEffect(() => {
    if (!reminder || !onClose) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reminder, onClose]);
  if (!reminder) return null;

  const runPatch = async (patch, failMsg) => {
    if (!request) return;
    setSubmitting(true);
    setError(null);
    try {
      const data = await patchCalendarReminder(request, reminder.id, patch);
      onSaved?.(data?.reminder || data);
      onClose?.();
    } catch (err) {
      setError(err?.message || failMsg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit reminder"
      className="fixed inset-0 z-[120] flex items-start justify-center overflow-y-auto bg-black/40 px-3 pt-8 pb-44"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-xl border border-zinc-200 bg-white p-4 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[16px] font-bold text-zinc-900">Edit Reminder</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close edit reminder"
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-zinc-600 hover:bg-zinc-100"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <p className="mt-1 text-[14px] text-zinc-600">
          Timed stops reserve their slot · no customer texts
        </p>
        <AddReminderForm
          key={reminder.id}
          date={reminder.reminderDate}
          initialValues={reminder}
          allowReassign={isAdmin}
          submitLabel="Save Changes"
          isAdmin={isAdmin}
          currentUserId={currentUserId}
          teammates={technicians}
          submitting={submitting}
          error={error}
          onSubmit={(payload) => runPatch(payload, "Could not update reminder.")}
          onDismiss={() => runPatch({ status: "dismissed" }, "Could not dismiss reminder.")}
          onCancel={onClose}
        />
      </div>
    </div>
  );
}

function hasVisibleReminderContent({ pending, active, completed, showForm, error, loadError }) {
  return (
    pending.length > 0 ||
    active.length > 0 ||
    completed.length > 0 ||
    showForm ||
    Boolean(error) ||
    Boolean(loadError)
  );
}

function RemindersStripHeader({
  pendingCount,
  activeCount,
  allowCreate,
  showForm,
  onToggleForm,
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold text-zinc-900">Reminders &amp; Drive-Bys</h2>
        <span className="text-[14px] text-zinc-500">30 min on schedule · no texts</span>
        {pendingCount > 0 && (
          <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[14px] font-medium text-amber-900">
            {pendingCount} pending
          </span>
        )}
        {activeCount > 0 && (
          <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[14px] font-medium text-zinc-700">
            {activeCount} active
          </span>
        )}
      </div>
      {allowCreate && (
        <button
          type="button"
          onClick={onToggleForm}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-[14px] font-medium text-zinc-800 hover:bg-zinc-50"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add Reminder
        </button>
      )}
    </div>
  );
}

export default function CalendarRemindersStrip({
  date,
  isAdmin = false,
  role = null,
  currentUserId = null,
  staff = null,
  refreshKey = 0,
  allowCreate = true,
  hideWhenEmpty = false,
  inlineIds,
  onRemindersChange,
  onMutate,
  onEdit,
  request,
}) {
  const effectiveAdmin = isAdmin || role === "admin";
  const effectiveUserId = currentUserId || staff?.id || null;
  const [reminders, setReminders] = useState([]);
  const [teammates, setTeammates] = useState([]);
  const [showForm, setShowForm] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const reqSeqRef = useRef(0);
  const activeDateRef = useRef(date);
  activeDateRef.current = date;
  const lastDateRef = useRef(null);

  const loadReminders = useCallback(async ({ targetDate = activeDateRef.current } = {}) => {
    if (!request || !targetDate) return;
    const seq = ++reqSeqRef.current;
    try {
      const data = await request(`/admin/schedule/reminders?date=${encodeURIComponent(targetDate)}`);
      if (seq !== reqSeqRef.current || targetDate !== activeDateRef.current) return;
      setReminders(Array.isArray(data?.reminders) ? data.reminders : []);
      setLoadError(null);
    } catch {
      if (seq === reqSeqRef.current && targetDate === activeDateRef.current) {
        setLoadError("Could not load reminders.");
      }
    }
  }, [request]);

  useEffect(() => {
    const switchedDate = lastDateRef.current !== date;
    lastDateRef.current = date;
    if (switchedDate) {
      setReminders([]);
      setLoadError(null);
    }
    void loadReminders({ targetDate: date });
  }, [loadReminders, date, refreshKey]);

  const backgroundRefresh = useCallback(
    () => loadReminders({ targetDate: activeDateRef.current }),
    [loadReminders]
  );
  useVisiblePageRefresh(backgroundRefresh, { intervalMs: 60_000, enabled: Boolean(request && date) });

  const openForm = useCallback(async () => {
    setError(null);
    setShowForm(true);
    if (teammates.length === 0 && request) {
      try {
        const data = await request("/admin/schedule/reminders/teammates");
        setTeammates(Array.isArray(data?.teammates) ? data.teammates : []);
      } catch {
        setTeammates([]);
      }
    }
  }, [request, teammates.length]);

  const handleCreate = async (payload) => {
    if (!request) return;
    setSubmitting(true);
    setError(null);
    try {
      await request("/admin/schedule/reminders", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setShowForm(false);
      await loadReminders({ targetDate: activeDateRef.current });
      onMutate?.();
    } catch (err) {
      setError(err?.message || "Could not save reminder.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async (id, decision) => {
    if (!request) return;
    setBusyId(id);
    setError(null);
    try {
      await request(`/admin/schedule/reminders/${encodeURIComponent(id)}/approve`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
      await loadReminders({ targetDate: activeDateRef.current });
      onMutate?.();
    } catch (err) {
      setError(err?.message || "Could not update reminder approval.");
    } finally {
      setBusyId(null);
    }
  };

  const handleStatusChange = async (id, status) => {
    if (!request) return;
    setBusyId(id);
    setError(null);
    try { await patchCalendarReminder(request, id, { status }); await loadReminders({ targetDate: activeDateRef.current }); onMutate?.(); }
    catch (err) { setError(err?.message || "Could not update reminder."); }
    finally { setBusyId(null); }
  };
  const statusChangeRef = useRef(handleStatusChange);
  statusChangeRef.current = handleStatusChange;
  const stableStatusChange = useCallback((id, status) => statusChangeRef.current(id, status), []);

  const { pending, active, completed } = useMemo(() => partitionReminders(reminders, effectiveUserId, effectiveAdmin), [reminders, effectiveUserId, effectiveAdmin]);

  useEffect(() => {
    if (onRemindersChange) onRemindersChange({ reminders, active, busyId, onStatusChange: stableStatusChange });
  }, [onRemindersChange, reminders, active, busyId, stableStatusChange]);

  const topActive = useMemo(() => filterOutInlinedReminders(active, inlineIds), [active, inlineIds]);

  if (hideWhenEmpty && !hasVisibleReminderContent({ pending, active: topActive, completed, showForm, error, loadError })) return null;

  return (
    <section aria-label="Reminders and Drive-Bys" className="mb-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5">
      <RemindersStripHeader
        pendingCount={pending.length} activeCount={topActive.length} allowCreate={allowCreate}
        showForm={showForm} onToggleForm={showForm ? () => setShowForm(false) : openForm}
      />

      {!showForm && error && (
        <div role="alert" className="mt-2 rounded-lg border border-rose-300 bg-rose-50 px-3 py-2 text-[14px] text-rose-900">
          {error}
        </div>
      )}

      {loadError && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[14px] text-amber-950">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadReminders({ targetDate: activeDateRef.current })}
            className="min-h-[44px] rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-[14px] font-medium text-amber-950 hover:bg-amber-100"
          >
            Retry
          </button>
        </div>
      )}

      {showForm && (
        <AddReminderForm
          date={date}
          isAdmin={effectiveAdmin}
          currentUserId={effectiveUserId}
          teammates={teammates}
          submitting={submitting}
          error={error}
          onSubmit={handleCreate}
          onCancel={() => setShowForm(false)}
        />
      )}

      <ReminderSectionList
        pending={pending}
        active={topActive}
        completed={completed}
        showCompleted={showCompleted}
        onToggleCompleted={() => setShowCompleted((prev) => !prev)}
        selectedDate={date}
        isAdmin={effectiveAdmin}
        busyId={busyId}
        onApprove={handleApprove}
        onStatusChange={handleStatusChange}
        onEdit={onEdit}
      />
    </section>
  );
}
