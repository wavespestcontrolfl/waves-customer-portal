// admin-ui-standard: v1
// A lawn visit, step by step (owner 2026-12-28): Bring, Check, Spray or Spread, Spots and Finish for the month. The same card is on the
// visit, with this lawn's amounts, and in the SOP library, with the program's rates. The month's products, what treats each spot, the
// equipment, the spots known here and the next visit come from server/services/lawn-card.js.
import React, { useContext, useEffect, useReducer, useState } from "react";
import { Package } from "lucide-react";
import { genericFirst } from "@generic-first";
import { genericForProduct } from "../../lib/approved-product-generics";
import { fieldName } from "../../lib/field-names";
import { amountText, spotText } from "../../lib/lawn-doses";
import { measureWith } from "../../lib/measure-with";
import { formatFlOzRange } from "../../lib/mix-amount";
import { formatETDateOnly } from "../../lib/timezone";
import { atVisitRate, inUnit, visitRate, watchVisitRates } from "../../lib/visit-rates";
import { VisitRatesContext } from "../admin/useVisitRate";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const TANK_GAL = 110;
const PACK_GAL = 4;
const G_PER_OZ = 28.3495;

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, pictured = name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : pictured} />} />;
// The approved cheaper generic first, its brand as the backup (owner 2026-12-28). A brand that stays first shows alone.
const shown = (product) => {
  const { name, tag, swapped } = genericFirst(fieldName(product), genericForProduct(product));
  return swapped ? { first: name, both: name + tag } : { first: fieldName(product), both: fieldName(product) };
};
const Product = ({ name, ...row }) => <Item name={shown(name).both} pictured={fieldName(name)} {...row} />;
const sqftText = (sqft) => `${Math.round(sqft).toLocaleString("en-US")} sq ft`;
const pounds = (lb) => `${Number(lb.toFixed(2))} lb`;

// What a rate comes to in a tank. Celsius goes by its own cup, in ounces; every other dry product is weighed in grams.
function inTank({ low, high, unit, gal, percent }, gallons, { cup = false } = {}) {
  if (percent) return spotText({ rate: { percent } }, gallons, { bare: true });
  const of = (rate) => (rate / gal) * gallons;
  if (cup) return `${Number(of(low).toPrecision(3))} oz`;
  // Under an ounce it is rounded down, so half of a label's top rate never reads over it.
  if (unit === "fl oz") return !high && of(low) < 1 ? `${Math.floor(of(low) * 100 + 1e-6) / 100} fl oz` : formatFlOzRange(of(low), high && of(high), unit);
  const grams = [low, high].filter(Boolean).map((rate) => Number((of(rate) * (unit === "oz" ? G_PER_OZ : 1)).toFixed(1)));
  return `${grams.join(" to ")} g`;
}

// This lawn's amount and water, at the strength the visit mixed.
function atMixedRate({ id, planned, lawnDose }, visitId) {
  const rate = lawnDose?.rate;
  const mixed = planned && rate ? atVisitRate({ ...planned, ratePer1000: rate.ratePer1000, rateUnit: rate.unit }, visitId, id) : planned;
  const carrier = mixed?.carrierGalPer1000;
  return { planned: mixed, water: carrier && lawnDose.sqft ? (carrier * lawnDose.sqft) / 1000 : lawnDose?.waterGal };
}

const OWN_MIX = "Needs its own mix";
const NO_RATE = "Check the label rate for this pest";

// The rates one product has on this card, one per use. Every use the same: the product has one strength here.
function hasOneRate(name, { spots, whole }) {
  const rates = [...spots.flatMap(({ uses }) => uses).filter(({ product, held }) => product === name && !held), ...whole.filter((row) => row.name === name)].map(({ rate }) => rate);
  const known = new Set(rates.map((rate) => rate && [rate.low, rate.high, rate.unit].join()));
  return rates.length < 2 || (known.size === 1 && !known.has(null));
}

// "chinch_bugs_lawn" is the calculator's name for "Chinch bugs".
const isSite = (site, see) => see.toLowerCase().match(/[a-z]{4,}/g).map((word) => word.replace(/s$/, "")).filter((word) => word !== "spot").every((word) => site.includes(word));

