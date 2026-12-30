// admin-ui-standard: v1
// The New customer form for phone and desktop. POST /admin/customers stores the customer.
// A technician has the contact boxes and a note (owner 2026-12-26); the office's own boxes are not shown.
import { useState } from "react";
import { X } from "lucide-react";
import AddressAutocomplete, { sameAutocompleteAddress } from "../AddressAutocomplete";
import { adminFetch } from "../../lib/adminFetch";
import {
  CUSTOMER_TAG_OPTIONS, LEAD_SOURCE_OPTIONS, PROPERTY_LABEL_OPTIONS, normalizeCustomerTag,
} from "../../lib/customerFormOptions";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle,
  Field, Input, Select, Textarea, inputStyles, useConfirmDialog, useUiDensity,
} from "../ui";
import { requestReason } from "../../lib/requestReason";

const EMPTY_FORM = {
  firstName: "", lastName: "", phone: "", email: "",
  address: "", addressLine2: "", city: "", state: "FL", zip: "",
  profileLabel: "Primary", customProfileLabel: "",
  leadSource: "manual_entry", pipelineStage: "new_lead", tags: [], customTag: "", notes: "",
};
const HALF = "col-span-2 sm:col-span-1";
// The office saw a phone match for this phone and address, so a change of either asks again.
const PHONE_MATCH_FIELDS = new Set(["phone", "address", "addressLine2", "city", "state", "zip"]);
// The server's answers for a phone that is already on an account.
const PHONE_MATCH_CODES = new Set(["DUPLICATE_PROFILE", "PHONE_MATCH_CONFIRM"]);
// A blank box is left out of the request.
const typed = (value) => value.trim() || undefined;
const words = (value) => value.replace(/_/g, " ");

function startingForm(initialValues) {
  const phone = String(initialValues?.phone || "");
  return { ...EMPTY_FORM, ...initialValues, phone: /^\+1\d{10}$/.test(phone) ? phone.slice(2) : phone };
}

function requestBody(form) {
  return {
    firstName: form.firstName.trim(),
    lastName: typed(form.lastName),
    phone: form.phone.trim(),
    email: typed(form.email),
    addressLine1: typed(form.address),
    addressLine2: typed(form.addressLine2),
    city: typed(form.city),
    state: typed(form.state),
    zip: typed(form.zip),
    profileLabel: typed(form.profileLabel === "__custom__" ? form.customProfileLabel : form.profileLabel),
    leadSource: form.leadSource,
    pipelineStage: form.pipelineStage,
    tags: [...new Set([...form.tags, normalizeCustomerTag(form.customTag)])].filter(Boolean),
    notes: typed(form.notes),
  };
}

function withChosenAddress(form, parts) {
  // Leaving the street box looks the address up again, and the box already shows the new text:
  // so compare with the address that the unit belongs to. The same address keeps its unit.
  const keepsUnit = !form.unitAddress || sameAutocompleteAddress(form.unitAddress, parts);
  return {
    ...form,
    address: parts.line1 || parts.formatted || form.address,
    addressLine2: parts.line2 || (keepsUnit ? form.addressLine2 : ""),
    unitAddress: parts,
    city: parts.city || form.city,
    state: parts.state || form.state,
    zip: parts.zip || form.zip,
  };
}

function PhoneMatchStep({ answer: { match, code }, saving, onSave, onCancel }) {
  const duplicate = code === "DUPLICATE_PROFILE";
  const confirmed = { [duplicate ? "confirmDuplicate" : "confirmAttach"]: true, confirmMatchedAccountId: match?.accountId };
  return (
    <>
      <div role="status" className="shrink-0 border-t border-hairline border-zinc-200 px-5 pt-3 text-14 text-ink-primary">
        This phone belongs to <strong>{match?.name || "an existing customer"}</strong>
        {match?.address ? ` at ${match.address}` : ""}.{" "}
        {duplicate
          ? "They already have a profile at this address — saving again would create a duplicate."
          : "Attach this address to their account as an additional property, or create a separate account."}
      </div>
      <DialogFooter>
        <Button type="button" disabled={saving} onClick={() => onSave(confirmed)}>{duplicate ? "Create duplicate profile" : "Attach as additional property"}</Button>
        <Button type="button" disabled={saving} onClick={() => onSave({ forceNewAccount: true, ignorePhoneMatch: true })}>Create separate account</Button>
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
      </DialogFooter>
    </>
  );
}

function TagFields({ form, set }) {
  const add = (value) => {
    const tag = normalizeCustomerTag(value);
    if (tag && !form.tags.includes(tag)) set("tags", [...form.tags, tag]);
  };
  return (
    <>
      <Field label="Tags" className={HALF}>
        <Select value="" onChange={(e) => add(e.target.value)}>
          <option value="">Add a tag</option>
          {CUSTOMER_TAG_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
      </Field>
      <Field label="Custom tag" className={HALF}>
        <Input
          value={form.customTag}
          onChange={(e) => set("customTag", e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== ",") return;
            e.preventDefault();
            add(form.customTag);
            set("customTag", "");
          }}
        />
      </Field>
      {form.tags.length > 0 && (
        <div className="col-span-2 flex flex-wrap gap-2">
          {form.tags.map((tag) => (
            <Button key={tag} variant="ghost" aria-label={`Remove ${words(tag)}`} onClick={() => set("tags", form.tags.filter((t) => t !== tag))}>
              {words(tag)}<X size={16} aria-hidden="true" />
            </Button>
          ))}
        </div>
      )}
    </>
  );
}

