// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import SmoothLine, { curve, named } from "./SmoothLine";

afterEach(cleanup);

const day = (date, value, over) => ({ key: date, name: `Dec ${date}`, label: `Dec ${date}`, value, text: String(value), ...over });

describe("SmoothLine", () => {
  it("names the last, highest and lowest point, and drops one that would crowd another", () => {
    expect(named([3, 1, 9, 4, 5])).toEqual([4, 2, 1]);
    expect(named([1, 5, 5, 5])).toEqual([3, 0]);
    expect(named([0, 0, 0])).toEqual([2]);
    expect(named(Array.from({ length: 30 }, (_, i) => (i === 27 ? 9 : 1 + (i % 2))))).toEqual([29]);
  });

  it("names the highest before an unfinished last point", () => {
    expect(named([1, 2, 3, 4, 5, 6, 7, 9, 4], { unfinished: true })).toEqual([7, 0]);
    expect(named([5, 1, 9], { crowded: true })).toEqual([2]);
  });

  it("dashes only the way to an unfinished last point", () => {
    const points = [7, 2, 5].map((value, i) => day(i + 1, value));
    const open = (node) => node.querySelectorAll(".waves-line-open").length;
    const { container, rerender } = render(<SmoothLine points={points} />);
    expect(open(container)).toBe(0);
    rerender(<SmoothLine points={points} unfinished />);
    expect(open(container)).toBe(1);
    rerender(<SmoothLine points={points.slice(0, 1)} unfinished />);
    expect(open(container)).toBe(0);
  });

  it("names and dashes the line at zero, also when no value is below it", () => {
    const { container } = render(<SmoothLine points={[4, 2].map((value, i) => day(i + 1, value))} zeroName="Target" />);
    expect(screen.getByText("Target")).toBeInTheDocument();
    expect(container.querySelector(".waves-line-target")).not.toBeNull();
    expect(container.querySelector(".waves-line-zero")).toBeNull();
  });

  it("marks a value below zero in red, over a line at zero", () => {
    const { container } = render(<SmoothLine points={[4, -2, 5].map((value, i) => day(i + 1, value))} />);
    expect(screen.getByText("-2")).toHaveClass("text-alert-fg");
    expect(container.querySelector(".waves-line-below")).not.toBeNull();
    expect(container.querySelector(".waves-line-zero")).not.toBeNull();
  });

  it("puts a tapped number above its point when a second line is just below", () => {
    const line = (bad) => [day(1, 18, { bad: 12 }), day(2, 17, { bad }), day(3, 24, { bad: 10 })];
    const { rerender } = render(<SmoothLine points={line(14)} picked={2} onPick={() => {}} />);
    expect(screen.getByText("17")).toHaveClass("-translate-y-full");
    rerender(<SmoothLine points={line(2)} picked={2} onPick={() => {}} />);
    expect(screen.getByText("17")).not.toHaveClass("-translate-y-full");
  });

  it("puts a high number under its point when a second line is just above", () => {
    const line = (bad) => [day(1, 20, { bad: 28 }), day(2, 27, { bad: 31 }), day(3, 30, { bad })];
    const { rerender } = render(<SmoothLine points={line(36)} />);
    expect(screen.getByText("30")).not.toHaveClass("-translate-y-full");
    rerender(<SmoothLine points={line(90)} />);
    expect(screen.getByText("30")).toHaveClass("-translate-y-full");
  });

  it("leaves a gap in the line where a value is not known, and nothing breaks when none is", () => {
    const line = (...values) => render(<SmoothLine points={values.map((value, i) => day(i + 1, value, value === null ? { text: "no figure" } : {}))} />).container;
    const strokes = (node) => node.querySelectorAll(".waves-line-stroke").length;
    expect(named([4, null, 9, null])).toEqual([2, 0]);
    expect(strokes(line(4, 5, null, 9, 3))).toBe(2);
    expect(screen.getByRole("button", { name: "Dec 3: no figure" })).toBeInTheDocument();
    cleanup();
    const none = line(null, null);
    expect([strokes(none), none.innerHTML.includes("NaN")]).toEqual([0, false]);
  });

  it("leaves a gap in a second line where its figure is not known, never a zero", () => {
    const points = [[3, 5], [4, 5], [4, null], [6, 7], [5, 7]].map(([value, soft], i) => day(i + 1, value, { soft }));
    const { container } = render(<SmoothLine points={points} />);
    const lines = [...container.querySelectorAll(".waves-line-soft")].map((path) => [...path.getAttribute("d").matchAll(/[M ](\d+),/g)].map((m) => Number(m[1])));
    expect(lines.map((xs) => [xs[0], xs.at(-1)])).toEqual([[10, 30], [70, 90]]);
  });

  it("never swings past a high or a low", () => {
    const heights = [...curve([{ x: 0, y: 50 }, { x: 10, y: 10 }, { x: 20, y: 90 }]).matchAll(/,(-?[\d.]+)/g)].map((m) => Number(m[1]));
    expect(Math.min(...heights)).toBe(10);
    expect(Math.max(...heights)).toBe(90);
  });

  it("shows a tapped day's number, and goes back on a second tap", () => {
    const points = [7, 2, 5, 9].map((value, i) => day(i + 1, value));
    render(<SmoothLine points={points} />);
    expect(screen.queryByText("5")).toBeNull();
    const third = screen.getByRole("button", { name: "Dec 3: 5" });
    fireEvent.click(third);
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.queryByText("9")).toBeNull();
    fireEvent.click(third);
    expect(screen.getByText("9")).toBeInTheDocument();
  });

  it("forgets a tapped day that a shorter period leaves out, and keeps one it still has", () => {
    const points = Array.from({ length: 30 }, (_, i) => day(i + 1, i + 1));
    const { rerender } = render(<SmoothLine points={points} />);
    fireEvent.click(screen.getByRole("button", { name: "Dec 20: 20" }));
    rerender(<SmoothLine points={points.slice(-7)} />);
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dec 28: 28" }));
    rerender(<SmoothLine points={points} />);
    expect(screen.getByRole("button", { pressed: true })).toHaveAccessibleName("Dec 28: 28");
  });

  it("draws a second line that is never above zero", () => {
    const { container } = render(<SmoothLine points={[-300, -500].map((soft, i) => day(i + 1, 400, { soft }))} />);
    expect(container.querySelectorAll(".waves-line-soft")).toHaveLength(1);
  });

  it("draws a single day", () => {
    render(<SmoothLine points={[day(1, 4, { bad: 1, spoken: "4, 1 failed" })]} />);
    expect(screen.getByRole("button", { name: "Dec 1: 4, 1 failed" })).toBeInTheDocument();
  });
});
