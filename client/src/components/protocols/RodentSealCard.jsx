// admin-ui-standard: v1
// Sealing a home against rats, step by step: Bring, Check, Seal, Traps and Finish. The same card is on the visit and in the SOP library. The
// equipment, what the estimate sold and the trap steps come from server/services/rodent-seal-card.js. The ten places are the estimate's own
// (EstimateToolViewV2.jsx). What the technician says about each stays on this phone, as a half-done Complete service sheet does.
import React, { useState } from "react";
import { completionDraftKey } from "../../lib/completion-drafts";
import PhotoViewer from "../PhotoViewer";
import ProductPhoto from "../ProductPhoto";
import { Button, Tab, TabList, Tabs } from "../ui";
import SheetRows, { EitherRow, OpenRow, RowCard } from "./SheetRows";

const FILES = import.meta.glob("../../assets/rodent-seal/*.webp", { eager: true, import: "default" });
const shot = (file) => FILES[`../../assets/rodent-seal/${file}.webp`];

const SEALED = "Sealed", NO_GAP = "No gap", NO_REACH = "Cannot reach", OFFICE = "Sent to office";
const MESH = ["hardware_cloth", "hex_screws", "fender_washers", "concrete_screws"];
const METAL = ["hardware_cloth", "sheet_metal", "hex_screws", "fender_washers", "seal_washers", "concrete_screws"];
const PLACES = [
  // A bird box: the estimate prices the cover by itself (bird-box-prices.js). A soffit may come down for it (owner 2027-01-01).
  { name: "Bird box, where rooflines meet", id: "roofline", office: ["Tile, metal or flat roof", "Soft wood"], how: [
    "Lets air in: wire mesh, never a solid cover",
    "Cut steel 4 in wider and taller than the gap",
    "Gloves and glasses on. Fold 1 in under, file the edges",
    "Soffit comes out whole: steel goes behind it, then the soffit back up",
    "Screw to solid wood or block, never thin trim or shingles",
    "Seal the edges. Leave drain gaps open",
  ], use: [...METAL, "tin_snips", "wall_sealant", "metal_sealant"] },
  { name: "Soffit gaps", id: "soffit", how: ["Look where the soffit meets the fascia and the wall", "Close it with wire mesh or sheet metal", "Screw it down, then seal the edges"], use: [...METAL, "wall_sealant", "metal_sealant"] },
  { name: "Eave gaps", id: "eave", how: ["Tile roof: fill with mortar", "Other roofs: screw down wire mesh, then seal the edges"], use: ["mortar", ...MESH, "wall_sealant"] },
  { name: "Plumbing vent pipes", id: "ventpipe", how: ["Seal around the pipe", "Never cover the opening"], use: ["metal_sealant"] },
  { name: "Gable and ridge vents", id: "gable", more: { file: "ridge-gap", name: "Ridge vent gap" }, how: ["Screw wire mesh over it", "Leave it open to air"], use: MESH },
  { name: "Dryer, bath and kitchen vents", id: "dryer", more: { file: "bath-gap", name: "Bath vent gap" }, how: ["Seal around the vent", "Check that the cover opens and closes", "Never put mesh on a dryer vent"], use: ["wall_sealant"] },
  { name: "AC lines and wall holes", id: "ac", how: ["Pack the gap with wire mesh", "Seal over it"], use: ["hardware_cloth", "wall_sealant"] },
  { name: "Garage door corners", id: "garage", how: ["Close the corner with wire mesh or sheet metal", "Check the weather seal along the bottom"], use: METAL },
  // Spark screens need openings of 3/8 to 1/2 in, so our 1/4 in mesh never goes on a flue (residential code, fireplace chapter). A gas flue
  // keeps an open space around it, so nothing we carry closes that either.
  { name: "Chimney or flue", id: "chimney", how: ["Seal nothing. Call the office", "Never fill around it or put mesh on it: fire, smoke and gas"], photo: "Photo", answers: [NO_GAP, NO_REACH, OFFICE], use: [] },
  { name: "Other pipe and wire holes", id: "pipe", how: ["Dry spot inside: steel wool, then seal over it", "Outside: wire mesh, then seal over it"], use: ["steel_wool", "hardware_cloth", "wall_sealant"] },
];

