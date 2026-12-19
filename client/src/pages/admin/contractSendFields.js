/**
 * Explicit typed merge-field registry and delivery helpers for the Contracts
 * Send screen. Keeps raw JSON and protected server-governed keys (such as
 * agreement.payment_terms or estimate provenance) out of the everyday send UX.
 */
import { NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY } from "../../lib/pretreatWarrantyValues";

export { NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY };

export const BUILDER_MASTER_AGREEMENT_KEY = "service_agreement.termite_builder_master_agreement";
export const BUILDER_LOT_ORDER_KEY = "service_agreement.termite_builder_lot_order";

// Server fills these from customer, business, session staff, or business rules.
const SERVER_OWNED_KEYS = new Set([
  "agreement.payment_terms",
  "agreement.consumer_notice_date",
  "issuer.date",
]);

// Explicit editable field definitions. Unknown keys are never blindly converted
// into arbitrary inputs that could expose protected internal template context.
const FIELD_REGISTRY = {
  "service.date": {
    key: "service.date",
    label: "Treatment date",
    type: "date",
    required: true,
    showTodayChip: true,
  },
  "agreement.start_date": {
    key: "agreement.start_date",
    label: "Agreement start date",
    type: "date",
    required: true,
    showTodayChip: true,
  },
  "inspection.date": {
    key: "inspection.date",
    label: "Inspection date",
    type: "date",
    required: true,
    showTodayChip: true,
  },
  "service.name": {
    key: "service.name",
    label: "Service name",
    type: "text",
    required: false,
    placeholder: "e.g. Quarterly Pest Control",
  },
};

const BUILDER_FIELD_REGISTRY = {
  "agreement.price_schedule": { key: "agreement.price_schedule", label: "Price schedule", type: "text", required: true },
  "lot.lot_block": { key: "lot.lot_block", label: "Lot / block", type: "text", required: true },
  "lot.subdivision": { key: "lot.subdivision", label: "Subdivision", type: "text", required: true },
  "lot.address": { key: "lot.address", label: "Lot address", type: "text", required: true },
  "lot.permit": { key: "lot.permit", label: "Permit number", type: "text", required: true },
  "lot.structures": { key: "lot.structures", label: "Structures", type: "text", required: true },
  "lot.treatment": { key: "lot.treatment", label: "Treatment method", type: "text", required: true },
  "lot.price_basis": { key: "lot.price_basis", label: "Price basis", type: "text", required: true },
  "lot.agreement_date": { key: "lot.agreement_date", label: "Master agreement date", type: "us_date", required: true, showTodayChip: true },
  "lot.scheduled_date": { key: "lot.scheduled_date", label: "Expected slab pour date", type: "us_date", required: true, showTodayChip: true },
  "lot.price_total": { key: "lot.price_total", label: "Total lot price", type: "text", required: true, placeholder: "$0.00" },
  "lot.disturbed_soil_price": { key: "lot.disturbed_soil_price", label: "Re-treatment price", type: "text", required: true, placeholder: "$0.00" },
  "lot.renewal_fee": { key: "lot.renewal_fee", label: "Annual renewal fee", type: "text", required: true, placeholder: "$149.00" },
  "issuer.name": { key: "issuer.name", label: "Waves signer name", type: "text", required: true },
  "issuer.title": { key: "issuer.title", label: "Waves signer title", type: "text", required: true, placeholder: "Owner / Operator" },
};

export function extractTemplateVariables(text) {
  const found = new Set();
  String(text || "").replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key) => {
    found.add(key);
    return _match;
  });
  return [...found].sort();
}

export function isBuilderTemplate(templateKey) {
  return templateKey === BUILDER_MASTER_AGREEMENT_KEY || templateKey === BUILDER_LOT_ORDER_KEY;
}

export function isWarrantyTemplate(templateKey) {
  return templateKey === NEW_CONSTRUCTION_WARRANTY_TEMPLATE_KEY;
}

/**
 * Returns the ordered list of typed manual fields required to send this
 * template, omitting customer.*, business.*, server-filled issuer fields
 * (for non-builder docs), and protected business-logic fields.
 */
