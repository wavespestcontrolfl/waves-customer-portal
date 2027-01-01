// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../utils/admin-fetch", () => ({ adminFetch }));

import PriceMatchSearch from "./PriceMatchSearch";
import { forgetProductPhotos } from "../../lib/productPhotos";

const offer = (extra = {}) => ({
  id: "o1", name: "Zorvex SC", generic: false, action: "buy", store: "SiteOne", branch: null, seller: null, price: 99, delivered: 99, deliveryKnown: true, lessThanPaid: null, pack: "78 oz",
  shipping: { amount: 0, estimated: false }, rate: 99 / 78, per: "oz", url: "https://store.example/z", checkedOn: "2026-12-20", found: false, ...extra,
});
const result = (extra = {}) => ({ product: { id: "p1", name: "Zorvex SC", genericOf: [] }, offers: [offer()], best: "o1", paid: [], ...extra });
const ask = async (text) => {
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a better price" }), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
  await screen.findByRole("button", { name: "Find" });
};
const lines = () => within(screen.getByRole("list", { name: "Prices" })).getAllByRole("listitem");

// The product pictures are read by id, once. "p1" and "m1" have one.
beforeEach(() => {
  adminFetch.mockReset();
  forgetProductPhotos();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ photos: { p1: "https://signed.example/p1", m1: "https://signed.example/m1" } }) })));
  render(<PriceMatchSearch />);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("shows what we pay, each price per ounce, and marks only the best one", async () => {
  adminFetch.mockResolvedValue({ matches: [], result: result({
    offers: [offer({ id: "o2", name: "Quillmark SC", generic: true, brand: "Zorvex SC", approvedOn: "2026-12-02", price: 86, delivered: 86, lessThanPaid: 13, rate: 86 / 78 }), offer({ branch: "Sarasota" })], best: "o2",
    paid: [{ name: "Zorvex SC", title: "Zorvex", price: 99, on: "2026-12-23", perOz: 99 / 78 }],
  }) });
  await ask(" zorvex sc ");
  expect(adminFetch).toHaveBeenCalledWith("/admin/price-match/search?q=zorvex+sc");
  expect(screen.getByText("We last paid SiteOne $99.00 ($1.27 an oz) for Zorvex SC on Dec 23")).toBeInTheDocument();
  const [first, second] = lines();
  expect(first).toHaveTextContent("Quillmark SC");
  expect(first).toHaveTextContent("$86.00 delivered for 78 oz, $1.10 an oz$13.00 less than we last paid");
  expect(first).toHaveTextContent("Generic, same ingredient as Zorvex SC. You approved it Dec 2.");
  expect(within(first).getByText("Best price")).toBeInTheDocument();
  expect(within(second).queryByText("Best price")).toBeNull();
  expect(second).toHaveTextContent("SiteOne, Sarasota · no delivery cost · checked Dec 20");
});

it("says why a cheap price is not the best: a guessed delivery, another seller, a generic we may not buy yet", async () => {
  adminFetch.mockResolvedValue({ matches: [], result: result({ best: null, offers: [
    offer({ shipping: { amount: 15, estimated: true }, delivered: 114, rate: 114 / 78, lessThanPaid: -15, found: true }), offer({ id: "o3", seller: "Somebody LLC", shipping: { amount: 0, estimated: true } }), offer({ id: "o4", generic: true, action: "ask_match", brand: "Zorvex SC", approvedOn: "2026-12-02", url: "javascript:alert(1)" }),
    offer({ id: "o5", generic: true, action: "ask_match", approvedOn: null }), offer({ id: "o6", action: "ask_match", deliveryKnown: false, shipping: null, rate: null, pack: null }),
    offer({ id: "o8", store: "Google Shopping", seller: "DoMyOwn", sellerKnown: true }), offer({ id: "o7", generic: true, action: "not_cheaper", brand: "Zorvex SC", approvedOn: "2026-12-02" }),
  ] }) });
  await ask("zorvex");
  const [guess, seller, generic, takenBack, unnamed, known, dearer] = lines();
  expect(guess).toHaveTextContent("$114.00 delivered for 78 oz, $1.46 an oz$15.00 more than we last paid");
  expect(guess).toHaveTextContent("$99.00 plus about $15.00 delivery, our guess · checked Dec 20 by the weekly check");
  expect(seller).toHaveTextContent("delivery probably free, our guess");
  expect(seller).toHaveTextContent("Sold by Somebody LLC, not by the store");
  expect(seller).toHaveTextContent("Check it first.");
  expect(known).toHaveTextContent("Sold by DoMyOwn.");
  expect(known).not.toHaveTextContent("Check it first");
  expect(generic).toHaveTextContent("Not ready to buy yet. Ask Mark to match it");
  expect(takenBack).toHaveTextContent("Not an approved generic now. Do not buy it.");
  expect(takenBack).not.toHaveTextContent("same ingredient");
  expect(unnamed).toHaveTextContent("$99.00 before delivery");
  expect(unnamed).toHaveTextContent("delivery cost not known");
  expect(unnamed).toHaveTextContent("does not say if it is the brand or a generic");
  expect(dearer).toHaveTextContent("Not shown to cost less than its brand. Do not buy it.");
  expect(within(generic).queryByRole("link")).toBeNull();
  expect(screen.getByText(/No clear best price yet/)).toBeInTheDocument();
});