const NOTES = { hex_screws: "Wood and metal", fender_washers: "On wire mesh", seal_washers: "On metal covers", concrete_screws: "Block and stucco. Drill first", wall_sealant: "Stucco, block and concrete", metal_sealant: "Never on concrete", steel_wool: "Dry spots inside only" };
const Piece = ({ gear, of }) => <OpenRow name={gear[of].name} note={NOTES[of]} picture={<ProductPhoto url={gear[of].photo} size={56} enlarge={gear[of].name} />} />;
const Pieces = ({ title, gear, keys }) => <RowCard title={title}>{keys.map((key) => <Piece key={key} gear={gear} of={key} />)}</RowCard>;

const Bring = ({ gear }) => <>
  <Pieces title="To seal" gear={gear} keys={["hardware_cloth", "sheet_metal", "steel_wool", "wall_sealant", "metal_sealant", "mortar"]} />
  <Pieces title="To fasten" gear={gear} keys={["hex_screws", "fender_washers", "seal_washers", "concrete_screws"]} />
  <RowCard title="Tools">
    <EitherRow title="Light" tools={["headlamp", "flashlight"].map((key) => ({ key, ...gear[key] }))} />
    {["impact_driver", "nut_driver", "station_drill", "caulk_gun", "tin_snips", "tape_measure", "ladder"].map((key) => <Piece key={key} gear={gear} of={key} />)}
  </RowCard>
  <Pieces title="Safety" gear={gear} keys={["gloves", "safety_glasses"]} />
</>;

const Check = ({ whole, guaranteeMonths, safety }) => <>
  {whole !== null && <RowCard title="This job">
    <OpenRow name="Seal" value={whole ? "Whole home" : "Spots"} />
    {guaranteeMonths > 0 && <OpenRow name="Guarantee" value={`${guaranteeMonths} months`} />}
  </RowCard>}
  <SheetRows title="Do not seal, call the office" lines={["Bats", "Any other live animal in the gap"]} />
  <SheetRows title="Stay safe" lines={safety} />
  <RowCard title="What fits through">
    <OpenRow name="Rat" value="Over ½ in" />
    <OpenRow name="Mouse" value="Over ¼ in" />
  </RowCard>
  <SheetRows title="Walk around the house" lines={["Start at the roof and work down", "Number each gap", "Photo of each gap before you seal it"]} />
</>;

function Shot({ file, name, label }) {
  const [open, setOpen] = useState(false);
  return <li className="min-w-0">
    <button type="button" aria-label={`Enlarge picture of ${name}`} className="u-focus-ring block w-full cursor-zoom-in border-0 bg-transparent p-0 text-left text-16 font-medium text-zinc-900" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); }}>
      <img src={shot(file)} alt="" className="block aspect-square w-full rounded-md object-cover" />
      <span className="mt-1 block">{label}</span>
    </button>
    {open && <PhotoViewer src={shot(file)} alt={name} onClose={() => setOpen(false)} />}
  </li>;
}

const Place = ({ gear, place: { name, id, more, office = [], how, photo = "Photo after", answers = [SEALED, NO_GAP, NO_REACH, OFFICE], use }, onSay, onBack }) => <>
  <section aria-label={name}>
    <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">{name}</h3>
    <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0">
      <Shot file={`${id}-gap`} name={`${name}, gap`} label="Gap" />
      {shot(`${id}-sealed`) && <Shot file={`${id}-sealed`} name={`${name}, sealed`} label="Sealed" />}
      {more && <Shot file={more.file} name={more.name} label={more.name} />}
    </ul>
  </section>
  <SheetRows title="Call the office first" lines={office} />
  <SheetRows title="Gap: do this" ordered lines={[...how, photo]} />
  {use.length > 0 && <Pieces title="Use" gear={gear} keys={use} />}
  <RowCard title="What did you do?">
    {answers.map((say) => <OpenRow key={say} name={say} onOpen={() => onSay(say)} />)}
  </RowCard>
  <Button variant="ghost" density="touch" className="w-full" onClick={onBack}>Back</Button>
