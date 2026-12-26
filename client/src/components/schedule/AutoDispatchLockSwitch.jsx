// "Lock from auto-dispatch": the one lock switch on every appointment form (owner 2026-12-24).
//
// Two stored facts keep auto-dispatch off a visit: the staff lock (scheduled_services.auto_dispatch_locked) and "the customer
// asked for this time" (customer_asked_time), which holds only while the visit has an arrival time. Staff see one switch: On
// when either holds, and Off clears both. A save that MOVES the visit records On as the agreed time of the new slot, so its
// text names that time. An untouched switch on a visit that does not move writes nothing.

// On/off as the form opens.
export function lockSeed(service) {
  return service?.autoDispatchLocked === true
    || (service?.customerAskedTime === true && Boolean(service?.windowStart));
}

// Auto-dispatch never moves a booster-month row, so a save that does not move it offers no lock.
export function lockOffered(service) {
  return Boolean(service) && (Boolean(service.isRecurring) || !service.recurringParentId);
}

// The lock fields of an edit save. `moved`: the save changes the date or start. `hasWindowStart`: an arrival time is set.
export function lockSaveFields(service, locked, { moved = false, hasWindowStart = true } = {}) {
  const was = service?.autoDispatchLocked === true;
  const fields = { autoDispatchLocked: was, autoDispatchLockedWas: was };
  if (moved) return { ...fields, autoDispatchLocked: locked && was, customerAskedTime: locked };
  if (!lockOffered(service)) return fields;
  // The asked time keeps holding the visit on its own; without it an On switch is the staff lock.
  if (locked) return { ...fields, autoDispatchLocked: was || !(service?.customerAskedTime === true && hasWindowStart) };
  return {
    ...fields,
    autoDispatchLocked: false,
    ...(lockSeed(service) && service.customerAskedTime === true ? { releaseAskedTime: true } : {}),
  };
}

// The lock fields of a reschedule (always a move). Off also clears a staff lock already on the visit.
export function lockMoveFields(service, locked) {
  return {
    customerAskedTime: locked,
    ...(!locked && service?.autoDispatchLocked === true ? { releaseStaffLock: true } : {}),
  };
}

// `service`: the visit of a save that does not move it; a row that offers no lock shows nothing.
export default function AutoDispatchLockSwitch({ checked, onChange, disabled, service = null }) {
  if (service && !lockOffered(service)) return null;
  const on = checked === true;
  return (
    <button
      type="button"
      role="switch"
      data-label-switch=""
      aria-checked={on}
      aria-label="Lock from auto-dispatch"
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`mb-3.5 flex w-full min-h-12 items-center justify-between gap-3 rounded-[14px] border border-solid px-3 py-2 text-16 font-semibold text-[color:var(--text-primary)] disabled:opacity-50
        ${on ? "border-[var(--waves-ocean)] bg-[var(--waves-ice)]" : "border-[var(--border-default)] bg-[var(--surface-primary)]"}`}
    >
      <span>Lock from auto-dispatch</span>
      <span>{on ? "On" : "Off"}</span>
    </button>
  );
}
