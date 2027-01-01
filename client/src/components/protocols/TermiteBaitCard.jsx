// admin-ui-standard: v1
// Termite bait stations, step by step (owner 2026-12-28): Check for a home with stations on its map, Install for a new one. The same card
// is on the visit and in the SOP library. The bait, the equipment, the pictures and what the home has (its stations, last check, bond and
// quote) come from server/services/termite-bait-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import { formatETDateOnly } from "../../lib/timezone";
import ProductPhoto from "../ProductPhoto";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.href ? undefined : name} />} />;
const Piece = ({ of: { name, photo }, ...row }) => <Item url={photo} name={name} {...row} />;
const Rows = ({ title, names }) => <RowCard title={title}>{names.map((name) => <OpenRow key={name} name={name} />)}</RowCard>;

const day = (value) => formatETDateOnly(value, { month: "long", day: "numeric", year: "numeric" });

const Holes = ({ gear }) => <>
  <Piece of={gear.station_drill} />
  <Piece of={gear.auger} note="2½ in wide" />
</>;
// The termite program's safety rules that a bait visit has: no liquid is sprayed, so nothing has to dry.
const Safety = ({ gear }) => <RowCard title="Safety">
  <Piece of={gear.gloves} />
  <Piece of={gear.safety_glasses} />
  <Item name="Long sleeves and long pants" />
  <OpenRow name="Keep people and pets away while you work" />
</RowCard>;
const Label = ({ station, labelUrl }) => <Item url={station.picture} href={labelUrl || undefined} name="Trelona label" />;

const CheckBring = ({ gear, station, cartridge, labelUrl }) => <>
  <RowCard title="Stations">
    <Piece of={gear.bait_station_key} />
    <Item url={cartridge.picture} name="Trelona cartridges" note="Spares" />
    <Item url={station.picture} name="Trelona stations" note="Spares, 2 cartridges in each" />
  </RowCard>
  <RowCard title="Tools">
    <Piece of={gear.flashlight} />
    <Item url={gear.probe.photo} name="Screwdriver" note="To probe wood" />
    <Holes gear={gear} />
  </RowCard>
  <Safety gear={gear} />
  <RowCard title="Site"><Label station={station} labelUrl={labelUrl} /></RowCard>
</>;

const COVERAGE = { bond: "Bond", agreement: "Yearly agreement" };
// The home's bond or yearly agreement. Undefined: not read, or the library, which has no home.
function coverageRow(coverage) {
  if (coverage === undefined) return null;
  if (!coverage) return <OpenRow name="Bond" value="None" />;
  const { kind, years, ends } = coverage;
  const end = `ends ${day(ends)}`;
  return <OpenRow name={COVERAGE[kind]} value={years ? `${years} ${years === 1 ? "year" : "years"}, ${end}` : `E${end.slice(1)}`} />;
}

const Look = ({ stations, lastDay, dueDay, coverage }) => <>
  {(stations !== undefined || coverage !== undefined) && <RowCard title="This home">
    {stations !== undefined && <OpenRow name="Stations" value={stations || "None on the map"} />}
    {lastDay && <OpenRow name="Last check" value={day(lastDay)} />}
    {dueDay && <OpenRow name="Check it by" value={day(dueDay)} />}
    {coverageRow(coverage)}
  </RowCard>}
  <SheetRows title="Walk around the house" lines={["Find every station on the map", "Mud tubes on the wall", "Damaged wood", "Mulch, firewood or water against the house"]} />
  <Rows title="Do not spray" names={["Crosscheck on or around a station"]} />
</>;

const NEXT_CHECK = <OpenRow name="Next check" value="60 to 90 days" />;
// A home with a bond or a yearly agreement is treated again for free. The library, or a home whose bond was not read, shows both.
const Termites = ({ coverage }) => <>
  <SheetRows title="Do this" ordered lines={["Take a photo", "Less than ⅓ of the bait eaten: put it back", "More than ⅓ eaten: put in a new cartridge", "Lock the cap gently", "Mark Activity in Complete service"]} />
  {coverage !== null && <RowCard title={coverage?.kind === "agreement" ? "Has a yearly agreement" : "Has a bond"}>
    <OpenRow name="Treat again where the termites are" note="No charge" />
    {NEXT_CHECK}
  </RowCard>}
  {!coverage && <RowCard title="No bond">
    <OpenRow name="Estimate for a treatment" />
    {NEXT_CHECK}
  </RowCard>}
  <Rows title="Do not" names={["Spray in or around the station", "Promise a guarantee or a repair"]} />
</>;
const Eaten = ({ cartridge }) => <>
  <RowCard title="More than ⅓ gone"><Item url={cartridge.picture} name="Put in a new cartridge" note="Only the one that is eaten" /></RowCard>
  <Rows title="Less than ⅓ gone" names={["Leave it in"]} />
  <SheetRows title="Then" lines={["Take a photo", "Mark Activity in Complete service"]} />
</>;
const Bad = ({ cartridge }) => <>
  <RowCard title="Change it"><Item url={cartridge.picture} name="Soft or slimy" /></RowCard>
  <RowCard title="Leave it in">
    <OpenRow name="Mold, any color" />
    <OpenRow name="A few crumbs" note="Less than ⅓" />
  </RowCard>
</>;
const OtherBrand = () => <>
  <Rows title="Do not" names={["Put Trelona bait in it"]} />
  <SheetRows title="Do this" ordered lines={["Take a photo", "Call the office"]} />
</>;
const doThis = (...lines) => () => <SheetRows title="Do this" ordered lines={lines} />;

