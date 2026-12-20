// What the mailbox row says the automation did. Reflects the real auto_action
// outcome (spam kept, Spam Hold, newsletter kept, unlogged invoice) rather than
// assuming every spam/newsletter row was trashed or unsubscribed.
const AUTO_ACTION_LABELS = {
  lead_inquiry: "Lead created",
  vendor_invoice: "Expense logged",
  complaint: "Flagged urgent",
};

const UNLOGGED_INVOICE_REVIEW_LABELS = {
  "invoice_detected:unauthenticated": "Invoice — check sender, not logged",
  "invoice_detected:amount_mismatch": "Invoice — amount mismatch, not logged",
  "invoice_detected:possible_duplicate": "Invoice — possible duplicate, not logged",
  "invoice_detected:closed_period": "Invoice — closed period, not logged",
};

function newsletterActionNote(action) {
  if (action === "owner_approved_unsub_confirmed_trashed") {
    return { text: "Unsubscribed & trashed (approved)", needsReview: false };
  }
  if (action === "owner_approved_unsub_trashed") {
    return { text: "Trashed (approved sender)", needsReview: false };
  }
  if (action === "newsletter_kept") return { text: "Kept in inbox", needsReview: false };
  if (action === "operational_sender_skipped" || action.startsWith("newsletter_skipped_known_")) {
    return { text: "Known sender — kept", needsReview: false };
  }
  if (action === "newsletter_archived") return { text: "Archived", needsReview: false };
  if (action.startsWith("newsletter_unsub")) return { text: "Unsubscribed", needsReview: false };
  return { text: "Kept in inbox", needsReview: false };
}

function spamActionNote(action) {
  if (action === "spam_quarantined") return { text: "Spam Hold — trashes 8 PM", needsReview: true };
  if (action === "spam_quarantine_failed" || action === "spam_quarantine_ambiguous") {
    return { text: "Spam Hold failed — check", needsReview: true };
  }
  if (action === "spam_low_confidence_kept") return { text: "Low spam score — kept", needsReview: false };
  if (action === "spam_skipped_outbound_thread") return { text: "Active thread — kept", needsReview: false };
  if (action === "spam_skipped_transactional") return { text: "Account/listing mail — kept", needsReview: false };
  if (action === "operational_sender_skipped" || action.startsWith("spam_skipped_known_")) {
    return { text: "Known sender — kept", needsReview: false };
  }
  if (action.startsWith("quarantine_restored") || action === "restored_false_positive_spam") {
    return { text: "Restored to inbox", needsReview: false };
  }
  if (action === "spam_trashed_manual") return { text: "Trashed", needsReview: false };
  return { text: "Blocked & trashed", needsReview: false };
}

const REGULATORY_ACTION_NOTES = {
  regulatory_alerted: { text: "Owner alerted", needsReview: false },
  regulatory_alert_pending: { text: "Alert retrying", needsReview: true },
  regulatory_alert_stale_skipped: { text: "Older than 14d — no alert", needsReview: false },
  regulatory_digest_only: { text: "Weekly gov summary", needsReview: false },
};

// These outcomes are named whatever the mail's label is.
const OUTCOME_NOTES = {
  spam_reclass_retry: { text: "Release did not finish", needsReview: true },
  owner_approved_unsub_confirmed_trashed: { text: "Unsubscribed & trashed (approved)", needsReview: false },
  owner_approved_unsub_trashed: { text: "Trashed (approved sender)", needsReview: false },
};

// Returns { text, needsReview } or null.
export function autoActionNote(email) {
  const classification = email?.classification;
  const action = String(email?.auto_action || "");
  if (OUTCOME_NOTES[action]) return OUTCOME_NOTES[action];
  if (classification === "marketing_newsletter") return newsletterActionNote(action);
  if (classification === "spam") return spamActionNote(action);
  if (classification === "regulatory") return REGULATORY_ACTION_NOTES[action] || null;
  const label = AUTO_ACTION_LABELS[classification];
  if (!label) return null;
  if (classification === "vendor_invoice" && !email.expense_id) {
    // "Expense logged" needs positive evidence: a linked expense row.
    const reviewText = UNLOGGED_INVOICE_REVIEW_LABELS[action];
    return reviewText
      ? { text: reviewText, needsReview: true }
      : { text: "Invoice — not logged", needsReview: false };
  }
  return { text: label, needsReview: false };
}
