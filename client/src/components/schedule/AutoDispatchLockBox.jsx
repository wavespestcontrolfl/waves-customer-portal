// "Keep auto-dispatch off this visit" — the staff lock on a visit
// (scheduled_services.auto_dispatch_locked), shown on both appointment edit
// forms (EditServiceModal and MobileServiceEditModal).
//
// The forms keep the checked state and send it with their one save as
// { autoDispatchLocked, autoDispatchLockedWas }; the server acts only when the
// two differ (server/services/auto-dispatch/staff-edit-lock.js). A staff date
// or time change no longer sets the lock by itself (owner 2026-11-22). Renders
// for every visit auto-dispatch can move (recurring visits, a plan's first
// visit, and one-time visits; owner 2026-11-26) and hides only booster-month
// rows (isRecurring=false with a recurringParentId).
//
// Monochrome, inline styles only, so either form's style system can host it;
// each form passes its own row container props and helper-text color.

// The value the box opens with (and the form echoes back as ...Was).
export function autoDispatchLockSeed(service) {
  return service?.autoDispatchLocked === true;
}

// Whether "Customer asked for this time" already keeps auto-dispatch off this
// visit. Clearing the arrival time drops the requested time, so the manual lock
// checkbox stays visible when no start time is set.
export function isCoveredByAskedTime(service, { moveNotifyOffered = false, customerAskedTime = false, hasWindowStart = true } = {}) {
  if (!hasWindowStart) return false;
  return moveNotifyOffered ? customerAskedTime === true : service?.customerAskedTime === true;
}

// Value to send as autoDispatchLocked on save: while the requested-time note
// hides the manual checkbox, echo the opening seed so a hidden toggle cannot
// write a lock and an existing staff lock is never cleared.
export function autoDispatchLockSaveValue(checked, seed, coveredByAskedTime) {
  return coveredByAskedTime ? seed : checked;
}

export default function AutoDispatchLockBox({
  service,
  checked,
  onChange,
  disabled,
  rowProps,
  boxSize = 17,
  helperColor,
  coveredByAskedTime = false,
}) {
  if (!service || (!service.isRecurring && service.recurringParentId)) return null;
  if (coveredByAskedTime) {
    return (
      <div
        {...rowProps}
        data-testid="auto-dispatch-covered-note"
        style={{ fontSize: 13, color: helperColor, ...rowProps?.style }}
      >
        Auto-dispatch is already off because the customer asked for this time.
      </div>
    );
  }
  return (
    <label {...rowProps} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', ...rowProps?.style }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        style={{ width: boxSize, height: boxSize, marginTop: 2, accentColor: '#18181B' }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 500 }}>Keep auto-dispatch off this visit</div>
        <div style={{ fontSize: 14, marginTop: 2, color: helperColor }}>
          Auto-dispatch will not move this visit. Use this for a promised day or special coordination when no exact time was asked.
        </div>
      </div>
    </label>
  );
}
