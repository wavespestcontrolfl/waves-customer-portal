import React, { useContext, useState } from "react";
import { UiSurface } from "../ui";
import { amountText, coversText, forThisGrass, isForGrass, spotMixes, spotText } from "../../lib/lawn-doses";
import { byProblem, forFindings, instructionsOf, needsWettingAgent, preventionsIn } from "../../lib/lawn-problems";
import { ChevronDown } from "lucide-react";
import { fieldName } from "../../lib/field-names";
import { Instructions, MUTED, ProblemRow, RED, RateSlider, Row, Section, SoldRow, TankPicker, colorsFrom } from "./MixParts";
import useVisitRate, { VisitRatesContext } from "./useVisitRate";
import useYearUse from "./useYearUse";
import ProductName from "./ProductName";
import YearUse from "./YearUse";
import { mixingOrUnread } from "../../lib/quiet-notes";
import { ProductWarning, useQuiet, useStepNote } from "../ProductWarnings";
import { IfSeenRow } from "./SeenProducts";

// A lawn stop as orders, like the tree & shrub and pest ones: what goes on this lawn, then the rates for spots. A
// product's name opens its sheet (tick, limits, label, stock); `children` are the cards of a stop with no plan amounts.

const RIG_GAL = 110;
const SPOT_TANKS = [1, 4];
// `dose`: the product at the slider's strength. The card's own answer counts the program's rate, so another strength is asked for.
function Used({ product, dose = product }) {
  const { ratePer1000, unit } = dose.lawnDose.rate || {};
  const known = ratePer1000 === product.lawnDose.rate?.ratePer1000 ? product.yearUse || null : undefined;
  const yearUse = useYearUse({ visitId: useContext(VisitRatesContext), productId: product.id, rate: ratePer1000, unit, known });
  return <YearUse yearUse={yearUse} red="var(--mix-red)" muted="var(--mix-muted)" />;
}

// `required`: how the label says to use it, always shown. `stepNotes`: the picked rate's own.
function Alerts({ warnings, required = [], stepNotes = [] }) {
  const lines = [...new Set([...warnings.map(useQuiet(mixingOrUnread)), ...stepNotes.map(useStepNote()), ...required].filter(Boolean))];
  return lines.map((text) => <div key={text} role="alert" style={RED}>{text}</div>);
}

function Notes({ products }) {
  const shown = (pick) => [...new Set(products.flatMap(pick).filter(Boolean))];
  return (
    <>
      <Alerts warnings={shown((product) => [product.grassNote, product.amountNote])} required={shown(({ lawnDose }) => lawnDose.required)} />
      {shown(({ lawnDose }) => [...(lawnDose.conditions || []), ...lawnDose.notes]).filter((text) => products.length < 2 || !text.startsWith("Tank mix with")).map((text) => <div key={text} style={MUTED}>{text}</div>)}
    </>
  );
}

function SpreadRow({ product }) {
  return (
    <Row>
      <ProductName product={product} amount={product.planned && `Spread ${amountText(product.planned)}`} />
      {product.spreader && <div style={MUTED}>{dialText(product.spreader)}</div>}
      {!product.planned && <div role="alert" style={RED}>No amount planned.<ProductWarning> Check the warnings above.</ProductWarning></div>}
      <Notes products={[product]} />
    </Row>
  );
}

function SprayRow({ product, water, fills }) {
  const { amount, unit } = product.planned;
  return (
    <Row>
      <ProductName product={product} amount={`Add ${amountText({ amount: amount / fills, unit })}`} />
      {fills === 1 && water > 0 && <div style={MUTED}>In a full {RIG_GAL} gal tank: {amountText({ amount: (amount * RIG_GAL) / water, unit })}</div>}
      <Notes products={[product]} />
    </Row>
  );
}

// Products the plan sprays at the same volume over the same area share one tank, as its own mixing order has them.
function sprayTanks(products) {
  const tanks = new Map();
  for (const product of products) {
    const { waterGal, sqft } = product.lawnDose;
    const key = `${waterGal}|${sqft}`;
    tanks.set(key, { waterGal, sqft, products: [...(tanks.get(key)?.products || []), product] });
  }
  return [...tanks.values()];
}

