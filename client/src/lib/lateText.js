// The text the late drive line's Message opens with (owner 2026-12-22): the customer's first name, how late the visit is at
// the tap, and the window it misses. It only fills the box; a person presses Send.
const MAX_FIRST_NAME_LEN = 24;
const JUNK_FIRST_NAME_RE = /[0-9&@()/\\]/;

// A record's first name can hold a couple, a business or a note: those are greeted "Hi there".
function greetingName(firstName) {
  const name = String(firstName || "").replace(/\s+/g, " ").trim().replace(/[,;:\s]+$/, "");
  return !name || name.length > MAX_FIRST_NAME_LEN || JUNK_FIRST_NAME_RE.test(name) ? "there" : name;
}

// "45 minutes", "1 hour", "4 hours 10 minutes": to the nearest 5, never 0.
function lateDuration(minutes) {
  const total = Math.max(5, Math.round(minutes / 5) * 5);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return [h && `${h} ${h === 1 ? "hour" : "hours"}`, m && `${m} minutes`].filter(Boolean).join(" ");
}

export function runningLateText(firstName, { minutes, window }) {
  return `Hi ${greetingName(firstName)}, it's Waves. We're running about ${lateDuration(minutes)} behind${window ? ` your ${window} window` : ""}. Sorry for the wait!`;
}

// A late text left unsent keeps the figure it was written with. Reopened from
// the late line, only that sentence is brought up to date; typed words stay.
const LATE_SENTENCE_RE = /We're running about [^.]*? behind[^.]*\. Sorry for the wait!/;
export function refreshLateDraft(savedDraft, lateText) {
  const fresh = LATE_SENTENCE_RE.exec(lateText || "")?.[0];
  return fresh ? savedDraft.replace(LATE_SENTENCE_RE, () => fresh) : savedDraft;
}
