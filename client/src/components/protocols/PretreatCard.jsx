// admin-ui-standard: v1
// A termite pre-treat, step by step (owner 2026-12-28): pick the job, then Bring, Check, Mix, Spray and Finish. The same card is on the
// visit and in the SOP library. Label facts and pictures come from server/services/pretreat-card.js, the mix from termitePretreatRates.js.
import React, { useState } from "react";
import { HelpCircle, Package } from "lucide-react";
import { computePretreatChemistry, lookupPretreatProduct } from "../../lib/termitePretreatRates";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { ActionFeedback, Button, Field, Input, Select, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const JOBS = ["Footers", "Slab", "Outside"];
const STEPS = ["Bring", "Check", "Mix", "Spray", "Finish"];
const LABELS = { area: "Slab sq ft", feet: "Footer ft", depth: "Depth ft" };
// 10 gallons or less goes in the backpack (owner 2026-12-28: 100 sq ft).
const TANK = { name: "Tank #2", picture: "tank", gallons: 110 };
const PUMP = "Udor KAPPA-18/12-HP pump";
const BACKPACK = { name: "FlowZone #2 or #3", picture: "backpack", gallons: 4 };
const DEEP = "4 gal per 10 ft, per ft deep";
const AREA = "1 gal per 10 sq ft";

function boxesOf(job, product) {
  if (job === "Slab") return LABELS;
  if (job === "Outside") return { feet: "Wall ft", depth: LABELS.depth };
  return { ...(product.openTrench && { area: "Trench sq ft" }), feet: LABELS.feet, depth: LABELS.depth };
}

export const number = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });
// Rounded up to a tenth, so the mix is never weaker than the label's.
const roundUp = (n) => Math.ceil(n * 10 - 1e-6) / 10;

// Full fills, then the rest. A last fill under a quarter of the sprayer is too small to measure for, so it shares with the one before it.
export function fillVolumes(gallons, size) {
  const full = Math.floor(gallons / size + 1e-6);
  const rest = gallons - full * size;
  const fills = Array(full).fill(size);
  if (rest < 0.05) return fills;
  if (!full || rest >= size / 4) return [...fills, rest];
  return [...fills.slice(1), (size + rest) / 2, (size + rest) / 2];
}

/** The gallons for the sizes typed, and what goes in each fill. No gallons until a footer's depth is in. */
export function pretreatMix(product, job, sizes) {
  const boxes = boxesOf(job, product);
  const typed = (key) => (boxes[key] ? sizes[key] : "");
  // The certificate asks for a foundation type beside the depth. Here the job stands for it.
  const { gallons } = computePretreatChemistry({ productName: product.name, squareFootage: typed("area"), linearFeet: typed("feet"), trenchDepthFt: typed("depth"), foundationType: job });
  const sprayer = gallons > 0 && gallons <= 10 ? BACKPACK : TANK;
  const { concentrateOzPerGal } = lookupPretreatProduct(product.name);
  const fills = fillVolumes(gallons || 0, sprayer.gallons).map((water) => ({ gallons: water, ounces: roundUp(water * concentrateOzPerGal) }));
  return { gallons, sprayer, fills, ounces: fills.reduce((sum, fill) => sum + fill.ounces, 0) };
}

export const Icon = ({ of: Shape }) => <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Shape size={28} aria-hidden /></span>;
// A tap on the picture shows it large, except on a row that opens something itself.
export const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={url ? <ProductPhoto url={url} size={56} enlarge={row.href || row.onOpen ? undefined : name} /> : <Icon of={Package} />} />;

/** What the mix goes out of, and the product. Trenching (TrenchingCard.jsx) sprays with the same. */
export function SprayRows({ product, mix, pictures, opens }) {
  const tank = mix.sprayer === TANK;
  return (
    <RowCard title="Spray">
      <Item url={pictures[mix.sprayer.picture]} name={mix.sprayer.name} note={`${mix.sprayer.gallons} gal`} onOpen={opens(mix.sprayer.picture, mix.sprayer.name)} />
      {tank && <Item url={pictures.pump} name={PUMP} onOpen={opens("pump", PUMP)} />}
      {tank && <Item url={pictures.gun} name="LESCO MAG1 gun" />}
      {tank && <OpenRow picture={<Icon of={HelpCircle} />} name="Low-pressure tip" note="Not picked yet" />}
      <Item url={product.picture} name={product.name} value={mix.ounces > 0 && `${number(mix.ounces)} fl oz`} />
    </RowCard>
  );
}

