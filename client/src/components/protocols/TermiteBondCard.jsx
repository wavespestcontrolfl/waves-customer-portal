// admin-ui-standard: v1
// How to talk with a customer about a termite bond: Explain, Offer, Renew and Terms (owner 2026-12-30). One card for the 1, 5 and 10
// year bonds and the yearly renewal, on the visit and in the SOP library. The home's bond comes from
// server/services/termite-bond-card.js. What it covers and what ends it are the signed termite bond
// agreement: change one, change the other. Repair, up to $1,000,000, is in it (owner 2026-12-30). The office gives every price.
import React, { useState } from "react";
import { formatETDateOnly } from "../../lib/timezone";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const Names = ({ title, names }) => <RowCard title={title}>{names.map((name) => <OpenRow key={name} name={name} />)}</RowCard>;
const day = (value) => formatETDateOnly(value, { month: "long", day: "numeric", year: "numeric" });

const COVERAGE = { bond: "Bond", agreement: "Yearly agreement" };
const Home = ({ coverage: { kind, years, ends } }) => <RowCard title="This home">
  <OpenRow name={COVERAGE[kind]} value={years ? `${years} ${years === 1 ? "year" : "years"}` : undefined} />
  <OpenRow name="Ends" value={day(ends)} />
</RowCard>;

const TREAT_AGAIN = "“If covered termites come back while your bond is active, we treat again at no charge.”";
const EXPLAIN = {
  bond: {
    say: [TREAT_AGAIN, "“If they cause new damage, we repair it, up to $1,000,000 in total. No deductible.”"],
    covered: ["Subterranean termites, Formosan and Asian too", "The main building", "Treating again where they are", "Repair of new damage they cause"],
    notCovered: ["Damage from before the bond", "Drywood termites and other pests", "Detached buildings and belongings", "Damage mainly from water", "Damage from a problem we wrote to them about, not fixed in 60 days"],
  },
  // Signed before repair was added, or no signed agreement on record: nothing here promises a repair.
  older: {
    say: [TREAT_AGAIN, "“The office will tell you if your bond pays for repairs.”"],
    covered: ["Subterranean termites, Formosan too", "Treating again where they are"],
    notCovered: ["Damage from before the bond", "Drywood termites and other pests"],
  },
  // A yearly agreement is not a bond: it stays treatment only.
  agreement: {
    say: [TREAT_AGAIN.replace("bond", "agreement"), "“It covers treatment. It does not pay for repairs.”"],
    covered: ["Subterranean termites, Formosan too", "Treating again where they are"],
    notCovered: ["Any repair, old or new damage", "Drywood termites and other pests"],
  },
};
// Null: no bond yet, so it explains the one we sell. Undefined: this home's bond was not read, so it promises no repair.
function explainKind(coverage) {
  if (coverage === null || coverage?.repairs) return "bond";
  return coverage?.kind === "agreement" ? "agreement" : "older";
}
const Explain = ({ coverage }) => {
  const kind = explainKind(coverage);
  const { say, covered, notCovered } = EXPLAIN[kind];
  return <>
    {coverage && <Home coverage={coverage} />}
    <SheetRows title="Say" lines={say} />
    <Names title="Covered" names={covered} />
    <Names title="Not covered" names={notCovered} />
    {kind === "older" && <RowCard title="Call the office"><OpenRow name="If they ask about repairs" /></RowCard>}
  </>;
};

const Offer = () => <>
  <RowCard title="Who"><OpenRow name="A home with our bait stations, and no bond" /></RowCard>
  <RowCard title="Choices">
    <OpenRow name="1, 5 or 10 years" note="A longer bond costs less each visit" />
    <OpenRow name="Billed with each quarterly station check" />
  </RowCard>
  <SheetRows title="Say" lines={["“The stations are there to stop termites. The bond means that if they still get in, we treat again and repair new damage, up to $1,000,000 in total.”", "“You can pick 1, 5 or 10 years. Want the office to send you the price?”"]} />
  <RowCard title="What they say">
    <OpenRow name="Yes" note="Tell the office which length. It sends the price and the agreement to sign" />
    <OpenRow name="Too expensive" note="A longer bond costs less each visit" />
    <OpenRow name="Not now" note="Write it in your note" />
  </RowCard>
  <Names title="Do not" names={["Give a price or a discount", "Say they are covered before they sign", "Call it insurance", "Say “full” or “unlimited”"]} />
</>;

const Renew = () => <>
  <RowCard title="When"><OpenRow name="The last visit before it ends" note="Yes, No and Unsure show on that visit" /></RowCard>
  <SheetRows title="Say" lines={["“Your termite bond is ending soon. Do you want to keep it?”"]} />
  <RowCard title="Save their answer">
    <OpenRow name="Yes" note="The office renews it and gives the price" />
    <OpenRow name="No" note="The office closes it. Coverage stops on the day it ends" />
    <OpenRow name="Unsure" note="The office calls them" />
  </RowCard>
  <RowCard title="If the price goes up"><OpenRow name="The office tells them 30 days before" /></RowCard>
  <RowCard title="If it runs out">
    <OpenRow name="New inspection first" note="It may need a new treatment, at today’s price" />
  </RowCard>
  <RowCard title="Yearly renewal, no bait stations"><OpenRow name="Do a termite inspection first" /></RowCard>
</>;

const Terms = () => <>
  <Names title="Ends the bond" names={["A missed payment"]} />
  <RowCard title="Can stop a claim, if it is the main cause">
    <OpenRow name="Leaks or water that are not fixed" note="We write to them first. They get 60 days to fix it" />
    <OpenRow name="Wood, mulch or debris against the house" />
    <OpenRow name="An addition or new construction" />
    <OpenRow name="Digging where we treated" />
    <OpenRow name="Another company treating the house" />
  </RowCard>
  <Names title="The customer agrees to" names={["Let us in to inspect, treat and repair", "Fix leaks and problems we point out", "Call us soon if they see termites"]} />
  <RowCard title="Selling the home">
    <OpenRow name="The bond can move to the new owner" note="We inspect again first. No fee" />
  </RowCard>
  <RowCard title="Call the office"><OpenRow name="An older bond or a yearly agreement" note="It may not pay for repairs" /><OpenRow name="A question not on this card" /></RowCard>
</>;

const BODY = { Explain, Offer, Renew, Terms };

export default function TermiteBondCard({ card }) {
  const [step, setStep] = useState("Explain");
  const Body = BODY[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body coverage={card.coverage} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
