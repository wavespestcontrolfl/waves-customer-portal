// @vitest-environment jsdom
vi.mock("../components/admin/showAdminDialog", () => ({
  showAdminDialog: async (message, options) => options.cancelLabel === null ? alert(message) : confirm(message),
}));

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import useSpeechDictation from "./useSpeechDictation";
import { CLIP_UPLOAD_TIMEOUT_MS, forgetServerDictation, RESEND_QUESTION, UNSENT_MESSAGE } from "./serverDictation";

// GATE_SERVER_DICTATION: every mic records a clip and the server transcribes it.

class FakeRecorder {
  static instances = [];
  static isTypeSupported(t) { return t === "audio/webm;codecs=opus"; }
  constructor(stream, opts) {
    this.stream = stream; this.mimeType = opts?.mimeType || ""; this.state = "inactive";
    FakeRecorder.instances.push(this);
  }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["pcm"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

class FakeSpeechRecognition {
  static instances = [];
  constructor() {
    this.start = vi.fn();
    this.stop = vi.fn();
    this.abort = vi.fn();
    FakeSpeechRecognition.instances.push(this);
  }
}

const track = { stop: vi.fn() };
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const SERVICE = "22222222-2222-4222-8222-222222222222";

const yes = (body) => ({ ok: true, json: async () => body });

// Routes fetch by URL: availability answers `available`, the clip POST answers `clip`.
function stubServer({ available = true, clip = yes({ text: "Treated the lanai for roaches." }) } = {}) {
  const fn = vi.fn(async (url, opts) => {
    const path = String(url).split("?")[0];
    if (path.endsWith("/tech/dictation/availability")) return typeof available === "function" ? available() : yes({ available });
    if (path.endsWith("/tech/dictation") && opts?.method === "POST") return clip;
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}
const postsTo = (fn) => fn.mock.calls.filter(([url, o]) => String(url).split("?")[0].endsWith("/tech/dictation") && o?.method === "POST");
const callsTo = (fn, suffix) => fn.mock.calls.filter(([url]) => String(url).split("?")[0].endsWith(suffix));
// The hook sends no duration for a clip of 0 ms, and a fast machine can start and stop one in the same millisecond.
const clockMovesOn = () => { const from = Date.now(); return waitFor(() => expect(Date.now()).toBeGreaterThan(from)); };

beforeEach(() => {
  forgetServerDictation();
  localStorage.setItem("waves_admin_token", "staff-jwt");
  FakeRecorder.instances = [];
  FakeSpeechRecognition.instances = [];
  // An iPhone browser: it HAS speech recognition (Apple dictation) and can record.
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  delete window.SpeechRecognition;
  window.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
  });
  vi.stubGlobal("alert", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  delete window.MediaRecorder;
  delete window.webkitSpeechRecognition;
});

describe("useSpeechDictation with server dictation on", () => {
  it("records a clip on a browser that HAS speech recognition and never starts the browser mic", async () => {
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    expect(result.current.supported).toBe(true);

    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    expect(FakeRecorder.instances).toHaveLength(1);
    expect(FakeSpeechRecognition.instances).toHaveLength(0);

    await clockMovesOn();
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(result.current.uploading).toBe(false);
    expect(track.stop).toHaveBeenCalled();

    const [url, opts] = callsTo(fetchMock, "/tech/dictation").find(([, o]) => o?.method === "POST");
    expect(url).toBe("/api/tech/dictation");
    expect(opts.headers.Authorization).toBe("Bearer staff-jwt");
    expect(opts.body.get("audio").name).toBe("dictation.webm");
    expect(opts.body.get("duration_seconds")).toMatch(/^\d+$/);
    expect(FakeSpeechRecognition.instances).toHaveLength(0);
    expect(alert).not.toHaveBeenCalled();
  });

  it("sends ids only, in the query (the server checks them before it reads the clip), never words", async () => {
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(vi.fn(), { dictationContext: { customerId: CUSTOMER, serviceId: SERVICE } }));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await clockMovesOn();
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
    const [url, opts] = postsTo(fetchMock)[0];
    const query = new URL(url, "http://x").searchParams;
    expect([...query.keys()].sort()).toEqual(["customer_id", "service_id"]);
    expect(query.get("customer_id")).toBe(CUSTOMER);
    expect(query.get("service_id")).toBe(SERVICE);
    expect([...opts.body.keys()].sort()).toEqual(["audio", "duration_seconds"]);
  });

  it("hands the server's dictated-amount notes to the caller beside the words", async () => {
    const money = { changes: [], ambiguous: [{ heard: "6133", candidates: ["$61.33", "$6,133"] }] };
    stubServer({ clip: yes({ text: "charge 6133 a month", money }) });
    const onTranscript = vi.fn();
    const { result } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("charge 6133 a month", { money }));
  });

  it("a visit id given for the older upload path is also the visit context", async () => {
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(vi.fn(), { uploadServiceId: SERVICE }));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
    expect(new URL(postsTo(fetchMock)[0][0], "http://x").searchParams.get("service_id")).toBe(SERVICE);
    // the per-visit availability route is not asked when the server transcribes every mic
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/tech/services/"))).toBe(false);
  });

  it("asks the server once per session, however many mics mount", async () => {
    const fetchMock = stubServer();
    const a = renderHook(() => useSpeechDictation(vi.fn()));
    const b = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(a.result.current.mode).toBe("upload"));
    await waitFor(() => expect(b.result.current.mode).toBe("upload"));
    const c = renderHook(() => useSpeechDictation(vi.fn()));
    // a mic mounting after the answer needs no request and starts in upload mode
    expect(c.result.current.mode).toBe("upload");
    expect(callsTo(fetchMock, "/tech/dictation/availability")).toHaveLength(1);
  });

