import { describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_HELP_TEXT,
  ATTACHMENT_VISIBILITY_TEXT,
  attachmentTotalBytes,
  batchSendToast,
  buildInvoiceListParams,
  canAddInvoiceAttachments,
  combinedReminderControls,
  combinedReminderSummary,
  followupActionErrorMessage,
  followupSendNowPlan,
  invoiceAttachmentLimitLabel,
  invoiceCreatedSendFailedToast,
  invoiceCreatedSendToast,
  invoiceDepositCreditTotal,
  invoiceFormProblem,
  invoiceListRowDate,
  invoiceSentToast,
  isAllowedAttachmentFile,
  noticeApplyConfirmMessage,
  noticeCandidateLabel,
  noticeEffectiveReasonLabel,
  noticeEmptyCandidatesText,
  noticeMemoLine,
  noticeEmailTag,
  noticeRecentPaidHint,
  noticeSelectionHint,
  orderNoticeCandidates,
  paymentPlanCreatedToast,
  noticeApplyReceiptNote,
  paymentRecordedToast,
  persistedSendDisposition,
  pruneNoticeChoices,
  selectedNoticeInvoiceId,
  resendConflictMessage,
  sendOutcomeMessage,
  validateAttachmentFiles,
} from "./AdminInvoicesPage.jsx";

