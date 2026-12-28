// admin-ui-standard: v1
// A flea visit, step by step (owner 2026-12-28): Bring, Check, Mix, Spray and Finish for treatment 1 and for day 14, which sprays only
// where live fleas are found. The same card is on the visit and in the SOP library. The mix, the equipment, the home's size and the next
// visit come from server/services/flea-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { measureWith } from "../../lib/measure-with";
import { formatMeasuredAmount } from "../../lib/mix-amount";
import { fleaGallons } from "../../lib/protocol-sheet-rows";
import { formatETDateOnly } from "../../lib/timezone";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const STEPS = ["Bring", "Check", "Mix", "Spray", "Finish"];
// Both treatments' labels.
const CLEAR = ["People, pets and birds out", "Cover or take out fish tanks, pet bowls and pet toys", "Cover food, dishes and counters"];
const DRY = "Stay out until the spray is dry, pets too";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;

function Bring({ gear, layer }) {
  const [opens, page] = useEquipmentSteps({ bg_sprayer: gear.bg_sprayer.steps }, layer);
  const piece = (key, more) => <Item url={gear[key].photo} name={gear[key].name} {...more} />;
  return <>
    <RowCard title="Spray">
      {piece("bg_sprayer", { note: "1 gal", onOpen: opens("bg_sprayer", gear.bg_sprayer.name) })}
      {gear.antapex_cup && piece("antapex_cup")}
    </RowCard>
    <RowCard title="Safety">
      {piece("gloves")}
      {piece("safety_glasses")}
      {piece("respirator", { note: "For all spraying inside" })}
      <Item name="Long sleeves, long pants, shoes and socks" />
    </RowCard>
    <RowCard title="Look">
      {piece("flashlight")}
      <Item name="White socks" />
    </RowCard>
    {page}
  </>;
}

const FirstCheck = () => <>
  <RowCard title="Ask">
    <OpenRow name="Floors and furniture vacuumed?" note="If not, treat anyway" />
    <OpenRow name="Pet bedding washed?" />
    <OpenRow name="Pet on a flea product from the vet this week?" />
    <OpenRow name="Do pets rest outside?" />
  </RowCard>
  <SheetRows title="Look" lines={["Walk each room in white socks", "Find where the pets rest", "Write down the rooms with fleas"]} />
  <SheetRows title="Before you spray" lines={CLEAR} />
</>;

const FollowUpCheck = ({ go }) => <>
  <SheetRows title="Ask" lines={["Pet on a flea product from the vet?", "Vacuuming every day?"]} />
  <SheetRows title="Look" lines={["Same rooms, in white socks", "Write down the count"]} />
  <RowCard title="What do you see?">
    <OpenRow name="No live fleas" note="No spray today" onOpen={() => go("Finish")} />
    <OpenRow name="Live fleas" note="Spray only those spots" onOpen={() => go("Mix")} />
  </RowCard>
</>;

const Fill = ({ products }) => <RowCard title="Each 1 gal fill">
  {products.map(({ name, amount, unit, picture }) => <Item key={name} url={picture} name={fieldName(name)} note={measureWith(name, `${amount} ${unit}`)} value={formatMeasuredAmount(amount, unit)} />)}
</RowCard>;

const FirstMix = ({ products, homeSqft }) => <>
  {homeSqft && <RowCard title="This home">
    <OpenRow name="Inside" value={`${homeSqft.toLocaleString("en-US")} sq ft`} />
    <OpenRow name="Mix" value={`${fleaGallons(homeSqft)} gal`} />
  </RowCard>}
  <Fill products={products} />
  <SheetRows title="Order" ordered lines={["Half the water", "Antapex, then Tekko Pro", "Rest of the water", "Close it and shake until it dissolves"]} />
  <RowCard title="Do not">
    <OpenRow name="Mix it stronger" />
    <OpenRow name="Keep the mix overnight" />
  </RowCard>
</>;

const FollowUpMix = ({ products }) => <>
  <SheetRows title="Before you spray" lines={[...CLEAR, "Take pet bedding out"]} />
  <Fill products={products} />
  <SheetRows title="Order" ordered lines={["Turn the bottle over several times", "Half the water", "FastCap", "Rest of the water", "Close it and shake, and again as you spray"]} />
  <RowCard title="Do not"><OpenRow name="Add Tekko Pro" note="It still works from the first visit" /></RowCard>
</>;

const Amount = () => <RowCard title="Amount"><OpenRow name="Damp, not wet" value="1 gal per 1,000 sq ft" /></RowCard>;
const KeepOff = ({ also }) => <SheetRows title="Do not spray" lines={["Pets", also, "Outlets and wiring", "Into the air, as a fog"]} />;

const FirstSpray = () => <>
  <Amount />
  <SheetRows title="Where" lines={["Carpet, rugs and floors", "Under furniture and under cushions", "Pet beds and where pets rest", "Closet floors"]} />
  <SheetRows title="Outside, only where pets rest" lines={["Shaded spots: under bushes and decks, steps", "Not on blooms, or where bees are", "25 ft from ponds, lakes and canals"]} />
  <KeepOff also="Mattresses" />
</>;

const FollowUpSpray = () => <>
  <Amount />
  <SheetRows title="Where" lines={["Only where you found live fleas", "Fine fan spray"]} />
  <KeepOff />
</>;

const FirstFinish = ({ nextDay }) => <>
  <SheetRows title="Tell the customer" lines={[DRY, "Vacuum every day for 14 days", "Some fleas for up to 2 weeks, as eggs hatch"]} />
  <RowCard title="No promises unless"><OpenRow name="The pet is treated and they vacuum every day" /></RowCard>
  <SheetRows title="Log" lines={["Gallons sprayed", "Rooms with fleas"]} />
  <RowCard title="Next visit"><OpenRow name={nextDay ? formatETDateOnly(nextDay, { month: "long", day: "numeric" }) : "Book it for 14 days from today"} /></RowCard>
</>;

const FollowUpFinish = () => <>
  <SheetRows title="If you sprayed" lines={[DRY, "Put clean pet bedding back"]} />
  <SheetRows title="Still live fleas" lines={["Look for wildlife, stray cats or an untreated pet", "Call the office", "No third treatment"]} />
  <SheetRows title="Log" lines={["The count in each room", "Gallons sprayed, if any"]} />
</>;

const FIRST = { Bring, Check: FirstCheck, Mix: FirstMix, Spray: FirstSpray, Finish: FirstFinish };
const FOLLOW_UP = { Bring, Check: FollowUpCheck, Mix: FollowUpMix, Spray: FollowUpSpray, Finish: FollowUpFinish };

export default function FleaCard({ card, layer }) {
  const [step, setStep] = useState("Bring");
  const first = card.visit === 1;
  const Body = (first ? FIRST : FOLLOW_UP)[step];
  // On day 14 what the technician sees picks the next step.
  const next = (first || step !== "Check") && STEPS[STEPS.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} go={setStep} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
