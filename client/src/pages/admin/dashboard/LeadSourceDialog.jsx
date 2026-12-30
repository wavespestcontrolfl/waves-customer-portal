// admin-ui-standard: v1
import { useState } from "react";
import {
  Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select,
} from "../../../components/ui";

const words = (code) => ({ value: code, label: code.replace(/_/g, " ") });

export const SOURCE_FIELDS = [
  { key: "name", label: "Name", required: true },
  {
    key: "source_type", label: "Source type", required: true,
    options: ["phone_tracking", "website_organic", "website_paid", "social_organic", "social_paid", "referral", "direct",
      "walk_in", "marketplace", "other"].map(words),
  },
  { key: "channel", label: "Channel" },
  { key: "twilio_phone_number", label: "Twilio phone number", placeholder: "+1XXXXXXXXXX" },
  { key: "domain", label: "Domain", placeholder: "example.com" },
  { key: "cost_type", label: "Cost type", options: ["free", "fixed", "per_lead", "per_month", "one_time"].map(words) },
  { key: "monthly_cost", label: "Monthly cost ($)", type: "number" },
];
export const sourcePicker = (sources) => ({
  key: "sourceId", label: "Source", required: true, options: sources.map(({ id, name }) => ({ value: id, label: name })),
});
export const COST_FIELDS = [
  // One cost a month and category: any day picked files under the 1st.
  { key: "month", label: "Month", type: "date", read: (value) => value && `${value.slice(0, 7)}-01` },
  { key: "cost_amount", label: "Cost amount ($)", type: "number", required: true },
  {
    key: "cost_category", label: "Category",
    options: ["monthly_fee", "domain_renewal", "ad_spend", "setup", "content", "other"].map(words),
  },
  { key: "notes", label: "Notes" },
];

export function FormField({ field, value, onChange }) {
  const { label, required, options, type = "text", placeholder, read = (next) => next } = field;
  const shared = { value: value || "", required, onChange: (event) => onChange(read(event.target.value)) };
  return (
    <Field label={label} required={required} className="mb-3">
      {options ? (
        <Select {...shared}>
          <option value="">{required ? "Choose" : "None"}</option>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
      ) : <Input {...shared} type={type} placeholder={placeholder} />}
    </Field>
  );
}

// `submit`: the button's word when it is not the title. No `save` yet: the button waits. `remove`: adds Delete. `top` and `children` sit above and below the fields. `onDraft`: hears each change.
export function SourceDialog({ title, submit: action = title, fields, initial, save, remove, onClose, onSaved, onDraft, top, children }) {
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const change = (key, value) => {
    const next = { ...form, [key]: value };
    setForm(next);
    onDraft?.(next);
  };
  // The server answers a blank source with a raw database error, and a blank cost would overwrite the month's with zero.
  const ready = save && fields.every(({ key, required }) => !required || String(form[key] || "").trim());
  const send = async (work) => {
    setSaving(true);
    setError("");
    try {
      // `false`: the question before a delete was answered with Cancel.
      if ((await work(form)) === false) return setSaving(false);
      onSaved?.();
      onClose();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader onClose={onClose}><DialogTitle className="m-0">{title}</DialogTitle></DialogHeader>
      <DialogBody>
        {top}
        {fields.map((field) => (
          <FormField key={field.key} field={field} value={form[field.key]}
            onChange={(value) => change(field.key, value)} />
        ))}
        {children}
        {error && <p role="alert" className="m-0 mt-3 text-ui-body text-alert-fg">{error}</p>}
      </DialogBody>
      <DialogFooter>
        {remove && <Button variant="ghost" disabled={saving} onClick={() => send(remove)}>Delete</Button>}
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button loading={saving} disabled={saving || !ready} onClick={() => send(save)}>{action}</Button>
      </DialogFooter>
    </Dialog>
  );
}
