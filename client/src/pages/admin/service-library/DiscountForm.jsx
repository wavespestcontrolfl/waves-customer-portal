// admin-ui-standard: v1
import { useState } from "react";
import { Checkbox, Field, Input, Select, Switch } from "../../../components/ui";

const ONLY_FOR = [
  ["requires_military", "Military"],
  ["requires_senior", "Senior"],
  ["requires_multi_home", "Multi-home"],
  ["requires_new_customer", "New customer"],
  ["requires_referral", "Referral"],
  ["requires_prepayment", "Prepayment"],
];

// What narrows or caps a discount from inside Advanced.
const LIMITS = ["max_discount_dollars", "min_subtotal", "min_service_count", "service_key_filter", "is_waveguard_tier_discount"];

function Section({ title, children }) {
  return (
    <section aria-label={title} className="space-y-4 border-t border-hairline border-zinc-200 pt-4">
      <h3 className="m-0 text-ui-body font-medium text-zinc-900">{title}</h3>
      {children}
    </section>
  );
}

const Columns = ({ children }) => <div className="grid grid-cols-1 gap-4 md:grid-cols-2">{children}</div>;

function SwitchRow({ label, checked, onChange }) {
  return (
    <div className="flex min-h-[48px] items-center justify-between gap-4 border-b border-hairline border-zinc-200 py-2">
      <span className="text-ui-body text-zinc-900">{label}</span>
      <Switch aria-label={label} checked={Boolean(checked)} onChange={onChange} />
    </div>
  );
}

function TextField({ name, label, form, update, ...input }) {
  return (
    <Field label={label}>
      <Input value={form[name]} onChange={(event) => update(name, event.target.value)} {...input} />
    </Field>
  );
}

const DOLLARS = { type: "number", inputMode: "decimal" };

function Basics({ form, update }) {
  const type = form.discount_type;
  const unit = type.includes("percentage") ? "(%)" : "($)";
  return (
    <Columns>
      <TextField name="name" label="Name" form={form} update={update} />
      <TextField name="description" label="Description" form={form} update={update} />
      <Field label="Type">
        <Select value={type} onChange={(event) => update("discount_type", event.target.value)}>
          <option value="fixed_amount">Amount ($)</option>
          <option value="percentage">Percentage (%)</option>
          <option value="variable_amount">Variable Amount ($)</option>
          <option value="variable_percentage">Variable Percentage (%)</option>
          <option value="free_service">Free Service</option>
        </Select>
      </Field>
      <TextField
        name="amount"
        label={type.startsWith("variable") ? `Amount ${unit}, base/default` : `Amount ${unit}`}
        form={form}
        update={update}
        disabled={type === "free_service"}
        {...DOLLARS}
      />
    </Columns>
  );
}

function OnlyFor({ form, update }) {
  return (
    <Section title="Only for">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3">
        {ONLY_FOR.map(([key, label]) => (
          <Checkbox key={key} label={label} checked={Boolean(form[key])} onChange={(event) => update(key, event.target.checked)} />
        ))}
      </div>
      <Columns>
        <Field label="WaveGuard tier">
          <Select value={form.requires_waveguard_tier} onChange={(event) => update("requires_waveguard_tier", event.target.value)}>
            <option value="">Any / None</option>
            <option>Platinum</option>
            <option>Gold</option>
            <option>Silver</option>
            <option>Bronze</option>
            <option>One-Time</option>
          </Select>
        </Field>
      </Columns>
    </Section>
  );
}

function HowItWorks({ form, update, promo }) {
  const row = (key, label) => <SwitchRow label={label} checked={form[key]} onChange={(on) => update(key, on)} />;
  return (
    <Section title="How it works">
      <div>
        {row("is_active", "Active")}
        {row("is_auto_apply", "Apply automatically")}
        {row("show_in_estimates", "Show in estimates")}
        {row("show_in_invoices", "Show in invoices")}
        {row("is_stackable", "Combine with other discounts")}
        {!form.is_stackable && (
          <div className="border-b border-hairline border-zinc-200 py-4">
            <TextField name="stack_group" label="Stack group" form={form} update={update} />
          </div>
        )}
        <SwitchRow label="Promo code" checked={promo.on} onChange={promo.set} />
      </div>
      {promo.on && (
        <Columns>
          <TextField name="promo_code" label="Code" form={form} update={update} placeholder="e.g. SUMMER25" />
          <TextField name="promo_code_expiry" label="Expiry" form={form} update={update} type="datetime-local" />
          <TextField name="promo_code_max_uses" label="Max uses" form={form} update={update} type="number" />
        </Columns>
      )}
    </Section>
  );
}

// Folded, unless the saved discount has a limit in it or its type needs a service.
function Advanced({ form, saved, update, isNew }) {
  const [picked, setPicked] = useState(null);
  const open = picked ?? (form.discount_type === "free_service" || LIMITS.some((key) => saved[key]));
  return (
    <details open={open} onToggle={(event) => setPicked(event.currentTarget.open)}>
      <summary className="u-focus-ring min-h-[44px] cursor-pointer py-3 text-ui-body font-medium text-zinc-900">Advanced</summary>
      <Columns>
        <TextField name="discount_key" label="Key" form={form} update={update} disabled={!isNew} />
        <TextField name="service_key_filter" label="Service key filter" form={form} update={update} />
        <TextField name="max_discount_dollars" label="Max discount ($)" form={form} update={update} {...DOLLARS} />
        <TextField name="min_subtotal" label="Min subtotal ($)" form={form} update={update} {...DOLLARS} />
        <TextField name="min_service_count" label="Min service count" form={form} update={update} type="number" />
        <TextField name="priority" label="Priority (lower = first)" form={form} update={update} type="number" />
      </Columns>
      <SwitchRow label="Tier discount" checked={form.is_waveguard_tier_discount} onChange={(on) => update("is_waveguard_tier_discount", on)} />
    </details>
  );
}

// `promo`: { on, set(on) }. The page holds it, because a save needs a code while it is on.
export default function DiscountForm({ form, saved, update, promo, isNew }) {
  return (
    <>
      <Basics form={form} update={update} />
      <OnlyFor form={form} update={update} />
      <HowItWorks form={form} update={update} promo={promo} />
      <Advanced form={form} saved={saved} update={update} isNew={isNew} />
    </>
  );
}
