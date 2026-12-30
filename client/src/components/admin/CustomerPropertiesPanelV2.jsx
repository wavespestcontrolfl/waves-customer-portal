// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import PropertyServiceAreas from "../tech/PropertyServiceAreas";
import PropertyFertilizerMap from "../tech/PropertyFertilizerMap";
import AddressAutocomplete, { sameAutocompleteAddress } from "../AddressAutocomplete";
import { ActionFeedback, Field, Input, inputStyles, useUiDensity, Select, Button, Card, CardBody, Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter } from "../ui";
import { OCCUPANCY_OPTIONS, RELATIONSHIP_OPTIONS } from "../../lib/contact-roles";
import { adminFetch } from "../../utils/admin-fetch";
import CustomerSameFamilySection from "./CustomerSameFamilySection";
import { swipeHold } from "./PageSwipe";

// customer_properties column widths (server PROPERTY_FIELD_LIMITS mirrors
// migration 20260629000001); the server 400s past these too.
const LIMITS = { address_line1: 200, address_line2: 100, city: 50, zip: 10, label: 100 };
const PROPERTY_LABEL_MAX = LIMITS.label;

const EMPTY_FORM = {
  address_line1: "",
  address_line2: "",
  city: "",
  state: "FL",
  zip: "",
  occupancy_type: "unknown",
  relationship: "",
  label: "",
};

