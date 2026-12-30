// admin-ui-standard: v1
import { useState } from "react";
import ActionSlider from "../../../components/admin/ActionSlider";
import { Button, CardBody, Field, Input, SwitchRow, Textarea, cn } from "../../../components/ui";
import { Empty, ErrorRow, Section } from "./parts";

function settingSections(step2) {
  const money = (key, label) => ({ key, label: `${label} ($)`, type: "money" });
  const number = (key, label) => ({ key, label, type: "number" });
  const toggle = (key, label) => ({ key, label, type: "boolean" });
  const long = (key, label) => ({ key, label, type: "textarea" });
  return [
    ["Rewards", [
      { ...money("referrer_reward_cents", step2 ? "Referrer reward, used only while Step 2 is off" : "Referrer reward"), wide: step2 },
      money("referee_discount_cents", "Friend discount"),
    ]],
    ...(step2 ? [["Step 2 member credit", [
      money("step2_referrer_reward_cents", "Member credit"),
      { ...number("step2_annual_credit_cap", "Member credits per year"), min: 1 },
    ]]] : []),
    ["Tier bonuses", [
      money("bonus_silver_cents", "Silver bonus"),
      money("bonus_gold_cents", "Gold bonus"),
      money("bonus_platinum_cents", "Platinum bonus"),
    ]],
    ["Milestones", [
      money("milestone_3_bonus_cents", "3 referrals bonus"),
      money("milestone_5_bonus_cents", "5 referrals bonus"),
      money("milestone_10_bonus_cents", "10 referrals bonus"),
    ]],
    ["Fraud prevention", [
      number("max_referrals_per_month", "Max referrals per month"),
      money("min_payout_cents", "Minimum payout"),
    ]],
    ["Program", [
      toggle("program_active", "Program active"),
      toggle("require_service_completion", "Require first service"),
      { key: "base_url", label: "Referral link starts with", type: "text" },
    ]],
    ["Text templates", [
      long("invite_sms_template", "Invite text"),
      long("reward_sms_template", "Reward text"),
      long("milestone_sms_template", "Milestone text"),
    ]],
  ];
}

// Shows dollars, saves whole cents. The typed text stays as typed ("25.") until Edit closes; only a real edit
// calls onCents, so an untouched amount stays as it was read. An emptied box is null, which Save refuses: it never means $0.
function MoneyInput({ cents, onCents, ...rest }) {
  const [text, setText] = useState(cents == null ? "" : (cents / 100).toFixed(2));
  return <Input {...rest} type="number" inputMode="decimal" min={0} step="0.01" value={text} onChange={(e) => {
    setText(e.target.value);
    onCents(e.target.value === "" ? null : Math.max(0, Math.round(parseFloat(e.target.value) * 100) || 0));
  }} />;
}

// Takes the whole phone row.
const WIDE = "col-span-2 sm:col-span-1";

function SettingControl({ field: f, value, disabled, onChange }) {
  if (f.type === "boolean") return <div className={WIDE}><SwitchRow label={f.label} checked={value} disabled={disabled} onChange={onChange} /></div>;
  const control = {
    money: () => <MoneyInput cents={value} disabled={disabled} onCents={onChange} />,
    number: () => <Input type="number" min={f.min || 0} step={1} value={value ?? ""} disabled={disabled}
      onChange={(e) => onChange(e.target.value === "" ? null : Math.max(f.min || 0, parseInt(e.target.value) || 0))} />,
    text: () => <Input value={value ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value)} />,
    textarea: () => <Textarea rows={3} value={value || ""} disabled={disabled} onChange={(e) => onChange(e.target.value)} />,
  }[f.type];
  return <Field label={f.label} className={(f.wide || f.type === "text") ? WIDE : undefined}>{control()}</Field>;
}

export function SettingsTab({ settings, step2, draft, saving, onDraft, onSave, failed, onRetry }) {
  if (!settings) return failed ? <ErrorRow what="settings" onRetry={onRetry} /> : <Empty>Loading settings...</Empty>;
  const editing = Boolean(draft);
  const values = draft || settings;
  return <div className="space-y-4">
    {editing
      ? <ActionSlider label="Settings actions" actions={[
        { key: "save", label: "Save", loading: saving, onClick: onSave },
        { key: "cancel", label: "Cancel", quiet: true, disabled: saving, onClick: () => onDraft(null) },
      ]} />
      : <Button className="w-full sm:w-auto" onClick={() => onDraft({ ...settings })}>Edit</Button>}
    {settingSections(step2).map(([title, items]) => (
      <Section key={title} title={title}>
        <CardBody className={cn("grid gap-4", items[0].type === "textarea" ? "grid-cols-1" : "grid-cols-2 items-end lg:grid-cols-3")}>
          {items.map((f) => (
            <SettingControl key={`${f.key}-${editing}`} field={f} value={values[f.key]} disabled={!editing || saving}
              onChange={(value) => onDraft({ ...values, [f.key]: value })} />
          ))}
        </CardBody>
      </Section>
    ))}
  </div>;
}
