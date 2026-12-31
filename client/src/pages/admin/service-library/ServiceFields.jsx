// admin-ui-standard: v1
import { AdvancedFields, Field, FormGrid, FormSection, FormWide, Input, Select, SwitchRow, Textarea } from "../../../components/ui";
import { SERVICE_CATEGORIES } from "../../../constants/serviceCategories";

const BILLING = [["recurring", "Recurring"], ["one_time", "One-Time"], ["free", "Free"]];
const PRICING = [["variable", "Variable"], ["fixed", "Fixed"], ["quoted", "Quoted"]];
const FREQUENCY = [
  ["", "N/A"],
  ["monthly", "Monthly"],
  ["every_6_weeks", "Every 6 Weeks"],
  ["seasonal_feb_oct", "Seasonal (Feb–Oct)"],
  ["bimonthly", "Bi-Monthly"],
  ["quarterly", "Quarterly"],
  ["semiannual", "Semiannual"],
  ["annual", "Annual"],
];

const has = (value) => value !== null && value !== undefined && value !== "";

// The boxes of one form, each named after the column it saves.
function boxes(form, set) {
  const text = (key, label, extra) => (
    <Field label={label}>
      <Input name={key} value={form[key] ?? ""} onChange={(e) => set(key, e.target.value)} {...extra} />
    </Field>
  );
  const number = (key, label) => (
    <Field label={label}>
      <Input name={key} type="number" inputMode="decimal" value={form[key] ?? ""} onChange={(e) => set(key, e.target.value === "" ? "" : Number(e.target.value))} />
    </Field>
  );
  const pick = (key, label, options) => (
    <Field label={label}>
      <Select name={key} value={form[key] || ""} onChange={(e) => set(key, e.target.value)}>
        {options.map(([value, words]) => <option key={value} value={value}>{words}</option>)}
      </Select>
    </Field>
  );
  const area = (key, label, rows, extra) => (
    <Field label={label}>
      <Textarea {...extra} name={key} rows={rows} value={form[key] || ""} onChange={(e) => set(key, e.target.value)} />
    </Field>
  );
  const row = (key, label, under) => <SwitchRow label={label} checked={form[key]} onChange={(on) => set(key, on)}>{under}</SwitchRow>;
  return { text, number, pick, area, row };
}

function CloseoutFields({ form, set, source }) {
  const { row } = boxes(form, set);
  return (
      <FormSection title="Needed to close the visit">
          <div>
            {row("requires_service_report", "Service report")}
            {row("requires_application_log", "Application/material log")}
            {row("requires_customer_signature", "Customer signature")}
            {row("requires_customer_notice", "Customer notice")}
          </div>
          <FormGrid>
            <Field label="Required Photos">
              <Input name="required_photo_count" type="number" min="0" step="1" value={form.required_photo_count} onChange={(e) => set("required_photo_count", e.target.value === "" ? 0 : Number(e.target.value))} />
            </Field>
            <Field label="Rules come from"><Input value={source} disabled /></Field>
          </FormGrid>
        </FormSection>
  );
}

// The save refuses a duration outside its limits, and the limits are in Advanced.
function outsideLimits(form) {
  const [min, usual, max] = ["min_duration_minutes", "default_duration_minutes", "max_duration_minutes"].map((key) => (has(form[key]) ? Number(form[key]) : null));
  const over = (low, high) => low !== null && high !== null && low > high;
  return over(min, usual) || over(usual, max) || over(min, max);
}

function RareFields({ form, set, isNew, blankColor }) {
  const { text, number, area } = boxes(form, set);
  return (
      <AdvancedFields startOpen={outsideLimits(form)}>
          <FormGrid>
            <FormWide>{text("service_key", "Service Key", { disabled: !isNew, title: "Service keys are locked after creation" })}</FormWide>
            <FormWide>{text("short_name", "Short Name")}</FormWide>
            <FormWide>{text("subcategory", "Subcategory")}</FormWide>
            {number("min_duration_minutes", "Min Duration")}
            {number("max_duration_minutes", "Max Duration")}
            {number("min_tech_skill_level", "Min Tech Skill Level")}
            {number("sort_order", "Search tie-breaker")}
            <Field label="Color"><Input name="color" type="color" className="px-1" value={form.color || blankColor} onChange={(e) => set("color", e.target.value)} /></Field>
          </FormGrid>
          {area("default_products", "Default Products (JSON)", 3, { placeholder: '["Example"]' })}
      </AdvancedFields>
  );
}

export default function ServiceFields({ form, saved, set, isNew, closeoutSource, blankColor }) {
  const { text, number, pick, area, row } = boxes(form, set);
  // A box that does not apply is left out, unless it holds a value. One being cleared stays until the save.
  const filled = (...keys) => keys.some((key) => has(form[key]) || has(saved[key]));
  const repeats = form.billing_type === "recurring" || filled("frequency", "visits_per_year");
  const ranged = form.pricing_type !== "fixed" || filled("price_range_min", "price_range_max");
  return (
    <>
      <div className="space-y-4">
        <FormGrid>
          <FormWide>{text("name", "Name", { required: true })}</FormWide>
          <FormWide>{pick("category", "Category", SERVICE_CATEGORIES.map((c) => [c.value, c.label]))}</FormWide>
          {pick("billing_type", "Billing Type", BILLING)}
          {number("default_duration_minutes", "Duration (min)")}
          {repeats && pick("frequency", "Frequency", FREQUENCY)}
          {repeats && number("visits_per_year", "Visits/Year")}
        </FormGrid>
        {area("description", "Description", 3)}
      </div>
      <FormSection title="Pricing">
        <FormGrid>
          {pick("pricing_type", "Pricing Type", PRICING)}
          {number("base_price", "Price")}
          {ranged && number("price_range_min", "Price Range Min")}
          {ranged && number("price_range_max", "Price Range Max")}
        </FormGrid>
      </FormSection>
      <FormSection title="How it works">
        <div>
          {isNew && row("is_active", "Active")}
          {row("is_waveguard", "WaveGuard")}
          {row("customer_visible", "Customer Visible")}
          {row("booking_enabled", "Booking Enabled")}
          {row("public_quote_selectable", "Quote Form Selectable")}
          {row("requires_license", "Requires License", (form.requires_license || filled("license_category")) && text("license_category", "License Category"))}
          {row("requires_follow_up", "Requires Follow-up", form.requires_follow_up && number("follow_up_interval_days", "Follow-up Interval (days)"))}
        </div>
      </FormSection>
      {!isNew && <CloseoutFields form={form} set={set} source={closeoutSource} />}
      <div className="border-t border-hairline border-zinc-200 pt-4">{area("internal_notes", "Internal Notes", 2)}</div>
      <RareFields form={form} set={set} isNew={isNew} blankColor={blankColor} />
    </>
  );
}
