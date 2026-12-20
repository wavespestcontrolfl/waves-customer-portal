// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ReportArchivePanel from "./ReportArchivePanel";
import { adminFetch } from "../../lib/adminFetch";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../../components/tech/DictationButton", () => ({
  default: ({ onAppend }) => <button type="button" onClick={() => onAppend("venice")}>Dictate search</button>,
}));

const report = (n, customerName = "Dana Cole") => ({
  id: "r" + n, serviceDate: "2026-12-13", serviceType: "Quarterly Pest Control Service",
  customerName, address: "12 Palm Way, Venice", reportUrl: "/report/token" + n,
});
const page = (reports, hasMore = false) => ({ ok: true, json: async () => ({ reports, hasMore }) });
const requested = () => adminFetch.mock.calls.map(([url]) => url);

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

it("lists reports newest first as links to the report, with the visit day unshifted", async () => {
  adminFetch.mockResolvedValue(page([report(1)]));
  render(<ReportArchivePanel />);
  const link = await screen.findByRole("link", { name: /Dana Cole/ });
  expect(link).toHaveAttribute("href", "/report/token1");
  expect(link).toHaveTextContent("Quarterly Pest Control Service · Dec 13, 2026");
  expect(link).toHaveTextContent("12 Palm Way, Venice");
  expect(screen.getByRole("searchbox", { name: "Search reports" })).not.toHaveAttribute("placeholder");
});

it("searches what is typed or dictated and says when nothing matches", async () => {
  adminFetch.mockImplementation(async url => page(url.includes("search=&") ? [report(1)] : []));
  render(<ReportArchivePanel />);
  await screen.findByRole("link", { name: /Dana Cole/ });
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "mosquito" } });
  fireEvent.click(screen.getByRole("button", { name: "Dictate search" }));
  expect(await screen.findByText("No reports found.")).toBeVisible();
  expect(requested().at(-1)).toBe("/admin/report-archive?search=mosquito+venice&offset=0");
  expect(screen.queryByRole("link")).toBeNull();
});

it("adds the next page under the first and retries a failed load", async () => {
  adminFetch.mockResolvedValueOnce({ ok: false, status: 500 });
  render(<ReportArchivePanel />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load reports.");
  adminFetch.mockResolvedValueOnce(page([report(1)], true)).mockResolvedValueOnce(page([report(1), report(2, "Morgan Avery")]));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
  expect(await screen.findByRole("link", { name: /Morgan Avery/ })).toBeVisible();
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(requested().at(-1)).toBe("/admin/report-archive?search=&offset=1");
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});