</>;

const Said = ({ said }) => ([NO_REACH, OFFICE].includes(said) ? <span className="text-alert-fg">{said}</span> : said);
const Seal = ({ said, onOpen }) => <>
  <RowCard title="Every place">
    {PLACES.map(({ name, id }) => <OpenRow key={name} picture={<ProductPhoto url={shot(`${id}-gap`)} size={56} />} name={name} value={said[id] && <Said said={said[id]} />} onOpen={() => onOpen(id)} />)}
  </RowCard>
  <SheetRows title="Every gap" lines={["Fold cut mesh edges under", "Foam only behind mesh or sheet metal, never alone", "No chicken wire"]} />
</>;

const tellCustomer = ({ whole, guaranteeMonths }) => [
  guaranteeMonths > 0 && "The guarantee covers what we sealed",
  guaranteeMonths > 0 && "A new hole is not covered",
  whole === false && "We sealed only these spots. Rats can still get in somewhere else",
  "Keep branches 3 ft from the roof",
  "Call us if you hear or smell anything",
];

function Finish({ card, said }) {
  const placesSaid = (what) => PLACES.filter(({ id }) => said[id] === what).map(({ name }) => name);
  const missed = placesSaid(NO_REACH), sent = placesSaid(OFFICE);
  return <>
    <SheetRows title="Not checked yet" lines={card.whole === false ? [] : placesSaid(undefined)} />
    <SheetRows title={SEALED} lines={placesSaid(SEALED)} />
    <SheetRows title={NO_REACH} lines={missed} />
    <SheetRows title={OFFICE} lines={sent} />
    <SheetRows title="Before you leave" lines={[...(missed.length + sent.length > 0 ? ["Call the office: trapping must continue", "Do not call the home sealed", "Say in your note what is still open"] : []), ...card.leaving]} />
    <SheetRows title="Tell the customer" lines={tellCustomer(card)} />
  </>;
}

// The visit's answers on this phone. The key ends as a sheet's draft does, so useSheetDraft.js clears it after two days.
const answersKey = (visitId) => completionDraftKey(visitId, "sheet_seal");
function readAnswers(visitId) {
  try { return (visitId && JSON.parse(localStorage.getItem(answersKey(visitId)))?.answers) || {}; } catch { return {}; }
}
function keepAnswers(visitId, answers) {
  try { if (visitId) localStorage.setItem(answersKey(visitId), JSON.stringify({ savedAt: Date.now(), answers })); } catch { /* no storage: they last while the card is open */ }
}

const STEPS = ["Bring", "Check", "Seal", "Traps", "Finish"];

export default function RodentSealCard({ card }) {
  const [step, setStep] = useState("Bring");
  const [open, setOpen] = useState(null);
  const [said, setSaid] = useState(() => readAnswers(card.visitId));
  const place = step === "Seal" && PLACES.find(({ id }) => id === open);
  const next = !place && STEPS[STEPS.indexOf(step) + 1];
  const say = (what) => {
    const answers = { ...said, [open]: what };
    setSaid(answers);
    keepAnswers(card.visitId, answers);
    setOpen(null);
  };
  return <>
    <Tabs value={step} onValueChange={(to) => { setOpen(null); setStep(to); }}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{STEPS.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    {step === "Bring" && <Bring gear={card.gear} />}
    {step === "Check" && <Check {...card} />}
    {step === "Seal" && !place && <Seal said={said} onOpen={setOpen} />}
    {place && <Place gear={card.gear} place={place} onSay={say} onBack={() => setOpen(null)} />}
    {step === "Traps" && <SheetRows title="After the last seal" lines={card.traps} />}
    {step === "Finish" && <Finish card={card} said={said} />}
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
