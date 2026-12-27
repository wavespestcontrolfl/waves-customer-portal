// admin-ui-standard: v1
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { swipeHold } from "../../components/admin/PageSwipe";
import { lazyPanel } from "../../components/LazyPanel";
import { useOutletContext, useSearchParams } from "react-router-dom";
import { Library, Plus } from "lucide-react";
import { WaveGuardMark } from "../../components/admin/TierShield";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import {
  ActionFeedback,
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  Select,
  Textarea,
  UiSurface,
  useConfirmDialog,
} from "../../components/ui";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { SERVICE_CATEGORIES as CATEGORIES } from "../../constants/serviceCategories";
import { changedFields, keepEdits } from "../../lib/formChanges";
import { confirmLeaveIfGuarded } from "../../lib/navigation-guard";
import { DiscountsSection } from "./DiscountsTabs";
import CatalogTab from "./service-library/CatalogTab";
import ServicesDashboard from "./service-library/ServicesDashboard";
import {
  billingLabel,
  categoryLabel,
  cleanName,
  frequencyLabel,
  priceLabel,
  stillUsedBy,
  variablePriceSuffix,
} from "./service-library/catalogLabels";
import { request } from "./service-library/request";
import SaveActions from "./service-library/SaveActions";
import { assertWholeCents } from "./service-library/servicePrices";
import useOpenService, { NEW } from "./service-library/useOpenService";

const TREATMENT_SCREENS = {
  mixing: lazyPanel(() => import("./ProtocolReferenceTabV2")),
  "mix-safety": lazyPanel(() => import("./MixSafetySection")),
  "truck-cards": lazyPanel(() => import("./TruckCardsSection")),
};
const TABS = [
  { key: "catalog", label: "Catalog" },
  { key: "mixing", label: "Mixing" },
  { key: "discounts", label: "Discounts" },
];
const OFFICE_TABS = [...TABS, { key: "dashboard", label: "Dashboard" }]; // money, so never a technician's
// The second row under Mixing. Each screen keeps its own ?tab= value.
const MIXING_VIEWS = [
  { key: "mixing", label: "Calculator" },
  { key: "mix-safety", label: "Safety" },
  { key: "truck-cards", label: "Cards" },
];
// A new service sends no closeout rule: the server sets them from its category and name, and the
// record that opens after the create shows them. Columns no screen reads are not sent either.
const EMPTY_SVC = {
  name: "",
  service_key: "",
  short_name: "",
  description: "",
  internal_notes: "",
  category: "pest_control",
  subcategory: "",
  billing_type: "recurring",
  is_waveguard: false,
  default_duration_minutes: 60,
  min_duration_minutes: "",
  max_duration_minutes: "",
  requires_follow_up: false,
  follow_up_interval_days: "",
  frequency: "",
  visits_per_year: "",
  pricing_type: "variable",
  base_price: "",
  price_range_min: "",
  price_range_max: "",
  requires_license: false,
  license_category: "",
  min_tech_skill_level: 1,
  default_products: "",
  customer_visible: true,
  booking_enabled: true,
  public_quote_selectable: false,
  sort_order: 100,
  color: "#18181B",
  is_active: true,
};

const CHANGED_ELSEWHERE =
  "This service changed since you opened it. Check the latest values, then make your change again.";
const LATEST_FAILED = "The latest values did not load. Try again.";

function serviceSaveLabel(saving, isNew) {
  if (saving) return "Saving...";
  return isNew ? "Create Service" : "Save";
}

function parseProducts(service) {
  const products = service?.default_products;
  if (Array.isArray(products)) return products;
  if (typeof products === "string") {
    try {
      return JSON.parse(products);
    } catch {
      return [];
    }
  }
  return [];
}

// The rules a visit is held to now (the server's closeout_in_force): a guessed service's stored
// boxes can lag the guess the visits are held to.
function closeoutRules(service) {
  return service?.closeout_in_force || service;
}

