// admin-ui-standard: v1
// A tree & shrub visit, step by step (owner 2026-12-28): Bring, Check, Spread, Treat and Finish, on a stop, on a visit's SOP and in the SOP library,
// where the year of each plan opens a month. The products, amounts and finds come from server/services/tree-shrub-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import YEAR from "../../../../shared/tree-shrub-year.json";
import { formatMeasuredRange } from "../../lib/mix-amount";
import { formatETDateOnly } from "../../lib/timezone";
import ProductPhoto from "../ProductPhoto";
import { PestPhotoStrip, PestPhotoThumb } from "../tech/PestPhotos";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { ProductWarning, useProductWarnings, useQuiet } from "../ProductWarnings";
import { scoopText } from "../admin/MixParts";
import { sentences } from "../admin/SeenProducts";
import { rowWarningInfo } from "../admin/ProtocolMixTable";
import { unreadOnly } from "../../lib/quiet-notes";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Spread", "Treat", "Finish"];
const SPRAYERS = [["B&G, 1 gal", 1], ["FlowZone, 4 gal", 4]];
const GLOVES = {
  nitrile: { picture: "gloves", name: "Nitrile gloves" },
  nitrile14: { picture: "chemicalGloves", name: "Chemical gloves", note: "Nitrile, 14 mil or thicker" },
};

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.href || row.onOpen ? undefined : name} />} />;

const pounds = ({ lb }) => lb > 0 && `${lb} lb`;
const palmCount = (home) => home?.palms && Object.values(home.palms).reduce((sum, n) => sum + n, 0);
const noneHere = (home, { kind }) => (kind === "beds" ? home?.beds.sqft === 0 : palmCount(home) === 0);
const DUE = { beds: "60 days since the last, once a quarter", palms: "3 months since the last" };
const due = ({ spread, home }) => spread.filter((product) => !product.skip && !noneHere(home, product));

function Bring({ card, layer }) {
  const { pictures, finds, home, steps } = card;
  const [opens, page] = useEquipmentSteps(steps, layer);
  const spread = due(card);
  const special = [...new Set(finds.map((find) => find.gloves))].filter((key) => key !== "nitrile");
  const eyewear = finds.filter((find) => find.eyewear);
  const usedFor = (key) => `For ${[...new Set(finds.filter((find) => find.gloves === key).map((find) => find.name))].join(", ")}`;
  return <>
    {spread.length > 0 && <RowCard title={home ? "Spread" : "Spread, if due"}>
      {spread.map((product) => <Item key={product.key} url={product.picture} name={product.name} value={pounds(product)} />)}
      {spread.some(({ kind }) => kind === "beds") && <Item url={pictures.handSpreader} name="Hand spreader" onOpen={opens("handSpreader", "Hand spreader")} />}
      <Item name="1 lb scoop" />
      <Item url={pictures.blower} name="Leaf blower" />
    </RowCard>}
    <RowCard title="Spray">
      <Item url={pictures.bg} name="B&G" onOpen={opens("bg", "B&G")} />
      <Item url={pictures.flowzone} name="FlowZone #2 or #3" onOpen={opens("flowzone", "FlowZone #2 or #3")} />
    </RowCard>
    <RowCard title="Safety">
      <Item url={pictures.gloves} name="Nitrile gloves" />
      {special.map((key) => <Item key={key} url={pictures[GLOVES[key].picture]} name={GLOVES[key].name} note={usedFor(key)} />)}
      {eyewear.length > 0 && <Item url={pictures.glasses} name="Safety glasses" note={`Only for ${eyewear.map((find) => find.name).join(", ")}`} />}
    </RowCard>
    <RowCard title="Site">
      <Item url={pictures.sign} name="Yard sign" />
    </RowCard>
    {page}
  </>;
}

function homeRows({ beds, palms, palmsOnFile }, sizes) {
  const counted = palms && sizes.filter(({ key }) => palms[key]).map(({ key, label }) => `${palms[key]} ${label.toLowerCase()}`).join(", ");
  return [
    ["Beds", beds.sqft == null ? "Not set" : beds.sqft === 0 ? "None" : `${beds.confirmed ? "" : "About "}${beds.sqft.toLocaleString("en-US")} sq ft`],
    ["Palms", palms ? counted || "None" : palmsOnFile ? `${palmsOnFile}, sizes not set` : "Not set"],
  ];
}

