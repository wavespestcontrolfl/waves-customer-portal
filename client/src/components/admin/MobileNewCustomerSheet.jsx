// One sticky save control keeps the form usable above the phone keyboard.
// Submits to the existing /admin/customers/quick-add endpoint. That endpoint
// accepts first/last name, phone, email, address (line 1), city, state, zip,
// and profile label, including the optional unit/apartment line.

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import AddressAutocomplete, { sameAutocompleteAddress } from "../AddressAutocomplete";
import useModalFocus from "../../hooks/useModalFocus";
import { PROPERTY_LABEL_OPTIONS } from "../../lib/customerFormOptions";
import { Field } from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function ringClass() {
  return (
    "block box-border w-full bg-white text-16 text-zinc-900 border-hairline border-zinc-300 rounded-md px-4 " +
    "focus:outline-none focus:border-zinc-900 focus:ring-1 focus:ring-zinc-900 u-focus-ring"
  );
}

function formFromInitialValues(initialValues = null) {
  const initialPhone = String(initialValues?.phone || "");
  const localPhone = /^\+1\d{10}$/.test(initialPhone)
    ? initialPhone.slice(2)
    : initialPhone;
  return {
    firstName: initialValues?.firstName || "",
    lastName: initialValues?.lastName || "",
    phone: localPhone,
    email: initialValues?.email || "",
    addressLine1: initialValues?.address || "",
    addressLine2: initialValues?.addressLine2 || "",
    city: initialValues?.city || "",
    state: initialValues?.state || "FL",
    zip: initialValues?.zip || "",
    profileLabel: initialValues?.profileLabel || "Primary",
    customProfileLabel: initialValues?.customProfileLabel || "",
    leadSource: initialValues?.leadSource || "manual_entry",
    pipelineStage: initialValues?.pipelineStage || "new_lead",
    tags: Array.isArray(initialValues?.tags) ? initialValues.tags : [],
    notes: initialValues?.notes || "",
  };
}

// Fields whose edit invalidates a pending phone-match confirmation.
const PHONE_MATCH_SENSITIVE_FIELDS = new Set([
  "phone",
  "addressLine1",
  "addressLine2",
  "city",
  "state",
  "zip",
]);

// A blank box is left out of the request.
const typed = (value) => value.trim() || undefined;

