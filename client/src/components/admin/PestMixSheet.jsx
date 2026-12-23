import React, { useState } from "react";
import { Button, UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { fillAmounts, pestTankPlan } from "../../lib/pest-tank-plan";
import { gallonsText, pickerFeet, tankFills } from "../../lib/pest-tanks";
import { IfSeenRow, Line, MUTED, RED, Row, Section, SoldRow, TankPicker, colorsFrom } from "./TreeShrubMixSheet";

// A general pest stop as orders, like the tree & shrub one: the Taurus tank, then the Crosscheck
// tank, and what goes in each. The full product cards (`children`) stay one tap below.

const SPOT_TANKS = [1, 4];

function fillText(gallons) {
  const fills = tankFills(gallons);
  if (fills.length === 1) return `Fill ${gallonsText(gallons)} once.`;
  const last = fills[fills.length - 1];
  const full = last === fills[0] ? fills.length : fills.length - 1;
  const times = `Fill ${gallonsText(fills[0])}${full === 1 ? "" : full === 2 ? " twice" : ` ${full} times`}`;
  return full === fills.length ? `${times}. Same amounts each time.` : `${times}, then ${gallonsText(last)}.`;
}

function TankRow({ row, product, protocol, gallons }) {
  const amounts = fillAmounts(row, gallons);
  const first = amounts[0], last = amounts[amounts.length - 1];
  const warnings = product ? [product.amountNote, ...visitProductRates(protocol, product).map((rate) => rate.warning)].filter(Boolean) : [];
  return (
    <Row>
      <Line big label={row.product} value={first} />
      <div style={{ ...MUTED, display: "flex", justifyContent: "space-between", gap: 12 }}>
        <span>{row.where}</span>
        {last !== first && <span style={{ whiteSpace: "nowrap" }}>then {last}</span>}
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

// The feet around the home chosen in place of its own. The panel holds it, so Waves AI hears it too; another stop starts clean.
export function usePickedHomeFeet(service) {
  const [pick, setPick] = useState({});
  return { picked: pick.serviceId === service?.id ? pick.feet : null, onPick: (feet) => setPick({ serviceId: service?.id, feet }) };
}

function TankStep({ title, tank, card, aside, above }) {
  return (
    <Section title={title} aside={aside} above={above}>
      <Row>
        {tank.rinseFirst && <div style={{ fontWeight: 500 }}>Rinse the tank or switch tanks.</div>}
        <div style={{ fontWeight: 500 }}>{fillText(tank.gallons)}</div>
      </Row>
      {tank.products.map((row) => (
        <TankRow key={row.product} row={row} product={card.products.find((product) => !product.addOnKey && String(product.id) === String(row.productId))} protocol={card.protocol} gallons={tank.gallons} />
      ))}
    </Section>
  );
}

export default function PestMixSheet({ card, colors, picked = null, onPick, children }) {
  const [spot, setSpot] = useState(SPOT_TANKS[0]);
  const [details, setDetails] = useState(false);
  const plan = pestTankPlan(card, picked);
  if (!plan) return children;
  const { sold, added, ifSeen } = sortProducts(card, plan);
  const mixes = ifSeen.some((product) => visitProductRates(card.protocol, product).some((rate) => rate.tank));
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {plan.tanks.map((tank, index) => (
        <TankStep
          key={tank.name}
          title={plan.tanks.length > 1 ? `${index + 1}. ${tank.name}` : tank.name}
          tank={tank}
          card={card}
          {...(index === 0 && { aside: plan.size, above: <TankPicker label="Feet around the home" unit="ft" tanks={pickerFeet(plan.homeFeet)} gallons={plan.feet} onPick={onPick} /> })}
        />
      ))}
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
