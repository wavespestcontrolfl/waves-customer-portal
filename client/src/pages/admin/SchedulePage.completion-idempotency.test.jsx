import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "@babel/parser";

import {
  CROSS_KEY_COMPLETED_MESSAGE,
  SIDE_EFFECTS_GIVE_UP_MESSAGE,
  completionCrossKeyCompleted,
  completionPreferencesNeedDraft,
  pestRatingScaleCaptionText,
  completionResumeOwedError,
  completionSideEffectsRetryPlan,
  completionStatusPlan,
  restoredBackfillChoices,
} from "./SchedulePage.jsx";
import {
  completionReviewSuppressionReason,
  completionTimeOnSiteBody,
  completionWillReview,
} from "../../lib/completion-review-timing";
import { completionReconcilePrompt } from "../../lib/completionQuestionLabels";
import { shouldResetCompletionIdempotencyKey } from "../../lib/completion-idempotency";

// Pre-submit report reconciliation: the server 409s with code
// 'report_reconcile' and the contradictions packed into the error message.
// The prompt helper must render them, other errors must pass through
// untouched — and the 409 must PRESERVE the idempotency key so the confirmed
// resubmit replays under the same key.
describe("completion reconcile prompt", () => {
  it("renders the server's contradictions with the confirm/cancel guidance", () => {
    const text = completionReconcilePrompt({
      status: 409,
      code: "report_reconcile",
      message: "Your report says 8 traps; this visit records 6.",
    });
    expect(text).toContain("8 traps");
    expect(text).toContain("records 6");
    expect(text).toContain("complete it anyway, the recorded values win");
    expect(text).toContain("go back and fix the fields");
  });

  it("ignores every other error", () => {
    expect(completionReconcilePrompt(null)).toBeNull();
    expect(completionReconcilePrompt({ code: "trap_capture_conflict", message: "x" })).toBeNull();
    expect(completionReconcilePrompt(new Error("network"))).toBeNull();
  });

  it("the reconcile 409 preserves the idempotency key for the confirmed resubmit", () => {
    expect(shouldResetCompletionIdempotencyKey({ status: 409, code: "report_reconcile" }))
      .toBe(false);
  });
});

describe("completion idempotency retry keys", () => {
  it("resets the key for ordinary client errors", () => {
    expect(shouldResetCompletionIdempotencyKey({ status: 400 })).toBe(true);
    expect(shouldResetCompletionIdempotencyKey({ status: 422 })).toBe(true);
  });

  it("preserves the key for ordinary conflicts", () => {
    expect(
      shouldResetCompletionIdempotencyKey({
        status: 409,
        code: "completion_side_effects_running",
      }),
    ).toBe(false);
  });

  it("resets the key when a stale lawn assessment conflict needs a refreshed retry", () => {
    expect(
      shouldResetCompletionIdempotencyKey({
        status: 409,
        code: "lawn_assessment_stale",
      }),
    ).toBe(true);
  });

  it("refreshes an uncommitted pricing review without resetting a committed resume", () => {
    expect(shouldResetCompletionIdempotencyKey({ status: 409, code: "completion_pricing_changed" })).toBe(true);
    expect(shouldResetCompletionIdempotencyKey({ status: 409, code: "completion_pricing_resume_unavailable" })).toBe(false);
  });

  it("does not reset for server errors", () => {
    expect(shouldResetCompletionIdempotencyKey({ status: 500 })).toBe(false);
  });
});

