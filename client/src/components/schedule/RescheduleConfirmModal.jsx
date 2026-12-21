// admin-ui-standard: v1
// Confirmation modal shown when an appointment block is drag-dropped
// to a new time/date. Layout: prose summary + Client booking
// notifications + Return to editing / Reschedule appointment /
// Reschedule series (recurring only).
//
// The parent grid is responsible for optimistic UI (moving the block
// visually) — this modal only confirms and commits via onConfirm
// (called with { notificationType, scope, seriesAck?, seriesAckIds?, target? }),
// or tells the parent to revert via onCancel.
//
// Tapping an open time (owner 2026-11-02, "i cannot click the times"):
// with `pickTimes` the listed times are takeable, as on every other picker.
// A tap only re-aims the move: the summary, the series line and the checks
// follow the tapped time, and nothing saves until the confirm button.
// onConfirm then carries `target` ({ date, window }), which the grid saves
// in place of the drop.
//
// Collective series moves (GATE_ADMIN_COLLECTIVE_MOVE, owner ruling
// 2026-08-28): with the gate on, a date move of a recurring visit shifts its
// future sister visits — there is no this/series chooser. The modal renders
// ONE line from the server's series-move preview and submits the ack bound
// to that previewed set. onConfirm must REJECT with the server's 409
// `COLLECTIVE_MOVE_ACK_REQUIRED` (the plan changed since the preview, or no
// preview was shown) so the modal can re-render the refreshed line and stay
// open — every other failure stays the grid's to report and revert.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Select } from '../ui';
import { useSlotConflicts } from './useSlotConflicts';
import SlotConflictNotice from './SlotConflictNotice';
import { useBestTimes } from './useBestTimes';
import AvailabilityStrip, { stripCoversRouteWarning } from './AvailabilityStrip';
import SeriesMoveNotice from './SeriesMoveNotice';
import {
  SERIES_ACK_REQUIRED,
  isCollectivePreview,
  parseSeriesAckError,
  seriesAckPayload,
  useSeriesMovePreview,
} from './seriesMove';

function formatDateLong(dateStr) {
  if (!dateStr) return '';
  const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return dateStr;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

function formatTimeFromMinutes(min) {
  if (min == null || Number.isNaN(min)) return '';
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'am' : 'pm';
  return `${h12}:${String(m).padStart(2, '0')} ${ap}`;
}

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// What a tapped open time books: its hour for the visit's length, the same
// window a drop on that hour makes. null = no length to book it with.
function pickedTarget(hour, durationMinutes) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hour?.start || ''));
  const duration = Number(durationMinutes);
  if (!m || !hour.date || !(duration > 0)) return null;
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  return { date: hour.date, startMin, window: `${hhmm(startMin)}-${hhmm(startMin + duration)}` };
}

function confirmButtonLabels(conflicts, busy, collective) {
  const hasBadPair = Array.isArray(conflicts) && conflicts.some((c) => c?.badPair);
  if (hasBadPair) {
    return { cancel: 'Choose another time', primary: busy ? 'Saving…' : 'Save anyway' };
  }
  return {
    cancel: 'Return to editing',
    primary: busy ? 'Saving…' : (collective ? 'Move visit + later visits' : 'Reschedule appointment'),
  };
}

