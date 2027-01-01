// admin-ui-standard: v1
// A mosquito visit, step by step (owner 2026-12-28): Bring, Check, Water, Spray and Finish. A visit with nothing to spray has no Spray
// step, and a station visit has Stations in place of Check. The same card is on the visit and in the SOP library. The tank and the
// equipment come from server/services/mosquito-card.js. `note`: what was sprayed there too recently.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { measureWith } from "../../lib/measure-with";
import { formatMeasuredAmount } from "../../lib/mix-amount";
import { SPRAYERS } from "../../lib/protocol-mix-amounts";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const TANK = SPRAYERS.find(({ key }) => key === "mist_blower_3_7_gal").gallons;
const EVENT = 3;
const NO_SPRAY = 8;

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;

function Bring({ gear, kind, layer }) {
  const [opens, page] = useEquipmentSteps({ mist_blower: gear.mist_blower?.steps }, layer);
  const piece = (key, more) => <Item url={gear[key].photo} name={gear[key].name} {...more} />;
  return <>
    <RowCard title="Safety">
      {piece("gloves")}
      {piece("safety_glasses")}
      {piece("particle_mask", { note: kind === "stations" ? "For the refills" : "For dunks" })}
      <Item name="Long sleeves, long pants, shoes and socks" />
    </RowCard>
    <RowCard title="No mask"><OpenRow name={kind === "stations" ? "No station refills" : "No dunks"} /></RowCard>
    {gear.mist_blower && <RowCard title={kind === "callback" ? "Only if you spray" : "Spray"}>
      {piece("mist_blower", { onOpen: opens("mist_blower", gear.mist_blower.name) })}
      {piece("trufuel")}
      {piece("eye_ear_protection")}
      {piece("yard_sign")}
    </RowCard>}
    {page}
  </>;
}

const Weather = ({ plan }) => <RowCard title="No spray today">
  <OpenRow name="Raining, or rain coming" value="Within 4 hours" />
  <OpenRow name="Wind" value="Over 15 mph" />
  {plan && <OpenRow name="Monthly plan, December to February" value="No adults seen" />}
</RowCard>;

const KeepOff = () => <RowCard title="Keep off">
  <OpenRow name="Lakes, ponds and canals" value="25 ft" />
  <OpenRow name="Storm drains" value="10 ft" />
  <OpenRow name="Open blooms and vegetables" />
  <OpenRow name="Open sunny lawn" />
  <OpenRow name="Pool deck, paths and paving" />
  <OpenRow name="Pool cage and open windows" />
  <OpenRow name="Sago, ficus, camellia, holly, magnolia" note="Tree & shrub homes" />
</RowCard>;

// The two notes of a home with both products inside their wait are one line each.
const noteLines = (note) => (note ? note.split(/(?<=\.) (?=[A-Z])/) : []);
const WAITING = ["Bifenthrin went down in the last 28 days", "Adjourn or PolyZone went down in the last 21 days"];

// How long each product in the tank waits, whatever is known of the home.
const Again = ({ waits, products }) => <RowCard title="Do not spray again">
  {waits.map(({ name, days }) => <OpenRow key={name} name={name} value={`Within ${days} days`} />)}
  <OpenRow name="Any barrier, tree & shrub homes" value="Twice in a month" />
  {products.some(({ name }) => /crosscheck/i.test(name)) && <OpenRow name="Bifenthrin on lawn, all together" value="Over 1 fl oz per 1,000 sq ft a year" />}
</RowCard>;

function Check({ kind, visit, note, waits: again, products }) {
  const sprays = kind !== "water";
  const waits = noteLines(note);
  return <>
    {kind === "callback" && <SheetRows title="Ask" lines={["Where are they bitten?", "What time of day?", "Tiny biters? Check for no-see-ums"]} />}
    {visit === EVENT && <SheetRows title="Look at, 1 to 3 days before" lines={["Seating", "Lanai and pool deck", "Paths"]} />}
    {visit === NO_SPRAY ? <SheetRows title="No spray today" lines={waits.length ? waits : WAITING} /> : <SheetRows title="Sprayed here lately" lines={waits} />}
    {again.length > 0 && <Again waits={again} products={products} />}
    {sprays && <Weather plan={kind === "spray" && visit !== EVENT} />}
    {sprays && <SheetRows title="Wet season" lines={["Do the stop before about 1 PM"]} />}
    {sprays && <KeepOff />}
    {!sprays && <SheetRows title="Walk the yard" lines={["Every spot from the last visit", "Drainage, irrigation, screens and gutters"]} />}
  </>;
}

const Dunks = ({ pictures }) => <>
  <RowCard title="Can’t dump it">
    <Item url={pictures.dunk} name="Mosquito dunk" note="Lasts 30 days" />
    <OpenRow name="Up to 25 sq ft of water" value="¼ dunk" />
    <OpenRow name="Up to 50 sq ft" value="½ dunk" />
    <OpenRow name="Up to 75 sq ft" value="¾ dunk" />
    <OpenRow name="Up to 100 sq ft" value="1 dunk" />
  </RowCard>
  <RowCard title="No dunks, or no mask">
    <Item url={pictures.briquet} name="Altosid 30-day briquet" value="1 per 100 sq ft" />
    <OpenRow name="Within 25 ft of a lake, pond or canal" value="No briquets" />
    <OpenRow name="Within 10 ft of a storm drain" value="No briquets" />
  </RowCard>
  <RowCard title="Never treat">
    <OpenRow name="HOA or CDD ponds" />
    <OpenRow name="Street drains and outflow ponds" />
    <OpenRow name="Tidal water" />
  </RowCard>
