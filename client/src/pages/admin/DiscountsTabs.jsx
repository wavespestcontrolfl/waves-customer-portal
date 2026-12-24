// admin-ui-standard: v1
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Card,
  CardHeader,
  CardTitle,
  Checkbox,
  Field,
  Input,
  Select,
  Tab,
  TabList,
  TabPanel,
  Table,
  Tabs,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../components/ui";
import { Exhibit } from "../../components/dashboard/exhibits";
import { RankedWithRate } from "../../components/dashboard/RankedWithRate";
import { dollars } from "../../lib/chartHeadlines";
import { discountsTitle } from "../../lib/salesHeadlines";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { changedFields } from "../../lib/formChanges";
import { OpenRecord } from "./service-library/CatalogTab";
import DiscountList from "./service-library/DiscountList";
import SaveActions from "./service-library/SaveActions";
import { NEW } from "./service-library/useOpenService";
import useRecords from "./service-library/useRecords";

const API = import.meta.env.VITE_API_URL || "/api";

function af(path, opts = {}) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...opts,
  }).then(async (response) => {
    if (response.ok) return response.json();
    const body = await response.json().catch(() => null);
    throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), {
      code: body?.code,
    });
  });
}

const EMPTY = {
  discount_key: "",
  name: "",
  description: "",
  discount_type: "percentage",
  amount: 0,
  max_discount_dollars: "",
  applies_to: "all",
  service_category_filter: "",
  service_key_filter: "",
  requires_waveguard_tier: "",
  is_waveguard_tier_discount: false,
  requires_military: false,
  requires_senior: false,
  requires_referral: false,
  requires_new_customer: false,
  requires_multi_home: false,
  requires_prepayment: false,
  min_service_count: "",
  min_subtotal: "",
  is_stackable: true,
  stack_group: "",
  priority: 100,
  promo_code: "",
  promo_code_expiry: "",
  promo_code_max_uses: "",
  is_active: true,
  is_auto_apply: false,
  show_in_estimates: true,
  show_in_invoices: true,
  sort_order: "",
};

function toETDateTimeLocal(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value || "";
  const hour = part("hour") === "24" ? "00" : part("hour");
  return `${part("year")}-${part("month")}-${part("day")}T${hour}:${part("minute")}`;
}

// What the record holds, blanks included: a default shown for a blank could not be saved.
function discountFormValues(discount) {
  const values = Object.fromEntries(Object.keys(EMPTY).map((key) => [key, discount[key] ?? ""]));
  if (values.show_in_estimates === "") values.show_in_estimates = true; // how the estimator reads a blank
  values.promo_code_expiry = toETDateTimeLocal(values.promo_code_expiry);
  return values;
}

const NULL_WHEN_BLANK = [
  "promo_code",
  "max_discount_dollars",
  "min_service_count",
  "min_subtotal",
  "promo_code_max_uses",
  "sort_order",
];

function withBlanksCleared(payload) {
  const cleared = NULL_WHEN_BLANK.filter((key) => payload[key] === "");
  return { ...payload, ...Object.fromEntries(cleared.map((key) => [key, null])) };
}

// An error stays until the next action; a confirmation clears itself.
function useFeedback() {
  const [message, setMessage] = useState(null);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (text) => {
    clearTimeout(timer.current);
    setMessage({ text });
    timer.current = setTimeout(() => setMessage(null), 3000);
  };
  const showError = (error) => {
    clearTimeout(timer.current);
    setMessage({ text: `Error: ${error.message}`, error: true });
  };
  const clear = () => {
    clearTimeout(timer.current);
    setMessage(null);
  };
  const feedback = message && (
    <ActionFeedback error={message.error}>{message.text}</ActionFeedback>
  );
  return { feedback, show, showError, clear };
}

function SectionLabel({ children }) {
  return (
    <h3 className="col-span-full border-t border-hairline border-zinc-200 pt-4 text-ui-body font-medium text-zinc-900">
      {children}
    </h3>
  );
}

const fetchDiscounts = () =>
  af("/admin/discounts").then((data) => (Array.isArray(data) ? data : []));

