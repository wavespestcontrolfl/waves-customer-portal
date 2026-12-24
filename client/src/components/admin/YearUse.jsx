import React from "react";

// How much of a product's yearly limit this lawn has used, from the server's own limit read (`yearUse`). Red once it is
// reached, too soon after the last treatment, or could not be read: a warning, never a block (owner 2026-10-30).
export default function YearUse({ yearUse, red, muted }) {
  if (!yearUse?.text && !yearUse?.alert) return null;
  return (
    <div role={yearUse.alert ? "alert" : undefined} style={{ fontSize: 14, color: yearUse.alert ? red : muted }}>
      {[yearUse.text && `${yearUse.text}${yearUse.alert ? "." : ""}`, yearUse.alert].filter(Boolean).join(" ")}
    </div>
  );
}

// On the product's own sheet: the same, the days between treatments, and the label limits on file.
export function ProductFacts({ product: { yearUse, labelFacts = [] }, D }) {
  return (
    <>
      <YearUse yearUse={yearUse} red={D.red} muted={D.text} />
      {yearUse?.details.map((text) => <div key={text}>{text}</div>)}
      {labelFacts.length > 0 && <div>Label: {labelFacts.join(" · ")}</div>}
    </>
  );
}
