// admin-ui-standard: v1
// "Look it up" on the new-product form (owner 2026-12-23): EPA's own record for the typed name, or for the number on the
// bottle. A picked record fills the form; nothing is saved until Save.
import { useEffect, useState } from "react";
import { ActionFeedback, Button, Field, Input } from "../../components/ui";
import { adminFetch, safeExternalHref } from "./inventoryCompactHelpers";

const EPA_NUMBER = /^[1-9]\d{0,5}-[1-9]\d{0,5}$/;
const INGREDIENT_MAX = 100; // products_catalog.active_ingredient
const NOT_FOUND = {
  generic_name: "Several makers sell this under almost the same name.",
  distributor_product: "Stores sell this under their own EPA numbers.",
  ambiguous: "Several EPA records use this name.",
  no_exact_name: "Fertilizers and tools have no EPA number.",
};

const strength = ({ name, percent }) => (percent ? `${name} ${percent}%` : name);
const ingredientText = (record) => record.ingredients.map(strength).join(", ").slice(0, INGREDIENT_MAX);
// The form without a lookup, and without the ingredient its picked record filled in. A retyped ingredient stays.
const without = ({ lookupId, epaRegNumber, ...form }, candidates = []) => {
  const picked = candidates.find((record) => record.registration === epaRegNumber);
  return picked && ingredientText(picked) === form.activeIngredient ? { ...form, activeIngredient: "" } : form;
};

function EpaRecord({ record, picked, onPick }) {
  const label = safeExternalHref(record.labelUrl);
  return (
    <li className="grid gap-1 border-0 border-t border-solid border-zinc-200 py-3">
      <div className="font-semibold">{record.productName}{picked && <span className="font-normal text-ink-secondary"> · Picked</span>}</div>
      <div className="text-ink-secondary">{[record.company, ingredientText(record)].filter(Boolean).join(" \u00b7 ")}</div>
      <div className="text-ink-secondary u-nums">
        EPA {record.registration}
        {label && <> · <a className="inline-flex min-h-11 items-center text-zinc-900 underline underline-offset-2" href={label} target="_blank" rel="noopener noreferrer">Label{record.acceptedDate ? `, ${record.acceptedDate}` : ""}</a></>}
      </div>
      {record.onFile.length > 0 && <ActionFeedback>Already in Inventory: {record.onFile.join(", ")}</ActionFeedback>}
      <div><Button variant={picked ? "ghost" : "primary"} onClick={onPick}>{picked ? "Not this one" : "This is it"}</Button></div>
    </li>
  );
}

export default function ItemLookup({ form, setForm }) {
  const name = form.name.replace(/\s+/g, " ").trim();
  const [number, setNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState(null);
  // A lookup belongs to the name it was made for: another name drops it, and what it filled in.
  const found = answer?.name === name ? answer : null;
  useEffect(() => {
    if (answer && !found) { setAnswer(null); setForm((f) => without(f, answer.candidates)); }
  }, [answer, found, setForm]);

  const look = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await adminFetch("/admin/inventory/item-lookups", { method: "POST", body: JSON.stringify({ name, ...(number.trim() && { registration: number.trim() }) }) });
      setAnswer(next);
      setForm((f) => ({ ...without(f), lookupId: next.id }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  const pick = (record) => setForm((f) => (f.epaRegNumber === record.registration
    ? { ...without(f, found.candidates), lookupId: f.lookupId }
    : { ...f, epaRegNumber: record.registration, activeIngredient: ingredientText(record) }));

  return (
    <div className="grid gap-2">
      {found?.candidates.length > 0 && (
        <ul className="m-0 list-none p-0" aria-label="EPA records">
          {found.candidates.map((record) => (
            <EpaRecord key={record.registration} record={record} picked={form.epaRegNumber === record.registration} onPick={() => pick(record)} />
          ))}
        </ul>
      )}
      {found && !found.candidates.length && (
        <>
          <p role="status" className="m-0">Not found at EPA. {NOT_FOUND[found.reason]}</p>
          <Field label="EPA number on the bottle"><Input value={number} placeholder="53883-279" onChange={(e) => setNumber(e.target.value)} /></Field>
        </>
      )}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {!found?.candidates.length && (
        <Button variant="ghost" disabled={busy || !name || (Boolean(found) && !EPA_NUMBER.test(number.trim()))} onClick={look}>
          {busy ? "Looking…" : "Look it up at EPA"}
        </Button>
      )}
    </div>
  );
}
