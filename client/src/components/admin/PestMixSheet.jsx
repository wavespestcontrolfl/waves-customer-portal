import React, { useEffect, useState } from "react";
import { UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { fillAmounts, pestTankPlan } from "../../lib/pest-tank-plan";
import { gallonsText, pickedFeetByStop, pickerFeet, shownFeetByStop, tankFills } from "../../lib/pest-tanks";
import useHomeFeetSave from "../../hooks/useHomeFeetSave";
import { adminFetch } from "../../utils/admin-fetch";
import { MUTED, RED, RateSlider, Row, Section, SoldRow, TankPicker, colorsFrom } from "./MixParts";
import useVisitRate from "./useVisitRate";
import ProductName from "./ProductName";
import { IfSeenRow, SeenList } from "./SeenProducts";
import { ProductWarning, useRateWarning, useStepNote, useWarned } from "../ProductWarnings";
// A general pest stop as orders, like the tree & shrub one. A product's name opens its sheet; `children` are the cards of a stop with no tank plan.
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
  const noted = useWarned()([product?.amountNote]);
  const warningOf = useRateWarning();
  const warnings = product ? [...noted, ...visitProductRates(protocol, product).map(warningOf)].filter(Boolean) : [];
  return (
    <Row>
      <ProductName product={product || { name: row.product }} amount={`Add ${first}`} />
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

const saveHomeFeet = (visitId, feet) => adminFetch(`/admin/dispatch/${visitId}/home-feet`, { method: "POST", body: JSON.stringify({ feet }) });

/** The feet picked for this stop. A size that corrects the one on file is kept for the home; the way around its pool cage never is. */
export function usePickedHomeFeet(service, save = saveHomeFeet) {
  const [, redraw] = useState();
  const { kept, keep, hasSaved } = useHomeFeetSave(service?.id, (feet) => save(service.id, feet));
  const picked = pickedFeetByStop.get(service?.id) ?? null;
  const onPick = (feet, { onFile = false, thisVisitOnly = false } = {}) => {
    // The size already on file is saved only when it puts back one saved before.
    if (!thisVisitOnly && (!onFile || hasSaved())) keep(feet);
    redraw(pickedFeetByStop.set(service?.id, feet) && {});
  };
  return { picked, onPick, kept };
}

function TankStep({ title, tank, card, aside, above }) {
  // The house mix is where the slider starts.
  const house = tank.products.find((row) => row.product === tank.lead)?.perGallon.amount;
  const leadId = tank.products.find((row) => row.product === tank.lead)?.productId;
  const [step, setStep] = useVisitRate({
    leadId, steps: tank.steps, start: Math.max(0, (tank.steps || []).findIndex(({ perGal }) => perGal === house)),
    ratesAt: (at) => ({ [leadId]: { label: tank.steps[at].label, amount: tank.steps[at].perGal, unit: "fl_oz", per: "gallon" } }),
  });
  const picked = tank.steps?.[step];
  const stepNote = useStepNote();
  const dosed = (row) => (picked && row.product === tank.lead ? { ...row, perGallon: { ...row.perGallon, amount: picked.perGal } } : row);
  return (
    <Section title={title} aside={aside} above={above}>
      <Row>
        {tank.rinseFirst && <div style={{ fontWeight: 500 }}>Rinse the tank or switch tanks.</div>}
        <div style={{ fontWeight: 500 }}>{fillText(tank.gallons)}</div>
        {tank.note && <div style={MUTED}>{tank.note}</div>}
        {tank.steps && <RateSlider steps={tank.steps} step={step} onStep={setStep} name={tank.name} />}
        {stepNote(picked?.note) && <div role="alert" style={RED}>{stepNote(picked.note)}</div>}
      </Row>
      {tank.products.map((row) => (
        <TankRow key={row.product} row={dosed(row)} product={card.products.find((product) => !product.addOnKey && String(product.id) === String(row.productId))} protocol={card.protocol} gallons={tank.gallons} />
      ))}
    </Section>
  );
}

export default function PestMixSheet({ card, colors, picked = null, onPick, kept = null, children }) {
  const [spot, setSpot] = useState(SPOT_TANKS[0]);
  const plan = pestTankPlan(card, picked);
  useEffect(() => { if (plan) shownFeetByStop.set(card.serviceId, plan.feet); });
  if (!plan) return children;
  const { sold, added, ifSeen } = sortProducts(card, plan);
  const sizeNote = plan.feet === plan.cageFeet ? "Used for this visit only." : kept;
  const sizes = (
    <>
      <TankPicker label="Feet around the home" unit="ft" tanks={pickerFeet(plan.homeFeet).filter((feet) => feet !== plan.cageFeet)} gallons={plan.feet} onPick={(feet) => onPick(feet, { onFile: plan.homeKnown && feet === plan.homeFeet })} />
      {plan.cageFeet && <TankPicker label="Pool cage" unit="ft with the pool cage" tanks={[plan.cageFeet]} gallons={plan.feet} onPick={(feet) => onPick(feet, { thisVisitOnly: true })} />}
      {sizeNote && <div role="status" style={{ ...MUTED, marginBottom: 8 }}>{sizeNote}</div>}
    </>
  );
  // A size to pick only where a product goes in more than one: Antapex is for the 1 gal sprayer alone.
  const sizesDiffer = ifSeen.some((product) => visitProductRates(card.protocol, product).some((rate) => rate.tank && rate.amounts.length > 1));
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {plan.tanks.map((tank, index) => (
        <TankStep
          key={tank.name}
          title={plan.tanks.length > 1 ? `${index + 1}. ${tank.name}` : tank.name}
          tank={tank}
          card={card}
          {...(index === 0 && { aside: plan.size, above: sizes })}
        />
      ))}
      {plan.skip.length > 0 && (
        <Section title="Skip today">
          {plan.skip.map(({ name, reason }) => <Row key={name}><ProductName product={card.products.find((product) => product.name === name) || { name }} /><ProductWarning of={reason}><div style={MUTED}>{reason}</div></ProductWarning></Row>)}
        </Section>
      )}
      {added.length + sold.length > 0 && (
        <Section title="Added services">
          {added.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}
          {sold.map((product) => <SoldRow key={product.rowId || product.id} product={product} />)}
        </Section>
      )}
      {ifSeen.length > 0 && (
        <Section title="Only if you see it" above={sizesDiffer && <TankPicker tanks={SPOT_TANKS} gallons={spot} onPick={setSpot} />}>
          <SeenList rows={ifSeen.map((product) => ({ product }))} protocol={card.protocol} gallons={spot} />
        </Section>
      )}
    </UiSurface>
  );
}
