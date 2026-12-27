import React from "react";
import { unreadOnly } from "../../lib/quiet-notes";
import { useQuiet } from "../ProductWarnings";

// How much of a product's yearly limit this lawn has used, from the server's own limit read (`yearUse`). Red once it is
// reached, too soon after the last treatment, or could not be read: a warning, never a block (owner 2026-10-30).
export const yearWords = ({ text, alert }) => [text && `${text}${alert ? "." : ""}`, alert].filter(Boolean).join(" ");

/** The year as the screen says it: with product warnings off, how much is used and that a limit was not read, and nothing about one reached. */
export function useShownYear(yearUse) {
  const alert = useQuiet(unreadOnly)(yearUse?.alert);
  return yearUse && { ...yearUse, alert };
}

export default function YearUse({ yearUse: read, red, muted }) {
  const yearUse = useShownYear(read);
  if (!yearUse?.text && !yearUse?.alert) return null;
  return (
    <div role={yearUse.alert ? "alert" : undefined} style={{ fontSize: 16, color: yearUse.alert ? red : muted }}>
      {yearWords(yearUse)}
    </div>
  );
}

// On the product's own sheet: the same, the days between treatments, and the label limits on file.
export function ProductFacts({ product: { yearUse, labelFacts = [] }, D }) {
  return (
    <>
      <YearUse yearUse={yearUse} red={D.red} muted={D.text} />
      {yearUse?.details.map((text) => <div key={text}>{text}</div>)}
      {labelFacts.length > 0 && <div>{labelFacts.join(" · ")}</div>}
    </>
  );
}
