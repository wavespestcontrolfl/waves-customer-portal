import { fmtMoney } from "../../../lib/money";

// Why the server wants a person to look before billing (`review_reasons`, from
// reviewReasons in server/routes/admin-billing-recovery.js). `label` is the tag
// on the visit's row; `check` is what to confirm before the draft is made. A reason
// without a `check` offers no draft: the server refuses it, or a read failed (see
// nextStep in BillingRecoveryPage.jsx).
const REASONS = {
  prepay_bill: {
    check: (visit) => `Prepay bill ${visit.prepay_invoice_number} covers this visit, so a draft would bill it a second time. Cancel and use Billed elsewhere. Create a draft only if that prepay bill is wrong.`,
  },
  coverage_unchecked: {
    label: () => "Check for another bill failed",
  },
  combined_invoice: {
    label: () => "Combined invoice needs review",
  },
  prepay_not_covering: {
    label: () => "Not covered by the annual prepay",
    check: () => "The annual prepay on this visit does not cover it. Check that payment, and confirm the customer has not already paid for this visit.",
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

// A review row always asks for a look, also when its reasons are missing or new to this page.
const NO_KNOWN_REASON = ["This visit needs review. Confirm that no other bill, plan or payment already covers it."];

export const draftQuestion = (visit) => {
  const checks = wordsFor(visit, "check");
  return [
    `${visit.customer} · ${visit.service_type} · ${fmtMoney(visit.price)}`,
    ...(checks.length ? checks : NO_KNOWN_REASON),
  ].join("\n\n");
};
