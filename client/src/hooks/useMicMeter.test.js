// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import useMicMeter, { formatElapsed } from "./useMicMeter";

afterEach(() => {
  delete window.AudioContext;
  delete window.webkitAudioContext;
  vi.restoreAllMocks();
});

describe("formatElapsed", () => {
  it("formats seconds as M:SS", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(5)).toBe("0:05");
    expect(formatElapsed(59)).toBe("0:59");
    expect(formatElapsed(60)).toBe("1:00");
    expect(formatElapsed(125)).toBe("2:05");
    expect(formatElapsed(-3)).toBe("0:00");
  });
});

describe("useMicMeter", () => {
  it("resumes AudioContext after creation so iOS Safari mic meter animates, ignoring resume rejections", async () => {
    const resume = vi.fn(() => Promise.reject(new Error("suspended")));
    const close = vi.fn();
    const disconnect = vi.fn();
    window.AudioContext = vi.fn(function AudioContext() {
      this.resume = resume;
      this.close = close;
      this.createMediaStreamSource = () => ({ connect: vi.fn(), disconnect });
      this.createAnalyser = () => ({ fftSize: 256, getByteTimeDomainData: vi.fn() });
    });

    const { unmount } = renderHook(() => useMicMeter({}, true));
    expect(resume).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
