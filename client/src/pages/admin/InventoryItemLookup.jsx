// admin-ui-standard: v1
// "Look it up" on the new-product form (owner 2026-12-23): EPA's own record for the typed name, or for the number on the
// bottle. A picked record fills the form; nothing is saved until Save.
import { useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Field, Input } from "../../components/ui";
import { adminFetch, INGREDIENT_MAX, safeExternalHref } from "./inventoryCompactHelpers";
import ItemFinds from "./InventoryItemFinds";

const EPA_NUMBER = /^[1-9]\d{0,5}-[1-9]\d{0,5}$/;
const STORE_NUMBER = /^\d+-\d+-\d+$/;
const NOT_FOUND = {
  generic_name: "Several makers sell this under almost the same name.",
  distributor_product: "Stores sell this under their own EPA numbers.",
  ambiguous: "Several EPA records use this name.",
  no_exact_name: "Fertilizers and tools have no EPA number.",
};

const strength = ({ name, percent }) => (percent ? `${name} ${percent}%` : name);
const ingredientText = (record) => record.ingredients.map(strength).join(", ");
// A list too long for the field, or not EPA's whole list, is never filled in: the person types it.
const fits = (record) => !record.partial && record.ingredients.length > 0 && ingredientText(record).length <= INGREDIENT_MAX;
// The form without a lookup, and without the ingredient its picked record filled in. A retyped ingredient stays.
const without = ({ lookupId, epaRegNumber, lookingUp, epaUnknown, ...form }, candidates = []) => {
  const picked = candidates.find((record) => record.registration === epaRegNumber);
  return picked && ingredientText(picked) === form.activeIngredient ? { ...form, activeIngredient: "" } : form;
};

function EpaRecord({ record, picked, onPick }) {
  const label = safeExternalHref(record.labelUrl);
  return (
    <li className="grid gap-1 border-0 border-t border-solid border-zinc-200 py-3">
      <div className="font-semibold">{record.productName}{picked && <span className="font-normal text-ink-secondary"> · Picked</span>}</div>
      <div className="text-ink-secondary">{[record.company, ingredientText(record), record.partial && "ingredient list incomplete"].filter(Boolean).join(" \u00b7 ")}</div>
      <div className="text-ink-secondary u-nums">
        EPA {record.registration}
        {label && <> · <a className="inline-flex min-h-11 items-center text-zinc-900 underline underline-offset-2" href={label} target="_blank" rel="noopener noreferrer">Label{record.acceptedDate ? `, ${record.acceptedDate}` : ""}</a></>}
      </div>
      {picked && !fits(record) && <ActionFeedback>The ingredient list can't be filled in. Type the active ingredient below.</ActionFeedback>}
      {record.onFile.length > 0 && <ActionFeedback>Already in Inventory: {record.onFile.join(", ")}</ActionFeedback>}
      {record.sameActive?.length > 0 && <ActionFeedback>Same active ingredient and strength in Inventory: {record.sameActive.join(", ")}. A possible generic; the uses on the labels are not compared.</ActionFeedback>}
      <div><Button variant={picked ? "ghost" : "primary"} onClick={onPick}>{picked ? "Not this one" : "This is it"}</Button></div>
    </li>
  );
}

function BottleNumber({ value, onChange }) {
  return (
    <>
      <Field label="EPA number on the bottle"><Input value={value} placeholder="53883-279" onChange={(e) => onChange(e.target.value)} /></Field>
      {STORE_NUMBER.test(value.trim()) && <p className="m-0">Three parts is a store's own number, which can't be looked up here. Save leaves the EPA number empty.</p>}
    </>
  );
}

export default function ItemLookup({ form, setForm }) {
  const name = form.name.replace(/\s+/g, " ").trim();
  const [number, setNumber] = useState("");
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState(null);
  // A lookup belongs to the name it was made for: another name drops it, and what it filled in.
  const found = answer?.name === name ? answer : null;
  useEffect(() => {
    if (answer && !found) { setAnswer(null); setForm((f) => without(f, answer.candidates)); }
  }, [answer, found, setForm]);
  // So does a failed one: a name that was never looked up is saved as it always was.
  const current = useRef(name);
  useEffect(() => {
    if (current.current === name) return; // the form opened: a kept draft keeps what is known about it
    current.current = name;
    setNumber("");
    setError("");
    setForm(({ epaUnknown, ...f }) => f);
  }, [name, setForm]);
  // Closing the form drops the lookup too: the draft is kept, and would come back with an EPA number nobody can see. It
  // still remembers that EPA was asked, so saving it later does not store "it has no EPA number".
  const open = useRef(false);
  const last = useRef(null);
  useEffect(() => { last.current = answer; }, [answer]);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      setForm((f) => ({ ...without(f, last.current?.candidates), ...((f.lookupId || f.lookingUp || f.epaUnknown) && { epaUnknown: true }) }));
    };
  }, [setForm]);

  const look = async () => {
    setError("");
    setAnswer(null);
    // Save waits for the answer (ProductForm): saved early, the product would be stored as having no EPA number.
    setForm((f) => ({ ...without(f, answer?.candidates), lookingUp: true }));
    try {
      const next = await adminFetch("/admin/inventory/item-lookups", { method: "POST", body: JSON.stringify({ name, ...(typed && { registration: typed }) }) });
      if (!open.current) return;
      setAnswer(next);
      setForm((f) => ({ ...without(f), lookupId: next.id }));
    } catch (err) {
      if (!open.current) return;
      const same = current.current === name;
      if (same) setError(err.message);
      setForm((f) => ({ ...without(f), ...(same && { epaUnknown: true }) })); // no answer is not "it has no EPA number"
    }
  };
  const pick = (record) => setForm((f) => {
    const unpickedForm = { ...without(f, found.candidates), lookupId: f.lookupId };
    if (f.epaRegNumber === record.registration) return unpickedForm;
    return { ...unpickedForm, epaRegNumber: record.registration, ...(fits(record) && { activeIngredient: ingredientText(record) }) };
  });

  const unpicked = !form.epaRegNumber;
  const typed = number.trim();
  const canLook = Boolean(name) && !form.lookingUp && (typed ? EPA_NUMBER.test(typed) : !found);
  return (
    <div className="grid gap-2">
      {found && (
        <ul className="m-0 list-none p-0" aria-label="EPA records">
          {found.candidates.filter((record) => !typed || record.registration === typed).map((record) => (
            <EpaRecord key={record.registration} record={record} picked={form.epaRegNumber === record.registration} onPick={() => pick(record)} />
          ))}
        </ul>
      )}
      {found?.reason && <p role="status" className="m-0">Not found at EPA. {NOT_FOUND[found.reason]}</p>}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {unpicked && (found || error) && (
        <BottleNumber value={number} onChange={setNumber} />
      )}
      {unpicked && <Button variant="ghost" disabled={!canLook} onClick={look}>{form.lookingUp ? "Looking…" : "Look it up at EPA"}</Button>}
      <ItemFinds kind="product" name={name} registration={form.epaRegNumber} />
    </div>
  );
}
