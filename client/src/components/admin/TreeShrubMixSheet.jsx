import { ProductPhotoById } from "../ProductPhoto";
import React, { useState } from "react";
import { Button, Input, UiSurface } from "../ui";
import { visitProductRates } from "../../lib/visit-product-rates";

// A tree & shrub stop as orders, not rates (owner 2026-12-22: "a tech doesn't have to think. He just does"). The server
// works out every amount (tree-shrub-dose-plan.js); the full product cards (`children`) stay one tap below.

const SCOOP_MAX_LB = 10; // past this the bag is quicker
// The panel's `colors`, which hold when Today opens it outside the admin shell, where the shell's tokens do not exist.
export const colorsFrom = (colors) => ({ "--mix-text": colors.text, "--mix-muted": colors.muted, "--mix-card": colors.card, "--mix-border": colors.border, "--mix-red": `var(--waves-ring-alert, var(--status-red, ${colors.red}))` });
export const MUTED = { fontSize: 14, color: "var(--mix-muted)" };
export const RED = { fontSize: 14, color: "var(--mix-red)", marginTop: 4 };
const BIG = { fontSize: 20, fontWeight: 700, whiteSpace: "nowrap" };

const countText = (n) => `${Math.floor(n) || ""}${n % 1 ? "½" : ""}`;
const scoopText = (n) => `${countText(n)} scoop${n > 1 ? "s" : ""}`;
const inScoops = ({ lb, scoops }) => scoops > 0 && lb <= SCOOP_MAX_LB;

const WITH_PHOTO = { display: "inline-flex", alignItems: "center", gap: 10 };

export function Line({ label, value, productId, big = false }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: productId ? "center" : "baseline", gap: 12, marginTop: 4 }}>
      <span style={{ ...(productId && WITH_PHOTO), ...(big && { fontWeight: 500 }) }}><ProductPhotoById productId={productId} size={40} />{label}</span>
      <span style={big ? BIG : { fontWeight: 600, textAlign: "right" }}>{value}</span>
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
      <Line big productId={product.id} label={product.name} value={dose.lb ? amountText(dose) : ""} />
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

export function IfSeenRow({ product, dose, protocol, gallons }) {
  const rates = visitProductRates(protocol, product, gallons);
  const condition = new Set(rates.map((rate) => rate.condition)).size === 1 && rates[0].condition;
  const warnings = [product.amountNote, ...rates.flatMap((rate) => [rate.warning, ...neverLines(rate.detail)])].filter(Boolean);
  return (
    <Row>
      <div style={{ ...WITH_PHOTO, fontWeight: 500 }}><ProductPhotoById productId={product.id} size={40} />{condition || product.name}</div>
      <div style={MUTED}>{condition ? product.name : product.line}</div>
      {dose?.lb > 0 && <Line label="All the beds" value={[amountText(dose), poundsBeside(dose)].filter(Boolean).join(" · ")} />}
      {rates.map((rate, i) => (
        <div key={i}>
          {rates.length > 1 && <div style={{ ...MUTED, marginTop: 6 }}>{rate.where}</div>}
          {(rate.dose && !rate.tank ? [rate.dose] : rate.amounts).flatMap(doseLines).filter((line) => !(dose?.lb && /^beds\b/i.test(line.label)))
            .map((line) => <Line key={line.label + line.value} label={line.label} value={line.value} />)}
        </div>
      ))}
      {[...new Set(warnings)].map((text) => <div key={text} role="alert" style={RED}>{text}</div>)}
    </Row>
  );
}

function CountField({ label, hint, value, onChange }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginTop: 8 }}>
      <span>{label}<span style={{ ...MUTED, display: "block" }}>{hint}</span></span>
      <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Button variant="ghost" aria-label={`One less ${label.toLowerCase()} palm`} disabled={!value} onClick={() => onChange(value - 1)}>−</Button>
        <span aria-label={`${label} palms`} style={{ ...BIG, minWidth: 28, textAlign: "center" }}>{value}</span>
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

const TANK = { flex: 1, minHeight: 48, borderRadius: 8, fontSize: 16, fontWeight: 500, cursor: "pointer", border: "1px solid var(--border-strong)", background: "var(--mix-card)", color: "var(--mix-text)" };
const PICKED = { border: "2px solid var(--waves-ocean, var(--mix-text))", background: "var(--waves-ice, var(--surface-hover, transparent))", color: "var(--waves-ocean, var(--mix-text))" };
export function TankPicker({ tanks = [1, 4, 110], gallons, onPick, label = "Tank size", unit = "gal" }) {
  return (
    <div role="group" aria-label={label} style={{ display: "flex", gap: 8, marginBottom: 8 }}>
      {tanks.map((tank) => (
        <button key={tank} type="button" aria-pressed={tank === gallons} onClick={() => onPick(tank)} style={{ ...TANK, ...(tank === gallons ? PICKED : {}) }}>{tank} {unit}</button>
      ))}
    </div>
  );
}

export function SoldRow({ product }) {
  return (
    <Row>
      <div style={{ fontWeight: 500 }}>{product.source ? `${product.name} · ${product.source}` : product.name}</div>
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
  const [details, setDetails] = useState(false);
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
          {skip.map(({ product, dose }) => <Row key={product.id}><div style={{ fontWeight: 500 }}>{product.name}</div><div style={MUTED}>{dose.skip}</div></Row>)}
        </Section>
      )}
      {added.length > 0 && (
        <Section title="Added services">{added.map(({ product }) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}</Section>
      )}
      {ifSeen.length > 0 && (
        <Section title="Only if you see it" above={mixes && <TankPicker gallons={gallons} onPick={setGallons} />}>
          {ifSeen.map(({ product, dose }) => <IfSeenRow key={product.rowId || product.id} product={product} dose={dose} protocol={card.protocol} gallons={gallons} />)}
        </Section>
      )}
      <PropertySizes plan={plan} serviceId={card.serviceId} request={request} onSaved={onSaved} />
      <Button variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? "Hide details" : "Limits, labels, stock and other mixes"}</Button>
      {details && children}
    </UiSurface>
  );
}
