// admin-ui-standard: v1
// Customer 360 → Billing → Auto-pay: the next charge or pause, and "Turn off".
// Turning it off stops automatic charges and
// keeps the saved card on file (owner 2026-12-28), for a customer who would
// rather pay by Zelle, check or cash. The server runs the customer portal's
// own Auto Pay-off; this only asks first and shows what came back.
import { useState } from "react";
import { Button } from "../ui";
import { useConfirmDialog } from "../ui/ConfirmDialog";
import { adminFetch } from "../../utils/admin-fetch";

function AutopayOffButton({ customerId, customerName, onDone }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirm, confirmDialog] = useConfirmDialog();

  const turnOff = async () => {
    const yes = await confirm(
      `Finished visits will send ${customerName} an invoice instead of charging the card. The card stays on file.\n\nA visit booked with a card hold, or a late-cancel fee they agreed to, can still charge it.\n\nThey get our usual "Auto Pay turned off" email when those emails are on. Only the customer can turn Auto Pay back on.`,
      { title: "Turn off Auto Pay?", confirmLabel: "Turn off", cancelLabel: "Keep on" },
    );
    if (!yes) return;
    setSaving(true);
    setError("");
    try {
      await adminFetch(`/admin/customers/${encodeURIComponent(customerId)}/autopay-off`, { method: "POST" });
    } catch (e) {
      setError(e.message || "Could not turn off Auto Pay.");
      setSaving(false);
      return;
    }
    setSaving(false);
    // The change is saved: a failed refresh must not read as a failed turn-off.
    Promise.resolve(onDone?.()).catch(() => {});
  };

  return (
    <div className="mt-2">
      <Button aria-label="Turn off Auto Pay" onClick={turnOff} disabled={saving}>
        {saving ? "Turning off…" : "Turn off"}
      </Button>
      {error && <div role="alert" className="mt-2 px-2 py-2 bg-alert-bg text-alert-fg rounded-md text-14">{error}</div>}
      {confirmDialog}
    </div>
  );
}

export default function AutopayDetails({ state, canTurnOff, fmtDate, fmtDateOnly, ...offProps }) {
  // Nothing is scheduled once Auto Pay is off, whatever date is still stored.
  if (!["active", "paused"].includes(state?.state)) return null;
  const facts = [
    state.next_charge_date && `Next charge ${fmtDateOnly(state.next_charge_date)}`,
    state.paused_until && `Paused until ${fmtDate(state.paused_until)}`,
  ].filter(Boolean);
  return (
    <>
      {facts.length > 0 && <div className="text-14 text-ink-secondary mt-2 leading-relaxed">{facts.join(" · ")}</div>}
      {canTurnOff && <AutopayOffButton {...offProps} />}
    </>
  );
}
