// admin-ui-standard: v1
// A Waves Assessment, step by step: Prep, Ask, Walk, Offer and Close. A free visit whose job is the sale (owner 2026-12-30), so it is a sales
// brief for lawn and pest: their words first, then what we show them, one plan, the price, the question. The order is Alex Hormozi's CLOSER
// method; the words are Waves' own. The equipment comes from server/services/assessment-card.js.
import React, { useState } from "react";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";
import { Names, Piece } from "./WoodInspection";

const Prep = ({ gear }) => <>
  <RowCard title="Bring"><Piece of={gear.ipad} note="Charged, with their estimate started" /></RowCard>
  <SheetRows title="Before you knock" lines={["Read the call: lawn, pests or both?", "Know the home: size, lawn, pool cage, pets", "Have two real customers in mind who had the same trouble"]} />
  <RowCard title="What to call it">
    <OpenRow name="“Free Waves Assessment” or “free consultation”" note="Never “free inspection”. A written report, such as a WDO, is a paid service" />
  </RowCard>
  <SheetRows title="At the door" lines={["“Hi, I'm ___ with Waves. Show me what you've been seeing, and I'll tell you what I'd do about it.”"]} />
  <SheetRows title="Your goal" lines={["A yes, a no, or a day to talk again. Never just “I'll send it over”"]} />
</>;

const Ask = () => <>
  <SheetRows title="They talk, you listen" ordered lines={["“What are you seeing, and where?”", "“What made you call now?”", "“How long has it been going on?”", "“Who takes care of it today? What have you tried?”", "“What did you like about them? What was missing?”", "“What do you want this place to look like in six months?”", "“Any pets, kids, a well or a pond?”", "“Is anyone else part of the decision?”"]} />
  <RowCard title="Say it back, in their words">
    <OpenRow name="Pests" note="“So the ants keep coming back to the kitchen, spraying hasn't stopped it, and you're tired of it. Is that right?”" />
    <OpenRow name="Lawn" note="“So the front was green last year, now it's thin with brown spots, and nobody has told you why. Is that right?”" />
  </RowCard>
  <SheetRows title="Wait for “that's right”" lines={["No “that's right” yet? Ask more. Do not talk about plans or price"]} />
</>;

const Walk = () => <>
  <SheetRows title="Bring them with you" lines={["Start with the spot they called about", "Point, name it, say why it is there. Then take the photo: 4 to 8 in all, with the front of the home", "Go inside only where they see a problem", "Say what looks good too", "Tell them what they do not need"]} />
  <RowCard title="Show them on the lawn">
    <OpenRow name="Brown or thin spots" note="Bugs, fungus or water? Say which one, and how you can tell" />
    <OpenRow name="Weeds" note="Which ones, and how far they have spread" />
    <OpenRow name="Water and mowing" note="Dry corners, soggy spots, grass cut too short" />
  </RowCard>
  <RowCard title="Show them around the home">
    <OpenRow name="Where pests get in" note="Doors, pipes, vents, pool cage" />
    <OpenRow name="Where they live and feed" note="Kitchen, baths, garage, damp spots, plants touching the walls" />
    <OpenRow name="Signs of rats or termites" note="Do not guess. Offer the $75 inspection. It comes off work they book: within 14 days for rats, 30 for termites" />
  </RowCard>
  <RowCard title="Get for the estimate">
    <OpenRow name="Lawn" note="Grass type, and any part we would not treat" />
    <OpenRow name="Pests" note="Which pest, which rooms, how many stories" />
    <OpenRow name="Trees, shrubs and mosquitoes" note="How many plants, shade, standing water" />
    <OpenRow name="What limits the job" note="Pond or canal close by, locked gate, dog, vegetable garden, high eaves" />
  </RowCard>
</>;

const Offer = () => <>
  <RowCard title="1. Start with what they want">
    <OpenRow name="Pests" note="“You want to walk into the kitchen and not think about ants.”" />
    <OpenRow name="Lawn" note="“You want thick, green grass, and one company that watches it for you.”" />
  </RowCard>
  <RowCard title="2. Three things get you there">
    <OpenRow name="Pests" note="Treat what is here now. Protect the outside of the home. Come back through the year, so it stays that way" />
    <OpenRow name="Lawn" note="Clear the weeds, bugs and fungus. Feed it for the season. Get the water right" />
  </RowCard>
  <RowCard title="3. Tell a true story">
    <OpenRow name="A real customer with the same trouble" note="What they had, what we did, how it looks now. No names or addresses" />
  </RowCard>
  <SheetRows title="4. Pick one plan for them" lines={["“If this were my home, I'd do this one.”", "Then one easy choice: “Pay per visit, or for the year?”"]} />
  <RowCard title="5. Take away the worry">
    <OpenRow name="“If they come back, so do we.”" note="Free return visits on regular pest, lawn, mosquito, and tree and shrub plans" />
    <OpenRow name="“There is no long contract.”" note="Month to month, no fee to cancel" />
    <OpenRow name="Not for these" note="Termites, rats, one-time jobs and businesses have their own terms" />
  </RowCard>
  <RowCard title="6. Price last, on the iPad">
    <OpenRow name="Say it once, then stop" note="Lawn and pest together saves 10%. Three services save 15%, four save 20%. The estimate shows what counts" />
  </RowCard>
</>;

const Close = () => <>
  <SheetRows title="Ask, then stay quiet" lines={["“Want me to get you on the schedule?”"]} />
  <SheetRows title="Not a yes yet" ordered lines={["Agree: “That makes sense.”", "Ask what is behind it", "Answer that one thing", "Ask for the visit again"]} />
  <RowCard title="What they say, what you say">
    <OpenRow name="“I need to think about it”" note="“Sure. Is it the price, the plan, or whether it will work?”" />
    <OpenRow name="“That's more than I expected”" note="“I hear you. What were you expecting?” Take a service off. Never cut the price" />
    <OpenRow name="“I have to ask my husband or wife”" note="“Of course. What will they want to know? We can call them now, or I can come back when you're both home.”" />
    <OpenRow name="“I already have a company”" note="“How is it going with them?” Happy? Say so and leave your card. Not happy? Show what we do about that one thing" />
    <OpenRow name="“Is it OK for my dog?”" note="“Keep pets and kids off until it is dry. We tell you after every visit when they can go back.”" />
    <OpenRow name="“Can I do it myself?”" note="“Some of it, yes.” Say which part, and which part is hard to get right" />
  </RowCard>
  <RowCard title="They said yes">
    <OpenRow name="Before you leave" note="They approve the estimate, pick the first visit and get the Waves app" />
    <OpenRow name="They want it today" note="Call the office to book it. Then use that service's steps and finish it there" />
    <OpenRow name="Tell them what to expect" note="Weeds turn yellow first, and a thin lawn takes months. Some pests show up more for a few days" />
    <OpenRow name="Next day" note="Check that they have the visit time and no questions" />
  </RowCard>
  <RowCard title="Not today">
    <OpenRow name="Not yet" note="Agree on the day and time you will call. Put it in your note" />
    <OpenRow name="No" note="Thank them, ask what was missing, and put it in your note" />
    <OpenRow name="Nobody home" note="Tap No-show under Details" />
  </RowCard>
  <Names title="Never" names={["Scare them", "Make up a deadline or a customer", "Say “safe” or “pest free”", "Talk down another company"]} />
</>;

const BODY = { Prep, Ask, Walk, Offer, Close };

export default function AssessmentCard({ card }) {
  const [step, setStep] = useState("Prep");
  const Body = BODY[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body gear={card.gear} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
