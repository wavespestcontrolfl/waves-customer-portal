// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));

import MarginTrend from "./MarginTrend";
import { trendHead } from "./margin-trend-head";

const answer = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });
const service = (name, margins, more = {}) => ({ name, months: margins.map((margin, i) => ({ month: `2026-${String(i + 8).padStart(2, "0")}`, visits: 20, noProducts: 0, margin, target: margin == null ? null : 70, ...more })) });
const LINES = [service("Recurring pest", [52, 48, 47.6, 55, 57]), service("One-time services", [64, null, 68, 69, 71], { noProducts: 9 })];

afterEach(cleanup);
beforeEach(() => { localStorage.clear(); adminFetch.mockReset().mockImplementation(() => answer({ lines: LINES })); });

it("opens on the first service, with its last month, its worst and the target line", async () => {
  render(<MarginTrend />);
  expect(await screen.findByText("Recurring pest was 13 points below target in December, up from 22 below in October")).toBeInTheDocument();
  expect(screen.getByText("Target")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "December: 57% against a 70% target" })).toBeInTheDocument();
  expect(screen.queryByText(/without products/)).not.toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it("shows another service without another read, a month with too few visits as a gap, and missing products in red", async () => {
  render(<MarginTrend />);
  fireEvent.change(await screen.findByLabelText("Service"), { target: { value: "One-time services" } });
  expect(screen.getByText("One-time services were 1 point above target in December, up from 6 below in August")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "September: Not enough visits" })).toBeInTheDocument();
  expect(screen.getByText("December: 9 of 20 without products")).toHaveClass("text-alert-fg");
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it.each([
  [[70, 60, 50], "was 20 points below target in October, down from on target in August"],
  [[60, 60, 60], "was 10 points below target in October"],
  [[50, 60, 70], "was on target in October, up from 20 below in August"],
  [[90, 60, 80], "was 10 points above target in October, up from 10 below in September"],
])("%j reads: %s", (margins, says) => expect(trendHead(service("Recurring lawn", margins))).toBe(`Recurring lawn ${says}`));

it("is not there with no service to draw, and can be read again when it failed", async () => {
  adminFetch.mockImplementation(() => answer({ lines: [] }));
  const { container, unmount } = render(<MarginTrend />);
  await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  unmount();
  localStorage.clear();
  adminFetch.mockImplementationOnce(() => answer({}, false)).mockImplementation(() => answer({ lines: LINES }));
  render(<MarginTrend />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/^Recurring pest was/)).toBeInTheDocument();
});
