// The completion questions a refused completion asks, and the buttons under them. Kept out of SchedulePage, so what only
// asks them (a stop's packet, the Fast Complete sheets) does not load that whole page.
// Each button names what it does.
export const RECONCILE_LABELS = { confirmLabel: 'Complete anyway', cancelLabel: 'Go back' };
export const SEND_AS_IS_LABELS = { confirmLabel: 'Send as is', cancelLabel: 'Go back' };

// The completion route's pre-submit reconciliation 409 (code
// 'report_reconcile'): the server packs the human-readable contradictions into
// the error string because adminFetch surfaces only message + code. Returns
// the confirm() text, or null for any other error so the generic handler keeps
// it. The 409 deliberately does NOT reset the idempotency key
// (shouldResetCompletionIdempotencyKey), so a confirmed resubmit replays
// under the same key.
export function completionReconcilePrompt(error) {
  if (error?.code !== "report_reconcile") return null;
  const lead = String(error?.message || "").trim()
    || "The report disagrees with the recorded values.";
  return `${lead}\n\nIf you complete it anyway, the recorded values win on the report. To change it, go back and fix the fields or regenerate the AI report.`;
}

// The completion route's edit heads-up 409 (code 'report_rules_review',
// four-section report under GATE_REPORT_WRITER_RULES): an edit added
// something the report leaves out. Returns the confirm() text, or null for
// any other error. Like the reconciliation 409 it keeps the idempotency key,
// so the confirmed resubmit replays under the same key.
export function completionReportRulesPrompt(error) {
  if (error?.code !== "report_rules_review") return null;
  const lead = String(error?.message || "").trim();
  return `Heads-up on your edits:\n${lead}`;
}

// This form no longer marks promises (owner 2026-12-24). A stop's packet saved
// before that can still carry marks, so its 409 still asks (visit-closeout-packet.js).
export function completionPromiseMarksPrompt(error) {
  if (error?.code !== "promise_marks_changed") return null;
  const lead = String(error?.message || "").trim();
  return lead;
}