describe("backfill timeOnSite submission (Codex P1, PR #2897)", () => {
  // The running `elapsed` derives from the visit's ORIGINAL check-in — for a
  // stale on_site row that's days/weeks — and the server treats any submitted
  // timeOnSite as explicit operator input (persisted duration + job-costing
  // labor). Under a backdated closeout only a TYPED positive number travels.
  it("backfill checked + empty input → no timeOnSite key at all", () => {
    expect(
      completionTimeOnSiteBody({ backfill: true, typedMinutes: "", elapsed: "412:07:33" }),
    ).toEqual({});
  });

  it("backfill checked + typed 45 → exactly 45, never the auto elapsed", () => {
    expect(
      completionTimeOnSiteBody({ backfill: true, typedMinutes: "45", elapsed: "412:07:33" }),
    ).toEqual({ timeOnSite: 45 });
  });

  it("backfill checked + junk/zero/negative input → no key (server records unknown)", () => {
    for (const junk of ["abc", "0", "-5", null, undefined]) {
      expect(
        completionTimeOnSiteBody({ backfill: true, typedMinutes: junk, elapsed: "412:07:33" }),
      ).toEqual({});
    }
  });

  it("unchecked → today's behavior exactly: the auto elapsed submits", () => {
    expect(
      completionTimeOnSiteBody({ backfill: false, typedMinutes: "45", elapsed: "0:07:21" }),
    ).toEqual({ timeOnSite: "0:07:21" });
  });
});

describe("live admin time-on-site override (forgotten-closeout fix)", () => {
  // On a live completion the wire contract is TYPE-based: a NUMBER is
  // admin-typed minutes overriding the running timer; a string stays the
  // auto-elapsed. The backfill branch keeps its own input and semantics.
  it("typed minutes on a live completion submit as a NUMBER, not the elapsed", () => {
    expect(
      completionTimeOnSiteBody({ backfill: false, elapsed: "2:19:05", adjustedMinutes: "45" }),
    ).toEqual({ timeOnSite: 45 });
    expect(
      completionTimeOnSiteBody({ backfill: false, elapsed: "2:19:05", adjustedMinutes: " 45 " }),
    ).toEqual({ timeOnSite: 45 });
  });

  it("blank falls back to the timer — today's behavior exactly", () => {
    for (const blank of ["", "   ", null, undefined]) {
      expect(
        completionTimeOnSiteBody({ backfill: false, elapsed: "2:19:05", adjustedMinutes: blank }),
      ).toEqual({ timeOnSite: "2:19:05" });
    }
  });

  it("out-of-range/junk falls back to the timer (handleSubmit alerts first; this is the stale-draft belt-and-suspenders)", () => {
    for (const bad of ["0", "-5", "721", "abc"]) {
      expect(
        completionTimeOnSiteBody({ backfill: false, elapsed: "2:19:05", adjustedMinutes: bad }),
      ).toEqual({ timeOnSite: "2:19:05" });
    }
  });

  it("the backfill branch ignores adjustedMinutes entirely — its own input owns that mode", () => {
    expect(
      completionTimeOnSiteBody({
        backfill: true,
        typedMinutes: "30",
        elapsed: "412:07:33",
        adjustedMinutes: "45",
      }),
    ).toEqual({ timeOnSite: 30 });
    expect(
      completionTimeOnSiteBody({
        backfill: true,
        typedMinutes: "",
        elapsed: "412:07:33",
        adjustedMinutes: "45",
      }),
    ).toEqual({});
  });

  it("typed override minutes are draft content; whitespace is not", () => {
    expect(completionPreferencesNeedDraft({ adjustedTimeOnSite: "45" })).toBe(true);
    expect(completionPreferencesNeedDraft({ adjustedTimeOnSite: "  " })).toBe(false);
    expect(completionPreferencesNeedDraft({ adjustedTimeOnSite: "" })).toBe(false);
  });
});

describe("prepared combined-visit time on site", () => {
  it("omits the automatic shared timer while ordinary completion keeps it", () => {
    expect(
      completionTimeOnSiteBody({ backfill: false, elapsed: "0:42:18", preparing: true }),
    ).toEqual({});
    expect(
      completionTimeOnSiteBody({ backfill: false, elapsed: "0:42:18", preparing: false }),
    ).toEqual({ timeOnSite: "0:42:18" });
  });

  it("retains explicit live and backfill minutes on prepared member forms", () => {
    expect(
      completionTimeOnSiteBody({ backfill: false, elapsed: "0:42:18", adjustedMinutes: "15", preparing: true }),
    ).toEqual({ timeOnSite: 15 });
    expect(
      completionTimeOnSiteBody({ backfill: true, elapsed: "412:07:33", typedMinutes: "30", preparing: true }),
    ).toEqual({ timeOnSite: 30 });
  });
});

