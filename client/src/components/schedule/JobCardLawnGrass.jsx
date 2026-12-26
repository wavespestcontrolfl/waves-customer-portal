import { useState } from "react";

// The turf profile's own keys (admin-customer-turf-profile.js), less "unknown": this box asks for an answer.
const GRASS = [["st_augustine", "St. Augustine"], ["zoysia", "Zoysia"], ["bermuda", "Bermuda"], ["bahia", "Bahia"], ["mixed", "Mixed"]];
const MAX_SQFT = 1000000;
const fieldLabel = { display: "grid", gap: 6, fontSize: 14, fontWeight: 500 };

// Floratam is most lawns here. Some products go by the variety (server/config/speedzone-varieties.js).
const VARIETIES = ["Floratam", "Bitterblue", "Captiva", "CitraBlue", "Common", "Palmetto", "ProVista", "Raleigh", "Seville"];

function VarietyChoice({ value, onPick, D }) {
  const known = VARIETIES.find((name) => name.toLowerCase() === value.toLowerCase());
  return (
    <label style={fieldLabel}>
      <span>Variety</span>
      <select value={known || value} onChange={(event) => onPick(event.target.value)} style={{ width: "100%", minHeight: 48, padding: "0 12px", borderRadius: 8, border: `1px solid ${D.inputBorder}`, background: D.input, color: D.text, fontSize: 16 }}>
        <option value="">Not sure</option>
        {[...VARIETIES, ...(value && !known ? [value] : [])].map((name) => <option key={name}>{name}</option>)}
      </select>
    </label>
  );
}

function GrassChoices({ value, onPick, D }) {
  return (
    <div role="group" aria-label="Grass type" style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: 8 }}>
      {GRASS.map(([key, name], i) => {
        const on = key === value;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={on}
            onClick={() => onPick(key)}
            style={{ gridColumn: i < 3 ? "span 2" : "span 3", minHeight: 48, padding: "0 4px", borderRadius: 8, border: `1px solid ${on ? D.teal : D.inputBorder}`, background: on ? "var(--waves-ice)" : D.card, color: on ? D.teal : D.text, fontSize: 14, fontWeight: 500, cursor: "pointer" }}
          >
            {name}
          </button>
        );
      })}
    </div>
  );
}

// Saves only what was touched: a new size never marks the grass type as checked by someone.
function LawnGrassForm({ lawnGrass, officeSize, busy, problem, onSave, onError, onCancel, D }) {
  const onFile = lawnGrass.lawnSqft ? String(lawnGrass.lawnSqft) : "";
  const [picked, setPicked] = useState(null);
  const [size, setSize] = useState(onFile);
  const varietyOnFile = lawnGrass.cultivar || "";
  const [variety, setVariety] = useState(varietyOnFile);
  const grass = picked || lawnGrass.grassType;
  const isStAugustine = grass === "st_augustine";
  // A variety belongs to its grass: a new grass starts with none, and the grass on file has its own back.
  const pickGrass = (key) => {
    if (key === grass) return;
    setPicked(key);
    setVariety(key === lawnGrass.grassType ? varietyOnFile : "");
  };
  const varied = variety !== varietyOnFile;
  const resized = size.trim() !== onFile;
  const blocked = busy || !(picked || resized || varied);
  const submit = (event) => {
    event.preventDefault();
    const sqft = Number(size.replace(/[,\s]/g, ""));
    if (resized && !(Number.isInteger(sqft) && sqft > 0 && sqft <= MAX_SQFT)) onError("Enter the lawn size as a whole number, like 4200.");
    else onSave({ grass: varied ? grass : picked, sqft: resized ? sqft : null, ...(varied && { variety: variety || null }) });
  };
  return (
    <form onSubmit={submit} style={{ display: "grid", gap: 12, width: "100%" }}>
      <div style={fieldLabel}>
        <span>Grass type</span>
        <GrassChoices value={grass} onPick={pickGrass} D={D} />
      </div>
      {isStAugustine && <VarietyChoice value={variety} onPick={setVariety} D={D} />}
      {!officeSize && (
        <label style={fieldLabel}>
          <span>Lawn size (sq ft)</span>
          <input
            value={size}
            onChange={(event) => setSize(event.target.value)}
            inputMode="numeric"
            style={{ width: "100%", boxSizing: "border-box", minHeight: 48, padding: "0 12px", borderRadius: 8, border: `1px solid ${D.inputBorder}`, background: D.input, color: D.text, fontSize: 16 }}
          />
        </label>
      )}
      {problem}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" disabled={blocked} style={{ ...D.action, flex: 1, opacity: blocked ? 0.6 : 1 }}>{busy ? "Saving…" : "Save"}</button>
        {onCancel && <button type="button" disabled={busy} onClick={onCancel} style={{ ...D.action, background: "transparent", color: D.text }}>Cancel</button>}
      </div>
    </form>
  );
}