describe("AdminInvoicesPage Zelle notice candidates", () => {
  const near = { invoice_id: "n", invoice_number: "WPC-2026-0003", customer_name: "Sam Roe", amount_due_cents: 12000, exact_amount: false, name_match: false, last_name_match: false };
  const exact = { invoice_id: "e", invoice_number: "WPC-2026-0002", customer_name: "Pat Roe", amount_due_cents: 11700, exact_amount: true, name_match: false, last_name_match: false };
  const exactLast = { invoice_id: "el", invoice_number: "WPC-2026-0092", customer_name: "Sam Vance", service_date: "2026-10-24T00:00:00.000Z", amount_due_cents: 35000, exact_amount: true, name_match: false, last_name_match: true };
  const best = { invoice_id: "b", invoice_number: "WPC-2026-0001", customer_name: "Pat Doe", amount_due_cents: 11700, exact_amount: true, name_match: true, last_name_match: true };
  const nameOnly = { invoice_id: "m", invoice_number: "WPC-2026-0004", customer_name: "Pat Doe", amount_due_cents: 9900, exact_amount: false, name_match: true, last_name_match: true };
  const lastOnly = { invoice_id: "ml", invoice_number: "WPC-2026-0005", customer_name: "Sam Vance", amount_due_cents: 34900, exact_amount: false, name_match: false, last_name_match: true };

  it("orders exact+name, exact+last-name, exact, near+name, near+last-name, then the rest — stable within a band", () => {
    expect(orderNoticeCandidates([near, lastOnly, nameOnly, exact, exactLast, best]).map((c) => c.invoice_id)).toEqual(["b", "el", "e", "m", "ml", "n"]);
    const twoExact = orderNoticeCandidates([{ ...exact, invoice_id: "e1" }, { ...exact, invoice_id: "e2" }]);
    expect(twoExact.map((c) => c.invoice_id)).toEqual(["e1", "e2"]);
  });

  it("tolerates a missing or malformed candidate list", () => {
    expect(orderNoticeCandidates(undefined)).toEqual([]);
    expect(orderNoticeCandidates("nope")).toEqual([]);
  });

  it("labels a candidate with number, customer, optional service date, amount due and its match flags", () => {
    expect(noticeCandidateLabel(best)).toBe("WPC-2026-0001 · Pat Doe · $117.00 (exact amount, name match)");
    expect(noticeCandidateLabel(exactLast)).toBe("WPC-2026-0092 · Sam Vance · Oct 24 · $350.00 (exact amount, last name match)");
    expect(noticeCandidateLabel(near)).toBe("WPC-2026-0003 · Sam Roe · $120.00");
  });

  it("builds a customer-name-first confirm prompt and warns loudly when payer and customer names do not match", () => {
    const notice = { payer_name: "Pat Vance", amount_cents: 35000 };
    const matchedMsg = noticeApplyConfirmMessage(notice, exactLast);
    expect(matchedMsg).toBe("Apply $350.00 Zelle from Pat Vance to Sam Vance (WPC-2026-0092, Oct 24) and send Sam Vance the receipt (email + SMS)?");
    expect(matchedMsg).not.toContain("WARNING:");

    const mismatch = { invoice_id: "m1", invoice_number: "WPC-2026-0041", customer_name: "Alex Mercer", service_date: "2026-09-30T00:00:00.000Z", amount_due_cents: 35000, exact_amount: true, name_match: false, last_name_match: false };
    const warnMsg = noticeApplyConfirmMessage(notice, mismatch);
    expect(warnMsg).toContain("WARNING: Payer name (Pat Vance) does not match Alex Mercer.");
    expect(warnMsg).toContain("to Alex Mercer (WPC-2026-0041, Sep 30) and send Alex Mercer the receipt");
  });

  it("starts every parked Zelle notice blank until an operator explicitly chooses an invoice", () => {
    expect(selectedNoticeInvoiceId({}, "notice-1")).toBe("");
    expect(selectedNoticeInvoiceId({ "notice-2": "inv-other" }, "notice-1")).toBe("");
    expect(selectedNoticeInvoiceId({ "notice-1": "inv-vance" }, "notice-1")).toBe("inv-vance");
    expect(noticeSelectionHint(true, "", false)).toBe("Choose the matching customer invoice before applying.");
    expect(noticeSelectionHint(true, "inv-near", false)).toContain("Near-amount lead");
    expect(noticeSelectionHint(true, "inv-exact", true)).toBe("");
  });

  it("names the bank feed instead of a missing memo on a bank-feed notice", () => {
    expect(noticeMemoLine({ source: "plaid_zelle", memo: null })).toBe("From the bank feed");
    expect(noticeMemoLine({ source: "capitalone_zelle", memo: null })).toBe("No memo");
    expect(noticeMemoLine({ source: "capitalone_zelle", memo: "WPC-2026-0001" })).toBe("Memo: WPC-2026-0001");
    // A legacy retired-email notice has no memo: its source email's subject tells it apart.
    expect(noticeEmailTag({ source: "capitalone_zelle", email_id: "11111111-2222-4333-8444-555555abcdef" })).toBe(" · email …abcdef");
    expect(noticeEmailTag({ source: "plaid_zelle", email_id: null })).toBe("");
    expect(noticeMemoLine({ source: "capitalone_zelle", memo: null, email_subject: "Someone sent you money with Zelle" })).toBe("Email: Someone sent you money with Zelle");
  });

  it("derives stale/live reason badges from current exact-amount eligibility and prunes invalid selections on reload", () => {
    expect(noticeEffectiveReasonLabel({ park_reason: "name_mismatch", stale_candidates_filtered: 2 }, [])).toBe("Saved matches no longer qualify");
    expect(noticeEffectiveReasonLabel({ park_reason: "multiple_matches", stale_candidates_filtered: 0 }, [near])).toBe("Saved matches no longer qualify");
    expect(noticeEffectiveReasonLabel({ park_reason: "multiple_matches", stale_candidates_filtered: 1 }, [exact])).toBe("Review matching invoice");
    expect(noticeEffectiveReasonLabel({ park_reason: "multiple_matches", stale_candidates_filtered: 0 }, [exact, best])).toBe("Several invoices match");
    expect(noticeEffectiveReasonLabel({ park_reason: "no_match", stale_candidates_filtered: 0 }, [exact])).toBe("Review matching invoice");
    expect(noticeEffectiveReasonLabel({ park_reason: "name_mismatch", stale_candidates_filtered: 1 }, [exact])).toBe("Amount matches, name does not");
    expect(noticeEffectiveReasonLabel({ park_reason: "name_mismatch", stale_candidates_filtered: 0 }, [best])).toBe("Review matching invoice");
    expect(noticeEffectiveReasonLabel({ park_reason: "name_mismatch", stale_candidates_filtered: 0 }, [exactLast])).toBe("Review matching invoice");
    expect(noticeEffectiveReasonLabel({ park_reason: "stale_notice", stale_candidates_filtered: 2 }, [])).toBe("Too old to record on its own");
    expect(noticeEmptyCandidatesText({ live_match_truncated: true })).toContain("Too many open invoices");
    expect(noticeEmptyCandidatesText({ stale_candidates_filtered: 2 })).toContain("no longer qualify for Apply");
    expect(noticeEmptyCandidatesText({ stale_candidates_filtered: 0 })).toContain("No candidate invoices");
    expect(pruneNoticeChoices({ n1: "inv-gone", n2: "inv-ok" }, [
      { id: "n1", candidates: [] },
      { id: "n2", candidates: [{ invoice_id: "inv-ok" }] },
    ])).toEqual({ n2: "inv-ok" });
  });

  it("formats factual recent-paid-Zelle hints without guessing tip and escalates open balances, competing transfers, and ambiguity", () => {
    expect(noticeRecentPaidHint({ recent_paid_zelle: null })).toBeNull();

    const overageZeroOpen = noticeRecentPaidHint({
      payer_name: "Pat Doe",
      amount_cents: 35000,
      recent_paid_zelle: {
        ambiguous: false,
        match_kind: "full_name",
        customer_name: "Pat Doe",
        invoice_count: 1,
        invoices: [{ invoice_number: "WPC-2026-0042", paid_cents: 25000, paid_date: "2026-11-21" }],
        total_paid_cents: 25000,
        overage_cents: 10000,
        competing_parked_count: 1,
        multiple_parked_notices: false,
        open_balance_cents: 0,
        open_balance_complete: true,
      },
    });
    expect(overageZeroOpen.tone).toBe("neutral");
    expect(overageZeroOpen.text).toBe("Pat Doe marked paid WPC-2026-0042 ($250.00 via Zelle, Nov 21) with no transfer linked. Transfer is $100.00 more. Open balance: $0.00.");
    expect(overageZeroOpen.text.toLowerCase()).not.toContain("tip");

    const openOwed = noticeRecentPaidHint({
      payer_name: "Pat Doe",
      amount_cents: 35000,
      recent_paid_zelle: {
        ambiguous: false,
        match_kind: "full_name",
        customer_name: "Pat Doe",
        invoice_count: 1,
        invoices: [{ invoice_number: "WPC-2026-0042", paid_cents: 25000, paid_date: "2026-11-21" }],
        total_paid_cents: 25000,
        overage_cents: 10000,
        competing_parked_count: 1,
        multiple_parked_notices: false,
        open_balance_cents: 12000,
        open_balance_complete: true,
      },
    });
    expect(openOwed.tone).toBe("alert");
    expect(openOwed.text).toContain("Open balance: $120.00 — check open invoices before ignoring.");

    const competing = noticeRecentPaidHint({
      payer_name: "Pat Doe",
      recent_paid_zelle: {
        ambiguous: false,
        match_kind: "full_name",
        customer_name: "Pat Doe",
        competing_parked_count: 2,
        multiple_parked_notices: true,
      },
    });
    expect(competing.tone).toBe("alert");
    expect(competing.text).toContain("Warning: 2 parked Zelle transfers match Pat Doe");

    const household = noticeRecentPaidHint({
      payer_name: "Pat Vance",
      amount_cents: 35000,
      recent_paid_zelle: {
        ambiguous: false,
        match_kind: "last_name",
        customer_name: "Sam Vance",
        invoice_count: 1,
        invoices: [{ invoice_number: "WPC-2026-0092", paid_cents: 25000, paid_date: "2026-11-21" }],
        total_paid_cents: 25000,
        overage_cents: null,
        competing_parked_count: 1,
        multiple_parked_notices: false,
        open_balance_cents: 0,
        open_balance_complete: true,
      },
    });
    expect(household.tone).toBe("neutral");
    expect(household.text).toContain("Different first name, same last name (Sam Vance)");
    expect(household.text).not.toContain("more");

    const ambiguous = noticeRecentPaidHint({
      payer_name: "Pat Smith",
      recent_paid_zelle: { ambiguous: true, match_kind: "full_name", customer_count: 2 },
    });
    expect(ambiguous.tone).toBe("alert");
    expect(ambiguous.text).toContain("Multiple customers named Pat Smith");

    const ambiguousSurname = noticeRecentPaidHint({
      payer_name: "Sam Smith",
      recent_paid_zelle: { ambiguous: true, match_kind: "last_name", customer_count: 2 },
    });
    expect(ambiguousSurname.tone).toBe("alert");
    expect(ambiguousSurname.text).toContain("Multiple customers matching this last name");

    const unavailableBalance = noticeRecentPaidHint({
      payer_name: "Pat Doe",
      amount_cents: 25000,
      recent_paid_zelle: {
        ambiguous: false,
        match_kind: "full_name",
        customer_name: "Pat Doe",
        invoice_count: 2,
        invoices: [
          { invoice_number: "WPC-2026-0041", paid_cents: 15000, paid_date: "2026-11-21" },
          { invoice_number: "WPC-2026-0042", paid_cents: 10000, paid_date: "2026-11-21" },
        ],
        total_paid_cents: 25000,
        overage_cents: 0,
        competing_parked_count: 1,
        multiple_parked_notices: false,
        open_balance_cents: null,
        open_balance_complete: false,
      },
    });
    expect(unavailableBalance.tone).toBe("alert");
    expect(unavailableBalance.text).toContain("2 unlinked Zelle invoices ($250.00 total: WPC-2026-0041, WPC-2026-0042)");
    expect(unavailableBalance.text).toContain("Open balance: unavailable");
  });
});

