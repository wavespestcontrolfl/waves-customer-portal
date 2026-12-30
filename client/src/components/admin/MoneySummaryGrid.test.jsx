// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { MoneySummaryGrid } from "./MoneyLayout";

const box = (label, rest) => ({ label, value: "$1", ...rest });
const labels = (container) => [...container.querySelectorAll(".money-stat-label")].map((node) => node.textContent);

it("three boxes slide, and a warning is never behind the swipe", () => {
  const { container } = render(<MoneySummaryGrid items={[box("Tax"), box("Expenses"), box("Equipment"), box("Invoices", { alert: true })]} />);
  expect(container.firstChild.classList.contains("money-stats-slide")).toBe(true);
  expect(container.firstChild.hasAttribute("data-own-swipe")).toBe(true);
  expect(labels(container)).toEqual(["Invoices", "Tax", "Expenses", "Equipment"]);
});

it("two boxes stay side by side in the order given", () => {
  const { container } = render(<MoneySummaryGrid items={[box("Expenses"), box("Deductible", { alert: true })]} />);
  expect(container.firstChild.classList.contains("money-stats-slide")).toBe(false);
  expect(labels(container)).toEqual(["Expenses", "Deductible"]);
});