const Check = ({ card }) => <>
  {card.home && <RowCard title="This home">{homeRows(card.home, card.palmSizes).map(([name, value]) => <OpenRow key={name} name={name} value={value} />)}</RowCard>}
  <SheetRows title="Beds" lines={["Weeds already up: pull them", "Turn over leaves, look for bugs", "Blooming, or bees on it: no insect spray there"]} />
  <SheetRows title="Palms" lines={["New fronds: small or frizzled", "Center spear: tug it, it should hold", "Trunk: look for a hard shelf on the lower 5 ft"]} />
  <RowCard title="Photo and call the office">
    <OpenRow name="Spear pulls out" />
    <OpenRow name="Shelf on the trunk" />
    <OpenRow name="Fronds dying down one side" />
  </RowCard>
</>;

function BedsCard({ product }) {
  return <RowCard title={product.use}>
    <Item url={product.picture} name={product.name} note="All beds, two passes" value={pounds(product)} />
    <OpenRow name="Measure" value={product.cups} />
    {product.scoops > 0 && <OpenRow name="Scoops" value={scoopText(product.scoops).replace(/ scoops?$/, "")} />}
  </RowCard>;
}

function PalmCard({ product, home, sizes }) {
  const shown = sizes.filter(({ key }) => !home?.palms || home.palms[key]);
  return <RowCard title={product.use}>
    <Item url={product.picture} name={product.name} note="Under the whole canopy, not at the trunk" value={pounds(product)} />
    {shown.map(({ key, label, hint, lb }) => <OpenRow key={key} name={home?.palms ? `${home.palms[key]} ${label.toLowerCase()}` : label} note={hint} value={`${scoopText(lb)} each`} />)}
    <OpenRow name="Under 8 ft wide" value="Half a small" />
  </RowCard>;
}

function Spread({ card }) {
  const spread = due(card);
  const skipped = card.spread.filter(({ skip }) => skip);
  return <>
    {!card.home && <RowCard title="Only if due">{spread.map(({ key, name, kind }) => <OpenRow key={key} name={name} note={DUE[kind]} />)}</RowCard>}
    {spread.map((product) => (product.kind === "beds" ? <BedsCard key={product.key} product={product} />
      : <PalmCard key={product.key} product={product} home={card.home} sizes={card.palmSizes} />))}
    {skipped.length > 0 && <RowCard title="Skip today">
      {skipped.map((product) => <Item key={product.key} url={product.picture} name={product.name} note={<ProductWarning of={product.skip}>{product.skip}</ProductWarning>} />)}
    </RowCard>}
    {spread.length > 0 && <SheetRows title="After" lines={["Blow granules off pavement, back into the beds", "Do not breathe the dust, and wash up after"]} />}
    {spread.length > 0 && <RowCard title="Keep off">
      <OpenRow name="Ponds, canals and drains" value="10 ft" />
      {spread.some(({ kind }) => kind === "palms") && <OpenRow name="North Port wetlands" note="No fertilizer in swales" value="25 ft" />}
    </RowCard>}
    {spread.some(({ key }) => key === "snapshot") && <RowCard title="No Snapshot">
      <OpenRow name="Annual flowers, now or within a year" />
      <OpenRow name="New plants, until the soil settles" />
      <OpenRow name="Groundcover still filling in" />
    </RowCard>}
  </>;
}

// One amount, or the low and the high end of the label's range.
function amountRows({ perGallon, smallSprayer }, gallons) {
  const [low, high, unit] = smallSprayer ? [smallSprayer.tsp, smallSprayer.tspMax, "tsp"] : [perGallon.amount, perGallon.amountMax, perGallon.unit];
  const ends = formatMeasuredRange(low * gallons, high && high * gallons, unit).split(" – ");
  return ends.length > 1 ? [["A few", ends[0]], ["Many", ends[1]]] : [["Add", ends[0]]];
}

// On a stop, what its label, weather and sprayer checks say about a find's product, each once. `guide` is the stop's field guide.
function useFindWarnings({ key }, guide, products) {
  const shown = useProductWarnings();
  const quiet = useQuiet(unreadOnly);
  const product = guide?.products[key];
  if (!product) return [];
  const rows = (guide.mixRates || []).filter((row) => row.product === product.name);
  const lines = [quiet(product.mixWarning), ...rows.map((row) => rowWarningInfo(row, products, shown)?.text)].filter(Boolean);
  return lines.filter((line, i) => !lines.some((other, j) => j !== i && other.includes(line) && (other !== line || j < i)));
}