function Bring({ job, product, mix, pictures, steps, layer }) {
  const [opens, page] = useEquipmentSteps(steps, layer);
  return <>
    <SprayRows {...{ product, mix, pictures, opens }} />
    <RowCard title="Safety">
      <Item url={pictures.gloves} name="Nitrile gloves" note="14 mil or thicker" />
      <Item url={pictures.glasses} name="Safety glasses" />
    </RowCard>
    <RowCard title="Site">
      {job !== "Slab" && <Item url={pictures.spade} name="Trenching spade" />}
      <Item url={pictures.tape} name="Tape measure" />
      <Item url={product.labelPicture || product.picture} href={product.labelUrl || undefined} name={`${product.name} label`} />
      <Item url={pictures.sticker} name="Treatment sticker" />
    </RowCard>
    {page}
  </>;
}

const READY = { Footers: "Footer is poured", Slab: null, Outside: "Final grade is done" };

function Check({ job, product }) {
  const ready = job === "Footers" && product.openTrench ? "Open trench or poured footer" : READY[job];
  const pour = job === "Slab" || (job === "Footers" && product.openTrench);
  return <>
    <SheetRows title="Job" lines={[ready, "Customer notice signed", pour && product.cover]} />
    <SheetRows title="People" lines={["Tell the contractor where you will spray", "Workers and pets out until it soaks in", "14 mil gloves, glasses, long sleeves, long pants"]} />
    <RowCard title="Do not spray">
      <OpenRow name="Raining" />
      <OpenRow name="Soaked soil or standing water" />
      <OpenRow name="Near a well" value="Within 10 ft" />
      {product.avoid.map(([name, value]) => <OpenRow key={name} name={name} value={value} />)}
      {job === "Outside" && <OpenRow name="Driveway, garage door, or the wall above them" />}
    </RowCard>
  </>;
}

/** A box for each size, by its key. */
export const SizeBoxes = ({ boxes, sizes, onSize }) => (
  <div className="grid grid-cols-3 gap-3">
    {Object.entries(boxes).map(([key, label]) => <Field key={key} label={label}><Input density="touch" inputMode="decimal" value={sizes[key] || ""} onChange={(event) => onSize(key, event.target.value)} /></Field>)}
  </div>
);

/** The gallons and the product, all together and for each fill. */
export const MixRows = ({ product, mix, pictures }) => mix.fills.length > 0 && <>
  <RowCard title="Mix">
    <OpenRow name="Total" value={`${number(mix.gallons)} gal`} />
    <OpenRow name={product.name} value={`${number(mix.ounces)} fl oz`} />
  </RowCard>
  <RowCard title={mix.sprayer.name}>
    {mix.fills.map((fill, i) => <Item key={i} url={pictures[mix.sprayer.picture]} name={`Fill ${i + 1}`} note={`${number(fill.gallons)} gal`} value={`${number(fill.ounces)} fl oz`} />)}
  </RowCard>
</>;

export function MixOrder({ mix }) {
  const order = mix.sprayer === TANK
    ? ["Water to 1/3, hose above the tank opening", "Pump on", "Add product", "Fill with water", "Run the pump until mixed"]
    : ["Water to 1/3", "Add product", "Fill with water", "Close it and shake"];
  return <SheetRows title="Order" ordered lines={order} />;
}

