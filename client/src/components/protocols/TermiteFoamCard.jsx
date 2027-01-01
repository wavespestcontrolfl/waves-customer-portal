// admin-ui-standard: v1
// A termite foam visit, step by step (owner 2026-12-28): Inside or Outside, then Bring, Check, Drill, Foam and Finish. The same card is on
// the visit and in the SOP library. The pictures, the label and the holes sold come from server/services/termite-foam-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const JOBS = ["Inside", "Outside"];
const STEPS = ["Bring", "Check", "Drill", "Foam", "Finish"];

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen || row.href ? undefined : name} />} />;

function Bring({ cans, labelUrl, pictures, steps, layer }) {
  const [opens, page] = useEquipmentSteps(steps, layer);
  return <>
    <RowCard title="Foam">
      <Item url={pictures.foam} name="Termidor Foam" note="With its tube and tip" value={cans && `${cans} ${cans === 1 ? "can" : "cans"}`} onOpen={opens("foam", "Termidor Foam")} />
      <Item url={pictures.label} name="Termidor Foam label" href={labelUrl} />
    </RowCard>
    <RowCard title="Drill">
      <Item url={pictures.drill} name="Milwaukee M18 drill" />
      <Item url={pictures.battery} name="Milwaukee battery" />
      <Item url={pictures.bit} name="1/4 in bit" note="Drywall and wood" />
      <Item url={pictures.masonryBit} name="3/8 in masonry bit" note="Concrete" />
      <Item url={pictures.spackling} name="DAP DryDex spackling" note="Drywall" />
      <Item url={pictures.woodFiller} name="DAP Plastic Wood-X" note="Wood filler" />
      <Item url={pictures.plugs} name="3/8 in plastic plugs" note="Concrete" />
      <Item url={pictures.vacuum} name="Hoover vacuum" />
    </RowCard>
    <RowCard title="Find">
      <Item url={pictures.light} name="Flashlight" />
      <Item url={pictures.probe} name="Probe or screwdriver" />
    </RowCard>
    <RowCard title="Safety">
      <Item url={pictures.gloves} name="Nitrile gloves" />
      <Item url={pictures.glasses} name="Safety glasses" />
    </RowCard>
    <RowCard title="Site"><Item url={pictures.sticker} name="Treatment sticker" /></RowCard>
    {page}
  </>;
}

const Check = ({ job }) => <>
  <RowCard title="Which termite?">
    <OpenRow name="Drywood" note="Pellets, tiny holes in the wood" />
    <OpenRow name="Subterranean" note="Mud tubes, mud in the wood" />
  </RowCard>
  <RowCard title="Call the office first">
    <OpenRow name="Not sure it is termites" />
    <OpenRow name="Drywood in several rooms" />
    <OpenRow name="Subterranean inside a wall" note="Needs soil or bait work too" />
    <OpenRow name="Nest up high, no mud to the ground" note="May be Formosan" />
  </RowCard>
  <SheetRows title="Job" lines={["Customer notice signed", "Customer said yes to the spots and the holes", "Foamed here before? Wait 30 days, then only if still active"]} />
  <SheetRows title="People" lines={["People and pets out until it dries", "Gloves, glasses, long sleeves, long pants"]} />
  <RowCard title="Do not drill"><OpenRow name="Near wires, pipes, or phone and cable lines" /></RowCard>
  <RowCard title="Do not foam">
    <OpenRow name="Outlets, switches, motors or electronics" />
    <OpenRow name="Near heat or a flame" />
    {job === "Inside" ? <OpenRow name="Food, dishes or kitchen counters" /> : <>
      <OpenRow name="Raining, or soaked soil" />
      <OpenRow name="Driveways, patios and walks" />
      <OpenRow name="Ground under fruit or nut trees, or a vegetable garden" />
      <OpenRow name="Near a lake, pond or river" value="Within 15 ft" />
      <OpenRow name="Near a bay or salt marsh" value="Within 60 ft" />
    </>}
  </RowCard>
</>;

const WHERE = {
  Inside: ["Termite tunnels and damaged wood", "Wall voids", "Around tubs and showers", "Where pipes come through", "Under the slab, where termites are active"],
  Outside: ["Damaged wood: siding, decks, fences, posts", "Gaps where wood meets the foundation", "Tree stumps and trunks with termites"],
};
const Drill = ({ job }) => <>
  <SheetRows title="Where" lines={WHERE[job]} />
  <SheetRows title="Order" ordered lines={["Photo before", "Find the tunnel in the wood and mark how far it goes", "Check for wires and pipes", "Drill into the tunnel, not just the empty wall", "Vacuum the dust"]} />
</>;

const Foam = ({ job }) => <>
  <RowCard title="Can"><OpenRow name="Can is warm" value="Over 60°F" /></RowCard>
  <SheetRows title="Order" ordered lines={["Shake the can well", "Cap off, snap the tip on, finger cover off", "Tip in the hole, foam until the space is full", "Let go, then leave the tip in 8 seconds", "Wipe up any foam that comes out", "Finger cover back on when done"]} />
  {job === "Outside" && <SheetRows title="Mud tubes" ordered lines={["Break open a section", "Foam the opening and 2 inches each way"]} />}
</>;

const Finish = ({ job, epa, holes }) => <>
  <SheetRows title="Holes" lines={[job === "Inside" ? "Plug every hole in rooms people use" : "Plug every hole rain can reach", job === "Inside" && "Fill drywall holes with DAP DryDex spackling", "Fill wood holes with DAP Plastic Wood-X", job === "Outside" && "Paint over the filler once it is dry", job === "Outside" && "No foam left on the surface", "Dust is cleaned up"]} />
  <SheetRows title="Photos" lines={["Before", "After", job === "Inside" && "Old pellets, then clean them up"]} />
  <RowCard title="Log">
    <OpenRow name="Product" value="Termidor Foam" />
    <OpenRow name="EPA number" value={epa} />
    <OpenRow name="Strength" value="0.005%" />
    {holes && <OpenRow name="Holes sold" value={holes} />}
    <OpenRow name="Where, how many holes, cans used" />
  </RowCard>
  <SheetRows title="Site" lines={["Put up the treatment sticker", "Cans stay under 104°F, not in a hot truck"]} />
  <RowCard title="Next visit"><OpenRow name="Look for new pellets or mud" value="In 30 days" /></RowCard>
  <SheetRows title="Tell the customer" lines={["Only these spots are treated, not the whole house", "Stay off until it dries"]} />
</>;

const BODY = { Bring, Check, Drill, Foam, Finish };

export default function TermiteFoamCard({ card, layer }) {
  const [job, setJob] = useState("Inside");
  const [step, setStep] = useState("Bring");
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={job} onValueChange={setJob} variant="section"><TabList aria-label="Job">{JOBS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} job={job} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