describe("AdminInvoicesPage customer handoff", () => {
  it("passes the customer context through to the invoice list endpoint", () => {
    expect(
      buildInvoiceListParams({
        customerFilterId: "cust-123",
        filter: "unpaid",
        query: "Quarterly",
      }).toString(),
    ).toContain("customerId=cust-123");
  });

  it("omits customerId for the ordinary all-invoices view", () => {
    expect(buildInvoiceListParams().has("customerId")).toBe(false);
  });
});

describe("AdminInvoicesPage invoice list dates", () => {
  it("groups full ISO service dates by the service calendar day", () => {
    const rowDate = invoiceListRowDate({
      service_date: "2026-05-18T00:00:00.000Z",
      created_at: "2026-05-19T14:30:00.000Z",
    });

    expect(rowDate).toBeInstanceOf(Date);
    expect(Number.isNaN(rowDate.getTime())).toBe(false);
    expect(rowDate.toLocaleDateString("en-US")).toBe("5/18/2026");
  });

  it("falls back to created_at when service_date is missing or invalid", () => {
    const rowDate = invoiceListRowDate({
      service_date: "not-a-date",
      created_at: "2026-05-19T14:30:00.000Z",
    });

    expect(rowDate).toBeInstanceOf(Date);
    expect(Number.isNaN(rowDate.getTime())).toBe(false);
    expect(rowDate.toISOString()).toBe("2026-05-19T14:30:00.000Z");
  });
});

describe("AdminInvoicesPage invoice attachment helpers", () => {
  const file = (name, size, type = "") => ({ name, size, type });

  it("keeps the visible attachment copy tied to the configured constraints", () => {
    expect(ATTACHMENT_HELP_TEXT).toBe(
      "Attach up to 10 files totaling 25 MB. Supported file types: JPG, PNG, GIF, TIFF, BMP, and PDF.",
    );
    expect(ATTACHMENT_VISIBILITY_TEXT).toContain("invoice/payment link");
  });

  it("allows supported attachment types by MIME type or extension", () => {
    expect(isAllowedAttachmentFile(file("photo", 1024, "image/png"))).toBe(true);
    expect(isAllowedAttachmentFile(file("inspection.PDF", 1024))).toBe(true);
    expect(isAllowedAttachmentFile(file("notes.txt", 1024, "text/plain"))).toBe(false);
  });

  it("validates count, total size, and unsupported files before upload", () => {
    const tenSmallPdfs = Array.from({ length: 10 }, (_, idx) => file(`doc-${idx}.pdf`, 1024));
    expect(validateAttachmentFiles([], tenSmallPdfs)).toBeNull();

    expect(validateAttachmentFiles(tenSmallPdfs, [file("extra.pdf", 1024)])).toBe(
      "Attach up to 10 files",
    );

    expect(validateAttachmentFiles([], [file("large.pdf", 25 * 1024 * 1024 + 1)])).toBe(
      "Attachments can total up to 25 MB",
    );

    expect(validateAttachmentFiles([], [file("script.exe", 1024)])).toBe(
      "Supported file types: JPG, PNG, GIF, TIFF, BMP, and PDF",
    );
  });

  it("reports and disables the add action at the attachment limits", () => {
    const existing = [
      { file_size_bytes: 5 * 1024 * 1024 },
      file("receipt.pdf", 512),
    ];

    expect(attachmentTotalBytes(existing)).toBe(5 * 1024 * 1024 + 512);
    expect(invoiceAttachmentLimitLabel(existing)).toBe("2/10 files · 5.0 MB/25 MB");
    expect(canAddInvoiceAttachments(existing)).toBe(true);
    expect(canAddInvoiceAttachments(Array.from({ length: 10 }, (_, idx) => file(`doc-${idx}.pdf`, 1)))).toBe(false);
    expect(canAddInvoiceAttachments([file("max.pdf", 25 * 1024 * 1024)])).toBe(false);
  });
});

