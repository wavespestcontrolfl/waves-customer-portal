import React from "react";
import { useProductWarnings } from "../ProductWarnings";

// Records for the office to complete, and stock, which the product's row says. Any other code shows, so a new kind of
// warning is never dropped.
const NOT_HERE = /^(inventory_.*|turf_profile_incomplete|missing_structured_lawn_protocol_window|missing_tank_capacity)$/;

// A condition its product's row already says in red.
const onRow = ({ message }, products) => products.some((product) => product.lawnDose?.required?.some((text) => message.endsWith(text)));

// What the plan adds to the card's own blocks. At another address the plan on file is the primary home's: only that is said.
function planLines(plan, blocks, products) {
  if (!plan) return [];
  if (plan.addressNotice) return blocks.some(({ code }) => code === "alternate_address") ? [] : [plan.addressNotice];
  const said = new Set(blocks.map(({ message }) => message));
  return (plan.propertyGate?.warnings || []).filter((warning) => !NOT_HERE.test(warning.code) && !said.has(warning.message) && !onRow(warning, products));
}

// The plan once its read is in, for the products ticked now; null while it is out or when it failed.
const answered = ({ data, loading, error }) => (loading || error ? null : data);

const box = (D) => ({ border: `1px solid ${D.red}`, borderRadius: 14, padding: "10px 14px", margin: "14px 0 0", fontSize: 16, lineHeight: 1.5, color: D.text });

// Not product warnings: the plan is not there, is another home's, or may be.
const NO_PLAN = new Set(["alternate_address", "address_unchecked", "plan_unavailable"]);

// What the lawn plan says to check before spraying: the card's own blocks, then the plan's. `plan`: { data, loading, error,
// retry }, null on any other visit. A failed read says so: no warnings must mean there are none.
export function LawnPlanWarnings({ blocks, products, plan, D }) {
  const shown = useProductWarnings();
  const data = plan && answered(plan);
  const lines = [...blocks, ...planLines(data, blocks, products)].filter(({ code }) => shown || NO_PLAN.has(code));
  return (
    <>
      {lines.length > 0 && (
        <div role="alert" style={box(D)}>
          <div style={{ fontWeight: 600, color: D.red }}>Check these first</div>
          {lines.map((line, i) => <div key={i}>{line.message}</div>)}
        </div>
      )}
      {plan?.error && (
        <div role="alert" style={box(D)}>
          <div>{shown ? "The lawn plan's warnings did not load." : "The lawn plan did not load."}</div>
          <button type="button" onClick={plan.retry} style={{ ...D.action, marginTop: 8 }}>Retry</button>
        </div>
      )}
      {shown && plan && !data && !plan.error && <p role="status" style={{ margin: "14px 0 0", color: D.muted }}>Checking the lawn plan…</p>}
    </>
  );
}

export function LawnNitrogen({ plan, D }) {
  const data = answered(plan);
  const { used, limit } = data?.propertyGate?.annualN || {};
  if (data?.addressNotice || used == null || limit == null) return null;
  const lb = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return (
    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", columnGap: 12, border: `1px solid ${D.border}`, borderRadius: 14, padding: "12px 14px", margin: "0 0 18px", fontSize: 16, color: D.text }}>
      <span>Nitrogen this year</span>
      <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{lb(used)} of {lb(limit)} lb per 1,000</span>
    </div>
  );
}
