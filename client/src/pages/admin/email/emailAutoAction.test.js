import { describe, expect, it } from "vitest";
import { autoActionNote } from "./emailAutoAction";

describe("autoActionNote", () => {
  it("keeps the labels for other categories", () => {
    expect(autoActionNote({ classification: "lead_inquiry" }).text).toBe("Lead created");
    expect(autoActionNote({ classification: "other" })).toBeNull();
    // Released from Spam Hold, but the step after it failed: no "Lead created" or "Flagged urgent" yet.
    for (const classification of ["lead_inquiry", "complaint", "spam", "other"]) {
      expect(autoActionNote({ classification, auto_action: "spam_reclass_retry" })).toEqual({ text: "Release did not finish", needsReview: true });
      expect(autoActionNote({ classification, auto_action: "spam_trashed_manual" })).toEqual({ text: "Trashed", needsReview: false });
    }
  });
  it("says Expense logged only for an invoice linked to an expense", () => {
    expect(autoActionNote({ classification: "vendor_invoice", expense_id: "e1", auto_action: "expense_created:42" })).toEqual({ text: "Expense logged", needsReview: false });
    expect(autoActionNote({ classification: "vendor_invoice", expense_id: "e1", auto_action: "invoice_detected:unauthenticated" }).text).toBe("Expense logged");
  });
  it("says not logged for an invoice with no expense link, whatever its marker", () => {
    for (const a of [null, undefined, "operational_sender_skipped", "invoice_detected:not_paid", "invoice_detected:no_amount", "invoice_detected:12:expense_failed"]) {
      expect(autoActionNote({ classification: "vendor_invoice", auto_action: a })).toEqual({ text: "Invoice — not logged", needsReview: false });
    }
  });
  it("flags unauthenticated, amount-mismatch, possible-duplicate, and closed-period invoices for review", () => {
    expect(autoActionNote({ classification: "vendor_invoice", auto_action: "invoice_detected:unauthenticated" }))
      .toEqual({ text: "Invoice — check sender, not logged", needsReview: true });
    expect(autoActionNote({ classification: "vendor_invoice", auto_action: "invoice_detected:amount_mismatch" }))
      .toEqual({ text: "Invoice — amount mismatch, not logged", needsReview: true });
    expect(autoActionNote({ classification: "vendor_invoice", auto_action: "invoice_detected:possible_duplicate" }))
      .toEqual({ text: "Invoice — possible duplicate, not logged", needsReview: true });
    expect(autoActionNote({ classification: "vendor_invoice", auto_action: "invoice_detected:closed_period" }))
      .toEqual({ text: "Invoice — closed period, not logged", needsReview: true });
  });
  it("reflects real newsletter auto_action instead of always saying Unsubscribed", () => {
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "newsletter_kept" }))
      .toEqual({ text: "Kept in inbox", needsReview: false });
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "newsletter_skipped_known_vendor" }))
      .toEqual({ text: "Known sender — kept", needsReview: false });
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "newsletter_archived" }))
      .toEqual({ text: "Archived", needsReview: false });
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "newsletter_unsubscribed:one_click" }))
      .toEqual({ text: "Unsubscribed", needsReview: false });
  });
  it("reflects real spam auto_action and flags Spam Hold for review", () => {
    expect(autoActionNote({ classification: "spam", auto_action: "spam_quarantined" }))
      .toEqual({ text: "Spam Hold — trashes 8 PM", needsReview: true });
    expect(autoActionNote({ classification: "spam", auto_action: "spam_quarantine_failed" }))
      .toEqual({ text: "Spam Hold failed — check", needsReview: true });
    expect(autoActionNote({ classification: "spam", auto_action: "spam_low_confidence_kept" }))
      .toEqual({ text: "Low spam score — kept", needsReview: false });
    expect(autoActionNote({ classification: "spam", auto_action: "spam_skipped_outbound_thread" }))
      .toEqual({ text: "Active thread — kept", needsReview: false });
    expect(autoActionNote({ classification: "spam", auto_action: "spam_skipped_transactional" }))
      .toEqual({ text: "Account/listing mail — kept", needsReview: false });
    expect(autoActionNote({ classification: "spam", auto_action: "quarantine_restored" }))
      .toEqual({ text: "Restored to inbox", needsReview: false });
    expect(autoActionNote({ classification: "spam", auto_action: "spam_trashed_manual" }))
      .toEqual({ text: "Trashed", needsReview: false });
    expect(autoActionNote({ classification: "spam", auto_action: "blocked_sender_trashed" }))
      .toEqual({ text: "Blocked & trashed", needsReview: false });
  });
  it("shows Owner alerted when alerted and Alert retrying when pending retry", () => {
    expect(autoActionNote({ classification: "regulatory", auto_action: "regulatory_alerted" }))
      .toEqual({ text: "Owner alerted", needsReview: false });
    expect(autoActionNote({ classification: "regulatory", auto_action: "regulatory_alert_pending" }))
      .toEqual({ text: "Alert retrying", needsReview: true });
    expect(autoActionNote({ classification: "regulatory", auto_action: "regulatory_alert_stale_skipped" }))
      .toEqual({ text: "Older than 14d — no alert", needsReview: false });
    expect(autoActionNote({ classification: "regulatory", auto_action: "regulatory_digest_only" }))
      .toEqual({ text: "Weekly gov summary", needsReview: false });
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "owner_approved_unsub_confirmed_trashed" }))
      .toEqual({ text: "Unsubscribed & trashed (approved)", needsReview: false });
    expect(autoActionNote({ classification: "marketing_newsletter", auto_action: "owner_approved_unsub_trashed" }))
      .toEqual({ text: "Trashed (approved sender)", needsReview: false });
    expect(autoActionNote({ classification: "regulatory", auto_action: "regulatory_alert_suppressed" })).toBeNull();
    expect(autoActionNote({ classification: "regulatory", auto_action: null })).toBeNull();
  });
});