describe("AdminInvoicesPage deposit credit chip", () => {
  it("totals only deposit_credit lines, as positive dollars", () => {
    expect(
      invoiceDepositCreditTotal([
        { description: "WaveGuard Membership", amount: 376, quantity: 1 },
        {
          description: "Deposit credit (paid at acceptance)",
          category: "deposit_credit",
          amount: -49,
        },
      ]),
    ).toBe(49);
  });

  it("ignores other negative lines (discounts) and junk entries", () => {
    expect(
      invoiceDepositCreditTotal([
        { description: "Service", amount: 100 },
        { description: "Referral discount", category: "discount", amount: -20 },
        null,
        { category: "deposit_credit", amount: "nope" },
      ]),
    ).toBe(0);
  });

  it("returns 0 for missing or non-array line items", () => {
    expect(invoiceDepositCreditTotal(undefined)).toBe(0);
    expect(invoiceDepositCreditTotal("[]")).toBe(0);
    expect(invoiceDepositCreditTotal([])).toBe(0);
  });
});

describe("AdminInvoicesPage create-path send toasts", () => {
  it("reports both channels when the send fully succeeds", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        sms: { ok: true },
        email: { ok: true, recipient: { email: "billing@example.com" } },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001. Invoice sent (SMS + email to billing@example.com)", "ok"]);
  });

  it("calls out the failed channel on a partial send instead of claiming a full send", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        sms: { ok: true },
        email: { ok: false, error: "no email on file" },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001. Invoice sent (SMS). Email failed: no email on file.", "error"]);
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        sms: { ok: false },
        email: { ok: true },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001. Invoice sent (email). SMS failed: not sent.", "error"]);
  });

  it("never calls a text failed when the bill goes to a payer, who is not texted", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        sms: { ok: false, code: "payer_billed", error: "Suppressed — invoice billed to a third-party payer" },
        email: { ok: true, recipient: { email: "ap@example.com" } },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001. Invoice sent (email to ap@example.com)", "ok"]);
  });

  it("points at Resend when no channel went out", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: false,
        sms: { ok: false },
        email: { ok: false },
      }),
    ).toEqual(["Invoice created but not sent: WPC-2026-0001 — use Resend on the invoice", "error"]);
  });

  it("post-create failure toast names the action and surfaces the server reason", () => {
    expect(
      invoiceCreatedSendFailedToast(
        "WPC-2026-0001",
        "sent",
        new Error("Invoice send already in progress"),
      ),
    ).toBe(
      "Invoice WPC-2026-0001 created but not sent — Invoice send already in progress. Use Resend on the invoice.",
    );
    // Defensive: no invoice number / no error object still reads sensibly.
    expect(invoiceCreatedSendFailedToast(null, "scheduled", undefined)).toBe(
      "Invoice created but not scheduled — send failed. Use Resend on the invoice.",
    );
  });
});

describe("AdminInvoicesPage create-path toast edge cases", () => {
  it("reports a credit-covered invoice as a success, never as a failed send", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        covered_by_credit: true,
        sms: { ok: false, code: "covered_by_credit" },
        email: { ok: false, code: "covered_by_credit" },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001 — fully covered by account credit, nothing to send", "ok"]);
  });

  it("failure toast accepts a custom recovery instruction (schedule retry keeps the builder open)", () => {
    expect(
      invoiceCreatedSendFailedToast(
        "WPC-2026-0001",
        "scheduled",
        new Error("scheduledFor must be in the future"),
        "Adjust the time and press the button again to schedule this same invoice.",
      ),
    ).toBe(
      "Invoice WPC-2026-0001 created but not scheduled — scheduledFor must be in the future. Adjust the time and press the button again to schedule this same invoice.",
    );
  });

  // A first-delivery request (firstDelivery: true) finding the invoice
  // already owned by another live delivery is a 200 ok success carrying
  // already_delivered / queued_delivery, not a thrown error — sms.ok and
  // email.ok are both false by construction, so these must be read as a
  // no-op success, never "send failed" (round-6 P1 #4131).
  it("reports a first-delivery already_delivered outcome as a no-op success", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        already_delivered: true,
        sms: { ok: false, code: "already_delivered" },
        email: { ok: false, code: "already_delivered" },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001 — already delivered", "ok"]);
  });

  it("reports a first-delivery queued_delivery outcome as a no-op success", () => {
    expect(
      invoiceCreatedSendToast("WPC-2026-0001", {
        ok: true,
        queued_delivery: true,
        sms: { ok: false, code: "queued_pay_link" },
        email: { ok: false, code: "queued_pay_link" },
      }),
    ).toEqual(["Invoice created: WPC-2026-0001 — queued for the send window", "ok"]);
  });
});