const FINDS = {
  "Live termites": Termites,
  "Bait eaten, no termites": Eaten,
  "Bait looks bad": Bad,
  "Water in the station": doThis("Throw out soaked bait", "Dig the hole 2 to 4 in deeper so it drains, or move the station", "Put in new bait, 2 cartridges", "Moved it? Move its pin on the map"),
  "Missing, buried or broken": doThis("Buried: clear it off, then check it", "Missing or broken: put in a new station", "No gap over 20 ft", "Mark it on the map"),
  "Cannot reach it": doThis("Mark No access on the map", "Take a photo of what is in the way", "Tell the customer what to move"),
  "Another brand of station": OtherBrand,
};

const Open = ({ onFind }) => <>
  <SheetRows title="Each station" ordered lines={["Turn the key and lift off the cap", "Look at both cartridges, and move them as little as you can", "Lock the cap"]} />
  <RowCard title="What do you see?">
    <OpenRow name="Nothing eaten" note="Lock the cap" />
    {Object.keys(FINDS).map((see) => <OpenRow key={see} name={see} onOpen={() => onFind(see)} />)}
  </RowCard>
</>;

const TELL = <SheetRows title="Tell the customer" lines={["Do not open, move or cover a station", "No mulch or rock on top", "No bug spray on or near one"]} />;

const CheckFinish = () => <>
  <SheetRows title="Map" lines={["Mark each station: OK, Activity, Serviced or No access"]} />
  <SheetRows title="Photos" lines={["A station", "Anything you found"]} />
  <SheetRows title="Log" lines={["Each new cartridge and station"]} />
  <SheetRows title="Site" lines={["Every cap is locked", "Old bait: wrap it in paper, put it in the trash", "Wash your hands"]} />
  {TELL}
</>;

const InstallBring = ({ gear, station, labelUrl, quoted }) => <>
  <RowCard title="Stations">
    <Item url={station.picture} name="Trelona stations" note="2 cartridges in each" value={quoted} />
    <Piece of={gear.bait_station_key} />
  </RowCard>
  <RowCard title="Tools">
    <Holes gear={gear} />
    <Piece of={gear.tape_measure} />
    <Piece of={gear.marking_flags} />
  </RowCard>
  <Safety gear={gear} />
  <RowCard title="Site">
    <Label station={station} labelUrl={labelUrl} />
    <Piece of={gear.treatment_sticker} />
  </RowCard>
</>;

const Plan = ({ quoted }) => <>
  <RowCard title="Before you dig">
    <OpenRow name="Customer notice signed" />
    <OpenRow name="Call 811" note="Optional" />
  </RowCard>
  <RowCard title="Spacing">
    {quoted > 0 && <OpenRow name="Quoted" value={`${quoted} stations`} />}
    <OpenRow name="Between stations" value="18 to 19 ft" />
    <OpenRow name="Most allowed" value="20 ft" />
    <OpenRow name="Out from the roof edge" value="1 to 2 ft" />
    <OpenRow name="Out from the wall" value="About 2 to 4 ft" />
    <OpenRow name="Go around the outside of the pool cage and deck" />
  </RowCard>
  <Rows title="Add one within 5 ft of" names={["Termites or mud tubes", "Wood or mulch on the soil", "Damp or shady soil, or roots", "A downspout, but not where water stands"]} />
  <RowCard title="Do not put one">
    <OpenRow name="Where water collects" />
    <OpenRow name="Where rain can wash it into a pond, canal or drain" />
    <OpenRow name="In soil sprayed for termites" note="Keep 2 ft away" />
  </RowCard>
  <Rows title="Another company's stations" names={["Never put Trelona bait in them", "Put in ours"]} />
  <Rows title="Call the office" names={["Over 30 ft of concrete with no soil"]} />
</>;

const Place = () => <>
  <SheetRows title="Each station" ordered lines={["Drill a hole the size of the station", "Wet or clay soil: go 2 to 4 in deeper so it drains", "Move the loose soil away", "Push the station in, soil tight against its sides", "Step on the cap until the rim sits flat on the soil", "Lock the cap with the key"]} />
  <RowCard title="Need more than quoted?"><OpenRow name="Put them in" note="No gap over 20 ft" /></RowCard>
</>;

const InstallFinish = () => <>
  <SheetRows title="Map" lines={["One pin for each station"]} />
  <SheetRows title="Photos" lines={["Each side of the house"]} />
  <SheetRows title="Log" lines={["How many stations you put in", "Any place you could not put one, and why"]} />
  <SheetRows title="Site" lines={["Every cap is locked", "Put up the treatment sticker", "Wash your hands"]} />
  {TELL}
</>;

const JOBS = {
  Check: { Bring: CheckBring, Look, Open, Finish: CheckFinish },
  Install: { Bring: InstallBring, Plan, Place, Finish: InstallFinish },
};

export default function TermiteBaitCard({ card }) {
  // A home with no station on its map is a new one.
  const [job, setJob] = useState(card.stations === 0 ? "Install" : "Check");
  const [step, setStep] = useState("Bring");
  const [see, setSee] = useState(null);
  const go = (to) => { setSee(null); setStep(to); };
  const pick = (to) => { setJob(to); go("Bring"); };
  const steps = Object.keys(JOBS[job]);
  const next = !see && steps[steps.indexOf(step) + 1];
  const Body = see ? FINDS[see] : JOBS[job][step];
  return <>
    <Tabs value={job} onValueChange={pick} variant="section"><TabList aria-label="Job">{Object.keys(JOBS).map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Tabs value={step} onValueChange={go}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{steps.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {see && <h3 className="m-0 text-18 font-medium text-zinc-900">{see}</h3>}
    <Body {...card} onFind={setSee} />
    {see && <Button variant="ghost" density="touch" className="w-full" onClick={() => setSee(null)}>Back</Button>}
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => go(next)}>{next}</Button>}
  </>;
}
