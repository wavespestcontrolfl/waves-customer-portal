// One-tap quick replies for the schedule message sheet (Phase 2 + 2026-12-19
// expansion). Single source of truth for the owner-approved verbatim wording
// (5 original on 2026-12-03 + 11 added on 2026-12-19), greeting first-name
// fallback, and draft merge rules. Every tap only edits the draft in place;
// nothing is sent until the user presses Send.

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
  Object.freeze({
    id: "arrived",
    label: "Arrived",
    body: "We just arrived for your service today.",
  }),
  Object.freeze({
    id: "running_early",
    label: "Running early",
    body: "We're running ahead of schedule today. Would it be okay if we stop by a little early?",
  }),
  Object.freeze({
    id: "gate_code_needed",
    label: "Gate code needed",
    body: "We're at your gate and need an updated code or entry to get in. Could you reply with the code?",
  }),
  Object.freeze({
    id: "outside_only",
    label: "Outside only",
    body: "We completed your exterior treatment today. Reply here if you need us inside too and our office will set up a visit.",
  }),
  Object.freeze({
    id: "sprinklers_on",
    label: "Sprinklers on",
    body: "Your sprinklers are running right now. Could you pause them for a few minutes so we can treat?",
  }),
  Object.freeze({
    id: "lawn_crew_here",
    label: "Lawn crew here",
    body: "Your lawn crew is working in the yard right now, so we'll wait a few minutes. Reply here if you'd rather we come back later.",
  }),
  Object.freeze({
    id: "rain_delay",
    label: "Rain delay",
    body: "We're watching rain in your area and may need to shift today's visit so the treatment holds up. Our office will follow up.",
  }),
  Object.freeze({
    id: "need_to_reschedule",
    label: "Need to reschedule",
    body: "We need to adjust today's visit time. Reply here with days or times that work for you and our office will get it updated.",
  }),
  Object.freeze({
    id: "missed_you",
    label: "Missed you",
    body: "We stopped by for your visit today and missed you, so no service was completed. Reply here and our office will set a new time.",
  }),
  Object.freeze({
    id: "inside_check_in",
    label: "Inside check-in",
    body: "Are you seeing any pest activity inside that you'd like us to focus on during today's visit?",
  }),
  Object.freeze({
    id: "tried_calling",
    label: "Tried calling",
    body: "We just tried calling you about today's visit. Reply here or give us a call when you have a moment.",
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

// "45 minutes", "1 hour", "4 hours 10 minutes": to the nearest 5, never 0.
function lateDuration(minutes) {
  const total = Math.max(5, Math.round(minutes / 5) * 5);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return [h && `${h} ${h === 1 ? "hour" : "hours"}`, m && `${m} minutes`].filter(Boolean).join(" ");
}

// The late line's own "Running behind" (owner 2026-12-22): the schedule's
// figure and the window it misses, in place of "about 15 minutes".
export function runningLateBody({ minutes, window }) {
  return `We're running about ${lateDuration(minutes)} behind${window ? ` your ${window} window` : ""}. Sorry for the wait!`;
}

// A late text left unsent keeps the figure it was written with. Reopened from
// the late line, only that sentence is brought up to date; typed words stay.
const LATE_SENTENCE_RE = /We're running about [^.]*? behind[^.]*\. Sorry for the wait!/;
export function refreshLateDraft(savedDraft, lateText) {
  const fresh = LATE_SENTENCE_RE.exec(lateText || "")?.[0];
  return fresh ? savedDraft.replace(LATE_SENTENCE_RE, () => fresh) : savedDraft;
}

// `late` ({ minutes, window }) is set when the sheet opens from a late line.
export function buildScheduleQuickReplies(firstName, late = null) {
  const greetingName = resolveQuickReplyFirstName(firstName);
  const greeting = `Hi ${greetingName}, it's Waves.`;
  return SCHEDULE_QUICK_REPLY_TEMPLATES.map((tpl) => {
    const body = late && tpl.id === "running_behind" ? runningLateBody(late) : tpl.body;
    return { id: tpl.id, label: tpl.label, body, fullText: `${greeting} ${body}` };
  });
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