function boxText({ state, title, grassType, grassLabel, cultivar, lawnSqft }, officeSize) {
  if (state === "no_program") return [title, "Enter the actual work."];
  if (state === "saved") return [`${[grassLabel, grassType === "st_augustine" && cultivar].filter(Boolean).join(", ")} · ${lawnSqft.toLocaleString("en-US")}\u00a0sq\u00a0ft`, null];
  return [title, `The lawn plan needs it for the mix amounts.${officeSize ? " The office adds the lawn size." : ""}`];
}

// The two facts a lawn plan runs on, shown and saved at the top of the stop's screen (owner 2026-12-21). `lawnGrass` is the
// server's reading (job-card-lawn-grass.js), absent on any other visit. `turf` is the turf-profile GET, empty until it
// answers: it says whether this login may change the size (technicians may not: it prices the lawn) and which home the
// grass type is confirmed for.
export default function JobCardLawnGrass({ lawnGrass, customerId, turf, request, onSaved, D }) {
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The reading the last save replaced: until the card is read again, it is the old one.
  const [replaced, setReplaced] = useState(null);
  if (!lawnGrass) return null;
  const officeSize = turf?.lawnSqftReadOnly === true;
  const [heading, detail] = boxText(lawnGrass, officeSize);
  const alarm = Boolean(lawnGrass.title);
  const asking = changing || (lawnGrass.state === "missing" && !officeSize);
  const action = { ...D.action, flex: 1, opacity: busy ? 0.6 : 1 };
  // Above the buttons, so it is on screen when one of them was just tapped.
  const problem = error && <div role="alert" style={{ color: D.red }}>{error}</div>;

  const save = async ({ grass = null, sqft = null, variety }) => {
    setBusy(true);
    setError("");
    try {
      const { profile } = await request(`/admin/customers/${customerId}/turf-profile`, {
        method: "PUT",
        body: JSON.stringify({
          active: true,
          // The plan reads track_key ahead of grass_type, so the old one never outlives a new grass type.
          ...(grass && { grass_type: grass, track_key: grass === "mixed" ? null : grass, grass_confirmed: true }),
          ...(variety !== undefined && { cultivar: variety }),
          ...(sqft && { lawn_sqft: sqft }),
          ...(turf && { confirmed_as_of: turf.irrigation_home_changed_at ?? null }),
        }),
      });
      if (sqft && profile.lawn_sqft !== sqft) setError("Only the office can save the lawn size.");
      setReplaced(lawnGrass);
      setChanging(false);
      onSaved();
    } catch (err) {
      setError(err.status ? `Not saved: ${err.message}` : "Not saved. Check your signal and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Grass type and lawn size" style={{ display: "flex", flexWrap: asking ? "wrap" : "nowrap", justifyContent: "space-between", alignItems: "center", gap: 12, border: `1px solid ${alarm ? D.red : D.border}`, borderRadius: 14, padding: 14, margin: "0 0 10px", fontSize: 14, lineHeight: 1.5, color: D.text, background: D.card }}>
      {replaced === lawnGrass ? <><div role="status">Saved. Updating the job card…</div>{problem}</> : (
        <>
          <div style={{ fontSize: 16 }}>
            <div style={{ fontWeight: 500, color: alarm ? D.red : D.heading }}>{heading}</div>
            <div style={{ color: D.muted }}>{detail}</div>
          </div>
          {asking ? (
            <LawnGrassForm lawnGrass={lawnGrass} officeSize={officeSize} busy={busy} problem={problem} onSave={save} onError={setError} onCancel={changing ? () => { setChanging(false); setError(""); } : null} D={D} />
          ) : (
            <>
              {problem}
              <div style={{ display: "flex", flexShrink: 0, gap: 8 }}>
                <button type="button" disabled={busy} onClick={() => setChanging(true)} style={{ ...action, whiteSpace: "nowrap" }}>Change</button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
