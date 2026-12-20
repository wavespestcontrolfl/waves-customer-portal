import { fmtMoney } from "../../../lib/money";

// Why the server wants a person to look before billing (`review_reasons`, from
// reviewReasons in server/routes/admin-billing-recovery.js). `label` is the tag
// on the visit's row; `check` is what to confirm before the draft is made. A
// part-paid visit is not here: the server refuses its draft, so its row points
// to Invoices instead.
const REASONS = {
  prepay_bill: {
    check: (visit) => `Prepay bill ${visit.prepay_invoice_number} already covers this visit. A draft would bill it a second time. Use Billed elsewhere instead.`,
  },
  prepay_unchecked: {
    label: () => "Prepay not checked",
    check: () => "The prepay check failed, so a prepay bill may already cover this visit. Reload the page to check again before billing.",
  },
  ended_prepay: {
    label: () => "Old annual prepay",
    check: () => "The annual prepay on this visit is no longer active. Confirm the customer has not already paid for it.",
  },
  per_application: {
    label: () => "Per application",
    check: (visit) => `Billed per application (${fmtMoney(visit.price)}/visit, auto-charged at completion). Confirm completion billing really did miss this visit.`,
  },
  monthly: {
    label: (visit) => `Monthly rate ${fmtMoney(visit.monthly_rate)}`,
    check: (visit) => `Has a monthly rate (${fmtMoney(visit.monthly_rate)}). Confirm the customer is NOT billed on a recurring cadence.`,
  },
  service_type: {
    label: () => "May be a free visit",
    check: () => "Inspection, trap and rodent visits can be free. Confirm this one should be billed.",
  },
};

const wordsFor = (visit, kind) => (visit.review_reasons || []).map((reason) => REASONS[reason]?.[kind]?.(visit)).filter(Boolean);

export const reviewTags = (visit) => wordsFor(visit, "label");

export const draftQuestion = (visit) => [
  `${visit.customer} · ${visit.service_type} · ${fmtMoney(visit.price)}`,
  ...wordsFor(visit, "check"),
].join("\n\n");