export default function MobileNewCustomerSheet({
  open,
  onClose,
  onCreated,
  initialValues = null,
}) {
  const [form, setForm] = useState(() => formFromInitialValues(initialValues));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  // 409 phone-match conflict from quick-add ({ code, match }) — the admin
  // picks attach / duplicate / separate account and we resave with the flag.
  const [phoneMatch, setPhoneMatch] = useState(null);
  // Closing mid-save would hide a refusal, or a customer who was just created.
  const close = () => { if (!submitting) onClose?.(); };
  const sheetRef = useModalFocus(open, close);

  const set = (k, v) => {
    // A pending phone-match confirmation is only valid for the phone/address
    // the admin saw it for — editing either invalidates it.
    if (PHONE_MATCH_SENSITIVE_FIELDS.has(k)) setPhoneMatch(null);
    // A unit typed after the street was edited belongs to the new street, not to the last address looked up.
    const newStreetUnit = (p) => k === "addressLine2" && p.unitAddress?.line1 !== p.addressLine1;
    setForm((p) => ({ ...p, [k]: v, ...(newStreetUnit(p) && { unitAddress: null }) }));
  };

  // Server quick-add only requires first name and phone; last name can be filled later.
  const canSave = useMemo(
    () => form.firstName.trim() && form.phone.trim(),
    [form.firstName, form.phone],
  );

  useEffect(() => {
    if (open) {
      setForm(formFromInitialValues(initialValues));
      setError(null);
      setPhoneMatch(null);
    }
  }, [open, initialValues]);

  useEffect(() => {
    if (phoneMatch || error) sheetRef.current?.querySelector("[data-save-feedback]")?.scrollIntoView?.({ block: "center" });
  }, [phoneMatch, error, sheetRef]);

  if (!open) return null;

  // `save` takes explicit confirm flags; `handleSave` stays the zero-arg
  // onClick handler so a click event never leaks into the request body.
  async function save(extraFlags = {}) {
    if (!canSave || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const r = await fetch(`${API_BASE}/admin/customers/quick-add`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          phone: form.phone.trim(),
          email: typed(form.email),
          address: typed(form.addressLine1),
          addressLine2: typed(form.addressLine2),
          city: typed(form.city),
          state: typed(form.state),
          zip: typed(form.zip),
          profileLabel:
            form.profileLabel === "__custom__"
              ? typed(form.customProfileLabel)
              : typed(form.profileLabel),
          leadSource: form.leadSource,
          pipelineStage: form.pipelineStage,
          tags: form.tags,
          notes: typed(form.notes),
          ...extraFlags,
        }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        if (r.status === 409 && ["DUPLICATE_PROFILE", "PHONE_MATCH_CONFIRM"].includes(body.code)) {
          setPhoneMatch(body);
          return;
        }
        throw new Error(body.message || body.error || `HTTP ${r.status}`);
      }
      const data = await r.json();
      setPhoneMatch(null);
      onCreated?.(data.customer);
      onClose?.();
    } catch (e) {
      setError(e.message || "Failed to create customer");
    } finally {
      setSubmitting(false);
    }
  }

  const handleSave = () => save();

  return createPortal(
    <div
      ref={sheetRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-new-customer-title"
      className="fixed inset-0 z-[110] bg-white overflow-y-auto md:hidden"
      style={{ fontFamily: "Roboto, Arial, sans-serif" }}
    >
      {/* Sticky header: X left, Save pill right. 56px tall. */}
      <div
        className="box-border sticky top-0 bg-white flex items-center gap-3 px-3 border-b border-zinc-200"
        style={{
          height: "calc(56px + env(safe-area-inset-top, 0px))",
          paddingTop: "env(safe-area-inset-top, 0px)",
          zIndex: 2,
        }}
      >
        {" "}
        <button
          type="button"
          onClick={close}
          disabled={submitting}
          aria-label="Close"
          className="appearance-none border-0 flex items-center justify-center rounded-full bg-zinc-100 u-focus-ring text-zinc-900"
          style={{ width: 44, height: 44 }}
        >
          {" "}
          <X size={20} strokeWidth={1.75} />{" "}
        </button>{" "}
        <h1 id="mobile-new-customer-title" className="flex-1 m-0 text-18 font-medium text-ink-primary">New customer</h1>
        <button
          type="button"
          onClick={handleSave}
          disabled={!canSave || submitting}
          className="appearance-none border-0 rounded-full font-medium u-focus-ring"
          style={{
            padding: "8px 18px",
            minHeight: 44,
            fontSize: 15,
            background: canSave ? "#ffd700" : "#F4F4F5",
            color: canSave ? "#04395e" : "#52525b",
            opacity: submitting ? 0.6 : 1,
          }}
        >
          {submitting ? "Saving…" : "Save"}
        </button>{" "}
      </div>{" "}
      <div
        className="px-5 mx-auto"
        style={{
          maxWidth: 560,
          paddingBottom: "calc(32px + env(safe-area-inset-bottom, 0px))",
        }}
      >
        <p className="my-4 text-14 text-ink-secondary">Only first name and phone number are required.</p>
        <div className="mb-3 grid grid-cols-2 gap-3">
          <Field id="mobile-new-customer-first-name" label="First name">
            <input
              className={ringClass()}
              style={{ height: 48 }}
              placeholder="First name"
              value={form.firstName}
              onChange={(e) => set("firstName", e.target.value)}
              autoComplete="given-name" required
            />
          </Field>
          <Field id="mobile-new-customer-last-name" label="Last name">
            <input
              className={ringClass()}
              style={{ height: 48 }}
              placeholder="Last name"
              value={form.lastName}
              onChange={(e) => set("lastName", e.target.value)}
              autoComplete="family-name"
            />
          </Field>
        </div>
        <div className="flex flex-col gap-3">
          <div className="ui-field">
            <label className="ui-label" htmlFor="mobile-new-customer-phone">
              Phone number
            </label>
            <div
              className={ringClass() + " flex items-center gap-2"}
              style={{ height: 48, paddingLeft: 14, paddingRight: 14 }}
            >
              <span className="text-16 text-zinc-500" style={{ lineHeight: 1 }}>
                +1
              </span>
              <input
                id="mobile-new-customer-phone"
                type="tel"
                inputMode="tel"
                placeholder="Phone number"
                className="min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 text-16 outline-none shadow-none"
                style={{ border: 0, boxShadow: "none" }}
                value={form.phone}
                onChange={(e) => set("phone", e.target.value)}
                autoComplete="tel" required
              />
            </div>
          </div>
          <Field id="mobile-new-customer-email" label="Email address">
            <input
              className={ringClass()}
              style={{ height: 48 }}
              type="email"
              inputMode="email"
              placeholder="Email address"
              value={form.email}
              onChange={(e) => set("email", e.target.value)}
              autoComplete="email"
            />
          </Field>
        </div>
        <h2 className="mt-5 mb-3 border-t border-zinc-200 pt-4 text-16 font-medium text-ink-primary">Service address</h2>
        <div className="flex flex-col gap-3">
          <Field id="mobile-new-customer-address-line-1" label="Address line 1">
            <AddressAutocomplete
              className={ringClass()}
              style={{ height: 48 }}
              placeholder="Address line 1"
              value={form.addressLine1}
              onChange={(value) => set("addressLine1", value)}
              onSelect={(parts) => {
                // Autocomplete bypasses `set`, so clear the pending phone-match
                // confirmation here too — it was shown for the old address.
                setPhoneMatch(null);
                setForm((p) => ({
                  ...p,
                  addressLine1: parts.line1 || parts.formatted || p.addressLine1,
                  // Leaving the street box looks the address up again, and the box already shows the new text:
                  // so compare with the address that the unit belongs to. The same address keeps its unit.
                  addressLine2: parts.line2 || (!p.unitAddress || sameAutocompleteAddress(p.unitAddress, parts) ? p.addressLine2 : ""),
                  unitAddress: parts,
                  city: parts.city || p.city,
                  state: parts.state || p.state || "FL",
                  zip: parts.zip || p.zip,
                }));
              }}
            />
          </Field>
          <Field id="mobile-new-customer-address-line-2" label="Address line 2">
            <input
              className={ringClass()}
              style={{ height: 48 }}
              placeholder="Unit, suite or apartment"
              value={form.addressLine2}
              onChange={(e) => set("addressLine2", e.target.value)}
              autoComplete="address-line2"
            />
          </Field>
          <Field id="mobile-new-customer-city" label="City">
            <input
              className={ringClass()}
              style={{ height: 48 }}
              placeholder="City"
              value={form.city}
              onChange={(e) => set("city", e.target.value)}
              autoComplete="address-level2"
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="mobile-new-customer-state" label="State">
              <input
                className={ringClass()}
                style={{ height: 48 }}
                placeholder="State"
                value={form.state}
                onChange={(e) => set("state", e.target.value.toUpperCase().slice(0, 2))}
                autoComplete="address-level1"
              />
            </Field>
            <Field id="mobile-new-customer-zip" label="ZIP">
              <input
                className={ringClass()}
                style={{ height: 48 }}
                inputMode="numeric"
                placeholder="ZIP"
                value={form.zip}
                onChange={(e) => set("zip", e.target.value)}
                autoComplete="postal-code"
              />
            </Field>
          </div>
          <Field id="mobile-new-customer-property-label" label="Property label">
            <select
              className={ringClass()}
              style={{ height: 48 }}
              value={form.profileLabel}
              onChange={(e) => set("profileLabel", e.target.value)}
            >
              {PROPERTY_LABEL_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>
          {form.profileLabel === "__custom__" && (
            <Field
              id="mobile-new-customer-custom-property-label"
              label="Custom property label"
            >
              <input
                className={ringClass()}
                style={{ height: 48 }}
                placeholder="Rental - Cape Coral"
                value={form.customProfileLabel}
                onChange={(e) => set("customProfileLabel", e.target.value)}
              />
            </Field>
          )}
        </div>
        {phoneMatch && (
          <div
            className="mt-5 rounded-md border-hairline border-zinc-300 bg-zinc-50 p-3 flex flex-col gap-3"
            role="status" data-save-feedback
            style={{ fontSize: 14 }}
          >
            <div className="text-zinc-900">
              This phone belongs to{" "}
              <strong>{phoneMatch.match?.name || "an existing customer"}</strong>
              {phoneMatch.match?.address ? ` at ${phoneMatch.match.address}` : ""}
              .{" "}
              {phoneMatch.code === "DUPLICATE_PROFILE"
                ? "They already have a profile at this address — saving again would create a duplicate."
                : "Attach this address to their account as an additional property, or create a separate account."}
            </div>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                save(
                  phoneMatch.code === "DUPLICATE_PROFILE"
                    ? {
                        confirmDuplicate: true,
                        confirmMatchedAccountId: phoneMatch.match?.accountId,
                      }
                    : {
                        confirmAttach: true,
                        confirmMatchedAccountId: phoneMatch.match?.accountId,
                      },
                )
              }
              className="appearance-none border-0 w-full rounded-full bg-zinc-900 text-white font-semibold u-focus-ring"
              style={{ minHeight: 44, fontSize: 15 }}
            >
              {phoneMatch.code === "DUPLICATE_PROFILE"
                ? "Create duplicate profile"
                : "Attach as additional property"}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => save({ forceNewAccount: true, ignorePhoneMatch: true })}
              className="appearance-none border-0 w-full rounded-full bg-zinc-100 text-zinc-900 font-semibold u-focus-ring"
              style={{ minHeight: 44, fontSize: 15 }}
            >
              Create separate account
            </button>
            <button
              type="button"
              onClick={() => setPhoneMatch(null)}
              className="appearance-none border-solid w-full rounded-full bg-white text-zinc-900 border-hairline border-zinc-300 u-focus-ring"
              style={{ minHeight: 44, fontSize: 15 }}
            >
              Cancel
            </button>
          </div>
        )}
        {error && (
          <div
            role="alert" data-save-feedback
            className="mt-5 rounded-md border-hairline border-alert-fg/30 bg-alert-bg p-3 text-alert-fg"
            style={{ fontSize: 14 }}
          >
            {error}
          </div>
        )}
      </div>{" "}
    </div>,
    document.body,
  );
}
