import React, { useContext, useEffect, useState } from "react";
import useVisitRate, { VisitRatesContext } from "./useVisitRate";
import { visitRate, watchVisitRates } from "../../lib/visit-rates";
import { UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";
import { Instructions, MUTED, RED, RateSlider, Row, Section, SoldRow, TankPicker, colorsFrom } from "./MixParts";
import { fieldName } from "../../lib/field-names";
import { taurusForSheet } from "../../lib/taurus-yearly-limit";
import ProductName from "./ProductName";
import ProductPhoto from "../ProductPhoto";
import { Section as SlideSection, gearPicture } from "../schedule/SlideParts";
import { Slide } from "../schedule/SlideRow";
import { NotToday, SeenList, conditionOf, sentences } from "./SeenProducts";
import { ProductWarning, useRateWarning, useStepNote, useWarned } from "../ProductWarnings";

// Any other spray service (cockroaches, fleas, bed bugs, mosquitoes, wasps) as orders: what goes in the tank on one slider, then
// what is used only if needed. `children` are the cards of a stop with nothing to mix.

// Termite work goes by its work order, which names the one product to use: its cards stay cards.
const OWN_SHEET = new Set(["lawn", "tree_shrub", "termite"]);

function sortProducts(card) {
  const rows = card.products.map((product) => ({ product, rates: visitProductRates(card.protocol, product) }));
  const inTank = ({ product, rates }) => !product.governed && !product.conditional && !conditionOf(card.protocol, product) && (rates.length === 1 || rates.every(({ kind }) => kind)) && rates[0]?.tank;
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

// The amounts always say the gallons they are for: "4 gal treats 4,000 sq ft of sprayed area." (the cracks and spots sprayed, not the size of the home) when the whole mix goes out at a gallon per 1,000 sq ft.
const PER_1000 = "1 gal per 1,000 sq ft";
const coversLine = (mix, gallons) => (mix.every(({ rates }) => rates[0].volume === PER_1000) ? `${gallons} gal treats ${(gallons * 1000).toLocaleString("en-US")} sq ft of sprayed area.` : `Amounts for ${gallons} gal.`);
// How a product is let down or put out, when it is not the plain gallon per 1,000 sq ft. One tank says it once.
const instructionsOf = ({ volume, rules }, first) => sentences([...(first && volume && volume !== PER_1000 ? [volume.charAt(0).toUpperCase() + volume.slice(1)] : []), ...rules]);

// The kinds of pest a product has its own rate for: carpenter ants take more Antapex than house ants.
const kindsOf = ({ rates }) => (rates.length > 1 ? rates.map(({ kind }) => kind) : []);
// The kind a mix opens on: the one last picked on this visit, else the one the customer named, else the first.
function openingKind(kinds, kept, notes) {
  const words = JSON.stringify(notes || "").toLowerCase();
  return kinds.find((kind) => kind === kept?.kind) || kinds.find((kind) => words.includes(kind.toLowerCase().replace(/s$/, ""))) || kinds[0];
}

function Mix({ title, aside, mix, card }) {
  const [{ product, rates }] = mix;
  const tanks = [...new Set(mix.flatMap((row) => row.rates[0].tanks))].filter((size) => mix.every((row) => row.rates[0].tanks.includes(size))).sort((a, b) => a - b);
  const kinds = kindsOf(mix[0]);
  // A product with its own amounts for each tank, or each kind, is a new strength in each: it opens at the one last picked, and a new pick is kept.
  const ownAmounts = Boolean(rates[0].oneOf || kinds.length);
  const visitId = useContext(VisitRatesContext);
  const kept = visitRate(visitId, ownAmounts && product.id);
  const [gallons, setGallons] = useState(tanks.includes(kept?.tank) ? kept.tank : tanks[0]);
  const [kind, setKind] = useState(() => openingKind(kinds, kept, card.notes));
  const [moved, setMoved] = useState(false);
  // A rate picked in Diagnose, open over this sheet, is for one kind: this sheet turns to it, so both show the strength the finish records.
  useEffect(() => watchVisitRates(() => setKind((now) => visitRate(visitId, product.id)?.kind || now)), [visitId, product.id]);
  const pick = (set) => (value) => { set(value); setMoved(true); };
  const { skip, lowOnly } = taurusForSheet(card, product);
  if (skip) return <Section title={title} aside={aside}><Row><ProductName product={product} /><NotToday why={skip} /></Row></Section>;
  return (
    <Section title={title} aside={aside} above={<>
      {tanks.length > 1 && <TankPicker tanks={tanks} gallons={gallons} onPick={pick(setGallons)} label={ownAmounts ? `${title} tank size` : undefined} />}
      {kinds.length > 1 && <TankPicker tanks={kinds} gallons={kind} onPick={pick(setKind)} label="Which kind" unit="" />}
    </>}>
      <Tank key={ownAmounts ? `${gallons}|${kind}` : "mix"} mix={mix} protocol={card.protocol} gallons={gallons} kind={kind} lowOnly={lowOnly} chosen={ownAmounts && moved} />
    </Section>
  );
}

// `lowOnly`: why this home has no High this year; its rows come from the server without one.
function Tank({ mix, protocol, gallons, kind, lowOnly, chosen }) {
  const rows = mix.map(({ product }) => ({ product, rate: visitProductRates(protocol, product, gallons).find((rate) => rate.kind === kind) }));
  const slides = rows.filter(({ rate }) => rate.steps);
  // A product with a house rate sets where the slider starts; a plain range starts low.
  const [step, setStep] = useVisitRate({
    leadId: slides[0]?.product.id, steps: slides[0]?.rate.steps, shown: true, chosen,
    start: Math.max(0, ...slides.map(({ rate }) => rate.steps.findIndex(({ house }) => house))),
    ratesAt: (at) => Object.fromEntries(slides.map(({ product, rate }) => [product.id, rate.steps[at].each])),
  });
  const caution = useStepNote()(slides[0]?.rate.steps[step]?.note);
  const warned = useWarned();
  const warningOf = useRateWarning();
  return (
    <>
      <Row>
        <div style={MUTED}>{rows[0].rate.use || coversLine(mix, gallons)}</div>
        {slides.length > 0 && <RateSlider steps={slides[0].rate.steps} step={step} onStep={setStep} name={slides.map(({ product }) => product.name).join(" and ")} />}
        {caution && <div role="alert" style={RED}>{caution}</div>}
        {lowOnly && <ProductWarning><div role="status">{lowOnly}</div></ProductWarning>}
      </Row>
      {rows.map(({ product, rate }, i) => (
        <Row key={product.rowId || product.id}>
          <ProductName product={product} amount={`Add ${rate.steps ? rate.steps[step].text : rate.amounts[0].replace(/ in [\d.]+ gal$/, "")}`} />
          {rate.where && !rate.use && <div style={MUTED}>{rate.where}</div>}
          {[...new Set([...warned([product.amountNote]), warningOf(rate)].filter(Boolean))].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
          <Instructions tech={instructionsOf(rate, i === 0)} />
        </Row>
      ))}
    </>
  );
}

// Fire ant mounds lead the sheet when the customer named fire ants; else they are the last thing to look for.
const FIRE_ANT = /fire[- ]?ant/i;
const isNamed = (mix, words) => FIRE_ANT.test(mix[0].rates[0].side) && FIRE_ANT.test(words);
const namedFirst = (mixes, notes) => [...mixes].sort((a, b) => isNamed(b, JSON.stringify(notes || "")) - isNamed(a, JSON.stringify(notes || "")));

// A section's heading: its product when it is one of several for the job, the place it is for, else its number.
const titleOf = ({ product, rates: [{ side }] }, either, number) => (either ? fieldName(product.name) : side || (number ? `Mix ${number}` : "Mix"));

export default function ServiceMixSheet({ card, colors, children }) {
  const { mix, sold, others } = sortProducts({ ...card, products: card.products || [] });
  if (OWN_SHEET.has(card.serviceLine) || !mix.length) return children;
  const mixes = namedFirst(mixesOf(mix), card.notes);
  const forPest = card.protocol?.procedure?.forPest;
  // Products that do the same job: the technician uses one, so each section carries its product's name.
  const either = mixes.length > 1 && mixes.every(([{ rates }]) => rates[0].oneOf && rates[0].oneOf === mixes[0][0].rates[0].oneOf);
  const sides = forPest && mix.some(({ rates }) => rates[0].side);
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {either && <div style={{ marginBottom: 12 }}>{forPest && `They mentioned ${forPest}. `}Use one of these. Never mix them.</div>}
      {sides && <div style={{ marginBottom: 12 }}>They mentioned {forPest}. Treat only where there is activity.</div>}
      {mixes.map((rows, i) => <Mix key={rows[0].product.rowId || rows[0].product.id} title={titleOf(rows[0], either, mixes.length > 1 && i + 1)} mix={rows} card={card} />)}
      {sold.length > 0 && <Section title="Added services">{sold.map(({ product }) => <SoldRow key={product.rowId || product.id} product={product} />)}</Section>}
      {card.equipment?.length > 0 && <div style={{ marginBottom: 18 }}><SlideSection title="Equipment">{card.equipment.map((item) => <Slide key={item.key} picture={item.photo ? <ProductPhoto url={item.photo} size={96} enlarge={item.name} /> : gearPicture(item)} name={item.name} note={item.note} />)}</SlideSection></div>}
      {others.length > 0 && <Section title="Only if needed"><SeenList rows={others} protocol={card.protocol} gallons={1} pictures /></Section>}
    </UiSurface>
  );
}