  it("drops a transcript that arrives after the mic moved to another customer", async () => {
    const onTranscript = vi.fn();
    let resolveClip;
    const clip = new Promise((r) => { resolveClip = r; });
    stubServer({ clip });
    const { result, rerender } = renderHook(({ customerId }) => useSpeechDictation(onTranscript, { dictationContext: { customerId } }), { initialProps: { customerId: CUSTOMER } });
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.uploading).toBe(true));
    rerender({ customerId: "33333333-3333-4333-8333-333333333333" });
    await act(async () => { resolveClip(yes({ text: "Words for the first customer." })); });
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("a target change mid-RECORDING: the clip is sent for the customer it was started on and its words are dropped, never put into the new field", async () => {
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    const B = "33333333-3333-4333-8333-333333333333";
    const { result, rerender } = renderHook(({ customerId }) => useSpeechDictation(onTranscript, { dictationContext: { customerId } }), { initialProps: { customerId: CUSTOMER } });
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    rerender({ customerId: B });
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
    expect(new URL(postsTo(fetchMock)[0][0], "http://x").searchParams.get("customer_id")).toBe(CUSTOMER);
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(onTranscript).not.toHaveBeenCalled();
    // and a recording started on B afterwards lands on B
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(new URL(postsTo(fetchMock)[1][0], "http://x").searchParams.get("customer_id")).toBe(B);
  });

  it("one microphone at a time: starting a second mic stops the first and hands over its clip", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const fetchMock = stubServer();
    const a = renderHook(() => useSpeechDictation(first));
    const b = renderHook(() => useSpeechDictation(second));
    await waitFor(() => expect(a.result.current.mode).toBe("upload"));
    await waitFor(() => expect(b.result.current.mode).toBe("upload"));
    await act(async () => { a.result.current.toggle(); });
    await waitFor(() => expect(a.result.current.listening).toBe(true));
    await act(async () => { b.result.current.toggle(); });
    await waitFor(() => expect(b.result.current.listening).toBe(true));
    // the first mic's recording ended and was sent; only the second still records
    expect(a.result.current.listening).toBe(false);
    await waitFor(() => expect(first).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(postsTo(fetchMock)).toHaveLength(1);
    expect(FakeRecorder.instances.filter((r) => r.state === "recording")).toHaveLength(1);
    await act(async () => { b.result.current.toggle(); });
    await waitFor(() => expect(second).toHaveBeenCalled());
  });

