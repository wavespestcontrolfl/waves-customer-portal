import React, { useState } from "react";
import useVisitRate from "./useVisitRate";
import { UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { Instructions, RateSlider } from "./MixParts";
import ProductName from "./ProductName";
import { MUTED, RED, Row, Section, SeenList, SoldRow, TankPicker, colorsFrom, conditionOf, sentences } from "./TreeShrubMixSheet";

// Any other spray service (cockroaches, fleas, bed bugs, mosquitoes, wasps) as orders: what goes in the tank on one slider, then
// what is used only if needed. `children` are the cards of a stop with nothing to mix.

const OWN_SHEET = new Set(["lawn", "tree_shrub"]);

function sortProducts(card) {
  const rows = card.products.map((product) => ({ product, rates: visitProductRates(card.protocol, product) }));
  const inTank = ({ product, rates }) => !product.governed && !product.conditional && !conditionOf(card.protocol, product) && rates.length === 1 && rates[0].tank;
  return {
    mix: rows.filter(inTank),
    sold: rows.filter(({ product }) => product.governed),
    others: rows.filter((row) => !inTank(row) && !row.product.governed),
  };
}

// "4 gal covers 4,000 sq ft." when the whole mix goes out at a gallon per 1,000 sq ft.
const coversLine = (mix, gallons) => (mix.every(({ rates }) => /^1 gal per 1,000 sq ft/.test(rates[0].volume || "")) ? `${gallons} gal covers ${(gallons * 1000).toLocaleString("en-US")} sq ft.` : null);

function Mix({ mix, protocol, gallons }) {
  const rows = mix.map(({ product }) => ({ product, rate: visitProductRates(protocol, product, gallons)[0] }));
  const slides = rows.filter(({ rate }) => rate.steps);
  // A product with a house rate sets where the slider starts; a plain range starts low.
  const [step, setStep] = useVisitRate({
    leadId: slides[0]?.product.id, steps: slides[0]?.rate.steps, shown: true,
    start: Math.max(0, ...slides.map(({ rate }) => rate.steps.findIndex(({ house }) => house))),
    ratesAt: (at) => Object.fromEntries(slides.map(({ product, rate }) => [product.id, rate.steps[at].each])),
  });
  const covers = coversLine(mix, gallons);
  return (
    <>
      {(covers || slides.length > 0) && (
        <Row>
          {covers && <div style={MUTED}>{covers}</div>}
          {slides.length > 0 && <RateSlider steps={slides[0].rate.steps} step={step} onStep={setStep} name={slides.map(({ product }) => product.name).join(" and ")} />}
        </Row>
      )}
      {rows.map(({ product, rate }) => (
        <Row key={product.rowId || product.id}>
          <ProductName product={product} amount={`Add ${rate.steps ? rate.steps[step].text : rate.amounts[0].replace(/ in [\d.]+ gal$/, "")}`} />
          {rate.where && <div style={MUTED}>{rate.where}</div>}
          {[...new Set([product.amountNote, rate.warning].filter(Boolean))].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
          <Instructions tech={sentences(rate.rules)} />
        </Row>
      ))}
    </>
  );
}

export default function ServiceMixSheet({ card, colors, children }) {
  const { mix, sold, others } = sortProducts({ ...card, products: card.products || [] });
  const tanks = [...new Set(mix.flatMap(({ rates }) => rates[0].tanks))].filter((size) => mix.every(({ rates }) => rates[0].tanks.includes(size))).sort((a, b) => a - b);
  const [picked, setPicked] = useState(null);
  if (OWN_SHEET.has(card.serviceLine) || !tanks.length) return children;
  const gallons = tanks.includes(picked) ? picked : tanks[0];
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      <Section title="Mix" above={tanks.length > 1 && <TankPicker tanks={tanks} gallons={gallons} onPick={setPicked} />}>
        <Mix mix={mix} protocol={card.protocol} gallons={gallons} />
      </Section>
      {sold.length > 0 && <Section title="Added services">{sold.map(({ product }) => <SoldRow key={product.rowId || product.id} product={product} />)}</Section>}
      {others.length > 0 && <Section title="Only if needed"><SeenList rows={others} protocol={card.protocol} gallons={gallons} /></Section>}
    </UiSurface>
  );
}
