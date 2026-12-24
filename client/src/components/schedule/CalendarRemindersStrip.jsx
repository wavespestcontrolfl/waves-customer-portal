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
import { Button, Dialog, DialogBody, DialogHeader, DialogTitle, Input, Select, UiSurface } from "../ui";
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

// A gas stop has a map point and Google's place id in place of an address.
function mapsPlace({ address, lat, lng, googlePlaceId }) {
  if (address) return mapsUrl(address);
  return googlePlaceId && lat != null ? `${mapsUrl(`${lat},${lng}`)}&query_place_id=${encodeURIComponent(googlePlaceId)}` : null;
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
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-ink-secondary">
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
    <Button density="comfortable" type="button" disabled={isBusy} onClick={() => onEdit(item)} aria-label={`Edit ${item.title}`}>Edit</Button>
  );
}

function ReminderCard({ item, selectedDate, isAdmin, busyId, onApprove, onStatusChange, onEdit }) {
  const isBusy = busyId === item.id;
  const isDriveBy = item.kind === "drive_by";
  const isPending = item.status === "pending_approval";
  const isCompleted = item.status === "completed";

  return (
    <div
      className={`rounded-lg border px-3 py-2.5 ${
        isPending
          ? "waves-tint-warn"
          : isCompleted
            ? "border-[var(--border-default)] bg-surface-page text-ink-secondary"
            : "border-[var(--border-default)] bg-surface-card"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-52">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[14px] font-medium ${
                isDriveBy ? "bg-[var(--waves-ice)] text-[var(--waves-ocean)]" : "bg-zinc-100 text-zinc-800"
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
              <span className="rounded-full bg-warn-bg px-2 py-0.5 text-[14px] font-medium text-warn-fg">
                {isAdmin ? "Needs approval" : "Waiting on office"}
              </span>
            )}
          </div>
          <p
            className={`mt-1 text-[15px] font-medium ${
              isCompleted ? "line-through text-ink-secondary" : "text-ink-primary"
            }`}
          >
            {item.title}
          </p>
          <ReminderMetaLine item={item} selectedDate={selectedDate} />
          {mapsPlace(item) && (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[14px]">
              {item.address && <span className="text-zinc-700">{item.address}</span>}
              <a
                href={mapsPlace(item)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center gap-1 font-medium text-sky-700 underline underline-offset-2"
              >
                Open Maps
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              </a>
            </div>
          )}
          {item.notes && <p className="mt-1 text-[14px] text-ink-secondary">{item.notes}</p>}
        </div>
        <div className="u-mobile-slider flex flex-wrap items-center gap-1.5">
          {isPending && isAdmin && (
            <>
              <Button density="comfortable"
                type="button"
                disabled={isBusy}
                onClick={() => onApprove(item.id, "approve")}
              >
                <Check className="h-4 w-4" aria-hidden="true" />
                Approve
              </Button>
              <Button density="comfortable" variant="ghost"
                type="button"
                disabled={isBusy}
                onClick={() => onApprove(item.id, "decline")}
              >
                <X className="h-4 w-4" aria-hidden="true" />
                Decline
              </Button>
            </>
          )}
          {isPending && !isAdmin && (
            <Button density="comfortable" variant="ghost"
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(item.id, "dismissed")}
            >
              Cancel
            </Button>
          )}
          {!isPending && !isCompleted && (
            <>
              <ReminderEditButton item={item} isBusy={isBusy} onEdit={onEdit} />
              <Button density="comfortable"
                type="button"
                disabled={isBusy}
                onClick={() => onStatusChange(item.id, "completed")}
              >
                <Check className="h-4 w-4" aria-hidden="true" />
                Done
              </Button>
              <Button density="comfortable" variant="ghost"
                type="button"
                disabled={isBusy}
                onClick={() => onStatusChange(item.id, "dismissed")}
                aria-label={`Dismiss ${item.title}`} className="ui-icon-action"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </Button>
            </>
          )}
          {isCompleted && (
            <Button density="comfortable"
              type="button"
              disabled={isBusy}
              onClick={() => onStatusChange(item.id, "active")}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Reopen
            </Button>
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
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button onClick={() => onChange("reminder")} aria-pressed={kind === "reminder"} className="!px-2">
        <Bell className="h-4 w-4" aria-hidden="true" />
        Reminder
      </Button>
      <Button onClick={() => onChange("drive_by")} aria-pressed={kind === "drive_by"} className="!px-2">
        <MapPin className="h-4 w-4" aria-hidden="true" />
        Drive-by
      </Button>
    </div>
  );
}

function ReminderFormFields({ state, setField, allowReassign, teammates }) {
  const { kind, title, reminderDate, reminderTime, durationMinutes, address, notes, assignedToId } = state;
  const durationOpts = DURATION_OPTIONS.includes(durationMinutes)
    ? DURATION_OPTIONS
    : [...DURATION_OPTIONS, durationMinutes].sort((a, b) => a - b);
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <label className="sm:col-span-2 block min-w-0 text-14 font-medium text-ink-primary">
        What is the reminder?
        <Input
          type="text" required maxLength={160} value={title} onChange={(e) => setField("title", e.target.value)}
          placeholder={kind === "drive_by" ? "Drive-by address check or yard look" : "Call or supply reminder"}
          className="mt-1"
        />
      </label>
      <label className="block min-w-0 text-14 font-medium text-ink-primary">
        Date
        <Input
          type="date" required value={reminderDate} onChange={(e) => setField("reminderDate", e.target.value)}
          className="mt-1"
        />
      </label>
      <label className="block min-w-0 text-14 font-medium text-ink-primary">
        Time (optional)
        <Input
          type="time" value={reminderTime} onChange={(e) => setField("reminderTime", e.target.value)}
          className="mt-1"
        />
      </label>
      <label className="block min-w-0 text-14 font-medium text-ink-primary">
        Duration
        <Select
          value={durationMinutes} onChange={(e) => setField("durationMinutes", Number(e.target.value))}
          className="mt-1"
        >
          {durationOpts.map((mins) => <option key={mins} value={mins}>{mins} min</option>)}
        </Select>
      </label>
      {allowReassign && teammates.length > 0 && (
        <label className="block min-w-0 text-14 font-medium text-ink-primary">
          For teammate
          <Select
            value={assignedToId} onChange={(e) => setField("assignedToId", e.target.value)}
            className="mt-1"
          >
            {teammates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
        </label>
      )}
      <label className="sm:col-span-2 block min-w-0 text-14 font-medium text-ink-primary">
        Address {kind === "drive_by" ? "(recommended for Maps)" : "(optional)"}
        <Input
          type="text" maxLength={240} value={address} onChange={(e) => setField("address", e.target.value)}
          placeholder="Street address for Maps link"
          className="mt-1"
        />
      </label>
      <label className="sm:col-span-2 block min-w-0 text-14 font-medium text-ink-primary">
        Notes (optional)
        <Input
          type="text" maxLength={500} value={notes} onChange={(e) => setField("notes", e.target.value)}
          placeholder="Helpful context — never texted to customers"
          className="mt-1"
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
    <UiSurface as="form" density="touch" onSubmit={handleFormSubmit} className="schedule-reminder-form mt-3 space-y-3 rounded-[14px] bg-surface-page p-3 [overflow-wrap:anywhere]">
      <ReminderKindButtons kind={form.kind} onChange={(k) => setField("kind", k)} />
      <ReminderFormFields state={form} setField={setField} allowReassign={allowReassign} teammates={teammates} />
      {needsApproval && <div role="note" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[14px] text-warn-fg">Assigning to a teammate sends this to the office bell for approval first.</div>}
      {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
      <div className="u-mobile-slider flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={submitting || !form.title.trim()}>{submitText}</Button>
        <Button variant="ghost" disabled={submitting} onClick={onCancel}>Cancel</Button>
        {onDismiss && <Button variant="ghost" disabled={submitting} onClick={onDismiss} className="ml-auto">Dismiss</Button>}
      </div>
    </UiSurface>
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
            className="min-h-[44px] text-[14px] font-medium text-ink-secondary underline underline-offset-2"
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
      <p className="text-[14px] text-ink-secondary">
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

// "new" opens an empty form: a technician cannot open Add Appointment, so Schedule gives them this one (owner 2026-12-21).
export function ReminderModal({ reminder, ...props }) {
  if (reminder !== "new") return <EditReminderModal reminder={reminder} {...props} />;
  const { date, isAdmin, currentUserId, request, onSaved, onClose } = props;
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader className="px-4 py-3 border-[var(--border-default)]">
        <DialogTitle className="font-semibold">Add Reminder</DialogTitle>
      </DialogHeader>
      <DialogBody className="p-4 max-md:portrait:pb-[140px]">
        <ReminderModalPanel {...{ date, isAdmin, currentUserId, request }} onCancel={onClose}
          onCreated={(saved) => { onSaved?.(saved); onClose(); }} />
      </DialogBody>
    </Dialog>
  );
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
    <Dialog open onClose={onClose}>
      <DialogHeader className="flex items-center justify-between gap-2 px-4 py-3 border-[var(--border-default)]">
        <DialogTitle className="font-semibold">Edit Reminder</DialogTitle>
        <Button density="comfortable" variant="ghost"
          type="button"
          onClick={onClose}
          aria-label="Close edit reminder" className="ui-icon-action shrink-0"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </Button>
      </DialogHeader>
      <DialogBody className="p-4">
        <p className="mt-0 text-14 text-ink-secondary">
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
      </DialogBody>
    </Dialog>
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
        <h2 className="text-[15px] font-semibold text-ink-primary">Reminders &amp; Drive-Bys</h2>
        <span className="text-[14px] text-ink-secondary">30 min on schedule · no texts</span>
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
        <Button density="comfortable"
          type="button"
          onClick={onToggleForm}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add Reminder
        </Button>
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
    <section aria-label="Reminders and Drive-Bys" className="ui-card mb-3 rounded-md border border-[var(--border-default)] bg-surface-card p-4 [overflow-wrap:anywhere]">
      <RemindersStripHeader
        pendingCount={pending.length} activeCount={topActive.length} allowCreate={allowCreate}
        showForm={showForm} onToggleForm={showForm ? () => setShowForm(false) : openForm}
      />

      {!showForm && error && (
        <div role="alert" className="mt-2 text-14 text-alert-fg">
          {error}
        </div>
      )}

      {loadError && (
        <div role="alert" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[14px] text-warn-fg">
          <span>{loadError}</span>
          <Button density="comfortable"
            type="button"
            onClick={() => void loadReminders({ targetDate: activeDateRef.current })}
          >
            Retry
          </Button>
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
