// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boxFits, canAcceptDictatedText, insertDictatedText, isEligibleBox, readSelection } from "./dictationInsert";

// FocusedBoxMic: which boxes get the shared mic, and
// how dictated words land in a box the mic does not own.

function box(html) {
  document.body.innerHTML = html;
  return document.querySelector("textarea");
}

afterEach(() => {
  document.body.innerHTML = "";
  delete document.execCommand;
});

describe("isEligibleBox", () => {
  it("accepts a plain enabled textarea", () => {
    expect(isEligibleBox(box("<textarea></textarea>"))).toBe(true);
  });

  it.each([
    ["disabled", "<textarea disabled></textarea>"],
    ["read-only", "<textarea readonly></textarea>"],
    ["inside a box with its own mic", '<div data-own-mic="true"><textarea></textarea></div>'],
    ["marked with its own mic", '<textarea data-own-mic="true"></textarea>'],
    ["opted out", '<textarea data-no-dictation="true"></textarea>'],
    ["hidden", '<textarea style="display:none"></textarea>'],
  ])("rejects a %s textarea", (_name, html) => {
    expect(isEligibleBox(box(html))).toBe(false);
  });

  it("accepts one-line boxes that take a sentence, rejects sensitive/typed/numeric-inputMode inputs and null", () => {
    document.body.innerHTML = `
      <input type="text" id="t" aria-label="Reason" />
      <input id="plain" placeholder="Add a note" />
      <input type="search" id="s" />
      <input type="text" inputmode="numeric" id="numMode" aria-label="Note" />
      <input type="text" inputmode="decimal" id="decMode" aria-label="Note" />
      <input type="password" id="p" />
      <input type="email" id="e" />
      <input type="number" id="n" />
      <input type="date" id="d" />
    `;
    expect(isEligibleBox(document.getElementById("t"))).toBe(true);
    expect(isEligibleBox(document.getElementById("plain"))).toBe(true);
    expect(isEligibleBox(document.getElementById("s"))).toBe(true);
    expect(isEligibleBox(document.getElementById("numMode"))).toBe(false);
    expect(isEligibleBox(document.getElementById("decMode"))).toBe(false);
    expect(isEligibleBox(document.getElementById("p"))).toBe(false);
    expect(isEligibleBox(document.getElementById("e"))).toBe(false);
    expect(isEligibleBox(document.getElementById("n"))).toBe(false);
    expect(isEligibleBox(document.getElementById("d"))).toBe(false);
    expect(isEligibleBox(null)).toBe(false);
  });

  it.each([
    ["Service address", true], ["Street (include any unit or suite)", true], ["Why (optional)", true], ["Search customers", true],
    ["First name", false], ["Subject", false], ["Promo code", false], ["City", false], ["Address 1 unit", false],
    ["Address line 2", false], ["Email address", false], ["Document title", false], ["", false],
  ])("one-line box asking for %j has the mic: %s", (label, expected) => {
    document.body.innerHTML = '<label for="b"></label><input id="b" />';
    document.querySelector("label").textContent = label;
    expect(isEligibleBox(document.getElementById("b"))).toBe(expected);
  });

  it("reads the label above a box on an older form that did not link them", () => {
    document.body.innerHTML = '<label>Address</label><input placeholder="123 Main St" />';
    expect(isEligibleBox(document.querySelector("input"))).toBe(true);
  });

  it("checks size limits for textareas and single-line inputs", () => {
    expect(boxFits({ width: 300, height: 58 })).toBe(true);
    expect(boxFits({ width: 300, height: 36 })).toBe(false);
    expect(boxFits({ width: 60, height: 90 })).toBe(false);
    document.body.innerHTML = '<input type="text" />';
    const input = document.querySelector("input");
    expect(boxFits({ width: 240, height: 36 }, input)).toBe(true);
    expect(boxFits({ width: 120, height: 36 }, input)).toBe(false);
    expect(boxFits({ width: 240, height: 24 }, input)).toBe(false);
  });

  it("inserts dictated text into a single-line input via HTMLInputElement setter", () => {
    document.body.innerHTML = '<input type="text" value="Follow up" />';
    const input = document.querySelector("input");
    const seen = vi.fn();
    input.addEventListener("input", (e) => seen(e.target.value));
    expect(insertDictatedText(input, "tomorrow", { start: 9, end: 9 })).toEqual({ ok: true });
    expect(input.value).toBe("Follow up tomorrow");
    expect(seen).toHaveBeenCalledWith("Follow up tomorrow");
  });

  it("canAcceptDictatedText matches insertion capacity with selection replacement and leading space", () => {
    const el = box('<textarea maxlength="6">Hello</textarea>');
    // 1 char left after "Hello", which only fits the leading space — cannot accept a word.
    expect(canAcceptDictatedText(el, { start: 5, end: 5, value: "Hello" })).toBe(false);
    // Selecting "llo" frees 3 chars, so replacement fits.
    expect(canAcceptDictatedText(el, { start: 2, end: 5, value: "Hello" })).toBe(true);
    // At start of a full box with selection, fits.
    el.value = "Hello!";
    expect(canAcceptDictatedText(el, { start: 0, end: 6, value: "Hello!" })).toBe(true);
    expect(canAcceptDictatedText(el, { start: 6, end: 6, value: "Hello!" })).toBe(false);
    el.disabled = true;
    expect(canAcceptDictatedText(el, { start: 0, end: 6, value: "Hello!" })).toBe(false);
    el.disabled = false;
    el.remove();
    expect(canAcceptDictatedText(el, { start: 0, end: 6, value: "Hello!" })).toBe(false);
  });
});

