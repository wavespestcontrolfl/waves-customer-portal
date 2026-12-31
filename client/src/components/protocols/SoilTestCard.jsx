// admin-ui-standard: v1
// A lawn soil test, step by step: Bring, Check, Sample and Finish, on the visit and in the SOP library. The equipment comes from
// server/services/lawn-job-cards.js. The cores, the depth and the pint are the lawn program's own soil test rule (lawn-protocol-v13.json),
// and agree with UF/IFAS (SS187 and SS494).
import React, { useState } from "react";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";
import { Names, Piece } from "./WoodInspection";

const Bring = ({ gear }) => (
  <RowCard title="Equipment">
    <Piece of={gear.soil_probe} />
    <Piece of={gear.clean_bucket} note="Never one that held fertilizer or spray" />
    <Piece of={gear.label_marker} />
    <OpenRow name="2 sample bags" note="The lab's bags, or zip-top bags" />
  </RowCard>
);

const Check = () => <>
  <SheetRows title="Ask" lines={["What worries you about the lawn?", "Any fertilizer or lime lately?", "Where do sprinkler lines, lights and dog fence wire run?"]} />
  <RowCard title="How many bags">
    <OpenRow name="1 bag" note="The lawn looks the same all over" />
    <OpenRow name="2 bags" note="One part looks bad. Never mix it with the good part" />
  </RowCard>
  <RowCard title="Call the office before you sample"><OpenRow name="Fertilizer or lime just went down" note="The visit has to move" /></RowCard>
</>;

const Sample = () => <>
  <SheetRows ordered title="Cores" lines={["Pick 10 to 15 spots all over the lawn", "Push the probe straight down 4 in", "Pull off the grass and roots", "Drop the soil in the bucket", "Mix it all together", "Fill the bag: 1 pint, about 2 cups"]} />
  <Names title="Stay out of" names={["Flower beds", "Pet spots", "Fertilizer spills"]} />
  <SheetRows title="Write on the bag" lines={["Customer name and address", "Date", "Whole lawn, good part or bad part", "Grass type"]} />
</>;

const Finish = () => <>
  <SheetRows title="Photo" lines={["Each bag, with the writing showing"]} />
  <SheetRows title="Say in your note" lines={["Where the cores came from", "Thin, yellow, weedy or bare spots"]} />
  <RowCard title="To the office">
    <OpenRow name="Bring back the bag" note="The office mails it to the UF lab" />
    <OpenRow name="Wet soil" note="Say so. It has to air dry first" />
  </RowCard>
  <SheetRows title="Tell the customer" lines={["You will get the lab results and our notes"]} />
</>;

const BODY = { Bring, Check, Sample, Finish };

export default function SoilTestCard({ card }) {
  const [step, setStep] = useState("Bring");
  const Body = BODY[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body gear={card.gear} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
