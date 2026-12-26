import React, { useState } from "react";
import { UiSurface } from "../ui";
import { amountText, coversText, forThisGrass, isForGrass, spotMixes, spotText } from "../../lib/lawn-doses";
import ProductName from "./ProductName";
import YearUse from "./YearUse";
import { IfSeenRow, Line, MUTED, RED, Row, Section, SoldRow, TankPicker, colorsFrom } from "./TreeShrubMixSheet";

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
      {shown(({ lawnDose }) => [...(lawnDose.conditions || []), ...lawnDose.notes]).filter((text) => products.length < 2 || !text.startsWith("Tank mix with")).map((text) => <div key={text}>{text}</div>)}
    </>
  );
}

function SpreadRow({ product }) {
  return (
    <Row>
      <Line big product={product} value={product.planned ? amountText(product.planned) : ""} />
      {product.spreader?.text && <div>{product.spreader.text}</div>}
      {!product.planned && <div role="alert" style={RED}>No amount planned. Check the warnings above.</div>}
      <Notes products={[product]} />
    </Row>
  );
}

function SprayRow({ product, water, fills }) {
  const { amount, unit } = product.planned;
  return (
    <Row>
      <Line big product={product} value={amountText({ amount: amount / fills, unit })} />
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

function SpotRow({ mix, gallons }) {
  const { reason } = mix[0].lawnDose;
  const covers = [...new Set(mix.map((product) => coversText(product.lawnDose, gallons)).filter(Boolean))];
  // The amounts leave the tank out, so it is said once, right above them.
  const byTank = mix.some(({ lawnDose }) => spotText(lawnDose, gallons) !== spotText(lawnDose, gallons, { bare: true }));
  return (
    <Row>
      {reason && <div style={{ fontWeight: 500 }}>{reason}</div>}
      {byTank && <div>{mix.length > 1 ? "One mix" : "Amount"} in {gallons} gal</div>}
      {mix.map((product) => (
        <React.Fragment key={product.id}>
          <Line product={product} value={spotText(product.lawnDose, gallons, { bare: true }) || "No rate on file"} />
          <Used product={product} />
        </React.Fragment>
      ))}
      {covers.map((text) => <div key={text}>{text}</div>)}
      <Notes products={mix} />
    </Row>
  );
}

function SpotSection({ title, aside, note, mixes, others = [], protocol }) {
  const [gallons, setGallons] = useState(SPOT_TANKS[1]);
  const byTank = mixes.flat().some(({ lawnDose }) => spotText(lawnDose, 1) !== spotText(lawnDose, 4));
  if (!mixes.length && !others.length) return null;
  return (
    <Section title={title} aside={aside} above={byTank && <TankPicker tanks={SPOT_TANKS} gallons={gallons} onPick={setGallons} />}>
      {mixes.map((mix) => <SpotRow key={mix[0].id} mix={mix} gallons={gallons} />)}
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
function soldSpots(spots, sheet) {
  const mix = sheet?.title ? spots.filter((product) => !product.conditional) : [];
  return { mix, ifSeenSpots: spots.filter((product) => !mix.includes(product)) };
}
const lawnText = (lawnGrass) => [lawnGrass?.grassLabel, lawnGrass?.lawnSqft && `${lawnGrass.lawnSqft.toLocaleString("en-US")} sq ft`].filter(Boolean).join(" · ");

export default function LawnMixSheet({ card, colors, lawn, children }) {
  if (!card.products.some((product) => product.lawnDose)) return children;
  const { skip, spray, spread, bermuda, spots, sold, added, ifSeen } = sortProducts(card);
  const { mix, ifSeenSpots } = soldSpots(spots, card.treatmentSheet);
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
          <SpotSection title="Only if you see it" mixes={spotMixes(ifSeenSpots)} others={ifSeen} protocol={card.protocol} />
          <SpotSection title="Bermuda spots" mixes={bermuda.length ? [bermuda] : []} />
        </>
      )}
    </UiSurface>
  );
}
