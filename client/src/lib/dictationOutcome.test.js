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

describe("7-day pilot wording", () => {
  const CLIP_A = "11111111-1111-4111-8111-111111111111";
  const CLIP_B = "22222222-2222-4222-8222-222222222222";

  it("sends no wording when no clip carried a pilotClipId", () => {
    localStorage.setItem("waves_admin_token", "tok");
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createDictationOutcomeTracker({ surface: "sms" });
    tracker.onDictationInsert("", "Treated the lanai.", 18);
    tracker.close("submitted", "Treated the garage.");
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/tech\/dictation\/outcome$/);
    expect(fetchMock.mock.calls[0][1].body).not.toMatch(/lanai|garage|pilot/i);
  });

  it("sends only human edits for pilot clips and leaves the outcome payload without wording", () => {
    const send = vi.fn();
    const sendPilot = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: "visit_note", send, sendPilot, now: () => 1000 });
    tracker.onDictationInsert("", "um treated the lanai", 20, CLIP_A);
    tracker.onMachineWrite("um treated the lanai", "Treated the lanai.", "tidy");
    tracker.onDictationInsert("Treated the garage.", "Treated the garage. Used Talstar.", 13, CLIP_B);
    tracker.close("submitted", "Treated the garage. Used Talak.");

    expect(sendPilot).toHaveBeenCalledTimes(1);
    expect(sendPilot.mock.calls[0][0]).toEqual({
      clipIds: [CLIP_A, CLIP_B],
      surface: "visit_note",
      action: "submitted",
      editPairs: [
        { before: "Treated the lanai.", after: "Treated the garage." },
        { before: "Treated the garage. Used Talstar.", after: "Treated the garage. Used Talak." },
      ],
      finalText: "Treated the garage. Used Talak.",
      editDistance: expect.any(Number),
      tidyCount: 1,
      undoCount: 0,
      rawCount: 0,
      retryCount: 0,
      clips: 2,
    });
    const outcome = send.mock.calls[0][0];
    expect(Object.keys(outcome)).toHaveLength(11);
    expect(JSON.stringify(outcome)).not.toMatch(/lanai|garage|clipIds|editPairs/);
  });

  it("drops the wording when the draft is closed under a different login", () => {
    const token = (id) => `h.${btoa(JSON.stringify({ technicianId: id, role: "admin" }))}.s`;
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem("waves_admin_token", token("staff-1"));
    const tracker = createDictationOutcomeTracker({ surface: "sms", send: vi.fn() });
    tracker.onDictationInsert("", "See you at two.", 15, CLIP_A);
    localStorage.setItem("waves_admin_token", token("staff-2"));
    tracker.close("discarded", "See you at two.");
    vi.unstubAllGlobals();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to the admin pilot endpoint and never throws when the request fails", () => {
    localStorage.setItem("waves_admin_token", "tok");
    const fetchMock = vi.fn(() => { throw new Error("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const tracker = createDictationOutcomeTracker({ surface: "sms", send: vi.fn() });
    tracker.onDictationInsert("", "See you at two.", 15, CLIP_A);
    expect(tracker.close("submitted", "See you at two.")).toBe(true);
    vi.unstubAllGlobals();
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/admin\/mic-test\/pilot-edits$/);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ clipIds: [CLIP_A], editPairs: [], finalText: "See you at two." });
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
