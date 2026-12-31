// admin-ui-standard: v1
// Lawn plugging, step by step: Bring, Check, Plant and Finish, on the visit and in the SOP library. The equipment comes from
// server/services/lawn-job-cards.js. The tray holds 64 plugs and the plugs per square foot are the quote's own (pricing-engine
// constants.js, SPECIALTY.plugging). What the customer does after is what the estimate tells them (estimate-service-details.js).
import React, { useState } from "react";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";
import { Names, Piece } from "./WoodInspection";

const Bring = ({ gear }) => <>
  <RowCard title="Equipment">
    <Piece of={gear.grass_plugs} note="64 to a tray" />
    <Piece of={gear.sod_plugger} />
    <Piece of={gear.bow_rake} />
    <Piece of={gear.tape_measure} />
    <Piece of={gear.marking_flags} note="Sprinkler heads" />
  </RowCard>
  <RowCard title="1 tray covers">
    <OpenRow name="12 in apart" value="64 sq ft" />
    <OpenRow name="9 in apart" value="36 sq ft" />
    <OpenRow name="6 in apart" value="16 sq ft" />
  </RowCard>
</>;

const Check = () => <>
  <SheetRows title="Match the quote" lines={["The area, in sq ft", "The spacing", "Plugs are the same grass as the lawn"]} />
  <SheetRows title="Ask" lines={["Where do sprinkler lines, lights and dog fence wire run?", "Any weed preventer lately?", "Can we use your hose?", "Can you water every day for 2 weeks?"]} />
  <RowCard title="Call the office before you plant">
    <OpenRow name="Yellow streaks between the veins" note="It may be the mosaic virus. Take a photo" />
    <OpenRow name="Live chinch bugs or grubs" />
    <OpenRow name="Deep shade" note="Under 4 hours of sun" />
    <OpenRow name="Weed preventer went down lately" note="It stops the runners" />
    <OpenRow name="More bare ground than the quote" />
  </RowCard>
</>;

const Plant = () => <>
  <SheetRows ordered title="Get ready" lines={["Take the before photos", "Flag the sprinkler heads", "Rake out dead grass and weeds", "Mark the spacing, center to center"]} />
  <SheetRows ordered title="Each plug" lines={["Cut the hole 3 in deep", "Set the plug level with the soil", "Fill the gaps with the soil you cut out", "Press it in with your foot"]} />
  <SheetRows title="Water" lines={["Keep the trays damp and in the shade", "Soak each area as you finish it"]} />
</>;

const Finish = () => <>
  <SheetRows title="Clean up" lines={["Pull the flags", "No open holes, no soil on the walks"]} />
  <SheetRows title="Photos" lines={["Each area: the same spot as before"]} />
  <SheetRows title="Say in your note" lines={["How many plugs, how far apart, and where", "Anything that is not as quoted"]} />
  <RowCard title="Tell the customer">
    <OpenRow name="Water" note="Every day for 2 weeks, then less" />
    <OpenRow name="Mow" note="Around the plugs for 3 to 4 weeks" />
    <OpenRow name="Weed preventer" note="None for 8 weeks" />
  </RowCard>
  <Names title="Do not promise" names={["That every plug lives", "A date it fills in"]} />
</>;

const BODY = { Bring, Check, Plant, Finish };

export default function PluggingCard({ card }) {
  const [step, setStep] = useState("Bring");
  const Body = BODY[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body gear={card.gear} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