// What the office alone chooses: the property's label, where the lead came from, the stage and the tags.
function OfficeFields({ form, set, bind, stages }) {
  return (
    <>
      <Field label="Property label" className={HALF}>
        <Select {...bind("profileLabel")}>
          {PROPERTY_LABEL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
      </Field>
      {form.profileLabel === "__custom__" && <Field label="Custom property label" className={HALF}><Input {...bind("customProfileLabel")} /></Field>}
      <Field label="Lead source" className={HALF}>
        <Select {...bind("leadSource")}>{LEAD_SOURCE_OPTIONS.map((source) => <option key={source} value={source}>{words(source)}</option>)}</Select>
      </Field>
      <Field label="Pipeline stage" className={HALF}>
        <Select {...bind("pipelineStage")}>{stages.map((stage) => <option key={stage.key} value={stage.key}>{stage.label}</option>)}</Select>
      </Field>
      <TagFields form={form} set={set} />
    </>
  );
}

// Closing a form that holds unsaved typing asks first. Mid-save it stays open: closing would
// hide a refusal, or a customer who was just created.
function useCloseQuestion({ form, saving, onClose }) {
  const [start] = useState(form);
  const [confirm, closeQuestion] = useConfirmDialog();
  async function close() {
    if (saving) return;
    const edited = JSON.stringify(requestBody(form)) !== JSON.stringify(requestBody(start));
    if (!edited || await confirm("What you typed is not saved and will be lost.", {
      title: "Close without saving?", confirmLabel: "Close without saving", cancelLabel: "Keep editing",
    })) onClose();
  }
  return { close, closeQuestion };
}

export default function NewCustomerDialog({ onClose, onCreated, initialValues = null, stages, technician = false }) {
  const density = useUiDensity();
  const [form, setForm] = useState(() => startingForm(initialValues));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [phoneMatch, setPhoneMatch] = useState(null);
  const { close, closeQuestion } = useCloseQuestion({ form, saving, onClose });

  const set = (key, value) => {
    if (PHONE_MATCH_FIELDS.has(key)) setPhoneMatch(null);
    // A unit typed after the street was edited belongs to the new street, not to the last address looked up.
    setForm((p) => ({ ...p, [key]: value, ...(key === "addressLine2" && p.unitAddress?.line1 !== p.address && { unitAddress: null }) }));
  };
  const bind = (key) => ({ value: form[key], onChange: (e) => set(key, e.target.value) });

  async function save(flags = {}) {
    setSaving(true);
    setError("");
    try {
      const r = await adminFetch("/admin/customers", { method: "POST", body: { ...requestBody(form), ...flags } });
      const body = await r.json().catch(() => ({}));
      if (PHONE_MATCH_CODES.has(body.code)) return setPhoneMatch(body);
      if (!r.ok) throw new Error(requestReason(body.message || body.error, r.status, "POST"));
      onCreated(body);
      onClose();
    } catch (err) {
      setError(`The customer was not saved: ${err.message}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onClose={close} size="md">
      <DialogHeader><DialogTitle>New customer</DialogTitle></DialogHeader>
      <form onSubmit={(e) => { e.preventDefault(); if (!saving) save(); }}>
        <DialogBody className="grid grid-cols-2 content-start gap-3">
          <Field label="First name" required><Input {...bind("firstName")} autoComplete="given-name" /></Field>
          <Field label="Last name"><Input {...bind("lastName")} autoComplete="family-name" /></Field>
          <Field label="Phone number" required className={HALF}><Input type="tel" {...bind("phone")} autoComplete="tel" /></Field>
          <Field label="Email address" className={HALF}><Input type="email" {...bind("email")} autoComplete="email" /></Field>
          <Field label="Address" required={technician} className="col-span-2">
            <AddressAutocomplete
              appearance="admin"
              className={inputStyles({ density })}
              placeholder=""
              value={form.address}
              onChange={(value) => set("address", value)}
              onSelect={(parts) => { setPhoneMatch(null); setForm((p) => withChosenAddress(p, parts)); }}
            />
          </Field>
          <Field label="Unit, suite or apartment" className={HALF}><Input {...bind("addressLine2")} autoComplete="address-line2" /></Field>
          <Field label="City" className={HALF}><Input {...bind("city")} autoComplete="address-level2" /></Field>
          <Field label="State"><Input value={form.state} onChange={(e) => set("state", e.target.value.toUpperCase().slice(0, 2))} autoComplete="address-level1" /></Field>
          <Field label="ZIP"><Input inputMode="numeric" {...bind("zip")} autoComplete="postal-code" /></Field>
          {!technician && <OfficeFields form={form} set={set} bind={bind} stages={stages} />}
          <Field label="Notes" className="col-span-2"><Textarea rows={3} {...bind("notes")} /></Field>
        </DialogBody>
        {error && <ActionFeedback error className="mx-5 mb-3 shrink-0">{error}</ActionFeedback>}
        {phoneMatch ? (
          <PhoneMatchStep answer={phoneMatch} saving={saving} onSave={save} onCancel={() => setPhoneMatch(null)} />
        ) : (
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={saving || !form.firstName.trim() || !form.phone.trim()}>{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        )}
      </form>
      {closeQuestion}
    </Dialog>
  );
}