function SprayTank({ waterGal, sqft, products }) {
  const fills = Math.max(1, Math.ceil((waterGal || 0) / RIG_GAL));
  const gallons = Math.max(0.1, Math.round((waterGal / fills) * 10) / 10);
  return (
    <Section title="Spray the lawn" aside={sqft && `${Math.round(sqft).toLocaleString("en-US")} sq ft`}>
      {waterGal > 0 && <Row><div style={{ fontWeight: 500 }}>{fills > 1 ? `Fill ${gallons} gal, ${fills} times. Same amounts each time.` : `This lawn takes ${gallons} gal of water.`}</div></Row>}
      {products.map((product) => <SprayRow key={product.id} product={product} water={waterGal} fills={fills} />)}
    </Section>
  );
}

// Celsius comes with a cup marked in ounces, so it is said in ounces; every other dry product is weighed in grams (owner 2026-12-26: one unit).
function cupOunces({ rate, rateSteps }, gallons) {
  if (!rateSteps?.[0].cup || rate?.unit !== "oz" || !(rate.galPer1000 > 0)) return null;
  return `${Number(((rate.ratePer1000 / rate.galPer1000) * gallons).toPrecision(3))} oz`;
}

// What goes in the tank is something to add; a rate for the ground ("3 lb per 1,000 sq ft") is said as it is.
function spotAmount(dose, gallons) {
  const amount = cupOunces(dose, gallons) || spotText(dose, gallons, { bare: true });
  if (!amount) return "No rate on file";
  return spotText(dose, gallons) === spotText(dose, gallons, { bare: true }) ? amount : `Add ${amount}`;
}

// A full rig in the unit this lawn's amount is said in, so a product is never grams on one line and ounces on the next.
const GRAMS_PER_OZ = 28.3495;
function fullTank(dose, gallons) {
  const { rate } = dose;
  if (/ g$/.test(spotAmount(dose, gallons)) && rate.unit === "oz") return `${Math.floor((rate.ratePer1000 / rate.galPer1000) * RIG_GAL * GRAMS_PER_OZ * 10) / 10} g`;
  return spotAmount(dose, RIG_GAL).replace("Add ", "");
}

// "One mix. 4 gal covers 2,000 sq ft." in one line.
function mixLine(mix, gallons) {
  const covers = [...new Set(mix.map((product) => coversText(product.lawnDose, gallons)).filter(Boolean))];
  return covers.map((text) => `${mix.length > 1 ? "One mix. " : ""}${text}.`).join(" ");
}

// The slider moves every product in the mix that has label rates. A surfactant goes by the water, so it stays.
const atStep = (product, step) => {
  const picked = product.lawnDose.rateSteps?.[step];
  return picked ? { ...product, lawnDose: { ...product.lawnDose, rate: { ...product.lawnDose.rate, ratePer1000: picked.ratePer1000, galPer1000: picked.galPer1000 || product.lawnDose.rate.galPer1000 } } } : product;
};

// The slider starts at the program's own rate for the mix's first product: medium for the Celsius mix (owner 2026-12-26).
const startStep = (lead) => Math.max(0, (lead?.lawnDose.rateSteps || []).findIndex(({ ratePer1000 }) => ratePer1000 === lead.lawnDose.rate?.ratePer1000));

// Each product's own rate at a step, for the finish screen.
const ratesOf = (products) => (step) => Object.fromEntries(products.filter(({ lawnDose }) => lawnDose.rateSteps?.[step]).map(({ id, lawnDose: { dry, rate, rateSteps } }) => [id, {
  label: rateSteps[step].label, amount: rateSteps[step].ratePer1000, unit: rate?.unit, per: "1000", carrier: dry ? null : rateSteps[step].galPer1000 || rate?.galPer1000,
}]));

const SPREAD_AREAS = [500, 1000];
const inPounds = ({ dry, rate }) => dry && /^lbs?$/i.test(rate?.unit || "") && rate.ratePer1000 > 0;

