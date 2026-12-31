import { useState } from "react";

// What a one-time lawn visit treats, in the words the estimate asks. The values are the server's (one-time-lawn-names.js).
const TREATMENTS = [["weed", "Weeds"], ["fertilizer", "Fertilizer"], ["pest", "Insects"], ["fungicide", "Fungus"]];
const NOT_SAVED = "Not saved. Check your signal and try again.";

function TreatmentTitle({ picked, D }) {
  const name = TREATMENTS.find(([key]) => key === picked)?.[1];
  return <div style={{ fontSize: 16, fontWeight: 500, color: name ? D.heading : D.red }}>{name ? `Treatment: ${name}` : "No treatment picked"}</div>;
}

export function TreatmentChoices({ label, options, value, busy, onPick, D }) {
  return (
    <div role="group" aria-label={label} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
      {options.map(([key, name]) => {
        const on = key === value;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={on}
            disabled={busy}
            onClick={() => onPick(key)}
            style={{ minHeight: 48, padding: "0 8px", borderRadius: 8, border: on ? `2px solid ${D.heading}` : `1px solid ${D.inputBorder}`, background: on ? "var(--waves-ice)" : D.card, color: D.heading, fontSize: 14, fontWeight: 500, cursor: "pointer" }}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

function SaveRow({ busy, blocked, onSave, onCancel, D }) {
  return (
    <div style={{ display: "flex", gap: 8 }}>
      <button type="button" disabled={blocked} onClick={onSave} style={{ ...D.action, flex: 1, opacity: blocked ? 0.6 : 1 }}>{busy ? "Saving…" : "Save"}</button>
      {onCancel && <button type="button" disabled={busy} onClick={onCancel} style={{ ...D.action, background: "transparent", color: D.text }}>Cancel</button>}
    </div>
  );
}

// The pick for a visit booked as plain "One-Time Lawn Care" (owner 2026-12-26). `lawnTreatment` is the server's reading, absent
// when the booking already names the treatment. The products below follow the saved pick.
export default function JobCardLawnTreatment({ lawnTreatment, serviceId, request, onSaved, D }) {
  const [choice, setChoice] = useState(null);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The reading the last save replaced: until the card is read again, it is the old one.
  const [replaced, setReplaced] = useState(null);
  if (!lawnTreatment) return null;
  const { picked } = lawnTreatment;
  const asking = changing || !picked;

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await request(`/admin/schedule/${serviceId}/lawn-treatment`, { method: "PUT", body: JSON.stringify({ treatment: choice }) });
      setReplaced(lawnTreatment);
      setChoice(null);
      setChanging(false);
      onSaved();
    } catch (err) {
      setError(err.status ? `Not saved: ${err.message}` : NOT_SAVED);
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => { setChanging(false); setChoice(null); setError(""); };

  return (
    <section aria-label="Treatment" style={{ display: asking ? "grid" : "flex", justifyContent: asking ? "stretch" : "space-between", alignItems: "center", gap: 12, border: `1px solid ${picked ? D.border : D.red}`, borderRadius: 14, padding: 14, margin: "0 0 10px", fontSize: 14, lineHeight: 1.5, color: D.text, background: D.card }}>
      {replaced === lawnTreatment ? <div role="status">Saved. Updating the job card…</div> : (
        <>
          <TreatmentTitle picked={picked} D={D} />
          {asking && <TreatmentChoices label="Pick a treatment" options={TREATMENTS} value={choice || picked} busy={busy} onPick={setChoice} D={D} />}
          {error && <div role="alert" style={{ color: D.red }}>{error}</div>}
          {asking
            ? <SaveRow busy={busy} blocked={busy || !choice || choice === picked} onSave={save} onCancel={changing ? cancel : null} D={D} />
            : <button type="button" onClick={() => setChanging(true)} style={D.action}>Change</button>}
        </>
      )}
    </section>
  );
}
