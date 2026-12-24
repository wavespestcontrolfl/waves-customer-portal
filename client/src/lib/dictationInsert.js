// Helpers for FocusedBoxMic (the one Waves mic on every staff multi-line text
// box): which boxes get the mic, and how dictated words go
// into a box the mic does not own. Pure DOM, no React.

// A textarea shorter than this reads as one line: the corner mic would sit on its text.
export const MIN_BOX_HEIGHT = 52;
// Single-line text inputs must be wide and tall enough for a compact 28px mic without crowding text.
export const MIN_INPUT_WIDTH = 180;
export const MIN_INPUT_HEIGHT = 30;
const ELIGIBLE_INPUT_TYPES = new Set(["", "text", "search"]);
const EXCLUDED_INPUT_MODES = new Set(["numeric", "decimal", "tel", "email", "url", "none"]);

/**
 * True for a text box the shared mic may serve: a textarea, or a single-line
 * input people would talk into (`takesSpeech`), that is not disabled, not read-only, and not inside a box
 * that has its own mic (`data-own-mic`) or opts out (`data-no-dictation`).
 * Sensitive/typed inputs (password, email, number, tel, date, etc.) and
 * restricted inputModes (numeric, decimal, tel, email, url, none) never
 * qualify. Size is checked where the mic is placed (`boxFits`).
 */
// Takes no typing now: disabled (its own attribute, or a disabled fieldset around it) or read-only.
function locked(el) {
  return el.disabled || el.readOnly || (typeof el.matches === "function" && el.matches(":disabled"));
}

export function isSingleLineInput(el) {
  if (!el || el.tagName !== "INPUT") return false;
  if (!ELIGIBLE_INPUT_TYPES.has(String(el.type || "").toLowerCase())) return false;
  const inputMode = String(el.getAttribute?.("inputmode") || el.inputMode || "").trim().toLowerCase();
  return !EXCLUDED_INPUT_MODES.has(inputMode);
}

/** True for a search bar (a search input, or InlineSearchInput on a legacy screen): its mic always sits inside it. */
export function isSearchBar(el) {
  return el?.tagName === "INPUT" && (el.type === "search" || el.hasAttribute("data-search-bar"));
}

// What a one-line box asks for when an answer is a sentence or a street address. Names, titles and codes are typed.
const SPEECH_RE = /\b(?:search|find|messages?|reply|notes?|comments?|reasons?|descriptions?|describe|details|instructions|summary|questions?|ask|why|what|street|address)\b/i;
const TYPED_RE = /\b(?:e-?mail|web|ip|unit|apt|suite|city|state|zip|line 2|reply-to)\b/i;

/** True for a one-line box worth talking into: a search, a street address, a message, a note, a reason or a question. */
export function takesSpeech(el) {
  if (isSearchBar(el) || el.hasAttribute("data-dictation-channel")) return true;
  // Some older forms put the label just above the box without linking the two.
  const above = el.previousElementSibling?.tagName === "LABEL" ? [el.previousElementSibling] : [];
  const asks = [el.getAttribute("aria-label"), el.placeholder, el.name, ...[...(el.labels || []), ...above].map((label) => label.textContent)].join(" ");
  return SPEECH_RE.test(asks) && (/\bstreet\b/i.test(asks) || !TYPED_RE.test(asks));
}

export function isBoxOpen(el) {
  if (!el || !el.isConnected) return false;
  if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (cur.tagName === "DETAILS" && !cur.open && !el.closest("summary")) return false;
  }
  if (typeof getComputedStyle === "function") {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const style = getComputedStyle(cur);
      if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    }
  }
  return true;
}

export function isEligibleBox(el) {
  if (!el) return false;
  if (el.tagName !== "TEXTAREA" && !(isSingleLineInput(el) && takesSpeech(el))) return false;
  if (locked(el)) return false;
  if (el.closest("[data-own-mic], [data-no-dictation]")) return false;
  return isBoxOpen(el);
}

/** True when the box is still open, unlocked, and has room for at least one dictated character (used by resendWanted). */
export function canAcceptDictatedText(el, selection) {
  if (!isBoxOpen(el) || locked(el)) return false;
  const before = el.value;
  const { start, end } = clampSelection(before, currentSelection(el, selection));
  const lead = start > 0 && !/\s/.test(before[start - 1]) ? " " : "";
  return roomFor(el, end - start) > lead.length;
}

/** True when a box's rectangle is big enough to carry the mic without covering its text. */
export function boxFits(rect, el = null) {
  if (!rect) return false;
  if (isSingleLineInput(el)) return rect.width >= MIN_INPUT_WIDTH && rect.height >= MIN_INPUT_HEIGHT;
  return rect.width >= 120 && rect.height >= MIN_BOX_HEIGHT;
}