const dialText = ({ setting, basis, text }) => (setting ? `Dial ${setting}${/tested/.test(basis) ? "" : ". Weigh test at first use."}` : text);
// A granule goes by the area it is spread on, never by a tank.
function SpreadMix({ product, lawnSqft, when }) {
  // A bait for its own spots is never offered at the lawn's size.
  const baitOnly = /not a whole-lawn/i.test([product.line, ...(product.lawnDose.conditions || [])].join(" "));
  const areas = [...SPREAD_AREAS, !baitOnly && lawnSqft].filter(Boolean);
  const [area, setArea] = useState(areas[1]);
  const { required, rateSteps } = product.lawnDose;
  const [step, setStep] = useVisitRate({ leadId: product.id, steps: rateSteps, start: startStep(product), ratesAt: ratesOf([product]), shown: true });
  const dose = atStep(product, step);
  const { rate } = dose.lawnDose;
  return (
    <div>
      {when && <div style={MUTED}>{when}</div>}
      <TankPicker label="Area" unit="sq ft" tanks={areas} gallons={area} onPick={setArea} />
      {rateSteps?.length > 1 && <RateSlider steps={rateSteps} step={step} onStep={setStep} name={product.name} />}
      <ProductName product={product} amount={`Spread ${Math.floor((rate.ratePer1000 * area) / 10 + 1e-6) / 100} lb`} />
      {product.spreader && <div style={MUTED}>{dialText(product.spreader)}</div>}
      <Used product={product} dose={dose} />
      <Alerts warnings={[product.grassNote, product.amountNote]} stepNotes={[rateSteps?.[step]?.note]} required={required} />
      <Instructions {...instructionsOf([product])} />
    </div>
  );
}

const SpotMix = (spot) => (spot.mix.length === 1 && inPounds(spot.mix[0].lawnDose) ? <SpreadMix product={spot.mix[0]} lawnSqft={spot.lawnSqft} when={spot.when} /> : <TankMix {...spot} />);

// The rig on a whole lawn (a one-time visit): this lawn's water in equal fills, or a full tank when its size is not known.
function rigFill(mix, lawnSqft) {
  const water = Math.max(...mix.map(({ lawnDose }) => (Number(lawnSqft) / 1000) * (lawnDose.rate?.galPer1000 || 0)));
  if (!(water > 0)) return { gallons: RIG_GAL, noSize: true, text: `For a full ${RIG_GAL} gal tank.` };
  const fills = Math.ceil(water / RIG_GAL);
  const gallons = Math.max(0.1, Math.round((water / fills) * 10) / 10);
  return { gallons, once: fills === 1 && gallons < RIG_GAL, text: fills > 1 ? `Fill ${gallons} gal, ${fills} times. Same amounts each time.` : `This lawn takes ${gallons} gal of water.` };
}
const BACKPACK_ONLY = /backpack spots? only/i;

// Something the technician may add to the mix. It follows the mix's own slider and tank.
function AddOn({ product, dose, amount, full, note }) {
  return (
    <details className="group">
      <summary className="u-focus-ring" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 44, fontWeight: 500, cursor: "pointer", listStyle: "none" }}>Add-on: {fieldName(product.name)}<ChevronDown size={18} aria-hidden="true" className="group-open:rotate-180" /></summary>
      <ProductName product={product} amount={amount} />
      {full && <div style={MUTED}>In a full {RIG_GAL} gal tank: {full}</div>}
      <Used product={product} dose={dose} />
      <Alerts warnings={[product.grassNote, product.amountNote]} stepNotes={[note]} />
    </details>
  );
}

