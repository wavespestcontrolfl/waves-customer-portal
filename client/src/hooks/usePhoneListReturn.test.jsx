// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearStaffDeviceData } from "../lib/adminAuth";
import {
  forgetPhoneLists, HoldUntilFresh, switchPhoneTab, usePhoneListPosition, usePhoneListReturn,
} from "./usePhoneListReturn";

const user = { id: "staff-one", role: "admin" };
const outlet = { user, phoneLists: true, returnTab: "schedule" };
const options = { date: "2026-12-18", viewMode: "day" };
let main;
function row(id, top) {
  const node = document.createElement("div");
  node.dataset.placeId = id;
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

it("restores the same stop once after an insertion", () => {
  save();
  const place = read();
  expect(place.options).toEqual(options);
  expect(place.rows.map(({ id }) => id)).toEqual(["a", "b"]);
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

it("shows the last list with every button and link locked, then unlocks the same rows", () => {
  const tapped = vi.fn();
  const list = (held) => <>
    <span id="admin-mobile-title-status" role="status" />
    <HoldUntilFresh held={held}>
      <div onClick={tapped}>Sample visit</div>
      <button type="button" onClick={tapped}>Move visit</button>
      <a href="#map" onClick={tapped}>Go</a>
    </HoldUntilFresh>
  </>;
  const { rerender } = render(list(false));
  const row = screen.getByText("Sample visit");
  rerender(list(true));
  expect(screen.getByRole("status").textContent).toBe("Updating…");
  expect(screen.getByRole("button", { name: "Move visit" }).matches(":disabled")).toBe(true);
  for (const name of ["Sample visit", "Move visit", "Go"]) fireEvent.click(screen.getByText(name));
  expect(fireEvent.click(screen.getByText("Go"))).toBe(false);
  expect(tapped).not.toHaveBeenCalled();
  rerender(list(false));
  expect(screen.getByText("Sample visit")).toBe(row);
  expect(screen.getByRole("status").textContent).toBe("");
  fireEvent.click(screen.getByText("Move visit"));
  expect(tapped).toHaveBeenCalledTimes(1);
});
