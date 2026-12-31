// admin-ui-standard: v1
import {
  Badge,
  Button,
  Card,
  CardBody,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  UiSurface,
} from "../ui";
import { formatTimeWindow } from "./timeWindow";
import { formatETDateOnly } from "../../lib/timezone";
import AvailabilityStrip, { stripCoversRouteWarning } from "./AvailabilityStrip";
import SlotConflictNotice from "./SlotConflictNotice";
import { seriesMoveSummary } from "./seriesMove";
import { LinkedMoveButtons, LinkedMoveLines } from "./linkedJobs";
import { toldBadgeText } from "./dayOnlyPromise";
import MoveNotificationSection from "./TimePromiseChoice";

function isMoveDisabled(timePromise, sending) {
  return timePromise ? timePromise.actionDisabled : Boolean(sending);
}

// What the customer was told (feed field `told`), shown beside the visit's name.
function ToldBadge({ service }) {
  const text = toldBadgeText(service.told, service.scheduledDate);
  if (!text) return null;
  return <Badge className="ml-2 align-middle" data-testid="told-badge">{text}</Badge>;
}

function CurrentVisit({ service }) {
  const windowLabel = formatTimeWindow(service.windowStart, service.windowEnd) || service.windowDisplay;
  return (
    <div className="space-y-1 break-words text-14 text-ink-secondary">
      <p className="text-16 font-medium text-ink-primary">{service.customerName}</p>
      <p>{service.serviceType}<ToldBadge service={service} /></p>
      {service.scheduledDate && <p>{formatETDateOnly(String(service.scheduledDate).slice(0, 10), { weekday: "short", month: "short", day: "numeric" })}{windowLabel && `, ${windowLabel}`}</p>}
    </div>
  );
}

function manualSubmitLabel(manualConflicts) {
  return Array.isArray(manualConflicts) && manualConflicts.some((c) => c?.badPair) ? "Save anyway" : "Reschedule";
}

// Whole hours from 6 AM that end by 8 PM.
const startTimes = (durationMinutes) => Array.from({ length: 14 }, (_, index) => index + 6)
  .filter((hour) => hour * 60 + durationMinutes <= 20 * 60)
  .map((hour) => ({ value: `${String(hour).padStart(2, "0")}:00`, label: `${hour % 12 || 12}:00 ${hour >= 12 ? "PM" : "AM"}` }));

// The new day and hour: typed in the fields, or tapped in the open times under them.
export function NewTime({ service, durationMinutes, availability, date, setDate, time, setTime, conflicts, shiftWarning }) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Date"><Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
        <Field label="Start time">
          <Select value={time} onChange={(event) => setTime(event.target.value)}>
            {startTimes(durationMinutes).map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>
      </div>
      <SlotConflictNotice
        conflicts={stripCoversRouteWarning(availability)
          ? (conflicts || []).filter((conflict) => !conflict.warning)
          : conflicts}
        shiftWarning={shiftWarning}
      />
      <AvailabilityStrip
        availability={availability}
        currentDate={date}
        currentStart={time}
        currentTechnicianId={service.technicianId || service.technician_id}
        onPick={(slot) => { setDate(slot.date); setTime(slot.start); }}
      />
    </>
  );
}

// A recurring visit's later visits move too: asked once. The question sits under the fields, so it comes into view by itself.
const showQuestion = (node) => node?.scrollIntoView?.({ block: "nearest" });

function SeriesConfirm({ confirm, date, sending, disabled, onMove, onBack }) {
  return (
    <div ref={showQuestion}>
      <Card data-testid="series-move-confirm"><CardBody>
        <h3 className="text-ui-body font-medium mb-2">Move to {date || confirm.body.newDate}?</h3>
        <div
          role="status"
          data-testid="series-move-notice"
          className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2"
        >
          {confirm.stale ? (
            <p className="mb-1 text-ui-body font-medium text-ink-primary">
              The recurring plan changed since you looked. Review the updated line and confirm again.
            </p>
          ) : null}
          <p className="text-ui-body leading-relaxed text-ink-primary">
            <strong className="font-medium">Recurring plan:</strong>{" "}
            {seriesMoveSummary(confirm.preview)}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2 mt-3 sm:flex">
          <Button onClick={onMove} disabled={disabled}>{sending ? "Moving…" : "Move visit + later visits"}</Button>
          <Button variant="ghost" onClick={onBack} disabled={sending}>Back</Button>
        </div>
      </CardBody></Card>
    </div>
  );
}

export default function RescheduleDialogView({
  service,
  reason, setReason,
  notes, setNotes,
  notificationType, setNotificationType,
  locked, setLocked,
  sending,
  timePromise,
  seriesConfirm,
  seriesConfirmDate,
  confirmSeriesMove,
  clearSeriesConfirm,
  reasons,
  manualDate, setManualDate,
  manualTime, setManualTime,
  durationMinutes,
  handleManualReschedule,
  linked,
  handleMoveBoth,
  manualConflicts,
  manualShiftWarning,
  manualAvailability,
  onClose,
}) {
  const blocked = isMoveDisabled(timePromise, sending) || !manualDate || Boolean(seriesConfirm) || Boolean(linked?.checking || linked?.moved);
  const cancel = <Button variant="ghost" onClick={onClose}>Cancel</Button>;
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={onClose} layer={1000} aria-label="Reschedule service">
        <DialogHeader><DialogTitle>Reschedule</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <CurrentVisit service={service} />
          <NewTime
            service={service} durationMinutes={durationMinutes} availability={manualAvailability}
            date={manualDate} setDate={setManualDate} time={manualTime} setTime={setManualTime}
            conflicts={manualConflicts} shiftWarning={manualShiftWarning}
          />
          <LinkedMoveLines linked={linked} serviceId={service.id} newDay={manualDate !== String(service.scheduledDate || '').split('T')[0]} />
          <Field label="Reason">
            <Select value={reason} onChange={(event) => setReason(event.target.value)}>
              {reasons.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </Select>
          </Field>
          <Field label="Notes">
            <Input value={notes} onChange={(event) => setNotes(event.target.value)} />
          </Field>
          <MoveNotificationSection
            service={service} notificationType={notificationType} setNotificationType={setNotificationType}
            locked={locked} setLocked={setLocked} disabled={sending}
            {...timePromise}
          />
          {seriesConfirm && (
            <SeriesConfirm confirm={seriesConfirm} date={seriesConfirmDate} sending={sending}
              disabled={isMoveDisabled(timePromise, sending)} onMove={confirmSeriesMove} onBack={clearSeriesConfirm} />
          )}
        </DialogBody>
        <DialogFooter className={linked?.together ? "!grid grid-cols-1" : undefined}>
          {!linked?.together && cancel}
          {linked?.together
            ? <LinkedMoveButtons together={linked.together} serviceId={service.id} disabled={blocked} onBoth={handleMoveBoth} onOne={handleManualReschedule} />
            : <Button onClick={handleManualReschedule} disabled={blocked}>{manualSubmitLabel(manualConflicts)}</Button>}
          {linked?.together && cancel}
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
