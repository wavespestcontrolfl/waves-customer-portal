import React, { useState } from "react";
import useVisitRate from "./useVisitRate";
import { UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { Instructions, RateSlider } from "./MixParts";
import ProductName from "./ProductName";
import { MUTED, RED, Row, Section, SoldRow, TankPicker, colorsFrom } from "./TreeShrubMixSheet";
import { SeenList, conditionOf, sentences } from "./SeenProducts";

// Any other spray service (cockroaches, fleas, bed bugs, mosquitoes, wasps) as orders: what goes in the tank on one slider, then
// what is used only if needed. `children` are the cards of a stop with nothing to mix.

// Termite work goes by its work order, which names the one product to use: its cards stay cards.
const OWN_SHEET = new Set(["lawn", "tree_shrub", "termite"]);

function sortProducts(card) {
  const rows = card.products.map((product) => ({ product, rates: visitProductRates(card.protocol, product) }));
  const inTank = ({ product, rates }) => !product.governed && !product.conditional && !conditionOf(card.protocol, product) && rates.length === 1 && rates[0].tank;
  return {
    mix: rows.filter(inTank),
    sold: rows.filter(({ product }) => product.governed),
    others: rows.filter((row) => !inTank(row) && !row.product.governed),
  };
}

// Two products go in one tank only where the program says so ("Same tank as the Antapex"). Any other product is its own mix: bed bug
// Crossfire goes on the mattress, where Antapex never may.
const partnerOf = ({ rates: [{ where, rules }] }) => [where, ...rules].join(" ").match(/same tank as (?:the )?(\w+)/i)?.[1].toLowerCase();
function mixesOf(rows) {
  const holds = (row, name) => row.product.name.toLowerCase().includes(name);
  const joins = (row) => partnerOf(row) && rows.some((other) => !partnerOf(other) && holds(other, partnerOf(row)));
  const leads = rows.filter((row) => !joins(row));
  return leads.map((lead) => [lead, ...rows.filter((row) => joins(row) && leads.find((one) => holds(one, partnerOf(row))) === lead)]);
}

// The amounts always say the gallons they are for: "4 gal covers 4,000 sq ft." when the whole mix goes out at a gallon per 1,000 sq ft.
const PER_1000 = "1 gal per 1,000 sq ft";
const coversLine = (mix, gallons) => (mix.every(({ rates }) => rates[0].volume === PER_1000) ? `${gallons} gal covers ${(gallons * 1000).toLocaleString("en-US")} sq ft.` : `Amounts for ${gallons} gal.`);
// How a product is let down or put out, when it is not the plain gallon per 1,000 sq ft. One tank says it once.
const instructionsOf = ({ volume, rules }, first) => sentences([...(first && volume && volume !== PER_1000 ? [volume.charAt(0).toUpperCase() + volume.slice(1)] : []), ...rules]);

function Mix({ title, mix, protocol }) {
  const tanks = [...new Set(mix.flatMap(({ rates }) => rates[0].tanks))].filter((size) => mix.every(({ rates }) => rates[0].tanks.includes(size))).sort((a, b) => a - b);
  const [gallons, setGallons] = useState(tanks[0]);
  const rows = mix.map(({ product }) => ({ product, rate: visitProductRates(protocol, product, gallons)[0] }));
  const slides = rows.filter(({ rate }) => rate.steps);
  // A product with a house rate sets where the slider starts; a plain range starts low.
  const [step, setStep] = useVisitRate({
    leadId: slides[0]?.product.id, steps: slides[0]?.rate.steps, shown: true,
    start: Math.max(0, ...slides.map(({ rate }) => rate.steps.findIndex(({ house }) => house))),
    ratesAt: (at) => Object.fromEntries(slides.map(({ product, rate }) => [product.id, rate.steps[at].each])),
  });
  return (
    <Section title={title} above={tanks.length > 1 && <TankPicker tanks={tanks} gallons={gallons} onPick={setGallons} />}>
      <Row>
        <div style={MUTED}>{coversLine(mix, gallons)}</div>
        {slides.length > 0 && <RateSlider steps={slides[0].rate.steps} step={step} onStep={setStep} name={slides.map(({ product }) => product.name).join(" and ")} />}
      </Row>
      {rows.map(({ product, rate }, i) => (
        <Row key={product.rowId || product.id}>
          <ProductName product={product} amount={`Add ${rate.steps ? rate.steps[step].text : rate.amounts[0].replace(/ in [\d.]+ gal$/, "")}`} />
          {rate.where && <div style={MUTED}>{rate.where}</div>}
          {[...new Set([product.amountNote, rate.warning].filter(Boolean))].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
          <Instructions tech={instructionsOf(rate, i === 0)} />
        </Row>
      ))}
    </Section>
  );
}

export default function ServiceMixSheet({ card, colors, children }) {
  const { mix, sold, others } = sortProducts({ ...card, products: card.products || [] });
  if (OWN_SHEET.has(card.serviceLine) || !mix.length) return children;
  const mixes = mixesOf(mix);
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {mixes.map((rows, i) => <Mix key={rows[0].product.rowId || rows[0].product.id} title={mixes.length > 1 ? `Mix ${i + 1}` : "Mix"} mix={rows} protocol={card.protocol} />)}
      {sold.length > 0 && <Section title="Added services">{sold.map(({ product }) => <SoldRow key={product.rowId || product.id} product={product} />)}</Section>}
      {others.length > 0 && <Section title="Only if needed"><SeenList rows={others} protocol={card.protocol} gallons={1} /></Section>}
    </UiSurface>
  );
}