</>;

const Water = ({ kind, pictures }) => <>
  <SheetRows title="Count" lines={["Containers holding water", "How many have larvae"]} />
  <SheetRows title="Tip, drain or cover" lines={["Saucers, buckets and toys", "Tarps and covers: low spots", "Gutters and downspout extensions"]} />
  <RowCard title="Bromeliads">
    <OpenRow name="Flush the cups with a hose" />
    {kind !== "stations" && <Item url={pictures.dunk} name="Water that stays" value="¼ dunk" />}
  </RowCard>
  {kind !== "stations" && <Dunks pictures={pictures} />}
</>;

const Tank = ({ products, sqftPerGallon }) => <RowCard title={`One full tank, ${TANK} gal`}>
  {products.map(({ name, amount, unit, picture }) => {
    const full = formatMeasuredAmount(amount * TANK, unit);
    return <Item key={name} url={picture} name={fieldName(name)} note={measureWith(name, full)} value={full} />;
  })}
  <OpenRow name="Covers" value={`${Math.round(TANK * sqftPerGallon).toLocaleString("en-US")} sq ft`} />
</RowCard>;

function Spray({ kind, go, ...card }) {
  const callback = kind === "callback";
  return <>
    {callback && <RowCard title="Are adults resting?">
      <OpenRow name="No" note="No spray today" onOpen={() => go("Finish")} />
      <OpenRow name="Yes" note="Low rate, shaded resting spots only" />
    </RowCard>}
    {callback && <RowCard title="Do not spray">
      <OpenRow name="Crosscheck, low rate" value="Last 7 days" />
      <OpenRow name="Any bifenthrin plan spray" value="Last 28 days" />
      <OpenRow name="Adjourn, PolyZone or Tekko Pro" value="Before day 21" />
      <OpenRow name="Only because it rained" />
    </RowCard>}
    <Tank {...card} />
    <SheetRows title="Where" lines={callback ? ["Only where adults are resting"] : ["Ground up to 10 ft", "Under the leaves of shaded shrubs", "Under decks", "Fence lines", "Lanai base, up to 2 ft"]} />
    <SheetRows title="People" lines={["People and pets out until it dries"]} />
    <RowCard title="Do not">
      <OpenRow name="Mix it past the label rate" />
      <OpenRow name="Use a fogger" />
    </RowCard>
  </>;
}

const Stations = ({ pictures }) => <>
  <SheetRows title="Each station" ordered lines={["Turn the lid left and lift it off", "Take out the floater. Old gauze goes in the trash", "Pour the old water on the ground, away from drains and ponds",
    "Clear out leaves", "Fill with 5 quarts of clean tap water", "Shake a new packet and take out the gauze", "Empty the rest of the packet in the water", "Wrap the gauze on the floater. Keep it dry",
    "Set the floater on the water. Lid on, turn right", "Set the dial to this month"]} />
  <RowCard title="Packets"><Item url={pictures.refill} name="In2Mix" note="Keep under 110°F" value="1 a station" /></RowCard>
  <SheetRows title="Where they sit" lines={["Level, in full shade", "Away from where children and pets play", "Few or no larvae next to busy ones: move it to nearby shade"]} />
</>;

const LOG = { spray: "Where you sprayed", callback: "Where you sprayed, if you did", stations: "How many stations you serviced" };
const SIGN = { spray: "Yard sign by the front entry", callback: "If you sprayed: yard sign by the front entry" };
// What a customer is told on one kind of visit only.
const TELL = { 2: "Mosquitoes can still fly in from next door", [EVENT]: "Short-term relief. Offer the recurring plan", [NO_SPRAY]: "When the next spray can go down" };

const Finish = ({ kind, visit }) => <>
  <SheetRows title="Photos" lines={["Each water problem, before and after"]} />
  <SheetRows title="Log" lines={["Containers holding water, and with larvae", "Water you could not fix, and ponds next door", LOG[kind], kind === "callback" && "Why it came back: new water, a neighbor, rain or a missed area"]} />
  <SheetRows title="Site" lines={[SIGN[kind]]} />
  <SheetRows title="Tell the customer" lines={["Which containers held water", SIGN[kind] && "Stay off treated areas until dry, pets too", "Tip or drain standing water between visits", "Flush bromeliads every week", TELL[visit]]} />
  <RowCard title="Do not promise">
    <OpenRow name="That it prevents disease" />
    {visit === EVENT && <OpenRow name="How long it lasts" />}
  </RowCard>
</>;

const BODIES = { Bring, Check, Water, Spray, Stations, Finish };

export default function MosquitoCard({ card, note, layer }) {
  const [step, setStep] = useState("Bring");
  const Body = BODIES[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} note={note} go={setStep} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
