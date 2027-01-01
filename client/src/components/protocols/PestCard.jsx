// admin-ui-standard: v1
// A general pest visit, step by step (owner 2026-12-28): Bring, Check, Outside, Inside and Finish, on a visit's Brief, its SOP and in the SOP
// library. The mix rows, home size and finds come from server/services/pest-card.js, the gallons from lib/pest-tank-plan.js, the Job tab's own.
import React, { useEffect, useState } from "react";
import { Package } from "lucide-react";
import { formatFlOzRange } from "../../lib/mix-amount";
import { fillAmounts, pestTankPlan } from "../../lib/pest-tank-plan";
import { flOzIn, gallonsText, pestHomeSize, pickedFeetByStop, tankFills } from "../../lib/pest-tanks";
import { genericFirst } from "@generic-first";
import { visitRate, watchVisitRates } from "../../lib/visit-rates";
import ProductPhoto from "../ProductPhoto";
import { ProductWarning } from "../ProductWarnings";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Outside", "Inside", "Finish"];
const SHORT = { "LESCO Crosscheck Plus": "Crosscheck Plus", "LESCO 90/10 Nonionic Surfactant": "Surfactant" };
const PIN = "1-inch pin stream";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;

const pictureKey = ({ product }) => (/navigator|taurus/i.test(product) ? "taurus" : /crosscheck/i.test(product) ? "crosscheck" : "surfactant");
const once = (amounts) => (new Set(amounts).size > 1 ? amounts.join(", then ") : amounts[0] + (amounts.length > 1 ? " each fill" : ""));

function waterText(gallons) {
  const fills = tankFills(gallons).map(gallonsText);
  return fills.length > 1 && new Set(fills).size === 1 ? `${fills.length} fills of ${fills[0]}` : fills.join(", then ");
}

// The two tanks for this home, at the strength slid to on the visit's mix sheet. In the library there is no home: the rates alone.
function tanksOf({ visitId, sizing, mixRates }) {
  const rows = (tank) => mixRates.filter((row) => !/antapex|gentrol/i.test(row.product) && (pictureKey(row) === "taurus") === (tank === "Foundation"));
  if (!visitId) return { tanks: ["Foundation", "Crosscheck"].map((name) => ({ name, products: rows(name) })), skip: [] };
  const plan = pestTankPlan({ serviceLine: "pest", protocol: { procedure: { mixRates } }, pestSizing: sizing }, pickedFeetByStop.get(visitId) ?? null);
  const atStrength = (tank) => (row) => {
    const label = row.product === tank.lead && visitRate(visitId, row.productId)?.label;
    const step = label && tank.steps?.find((each) => each.label === label);
    return step ? { ...row, perGallon: { ...row.perGallon, amount: step.perGal } } : row;
  };
  return { ...plan, tanks: plan.tanks.map((tank) => ({ ...tank, products: tank.products.map(atStrength(tank)) })) };
}

const perGallon = ({ perGallon: { amount, unit } }) => `${amount} ${unit} a gal`;
const totalOf = (row, gallons) => gallons && formatFlOzRange(flOzIn(row.perGallon.amount, gallons), null, row.perGallon.unit);

