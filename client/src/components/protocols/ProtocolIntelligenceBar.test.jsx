// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import ProtocolIntelligenceBar from "./ProtocolIntelligenceBar";
import { matchingProducts, productSearch } from "./fieldProductSearch";

import { adminFetch } from "../../lib/adminFetch";
import { DICTATED_EVENT, insertDictatedText } from "../../lib/dictationInsert";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
const services = [
  { id: "one", name: "Monthly service", category: "mosquito", available: true },
  { id: "two", name: "Lawn visit", category: "lawn_care", available: true, checklist: true },
];
const products = [
  { id: "a", product: "Training A", formulation: "Liquid" },
  { id: "b", product: "Training B", formulation: "Dust" },
];
const directions = [
  { useSite: "Turf", targets: "Ants", method: "Backpack", quote: "Reviewed passage", context: [
    { kind: "heading", quote: "Source column title", page: 1, url: "https://example.test/a.pdf#page=1" },
    { kind: "restriction", quote: "Source limit", page: 8, url: "https://example.test/a.pdf#page=8" },
  ], url: "https://example.test/a.pdf#page=2", page: 2 },
  { useSite: "Trees", targets: "Fire ants", method: "Sprinkler", quote: "Other use", url: "https://example.test/a.pdf#page=3", page: 3 },
];
adminFetch.mockImplementation(async url => {
  const params = new URL(url, "https://example.test").searchParams;
  if (params.has("services")) return { ok: true, json: async () => ({ services, products }) };
  const id = params.get("productId");
  const data = params.get("serviceId") === "two" ?
    { service: services[1], safetyRules: ["Check access."], primaryLines: ["Walk the site."], secondaryLines: ["Log findings."] } :
    { products: products.filter(p => !id || p.id === id).map(p => ({ ...p, directions: p.id === "a" ? directions : [],
      labelUrl: "https://example.test/" + p.id + ".pdf" })) };
  return { ok: true, json: async () => ({ available: true, ...data }) };
});

afterEach(cleanup);

it("opens Inventory's category link as a search, finds other services by name and has no category or month pickers", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams("category=mosquito")} />);
  const search = screen.getByRole("searchbox");
  expect(search).toHaveValue("Mosquito");
  expect(await screen.findByText("Monthly service")).toBeVisible();
  expect(screen.queryByText("Lawn visit")).toBeNull();
  expect(search).not.toHaveAttribute("placeholder");
  fireEvent.change(search, { target: { value: "Lawn" } });
  expect(screen.getByText("Lawn visit")).toBeVisible();
  expect(screen.queryByText("Monthly service")).toBeNull();
  fireEvent.change(search, { target: { value: "" } });
  expect(screen.getByText("Lawn visit")).toBeVisible();
  expect(screen.getByText("Monthly service")).toBeVisible();
  expect(screen.queryByRole("group", { name: "Service category" })).toBeNull();
  expect(screen.queryByLabelText("Protocol month")).toBeNull();
  expect(screen.queryByText(/Search by service/)).toBeNull();
});

function ask(value) {
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
  fireEvent.submit(screen.getByRole("form", { name: "Protocol search" }));
}

it("looks up a product without a service and matches site, pest and equipment on one quoted page", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  ask("Training A mix rate for ants on turf with backpack");
  expect(await screen.findByText("Reviewed passage")).toBeVisible();
  expect(screen.queryByText("Other use")).toBeNull();
  expect(screen.getByRole("link", { name: "Label · Page 2" })).toHaveAttribute("href", "https://example.test/a.pdf#page=2");
  expect(screen.getByText("Source column title")).toBeVisible();
  expect(screen.getByRole("link", { name: "Restriction · Page 8" })).toHaveAttribute("href", "https://example.test/a.pdf#page=8");
  for (const q of ["rate for fire ants on turf", "rate with sprinkler on turf", "rate for ants on trees",
    "how much for 5 gallons", "rate for mites", "rate not for ants", "rate for reviewed passage"]) {
    ask(q);
    expect(await screen.findByText(/No reviewed match/)).toBeVisible();
    expect(screen.queryByText("Reviewed passage")).toBeNull();
    expect(screen.queryByText("Source limit")).toBeNull();
    expect(screen.queryByText("Other use")).toBeNull();
    expect(screen.getByRole("link", { name: "Label" })).toHaveAttribute("href", "https://example.test/a.pdf");
  }
  ask("Training B mix rate");
  expect(await screen.findByText(/Rate not verified/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Label" })).toHaveAttribute("href", "https://example.test/b.pdf");
});

it("requires a product choice for a partial name and opens a checklist without treatment controls", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  ask("Training rate");
  expect(screen.getByText("Choose the exact product.")).toBeVisible();
  expect(screen.queryByText("Reviewed passage")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Training B/ }));
  expect(await screen.findByRole("link", { name: "Label" })).toHaveAttribute("href", "https://example.test/b.pdf");
  fireEvent.click(screen.getByText("Lawn visit"));
  expect(await screen.findByText("Walk the site.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Download Lawn visit checklist" })).toBeEnabled();
  expect(screen.queryByText("Mix rate")).toBeNull();
  expect(screen.queryByRole("link", { name: "Label" })).toBeNull();
});