  it("a mic still waiting for the permission prompt when another mic takes over never starts recording", async () => {
    stubServer();
    let resolveStream;
    navigator.mediaDevices.getUserMedia.mockImplementationOnce(() => new Promise((r) => { resolveStream = r; }));
    const a = renderHook(() => useSpeechDictation(vi.fn()));
    const b = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(a.result.current.mode).toBe("upload"));
    await waitFor(() => expect(b.result.current.mode).toBe("upload"));
    act(() => { a.result.current.toggle(); });
    await act(async () => { b.result.current.toggle(); });
    await waitFor(() => expect(b.result.current.listening).toBe(true));
    await act(async () => { resolveStream({ getTracks: () => [track] }); });
    await waitFor(() => expect(a.result.current.starting).toBe(false));
    expect(a.result.current.listening).toBe(false);
    expect(FakeRecorder.instances).toHaveLength(1);
  });

  it("cancel() while the permission prompt is open: the mic never starts recording (a hidden tab stays silent)", async () => {
    stubServer();
    let resolveStream;
    const stop = vi.fn();
    navigator.mediaDevices.getUserMedia.mockImplementationOnce(() => new Promise((r) => { resolveStream = r; }));
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    act(() => { result.current.toggle(); });
    await waitFor(() => expect(result.current.starting).toBe(true));
    act(() => { result.current.cancel(); });
    await act(async () => { resolveStream({ getTracks: () => [{ stop }] }); });
    await waitFor(() => expect(result.current.starting).toBe(false));
    expect(result.current.listening).toBe(false);
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(stop).toHaveBeenCalled();
  });

  it("a recording ends when the page is hidden and the clip is still transcribed", async () => {
    const onTranscript = vi.fn();
    stubServer();
    const { result } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    const original = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(result.current.listening).toBe(false);
    delete document.visibilityState;
    if (original) Object.defineProperty(Document.prototype, "visibilityState", original);
  });

  it("a refusal is shown, the notes stay untouched, and a 404 (gate went off) returns the mic to the browser", async () => {
    const onTranscript = vi.fn();
    stubServer({ clip: { ok: false, status: 404, json: async () => ({ error: "Server dictation is not available" }) } });
    const { result } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: Server dictation is not available"));
    expect(onTranscript).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.mode).toBe("speech"));
  });

  // Owner 2026-11-06 10:49: the server got the request headers and no audio, and the IB mic showed "Load failed".
  // The recording is kept and the person is asked; it is never sent again on its own (a lost answer was already paid).
  const failFirstPost = (fetchMock, failure) => {
    const answer = fetchMock.getMockImplementation();
    let posts = 0;
    fetchMock.mockImplementation(async (url, opts) => {
      if (opts?.method === "POST" && ++posts === 1) return failure();
      return answer(url, opts);
    });
  };
  // By default the mic's field can always take the words, so it asks the resend question.
  const recordAndStop = async (onTranscript, options = { resendWanted: () => true }) => {
    const { result } = renderHook(() => useSpeechDictation(onTranscript, options));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    return result;
  };

  it("a send with no answer (iOS 'Load failed') asks to send the same recording again; yes sends it and the words land", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => { throw new TypeError("Load failed"); });
    await recordAndStop(onTranscript);
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(confirm).toHaveBeenCalledWith("The words did not come back. Send the recording again?");
    const [first, second] = postsTo(fetchMock).map(([, o]) => o.body.get("audio"));
    expect(second.size).toBe(first.size);
    expect(postsTo(fetchMock)).toHaveLength(2);
    expect(onTranscript).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("a 2xx answer cut off before its words is not read as silence: it asks the same way", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => ({ ok: true, status: 200, json: async () => { throw new TypeError("Load failed"); } }));
    await recordAndStop(onTranscript);
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(postsTo(fetchMock)).toHaveLength(2);
    expect(alert).not.toHaveBeenCalled();
  });

  it("a mic without resendWanted (no check of its field's limits) shows the error and asks nothing", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => { throw new TypeError("Load failed"); });
    await recordAndStop(onTranscript, {});
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: The words did not come back."));
    expect(confirm).not.toHaveBeenCalled();
    expect(postsTo(fetchMock)).toHaveLength(1);
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("no to the question: no second send, no words and no error box", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => { throw new TypeError("Load failed"); });
    const result = await recordAndStop(onTranscript);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(postsTo(fetchMock)).toHaveLength(1);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("a page hidden when the send fails is asked only once it is visible again, so the recording is not lost", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    try {
      failFirstPost(fetchMock, () => { visibility = "hidden"; throw new TypeError("Load failed"); });
      const result = await recordAndStop(onTranscript);
      await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(confirm).not.toHaveBeenCalled();
      // `uploading` holds while the question waits: callers lock their field on it (the SMS
      // composer refuses every recipient change while it is true), so the words keep their draft.
      expect(result.current.uploading).toBe(true);
      visibility = "visible";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("Treated the lanai for roaches."));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(postsTo(fetchMock)).toHaveLength(2);
      await waitFor(() => expect(result.current.uploading).toBe(false));
    } finally {
      delete document.visibilityState;
    }
  });

  it("a mic unmounted while the question waits for the page lets the recording go at once", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const fetchMock = stubServer();
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const removed = vi.spyOn(document, "removeEventListener");
    try {
      failFirstPost(fetchMock, () => { visibility = "hidden"; throw new TypeError("Load failed"); });
      const { result, unmount } = renderHook(() => useSpeechDictation(vi.fn(), { resendWanted: () => true }));
      await waitFor(() => expect(result.current.mode).toBe("upload"));
      await act(async () => { result.current.toggle(); });
      await waitFor(() => expect(result.current.listening).toBe(true));
      await act(async () => { result.current.toggle(); });
      await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      removed.mockClear();
      unmount();
      // the wait's listener comes off with the unmount, not when the page comes back
      await waitFor(() => expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function)));
      visibility = "visible";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(confirm).not.toHaveBeenCalled();
      expect(postsTo(fetchMock)).toHaveLength(1);
      expect(alert).not.toHaveBeenCalled();
    } finally {
      removed.mockRestore();
      delete document.visibilityState;
    }
  });

  it("the login changed before the question: no resend with the new login, the error is shown", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => { localStorage.setItem("waves_admin_token", "other-staff-jwt"); throw new TypeError("Load failed"); });
    await recordAndStop(vi.fn());
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: The words did not come back."));
    expect(confirm).not.toHaveBeenCalled();
    expect(postsTo(fetchMock)).toHaveLength(1);
  });

  it("the login changed while the question was open: yes sends nothing with the new login", async () => {
    const confirm = vi.fn(() => { localStorage.setItem("waves_admin_token", "other-staff-jwt"); return true; });
    vi.stubGlobal("confirm", confirm);
    const fetchMock = stubServer();
    failFirstPost(fetchMock, () => { throw new TypeError("Load failed"); });
    await recordAndStop(vi.fn());
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: The words did not come back."));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(postsTo(fetchMock)).toHaveLength(1);
  });

  it("the login changed while recording: the clip is not sent with the new login and no words land", async () => {
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    localStorage.setItem("waves_admin_token", "other-staff-jwt");
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(false));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(postsTo(fetchMock)).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(result.current.uploading).toBe(false);
  });

  it("the login changed while a send was in flight: its words are not put in the box", async () => {
    const onTranscript = vi.fn();
    const fetchMock = stubServer();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, opts) => {
      if (opts?.method === "POST") localStorage.setItem("waves_admin_token", "other-staff-jwt");
      return answer(url, opts);
    });
    const result = await recordAndStop(onTranscript);
    await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));
    await waitFor(() => expect(result.current.uploading).toBe(false));
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("a refusal (the server answered) is shown and never offers a resend", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    stubServer({ clip: { ok: false, status: 502, json: async () => ({ error: "Transcription unavailable. Type instead." }) } });
    await recordAndStop(vi.fn());
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: Transcription unavailable. Type instead."));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a speech session started before the server answered is stopped by its own tap", async () => {
    let answer;
    stubServer({ available: () => new Promise((r) => { answer = r; }) });
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    expect(result.current.mode).toBe("speech");
    act(() => { result.current.toggle(); });
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    await act(async () => { answer(yes({ available: true })); });
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    act(() => { result.current.toggle(); });
    expect(FakeSpeechRecognition.instances[0].stop).toHaveBeenCalledTimes(1);
    expect(FakeRecorder.instances).toHaveLength(0);
  });
});

