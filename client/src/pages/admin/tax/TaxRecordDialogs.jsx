// admin-ui-standard: v1
import { useState } from "react";
import { Button } from "../../../components/ui";
import { useAdminDialogs } from "../../../hooks/useAdminDialogs";
import { adminFetch } from "../../../lib/adminFetch";
import { fmtMoney } from "../../../lib/money";
import { formatETDateOnly } from "../../../lib/timezone";
import { SourceDialog } from "../dashboard/LeadSourceDialog";

// Edit for one record on Taxes: a piece of equipment, an expense, a trip typed in by hand, a bank rule. All but equipment have Delete.

const T = "/admin/tax";
const options = (pairs) => pairs.map(([value, label]) => ({ value, label }));
const text = (value) => (value == null ? "" : String(value));

async function send(method, path, body) {
  const reply = await adminFetch(path, { method, body });
  if (!reply.ok) throw new Error((await reply.json().catch(() => null))?.error || `HTTP ${reply.status}`);
}

// Only what was changed goes up: the server recalculates from what it is sent.
const changesIn = (form, initial) => Object.fromEntries(Object.entries(form).filter(([key, value]) => value !== initial[key]));

const EQUIPMENT_FIELDS = [
  { key: "name", label: "Name", required: true },
  { key: "makeModel", label: "Make and model" },
  { key: "assetCategory", label: "Category", required: true, options: options([["vehicle", "Vehicle"], ["equipment", "Equipment"], ["tool", "Tool"], ["technology", "Technology"]]) },
  { key: "purchaseDate", label: "Purchase date", type: "date", required: true },
  { key: "purchaseCost", label: "Cost ($)", type: "number", required: true },
  { key: "depreciationMethod", label: "Method", required: true, options: options([["section_179", "Section 179"], ["MACRS", "MACRS"], ["SL", "Straight line"], ["bonus_100", "100% bonus"]]) },
];
const LIFE = { key: "usefulLifeYears", label: "Recovery life", required: true, options: options([["3", "3-year"], ["5", "5-year"], ["7", "7-year"]]) };
const BUSINESS_USE = { key: "businessUsePct", label: "Business use (%)", type: "number", required: true };

function EquipmentDialog({ item, onClose, onSaved }) {
  const [initial] = useState(() => ({
    ...Object.fromEntries([...EQUIPMENT_FIELDS, LIFE, BUSINESS_USE].map(({ key }) => [key, text(item[key])])),
    purchaseDate: text(item.purchaseDate).slice(0, 10),
  }));
  const [form, setForm] = useState(initial);
  const vehicle = form.assetCategory === "vehicle";
  // An unconfirmed vehicle's business use is set with "Confirm for depreciation".
  const confirmed = vehicle && item.assetCategory === "vehicle" && item.businessUseConfirmed;
  const fields = [...EQUIPMENT_FIELDS, (vehicle || form.depreciationMethod === "MACRS") && LIFE, confirmed && BUSINESS_USE].filter(Boolean);
  const save = async () => {
    const changes = changesIn(form, initial);
    if (Object.keys(changes).length) await send("PUT", `${T}/equipment/${item.id}`, changes);
  };
  return <SourceDialog title="Edit equipment" submit="Save" fields={fields} initial={initial} onDraft={setForm} save={save} onClose={onClose} onSaved={onSaved} />;
}

function ExpenseDialog({ expense, categories, onClose, onSaved }) {
  const { ask, dialog } = useAdminDialogs(expense);
  const [initial] = useState(() => ({
    ...Object.fromEntries(["description", "vendorName", "amount", "categoryId"].map((key) => [key, text(expense[key])])),
    expenseDate: text(expense.expenseDate).slice(0, 10),
  }));
  const typedIn = !expense.fromBank;
  const fields = [
    { key: "description", label: "Description", required: true },
    { key: "vendorName", label: "Vendor" },
    typedIn && { key: "amount", label: "Amount ($)", type: "number", required: true },
    typedIn && { key: "expenseDate", label: "Date", type: "date", required: true },
    { key: "categoryId", label: "Category", required: !!expense.categoryId, options: categories.map((c) => ({ value: c.id, label: c.name })) },
  ].filter(Boolean);
  const path = `${T}/expenses/${expense.id}`;
  const save = async (form) => {
    const changes = changesIn(form, initial);
    if (Object.keys(changes).length) await send("PATCH", path, changes);
  };
  const remove = async () => {
    const what = `Delete the ${fmtMoney(expense.amount)} expense “${expense.description}”?`;
    const yes = await ask(typedIn ? what : `${what} Its bank charge goes back to the Inbox.`, { confirmLabel: "Delete" });
    return yes ? send("DELETE", path) : false;
  };
  return (
    <SourceDialog title="Edit expense" submit="Save" fields={fields} initial={initial}
      save={save} remove={remove} onClose={onClose} onSaved={onSaved}>{dialog}</SourceDialog>
  );
}

