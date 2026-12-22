// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, cleanup, fireEvent, screen } from "@testing-library/react";
import DictationButton from "./DictationButton";

class FakeSpeechRecognition {
  static instances = [];
  constructor() {
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.start = vi.fn();
    this.stop = vi.fn();
    this.abort = vi.fn();
    FakeSpeechRecognition.instances.push(this);
  }
}

beforeEach(() => {
  FakeSpeechRecognition.instances = [];
  delete window.SpeechRecognition;
  delete window.webkitSpeechRecognition;
  vi.stubGlobal("alert", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.webkitSpeechRecognition;
});

describe("DictationButton", () => {
  it("renders nothing without SpeechRecognition support", () => {
    const { container } = render(<DictationButton onAppend={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("starts listening on click, restarts on an unrequested onend, and stops on the second click", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const onAppend = vi.fn();
    render(<DictationButton onAppend={onAppend} title="Dictate" />);

    const button = screen.getByRole("button", { name: "Dictate" });
    expect(button).toHaveClass("ui-mic");
    expect(button.style.getPropertyValue("--mic-size")).toBe("44px");
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    fireEvent.click(button);

    const instance = FakeSpeechRecognition.instances[0];
    expect(instance.start).toHaveBeenCalledTimes(1);
    const finishButton = screen.getByRole("button", { name: "Finish dictation" });
    expect(finishButton).toHaveClass("ui-talk-bar__finish");
    expect(screen.getByTestId("dictation-recording-status")).toBeInTheDocument();

    // The browser ends the session on its own after a pause — it must restart.
    act(() => instance.onend());
    expect(instance.start).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Finish dictation" })).toBeInTheDocument();

    // Tapping Finish stops it for good.
    fireEvent.click(screen.getByRole("button", { name: "Finish dictation" }));
    expect(instance.stop).toHaveBeenCalledTimes(1);
    act(() => instance.onend());
    expect(instance.start).toHaveBeenCalledTimes(2); // no further restart
    expect(screen.getByRole("button", { name: "Dictate" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
  it("ends an active session when the consumer disables the button (no tap can stop it then)", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const { rerender } = render(<DictationButton onAppend={vi.fn()} />);
    act(() => fireEvent.click(screen.getByRole("button")));
    const instance = FakeSpeechRecognition.instances[0];
    expect(screen.getByRole("button", { name: "Finish dictation" })).toBeInTheDocument();

    const onAppendWhileBusy = vi.fn();
    rerender(<DictationButton onAppend={onAppendWhileBusy} disabled />);
    expect(instance.stop).toHaveBeenCalledTimes(1);
    // A result still in flight when the mic went busy never lands.
    act(() => instance.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "late" }, length: 1 }] }));
    expect(onAppendWhileBusy).not.toHaveBeenCalled();

    act(() => instance.onend()); // the browser's onend after stop()
    expect(instance.start).toHaveBeenCalledTimes(1); // no restart
    expect(screen.getByRole("button", { name: "Dictate" })).toHaveAttribute("aria-pressed", "false");
  });

  it("stops SpeechRecognition and drops in-flight results on Escape or Cancel click", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const onAppend = vi.fn();
    render(<DictationButton onAppend={onAppend} title="Dictate" />);

    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    const first = FakeSpeechRecognition.instances[0];
    fireEvent.keyDown(window, { key: "Escape" });
    expect(first.stop).toHaveBeenCalledTimes(1);
    act(() => first.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "cancelled" }, length: 1 }] }));
    expect(onAppend).not.toHaveBeenCalled();
    act(() => first.onend());

    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    const second = FakeSpeechRecognition.instances[1];
    fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" }));
    expect(second.stop).toHaveBeenCalled();
    act(() => second.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: "cancelled click" }, length: 1 }] }));
    act(() => second.onend());
    expect(onAppend).not.toHaveBeenCalled();
  });

  it("puts the recording bar in the field's own area, so it scrolls with the field", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
      if (this.tagName === "TEXTAREA") return { top: 200, left: 300, right: 660, bottom: 260, width: 360, height: 60 };
      return { top: 150, left: 280, right: 700, bottom: 400, width: 420, height: 250 };
    });
    try {
      render(<div data-testid="area"><textarea aria-label="Ask Waves" /><DictationButton onAppend={vi.fn()} title="Dictate" /></div>);
      fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
      const bar = screen.getByTestId("dictation-recording-status").parentElement;
      expect(bar).toHaveClass("absolute");
      expect(bar.parentElement).toBe(screen.getByTestId("area"));
      expect(parseFloat(bar.style.top)).toBe(53); // 203 in the window, 150 where the area starts
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("floats over the page when something outside covers the field, such as the phone's tab bar", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ top: 200, left: 300, right: 660, bottom: 260, width: 360, height: 60 }));
    document.elementsFromPoint = () => [screen.getByTestId("tabs")];
    try {
      render(<><div><textarea aria-label="Ask Waves" /><DictationButton onAppend={vi.fn()} title="Dictate" /></div><nav data-testid="tabs" style={{ position: "fixed" }} /></>);
      fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
      const bar = screen.getByTestId("dictation-recording-status").parentElement;
      expect(bar).toHaveClass("fixed");
      expect(bar.parentElement).toBe(document.body);
    } finally {
      delete document.elementsFromPoint;
      rectSpy.mockRestore();
    }
  });

  it("floats over the page when the field is off screen, compensating inside a transformed dialog host", () => {
    window.webkitSpeechRecognition = FakeSpeechRecognition;
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
      if (this.tagName === "TEXTAREA") return { top: 2000, left: 300, right: 660, bottom: 2060, width: 360, height: 60, x: 300, y: 2000, toJSON() {} };
      if (this.getAttribute?.("data-focused-box-mic") === "true" && this.classList.contains("fixed")) {
        const left = parseFloat(this.style.left) || 0;
        const top = parseFloat(this.style.top) || 0;
        // Simulate a transformed dialog whose containing block shifts fixed children by (+120, +80).
        return { top: top + 80, left: left + 120, right: left + 480, bottom: top + 134, width: 360, height: 54, x: left + 120, y: top + 80, toJSON() {} };
      }
      return { top: 210, left: 616, right: 656, bottom: 250, width: 40, height: 40, x: 616, y: 210, toJSON() {} };
    });
    try {
      render(
        <div role="dialog" aria-modal="true">
          <textarea aria-label="Ask Waves" />
          <DictationButton onAppend={vi.fn()} title="Dictate" />
        </div>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
      const portal = screen.getByTestId("dictation-recording-status").parentElement;
      expect(parseFloat(portal.style.left)).toBe(180); // 300 viewport target - 120 host transform offset
      expect(parseFloat(portal.style.top)).toBe(626); // 706, the lowest spot on a 768 screen - 80 host transform offset
    } finally {
      rectSpy.mockRestore();
    }
  });
});

// No SpeechRecognition: the hook records a clip for server transcription,
// and the caller is told when a save must wait for it.
describe("DictationButton recorded-clip pending", () => {
  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "tech-jwt");
    window.MediaRecorder = class {
      static isTypeSupported() { return false; }
      start() {}
      stop() {}
    };
    // The permission prompt stays open: getUserMedia never settles.
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(() => new Promise(() => {})) },
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ available: true }) })));
  });

  afterEach(() => {
    localStorage.clear();
    delete window.MediaRecorder;
    delete navigator.mediaDevices;
  });

  it("is pending from the tap, while the mic is still starting, and not once the mic is gone", async () => {
    const onPendingChange = vi.fn();
    const { unmount } = render(
      <DictationButton onAppend={vi.fn()} title="Dictate" uploadServiceId="svc-1" onPendingChange={onPendingChange} />,
    );
    const mic = await screen.findByRole("button", { name: "Dictate" });
    expect(onPendingChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(mic);
    expect(onPendingChange).toHaveBeenLastCalledWith(true);

    // Unmounting abandons the clip, so a caller holding its own buttons on
    // this flag is released.
    unmount();
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  });
});
