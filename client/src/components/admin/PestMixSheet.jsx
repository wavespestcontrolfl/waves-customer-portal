import React, { useState } from "react";
import { Button, UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { PEST_TANK_TIERS } from "../../lib/fast-complete-dosage";
import { fillAmounts, pestTankPlan, tankFills } from "../../lib/pest-tank-plan";
import { IfSeenRow, Line, MUTED, RED, Row, Section, SoldRow, TankPicker, colorsFrom } from "./TreeShrubMixSheet";

// A general pest stop as orders, like the tree & shrub one: the tank this home takes and what goes in it. The full
// product cards (`children`) stay one tap below.

const SPOT_TANKS = [1, 4];

function fillText(gallons) {
  const [first, second] = tankFills(gallons);
  if (!second) return `Fill ${first} gal once.`;
  return first === second ? `Fill ${first} gal twice. Same amounts each time.` : `Fill ${first} gal, then ${second} gal.`;
}

function TankRow({ row, product, protocol, gallons }) {
  const [first, second] = fillAmounts(row, gallons);
  const warnings = product ? [product.amountNote, ...visitProductRates(protocol, product).map((rate) => rate.warning)].filter(Boolean) : [];
  return (
    <Row>
      <Line big label={row.product} value={first} />
      <div style={{ ...MUTED, display: "flex", justifyContent: "space-between", gap: 12 }}>
        <span>{row.where}</span>
        {second && second !== first && <span style={{ whiteSpace: "nowrap" }}>then {second}</span>}
      </div>
      {[...new Set(warnings)].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
    </Row>
  );
}

function sortProducts(card, plan) {
  const inTank = (product) => !product.addOnKey && plan.productIds.includes(String(product.id));
  // An added service can use a tank product at its own rate: that stays listed under the added service.
  const byAddOn = (product) => (card.protocol.addons || []).some(({ procedure }) => (procedure?.mixRates || procedure?.fieldGuide?.mixRates || []).some((row) => String(row.productId) === String(product.id)));
  const rest = card.products.filter((product) => !product.governed && (!inTank(product) || byAddOn(product)));
  const isAdded = (product) => inTank(product) || (product.service && !product.conditional);
  return { sold: card.products.filter((product) => product.governed), added: rest.filter(isAdded), ifSeen: rest.filter((product) => !isAdded(product)) };
}

// The tank chosen in place of the home's own. The panel holds it, so Waves AI hears it too; another stop starts clean.
export function usePickedTank(service) {
  const [pick, setPick] = useState({});
  return { picked: pick.serviceId === service?.id ? pick.gallons : null, onPick: (gallons) => setPick({ serviceId: service?.id, gallons }) };
}

export default function PestMixSheet({ card, colors, picked = null, onPick, children }) {
  const [spot, setSpot] = useState(SPOT_TANKS[0]);
  const [details, setDetails] = useState(false);
  const plan = pestTankPlan(card);
  if (!plan) return children;
  const gallons = picked ?? plan.gallons;
  const { sold, added, ifSeen } = sortProducts(card, plan);
  const mixes = ifSeen.some((product) => visitProductRates(card.protocol, product).some((rate) => rate.tank));
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      <Section title="Outside tank" aside={plan.size} above={<TankPicker tanks={PEST_TANK_TIERS.map((tier) => tier.gal)} gallons={gallons} onPick={onPick} />}>
        <Row><div style={{ fontWeight: 500 }}>{fillText(gallons)}</div></Row>
        {plan.products.map((row) => (
          <TankRow key={row.product} row={row} product={card.products.find((product) => !product.addOnKey && String(product.id) === String(row.productId))} protocol={card.protocol} gallons={gallons} />
        ))}
      </Section>
      {plan.skip.length > 0 && (
        <Section title="Skip today">
          {plan.skip.map(({ name, reason }) => <Row key={name}><div style={{ fontWeight: 500 }}>{name}</div><div style={MUTED}>{reason}</div></Row>)}
        </Section>
      )}
      {added.length + sold.length > 0 && (
        <Section title="Added services">
          {added.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}
          {sold.map((product) => <SoldRow key={product.rowId || product.id} product={product} />)}
        </Section>
      )}
      {ifSeen.length > 0 && (
        <Section title="Only if you see it" above={mixes && <TankPicker tanks={SPOT_TANKS} gallons={spot} onPick={setSpot} />}>
          {ifSeen.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} gallons={spot} />)}
        </Section>
      )}
      <Button variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? "Hide details" : "Limits, labels, stock and other mixes"}</Button>
      {details && children}
    </UiSurface>
  );
}