describe("AdminInvoicesPage send outcome/error helpers", () => {
  it("sendOutcomeMessage reads the six no-op-success flags a 200 response can carry", () => {
    expect(sendOutcomeMessage({ covered_by_credit: true })).toBe(
      "fully covered by account credit, nothing to send",
    );
    // #4131 slice 4: a zero-due visit invoice settled (now prepaid) rather
    // than being delivered — same no-op-success shape as covered_by_credit.
    expect(sendOutcomeMessage({ settled_zero_due: true })).toBe(
      "nothing due — invoice marked prepaid, nothing to send",
    );
    expect(sendOutcomeMessage({ already_delivered: true })).toBe(
      "already delivered",
    );
    expect(sendOutcomeMessage({ queued_delivery: true })).toBe(
      "queued for the send window",
    );
    // Pre-push audit P1 (PR #4633): a concurrent first-delivery claim
    // already won the race — a no-op success, never a failure.
    expect(sendOutcomeMessage({ in_progress: true })).toBe(
      "already being delivered",
    );
    // Codex round-9 audit P2 (#4131 slice 4): the completed terminal-visit
    // void — POST /:id/send now resolves this with ok:true, voided:true —
    // is a genuine no-op success, never a failed-send toast.
    expect(sendOutcomeMessage({ ok: true, voided: true })).toBe(
      "voided instead of sent — the visit never happened, so nothing is due",
    );
    expect(sendOutcomeMessage({ ok: true, sms: { ok: true } })).toBeNull();
    expect(sendOutcomeMessage(null)).toBeNull();
  });

  // Codex round-3 P2 #4131: settled_count only exists on /batch/send — a
  // zero-due invoice settled instead of sent must show up distinctly, or
  // sent_count + failed_count alone reads as an unexplained shortfall.
  it("batchSendToast surfaces settled_count alongside held_count and failed_count", () => {
    expect(
      batchSendToast({ sent_count: 2, total: 3, settled_count: 1 }, "invoice"),
    ).toBe("Sent 2 of 3 invoices (1 settled — nothing due)");
    expect(
      batchSendToast({ sent_count: 1, total: 1 }, "invoice"),
    ).toBe("Sent 1 of 1 invoice");
    expect(
      batchSendToast(
        { sent_count: 1, total: 4, settled_count: 1, held_count: 1, failed_count: 1 },
        "invoice",
      ),
    ).toBe(
      "Sent 1 of 4 invoices (1 settled — nothing due) (1 held for review) (1 failed)",
    );
  });

  it("batchSendToast names voided invoices and skipped receipts instead of a silent shortfall", () => {
    expect(
      batchSendToast(
        { sent_count: 1, total: 3, settled_count: 2, settled: [{ code: "settled_zero_due" }, { code: "INVOICE_VISIT_TERMINAL" }] },
        "invoice",
      ),
    ).toBe("Sent 1 of 3 invoices (1 settled — nothing due) (1 voided — the visit never happened)");
    expect(
      batchSendToast({ sent_count: 0, total: 2, failed_count: 0, skipped_count: 2 }, "receipt"),
    ).toBe("Sent 0 of 2 receipts (2 skipped — already sent, sending now or not paid)");
    expect(
      batchSendToast({ sent_count: 1, total: 2, failed_count: 0, skipped_count: 1 }, "invoice"),
    ).toBe("Sent 1 of 2 invoices (1 skipped — already sent or on its way)");
    const skipped = [{ reason: "receipt_already_sent" }, { reason: "receipt_may_have_arrived" }];
    const failed = [{ reason: "receipt_may_have_arrived" }, { error: "email: bounced" }];
    expect(
      batchSendToast({ sent_count: 1, total: 5, skipped_count: 2, skipped, failed_count: 2, failed }, "receipt"),
    ).toBe("Sent 1 of 5 receipts (1 skipped — already sent, sending now or not paid) (1 failed) (2 may have arrived — check before you send again)");
  });

  it("a receipt another send delivered, or will deliver, never reads as failed", () => {
    expect(paymentRecordedToast({ alreadySent: true }, { email: true, sms: true })).toEqual(["Payment recorded · receipt already sent", "ok"]);
    expect(noticeApplyReceiptNote({ alreadySent: true })).toBe(" — receipt already sent");
    // An earlier send ended without an answer from its provider.
    const unsure = { alreadySent: true, mayHaveArrived: true };
    expect(paymentRecordedToast(unsure, { email: true, sms: true })).toEqual([expect.stringContaining("may have arrived already"), "error"]);
    expect(noticeApplyReceiptNote(unsure)).toContain("may have arrived already");
    expect(noticeApplyReceiptNote({ queued: true })).toBe(" — receipt on its way");
    expect(noticeApplyReceiptNote({ email: { ok: false }, sms: null })).toBe(" — receipt not delivered");
    // The provider did not answer: the receipt may be with the customer, so it never reads as not delivered.
    const noAnswer = { ok: false, deliveryOutcome: "uncertain" };
    expect(noticeApplyReceiptNote({ email: noAnswer, sms: null })).toContain("may have arrived already");
    expect(noticeApplyReceiptNote({ email: { ok: false }, sms: noAnswer })).toContain("may have arrived already");
    expect(noticeApplyReceiptNote({ email: { ok: true }, sms: noAnswer })).toBe(" — receipt sent (email)");
  });

  it("invoiceSentToast names a leg that did not go out, and only a leg that was meant to", () => {
    const both = { email: true, sms: true };
    expect(invoiceSentToast({ ok: true, sms: { ok: true }, email: { ok: true, recipient: { email: "ap@example.invalid" }, cc: ["cc@example.invalid"] } }, both))
      .toEqual(["Invoice sent (SMS + email to ap@example.invalid, CC cc@example.invalid)", "ok"]);
    expect(invoiceSentToast({ ok: true, sms: { ok: true }, email: { ok: false, error: "mailbox full" } }, both))
      .toEqual(["Invoice sent (SMS). Email failed: mailbox full.", "error"]);
    expect(invoiceSentToast({ ok: true, sms: { ok: false, error: "Customer has no phone number" }, email: { ok: true } }, { email: true, sms: false }))
      .toEqual(["Invoice sent (email)", "ok"]);
    expect(invoiceSentToast({ ok: true, sms: { ok: false, error: "timed out", deliveryOutcome: "uncertain" }, email: { ok: true } }, both))
      .toEqual(["Invoice sent (email). SMS may have been delivered (timed out). Check before sending it again.", "error"]);
  });

  it("invoiceSentToast says a text held for the send window is queued, not failed", () => {
    const held = { ok: false, scheduled: true, error: "Outside the send window", code: "QUIET_HOURS_HOLD" };
    expect(invoiceSentToast({ ok: true, sms: held, email: { ok: true } }, { email: true, sms: true }))
      .toEqual(["Invoice sent (email + SMS queued for the send window)", "ok"]);
    expect(invoiceSentToast({ ok: true, sms: held, email: { ok: false, error: "mailbox full" } }, { email: true, sms: true }))
      .toEqual(["Invoice sent (SMS queued for the send window). Email failed: mailbox full.", "error"]);
  });

  it("invoiceSentToast says what became of the payer's text when the popup named the number", () => {
    const toast = (payerText, named = true) =>
      invoiceSentToast({ ok: true, sms: { ok: false }, email: { ok: true, payerText } }, { email: true, sms: false, payerText: named });
    expect(toast({ ok: true })).toEqual(["Invoice sent (email + payer text)", "ok"]);
    expect(toast({ ok: false, error: "Recipient is suppressed" }))
      .toEqual(["Invoice sent (email). Payer text failed: Recipient is suppressed.", "error"]);
    expect(toast({ ok: false, error: "timed out", deliveryOutcome: "uncertain" }))
      .toEqual(["Invoice sent (email). Payer text may have been delivered (timed out). Check before sending it again.", "error"]);
    expect(toast({ ok: false, error: "The payer has no mobile number" }, false)).toEqual(["Invoice sent (email)", "ok"]);
  });

  it("paymentRecordedToast says what happened to the receipt", () => {
    const both = { email: true, sms: true };
    expect(paymentRecordedToast(null, both)).toEqual(["Payment recorded", "ok"]);
    expect(paymentRecordedToast({ queued: true }, both)).toEqual(["Payment recorded · receipt on its way", "ok"]);
    expect(paymentRecordedToast({ email: { ok: true }, sms: { ok: true } }, both)).toEqual(["Payment recorded · receipt sent (email + sms)", "ok"]);
    expect(paymentRecordedToast({ email: { ok: true }, sms: { ok: false, error: "opted out" } }, both))
      .toEqual(["Payment recorded · receipt sent (email). Receipt: SMS failed: opted out.", "error"]);
    expect(paymentRecordedToast({ email: { ok: true }, sms: { ok: false, error: "timed out", deliveryOutcome: "uncertain" } }, both))
      .toEqual(["Payment recorded · receipt sent (email). Receipt: SMS may have been delivered (timed out). Check before sending it again.", "error"]);
    expect(paymentRecordedToast({ email: { ok: false, error: "mailbox full" }, sms: null }, { email: true, sms: false }))
      .toEqual(["Payment recorded. Receipt: Email failed: mailbox full.", "error"]);
  });

  it("paymentPlanCreatedToast says when the customer was not emailed the plan", () => {
    expect(paymentPlanCreatedToast({ ok: true })).toEqual(["Payment plan created and emailed", "ok"]);
    expect(paymentPlanCreatedToast({ ok: false, skipped: true, reason: "missing_email" }))
      .toEqual(["Payment plan created, but not emailed to the customer: no email on file", "error"]);
    expect(paymentPlanCreatedToast({ ok: false, skipped: true, error: "Plan is no longer active" }))
      .toEqual(["Payment plan created, but not emailed to the customer: Plan is no longer active", "error"]);
    // A send that broke off can still have reached the customer.
    expect(paymentPlanCreatedToast({ ok: false, error: "socket hang up" }))
      .toEqual(["Payment plan created, but the customer's email is not confirmed: socket hang up", "error"]);
    expect(paymentPlanCreatedToast(undefined))
      .toEqual(["Payment plan created, but not emailed to the customer: the email did not send", "error"]);
  });
});