describe("completion draft state", () => {
  it("treats outbound-message and pest-rating changes as draft content", () => {
    expect(completionPreferencesNeedDraft()).toBe(false);
    expect(completionPreferencesNeedDraft({ sendSms: false })).toBe(true);
    expect(completionPreferencesNeedDraft({ skipCardCharge: true })).toBe(true);
    expect(completionPreferencesNeedDraft({ requestReview: false })).toBe(true);
    expect(completionPreferencesNeedDraft({ clientPestRating: 0 })).toBe(true);
    // First visit: the prefilled 5 is the default, not tech input — but
    // clearing or changing it is (owner ruling 2026-09-24).
    expect(completionPreferencesNeedDraft({ clientPestRating: 5, clientPestRatingDefault: 5 })).toBe(false);
    expect(completionPreferencesNeedDraft({ clientPestRating: null, clientPestRatingDefault: 5 })).toBe(true);
    expect(completionPreferencesNeedDraft({ clientPestRating: 3, clientPestRatingDefault: 5 })).toBe(true);
  });

  it("a cleared inspection-credit opt-out is draft content (Codex #3178 r25 P2)", () => {
    // Default-ON: losing the cleared box across the billing/draft detour
    // would record a credit promise the tech explicitly declined.
    expect(completionPreferencesNeedDraft({ offerInspectionCredit: false })).toBe(true);
    expect(completionPreferencesNeedDraft({ offerInspectionCredit: true })).toBe(false);
  });
});

describe("backfill choices survive the completion draft (Codex P2, PR #2897 fix round 6)", () => {
  // Losing a checked backdate box across a reload turns the SAME submit into
  // a LOUD completion (sends + collection rails). The default is dynamic —
  // CHECKED at ≥7 days stale, unchecked at 1–6 — so it is drift from the
  // panel default, in either direction, that makes the choice draft content.
  it("checkbox drift from the panel default is draft content — both directions", () => {
    expect(
      completionPreferencesNeedDraft({ backfillCloseout: true, backfillCloseoutDefault: false }),
    ).toBe(true);
    expect(
      completionPreferencesNeedDraft({ backfillCloseout: false, backfillCloseoutDefault: true }),
    ).toBe(true);
    expect(
      completionPreferencesNeedDraft({ backfillCloseout: false, backfillCloseoutDefault: false }),
    ).toBe(false);
    expect(
      completionPreferencesNeedDraft({ backfillCloseout: true, backfillCloseoutDefault: true }),
    ).toBe(false);
  });

  it("typed minutes are draft content; whitespace is not", () => {
    expect(completionPreferencesNeedDraft({ backfillTimeOnSite: "45" })).toBe(true);
    expect(completionPreferencesNeedDraft({ backfillTimeOnSite: "  " })).toBe(false);
    expect(completionPreferencesNeedDraft({ backfillTimeOnSite: "" })).toBe(false);
  });

  it("restore round-trips the saved choices — the quiet choice never degrades to LOUD", () => {
    expect(
      restoredBackfillChoices(
        { backfillCloseout: true, backfillTimeOnSite: "45", adjustedTimeOnSite: "50" },
        false,
      ),
    ).toEqual({ backfillCloseout: true, backfillTimeOnSite: "45", adjustedTimeOnSite: "50" });
    // The ≥7-day inverse: an explicit LOUD choice survives a CHECKED default.
    expect(
      restoredBackfillChoices({ backfillCloseout: false, backfillTimeOnSite: "" }, true),
    ).toEqual({ backfillCloseout: false, backfillTimeOnSite: "", adjustedTimeOnSite: "" });
  });

  it("a legacy draft without the fields restores the panel default, not false", () => {
    expect(restoredBackfillChoices({}, true)).toEqual({
      backfillCloseout: true,
      backfillTimeOnSite: "",
      adjustedTimeOnSite: "",
    });
    expect(restoredBackfillChoices({}, false)).toEqual({
      backfillCloseout: false,
      backfillTimeOnSite: "",
      adjustedTimeOnSite: "",
    });
    // Junk shapes fall back the same way instead of leaking through.
    expect(
      restoredBackfillChoices(
        { backfillCloseout: "true", backfillTimeOnSite: 45, adjustedTimeOnSite: 50 },
        false,
      ),
    ).toEqual({ backfillCloseout: false, backfillTimeOnSite: "", adjustedTimeOnSite: "" });
  });
});

