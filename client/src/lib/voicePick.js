// The date, time and dropdown boxes a person can talk to (VoicePickers.jsx): which ones, what the words name in
// them, and how a value goes in. DOM and text only, no React.
import { isBoxOpen } from "./dictationInsert";

const INPUT_KINDS = { date: "date", time: "time", "datetime-local": "datetime" };
// A shorter dropdown is quicker to tap. One marked data-voice-pick takes the mic at any length.
export const LONG_DROPDOWN = 6;
const MIN_WIDTH = { date: 150, time: 130, datetime: 210, choice: 170 };

// A spoken time for a dropdown that opens a time box ("Custom time…"): `detail.value`; the screen sets `detail.undo`.
export const SPOKEN_WHEN_EVENT = "waves:spoken-when";

/** 'date' | 'time' | 'datetime' | 'choice' for a box that gets the mic now, else null. */
export function pickerKind(el) {
  const kind = el.tagName === "SELECT" ? "choice" : INPUT_KINDS[el.type];
  if (!kind || el.disabled || el.readOnly || el.multiple || el.matches(":disabled")) return null;
  if (kind === "choice" && !el.dataset.voicePick && el.options.length < LONG_DROPDOWN) return null;
  if (el.closest("[data-no-dictation]") || el.getBoundingClientRect().width < MIN_WIDTH[kind]) return null;
  return isBoxOpen(el) ? kind : null;
}

const plain = (text) => ` ${String(text || "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
const NEGATED = /\b(?:not|don't|dont|except|without|never)\b/i;
const FILLER = new Set("a an the to it this that please can could you i we want need would like set make change switch pick choose select show me for at of hey ok okay send only just all".split(" "));

function optionNames(option) {
  return [option.label || option.textContent, ...(option.dataset.voiceWords || "").split("|")].map(plain).filter((name) => name.trim());
}

/** The options the words name: whole names first (the longest wins), else, unless `strict`, names holding every word said. */
export function matchOptions(words, el, { strict = false } = {}) {
  const said = plain(words);
  const options = [...el.options].filter((option) => !option.disabled && !option.hidden);
  const named = options.map((option) => ({ option, name: optionNames(option).filter((name) => said.includes(name)).sort((a, b) => b.length - a.length)[0] }))
    .filter((match) => match.name && !(NEGATED.test(words) && !NEGATED.test(match.name)));
  const longest = named.filter((match) => !named.some((other) => other.name.length > match.name.length && other.name.includes(match.name)));
  if (longest.length || strict || NEGATED.test(words)) return longest.map((match) => match.option);
  const tokens = said.trim().split(" ").filter((word) => word && !FILLER.has(word));
  if (!tokens.length) return [];
  return options.filter((option) => optionNames(option).some((name) => tokens.every((word) => name.includes(` ${word} `))));
}

/** Sets the box as a tap would, so the screen's own onChange runs. False when the box did not keep the value. */
export function setPickerValue(el, value) {
  if (!pickerKind(el)) return false;
  const proto = el.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  if (el.value !== value) return false;
  if (el.tagName !== "SELECT") el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

/** "Mon, Dec 28, 2026, 8:00 AM" for a box value. The value is a wall-clock time, so it is read as UTC and never shifted. */
export function whenLabel(value) {
  const [day, clock] = /^\d\d:/.test(value) ? [null, value] : value.split("T");
  const at = new Date(`${day || "2000-01-01"}T${clock || "00:00"}:00Z`);
  return at.toLocaleString("en-US", {
    timeZone: "UTC",
    ...(day ? { weekday: "short", month: "short", day: "numeric", year: "numeric" } : {}),
    ...(clock ? { hour: "numeric", minute: "2-digit" } : {}),
  });
}
