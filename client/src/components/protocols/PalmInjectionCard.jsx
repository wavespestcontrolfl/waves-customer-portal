// admin-ui-standard: v1
// A palm injection visit, step by step (owner 2026-12-28): the test, an injection for what was found, the follow-up and lethal bronzing.
// The same card is on the visit and in the SOP library. The products, label doses, pictures and labels come from
// server/services/palm-injection-card.js.
import React, { useState } from "react";
import { Package } from "lucide-react";
import ProductPhoto from "../ProductPhoto";
import { useEquipmentSteps } from "../schedule/EquipmentSection";
import { Button, Field, Input, Tab, TabList, Tabs } from "../ui";
import SheetRows, { OpenRow, RowCard } from "./SheetRows";

const ML_PER_TSP = 4.92892;
const HAIR = 0.02; // of a quarter teaspoon
const QUARTERS = ["", "¼", "½", "¾"];
const spoons = (quarters) => `${Math.floor(quarters / 4) || ""}${QUARTERS[quarters % 4]}`;
/** A label's mL in teaspoons, to the quarter: the low end rounds up and the high end down, so neither leaves the label. One dose rounds down.
 *  A hair under a quarter is that quarter: 16 mL is 3.246 tsp, and no spoon shows the difference. */
export function teaspoons(low, high) {
  const most = Math.floor((high / ML_PER_TSP) * 4 + HAIR);
  const least = Math.min(low === high ? most : Math.ceil((low / ML_PER_TSP) * 4 - HAIR), most);
  return least === most ? `${spoons(most)} tsp` : `${spoons(least)} to ${spoons(most)} tsp`;
}
/** Batches of Arbor-OTC for the palms counted at each size, never short of what they take. */
export const otcBatches = ({ sizes, batch }, counts) => Math.max(0, Math.ceil(sizes.reduce((ml, [, dose], i) => ml + dose * Math.max(0, Math.ceil(Number(counts[i]) || 0)), 0) / batch.ml - 1e-9));

const Picture = ({ url, name }) => (url ? <ProductPhoto url={url} size={56} enlarge={name} />
  : <span className="flex h-14 w-14 shrink-0 items-center justify-center text-ink-secondary"><Package size={28} aria-hidden /></span>);
// A tap on the picture shows it large, except on a row that itself opens something.
const Item = ({ url, name, ...row }) => <OpenRow name={name} {...row} picture={<Picture url={url} name={row.href || row.onOpen ? undefined : name} />} />;

const Site = ({ pictures }) => <RowCard title="Site">
  <Item url={pictures.tape} name="Tape measure" />
  <Item url={pictures.marker} name="Marker and palm tags" />
</RowCard>;

const Safety = ({ pictures, children }) => <RowCard title="Safety">
  <Item url={pictures.gloves} name="Nitrile gloves" />
  {children}
  <Item url={pictures.glasses} name="Safety glasses" />
</RowCard>;

const TestKit = ({ title, pictures }) => <RowCard title={title}>
  <Item url={pictures.drill} name="Milwaukee drill" />
  <Item name="5/16 in bit, 10 in long" />
  <Item name="Propane torch" note="More than one palm" />
  <Item name="Water bottle" note="Cools the bit" />
  <Item name="Freezer bags" note="One a palm" />
  <Item name="Golf tees" note="Plug the holes" />
  <Item url={pictures.hammer} name="Hammer" />
  <Item name="Cooler" />
  <Item name="UF palm form" href="https://plantpath.ifas.ufl.edu/misc/media/PDC/UFPDC-Form-Sample-Submission-Palm.pdf" />
</RowCard>;

const THIN = "Christmas, areca and other thin palms";