describe("review state under a backdated quiet closeout (Codex P2, PR #2897 fix round 6)", () => {
  it("backfill suppresses the review ask — willReview false, so no review-time validation can block the submit", () => {
    const reason = completionReviewSuppressionReason({ backfillQuietCloseout: true });
    expect(reason).toBe("backfill");
    expect(
      completionWillReview({ requestReview: true, reviewSuppressionReason: reason }),
    ).toBe(false);
    // Recap-only mode suppresses the same way (its requestReview posts
    // !reviewSuppressionReason, so the body carries false too).
    expect(
      completionWillReview({ oneTimeRecapOnly: true, reviewSuppressionReason: reason }),
    ).toBe(false);
  });

  it("backfill within 7 days of the worked day (GATE_REVIEW_LATE_CLOSE_ASK) follows the operator's toggle", () => {
    const reason = completionReviewSuppressionReason({ backfillQuietCloseout: true, lateCloseAskKept: true });
    expect(reason).toBe(null);
    expect(completionWillReview({ requestReview: true, reviewSuppressionReason: reason })).toBe(true);
  });

  it("the late-close read lands only for the active request and a failed read clears it (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    // One-shot read: skipped once the effect is cleaned up; a failed read (null) sets false.
    expect(src).toMatch(/return runPreviewReadWithRetry\(\{\s*\n\s*read: fetchReviewSendPreview,\s*\n\s*retry: backfillQuietCloseout && lateCloseKeyRef\.current !== false,/);
    expect(src).toMatch(/\/\/ A failed read never keeps the late-close ask: fewer texts\.\s*\n\s*setReviewLateCloseAskKept\(lateCloseAskKeptFrom\(data\)\);/);
    // The effect re-runs when the backdate box changes, so a retry stops when it is unchecked.
    expect(src).toMatch(/\[service\?\.id, fetchReviewSendPreview, willReview, oneTimeRecapOnly, backfillQuietCloseout\]/);
    // Poll: set only after the cancellation check, so an obsolete response cannot overwrite the verdict.
    const cancelAt = src.indexOf("if (cancelled) return;\n      // Only the active request sets it");
    const setAt = src.indexOf("setReviewLateCloseAskKept(lateCloseAskKeptFrom(data));", cancelAt);
    expect(cancelAt).toBeGreaterThan(0);
    expect(setAt).toBeGreaterThan(cancelAt);
    expect(src).not.toMatch(/if \(data\) \{[^}]*setReviewLateCloseAskKept/);
  });

  it("the page passes the recap mode into the suppression reason, so a draft restored into recap mode agrees with the hint (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toMatch(/lateCloseAskKept: reviewLateCloseAskKept,\s*\n\s*oneTimeRecapOnly,/);
    expect(src).toMatch(/reviewAskGoes: reviewLateCloseAskKept && willReview && !oneTimeRecapOnly,/);
  });

  it("the submit-time preview refresh applies the late-close verdict and pauses through the same guard (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toMatch(/const lateCloseShown = backfillQuietCloseout && reviewLateCloseAskKept === true;/);
    expect(src).toMatch(/\(reviewTiming === "auto" \|\| !schedulerStateKnown \|\| lateCloseShown\)/);
    expect(src).toMatch(/if \(fresh\) setReviewLateCloseAskKept\(lateCloseAskKeptFrom\(fresh\)\);/);
    expect(src).toMatch(/else if \(lateCloseShown\) setReviewLateCloseAskKept\(false\);/);
    expect(src).toMatch(/if \(lateCloseShown && lateCloseAskKeptFrom\(fresh\) !== true\) \{\s*\n\s*setRequestReview\(false\);/);
    expect(src).toMatch(/reviewPreviewSubmitVerdict\(\{ reviewTiming, fresh, shown, lateCloseShown: lateCloseShown \? true : null,/);
  });

  it("a backdated closeout kept off only by the backdate box reads the preview once more at submit and stops when it now keeps the ask (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toMatch(/!willReview && backfillQuietCloseout && lateCloseKeyRef\.current === true\s*\n\s*&& visitOutcome === "completed" && reviewSuppressionReason === "backfill"\) \{\s*\n\s*\/\/ A second tap[^\n]*\n\s*if \(!claimPreviewRecheck\(previewRecheckRef\)\) return;/);
    expect(src).toMatch(/if \(lateCloseAskKeptFrom\(probe\)\) \{\s*\n\s*setReviewSendPreview\(probe\);\s*\n\s*setReviewLateCloseAskKept\(true\);\s*\n\s*await inform\(LATE_CLOSE_NOW_KEPT_MESSAGE\);\s*\n\s*return;/);
  });

  it("gate off = today's flow: the late-close waits and re-checks run only once a preview answer carried the lateCloseAskKept key (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toMatch(/lateCloseKeyRef\.current = Object\.prototype\.hasOwnProperty\.call\(data, "lateCloseAskKept"\);/);
    // The backdate-only submit re-check needs the key seen; the failed-read retry stops once an answer said there is none.
    expect(src).toMatch(/lateCloseKeyRef\.current === true\s*\n\s*&& visitOutcome === "completed"/);
    expect(src).toMatch(/retry: backfillQuietCloseout && lateCloseKeyRef\.current !== false,/);
  });

  it("a failed submit-time check holds the review box off against the first-ask effect until the operator re-checks it (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toMatch(/setRequestReview\(false\);\s*\n\s*setLateCloseSuppressedByFailure\(true\);/);
    expect(src).toMatch(/reviewFirstAsk && !requestReview && !reviewOptOutReason && !lateCloseSuppressedByFailure\) setRequestReview\(true\);/);
    expect(src).toMatch(/const handleReviewToggle = async \(checked\) => \{[^}]*if \(reason === undefined \|\| completionPanelClosedRef\.current\) return;\s*\}\s*\/\/[^\n]*\s*setLateCloseSuppressedByFailure\(false\);/);
  });

  it("both submit-time preview reads are bounded by a timeout (source contract)", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect(src).toContain("const SUBMIT_PREVIEW_TIMEOUT_MS = 8000;");
    expect((src.match(/await fetchReviewSendPreview\(SUBMIT_PREVIEW_TIMEOUT_MS\)/g) || []).length).toBe(2);
    expect(src).not.toMatch(/await fetchReviewSendPreview\(\);/);
  });

  it("both backdate checkbox layouts word the line from the review answer, not a fixed promise of silence", () => {
    const src = readFileSync(new URL("./SchedulePage.jsx", import.meta.url), "utf8");
    expect((src.match(/backfillCheckboxHint\(\{/g) || []).length).toBe(2);
    expect(src).not.toContain('"Records to the visit day, sends no customer messages, and skips auto-charge."');
  });

  it("without backfill the existing suppression chain is unchanged", () => {
    expect(completionReviewSuppressionReason({})).toBe(null);
    expect(completionReviewSuppressionReason({ isIncompleteVisit: true })).toBe("incomplete");
    expect(
      completionReviewSuppressionReason({ visitOutcome: "customer_declined" }),
    ).toBe("customer_declined");
    expect(
      completionReviewSuppressionReason({ visitOutcome: "customer_concern" }),
    ).toBe("customer_concern");
    expect(
      completionReviewSuppressionReason({ customerConcernInteraction: true }),
    ).toBe("customer_concern");
    // Coverage fix (2026-07-30): an invoiced completion is no longer a
    // client-side suppression — the server owns the invoice rule (unpaid
    // blocks at completion, the paid-invoice webhook queues the ask).
    expect(completionReviewSuppressionReason({ willInvoice: true })).toBe(null);
    expect(completionWillReview({ requestReview: true })).toBe(true);
    expect(completionWillReview({ requestReview: false })).toBe(false);
    expect(completionWillReview({ requestReview: true, willInvoice: true })).toBe(true);
    expect(completionWillReview({ oneTimeRecapOnly: true, requestReview: false })).toBe(true);
  });

  it("incomplete still outranks backfill for the reason string", () => {
    expect(
      completionReviewSuppressionReason({ isIncompleteVisit: true, backfillQuietCloseout: true }),
    ).toBe("incomplete");
  });
});