function closeoutRequirementLabels(service) {
  const rules = closeoutRules(service);
  const photos = Number(rules?.required_photo_count || 0);
  return [
    rules?.requires_service_report !== false && "Service report",
    rules?.requires_application_log && "Application/material log",
    photos > 0 && photos + " photo" + (photos === 1 ? "" : "s"),
    rules?.requires_customer_signature && "Customer signature",
    rules?.requires_customer_notice && "Customer notice",
  ].filter(Boolean);
}

const GUESSED_SOURCES = new Set(["", "default", "inferred_v1", "fallback_inference"]);

function closeoutGuessed(service) {
  if (service?.closeout_in_force) return service.closeout_in_force.guessed === true;
  return GUESSED_SOURCES.has(String(service?.closeout_requirements_source || "").trim());
}

// Where the rules come from, in words: the column keeps a code per data update.
function closeoutSourceLabel(service) {
  if (closeoutGuessed(service)) return "Guessed from the service type";
  return service?.closeout_requirements_source === "manual" ? "Set by hand" : "Set by a system update";
}

function FormSection({ title, children }) {
  return (
    <section className="space-y-3 border-t border-hairline border-zinc-200 pt-4 first:border-0 first:pt-0">
      <h3 className="text-ui-body font-medium text-ink-primary">{title}</h3>
      {children}
    </section>
  );
}

