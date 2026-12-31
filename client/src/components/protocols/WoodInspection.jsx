// admin-ui-standard: v1
// What the WDO card and the termite inspection card share: the equipment, the walk through the home, and how a piece of equipment is drawn.
// How far to go, and the sizes, are from the industry's "Baseline practices for performing 13645 WDO inspections" (2006).
import React from "react";
import { Package } from "lucide-react";
import ProductPhoto from "../ProductPhoto";
import SheetRows, { EitherRow, OpenRow, RowCard } from "./SheetRows";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
export const Piece = ({ of: { name, photo }, note }) => <OpenRow name={name} note={note} picture={<Picture url={photo} name={name} />} />;
export const Names = ({ title, names }) => <RowCard title={title}>{names.map((name) => <OpenRow key={name} name={name} />)}</RowCard>;

/** What both inspections bring. The flashlight or the Milwaukee light: either one does. No tape measure or safety glasses (owner 2026-12-30). */
export const Equipment = ({ gear }) => (
  <RowCard title="Inspect">
    <EitherRow title="Light" tools={["flashlight", "headlamp"].map((key) => ({ key, ...gear[key] }))} />
    <Piece of={gear.screwdriver} note="To probe" />
    <Piece of={gear.ladder} note="Attic" />
    <Piece of={gear.gloves} />
  </RowCard>
);

export const Inspect = () => <>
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
