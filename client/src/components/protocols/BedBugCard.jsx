// admin-ui-standard: v1
// A bed bug visit, step by step (owner 2026-12-28): the inspection, treatment 1, and a later visit, where day 14 is always treated and
// any visit after it sprays only what is found. The same card is on the visit and in the SOP library. The mix, the dust, the equipment and
// the next visit come from server/services/bed-bug-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { formatETDateOnly } from "../../lib/timezone";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const HEAVY = ["More than 20 live bugs", "2 or more rooms", "Bugs off the bed: sofa, baseboards, outlets, wall hangings", "Heavy clutter, or prep not done", "Attached unit, neighbor not checked", "Bug bombs, a failed treatment, or older than 3 months"];
const BIN = "Lidded bin for the tools";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;
const Piece = ({ of: { name, photo }, ...row }) => <Item url={photo} name={name} {...row} />;
const Names = ({ title, names }) => <RowCard title={title}>{names.map((name) => <OpenRow key={name} name={name} />)}</RowCard>;

const InspectionBring = ({ gear }) => <>
  <RowCard title="Inspect"><Piece of={gear.flashlight} /><Piece of={gear.interceptor_cups} /><Item name={BIN} /></RowCard>
  <RowCard title="Safety"><Piece of={gear.gloves} /></RowCard>
</>;

function Bring({ gear, mix, dust, first, later, layer }) {
  const [opens, page] = useEquipmentSteps({ bg_sprayer: gear.bg_sprayer.steps }, layer);
  return <>
    <RowCard title={later ? "Spray, if you find bugs" : "Spray"}>
      <Piece of={gear.bg_sprayer} note="1 gal" onOpen={opens("bg_sprayer", gear.bg_sprayer.name)} />
      <Item url={mix.picture} name={fieldName(mix.name)} />
    </RowCard>
    <RowCard title={first ? "Dust" : "Dust, if it was cleaned away"}>
      <Piece of={gear.bulb_duster} />
      <Item url={dust.picture} name={fieldName(dust.name)} value={dust.dose} />
    </RowCard>
    <RowCard title="Bed">
      <Piece of={gear.flashlight} />
      <Piece of={gear.screwdriver} />
      <Piece of={gear.vacuum} />
      <Piece of={gear.bags} name="Bags for the vacuum waste" />
      {first && <Piece of={gear.interceptor_cups} />}
      {first && <Piece of={gear.encasement} name="Encasements, if bought" />}
      <Item name={BIN} />
    </RowCard>
    <RowCard title="Safety">
      <Piece of={gear.gloves} />
      <Piece of={gear.safety_glasses} />
      <Piece of={gear.respirator} note="For dusting" />
      <OpenRow name="Long sleeves, long pants, shoes and socks" />
    </RowCard>
    {page}
  </>;
}

// Before every treatment, the first one and any after it.
const BeforeYouSpray = () => <>
  <SheetRows title="Prep is done" lines={["Bedding and clothes bagged for a hot dryer", "Clutter cleared from the bed"]} />
  <SheetRows title="Before you spray" lines={["People, pets and birds out", "Fish tanks covered, air pumps off", "Food and dishes covered", "Test a hidden spot of fabric for stains"]} />
</>;

const InspectionCheck = () => <>
  <SheetRows title="Look" lines={["Mattress seams, box spring, frame, headboard", "Sofas and chairs, along the seams", "Baseboards and outlets", "Luggage", "The next rooms"]} />
  <SheetRows title="Write down" lines={["Live bugs, skins, eggs and dark spots", "Bites the customer reports", "Rooms, prep, and who lives there"]} />
  <Names title="Call the office" names={["Severe, cluttered, or more than one unit", "Booked as heat: we do not sell it"]} />
</>;

const FirstCheck = () => <>
  <BeforeYouSpray />
  <Names title="Heavy job, 3 treatments, if any" names={HEAVY} />
</>;

const FollowUpCheck = ({ later, go }) => <>
  <SheetRows title="Cups" lines={["Count the bugs at each bed, and write it down", "Empty the cups"]} />
  <SheetRows title="Look" lines={["Mattress seams and bed frame", "Furniture seams and baseboards", "The next rooms", "Anywhere the customer saw one"]} />
  <Names title="Tell the office: third treatment" names={later ? ["Any bug caught since the last visit"] : ["A live adult or large nymph", "More than 10 bugs in the cups"]} />
  {later ? <RowCard title="What did you find?">
    <OpenRow name="Nothing" note="No spray" onOpen={() => go("Finish")} />
    <OpenRow name="Live bugs or fresh eggs" note="Already 2 treatments, or 3 on a heavy job: call the office before you spray" onOpen={() => go("Mix")} />
  </RowCard> : <BeforeYouSpray />}
</>;

const Grade = () => <>
  <RowCard title="Grade"><OpenRow name="Standard" value="2 treatments" /><OpenRow name="Heavy" value="3 treatments" /></RowCard>
  <Names title="Heavy, if any" names={HEAVY} />
</>;

const FILLS = [["1 quart", 1 / 4], ["Half gallon", 1 / 2], ["1 gallon", 1]];
// Down to the tenth, as the label's own table has a quart.
const share = (amount, part) => Math.floor(amount * part * 10) / 10;
const Mix = ({ mix }) => <>
  <RowCard title={fieldName(mix.name)}>
    {FILLS.map(([name, part]) => <OpenRow key={name} name={name} note={`${(1000 * part).toLocaleString("en-US")} sq ft`} value={`${share(mix.amount, part)} ${mix.unit}`} />)}
  </RowCard>
  <SheetRows title="Order" ordered lines={["Shake the Crossfire", "Half the water", "Add the Crossfire", "The rest of the water", "Close it and shake"]} />
  <SheetRows title="After" lines={["Shake again each time you stop", "Use it within 24 hours"]} />
