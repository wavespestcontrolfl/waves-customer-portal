// admin-ui-standard: v1
// Confirmation modal shown when an appointment block is drag-dropped
// to a new time/date. Same controls as Reschedule (owner 2026-12-26): from and
// to, the lock switch, "Text customer" / "Don't text", then the confirm.
//
// The parent grid is responsible for optimistic UI (moving the block
// visually) — this modal only confirms and commits via onConfirm
// (called with { notificationType, scope, lockFields?, seriesAck?, seriesAckIds?, target?, stamp? }),
// or tells the parent to revert via onCancel(stale): true when the linked jobs are
// no longer where the grid shows them, so it reads them again.
//
// A drop that only changes the technician books nothing new and texts nobody:
// it shows no lock switch and no text choice, and carries no `lockFields`.
//
// Tapping an open time (owner 2026-11-02, "i cannot click the times"):
// with `pickTimes` the listed times are takeable, as on every other picker.
// A tap only re-aims the move: the summary, the series line and the checks
// follow the tapped time, and nothing saves until the confirm button.
// onConfirm then carries `target` ({ date, window }), which the grid saves
// in place of the drop.
//
// Linked jobs (owner 2026-12-30): a move of one offers all of them or only this one. `stamp` = all, saved by linkedJobs.jsx
// saveMove. A change of technician at the same hour stays one job.
//
// Collective series moves (GATE_ADMIN_COLLECTIVE_MOVE, owner ruling
// 2026-08-28): with the gate on, a date move of a recurring visit shifts its
// future sister visits — there is no this/series chooser. The modal renders
// ONE line from the server's series-move preview and submits the ack bound
// to that previewed set. onConfirm must REJECT with the server's 409
// `COLLECTIVE_MOVE_ACK_REQUIRED` (the plan changed since the preview, or no
// preview was shown) so the modal can re-render the refreshed line and stay
// open — every other failure stays the grid's to report and revert.
import { useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, UiSurface } from '../ui';
import { isAdminLogin } from '../../lib/adminAuth';
import { formatETDateOnly } from '../../lib/timezone';
import { lockMoveFields, lockSeed } from './AutoDispatchLockSwitch';
import MoveNotificationSection, { rescheduleTimePromiseBlocked } from './TimePromiseChoice';
import { useOfficeFields } from './useHydratedOfficeService';
import { LinkedMoveButtons, LinkedMoveLines, linkedFooter, onlyLabel, useLinkedJobs } from './linkedJobs';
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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const dateOrNull = (value) => (DATE_RE.test(String(value || '')) ? value : null);