// Whether what this visit mixed is a rate for this use: inside its range, else a strength of the same treatment. The rate per 1,000 sq ft,
// in its own unit, or null. The label's ounces are kept in grams to one decimal, so a hair past an end is the end.
function fitting(mixed, program, { see, oneRate }) {
  const perGallon = mixed.per === "gallon";
  const amount = perGallon ? mixed.amount * (program?.gal || NaN) : Number(mixed.amount);
  const same = program ? inUnit(amount, mixed.unit, program.unit) : amount;
  if (!(same > 0)) return null;
  const { low, high } = program || {};
  const fits = high ? same >= low * 0.995 && same <= high * 1.005 : mixed.site && mixed.site !== "lawn_program" ? isSite(mixed.site, see) : oneRate;
  return fits ? { low: amount, unit: mixed.unit.replace("_", " "), gal: (!perGallon && mixed.carrier) || program?.gal } : null;
}

// The stop's own rate, for a product with one strength here, else the program's.
function stopRate({ lawnDose }, { program, oneRate }) {
  const { ratePer1000, unit, galPer1000 } = { ...lawnDose?.rate };
  return ratePer1000 > 0 && !program?.high && oneRate ? { low: ratePer1000, unit, gal: galPer1000 || program?.gal } : program;
}

// A spot's rate: the one this visit mixed, which the finish records, where it is a rate for this use, else the stop's or the program's.
// `note` says when that is another mix, or that no rate is known.
function spotRate(use, { products, visitId }) {
  const { name, program } = use;
  const product = products?.find((each) => each.name === name);
  if (!product || program?.percent) return program;
  const mixed = visitRate(visitId, product.id);
  const found = mixed && fitting(mixed, program, use);
  if (found) return found;
  const stop = stopRate(product, use);
  return stop ? { ...stop, note: mixed && OWN_MIX } : { note: use.oneRate ? null : NO_RATE };
}

// The month's whole-lawn products as the stop's own plan has them, or the program's with no stop. One the plan leaves off is not here.
function wholeRows(whole, products, visitId) {
  if (!products) return whole.map((row) => ({ ...row, value: `${row.rate.low} ${row.rate.unit} per 1,000 sq ft` }));
  return whole.flatMap((row) => {
    const product = products.find(({ name }) => name === row.name);
    if (!product) return [row];
    if (product.conditional && !product.planned) return [];
    const { lawnDose, spreader } = product;
    if (lawnDose?.skip) return [{ ...row, note: "Not today" }];
    const { planned, water } = atMixedRate(product, visitId);
    return [{ ...row, planned, water, dial: spreader, value: planned && amountText(planned) }];
  });
}
const Whole = ({ rows }) => rows.map(({ name, picture, note, value }) => <Product key={name} url={picture} name={name} note={note} value={value} />);

const SPOT_GEAR = ["weed_backpack", "bg_sprayer", "hand_spreader"];
function Bring({ ways, rows, weeds, gear, pictures, chinch, layer }) {
  const [opens, page] = useEquipmentSteps(Object.fromEntries(Object.entries(gear).map(([key, { steps }]) => [key, steps])), layer);
  const piece = (key, more) => gear[key] && <Item url={gear[key].photo} name={gear[key].name} onOpen={opens(key, gear[key].name)} {...more} />;
  return <>
    {ways.length > 0 && <RowCard title="Whole lawn">
      <Whole rows={rows} />
      {weeds?.onLawn && weeds.mix.map(({ name, picture, addOn }) => <Product key={name} url={picture} name={name} note={addOn && "Add-on"} />)}
      {piece("lawn_rig")}
      {ways.includes("Spray") && <Item url={pictures.gun} name="LESCO lawn spray gun" />}
      {piece("lawn_gun_tip", { name: "Yellow tip", note: "2 gal/min" })}
      {piece("push_spreader", { note: "Deflector on" })}
    </RowCard>}
    {SPOT_GEAR.some((key) => gear[key]) && <RowCard title="Spots">
      {piece("weed_backpack", { name: "FlowZone #1", note: "Weeds only" })}
      {piece("bg_sprayer", { note: "Every other spot" })}
      {piece("hand_spreader", { note: "Mole cricket bait" })}
      {piece("flowzone_battery", { note: "Charged" })}
    </RowCard>}
    <RowCard title="Safety">
      {piece("gloves", { name: "Nitrile gloves" })}
      {piece("safety_glasses")}
    </RowCard>
    <RowCard title="Site">
      {piece("sprinkler_gauges", { note: "3 for the customer, 3 to test" })}
      {chinch && <Item name="Bottomless can" note="Chinch bug count" />}
      <Item url={pictures.blower} name="Leaf blower" note="With charged batteries" />
      <Item url={pictures.sign} name="Yard sign" />
    </RowCard>
    {page}
  </>;
}

