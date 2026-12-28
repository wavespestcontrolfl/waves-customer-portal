import { useState } from "react";
import { TreatmentChoices } from "./JobCardLawnTreatment";

const ROACHES = [["german", "German"], ["native", "Native"]];
const NOT_SAVED = "Not saved. Check your signal and try again.";

// German or native, on a cockroach visit (owner 2026-12-27). `roach` is the server's reading, absent on any other visit. One tap
// saves it, and the products, equipment and steps below are read again for that roach.
export default function JobCardRoachKind({ roach, serviceId, request, onSaved, D }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!roach) return null;

  const pick = async (kind) => {
    if (kind === roach.kind) return;
    setBusy(true);
    setError("");
    try {
      await request(`/admin/schedule/${serviceId}/roach-kind`, { method: "PUT", body: JSON.stringify({ kind }) });
      onSaved();
    } catch (err) {
      setError(err.status ? `Not saved: ${err.message}` : NOT_SAVED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Which roach" style={{ display: "grid", gap: 10, border: `1px solid ${D.border}`, borderRadius: 14, padding: 14, margin: "0 0 10px", fontSize: 14, lineHeight: 1.5, color: D.text, background: D.card }}>
      <div style={{ fontSize: 16, fontWeight: 500, color: D.heading }}>Which roach?</div>
      <TreatmentChoices label="Pick a roach" options={ROACHES} value={roach.kind} busy={busy} onPick={pick} D={D} />
      <div style={{ color: D.muted }}>Outside, and flies to lights? Likely Asian, not German: pick Native.</div>
      {error && <div role="alert" style={{ color: D.red }}>{error}</div>}
    </section>
  );
}
