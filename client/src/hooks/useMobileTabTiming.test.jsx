// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { beginTabTiming, tabTimingSummary, takeTabTimings, useTabReady, useTabTimingSession } from "./useMobileTabTiming";

let now;
beforeEach(() => {
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", vi.fn((fn) => { fn(); return 1; }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("counts just the matching loaded screen, once, within one staff session", () => {
  const session = renderHook((staff) => useTabTimingSession(staff), { initialProps: "a" });
  beginTabTiming("schedule");
  beginTabTiming("communications");
  renderHook(() => useTabReady("schedule", true));
  const view = renderHook((ready) => useTabReady("communications", ready), { initialProps: false });
  expect(tabTimingSummary()).toEqual([]);
  now = 204;
  view.rerender(true);
  view.rerender(false);
  view.rerender(true);
  expect(tabTimingSummary()).toEqual([{ name: "Messages", count: 1, median: 204, p95: null }]);
  session.rerender("b");
  expect(tabTimingSummary()).toEqual([]);
});

it("ignores unknown destinations, backgrounded visits, back navigation and stale starts", () => {
  renderHook(() => useTabTimingSession("a"));
  beginTabTiming("other");
  renderHook(() => useTabReady("other", true));
  beginTabTiming("schedule");
  document.dispatchEvent(new Event("visibilitychange"));
  renderHook(() => useTabReady("schedule", true));
  beginTabTiming("pipeline");
  window.dispatchEvent(new Event("popstate"));
  renderHook(() => useTabReady("pipeline", true));
  beginTabTiming("customers");
  now = 45000;
  renderHook(() => useTabReady("customers", true));
  expect(tabTimingSummary()).toEqual([]);
});

it("bounds samples and shows the slow tail after 20 opens", () => {
  renderHook(() => useTabTimingSession("b2"));
  for (let i = 1; i <= 55; i++) {
    beginTabTiming("customers");
    now += i * 10;
    renderHook(() => useTabReady("customers", true));
  }
  expect(tabTimingSummary()).toEqual([{ name: "Customers", count: 50, median: 305, p95: 530 }]);
});

it("keeps a tap across the route boundary while the same account is verified again", () => {
  const first = renderHook(() => useTabTimingSession("c"));
  beginTabTiming("schedule");
  first.unmount();
  const next = renderHook((staff) => useTabTimingSession(staff), { initialProps: null });
  next.rerender("c");
  now = 239;
  renderHook(() => useTabReady("schedule", true));
  expect(tabTimingSummary()).toEqual([{ name: "Schedule", count: 1, median: 239, p95: null }]);
});

it("hands each measured open over once, and none of the last account's", () => {
  const session = renderHook((staff) => useTabTimingSession(staff), { initialProps: "handover-a" });
  const open = (ms) => { beginTabTiming("schedule"); now += ms; renderHook(() => useTabReady("schedule", true)); };
  open(120);
  open(80);
  expect(takeTabTimings()).toEqual([{ screen: "schedule", ms: 120 }, { screen: "schedule", ms: 80 }]);
  expect(takeTabTimings()).toBeUndefined();
  open(50);
  session.rerender("handover-b");
  expect(takeTabTimings()).toBeUndefined();
});
