import React, { useState } from "react";
import { ChevronDown } from "lucide-react";
import { UiSurface } from "../ui";
import { amountText, coversText, forThisGrass, isForGrass, spotMixes, spotText } from "../../lib/lawn-doses";
import { byProblem, instructionsOf, needsWettingAgent } from "../../lib/lawn-problems";
import ProductName from "./ProductName";
import YearUse from "./YearUse";
import { IfSeenRow, MUTED, RED, Row, Section, SoldRow, TankPicker, colorsFrom } from "./TreeShrubMixSheet";

// A lawn stop as orders, like the tree & shrub and pest ones: what goes on this lawn, then the rates for spots. A
// product's name opens its sheet (tick, limits, label, stock); `children` are the cards of a stop with no plan amounts.

const RIG_GAL = 110;
const SPOT_TANKS = [1, 4];
const Used = ({ product }) => <YearUse yearUse={product.yearUse} red="var(--mix-red)" muted="var(--mix-muted)" />;

function Notes({ products }) {
  const shown = (pick) => [...new Set(products.flatMap(pick).filter(Boolean))];
  return (
    <>
      {shown((product) => [product.amountNote, ...product.lawnDose.required]).map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
      {shown(({ lawnDose }) => [...(lawnDose.conditions || []), ...lawnDose.notes]).filter((text) => products.length < 2 || !text.startsWith("Tank mix with")).map((text) => <div key={text} style={MUTED}>{text}</div>)}
    </>
  );
}

function SpreadRow({ product }) {
  return (
    <Row>
      <ProductName product={product} amount={product.planned && `Spread ${amountText(product.planned)}`} />
      {product.spreader?.text && <div style={MUTED}>{product.spreader.text}</div>}
      {!product.planned && <div role="alert" style={RED}>No amount planned. Check the warnings above.</div>}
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

// A product with the label's own rate steps comes with a cup marked in ounces.
function cupOunces({ rate, rateSteps }, gallons) {
  if (!rateSteps || rateSteps.length < 3 || rate?.unit !== "oz" || !(rate.galPer1000 > 0)) return null;
  return `${Number(((rate.ratePer1000 / rate.galPer1000) * gallons).toPrecision(3))} oz`;
}

// What goes in the tank is something to add; a rate for the ground ("3 lb per 1,000 sq ft") is said as it is.
function spotAmount(dose, gallons) {
  const amount = [cupOunces(dose, gallons), spotText(dose, gallons, { bare: true })].filter(Boolean).join(" or ");
  if (!amount) return "No rate on file";
  return spotText(dose, gallons) === spotText(dose, gallons, { bare: true }) ? amount : `Add ${amount}`;
}

// The label's rates as a slider: the mix's lead product moves, the rest of the mix stays.
function RateSlider({ steps, step, onStep, name }) {
  return (
    <div style={{ margin: "8px 0" }}>
      <input type="range" min={0} max={steps.length - 1} step={1} value={step} aria-label={`${name} rate`} aria-valuetext={steps[step].label}
        onChange={(event) => onStep(Number(event.target.value))} style={{ display: "block", width: "100%", height: 44, margin: 0, accentColor: "var(--waves-ocean)" }} />
      <div aria-hidden="true" style={{ ...MUTED, display: "flex", justifyContent: "space-between" }}>
        {steps.map(({ label }, i) => <span key={label} style={i === step ? { fontWeight: 600, color: "var(--mix-text)" } : undefined}>{label}</span>)}
      </div>
    </div>
  );
}

const SUMMARY = { display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 44, fontWeight: 500, cursor: "pointer", listStyle: "none" };
const Arrow = () => <ChevronDown size={18} aria-hidden="true" className="group-open:rotate-180" />;

function Instructions({ mix }) {
  const { tech, customer } = instructionsOf(mix);
  if (!tech.length && !customer.length) return null;
  const list = (title, lines) => lines.length > 0 && (
    <div style={{ marginBottom: 8 }}>
      <div style={{ fontWeight: 500 }}>{title}</div>
      <ul style={{ margin: 0, paddingLeft: 18, listStyle: "disc" }}>{lines.map((text) => <li key={text}>{text}</li>)}</ul>
    </div>
  );
  return (
    <details style={{ fontSize: 14 }}>
      <summary className="u-focus-ring" style={SUMMARY}>Instructions<ChevronDown size={18} aria-hidden="true" /></summary>
      {list("You", tech)}
      {list("Customer", customer)}
    </details>
  );
}

// "One mix. 4 gal covers 2,000 sq ft." in one line.
function mixLine(mix, gallons) {
  const covers = [...new Set(mix.map((product) => coversText(product.lawnDose, gallons)).filter(Boolean))];
  return covers.map((text) => `${mix.length > 1 ? "One mix. " : ""}${text}.`).join(" ");
}

function SpotMix({ mix, gallons, when }) {
  const [lead, ...others] = mix;
  const steps = lead.lawnDose.rateSteps;
  const [step, setStep] = useState(() => Math.max(0, (steps || []).findIndex(({ ratePer1000 }) => ratePer1000 === lead.lawnDose.rate?.ratePer1000)));
  const dosed = steps ? [{ ...lead, lawnDose: { ...lead.lawnDose, rate: { ...lead.lawnDose.rate, ratePer1000: steps[step].ratePer1000 } } }, ...others] : mix;
  const alerts = [...new Set(mix.flatMap((product) => [product.amountNote, ...product.lawnDose.required]).filter(Boolean))];
  return (
    <div>
      {when && <div style={MUTED}>{when}</div>}
      <div style={MUTED}>{mixLine(mix, gallons)}</div>
      {dosed.map((product, i) => (
        <div key={product.id} style={{ marginTop: 6 }}>
          <ProductName product={product} amount={spotAmount(product.lawnDose, gallons)} />
          {i === 0 && steps && <RateSlider steps={steps} step={step} onStep={setStep} name={product.name} />}
          <Used product={product} />
        </div>
      ))}
      {steps?.[step].note && <div role="alert" style={RED}>{steps[step].note}</div>}
      {needsWettingAgent(mix) && <div style={MUTED}>Add Dispatch too, the wetting agent.</div>}
      {alerts.map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
      <Instructions mix={mix} />
    </div>
  );
}

// One problem: its name, and what to use once it is tapped.
function ProblemRow({ problem, mixes, gallons }) {
  const whenOf = ([{ lawnDose }]) => (mixes.length > 1 && lawnDose.reason && lawnDose.reason !== problem ? lawnDose.reason : null);
  return (
    <details className="group" style={{ padding: "2px 14px", background: "var(--mix-card)" }}>
      <summary className="u-focus-ring" style={{ ...SUMMARY, minHeight: 48 }}>{problem}<Arrow /></summary>
      <div style={{ display: "grid", gap: 16, paddingBottom: 12 }}>
        {mixes.map((mix) => <SpotMix key={mix[0].id} mix={mix} gallons={gallons} when={whenOf(mix)} />)}
      </div>
    </details>
  );
}

// `byName`: the problems as a list of names. Else the mixes stay open (the spray a one-time weed visit was booked for).
function SpotSection({ title, aside, note, mixes, others = [], protocol, byName = false }) {
  const [gallons, setGallons] = useState(SPOT_TANKS[1]);
  const byTank = mixes.flat().some(({ lawnDose }) => spotText(lawnDose, 1) !== spotText(lawnDose, 4));
  if (!mixes.length && !others.length) return null;
  return (
    <Section title={title} aside={aside} above={byTank && <TankPicker tanks={SPOT_TANKS} gallons={gallons} onPick={setGallons} />}>
      {byName
        ? byProblem(mixes).map((group) => <ProblemRow key={group.problem} {...group} gallons={gallons} />)
        : mixes.map((mix) => <Row key={mix[0].id}><SpotMix mix={mix} gallons={gallons} when={mix[0].lawnDose.reason} /></Row>)}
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

// A one-time weed visit's own spray leads the sheet (owner 2026-12-26); the rest stay "only if you see it".
const soldSpots = (spots) => ({ mix: spots.filter((product) => product.visitMix), ifSeenSpots: spots.filter((product) => !product.visitMix) });
const lawnText = (lawnGrass) => [lawnGrass?.grassLabel, lawnGrass?.lawnSqft && `${lawnGrass.lawnSqft.toLocaleString("en-US")} sq ft`].filter(Boolean).join(" · ");

export default function LawnMixSheet({ card, colors, lawn, children }) {
  if (!card.products.some((product) => product.lawnDose)) return children;
  const { skip, spray, spread, bermuda, spots, sold, added, ifSeen } = sortProducts(card);
  const { mix, ifSeenSpots } = soldSpots(spots);
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {lawn?.pending ? <p role="status">Checking the amounts…</p> : (
        <>
          <SpotSection title={card.treatmentSheet?.title} aside={lawnText(card.lawnGrass)} note={card.treatmentSheet?.note} mixes={spotMixes(mix)} />
          {spread.length > 0 && (
            <Section title="Spread" aside={spread[0].lawnDose.sqft && `${Math.round(spread[0].lawnDose.sqft).toLocaleString("en-US")} sq ft`}>
              {spread.map((product) => <SpreadRow key={product.id} product={product} />)}
            </Section>
          )}
          {sprayTanks(spray).map((tank) => <SprayTank key={`${tank.waterGal}|${tank.sqft}`} {...tank} />)}
          {spread.length + spray.length + skip.length === 0 && !card.planBlocks?.length && !card.treatmentSheet && (
            <Section title="Whole lawn"><Row>Nothing today. Look the lawn over and treat spots only.</Row></Section>
          )}
          {skip.length > 0 && (
            <Section title="Skip today">
              {skip.map((product) => <Row key={product.id}><ProductName product={product} /><Used product={product} /><div style={MUTED}>{product.lawnDose.skip}</div></Row>)}
            </Section>
          )}
          {added.length + sold.length > 0 && (
            <Section title="Added services">
              {added.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}
              {sold.map((product) => <SoldRow key={product.rowId || product.id} product={product} />)}
            </Section>
          )}
          <SpotSection byName title="Only if you see it" mixes={spotMixes(ifSeenSpots)} others={ifSeen} protocol={card.protocol} />
          <SpotSection title="Bermuda spots" mixes={bermuda.length ? [bermuda] : []} />
        </>
      )}
    </UiSurface>
  );
}