function Bring({ card, plan, layer, labels }) {
  const { pictures } = card;
  const [opens, page] = useEquipmentSteps(card.steps, layer);
  const nameOf = ({ product, generic }) => (generic && /taurus/i.test(product) ? `${generic} or ${product}` : SHORT[product] || product);
  return <>
    <RowCard title="Spray">
      <Item url={pictures.flowzone} name="FlowZone #2 or #3" note="Outside" onOpen={opens("flowzone", "FlowZone #2 or #3")} />
      <Item url={pictures.bg} name="B&G" note="Inside" onOpen={opens("bg", "B&G")} />
      <Item url={pictures.battery} name="FlowZone battery" />
    </RowCard>
    <RowCard title="Products">
      {plan.tanks.flatMap(({ products, gallons }) => products.map((row) => (
        <Item key={row.product} url={pictures[pictureKey(row)]} name={nameOf(row)} note={pictureKey(row) === "surfactant" && "Surf-AC 910 or LESCO 90/10"} value={totalOf(row, gallons)} />)))}
      <Item url={pictures.antapex} name="Antapex" note="Only if ants are inside" />
      <Item url={pictures.gentrol} name="Gentrol" note="Optional" />
      <Item url={pictures.cup} name="Antapex cup" />
    </RowCard>
    <RowCard title="Sweep and look">
      <Item url={pictures.duster} name="Webster duster" />
      <Item url={pictures.pole} name="Extension pole" />
      <Item url={pictures.flashlight} name="Flashlight" />
      <Item url={pictures.glueBoards} name="Glue boards" note="Optional" />
    </RowCard>
    <RowCard title="Safety">
      <Item url={pictures.gloves} name="Gloves" />
      <Item url={pictures.glasses} name="Safety glasses" />
    </RowCard>
    {labels}
    {page}
  </>;
}

// The year is 2 at our strength. A weaker treatment changes what still fits, so then only the count shows.
const yearCount = ({ count, low }) => (low ? `${count} so far` : `${count} of 2`);

function ThisHome({ card, plan }) {
  const { taurusYearly } = card.sizing;
  const { known, size } = pestHomeSize(card.sizing);
  return <RowCard title="This home">
    <OpenRow name="Around the home" note={!known && size} value={`${plan.feet} ft`} />
    <OpenRow name="Navigator and Taurus this year" value={taurusYearly ? yearCount(taurusYearly) : "Not read"} />
    {card.stations !== false && <OpenRow name="Termite bait stations" value={card.stations ? "Yes" : "Not read"} />}
  </RowCard>;
}

const Check = ({ card, plan }) => <>
  {card.sizing && <ThisHome card={card} plan={plan} />}
  <SheetRows title="Walk the outside" lines={["Ant trails: follow them to the start", "Webs and nests on eaves, windows, doors and lanai", "Water, gaps and clutter that bring pests in", "Lakes, ponds, canals and drains near the home"]} />
  <SheetRows title="If you cannot get in" lines={["Nobody home: do the outside and log it", "Locked gate or loose dog: treat what you can reach and log it"]} />
  <RowCard title="Photo and call the office">
    <OpenRow name="Honey bees" />
    <OpenRow name="Aggressive wasps or yellowjackets" />
    <OpenRow name="Rodents" note="If rodent service is not booked" />
  </RowCard>
</>;

const Tank = ({ title, tank, pictures, where, pin }) => (
  <RowCard title={title}>
    {tank.products.map((row) => <Item key={row.product} url={pictures[pictureKey(row)]} name={SHORT[row.product] || genericFirst(row.product, row.generic).name + genericFirst(row.product, row.generic).tag} note={row.note || (!tank.gallons && pictureKey(row) === "taurus" && "Twice a year at most, then Crosscheck alone")} value={tank.gallons ? once(fillAmounts(row, tank.gallons)) : perGallon(row)} />)}
    <OpenRow name="Water" note={!tank.gallons && tank.products[0].sprayVolume} value={tank.gallons && waterText(tank.gallons)} />
    <OpenRow name="Spray" note={`${pin}: ${PIN}`} value={where} />
  </RowCard>
);