function TankMix({ mix, addOns = [], gallons: tank, when, lawnSqft }) {
  const lead = mix.find(({ lawnDose }) => lawnDose.rateSteps);
  const steps = lead?.lawnDose.rateSteps;
  const [step, setStep] = useVisitRate({ leadId: lead?.id, steps, start: startStep(lead), ratesAt: ratesOf([...mix, ...addOns]), shown: true });
  const dosed = mix.map((product) => atStep(product, step));
  const backpackOnly = tank === RIG_GAL && mix.some(({ lawnDose }) => (lawnDose.conditions || []).some((text) => BACKPACK_ONLY.test(text)));
  const rig = tank === RIG_GAL && !backpackOnly ? rigFill(dosed, lawnSqft) : null;
  const gallons = rig ? rig.gallons : Math.min(tank, SPOT_TANKS[1]);
  return (
    <div>
      {when && <div style={MUTED}>{when}</div>}
      {rig?.noSize && <div role="alert" style={RED}>No lawn size on file. Add it to get this lawn's amounts.</div>}
      <div style={MUTED}>{rig ? rig.text : mixLine(dosed, gallons)}</div>
      {steps?.length > 1 && <RateSlider steps={steps} step={step} onStep={setStep} name={lead.name} />}
      {dosed.map((product, i) => (
        <div key={product.id} style={{ marginTop: 6 }}>
          <ProductName product={product} amount={spotAmount(product.lawnDose, gallons)} />
          {rig?.once && <div style={MUTED}>In a full {RIG_GAL} gal tank: {fullTank(product.lawnDose, gallons)}</div>}
          <Alerts warnings={[product.grassNote]} />
          <Used product={mix[i]} dose={product} />
        </div>
      ))}
      {needsWettingAgent(mix) && <div style={MUTED}>Add Dispatch too, the wetting agent.</div>}
      <Alerts warnings={mix.map((product) => product.amountNote)} stepNotes={mix.map(({ lawnDose }) => lawnDose.rateSteps?.[step]?.note)} required={mix.flatMap(({ lawnDose }) => lawnDose.required)} />
      <Instructions {...instructionsOf(mix)} />
      {addOns.map((product) => {
        const dose = atStep(product, step);
        const { lawnDose } = dose;
        return <AddOn key={product.id} product={product} dose={dose} amount={spotAmount(lawnDose, gallons)} full={rig?.once && fullTank(lawnDose, gallons)} note={product.lawnDose.rateSteps?.[step]?.note} />;
      })}
    </div>
  );
}

// `byName`: the problems as a list of names. Else the mixes stay open (the spray a one-time weed visit was booked for).
function SpotSection({ title, aside, note, mixes, addOns, others = [], protocol, lawnSqft, byName = false, wholeLawn = false }) {
  const tanks = wholeLawn ? [...SPOT_TANKS, RIG_GAL] : SPOT_TANKS;
  const [gallons, setGallons] = useState(tanks[tanks.length - 1]);
  const byTank = mixes.flat().some(({ lawnDose }) => spotText(lawnDose, 1) !== spotText(lawnDose, 4));
  if (!mixes.length && !others.length) return null;
  return (
    <Section title={title} aside={aside} above={byTank && <TankPicker tanks={tanks} gallons={gallons} onPick={setGallons} />}>
      {byName
        ? byProblem(mixes).map(({ problem, mixes: list }) => (
          <ProblemRow key={problem} problem={problem}>
            {list.map((mix) => <SpotMix key={mix[0].id} lawnSqft={lawnSqft} mix={mix} gallons={gallons} when={list.length > 1 && mix[0].lawnDose.reason !== problem ? mix[0].lawnDose.reason : null} />)}
          </ProblemRow>
        ))
        : mixes.map((mix, i) => <Row key={mix[0].id}><SpotMix addOns={i ? [] : addOns} lawnSqft={lawnSqft} mix={mix} gallons={gallons} when={wholeLawn ? null : mix[0].lawnDose.reason} /></Row>)}
      {others.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={protocol} gallons={gallons} />)}
      {note && <Row>{note}</Row>}
    </Section>
  );
}

function sortProducts({ products, lawnGrass }) {
  const own = products.filter((product) => product.lawnDose).map((product) => forThisGrass(product, lawnGrass?.grassType));
  const others = products.filter((product) => !product.lawnDose);
  const skip = own.filter(({ lawnDose }) => lawnDose.skip);
  const live = own.filter((product) => !skip.includes(product));
  // A spot product has a rate and never a whole-lawn amount, ticked or not.
  const whole = live.filter((product) => !product.bermudaStep && (product.planned || !(product.conditional || product.lawnDose.rate)));
  return {
    skip,
    spray: whole.filter((product) => product.planned && !product.lawnDose.dry),
    spread: whole.filter((product) => !product.planned || product.lawnDose.dry),
    bermuda: live.filter((product) => product.bermudaStep),
    spots: live.filter((product) => !product.bermudaStep && !whole.includes(product) && isForGrass(product, lawnGrass?.grassType)),
    sold: others.filter((product) => product.governed),
    added: others.filter((product) => !product.governed && !product.conditional),
    ifSeen: others.filter((product) => !product.governed && product.conditional),
  };
}

/** The lawn's own mixes for what a photo showed, or null. */
export function LawnFor({ card, names }) {
  const found = forFindings(byProblem(spotMixes(sortProducts(card).spots)), names);
  return found.length ? found.map(({ problem, mixes }) => <SpotSection key={problem} title={`Use for ${problem.toLowerCase()}`} lawnSqft={card.lawnGrass?.lawnSqft} mixes={mixes} />) : null;
}

