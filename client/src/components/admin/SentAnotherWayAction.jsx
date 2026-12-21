// admin-ui-standard: v1
import { useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Textarea } from "../ui";

/**
 * "Sent another way" — records that a signed WDO report went out by some
 * route other than the portal (owner 2026-11-02), so the nightly WDO check
 * stops flagging it. Records only: it sends nothing to the customer.
 *
 * Shown only when the server says the project qualifies
 * (project.canMarkSentOutside: gate on, admin viewer, signed, no portal send,
 * not yet marked). Once marked, the saved date replaces the button.
 */
export const NOTE_MAX = 500;

function fmtMarkedDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
}

export default function SentAnotherWayAction({ project, onMarked }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [markedAt, setMarkedAt] = useState(null);

  const savedAt = markedAt || project?.sent_outside_portal_at || null;
  if (savedAt) {
    const when = fmtMarkedDate(savedAt);
    return (
      <span data-testid="sent-another-way-done" className="self-center text-14 text-ink-secondary">
        {when ? `Sent outside the portal on ${when}` : "Sent outside the portal"}
      </span>
    );
  }
  if (!project?.canMarkSentOutside) return null;

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await adminFetch(`/admin/projects/${project.id}/mark-sent-outside`, {
        method: "POST",
        body: { note: note.trim() },
      });
      let payload = {};
      try { payload = await res.json(); } catch { payload = {}; }
      if (!res.ok) throw new Error(payload?.error || "Could not mark the report as sent another way");
      setMarkedAt(payload.sent_outside_portal_at || new Date().toISOString());
      setOpen(false);
      onMarked?.(payload);
    } catch (e) {
      setError(e.message || "Could not mark the report as sent another way");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={() => { setError(""); setOpen(true); }}>Sent another way</Button>
      <Dialog open={open} onClose={() => { if (!busy) setOpen(false); }} size="sm" aria-label="Mark report as sent another way">
        <DialogHeader><DialogTitle>Sent another way</DialogTitle></DialogHeader>
        <DialogBody className="grid gap-4">
          <p className="m-0">
            Mark this signed report as sent another way? This only records that you sent it yourself.
            Nothing goes to the customer, and the nightly check stops flagging this report.
          </p>
          <Field id={`sent-another-way-note-${project.id}`} label="Note (optional): how or to whom">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={NOTE_MAX} rows={3} disabled={busy} />
          </Field>
          {error && <ActionFeedback error>{error}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>{busy ? "Saving…" : "Mark as sent"}</Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