function Check({ grass, lawnSqft, seen, weeds, spots, chinch }) {
  const known = Object.entries(seen);
  return <>
    {(grass || lawnSqft || known.length > 0) && <RowCard title="This home">
      {grass && <OpenRow name="Grass" value={grass} />}
      {lawnSqft && <OpenRow name="Lawn" value={sqftText(lawnSqft)} />}
      {known.map(([see, where]) => <OpenRow key={see} name={see} value={where} />)}
    </RowCard>}
    <SheetRows title="Look for" lines={[weeds && "Weeds", ...spots.map(({ look }) => look)]} />
    {chinch && <>
      <SheetRows title="Chinch bug count" ordered lines={["Go to the edge of the damage", "Push the can 3 in into the soil", "Fill it with water", "Count for 5 minutes", "Do it at 4 spots and log the count"]} />
      <RowCard title="Do not count"><OpenRow name="Big-eyed bugs" note="Wide head, bulging eyes. They eat chinch bugs." /></RowCard>
    </>}
    <SheetRows title="Sprinklers, if you test them" ordered lines={["Set 3 rain gauges in one zone", "Run it 5 minutes", "Pour all 3 into one gauge", "Read it: that is 15 minutes of water"]} />
    <RowCard title="Photo and Diagnose"><OpenRow name="Yellow streaks between the veins" note="With no chinch bugs" /></RowCard>
  </>;
}

const KeepOff = ({ stains }) => <RowCard title="Keep off">
  {stains && <OpenRow name="Driveways, walks, walls and pool decks" note="It stains" />}
  <OpenRow name="Ponds, canals and seawalls" value="10 ft" />
  <OpenRow name="North Port wetlands" note="Never in a swale" value="25 ft" />
</RowCard>;

// A full truck tank: the plan's own strength, else the program's rate.
function tankAmount({ planned, water, rate }) {
  if (planned && water > 0) return amountText({ amount: (planned.amount * TANK_GAL) / water, unit: planned.unit });
  return planned ? null : amountText({ amount: (rate.low / rate.gal) * TANK_GAL, unit: rate.unit });
}

function Spray({ rows, onStop }) {
  const today = rows.filter(({ planned }) => planned || !onStop);
  const water = Math.max(0, ...today.map((row) => row.water || 0));
  return <>
    <RowCard title={onStop ? "This lawn" : "Rate"}>
      <Whole rows={rows} />
      {water > 0 && <OpenRow name="Water" value={`${Number(water.toFixed(1))} gal`} />}
    </RowCard>
    {today.length > 0 && <RowCard title="Full tank">
      <OpenRow name="Water" value={`${TANK_GAL} gal`} />
      {today.map((row) => <OpenRow key={row.name} name={shown(row.name).both} value={tankAmount(row)} />)}
    </RowCard>}
    <KeepOff stains={rows.some(({ stains }) => stains)} />
    <SheetRows title="If it lands on pavement" lines={["Rinse it onto the grass before it dries", "Never toward a street or drain"]} />
  </>;
}

const Spread = ({ rows, gear, onStop }) => <>
  <RowCard title={onStop ? "This lawn" : "Rate"}>
    <Whole rows={rows} />
    {rows.filter(({ dial }) => dial).map(({ name, dial }) => <Item key={name} url={gear.push_spreader.photo} name="Dial" value={dial.setting}
      note={dial.setting ? (/tested/.test(dial.basis) ? null : "Weigh test at first use") : dial.text} />)}
    <OpenRow name="Passes" value="10 ft apart" />
  </RowCard>
  <RowCard title="Do not spread"><OpenRow name="Severe storm, flood or tropical watch or warning" /></RowCard>
  <KeepOff stains={rows.some(({ stains }) => stains)} />
  <SheetRows title="After" lines={["Sweep granules back onto the lawn, off every hard surface"]} />
