// admin-ui-standard: v1
// A cockroach visit, step by step (owner 2026-12-29): a German roach treatment, a vehicle, and the second visit of either, which sprays only
// where live roaches are found. The same card is on the visit and in the SOP library. The mix, the gel bait, the equipment and the next
// visit come from server/services/roach-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { measureWith } from "../../lib/measure-with";
import { formatMeasuredAmount } from "../../lib/mix-amount";
import { formatETDateOnly } from "../../lib/timezone";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { EitherRow, OpenRow, RowCard } from "./SheetRows";

const DRY = "Stay out until the spray is dry, pets too";
const NO_BAIT_ON_SPRAY = "On anything sprayed or just cleaned";
const NO_SPRAY_ON_BAIT = "Anywhere with gel bait";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.onOpen ? undefined : name} />} />;
const Piece = ({ of: { name, photo }, ...row }) => <Item url={photo} name={name} {...row} />;
const Product = ({ of: { name, picture }, ...row }) => <Item url={picture} name={fieldName(name)} {...row} />;

function Bring({ kind, gear, antapex, regulators, gel, layer }) {
  const [opens, page] = useEquipmentSteps({ bg_sprayer: gear.bg_sprayer.steps }, layer);
  const vehicle = kind === "vehicle";
  return <>
    <RowCard title={kind === "followup" ? "Spray, if you find roaches" : "Spray"}>
      <EitherRow title="Sprayer" tools={[
        { key: "bg_sprayer", ...gear.bg_sprayer, note: "1 gal", onOpen: opens("bg_sprayer", gear.bg_sprayer.name) },
        { key: "handheld_sprayer", ...gear.handheld_sprayer },
      ]} />
      <Piece of={gear.antapex_cup} />
      <Product of={antapex} />
      {regulators.map((product) => <Product key={product.name} of={product} note={product.backup ? "Only if out of Gentrol" : undefined} />)}
    </RowCard>
    <RowCard title="Safety">
      <Piece of={gear.gloves} />
      <Piece of={gear.safety_glasses} />
      <Piece of={gear.respirator} note="For all spraying inside" />
      <OpenRow name="Long sleeves and long pants" />
    </RowCard>
    {vehicle && <RowCard title="Clean"><Piece of={gear.vacuum} /></RowCard>}
    <RowCard title="Optional">
      {!vehicle && <Piece of={gear.vacuum} />}
      <Product of={gel} />
      <Piece of={gear.glue_boards} note={vehicle ? "2" : undefined} />
      <Piece of={gear.flashlight} />
      <Piece of={gear.fan} />
    </RowCard>
    {page}
  </>;
}

const BeforeYouSpray = () => <SheetRows title="Before you spray" lines={["People and pets out", "Cover or take out food, dishes and cooking tools", "Cover or take out fish tanks"]} />;

const GermanCheck = () => <>
  <SheetRows title="Look" lines={["Kitchen and bathrooms", "Hinges and cabinet seams", "Appliance motors", "Around pipes, inside the walls", "Where food is stored"]} />
  <SheetRows title="Write down" lines={["Food, grease and clutter", "Leaks and damp spots", "Where they hide", "Prep not done"]} />
  <BeforeYouSpray />
  <SheetRows title="Clusters" lines={["Vacuum them up first, if you can"]} />
</>;

const VehicleCheck = () => <>
  <SheetRows title="Ask, and write down" lines={["Where does it park?", "Any roaches at home or at work?"]} />
  <SheetRows title="Take out first" lines={["Food and trash", "Child seats", "Pet items", "Floor mats"]} />
  <SheetRows title="Vacuum before any product" lines={["Seats, seat tracks and under the seats", "Console and door pockets", "Trunk"]} />
  <SheetRows title="Before you spray" lines={["People and pets out", "Test a hidden spot of fabric"]} />
</>;