export default function RescheduleConfirmModal({
  open,
  customerName,
  fromDate,
  fromMinutes,
  toDate,
  toMinutes,
  isRecurring,
  technicianChange, // optional { fromName, toName }
  serviceId, // optional — enables the advisory slot-conflict check
  toWindow, // optional 'HH:MM-HH:MM' landing window (pending.newWindow)
  customerId, // optional — enables the advisory best-times hint
  durationMinutes, // optional — best-times hint duration (engine defaults 60)
  technicianId, // optional — scope the hint to the landing tech's route
  pickTimes = false, // optional — the grid saves onConfirm's `target`
  onConfirm,
  onCancel,
}) {
  const [notificationType, setNotificationType] = useState('none');
  const [busy, setBusy] = useState(false);
  // Server message from a refused ack — the previewed set changed under
  // the operator; the refreshed preview replaces the line.
  const [staleAck, setStaleAck] = useState('');
  // The open time tapped in the list ({ date, startMin, window, unmoved }),
  // or null: the move goes where the block was dropped.
  const [picked, setPicked] = useState(null);
  const land = picked || { date: toDate, startMin: toMinutes, window: toWindow, unmoved: false };

  // Collective-move disclosure: the server's preview of what a date move of
  // this recurring visit touches. Every recurring drag previews — including
  // a same-day time move (Day grid), where the server answers
  // `collective: false` from one row read — so the gate state is always
  // known and the gate-off chooser below never vanishes on a same-day drag.
  const seriesPreview = useSeriesMovePreview({
    serviceId,
    newDate: land.date,
    enabled: open && !!isRecurring,
  });
  const collective = isCollectivePreview(seriesPreview.preview);
  // The explicit "Reschedule series" button stays for every move the server
  // does NOT widen — gate off, or a same-day time move (the choke point only
  // widens DATE moves; GH codex P1: staff must still be able to shift the
  // time of the later visits together). It renders only once the preview
  // has answered: while the plan is still being read, or when the preview
  // request failed, offering `scope: 'series'` would move the series past
  // the disclosure the server enforces on `this_only` (hook P1).
  const seriesChooser = !!seriesPreview.preview && !collective;
  // Hold the confirm while the plan is still being read — submitting ahead
  // of the preview would only bounce off the server's ack check.
  const awaitingPreview = !!isRecurring && seriesPreview.loading && !seriesPreview.preview;

  // Advisory overlap check on the landing target (the drop, or the tapped
  // time) — warn-only, the confirm buttons never key off it. On a series
  // reschedule the check only covers this first occurrence (copy stays
  // singular by design).
  const [toStart, toEnd] = String(land.window || '').split('-');
  const { conflicts, shiftWarning } = useSlotConflicts({
    serviceId,
    technicianId,
    durationMinutes,
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(land.date || '')) ? land.date : null,
    windowStart: toStart || null,
    windowEnd: toEnd || null,
    excludeServiceIds: serviceId != null ? [serviceId] : [],
    enabled: open && !!toStart,
  });

  // Availability strip for the landing day (days around the landing date).
  // With `pickTimes` a tapped time re-aims the move; without it the chips
  // carry no onPick (display only). The open-times list is held while the
  // modal stays open, so a tap searches nothing.
  const { availability } = useBestTimes({
    arrivalWindows: true,
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(land.date || '')) ? land.date : null,
    serviceId: serviceId != null ? serviceId : undefined,
    customerId,
    durationMinutes,
    technicianId,
    excludeServiceIds: serviceId != null ? [serviceId] : undefined,
    // No landing tech (unassigned-rail drops, unassigned visits) means the
    // all-tech detours would advertise a route the confirm can't take —
    // a tapped time never changes the technician. No tech, no hint.
    enabled: open && technicianId != null,
  });

  // The modal stays mounted between drags (open just flips), so a previous
  // reschedule's notification choice would silently carry into the next one —
  // an accidental customer SMS one click away. Reset to the no-SMS default
  // each time it opens.
  useEffect(() => {
    if (open) {
      setNotificationType('none');
      setStaleAck('');
      setPicked(null);
    }
  }, [open]);

  if (!open) return null;

  // A tap re-aims the move and saves nothing. The list is the landing
  // technician's route, so a time scored for anyone else is not taken.
  const pickTime = (hour) => {
    if (hour?.technicianId && String(hour.technicianId) !== String(technicianId ?? '')) return;
    const target = pickedTarget(hour, durationMinutes);
    if (!target) return;
    // The visit's own time: nothing would move.
    const unmoved = !technicianChange && target.date === fromDate && target.startMin === fromMinutes;
    setPicked({ ...target, unmoved });
    setStaleAck('');
  };

  const submit = async (scope) => {
    setBusy(true);
    try {
      await onConfirm({
        notificationType,
        scope,
        // The ack is bound to the previewed occurrence set; an explicit
        // "Reschedule series" needs none (scope 'series' is its own path).
        ...(scope === 'series' ? {} : seriesAckPayload(seriesPreview.preview)),
        ...(picked ? { target: { date: picked.date, window: picked.window } } : {}),
      });
    } catch (err) {
      const ack = parseSeriesAckError(err);
      if (ack?.code === SERIES_ACK_REQUIRED) {
        // Refreshed preview from the refusal — re-render, confirm again.
        seriesPreview.replace(ack.preview);
        setStaleAck(ack.message || 'The recurring plan changed — confirm again.');
        return;
      }
      // Anything else is the grid's to report (it already alerted and
      // reverted before rejecting) — never leave it unhandled here.
    } finally {
      setBusy(false);
    }
  };

  const fromText = `${formatDateLong(fromDate)} at ${formatTimeFromMinutes(fromMinutes)}`;
  const toText = `${formatDateLong(land.date)} at ${formatTimeFromMinutes(land.startMin)}`;
  const who = customerName || 'this client';

  return createPortal(
    <div
      className="ui-dialog fixed inset-0 z-[120] flex items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Reschedule appointment"
    >
      <div
        className="absolute inset-0 bg-zinc-900/40"
        onClick={busy ? undefined : onCancel}
      />
      <div
        className="relative w-full h-full sm:h-auto max-w-none sm:max-w-2xl bg-[var(--surface-primary)] rounded-none sm:rounded-[14px] shadow-xl overflow-y-auto box-border pt-[env(safe-area-inset-top)] pb-[max(140px,env(safe-area-inset-bottom))] sm:pb-0 border border-[color:var(--border-default)]"
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-4 border-b border-[color:var(--border-default)]"
        >
          <h2 className="text-18 font-semibold text-ink-primary">
            Reschedule appointment
          </h2>
          <Button variant="ghost" density="touch"
            onClick={busy ? undefined : onCancel}
            disabled={busy}
            className="w-12 shrink-0 text-18"
            aria-label="Close"
          >
            ×
          </Button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4">
          <p className="text-14 text-ink-primary leading-relaxed">
            Are you sure you want to reschedule your appointment with{' '}
            <strong className="font-medium">{who}</strong> from{' '}
            <strong className="font-medium">{fromText}</strong> to{' '}
            <strong className="font-medium">{toText}</strong>?
          </p>

          {technicianChange && (
            <p className="text-14 text-ink-secondary">
              Technician:{' '}
              <span className="text-ink-primary">
                {technicianChange.fromName || 'Unassigned'}
              </span>{' '}
              →{' '}
              <span className="text-ink-primary font-medium">
                {technicianChange.toName || 'Unassigned'}
              </span>
            </p>
          )}

          <div className="pt-1">
            <div className="text-14 font-medium text-ink-primary mb-2">
              Client booking notifications
            </div>
            <p className="text-14 text-ink-secondary mb-2">
              This controls the immediate reschedule text. Automated reminders will follow the new appointment time.
            </p>
            <div
              className="flex flex-col sm:flex-row sm:items-center gap-1 px-3 py-2 rounded-md bg-[var(--surface-hover)] border border-[color:var(--border-default)]"
            >
              <div className="text-14 font-medium text-ink-primary whitespace-nowrap">
                Notification type
              </div>
              <Select
                aria-label="Notification type"
                value={notificationType}
                onChange={(e) => setNotificationType(e.target.value)}
                disabled={busy}
                density="touch"
              >
                <option value="none">Don&rsquo;t send a notification</option>
                <option value="sms">Text message</option>
              </Select>
            </div>
          </div>

          <SeriesMoveNotice
            preview={seriesPreview.preview}
            loading={awaitingPreview}
            stale={staleAck}
          />
          {staleAck && !collective && (
            <p role="alert" className="text-14 text-ink-primary">
              {staleAck}
            </p>
          )}

          <SlotConflictNotice
            // The open-times box covers the route warning; the
            // double-booking notice (no `warning`) always stays.
            conflicts={stripCoversRouteWarning(availability)
              ? (conflicts || []).filter((conflict) => !conflict.warning)
              : conflicts}
            shiftWarning={shiftWarning}
          />
          {land.unmoved && (
            <p className="text-14 text-ink-secondary">That is the visit&rsquo;s current time.</p>
          )}
          {/* A tap re-aims the move (pickTimes); without it the list is display only. */}
          <AvailabilityStrip
            availability={availability}
            currentDate={land.date}
            currentStart={toStart}
            currentTechnicianId={technicianId}
            onPick={pickTimes && !busy ? pickTime : undefined}
          />
        </div>

        {/* Footer */}
        <div
          className="grid grid-cols-2 gap-2 px-5 py-3 sm:flex sm:flex-wrap sm:justify-end border-t border-[color:var(--border-default)]"
        >
          <Button variant="ghost" density="touch" onClick={onCancel} disabled={busy}>
            {confirmButtonLabels(conflicts, busy, collective).cancel}
          </Button>
          <Button
            density="touch"
            onClick={() => submit('this_only')}
            disabled={busy || awaitingPreview || land.unmoved}
          >
            {confirmButtonLabels(conflicts, busy, collective).primary}
          </Button>
          {/* With collective moves on the server decides the scope of a DATE
              move — no this/series chooser there; the explicit series button
              stays for moves the server doesn't widen (never on a failed or
              pending preview). */}
          {isRecurring && seriesChooser && (
            <Button
              density="touch"
              className="col-span-2"
              onClick={() => submit('series')}
              disabled={busy || land.unmoved}
            >
              Reschedule series
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