it("opens a document-only reference without a product lookup or an inferred rate", async () => {
  const reference = { product: "Training Dust", epa: "123-123", documentOnly: true, id: "document-123-123",
    labelUrl: "https://example.test/dust.pdf", sdsUrl: "https://example.test/safety.pdf",
    sections: [{ title: "Applications", page: 5 }] };
  adminFetch.mockClear();
  adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ services, products, references: [reference] }) });
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "EPA 123-123" } });
  fireEvent.click(screen.getByRole("button", { name: /Training Dust/ }));
  expect(screen.getByRole("link", { name: "Applications · p. 5" })).toHaveAttribute("href", reference.labelUrl + "#page=5");
  expect(screen.getByRole("link", { name: "Safety sheet" })).toHaveAttribute("href", reference.sdsUrl);
  fireEvent.click(screen.getByRole("button", { name: "Mix rate" }));
  expect(screen.getByText(/Rate not verified/)).toBeVisible();
  expect(screen.queryByText(/Applications/)).toBeNull();
  expect(adminFetch).toHaveBeenCalledTimes(1);
});

it("leaves short names as suggestions and distinguishes the archived registration", async () => {
  const current = { ...products[0], epa: "100-1", searchAlias: "Other title" };
  const archived = { product: current.product, epa: "100-2", documentOnly: true, id: "document-100-2",
    labelUrl: "https://example.test/old.pdf", archived: true, documentNote: "Check the container." };
  adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ services, products: [current], references: [archived] }) });
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Other title mix rate" } });
  fireEvent.submit(search.closest("form"));
  expect(screen.getByText("Choose the exact product.")).toBeVisible();
  expect(screen.getByRole("button", { name: /Training A.*100-1/ })).toBeVisible();
  fireEvent.change(search, { target: { value: "Training A" } });
  fireEvent.submit(search.closest("form"));
  fireEvent.click(screen.getByRole("button", { name: /100-2.*Archived/ }));
  expect(screen.getByText(archived.documentNote)).toBeVisible();
  expect(screen.getByRole("link", { name: "Archived label" })).toHaveAttribute("href", archived.labelUrl);
  expect(screen.queryByText("Reviewed passage")).toBeNull();
});