function InjectBring({ visit, finds, pictures, steps, layer }) {
  const [opens, page] = useEquipmentSteps(steps, layer);
  const thick = finds.filter(({ gloves14 }) => gloves14).map(({ name }) => name);
  return <>
    <RowCard title="Inject">
      <Item url={pictures.injector} name="Arborjet QUIK-jet Air" note="Air tank filled" onOpen={opens("injector", "Arborjet QUIK-jet Air")} />
      {visit === 2 && <Item name="The product for what was found" note="Pick it under Mix" />}
      {visit === 4 && <Item url={finds[0].picture} name="Arbor-OTC" note="From the office. Keep it under 77°F" />}
      <Item name="Purified water" />
      <Item name="Teaspoon measure" />
      <Item name="CLEAN-jet" note="Rinse the injector after" />
    </RowCard>
    <RowCard title="Drill">
      <Item url={pictures.drill} name="Milwaukee drill" />
      <Item name="3/8 in bit and #4 plugs" />
      <Item name="9/32 in bit and #3 plugs" note={THIN} />
      <Item name="3/16 in bit" note="Palms we injected before" />
      <Item name="Plug setter" />
      <Item url={pictures.hammer} name="Hammer" />
    </RowCard>
    <Safety pictures={pictures}>
      {thick.length > 0 && <Item url={pictures.gloves14} name="14 mil nitrile gloves" note={`For ${thick.join(", ")}`} />}
      <Item name="Rubbing alcohol" note="Bit and needle, between palms. Keep it away from a torch" />
    </Safety>
    <Site pictures={pictures} />
    {page}
  </>;
}

const FOOD = <OpenRow name="Anyone eats, sells or gives away its fruit or nuts" />;
const DISEASES = <>
  <OpenRow name="Shelf on the lower trunk" note="Ganoderma" />
  <OpenRow name="Soft or bleeding trunk" note="Thielaviopsis" />
  <OpenRow name="Fusarium wilt" />
</>;

const InjectCheck = ({ visit }) => <>
  <SheetRows title="Palm" lines={visit === 4 ? ["Match the tag", "Negative test on file, or on the 3-month plan", "Measure the clear trunk"]
    : ["Match the tag", "Test or diagnosis on file, and approved", "Measure clear trunk, trunk width and canopy width"]} />
  <RowCard title="Do not inject">
    <OpenRow name="Bronzing symptoms" note="Photo and call the office. Test it alone" />
    <OpenRow name="Dead spear leaf" note="Photo and call the office" />
    {visit === 2 && DISEASES}
    {FOOD}
  </RowCard>
  <SheetRows title="People" lines={["Keep people and pets back while you inject", "Gloves, glasses, long sleeves, long pants, shoes and socks"]} />
</>;

const OtcMix = ({ otc, picture, counts, onCounts }) => {
  const batches = otcBatches(otc, counts);
  return <>
    <RowCard title="Do not use Arbor-OTC"><OpenRow name="Coconut palm" note="Not until the office confirms the label" /></RowCard>
    <section aria-label="Palms, by clear trunk">
      <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">Palms, by clear trunk</h3>
      <div className="grid grid-cols-3 gap-3">
        {otc.sizes.map(([size], i) => <Field key={size} label={size}><Input density="touch" inputMode="numeric" value={counts[i] || ""} onChange={(event) => onCounts({ ...counts, [i]: event.target.value })} /></Field>)}
      </div>
    </section>
    <RowCard>
      <OpenRow name="Very thin trunk" value="Count it one size down" />
      <OpenRow name="Very thick trunk" value="Count it one size up" />
    </RowCard>
    {batches > 0 && <RowCard title="Mix">
      <Item url={picture} name="Arbor-OTC" note={`${Math.round(batches * otc.batch.grams * 10) / 10} g`} value={`${batches} tsp`} />
      <Item name="Purified water" value={`${batches * otc.batch.waterTsp} tsp`} />
    </RowCard>}
    <RowCard title="Each palm gets">
      {otc.sizes.map(([size, ml]) => <OpenRow key={size} name={size} value={teaspoons(ml, ml)} />)}
    </RowCard>
    <SheetRows title="Order" ordered lines={["Powder in the bottle", "Add the water", "Lid on. Shake several minutes, until no powder is left"]} />
  </>;
};

const ByWidth = ({ find, width, onWidth }) => {
  const inches = Number(width) || 0;
  const band = find.widths.findLast(({ from }) => inches >= from);
  const by = find.rate ? inches : 1;
  return <>
    <Field label="Trunk width, in, 4½ ft up"><Input density="touch" inputMode="decimal" value={width} onChange={(event) => onWidth(event.target.value)} /></Field>
    {inches > 0 && <RowCard title="This palm gets">
      {band ? band.rows.map(([name, low, high]) => <OpenRow key={name} name={name} value={teaspoons(low * by, high * by)} />) : <OpenRow name="Too thin for the label" note="No injection" />}
    </RowCard>}
  </>;
};

const BySize = ({ amounts }) => <RowCard title="This palm gets">
  {amounts.map(([name, low, high, note]) => <OpenRow key={name} name={name} note={note} value={high ? teaspoons(low, high) : low} />)}