describe("insertDictatedText", () => {
  it("adds one leading space when the caret follows a non-space character", () => {
    const el = box("<textarea>Hello</textarea>");
    expect(insertDictatedText(el, "world", { start: 5, end: 5 })).toEqual({ ok: true });
    expect(el.value).toBe("Hello world");
  });

  it("adds no space at the start of the box or after whitespace", () => {
    const empty = box("<textarea></textarea>");
    insertDictatedText(empty, "First note", { start: 0, end: 0 });
    expect(empty.value).toBe("First note");
    const lines = box("<textarea>Line one\n</textarea>");
    insertDictatedText(lines, "Line two", { start: 9, end: 9 });
    expect(lines.value).toBe("Line one\nLine two");
  });

  it("replaces a saved selection and inserts at the saved caret, not the end", () => {
    const el = box("<textarea>Gate is red now</textarea>");
    insertDictatedText(el, "blue", { start: 8, end: 11 });
    expect(el.value).toBe("Gate is blue now");
  });

  it("does not trust saved offsets after the box was edited while the words came back", () => {
    const el = box("<textarea>Gate is red now</textarea>");
    el.setSelectionRange(8, 11);
    const saved = readSelection(el);
    el.value = "Totally new text";
    el.blur();
    insertDictatedText(el, "blue", saved);
    expect(el.value).toBe("Totally new text blue");
    // Still focused: the words go where the caret is now.
    const live = box("<textarea>Gate is red now</textarea>");
    live.setSelectionRange(8, 11);
    const savedLive = readSelection(live);
    live.value = "Edited text";
    live.focus();
    live.setSelectionRange(6, 6);
    insertDictatedText(live, "blue", savedLive);
    expect(live.value).toBe("Edited blue text");
  });

  it("tells a controlled React textarea: the native setter plus a bubbling input event", () => {
    const el = box("<textarea>Hello</textarea>");
    const seen = vi.fn();
    document.body.addEventListener("input", (e) => seen(e.target.value));
    insertDictatedText(el, "again", { start: 5, end: 5 });
    expect(seen).toHaveBeenCalledWith("Hello again");
  });

  it("uses the browser insert when it works and does not add the words twice", () => {
    const el = box("<textarea>Hello</textarea>");
    document.execCommand = vi.fn((cmd, _ui, text) => {
      el.value = el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    const seen = vi.fn();
    el.addEventListener("input", seen);
    insertDictatedText(el, "world", { start: 5, end: 5 });
    expect(document.execCommand).toHaveBeenCalledWith("insertText", false, " world");
    expect(el.value).toBe("Hello world");
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("falls back to the native setter when the browser insert changes nothing", () => {
    const el = box("<textarea>Hello</textarea>");
    document.execCommand = vi.fn(() => true);
    insertDictatedText(el, "world", { start: 5, end: 5 });
    expect(el.value).toBe("Hello world");
  });

  it("respects maxLength and reports a full box", () => {
    const el = box('<textarea maxlength="9">Hello</textarea>');
    insertDictatedText(el, "world", { start: 5, end: 5 });
    expect(el.value).toBe("Hello wor");
    expect(insertDictatedText(el, "more", { start: 9, end: 9 })).toEqual({ ok: false, reason: "full" });
  });

  it("room for only the space before the words is a full box: no lone space goes in", () => {
    const el = box('<textarea maxlength="6">Hello</textarea>');
    expect(insertDictatedText(el, "world", { start: 5, end: 5 })).toEqual({ ok: false, reason: "full" });
    expect(el.value).toBe("Hello");
    // after a space, the same one character takes the first letter
    const spaced = box('<textarea maxlength="7">Hello </textarea>');
    expect(insertDictatedText(spaced, "world", { start: 6, end: 6 })).toEqual({ ok: true });
    expect(spaced.value).toBe("Hello w");
    // maxlength="0" takes nothing; no maxlength takes anything
    const zero = box('<textarea maxlength="0"></textarea>');
    expect(insertDictatedText(zero, "world", { start: 0, end: 0 })).toEqual({ ok: false, reason: "full" });
    const open = box("<textarea></textarea>");
    expect(insertDictatedText(open, "world", { start: 0, end: 0 })).toEqual({ ok: true });
    expect(open.value).toBe("world");
  });

  it("a box in a disabled fieldset is locked: no mic, no words", () => {
    const el = box("<fieldset disabled><textarea>Hello</textarea></fieldset>");
    expect(el.disabled).toBe(false);
    expect(isEligibleBox(el)).toBe(false);
    expect(insertDictatedText(el, "world", { start: 5, end: 5 })).toEqual({ ok: false, reason: "locked" });
    expect(el.value).toBe("Hello");
  });

  // A modal opened while the words came back: focus sits on the modal's input, and the browser's
  // insert writes into whatever has focus.
  const insertIntoFocused = () => vi.fn((cmd, _ui, text) => {
    document.activeElement.value += text;
    return true;
  });

  it("focus that stays on another field (a modal's focus trap) never gets the browser insert", () => {
    const el = box('<textarea>Hello</textarea><input id="modal">');
    const modal = document.getElementById("modal");
    modal.focus();
    el.focus = () => {}; // the trap keeps focus on the modal's input
    document.execCommand = insertIntoFocused();
    expect(insertDictatedText(el, "world", { start: 5, end: 5 })).toEqual({ ok: true });
    expect(document.execCommand).not.toHaveBeenCalled();
    expect(modal.value).toBe("");
    expect(el.value).toBe("Hello world");
  });

  it("drops the words when the box left the page or is locked now", () => {
    const el = box("<textarea>Hello</textarea>");
    el.disabled = true;
    expect(insertDictatedText(el, "x", { start: 5, end: 5 })).toEqual({ ok: false, reason: "locked" });
    el.disabled = false;
    el.remove();
    expect(insertDictatedText(el, "x", { start: 5, end: 5 })).toEqual({ ok: false, reason: "gone" });
    expect(el.value).toBe("Hello");
  });
});