it("keeps use restrictions when choosing a partial product and switching between Label and Mix rate", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  for (const question of ["Training rate for mites", "Training on trees for ants", "Training rate for 5 gallons",
    "Training rate with sprinkler on turf", "Training rate for ants not on turf"]) {
    ask(question);
    fireEvent.click(screen.getByRole("button", { name: /Training A/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Mix rate" }));
    expect(await screen.findByText(/No reviewed match/)).toBeVisible();
    expect(screen.queryByText("Reviewed passage")).toBeNull();
    expect(screen.queryByText("Other use")).toBeNull();
  }
  ask("Training rate for ants on turf with backpack");
  fireEvent.click(screen.getByRole("button", { name: /Training A/ }));
  fireEvent.click(screen.getByRole("button", { name: "Mix rate" }));
  expect(await screen.findByText("Reviewed passage")).toBeVisible();
  expect(screen.queryByText("Other use")).toBeNull();
});

it("requires an explicit use for broad lookups and clears the opened rate on switches", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  ask("Training A mix rate");
  const first = await screen.findByRole("button", { name: /Turf.*Ants.*Backpack/ });
  expect(screen.queryByText("Reviewed passage")).toBeNull();
  expect(screen.queryByText("Other use")).toBeNull();
  fireEvent.click(first);
  expect(first).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Source limit")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /Trees.*Fire ants/ }));
  expect(screen.getByText("Other use")).toBeVisible();
  expect(screen.queryByText("Source limit")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Label" }));
  fireEvent.click(screen.getByRole("button", { name: "Mix rate" }));
  expect(screen.queryByText("Other use")).toBeNull();
});

it("offers the reviewed uses by title when a common pest name misses the label row", async () => {
  const row = (useSite, targets, quote) => ({ useSite, targets, method: "Spray", quote, url: "https://example.test/a.pdf#page=7", page: 7 });
  const labelRows = [row("Indoors", "Ants (excluding Pharaoh)", "Ant passage"), row("Nest", "Paper Wasps, Yellowjackets", "Wasp passage")];
  adminFetch.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ services, products }) }))
    .mockImplementationOnce(async () => ({ ok: true, json: async () => ({ available: true, products: [{ ...products[0], directions: labelRows }] }) }));
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  ask("Training A mix rate for ants");
  const ants = await screen.findByRole("button", { name: /Ants \(excluding Pharaoh\)/ });
  expect(screen.getByText(/No reviewed match for those words/)).toBeVisible();
  expect(screen.queryByText(/passage$/)).toBeNull();
  fireEvent.click(ants);
  expect(screen.getByText("Ant passage")).toBeVisible();
  expect(screen.queryByText("Wasp passage")).toBeNull();
  // The next question starts with every passage closed.
  ask("rate for wasps");
  expect(await screen.findByRole("button", { name: /Paper Wasps/ })).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/passage$/)).toBeNull();
});

it("does not list another product's uses when one product in the service matches", async () => {
  const other = { useSite: "Attic", targets: "Moths", method: "Dust", quote: "Moth passage", url: "https://example.test/b.pdf#page=1", page: 1 };
  adminFetch.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ services, products }) }))
    .mockImplementationOnce(async () => ({ ok: true, json: async () => ({ available: true, service: services[0], safetyRules: [], primaryLines: [], secondaryLines: [],
      products: [{ ...products[0], directions }, { ...products[1], directions: [other] }] }) }));
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  fireEvent.click(await screen.findByText("Monthly service"));
  await screen.findByRole("button", { name: "Mix rate" });
  ask("rate for ants");
  expect(await screen.findByText("Reviewed passage")).toBeVisible();
  expect(screen.getByText(/No reviewed match for that use/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Moths/ })).toBeNull();
  expect(screen.queryByText("Moth passage")).toBeNull();
});

it("keeps a compound site and method intact while matching individual listed pests", () => {
  const item = { product: "Training A", searchAlias: "Demo", epa: "100-1",
    directions: [{ useSite: "Florida, exterior wall", targets: "Ants, mites", method: "Spray, equipment limits apply" }] };
  for (const prefix of ["Demo", "EPA 100-1", "Train"]) {
    const match = rest => {
      const [choice] = productSearch([item], prefix + " rate " + rest);
      return matchingProducts([item], choice.choiceQuestion)[0].directions;
    };
    expect(match("in Florida")).toHaveLength(0);
    expect(match("with spray")).toHaveLength(0);
    expect(match("for fleas")).toHaveLength(0);
    expect(match("for mites on Florida, exterior wall")).toEqual(item.directions);
  }
});

it("answers dictated words at once, with no Search button to press", async () => {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  await screen.findByText("Monthly service");
  expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
  const box = screen.getByRole("searchbox");
  expect(box.closest("[data-own-mic]")).toBeNull();
  act(() => {
    insertDictatedText(box, "Training A mix rate for ants on turf with backpack");
    box.dispatchEvent(new Event(DICTATED_EVENT, { bubbles: true }));
  });
  expect(await screen.findByText("Reviewed passage")).toBeVisible();
});

const sop = { available: true, revision: "abc1234567", effectiveDate: "2026-10-01", grass: null, mainGoal: "Lower the count.",
  service: { ...services[0], month: null, visitTitle: "Barrier visit" },
  labels: { sections: ["Safety", "Steps", "If needed", "Notes"], notice: "Check the product label before use." },
  safetyRules: ["Wear gloves."], primaryLines: ["Treat foliage."], secondaryLines: ["Skip blooms."], notes: ["Log standing water."],
  products: [{ product: "Training A", epa: "123-456", labelUrl: "https://example.test/a.pdf", sdsUrl: "https://example.test/a-sds.pdf" },
    { product: "Old Dust", labelUrl: "https://example.test/old.pdf", archived: true, documentNote: "Check the container." }] };
