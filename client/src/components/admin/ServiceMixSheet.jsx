import React, { useContext, useState } from "react";
import useVisitRate, { VisitRatesContext } from "./useVisitRate";
import { visitRate } from "../../lib/visit-rates";
import { UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { Instructions, RateSlider } from "./MixParts";
import { fieldName } from "../../lib/field-names";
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
// Crossfire goes on the mattress, where Antapex never may. `mixedWith` names it outright: the surfactant goes with Crosscheck only.
const partnerOf = ({ rates: [{ where, rules, mixedWith }] }) => mixedWith?.toLowerCase() || [where, ...rules].join(" ").match(/same tank as (?:the )?(\w+)/i)?.[1].toLowerCase();
function mixesOf(rows) {
  const holds = (row, name) => [row.product.name, row.rates[0].product].some((one) => one?.toLowerCase().includes(name));
  const joins = (row) => partnerOf(row) && rows.some((other) => !partnerOf(other) && holds(other, partnerOf(row)));
  const leads = rows.filter((row) => !joins(row));
  return leads.map((lead) => [lead, ...rows.filter((row) => joins(row) && leads.find((one) => holds(one, partnerOf(row))) === lead)]);
}

// The amounts always say the gallons they are for: "4 gal covers 4,000 sq ft." when the whole mix goes out at a gallon per 1,000 sq ft.
const PER_1000 = "1 gal per 1,000 sq ft";
const coversLine = (mix, gallons) => (mix.every(({ rates }) => rates[0].volume === PER_1000) ? `${gallons} gal covers ${(gallons * 1000).toLocaleString("en-US")} sq ft.` : `Amounts for ${gallons} gal.`);
// How a product is let down or put out, when it is not the plain gallon per 1,000 sq ft. One tank says it once.
const instructionsOf = ({ volume, rules }, first) => sentences([...(first && volume && volume !== PER_1000 ? [volume.charAt(0).toUpperCase() + volume.slice(1)] : []), ...rules]);

function Mix({ title, aside, mix, protocol }) {
  const tanks = [...new Set(mix.flatMap(({ rates }) => rates[0].tanks))].filter((size) => mix.every(({ rates }) => rates[0].tanks.includes(size))).sort((a, b) => a - b);
  // A product with its own amounts for each tank is a new strength in each: it opens at the tank last picked, and a new pick is kept.
  const perTank = !!mix[0].rates[0].oneOf;
  const kept = visitRate(useContext(VisitRatesContext), perTank && mix[0].product.id)?.tank;
  const [gallons, setGallons] = useState(tanks.includes(kept) ? kept : tanks[0]);
  const [moved, setMoved] = useState(false);
  return (
    <Section title={title} aside={aside} above={tanks.length > 1 && <TankPicker tanks={tanks} gallons={gallons} onPick={(size) => { setGallons(size); setMoved(true); }} label={perTank ? `${title} tank size` : undefined} />}>
      <Tank key={perTank ? gallons : "mix"} mix={mix} protocol={protocol} gallons={gallons} chosen={perTank && moved} />
    </Section>
  );
}

function Tank({ mix, protocol, gallons, chosen }) {
  const rows = mix.map(({ product }) => ({ product, rate: visitProductRates(protocol, product, gallons)[0] }));
  const slides = rows.filter(({ rate }) => rate.steps);
  // A product with a house rate sets where the slider starts; a plain range starts low.
  const [step, setStep] = useVisitRate({
    leadId: slides[0]?.product.id, steps: slides[0]?.rate.steps, shown: true, chosen,
    start: Math.max(0, ...slides.map(({ rate }) => rate.steps.findIndex(({ house }) => house))),
    ratesAt: (at) => Object.fromEntries(slides.map(({ product, rate }) => [product.id, rate.steps[at].each])),
  });
  const caution = slides[0]?.rate.steps[step]?.note;
  return (
    <>
      <Row>
        <div style={MUTED}>{rows[0].rate.use || coversLine(mix, gallons)}</div>
        {slides.length > 0 && <RateSlider steps={slides[0].rate.steps} step={step} onStep={setStep} name={slides.map(({ product }) => product.name).join(" and ")} />}
        {caution && <div role="alert" style={RED}>{caution}</div>}
      </Row>
      {rows.map(({ product, rate }, i) => (
        <Row key={product.rowId || product.id}>
          <ProductName product={product} amount={`Add ${rate.steps ? rate.steps[step].text : rate.amounts[0].replace(/ in [\d.]+ gal$/, "")}`} />
          {rate.where && !rate.use && <div style={MUTED}>{rate.where}</div>}
          {[...new Set([product.amountNote, rate.warning].filter(Boolean))].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
          <Instructions tech={instructionsOf(rate, i === 0)} />
        </Row>
      ))}
    </>
  );
}

export default function ServiceMixSheet({ card, colors, children }) {
  const { mix, sold, others } = sortProducts({ ...card, products: card.products || [] });
  if (OWN_SHEET.has(card.serviceLine) || !mix.length) return children;
  const mixes = mixesOf(mix);
  const forPest = card.protocol?.procedure?.forPest;
  // Products that do the same job: the technician uses one, so each section carries its product's name.
  const either = mixes.length > 1 && mixes.every(([{ rates }]) => rates[0].oneOf && rates[0].oneOf === mixes[0][0].rates[0].oneOf);
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {either && <div style={{ marginBottom: 12 }}>{forPest && `They mentioned ${forPest}. `}Use one of these. Never mix them.</div>}
      {mixes.map((rows, i) => <Mix key={rows[0].product.rowId || rows[0].product.id} title={either ? fieldName(rows[0].product.name) : mixes.length > 1 ? `Mix ${i + 1}` : "Mix"} aside={!either && i === 0 && forPest ? `They mentioned ${forPest}` : undefined} mix={rows} protocol={card.protocol} />)}
      {sold.length > 0 && <Section title="Added services">{sold.map(({ product }) => <SoldRow key={product.rowId || product.id} product={product} />)}</Section>}
      {others.length > 0 && <Section title="Only if needed"><SeenList rows={others} protocol={card.protocol} gallons={1} /></Section>}
    </UiSurface>
  );
}
