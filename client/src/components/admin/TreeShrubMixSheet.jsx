import React, { useState } from "react";
import { Button, Input, UiSurface } from "../ui";
import { Line, MUTED, RED, Row, Section, SoldRow, TankPicker, amountText, colorsFrom, poundsBeside, scoopText } from "./MixParts";
import { IfSeenRow, SeenList } from "./SeenProducts";
import { ProductWarning } from "../ProductWarnings";
import ProductName from "./ProductName";
import { visitProductRates } from "../../lib/visit-product-rates";

// A tree & shrub stop as orders, not rates (owner 2026-12-22: "a tech doesn't have to think. He just does"). The server
// works out every amount (tree-shrub-dose-plan.js). A product's name opens its sheet; `children` are the cards of a stop with no plan.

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
        <span>{palms ? "Spread under the whole canopy, not at the trunk. Under 8 ft wide: half a small." : `Spread ${dose.cups ? `${dose.cups} ` : ""}over all the beds, then water in.`}</span>
        <span style={{ whiteSpace: "nowrap" }}>{poundsBeside(dose)}</span>
      </div>
      {palms && <PalmLines plan={plan} />}
      {!palms && !dose.lb && <div style={MUTED}>Set the bed size below to get the amount.</div>}
    </Row>
  );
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
  if (!palmSizes.length) return bedText;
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
          {form && <Button loading={busy} onClick={() => save({ ...(form.beds ? { bedSqft: Number(form.beds) } : {}), ...(plan.palmSizes.length ? { palms: form.palms } : {}) })}>Save</Button>}
          {form && <Button variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button>}
          {!form && plan.beds.sqft > 0 && !plan.beds.confirmed && <Button loading={busy} onClick={() => save({ bedSqft: plan.beds.sqft })}>Bed size is right</Button>}
          {!form && <Button variant="ghost" onClick={open}>{(plan.palms || !plan.palmSizes.length) && plan.beds.confirmed ? "Change" : "Set sizes"}</Button>}
        </div>
        {error && <div role="alert" style={RED}>{error}</div>}
      </Row>
    </Section>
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

// The B&G and the FlowZone: no 110 gal tank on shrubs (owner 2026-12-26).
const SHRUB_TANKS = [1, 4];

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
          {skip.map(({ product, dose }) => <Row key={product.id}><ProductName product={product} /><ProductWarning of={dose.skip}><div style={MUTED}>{dose.skip}</div></ProductWarning></Row>)}
        </Section>
      )}
      {added.length > 0 && (
        <Section title="Added services">{added.map(({ product }) => <IfSeenRow key={product.rowId || product.id} product={product} protocol={card.protocol} />)}</Section>
      )}
      {ifSeen.length > 0 && (
        <Section title="Only if you see it" above={mixes && <TankPicker tanks={SHRUB_TANKS} gallons={gallons} onPick={setGallons} />}>
          <SeenList rows={ifSeen} protocol={card.protocol} gallons={gallons} />
        </Section>
      )}
      <PropertySizes plan={plan} serviceId={card.serviceId} request={request} onSaved={onSaved} />
    </UiSurface>
  );
}