// completion_side_effects_running means the completion COMMITTED and the
// server is still running post-commit side effects — the panel retries the
// same key quietly instead of surfacing a dead-end failure dialog (field
// report, 2026-08-03), and only gives up with saved-not-finalized copy.
describe("completion side-effects auto-retry", () => {
  const sideEffects409 = { status: 409, code: "completion_side_effects_running" };

  it("retries with a fixed delay while under the polling window", () => {
    const plan = completionSideEffectsRetryPlan(sideEffects409, 0);
    expect(plan).toMatchObject({ action: "retry" });
    expect(plan.delayMs).toBeGreaterThan(0);
  });

  it("gives up with the honest saved-copy after the window", () => {
    const plan = completionSideEffectsRetryPlan(sideEffects409, 24);
    expect(plan).toEqual({ action: "give_up", message: SIDE_EFFECTS_GIVE_UP_MESSAGE });
    expect(plan.message).toMatch(/saved/i);
    expect(plan.message).not.toMatch(/fail/i);
  });

  it("leaves every other error to the existing handlers", () => {
    expect(completionSideEffectsRetryPlan({ status: 409, code: "completion_pending" }, 0)).toBeNull();
    expect(completionSideEffectsRetryPlan(new Error("network"), 0)).toBeNull();
    expect(completionSideEffectsRetryPlan(null, 0)).toBeNull();
  });

  it("the retried key survives the 409 (pairs with the reset rule)", () => {
    expect(shouldResetCompletionIdempotencyKey(sideEffects409)).toBe(false);
  });
});