function jsonForEdit(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

const CLOSEOUT_BOXES = [
  "requires_service_report",
  "requires_application_log",
  "required_photo_count",
  "requires_customer_signature",
  "requires_customer_notice",
];

function serviceFormValues(svc) {
  const { closeout_in_force: inForce, ...stored } = svc || {};
  // The boxes start from the rules in force, so a save sends only the box that was changed.
  const rules = inForce ? Object.fromEntries(CLOSEOUT_BOXES.map((key) => [key, inForce[key]])) : {};
  return {
    ...EMPTY_SVC,
    ...stored,
    ...rules,
    default_products: jsonForEdit(svc?.default_products),
  };
}

function ServiceForm({ svc, version, saving, setSaving, onSave, onRefresh, onLoadLatest, onCancel, isNew }) {
  const rawFormId = useId().replace(/:/g, "");
  const fieldId = (key) => rawFormId + "-" + key;
  const [form, setForm] = useState(() => serviceFormValues(svc));
  // The values last read or saved. A save sends only what differs from them.
  const [saved, setSaved] = useState(form);
  const edits = changedFields(saved, form);
  const unsaved = Object.keys(edits).length > 0;
  const [refused, setRefused] = useState(false);
  // While a write runs, nobody can say yet whose copy a newer one is.
  const outdated = refused || (unsaved && !saving && !isNew && svc.updated_at > version.current);
  const [error, setError] = useState("");
  // The draft stays when the latest copy cannot be shown.
  const [latestFailed, setLatestFailed] = useState(false);
  const message = latestFailed ? LATEST_FAILED : outdated ? CHANGED_ELSEWHERE : error;
  useUnsavedLeaveGuard(unsaved, undefined, { samePageKeepsWork: staysOnCatalog });
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  // The form follows the newest copy. Edits move onto it only when this pane's own write made it;
  // someone else's copy has to be loaded, and the edit typed again.
  useEffect(() => {
    if (isNew || saving || outdated) return;
    const latest = serviceFormValues(svc);
    setForm((current) => keepEdits(current, saved, latest));
    setSaved(latest);
    version.current = svc.updated_at;
  }, [isNew, saving, outdated, svc]);

  const submit = async () => {
    if (!String(form.name || "").trim()) {
      setError("Service name is required");
      return;
    }
    const payload = isNew ? { ...form } : edits;
    setSaving(true);
    setError("");
    try {
      await onSave(payload);
      setSaved((current) => ({ ...current, ...payload }));
      onRefresh?.();
    } catch (saveError) {
      setError(saveError.message || "Save failed");
      setRefused(saveError.code === "record_changed");
    } finally {
      setSaving(false);
    }
  };
  const loadLatest = () => {
    setSaving(true);
    return onLoadLatest().catch(() => setLatestFailed(true)).finally(() => setSaving(false));
  };

  const input = (key, type = "text", extra = {}) => (
    <Input
      id={fieldId(key)}
      name={key}
      type={type}
      value={form[key] ?? ""}
      disabled={extra.disabled}
      title={extra.title}
      onChange={(event) =>
        set(
          key,
          type === "number"
            ? event.target.value === ""
              ? ""
              : Number(event.target.value)
            : event.target.value,
        )
      }
    />
  );
  const select = (key, options) => (
    <Select
      id={fieldId(key)}
      name={key}
      value={form[key] || ""}
      onChange={(event) => set(key, event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </Select>
  );
  // A choice that does not apply to this service is left out.
  const choice = (key, label, hidden) =>
    !hidden && (
      <Checkbox
        id={fieldId(key)}
        name={key}
        label={label}
        checked={!!form[key]}
        onChange={(event) => set(key, event.target.checked)}
      />
    );

  return (
    <div className="space-y-5">
      <FormSection title="Definition">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Name" required>
            {input("name")}
          </Field>
          <Field label="Service Key">
            {input("service_key", "text", {
              disabled: !isNew,
              title: "Service keys are locked after creation",
            })}
          </Field>
          <Field label="Short Name">{input("short_name")}</Field>
          <Field label="Category">{select("category", CATEGORIES)}</Field>
          <Field label="Subcategory">{input("subcategory")}</Field>
          <Field label="Billing Type">
            {select("billing_type", [
              { value: "recurring", label: "Recurring" },
              { value: "one_time", label: "One-Time" },
              { value: "free", label: "Free" },
            ])}
          </Field>
          <Field label="Frequency">
            {select("frequency", [
              { value: "", label: "N/A" },
              { value: "monthly", label: "Monthly" },
              { value: "every_6_weeks", label: "Every 6 Weeks" },
              { value: "seasonal_feb_oct", label: "Seasonal (Feb–Oct)" },
              { value: "bimonthly", label: "Bi-Monthly" },
              { value: "quarterly", label: "Quarterly" },
              { value: "semiannual", label: "Semiannual" },
              { value: "annual", label: "Annual" },
            ])}
          </Field>
          <Field label="Visits/Year">
            {input("visits_per_year", "number")}
          </Field>
          <Field label="Duration (min)">
            {input("default_duration_minutes", "number")}
          </Field>
          <Field label="Min Duration">
            {input("min_duration_minutes", "number")}
          </Field>
          <Field label="Max Duration">
            {input("max_duration_minutes", "number")}
          </Field>
        </div>
      </FormSection>

      <FormSection title="Pricing">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Pricing Type">
            {select("pricing_type", [
              { value: "variable", label: "Variable" },
              { value: "fixed", label: "Fixed" },
              { value: "quoted", label: "Quoted" },
            ])}
          </Field>
          <Field label="Price">{input("base_price", "number")}</Field>
          <Field label="Price Range Min">
            {input("price_range_min", "number")}
          </Field>
          <Field label="Price Range Max">
            {input("price_range_max", "number")}
          </Field>
          <Field label="Sort Order">{input("sort_order", "number")}</Field>
        </div>
        <Field label="Default Products (JSON)">
          <Textarea
            id={fieldId("default_products")}
            name="default_products"
            rows={3}
            value={form.default_products}
            onChange={(event) => set("default_products", event.target.value)}
            placeholder='["Example"]'
          />
        </Field>
      </FormSection>

      <FormSection title="Compliance & Skills">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="License Category">{input("license_category")}</Field>
          <Field label="Min Tech Skill Level">
            {input("min_tech_skill_level", "number")}
          </Field>
          <Field label="Color">
            <Input
              id={fieldId("color")}
              name="color"
              type="color"
              className="px-1"
              value={form.color || "#18181B"}
              onChange={(event) => set("color", event.target.value)}
            />
          </Field>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-3">
          {choice("is_waveguard", "WaveGuard")}
          {choice("requires_license", "Requires License")}
          {choice("requires_follow_up", "Requires Follow-up")}
          {choice("customer_visible", "Customer Visible")}
          {choice("booking_enabled", "Booking Enabled")}
          {choice("public_quote_selectable", "Quote Form Selectable")}
          {/* An archived service stays off: Restore is how it comes back on. */}
          {choice("is_active", "Active", svc?.is_archived)}
        </div>
        {form.requires_follow_up && (
          <div className="max-w-sm">
            <Field label="Follow-up Interval (days)">
              {input("follow_up_interval_days", "number")}
            </Field>
          </div>
        )}
      </FormSection>

      {!isNew && (
        <FormSection title="Closeout Requirements">
          <div className="flex flex-wrap gap-x-5 gap-y-3">
            {choice("requires_service_report", "Service report")}
            {choice("requires_application_log", "Application/material log")}
            {choice("requires_customer_signature", "Customer signature")}
            {choice("requires_customer_notice", "Customer notice")}
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Required Photos">
              <Input
                id={fieldId("required_photo_count")}
                name="required_photo_count"
                type="number"
                min="0"
                step="1"
                value={form.required_photo_count}
                onChange={(event) =>
                  set(
                    "required_photo_count",
                    event.target.value === "" ? 0 : Number(event.target.value),
                  )
                }
              />
            </Field>
            <Field label="Where these rules come from" help="Changing any box sets all of them by hand.">
              <Input id={fieldId("closeout_requirements_source")} value={closeoutSourceLabel(svc)} disabled />
            </Field>
          </div>
        </FormSection>
      )}

      <Field label="Description">
        <Textarea
          id={fieldId("description")}
          name="description"
          rows={3}
          value={form.description || ""}
          onChange={(event) => set("description", event.target.value)}
        />
      </Field>
      <Field label="Internal Notes">
        <Textarea
          id={fieldId("internal_notes")}
          name="internal_notes"
          rows={2}
          value={form.internal_notes || ""}
          onChange={(event) => set("internal_notes", event.target.value)}
        />
      </Field>
      {message && <ActionFeedback error>{message}</ActionFeedback>}
      <SaveActions
        outdated={outdated}
        onLoadLatest={loadLatest}
        label={serviceSaveLabel(saving, isNew)}
        onSave={submit}
        saving={saving}
        disabled={!isNew && !unsaved}
        onCancel={onCancel}
      />
    </div>
  );
}

// Old links read ?tab=protocols&protocolTab=<screen>. A screen that is gone opens Mixing.
function tabFromUrl(params, office) {
  const tab = params.get("tab");
  if (tab === "dashboard") return office ? tab : "catalog";
  if (tab === "protocols") {
    const screen = params.get("protocolTab");
    return Object.hasOwn(TREATMENT_SCREENS, screen) ? screen : "mixing";
  }
  return Object.hasOwn(TREATMENT_SCREENS, tab) || tab === "discounts" ? tab : "catalog";
}

// A move that stays on the Catalog tab keeps the open form: useOpenService asks about it, and
// holds the service on screen until the answer.
const staysOnCatalog = (url) => tabFromUrl(url.searchParams, true) === "catalog";

function ownValue(record, key) {
  return Object.hasOwn(record, key) ? record[key] : null;
}

// One service's writes. Each names the copy the form stands on, and the form moves on to the copy it made.
function useServiceWrites(id, onWritten) {
  // updated_at of that copy. The server refuses a write made on an older one.
  const version = useRef(null);
  const write = async (data) => {
    assertWholeCents(data);
    const row = await request(`/admin/services/${id}`, {
      method: "PUT",
      body: JSON.stringify({ ...data, expected_updated_at: version.current }),
    });
    version.current = row.updated_at;
    onWritten(row);
  };
  // A refusal says what still uses the service, when the server counted it.
  const archive = (asked) =>
    request(`/admin/services/${id}`, {
      method: "DELETE",
      body: JSON.stringify({ expected_updated_at: asked }),
    }).catch((error) => {
      throw Object.assign(error, { message: stillUsedBy(error.references) || error.message });
    });
  return { version, write, archive };
}

function DetailPane({
  svc,
  saving,
  setSaving,
  creating,
  onSaveNew,
  onCancelNew,
  onWritten,
  onUpdated,
  onLoadLatest,
  onDeleted,
}) {
  const { version, write, archive } = useServiceWrites(svc?.id, onWritten);
  const [formKey, setFormKey] = useState(0);
  const [confirm, confirmDialog] = useConfirmDialog();
  // A refused write is said beside the button that sent it: a tablet scrolls the pane with the page.
  const [failure, setFailure] = useState(null);
  if (creating) {
    return (
      <div>
        <div className="border-b border-hairline border-zinc-200 bg-white px-4 py-4 sm:px-6">
          <div className="text-ui-caption text-ink-secondary">New</div>
          <h2 className="m-0 mt-1 text-22 font-medium leading-[1.3] text-zinc-950">
            Add a service
          </h2>
        </div>
        <div className="p-4 sm:p-6">
          <ServiceForm
            svc={null}
            saving={saving}
            setSaving={setSaving}
            onSave={onSaveNew}
            onCancel={onCancelNew}
            isNew
          />
        </div>
      </div>
    );
  }

  const products = parseProducts(svc);
  const closeoutRequirements = closeoutRequirementLabels(svc);
  const headlineFacts = [
    {
      key: "billing",
      visible: true,
      value: [billingLabel(svc.billing_type), frequencyLabel(svc.frequency)]
        .filter(Boolean)
        .join(" · "),
    },
    {
      key: "price",
      visible: true,
      value: [priceLabel(svc), variablePriceSuffix(svc)]
        .filter(Boolean)
        .join(" · "),
    },
    {
      key: "duration",
      visible: svc.default_duration_minutes > 0,
      value: `${svc.default_duration_minutes} min`,
    },
    {
      key: "visits",
      visible: svc.visits_per_year > 0,
      value: `${svc.visits_per_year} visits/yr`,
    },
  ]
    .filter((fact) => fact.visible)
    .map((fact) => fact.value)
    .join(" · ");
  const requirementItems = [
    {
      key: "license",
      label: "License",
      value: svc.license_category,
      visible: Boolean(svc.license_category),
    },
    {
      key: "skill",
      label: "Min Skill",
      value: `Level ${svc.min_tech_skill_level}`,
      visible: svc.min_tech_skill_level > 1,
    },
    {
      key: "follow-up",
      label: "Follow-up",
      value: `${[svc.follow_up_interval_days, "—"].find(Boolean)} days`,
      visible: Boolean(svc.requires_follow_up),
    },
  ].filter((item) => item.visible);
  const summarySections = [
    {
      key: "description",
      visible: Boolean(svc.description),
      content: (
        <section key="description">
          <h3 className="mb-1 text-ui-body font-medium text-ink-primary">
            Description
          </h3>
          <p className="m-0 text-ui-body text-zinc-800">{svc.description}</p>
        </section>
      ),
    },
    {
      key: "products",
      visible: products.length > 0,
      content: (
        <section key="products">
          <h3 className="mb-2 text-ui-body font-medium text-ink-primary">
            Default Products
          </h3>
          <div className="flex flex-wrap gap-2">
            {products.map((product, index) => (
              <Badge key={index}>{product}</Badge>
            ))}
          </div>
        </section>
      ),
    },
    {
      key: "closeout",
      visible: closeoutRequirements.length > 0,
      content: (
        <section key="closeout">
          <h3 className="mb-2 text-ui-body font-medium text-ink-primary">
            Closeout Requirements
          </h3>
          <div className="flex flex-wrap gap-2">
            {closeoutRequirements.map((item) => (
              <Badge key={item}>{item}</Badge>
            ))}
            <Badge>{closeoutSourceLabel(svc)}</Badge>
          </div>
        </section>
      ),
    },
    {
      key: "requirements",
      visible: [
        svc.requires_license,
        svc.license_category,
        svc.min_tech_skill_level > 1,
        svc.requires_follow_up,
      ].some(Boolean),
      content: (
        <dl key="requirements" className="flex flex-wrap gap-x-6 gap-y-3">
          {requirementItems.map((item) => (
            <div key={item.key}>
              <dt className="font-medium text-zinc-900">{item.label}</dt>
              <dd className="m-0 text-ink-secondary">{item.value}</dd>
            </div>
          ))}
        </dl>
      ),
    },
  ].filter((section) => section.visible);

  const handleDelete = async () => {
    // The question is about the copy on screen now: a newer one arriving behind it is refused, not archived.
    const asked = version.current;
    const question = `Archive "${cleanName(svc)}"?\n\nThis removes it from the active service catalog. The archive will be blocked if this service is still referenced by live schedules, packages, add-ons, or discount rules.`;
    if (!(await confirm(question, { confirmLabel: "Archive" }))) return;
    sendFromPane(() => archive(asked), leaveArchived, "Archive failed", "record");
  };
  // The archive was the answer about unsaved edits. The form starts clean, so leaving asks nothing.
  const leaveArchived = () => {
    flushSync(() => setFormKey((key) => key + 1));
    onDeleted();
  };

  // Once the latest copy is here, the form starts again from it.
  const loadLatest = () => onLoadLatest().then(() => setFormKey((key) => key + 1));
  const sendFromPane = async (send, done, failed, place) => {
    setSaving(true);
    setFailure(null);
    try {
      await send();
      done();
    } catch (error) {
      setFailure({ place, text: failed + ": " + (error?.message || "unknown error") });
      if (error.code === "record_changed") onUpdated("");
    } finally {
      setSaving(false);
    }
  };
  const handleToggleActive = () =>
    sendFromPane(() => write({ is_active: !svc.is_active }), () => onUpdated("Saved"), "Status update failed", "status");
  const handleRestore = () =>
    sendFromPane(() => write({ is_archived: false, is_active: true }), () => onUpdated("Restored"), "Restore failed", "record");

  return (
    <div>
      <div className="border-b border-hairline border-zinc-200 bg-white px-4 py-4 sm:px-6">
        <div className="text-ui-caption text-ink-secondary">
          {[categoryLabel(svc.category), svc.subcategory]
            .filter(Boolean)
            .join(" · ")}
        </div>
        <div className="mt-1 flex flex-wrap items-start justify-between gap-3">
          <h2 className="m-0 flex items-center gap-2 text-22 font-medium leading-[1.3] text-zinc-950">
            {cleanName(svc)}
            {svc.is_waveguard && <WaveGuardMark size={28} />}
          </h2>
          {svc.is_archived ? (
            <Badge>Archived</Badge>
          ) : (
            <Button
              aria-pressed={!!svc.is_active}
              onClick={handleToggleActive}
              title="Toggle active status"
            >
              {svc.is_active ? "● Active" : "○ Inactive"}
            </Button>
          )}
        </div>
        <div className="u-nums mt-3 text-ui-body font-medium text-ink-primary">
          {headlineFacts}
        </div>
        {failure?.place === "status" && <ActionFeedback error className="mt-2">{failure.text}</ActionFeedback>}
      </div>

      <div className="space-y-4 px-4 pt-5 sm:px-6">
        {summarySections.map((section) => section.content)}
      </div>

      <div className="p-4 sm:p-6">
        <ServiceForm
          key={formKey}
          svc={svc}
          version={version}
          saving={saving}
          setSaving={setSaving}
          onRefresh={onUpdated}
          onLoadLatest={loadLatest}
          onSave={write}
        />
        <div className="mt-5 border-t border-hairline border-zinc-200 pt-4">
          {failure?.place === "record" && <ActionFeedback error className="mb-3">{failure.text}</ActionFeedback>}
          {svc.is_archived ? (
            <Button onClick={handleRestore}>Restore service</Button>
          ) : (
            <Button variant="ghost" onClick={handleDelete}>Archive service</Button>
          )}
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}

// Mix safety opens its rule in the link and shares the page's lock. Mixing and Truck cards take no props.
function ServiceSecondaryPanes({ tab, ...screen }) {
  const TreatmentScreen = ownValue(TREATMENT_SCREENS, tab);
  if (TreatmentScreen) {
    return (
      <Suspense fallback={<ActionFeedback>Loading…</ActionFeedback>}>
        <TreatmentScreen {...screen} />
      </Suspense>
    );
  }
  return null;
}

export default function ServiceLibraryPage() {
  const [toast, setToast] = useState("");
  const toastTimer = useRef(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const office = useOutletContext()?.user?.role === "admin";
  const tab = tabFromUrl(searchParams, office);
  const isMixing = Object.hasOwn(TREATMENT_SCREENS, tab);
  const opened = useOpenService();
  const openedDiscount = useOpenService("discount");
  const openedRule = useOpenService("rule");
  // A write locks the whole section, the tabs and Add Service included: its answer finds the screen it left.
  const [saving, setSaving] = useState(false);

  useRenderedTabBeacon("/admin/service-library", tab, [searchParams]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // A list has the one way to add a service, a discount or a rule. An open record has Back.
  const [addLabel, list] = { catalog: ["Add Service", opened], discounts: ["Add Discount", openedDiscount], "mix-safety": ["Add Rule", openedRule] }[tab] ?? [];
  const setTab = (nextTab) => {
    if (saving) return;
    // The tab that shows already, tapped beside its open record, is that record's Back.
    if (nextTab === tab) {
      if (list?.openId) list.close();
      return;
    }
    // Unsaved edits to the open service are asked about before another tab takes its place.
    if (!confirmLeaveIfGuarded()) return;
    const next = new URLSearchParams(searchParams);
    for (const key of ["tab", "protocolTab", "service", "discount", "rule"]) next.delete(key);
    if (nextTab !== "catalog") next.set("tab", nextTab);
    setSearchParams(next, { replace: true });
  };

  const showToast = (message) => {
    clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = setTimeout(() => setToast(""), 3000);
  };
  const headerAction = list && !list.openId && { label: addLabel, icon: Plus, onClick: () => list.open(NEW), disabled: saving };

  return (
    <UiSurface
      {...swipeHold(saving || list?.openId)}
      density="comfortable"
      className="mx-auto min-w-0 max-w-[1300px] text-ui-body text-zinc-900"
    >
      <AdminCommandHeader
        variant="workspace"
        title="Services"
        swipe
        icon={Library}
        sections={office ? OFFICE_TABS : TABS}
        activeKey={isMixing ? "mixing" : tab}
        onSectionChange={setTab}
        ariaLabel="Services section"
        secondarySections={isMixing ? MIXING_VIEWS : []}
        secondaryActiveKey={tab}
        onSecondaryChange={setTab}
        secondaryAriaLabel="Mixing section"
        action={headerAction}
      />

      {toast && (
        <ActionFeedback className="pointer-events-none fixed right-[calc(20px+env(safe-area-inset-right,0px))] top-[calc(20px+env(safe-area-inset-top,0px))] z-[300] max-w-[calc(100vw-40px)] rounded-md border-hairline border-zinc-200 bg-white px-3.5 py-3 shadow-lg">
          {toast}
        </ActionFeedback>
      )}

      <ServiceSecondaryPanes tab={tab} opened={openedRule} saving={saving} setSaving={setSaving} onNotice={showToast} />
      {tab === "catalog" && <CatalogTab opened={opened} saving={saving} setSaving={setSaving} onNotice={showToast} DetailPane={DetailPane} />}
      {tab === "dashboard" && <ServicesDashboard />}
      {tab === "discounts" && <DiscountsSection opened={openedDiscount} saving={saving} setSaving={setSaving} onNotice={showToast} />}
    </UiSurface>
  );
}
