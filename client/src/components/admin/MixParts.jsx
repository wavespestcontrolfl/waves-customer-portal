import React from "react";
import { ChevronDown } from "lucide-react";

// What every mix sheet (pest, lawn, tree & shrub) shares: the rate slider, a problem that opens when tapped, and the instructions.
const MUTED = { fontSize: 14, color: "var(--mix-muted)" };
const SUMMARY = { display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 44, fontWeight: 500, cursor: "pointer", listStyle: "none" };

/** One slider for a whole mix. `steps` are the label's rates, lowest first. */
export function RateSlider({ steps, step, onStep, name }) {
  return (
    <div style={{ margin: "4px 0 8px" }}>
      <input type="range" min={0} max={steps.length - 1} step={1} value={step} aria-label={`${name} rate`} aria-valuetext={steps[step].label}
        onChange={(event) => onStep(Number(event.target.value))} style={{ display: "block", width: "100%", height: 44, margin: 0, accentColor: "var(--waves-ocean)" }} />
      <div aria-hidden="true" style={{ ...MUTED, display: "flex", justifyContent: "space-between" }}>
        {steps.map(({ label }, i) => <span key={label} style={i === step ? { fontWeight: 600, color: "var(--mix-text)" } : undefined}>{label}</span>)}
      </div>
    </div>
  );
}

/** A problem by its name, and what to use once it is tapped (owner 2026-12-26: docs/design/decisions/2026-12-26-problems-open-with-a-tap.md). */
export function ProblemRow({ problem, children }) {
  return (
    <details className="group" style={{ padding: "2px 14px", background: "var(--mix-card)" }}>
      <summary className="u-focus-ring" style={{ ...SUMMARY, minHeight: 48 }}>{problem}<ChevronDown size={18} aria-hidden="true" className="group-open:rotate-180" /></summary>
      <div style={{ display: "grid", gap: 16, paddingBottom: 12 }}>{children}</div>
    </details>
  );
}

const Lines = ({ lines }) => <ul style={{ margin: "0 0 8px", paddingLeft: 18, listStyle: "disc" }}>{lines.map((text) => <li key={text}>{text}</li>)}</ul>;

/** The label's instructions, always open; the customer's stand under their own heading. */
export function Instructions({ tech, customer = [] }) {
  if (!tech.length && !customer.length) return null;
  return (
    <div style={{ fontSize: 14, marginTop: 6 }}>
      {tech.length === 1 ? <div style={MUTED}>{tech[0]}</div> : tech.length > 0 && <Lines lines={tech} />}
      {customer.length > 0 && <><div style={{ fontWeight: 500 }}>Tell the customer</div><Lines lines={customer} /></>}
    </div>
  );
}
