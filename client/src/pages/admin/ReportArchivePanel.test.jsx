// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ReportArchivePanel from "./ReportArchivePanel";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));

const report = (n, customerName = "Dana Cole", serviceDate = "2026-12-13") => ({
  id: "r" + n, serviceDate, serviceType: "Quarterly Pest Control Service",
  customerName, address: "12 Palm Way, Venice", reportUrl: "/report/token" + n,
});
const page = (reports, hasMore = false) => ({ ok: true, json: async () => ({ reports, hasMore }) });
const requested = () => adminFetch.mock.calls.map(([url]) => url);

beforeEach(() => {
  adminFetch.mockReset();
  // Late evening in Florida, when the date is already tomorrow in UTC.
  vi.useFakeTimers({ now: new Date("2026-12-25T01:30:00Z"), toFake: ["Date"] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("lists reports by the day of the visit, newest first, as links to the report", async () => {
  adminFetch.mockResolvedValue(page([
    report(1, "Dana Cole", "2026-12-24"), report(2, "Morgan Avery", "2026-12-24"),
    report(3, "Sam Reyes", "2026-12-23"), report(4, "Lee Park", "2026-12-13"), report(5, "Kit Lane", "2025-12-30"),
  ]));
  render(<ReportArchivePanel />);
  const link = await screen.findByRole("link", { name: /Dana Cole/ });
  expect(link).toHaveAttribute("href", "/report/token1");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveTextContent("Quarterly Pest Control Service");
  expect(link).toHaveTextContent("12 Palm Way, Venice");
  const days = screen.getAllByRole("region").map((day) => [day.getAttribute("aria-label"), within(day).getAllByRole("link").length]);
  expect(days).toEqual([["Today", 2], ["Yesterday", 1], ["Dec 13", 1], ["Dec 30, 2025", 1]]);
  expect(screen.getByRole("searchbox", { name: "Search reports" })).toHaveAttribute("placeholder", "Search");
});

it("searches what is typed, leaves the mic to the shared in-field one, and says when nothing matches", async () => {
  adminFetch.mockImplementation(async url => page(url.includes("search=&") ? [report(1)] : []));
  render(<ReportArchivePanel />);
  await screen.findByRole("link", { name: /Dana Cole/ });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "mosquito venice" } });
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("searchbox").closest("[data-own-mic]")).toBeNull();
  expect(await screen.findByText("No matches.")).toBeVisible();
  expect(requested().at(-1)).toBe("/admin/report-archive?search=mosquito+venice&offset=0");
  expect(screen.queryByRole("link")).toBeNull();
});

it("adds the next page to the same day and retries a failed load", async () => {
  adminFetch.mockResolvedValueOnce({ ok: false, status: 500 });
  render(<ReportArchivePanel />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the reports.");
  adminFetch.mockResolvedValueOnce(page([report(1)], true)).mockResolvedValueOnce(page([report(1), report(2, "Morgan Avery")]));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  expect(await screen.findByRole("link", { name: /Morgan Avery/ })).toBeVisible();
  expect(within(screen.getByRole("region", { name: "Dec 13" })).getAllByRole("link")).toHaveLength(2);
  expect(requested().at(-1)).toBe("/admin/report-archive?search=&offset=1");
  expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
});
