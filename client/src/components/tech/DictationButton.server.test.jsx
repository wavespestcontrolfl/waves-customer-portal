// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import DictationButton from "./DictationButton";
import useDictationPending from "../../hooks/dictationPending";
import { forgetServerDictation } from "../../hooks/serverDictation";

// GATE_SERVER_DICTATION through the shared mic button: the Transcribing state,
// the cross-page "words are on the way" signal, and the browser mic left alone.

class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, opts) { this.mimeType = opts?.mimeType || ""; this.state = "inactive"; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["pcm"], { type: this.mimeType }) });
    this.onstop?.();
  }
}
const browserMic = vi.fn();
class FakeSpeechRecognition { constructor() { browserMic(); this.start = vi.fn(); this.stop = vi.fn(); this.abort = vi.fn(); } }

function SendButton() {
  const pending = useDictationPending();
  return <button type="button" disabled={pending}>Send</button>;
}

beforeEach(() => {
  forgetServerDictation();
  browserMic.mockClear();
  localStorage.setItem("waves_admin_token", "staff-jwt");
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  window.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
  });
  vi.stubGlobal("alert", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  delete window.MediaRecorder;
  delete window.webkitSpeechRecognition;
});

describe("DictationButton with server dictation on", () => {
  it("holds Send from the tap until the words land, shows Transcribing, and never starts the browser mic", async () => {
    let resolveClip;
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      if (String(url).endsWith("/availability")) return { ok: true, json: async () => ({ available: true }) };
      expect(opts.method).toBe("POST");
      return new Promise((r) => { resolveClip = r; });
    }));
    const onAppend = vi.fn();
    render(<><DictationButton onAppend={onAppend} title="Dictate" /><SendButton /></>);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    expect(screen.getByText("Send")).toBeEnabled();

    await act(async () => { fireEvent.click(mic); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop dictation" })).toBeInTheDocument());
    expect(screen.getByText("Send")).toBeDisabled();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop dictation" })); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribing" })).toBeDisabled());
    expect(screen.getByText("Send")).toBeDisabled();

    await act(async () => { resolveClip({ ok: true, json: async () => ({ text: "Gate is on the left." }) }); });
    await waitFor(() => expect(onAppend).toHaveBeenCalledWith("Gate is on the left."));
    await waitFor(() => expect(screen.getByText("Send")).toBeEnabled());
    expect(browserMic).not.toHaveBeenCalled();
  });

  it("a send with no answer asks to resend only for a field that says it takes the words (resendWanted, the IB bar)", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    let posts = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).endsWith("/availability")) return { ok: true, json: async () => ({ available: true }) };
      posts += 1;
      if (posts === 1) throw new TypeError("Load failed");
      return { ok: true, json: async () => ({ text: "Gate is on the left." }) };
    }));
    const onAppend = vi.fn();
    render(<DictationButton onAppend={onAppend} title="Dictate" resendWanted={() => true} />);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => { fireEvent.click(mic); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop dictation" })).toBeInTheDocument());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop dictation" })); });
    await waitFor(() => expect(onAppend).toHaveBeenCalledWith("Gate is on the left."));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(posts).toBe(2);
    expect(browserMic).not.toHaveBeenCalled();
  });

  it("without resendWanted a send with no answer shows the error and asks nothing", async () => {
    // "no" if asked, so a mic that wrongly asks fails here instead of resending forever
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).endsWith("/availability")) return { ok: true, json: async () => ({ available: true }) };
      throw new TypeError("Load failed");
    }));
    const onAppend = vi.fn();
    render(<DictationButton onAppend={onAppend} title="Dictate" />);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => { fireEvent.click(mic); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop dictation" })).toBeInTheDocument());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop dictation" })); });
    await waitFor(() => expect(alert).toHaveBeenCalledWith("Dictation error: The words did not come back."));
    expect(confirm).not.toHaveBeenCalled();
    expect(onAppend).not.toHaveBeenCalled();
    expect(browserMic).not.toHaveBeenCalled();
  });

  it("shows timer, level meter, and Cancel button while recording; Cancel discards without uploading", async () => {
    let posts = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).endsWith("/availability")) return { ok: true, json: async () => ({ available: true }) };
      posts += 1;
      return { ok: true, json: async () => ({ text: "Should not upload" }) };
    }));
    const onAppend = vi.fn();
    render(<DictationButton onAppend={onAppend} title="Dictate" />);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => { fireEvent.click(mic); });
    expect(await screen.findByTestId("dictation-recording-status")).toHaveTextContent("0:00");
    const statusPill = screen.getByTestId("dictation-recording-status");
    const stopBtn = screen.getByRole("button", { name: "Stop dictation" });
    // Status/Cancel pill renders BEFORE the Stop button by default so right-anchored
    // mics keep Stop anchored under the user's thumb instead of sliding Cancel there.
    expect(statusPill.compareDocumentPosition(stopBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" })); });
    expect(posts).toBe(0);
    expect(onAppend).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Stop dictation" })).toBeNull();
  });

  it("gate off: Send is never held and the browser mic is the one that listens", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ available: false }) })));
    render(<><DictationButton onAppend={vi.fn()} title="Dictate" /><SendButton /></>);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await act(async () => { fireEvent.click(mic); });
    expect(browserMic).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Send")).toBeEnabled();
  });

  it("shows Starting… status while the mic is opening and cancels cleanly via × without starting", async () => {
    let resolveStream;
    const stop = vi.fn();
    navigator.mediaDevices.getUserMedia.mockImplementationOnce(() => new Promise((r) => { resolveStream = r; }));
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).endsWith("/availability")) return { ok: true, json: async () => ({ available: true }) };
      throw new Error("should not upload");
    }));
    render(<DictationButton onAppend={vi.fn()} title="Dictate" />);
    const mic = await screen.findByRole("button", { name: "Dictate" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    fireEvent.click(mic);
    expect(await screen.findByTestId("dictation-starting-status")).toHaveTextContent("Starting…");
    expect(screen.getByRole("button", { name: "Starting microphone…" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" }));
    expect(screen.queryByTestId("dictation-starting-status")).toBeNull();
    await act(async () => { resolveStream({ getTracks: () => [{ stop }] }); });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Stop dictation" })).toBeNull();
  });
});
