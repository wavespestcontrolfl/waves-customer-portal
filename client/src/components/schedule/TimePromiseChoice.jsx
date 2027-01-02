// The move controls of Edit appointment and Reschedule (owner 2026-12-24, "less is more"): the lock switch, then whether this
// move texts the customer. While GATE_SAVE_TIME_PROMISE_GUARD is on (`saveTimePromiseGuard` on the row) the text choice starts
// empty and the save waits for it, so a move never goes out untold by accident.
import AutoDispatchLockSwitch from "./AutoDispatchLockSwitch";

const TEXT_CHOICES = [
  { value: "sms", label: "Text customer" },
  { value: "none", label: "Don\u2019t text" },
];

export function moveTimePromiseBlocked({ service, moveNotifyOffered, picked }) {
  return service?.saveTimePromiseGuard === true && Boolean(moveNotifyOffered) && !picked;
}

export function rescheduleTimePromiseBlocked({ service, picked }) {
  return service?.saveTimePromiseGuard === true && !picked;
}

export function buildRescheduleTimePromiseProps({ service, sending, picked, setPicked }) {
  const blocked = rescheduleTimePromiseBlocked({ service, picked });
  return {
    picked,
    onPicked: () => setPicked(true),
    actionDisabled: Boolean(sending) || blocked,
  };
}

export function submitRescheduleBlocked(alreadySending, service, picked) {
  return Boolean(alreadySending) || rescheduleTimePromiseBlocked({ service, picked });
}

export default function MoveNotificationSection({
  service, notificationType, setNotificationType, locked, setLocked, disabled, picked = true, onPicked = null, plain = false,
}) {
  const waiting = service?.saveTimePromiseGuard === true && !picked;
  return (
    <div>
      <AutoDispatchLockSwitch plain={plain} checked={locked} onChange={setLocked} disabled={disabled} />
      <div role="group" aria-label="Text the customer about this move" className={`${plain ? "mt-2" : "mb-3.5"} grid grid-cols-2 gap-2`}>
        {TEXT_CHOICES.map(({ value, label }) => {
          const selected = !waiting && notificationType === value;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => { setNotificationType(value); onPicked?.(); }}
              className={`min-h-12 rounded-[14px] border border-solid px-3 py-2 text-16 font-semibold text-[color:var(--text-primary)] disabled:opacity-50
                ${selected ? "border-[var(--waves-ocean)] bg-[var(--waves-ice)]" : "border-[var(--border-default)] bg-[var(--surface-primary)]"}`}
            >
              {label}
            </button>
          );
        })}
        {waiting && <p data-testid="move-text-required" className="col-span-2 m-0 text-14 text-ink-secondary">Pick one to save.</p>}
      </div>
    </div>
  );
}

export function editMoneyPreviewBlocked({
  timePromiseBlocksSave, moneyPreviewLoading, moneyPreviewFresh, previewErroredForLatest, saveTouchesMoney,
}) {
  return Boolean(timePromiseBlocksSave) || Boolean(moneyPreviewLoading)
    || (!moneyPreviewFresh && !(previewErroredForLatest && !saveTouchesMoney));
}

export function editTakePaymentBlocked({ timePromiseBlocksSave, moneyPreviewLoading, moneyPreviewFresh }) {
  return Boolean(timePromiseBlocksSave) || Boolean(moneyPreviewLoading) || !moneyPreviewFresh;
}
