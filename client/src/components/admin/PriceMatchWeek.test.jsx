// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch, refresh } = vi.hoisted(() => ({ adminFetch: vi.fn(), refresh: { callback: null } }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: (callback) => { refresh.callback = callback; } }));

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

// A vendor's link can come from a price sheet's URL column, saved as typed, so without "https://" too. The browser
// would read that as a page of the portal: no place to send a tap.
it("links to the cheaper listing only when its saved link is a web address", async () => {
  const best = (url) => ({ ...finding().best, url });
  await show(week({ week: [finding({ best: best("https://example.test/item") }), finding({ key: "p2", name: "Other SC", size: "null|16", best: best("example.test/item") })] }));
  expect(screen.getAllByText(/Approved generic: Quillmark SC/)).toHaveLength(2);
  const links = screen.getAllByRole("link", { name: "See it" });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute("href", "https://example.test/item");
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
  // Said on the row that was tapped: the top of the page can be screens away.
  expect(await within(row).findByRole("alert")).toHaveTextContent("Could not save");
  expect(screen.getByRole("heading", { name: "Bait" })).toBeInTheDocument();
});

it("keeps every button in place, greyed, while a choice saves", async () => {
  await show(week({ week: [finding()], myList: [{ id: "row-1", key: "p2", name: "Bait", status: "open" }] }));
  let land;
  adminFetch.mockImplementationOnce(() => new Promise((resolve) => { land = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  for (const name of ["Add to my list for Mark", "Skip", "I asked Mark", "Done", "Remove"]) expect(screen.getByRole("button", { name })).toBeDisabled();
  land({ ok: true });
  await waitFor(() => expect(screen.getByRole("button", { name: "Skip" })).toBeEnabled());
});

it("says on the row when a choice was saved but the list could not be read again", async () => {
  await show(week({ week: [finding()] }));
  adminFetch.mockImplementation((path) => (path.endsWith("/week") ? Promise.reject(new Error("Server is down")) : Promise.resolve({ ok: true })));
  fireEvent.click(screen.getByRole("button", { name: "Skip" }));
  const row = screen.getByRole("heading", { name: "Zorvex SC, 32 fl oz" }).closest("div").parentElement;
  expect(await within(row).findByRole("alert")).toHaveTextContent("Saved, but this list did not refresh.");
  expect(screen.getByText("Server is down")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
});

it("does not put the old week back when a read that started before a save lands after it", async () => {
  const before = week({ week: [finding()] });
  await show(before);
  let landOld;
  adminFetch.mockImplementationOnce(() => new Promise((resolve) => { landOld = resolve; })); // the five-minute read, still out
  const old = refresh.callback();
  adminFetch.mockImplementation((path) => Promise.resolve(path.endsWith("/week") ? week({ myList: [{ id: "row-1", key: "p1", name: "Zorvex SC", status: "open" }] }) : { ok: true }));
  fireEvent.click(screen.getByRole("button", { name: "Add to my list for Mark" }));
  expect(await screen.findByRole("button", { name: "I asked Mark" })).toBeInTheDocument();
  landOld(before);
  await act(async () => { await old; });
  expect(screen.getByRole("button", { name: "I asked Mark" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
});

it("names the SiteOne invoices the totals leave out", async () => {
  await show(week({ skipped: [{ invoice: "INV-7", reason: "no_tax", receivedOn: "2026-12-03" }, { invoice: "INV-9", reason: "totals", receivedOn: "2026-12-09" }] }));
  expect(screen.getByText("2 SiteOne invoices are left out of these totals: INV-7 (Dec 3), INV-9 (Dec 9)")).toBeInTheDocument();
  cleanup();
  await show(week({ skipped: [{ invoice: "INV-7", reason: "no_tax", receivedOn: "2026-12-03" }] }));
  expect(screen.getByText("1 SiteOne invoice is left out of these totals: INV-7 (Dec 3)")).toBeInTheDocument();
  cleanup();
  await show(week({ skipped: [] }));
  expect(screen.queryByText(/left out/)).toBeNull();
});

it("puts a search result on the list as the server names it, says so, and offers it again once it is off", async () => {
  const ask = { offerId: "o1", key: "p1", size: "null|78", itemNumber: "ZX-1", name: "Zorvex SC, 78 oz", seenPrice: 99, wantedPrice: 86, wantedFrom: "Other Store" };
  const offer = { id: "o1", name: "Zorvex SC", generic: false, action: "buy", store: "Other Store", price: 86, delivered: 86, deliveryKnown: true, shipping: null, rate: 1.1, per: "oz", pack: "78 oz", checkedOn: "2026-12-20", lessThanPaid: 13 };
  let myList = [];
  const row = { id: "row1", key: "item:ZX-1", itemNumber: "ZX-1", size: null, name: ask.name, status: "open", wantedPrice: 86 }; // as a price sheet names it
  adminFetch.mockImplementation(async (path, options) => {
    if (path.includes("/search")) return { matches: [], result: { product: { id: "p1", name: "Zorvex SC", genericOf: [] }, offers: [offer], best: "o1", paid: [], ask } };
    if (path.endsWith("/week")) return week({ myList });
    myList = JSON.parse(options.body).status === "open" ? [row] : [];
    return { item: row };
  });
  render(<PriceMatchWeek />);
  await screen.findByRole("heading", { name: "My list for Mark" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a better price" }), { target: { value: "zorvex" } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add to my list for Mark" }));
  expect(await screen.findByText("On your list for Mark")).toBeInTheDocument();
  const sent = JSON.parse(adminFetch.mock.calls.find(([, options]) => options)[1].body);
  expect(sent).toEqual({ key: "p1", size: "null|78", itemNumber: "ZX-1", name: "Zorvex SC, 78 oz", seenPrice: 99, wantedPrice: 86, wantedFrom: "Other Store", status: "open" });
  expect(screen.getByText("You want $86.00")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(await screen.findByRole("button", { name: "Add to my list for Mark" })).toBeInTheDocument();
});

it("knows a search result that was put on the list from the week", async () => {
  const ask = { offerId: "o1", key: "p1", size: "null|32", itemNumber: null, name: "Zorvex SC, 32 oz", seenPrice: 100, wantedPrice: 88, wantedFrom: "Other Store" };
  const offer = { id: "o1", name: "Zorvex SC", generic: false, action: "buy", store: "Other Store", price: 88, delivered: 88, deliveryKnown: true, shipping: null, rate: 2.75, per: "oz", pack: "32 oz", checkedOn: "2026-12-20", lessThanPaid: 12 };
  let current = week({ week: [finding({ itemNumber: null })], myList: [{ id: "r0", key: "p1", size: "null|16", itemNumber: null, name: "Zorvex SC, 16 oz", status: "open" }] });
  adminFetch.mockImplementation(async (path, options) => {
    if (path.includes("/search")) return { matches: [], result: { product: { id: "p1", name: "Zorvex SC", genericOf: [] }, offers: [offer], best: "o1", paid: [], ask } };
    if (options) current = week({ myList: [{ ...JSON.parse(options.body), id: "r1" }] });
    return current;
  });
  render(<PriceMatchWeek />);
  await screen.findByRole("heading", { name: "My list for Mark" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a better price" }), { target: { value: "zorvex" } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  await screen.findByText("Best price");
  const [, fromWeek] = screen.getAllByRole("button", { name: "Add to my list for Mark" }); // another size on the list is another item
  fireEvent.click(fromWeek);
  expect(await screen.findByText("On your list for Mark")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add to my list for Mark" })).toBeNull();
});

it("says of each generic whether it costs less than its brand, and lists the ones without a price apart", async () => {
  const price = (delivered) => ({ delivered, pack: "1 qt", store: "Seller", rate: delivered / 32, per: "oz" });
  const pair = (generic, extra) => ({ brandId: "b", brand: "Zorvex SC", generic, on: true, verdict: "cheaper", brandPrice: price(100), genericPrice: price(80), lessPct: 0.2, ...extra });
  await show(week({ generics: {
    pairs: [pair("Dear", { verdict: "not_cheaper", genericPrice: price(110), lessPct: -0.1 }), pair("Good"), pair("Unread", { verdict: "no_price", brandPrice: null, genericPrice: null, lessPct: null })],
    possible: [{ product: "Brindle", possible: "Copycat", price: price(50), possiblePrice: price(25), lessPct: 0.5 }],
  } }));
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Good", "Dear", "Possible new ones, not approved"]);
  expect(screen.getByText("20% cheaper")).toBeInTheDocument();
  expect(screen.getByText("Do not use")).toBeInTheDocument();
  expect(screen.getByText("Still switched on")).toBeInTheDocument();
  expect(screen.getByText("No price we can buy at now, do not buy yet (1)")).toBeInTheDocument();
  expect(screen.getByText("Copycat for Brindle: $25.00 for 1 qt at Seller, $0.78 an ounce, 50% less")).toBeInTheDocument();
});
