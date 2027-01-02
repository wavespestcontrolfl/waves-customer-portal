// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardJumpNav from "./DashboardJumpNav";

const SECTIONS = [
  { id: "today", label: "Today" },
  { id: "growth", label: "Growth" },
  { id: "profit", label: "Profit" },
];

// jsdom has no layout, so each test states the geometry a browser would
// report: the sticky nav's bottom edge and each section's top and height,
// all relative to a 1000px viewport, plus where the scroll pane stands.
const NAV_BOTTOM = 272;
let geometry;
let frames;
let savedInnerHeight;

function rect(top, height) {
  return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} };
}

function flushFrames() {
  act(() => {
    const queued = frames;
    frames = [];
    queued.forEach((cb) => cb());
  });
}

function pane() {
  return document.querySelector(".scroll-pane");
}

// Scroll the pane to `next`; `atEnd` puts it at the bottom of its range.
function scrollTo(next, { atEnd = false } = {}) {
  geometry = next;
  Object.defineProperty(pane(), "scrollTop", { configurable: true, value: atEnd ? 3000 : 1000 });
  fireEvent.scroll(pane());
  flushFrames();
}

function tab(name) {
  return within(screen.getByRole("navigation", { name: "Dashboard sections" }))
    .getByRole("button", { name });
}

function renderNav(periodProps = {}) {
  render(
    <div className="scroll-pane" style={{ overflowY: "auto" }}>
      <DashboardJumpNav
        sections={SECTIONS}
        period="mtd"
        onSelectPeriod={() => {}}
        onApplyCustomRange={() => {}}
        {...periodProps}
      />
      {SECTIONS.map((s) => <section key={s.id} id={s.id} />)}
    </div>,
  );
  Object.defineProperty(pane(), "scrollHeight", { configurable: true, value: 4000 });
  Object.defineProperty(pane(), "clientHeight", { configurable: true, value: 1000 });
  flushFrames();
}

