// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { etDateString } from "../../../lib/timezone";
import { ChartBody, ReportCard } from "./BusinessChart";
import WorkdayOverview, { leadsCard } from "./WorkdayOverview";

afterEach(cleanup);

const today = { date: etDateString(), total: 10, completed: 5, remaining: 3 };
const kpis = { periodLabel: "This month", sales: { leads: 18, booked: 0 }, billing: { collected: 42.75, collectionFailed: false } };
const Leads = ({ card }) => <ReportCard {...card}><ChartBody slide={card} /></ReportCard>;
// The day's boxes and the month's leads, as the Today section draws them.
const show = ({ errors = {}, ...props } = {}) => {
  const shown = { today, kpis, ...props };
  return render(<MemoryRouter><WorkdayOverview {...shown} errors={errors} /><Leads card={leadsCard(shown.kpis, errors.kpis)} /></MemoryRouter>);
};

it("uses the dispatch count, separates periods and links directly to work", () => {
  show();
  expect(screen.getByRole("link", {name: "Visits left today"})).toHaveAttribute("href", "/admin/dispatch?tab=schedule");
  expect(screen.getByRole("link", {name: "Leads"})).toHaveAttribute("href", "/admin/pipeline?tab=leads");
  expect(screen.getByText("Visits left today").closest(".money-stat")).toHaveTextContent("Visits left today 3");
  expect(screen.getByText("0 of 18 leads are booked")).toBeVisible();
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Leads 18", "Booked0"]);
  expect(screen.getByText("Collected").closest(".money-stat")).toHaveTextContent("Collected$42.75This month");
});

it("preserves verified zero collections", () => {
  show({ kpis: { billing: { collected: 0, collectionFailed: false } } });
  expect(screen.getByText("$0.00")).toBeVisible();
});

it("suppresses stale values, failed totals and yesterday's schedule", () => {
  show({ errors: { kpis: true, today: true } });
  expect(screen.getAllByText("—")).toHaveLength(4);
  cleanup();
  show({ today: { ...today, date: "1999-01-01" }, kpis: { billing: { collected: 0, collectionFailed: true }, sales: { leads: 0, booked: 0, error: "unavailable" } } });
  expect(screen.getAllByText("—")).toHaveLength(4);
  expect(screen.queryByText("$0.00")).toBeNull();
});

it("says the month's leads in words that fit one, none and no leads at all", () => {
  const title = (leads, booked) => leadsCard({ sales: { leads, booked } }).title;
  expect(title(38, 17)).toBe("17 of 38 leads are booked");
  expect(title(1, 1)).toBe("1 of 1 lead is booked");
  expect(title(1, 0)).toBe("0 of 1 lead is booked");
  expect(title(0, 0)).toBe("No leads came in");
  expect(leadsCard({ sales: { error: "x", leads: 0, booked: 0 } }).title).toBe("Leads booked"); // not read: never "no leads"
});