const json = body => async () => ({ ok: true, json: async () => body });
const catalogOf = list => json({ services: list, products });

async function openSop(name = "View Monthly service SOP") {
  render(<ProtocolIntelligenceBar searchParams={new URLSearchParams()} />);
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog");
}

it("shows the whole SOP on screen from the PDF's own request and returns focus on Escape", async () => {
  adminFetch.mockClear();
  adminFetch.mockImplementationOnce(catalogOf(services)).mockImplementationOnce(json(sop));
  const dialog = await openSop();
  expect(dialog).toHaveAccessibleName("Monthly service SOP");
  await within(dialog).findByText("Treat foliage.");
  for (const text of ["Barrier visit", "Effective 2026-10-01", "Revision abc1234567", "Check the product label before use.",
    "Lower the count.", "Wear gloves.", "Skip blooms.", "Log standing water.", "Check the container."]) expect(within(dialog).getByText(text)).toBeVisible();
  expect(within(dialog).getByRole("link", { name: "Label" })).toHaveAttribute("href", "https://example.test/a.pdf");
  expect(within(dialog).getByRole("link", { name: "SDS" })).toHaveAttribute("href", "https://example.test/a-sds.pdf");
  expect(within(dialog).getByRole("link", { name: "Archived label" })).toHaveAttribute("href", "https://example.test/old.pdf");

  adminFetch.mockImplementationOnce(async () => ({ ok: false, headers: new Headers() }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Download PDF" }));
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("Could not download");
  const [viewed, saved] = adminFetch.mock.calls.slice(1).map(([url]) => new URL(url, "https://example.test").searchParams);
  expect(saved.get("pdf")).toBe("1");
  for (const key of ["serviceId", "month", "grass", "visit"]) expect(viewed.get(key)).toBe(saved.get(key));

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "View Monthly service SOP" })).toHaveFocus();
  expect(screen.getByText(/Could not download/)).toBeVisible();
});

it("recovers from a failed load by retry and by reconnecting", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  adminFetch.mockImplementationOnce(catalogOf(services)).mockRejectedValueOnce(new TypeError("offline"));
  const dialog = await openSop();
  expect(await within(dialog).findByRole("alert")).toHaveTextContent("You are offline");
  expect(within(dialog).queryByRole("button", { name: "Download PDF" })).toBeNull();
  online.mockReturnValue(true);
  adminFetch.mockRejectedValueOnce(new Error("server"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
  expect(await within(dialog).findByText("Could not load this SOP.")).toBeVisible();
  adminFetch.mockImplementation(async url => (url.includes("services=1") ? catalogOf(services)() : json(sop)()));
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(await within(dialog).findByText("Treat foliage.")).toBeVisible();
  // The reconnect redraws the list behind the sheet. Focus still returns to this service.
  const row = await waitFor(() => screen.getByLabelText("View Monthly service SOP"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(row).toHaveFocus();
  online.mockRestore();
});

it("titles a checklist as scope and closeout, and offers no View without a published SOP", async () => {
  const list = [services[1], { id: "three", name: "Lawn care", isLawn: true, available: false },
    { id: "four", name: "General Appointment", serviceKey: "general_appointment", available: false }];
  adminFetch.mockImplementationOnce(catalogOf(list)).mockImplementationOnce(json({ ...sop, service: { ...services[1], visitTitle: "Lawn visit" }, products: [],
    labels: { sections: ["Scope & limits", "Steps", "Closeout", "Notes"], notice: "Check the booked scope before starting." } }));
  const dialog = await openSop("View Lawn visit checklist");
  expect(await within(dialog).findByRole("heading", { name: "Scope & limits" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Closeout" })).toBeVisible();
  expect(within(dialog).queryByRole("heading", { name: "Products" })).toBeNull();
  expect(screen.getAllByText(/^View$/)).toHaveLength(1);
  expect(screen.getByText("Select a grass type first")).toBeVisible();
  expect(screen.getByText("Unavailable")).toBeVisible();
});
