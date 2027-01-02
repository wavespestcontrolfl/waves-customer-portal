// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EDIT_DISTANCE_CHAR_CAP,
  boundedEditDistance,
  createDictationOutcomeTracker,
  normalizeDictationText,
  useDictationOutcome,
} from "./dictationOutcome";

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("boundedEditDistance", () => {
  it("normalizes whitespace before measuring edit distance", () => {
    expect(normalizeDictationText("  Hi   there \n\n friend  ")).toBe("Hi there friend");
    expect(boundedEditDistance("Hi  there", "Hi there")).toBe(0);
    expect(boundedEditDistance("Treated front yard.", "Treated back yard.")).toBe(5);
  });

  it("returns null once either normalized string exceeds the character cap", () => {
    const big = "a".repeat(EDIT_DISTANCE_CHAR_CAP + 1);
    expect(boundedEditDistance(big, "short")).toBeNull();
    expect(boundedEditDistance("short", big)).toBeNull();
    expect(boundedEditDistance(big, big)).toBe(0);
  });
});

describe("createDictationOutcomeTracker", () => {
  it("emits zero events when no dictation clip occurred", () => {
    const send = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: "sms", send });
    tracker.onMachineWrite("hello", "hello world", "machine");
    expect(tracker.close("submitted", "hello world")).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("excludes machine writes (clip insert, Tidy, Use raw, Undo, quick-fix) while measuring human edits accurately", () => {
    let clock = 1000;
    const send = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: "sms", send, now: () => clock });

    // Pre-existing typed greeting, then clip 1 inserts dictated text.
    tracker.onDictationInsert("Hi Sara,", "Hi Sara, um we will be there at two", 26);
    expect(tracker.isActive()).toBe(true);

    // 1-tap Tidy replaces filler — machine write must NOT inflate editDistance.
    clock = 2500;
    tracker.onMachineWrite("Hi Sara, um we will be there at two", "Hi Sara, we will be there at 2:00 PM.", "tidy");

    // Human edits "2:00" -> "3:00" (distance = 1), then dictates clip 2.
    clock = 4000;
    tracker.onDictationInsert(
      "Hi Sara, we will be there at 3:00 PM.",
      "Hi Sara, we will be there at 3:00 PM. See you then.",
      13,
    );
    tracker.onRetry();

    // Human changes final punctuation "." -> "!" (distance = 1).
    clock = 6200;
    expect(tracker.close("submitted", "Hi Sara, we will be there at 3:00 PM. See you then!")).toBe(true);

    // Strictly idempotent: a second close (e.g. unmount after submit) sends nothing.
    expect(tracker.close("discarded", "")).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);

    const payload = send.mock.calls[0][0];
    expect(Object.keys(payload).sort()).toEqual([
      "action",
      "clips",
      "dictatedChars",
      "editDistance",
      "finalChars",
      "msToSubmit",
      "rawCount",
      "retryCount",
      "surface",
      "tidyCount",
      "undoCount",
    ]);
    expect(payload).toEqual({
      surface: "sms",
      action: "submitted",
      clips: 2,
      dictatedChars: 39,
      finalChars: 51,
      editDistance: 2,
      tidyCount: 1,
      undoCount: 0,
      rawCount: 0,
      retryCount: 1,
      msToSubmit: 5200,
    });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("tracks undo/raw counts, supports a fresh session after submit, and sends null editDistance past the cap", () => {
    const send = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: "visit_note", send, now: () => 5000 });

    tracker.onDictationInsert("", "Treated yard.", 13);
    tracker.onMachineWrite("Treated yard.", "treated yard", "raw");
    tracker.onMachineWrite("treated yard", "", "undo");
    tracker.close("discarded", "");
    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      surface: "visit_note",
      action: "discarded",
      rawCount: 1,
      undoCount: 1,
      editDistance: 0,
    }));

    const huge = "x".repeat(EDIT_DISTANCE_CHAR_CAP + 50);
    tracker.onDictationInsert("", "Short clip.", 11);
    tracker.close("submitted", huge);
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      action: "submitted",
      clips: 1,
      editDistance: null,
      finalChars: huge.length,
    }));
  });
});

describe("the request on the network", () => {
  it("is one outcome post that carries no dictated or edited wording", () => {
    localStorage.setItem("waves_admin_token", "tok");
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createDictationOutcomeTracker({ surface: "sms" });
    tracker.onDictationInsert("", "Treated the lanai.", 18);
    tracker.close("submitted", "Treated the garage.");
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/tech\/dictation\/outcome$/);
    expect(fetchMock.mock.calls[0][1].body).not.toMatch(/lanai|garage/i);
  });
});

describe("useDictationOutcome", () => {
  it("preserves text supplied via setLatestText when the text option is omitted and submitted turns true", () => {
    const send = vi.fn();
    const { result, rerender } = renderHook(
      ({ submitted }) => useDictationOutcome("visit_note", { key: "svc-1", submitted, send }),
      { initialProps: { submitted: false } },
    );

    act(() => {
      result.current.onDictationInsert("", "Treated yard.", 13);
      result.current.setLatestText("Treated yard.");
    });

    rerender({ submitted: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      surface: "visit_note",
      action: "submitted",
      clips: 1,
      dictatedChars: 13,
      finalChars: 13,
      editDistance: 0,
    }));
  });

  it("closes the outgoing draft with its own final text when key and text change together on thread switch", () => {
    const send = vi.fn();
    const { result, rerender } = renderHook(
      ({ key, text }) => useDictationOutcome("sms", { key, text, send }),
      { initialProps: { key: "cust-1|+19415550100", text: "" } },
    );

    act(() => {
      result.current.onDictationInsert("", "See you at 2 PM.", 16);
    });
    rerender({ key: "cust-1|+19415550100", text: "See you at 2 PM." });

    // Switch to another thread with a completely different existing draft.
    rerender({ key: "cust-2|+19415550200", text: "Completely different draft for thread 2" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      surface: "sms",
      action: "discarded",
      clips: 1,
      dictatedChars: 16,
      finalChars: 16,
      editDistance: 0,
    }));
  });

  it("counts retries that happen before the first dictated clip succeeds", () => {
    const send = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: "sms", send, now: () => 2000 });
    tracker.onRetry();
    tracker.onDictationInsert("", "Recovered clip.", 15);
    tracker.close("submitted", "Recovered clip.");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      clips: 1,
      retryCount: 1,
      editDistance: 0,
    }));
  });
});
