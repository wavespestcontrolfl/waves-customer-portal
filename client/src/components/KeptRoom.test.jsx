// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import KeptRoom from "./KeptRoom";

let resize;
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { constructor(told) { resize = told; } observe() {} disconnect() { resize = null; } });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(231);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.innerWidth = 1024; });

const room = (props) => render(<KeptRoom id="ads|Cost" {...props}>chart</KeptRoom>).container.firstChild;

it("opens as tall as it was last time, and lets go once it is drawn", () => {
  expect(room({ waiting: true }).style.minHeight).toBe("");
  const { rerender, container } = render(<KeptRoom id="ads|Cost" waiting={false}>chart</KeptRoom>);
  act(() => resize());
  expect(container.firstChild.style.minHeight).toBe("");
  rerender(<KeptRoom id="ads|Cost" waiting>chart</KeptRoom>);
  expect(container.firstChild.style.minHeight).toBe("231px");
  expect(room({ waiting: true, id: "ads|Other" }).style.minHeight).toBe("");
});

it("never learns a size while it waits, and keeps a phone's size apart", () => {
  room({ waiting: true });
  expect(resize).toBeFalsy();
  room({ waiting: false });
  act(() => resize());
  window.innerWidth = 390;
  expect(room({ waiting: true }).style.minHeight).toBe("");
});
