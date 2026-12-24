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

  it("draws a single day", () => {
    render(<SmoothLine points={[day(1, 4, { bad: 1, spoken: "4, 1 failed" })]} />);
    expect(screen.getByRole("button", { name: "Dec 1: 4, 1 failed" })).toBeInTheDocument();
  });
});
