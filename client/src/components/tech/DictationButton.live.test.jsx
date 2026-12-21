// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import DictationButton from "./DictationButton";

// GATE_DICTATION_LIVE_WORDS: when enabled, liveText renders as one quiet line inside the talk bar.
let hookState;
vi.mock("../../hooks/useSpeechDictation", () => ({ default: () => hookState }));

const base = { listening: true, recording: true, supported: true, toggle: vi.fn(), cancel: vi.fn(), abandon: vi.fn(), mode: "upload", starting: false, uploading: false, elapsedSeconds: 3, audioLevel: 0.4 };

afterEach(cleanup);

describe("DictationButton live words line inside talk bar", () => {
  it("shows liveText as one quiet line inside the talk bar with Cancel and Finish", () => {
    hookState = { ...base, liveText: "Treated the lanai for ghost ants" };
    render(<DictationButton onAppend={vi.fn()} />);
    const live = screen.getByTestId("dictation-live-words");
    expect(live).toHaveTextContent("Treated the lanai for ghost ants");
    expect(live).toHaveAttribute("aria-live", "off");
    expect(live).toHaveClass("ui-talk-bar__live");
    expect(screen.getByRole("button", { name: "Finish dictation" })).toBeInTheDocument();
  });

  it("truncates long liveText keeping its newest words", () => {
    hookState = { ...base, liveText: `${"older words ".repeat(40)}newest words here` };
    render(<DictationButton onAppend={vi.fn()} />);
    const live = screen.getByTestId("dictation-live-words");
    expect(live.textContent.length).toBeLessThanOrEqual(162);
    expect(live.textContent.endsWith("newest words here")).toBe(true);
    expect(live.textContent.startsWith("…")).toBe(true);
  });

  it("omits liveText line when empty while keeping the talk bar clean", () => {
    hookState = { ...base, liveText: "" };
    render(<DictationButton onAppend={vi.fn()} />);
    expect(screen.queryByTestId("dictation-live-words")).toBeNull();
    expect(screen.getByTestId("dictation-recording-status")).toBeInTheDocument();
  });
});