function formatPropertyAddress(p) {
  const street = [p.address_line1, p.address_line2].filter(Boolean).join(", ");
  const locality = [p.city, [p.state, p.zip].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(" ");
  return [street, locality].filter(Boolean).join(", ");
}

function selectedCoordinates(selected, form) {
  if (!selected || selected.lat == null || selected.lng == null) return {};
  const same = (a, b) => String(a || "").toLowerCase().replace(/[^a-z0-9]/g, "") === String(b || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const unchanged = same(selected.line1, form.address_line1) && same(selected.city, form.city) && same(selected.state, form.state)
    && String(selected.zip || "").slice(0, 5) === String(form.zip || "").slice(0, 5);
  return unchanged ? { latitude: selected.lat, longitude: selected.lng } : {};
}

// The reclaimed-water control. A person's answer (office or customer) is shown as the choice; with no
// answer the control reads "Automatic" and the line under it says what the county meter match found.
const ROW_CHOICES = [
  { name: "Relationship", key: "relationship", options: RELATIONSHIP_OPTIONS, blank: "" },
  { name: "Occupancy", key: "occupancy_type", options: OCCUPANCY_OPTIONS, blank: "unknown" },
];

function reclaimedChoice(p) {
  if (p.reclaimed_water_source === "office" || p.reclaimed_water_source === "customer") return p.reclaimed_water ? "yes" : "no";
  return "";
}
// What a reclaimed answer does: half nitrogen, only on lawn visits the plan actually halves (a v13 program visit; a bag that carries the
// pre-emergent or the winter potassium keeps its full rate), so the line says "eligible v13 lawn visits", never "lawn visits".
const HALF_N = "Half nitrogen on eligible v13 lawn visits.";
// Not "full nitrogen": other plan rules (a mapped fungus area) can still lower a dose, so the line says only what reclaimed water does not do.
const FULL_N = "No reclaimed-water nitrogen cut.";
function reclaimedHint(p) {
  const said = p.reclaimed_water ? "reclaimed" : "not reclaimed";
  const effect = p.reclaimed_water ? HALF_N : FULL_N;
  // An answer kept from a customer record merged into this one: shown as the choice, so "Automatic" can clear it.
  if (p.reclaimed_water_inherited) return `From a merged customer record: ${p.reclaimed_water_source === "customer" ? "customer" : "office"} said ${said}. ${effect}`;
  if (p.reclaimed_water_source === "customer") return `Customer said ${said}. ${effect}`;
  if (p.reclaimed_water_source === "office") return `Office said ${said}. ${effect}`;
  if (p.reclaimed_water === true) return `County meter found at this address. ${HALF_N}`;
  // The county job stamps its check time on a property at no meter (answer and source stay empty).
  if (p.reclaimed_water === false || (p.reclaimed_water == null && p.reclaimed_water_checked_at)) return `No county reclaimed meter at this address. ${FULL_N}`;
  return `Not checked against the county meters. ${FULL_N}`;
}

function PropertyMenus({ property: p, disabled, onChoice, onReclaimed }) {
  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {ROW_CHOICES.map(({ name, key, options, blank }) => (
          <Field key={key} label={name}>
            <Select aria-label={`${name} for ${p.address_line1}`} value={p[key] || blank} disabled={disabled}
              onChange={(e) => onChoice(p.id, { [key]: e.target.value || null })}>
              {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
          </Field>
        ))}
      </div>
      <div data-testid="reclaimed-water-control">
        <Field label="Reclaimed water">
          <Select aria-label={`Reclaimed water for ${p.address_line1}`} value={reclaimedChoice(p)} disabled={disabled}
            onChange={(e) => onReclaimed(p.id, e.target.value)}>
            <option value="">Automatic</option>
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </Select>
        </Field>
        <p className="mt-1 text-14 text-ink-secondary">{reclaimedHint(p)}</p>
      </div>
    </>
  );
}

// What a reader who cannot change a home sees in place of the menus. What nobody has recorded is left out.
function PropertyFacts({ property }) {
  const facts = ROW_CHOICES.filter(({ key, blank }) => property[key] && property[key] !== blank)
    .map(({ name, key, options }) => [name, options.find((o) => o.value === property[key])?.label || property[key]]);
  if (property.label) facts.unshift(["Label", property.label]);
  if (property.reclaimed_water != null || property.reclaimed_water_checked_at) facts.push(["Reclaimed water", reclaimedHint(property)]);
  return (
    <dl className="text-14">
      {facts.map(([name, value]) => (
        <div key={name} className="flex gap-2 py-1"><dt className="shrink-0 text-ink-secondary">{name}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

/**
 * Service addresses on file for one customer (customer_properties). Reads
 * GET /admin/customers/:id/properties; adds via POST; edits occupancy/label
 * via PATCH — the same admin-only endpoints the call pipeline's manual lane
 * uses, so the dedupe / primary-fence rules are the server's, not ours.
 *
 * Writes (add, occupancy, label) share ONE lock — a single request in flight,
 * every write control disabled meanwhile — because each response replaces
 * the list.
 *
 * The PRIMARY row is the customer's default service address (it mirrors
 * customers.address_*). For a property manager that is NOT a residence —
 * the panel says so instead of letting the star imply "lives here".
 */
export default function CustomerPropertiesPanelV2({
  customerId,
  contactRole,
  primaryAddress = null,
  canEdit = false,
  // Any value the parent changes when the profile address is saved (the PUT
  // path syncs the primary customer_properties row) — the panel refetches so
  // the primary row never lags the refreshed profile.
  refreshToken = "",
  // Called after a successful add. Adding the FIRST address to an
  // address-less profile makes it primary and mirrors it into
  // customers.address_* server-side — the parent must reload so the
  // header/map don't keep rendering the stale (empty) profile address.
  onChanged = null,
  onPropertiesLoaded = null,
}) {
  const density = useUiDensity();
  const [properties, setProperties] = useState([]);
  // Resolved once from the list response: a dark feature mounts no row editors.
  const [serviceAreasEnabled, setServiceAreasEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const selectedAddressRef = useRef(null);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [rowBusy, setRowBusy] = useState(null);
  const rowMutationSeq = useRef(0);
  const [rowErr, setRowErr] = useState("");
  const [canChangePrimary, setCanChangePrimary] = useState(false);
  const [primaryPreview, setPrimaryPreview] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const primaryPreviewSeq = useRef(0);
  const activeCustomer = useRef(customerId);
  activeCustomer.current = customerId;
  // Inline label editing: { id, value } while a row's label input is open.
  const [labelEdit, setLabelEdit] = useState(null);
  // ONE write lock for additions and row edits: every response replaces the
  // whole list, so an overlapping POST and PATCH could let an older snapshot
  // land last and hide the new row / revert the edit.
  const writeBusy = saving || !!rowBusy || previewBusy;

  useEffect(() => {
    onPropertiesLoaded?.(properties);
  }, [properties, onPropertiesLoaded]);

  useEffect(() => {
    rowMutationSeq.current += 1;
    setRowBusy(null);
    setRowErr("");
    return () => { rowMutationSeq.current += 1; };
  }, [customerId]);

  useEffect(() => {
    primaryPreviewSeq.current += 1;
    if (!customerId) return undefined;
    let cancelled = false;
    setLoading(true);
    setLoadErr("");
    setCanChangePrimary(false);
    setServiceAreasEnabled(false);
    setPrimaryPreview(null);
    // A refreshed preview is obsolete; an in-flight write still owns its lock.
    setPreviewBusy(false);
    adminFetch(`/admin/customers/${customerId}/properties`)
      .then((d) => {
        if (!cancelled) {
          setProperties(Array.isArray(d.properties) ? d.properties : []);
          setCanChangePrimary(d.canChangePrimary === true);
          setServiceAreasEnabled(d.propertyServiceAreas === true);
        }
      })
      .catch((e) => {
        if (!cancelled) setLoadErr(e.message || "Could not load properties");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      primaryPreviewSeq.current += 1;
    };
  }, [customerId, refreshToken, attempt]);

  const submitAdd = async (e) => {
    e.preventDefault();
    setSaveErr("");
    if (!form.address_line1.trim() || !form.city.trim() || !form.zip.trim()) {
      setSaveErr("Street, city and ZIP are required.");
      return;
    }
    // Required: the server defaults a missing state to FL, so an empty field
    // must be a visible validation error rather than a silent Florida.
    const stateCode = form.state.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(stateCode)) {
      setSaveErr("State is required as a two-letter code (e.g. FL).");
      return;
    }
    if (writeBusy) return;
    setSaving(true);
    try {
      const d = await adminFetch(`/admin/customers/${customerId}/properties`, {
        method: "POST",
        body: JSON.stringify({
          address_line1: form.address_line1.trim(),
          address_line2: form.address_line2.trim() || null,
          city: form.city.trim(),
          state: stateCode,
          zip: form.zip.trim(),
          // The selected address's coordinates, only while the typed street, city and ZIP are still the ones selected (an edited address would
          // otherwise keep the old pin); the server validates them and ignores a bad pair. The
          // coordinates feed the reclaimed-water meter match.
          ...selectedCoordinates(selectedAddressRef.current, form),
          occupancy_type: form.occupancy_type || "unknown",
          relationship: form.relationship || null,
          label: form.label.trim() || null,
        }),
      });
      setProperties(Array.isArray(d.properties) ? d.properties : []);
      setForm(EMPTY_FORM);
      setAdding(false);
      if (typeof onChanged === "function") {
        try {
          await onChanged();
        } catch {
          /* the list above is already fresh — a profile reload miss is not a save failure */
        }
      }
    } catch (err) {
      setSaveErr(err.message || "Could not add property");
    } finally {
      setSaving(false);
    }
  };

  // One PATCH at a time: every response replaces the whole list, so two
  // in-flight edits could let an older snapshot overwrite the newer one.
  // All row controls are disabled while rowBusy is set (see below).
  const patchRow = async (propertyId, patch) => {
    if (writeBusy) return;
    const seq = ++rowMutationSeq.current;
    setRowBusy(propertyId);
    setRowErr("");
    try {
      const d = await adminFetch(
        `/admin/customers/${customerId}/properties/${propertyId}`,
        { method: "PATCH", body: JSON.stringify(patch) },
      );
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setProperties(Array.isArray(d.properties) ? d.properties : []);
    } catch (err) {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setRowErr(err.message || "Could not update property");
    } finally {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setRowBusy(null);
    }
  };

  // The office answer for the reclaimed-water control: "yes", "no", or "" to hand the property back to the county meter match.
  // Same one-write lock and list replacement as patchRow.
  const putReclaimed = async (propertyId, choice) => {
    if (writeBusy) return;
    const seq = ++rowMutationSeq.current;
    setRowBusy(propertyId);
    setRowErr("");
    try {
      const d = await adminFetch(
        `/admin/customers/${customerId}/properties/${propertyId}/reclaimed-water`,
        { method: "PUT", body: JSON.stringify({ reclaimed: choice === "" ? null : choice === "yes" }) },
      );
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setProperties(Array.isArray(d.properties) ? d.properties : []);
    } catch (err) {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setRowErr(err.message || "Could not update reclaimed water");
    } finally {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setRowBusy(null);
    }
  };

  const commitLabel = async () => {
    if (!labelEdit) return;
    const { id, value } = labelEdit;
    const current = properties.find((p) => p.id === id);
    const next = value.trim();
    setLabelEdit(null);
    if (!current || (current.label || "") === next) return;
    await patchRow(id, { label: next || null });
  };

  const onLabelKey = (e) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    if (e.key === "Enter") {
      commitLabel();
      return;
    }
    // The 360 drawer closes on a window-level Escape: cancelling a label edit must not close the profile.
    e.stopPropagation();
    e.nativeEvent?.stopImmediatePropagation?.();
    setLabelEdit(null);
  };

  const previewPrimary = async (propertyId) => {
    if (writeBusy) return;
    const seq = ++primaryPreviewSeq.current;
    setPreviewBusy(true);
    setRowErr("");
    try {
      const preview = await adminFetch(`/admin/customers/${customerId}/properties/${propertyId}/primary-preview`);
      if (seq === primaryPreviewSeq.current && activeCustomer.current === customerId) setPrimaryPreview({ ...preview, customerId, propertyId });
    } catch (err) {
      if (seq === primaryPreviewSeq.current && activeCustomer.current === customerId) setRowErr(err.message || "Could not preview the primary change");
    } finally {
      if (seq === primaryPreviewSeq.current && activeCustomer.current === customerId) setPreviewBusy(false);
    }
  };

  const confirmPrimary = async () => {
    if (writeBusy || !primaryPreview || primaryPreview.customerId !== customerId) return;
    const seq = ++rowMutationSeq.current;
    setRowBusy(primaryPreview.propertyId);
    setRowErr("");
    try {
      const d = await adminFetch(`/admin/customers/${customerId}/properties/${primaryPreview.propertyId}/primary`, {
        method: "POST", body: JSON.stringify({ expectedVersion: primaryPreview._version }),
      });
      if (seq !== rowMutationSeq.current || activeCustomer.current !== customerId) return;
      setProperties(Array.isArray(d.properties) ? d.properties : []);
      setPrimaryPreview(null);
      if (typeof onChanged === "function") {
        try { await onChanged(); } catch { /* saved list is already current */ }
      }
    } catch (err) {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) {
        setPrimaryPreview(null);
        setRowErr(err.message || "Could not change the primary property. Refresh to check its saved state.");
      }
    } finally {
      if (seq === rowMutationSeq.current && activeCustomer.current === customerId) setRowBusy(null);
    }
  };

  // For a property manager the primary row is the default service address, not a residence.
  const mayChangePrimary = canEdit && canChangePrimary;
  const primaryCopy = contactRole === "property_manager"
    ? { label: "Default", title: "Default service address" }
    : { label: "Primary", title: "Address on the profile" };

  return (
    <Card className="mb-4" data-testid="customer-properties-panel">
      <CardBody className="p-4">
        <div className="flex items-center justify-between gap-3 mb-2">
          <div className="text-16 font-semibold">
            Service addresses{properties.length > 0 ? ` (${properties.length})` : ""}
          </div>
          {canEdit && !adding && (
            <Button variant="primary" aria-label="Add service address" onClick={() => { selectedAddressRef.current = null; setAdding(true); }}>
              Add
            </Button>
          )}
        </div>
        {adding && (
          <form {...swipeHold(true)} aria-label="Add service address" onSubmit={submitAdd} className="mb-4 grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="sm:col-span-2">
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-line1">
                Street address
              </label>
              <AddressAutocomplete
                enabled={import.meta.env.VITE_GATE_ADMIN_ADDRESS_AUTOCOMPLETE === "true"}
                appearance="admin"
                geocodeOnBlur={false}
                id="cp-line1"
                className={inputStyles({ density })}
                maxLength={LIMITS.address_line1}
                value={form.address_line1}
                onChange={(value) => setForm((f) => ({ ...f, address_line1: value }))}
                onSelect={(parts) => {
                  const previous = selectedAddressRef.current;
                  selectedAddressRef.current = {
                    line1: parts.line1 || form.address_line1,
                    city: parts.city || form.city,
                    state: parts.state || form.state,
                    zip: parts.zip || form.zip,
                    // The picker's own coordinates for THIS selection (null when the lookup returned none).
                    lat: Number.isFinite(parts.lat) ? parts.lat : null,
                    lng: Number.isFinite(parts.lng) ? parts.lng : null,
                  };
                  setForm((f) => ({
                    ...f,
                    address_line1: parts.line1 || f.address_line1,
                    address_line2: parts.line2 || (!previous || sameAutocompleteAddress(previous, parts) ? f.address_line2 : ""),
                    city: parts.city || f.city,
                    state: parts.state || f.state,
                    zip: parts.zip || f.zip,
                  }));
                  document.getElementById("cp-line2")?.focus();
                }}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-line2">
                Unit / line 2
              </label>
              <Input
                id="cp-line2"
                maxLength={LIMITS.address_line2}
                value={form.address_line2}
                onChange={(e) => setForm((f) => ({ ...f, address_line2: e.target.value }))}
              />
            </div>
            <div>
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-city">
                City
              </label>
              <Input
                id="cp-city"
                maxLength={LIMITS.city}
                value={form.city}
                onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-state">
                  State
                </label>
                <Input
                  id="cp-state"
                  value={form.state}
                  maxLength={2}
                  placeholder="FL"
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      state: e.target.value.replace(/[^a-zA-Z]/g, "").toUpperCase().slice(0, 2),
                    }))
                  }
                />
              </div>
              <div>
                <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-zip">
                  ZIP
                </label>
                <Input
                  id="cp-zip"
                  maxLength={LIMITS.zip}
                  value={form.zip}
                  onChange={(e) => setForm((f) => ({ ...f, zip: e.target.value }))}
                />
              </div>
            </div>
            <div>
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-rel">
                Relationship
              </label>
              <Select
                id="cp-rel"
                value={form.relationship}
                onChange={(e) => setForm((f) => ({ ...f, relationship: e.target.value }))}
              >
                {RELATIONSHIP_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-occ">
                Occupancy
              </label>
              <Select
                id="cp-occ"
                value={form.occupancy_type}
                onChange={(e) => setForm((f) => ({ ...f, occupancy_type: e.target.value }))}
              >
                {OCCUPANCY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label className="text-14 font-medium text-ink-secondary block mb-1" htmlFor="cp-label">
                Label (optional)
              </label>
              <Input
                id="cp-label"
                maxLength={PROPERTY_LABEL_MAX}
                value={form.label}
                onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
              />
            </div>
            {saveErr && (
              <div className="sm:col-span-2 px-2 py-2 bg-alert-bg text-alert-fg rounded-xs text-14">
                {saveErr}
              </div>
            )}
            <div className="sm:col-span-2 grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                disabled={saving}
                onClick={() => {
                  setAdding(false);
                  setSaveErr("");
                  setForm(EMPTY_FORM);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" className="w-full" disabled={writeBusy}>
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </form>
        )}
        {loadErr ? (
          <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>{loadErr}</ActionFeedback>
        ) : loading ? (
          <div className="text-14 text-ink-secondary">Loading…</div>
        ) : (
          <div className="divide-y divide-zinc-200">
            {properties.map((p) => (
              <div key={p.id} className="py-2" data-testid="customer-property-row">
                <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-start gap-2">
                <div className="w-full min-w-0">
                  <div className="text-14 text-zinc-900 break-words">
                    {p.is_primary && (
                      <span className="text-14 font-medium text-ink-secondary mr-2" title={primaryCopy.title}>{primaryCopy.label}</span>
                    )}
                    {formatPropertyAddress(p)}
                  </div>
                  {labelEdit?.id === p.id ? (
                    <Input
                      aria-label={`Label for ${p.address_line1}`}
                      data-modal-escape-owned="true"
                      autoFocus
                      value={labelEdit.value}
                      maxLength={PROPERTY_LABEL_MAX}
                      onChange={(e) => setLabelEdit((le) => (le ? { ...le, value: e.target.value } : le))}
                      onBlur={commitLabel}
                      onKeyDown={onLabelKey}
                      className="mt-1 max-w-xs"
                    />
                  ) : canEdit && (
                    <Button
                      variant="ghost"
                      aria-label={`Edit label for ${p.address_line1}`}
                      disabled={writeBusy}
                      onClick={() => setLabelEdit({ id: p.id, value: p.label || "" })}
                      className="-ml-3 !justify-start"
                    >
                      {p.label ? `Label: ${p.label}` : "Add label"}
                    </Button>
                  )}
                </div>
                {canEdit ? <PropertyMenus property={p} disabled={writeBusy} onChoice={patchRow} onReclaimed={putReclaimed} /> : <PropertyFacts property={p} />}
                {mayChangePrimary && !p.is_primary && (
                  <div className="sm:max-w-64">
                    <Button variant="primary" className="w-full sm:w-auto" disabled={writeBusy || !p.primary_change_eligible} onClick={() => previewPrimary(p.id)}>
                      Make primary
                    </Button>
                    {p.primary_change_unavailable && <p className="mt-1 text-14 text-ink-secondary">{p.primary_change_unavailable}</p>}
                  </div>
                )}
                </div>
                {canEdit && serviceAreasEnabled && <PropertyServiceAreas customerId={customerId} propertyId={p.id} refreshToken={refreshToken} disabled={writeBusy} />}
                {canEdit && p.active !== false && <PropertyFertilizerMap disabled={writeBusy}
                  endpoint={`/admin/customers/${customerId}/properties/${p.id}/areas/fertilizer-map`} />}
              </div>
            ))}
            {properties.length === 0 && !primaryAddress?.line1 && (
              <div className="text-14 text-ink-secondary py-2">No service address on file.</div>
            )}
          </div>
        )}
        {rowErr && (
          <div className="mt-2 px-2 py-2 bg-alert-bg text-alert-fg rounded-xs text-14">{rowErr}</div>
        )}

        {/* GET/POST/DELETE multi-home-family are requireAdmin; this panel is mounted for admins only (canEdit). */}
        {canEdit && <CustomerSameFamilySection customerId={customerId} refreshToken={refreshToken} />}
      </CardBody>
      {primaryPreview && <Dialog open layer={1100} onClose={() => { if (!writeBusy) setPrimaryPreview(null); }}>
        <DialogHeader><DialogTitle>Change primary property</DialogTitle></DialogHeader>
        <DialogBody className="text-14 space-y-3">
          <p className="font-medium">{primaryPreview.primary_property.address}</p>
          <ul className="list-disc pl-6 space-y-2">
            {primaryPreview.effects.map(effect => <li key={effect}>{effect}</li>)}
          </ul>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={writeBusy} onClick={() => setPrimaryPreview(null)}>Cancel</Button>
          <Button variant="primary" disabled={writeBusy} onClick={confirmPrimary}>{writeBusy ? "Saving…" : "Confirm primary property"}</Button>
        </DialogFooter>
      </Dialog>}
    </Card>
  );
}
