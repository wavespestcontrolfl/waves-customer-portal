import React, { useState } from "react";
import { Button, Input, UiSurface } from "../ui";
import { Instructions, ProblemRow, RateSlider } from "./MixParts";
import useVisitRate from "./useVisitRate";
import ProductName from "./ProductName";
import { fieldName } from "../../lib/field-names";
import { visitProductRates } from "../../lib/visit-product-rates";

// A tree & shrub stop as orders, not rates (owner 2026-12-22: "a tech doesn't have to think. He just does"). The server
// works out every amount (tree-shrub-dose-plan.js). A product's name opens its sheet; `children` are the cards of a stop with no plan.

const SCOOP_MAX_LB = 10; // past this the bag is quicker
// The panel's `colors`, which hold when Today opens it outside the admin shell, where the shell's tokens do not exist.
export const colorsFrom = (colors) => ({ "--mix-text": colors.text, "--mix-muted": colors.muted, "--mix-card": colors.card, "--mix-border": colors.border, "--mix-red": `var(--waves-ring-alert, var(--status-red, ${colors.red}))` });
export const MUTED = { fontSize: 14, color: "var(--mix-muted)" };
export const RED = { fontSize: 14, color: "var(--mix-red)", marginTop: 4 };

const countText = (n) => `${Math.floor(n) || ""}${n % 1 ? "½" : ""}`;
const scoopText = (n) => `${countText(n)} scoop${n > 1 ? "s" : ""}`;
const inScoops = ({ lb, scoops }) => scoops > 0 && lb <= SCOOP_MAX_LB;

// A place and its amount on one line; an amount too long for it takes the next line whole.
export function Line({ label, value }) {
  return (
    <div data-line style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: "4px 12px", marginTop: 4 }}>
      <span>{label}</span>
      <span style={{ fontWeight: 600, textAlign: "right", marginLeft: "auto" }}>{value}</span>
    </div>
  );
}