</>;

const Never = () => <Names title="Never" names={["Spray or dust in or near outlets and electrical boxes", "Spray sheets, blankets or clothes", "Spray until it drips", "Fog the room", "Dust a mattress, where people sleep, or what people touch"]} />;
const SPRAY = "Spray, damp not wet";
const DUST = "Spray is dry: dust, a light film";
const Steps = ({ steps }) => <RowCard title="Treat" ordered>{steps.map(([url, name, where], i) => <Item key={name} url={url} name={`${i + 1}. ${name}`} note={where} />)}</RowCard>;

const FirstTreat = ({ gear, mix }) => <>
  <Steps steps={[
    [gear.screwdriver.photo, "Take the bed apart", "Headboard, slats, box spring cover, screw holes. Look under sofas and recliners"],
    [gear.vacuum.photo, "Vacuum, scraping off eggs", "With the hard end of the wand: seams, frames, baseboards. Bag the waste in the room"],
    [mix.picture, SPRAY, "Seams, bed frame, headboard, furniture. Cracks and spots on baseboards and carpet edges"],
    [gear.bulb_duster.photo, DUST, "Only cracks you did not spray: wall voids, frame joints, inside the box spring frame"],
    [gear.interceptor_cups.photo, "Set the cups", "Under each bed and sofa leg, and 4 more a room by walls and corners"],
    [gear.encasement.photo, "Put the bed back", "6 in from the wall, bedding off the floor. Encasements on, if bought"],
  ]} />
  <Never />
</>;

const FollowUpTreat = ({ gear, mix, later }) => <>
  {later && <BeforeYouSpray />}
  <Steps steps={[
    ...(later ? [[gear.flashlight.photo, "Find what was missed", "Furniture, box spring, untreated rooms, neighbor units, new items, store sprays, mix strength"]] : []),
    [mix.picture, SPRAY, later ? "Only where you found bugs or eggs" : "The bed, the frame, every spot that had bugs last time, and anything new"],
    [gear.bulb_duster.photo, DUST, "Only where it was cleaned away, in cracks you did not spray"],
  ]} />
  <Never />
</>;

const KEEP_CUPS = "Leave the cups in place";
const Tell = () => <SheetRows title="Tell the customer" lines={["Stay out until the spray is fully dry", "Keep sleeping in your bed", "No store sprays or foggers", KEEP_CUPS]} />;
const NextVisit = ({ nextDay, note }) => <RowCard title="Next visit">
  <OpenRow name={nextDay ? formatETDateOnly(nextDay, { month: "long", day: "numeric" }) : "Book it for 14 days from today"} note={note} />
</RowCard>;

const InspectionFinish = () => <>
  <SheetRows title="Photos" lines={["Every sign you found"]} />
  <SheetRows title="Room" lines={["A cup under each bed and sofa leg", "Write down the count"]} />
  <SheetRows title="Customer" lines={["Name the rooms and the grade before any promise", "Prep list sent, and they can do it"]} />
</>;

const FirstFinish = ({ nextDay }) => <>
  <SheetRows title="Write down" lines={["Rooms treated and products used", "When they can go back in", "Spots you could not reach"]} />
  <Tell />
  <NextVisit nextDay={nextDay} />
</>;

const FollowUpFinish = ({ nextDay, later }) => <>
  <SheetRows title="Write down" lines={["The cup count for each bed", "Live bugs, new signs, or nothing", later ? "Rooms treated and products used, if any" : "Rooms treated and products used"]} />
  <SheetRows title="A clear check" lines={["Cups empty", "No live bugs", "No new customer reports"]} />
  <RowCard title="Done">
    <OpenRow name="3 clear checks in a row, 14 days apart" note="The third can be the customer’s photo of the cups" />
    <OpenRow name="Any bug" value="Start again" />
  </RowCard>
  {later ? <SheetRows title="Tell the customer" lines={["If you sprayed: stay out until it is fully dry", KEEP_CUPS, "Not clear: hot dryer, bags, clutter and luggage again"]} /> : <Tell />}
  <NextVisit nextDay={nextDay} note={later ? "Not after the third clear check" : undefined} />
</>;

const BODIES = {
  1: { Bring: InspectionBring, Check: InspectionCheck, Grade, Finish: InspectionFinish },
  2: { Bring, Check: FirstCheck, Mix, Treat: FirstTreat, Finish: FirstFinish },
  3: { Bring, Check: FollowUpCheck, Mix, Treat: FollowUpTreat, Finish: FollowUpFinish },
};
const DAYS = ["Day 14", "Later"];

export default function BedBugCard({ card, layer }) {
  const [step, setStep] = useState("Bring");
  const [day, setDay] = useState(DAYS[0]);
  const later = card.visit === 3 && day === "Later";
  const Body = BODIES[card.visit][step];
  // After day 14 what the technician finds picks the next step.
  const next = !(later && step === "Check") && card.parts[card.parts.indexOf(step) + 1];
  const pickDay = (picked) => { setDay(picked); setStep("Bring"); };
  return <>
    {card.visit === 3 && <Tabs value={day} onValueChange={pickDay} variant="section"><TabList aria-label="Visit">{DAYS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>}
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} first={card.visit === 2} later={later} go={setStep} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
