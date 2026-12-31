import React from "react";
import { ChevronDown } from "lucide-react";
import ProductName from "./ProductName";
import { unreadOnly } from "../../lib/quiet-notes";
import { useQuiet } from "../ProductWarnings";

// What every mix sheet (pest, lawn, tree & shrub) shares: its colors and rows, the rate slider, the tank picker, a problem that opens when tapped, and the instructions.
// The panel's `colors`, which hold when Today opens it outside the admin shell, where the shell's tokens do not exist.
export const colorsFrom = (colors) => ({ "--mix-text": colors.text, "--mix-muted": colors.muted, "--mix-card": colors.card, "--mix-border": colors.border, "--mix-red": `var(--waves-ring-alert, var(--status-red, ${colors.red}))` });
export const MUTED = { fontSize: 14, color: "var(--mix-muted)" };
export const RED = { fontSize: 14, color: "var(--mix-red)", marginTop: 4 };
const SUMMARY = { display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 44, fontWeight: 500, cursor: "pointer", listStyle: "none" };

/** One slider for a whole mix. `steps` are the label's rates, lowest first. `label` names it when it is not a rate. */
export function RateSlider({ steps, step, onStep, name, label = `${name} rate`, disabled }) {
  if (steps.length < 2) return null; // one fixed rate: nothing to slide
  return (
    <div style={{ margin: "4px 0 8px" }}>
      <input type="range" min={0} max={steps.length - 1} step={1} value={step} disabled={disabled} aria-label={label} aria-valuetext={steps[step].label}
        onChange={(event) => onStep(Number(event.target.value))} style={{ display: "block", width: "100%", height: 44, margin: 0, accentColor: "var(--waves-ocean)" }} />
      <div aria-hidden="true" style={{ ...MUTED, display: "flex", justifyContent: "space-between" }}>
        {steps.map((rate, i) => <span key={rate.label} style={i === step ? { fontWeight: 600, color: "var(--mix-text)" } : undefined}>{rate.label}</span>)}
      </div>
    </div>
  );
}

/** A problem by its name, and what to use once it is tapped (owner 2026-12-26: docs/design/decisions/2026-12-26-problems-open-with-a-tap.md). */
export function ProblemRow({ problem, picture = null, children }) {
  return (
    <details className="group" style={{ padding: "2px 14px", background: "var(--mix-card)" }}>
      <summary className="u-focus-ring" style={{ ...SUMMARY, minHeight: 48 }}>{picture ? <span style={{ display: "flex", alignItems: "center", gap: 10 }}><span className="flex shrink-0 gap-1 group-open:hidden">{picture}</span>{problem}</span> : problem}<ChevronDown size={18} aria-hidden="true" className="group-open:rotate-180" /></summary>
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

// A place and its amount on one line; an amount too long for it takes the next line whole.
export function Line({ label, value }) {
  return (
    <div data-line style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: "4px 12px", marginTop: 4 }}>
      <span>{label}</span>
      <span style={{ fontWeight: 600, textAlign: "right", marginLeft: "auto" }}>{value}</span>
    </div>
  );
}

export function Section({ title, aside, above, children }) {
  return (
    <section style={{ marginBottom: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
        <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{title}</h3>
        {aside && <span style={MUTED}>{aside}</span>}
      </div>
      {above}
      <div style={{ border: "1px solid var(--mix-border)", borderRadius: 14, overflow: "hidden", display: "grid", gap: 1, background: "var(--mix-border)" }}>{children}</div>
    </section>
  );
}

export const Row = ({ children }) => <div style={{ padding: "12px 14px", background: "var(--mix-card)" }}>{children}</div>;

// "Small shrubs: 2 oz each. Beds: up to 2 oz per 100 sq ft." reads as one line for each place.
export const doseLines = (text) => text.split(/(?<=\.)\s+(?=[A-Z])/).map((part) => {
  const [, label, value] = part.match(/^([^:(]{1,60}): (.+?)\.?$/) || [null, "", part.replace(/\.$/, "")];
  return { label, value };
});
export const neverLines = (text) => (text || "").split(/(?<=\.)\s+(?=[A-Z])/).filter((part) => /\b(never|not for)\b/i.test(part));

const TANK = { flex: 1, minHeight: 48, borderRadius: 8, fontSize: 16, fontWeight: 500, cursor: "pointer", border: "1px solid var(--border-strong)", background: "var(--mix-card)", color: "var(--mix-text)" };
const PICKED = { border: "2px solid var(--waves-ocean, var(--mix-text))", background: "var(--waves-ice, var(--surface-hover, transparent))", color: "var(--waves-ocean, var(--mix-text))" };
export function TankPicker({ tanks = [1, 4, 110], gallons, onPick, label = "Tank size", unit = "gal" }) {
  return (
    <div role="group" aria-label={label} style={{ display: "flex", gap: 8, marginBottom: 8 }}>
      {tanks.map((tank) => (
        <button key={tank} type="button" aria-pressed={tank === gallons} onClick={() => onPick(tank)} style={{ ...TANK, ...(tank === gallons ? PICKED : {}) }}>{tank.toLocaleString("en-US")} {unit}</button>
      ))}
    </div>
  );
}

export function SoldRow({ product }) {
  const note = useQuiet(unreadOnly)(product.amountNote);
  return (
    <Row>
      <ProductName product={product} />
      {product.source && <div style={MUTED}>{product.source}</div>}
      {[product.governed?.rate, product.governed?.sold].filter(Boolean).map((text) => <div key={text}>{text}</div>)}
      {note && <div role="alert" style={RED}>{note}</div>}
    </Row>
  );
}

// Pounds in the 1 lb scoop, the way a technician counts them out.
const SCOOP_MAX_LB = 10; // past this the bag is quicker
const countText = (n) => `${Math.floor(n) || ""}${n % 1 ? "½" : ""}`;
export const scoopText = (n) => `${countText(n)} scoop${n > 1 ? "s" : ""}`;
const inScoops = ({ lb, scoops }) => scoops > 0 && lb <= SCOOP_MAX_LB;
export const amountText = (dose) => (inScoops(dose) ? scoopText(dose.scoops) : `${dose.lb} lb`);
export const poundsBeside = (dose) => (inScoops(dose) ? `${dose.lb} lb` : null);
