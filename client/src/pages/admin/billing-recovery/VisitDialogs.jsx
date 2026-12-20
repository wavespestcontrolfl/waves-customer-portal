// admin-ui-standard: v1
import React, { useRef, useState } from "react";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle,
  Field, Input, Select, Textarea,
} from "../../../components/ui";
import { fmtMoney } from "../../../lib/money";

// Preset reasons for an intentionally-$0 visit (Adam-locked no-cost taxonomy).
export const FREE_REASONS = [
  "Warranty callback / re-treat",
  "In-window rodent trap check",
  "Inspection (waived/credited)",
  "Follow-up re-visit",
  "Appointment service (no-cost)",
  "Other (see note)",
];

// The shared shell: one save at a time, and a refused save keeps the popup open
// with what was typed. The page mounts a popup per visit, so each opens fresh.
function VisitDialog({ visit, title, effect, saveLabel, failure, onSave, onClose, children }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const busyRef = useRef(false);
  const close = () => { if (!busyRef.current) onClose(); };
  const save = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSave();
    } catch (e) {
      setError(e.message || failure);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={close} size="sm">
      <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
      <DialogBody>
        <p className="text-ui-body text-ink-secondary mb-3">
          {visit.customer} · {visit.service_type} · {fmtMoney(visit.price)}. {effect}
        </p>
        <fieldset disabled={busy} className="min-w-0 m-0 p-0 border-0 space-y-3">{children}</fieldset>
        {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
        <Button variant="primary" loading={busy} onClick={save}>{saveLabel}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function NoteField({ value, onChange }) {
  return (
    <Field label="Optional note">
      <Textarea value={value} onChange={(e) => onChange(e.target.value)} rows={2} />
    </Field>
  );
}

// `onSave(reason)`: the preset with its note, or the note alone for "Other".
export function MarkFreeDialog({ visit, onSave, onClose }) {
  const [reason, setReason] = useState(FREE_REASONS[0]);
  const [note, setNote] = useState("");
  const save = () => {
    const detail = note.trim();
    if (reason === "Other (see note)") return onSave(detail || "Other");
    return onSave(detail ? `${reason} — ${detail}` : reason);
  };
  return (
    <VisitDialog visit={visit} title="Mark visit as intentionally free" effect="This records the visit as no-cost — no invoice is created."
      saveLabel="Mark free" failure="Could not record disposition" onSave={save} onClose={onClose}>
      <Field label="Reason">
        <Select value={reason} onChange={(e) => setReason(e.target.value)}>
          {FREE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
        </Select>
      </Field>
      <NoteField value={note} onChange={setNote} />
    </VisitDialog>
  );
}

// `onSave(invoiceNumber, note)`. A visit an unpaid prepay bill covers opens
// with that bill's number filled in.
export function BilledElsewhereDialog({ visit, onSave, onClose }) {
  const [number, setNumber] = useState(visit.prepay_invoice_number || "");
  const [note, setNote] = useState("");
  const save = async () => {
    const invoiceNumber = number.trim();
    if (!invoiceNumber) throw new Error("Enter the invoice number that bills this visit.");
    await onSave(invoiceNumber, note);
  };
  return (
    <VisitDialog visit={visit} title="Billed on another invoice" effect="Name the invoice that already bills this visit. The visit leaves this list and keeps its revenue. If that invoice is voided later, the visit comes back here. For a duplicate row or a visit that never happened, use Mark free instead."
      saveLabel="Save" failure="Could not record the covering invoice" onSave={save} onClose={onClose}>
      <Field label="Invoice number">
        <Input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="WPC-2026-0000" autoComplete="off" />
      </Field>
      <NoteField value={note} onChange={setNote} />
    </VisitDialog>
  );
}
