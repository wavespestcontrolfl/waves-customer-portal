// admin-ui-standard: v1
// A bee and wasp visit, step by step (owner 2026-12-28): Bring, Check, Treat and Finish for nest removal and for its follow-up. The same
// card is on the visit and in the SOP library. The mix and the equipment come from server/services/bee-wasp-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { measureWith } from "../../lib/measure-with";
import { formatMeasuredAmount } from "../../lib/mix-amount";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Treat", "Finish"];
const SUIT_FOR = "Yellowjackets, hornets, honey bees";
const OVERHEAD = "Overhead, or inside a wall or soffit";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;
const Product = ({ of: { name, amount, unit, picture }, measured = false, note = measured ? measureWith(name, `${amount} ${unit}`) : undefined }) => (
  <Item url={picture} name={fieldName(name)} note={note} value={measured ? `${formatMeasuredAmount(amount, unit)} per gal` : undefined} />
);

function Bring({ card: { visit, products, gear, sealant }, layer }) {
  const [opens, page] = useEquipmentSteps({ bg_sprayer: gear.bg_sprayer.steps, backpack_sprayer: gear.backpack_sprayer.steps }, layer);
  const piece = (key, more) => <Item url={gear[key].photo} name={gear[key].name} {...more} />;
  return <>
    <RowCard title="Wear">
      {piece("bee_suit", { note: SUIT_FOR })}
      {piece("boot_tape", { note: SUIT_FOR })}
      {piece("gloves", { note: "To mix and spray" })}
      {piece("safety_glasses", { name: "Goggles", note: "To mix and spray. Unvented for overhead" })}
      {piece("respirator", { note: OVERHEAD })}
      <Item name="Long sleeves, long pants, shoes and socks" />
    </RowCard>
    <RowCard title="Treat">
      <Product of={products.crosscheck} note="Bifenthrin" />
      <Product of={products.surfactant} note="In every Crosscheck tank" />
      <Product of={products.antapex} note="If Crosscheck cannot do it" />
      {products.taurus && <Product of={products.taurus} note="Carpenter bees" />}
      {piece("bg_sprayer", { note: "1 gal", onOpen: opens("bg_sprayer", gear.bg_sprayer.name) })}
      {piece("backpack_sprayer", { note: "Or the B&G, for Crosscheck", onOpen: opens("backpack_sprayer", gear.backpack_sprayer.name) })}
      {piece("antapex_cup")}
    </RowCard>
    <RowCard title={visit === 1 ? "Site" : "Open and close"}>
      {piece("ladder")}
      {piece("scraper")}
      {piece("bags")}
      {visit === 2 && <>
        <Item name="Pry bar" />
        <Item name="Saw" />
        <Item name="Insulation" />
        <Item url={sealant} name="Sealant" />
        <Item name="Dowels or caulk" note="Carpenter bee holes" />
      </>}
    </RowCard>
    {page}
  </>;
}

const Check = ({ card: { visit } }) => <>
  <SheetRows title="First" lines={[
    visit === 2 && "48 hours since the treatment",
    "Park facing out, path to the truck clear",
    "People and pets inside, doors and windows closed",
    visit === 1 ? "Look from 15 ft back: what insect, and where" : "Look from 15 ft back: anything going in or out?",
    visit === 2 && "Still busy: do not open it or seal it",
  ]} />
  <SheetRows title="Do not treat" lines={["You are allergic to stings: no yellowjackets, hornets or honey bees", "Live nest above a one-story eave: no ladder, call the office"]} />
  <SheetRows title="Leave and call 911" lines={["Any trouble breathing", "More than about 10 stings"]} />
</>;

// The Crosscheck label's own time is late evening; the owner sends day visits too (2026-12-28).
const WHEN = "Day or evening. Evening is best, when they are at rest";
const WIRING = "Spray near wiring";
const NEAR = [WIRING, "Spray open blooms, or within 25 ft of water"];
const FULL_SUIT = { key: "bee_suit", name: "Full suit", note: "Veil, gloves, taped boots" };
const TO_SPRAY = { key: "safety_glasses", name: "To mix and spray", note: "Goggles, nitrile gloves, long sleeves" };
const RESPIRATOR = { key: "respirator", name: "Respirator", note: OVERHEAD };
const OPEN_NEST = {
  tank: ["crosscheck", "surfactant"],
  how: [WHEN, "Soak the nest and where they land", "Once nothing moves, scrape off the nest and its stalk", "Bag them", "Spray where the nest hung"],
  stop: NEAR,
};
const FINDS = [
  { see: "Yellowjackets", note: "Ground, wall, soffit or eave", tank: ["crosscheck", "surfactant"], wear: [FULL_SUIT, TO_SPRAY, RESPIRATOR],
    how: [WHEN, "Soak the hole and where they land", "Hit as many as you can", "Leave the hole open"],
    backup: { title: "If Crosscheck cannot reach the nest", note: "About ½ gal, into the wall, soffit or eave" }, stop: ["Seal the hole", ...NEAR] },
  { see: "Paper wasps", note: "Open nest under an eave", wear: [{ key: "bee_suit", name: "Nest above your head", note: "Veil and gloves" }, TO_SPRAY, RESPIRATOR], ...OPEN_NEST },
  { see: "Bald-faced hornets", note: "Big gray nest in a tree or on a wall", wear: [FULL_SUIT, TO_SPRAY, RESPIRATOR], ...OPEN_NEST },
  { see: "Honey bees", note: "Swarm or colony", tank: ["crosscheck", "surfactant"], wear: [FULL_SUIT, TO_SPRAY, RESPIRATOR],
    first: [
      ["Swarm with no comb", ["It usually leaves in 1 to 3 days. Offer to wait"]],
      ["Tell the customer both choices first", ["A registered beekeeper takes them alive: fdacs.gov", "Waves kills them. We do not move bees"]],
      ["We take it only if all 4 are true", ["One-story eave or lower", "We can open and close the wall or eave", "No power line within reach", "Customer agrees to comb removal after 48 hours"]],
    ],
    how: [WHEN, "Soak the hole and where they land", "Leave the hole open 48 hours", "Book the comb removal"], stop: ["Use Antapex on honey bees", "Seal the hole", ...NEAR] },
  { see: "Round holes in wood", note: "Carpenter bees", tank: ["taurus"], wear: [TO_SPRAY],
    how: ["Spray into each hole with the B&G", "Leave the holes open 48 hours, then plug them", "Ask the customer to paint the bare wood"], stop: ["Use Navigator or Taurus if this home had two this year", WIRING, "Spray open blooms"] },
];

