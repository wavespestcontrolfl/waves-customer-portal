// admin-ui-standard: v1
// Shared one-tap churn taxonomy picker for admin stage→churned flows
// (Customer 360 edit modal + Customers directory inline editor).
// Keeps every manual churn out of the "unclassified" bucket on the dashboard
// Churn Reasons Pareto card. Codes mirror customers_churn_reason_code_check
// minus 'unclassified'.
import { Button, Select } from "../ui";

export const CHURN_REASON_OPTIONS = [
  { code: "price", label: "Price" },
  { code: "results", label: "Results" },
  { code: "service_quality", label: "Service quality" },
  { code: "moving", label: "Moving" },
  { code: "seasonal_pause", label: "Seasonal / away" },
  { code: "competitor", label: "Competitor" },
  { code: "financial", label: "Financial" },
  { code: "no_longer_needed", label: "No longer needed" },
  { code: "other", label: "Other" },
];

const QUICK_CODES = ["price", "results", "moving", "service_quality", "seasonal_pause", "competitor"];

export function initialEditableChurnReasonCode(stage, code) {
  if (stage !== "churned" || !code || code === "unclassified") return "";
  return code;
}

export function isChurnReasonMissing(stage, initialStage, value) {
  return stage === "churned" && initialStage !== "churned" && (!value || value === "unclassified");
}

export function applyChurnReasonToPayload(payload, editForm, initialForm) {
  const next = { ...payload };
  delete next.churnReasonCode;
  if (editForm.pipelineStage !== "churned") return next;
  const code = editForm.churnReasonCode || "";
  if (!code || code === "unclassified") return next;
  const enteringChurned = initialForm?.pipelineStage !== "churned";
  if (enteringChurned || code !== (initialForm?.churnReasonCode || "")) {
    next.churnReasonCode = code;
  }
  return next;
}

export function EditChurnReasonField({
  id = "churn-reason-code",
  stage,
  initialStage,
  value = "",
  onChange,
  disabled = false,
}) {
  if (stage !== "churned") return null;
  return (
    <ChurnReasonPicker
      id={id}
      value={value}
      onChange={onChange}
      required={initialStage !== "churned"}
      disabled={disabled}
    />
  );
}

export default function ChurnReasonPicker({
  id = "churn-reason-code",
  value = "",
  onChange,
  required = false,
  disabled = false,
}) {
  const missing = required && !value;
  return (
    <div className="col-span-full flex flex-col gap-2 pt-1">
      <label htmlFor={id} className="block text-14 font-medium text-ink-primary">
        Churn reason {required ? "(required)" : "(optional)"}
      </label>
      <div className="flex flex-wrap gap-2" role="group" aria-label="Common churn reasons">
        {QUICK_CODES.map((code) => {
          const opt = CHURN_REASON_OPTIONS.find((o) => o.code === code);
          const selected = value === code;
          return (
            <Button key={code} aria-pressed={selected} disabled={disabled} onClick={() => onChange(code)}>
              {opt.label}
            </Button>
          );
        })}
      </div>
      <Select
        id={id}
        aria-label="Churn reason"
        value={value || ""}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="w-full"
      >
        <option value="">Select a churn reason…</option>
        {CHURN_REASON_OPTIONS.map((o) => (
          <option key={o.code} value={o.code}>{o.label}</option>
        ))}
      </Select>
      {missing && (
        <div className="text-14 text-alert-fg">
          Pick a churn reason before saving as Churned.
        </div>
      )}
    </div>
  );
}