</>;

// The weed mix in one tank, and what a one-time visit may add to it.
const mixTanks = ({ mix }, title) => [[title, mix.filter(({ addOn }) => !addOn)], ["Add-on, same tank", mix.filter(({ addOn }) => addOn)]].filter(([, products]) => products.length);
const WeedRules = ({ how }) => <>
  <SheetRows title="How" lines={how} />
  <SheetRows title="Do not spray" lines={["Rain in the next 24 hours", "Mowed in the last 2 days", "Used twice already this year", "Grass type not known"]} />
</>;

// A one-time weed visit's mix over the whole lawn from the truck. Its backpack amounts are under Spots.
function SprayWeeds({ weeds, rateFor, lawnSqft }) {
  const { gal } = rateFor(weeds.mix[0].name, weeds.mix[0].rate, "Weeds");
  const water = lawnSqft && (gal * lawnSqft) / 1000;
  const tank = (title, gallons) => mixTanks(weeds, title).map(([heading, products]) => <RowCard key={heading} title={heading}>
    {products.map(({ name, picture, rate }) => {
      const own = rateFor(name, rate, "Weeds");
      return <Product key={name} url={picture} name={name} note={own.note} value={inTank(own, gallons, { cup: name === "Celsius WG" })} />;
    })}
    {heading === title && <OpenRow name="Water" value={`${Number(gallons.toFixed(1))} gal`} />}
  </RowCard>);
  return <>
    {water ? tank("This lawn", water) : <SheetRows title="This lawn" lines={["No lawn size on file"]} />}
    {tank("Full tank", TANK_GAL)}
    <WeedRules how={weeds.how} />
    <KeepOff />
  </>;
}

function Weeds({ weeds, rateFor }) {
  const row = ({ name, picture, rate }, note) => {
    const own = rateFor(name, rate, "Weeds");
    const value = inTank(own, PACK_GAL, { cup: name === "Celsius WG" });
    return <Product key={name} url={picture} name={name} note={[note || measureWith(shown(name).first, value), own.note].filter(Boolean).join(". ") || null} value={value} />;
  };
  const { gal } = rateFor(weeds.mix[0].name, weeds.mix[0].rate, "Weeds");
  return <>
    {mixTanks(weeds, `FlowZone #1, ${PACK_GAL} gal, ${sqftText((PACK_GAL / gal) * 1000)}`).map(([title, products]) => <RowCard key={title} title={title}>{products.map((each) => row(each))}</RowCard>)}
    <WeedRules how={weeds.how} />
    {weeds.blindside && <RowCard title="Celsius used up this year">{row(weeds.blindside, "4 gal, by itself. Once a year.")}</RowCard>}
  </>;
}

// A granule goes by the area it is spread on, a spray by one fill of the B&G and what that covers.
function useAmount({ rate, held, product }, see, rateFor) {
  const own = !held && rateFor(product, rate, see);
  if (!own?.low) return { title: "Use", note: own?.note };
  if (/^lb/.test(own.unit)) return { title: "Spread", value: `${pounds(own.low)} per 1,000 sq ft`, note: [`${pounds(own.low / 2)} for 500 sq ft`, own.note].filter(Boolean).join(". ") };
  return own.gal > 0 ? { title: `1 gal, ${sqftText(1000 / own.gal)}`, value: inTank(own, 1), note: own.note } : { title: "Use", note: own.note };
}

const SpotUse = ({ use, see, rateFor }) => {
  const { title, value, note } = useAmount(use, see, rateFor);
  return <>
    <RowCard title={use.when || title}>
      <Product url={use.picture} name={use.product} note={[use.when && title !== "Use" && title, note].filter(Boolean).join(". ") || null} value={value} />
    </RowCard>
    <SheetRows title="How" lines={use.how} />
    <SheetRows title="Do not use" lines={use.stop} />
    <SheetRows title="Tell the customer" lines={use.tell} />
  </>;
};