const FollowUpCheck = ({ go }) => <>
  <SheetRows title="Look" lines={["Live roaches", "Egg cases and droppings", "Glue boards and gel bait, if placed", "Did the customer do the prep?"]} />
  <SheetRows title="Write down" lines={["Live roaches seen, and where", "The count on each glue board"]} />
  <RowCard title="Call the office"><OpenRow name="Severe, or more than one unit" /></RowCard>
  <RowCard title="What do you see?">
    <OpenRow name="No live roaches" note="No spray today" onOpen={() => go("Finish")} />
    <OpenRow name="Live roaches" note="Spray only those spots" onOpen={() => go("Mix")} />
  </RowCard>
</>;

const amountOf = ({ name, amount, unit }) => ({ note: measureWith(name, `${amount} ${unit}`), value: formatMeasuredAmount(amount, unit) });
const Antapex = ({ antapex }) => <RowCard title="Antapex, each 1 gal">
  {antapex.strengths.map(({ name, amount }) => <OpenRow key={name} name={name} value={`${amount} ${antapex.unit}`} />)}
</RowCard>;

const FirstMix = ({ antapex, regulators }) => <>
  <Antapex antapex={antapex} />
  <RowCard title="Growth regulator, same tank">
    {regulators.map((product) => <Product key={product.name} of={product} {...amountOf(product)} {...(product.backup && { note: "Only if out of Gentrol" })} />)}
  </RowCard>
  <SheetRows title="Order" ordered lines={["Half the water", "Antapex, then the growth regulator", "Rest of the water", "Close it and shake until it dissolves"]} />
  <SheetRows title="Do not" lines={["Mix it stronger than High", regulators.length > 1 && "Use both growth regulators", "Keep the mix past 48 hours"]} />
</>;

const FollowUpMix = ({ antapex }) => <>
  <BeforeYouSpray />
  <Antapex antapex={antapex} />
  <SheetRows title="Order" ordered lines={["Half the water", "Antapex", "Rest of the water", "Close it and shake until it dissolves"]} />
  <RowCard title="Do not">
    <OpenRow name="Add a growth regulator" note="The first visit’s still works" />
    <OpenRow name="Mix it stronger than High" />
    <OpenRow name="Keep the mix past 48 hours" />
  </RowCard>
</>;

const Amount = ({ sprayVolume, name }) => <RowCard title="Amount"><OpenRow name={name} value={sprayVolume} /></RowCard>;
const HOME_NEVER = ["Open floors or walls", "Food, dishes or counters", "Mattresses, sheets or blankets", "Outlets, wiring or anything electrical"];
const VEHICLE_NEVER = ["Wiring, switches, screens or anything electrical", "Until carpet or seats are wet", "Until it drips or runs"];
const VEHICLE_NO_BAIT = ["Where a child or pet can reach", "On the dash, in a vent or in direct sun", "On a surface that touches food"];
const Gel = ({ gel, note }) => <RowCard title="Gel bait, optional"><Product of={gel} note={note} value={`${gel.each} a spot`} /></RowCard>;

const GermanTreat = ({ gel, regulators }) => <>
  <RowCard title="Amount, cracks, crevices and spots">
    {regulators.map(({ name, sprayVolume }) => <OpenRow key={name} name={`With ${name}`} value={sprayVolume} />)}
  </RowCard>
  <SheetRows title="Where" lines={["Cabinet seams and around hinges", "Around pipes, inside the walls", "Cracks where you found them"]} />
  <SheetRows title="Do not spray" lines={[...HOME_NEVER, NO_SPRAY_ON_BAIT]} />
  <Gel gel={gel} note={gel.spots} />
  <SheetRows title="Where bait goes" lines={["Hinges", "Appliance motors", "Cabinet corners"]} />
  <SheetRows title="No bait" lines={[NO_BAIT_ON_SPRAY]} />
</>;