function Find({ find, pictures, guide, products, onBack }) {
  const warnings = useFindWarnings(find, guide, products);
  const spray = find.rates.find((rate) => rate.perGallon);
  // Two rates are two kinds of plant: each amount then says which it is for.
  const forPlants = find.rates.length > 1;
  const gloves = GLOVES[find.gloves];
  return <>
    <PestPhotoStrip photos={find.photos} name={find.see} />
    <RowCard title={find.see}>
      <Item url={find.picture} name={find.name} value={pounds(find)} />
      <Item url={pictures[gloves.picture]} name={gloves.name} note={gloves.note} />
      {find.eyewear && <Item url={pictures.glasses} name="Safety glasses" />}
      {find.labelUrl && <OpenRow name={find.labelName} href={find.labelUrl} />}
    </RowCard>
    {warnings.map((text) => <p key={text} role="alert" className="m-0 font-medium text-alert-fg">{text}</p>)}
    {find.skip && <RowCard title="Skip today"><OpenRow name={find.name} note={<ProductWarning of={find.skip}>{find.skip}</ProductWarning>} /></RowCard>}
    {spray && SPRAYERS.map(([name, gallons]) => <RowCard key={name} title={name}>{amountRows(spray, gallons).map(([label, value]) => <OpenRow key={label} name={label} note={forPlants && spray.where} value={value} />)}</RowCard>)}
    {find.rates.filter((rate) => rate.dose).map(({ where, dose }) => <SheetRows key={where} title={forPlants ? where : "Amount"} lines={sentences([dose])} />)}
    {find.most.length > 0 && <RowCard title="No more than">{find.most.map(([name, value, note]) => <OpenRow key={name} name={name} note={note} value={value} />)}</RowCard>}
    <SheetRows title="How" lines={find.how} />
    {spray && <SheetRows title="Spray" lines={["Only the plants that have it", "Under the leaves first, then the tops", "People and pets out until it dries"]} />}
    <RowCard title={spray ? "Do not spray" : "Do not use"}>{find.stop.map((line) => <OpenRow key={line} name={line} />)}</RowCard>
    <Button variant="ghost" density="touch" className="w-full" onClick={onBack}>Back</Button>
  </>;
}

const Treat = ({ card, onStep, onFind }) => (
  <RowCard title="What do you see?">
    <OpenRow name="Nothing" note="No spray today" onOpen={() => onStep("Finish")} />
    {card.finds.map((find) => <OpenRow key={find.see} picture={find.photos?.length ? <PestPhotoThumb photo={find.photos[0]} /> : <Picture url={find.picture} />} name={find.see} note={find.name} onOpen={() => onFind(find.see)} />)}
    <OpenRow name="Something else" note="Photo and call the office" />
  </RowCard>
);

function Finish({ card }) {
  const spread = due(card);
  return <>
    <SheetRows title="Photos" lines={["Front beds", "A palm or feature plant", "The problem spot, if there is one"]} />
    {spread.some(pounds) && <RowCard title="Used today">{spread.filter(pounds).map((product) => <OpenRow key={product.key} name={product.name} value={pounds(product)} />)}</RowCard>}
    <SheetRows title="Log" lines={["Every product used, and how much", "Each spray: the plants, the pest and its stage"]} />
    <SheetRows title="Site" lines={["Pavement is clean", "Yard sign by the front walk", spread.length > 0 && "Tell the customer: ½ inch of water within 24 hours"]} />
    {card.nextDay && <RowCard title="Next visit"><OpenRow name={formatETDateOnly(card.nextDay, { month: "long", day: "numeric" })} /></RowCard>}
  </>;
}

const BODY = { Bring, Check, Spread, Treat, Finish };

export default function TreeShrubCard({ card, layer, guide, products }) {
  const [step, setStep] = useState("Bring");
  const [see, setSee] = useState(null);
  const go = (to) => { setSee(null); setStep(to); };
  const find = card.finds.find((each) => each.see === see);
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={go}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {find ? <Find find={find} pictures={card.pictures} guide={guide} products={products} onBack={() => setSee(null)} /> : <Body card={card} layer={layer} onStep={go} onFind={setSee} />}
    {next && !find && <Button variant="primary" density="touch" className="w-full" onClick={() => go(next)}>{next}</Button>}
  </>;
}

const SUMMER = ["July", "September"]; // no nitrogen June 1 to September 30
function workOf(month, spread) {
  const words = [spread.includes("snapshot") && "weed barrier", spread.includes("palm") && `palm food${SUMMER.includes(month) ? ", no nitrogen" : ""}`].filter(Boolean).join(" and ");
  return words ? words[0].toUpperCase() + words.slice(1) : "Check and treat";
}

/** The year of each plan. A month opens its card. */
export function TreeShrubYear({ onMonth }) {
  const [plan, setPlan] = useState("6 a year");
  return <>
    <Tabs value={plan} onValueChange={setPlan} variant="section"><TabList aria-label="Plan">{Object.keys(YEAR).map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <RowCard title="Starting in January">{Object.entries(YEAR[plan]).map(([month, spread]) => <OpenRow key={month} name={month} note={workOf(month, spread)} onOpen={() => onMonth(month.slice(0, 3))} />)}</RowCard>
    <SheetRows title="Every visit" lines={["Check every bed and palm", "Treat only what you find"]} />
  </>;
}
