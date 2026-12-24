// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useNotice } from "./useNotice";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const line = (result) => result.current[0];
const flash = (result, ...args) => act(() => result.current[1](...args));

describe("useNotice", () => {
  it("shows a result for six seconds", () => {
    const { result } = renderHook(() => useNotice());
    flash(result, "Referral submitted");
    expect(line(result)).toEqual({ text: "Referral submitted", error: false });
    act(() => { vi.advanceTimersByTime(5900); });
    expect(line(result)).not.toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(line(result)).toBeNull();
  });

  it("keeps a problem until the next line", () => {
    const { result } = renderHook(() => useNotice());
    flash(result, "down", true);
    act(() => { vi.advanceTimersByTime(60000); });
    expect(line(result)).toEqual({ text: "down", error: true });
    flash(result, null);
    expect(line(result)).toBeNull();
  });

  it("a newer line is not cleared by the older line's timer", () => {
    const { result } = renderHook(() => useNotice());
    flash(result, "first");
    act(() => { vi.advanceTimersByTime(5000); });
    flash(result, "second");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(line(result)).toEqual({ text: "second", error: false });
    // A problem that follows a result is not cleared by the result's timer either.
    flash(result, "down", true);
    act(() => { vi.advanceTimersByTime(10000); });
    expect(line(result)).toEqual({ text: "down", error: true });
  });

  it("stops its timer with the page", () => {
    const { result, unmount } = renderHook(() => useNotice());
    flash(result, "Referral submitted");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
