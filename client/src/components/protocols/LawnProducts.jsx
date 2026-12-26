// admin-ui-standard: v1
// What our lawn program uses for what the photos show, with no visit open (owner 2026-12-26). It is the same mix a lawn visit shows,
// from this month's program. The grass is St. Augustine until another one is picked.
import React, { useState } from "react";
import useSavedAnswer from "../../hooks/useSavedAnswer";
import { etDateString } from "../../lib/timezone";
import { LawnFor } from "../admin/LawnMixSheet";
import { ActionFeedback, Select, UiSurface } from "../ui";
import { GRASSES } from "./IdentifySheet";

// The mix sheet takes its colors from its host.
const MIX_VARS = {
  "--mix-text": "var(--text-primary)", "--mix-muted": "var(--text-secondary)", "--mix-card": "var(--surface-primary)",
  "--mix-border": "var(--border-default)", "--mix-red": "var(--waves-ring-alert)", color: "var(--mix-text)",
};
const PROGRAM = ["st_augustine", "bermuda", "zoysia"]; // Bahia has no lawn program

function Products({ grass, names }) {
  // Kept by month too: last month's answer is not this month's program.
  const { data, error, retry } = useSavedAnswer(`/tech/snap-id/lawn-products?grass=${grass}`, `waves_lawn_seen_v1_${grass}_${etDateString().slice(0, 7)}`, (answer) => answer);
  if (!data) return error ? <ActionFeedback error onRetry={retry}>Could not load the products.</ActionFeedback> : <ActionFeedback>Loading</ActionFeedback>;
  const mixes = LawnFor({ card: { products: data.products, lawnGrass: { grassType: grass } }, names });
  return mixes ? <UiSurface density="touch" style={MIX_VARS}>{mixes}</UiSurface> : <ActionFeedback>{`Nothing in the ${data.month} lawn program for it.`}</ActionFeedback>;
}

export default function LawnProducts({ names }) {
  const [grass, setGrass] = useState(PROGRAM[0]);
  return <>
    <Select aria-label="Grass" value={grass} onChange={(event) => setGrass(event.target.value)}>
      {PROGRAM.map((key) => <option key={key} value={key}>{GRASSES[key]}</option>)}
    </Select>
    <Products key={grass} grass={grass} names={names} />
  </>;
}
