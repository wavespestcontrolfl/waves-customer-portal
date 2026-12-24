// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: () => {} }));

import PriceMatchWeek from "./PriceMatchWeek";

const paid = (price, on) => ({ price, on });
const finding = (extra = {}) => ({
  key: "p1", name: "Zorvex SC", itemNumber: "ZX-1", title: "ZORVEX SC 32 fl oz. Bottle", size: "null|32", latest: paid(100, "2026-12-20"), lowest: paid(90, "2026-06-01"), overpaidPerUnit: 12, risePerUnit: 10, yearlySaving: 200,
  best: { price: 88, vendor: "SiteOne", generic: "Quillmark SC", action: "ask_match", url: null, shipping: null }, ...extra,
});
const week = (extra = {}) => ({
  from: "2026-11-24", spent: 1000, overpaid: 30, overpaidPct: 0.03, savedFromList: 0, savedFrom: "2026-12-24", rest: [], points: null,
  week: [], watch: { wentUp: [], endingSoon: [] }, myList: [], ...extra,
});
const show = async (value) => {
  adminFetch.mockImplementation((path) => Promise.resolve(path.endsWith("/week") ? value : { ok: true }));
  render(<PriceMatchWeek />);
  await screen.findByRole("heading", { name: "My list for Mark" });
};

beforeEach(() => { adminFetch.mockReset(); });
afterEach(cleanup);

it("shows two sizes of one product apart, and that SiteOne asks more now", async () => {
  await show(week({ week: [finding({ priceNow: 109 }), finding({ name: "ZORVEX SC 16 fl oz.", title: "ZORVEX SC 16 fl oz.", size: "null|16" })] }));
  expect(screen.getByText("Zorvex SC, 32 fl oz")).toBeInTheDocument();
  expect(screen.getByText("ZORVEX SC 16 fl oz.")).toBeInTheDocument();
  expect(screen.getAllByText(/SiteOne asks/)).toHaveLength(1);
});

it("skipping an item that SiteOne already asks more for remembers that price", async () => {
  await show(week({ week: [finding({ priceNow: 110 })] }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(3));
  expect(JSON.parse(adminFetch.mock.calls[1][1].body)).toMatchObject({ status: "skipped", seenPrice: 110 });
});

it("says when SiteOne asks more than Mark's price, also when it is under what we last paid", async () => {
  await show(week({ week: [finding({ priceNow: 90, overQuote: { price: 80, expiresOn: "2026-12-02", ended: true } })] }));
  expect(screen.getByText("SiteOne asks $90.00 now, over Mark's $80.00")).toBeInTheDocument();
});

it("never offers to buy a generic we may only ask Mark to match", async () => {
  await show(week({ week: [finding()] }));
  expect(screen.getByText(/Approved generic: Quillmark SC, \$88\.00 at SiteOne/)).toBeInTheDocument();
  expect(screen.getByText("Ask Mark for $88.00")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "I bought the cheaper one" })).toBeNull();
});

it("saves the choice with the price he saw and the price he wants, then reads the week again", async () => {
  await show(week({ week: [finding({ best: { price: 80, vendor: "Seller", generic: null, action: "buy", url: null, shipping: { amount: 9, basis: "estimated" } } })] }));
  expect(screen.getByText(/shipping is an estimate/)).toBeInTheDocument();
  expect(screen.queryByText(/Ask Mark for/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "I bought the cheaper one" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(3));
  expect(adminFetch.mock.calls[1][0]).toBe("/admin/price-match/list");
  expect(JSON.parse(adminFetch.mock.calls[1][1].body)).toEqual({ key: "p1", name: "Zorvex SC, 32 fl oz", itemNumber: "ZX-1", size: "null|32", seenPrice: 100, wantedPrice: 80, wantedFrom: "Seller", status: "bought" });
});

it("says what a price went up from: Mark's price only when it is over that", async () => {
  await show(week({ watch: { endingSoon: [], wentUp: [
    { itemNumber: "A", name: "Over the quote", boughtInYear: 0, price: 64, up: { quote: 4 }, quote: { price: 60, expiresOn: "2026-12-02", ended: true }, last: paid(50, "2026-12-01") },
    { itemNumber: "B", name: "At the quote", boughtInYear: 1, price: 178, up: { quote: 0, last: 8 }, quote: { price: 178, expiresOn: "2026-12-02", ended: true }, last: paid(170, "2026-12-01") },
  ] } }));
  expect(screen.getByText("Up from $60.00 to $64.00")).toBeInTheDocument();
  expect(screen.getByText("Up from $170.00 to $178.00")).toBeInTheDocument();
  expect(screen.getByText("We paid $170.00 on Dec 1")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Over the quote" }).closest("details")).not.toBeNull();
  expect(screen.getByRole("heading", { name: "At the quote" }).closest("details")).toBeNull();
});

it("shows his list, and keeps it on screen when a save fails", async () => {
  await show(week({ myList: [{ id: "row-1", key: "p2", name: "Bait", status: "asked", wantedPrice: 20, priceNow: 22, readOn: "2026-12-27" }] }));
  const row = screen.getByRole("heading", { name: "Bait" }).closest("div").parentElement;
  expect(within(row).getByText("Asked Mark")).toBeInTheDocument();
  expect(within(row).queryByRole("button", { name: "I asked Mark" })).toBeNull();
  adminFetch.mockRejectedValueOnce(new Error("Could not save"));
  fireEvent.click(within(row).getByRole("button", { name: "Done" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("heading", { name: "Bait" })).toBeInTheDocument();
});
