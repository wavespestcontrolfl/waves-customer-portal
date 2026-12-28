// admin-ui-standard: v1
// A Bora-Care job, step by step (owner 2026-12-28): pick the place, then Bring, Check, Mix, Spray and Finish. The same card is on the visit
// and in the SOP library. What the estimate sold, the label link and the pictures come from server/services/bora-care-card.js. An attic's
// gallons are the Complete sheet's own. Every other fact is Bora-Care's label, EPA 64405-1, accepted September 24, 2025.
import React, { useState } from "react";
import { Package } from "lucide-react";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { BORA_CARE_DILUTION_OPTIONS, findDilutionOption, plannedMixGallons } from "../tech/BoraCareFastCompleteSection";
import { Button, Field, Input, Select, Tab, TabList, Tabs } from "../ui";
import { fillVolumes } from "./PretreatCard";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Mix", "Spray", "Finish"];
const PLACES = ["Attic", "Framing", "Crawlspace"];
const SIZE = { Attic: "Attic floor, sq ft", Framing: "Wall, ft", Crawlspace: "Floor, sq ft" };
// One gallon covers up to 400 sq ft of wood, or 400 sq ft of a crawlspace's floor. On framing that is a wall 200 ft long, sprayed 2 ft up.
const COVERS = { Attic: 400, Framing: 200, Crawlspace: 400 };
const COVERS_TEXT = { Attic: "400 sq ft of wood", Framing: "200 ft of wall, 2 ft up", Crawlspace: "400 sq ft of floor" };
const USED_FOR = { "1:1 mix": "Curative, or any subterranean termites", "2:1 mix": "Foam or mist", "3:1 mix": "Rot in wood under 4 in thick", "5:1 mix": "Preventative" };
const ATTIC_SPRAYER = { name: "Bora-Care attic sprayer", gallons: 34 };
const BG = { name: "B&G", picture: "bg", gallons: 1 };

const number = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });
// A size no job has (below zero, or a slip of the thumb) counts as none.
const sizeOf = (text) => {
  const size = Number(String(text || "").replace(/,/g, ""));
  return size > 0 && size <= 100000 ? size : 0;
};
const tenth = (n) => Math.round(n * 10) / 10;

// Whole gallons, then ounces: "2 gal 48 fl oz".
function measure(ounces) {
  const gallons = Math.floor(ounces / 128);
  const rest = ounces - gallons * 128;
  return [gallons && `${number(gallons)} gal`, rest && `${rest} fl oz`].filter(Boolean).join(" ");
}

// Bora-Care goes up to the next ounce and the water makes up the rest, so a fill is never weaker than the label's.
function fillOf(gallons, totalParts) {
  const all = Math.round(gallons * 128);
  const product = Math.ceil(all / totalParts - 1e-6);
  return { gallons, product, water: all - product };
}

/** The gallons for the sizes typed, and what goes in each fill. Framing is always 1:1. */
export function boraCareMix(card, place, { size, second, strength }) {
  const { value, totalParts } = findDilutionOption(place === "Framing" ? "1:1 mix" : strength);
  const first = place === "Attic" ? plannedMixGallons({ atticFloorSqFt: sizeOf(size) }, card.hints) || 0 : tenth(sizeOf(size) / COVERS[place]);
  const extra = tenth(sizeOf(second) / COVERS[place]);
  const gallons = tenth(first + extra);
  const sprayer = gallons > 0 && gallons <= BG.gallons ? BG : ATTIC_SPRAYER;
  const fills = fillVolumes(gallons, sprayer.gallons).map((each) => fillOf(each, totalParts));
  const sum = (key) => fills.reduce((total, fill) => total + fill[key], 0);
  return { strength: value, gallons, extra, sprayer, fills, product: sum("product"), water: sum("water") };
}

const NoPicture = () => <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>;
// A tap on the picture shows it large, except on a row that opens something itself.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={url ? <ProductPhoto url={url} size={56} enlarge={row.href || row.onOpen ? undefined : name} /> : <NoPicture />} />;

const AtticSprayerRows = ({ pictures }) => <>
  <Item name={ATTIC_SPRAYER.name} note="34 gal tank, 150 ft hose" />
  <Item url={pictures.remote} name="Pump remote" />
  <Item url={pictures.cable} name="Power cable" />
</>;

