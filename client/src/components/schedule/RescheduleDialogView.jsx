// admin-ui-standard: v1
import {
  ActionFeedback,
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
import { askedTimeHint, toldBadgeText } from "./dayOnlyPromise";
import { RescheduleNotificationSection, RescheduleSlotPreview } from "./TimePromiseChoice";

function isMoveDisabled(timePromise, sending) {
  return timePromise ? timePromise.actionDisabled : Boolean(sending);
}

// What the customer was told (feed field `told`), shown beside the visit's name.
function ToldBadge({ service }) {
  const text = toldBadgeText(service.told, service.scheduledDate);
  if (!text) return null;
  return <Badge className="ml-2 align-middle" data-testid="told-badge">{text}</Badge>;
}

// The phone-script line for ONE slot, from the same rule as the Edit window (askedTimeHint: box off, a
// different date than the visit's own, more than 24.25 h out, 24-hour reminder on; else "Tell the customer this time.").
// `option` is a suggestion ({ date, suggestedWindow: { start } }); without it `date` and `start` are the custom picker's slot.
function OptionHint({ checked, service, option, date, start, notificationType, testId = "option-hint", previewIdPrefix }) {
  const slot = {
    date: option ? option.date : date,
    start: option ? option.suggestedWindow?.start : start,
    reminder24hOn: service.reminder24hOn,
    originalDate: service.scheduledDate,
  };
  return (
    <>
      <p data-testid={testId} className="mt-1 text-ui-body text-ink-secondary">{askedTimeHint(checked, slot)}</p>
      <RescheduleSlotPreview
        service={service} notificationType={notificationType} customerAskedTime={checked}
        option={option} date={date} start={start} idPrefix={previewIdPrefix}
      />
    </>
  );
}

function CurrentVisit({ service }) {
  const windowLabel = formatTimeWindow(service.windowStart, service.windowEnd) || service.windowDisplay;
  return (
    <div className="space-y-1 break-words text-14 text-ink-secondary">
      <p className="text-16 font-medium text-ink-primary">{service.customerName}</p>
      <p>{service.serviceType}<ToldBadge service={service} /></p>
      {service.scheduledDate && <p>Current visit · {formatETDateOnly(String(service.scheduledDate).slice(0, 10), {
        weekday: "short", month: "short", day: "numeric", year: "numeric",
      })}{windowLabel && ` · ${windowLabel}`}</p>}
      {typeof service.address === "string" && <p>{service.address}</p>}
    </div>
  );
}

function manualSubmitLabel(manualConflicts) {
  return Array.isArray(manualConflicts) && manualConflicts.some((c) => c?.badPair) ? "Save anyway" : "Reschedule";
}

export default function RescheduleDialogView({
  service,
  reason,
  setReason,
  notes,
  setNotes,
  notificationType,
  setNotificationType,
  // The "Customer asked for this time" box.
  customerAskedTime,
  setCustomerAskedTime,
  sending,
  timePromise,
  seriesConfirm,
  seriesConfirmDate,
  confirmSeriesMove,
  clearSeriesConfirm,
  reasons,
  loading,
  options,
  optionsError = false,
  onRetryOptions,
  windowFor,
  handleReschedule,
  showManual,
  setShowManual,
  manualDate,
  setManualDate,
  manualTime,
  setManualTime,
  durationMinutes,
  handleManualReschedule,
  manualConflicts,
  manualShiftWarning,
  manualAvailability,
  onClose,
}) {
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={onClose} layer={1000} aria-label="Reschedule service">
        <DialogHeader><DialogTitle>Reschedule service</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <CurrentVisit service={service} />
          <Field label="Reason">
            <Select value={reason} onChange={(event) => setReason(event.target.value)}>
              {reasons.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </Select>
          </Field>
          <Field label="Notes (optional)">
            <Input value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Additional context..." />
          </Field>
          <RescheduleNotificationSection service={service} notificationType={notificationType} setNotificationType={setNotificationType} customerAskedTime={customerAskedTime} setCustomerAskedTime={setCustomerAskedTime} sending={sending} timePromise={timePromise} />
          {seriesConfirm && (
            <Card data-testid="series-move-confirm"><CardBody>
              <h3 className="text-ui-body font-medium mb-2">Move to {seriesConfirmDate || seriesConfirm.body.newDate}?</h3>
              <div
                role="status"
                data-testid="series-move-notice"
                className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2"
              >
                {seriesConfirm.stale ? (
                  <p className="mb-1 text-ui-body font-medium text-ink-primary">
                    The recurring plan changed since you looked — review the updated line and confirm again.
                  </p>
                ) : null}
                <p className="text-ui-body leading-relaxed text-ink-primary">
                  <strong className="font-medium">Recurring plan:</strong>{" "}
                  {seriesMoveSummary(seriesConfirm.preview)}
                </p>
              </div>
              <RescheduleSlotPreview service={service} notificationType={notificationType} customerAskedTime={customerAskedTime} seriesConfirm={seriesConfirm} idPrefix="reschedule-series-confirm" label="Outgoing series text preview" />
              <div className="grid grid-cols-2 gap-2 mt-3 sm:flex">
                <Button onClick={confirmSeriesMove} disabled={isMoveDisabled(timePromise, sending)}>{sending ? "Moving…" : "Move visit + later visits"}</Button>
                <Button variant="ghost" onClick={clearSeriesConfirm} disabled={sending}>Back</Button>
              </div>
            </CardBody></Card>
          )}
          <h3 className="text-18 font-medium">Suggested dates (on route)</h3>
          {loading ? <ActionFeedback>Finding best dates...</ActionFeedback> : optionsError ? (
            <div role="alert" className="space-y-2">
              <p className="text-ui-body">Could not load suggested dates. You can try again, or pick a custom date and time below.</p>
              {onRetryOptions && <Button className="w-full sm:w-auto" onClick={onRetryOptions}>Try again</Button>}
            </div>
          ) : options.length === 0 ? (
            <p className="text-ui-body text-ink-secondary">No suggested dates on route. Pick a custom date and time below.</p>
          ) : (
            <div className="space-y-2">
              {options.map((option, index) => (
                <Card key={index}><CardBody className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-ui-body font-medium">{option.displayDate}</div>
                    <div className="text-ui-body text-ink-secondary">
                      {windowFor(option.suggestedWindow?.start)?.display || option.suggestedWindow?.display}
                      {/* A route-checked day says what it adds to the drive (route-dispatcher audit D); the
                          other days keep the load and same-area counts. */}
                      {option.driveMinutes != null
                        ? ` · +${option.driveMinutes} min drive`
                        : ` · ${option.currentLoad} jobs · ${option.sameAreaServices} same area`}
                      {option.dayAlreadyLate ? " · already late" : ""}
                    </div>
                    <OptionHint checked={customerAskedTime} service={service} option={option} notificationType={notificationType} previewIdPrefix={`reschedule-option-${index}`} />
                  </div>
                  <Button className="w-full sm:w-auto" onClick={() => handleReschedule(option)} disabled={isMoveDisabled(timePromise, sending)}>
                    {notificationType === "sms" ? "Move and text customer" : "Move here"}
                  </Button>
                </CardBody></Card>
              ))}
            </div>
          )}
          <div className="border-t border-hairline border-zinc-200 pt-3">
            <Button variant="ghost" onClick={() => setShowManual(!showManual)} aria-expanded={showManual}>
              {showManual ? "\u25BC" : "\u25B6"} Pick Custom Date &amp; Time
            </Button>
            {showManual && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                <Field label="Date"><Input type="date" value={manualDate} onChange={(event) => setManualDate(event.target.value)} /></Field>
                <Field label="Start Time">
                  <Select value={manualTime} onChange={(event) => setManualTime(event.target.value)}>
                    {Array.from({ length: 14 }, (_, index) => index + 6)
                      .filter((hour) => hour * 60 + durationMinutes <= 20 * 60)
                      .map((hour) => {
                        const value = `${String(hour).padStart(2, "0")}:00`;
                        const label = `${hour % 12 || 12}:00 ${hour >= 12 ? "PM" : "AM"}`;
                        return <option key={value} value={value}>{label}</option>;
                      })}
                  </Select>
                </Field>
                <div className="sm:col-span-2">
                  <OptionHint checked={customerAskedTime} service={service} date={manualDate} start={manualTime} notificationType={notificationType} testId="asked-time-hint" previewIdPrefix="reschedule-manual" />
                </div>
                <Button className="sm:col-span-2" onClick={handleManualReschedule} disabled={isMoveDisabled(timePromise, sending) || !manualDate}>{manualSubmitLabel(manualConflicts)}</Button>
              </div>
            )}
            {showManual && (
              <SlotConflictNotice
                conflicts={stripCoversRouteWarning(manualAvailability)
                  ? (manualConflicts || []).filter((conflict) => !conflict.warning)
                  : manualConflicts}
                shiftWarning={manualShiftWarning}
                style={{ marginTop: 10 }}
              />
            )}
            {showManual && (
              <AvailabilityStrip
                availability={manualAvailability}
                currentDate={manualDate}
                currentStart={manualTime}
                currentTechnicianId={service.technicianId || service.technician_id}
                onPick={(slot) => { setManualDate(slot.date); setManualTime(slot.start); }}
                style={{ marginTop: 10 }}
              />
            )}
          </div>
        </DialogBody>
        <DialogFooter className="max-md:portrait:pb-[140px]"><Button variant="ghost" onClick={onClose}>Cancel</Button></DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
