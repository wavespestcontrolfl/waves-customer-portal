// admin-ui-standard: v1
import { useState } from "react";
import {
  Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select,
} from "../../../components/ui";
import { adminFetch } from "../../../utils/admin-fetch";

const words = (code) => ({ value: code, label: code.replace(/_/g, " ") });

const SOURCE_FIELDS = [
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
const costFields = (sources) => [
  { key: "sourceId", label: "Source", required: true, options: sources.map(({ id, name }) => ({ value: id, label: name })) },
  // One cost a month and category: any day picked files under the 1st.
  { key: "month", label: "Month", type: "date", read: (value) => value && `${value.slice(0, 7)}-01` },
  { key: "cost_amount", label: "Cost amount ($)", type: "number", required: true },
  {
    key: "cost_category", label: "Category",
    options: ["monthly_fee", "domain_renewal", "ad_spend", "setup", "content", "other"].map(words),
  },
  { key: "notes", label: "Notes" },
];

function FormField({ field, value, onChange }) {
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

function SourceDialog({ title, fields, initial, save, onClose, onSaved }) {
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // The server answers a blank source with a raw database error, and a blank cost would overwrite the month's with zero.
  const ready = fields.every(({ key, required }) => !required || String(form[key] || "").trim());
  const submit = async () => {
    setSaving(true);
    setError("");
    try {
      await save(form);
      onSaved?.();
      onClose();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader><DialogTitle className="m-0">{title}</DialogTitle></DialogHeader>
      <DialogBody>
        {fields.map((field) => (
          <FormField key={field.key} field={field} value={form[field.key]}
            onChange={(value) => setForm((now) => ({ ...now, [field.key]: value }))} />
        ))}
        {error && <p role="alert" className="m-0 mt-3 text-ui-body text-alert-fg">{error}</p>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button loading={saving} disabled={saving || !ready} onClick={submit}>{title}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// Add a lead source, or record what one cost. Marketing attribution above them counts these costs; Lead sources does not.
export default function LeadSourceActions({ onSaved }) {
  const [open, setOpen] = useState(null); // "source" | "cost"
  const [sources, setSources] = useState([]);
  const [error, setError] = useState("");
  const close = () => setOpen(null);
  const openCost = async () => {
    setError("");
    try {
      setSources((await adminFetch("/admin/leads/sources")).sources || []);
      setOpen("cost");
    } catch (err) {
      setError(`Lead sources did not load: ${err.message}`);
    }
  };
  const post = (path, body) => adminFetch(path, { method: "POST", body: JSON.stringify(body) });
  return (
    <div className="mt-4">
      <div className="grid grid-cols-2 gap-2 md:flex">
        <Button aria-label="Add source" onClick={() => setOpen("source")}>+ Source</Button>
        <Button onClick={openCost}>Log cost</Button>
      </div>
      {error && <p role="alert" className="m-0 mt-3 text-ui-body text-alert-fg">{error}</p>}
      {open === "source" && (
        <SourceDialog title="Add source" fields={SOURCE_FIELDS} initial={{ source_type: "phone_tracking", cost_type: "per_month" }}
          save={(form) => post("/admin/leads/sources", form)} onClose={close} onSaved={onSaved} />
      )}
      {open === "cost" && (
        <SourceDialog title="Log cost" fields={costFields(sources)} initial={{ cost_category: "monthly_fee" }}
          save={({ sourceId, ...cost }) => post(`/admin/leads/sources/${sourceId}/cost`, cost)} onClose={close} onSaved={onSaved} />
      )}
    </div>
  );
}
