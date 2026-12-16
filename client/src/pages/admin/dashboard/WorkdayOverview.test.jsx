// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { etDateString } from "../../../lib/timezone";
import WorkdayOverview from "./WorkdayOverview";

afterEach(cleanup);

const today = { date: etDateString(), total: 10, completed: 5, remaining: 3 };
const kpis = { periodLabel: "Month to date", sales: { leads: 18, booked: 0 }, billing: { collected: 42.75, collectionFailed: false } };
const show = (props = {}) => render(<MemoryRouter><WorkdayOverview today={today} kpis={kpis} errors={{}} {...props} /></MemoryRouter>);

it("uses the dispatch count, separates periods and links directly to work", () => {
  show();
  expect(screen.getByRole("link", {name: /3 Visits left today/})).toHaveAttribute("href", "/admin/dispatch?tab=schedule");
  expect(screen.getByRole("link", {name: /Work queue/})).toHaveAttribute("href", "/admin/communications#tab=queue");
  expect(screen.getByRole("link", {name: /Leads 18/})).toHaveAttribute("href", "/admin/pipeline?tab=leads");
  for (const value of ["Month to date", "0", "$42.75"]) expect(screen.getByText(value)).toBeVisible();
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
