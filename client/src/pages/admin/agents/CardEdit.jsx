// admin-ui-standard: v1
/** The details the owner can change on one of Claude's cards (server/services/intelligence-bar/card-edits.js lists them). Save
 * changes no record: it makes the card again with his words in it, and that card is the one he approves. */
import { useState } from "react";
import { ActionFeedback, Button, Field, Input, Select, Textarea } from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

function Control({ field, ...rest }) {
  if (field.type === "choice") return <Select {...rest}>{field.options.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</Select>;
  if (field.type === "text") return <Textarea rows={6} maxLength={field.max} {...rest} />;
  return <Input inputMode={field.type === "number" ? "decimal" : undefined} maxLength={field.max} {...rest} />;
}

export default function CardEdit({ item, cardId, onSaved, onBack }) {
  const [values, setValues] = useState(() => Object.fromEntries(item.edit.map(({ key, value }) => [key, String(value)])));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const changes = Object.fromEntries(item.edit.filter(({ key, value }) => values[key] !== String(value)).map(({ key }) => [key, values[key]]));
  const missing = item.edit.some(({ key, required }) => required && !values[key].trim());
  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    setFailed("");
    try {
      onSaved(await adminFetch("/admin/intelligence-bar/waiting/edit", { method: "POST", body: JSON.stringify({ pending_action_id: cardId, changes, note: item.note?.id }) }));
    } catch (err) { setFailed(err.message || "That was not saved."); setBusy(false); }
  };
  return (
    <form className="grid gap-3" onSubmit={save}>
      <h2 className="m-0 text-18 font-semibold text-ink-primary [overflow-wrap:anywhere]">{item.title}</h2>
      {item.edit.map((field) => (
        <Field key={field.key} label={field.label} required={field.required}>
          <Control field={field} value={values[field.key]} disabled={busy} onChange={(event) => setValues((was) => ({ ...was, [field.key]: event.target.value }))} />
        </Field>
      ))}
      {failed && <ActionFeedback error>{failed}</ActionFeedback>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={busy} disabled={missing || !Object.keys(changes).length}>Save</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onBack}>Back</Button>
      </div>
    </form>
  );
}