function Bring({ card, place, mix, layer }) {
  const { pictures } = card;
  const [opens, page] = useEquipmentSteps(card.steps, layer);
  const framing = place === "Framing";
  return <>
    <RowCard title="Spray">
      <Item url={pictures.product} name="Bora-Care" value={mix.gallons > 0 && measure(mix.product)} />
      {mix.sprayer === BG ? <Item url={pictures.bg} name="B&G" note="1 gal" onOpen={opens("bg", "B&G")} /> : <AtticSprayerRows pictures={pictures} />}
      {mix.sprayer === BG && <Item url={pictures.bucket} name="5 gal bucket" />}
      <Item url={pictures.drill} name="Drill" />
      <Item url={pictures.mixer} name="Drill mixer" />
    </RowCard>
    <RowCard title="Wear">
      <Item url={pictures.gloves} name="14 mil nitrile gloves" />
      <Item url={pictures.goggles} name="Goggles" />
      {!framing && <Item url={pictures.respirator} name="Respirator" note="Pink and yellow cartridges" />}
      <Item name="Long sleeves, long pants, socks and shoes" />
    </RowCard>
    <RowCard title="Site">
      <Item url={pictures.light} name="Headlamp or work light" />
      {place === "Attic" && <Item url={pictures.ladder} name="Ladder" />}
      {!framing && <Item name="Plastic sheeting" />}
      <Item url={pictures.probe} name="Probe or screwdriver" />
      <Item url={pictures.meter} name="Moisture meter" />
      <Item url={pictures.tape} name="Tape measure" />
      <Item url={pictures.spillKit} name="Spill kit" />
      <Item name="Clean water" note="To rinse skin or eyes" />
      <Item url={pictures.product} href={card.labelUrl || undefined} name="Bora-Care label" />
      <Item url={pictures.sticker} name="Treatment sticker" />
    </RowCard>
    {page}
  </>;
}

const LOOK = ["Bare wood only. It cannot soak through paint, stain or sealer", "Take a moisture reading before you spray", "Write down the damage, and any wood you cannot reach"];
const CHECK = {
  Attic: [
    ["Look", LOOK],
    ["Set up", ["Leave the tank downstairs", "Keep the hose off your way out", "Lay plastic over insulation, ducts and stored items", "Keep people and pets out until the wood is dry"]],
    ["Heat", ["Start early, before the attic gets hot", "Dizzy, sick or confused? Get out and call for help"]],
  ],
  Framing: [
    ["Look", ["Framing inspection is done. If not, come back after it to check the treatment", "At least 60% of the bottom plates are wood. If not, Bora-Care cannot be the only termite treatment", LOOK[0]]],
    ["Set up", ["Tell the builder where you will spray", "Keep workers out until the wood is dry"]],
  ],
  Crawlspace: [
    ["Look", LOOK],
    ["Set up", ["Keep the hose off your way out", "Lay plastic over ducts and stored items", "Keep people and pets out until the wood is dry"]],
  ],
};
const Check = ({ place }) => CHECK[place].map(([title, lines]) => <SheetRows key={title} title={title} lines={lines} />);

const ORDER = {
  tank: ["Put all the water in the tank", "Run the drill mixer and pour in the Bora-Care slowly", "Keep mixing until it looks the same all through"],
  bucket: ["Put all the water in the bucket", "Run the drill mixer and pour in the Bora-Care slowly", "Keep mixing until it looks the same all through", "Pour it into the B&G"],
};

function Strength({ mix, onChange }) {
  return <>
    <Field label="Water to Bora-Care"><Select density="touch" value={mix.strength} onChange={(event) => onChange({ strength: event.target.value })}>
      {BORA_CARE_DILUTION_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{`${label}  ${USED_FOR[value]}`}</option>)}
    </Select></Field>
    {mix.strength === "5:1 mix" && <p role="note" className="m-0 text-16 text-alert-fg">Subterranean termites? Use 1:1, even to prevent them.</p>}
  </>;
}

const Fills = ({ mix, pictures }) => <RowCard title={mix.sprayer.name}>
  {mix.fills.map((fill, i) => <Item key={i} url={pictures[mix.sprayer.picture]} name={mix.fills.length > 1 ? `Fill ${i + 1}` : "One fill"} note={`${number(fill.gallons)} gal`}
    value={<>{measure(fill.product)}<span className="block text-14 font-normal text-ink-secondary">{`+ ${measure(fill.water)} water`}</span></>} />)}
</RowCard>;