it("asks which one when the words fit several, and searches the one tapped", async () => {
  adminFetch.mockResolvedValueOnce({ matches: [{ id: "a", name: "Zorvex SC" }, { id: "b", name: "Zorvex Plus" }], result: null });
  await ask("zorvex");
  expect(screen.getByText("Which one?")).toBeInTheDocument();
  adminFetch.mockResolvedValueOnce({ matches: [], result: result({ product: { id: "b", name: "Zorvex Plus", genericOf: [] }, offers: [], best: null }) });
  fireEvent.click(screen.getByRole("button", { name: "Zorvex Plus" }));
  expect(await screen.findByText(/We have no price for Zorvex Plus from the last 90 days/)).toBeInTheDocument();
  expect(adminFetch).toHaveBeenLastCalledWith("/admin/price-match/search?id=b");
});

it("says when nothing has that name, and shows a failed search as failed, not as nothing found", async () => {
  adminFetch.mockResolvedValueOnce({ matches: [], result: null });
  await ask("no such thing");
  expect(screen.getByText("Nothing in inventory has that name or number.")).toBeInTheDocument();
  adminFetch.mockRejectedValueOnce(new Error("Server is down"));
  await ask("zorvex");
  expect(screen.getByText("Server is down")).toBeInTheDocument();
  expect(screen.queryByText(/Nothing in inventory/)).toBeNull();
});

it("shows a deal email beside the prices as something to check, never as a saving", async () => {
  adminFetch.mockResolvedValue({ matches: [], result: result({ deals: [
    { store: "DoMyOwn", subject: "Winter sale", receivedOn: "2026-12-22", endsOn: null, codes: [], namesItem: true, wholeOrder: false },
    { store: "Sprayer Depot", subject: "Cyber Monday", receivedOn: "2026-11-30", endsOn: "2026-12-01", codes: ["BFCM5", "BFCM8"], namesItem: false, wholeOrder: true },
  ] }) });
  await ask("zorvex");
  const [named, order] = within(screen.getByRole("list", { name: "Deals" })).getAllByRole("listitem");
  expect(named).toHaveTextContent("Deal email from DoMyOwn, Dec 22: Winter saleNames this item. Check that the sale covers it. No end date given. Not counted in the prices below.");
  expect(order).toHaveTextContent("For a whole order. Check its terms. Ends Dec 1. Not tested: codes BFCM5, BFCM8. Not counted in the prices below.");
  expect(lines()[0]).toHaveTextContent("$99.00 delivered");
});

it("says beside the button when adding a result to the list did not go through", async () => {
  cleanup();
  const wanted = { offerId: "o1", key: "p1", size: "null|78", itemNumber: "ZX-1", name: "Zorvex SC, 78 oz", seenPrice: 99, wantedPrice: 86, wantedFrom: "Other Store" };
  const list = { rows: [], busy: false, decide: vi.fn(), failed: { at: "search o1", message: "Could not save that. Try again." } };
  adminFetch.mockResolvedValue({ matches: [], result: result({ ask: wanted }) });
  render(<PriceMatchSearch list={list} />);
  await ask("zorvex");
  const [line] = lines();
  expect(within(line).getByRole("alert")).toHaveTextContent("Could not save that. Try again.");
  fireEvent.click(within(line).getByRole("button", { name: "Add to list" }));
  expect(list.decide).toHaveBeenCalledWith({ key: "p1", size: "null|78", itemNumber: "ZX-1", name: "Zorvex SC, 78 oz", seenPrice: 99, wantedPrice: 86, wantedFrom: "Other Store", status: "open" }, "search o1");
});

it("shows the picture of the product found and of each one it could also be, by its id", async () => {
  adminFetch.mockResolvedValue({ matches: [{ id: "m1", name: "Zorvex Foam" }, { id: "m2", name: "Zorvex Granules" }], result: result() });
  await ask("zorvex");
  const src = (root) => [...root.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  await screen.findByRole("button", { name: "Enlarge picture of Zorvex SC" });
  expect(src(screen.getByRole("heading", { name: "Zorvex SC", level: 2 }).closest(".flex"))).toEqual(["https://signed.example/p1"]);
  // In a line that is itself a button the picture is not a second button.
  const foam = screen.getByRole("button", { name: "Zorvex Foam" });
  expect(src(foam)).toEqual(["https://signed.example/m1"]);
  expect(within(foam).queryByRole("button")).toBeNull();
  expect(src(screen.getByRole("button", { name: "Zorvex Granules" }))).toEqual([]);
});