const Tank = ({ products, keys, title, note }) => <RowCard title={title}>{keys.map((key) => <Product key={key} of={products[key]} measured note={note} />)}</RowCard>;
const Back = ({ onBack }) => <Button variant="ghost" density="touch" className="w-full" onClick={onBack}>Back</Button>;
const DoNot = ({ lines }) => <RowCard title="Do not">{lines.map((line) => <OpenRow key={line} name={line} />)}</RowCard>;

const Find = ({ find, card: { products, gear }, onBack }) => <>
  {find.first?.map(([title, lines]) => <SheetRows key={title} title={title} lines={lines} />)}
  <Tank products={products} keys={find.tank} title={find.first ? "If we take it" : find.see} />
  <RowCard title="Wear">{find.wear.map(({ key, name, note }) => <Item key={name} url={gear[key].photo} name={name} note={note} />)}</RowCard>
  <SheetRows title="How" ordered lines={find.how} />
  {find.backup && <Tank products={products} keys={["antapex"]} {...find.backup} />}
  <DoNot lines={find.stop} />
  <Back onBack={onBack} />
</>;

const FirstTreat = ({ onOpen }) => <RowCard title="What do you see?">
  {FINDS.map((find) => <OpenRow key={find.see} name={find.see} note={find.note} onOpen={() => onOpen(find)} />)}
  <OpenRow name="Something else" note="Photo and call the office" />
</RowCard>;

const COMB = "Honey bee comb";
const FollowUpTreat = ({ card: { products, gear }, onOpen }) => <>
  <RowCard title="Nothing going in or out">
    <OpenRow name={COMB} note="Take it out, then close" onOpen={() => onOpen(COMB)} />
    <OpenRow name="Hole in the ground" note="Fill it" />
    <OpenRow name="Holes in wood" note="Plug with dowel or caulk" />
  </RowCard>
  <Tank products={products} keys={["crosscheck", "surfactant"]} title="Still busy, 7 days or more since Crosscheck" />
  <Tank products={products} keys={["antapex"]} title="Still busy sooner: yellowjackets, paper wasps" />
  <RowCard title="Still busy sooner: hornets, honey bees"><OpenRow name="Call the office" /></RowCard>
  <RowCard title="Wear to spray">{[FULL_SUIT, TO_SPRAY, RESPIRATOR].map(({ key, name, note }) => <Item key={name} url={gear[key].photo} name={name} note={note} />)}</RowCard>
  <SheetRows title="How" ordered lines={[WHEN, "Soak the nest or hole, and where they land", "Leave the hole open another 48 hours"]} />
  <DoNot lines={["Use Antapex on honey bees", "Seal the hole", ...NEAR]} />
</>;

const Comb = ({ card: { products }, onBack }) => <>
  <SheetRows title={COMB} ordered lines={["Open the wall or eave", "Take out all the wax and honey", "Scrape it clean", "Bag it all as pesticide waste", "Fill the space with insulation", "Close and seal it"]} />
  <Tank products={products} keys={["crosscheck", "surfactant"]} title="Then spray, 7 days or more since Crosscheck" />
  <SheetRows title="Where" lines={["1 in band around the closed hole", "Wider only where rain cannot reach"]} />
  <DoNot lines={["Spray Crosscheck sooner than 7 days", "Let anyone eat the honey or comb", ...NEAR]} />
  <Back onBack={onBack} />
</>;

const Finish = ({ card: { visit } }) => <>
  <SheetRows title="Photos" lines={[visit === 1 && "Before", "After"]} />
  <SheetRows title="Log" lines={[
    ...(visit === 1 ? ["Insect, kind of nest, where, how high, how many"] : ["Comb taken out", "How the hole was closed"]),
    "Every product used, and how much",
    visit === 1 && "Honey bees: what the customer chose",
  ]} />
  {visit === 1 && <SheetRows title="Tell the customer" lines={["Stay clear of the nest for 48 hours, pets too", "A few may hover for 1 to 2 days", "Do not seal the hole", "Still busy after 48 hours: call us. One free re-treat within 14 days, ground or wall nests"]} />}
</>;

const BODY = { Bring, Check, Finish };

function Opened({ open, card, onBack }) {
  return open === COMB ? <Comb card={card} onBack={onBack} /> : <Find find={open} card={card} onBack={onBack} />;
}

export default function BeeWaspCard({ card, layer }) {
  const [step, setStep] = useState("Bring");
  const [open, setOpen] = useState(null);
  const go = (to) => { setOpen(null); setStep(to); };
  const Body = BODY[step] || (card.visit === 1 ? FirstTreat : FollowUpTreat);
  const next = !open && STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={go}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {open ? <Opened open={open} card={card} onBack={() => setOpen(null)} /> : <Body card={card} layer={layer} onOpen={setOpen} />}
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => go(next)}>{next}</Button>}
  </>;
}
