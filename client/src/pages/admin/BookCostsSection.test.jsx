// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import BookCostsSection from "./BookCostsSection";
import { costsHead, leftOutHead, softwareHead } from "./bookCostHeads";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

afterEach(cleanup);
const line = (key, label, amount, charges = []) => ({ key, label, amount, charges, jobs: [{ name: "Bank sync", failing: false }, { name: "Buy list", failing: true }] });
const charge = { id: "e1", name: "Sample Vendor", amount: 40.5, date: "2026-12-03", categoryId: "c1" };
const costs = {
  month: "2026-12", running: true, months: ["2026-11", "2026-12"], revenue: 500, ebitda: 200,
  lines: [line("supplies", "Job supplies", 200, [charge]), line("Stripe", "Card fees", 100)],
  leftOut: [line("Home Office", "Home rent and bills", 2000)],
  software: [{ month: "2026-10", amount: 400 }, { month: "2026-11", amount: 100 }, { month: "2026-12", amount: 50 }],
};
const categories = [{ id: "c1", name: "Supplies" }, { id: "c2", name: "Insurance" }, { id: "c3", name: "Depreciation", irsLine: "13" }, { id: "c4", name: "Payroll (counted from pay runs)" }];

it("opens a line to its charges and moves one to another category, then reads the costs again", async () => {
  const api = vi.fn(async (path) => (path.includes("categories") ? { categories } : costs));
  render(<MemoryRouter><BookCostsSection api={api} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: /Job supplies/ }));
  expect(screen.getByText("Buy list failed")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Card fees/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Sample Vendor/ }));
  await waitFor(() => expect(screen.getByLabelText("Category")).toBeEnabled());
  expect([...screen.getByLabelText("Category").options].map((o) => o.text)).toEqual(["Supplies", "Insurance"]);
  expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Category"), { target: { value: "c2" } });
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  await waitFor(() => expect(screen.queryByLabelText("Category")).not.toBeInTheDocument());
  expect(api).toHaveBeenCalledWith("/admin/tax/expenses/e1", { method: "PATCH", body: JSON.stringify({ categoryId: "c2" }) });
  expect(api.mock.calls.filter(([path]) => path === "/admin/revenue/costs")).toHaveLength(2);
});

it("keeps the pop-up open and says why when a charge cannot move", async () => {
  const api = vi.fn(async (path, options) => {
    if (options?.method === "PATCH") throw new Error("That month is closed, so its charges cannot change");
    return path.includes("categories") ? { categories } : costs;
  });
  render(<MemoryRouter><BookCostsSection api={api} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: /Job supplies/ }));
  fireEvent.click(screen.getByRole("button", { name: /Sample Vendor/ }));
  await waitFor(() => expect(screen.getByLabelText("Category")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Category"), { target: { value: "c2" } });
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  expect(await screen.findByText(/That month is closed/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Move" })).toBeEnabled();
});

it("keeps the month picked last when an earlier one answers late, and warns when card fees are behind", async () => {
  const answers = {};
  const api = vi.fn((path) => (path.endsWith("costs") ? Promise.resolve(costs) : new Promise((resolve) => { answers[path.slice(-7)] = resolve; })));
  render(<MemoryRouter><BookCostsSection api={api} /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Month"), { target: { value: "2026-11" } });
  await waitFor(() => expect(answers["2026-11"]).toBeTruthy());
  fireEvent.change(screen.getByLabelText("Month"), { target: { value: "2026-12" } });
  await waitFor(() => expect(answers["2026-12"]).toBeTruthy());
  answers["2026-12"]({ ...costs, warning: "Refunds and card fees are not up to date." });
  expect(await screen.findByText("Refunds and card fees are not up to date.")).toBeInTheDocument();
  answers["2026-11"]({ ...costs, month: "2026-11" });
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  expect(screen.getByLabelText("Month")).toHaveValue("2026-12");
});

describe("headlines", () => {
  it("say the point from the chart's own numbers", () => {
    expect(costsHead(costs)).toEqual({ title: "Job supplies cost the most, $200 of $300 so far in December", sub: "Costs" });
    expect(costsHead({ ...costs, running: false, month: "2026-11" }).title).toBe("Job supplies cost the most, $200 of $300 in November");
    expect(softwareHead(costs.software).title).toBe("Software and AI cost 75% less in November than in October");
    expect(softwareHead([{ month: "2026-10", amount: 100 }, { month: "2026-11", amount: 400 }, { month: "2026-12", amount: 0 }]).title).toBe("Software and AI cost the most yet in November, $400");
    expect(leftOutHead({ leftOut: [line("a", "A", 2126.64), line("b", "B", 366.56)] }).title).toMatch(/^\$2,494 of home/);
    expect(leftOutHead(costs).title).toBe("$2,000 of home costs and interest is not counted as a business cost");
  });
  it("name no winner on a tie or with nothing booked", () => {
    expect(costsHead({ ...costs, lines: [] }).title).toBe("Costs");
    expect(costsHead({ ...costs, lines: [line("a", "A", 5), line("b", "B", 5)] }).title).toBe("Costs");
    expect(softwareHead([{ month: "2026-12", amount: 0 }]).title).toBe("Software and AI");
  });
});