describe("AdminInvoicesPage ambiguous-send disposition", () => {
  it("only a provably-draft row is offered an automatic resend", () => {
    expect(persistedSendDisposition({ status: "draft" })).toBe("unsent");
  });

  it("only DELIVERED states classify as committed", () => {
    for (const status of ["sent", "viewed", "overdue", "paid", "prepaid"]) {
      expect(persistedSendDisposition({ status })).toBe("committed");
    }
  });

  it("non-delivered non-draft states block resend WITHOUT claiming delivery (scheduled/void/processing)", () => {
    for (const status of ["scheduled", "void", "processing"]) {
      expect(persistedSendDisposition({ status })).toBe("unknown");
    }
  });

  it("a draft with an email delivery stamp is NOT provably unsent (email-leg provider success)", () => {
    expect(
      persistedSendDisposition({ status: "draft", email_sent_at: "2026-08-24T10:00:00Z" }),
    ).toBe("unknown");
  });

  it("an unverifiable row fails closed as unknown", () => {
    expect(persistedSendDisposition(null)).toBe("unknown");
    expect(persistedSendDisposition({})).toBe("unknown");
  });

  it("a live 'sending' claim is unknown, not committed — the server can still fail and restore draft", () => {
    expect(persistedSendDisposition({ status: "sending" })).toBe("unknown");
  });

  it("a draft row with a delivery stamp is NOT provably unsent (provider-success/db-failure)", () => {
    expect(
      persistedSendDisposition({ status: "draft", sms_sent_at: "2026-08-24T10:00:00Z" }),
    ).toBe("unknown");
    expect(
      persistedSendDisposition({ status: "draft", sent_at: "2026-08-24T10:00:00Z" }),
    ).toBe("unknown");
    expect(
      persistedSendDisposition({ status: "draft", sent_at: null, sms_sent_at: null }),
    ).toBe("unsent");
  });
});

