// admin-ui-standard: v1
// What goes with every mix, whatever the product: the order in the tank, what to do with the rest of it, and for plants the palm and
// bed amounts and the soil drench rates. The lists are the server's own.
import React, { useState } from "react";
import { Field, Input } from "../ui";
import { OpenRow, RowCard } from "./SheetRows";

export const NumberField = ({ value, onChange, ...field }) => (
  <Field {...field}><Input type="number" inputMode="decimal" min="0" step="any" value={value} onChange={(event) => onChange(event.target.value)} /></Field>
);

const Lines = ({ of: List = "ul", lines }) => <List className={`m-0 space-y-2 pb-4 pl-9 pr-4 ${List === "ol" ? "list-decimal" : "list-disc"}`}>{lines.map((line) => <li key={line}>{line}</li>)}</List>;

// A palm is fed by its canopy (width x width / 105, rounded down to a tenth), a bed by its area.
const palmLb = (width) => Math.floor((width * width) / 10.5 + 1e-9) / 10;
const twoPlaces = (lb) => Math.round(lb * 100) / 100;
const bedLb = (sqft, { ratePer100Sqft, ratePer1000Min, ratePer1000Max }) => (ratePer100Sqft
  ? `${twoPlaces((sqft / 100) * ratePer100Sqft)} lb`
  : `${twoPlaces((sqft / 1000) * ratePer1000Min)} to ${twoPlaces((sqft / 1000) * ratePer1000Max)} lb`);

function PalmsAndBeds({ products }) {
  const [canopy, setCanopy] = useState("");
  const [beds, setBeds] = useState("");
  return <>
    <div className="grid grid-cols-2 items-end gap-3 px-4 pb-4">
      <NumberField label="Palm canopy (ft)" value={canopy} onChange={setCanopy} />
      <NumberField label="Beds (sq ft)" value={beds} onChange={setBeds} />
    </div>
    <ul aria-live="polite" className="m-0 list-none p-0">
      {canopy > 0 && <OpenRow name="Palm" note="8-0-12, or 0-0-16 in the summer blackout" value={`${palmLb(canopy)} lb`} />}
      {beds > 0 && products.map((product) => <OpenRow key={product.name} name={product.name} note={product.note} value={bedLb(beds, product)} />)}
    </ul>
  </>;
}

const LOW_TANK = "Under 10 gallons left in the 110 gallon rig: spray it out before topping off.";
const HERBICIDE_SPRAYER = "FlowZone #1 is for turf herbicides only. Plain water rinse will not clear Celsius, Blindside, or Certainty. Use FlowZone #2 or #3 for non-herbicide mixes.";
const JAR_TEST = [
  "A jar test proves physical mixing only — not plant safety or label legality.",
  "The mix rules do not catch air temperature heat limits, spray-water pH, and wait days after an oil or sulfur spray. Check every label.",
];

/** What to keep of the server's mix plan. */
export const pickGuides = ({ walesOrder, rinsateRules, calculators, stopServiceLines }) => ({
  visits: stopServiceLines,
  order: walesOrder.map(({ label }) => label),
  leftover: [...rinsateRules, LOW_TANK],
  beds: Object.values(calculators.bedGranularProducts),
  drench: Object.values(calculators.soilDrenchProducts).map(({ name, note }) => `${name}: ${note}`),
});

export default function MixGuides({ guides, plants }) {
  const [open, setOpen] = useState("");
  const row = (name, note, content) => <OpenRow name={name} note={note} expanded={open === name} onOpen={() => setOpen(open === name ? "" : name)}>{content}</OpenRow>;
  return (
    <RowCard title="Guides">
      {row("Mixing order", "The label comes first", <Lines of="ol" lines={guides.order} />)}
      {row("Jar test", null, <Lines lines={JAR_TEST} />)}
      {row("Leftover mix", "Never on driveways, curbs, swales or storm drains", <Lines lines={[...guides.leftover, HERBICIDE_SPRAYER]} />)}
      {plants && row("Palms and beds", null, <PalmsAndBeds products={guides.beds} />)}
      {plants && row("Soil drench", "By trunk or by height, as the label says", <Lines lines={guides.drench} />)}
    </RowCard>
  );
}