// A one-time weed visit's own spray leads the sheet (owner 2026-12-26); the rest stay "only if you see it".
const soldSpots = (spots) => ({ mix: spots.filter((product) => product.visitMix), addOns: spots.filter((product) => product.visitAddOn), ifSeenSpots: spots.filter((product) => !product.visitMix && !product.visitAddOn) });
const lawnText = (lawnGrass) => [lawnGrass?.grassLabel, lawnGrass?.lawnSqft && `${lawnGrass.lawnSqft.toLocaleString("en-US")} sq ft`].filter(Boolean).join(" · ");

// A grass with no lawn program: what to use on it by problem, and what stays off it.
const GrassGuide = ({ guide, grass, colors }) => (
  <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
    <Section title={`Weeds on ${grass}`}>
      {guide.use.map(({ problem, name }) => <Row key={problem}><div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}><span>{problem}</span><strong style={{ fontWeight: 500 }}>{name}</strong></div></Row>)}
      <ProductWarning><Row><div role="alert" style={RED}>Not on {grass}: {guide.avoid.join(", ")}.</div></Row></ProductWarning>
    </Section>
  </UiSurface>
);

const SpreadList = ({ spread }) => (
  <Section title="Spread" aside={spread[0].lawnDose.sqft && `${Math.round(spread[0].lawnDose.sqft).toLocaleString("en-US")} sq ft`}>
    {spread.map((product) => <SpreadRow key={product.id} product={product} />)}
  </Section>
);
const SkipToday = ({ skip }) => (
  <Section title="Skip today">
    {skip.map((product) => <Row key={product.id}><ProductName product={product} /><Used product={product} /><ProductWarning of={product.lawnDose.skip}><div style={MUTED}>{product.lawnDose.skip}</div></ProductWarning></Row>)}
  </Section>
);
const AddedServices = ({ added, sold, protocol }) => (
  <Section title="Added services">
    {added.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={protocol} />)}
    {sold.map((product) => <SoldRow key={product.rowId || product.id} product={product} />)}
  </Section>
);
const nothingToday = ({ planBlocks, treatmentSheet }, wholeLawn) => !wholeLawn.length && !planBlocks?.length && !treatmentSheet;

export default function LawnMixSheet({ card, colors, lawn, children }) {
  if (card.lawnGrass?.guide) return <><GrassGuide guide={card.lawnGrass.guide} grass={card.lawnGrass.grassLabel} colors={colors} />{card.products.length > 0 && children}</>;
  if (!card.products.some((product) => product.lawnDose)) return children;
  const { skip, spray, spread, bermuda, spots, sold, added, ifSeen } = sortProducts(card);
  const { mix, addOns, ifSeenSpots } = soldSpots(spots);
  const lawnSqft = card.lawnGrass?.lawnSqft;
  const seen = spotMixes(ifSeenSpots);
  const preventions = preventionsIn(seen);
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {lawn?.pending ? <p role="status">Checking the amounts…</p> : (
        <>
          <SpotSection wholeLawn title={card.treatmentSheet?.title} lawnSqft={lawnSqft} aside={lawnText(card.lawnGrass)} note={card.treatmentSheet?.note} mixes={spotMixes(mix)} addOns={addOns} />
          {spread.length > 0 && <SpreadList spread={spread} />}
          {sprayTanks(spray).map((tank) => <SprayTank key={`${tank.waterGal}|${tank.sqft}`} {...tank} />)}
          {nothingToday(card, [...spread, ...spray, ...skip]) && <Section title="Whole lawn"><Row>Nothing today. Look the lawn over and treat spots only.</Row></Section>}
          {skip.length > 0 && <SkipToday skip={skip} />}
          {added.length + sold.length > 0 && <AddedServices added={added} sold={sold} protocol={card.protocol} />}
          <SpotSection title="Prevention" lawnSqft={lawnSqft} mixes={preventions} />
          <SpotSection byName wholeLawn={Boolean(card.treatmentSheet)} title="Only if you see it" lawnSqft={lawnSqft} mixes={seen.filter((one) => !preventions.includes(one))} others={ifSeen} protocol={card.protocol} />
          <SpotSection title="Bermuda spots" mixes={bermuda.length ? [bermuda] : []} />
        </>
      )}
    </UiSurface>
  );
}