describe("invoiceFormProblem", () => {
  const ready = {
    customer: { id: "c" }, lineItems: [{ description: "Pest", quantity: 1, unit_price: 120 }],
    serviceDate: "2026-12-19", dueDate: "2026-12-19", now: "2026-12-19T18:30",
  };
  it("finds nothing wrong with a complete invoice, sent now or scheduled", () => {
    expect(invoiceFormProblem(ready)).toBe("");
    expect(invoiceFormProblem({ ...ready, scheduledFor: "2026-12-20T08:00", reviewDelay: 0, reviewAt: "2026-12-20T10:00" })).toBe("");
  });
  it.each([
    [{ customer: null }, "Select a customer"],
    [{ lineItems: [{ description: "Pest", unit_price: 0 }] }, "Add at least one line item"],
    [{ lineItems: [{ _kind: "discount", description: "Ten off", unit_price: 10 }] }, "Add at least one line item"],
    [{ serviceDate: "" }, "Choose a service date"],
    [{ dueDate: null }, "Choose a due date"],
    [{ sendTiming: "custom", scheduledFor: null }, "Choose an invoice send time"],
    [{ scheduledFor: "2026-12-19T18:30" }, "That send time has passed. Choose a later one."],
    [{ reviewDelay: null }, "Choose a review request time"],
    [{ scheduledFor: "2026-12-20T08:00", reviewAt: "2026-12-20T08:00" }, "The review request must go out after the invoice. Choose a later time."],
  ])("names what is wrong: %o", (change, words) => {
    expect(invoiceFormProblem({ ...ready, ...change })).toBe(words);
  });
});

describe("resendConflictMessage", () => {
  it("words a refused Resend as a block, distinct from the first-delivery no-op phrasing", () => {
    const blocked = resendConflictMessage({ code: "queued_pay_link" });
    expect(blocked).toMatch(/^Invoice send blocked:/);
    expect(resendConflictMessage({ code: "already_delivered" })).toMatch(/^Invoice send blocked:/);
    // Pre-push audit P1 (PR #4633): a concurrent claim in progress is a
    // real conflict for a deliberate Resend, not the first-delivery no-op.
    expect(resendConflictMessage({ code: "delivery_in_progress" })).toBe(
      "Invoice send blocked: a delivery is already in progress",
    );
    expect(resendConflictMessage({ code: "INVOICE_DELIVERY_OUTCOME_UNCERTAIN" })).toBe(
      "No confirmation came back, so the invoice may have gone out. Check before you send it again.",
    );
    expect(resendConflictMessage({ code: "send_claim_lost" })).toBeNull();
    expect(resendConflictMessage(new Error("boom"))).toBeNull();
  });
});