function clockLabel(min) {
  if (min == null || Number.isNaN(min)) return '';
  const h24 = Math.floor(min / 60);
  return `${h24 % 12 || 12}:${String(min % 60).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

// "Mon, Jan 4, 3:00 PM"
function slotLabel(date, min) {
  const day = dateOrNull(date) ? formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' }) : '';
  return [day, clockLabel(min)].filter(Boolean).join(', ');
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
    cancel: 'Cancel',
    primary: busy ? 'Saving…' : (collective ? 'Move visit + later visits' : 'Reschedule'),
  };
}

function MoveSummary({ customerName, from, to, technicianChange }) {
  return (
    <div className="space-y-1 break-words text-14 text-ink-secondary">
      {customerName && <p className="text-16 font-medium text-ink-primary">{customerName}</p>}
      {from !== to && <p>{from}</p>}
      <p className="text-16 font-medium text-ink-primary">{from !== to && <span aria-hidden="true">→ </span>}{to}</p>
      {technicianChange && (
        <p>
          {technicianChange.fromName || 'Unassigned'} →{' '}
          <span className="font-medium text-ink-primary">{technicianChange.toName || 'Unassigned'}</span>
        </p>
      )}
    </div>
  );
}

// The lock and text answers of this move. The month feed carries no "customer asked for this time", so the visit's office
// fields are read first: the switch never opens Off over a stored choice, and nothing saves until the answer is known.
function useMoveChoices(service, reassignOnly) {
  const office = useOfficeFields(service, isAdminLogin() && !reassignOnly);
  const [notificationType, setNotificationType] = useState('none');
  const [picked, setPicked] = useState(false);
  const [lockChoice, setLockChoice] = useState(null);
  const locked = lockChoice ?? lockSeed(office.service);
  const waiting = office.status !== 'ready' || rescheduleTimePromiseBlocked({ service: office.service, picked });
  return {
    office,
    blocked: !reassignOnly && waiting,
    answer: reassignOnly
      ? { notificationType: 'none' }
      : { notificationType, lockFields: lockMoveFields(office.service, locked) },
    controls: {
      service: office.service,
      notificationType,
      setNotificationType,
      locked,
      setLocked: setLockChoice,
      picked,
      onPicked: () => setPicked(true),
    },
  };
}

function MoveChoices({ office, controls, busy }) {
  if (office.status === 'failed') {
    return (
      <div role="alert" className="space-y-2">
        <p className="text-14 text-ink-primary">Could not load this appointment.</p>
        <Button variant="ghost" onClick={office.retry}>Retry</Button>
      </div>
    );
  }
  return <MoveNotificationSection {...controls} disabled={busy || office.status !== 'ready'} />;
}

// The advisory checks of the landing slot (the drop, or the tapped time): warn-only, the buttons never key off them. On a
// series reschedule they cover this first occurrence only.
function useLandingChecks({ land, service, technicianId, durationMinutes }) {
  const serviceId = service.id;
  const [start, end] = String(land.window || '').split('-');
  const date = dateOrNull(land.date);
  const excludeServiceIds = [serviceId];
  const { conflicts, shiftWarning } = useSlotConflicts({
    serviceId,
    technicianId,
    durationMinutes,
    date,
    windowStart: start || null,
    windowEnd: end || null,
    excludeServiceIds,
    enabled: !!start,
  });
  const { availability } = useBestTimes({
    arrivalWindows: true,
    date,
    serviceId,
    customerId: service.customerId || service.customer_id,
    durationMinutes,
    technicianId,
    excludeServiceIds,
    // No landing tech (unassigned-rail drops, unassigned visits) means the
    // all-tech detours would advertise a route the confirm can't take:
    // a tapped time never changes the technician. No tech, no hint.
    enabled: technicianId != null,
  });
  return { start, conflicts, shiftWarning, availability };
}

function LandingChecks({ checks, land, technicianId, onPick }) {
  const { start, conflicts, shiftWarning, availability } = checks;
  return (
    <>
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
      <AvailabilityStrip
        availability={availability}
        currentDate={land.date}
        currentStart={start}
        currentTechnicianId={technicianId}
        onPick={onPick}
      />
    </>
  );
}

// What a date move of this recurring visit touches. Every recurring drag
// previews, including a same-day time move, where the server answers
// `collective: false`.
function useSeriesPlan({ serviceId, newDate, isRecurring }) {
  const series = useSeriesMovePreview({ serviceId, newDate, enabled: !!isRecurring });
  // Server message from a refused ack: the previewed set changed under the
  // operator; the refreshed preview replaces the line.
  const [staleAck, setStaleAck] = useState('');
  const { preview } = series;
  const collective = isCollectivePreview(preview);
  return {
    preview,
    staleAck,
    setStaleAck,
    collective,
    // "Reschedule series" stays for every move the server does NOT widen
    // (gate off, or a same-day time move). Only once the preview answered:
    // offered earlier, `scope: 'series'` would move the series past the
    // disclosure the server enforces on `this_only` (hook P1).
    chooser: !!isRecurring && !!preview && !collective,
    // Submitting ahead of the preview would only bounce off the ack check.
    awaiting: !!isRecurring && series.loading && !preview,
    // True when `err` was a refused ack: the refreshed line shows, confirm again.
    refused(err) {
      const ack = parseSeriesAckError(err);
      if (ack?.code !== SERIES_ACK_REQUIRED) return false;
      series.replace(ack.preview);
      setStaleAck(ack.message || 'The recurring plan changed. Confirm again.');
      return true;
    },
  };
}

function SeriesLine({ plan, lead }) {
  return (
    <>
      <SeriesMoveNotice preview={plan.preview} lead={lead} loading={plan.awaiting} stale={plan.staleAck} />
      {plan.staleAck && !plan.collective && <p role="alert" className="text-14 text-ink-primary">{plan.staleAck}</p>}
    </>
  );
}

function ConfirmFooter({ labels, busy, blocked, awaiting, seriesChooser, linked, serviceId, onCancel, onSubmit }) {
  const { together } = linked;
  const off = busy || blocked || Boolean(linked.hold);
  const cancel = <Button variant="ghost" onClick={onCancel} disabled={busy}>{labels.cancel}</Button>;
  return (
    <DialogFooter className={linkedFooter(linked)}>
      {!together && cancel}
      {seriesChooser && <Button onClick={() => onSubmit('series')} disabled={off}>Reschedule series</Button>}
      {together
        ? <LinkedMoveButtons together={together} serviceId={serviceId} disabled={off || awaiting} onBoth={() => onSubmit('this_only', together.stamp)} onOne={() => onSubmit('this_only')} />
        : <Button onClick={() => onSubmit('this_only')} disabled={off || awaiting}>{labels.primary}</Button>}
      {together && cancel}
    </DialogFooter>
  );
}

// The slot the block was dragged from, as the linked jobs are checked against: "2027-01-04 08:00".
const draggedFrom = (date, min) => (dateOrNull(date) && min != null ? `${date} ${hhmm(min)}` : null);

function ConfirmMove({
  customerName, fromDate, fromMinutes, toDate, toMinutes, toWindow, isRecurring,
  technicianChange, // optional { fromName, toName }
  service, // the dragged row
  durationMinutes, // best-times hint duration (engine defaults 60)
  technicianId, // the landing tech's route
  pickTimes = false, // the grid saves onConfirm's `target`
  onConfirm, onCancel,
}) {
  const [busy, setBusy] = useState(false);
  // The open time tapped in the list ({ date, startMin, window, unmoved }),
  // or null: the move goes where the block was dropped.
  const [picked, setPicked] = useState(null);
  const land = picked || { date: toDate, startMin: toMinutes, window: toWindow, unmoved: false };
  const sameSlot = land.date === fromDate && land.startMin === fromMinutes;
  const reassignOnly = !!technicianChange && sameSlot;
  const choices = useMoveChoices(service, reassignOnly);
  const linked = useLinkedJobs(service.id, reassignOnly ? null : 'move-together', draggedFrom(fromDate, fromMinutes));
  const plan = useSeriesPlan({ serviceId: service.id, newDate: land.date, isRecurring });
  const checks = useLandingChecks({ land, service, technicianId, durationMinutes });

  // A tap re-aims the move and saves nothing. The list is the landing
  // technician's route, so a time scored for anyone else is not taken.
  const pickTime = (hour) => {
    if (hour?.technicianId && String(hour.technicianId) !== String(technicianId ?? '')) return;
    const target = pickedTarget(hour, durationMinutes);
    if (!target) return;
    // The visit's own time: nothing would move.
    const unmoved = !technicianChange && target.date === fromDate && target.startMin === fromMinutes;
    setPicked({ ...target, unmoved });
    plan.setStaleAck('');
  };

  const submit = async (scope, stamp) => {
    setBusy(true);
    try {
      await onConfirm({
        ...choices.answer,
        scope,
        // The ack is bound to the previewed occurrence set; an explicit
        // "Reschedule series" needs none (scope 'series' is its own path).
        ...(scope === 'series' ? {} : seriesAckPayload(plan.preview)),
        ...(stamp ? { stamp } : {}),
        ...(picked ? { target: { date: picked.date, window: picked.window } } : {}),
      });
    } catch (err) {
      // Anything but a refused ack is the grid's to report (it already
      // alerted and reverted before rejecting).
      plan.refused(err);
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => onCancel(linked.moved === true);
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={busy ? undefined : cancel} aria-label="Reschedule appointment">
        <DialogHeader><DialogTitle>Reschedule</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <MoveSummary
            customerName={customerName} technicianChange={technicianChange}
            from={slotLabel(fromDate, fromMinutes)} to={slotLabel(land.date, land.startMin)}
          />
          {!reassignOnly && <MoveChoices office={choices.office} controls={choices.controls} busy={busy} />}
          <LinkedMoveLines linked={linked} serviceId={service.id} newDay={land.date !== fromDate} />
          <SeriesLine plan={plan} lead={linked.together ? onlyLabel('Move', linked.together, service.id) : undefined} />
          <LandingChecks checks={checks} land={land} technicianId={technicianId} onPick={pickTimes && !busy ? pickTime : undefined} />
        </DialogBody>
        <ConfirmFooter
          labels={confirmButtonLabels(checks.conflicts, busy, plan.collective)}
          busy={busy} blocked={choices.blocked || land.unmoved} awaiting={plan.awaiting}
          seriesChooser={plan.chooser} linked={linked} serviceId={service.id} onCancel={cancel} onSubmit={submit}
        />
      </Dialog>
    </UiSurface>
  );
}

// Mounted per drag, so one move's text and lock choices never carry into the next.
export default function RescheduleConfirmModal({ open, ...move }) {
  return open ? <ConfirmMove {...move} /> : null;
}