// Where the money went, and what each use costs. The table below has every discount.
function DiscountChart({ stats }) {
  const given = stats.discounts
    .map(({ id, name, times_applied: uses, total_discount_given: total }) => ({ id, name, given: Number(total || 0), uses: uses || 0 }))
    .filter((row) => row.given > 0)
    .sort((a, b) => b.given - a.given);
  const each = (row) => (row.uses > 0 ? row.given / row.uses : 0);
  const byRate = [...given].sort((a, b) => each(b) - each(a));
  // Ringed only when one use costs well above the next highest.
  const dearest = byRate.length > 1 && each(byRate[0]) >= each(byRate[1]) * 1.5 ? byRate[0].id : null;
  return (
    <Exhibit title={discountsTitle({ rows: given, total: stats.totalGiven })}>
      {given.length > 0 && (
        <RankedWithRate
          heads={["Total given", "Each time"]}
          rows={given.slice(0, 6).map((row) => ({
            key: row.id, label: row.name, amount: row.given, value: dollars(row.given),
            rate: row.uses > 0 ? dollars(each(row)) : "—", mark: row.id === dearest,
          }))}
        />
      )}
    </Exhibit>
  );
}

// Uses and totals for every discount, read each time the section opens.
function DiscountStats() {
  const [stats, setStats] = useState(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    setStats(null);
    af("/admin/discounts/stats")
      .then((data) => current && setStats(data))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [attempt]);
  if (failed) {
    return (
      <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>
        Could not load discount statistics.
      </ActionFeedback>
    );
  }
  if (!stats) return <ActionFeedback>Loading discount statistics…</ActionFeedback>;
  return (
    <div className="space-y-4">
      <DiscountChart stats={stats} />
      <Card className="overflow-hidden">
        <Table layout="records" aria-label="Discount statistics">
          <THead>
            <TR>
              <TH>Name</TH>
              <TH>Key</TH>
              <TH align="right">Times Applied</TH>
              <TH align="right">Total Given</TH>
              <TH>Active</TH>
            </TR>
          </THead>
          <TBody>
            {stats.discounts.map((discount) => (
              <TR key={discount.id}>
                <TD data-label="Name" className="font-medium text-zinc-950">
                  {discount.name}
                </TD>
                <TD data-label="Key">{discount.discount_key}</TD>
                <TD data-label="Times applied" align="right" nums>
                  {discount.times_applied || 0}
                </TD>
                <TD data-label="Total given" align="right" nums>
                  ${Number(discount.total_discount_given || 0).toFixed(2)}
                </TD>
                <TD data-label="Active">
                  <Badge tone={discount.is_active ? "strong" : "neutral"}>
                    {discount.is_active ? "Active" : "Inactive"}
                  </Badge>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </Card>
    </div>
  );
}

// A move that stays on the Discounts tab keeps the open form: useOpenService asks about it, and
// holds the discount on screen until the answer.
const staysOnDiscounts = (url) => url.searchParams.get("tab") === "discounts";

// One list of discounts at every width; an open discount's form takes the list's place. While a
// discount saves, nothing here can be tapped. The page holds that lock, so it covers its tabs and
// Add Discount too, and it shows a save's confirmation. A form's errors stay in the form.
function DiscountsSection({ opened, saving, setSaving, onNotice }) {
  const { records: discounts, loading, error: loadError, reload: load } = useRecords(fetchDiscounts);
  const { openId, open, close } = opened;
  const [tab, setTab] = useState("list");
  const [query, setQuery] = useState("");
  // The discount as it was read when the form opened; null for a new one.
  const [editing, setEditing] = useState(null);
  const [saved, setSaved] = useState({});
  const [form, setForm] = useState({ ...EMPTY });
  const [outdated, setOutdated] = useState(false);
  // "latest" while the newer copy loads.
  const [pending, setPending] = useState(null);
  const { feedback, show, showError, clear } = useFeedback();
  // The form opens on what the link names: a new discount, or one the list has. An open form keeps
  // its discount, and what was typed, also when a newer list no longer has it.
  const named = [...discounts, editing].find((discount) => String(discount?.id) === openId);
  const formOpen = openId === NEW || Boolean(named);
  useUnsavedLeaveGuard(formOpen && Object.keys(changedFields(saved, form)).length > 0, undefined, {
    samePageKeepsWork: staysOnDiscounts,
  });
  const lastOpen = useRef(null);
  useEffect(() => {
    if (openId) lastOpen.current = openId;
  }, [openId]);
  // A link to a discount the list does not have opens the list. A list that did not load keeps the link for Try again.
  useEffect(() => {
    if (openId && !formOpen && !loading && !loadError) close();
  }, [openId, formOpen, loading, loadError]);

  const save = async () => {
    setSaving(true);
    try {
      const payload = withBlanksCleared(editing ? changedFields(saved, form) : form);
      if (editing) {
        await af(`/admin/discounts/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify({ ...payload, expected_updated_at: editing.updated_at }),
        });
        onNotice("Discount updated");
      } else {
        await af("/admin/discounts", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onNotice("Discount created");
      }
      await load();
      // Saved, so leaving the form asks nothing.
      setSaved(form);
      close();
    } catch (error) {
      showError(error);
      setOutdated(error.code === "record_changed");
    } finally {
      setSaving(false);
    }
  };

  const openCopy = useRef(null);
  openCopy.current = formOpen ? editing : null;
  const loadLatest = async () => {
    setPending("latest");
    const rows = await load();
    setPending(null);
    // The form may have been closed while the list was read.
    if (openCopy.current !== editing) return;
    const latest = rows?.find((discount) => discount.id === editing.id);
    if (!latest) return showError(new Error("the latest values did not load"));
    openForm(latest);
    show("Latest values loaded");
  };

  // A message is about what is on screen, so it goes when that is left.
  const goTo = (next) => { clear(); setTab(next); };

  const openForm = (discount) => {
    const values = discountFormValues(discount || EMPTY);
    setEditing(discount);
    setSaved(values);
    setForm(values);
    setOutdated(false);
    clear();
  };

  // The form follows the link: a new discount, or the one the link names.
  useLayoutEffect(() => {
    if (formOpen) openForm(named ?? null);
  }, [openId, formOpen]);

  const update = (key, value) =>
    setForm((current) => ({ ...current, [key]: value }));
  const choice = (key, label) => (
    <Checkbox
      label={label}
      checked={!!form[key]}
      onChange={(event) => update(key, event.target.checked)}
    />
  );
  // On a phone the last row and the last button scroll clear of the lowest 140 px (tab bar, Safari).
  return (
    <fieldset disabled={saving} className="m-0 grid min-w-0 gap-4 border-0 p-0 pb-36 md:pb-0">
      <Tabs variant="section" value={formOpen ? "form" : tab} onValueChange={goTo}>
        {!formOpen && (
          <TabList scrollable aria-label="Discount tools">
            <Tab value="list">List</Tab>
            <Tab value="stats">Stats</Tab>
          </TabList>
        )}

        <TabPanel value="list">
          <DiscountList
            discounts={discounts}
            loading={loading}
            error={loadError}
            onRetry={load}
            query={query}
            onQuery={setQuery}
            onOpen={open}
            returnTo={lastOpen.current}
          />
        </TabPanel>

        {formOpen && (
          <OpenRecord onBack={close}>
            <CardHeader>
              <CardTitle>
                {editing ? "Edit Discount" : "New Discount"}
              </CardTitle>
            </CardHeader>
            {/* Nothing can be typed while a save or a reload runs: both replace what is here. */}
            <fieldset disabled={pending !== null} className="m-0 min-w-0 space-y-5 border-0 p-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field label="Key">
                  <Input
                    value={form.discount_key}
                    onChange={(event) =>
                      update("discount_key", event.target.value)
                    }
                    disabled={!!editing}
                    title={
                      editing
                        ? "Discount keys are locked after creation"
                        : undefined
                    }
                  />
                </Field>
                <Field label="Name">
                  <Input
                    value={form.name}
                    onChange={(event) => update("name", event.target.value)}
                  />
                </Field>
                <Field label="Description" className="md:col-span-2">
                  <Input
                    value={form.description}
                    onChange={(event) =>
                      update("description", event.target.value)
                    }
                  />
                </Field>
                <Field label="Type">
                  <Select
                    value={form.discount_type}
                    onChange={(event) =>
                      update("discount_type", event.target.value)
                    }
                  >
                    <option value="fixed_amount">Amount ($)</option>
                    <option value="percentage">Percentage (%)</option>
                    <option value="variable_amount">Variable Amount ($)</option>
                    <option value="variable_percentage">
                      Variable Percentage (%)
                    </option>
                    <option value="free_service">Free Service</option>
                  </Select>
                </Field>
                <Field
                  label={`Amount ${form.discount_type.includes("percentage") ? "(%)" : "($)"}${form.discount_type.startsWith("variable") ? " — base/default" : ""}`}
                >
                  <Input
                    type="number"
                    inputMode="decimal"
                    value={form.amount}
                    onChange={(event) => update("amount", event.target.value)}
                    disabled={form.discount_type === "free_service"}
                  />
                </Field>
                <Field label="Max Discount ($)">
                  <Input
                    type="number"
                    inputMode="decimal"
                    value={form.max_discount_dollars}
                    onChange={(event) =>
                      update("max_discount_dollars", event.target.value)
                    }
                  />
                </Field>
                <Field label="Priority (lower = first)">
                  <Input
                    type="number"
                    value={form.priority}
                    onChange={(event) => update("priority", event.target.value)}
                  />
                </Field>
                <SectionLabel>Eligibility rules</SectionLabel>
                <div className="col-span-full flex flex-wrap gap-x-5 gap-y-3">
                  {choice("requires_military", "Military")}
                  {choice("requires_senior", "Senior")}
                  {choice("requires_multi_home", "Multi-Home")}
                  {choice("requires_new_customer", "New Customer")}
                  {choice("requires_referral", "Referral")}
                  {choice("requires_prepayment", "Prepayment")}
                  {choice("is_waveguard_tier_discount", "Tier Discount")}
                </div>
                <Field label="Requires WaveGuard Tier">
                  <Select
                    value={form.requires_waveguard_tier}
                    onChange={(event) =>
                      update("requires_waveguard_tier", event.target.value)
                    }
                  >
                    <option value="">Any / None</option>
                    <option>Platinum</option>
                    <option>Gold</option>
                    <option>Silver</option>
                    <option>Bronze</option>
                    <option>One-Time</option>
                  </Select>
                </Field>
                <Field label="Min Subtotal ($)">
                  <Input
                    type="number"
                    inputMode="decimal"
                    value={form.min_subtotal}
                    onChange={(event) =>
                      update("min_subtotal", event.target.value)
                    }
                  />
                </Field>
                <Field label="Min Service Count">
                  <Input
                    type="number"
                    value={form.min_service_count}
                    onChange={(event) =>
                      update("min_service_count", event.target.value)
                    }
                  />
                </Field>
                <Field label="Service Key Filter">
                  <Input
                    value={form.service_key_filter}
                    onChange={(event) =>
                      update("service_key_filter", event.target.value)
                    }
                  />
                </Field>
                <SectionLabel>Stacking & visibility</SectionLabel>
                <Field label="Stack Group">
                  <Input
                    value={form.stack_group}
                    onChange={(event) =>
                      update("stack_group", event.target.value)
                    }
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                  {choice("is_stackable", "Stackable")}
                  {choice("is_auto_apply", "Auto-Apply")}
                  {choice("is_active", "Active")}
                </div>
                <div className="col-span-full flex flex-wrap items-center gap-x-5 gap-y-3">
                  {choice("show_in_estimates", "Show in Estimates")}
                  {choice("show_in_invoices", "Show in Invoices")}
                </div>
                <SectionLabel>Promo code</SectionLabel>
                <Field label="Code">
                  <Input
                    value={form.promo_code}
                    onChange={(event) =>
                      update("promo_code", event.target.value)
                    }
                    placeholder="e.g. SUMMER25"
                  />
                </Field>
                <Field label="Expiry">
                  <Input
                    type="datetime-local"
                    value={form.promo_code_expiry}
                    onChange={(event) =>
                      update("promo_code_expiry", event.target.value)
                    }
                  />
                </Field>
                <Field label="Max Uses">
                  <Input
                    type="number"
                    value={form.promo_code_max_uses}
                    onChange={(event) =>
                      update("promo_code_max_uses", event.target.value)
                    }
                  />
                </Field>
                <Field label="Sort Order">
                  <Input
                    type="number"
                    value={form.sort_order}
                    onChange={(event) =>
                      update("sort_order", event.target.value)
                    }
                  />
                </Field>
              </div>
              {feedback}
            </fieldset>
            {/* A reload can be left, a save cannot. */}
            <div className="p-4 pt-1">
              <SaveActions
                outdated={outdated}
                onLoadLatest={loadLatest}
                label={editing ? "Update" : "Create"}
                onSave={save}
                saving={saving || pending !== null}
                disabled={!Object.keys(changedFields(saved, form)).length}
                onCancel={close}
              />
            </div>
          </OpenRecord>
        )}

        <TabPanel value="stats">
          <DiscountStats />
        </TabPanel>
      </Tabs>
    </fieldset>
  );
}

export { DiscountsSection, DiscountStats };
