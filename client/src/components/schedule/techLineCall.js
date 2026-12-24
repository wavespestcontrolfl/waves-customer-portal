import { adminFetch } from "../../utils/admin-fetch";
import { captureDialogSession, showAdminDialog } from "../admin/showAdminDialog";

let calling = false;

// A technician's Call: Waves rings their phone, then the customer sees their Waves number, never
// their own cell (owner 2026-12-21). Only a technician who holds no line dials from the phone.
export async function callFromTechLine(service, phone, name, dial = (href) => { window.location.href = href; }) {
  if (calling) return;
  calling = true;
  const current = captureDialogSession();
  const tell = (words) => (current() ? showAdminDialog(words, { confirmLabel: "OK", cancelLabel: null }) : null);
  try {
    let held;
    try { held = await adminFetch("/tech/line"); }
    catch { await tell("Your Waves number could not be checked. Try again in a moment."); return; }
    if (!current()) return;
    if (!held?.line) { dial(`tel:${phone}`); return; }
    if (!held.canCall) { await tell("Your cell number is not on file, so Waves cannot ring you. Ask the office to add it."); return; }
    if (!(await showAdminDialog(`Call ${name || "the customer"} from ${held.line.formatted}?\n\nWaves will call your phone first. Press 1 to connect.`, { confirmLabel: "Call" })) || !current()) return;
    try { await adminFetch("/tech/line/call", { method: "POST", body: JSON.stringify({ scheduledServiceId: service.id }) }); }
    catch (err) {
      await tell(err?.status >= 400 && err.status < 500 ? `Call failed: ${err.message}` : "We could not confirm the call. Check your phone before trying again.");
    }
  } finally { calling = false; }
}