// Cross-key resolution of a committed chain (codex P1 #3187 r6): once a
// committed side-effects 409 has been observed, service_already_completed
// means the ORIGINAL key's attempt finished — terminal success, never the
// generic failure path.
describe("cross-key completion inside a committed chain", () => {
  it("service_already_completed after a committed 409 is completion", () => {
    expect(
      completionCrossKeyCompleted({ status: 409, code: "service_already_completed" }, true),
    ).toBe(true);
  });

  it("without a committed chain the existing handlers keep it", () => {
    expect(
      completionCrossKeyCompleted({ status: 409, code: "service_already_completed" }, false),
    ).toBe(false);
  });

  it("other codes never resolve as cross-key completion", () => {
    expect(
      completionCrossKeyCompleted({ status: 409, code: "completion_side_effects_running" }, true),
    ).toBe(false);
    expect(completionCrossKeyCompleted(null, true)).toBe(false);
  });

  it("the message says completed, not failed", () => {
    expect(CROSS_KEY_COMPLETED_MESSAGE).toMatch(/completed/i);
    expect(CROSS_KEY_COMPLETED_MESSAGE).not.toMatch(/fail/i);
  });
});

// The status-poll plan (codex P1 #3187 r11): the media-bearing completion
// body POSTs only on "resume"; unknown states keep waiting so the poll cap
// — not a mis-mapped state — decides the give-up.
describe("completion status-poll plan", () => {
  it("maps each server state to the panel's next move", () => {
    expect(completionStatusPlan({ state: "running" })).toBe("wait");
    expect(completionStatusPlan({ state: "succeeded" })).toBe("success");
    expect(completionStatusPlan({ state: "succeeded_other_key" })).toBe("cross_key");
    expect(completionStatusPlan({ state: "completed_no_attempt" })).toBe("cross_key");
    expect(completionStatusPlan({ state: "resumable" })).toBe("resume");
    expect(completionStatusPlan({ state: "none" })).toBe("resume");
    expect(completionStatusPlan({ state: "failed" })).toBe("failed");
  });

  it("unknown or malformed states wait for the poll cap, never fail", () => {
    expect(completionStatusPlan({ state: "surprise" })).toBe("wait");
    expect(completionStatusPlan({})).toBe("wait");
    expect(completionStatusPlan(null)).toBe("wait");
  });
});

