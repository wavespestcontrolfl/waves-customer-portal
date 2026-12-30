// admin-ui-standard: v1
// A termite inspection that is not for a home sale, step by step: Bring, Check, Inspect, Identify and Finish. One card for the paid
// inspection and the WaveGuard yearly check (owner 2026-12-30), on the visit and in the SOP library. The equipment comes from
// server/services/termite-inspection-card.js. How far to go, and the sizes, are from the industry's "Baseline practices for performing
// 13645 WDO inspections" (2006).
import React, { useState } from "react";
import { Package } from "lucide-react";
import ProductPhoto from "../ProductPhoto";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
const Piece = ({ of: { name, photo }, note }) => <OpenRow name={name} note={note} picture={<Picture url={photo} name={name} />} />;
const Names = ({ title, names }) => <RowCard title={title}>{names.map((name) => <OpenRow key={name} name={name} />)}</RowCard>;

const Bring = ({ gear }) => <>
  <RowCard title="Inspect">
    <Piece of={gear.flashlight} />
    <Piece of={gear.headlamp} note="Attic, crawlspace" />
    <Piece of={gear.screwdriver} note="To probe" />
    <Piece of={gear.ladder} note="Attic" />
    <Piece of={gear.tape_measure} note="Shows size in close-up photos" />
    <Piece of={gear.gloves} />
    <Piece of={gear.safety_glasses} note="Attic, crawlspace" />
  </RowCard>
  <RowCard title="Paper"><Piece of={gear.wdo_notice} /></RowCard>
</>;

const Check = () => <>
  <SheetRows title="Ask" lines={["What did you see, where and when?", "Did you keep any bugs or wings, or take a photo?", "Any termite treatment, bond or bait stations?", "Any roof or plumbing leaks?", "Can we get into the attic?"]} />
  <RowCard title="Call the office before you inspect"><OpenRow name="The home is being sold or refinanced" note="That is a WDO inspection" /></RowCard>
</>;

const Inspect = () => <>
  <SheetRows title="How" lines={["Look first. Probe or tap only where you see signs", "Open access panels. Do not move furniture or damage anything", "Blocked, locked, too hot or not safe: photo, place and reason. Then do the rest"]} />
  <RowCard title="Big enough to go in">
    <OpenRow name="Attic opening" note="20 by 20 in, no more than 8 ft up, nothing in the way" />
    <OpenRow name="Through the trusses" note="48 in high, 22 in wide" />
    <OpenRow name="Crawlspace opening" note="16 in high, 24 in wide" />
    <OpenRow name="Under the joists" note="24 in" />
    <OpenRow name="Smaller, or not safe" note="Look in with the light, and write down what you could not see" />
  </RowCard>
  <SheetRows title="Outside, clockwise, up to 10 ft" lines={["Foundation, slab edge and cracks", "Where an addition, patio, pool deck or lanai meets the home", "Stucco, mulch or wood touching soil", "Windows, doors, fascia and soffits", "Attached decks, and fences where they touch the home", "Pipes and wires through the wall", "Old drill holes and bait stations"]} />
  <SheetRows title="Garage" lines={["Bottom of the door frames", "Slab edge and shared walls", "Around the water heater", "Electrical panel: old treatment stickers"]} />
  <SheetRows title="Inside, every room and closet" lines={["Window tracks and spider webs: wings", "Under sinks, around tubs and toilets", "Baseboards, floors and door frames", "Ceilings: stains and small holes"]} />
  <SheetRows title="Attic" lines={["Trusses and roof wood", "Around roof pipes and old repairs", "AC platform and drain line", "Top of the insulation: pellets and wings"]} />
  <SheetRows title="Crawlspace" lines={["Piers and posts: mud tubes", "Beams, joists and subfloor", "Under the kitchen and bathrooms"]} />
</>;

const Identify = () => <>
  <RowCard title="Termites">
    <OpenRow name="Subterranean" note="Mud tubes, thin dirt in the wood. Formosan can nest up high, with no tubes at the ground" />
    <OpenRow name="Drywood" note="Six-sided pellets, small kick-out holes. Pellet color does not tell you how old they are" />
    <OpenRow name="Termite with wings" note="Straight antennae, thick waist, four wings the same length" />
  </RowCard>
  <RowCard title="Not termites">
    <OpenRow name="Ant with wings" note="Bent antennae, thin waist, front wings longer" />
    <OpenRow name="Carpenter ants" note="Smooth tunnels, sawdust with ant parts in it" />
    <OpenRow name="Powderpost beetles" note="Small round holes, fine powder" />
    <OpenRow name="Wood rot" note="Brown wood that breaks in cubes, or pale stringy wood" />
  </RowCard>
  <RowCard title="Which one">
    <OpenRow name="Live termites" note="You saw them alive" />
    <OpenRow name="Old damage" note="Eaten wood, tubes, pellets or wings, and nothing alive" />
    <OpenRow name="No termites" />
  </RowCard>
  <Names title="Call the office now" names={["Damage in framing", "Not sure what it is"]} />
</>;

const Finish = ({ gear }) => <>
  <SheetRows title="Photos" lines={["Outside: the slab edge or a wall", "Inside: garage wall, plumbing or attic", "Each sign: the room, then close up with the tape measure", "Each blocked area"]} />
  <RowCard title="Notice">
    <Piece of={gear.wdo_notice} note="On the electrical panel" />
    <OpenRow name="Fill in" note="WDO inspection date and the address. Leave the treatment lines blank" />
  </RowCard>
  <SheetRows title="Say in your note" lines={["Live termites, old damage or no termites", "Which termites, and where", "Checked everywhere, or what you could not check and why"]} />
  <RowCard title="Termites found">
    <OpenRow name="Get for the quote" note="Feet around the home, how much is concrete, photos and access" />
    <OpenRow name="The office checks and sends it" note="Bait stations, trenching, foam or Bora-Care" />
  </RowCard>
  <SheetRows title="Tell the customer" lines={["It covers what we could see and reach", "It is not a WDO report for a home sale"]} />
  <Names title="Do not promise" names={["Any guarantee or warranty"]} />
</>;

const BODY = { Bring, Check, Inspect, Identify, Finish };

export default function TermiteInspectionCard({ card }) {
  const [step, setStep] = useState("Bring");
  const Body = BODY[step];
  const next = card.parts[card.parts.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{card.parts.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body gear={card.gear} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