</RowCard>;

const Found = ({ find, pictures, onBack, ...card }) => <>
  <RowCard title={find.see}>
    <Item url={find.picture} name={find.name} />
    <Item url={find.gloves14 ? pictures.gloves14 : pictures.gloves} name={find.gloves14 ? "14 mil nitrile gloves" : "Nitrile gloves"} />
    {find.labelUrl && <OpenRow name="Label" href={find.labelUrl} />}
    {find.bulletin && <OpenRow name="Florida bulletin" note="Carry it with you" href={find.bulletin} />}
  </RowCard>
  <SheetRows title="Only if" lines={find.before || []} />
  {find.key === "bronzing" && <OtcMix {...card} picture={find.picture} />}
  {find.widths && <ByWidth find={find} width={card.width} onWidth={card.onWidth} />}
  {find.amounts && <BySize amounts={find.amounts} />}
  <SheetRows title="How" lines={find.how || []} />
  {find.not && <SheetRows title="Do not inject" lines={find.not} />}
  <Button variant="primary" density="touch" className="w-full" onClick={() => card.go("Inject")}>Inject</Button>
  <Button variant="ghost" density="touch" className="w-full" onClick={onBack}>Back</Button>
</>;

const Mix = ({ visit, finds, find, onFind, ...card }) => {
  if (visit === 4) return <OtcMix {...card} picture={finds[0].picture} />;
  if (find) return <Found find={find} onBack={() => onFind(null)} {...card} />;
  return <RowCard title="What was found?">
    {finds.map(({ key, see, name, picture }) => <Item key={key} url={picture} name={see} note={name} onOpen={() => onFind(key)} />)}
    <OpenRow name="No test or diagnosis" note="No injection. Call the office" />
  </RowCard>;
};

const Inject = () => <>
  <SheetRows title="New hole" ordered lines={["Drill one hole, 2 to 3 ft up: 3/8 in bit", "4 in deep, or a third of the trunk if that is less", "Tap in a #4 plug"]} />
  <RowCard><OpenRow name="Thin palm" note="Christmas, areca" value="9/32 in bit, #3 plug" /></RowCard>
  <SheetRows title="Same hole as last time" ordered lines={["Pull the old plug", "3/16 in bit: ½ in deeper", "3/8 in bit: ½ in deeper", "Tap in a new #4 plug"]} />
  <RowCard><OpenRow name="Move to a new hole" value="Every 3 to 4 treatments" /></RowCard>
  <SheetRows title="Inject" ordered lines={["Needle in the plug", "Give the whole dose. A full push is 1 tsp", "Stay with the palm until it is all in", "Needle out. The plug stays"]} />
  <RowCard title="Leaks, or will not go in"><OpenRow name="Stop. Set the plug or needle again" note="Write down how much went in, and why" /></RowCard>
  <SheetRows title="Next palm" ordered lines={["Wipe the bit and the needle with rubbing alcohol", "Let them dry"]} />
</>;

const InjectFinish = ({ visit, finds, find }) => {
  const used = visit === 4 ? finds[0] : find;
  const otc = used?.key === "bronzing";
  return <>
    <SheetRows title="Log each palm" lines={["Tag", "Amount that went in, not the amount planned", "Where the hole is, and the plug", "Minutes it took"]} />
    {used && <RowCard title="Product"><OpenRow name={used.name} note={used.epa && "EPA number"} value={used.epa} /></RowCard>}
    <SheetRows title="Tell the customer" lines={[otc ? "This protects the palm. It is not a cure or a guarantee" : "Change is slow. It takes months", "The plugs stay in the trunk", "Keep the base of the palm clear", "Leak: keep people and pets off it until it is cleaned up"]} />
    <SheetRows title="Injector" lines={["Rinse it with CLEAN-jet, then water", otc && "Arbor-OTC goes back to the office"]} />
    <RowCard title="Next injection">{otc ? <OpenRow name="In 3 months" note="For at least 2 years" /> : <OpenRow name="Only after a new check of the diagnosis" />}</RowCard>
  </>;
};

