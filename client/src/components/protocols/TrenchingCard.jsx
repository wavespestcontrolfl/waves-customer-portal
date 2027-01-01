// admin-ui-standard: v1
// A termite trenching visit, step by step: Bring, Check, Mix, Treat and Finish. The same card is on the visit and in the SOP library. The
// product, the pictures and the feet sold come from server/services/trenching-card.js, the mix from the pre-treat card's outside wall.
import React, { useState } from "react";
import { HelpCircle } from "lucide-react";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { ActionFeedback, Button, Field, Select, Tab, TabList, Tabs } from "../ui";
import { Icon, Item, MixOrder, MixRows, SizeBoxes, SprayRows, nozzleOf, number, pretreatMix } from "./PretreatCard";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Mix", "Treat", "Finish"];
const SIZES = { soil: "Soil ft", concrete: "Concrete ft", depth: "Depth ft" };
const AMOUNT = "4 gal per 10 ft, per ft deep";

/** Soil and concrete take the same gallons a foot, so one mix does both. */
export const trenchingMix = (product, { soil, concrete, depth }) =>
  pretreatMix(product, "Outside", { feet: String((Number(soil) || 0) + (Number(concrete) || 0)), depth });

// With no feet yet, both parts show. A house that is all soil never shows the drilling, and the reverse.
const partsOf = ({ soil, concrete }) => ({ soil: Number(soil) > 0 || !(Number(concrete) > 0), concrete: Number(concrete) > 0 || !(Number(soil) > 0) });

function Bring({ product, mix, parts, pictures, steps, layer }) {
  const [opens, page] = useEquipmentSteps(steps, layer);
  return <>
    <SprayRows {...{ product, mix, pictures, opens }} />
    <RowCard title="Safety">
      <Item url={pictures.gloves} name="Nitrile gloves" note="14 mil or thicker" />
      <Item url={pictures.glasses} name="Safety glasses" />
      {parts.concrete && <Item url={pictures.ears} name="Ear protection" note="Drilling" />}
      {parts.concrete && <Item url={pictures.respirator} name="P100 respirator" note="Mixing cement" />}
    </RowCard>
    <RowCard title="Dig">
      {parts.soil && <Item url={pictures.spade} name="Trenching spade" />}
      <Item url={pictures.tape} name="Tape measure" />
      <Item url={pictures.flags} name="Marking flags" />
      <Item url={pictures.kit} name="Termite rod" note="B&G VersaGun kit, not bought yet" />
      <OpenRow picture={<Icon of={HelpCircle} />} name="Flow meter" note="Not picked yet" />
    </RowCard>
    {parts.concrete && <RowCard title="Drill">
      <Item url={pictures.hammer} name="Rotary hammer" note="Milwaukee M18, not bought yet" />
      <Item url={pictures.bit} name="Masonry bit, 9/16 in" note="Not bought yet" />
      <Item url={pictures.kit} name="Slab injector, side-spray tip" note="In the VersaGun kit" />
      <Item url={pictures.plugs} name="Hole plugs, 9/16 in" note="Not bought yet" />
      <Item url={pictures.patch} name="Concrete patch" note="Drylok Fast Plug" />
      <Item url={pictures.pan} name="Mud pan" note="Mix the cement in it" />
      <Item url={pictures.knife} name="Plastic putty knife, 3 in" />
    </RowCard>}
    <RowCard title="Site">
      <Item url={product.labelPicture || product.picture} href={product.labelUrl || undefined} name={`${product.name} label`} />
      <Item url={pictures.sticker} name="Treatment sticker" />
    </RowCard>
    {page}
  </>;
}

// When to call 811: Florida Statutes 556.105(1) and 556.108(4)(a), read 2026-12-30. By hand to 18 in, a licensed pest company need not.
const Check = ({ parts }) => <>
  <SheetRows title="Job" lines={["Subterranean termites, not drywood", "Customer notice signed", "Treated before? Only if termites are back or the soil was dug up", "Plants and stored things are off the wall"]} />
  <SheetRows title="Find first" lines={["Water, sewer, gas, septic, irrigation and pool lines", "Wires, air ducts and drains", "Cracks and holes in the wall, inside and out", "Top of the footing: measure the depth from the ground", parts.concrete && "No room or basement under the concrete", parts.concrete && "Steel cables in the slab? Do not drill until it is scanned"]} />
  <SheetRows title="Call 811, 2 full business days ahead" lines={["Digging or rodding deeper than 18 in", parts.concrete && "Drilling concrete", "Any power digging tool", "In a marked easement or right-of-way"]} />
  <SheetRows title="People" lines={["People and pets away from the work", "If they see a leak inside, everyone goes out", "14 mil gloves, glasses, long sleeves, long pants"]} />
  <RowCard title="Do not treat">
    <OpenRow name="Raining" />
    <OpenRow name="Soaked soil or standing water" />
    <OpenRow name="Near a well" value="Within 5 ft" />
    {parts.concrete && <OpenRow name="Drill near a French drain" value="Within 2 ft" />}
    <OpenRow name="Where it can run into a drain or water" />
    <OpenRow name="Fruit or nut trees" />
    <OpenRow name="Plants people eat" value="Within 1 ft of the leaves" />
    <OpenRow name="Walls filled with foam board" />
  </RowCard>