function Spots({ weeds, spots, seen, open, go, onOpen, rateFor }) {
  if (open) {
    const spot = spots.find(({ see }) => see === open);
    return <>
      <h2 className="m-0 text-18 font-medium text-zinc-900">{open}</h2>
      {spot ? spot.uses.map((use) => <SpotUse key={use.product} use={use} see={open} rateFor={rateFor} />) : <Weeds weeds={weeds} rateFor={rateFor} />}
      <Button variant="ghost" density="touch" className="w-full" onClick={() => onOpen(null)}>Back</Button>
    </>;
  }
  const all = [weeds && { see: "Weeds", picture: weeds.mix[0].picture, note: weeds.alone ? "Celsius alone" : "Celsius mix" },
    ...spots.map(({ see, note, uses }) => ({ see, picture: uses[0].picture, note: [note, uses.map(({ product }) => shown(product).first).join(", ")].filter(Boolean).join(". ") }))].filter(Boolean);
  const row = ({ see, picture, note }) => <Item key={see} url={picture} name={see} note={[seen[see], note].filter(Boolean).join(". ")} onOpen={() => onOpen(see)} />;
  const known = all.filter(({ see }) => seen[see]);
  return <>
    {known.length > 0 && <RowCard title="Check these first">{known.map(row)}</RowCard>}
    <RowCard title={known.length ? "Anything else?" : "What do you see?"}>
      <OpenRow name="Nothing" onOpen={() => go("Finish")} />
      {all.filter(({ see }) => !seen[see]).map(row)}
      <OpenRow name="Something else" note="Photo and Diagnose" />
    </RowCard>
  </>;
}

const Finish = ({ rows, weeds, nextDay }) => <>
  <SheetRows title="Photos" lines={["Front: the whole lawn from the driveway", "Close-up, if it helps", "Problem spot, if there is one"]} />
  {rows.length > 0 && <RowCard title="Used today"><Whole rows={rows} /></RowCard>}
  <SheetRows title="Log" lines={["Every product used, and how much", "Each spot: where, and what it was"]} />
  <SheetRows title="Give the customer" lines={["3 rain gauges, if they have none"]} />
  <SheetRows title="Site" lines={["Pavement is clean", "Yard sign by the front walk"]} />
  {weeds && <SheetRows title="Tell the customer, if you sprayed weeds" lines={["No watering for 24 hours", "No mowing for 2 days"]} />}
  {nextDay && <RowCard title="Next visit"><OpenRow name={formatETDateOnly(nextDay, { month: "long", day: "numeric" })} /></RowCard>}
</>;

const BODY = { Bring, Check, Spray, Spread, Spots, Finish };

/** `products`: the stop's own (job card), for this lawn's amounts. Without them the card has the program's rates. */
export default function LawnCard({ card, products = null, grass, lawnSqft, layer }) {
  const [step, setStep] = useState("Bring");
  const [open, setOpen] = useState(null);
  const visitId = useContext(VisitRatesContext);
  const [, redraw] = useReducer((count) => count + 1, 0);
  useEffect(() => watchVisitRates(redraw), []);
  const rateFor = (name, program, see) => spotRate({ name, program, see, oneRate: hasOneRate(name, card) }, { products, visitId });
  // A one-time feeding has no spots to treat.
  const steps = ["Bring", "Check", ...card.ways, ...(card.weeds || card.spots.length ? ["Spots"] : []), "Finish"];
  const go = (to) => { setOpen(null); setStep(to); };
  const Body = step === "Spray" && card.weeds?.onLawn ? SprayWeeds : BODY[step];
  const rows = wholeRows(card.whole, products, visitId);
  const next = !open && steps[steps.indexOf(step) + 1];
  const chinch = card.spots.some(({ see }) => see === "Chinch bugs");
  return <>
    <Tabs value={step} onValueChange={go}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{steps.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} {...{ rateFor, grass, lawnSqft, layer, chinch, open, go }} rows={card.ways.includes(step) ? rows.filter(({ way }) => way === step) : rows} onStop={Boolean(products)} onOpen={setOpen} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => go(next)}>{next}</Button>}
  </>;
}