const VehicleTreat = ({ gel, sprayVolume }) => <>
  <Amount sprayVolume={sprayVolume} name="Light, cracks and spots" />
  <SheetRows title="Where" lines={["Seat tracks and under-seat frames", "Carpet edges", "Trunk and its seams"]} />
  <SheetRows title="Do not spray" lines={[...VEHICLE_NEVER, NO_SPRAY_ON_BAIT]} />
  <Gel gel={gel} note="Small spots in cracks" />
  <SheetRows title="Where bait goes" lines={["Seat tracks and under-seat frames", "Console seams and glove box hinge", "Trunk seams"]} />
  <SheetRows title="No bait" lines={[...VEHICLE_NO_BAIT, NO_BAIT_ON_SPRAY]} />
  <SheetRows title="Glue boards, optional" lines={["One under a front seat, one in the trunk"]} />
</>;

const FollowUpTreat = ({ gel, sprayVolume }) => <>
  <Amount sprayVolume={sprayVolume} name="Only where you found live roaches" />
  <SheetRows title="Do not spray" lines={[...HOME_NEVER, NO_SPRAY_ON_BAIT]} />
  <Gel gel={gel} note="Only where it was eaten or got dirty" />
  <SheetRows title="No bait" lines={[NO_BAIT_ON_SPRAY]} />
  <SheetRows title="In a vehicle, do not spray" lines={VEHICLE_NEVER} />
  <SheetRows title="In a vehicle, no bait" lines={VEHICLE_NO_BAIT} />
</>;

const NextVisit = ({ nextDay, days }) => <RowCard title="Next visit">
  <OpenRow name={nextDay ? formatETDateOnly(nextDay, { month: "long", day: "numeric" }) : `Book it for ${days} days from today`} />
</RowCard>;

const GermanFinish = ({ nextDay }) => <>
  <SheetRows title="Tell the customer" lines={[DRY, "No store sprays over the treated cracks", "Do not wipe off gel bait", "Keep food sealed"]} />
  <SheetRows title="Log" lines={["Products and rooms treated", "Glue boards, if any: where, and the count"]} />
  <NextVisit nextDay={nextDay} days="10 to 14" />
</>;

const VehicleFinish = ({ nextDay, visit }) => <>
  <SheetRows title="Until the spray is dry" lines={["Doors open", "Nobody rides", "No child seat goes back in"]} />
  <SheetRows title="Tell the customer" lines={["Park in the shade when you can", "No food in the vehicle until the next visit"]} />
  <SheetRows title="Log" lines={["Where it parks, and roaches at home or work", "Glue boards, if any: the count"]} />
  <NextVisit nextDay={nextDay} days={visit === 4 ? "14" : "10 to 14"} />
</>;

const FollowUpFinish = () => <>
  <SheetRows title="If you sprayed" lines={[DRY, "Vehicle: doors open, and no child seat until it is dry"]} />
  <SheetRows title="Tell the customer" lines={["Keep food sealed", "Clean up crumbs and grease", "Fix leaks and damp spots"]} />
  <SheetRows title="As many roaches as last time, or more" lines={["Call the office to change the plan"]} />
  <SheetRows title="Log" lines={["Live roaches seen", "The count on each glue board", "Products used, if any"]} />
</>;

const BODIES = {
  german: { Bring, Check: GermanCheck, Mix: FirstMix, Treat: GermanTreat, Finish: GermanFinish },
  vehicle: { Bring, Check: VehicleCheck, Mix: FirstMix, Treat: VehicleTreat, Finish: VehicleFinish },
  followup: { Bring, Check: FollowUpCheck, Mix: FollowUpMix, Treat: FollowUpTreat, Finish: FollowUpFinish },
};

export default function RoachCard({ card, layer }) {
  const [step, setStep] = useState("Bring");
  const Body = BODIES[card.kind][step];
  // On the second visit what the technician sees picks the next step.
  const next = !(card.kind === "followup" && step === "Check") && card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} go={setStep} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