describe("useSpeechDictation with server dictation off", () => {
  it("gate off: the browser's speech recognition runs exactly as before and no clip is ever posted", async () => {
    const fetchMock = stubServer({ available: false });
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(callsTo(fetchMock, "/tech/dictation/availability")).toHaveLength(1));
    expect(result.current.mode).toBe("speech");
    act(() => { result.current.toggle(); });
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(postsTo(fetchMock)).toHaveLength(0);
  });

  it("an availability request that fails (offline, 500, 401) leaves the browser mic and is asked again next time", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", fetchMock);
    const first = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(first.result.current.mode).toBe("speech");
    await act(async () => { await Promise.resolve(); });
    renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("a browser that cannot record never asks the server and keeps the speech path", async () => {
    delete window.MediaRecorder;
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.mode).toBe("speech");
  });

  it("no login token: no request and the speech path", async () => {
    localStorage.clear();
    const fetchMock = stubServer();
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.mode).toBe("speech");
  });

  it("clip mode (Fast Complete voice fill) never asks the server about dictation", async () => {
    const fetchMock = stubServer();
    const clipHandler = vi.fn(async () => {});
    const { result } = renderHook(() => useSpeechDictation(null, { clipHandler }));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.mode).toBe("upload");
  });

  it("aborts a hung clip upload on timeout, maps it to unsentError, and prompts resend when resendWanted holds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmMock);
    let postCount = 0;
    const postSignals = [];
    const fetchMock = vi.fn((url, opts) => {
      const path = String(url).split("?")[0];
      if (path.endsWith("/tech/dictation/availability")) return Promise.resolve(yes({ available: true }));
      if (path.endsWith("/tech/dictation") && opts?.method === "POST") {
        postCount += 1;
        postSignals.push(opts.signal);
        if (postCount === 1) {
          return new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return Promise.resolve(yes({ text: "Recovered after timeout." }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const onTranscript = vi.fn();
    const { result } = renderHook(() => useSpeechDictation(onTranscript, { resendWanted: () => true }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.mode).toBe("upload");

    await act(async () => { result.current.toggle(); await Promise.resolve(); });
    expect(result.current.listening).toBe(true);
    await act(async () => { result.current.toggle(); await Promise.resolve(); });
    expect(postCount).toBe(1);
    expect(postSignals[0].aborted).toBe(false);

    // Advance past CLIP_UPLOAD_TIMEOUT_MS -> fetch aborts, maps to unsentError, prompts confirm, resends.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLIP_UPLOAD_TIMEOUT_MS + 10);
    });
    expect(postSignals[0].aborted).toBe(true);
    expect(confirmMock).toHaveBeenCalledWith(RESEND_QUESTION);
    expect(postCount).toBe(2);
    expect(onTranscript).toHaveBeenCalledWith("Recovered after timeout.");
    expect(alert).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("aborts an in-flight clip upload when the hook unmounts without alerting", async () => {
    let uploadSignal = null;
    const fetchMock = vi.fn((url, opts) => {
      const path = String(url).split("?")[0];
      if (path.endsWith("/tech/dictation/availability")) return Promise.resolve(yes({ available: true }));
      if (path.endsWith("/tech/dictation") && opts?.method === "POST") {
        uploadSignal = opts.signal;
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const onTranscript = vi.fn();
    const { result, unmount } = renderHook(() => useSpeechDictation(onTranscript));
    await waitFor(() => expect(result.current.mode).toBe("upload"));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(uploadSignal).not.toBeNull());
    expect(uploadSignal.aborted).toBe(false);

    unmount();
    await act(async () => { await Promise.resolve(); });
    expect(uploadSignal.aborted).toBe(true);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(UNSENT_MESSAGE).toBeTruthy();
  });

  it("silent WavesAdmin/1.10 native bridge never blocks phone mic tap on a 6-second glasses timeout", async () => {
    const posted = [];
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          // Simulates WavesAdmin/1.10 where glassesStatus is silently ignored (default: break).
          postMessage: (msg) => { posted.push(msg); },
        },
      },
    };
    try {
      stubServer();
      const { result } = renderHook(() => useSpeechDictation(vi.fn()));
      await waitFor(() => expect(result.current.mode).toBe("upload"));

      const t0 = Date.now();
      await act(async () => { result.current.toggle(); });
      await waitFor(() => expect(result.current.listening).toBe(true));
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
      expect(posted.some((m) => m.type === "glassesStatus")).toBe(false);
    } finally {
      delete window.webkit;
    }
  });

  it("cancel() while starting clears starting immediately and stops any late stream without leaving a live recorder", async () => {
    stubServer();
    let resolveStream;
    const stop = vi.fn();
    navigator.mediaDevices.getUserMedia.mockImplementationOnce(() => new Promise((r) => { resolveStream = r; }));
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(result.current.mode).toBe("upload"));

    act(() => { result.current.toggle(); });
    await waitFor(() => expect(result.current.starting).toBe(true));
    act(() => { result.current.cancel(); });
    expect(result.current.starting).toBe(false);

    await act(async () => { resolveStream({ getTracks: () => [{ stop }] }); });
    expect(result.current.listening).toBe(false);
    expect(FakeRecorder.instances).toHaveLength(0);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("sends privacy-safe numeric capture telemetry headers without adding FormData keys or device labels", async () => {
    const fetchMock = stubServer();
    const audioTrack = {
      stop: vi.fn(),
      label: "Adam's iPhone Built-in Mic",
      getSettings: () => ({ sampleRate: 48000, echoCancellation: true, noiseSuppression: true, autoGainControl: false }),
    };
    navigator.mediaDevices.getUserMedia.mockResolvedValueOnce({
      getTracks: () => [audioTrack],
      getAudioTracks: () => [audioTrack],
    });
    const { result } = renderHook(() => useSpeechDictation(vi.fn()));
    await waitFor(() => expect(result.current.mode).toBe("upload"));

    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await clockMovesOn();
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(postsTo(fetchMock)).toHaveLength(1));

    const [, opts] = postsTo(fetchMock)[0];
    expect([...opts.body.keys()].sort()).toEqual(["audio", "duration_seconds"]);
    expect(opts.headers["X-Dictation-Tap-Start-Ms"]).toMatch(/^\d+$/);
    expect(opts.headers["X-Dictation-Sample-Rate"]).toBe("48000");
    expect(opts.headers["X-Dictation-Audio-Ec"]).toBe("1");
    expect(opts.headers["X-Dictation-Audio-Ns"]).toBe("1");
    expect(opts.headers["X-Dictation-Audio-Agc"]).toBe("0");
    expect(opts.headers["X-Dictation-Audio-Route"]).toBe("builtin");
    expect(JSON.stringify(opts.headers)).not.toMatch(/iPhone|Adam/);
  });

  it("surfaces inline empty-transcript and mic-unavailable feedback when inlineRetry is enabled instead of silent swallow or alert", async () => {
    stubServer({ clip: yes({ text: "" }) });
    const onTranscript = vi.fn();
    const { result } = renderHook(() => useSpeechDictation(onTranscript, { inlineRetry: true }));
    await waitFor(() => expect(result.current.mode).toBe("upload"));

    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.listening).toBe(true));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.failedClip).toEqual({
      message: "No speech heard. Tap the mic and try again.",
      retryable: false,
      kind: "empty",
    }));
    expect(onTranscript).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();

    // Mic unavailable with inlineRetry shows inline feedback without calling alert().
    navigator.mediaDevices.getUserMedia.mockRejectedValueOnce(Object.assign(new Error("permission denied"), { name: "NotAllowedError" }));
    await act(async () => { result.current.toggle(); });
    await waitFor(() => expect(result.current.failedClip).toEqual({
      message: "Microphone unavailable: permission denied",
      retryable: false,
      kind: "mic",
    }));
    expect(alert).not.toHaveBeenCalled();
  });
});