// The route's committed-but-not-finalized 503s all owe a resume: the panel
// must set the durable reopen marker and pin the committed body for every
// one of them, not just the original invoice-mint code (codex P1 #3745 r3 —
// service_report_token_mint_failed fell to the generic error path).
describe("completionResumeOwedError", () => {
  it("covers every server 503 carrying a committed service record", () => {
    const source = readFileSync(new URL('../../../../server/services/complete-scheduled-service.js', import.meta.url), 'utf8');
    const ast = parse(source, { sourceType: 'script' });
    const codes = new Set();
    const property = (node, name) => node?.properties?.find((entry) => entry.key?.name === name)?.value;
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'ObjectExpression' && property(node, 'status')?.value === 503) {
        const body = property(node, 'body');
        if (property(body, 'serviceRecordId')) codes.add(property(body, 'code')?.value);
      }
      Object.values(node).forEach((value) => {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      });
    }
    visit(ast);
    expect(codes.size).toBeGreaterThan(0);
    for (const code of codes) expect(completionResumeOwedError({ status: 503, code }), code).toBe(true);
  });

  it("recognises every committed-but-not-finalized 503 the route emits", () => {
    for (const code of [
      "backfill_invoice_mint_failed",
      "service_report_token_mint_failed",
      "completion_sms_send_failed",
      "terminal_invoice_lookup_failed",
      "historic_setup_fee_alert_failed",
      "unminted_setup_fee_lookup_failed",
      "terminal_invoice_manual_billing_alert_failed",
      "unminted_setup_fee_alert_failed",
      "annual_prepay_addons_alert_failed",
      "annual_prepay_addons_lookup_failed",
      "first_application_coverage_changed",
      "invoice_hold_handover_failed",
      "deferred_prepay_lookup_failed",
      "membership_dues_coverage_unverified",
      "proposal_terms_unread",
      "held_payment_lookup_failed",
      "chemical_addon_billing_alert_failed",
      "skipped_addon_alert_failed",
    ]) {
      expect(completionResumeOwedError({ status: 503, code })).toBe(true);
    }
  });

  // The dues commit-time confirmation (409 MEMBERSHIP_DUES_COVERAGE_CHANGED) is
  // thrown INSIDE the completion transaction: nothing is committed, the attempt
  // is marked failed, and a same-key resubmit re-runs the closeout. It is not a
  // resume-owed error and does not reset the key.
  it("a pre-commit 409 dues-coverage refusal is not resume-owed and keeps the key", () => {
    const error = { status: 409, code: "MEMBERSHIP_DUES_COVERAGE_CHANGED" };
    expect(completionResumeOwedError(error)).toBe(false);
    expect(shouldResetCompletionIdempotencyKey(error)).toBe(false);
  });

  it("leaves every other error to the existing handlers", () => {
    // Same code on another status is not the committed-but-not-finalized contract.
    expect(completionResumeOwedError({ status: 500, code: "completion_sms_send_failed" })).toBe(false);
    expect(completionResumeOwedError({ status: 409, code: "completion_side_effects_running" })).toBe(false);
    expect(completionResumeOwedError({ status: 409, code: "completion_resume_payload_mismatch" })).toBe(false);
    expect(completionResumeOwedError({ status: 500, message: "boom" })).toBe(false);
    expect(completionResumeOwedError(null)).toBe(false);
  });
});

describe("pestRatingScaleCaptionText (codex r4 P2)", () => {
  it("names the default six-band scale without active labels", () => {
    expect(pestRatingScaleCaptionText(null)).toBe("0 = none · 1 = very low · 2 = low · 3 = moderate · 4 = elevated · 5 = high.");
  });
  it("uses the active labels the gate resolved", () => {
    expect(pestRatingScaleCaptionText(["Very Low", "Very Low", "Low", "Moderate", "Elevated", "Severe"]))
      .toBe("0 = very low · 1 = very low · 2 = low · 3 = moderate · 4 = elevated · 5 = severe.");
  });
});