/** The box's selection now (and the text it was measured in), or the end of its text when the browser will not say. */
export function readSelection(el) {
  const end = el.value.length;
  const start = Number.isInteger(el.selectionStart) ? el.selectionStart : end;
  return { start, end: Number.isInteger(el.selectionEnd) ? el.selectionEnd : start, value: el.value };
}

// The saved offsets mean something only in the text they were taken in. If the box was edited while
// the words were coming back, use the caret it has now (when it has focus) or the end, never stale offsets.
function currentSelection(el, selection) {
  if (!selection || selection.value === undefined || selection.value === el.value) return selection;
  return document.activeElement === el ? readSelection(el) : { start: el.value.length, end: el.value.length };
}

// How many characters the box still takes (maxLength; -1 = none set, 0 = takes nothing), or Infinity.
function roomFor(el, replacing) {
  return el.maxLength >= 0 ? el.maxLength - (el.value.length - replacing) : Infinity;
}

function clampSelection(value, selection) {
  const start = Math.min(Math.max(selection?.start ?? value.length, 0), value.length);
  return { start, end: Math.min(Math.max(selection?.end ?? start, start), value.length) };
}

function browserInsert(payload) {
  try {
    return typeof document.execCommand === "function" && document.execCommand("insertText", false, payload) === true;
  } catch {
    return false;
  }
}

function nativeSet(el, value) {
  const proto = el.tagName === "INPUT" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

// Bubbles from a box once dictated words are in it, for a search that answers without a tap.
export const DICTATED_EVENT = "waves:dictated";

/**
 * Puts dictated `text` into `el` at the saved selection (`readSelection` at the tap). One space goes before
 * the words when the character before the caret is not whitespace and the caret
 * is not at the start. The browser's own insert runs first, so the box's
 * undo history and React's onChange both see an ordinary typed edit; if the
 * value did not change, the native value setter plus a bubbling `input` event
 * does the same job for React.
 * Returns { ok: true } or { ok: false, reason: "gone" | "locked" | "full" }.
 */
export function insertDictatedText(el, text, selection) {
  if (!isBoxOpen(el)) return { ok: false, reason: "gone" };
  if (locked(el)) return { ok: false, reason: "locked" };
  const words = String(text || "").trim();
  if (!words) return { ok: true };
  const before = el.value;
  const { start, end } = clampSelection(before, currentSelection(el, selection));
  const lead = start > 0 && !/\s/.test(before[start - 1]) ? " " : "";
  const room = roomFor(el, end - start);
  // No room for a word after the space put before it: a lone space would go in.
  if (room <= lead.length) return { ok: false, reason: "full" };
  let payload = lead + words;
  try {
    el.focus({ preventScroll: true });
    el.setSelectionRange(start, end);
  } catch {
    /* a box that cannot hold a selection still takes the value below */
  }
  // The browser's insert writes into whatever has focus: it runs only when that is this box (a
  // modal's focus trap can keep focus on its own input); otherwise the value is set below.
  if (document.activeElement === el && browserInsert(payload) && el.value !== before) return { ok: true };
  // The browser declined (or has no execCommand): set the value ourselves.
  payload = payload.slice(0, room);
  nativeSet(el, before.slice(0, start) + payload + before.slice(end));
  const caret = start + payload.length;
  try {
    el.setSelectionRange(caret, caret);
  } catch {
    /* no selection support */
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return { ok: true };
}

/** Restores a box's prior value after an accidental dictation (1-tap Undo in FocusedBoxMic). */
export function restoreBoxValue(el, prevValue) {
  if (!isBoxOpen(el) || locked(el)) return false;
  nativeSet(el, String(prevValue ?? ""));
  const end = el.value.length;
  try {
    el.focus({ preventScroll: true });
    el.setSelectionRange(end, end);
  } catch {
    /* ignore */
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

const SEARCH_HINT_RE = /\b(?:search|filter|find)\b/i;
const SMS_HINT_RE = /\b(?:sms|text\s+message|quick\s+text|send\s+text)\b|smsReply/i;
const NOTE_HINT_RE = /\b(?:note|finding|treatment|recap|comment|observation|summary)\b/i;
const ALLOWED_CHANNELS = new Set(["sms", "tech_note", "search", "general"]);

/** Infers the dictation channel ("sms" | "search" | "tech_note" | "general") from the focused box and page context. */
export function detectDictationChannel(el, pageData) {
  if (!el) return "general";
  const explicit = String(el.getAttribute?.("data-dictation-channel") || "").trim();
  if (ALLOWED_CHANNELS.has(explicit)) return explicit;
  const hints = [el.getAttribute?.("name"), el.getAttribute?.("placeholder"), el.getAttribute?.("aria-label")].filter(Boolean).join(" ");
  if (isSearchBar(el) || (el.tagName === "INPUT" && SEARCH_HINT_RE.test(hints))) return "search";
  if (SMS_HINT_RE.test(hints)) return "sms";
  if (pageData?.appointment_id || NOTE_HINT_RE.test(hints)) return "tech_note";
  return "general";
}