const TestBring = ({ pictures }) => <><TestKit title="Test" pictures={pictures} /><Safety pictures={pictures} /><Site pictures={pictures} /></>;
const TestCheck = () => <>
  <SheetRows title="Each palm" ordered lines={["Put a tag on it", "Photo of the whole palm and the crown", "Write the kind of palm", "Measure clear trunk, trunk width and canopy width"]} />
  <RowCard title="Do not sell an injection">
    <OpenRow name="Bronzing symptoms" note="Test it alone" />
    <OpenRow name="Dead spear leaf" />
    {DISEASES}
    <OpenRow name="Bud rot, severe decline or not sure" note="Call the office" />
    {FOOD}
    <OpenRow name="Bugs, and it is in flower" />
  </RowCard>
  <SheetRows title="Try first" lines={["Bugs: soil drench, no hole", "Yellow fronds: fix the soil feeding"]} />
</>;
const Test = () => <>
  <SheetRows title="Lethal bronzing, before the first dose" ordered lines={["Drill two holes, on opposite sides, chest height or higher", "Skip the bark and old leaf bases", "Catch 2 tablespoons of pale shavings in the bag. Do not touch them", "Label the bag: tag, kind of palm, date", "Tap a golf tee in flush"]} />
  <SheetRows title="Next palm" ordered lines={["Rinse the bit", "Flame it with the torch", "Cool it with water", "New bag. Never mix two palms"]} />
  <SheetRows title="Bad sample" lines={["Dead palm", "Wet, brown or rotten shavings"]} />
</>;
const TestFinish = () => <>
  <SheetRows title="Send it" lines={["Keep it cold. Never freeze it", "Ship within 24 hours, overnight with tracking", "Not on a Friday", "Fill in the UF form, outside the sample bag"]} />
  <RowCard title="Lab fee, on the invoice"><OpenRow name="One palm" value="$60" /><OpenRow name="Up to 10 palms, one result" value="$100" /></RowCard>
  <SheetRows title="Tell the customer" lines={["Results take about a week", "No injection until the test is negative", "Injections are priced per palm, apart from Tree & Shrub"]} />
</>;

const FollowBring = ({ pictures }) => <><Site pictures={pictures} /><TestKit title="Test, if a palm has new symptoms" pictures={pictures} /><Safety pictures={pictures} /></>;
const FollowCheck = () => <>
  <SheetRows title="Each tagged palm" lines={["Spear: tug it, it should hold", "Canopy: better, same or worse", "Hole and plug: dry, plug in place", "Any new stress"]} />
  <SheetRows title="Photos" lines={["Same angles as the first visit"]} />
  <SheetRows title="New bronzing symptoms" lines={["Stop injecting that palm", "Test it alone", "Remove it only if its own test is positive"]} />
</>;
const FollowFinish = () => <>
  <SheetRows title="Log" lines={["What changed on each palm", "Next due date"]} />
  <SheetRows title="Tell the customer" lines={["Change is slow. It takes months", "The plugs stay in the trunk"]} />
  <RowCard title="Next injection"><OpenRow name="Lethal bronzing plan" value="Every 3 months" /><OpenRow name="Anything else" note="Only after a new check of the diagnosis" /></RowCard>
</>;

const INJECT = { Bring: InjectBring, Check: InjectCheck, Mix, Inject, Finish: InjectFinish };
const VISITS = { 1: { Bring: TestBring, Check: TestCheck, Test, Finish: TestFinish }, 2: INJECT, 3: { Bring: FollowBring, Check: FollowCheck, Finish: FollowFinish }, 4: INJECT };

export default function PalmInjectionCard({ card, layer }) {
  const [step, setStep] = useState("Bring");
  // What was found, the trunk's width and the palms counted stay while the technician goes back and forth.
  const [found, setFound] = useState(null);
  const [width, setWidth] = useState("");
  const [counts, setCounts] = useState({});
  const pick = (key) => { setFound(key); setWidth(""); };
  const steps = card.parts;
  const Body = VISITS[card.visit][step];
  // On visit 2 what was found picks the next step.
  const next = !(card.visit === 2 && step === "Mix") && steps[steps.indexOf(step) + 1];
  return <>
    <Tabs value={step} onValueChange={setStep}><TabList aria-label="Steps" className="flex justify-between sm:justify-center sm:gap-8">{steps.map((each) => <Tab key={each} value={each}>{each}</Tab>)}</TabList></Tabs>
    <Body {...card} find={card.finds.find(({ key }) => key === found)} onFind={pick} width={width} onWidth={setWidth} counts={counts} onCounts={setCounts} go={setStep} layer={layer} />
    {next && <Button variant="primary" density="touch" className="w-full" onClick={() => setStep(next)}>{next}</Button>}
  </>;
}