function Mix({ card, place, mix, typed, onChange }) {
  const framing = place === "Framing";
  const box = (key, label) => <Field label={label}><Input density="touch" inputMode="decimal" value={typed[key] || ""} onChange={(event) => onChange({ [key]: event.target.value })} /></Field>;
  return <>
    {box("size", SIZE[place])}
    {box("second", framing ? "Second coat, ft of wall" : "Second coat, sq ft of wood")}
    {framing ? <RowCard title="Water to Bora-Care"><OpenRow name="1:1 only" /></RowCard> : <Strength mix={mix} onChange={onChange} />}
    {mix.gallons > 0 && <>
      <RowCard title="Mix">
        <OpenRow name="Total" note={mix.extra > 0 && `${number(mix.extra)} gal is the second coat`} value={`${number(mix.gallons)} gal`} />
        <OpenRow name="Bora-Care" value={measure(mix.product)} />
        <OpenRow name="Water" value={measure(mix.water)} />
      </RowCard>
      <Fills mix={mix} pictures={card.pictures} />
    </>}
    {framing && <RowCard title="Add to the total"><OpenRow name="Bath traps" value="8 to 16 fl oz per sq ft" /></RowCard>}
    <SheetRows title="Order" ordered lines={mix.sprayer === BG ? ORDER.bucket : ORDER.tank} />
    <SheetRows title="Do not" lines={[`Use it after ${mix.strength === "5:1 mix" ? "30 days" : "24 hours"}`, "Leave it in the sprayer overnight", "Add water to make it spray easier"]} />
  </>;
}

const WHERE = {
  Attic: ["Ceiling joists and trusses", "Rafters and roof decking", "Top plates"],
  Framing: ["Bottom plates, and the bottom 2 ft of every stud", "Inside and outside walls", "Slab beside the plates, 2 to 8 in out", "Slab cracks, 8 to 12 in each side", "Pipes: 2 ft up, and 6 in of slab around them", "Block walls: inside face, 2 ft up"],
  Crawlspace: ["Sills, plates, joists, girders and subfloor", "Piers", "Block walls, 2 ft up from the ground", "Never the soil"],
};
const PESTS = ["Fill their holes and tunnels with the mix", "Cannot reach them? Drill small holes into the wood and fill those", "Give the worst spots one more coat"];

const Spray = ({ place }) => <>
  <RowCard title="Amount"><OpenRow name="1 gal covers up to" value={COVERS_TEXT[place]} /></RowCard>
  <SheetRows title="Where" lines={WHERE[place]} />
  <SheetRows title="How" ordered lines={["Spray until the wood is wet all over", "Wait 20 minutes", "Second coat on trouble areas, and on wood with only 1 or 2 sides showing"]} />
  {place !== "Framing" && <SheetRows title="Termites or beetles in the wood" ordered lines={PESTS} />}
  {place !== "Framing" && <SheetRows title="Drywood termites" lines={["Foam or mist it into the wood. Spraying the outside does not reach them"]} />}
</>;

const Finish = ({ place, mix, typed }) => <>
  <SheetRows title="Photos" lines={["Before, with the moisture reading", "After", "Wood you could not treat", "The posted notice"]} />
  <RowCard title="Complete service">
    {sizeOf(typed.size) > 0 && <OpenRow name={SIZE[place]} value={number(sizeOf(typed.size))} />}
    <OpenRow name="Water to Bora-Care" value={findDilutionOption(mix.strength).label} />
    {mix.gallons > 0 && <OpenRow name="Gallons of mix sprayed" value={number(mix.gallons)} />}
    <OpenRow name="In your note" note="The pest, where you sprayed, and what you could not treat" />
  </RowCard>
  <SheetRows title="Before you leave" lines={[
    place === "Attic" ? "Post the notice by the attic hatch, garage scuttle or electrical panel" : "Post the treatment notice",
    `Tell the ${place === "Framing" ? "builder" : "customer"} to stay out until the wood is dry`,
    place !== "Framing" && "Found termites or beetles? Offer a follow-up inspection",
  ]} />
  <SheetRows title="Clean up" lines={[
    mix.sprayer !== BG && "The hose holds about 0.9 gal. Spray it out on the last wood",
    "Empty the sprayer and run clean water through it",
    mix.sprayer !== BG && "Never put anything but Bora-Care in this tank",
    "Wash your gloves before you take them off",
    "Wash these clothes apart from other laundry",
  ]} />
</>;

const BODY = { Bring, Check, Mix, Spray, Finish };

export default function BoraCareCard({ card, layer }) {
  const [place, setPlace] = useState("Attic");
  const [step, setStep] = useState("Bring");
  // Each place keeps its own sizes and strength.
  const [all, setAll] = useState({ Attic: { size: card.atticSqFt ? String(card.atticSqFt) : "", strength: card.dilutionLabel } });
  const typed = { strength: "1:1 mix", ...all[place] };
  const onChange = (patch) => setAll({ ...all, [place]: { ...typed, ...patch } });
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    {card.noticeWarning && <p role="alert" className="m-0 text-16 font-medium text-alert-fg">{card.noticeWarning}</p>}
    <Tabs value={place} onValueChange={setPlace} variant="section"><TabList aria-label="Place">{PLACES.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...{ card, place, typed, onChange, layer }} mix={boraCareMix(card, place, typed)} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