function Outside({ card, plan }) {
  const taurus = plan.tanks.find(({ name }) => name === "Foundation");
  const crosscheck = plan.tanks.find(({ name }) => name === "Crosscheck");
  return <>
    <SheetRows title="1. Sweep" lines={["Eaves, windows, doors and lanai", "Webs and empty nests only"]} />
    {taurus && <Tank title="2. Foundation" tank={taurus} pictures={card.pictures} where="1 ft up, 1 ft out" pin="Doors and windows" />}
    {taurus && <SheetRows title="3. Change over" lines={["Rinse the tank or switch tanks"]} />}
    {plan.skip.length > 0 && <RowCard title="Skip today">{plan.skip.map(({ name, reason }) => <Item key={name} url={card.pictures.taurus} name={name} note={<ProductWarning of={reason}>{reason}</ProductWarning>} />)}</RowCard>}
    <Tank title={`${taurus ? 4 : 2}. Band`} tank={crosscheck} pictures={card.pictures} where="6 ft out" pin="Doors, windows and eaves" />
    <RowCard title="Keep Crosscheck off">
      <OpenRow name="Termite bait stations" note={<span className="text-alert-fg">Never over or around them</span>} />
      <OpenRow name="Lakes, ponds, rivers, streams, canals and marsh" value="25 ft" />
      <OpenRow name="Driveways, walks and patios" note="Spots and cracks only" />
      <OpenRow name="Storm drains" note="No runoff" />
      <OpenRow name="Blooming plants with bees" />
      <OpenRow name="Homes sprayed with it in the last 7 days" />
    </RowCard>
    {taurus && <RowCard title="Keep Navigator and Taurus off">
      <OpenRow name="Fresh water" value="15 ft" />
      <OpenRow name="Bays and salt marsh" value="60 ft" />
      <OpenRow name="Blooming plants with bees" />
      <OpenRow name="Anything inside" />
    </RowCard>}
  </>;
}

const Part = ({ title, rows, lines, ordered }) => (rows
  ? <RowCard title={title}>{rows.map(({ name, picture, note, value }) => (picture ? <Item key={name} url={picture} name={name} note={note} value={value} /> : <OpenRow key={name} name={name} note={note} value={value} />))}</RowCard>
  : <SheetRows title={title} lines={lines} ordered={ordered} />);

const Inside = ({ card, onStep, onFind }) => <>
  <RowCard title="What do you see?">
    <OpenRow name="Nothing" note="No spray inside" onOpen={() => onStep("Finish")} />
    {card.finds.map(({ see, note, picture }) => (picture ? <Item key={see} url={picture} name={see} note={note} onOpen={() => onFind(see)} /> : <OpenRow key={see} name={see} note={note} onOpen={() => onFind(see)} />))}
    <OpenRow name="Something else" note="Photo and call the office" />
  </RowCard>
  <Part title="Inside tank" rows={card.insideTank} />
</>;

const Finish = () => <>
  <SheetRows title="Tell the customer" lines={["Keep people and pets off until it is dry", "Allow 1 to 2 weeks for it to settle", "Ants: do not spray over or wipe the bait"]} />
  <SheetRows title="Log" lines={["Every product used, and how much", "Water, gaps and clutter you found", "Anything you could not reach"]} />
</>;

const BODY = { Bring, Check, Outside, Inside, Finish };

// The mix sheet above can change the strength while this is open.
function useStrengths() {
  const [, redraw] = useState();
  useEffect(() => watchVisitRates(() => redraw({})), []);
}

/** `labels`: the products' labels and safety sheets, where the screen has no other place for them. */
export default function PestCard({ card, layer, labels = null }) {
  const [step, setStep] = useState("Bring");
  const [see, setSee] = useState(null);
  useStrengths();
  const go = (to) => { setSee(null); setStep(to); };
  const find = card.finds.find((each) => each.see === see);
  const Body = BODY[step];
  const next = STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={go}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {find ? find.parts.map((part) => <Part key={part.title} {...part} />) : <Body card={card} plan={tanksOf(card)} layer={layer} labels={labels} onStep={go} onFind={setSee} />}
    {find && <Button variant="ghost" density="touch" className="w-full" onClick={() => setSee(null)}>Back</Button>}
    {next && !find && <Button variant="primary" density="touch" className="w-full" onClick={() => go(next)}>{next}</Button>}
  </>;
}
