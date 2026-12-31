// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch, refresh } = vi.hoisted(() => ({ adminFetch: vi.fn(), refresh: { callback: null } }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: (callback) => { refresh.callback = callback; } }));

import PriceMatchWeek from "./PriceMatchWeek";
import { forgetProductPhotos } from "../../lib/productPhotos";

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
  await screen.findByText(/^We spent/);
};

// The product pictures are read by id, once for the screen. Each test says which ids have one.
const photos = (byId = {}) => {
  forgetProductPhotos();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ photos: byId }) })));
};
const pictures = () => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src"));

beforeEach(() => { adminFetch.mockReset(); photos(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("says how many prices each store gave, or why it gave none", async () => {
  await show(week({ stores: [{ store: "Zorvex Supply", prices: 14, reason: null, on: "2026-12-30" }, { store: "Quill Shop", prices: 0, reason: "blocked", on: "2026-12-29" }] }));
  expect(screen.getByText("1 of 2 gave a price")).toBeInTheDocument();
  expect(screen.getByText("Zorvex Supply: 14 prices, Dec 30")).toBeInTheDocument();
  expect(screen.getByText("Quill Shop: Turned our check away, Dec 29")).toBeInTheDocument();
});

it.each([["no_candidate", "No price found"], ["non_usd", "Its price is not in US dollars"], ["no_proof_url", "Gave no page to prove its price"], ["unverified", "No exact match for our product and size"]])("a store with no price says why: %s", async (reason, words) => {
  await show(week({ stores: [{ store: "Quill Shop", prices: 0, reason, on: "2026-12-29" }] }));
  expect(screen.getByText(`Quill Shop: ${words}, Dec 29`)).toBeInTheDocument();
});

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
  expect(screen.queryByRole("button", { name: "Bought" })).toBeNull();
});

it("saves the choice with the price he saw and the price he wants, then reads the week again", async () => {
  await show(week({ week: [finding({ best: { price: 80, vendor: "Seller", generic: null, action: "buy", url: null, shipping: { amount: 9, basis: "estimated" } } })] }));
  expect(screen.getByText(/shipping is an estimate/)).toBeInTheDocument();
  expect(screen.queryByText(/Ask Mark for/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Bought" }));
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
  expect(within(row).queryByRole("button", { name: "Asked" })).toBeNull();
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
  for (const name of ["Add to list", "Skip", "Asked", "Done", "Remove"]) expect(screen.getByRole("button", { name })).toBeDisabled();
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
  fireEvent.click(screen.getByRole("button", { name: "Add to list" }));
  expect(await screen.findByRole("button", { name: "Asked" })).toBeInTheDocument();
  landOld(before);
  await act(async () => { await old; });
  expect(screen.getByRole("button", { name: "Asked" })).toBeInTheDocument();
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
  await screen.findByText(/^We spent/);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a better price" }), { target: { value: "zorvex" } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add to list" }));
  expect(await screen.findByText("On your list for Mark")).toBeInTheDocument();
  const sent = JSON.parse(adminFetch.mock.calls.find(([, options]) => options)[1].body);
  expect(sent).toEqual({ key: "p1", size: "null|78", itemNumber: "ZX-1", name: "Zorvex SC, 78 oz", seenPrice: 99, wantedPrice: 86, wantedFrom: "Other Store", status: "open" });
  expect(screen.getByText("You want $86.00")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(await screen.findByRole("button", { name: "Add to list" })).toBeInTheDocument();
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
  await screen.findByText(/^We spent/);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a better price" }), { target: { value: "zorvex" } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  await screen.findByText("Best price");
  const [, fromWeek] = screen.getAllByRole("button", { name: "Add to list" }); // another size on the list is another item
  fireEvent.click(fromWeek);
  expect(await screen.findByText("On your list for Mark")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add to list" })).toBeNull();
});

it("says of each generic whether it costs less than its brand, and lists the ones without a price apart", async () => {
  const price = (delivered) => ({ delivered, pack: "1 qt", store: "Seller", rate: delivered / 32, per: "oz" });
  const pair = (generic, extra) => ({ brandId: "b", brand: "Zorvex SC", generic, on: true, verdict: "cheaper", brandPrice: price(100), genericPrice: price(80), lessPct: 0.2, ...extra });
  await show(week({ generics: {
    pairs: [
      pair("Good"), pair("Best", { lessPct: 0.4 }), pair("Idle", { on: false, lessPct: 0.3 }), pair("Dear", { verdict: "not_cheaper", genericPrice: price(110), lessPct: -0.1 }),
      pair("Unread", { verdict: "no_price", brandPrice: null, genericPrice: null, lessPct: null }),
    ],
    possible: [{ product: "Brindle", possible: "Copycat", price: price(50), possiblePrice: price(25), lessPct: 0.5 }],
  } }));
  // What needs a decision first: in use and not cheaper, then cheaper and switched off. Then the biggest saving.
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Dear", "Idle", "Best", "Good", "Possible new ones, not approved"]);
  expect(screen.getByText("Switched off now")).toBeInTheDocument();
  expect(screen.getAllByText("20% cheaper")).toHaveLength(1);
  expect(screen.getByText("Do not use")).toBeInTheDocument();
  expect(screen.getByText("Still switched on")).toBeInTheDocument();
  expect(screen.getByText("No price we can buy at now, do not buy yet (1)")).toBeInTheDocument();
  expect(screen.getByText("Copycat for Brindle: $25.00 for 1 qt at Seller, $0.78 an ounce, 50% less")).toBeInTheDocument();
});

it("leaves out a section with nothing in it, with no sentence in its place", async () => {
  await show(week({ generics: { pairs: [], possible: [] }, watch: { endingSoon: [], wentUp: [
    { itemNumber: "A", name: "Only on a sheet", boughtInYear: 0, price: 64, up: { quote: 4 }, quote: { price: 60, expiresOn: "2026-12-02", ended: true }, last: paid(50, "2026-12-01") },
  ] } }));
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Went up at SiteOne"]);
  for (const words of [/Nothing/, /No generic/, /Emailed to you/]) expect(screen.queryByText(words)).toBeNull();
  expect(screen.getByText("On Mark's sheets, not bought this year (1)")).toBeInTheDocument();
});

it("says no totals for a month with nothing bought, so there is no row of zeros", async () => {
  adminFetch.mockResolvedValue(week({ spent: 0, overpaid: 0, overpaidPct: null, myList: [{ id: "row-1", key: "p2", name: "Bait", status: "open" }] }));
  render(<PriceMatchWeek />);
  await screen.findByRole("heading", { name: "My list for Mark" });
  expect(screen.queryByText(/We spent/)).toBeNull();
});

it("puts an item's choices on one row: the first is the yellow one, the others white, and three of them swipe", async () => {
  const buy = { price: 80, vendor: "Seller", generic: null, action: "buy", url: "https://seller.example/zorvex", shipping: null };
  await show(week({ week: [finding({ best: buy })], myList: [{ id: "row-1", key: "p2", name: "Bait", status: "asked" }] }));
  const three = screen.getByRole("group", { name: "Zorvex SC, 32 fl oz choices" });
  expect(within(three).getAllByRole("button").map((button) => button.textContent)).toEqual(["Add to list", "Bought", "Skip"]);
  expect(three).toHaveClass("u-mobile-slider");
  expect(within(three).getByRole("button", { name: "Add to list" })).toHaveClass("ui-btn-primary");
  for (const name of ["Bought", "Skip"]) expect(within(three).getByRole("button", { name })).not.toHaveClass("ui-btn-primary");
  const two = screen.getByRole("group", { name: "Bait choices" }); // already asked: Done is the next step
  expect(within(two).getAllByRole("button").map((button) => button.textContent)).toEqual(["Done", "Remove"]);
  expect(two).not.toHaveClass("u-mobile-slider");
  expect(within(two).getByRole("button", { name: "Done" })).toHaveClass("ui-btn-primary");
  expect(screen.getByRole("link", { name: "See it" })).toHaveAttribute("href", "https://seller.example/zorvex");
});

it("shows the email part it is given between his list and the generics, also before the week has loaded", async () => {
  let land;
  adminFetch.mockImplementation(() => new Promise((resolve) => { land = resolve; }));
  render(<PriceMatchWeek><p>The email part</p></PriceMatchWeek>);
  expect(screen.getByText("The email part")).toBeInTheDocument();
  const price = { delivered: 80, pack: "1 qt", store: "Seller", rate: 2.5, per: "oz" };
  await act(async () => land(week({
    myList: [{ id: "row-1", key: "p2", name: "Bait", status: "open" }],
    generics: { pairs: [{ brandId: "b", brand: "Zorvex SC", generic: "Good", on: true, verdict: "cheaper", brandPrice: price, genericPrice: price, lessPct: 0.2 }], possible: [] },
    points: { available: 2000, readOn: "2026-12-01" },
  })));
  const order = [screen.getByRole("heading", { name: "My list for Mark" }), screen.getByText("The email part"), screen.getByRole("heading", { name: "Generics against their brand" }), screen.getByText("2,500 more SiteOne points are needed to cash in")];
  for (let i = 1; i < order.length; i += 1) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("draws the SiteOne points as a bar against the 4,500 to cash in: what is missing on top, each number once", async () => {
  await show(week({ points: { available: 2000, readOn: "2026-12-01" } }));
  const chart = screen.getByRole("figure");
  expect(chart).toHaveTextContent("2,500 more SiteOne points are needed to cash in");
  expect(chart).toHaveTextContent("Points against the 4,500 needed, read Dec 1");
  expect(chart).toHaveTextContent("Points now2,000");
  expect(chart.textContent.match(/2,000|2,500|4,500/g)).toEqual(["2,500", "4,500", "2,000"]);
  expect(chart.querySelector(".waves-chart-mark")).toHaveStyle({ width: `${(2000 / 4500) * 100}%` });
  expect(screen.queryByRole("heading", { name: "SiteOne points" })).toBeNull();
});

it("says the points are enough once they reach 4,500, with a full bar and no reading day when none is known", async () => {
  await show(week({ points: { available: 4620, readOn: null } }));
  const chart = screen.getByRole("figure");
  expect(chart).toHaveTextContent("The SiteOne points are enough to cash in");
  expect(chart).toHaveTextContent("Points against the 4,500 needed");
  expect(chart).not.toHaveTextContent("read");
  expect(chart.querySelector(".waves-chart-mark")).toHaveStyle({ width: "100%" });
});

it("shows each catalog product's own picture beside its name, by its id; a line outside the catalog keeps the space, and what we never bought has no place for one", async () => {
  photos({ a: "https://signed.example/a", b: "https://signed.example/b", g: "https://signed.example/g" });
  const price = { delivered: 80, pack: "1 qt", store: "Seller", rate: 2.5, per: "oz" };
  const rise = (extra) => ({ price: 64, up: { quote: 4 }, quote: { price: 60, expiresOn: "2026-12-02", ended: true }, ...extra });
  await show(week({
    week: [finding({ productId: "a" }), finding({ key: "t1", name: "Loose bag", title: "Loose bag", size: "x", productId: null })],
    rest: [{ key: "r1", size: "s", productId: "b", name: "Small one", latest: paid(30, "2026-12-01"), overpaidPerUnit: 0, best: null }],
    watch: { endingSoon: [], wentUp: [rise({ itemNumber: "ZX-2", name: "Bought regulator", productId: "b", boughtInYear: 2 }), rise({ itemNumber: "ZX-3", name: "Sheet item", productId: null, boughtInYear: 0 })] },
    myList: [{ id: "row-1", key: "a", productId: "a", name: "Listed bait", status: "open" }],
    generics: { pairs: [{ brandId: "a", genericId: "g", brand: "Zorvex SC", generic: "Quillmark SC", on: true, verdict: "cheaper", brandPrice: price, genericPrice: price, lessPct: 0.2 }], possible: [] },
  }));
  await waitFor(() => expect(pictures()).toEqual(["a", "b", "b", "a", "g"].map((id) => `https://signed.example/${id}`)));
  expect(fetch).toHaveBeenCalledTimes(1);
  // A tap on a picture shows it large, under the product's name.
  expect(screen.getByRole("button", { name: "Enlarge picture of Zorvex SC, 32 fl oz" })).toBeInTheDocument();
  // Names line up in a list of catalog products: the line without a picture keeps its place for one.
  const place = (name) => screen.getByRole("heading", { name }).closest(".p-4").querySelector(".w-11");
  expect(place("Loose bag")).toBeEmptyDOMElement();
  expect(place("Sheet item")).toBeNull();
});