const TRIP_FIELDS = [
  { key: "tripDate", label: "Date", type: "date", required: true },
  { key: "startAddress", label: "From" },
  { key: "endAddress", label: "To" },
  { key: "distanceMiles", label: "Miles", type: "number", required: true },
  { key: "purpose", label: "Trip purpose", required: true, options: options([["business", "Business"], ["personal", "Personal"], ["commute", "Commute"]]) },
];

function TripDialog({ trip, onClose, onSaved }) {
  const { ask, dialog } = useAdminDialogs(trip);
  const [initial] = useState(() => ({
    ...Object.fromEntries(TRIP_FIELDS.map(({ key }) => [key, text(trip[key])])),
    tripDate: text(trip.tripDate).slice(0, 10),
  }));
  const path = `${T}/mileage/${trip.id}`;
  const remove = async () => {
    const yes = await ask(`Delete the ${initial.distanceMiles}-mile trip from ${formatETDateOnly(initial.tripDate)}?`, { confirmLabel: "Delete" });
    return yes ? send("DELETE", path) : false;
  };
  return (
    <SourceDialog title="Edit trip" submit="Save" fields={TRIP_FIELDS} initial={initial}
      save={(form) => send("PATCH", path, form)} remove={remove} onClose={onClose} onSaved={onSaved}>{dialog}</SourceDialog>
  );
}

// `kinds`: the words of the Add rule form.
function RuleDialog({ rule, kinds, categories, onClose, onSaved }) {
  const { ask, dialog } = useAdminDialogs(rule);
  const builtIn = rule.source === "seed";
  const [initial] = useState(() => ({
    pattern: rule.pattern, kind: rule.kind, categoryId: text(rule.category_id), priority: text(rule.priority), note: text(rule.note),
  }));
  const [form, setForm] = useState(initial);
  const fields = [
    // A built-in rule keeps its pattern: under a new one, the old rule would come back beside it.
    !builtIn && { key: "pattern", label: "Pattern", required: true },
    { key: "kind", label: "Kind", required: true, options: kinds },
    form.kind === "expense" && { key: "categoryId", label: "Rule category", required: true, options: categories.map((c) => ({ value: c.id, label: c.name })) },
    { key: "priority", label: "Priority", type: "number", required: true },
    { key: "note", label: "Note" },
  ].filter(Boolean);
  const path = `${T}/bank-import/ledger/rules/${rule.id}`;
  const save = async () => {
    const changes = changesIn({ ...form, categoryId: form.kind === "expense" ? form.categoryId : "" }, initial);
    if (Object.keys(changes).length) await send("PUT", path, changes);
  };
  const remove = async () => ((await ask(`Delete the rule “${rule.pattern}”?`, { confirmLabel: "Delete" })) ? send("DELETE", path) : false);
  return (
    <SourceDialog title={builtIn ? `Edit rule: ${rule.pattern}` : "Edit rule"} submit="Save" fields={fields} initial={initial} onDraft={setForm}
      save={save} remove={builtIn ? undefined : remove} onClose={onClose} onSaved={onSaved}>{dialog}</SourceDialog>
  );
}

// The Edit button of a row, with the form it opens.
function EditButton({ name, disabled, children }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="ghost" className="min-w-11" aria-label={`Edit ${name}`} disabled={disabled} onClick={() => setOpen(true)}>Edit</Button>
      {open && children(() => setOpen(false))}
    </>
  );
}
export const EditEquipment = ({ item, disabled, onSaved }) => (
  <EditButton name={item.name} disabled={disabled}>{(close) => <EquipmentDialog item={item} onClose={close} onSaved={onSaved} />}</EditButton>
);
export const EditExpense = ({ expense, disabled, ...form }) => (
  <EditButton name={expense.description} disabled={disabled}>{(close) => <ExpenseDialog expense={expense} onClose={close} {...form} />}</EditButton>
);
// The tracker would bring its own trip back, so only one typed in by hand opens.
export const EditTrip = ({ trip, disabled, onSaved }) => trip.source === "manual" && (
  <EditButton name={`trip on ${formatETDateOnly(trip.tripDate)}`} disabled={disabled}>{(close) => <TripDialog trip={trip} onClose={close} onSaved={onSaved} />}</EditButton>
);
export const EditRule = ({ rule, disabled, ...form }) => (
  <EditButton name={`rule ${rule.pattern}`} disabled={disabled}>{(close) => <RuleDialog rule={rule} onClose={close} {...form} />}</EditButton>
);