export function getSendFieldsForTemplate(templateKey, activeVersion) {
  if (!activeVersion || isWarrantyTemplate(templateKey)) return [];
  const rawVars = extractTemplateVariables(`${activeVersion.title || ""}\n${activeVersion.body || ""}`);
  const builder = isBuilderTemplate(templateKey);
  const fields = [];
  for (const key of rawVars) {
    if (key.startsWith("customer.") || key.startsWith("business.") || key.startsWith("estimate.")) continue;
    if (SERVER_OWNED_KEYS.has(key)) continue;
    if (!builder && key === "issuer.name") continue;
    const def = builder ? (BUILDER_FIELD_REGISTRY[key] || FIELD_REGISTRY[key]) : FIELD_REGISTRY[key];
    if (def) fields.push(def);
  }
  return fields;
}

export function todayEtIsoDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function isoToUsDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!m) return String(iso || "").trim();
  return `${m[2]}/${m[3]}/${m[1]}`;
}

export function buildSendValuesPayload(fields, fieldValues) {
  const payload = {};
  for (const field of fields) {
    const raw = String(fieldValues[field.key] || "").trim();
    if (!raw) continue;
    const value = field.type === "us_date" ? isoToUsDate(raw) : raw;
    const parts = field.key.split(".");
    let node = payload;
    for (const part of parts.slice(0, -1)) {
      if (!node[part] || typeof node[part] !== "object") node[part] = {};
      node = node[part];
    }
    node[parts[parts.length - 1]] = value;
  }
  return payload;
}

export function missingRequiredFieldLabels(fields, fieldValues) {
  return fields
    .filter((field) => field.required && !String(fieldValues[field.key] || "").trim())
    .map((field) => field.label);
}

export function customerHasEmail(customer) {
  return Boolean(String(customer?.email || "").trim());
}

export function customerHasPhone(customer) {
  return Boolean(String(customer?.phone || "").trim());
}

export function resolveInitialDeliveryChoice(templateDefaultChannel, customer) {
  const hasEmail = customerHasEmail(customer);
  const hasPhone = customerHasPhone(customer);
  const preferred = String(templateDefaultChannel || "email").toLowerCase();
  if (preferred === "both" && hasEmail && hasPhone) return "both";
  if (preferred === "sms" && hasPhone) return "sms";
  if (preferred === "email" && hasEmail) return "email";
  if (hasEmail) return "email";
  if (hasPhone) return "sms";
  return preferred === "sms" ? "sms" : "email";
}

export function channelsForChoice(choice) {
  if (choice === "both") return ["email", "sms"];
  if (choice === "sms") return ["sms"];
  return ["email"];
}

export function sendButtonLabel(choice, { sending = false, isReplacement = false } = {}) {
  if (sending) return "Sending…";
  if (isReplacement) {
    if (choice === "both") return "Send new link to both";
    if (choice === "sms") return "Send new SMS link";
    return "Send new email link";
  }
  if (choice === "both") return "Send email & SMS";
  if (choice === "sms") return "Send SMS";
  return "Send email";
}

const CHANNEL_COPY = {
  email: { label: "Email", lower: "email", verb: "emailed" },
  sms: { label: "SMS", lower: "SMS", verb: "texted" },
};

export function summarizeDeliveryResult(deliveries = []) {
  const succeeded = deliveries.filter((item) => item.ok);
  const failed = deliveries.filter((item) => !item.ok);

  if (succeeded.length > 0 && failed.length === 0) {
    if (succeeded.length >= 2) return { kind: "sent", text: "Sent by email and SMS." };
    const copy = CHANNEL_COPY[succeeded[0].channel] || CHANNEL_COPY.sms;
    return { kind: "sent", text: `Sent by ${copy.lower}.` };
  }
  if (succeeded.length > 0 && failed.length > 0) {
    const okCopy = CHANNEL_COPY[succeeded[0].channel] || CHANNEL_COPY.sms;
    const failCopy = CHANNEL_COPY[failed[0].channel] || CHANNEL_COPY.sms;
    const detail = failed[0].error ? ` (${failed[0].error})` : "";
    return {
      kind: "partial",
      text: `${okCopy.label} sent. ${failCopy.label} failed${detail}. The ${okCopy.verb} link still works.`,
    };
  }
  const reasons = failed.map((item) => `${item.channel.toUpperCase()}: ${item.error || "Delivery failed"}`);
  return {
    kind: "failed",
    text: reasons.join(" · ") || "Could not send document.",
  };
}

export function filterAndSortTemplates(templates = [], searchTerm = "") {
  const needle = String(searchTerm || "").trim().toLowerCase();
  const filtered = needle
    ? templates.filter((item) => {
      const haystack = [
        item.name,
        item.description,
        ...(Array.isArray(item.tags) ? item.tags : []),
      ].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(needle);
    })
    : templates;
  return [...filtered].sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
}