function Mix({ job, product, mix, pictures, sizes, onSize }) {
  return <>
    <SizeBoxes boxes={boxesOf(job, product)} sizes={sizes} onSize={onSize} />
    <MixRows {...{ product, mix, pictures }} />
    {job !== "Outside" && <RowCard title="Add to the total">
      {job === "Slab" && <OpenRow name="Around pipes" value={product.pipes} />}
      {job === "Slab" && <OpenRow name="Sides of a thick edge trench" value={AREA} />}
      <OpenRow name="Block voids" value="2 gal per 10 ft" />
    </RowCard>}
    <MixOrder mix={mix} />
  </>;
}

const WHERE = {
  Footers: ["Soil beside the footer, both sides"],
  Slab: ["All soil under the slab, with porch and garage", "Thick edge: bottom and sides of the edge trench"],
  Outside: ["Soil along the outside wall, all the way around"],
};

/** The picture of what the mix comes out of. */
export const nozzleOf = (mix, pictures) => (mix.sprayer === TANK ? pictures.gun : pictures.backpack);

function Spray({ job, product, mix, pictures }) {
  const deep = { Footers: "Beside footers", Slab: "Footers, in a trench", Outside: "Trench, 6 in wide" }[job];
  return <>
    <RowCard title="Settings"><Item url={nozzleOf(mix, pictures)} name="At the nozzle" value={job === "Outside" ? "25 PSI or less" : product.psi} /></RowCard>
    <RowCard title="Amounts">
      {job === "Slab" && <OpenRow name="Slab soil" value={AREA} />}
      {job === "Slab" && <OpenRow name="Thick edge trench" value={AREA} />}
      {job === "Footers" && product.openTrench && <OpenRow name="Open trench" value={AREA} />}
      <OpenRow name={deep} value={DEEP} />
    </RowCard>
    <SheetRows title="Where" lines={[job === "Footers" && product.openTrench && "All soil in the open trench", ...WHERE[job], "Ground down to the top of the footing, never below the footing", job === "Slab" && "Never below the thick edge", "No gaps", "Clean up any leak before you leave"]} />
  </>;
}

function Finish({ job, product, mix, sizes }) {
  const boxes = Object.entries(boxesOf(job, product)).filter(([key]) => sizes[key]);
  return <>
    <SheetRows title="Photos" lines={["Before", "After"]} />
    <RowCard title="Certificate">
      <OpenRow name="Product" value={product.name} />
      <OpenRow name="EPA number" value={product.epa} />
      <OpenRow name="Strength" value="0.06%" />
      {boxes.map(([key, label]) => <OpenRow key={key} name={label} value={sizes[key]} />)}
      {mix.gallons > 0 && <OpenRow name="Gallons mixed" value={number(mix.gallons)} />}
    </RowCard>
    <SheetRows title="Site" lines={["Put up the treatment sticker", job !== "Outside" && "Book the final perimeter treatment"]} />
  </>;
}

const BODY = { Bring, Check, Mix, Spray, Finish };

function Steps({ card, layer }) {
  const [job, setJob] = useState("Slab");
  const [step, setStep] = useState("Bring");
  const [name, setName] = useState(card.products[0].name);
  // Each job keeps its own sizes, so a footer's feet never count for the outside wall.
  const [typed, setTyped] = useState({ Slab: { area: card.slabSqFt ? String(card.slabSqFt) : "" } });
  const product = card.products.find((p) => p.name === name) || card.products[0];
  const sizes = typed[job] || {};
  const onSize = (key, value) => setTyped({ ...typed, [job]: { ...sizes, [key]: value } });
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={job} onValueChange={setJob} variant="section"><TabList aria-label="Job">{JOBS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {card.products.length > 1 && <Field label="Product"><Select density="touch" value={product.name} onChange={(event) => setName(event.target.value)}>
      {card.products.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
    </Select></Field>}
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...{ job, product, sizes, onSize }} mix={pretreatMix(product, job, sizes)} pictures={card.pictures} steps={card.steps} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}

export default function PretreatCard({ card, layer }) {
  if (card.notReady) return <ActionFeedback error>{`${card.notReady} was sold on this job, but it is not cleared for pre-treats yet. Call the office before you mix.`}</ActionFeedback>;
  return <Steps card={card} layer={layer} />;
}
