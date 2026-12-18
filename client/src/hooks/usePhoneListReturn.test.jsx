// @vitest-environment jsdom
import React from "react";
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearStaffDeviceData } from "../lib/adminAuth";
import {
  forgetPhoneLists, PhoneListPreview, switchPhoneTab, usePhoneListPosition, usePhoneListReturn, useRecentDays,
} from "./usePhoneListReturn";

const user = { id: "staff-one", role: "admin" };
const outlet = { user, phoneLists: true, returnTab: "schedule" };
const options = { date: "2026-12-18", viewMode: "day" };
let main;
function row(id, top) {
  const node = document.createElement("div");
  Object.assign(node.dataset, { placeId: id, placeName: "Sample " + id, placeDetail: "9 AM" });
  node.textContent = "Private note and address";
  node.getBoundingClientRect = () => ({ top, bottom: top + 100 });
  main.appendChild(node);
}
function save() {
  const hook = renderHook(() => usePhoneListPosition(outlet, "schedule", null, true, options));
  switchPhoneTab(false);
  hook.unmount();
}
function read(context = outlet) {
  return renderHook(() => usePhoneListReturn(context, "schedule")).result.current;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T04:55:00Z"));
  main = document.createElement("main");
  main.id = "admin-main";
  main.scrollTop = 450;
  main.scrollTo = vi.fn();
  document.body.appendChild(main);
  row("hidden", -120);
  row("a", 100);
  row("b", 200);
});
afterEach(() => {
  cleanup();
  forgetPhoneLists();
  main.remove();
  vi.useRealTimers();
});

it("shows only read-only row labels while waiting, then restores the same stop once after an insertion", () => {
  save();
  const place = read();
  expect(place.options).toEqual(options);
  expect(place.rows.map(({ id }) => id)).toEqual(["a", "b"]);
  const { container } = render(<PhoneListPreview place={place}><button>Move visit</button></PhoneListPreview>);
  expect(screen.getByRole("status").textContent).toContain("Dec 18");
  expect(container.textContent).toContain("Sample a");
  expect(container.textContent).not.toMatch(/Private|hidden/);
  expect(container.querySelector("button,a,input")).toBeNull();
  main.replaceChildren();
  main.scrollTop = 0;
  row("added", 100);
  row("a", 635);
  const hook = renderHook((ready) => usePhoneListPosition(outlet, "schedule", place, ready, options), { initialProps: false });
  expect(main.scrollTo).not.toHaveBeenCalled();
  hook.rerender(true);
  hook.rerender(true);
  expect(main.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 535, behavior: "instant" });
  expect(read()).toBeNull();
});

it("keeps a surviving neighbor in position when a visit moved away", () => {
  save();
  const place = read();
  main.replaceChildren();
  main.scrollTop = 0;
  row("replacement", 650);
  row("b", 780);
  renderHook(() => usePhoneListPosition(outlet, "schedule", place, true, options));
  expect(main.scrollTo).toHaveBeenCalledWith({ top: 580, behavior: "instant" });
});

it("does not restore on a deep link, another tab, desktop, another employee or a changed login", () => {
  save();
  expect(read({ ...outlet, returnTab: null })).toBeNull();
  expect(read({ ...outlet, returnTab: "communications" })).toBeNull();
  expect(read({ ...outlet, phoneLists: false })).toBeNull();
  expect(read({ ...outlet, user: { ...user, id: "staff-two" } })).toBeNull();
  expect(read({ ...outlet, user: { ...user, role: "technician" } })).toBeNull();
  clearStaffDeviceData();
  expect(read()).toBeNull();
});

it("expires at Eastern midnight, after 15 minutes, and on sign-out", () => {
  save();
  vi.advanceTimersByTime(5 * 60_000);
  expect(read()).toBeNull();
  save();
  vi.advanceTimersByTime(15 * 60_000);
  expect(read()).toBeNull();
  save();
  forgetPhoneLists();
  expect(read()).toBeNull();
});

it("retapping the tab scrolls to the top without saving a position", () => {
  renderHook(() => usePhoneListPosition(outlet, "schedule", null, true, options));
  switchPhoneTab(true);
  expect(main.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
  expect(read()).toBeNull();
});

it("previews only the selected recent day for this staff session", () => {
  const labels = vi.fn(() => [{ id: "visit", name: "Example", detail: "9 AM" }]);
  const { result, rerender } = renderHook(({ date, ready, context }) => useRecentDays({ outlet: context, date, ready, getRows: labels }),
    { initialProps: { date: options.date, ready: true, context: outlet } });
  rerender({ date: "2026-12-19", ready: false, context: outlet });
  expect(result.current).toBeNull();
  rerender({ date: options.date, ready: false, context: outlet });
  expect(result.current.rows[0].name).toBe("Example");
  rerender({ date: options.date, ready: false, context: { ...outlet, user: { ...user, id: "another" } } });
  expect(result.current).toBeNull();
  clearStaffDeviceData();
  rerender({ date: options.date, ready: false, context: outlet });
  expect(result.current).toBeNull();
  expect(labels).toHaveBeenCalledTimes(1);
});
