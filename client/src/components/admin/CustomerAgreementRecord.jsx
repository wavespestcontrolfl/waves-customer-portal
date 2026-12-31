// admin-ui-standard: v1
// One agreement on the Documents tab: what it is, where it stands and what happened to it. The office's buttons are its children.
import { Badge } from "../ui";

const dateLabel = (at) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function contractStatusTone(status) {
  if (status === "signed") return "accent";
  if (status === "cancelled" || status === "voided") return "alert";
  return "neutral";
}

export function statusLabel(status) {
  return String(status || "draft")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function isContractExpired(contract) {
  if (!contract?.shareTokenExpiresAt) return false;
  if (["signed", "cancelled", "voided"].includes(contract.status)) return false;
  return new Date(contract.shareTokenExpiresAt).getTime() < Date.now();
}

export function contractDeliverySteps(contract) {
  if (!contract) return [];
  const steps = [
    { key: "created", label: "Created", at: contract.createdAt, done: !!contract.createdAt },
    { key: "sent", label: "Sent", at: contract.sharedAt, done: !!contract.sharedAt },
    { key: "viewed", label: "Viewed", at: contract.viewedAt, done: !!contract.viewedAt },
  ];
  if (contract.status === "cancelled") {
    steps.push({ key: "cancelled", label: "Cancelled", at: contract.cancelledAt, done: true });
  } else if (contract.status === "signed") {
    steps.push({ key: "signed", label: "Signed", at: contract.signedAt, done: true });
  } else if (isContractExpired(contract)) {
    steps.push({ key: "expired", label: "Expired", at: contract.shareTokenExpiresAt, done: true });
  } else {
    steps.push({ key: "open", label: "Open", at: contract.shareTokenExpiresAt, done: false });
  }
  return steps;
}

const THIRD_PARTY_ROLE_LABELS_360 = {
  property_manager: "Property manager",
  landlord: "Landlord",
  spouse: "Spouse",
  authorized_agent: "Authorized agent",
  other: "Other recipient",
};

function ThirdPartyContractRecipientNote({ contract }) {
  if (contract?.recipientType === "legacy_unverified") {
    const sentTo = contract.recipientEmail ? ` (${contract.recipientEmail})` : "";
    return (
      <div className="mt-1 flex flex-wrap items-center gap-2 text-14 text-ink-secondary">
        <Badge tone="alert">Unverified recipient</Badge>
        <span className="break-words">Quarantined alternate email{sentTo} · Cancel and resend in Contracts</span>
      </div>
    );
  }
  if (contract?.recipientType !== "third_party") return null;
  const roleLabel = THIRD_PARTY_ROLE_LABELS_360[String(contract.recipientRole || "").toLowerCase()] || "Authorized representative";
  const summary = [contract.recipientName, roleLabel, contract.recipientEmail].filter(Boolean).join(" · ");
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-14 text-ink-secondary">
      <Badge tone="neutral">Third party</Badge>
      <span className="break-words">Sent to: {summary || "Third-party recipient"} · Manage delivery in Contracts</span>
    </div>
  );
}

export default function CustomerAgreementRecord({ contract, title = null, children = null }) {
  return (
    <article className="c360-contract-record">
      <div className="c360-contract-record-document">
        {title || contract.title || contract.documentTemplateKey || "Document"}
        <ThirdPartyContractRecipientNote contract={contract} />
      </div>
      <div className="c360-contract-record-status">
        <Badge tone={contractStatusTone(contract.status)}>
          {statusLabel(contract.status)}
        </Badge>
      </div>
      <div className="c360-contract-record-created"><span className="c360-contract-field-label">Created</span>{dateLabel(contract.createdAt)}</div>
      <div className="c360-contract-record-signed"><span className="c360-contract-field-label">Signed</span>
        {contract.signedAt ? dateLabel(contract.signedAt) : "—"}
      </div>
      <div className="c360-contract-record-delivery"><span className="c360-contract-field-label">Recorded events</span>
        <div className="flex flex-wrap gap-1">
          {contractDeliverySteps(contract).filter((step) => step.done).map((step) => (
            <span
              key={step.key}
              className="px-2 py-1 inline-flex items-center rounded-md border-hairline text-14 bg-surface-sunken border-zinc-200 text-ink-primary"
              title={step.at ? dateLabel(step.at) : ""}
            >
              {step.label}{step.at ? ` · ${dateLabel(step.at)}` : " · Date not recorded"}
            </span>
          ))}
        </div>
      </div>
      {children}
    </article>
  );
}
