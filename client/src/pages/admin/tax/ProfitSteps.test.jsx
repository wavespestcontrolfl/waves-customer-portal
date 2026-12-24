// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import ProfitSteps from "./ProfitSteps";

afterEach(cleanup);

const pnl = (revenue, cogs, operating, depreciation = 0) => ({
  revenue: { total: revenue }, cogs: { total: cogs }, grossProfit: revenue - cogs,
  operatingExpenses: { total: operating }, deductions: { total: depreciation },
  netIncome: revenue - cogs - operating - depreciation,
});
const steps = (report) => {
  render(<ProfitSteps pnl={report} formatMoney={(n) => (n == null ? "—" : `$${n}`)} />);
  return screen.getAllByRole("listitem").map((row) => {
    const { marginLeft, width } = row.querySelector(".waves-progress-track").firstChild.style;
    return [row.textContent, marginLeft, width];
  });
};

it("starts each cost where the money left ends", () => {
  expect(steps(pnl(1000, 200, 500))).toEqual([
    ["Revenue$1000", "0%", "100%"],
    ["Cost of goods sold−$200", "80%", "20%"],
    ["Gross profit$800", "0%", "80%"],
    ["Operating expenses−$500", "30%", "50%"],
    ["Net income$300", "0%", "30%"],
  ]);
});

it("shows depreciation, so the steps add up to net income", () => {
  expect(steps(pnl(1000, 200, 500, 100)).slice(3)).toEqual([
    ["Operating expenses−$500", "30%", "50%"],
    ["Depreciation−$100", "20%", "10%"],
    ["Net income$200", "0%", "20%"],
  ]);
});

it("draws a loss left of zero", () => {
  const rows = steps(pnl(500, 250, 750));
  expect(rows[0]).toEqual(["Revenue$500", "50%", "50%"]);
  expect(rows.at(-1)).toEqual(["Net income$-500", "0%", "50%"]);
});

it("draws nothing for an empty month", () => {
  expect(steps(pnl(0, 0, 0)).map(([, , width]) => width)).toEqual(["0%", "0%", "0%", "0%", "0%"]);
});
