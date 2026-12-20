import { Checkbox, Field, Input, Select, cn } from "../../components/ui";
import { THIRD_PARTY_ROLE_OPTIONS, thirdPartyRoleLabel } from "./contractSendFields";

function RecipientModeToggle({ recipientType, onRecipientTypeChange, allowed }) {
  const modes = [
    { key: "customer", label: "Customer", disabled: false },
    { key: "third_party", label: "Third party", disabled: !allowed },
  ];
  return (
    <div role="group" aria-label="Send to" className="grid grid-cols-2 gap-2">
      {modes.map(({ key, label, disabled }) => {
        const active = recipientType === key;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onRecipientTypeChange(key)}
            className={cn(
              "inline-flex min-h-[44px] items-center justify-center rounded-sm border-hairline px-3 text-ui-body font-medium u-focus-ring",
              active
                ? "border-[var(--waves-ice-border,#b8e3fa)] bg-[var(--waves-ice,#e3f5fd)] font-semibold text-[var(--waves-ocean,#065a8c)]"
                : "border-zinc-200 bg-white text-zinc-800 hover:bg-zinc-50",
              disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function ThirdPartySummary({ templateName, customerName, propertyLabel, thirdParty }) {
  const name = String(thirdParty.name || "").trim();
  const email = String(thirdParty.email || "").trim();
  if (!name || !email) return null;
  const roleLabel = thirdPartyRoleLabel(thirdParty.role);
  return (
    <div className="rounded-sm border-hairline border-[var(--waves-ice-border,#b8e3fa)] bg-[var(--waves-ice,#e3f5fd)]/60 p-3 text-ui-body text-zinc-900">
      <div className="font-medium">Confirm third-party recipient</div>
      <div className="mt-1 break-words text-ink-secondary">
        Sending <strong className="text-zinc-900">{templateName}</strong>
        {propertyLabel ? <> for <strong className="text-zinc-900">{propertyLabel}</strong></> : null}
        {" "}on behalf of <strong className="text-zinc-900">{customerName}</strong> to{" "}
        <strong className="text-zinc-900">{name}</strong> ({roleLabel}) at{" "}
        <strong className="text-zinc-900">{email}</strong>. Email only.
      </div>
    </div>
  );
}

function ThirdPartyUnavailableNotice({ onSwitchToCustomer }) {
  return (
    <div role="alert" className="space-y-2 rounded-sm border-hairline border-red-200 bg-red-50/70 p-3 text-ui-body text-alert-fg">
      <div>
        Third-party sending is turned off or not allowed for this document. Sending is paused so this does not go to the customer by mistake.
      </div>
      <button
        type="button"
        onClick={onSwitchToCustomer}
        className="inline-flex min-h-[40px] items-center rounded-sm border-hairline border-zinc-300 bg-white px-3 text-ui-body font-medium text-zinc-900 hover:bg-zinc-50 u-focus-ring"
      >
        Switch to customer
      </button>
    </div>
  );
}

function ThirdPartyFieldsForm({ template, customerName, propertyLabel, thirdParty, onThirdPartyChange }) {
  const requiresSignature = template?.requiresSignature !== false;
  const roleLabel = thirdPartyRoleLabel(thirdParty.role);
  return (
    <div className="space-y-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50/70 p-3">
      <Field label="Recipient full name">
        <Input
          value={thirdParty.name}
          onChange={(event) => onThirdPartyChange("name", event.target.value)}
          placeholder="e.g. Jordan Smith"
        />
      </Field>
      <Field label="Role">
        <Select value={thirdParty.role} onChange={(event) => onThirdPartyChange("role", event.target.value)}>
          {THIRD_PARTY_ROLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </Select>
      </Field>
      <Field label="Recipient email">
        <Input
          type="email"
          value={thirdParty.email}
          onChange={(event) => onThirdPartyChange("email", event.target.value)}
          placeholder="manager@example.com"
        />
      </Field>
      {requiresSignature && (
        <Checkbox
          className="shrink-0"
          label={`I confirm this recipient is authorized to sign for ${customerName || "the customer"} as ${roleLabel}.`}
          checked={thirdParty.authorityConfirmed}
          onChange={(event) => onThirdPartyChange("authorityConfirmed", event.target.checked)}
        />
      )}
      <ThirdPartySummary
        templateName={template?.name || "this document"}
        customerName={customerName || "the customer"}
        propertyLabel={propertyLabel}
        thirdParty={thirdParty}
      />
    </div>
  );
}

export default function ContractThirdPartySection({
  enabled,
  template,
  customerName,
  propertyLabel,
  recipientType,
  onRecipientTypeChange,
  thirdParty,
  onThirdPartyChange,
}) {
  const allowed = template?.thirdPartyAllowed === true;
  const unavailableSelected = recipientType === "third_party" && (!enabled || !allowed);
  if (!enabled && !unavailableSelected) return null;

  return (
    <div className="space-y-3">
      {enabled && (
        <div className="space-y-1.5">
          <div className="ui-label text-ink-secondary">Send to</div>
          <RecipientModeToggle
            recipientType={recipientType}
            onRecipientTypeChange={onRecipientTypeChange}
            allowed={allowed}
          />
          {!allowed && !unavailableSelected && (
            <div className="text-ui-body text-ink-secondary">
              This agreement must be sent directly to the customer.
            </div>
          )}
        </div>
      )}

      {unavailableSelected && (
        <ThirdPartyUnavailableNotice onSwitchToCustomer={() => onRecipientTypeChange("customer")} />
      )}

      {enabled && allowed && recipientType === "third_party" && (
        <ThirdPartyFieldsForm
          template={template}
          customerName={customerName}
          propertyLabel={propertyLabel}
          thirdParty={thirdParty}
          onThirdPartyChange={onThirdPartyChange}
        />
      )}
    </div>
  );
}