beforeEach(() => {
  frames = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-30T16:00:00Z"));
  vi.stubGlobal("requestAnimationFrame", (cb) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  savedInnerHeight = window.innerHeight;
  window.innerHeight = 1000;
  Element.prototype.scrollIntoView = vi.fn();
  geometry = { today: [300, 900], growth: [1224, 1500], profit: [2748, 1200] };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function measure() {
    if (this.dataset.qa === "dashboard-jump-nav") return rect(0, NAV_BOTTOM);
    if (geometry[this.id]) return rect(...geometry[this.id]);
    return rect(0, 0);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.innerHeight = savedInnerHeight;
  delete Element.prototype.scrollIntoView;
});

const period = () => screen.getByRole("combobox", { name: "Period" });
const pick = (value) => fireEvent.change(period(), { target: { value } });

describe("DashboardJumpNav period menu", () => {
  it("names every period, shows the one in use and switches with one pick", () => {
    const onSelectPeriod = vi.fn();
    renderNav({ onSelectPeriod });
    expect(within(period()).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "This week", "This month", "This quarter", "This year", "1 day", "7 days", "30 days", "90 days", "Custom",
    ]);
    expect(period()).toHaveDisplayValue("This month");
    pick("qtd");
    expect(onSelectPeriod).toHaveBeenCalledWith("qtd");
  });

  it("asks for a start date under Custom and turns Apply off for a date that has not happened yet", () => {
    const onApplyCustomRange = vi.fn();
    renderNav({ onApplyCustomRange });
    pick("pick");
    expect(period()).toHaveDisplayValue("Custom");
    const from = screen.getByLabelText("Since");
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    fireEvent.change(from, { target: { value: "2026-10-31" } });
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    fireEvent.change(from, { target: { value: "2026-10-12" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApplyCustomRange).toHaveBeenCalledWith("2026-10-12");
    expect(screen.queryByLabelText("Since")).not.toBeInTheDocument();
  });

  it("names the custom start date, and lets it be changed", () => {
    const onApplyCustomRange = vi.fn();
    renderNav({ period: "custom", customRange: { from: "2026-10-12" }, onApplyCustomRange });
    expect(period()).toHaveDisplayValue("Since Oct 12, 2026");
    pick("pick");
    expect(screen.getByLabelText("Since")).toHaveValue("2026-10-12");
    fireEvent.change(screen.getByLabelText("Since"), { target: { value: "2026-10-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApplyCustomRange).toHaveBeenCalledWith("2026-10-20");
  });

  it("goes back to the period in use when the date box is cancelled, asking for nothing", () => {
    const [onSelectPeriod, onApplyCustomRange] = [vi.fn(), vi.fn()];
    renderNav({ onSelectPeriod, onApplyCustomRange });
    pick("pick");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(period()).toHaveDisplayValue("This month");
    expect(screen.queryByLabelText("Since")).not.toBeInTheDocument();
    expect(onSelectPeriod).not.toHaveBeenCalled();
    expect(onApplyCustomRange).not.toHaveBeenCalled();
  });
});

describe("DashboardJumpNav scroll tracking", () => {
  it("highlights the section whose heading sits just under the sticky nav", () => {
    renderNav();
    expect(tab("Today")).toHaveAttribute("aria-current", "page");

    // Where a jump to Growth settles at md–lg: heading ~28px under a 272px nav.
    scrollTo({ today: [-624, 900], growth: [300, 1500], profit: [1824, 1200] });
    expect(tab("Growth")).toHaveAttribute("aria-current", "page");
    expect(tab("Today")).not.toHaveAttribute("aria-current");
  });

  it("keeps a clicked tab lit while its smooth scroll passes other sections", () => {
    renderNav();
    fireEvent.click(tab("Profit"));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(tab("Profit")).toHaveAttribute("aria-current", "page");

    // Mid-scroll Growth crosses the line; the requested section keeps the highlight.
    scrollTo({ today: [-624, 900], growth: [300, 1500], profit: [1824, 1200] });
    act(() => { vi.advanceTimersByTime(150); });
    scrollTo({ today: [-2148, 900], growth: [-1224, 1500], profit: [300, 1200] });
    expect(tab("Profit")).toHaveAttribute("aria-current", "page");

    // Once the scroll is quiet the hold ends with Profit's heading in place...
    act(() => { vi.advanceTimersByTime(200); });
    expect(tab("Profit")).toHaveAttribute("aria-current", "page");

    // ...and the next scroll by the user is tracked again.
    scrollTo({ today: [-624, 900], growth: [300, 1500], profit: [1824, 1200] });
    expect(tab("Growth")).toHaveAttribute("aria-current", "page");
  });

  it("follows the user when they scroll a jump's section away before it settles", () => {
    renderNav();
    fireEvent.click(tab("Profit"));
    // The user wheels back up mid-flight: Profit ends below the viewport.
    scrollTo({ today: [-624, 900], growth: [300, 1500], profit: [1824, 1200] });
    act(() => { vi.advanceTimersByTime(200); });
    flushFrames();
    expect(tab("Growth")).toHaveAttribute("aria-current", "page");
  });

  it("gives a short last section the highlight once the pane is scrolled to its end", () => {
    renderNav();
    // Profit's top never reaches the line (272 + 728/4 = 454).
    scrollTo({ today: [-1900, 900], growth: [-976, 1500], profit: [548, 400] }, { atEnd: true });
    expect(tab("Profit")).toHaveAttribute("aria-current", "page");
  });

  it("does not hand the last section the highlight before the pane reaches its end", () => {
    renderNav();
    // Profit is wholly on screen, but the pane can still scroll.
    scrollTo({ today: [-1900, 900], growth: [-976, 1500], profit: [548, 400] });
    expect(tab("Growth")).toHaveAttribute("aria-current", "page");
  });
});