export function Section({ title, aside, above, children }) {
  return (
    <section style={{ marginBottom: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
        <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>{title}</h3>
        {aside && <span style={MUTED}>{aside}</span>}
      </div>
      {above}
      <div style={{ border: "1px solid var(--mix-border)", borderRadius: 14, overflow: "hidden", display: "grid", gap: 1, background: "var(--mix-border)" }}>{children}</div>
    </section>
  );
}

export const Row = ({ children }) => <div style={{ padding: "12px 14px", background: "var(--mix-card)" }}>{children}</div>;

const amountText = (dose) => (inScoops(dose) ? scoopText(dose.scoops) : `${dose.lb} lb`);
const poundsBeside = (dose) => (inScoops(dose) ? `${dose.lb} lb` : null);

function PalmLines({ plan }) {
  return plan.palmSizes.filter((size) => !plan.palms || plan.palms[size.key]).map((size) => (
    <Line key={size.key} label={plan.palms ? `${plan.palms[size.key]} ${size.label.toLowerCase()}` : `${size.label}, ${size.hint}`} value={`${scoopText(size.lb)} each`} />
  ));
}

function PutDownRow({ product, dose, plan }) {
  const palms = dose.basis === "palms";
  return (
    <Row>
      <ProductName product={product} amount={dose.lb ? `Spread ${amountText(dose)}` : null} />
      <div style={{ ...MUTED, display: "flex", justifyContent: "space-between", gap: 12 }}>
        <span>{palms ? "Spread under the whole canopy, not at the trunk. Under 8 ft wide: half a small." : "Spread over all the beds, then water in."}</span>
        <span style={{ whiteSpace: "nowrap" }}>{poundsBeside(dose)}</span>
      </div>
      {palms && <PalmLines plan={plan} />}
      {!palms && !dose.lb && <div style={MUTED}>Set the bed size below to get the amount.</div>}
    </Row>
  );
}

// "Small shrubs: 2 oz each. Beds: up to 2 oz per 100 sq ft." reads as one line for each place.
const doseLines = (text) => text.split(/(?<=\.)\s+(?=[A-Z])/).map((part) => {
  const [, label, value] = part.match(/^([^:(]{1,60}): (.+?)\.?$/) || [null, "", part.replace(/\.$/, "")];
  return { label, value };
});
const neverLines = (text) => (text || "").split(/(?<=\.)\s+(?=[A-Z])/).filter((part) => /\b(never|not for)\b/i.test(part));

// One place a product goes: its amount, on a slider where the label gives a range.
function RateLines({ rate, name, productId, lines, where }) {
  const [step, setStep] = useVisitRate({ leadId: productId, steps: rate.steps, start: 0, ratesAt: (at) => ({ [productId]: rate.steps[at].each }) });
  return (
    <div>
      {where && <div style={{ ...MUTED, marginTop: 6 }}>{where}</div>}
      {rate.steps
        ? <><RateSlider steps={rate.steps} step={step} onStep={setStep} name={name} /><Line label="" value={`Add ${rate.steps[step].text}`} /></>
        : lines.map((line) => <Line key={line.label + line.value} label={line.label} value={line.value} />)}
    </div>
  );
}

// "2 to 4 tsp per gal. Repeat at 14 to 21 days." reads as one instruction for each sentence.
export const sentences = (texts) => [...new Set(texts.flatMap((text) => text.split(/(?<=[.;])\s+(?=[A-Z])/)).map((text) => text.replace(/[.;]$/, "")))];

const linesOf = (rate, inPounds) => (rate.dose && !rate.tank ? [rate.dose] : rate.amounts).flatMap(doseLines).filter((line) => !(inPounds && /^beds\b/i.test(line.label)));
// The one amount that goes beside the name: the slider's, or the only line when it says no place.
function amountBeside({ steps }, lines, step, gallons) {
  if (steps) return steps[step].text;
  return lines.length === 1 && !lines[0].label ? lines[0].value.replace(gallons ? / in \d+ gal$/ : /$^/, "") : null;
}

function SeenProduct({ product, dose, protocol, gallons, condition }) {
  const inPounds = dose?.lb > 0;
  const rates = visitProductRates(protocol, product, gallons);
  const warnings = [product.amountNote, ...rates.flatMap((rate) => [rate.warning, ...neverLines(rate.detail)])].filter(Boolean);
  const rules = sentences(rates.flatMap((rate) => rate.rules)).filter((text) => !warnings.some((warning) => warning.includes(text)));
  // One amount with no place of its own goes beside the name, like every other product's.
  const only = rates.length === 1 && !inPounds ? rates[0] : null;
  const [step, setStep] = useVisitRate({ leadId: product.id, steps: only?.steps, start: 0, ratesAt: (at) => ({ [product.id]: only.steps[at].each }) });
  const beside = only && amountBeside(only, linesOf(only), step, gallons);
  return (
    <div>
      {only?.steps && <RateSlider steps={only.steps} step={step} onStep={setStep} name={product.name} />}
      <ProductName product={product} amount={beside && (only.tank ? `Add ${beside}` : beside)} />
      {!condition && product.line && <div style={MUTED}>{product.line}</div>}
      {inPounds && <Line label="All the beds" value={[amountText(dose), poundsBeside(dose)].filter(Boolean).join(" · ")} />}
      {!beside && rates.map((rate, i) => <RateLines key={i} rate={rate} name={product.name} productId={product.id} lines={linesOf(rate, inPounds)} where={rates.length > 1 ? rate.where : null} />)}
      {[...new Set(warnings)].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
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
/** The visit's own products for what a photo showed, or null. On a visit booked for that pest, its standing products are for it too. */
export function SeenFor({ card, names }) {
  const seen = new Set(names.flatMap(wordsIn));
  const isFor = (text) => wordsIn(text).some((word) => seen.has(word));
  const bookedForIt = isFor(card.strip?.program);
  const treats = (condition) => (condition && condition !== "Optional" ? isFor(condition) : bookedForIt);
  const rows = card.products.filter((product) => !product.addOnKey && treats(conditionOf(card.protocol, product)));
  if (!rows.length) return null;
  return <Section title="Use">{rows.map((product) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} gallons={1} />)}</Section>;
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

function CountField({ label, hint, value, onChange }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginTop: 8 }}>
      <span>{label}<span style={{ ...MUTED, display: "block" }}>{hint}</span></span>
      <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Button variant="ghost" aria-label={`One less ${label.toLowerCase()} palm`} disabled={!value} onClick={() => onChange(value - 1)}>−</Button>
        <span aria-label={`${label} palms`} style={{ minWidth: 28, fontWeight: 600, textAlign: "center" }}>{value}</span>
        <Button variant="ghost" aria-label={`One more ${label.toLowerCase()} palm`} onClick={() => onChange(value + 1)}>+</Button>
      </span>
    </div>
  );
}

function sizesText({ beds, palms, palmsOnFile, palmSizes }) {
  const bedText = beds.sqft ? `Beds ${beds.confirmed ? "" : "about "}${beds.sqft.toLocaleString("en-US")} sq ft` : beds.confirmed ? "No beds" : "Bed size not set";
  const counted = palms && palmSizes.filter((size) => palms[size.key]).map((size) => `${palms[size.key]} ${size.label.toLowerCase()}`).join(", ");
  const palmText = palms ? (counted ? `Palms: ${counted}` : "No palms") : palmsOnFile ? `${palmsOnFile} palms on file, sizes not set` : "Palms not set";
  return `${bedText} · ${palmText}`;
}

// Asked once for an address: the answers save on the property.
function PropertySizes({ plan, serviceId, request, onSaved }) {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (body) => {
    setBusy(true);
    setError("");
    try {
      await request(`/admin/schedule/${serviceId}/property-areas/tree-shrub-sizes`, { method: "PUT", body: JSON.stringify(body) });
      setForm(null);
      onSaved?.();
    } catch (err) {
      setError(err?.message || "Could not save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const open = () => setForm({ beds: String(plan.beds.sqft ?? ""), palms: plan.palms || Object.fromEntries(plan.palmSizes.map((size) => [size.key, 0])) });
  return (
    <Section title="This property">
      <Row>
        {form ? (
          <>
            <label>Beds, sq ft<Input inputMode="numeric" value={form.beds} onChange={(e) => setForm({ ...form, beds: e.target.value.replace(/\D/g, "").slice(0, 6) })} /></label>
            {plan.palmSizes.map((size) => (
              <CountField key={size.key} label={size.label} hint={size.hint} value={form.palms[size.key]} onChange={(n) => setForm({ ...form, palms: { ...form.palms, [size.key]: n } })} />
            ))}
          </>
        ) : <div>{sizesText(plan)}</div>}
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          {form && <Button loading={busy} onClick={() => save({ ...(form.beds ? { bedSqft: Number(form.beds) } : {}), palms: form.palms })}>Save</Button>}
          {form && <Button variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button>}
          {!form && plan.beds.sqft > 0 && !plan.beds.confirmed && <Button loading={busy} onClick={() => save({ bedSqft: plan.beds.sqft })}>Bed size is right</Button>}
          {!form && <Button variant="ghost" onClick={open}>{plan.palms && plan.beds.confirmed ? "Change" : "Set sizes"}</Button>}
        </div>
        {error && <div role="alert" style={RED}>{error}</div>}
      </Row>
    </Section>
  );
}

const TANK = { flex: 1, minHeight: 48, borderRadius: 8, fontSize: 14, fontWeight: 500, cursor: "pointer", border: "1px solid var(--border-strong)", background: "var(--mix-card)", color: "var(--mix-text)" };
const PICKED = { border: "2px solid var(--waves-ocean, var(--mix-text))", background: "var(--waves-ice, var(--surface-hover, transparent))", color: "var(--waves-ocean, var(--mix-text))" };
export function TankPicker({ tanks = [1, 4, 110], gallons, onPick, label = "Tank size", unit = "gal" }) {
  return (
    <div role="group" aria-label={label} style={{ display: "flex", gap: 8, marginBottom: 8 }}>
      {tanks.map((tank) => (
        <button key={tank} type="button" aria-pressed={tank === gallons} onClick={() => onPick(tank)} style={{ ...TANK, ...(tank === gallons ? PICKED : {}) }}>{tank.toLocaleString("en-US")} {unit}</button>
      ))}
    </div>
  );
}

export function SoldRow({ product }) {
  return (
    <Row>
      <ProductName product={product} />
      {product.source && <div style={MUTED}>{product.source}</div>}
      {[product.governed?.rate, product.governed?.sold].filter(Boolean).map((text) => <div key={text}>{text}</div>)}
      {product.amountNote && <div role="alert" style={RED}>{product.amountNote}</div>}
    </Row>
  );
}

function sortProducts(card) {
  const doses = new Map(card.treeShrubPlan.doses.map((dose) => [dose.productId, dose]));
  const rows = card.products.map((product) => ({ product, dose: product.addOnKey ? null : doses.get(String(product.id)) || null }));
  const rest = rows.filter((row) => !row.dose && !row.product.governed);
  const noPalms = card.treeShrubPlan.palms && !Object.values(card.treeShrubPlan.palms).some(Boolean);
  const due = rows.filter((row) => row.dose && !row.dose.skip && !(noPalms && row.dose.basis === "palms"));
  return {
    putDown: due.filter((row) => !row.dose.ifNeeded),
    sold: rows.filter((row) => row.product.governed),
    skip: rows.filter((row) => row.dose?.skip),
    // Another service's own work on this stop (pest on a tree & shrub visit) is done, not looked for.
    added: rest.filter(({ product }) => product.service && !product.conditional),
    ifSeen: [...rest.filter(({ product }) => !product.service || product.conditional), ...due.filter((row) => row.dose.ifNeeded)],
  };
}

export default function TreeShrubMixSheet({ card, colors, request, onSaved, children }) {
  const [gallons, setGallons] = useState(4);
  const plan = card.treeShrubPlan;
  if (!plan) return children;
  const { putDown, sold, skip, added, ifSeen } = sortProducts(card);
  const mixes = ifSeen.some(({ product }) => visitProductRates(card.protocol, product).some((rate) => rate.tank));
  return (
    <UiSurface density="touch" style={{ ...colorsFrom(colors), fontSize: 16, color: "var(--mix-text)", marginTop: 14 }}>
      {putDown.length + sold.length > 0 && (
        <Section title="Put down" aside="Scoop: fill to its 1 lb line">
          {putDown.map(({ product, dose }) => <PutDownRow key={product.id} product={product} dose={dose} plan={plan} />)}
          {sold.map(({ product }) => <SoldRow key={product.rowId || product.id} product={product} />)}
        </Section>
      )}
      {skip.length > 0 && (
        <Section title="Skip today">
          {skip.map(({ product, dose }) => <Row key={product.id}><ProductName product={product} /><div style={MUTED}>{dose.skip}</div></Row>)}
        </Section>
      )}
      {added.length > 0 && (
        <Section title="Added services">{added.map(({ product }) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}</Section>
      )}
      {ifSeen.length > 0 && (
        <Section title="Only if you see it" above={mixes && <TankPicker gallons={gallons} onPick={setGallons} />}>
          <SeenList rows={ifSeen} protocol={card.protocol} gallons={gallons} />
        </Section>
      )}
      <PropertySizes plan={plan} serviceId={card.serviceId} request={request} onSaved={onSaved} />
    </UiSurface>
  );
}
