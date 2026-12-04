// One-tap quick replies for the schedule message sheet (Phase 2).
// Single source of truth for the owner-approved verbatim wording (2026-12-03),
// greeting first-name fallback, and draft merge rules. Every tap only edits
// the draft in place; nothing is sent until the user presses Send.

const MAX_GREETING_FIRST_NAME_LEN = 24;
const JUNK_FIRST_NAME_RE = /[0-9&@()/\\]/;

export const SCHEDULE_QUICK_REPLY_TEMPLATES = Object.freeze([
  Object.freeze({
    id: "running_behind",
    label: "Running behind",
    body: "We're running about 15 minutes behind. Sorry for the wait!",
  }),
  Object.freeze({
    id: "gate_locked",
    label: "Gate locked",
    body: "Your back gate is locked. If you can unlock it in the next few minutes, reply here and we'll treat the backyard before we leave.",
  }),
  Object.freeze({
    id: "dog_outside",
    label: "Dog outside",
    body: "Your dog is out in the yard. Could you bring them in for a few minutes so we can treat? Reply here when the yard is clear.",
  }),
  Object.freeze({
    id: "garage_access",
    label: "Garage access",
    body: "We need to get into the garage for today's treatment. Could you open it for us? Reply here when it's open.",
  }),
  Object.freeze({
    id: "no_one_home",
    label: "No one home",
    body: "We're here for your inside service, but no one answered the door. Reply here if you'd like us to wait a few minutes.",
  }),
]);

export function resolveQuickReplyFirstName(firstName) {
  if (typeof firstName !== "string") return "there";
  const collapsed = firstName.replace(/\s+/g, " ").trim().replace(/[,;:]+$/, "").trim();
  if (!collapsed || collapsed.length > MAX_GREETING_FIRST_NAME_LEN || JUNK_FIRST_NAME_RE.test(collapsed)) {
    return "there";
  }
  return collapsed;
}

export function buildScheduleQuickReplies(firstName) {
  const greetingName = resolveQuickReplyFirstName(firstName);
  const greeting = `Hi ${greetingName}, it's Waves.`;
  return SCHEDULE_QUICK_REPLY_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    label: tpl.label,
    body: tpl.body,
    fullText: `${greeting} ${tpl.body}`,
  }));
}

const FALLBACK_FULL_TEXTS = new Set(
  buildScheduleQuickReplies(null).map((chip) => chip.fullText),
);

/**
 * Merge a tapped quick-reply chip into the current composer draft without
 * ever wiping typed text or duplicating an untouched/already-present chip:
 *   1. Empty / whitespace-only draft -> chip.fullText
 *   2. Draft matches any untouched chip's fullText (including the "there"
 *      fallback, tolerant of trailing whitespace) -> swap to chip.fullText
 *   3. Anything else -> append chip.body on a new line unless already present
 */
export function applyQuickReply(currentDraft, chip, allChips = []) {
  const draft = typeof currentDraft === "string" ? currentDraft : "";
  const trimmed = draft.trim();
  if (!trimmed) return chip.fullText;

  const isUntouched =
    allChips.some((candidate) => candidate.fullText === trimmed) ||
    FALLBACK_FULL_TEXTS.has(trimmed);
  if (isUntouched) return chip.fullText;

  if (draft.includes(chip.body)) return draft;
  return `${draft.trimEnd()}\n${chip.body}`;
}

export function quickReplyDraftRows(quickReplies, draft) {
  if (!Array.isArray(quickReplies) || !quickReplies.length) return 2;
  const text = typeof draft === "string" ? draft : "";
  return text.length > 70 || text.includes("\n") ? 4 : 2;
}
