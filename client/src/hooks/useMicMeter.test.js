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

    const { result, unmount } = renderHook(() => useMicMeter({}, true));
    expect(resume).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(result.current.readMeterSummary()).toEqual({ meterActive: false, peakLevel: null, firstAudioMs: null });
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("tracks peakLevel and firstAudioMs while running, and omits them when AudioContext is suspended", () => {
    vi.useFakeTimers();
    let frame = 0;
    window.AudioContext = vi.fn(function AudioContext() {
      this.state = "running";
      this.resume = vi.fn();
      this.close = vi.fn();
      this.createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      this.createAnalyser = () => ({
        fftSize: 256,
        getByteTimeDomainData: (buf) => {
          frame += 1;
          buf.fill(frame >= 3 ? 160 : 128);
        },
      });
    });

    const running = renderHook(() => useMicMeter({}, true));
    vi.advanceTimersByTime(350);
    const summary = running.result.current.readMeterSummary();
    expect(summary.meterActive).toBe(true);
    expect(summary.peakLevel).toBeGreaterThan(50);
    expect(summary.firstAudioMs).toBeGreaterThanOrEqual(300);
    running.unmount();

    // Suspended AudioContext must never report a fake peak=0.
    window.AudioContext = vi.fn(function AudioContext() {
      this.state = "suspended";
      this.resume = vi.fn(() => Promise.resolve());
      this.close = vi.fn();
      this.createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      this.createAnalyser = () => ({ fftSize: 256, getByteTimeDomainData: vi.fn() });
    });
    const suspended = renderHook(() => useMicMeter({}, true));
    vi.advanceTimersByTime(400);
    expect(suspended.result.current.readMeterSummary()).toEqual({ meterActive: false, peakLevel: null, firstAudioMs: null });
    suspended.unmount();
    vi.useRealTimers();
  });
});
