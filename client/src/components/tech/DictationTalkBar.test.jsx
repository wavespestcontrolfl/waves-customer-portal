// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DictationTalkBar, { talkBarPhase } from "./DictationTalkBar";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DictationTalkBar", () => {
  it("resolves phase priority cleanly (uploading > recording > starting > null)", () => {
    expect(talkBarPhase({})).toBeNull();
    expect(talkBarPhase({ starting: true })).toBe("starting");
    expect(talkBarPhase({ starting: true, recording: true })).toBe("recording");
    expect(talkBarPhase({ listening: true })).toBe("recording");
    expect(talkBarPhase({ recording: true, uploading: true })).toBe("uploading");
    expect(talkBarPhase({ busy: true })).toBe("uploading");
  });

  it("renders nothing at rest", () => {
    const { container } = render(<DictationTalkBar />);
    expect(container.firstChild).toBeNull();
  });

  it("renders Starting state with a Cancel dictation button", () => {
    const onCancel = vi.fn();
    render(<DictationTalkBar starting onCancel={onCancel} />);
    const bar = screen.getByTestId("dictation-starting-status");
    expect(bar).toHaveTextContent("Starting…");
    const cancel = screen.getByRole("button", { name: "Cancel dictation" });
    expect(cancel).toHaveAttribute("type", "button");
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders Recording state with Cancel, audio-driven wave, timer, and yellow Finish button", () => {
    vi.useFakeTimers();
    const onCancel = vi.fn();
    const onFinish = vi.fn();
    const { rerender } = render(
      <DictationTalkBar recording elapsedSeconds={7} audioLevel={0.1} onCancel={onCancel} onFinish={onFinish} />,
    );
    const bar = screen.getByTestId("dictation-recording-status");
    expect(bar).toHaveTextContent("0:07");

    const wave = screen.getByTestId("dictation-mic-level");
    expect(wave.querySelectorAll(".ui-talk-bar__bar").length).toBeGreaterThan(10);

    // Rising audioLevel shifts into the newest bar on the right.
    rerender(
      <DictationTalkBar recording elapsedSeconds={8} audioLevel={0.9} onCancel={onCancel} onFinish={onFinish} />,
    );
    act(() => {
      vi.advanceTimersByTime(100);
    });
    const bars = wave.querySelectorAll(".ui-talk-bar__bar");
    expect(parseInt(bars[bars.length - 1].style.height, 10)).toBeGreaterThan(70);

    const cancel = screen.getByRole("button", { name: "Cancel dictation" });
    const finish = screen.getByRole("button", { name: "Finish dictation" });
    expect(cancel).toHaveAttribute("type", "button");
    expect(finish).toHaveAttribute("type", "button");
    fireEvent.click(finish);
    expect(onFinish).toHaveBeenCalledTimes(1);
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("never submits a parent form when Cancel or Finish is clicked", () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    const onFinish = vi.fn();
    const onCancel = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <DictationTalkBar recording elapsedSeconds={3} onCancel={onCancel} onFinish={onFinish} />
      </form>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Finish dictation" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders Uploading state with Writing your words… text", () => {
    render(<DictationTalkBar uploading />);
    const bar = screen.getByTestId("dictation-uploading-status");
    expect(bar).toHaveTextContent("Writing your words…");
    expect(screen.queryByRole("button", { name: "Finish dictation" })).toBeNull();
  });

  it("keeps liveText hidden unless provided, and shows one quiet line when present", () => {
    const { rerender } = render(<DictationTalkBar recording elapsedSeconds={2} onCancel={vi.fn()} onFinish={vi.fn()} />);
    expect(screen.queryByTestId("dictation-live-words")).toBeNull();

    rerender(
      <DictationTalkBar
        recording
        elapsedSeconds={3}
        liveText="gate is on the left side"
        onCancel={vi.fn()}
        onFinish={vi.fn()}
      />,
    );
    const live = screen.getByTestId("dictation-live-words");
    expect(live).toHaveTextContent("gate is on the left side");
    expect(live).toHaveAttribute("aria-live", "off");
  });

  it("preserves focus on pointerdown/mousedown when preserveFocus is true", () => {
    render(
      <DictationTalkBar recording preserveFocus elapsedSeconds={4} onCancel={vi.fn()} onFinish={vi.fn()} />,
    );
    const bar = screen.getByTestId("dictation-recording-status");
    expect(bar).toHaveAttribute("data-focused-box-mic", "true");
    const finish = screen.getByRole("button", { name: "Finish dictation" });
    const pd = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    finish.dispatchEvent(pd);
    expect(pd.defaultPrevented).toBe(true);
  });

  it("uses static wave bars when prefers-reduced-motion is enabled", () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    try {
      render(<DictationTalkBar recording elapsedSeconds={12} audioLevel={0.9} onCancel={vi.fn()} onFinish={vi.fn()} />);
      const wave = screen.getByTestId("dictation-mic-level");
      expect(wave).toHaveAttribute("data-reduced-motion", "true");
      expect(screen.getByTestId("dictation-timer")).toHaveTextContent("0:12");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