</>;

const Mix = ({ product, mix, pictures, sizes, onSize }) => <>
  <SizeBoxes boxes={SIZES} sizes={sizes} onSize={onSize} />
  <MixRows {...{ product, mix, pictures }} />
  <RowCard title="Add to the total">
    <OpenRow name="Garage and spots inside" value={AMOUNT} />
    <OpenRow name="Block walls, inside the blocks" value="2 gal per 10 ft" />
    <OpenRow name="Bath trap" value="1 to 4 gal per sq ft" />
  </RowCard>
  <MixOrder mix={mix} />
</>;

const Treat = ({ mix, parts, pictures }) => <>
  <RowCard title="Settings">
    <Item url={nozzleOf(mix, pictures)} name="At the nozzle" value="25 PSI or less" />
    <OpenRow name="Amount" value={AMOUNT} />
  </RowCard>
  {parts.soil && <SheetRows title="Soil" ordered lines={["Photo before", "Move mulch and rock off the soil", "Dig against the wall, 6 in wide and at least 6 in deep. On a slope, dig it in steps", "Footing top is deeper? Rod holes in the trench, 12 in apart or less, down to it", "Pour the mix in the trench", "Mix it into the soil as you put it back", "Put the mulch and rock back"]} />}
  {parts.concrete && <SheetRows title="Concrete" ordered lines={["Photo before", "Mark holes along the wall, 12 in apart or less", "Drill 9/16 in holes through the concrete", "Rod the mix into the soil below", "Plug every hole, then patch it with cement"]} />}
  {parts.concrete && <SheetRows title="Cement" ordered lines={["Wear gloves, glasses and the respirator", "Wet the hole", "In the mud pan, mix 3 parts Drylok to 1 part water, like putty. Only what you can use in 3 minutes", "Press it in and smooth it flat with the putty knife. It sets in 3 to 5 minutes", "Throw out what is left and clean the pan and knife before you mix more"]} />}
  <SheetRows title="Inside" lines={["Termites inside? Treat that spot, at least 2 ft out in two directions or more", "Attached garage: drill the slab along its inside walls, 12 in apart or less"]} />
  <SheetRows title="Stop if the mix" lines={["Pools or comes back up", "Gets inside", "Runs toward a drain or water"]} />
  <SheetRows title="Limits" lines={["Never below the footing", "Footing deeper than 4 ft? Treat 4 ft", "No gaps", "Soil will not take it all? Call the office"]} />
  <SheetRows title="5 to 10 ft from a well, or beside a water pipe" ordered lines={["Dig the soil out onto plastic", "Mix it there, 1 gal per cubic ft", "Put it back once it soaks in"]} />
</>;

function Finish({ product, mix, sizes, parts }) {
  return <>
    <SheetRows title="Leaks" lines={["Look inside and out", "Clean up any leak before you leave"]} />
    <SheetRows title="Photos" lines={["Before", parts.soil && "Open trench", parts.concrete && "Drill holes, then patched", "After"]} />
    <RowCard title="Log">
      <OpenRow name="Product" value={product.name} />
      <OpenRow name="EPA number" value={product.epa} />
      <OpenRow name="Strength" value="0.06%" />
      {Object.entries(SIZES).map(([key, label]) => Number(sizes[key]) > 0 && <OpenRow key={key} name={label} value={sizes[key]} />)}
      {mix.gallons > 0 && <OpenRow name="Gallons mixed" value={number(mix.gallons)} />}
      <OpenRow name="Gallons on each wall" />
      {parts.concrete && <OpenRow name="Holes drilled and sealed" />}
      <OpenRow name="Spots you could not reach" />
    </RowCard>
    <SheetRows title="Site" lines={["Put up the treatment sticker"]} />
    <RowCard title="Next visit">
      <OpenRow name="Look for termites" value="In 30 days" />
      <OpenRow name="Look again" value="In 90 days" />
    </RowCard>
    <SheetRows title="Tell the customer" lines={["Stay off until it dries", "Do not dig in the treated strip"]} />
  </>;
}

const BODY = { Bring, Check, Mix, Treat, Finish };
const sold = (value) => (value ? String(value) : "");

function Steps({ card, layer }) {
  const [step, setStep] = useState("Bring");
  const [name, setName] = useState(card.products[0].name);
  const [sizes, setSizes] = useState({ soil: sold(card.soilFeet), concrete: sold(card.concreteFeet), depth: sold(card.depthFt) });
  const product = card.products.find((p) => p.name === name) || card.products[0];
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    {card.products.length > 1 && <Field label="Product"><Select density="touch" value={product.name} onChange={(event) => setName(event.target.value)}>
      {card.products.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
    </Select></Field>}
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...{ product, sizes, layer }} onSize={(key, value) => setSizes({ ...sizes, [key]: value })} mix={trenchingMix(product, sizes)} parts={partsOf(sizes)} pictures={card.pictures} steps={card.steps} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}

export default function TrenchingCard({ card, layer }) {
  if (card.notReady) return <ActionFeedback error>{`${card.notReady} was sold on this job, and this card has no directions for it. Call the office before you mix.`}</ActionFeedback>;
  return <Steps card={card} layer={layer} />;
}