describe("FollowupPanel send-now on combined reminders (Codex #5503 r2 P1)", () => {
  const customerSchedule = {
    id: "5b7a2c1e-0000-4000-8000-000000000001",
    status: "active",
    stepIndex: 4,
    stepLabel: "60-day reminder",
    invoiceCount: 3,
    nextTouchAt: null,
  };

  it("an invoice on its own ladder keeps today's confirm and posts no body", () => {
    expect(followupSendNowPlan({ sequence: { step_index: 2 }, customerSchedule: null })).toEqual({
      confirmText: "Send the next follow-up SMS right now?",
      body: undefined,
    });
  });

  it("a customer on combined reminders: the confirm names the combined step and the invoice count, and the request confirms that exact step", () => {
    const request = followupSendNowPlan({ sequence: { step_index: 2 }, customerSchedule });
    expect(request.confirmText).toBe(
      "This customer is on combined reminders. Send the 60-day reminder now to all 3 invoices on their balance, not just this one?",
    );
    expect(request.body).toEqual({ combined: true, scheduleId: customerSchedule.id, stepIndex: 4 });
    // never the invoice's own step
    expect(request.confirmText).not.toMatch(/17-day/);
  });

  it("one invoice left, or no step label: still plain English", () => {
    expect(followupSendNowPlan({ customerSchedule: { ...customerSchedule, invoiceCount: 1, stepLabel: null } }).confirmText).toBe(
      "This customer is on combined reminders. Send the current combined reminder now to the 1 invoice on their balance, not just this one?",
    );
  });

  it("the panel line says the invoice is on combined reminders, which step is next and how many invoices", () => {
    expect(combinedReminderSummary(null)).toBeNull();
    expect(combinedReminderSummary(customerSchedule)).toBe(
      "On combined reminders with 3 invoices for this customer. Next: the 60-day reminder.",
    );
    expect(combinedReminderSummary({ ...customerSchedule, status: "paused" })).toBe(
      "On combined reminders with 3 invoices for this customer. Combined reminders are paused.",
    );
    const dated = combinedReminderSummary({ ...customerSchedule, nextTouchAt: "2026-10-05T14:00:00Z" });
    expect(dated).toMatch(/^On combined reminders with 3 invoices for this customer\. Next: the 60-day reminder on .+ ET\.$/);
    expect(combinedReminderSummary({ ...customerSchedule, invoiceCount: 1 })).toMatch(/with 1 invoice for/);
  });

  it("combined controls: pause while reminders run, resume while paused, never a release", () => {
    const live = { ...customerSchedule, customerId: "cust-1", controllable: true };
    for (const status of ["active", "held", "autopay_hold"]) {
      const controls = combinedReminderControls({ ...live, status });
      expect(controls.map((c) => c.control)).toEqual(["pause"]);
      expect(controls[0].label).toBe("Pause combined reminders");
      expect(controls[0].message).toBe("Pause the combined reminders for this customer? They cover every overdue invoice.");
      expect(controls[0].asksReason).toBe(true);
    }
    expect(combinedReminderControls({ ...live, status: "paused" }).map((c) => c.label)).toEqual(["Resume combined reminders"]);
    // a released customer is combined again by the next run, so the panel never offers it
    for (const status of ["active", "held", "autopay_hold", "paused"]) {
      expect(combinedReminderControls({ ...live, status }).map((c) => c.control)).not.toContain("release");
    }
  });

  // Codex #5593 r1 P1: a schedule can stay open after the gate, a prerequisite or the allowlist turns off.
  it("combined controls: none unless the server says the schedule is controllable, and none without the customer id", () => {
    expect(combinedReminderControls(null)).toEqual([]);
    // an older server response: no customer id, no controllable flag
    expect(combinedReminderControls(customerSchedule)).toEqual([]);
    expect(combinedReminderControls({ ...customerSchedule, customerId: "cust-1" })).toEqual([]);
    expect(combinedReminderControls({ ...customerSchedule, customerId: "cust-1", controllable: false })).toEqual([]);
    expect(combinedReminderControls({ ...customerSchedule, customerId: "cust-1", controllable: false, status: "paused" })).toEqual([]);
    expect(combinedReminderControls({ ...customerSchedule, controllable: true })).toEqual([]);
  });

  // Codex #5593 r1 P2: Resume clears the stored reason, so the panel says why before anyone presses it.
  it("a paused schedule says why, on the panel line and in the Resume confirm: the office's words or the system's reason", () => {
    const paused = { ...customerSchedule, customerId: "cust-1", controllable: true, status: "paused" };
    const byStaff = { ...paused, pausedBy: "staff", pausedReason: "customer will pay Friday" };
    expect(combinedReminderSummary(byStaff)).toBe(
      'On combined reminders with 3 invoices for this customer. Combined reminders are paused (by the office: "customer will pay Friday").',
    );
    expect(combinedReminderControls(byStaff)[0].message).toBe(
      'Resume combined reminders for this customer? They were paused by the office: "customer will pay Friday".',
    );
    const bySystem = { ...paused, pausedBy: "system", pausedReason: "there is no way to reach them" };
    expect(combinedReminderSummary(bySystem)).toBe(
      "On combined reminders with 3 invoices for this customer. Combined reminders are paused (automatically: there is no way to reach them).",
    );
    expect(combinedReminderControls(bySystem)[0].message).toBe(
      "Resume combined reminders for this customer? They were paused automatically: there is no way to reach them.",
    );
    // no reason from the server: still a confirm, no made-up reason
    expect(combinedReminderControls({ ...paused, pausedBy: "staff", pausedReason: null })[0].message).toBe(
      "Resume combined reminders for this customer?",
    );
    expect(combinedReminderSummary({ ...paused, pausedReason: null })).toBe(
      "On combined reminders with 3 invoices for this customer. Combined reminders are paused.",
    );
  });

  // Codex local review P2: the server omits the count (null) when it cannot read the balance in time; the
  // copy then names no number rather than one that may be wrong.
  it("no count from the server: the confirm and the panel line say \"all invoices\", never a number", () => {
    const noCount = { ...customerSchedule, invoiceCount: null };
    expect(followupSendNowPlan({ customerSchedule: noCount }).confirmText).toBe(
      "This customer is on combined reminders. Send the 60-day reminder now to all invoices on their balance, not just this one?",
    );
    expect(followupSendNowPlan({ customerSchedule: noCount }).body).toEqual({ combined: true, scheduleId: customerSchedule.id, stepIndex: 4 });
    expect(combinedReminderSummary(noCount)).toBe("On combined reminders for this customer. Next: the 60-day reminder.");
    expect(combinedReminderSummary({ ...noCount, invoiceCount: undefined })).not.toMatch(/undefined|null|NaN/);
    expect(followupSendNowPlan({ customerSchedule: { ...noCount, invoiceCount: 0 } }).confirmText).toMatch(/to all invoices on/);
  });

  // Codex #5503 r3 P1: the next combined touch was formatted in the BROWSER's zone; the portal is Eastern-only.
  it("the next combined touch is shown in Eastern time, whatever the browser's zone", () => {
    // A browser in Pacific time: any toLocaleString that does not name its zone gets the browser's.
    const original = Date.prototype.toLocaleString;
    const spy = vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function pacific(locales, options) {
      return original.call(this, locales, { timeZone: "America/Los_Angeles", ...(options || {}) });
    });
    try {
      // 14:00Z on 2026-10-05 is 10:00 AM EDT
      expect(combinedReminderSummary({ ...customerSchedule, nextTouchAt: "2026-10-05T14:00:00Z" })).toBe(
        "On combined reminders with 3 invoices for this customer. Next: the 60-day reminder on 10/5/2026, 10:00:00 AM ET.",
      );
      // 02:30Z on 2026-12-01 is still Nov 30 in Eastern (EST, UTC-5)
      expect(combinedReminderSummary({ ...customerSchedule, nextTouchAt: "2026-12-01T02:30:00Z" })).toMatch(
        /on 11\/30\/2026, 9:30:00 PM ET\.$/,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("a refused action shows the server's own words, else the generic toast", () => {
    const refused = Object.assign(new Error("This customer is on combined reminders. Reload to see the combined step before sending."), {
      status: 409,
      code: "COMBINED_CONFIRM_REQUIRED",
      serverError: "This customer is on combined reminders. Reload to see the combined step before sending.",
    });
    expect(followupActionErrorMessage(refused)).toBe(
      "This customer is on combined reminders. Reload to see the combined step before sending.",
    );
    expect(followupActionErrorMessage(Object.assign(new Error("HTTP 502"), { status: 502 }))).toBe("Action failed");
    expect(followupActionErrorMessage(new TypeError("Failed to fetch"))).toBe("Action failed");
    expect(followupActionErrorMessage(undefined)).toBe("Action failed");
  });
});
