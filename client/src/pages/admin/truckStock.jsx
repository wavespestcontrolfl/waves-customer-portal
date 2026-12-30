// admin-ui-standard: v1
// Stock per truck on the Inventory screens, once a second truck is in use (server/services/truck-split.js). With one
// truck the server sends no `truckStock`, and every part here shows nothing.
import { useState } from "react";
import { Field, Input, Select } from "../../components/ui";
import { shownStock, storedStock } from "../../lib/bait-blocks";
import { adminFetch, formatStockText } from "./inventoryCompactHelpers";

export const trucksOf = (product) => product.truckStock?.trucks || [];

const textOf = (product, amount) => formatStockText({ ...product, inventoryOnHand: amount });

function truckLine(product, { name, amount, low, countIt }) {
  if (countIt) return { text: `${name}: count it`, alert: true };
  return { text: `${name}${low ? " low:" : ""} ${textOf(product, amount)}`, alert: low };
}

/** Under a product's name: what each truck holds, then what the office still has to answer. */
export function TruckLines({ product }) {
  const { trucks = [], waiting, unnamed, difference } = product.truckStock || {};
  if (!trucks.length || !(product.inventoryOnHand || trucks.some(({ raw, low }) => raw !== 0 || low))) return null;
  const lines = [
    ...trucks.map((truck) => ({ key: truck.technicianId, ...truckLine(product, truck) })),
    waiting > 0 && { key: "unnamed", text: `Which truck got ${unnamed > 0 ? textOf(product, unnamed) : "the delivery"}?`, alert: true },
    difference !== 0 && { key: "difference", text: difference > 0 ? `${textOf(product, difference)} on no truck` : `Trucks hold ${textOf(product, -difference)} more than the total`, alert: true },
  ].filter(Boolean);
  return lines.map(({ key, text, alert }) => (
    <span key={key} className={`block font-normal text-ui-body u-nums ${alert ? "text-alert-fg" : "text-ink-secondary"}`}>{text}</span>
  ));
}

function TruckSelect({ label = "Truck", trucks, value, onChange, prompt = "Pick a truck", disabled }) {
  return (
    <Field label={label} className="col-span-full">
      <Select value={value || ""} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
        <option value="" disabled>{prompt}</option>
        {trucks.map(({ technicianId, name }) => <option key={technicianId} value={technicianId}>{name}</option>)}
      </Select>
    </Field>
  );
}

/** The stock form's truck, or both ends of a move. With two trucks there is one way to go, so the other end fills itself in. */
export function TruckFields({ trucks, draft, setDraft }) {
  if (!trucks.length) return null;
  if (draft.movementType !== "move") return <TruckSelect trucks={trucks} value={draft.technicianId} onChange={(technicianId) => setDraft((d) => ({ ...d, technicianId }))} />;
  const pick = (field, other) => (technicianId) => setDraft((d) => ({
    ...d, [field]: technicianId, [other]: trucks.length === 2 ? trucks.find((truck) => truck.technicianId !== technicianId).technicianId : d[other] }));
  return (
    <>
      <TruckSelect label="From" trucks={trucks} value={draft.technicianId} onChange={pick("technicianId", "toTechnicianId")} />
      <TruckSelect label="To" trucks={trucks} value={draft.toTechnicianId} onChange={pick("toTechnicianId", "technicianId")} />
    </>
  );
}

const round = (n) => Number(n.toFixed(4));
const step = (name, before, after) => <span key={name}>{name} {before ?? "?"} → <strong>{after ?? "?"}</strong></span>;

// The gap no truck explains stays in the total until every truck is counted (truck-split-changes.js countTruck).
const gapLeft = (gap, change) => (gap > 0 ? Math.max(0, gap - Math.max(0, change)) : Math.min(0, gap - Math.min(0, change)));

