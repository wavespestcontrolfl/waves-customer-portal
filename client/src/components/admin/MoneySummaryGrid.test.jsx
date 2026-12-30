// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { MoneySummaryGrid } from "./MoneyLayout";

const box = (label, rest) => ({ label, value: "$1", ...rest });
const labels = (container) => [...container.querySelectorAll(".money-stat-label")].map((node) => node.textContent);

it("three or more boxes slide", () => {
  const { container } = render(<MoneySummaryGrid items={[box("Invoices", { alert: true }), box("Tax"), box("Expenses")]} />);
  expect(container.firstChild.classList.contains("money-stats-slide")).toBe(true);
  expect(container.firstChild.hasAttribute("data-own-swipe")).toBe(true);
  expect(labels(container)).toEqual(["Invoices", "Tax", "Expenses"]);
});

it("two boxes stay side by side in the order given", () => {
  const { container } = render(<MoneySummaryGrid items={[box("Expenses"), box("Deductible")]} />);
  expect(container.firstChild.classList.contains("money-stats-slide")).toBe(false);
  expect(labels(container)).toEqual(["Expenses", "Deductible"]);
});
