// admin-ui-standard: v1
import { Button, useConfirmDialog } from "../ui";
import { formatETDate } from "../../lib/timezone";

// B10: the shared face of useCollectionHold. One `hold` object (the hook's
// return value, read once per customer) feeds every surface that shows it.
//
//   variant="banner" — the full notice with the Release control (the billing
//                      summary owns Release; it lives in exactly one place).
//   variant="charge" — the compact warning that sits beside a manual charge
//                      control (Charge now, charge-card) so an operator never
//                      overrides a hold without seeing it.
//
// An unknown hold (the read failed or is still running) is surfaced, never
// rendered as "no hold".
export const HOLD_UNKNOWN_MESSAGE =
  "Couldn't check for a billing hold — reload before charging";

const ALERT_BOX = "rounded-md border border-[color:var(--waves-tint-alert-border)] bg-[color:var(--waves-tint-alert-bg)] p-3";

export function CollectionHoldStatus({ hold, variant = "banner", className = "" }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  if (!hold) return null;
  const { status, dispute, releasing, releaseErr, releaseNote, release, reload } = hold;
  const charge = variant === "charge";

  if (status === "error") {
    return (
      <div
        role="alert"
        className={`${ALERT_BOX} text-14 text-alert-fg ${className}`}
      >
        {HOLD_UNKNOWN_MESSAGE}
        {reload && (
          <Button className="mt-2 w-full sm:ml-2 sm:mt-0 sm:w-auto" onClick={reload}>
            Retry
          </Button>
        )}
      </div>
    );
  }

  if (charge && !dispute) {
    // The line keeps its room when there is no hold, so the charge controls do not move.
    return (
      <div role="status" hidden={status === "idle"} className={`min-h-5 text-14 text-ink-secondary ${className}`}>
        {status === "loading" && "Checking for a billing hold…"}
      </div>
    );
  }

  if (charge) {
    return (
      <div role="alert" className={`${ALERT_BOX} ${className}`}>
        <div className="text-14 font-medium text-alert-fg">
          Billing on hold — customer disputed a bill on a collections call
        </div>
        <div className="text-14 text-ink-secondary mt-1">
          A charge you make here goes past the hold.
        </div>
      </div>
    );
  }

  return (
    <>
      {dispute && (
        <div role="alert" className={`mb-3 ${ALERT_BOX} ${className}`}>
          <div className="text-14 font-medium text-alert-fg">
            Billing on hold — customer disputed a bill on a collections call
          </div>
          <div className="text-14 text-ink-secondary mt-1">
            {dispute.reason ? `Reason: ${dispute.reason}. ` : ""}
            {dispute.created_at
              ? `Placed ${formatETDate(dispute.created_at, { month: "short", day: "numeric", year: "numeric" })}. `
              : ""}
            Automatic card charges are stopped until the hold is released.
          </div>
          <Button
            className="mt-3 w-full sm:w-auto"
            onClick={async () => {
              const ok = await confirm(
                "Automatic charges (monthly dues and the other automatic card charges) will resume on their next attempt, and any invoice that was held back will be sent. Only release once the dispute is resolved.",
                { title: "Release this billing hold?", confirmLabel: "Release hold" },
              );
              if (ok) release();
            }}
            disabled={releasing}
          >
            {releasing ? "Releasing…" : "Release hold"}
          </Button>
          {releaseErr && (
            <div className="text-14 text-alert-fg mt-2">{releaseErr}</div>
          )}
        </div>
      )}
      {!dispute && releaseErr && (
        <div
          role="alert"
          className={`mb-3 ${ALERT_BOX} text-14 text-alert-fg`}
        >
          {releaseErr}
        </div>
      )}
      {releaseNote && (
        <div
          role="status"
          className="mb-3 rounded-md border-hairline border-zinc-200 bg-surface-sunken p-3 text-14 text-ink-secondary"
        >
          {releaseNote}
        </div>
      )}
      {confirmDialog}
    </>
  );
}
