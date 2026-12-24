// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import AgingBars from "./AgingBars";

afterEach(cleanup);

it("sizes each age against the largest, and turns orange after 30 days and red after 90", () => {
  const amounts = { current: 400, days_30: 200, days_60: 100, days_90: 0, over_90: 40 };
  const texts = { current: "$400", days_30: "$200", days_60: "$100", days_90: "$0", over_90: "$40" };
  render(<AgingBars amounts={amounts} texts={texts} />);
  const bars = screen.getAllByRole("listitem").map((row) => {
    const { width, backgroundColor, background } = row.querySelector(".waves-progress-track").firstChild.style;
    return [row.textContent, width, backgroundColor || background];
  });
  expect(bars.map(([text, width]) => [text, width])).toEqual([
    ["Current$400", "100%"], ["1–30 days$200", "50%"], ["31–60 days$100", "25%"], ["61–90 days$0", "0%"], ["Over 90 days$40", "10%"],
  ]);
  const [current, late30, late60, late90, over90] = bars.map(([, , color]) => color);
  expect(late30).toBe(current);
  expect(late90).toBe(late60);
  expect(new Set([current, late60, over90]).size).toBe(3);
});