// Before and after for what a draft changes, in the unit staff read. `after`: works out one amount's new value.
function truckSteps({ product, draft, after }) {
  const shown = (amount) => (amount == null ? null : shownStock(product, amount).amount);
  const trucks = trucksOf(product);
  const byId = (id) => trucks.find((truck) => truck.technicianId === id);
  const [truck, to] = [byId(draft.technicianId), byId(draft.toTechnicianId)];
  const typed = Number(draft.quantity);
  if (draft.movementType === "move") {
    if (!truck || !to) return [];
    return [[truck, -typed], [to, typed]].map(([one, change]) => step(one.name, shown(one.raw), one.raw == null ? null : round(shown(one.raw) + change)));
  }
  if (!truck) return [];
  const total = shown(product.inventoryOnHand) ?? 0;
  const rest = trucks.filter((one) => one !== truck);
  const others = rest.map((one) => shown(one.raw));
  const settled = rest.every((one) => one.settled);
  const left = settled ? 0 : gapLeft(shown(product.truckStock.loose || 0), typed - (shown(truck.raw) || 0));
  const sum = others.includes(null) || (truck.raw == null && !settled) ? -1 : round(others.reduce((added, amount) => added + amount, typed + left));
  const counted = sum < 0 ? total : sum; // an amount that cannot be told, or one below zero, waits for its own truck's count
  return [step(truck.name, shown(truck.raw), after(shown(truck.raw))), step("Total", total, draft.movementType === "count" ? counted : after(total))];
}

export function TruckPreview({ product, draft, after }) {
  const steps = draft.quantity === "" ? [] : truckSteps({ product, draft, after });
  if (!steps.length) return null;
  const from = draft.movementType === "move" && trucksOf(product).find((truck) => truck.technicianId === draft.technicianId);
  const over = from && from.raw != null && Number(draft.quantity) > shownStock(product, from.raw).amount;
  return (
    <div className="col-span-full text-ui-body u-nums">
      <div>{steps[0]} · {steps[1]}</div>
      {over && <div className="text-alert-fg">That is more than {from.name}’s truck shows. Count it after.</div>}
    </div>
  );
}

/* Low limits, in the product's Edit form: one per truck, blank for the one its booked visits suggest. */

const limitKey = (technicianId) => `lowAt:${technicianId}`;
export const limitFields = (product) => Object.fromEntries(trucksOf(product).map(({ technicianId, typedLowAt }) => [limitKey(technicianId), shownStock(product, typedLowAt ?? "").amount]));

/** An edit's changes as the server wants them: each truck's limit that changed goes under `truckLimits`. */
export function withLimits(product, changes) {
  const body = { ...changes };
  for (const { technicianId } of trucksOf(product)) {
    const typed = body[limitKey(technicianId)];
    delete body[limitKey(technicianId)];
    if (typed === undefined) continue;
    (body.truckLimits ||= []).push({ technicianId, lowAt: typed === "" ? null : Number(storedStock(product, typed)) });
    body.expectedInventoryUnit = product.inventoryUnit || "";
  }
  return body;
}

export function TruckLimits({ product, form, set, amountLabel }) {
  return trucksOf(product).map(({ technicianId, name, suggestedLowAt }) => (
    <Field key={technicianId} label={amountLabel(`${name} low at`)}>
      <Input type="number" inputMode="decimal" step="0.0001" min="0" value={form[limitKey(technicianId)]} onChange={set(limitKey(technicianId))}
        placeholder={suggestedLowAt == null ? "" : `Auto: ${Number(Number(shownStock(product, suggestedLowAt).amount).toPrecision(4))}`} />
    </Field>
  ));
}

const asksTruck = ({ movementType, createdAt }, product) => movementType === "restock" && trucksOf(product).length > 0 && createdAt >= product.truckStock.since;
export const needsTruck = (movement, product) => movement.needsTruck && asksTruck(movement, product);

/** In Movement History: the truck a restock went to. Picking one saves it. */
export function RestockTruck({ movement, product, onSaved, showToast }) {
  const [saving, setSaving] = useState(false);
  const trucks = trucksOf(product);
  if (!asksTruck(movement, product)) return null;
  const gone = !movement.needsTruck && movement.technicianId && !trucks.some(({ technicianId }) => technicianId === movement.technicianId);
  const save = async (technicianId) => {
    setSaving(true);
    try {
      await adminFetch(`/admin/inventory/movements/${movement.id}/technician`, { method: "PATCH", body: JSON.stringify({ technicianId }) });
      showToast?.("Truck saved");
      await onSaved();
    } catch (e) {
      showToast?.(`Failed: ${e.message}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <TruckSelect trucks={gone ? [...trucks, { technicianId: movement.technicianId, name: movement.technicianName || "Technician" }] : trucks}
      value={movement.needsTruck ? "" : movement.technicianId} onChange={save} prompt="Which truck?" disabled={saving} />
  );
}
