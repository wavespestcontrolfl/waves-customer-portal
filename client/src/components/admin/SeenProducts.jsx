import React from "react";
import { ProductWarning, useRateWarning, useStepNote, useWarned } from "../ProductWarnings";
import { Instructions, Line, MUTED, ProblemRow, RED, RateSlider, Row, Section, amountText, doseLines, neverLines, poundsBeside } from "./MixParts";
import ProductName from "./ProductName";
import useVisitRate from "./useVisitRate";
import { fieldName } from "../../lib/field-names";
import { taurusForSheet } from "../../lib/taurus-yearly-limit";
import { visitRate } from "../../lib/visit-rates";
import { visitProductRates } from "../../lib/visit-product-rates";

// The products a visit uses only when something is seen or needed, each with its amount, warnings and instructions.

const stepText = ({ steps, size }, step) => `${steps[step].text} in ${size} gal`;

// One place a product goes: its amount, on a slider where the label gives a range.
function RateLines({ rate, name, productId, lines, where }) {
  const [step, setStep] = useVisitRate({ leadId: productId, steps: rate.steps, start: 0, ratesAt: (at) => ({ [productId]: rate.steps[at].each }) });
  return (
    <div>
      {where && <div style={{ ...MUTED, marginTop: 6 }}>{where}</div>}
      {rate.steps
        ? <><RateSlider steps={rate.steps} step={step} onStep={setStep} name={name} /><Line label="" value={`Add ${stepText(rate, step)}`} /></>
        : lines.map((line) => <Line key={line.label + line.value} label={line.label} value={line.value} />)}
    </div>
  );
}

// "2 to 4 tsp per gal. Repeat at 14 to 21 days." reads as one instruction for each sentence.
export const sentences = (texts) => [...new Set(texts.flatMap((text) => text.split(/(?<=[.;])\s+(?=[A-Z])/)).map((text) => text.replace(/[.;]$/, "")))];

// `dose`: what the tree & shrub plan worked out for all the beds here, in place of the label's rate for beds.
function linesOf(rate, dose) {
  const lines = (rate.dose && !rate.tank ? [rate.dose] : rate.amounts).flatMap(doseLines);
  if (!(dose?.lb > 0)) return lines;
  return [{ label: "All the beds", value: [amountText(dose), poundsBeside(dose)].filter(Boolean).join(" · ") }, ...lines.filter((line) => !/^beds\b/i.test(line.label))];
}
// The one amount that goes beside the name, with the gallons it is for: the slider's, or the only line when it says no place.
function amountBeside(rate, lines, step) {
  if (rate.steps) return stepText(rate, step);
  return lines.length === 1 && !lines[0].label ? lines[0].value : null;
}

/** A product with no amount at this home today, and why. */
export const NotToday = ({ why }) => <ProductWarning of={why} instead={<div style={MUTED}>Not in today's mix.</div>}><div role="alert" style={RED}>{why}</div></ProductWarning>;

function SeenProduct({ product, dose, protocol, gallons, condition }) {
  const rates = visitProductRates(protocol, product, gallons);
  const warned = useWarned();
  const warningOf = useRateWarning();
  const never = rates.flatMap((rate) => neverLines(rate.detail)); // how the label says to mix it, always shown
  const warnings = [...warned([product.amountNote]), ...rates.map(warningOf), ...never].filter(Boolean);
  const rules = sentences(rates.flatMap((rate) => rate.rules)).filter((text) => !warnings.some((warning) => warning.includes(text)));
  // One amount with no place of its own goes beside the name, like every other product's.
  const only = rates.length === 1 ? rates[0] : null;
  const [step, setStep] = useVisitRate({ leadId: product.id, steps: only?.steps, start: 0, ratesAt: (at) => ({ [product.id]: only.steps[at].each }) });
  const beside = only && amountBeside(only, linesOf(only, dose), step);
  const caution = useStepNote()(only?.steps?.[step]?.note); // when High may be used
  return (
    <div>
      {only?.steps && <RateSlider steps={only.steps} step={step} onStep={setStep} name={product.name} />}
      <ProductName product={product} amount={beside && (only.tank ? `Add ${beside}` : beside)} />
      {!condition && product.line && <div style={MUTED}>{product.line}</div>}
      {!beside && rates.map((rate, i) => <RateLines key={i} rate={rate} name={product.name} productId={product.id} lines={linesOf(rate, dose)} where={rates.length > 1 ? rate.where : null} />)}
      {[...new Set([caution, ...warnings].filter(Boolean))].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
      <Instructions tech={rules} />
    </div>
  );
}

export const conditionOf = (protocol, product) => {
  const conditions = new Set(visitProductRates(protocol, product).map((rate) => rate.condition));
  return conditions.size === 1 ? [...conditions][0] : null;
};

/** A product that stays open: another service's own work on this stop. */
export function IfSeenRow({ product, protocol, ...rest }) {
  const condition = conditionOf(protocol, product);
  return <Row>{condition && <div style={{ fontWeight: 500 }}>{condition}</div>}<SeenProduct product={product} protocol={protocol} condition={condition} {...rest} /></Row>;
}

const COMMON = /^(with|from|only|when|plant|shrub|tree|lea|leaf|insect|pest|visit|activ|heav|treat|this|that|seen|optional|(?:for|the|and|not|bug)$)/;
// The names a photo gives and the program's own words, spelled one way: "cockroach" is "roach".
const wordsIn = (text) => (text || "").toLowerCase().replace(/cockroach/g, "roach").replace(/bed bug/g, "bedbug").match(/[a-z]{3,}/g)?.map((word) => word.replace(/(?:ies|y|s)$/, "")).filter((word) => !COMMON.test(word)) || [];
/** The visit's own products for what a photo showed, each in the tank picked on the visit, or null. On a visit booked for that pest, its standing products are for it too. */
export function SeenFor({ card, names }) {
  const seen = new Set(names.flatMap(wordsIn));
  const isFor = (text) => wordsIn(text).some((word) => seen.has(word));
  const bookedForIt = [card.strip?.program, card.protocol?.procedure?.forPest].some(isFor);
  const treats = (condition) => (condition && condition !== "Optional" ? isFor(condition) : bookedForIt);
  const rows = card.products.filter((product) => !product.addOnKey && treats(conditionOf(card.protocol, product)));
  if (!rows.length) return null;
  // Products that do the same job: the technician uses one.
  const either = rows.filter((product) => visitProductRates(card.protocol, product).some(({ oneOf, mixedWith }) => oneOf && !mixedWith)).length > 1;
  return <Section title="Use">{either && <Row>Use one of these. Never mix them.</Row>}{rows.map((product) => {
    const { skip } = taurusForSheet(card, product);
    if (skip) return <Row key={product.rowId || product.id}><ProductName product={product} /><NotToday why={skip} /></Row>;
    return <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} gallons={visitRate(card.serviceId, product.id)?.tank || 1} />;
  })}</Section>;
}

/** What to use only if it is seen: the problems by name, each with every product for it. */
export function SeenList({ rows, protocol, gallons }) {
  const groups = new Map();
  for (const row of rows) {
    const said = conditionOf(protocol, row.product);
    const condition = said === "Optional" ? null : said;
    const problem = condition || fieldName(row.product.name);
    groups.set(problem, [...(groups.get(problem) || []), { ...row, condition }]);
  }
  return [...groups].map(([problem, list]) => (
    <ProblemRow key={problem} problem={problem}>
      {list.map((row) => <SeenProduct key={row.product.rowId || row.product.id} {...row} protocol={protocol} gallons={gallons} />)}
    </ProblemRow>
  ));
}
