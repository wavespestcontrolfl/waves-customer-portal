// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { DICTATED_EVENT, insertDictatedText } from "../../lib/dictationInsert";
import SopLibrary from "./SopLibrary";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../tech/PestPhotos", () => ({
  PestPhotoThumb: ({ photo }) => <span data-testid={`thumb-${photo.id}`} />,
  PestPhotoStrip: ({ photos }) => <div data-testid="pictures">{photos.map(({ id }) => id).join(", ")}</div>,
}));

// The viewer has its own test (admin/StopDocument.test.jsx): here it says what it was asked to open.
vi.mock("../admin/StopDocument", () => ({
  DocumentSheet: ({ title, url, page, onClose }) => <div><p data-testid="label">{title} {url} {page}</p><button type="button" onClick={onClose}>Close the label</button></div>,
}));

const SERVICES = [
  { id: "one", serviceKey: "mosquito_monthly", name: "Monthly Mosquito Service", category: "mosquito", programKey: "mosquito", available: true },
  { id: "two", serviceKey: "german_roach", name: "German Roach Service", category: "pest_control", programKey: "cockroach", available: true },
  { id: "lawn", serviceKey: "lawn_care_monthly", name: "Monthly Lawn Care", category: "lawn_care", programKey: "st_augustine", isLawn: true, isMonthly: true, available: true },
  { id: "none", serviceKey: "general_appointment", name: "Appointment", category: "specialty", available: false },
];
const URL_A = "https://example.test/a.pdf";
const DIRECTIONS = [
  { useSite: "Turf", targets: "Ants", method: "Backpack", quote: "Reviewed passage", page: 2, url: `${URL_A}#page=2`, context: [
    { kind: "restriction", quote: "Source limit", page: 8, url: `${URL_A}#page=8` },
    { kind: "heading", quote: "Source column title", page: 1, url: `${URL_A}#page=1` },
  ] },
  { useSite: "Trees", targets: "Fire ants", method: "Sprinkler", quote: "Other use", page: 3, url: `${URL_A}#page=3` },
];
const PRODUCTS = [
  { id: "a", product: "Training A", formulation: "Liquid", epa: "123-45", labelUrl: URL_A, sections: [{ title: "Applications", page: 5 }], directions: DIRECTIONS },
  { id: "b", product: "Training B", formulation: "Dust", labelUrl: "https://example.test/b.pdf", directions: [] },
];
const REFERENCE = { id: "document-1", product: "Example Dust", epa: "99-1", documentOnly: true, archived: true, labelUrl: "https://example.test/dust.pdf", sdsUrl: "https://example.test/dust-sds.pdf" };
const SCRIPTS = [
  { id: "s1", title: 'When Customer Says: "I\'m Still Seeing Bugs"', service_line: "pest", script: 'First: validate.\n\nIF LIVE: "Takes 10-14 days."', tone_notes: "Never dismiss." },
  { id: "s2", title: "When Customer Asks About Kids and Pets Safety", service_line: "general", script: "Once dry.", tone_notes: null },
];
const CHECKLISTS = [{
  id: "c1", service_type: "Lawn Care — Standard Visit", service_line: "lawn", notes: null,
  checklist_items: [{ category: "Sprayers", items: [{ item: "Fan nozzle", required: true }, { item: "Guard plate", required: false, note: "Beds only" }] }],
}];
const GUIDES = {
  guides: [{ id: "g1", title: "Using the spreader", content: null, photos: [], numbers: {
    heading: "Dial numbers", notes: ["Walk 10 ft apart."],
    rows: [{ label: "Training 24-0-11", value: "#8", detail: "2.1 lb per 1,000 sq ft", basis: "Field tested", cautions: ["Weigh it first."] }],
  } }],
  articles: [
    { id: "g2", title: "General Pest — Field Judgment Rules", tags: ["cockroach", "pest"], content: "# General Pest — Field Judgment Rules\n\nFollow the label.\n\n## 1. Order\n\n- **Knock:** then walk.\n- Skip granules." },
    { id: "g3", title: "On the phone", tags: [], content: "Say your name." },
  ],
};
const entry = (id, title, fields) => ({ id, title, category: "", aliases: [], traits: [], fieldChecks: [], photos: [], libraryPhotos: [], ...fields });
const SPECIES = [
  entry("aphid", "Aphid (Aphidoidea)", { category: "Plant pests", techNotes: "An ant trail leads to them." }),
  entry("june-beetle", "June Beetle (Phyllophaga spp.)", { traits: ["Not in every giant plant"] }),
  entry("ghost-ant", "Ghost Ant (Tapinoma melanocephalum)", {
    category: "Ants", aliases: ["sugar ant"], safetyLine: "No sting.", traits: ["Pale legs"], fieldChecks: ["Look under the sink."],
    techNotes: "Bait it.\nNo sprays.", whatItMeans: "Tiny ants.", photos: [{ id: "ours" }], libraryPhotos: [{ id: "library" }],
  }),
  entry("honey-bee", "Honey Bee (swarm) (Apis mellifera)"),
];
const FACTS = [
  { id: "a", burnOrSiteWarning: "Keep off when hot.", restrictedUse: true, techSelectable: false, signalWord: "Caution", reentry: "Keep pets off until dry.", reiHours: 12, rainFreeHours: 1, maxWindMph: 15,
    pollinatorPrecautions: "Toxic to bees.", activeIngredient: "Bifenthrin", moaGroup: "Group 3A" },
  { id: "b", techSelectable: true, restrictedUse: false, signalWord: null, reiHours: null, rainFreeHours: null, maxWindMph: null },
];
const CARDS = [["Ghost ant", "pest_control"], ["Chinch bug", "lawn"]].map(([name, line], id) => ({ id, name, line, photoUrl: `https://photos.example/${id}.jpg`, looksLike: ["Small"], confusedWith: [], protocol: { program: "cockroach", visit: 2 } }));

let catalog;
let grasses;
let answers;
let sheets;
const reply = (body, ok = true) => ({ ok, json: async () => body });
const sop = (id) => ({
  available: true, service: { ...SERVICES.find((s) => s.id === id), month: "Dec" }, products: [PRODUCTS[0]], gear: [],
  labels: { notice: "Read the label.", sections: ["Safety", "Steps", "If needed", "Notes"] },
  safetyRules: [`Rule of ${id}`], primaryLines: [`Step of ${id}`], secondaryLines: [], notes: [],
});
beforeEach(() => {
  window.localStorage.clear();
  catalog = SERVICES; grasses = []; answers = {}; sheets = { guides: {}, scripts: [], equipment: [] };
  adminFetch.mockReset().mockImplementation(async (url) => {
    const { pathname, searchParams: q } = new URL(url, "https://example.test");
    if (pathname.endsWith("/photos")) return reply({ photos: CARDS });
    if (pathname.endsWith("/scripts")) return answers.scripts?.() || reply({ scripts: sheets.scripts });
    if (pathname.endsWith("/equipment")) return reply({ checklists: sheets.equipment });
    if (q.get("section") === "articles") return answers.guides?.() || reply(sheets.guides);
    if (q.get("section") === "products") return answers.facts?.() || reply({ products: FACTS });
    if (q.get("section") === "species") return answers.species?.() || reply({ species: SPECIES });
    if (pathname.includes("/species/")) return answers.entry?.() || reply({ entry: { ...SPECIES.find(({ id }) => pathname.endsWith(`/${id}`)), lookAlikes: [{ id: "x", name: "White-footed ant", difference: "Black all over.", photo: { id: "other" } }] } });
    if (q.has("services")) return answers.catalog?.() || reply({ services: catalog, products: PRODUCTS.map(({ directions, ...p }) => p), references: [REFERENCE], grassTracks: grasses });
    if (q.has("productId")) return answers.product?.() || reply({ available: true, products: PRODUCTS.filter((p) => p.id === q.get("productId")) });
    return answers.sop?.(q) || reply(sop(q.get("serviceId")));
  });
});
afterEach(cleanup);

const library = (search, view) => <MemoryRouter><SopLibrary searchParams={new URLSearchParams(search)} view={view} /></MemoryRouter>;
const show = (search = "", view = "all") => render(library(search, view));
const box = () => screen.getByRole("searchbox", { name: "Search SOPs" });
const type = (value) => fireEvent.change(box(), { target: { value } });
const go = () => fireEvent.submit(screen.getByRole("form", { name: "SOP search" }));
const row = (name) => screen.findByRole("button", { name });
const asked = (part) => adminFetch.mock.calls.map(([url]) => url).filter((url) => url.includes(part));

it("lists the services of one view under their headings, and keeps them while the view changes", async () => {
  const { rerender } = show();
  expect(await screen.findByRole("region", { name: "Cockroach" })).toHaveTextContent("German Roach Service");
  expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Lawn care", "Cockroach", "Mosquito", "General"]);
  expect(screen.queryByRole("button", { name: /Appointment/ })).toBeNull();
  expect(screen.getByRole("region", { name: "General" })).toHaveTextContent("AppointmentNo SOP");
  type("mosquito");
  expect(screen.queryByText("German Roach Service")).toBeNull();
  rerender(library("tool=Mix", "all")); // a pop-up over the list does not start it over
  expect(box()).toHaveValue("mosquito");
  rerender(library("view=pest", "pest"));
  expect(box()).toHaveValue("");
  expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Photos", "Cockroach", "Mosquito"]);
  expect(screen.getByText("Ghost ant")).toBeVisible();
  expect(screen.queryByText("Chinch bug")).toBeNull();
  rerender(library("", "all"));
  expect(box()).toHaveValue("");
  expect(screen.queryByText("Ghost ant")).toBeNull();
  expect(asked("services=1")).toHaveLength(1);
});

it("searches every service and product from any view, and says when nothing matches", async () => {
  show("view=lawn", "lawn");
  expect(await screen.findByText("Chinch bug")).toBeVisible();
  type("roaches");
  expect(await row("German Roach Service")).toBeVisible();
  expect(screen.queryByText("Chinch bug")).toBeNull();
  type("training");
  expect(within(screen.getByRole("region", { name: "Products" })).getAllByRole("button")).toHaveLength(2);
  type("zebra");
  expect(screen.getByText("No matches.")).toBeVisible();
});

it("opens an SOP from its row, gives focus back to the row, and downloads the same SOP", async () => {
  show();
  fireEvent.click(await row("German Roach Service"));
  const sheet = await screen.findByRole("dialog", { name: "German Roach Service SOP" });
  expect(await within(sheet).findByText("Step of two")).toBeVisible();
  answers.sop = (q) => q.has("pdf") && reply({}, false);
  fireEvent.click(within(sheet).getByRole("button", { name: "Download" }));
  expect(await within(sheet).findByRole("alert")).toBeVisible();
  const [screenUrl, fileUrl] = asked("serviceId=two");
  expect(fileUrl).toBe(`${screenUrl.replace(/&reload=.*/, "")}&pdf=1`);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await row("German Roach Service")).toHaveFocus();
  expect(screen.getByText("Could not download this file. Try again.")).toBeVisible();
});

it("shows the whole SOP, and calls a checklist a checklist", async () => {
  catalog = [{ ...SERVICES[1], checklist: true }];
  answers.sop = () => reply({
    ...sop("two"), revision: "abc1234567", effectiveDate: "2026-10-01", mainGoal: "Lower the count.", secondaryLines: ["Skip blooms."], notes: ["Log standing water."],
    products: [{ product: "Old Dust", labelUrl: "https://example.test/old.pdf", archived: true, documentNote: "Check the container." }],
  });
  show("serviceId=two");
  const sheet = within(await screen.findByRole("dialog", { name: "German Roach Service checklist" }));
  expect(await sheet.findByText("Revision abc1234567 · Effective 2026-10-01")).toBeVisible();
  expect(sheet.getAllByRole("region").map((region) => region.textContent)).toEqual(["SafetyRead the label.Rule of two", "Steps1.Step of two", "If neededSkip blooms.", "NotesGoal: Lower the count.Log standing water."]);
  expect(sheet.getByText("Check the container.")).toBeVisible();
  expect(sheet.getByRole("link", { name: "Archived label" })).toHaveAttribute("href", "https://example.test/old.pdf");
});

it("says when an SOP waits for signal, and asks again on Retry or when it is back", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  answers.sop = () => { throw new TypeError("Failed to fetch"); };
  show("serviceId=two");
  expect(await screen.findByText("You are offline. This SOP opens when the connection is back.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  online.mockRestore();
  answers.sop = () => reply({}, false);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Could not load this SOP.")).toBeVisible();
  answers = {};
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(await screen.findByText("Step of two")).toBeVisible();
});

it("opens a product over its SOP, and Escape closes only the product", async () => {
  show();
  fireEvent.click(await row("German Roach Service"));
  fireEvent.click(await screen.findByRole("button", { name: "Training A" }));
  const product = screen.getByRole("dialog", { name: "Training A" });
  expect(within(product).getByText("Choose the label use that matches the job.")).toBeVisible();
  expect(within(product).queryByText("Reviewed passage")).toBeNull();
  fireEvent.click(within(product).getByRole("button", { name: "Turf · Ants · Backpack" }));
  // The label's own table heading, the rate, then what limits it, each with its page.
  for (const [name, page] of [["Table heading · Page 1", 1], ["Label · Page 2", 2], ["Restriction · Page 8", 8], [/^Applications/, 5]]) {
    fireEvent.click(within(product).getByRole("button", { name }));
    expect(screen.getByTestId("label")).toHaveTextContent(new RegExp(`^Training A: label ${URL_A}(#page=${page})? ${page}$`));
    fireEvent.click(screen.getByRole("button", { name: "Close the label" }));
  }
  expect(within(product).queryByText("Other use")).toBeNull();
  expect(asked("productId")).toHaveLength(0);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("dialog", { name: "German Roach Service SOP" })).toBeVisible();
});

it("opens a monthly SOP on this month, and on any other one picked", async () => {
  show();
  expect(await row("German Roach Service")).toBeVisible();
  fireEvent.click(await row("Monthly Lawn Care"));
  const sheet = await screen.findByRole("dialog", { name: "Monthly Lawn Care SOP" });
  const month = within(sheet).getByRole("combobox", { name: "Month" });
  expect(month).toHaveDisplayValue(new Date().toLocaleString("en-US", { month: "long", timeZone: "America/New_York" }));
  fireEvent.change(month, { target: { value: "Apr" } });
  await waitFor(() => expect(asked("serviceId=lawn&month=Apr")).toHaveLength(1));
  expect(await within(sheet).findByText("Step of lawn")).toBeVisible();
  // The month is in its box, so the heading does not say it again.
  expect(within(sheet).queryByText("Dec")).toBeNull();
  fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
  fireEvent.click(await row("German Roach Service"));
  expect(within(await screen.findByRole("dialog")).queryByRole("combobox", { name: "Month" })).toBeNull();
});

it("leaves a step's own title out of its lines", async () => {
  answers.sop = () => reply({ ...sop("two"), primaryLines: ["German Roach Service", "Open the cabinets"] });
  show("serviceId=two");
  const steps = await screen.findByRole("region", { name: "Steps" });
  expect(steps.textContent).toBe("Steps1.Open the cabinets");
});

it("opens a lawn SOP only once its grass is chosen", async () => {
  grasses = [{ key: "st_augustine", name: "St. Augustine" }, { key: "zoysia", name: "Zoysia" }];
  show();
  fireEvent.click(await row("Monthly Lawn Care"));
  const sheet = await screen.findByRole("dialog", { name: "Monthly Lawn Care SOP" });
  expect(asked("serviceId=lawn")).toHaveLength(0);
  fireEvent.change(within(sheet).getByRole("combobox", { name: "Grass type" }), { target: { value: "zoysia" } });
  expect(await within(sheet).findByText("Step of lawn")).toBeVisible();
  expect(asked("serviceId=lawn")[0]).toContain("grass=zoysia");
});

it("answers a question that names one use of one product, and never guesses at another", async () => {
  show();
  await row("German Roach Service");
  type("Training A mix rate for ants on turf with backpack");
  go();
  let product = await screen.findByRole("dialog", { name: "Training A" });
  expect(await within(product).findByText("Reviewed passage")).toBeVisible();
  expect(within(product).queryByText(/Choose/)).toBeNull();
  expect(box()).toHaveValue("");
  fireEvent.click(within(product).getByRole("button", { name: "Close" }));
  // Focus goes to the search's form, not into its box, so no keyboard comes up.
  expect(screen.getByRole("form", { name: "SOP search" })).toHaveFocus();
  type("Training A rate for mites");
  go();
  product = await screen.findByRole("dialog", { name: "Training A" });
  expect(await within(product).findByText(/No reviewed match for those words/)).toBeVisible();
  expect(within(product).queryByText("Reviewed passage")).toBeNull();
  fireEvent.click(within(product).getByRole("button", { name: "Close" }));
  type("Training B rate");
  go();
  expect(await screen.findByText("Rate not verified. Check the label.")).toBeVisible();
});

it("opens the one service that dictated words name, and lists the rest", async () => {
  show();
  await row("German Roach Service");
  act(() => {
    insertDictatedText(box(), "German roach");
    box().dispatchEvent(new Event(DICTATED_EVENT, { bubbles: true }));
  });
  expect(await screen.findByRole("dialog", { name: "German Roach Service SOP" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  type("monthly");
  go();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Monthly Mosquito Service")).toBeVisible();
  expect(screen.getByText("Monthly Lawn Care")).toBeVisible();
  expect(box()).toHaveValue("monthly");
});

it("says how to use a product safely before its rates, also without signal", async () => {
  answers.facts = () => reply({}, false);
  show();
  await row("German Roach Service");
  const look = async (words, name) => { type(words); fireEvent.click(await row(name)); return within(screen.getByRole("dialog")); };
  const lines = (sheet, name) => within(sheet.getByRole("region", { name })).getAllByRole("listitem").map((line) => line.textContent);
  let product = await look("Training A", /^Training A/);
  expect(await product.findByText("Could not load Safety. Check the label.")).toBeVisible();
  answers = {};
  fireEvent.click(product.getByRole("button", { name: "Retry" }));
  expect(await product.findByRole("region", { name: "Safety" })).toBeVisible();
  expect(lines(product, "Safety")).toEqual(["Keep off when hot.", "Restricted Use Pesticide (RUP) — check license and label before applying.", "Office only — hidden from residential technician pickers.",
    "Signal word: Caution", "Keep pets off until dry.", "Re-entry: 12 hours", "Rain-free: 1 hour", "Wind: at most 15 mph", "Toxic to bees."]);
  expect(lines(product, "Active ingredient")).toEqual(["Bifenthrin", "MOA 3A"]);
  expect(product.getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual(["Safety", "Active ingredient", "Rates", "Label pages"]);
  fireEvent.click(product.getByRole("button", { name: "Close" }));
  answers.facts = () => { throw new TypeError("Failed to fetch"); };
  product = await look("Training A", /^Training A/);
  expect(await product.findByText("Safety is not up to date.")).toBeVisible();
  expect(lines(product, "Safety")).toHaveLength(9);
  fireEvent.click(product.getByRole("button", { name: "Close" }));
  answers = {};
  // Nothing on file: no empty card.
  product = await look("Training B", /^Training B/);
  await product.findByRole("region", { name: "Rates" });
  expect(product.getAllByRole("region")).toHaveLength(1);
});

it("opens a label on file from its EPA number with no product lookup", async () => {
  show();
  await row("German Roach Service");
  type("EPA 99-1");
  fireEvent.click(await row(/Example Dust/));
  const product = screen.getByRole("dialog", { name: "Example Dust" });
  fireEvent.click(within(product).getByRole("button", { name: "Archived label" }));
  expect(screen.getByTestId("label")).toHaveTextContent(`Example Dust: label ${REFERENCE.labelUrl}`);
  expect(within(product).getByRole("button", { name: "SDS" })).toBeVisible();
  expect(asked("productId")).toHaveLength(0);
});

it("follows a saved link to one SOP, Inventory's category link, and says when a service is gone", async () => {
  show("serviceKey=mosquito_monthly&month=Apr&card=3");
  expect(await screen.findByText("Step of one")).toBeVisible();
  expect(asked("serviceId=one")[0]).toContain("month=Apr&grass=&visit=3");
  cleanup();
  show("category=mosquito");
  expect(await row("Monthly Mosquito Service")).toBeVisible();
  expect(box()).toHaveValue("Mosquito");
  expect(screen.queryByText("German Roach Service")).toBeNull();
  cleanup();
  show("serviceKey=retired");
  expect(await screen.findByText("Service unavailable.")).toBeVisible();
});

it("opens the SOP of a program's step from a link or from a pest photo", async () => {
  catalog = [{ ...SERVICES[1], id: "one-visit", name: "Roach Cleanout", visitNumber: 1 }, { ...SERVICES[1], visitNumber: 2 }, SERVICES[2]];
  show("program=cockroach&visit=2");
  expect(await screen.findByRole("dialog", { name: "German Roach Service SOP" })).toBeVisible();
  cleanup();
  show("program=lawn&month=Apr");
  expect(within(await screen.findByRole("dialog", { name: "Monthly Lawn Care SOP" })).getByRole("combobox", { name: "Month" })).toHaveValue("Apr");
  cleanup();
  show("program=retired&visit=stop-1");
  expect(await row("Roach Cleanout")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  cleanup();
  show("view=pest", "pest");
  await row("Roach Cleanout");
  fireEvent.click(await row("Ghost ant"));
  for (let turn = 0; turn < 2; turn += 1) {
    fireEvent.click(within(screen.getByRole("dialog", { name: "Ghost ant" })).getByRole("button", { name: "Our protocol" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "German Roach Service SOP" })).getByRole("button", { name: "Close" }));
  }
  expect(screen.getByRole("dialog", { name: "Ghost ant" })).toBeVisible();
});

it("says a failed load and asks again on Retry or when the connection is back", async () => {
  answers.catalog = () => reply({}, false);
  show();
  expect(await screen.findByText("Could not load the SOPs.")).toBeVisible();
  answers = {};
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  answers.product = () => reply({}, false);
  await row("German Roach Service");
  type("Training B");
  go();
  expect(await screen.findByText("Could not load this product.")).toBeVisible();
  answers = {};
  act(() => { window.dispatchEvent(new Event("online")); });
  await waitFor(() => expect(screen.getByText("Rate not verified. Check the label.")).toBeVisible());
});

it("ends each view with its own guides, scripts and checklists, and opens one from its row", async () => {
  sheets = { guides: GUIDES, scripts: SCRIPTS, equipment: CHECKLISTS };
  const names = () => screen.getAllByRole("heading").map((heading) => heading.textContent);
  const { rerender } = show();
  await row("Kids and Pets Safety");
  expect(names()).toEqual(["Lawn care", "Cockroach", "Mosquito", "General", "Guides", "Scripts", "Checklists"]);
  expect(within(screen.getByRole("region", { name: "Guides" })).getAllByRole("button").map((button) => button.textContent)).toEqual(["Using the spreader", "General Pest", "On the phone"]);
  rerender(library("view=pest", "pest"));
  expect(names()).toEqual(["Photos", "Cockroach", "Mosquito", "Guides", "Scripts"]);
  expect(within(screen.getByRole("region", { name: "Guides" })).getAllByRole("button").map((button) => button.textContent)).toEqual(["General Pest"]);
  expect(screen.queryByText("Kids and Pets Safety")).toBeNull();
  fireEvent.click(await row("I'm Still Seeing Bugs"));
  const script = within(screen.getByRole("dialog", { name: "I'm Still Seeing Bugs" }));
  expect(script.getAllByRole("listitem").map((line) => line.textContent)).toEqual(["First: validate.", 'IF LIVE: "Takes 10-14 days."', "Never dismiss."]);
  fireEvent.click(script.getByRole("button", { name: "Close" }));
  expect(await row("I'm Still Seeing Bugs")).toHaveFocus();
  rerender(library("view=lawn", "lawn"));
  fireEvent.click(await row("Lawn Care — Standard Visit"));
  const checklist = within(screen.getByRole("dialog", { name: "Lawn Care — Standard Visit" }));
  expect(within(checklist.getByRole("region", { name: "Sprayers" })).getAllByRole("listitem").map((line) => line.textContent)).toEqual(["Fan nozzle", "Guard plateOptional. Beds only"]);
  expect(checklist.queryByRole("region", { name: "Notes" })).toBeNull();
});

it("shows a guide's words and numbers in the rows of every other pop-up", async () => {
  sheets.guides = GUIDES;
  show();
  fireEvent.click(await row("General Pest"));
  const rules = within(screen.getByRole("dialog", { name: "General Pest" }));
  expect(rules.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["General Pest", "1. Order"]);
  expect(rules.getAllByRole("listitem").map((line) => line.textContent)).toEqual(["Follow the label.", "Knock: then walk.", "Skip granules."]);
  fireEvent.click(rules.getByRole("button", { name: "Close" }));
  fireEvent.click(await row("Using the spreader"));
  const spreader = within(screen.getByRole("dialog", { name: "Using the spreader" }));
  expect(spreader.getAllByRole("listitem").map((line) => line.textContent)).toEqual(["Training 24-0-112.1 lb per 1,000 sq ft. Field testedWeigh it first.#8", "Walk 10 ft apart."]);
});

it("reads Pest ID with the first search, and lists the best fit first", async () => {
  show("view=lawn", "lawn");
  await row("Monthly Lawn Care");
  const names = () => within(screen.getByRole("region", { name: "Pest ID" })).getAllByRole("button").map((button) => button.textContent);
  expect(asked("section=species")).toHaveLength(0);
  type("ants");
  // By its name, then by what it says. "Giant" and "plant" in a sentence are no ants.
  await waitFor(() => expect(names()).toEqual(["Ghost AntTapinoma melanocephalum", "AphidAphidoidea"]));
  type("bee");
  expect(names()).toEqual(["Honey Bee (swarm)Apis mellifera", "June BeetlePhyllophaga spp."]);
  type("sugar");
  expect(names()).toEqual(["Ghost AntTapinoma melanocephalum"]);
  type("gia");
  expect(names()).toEqual(["June BeetlePhyllophaga spp."]);
  type("");
  expect(screen.queryByRole("region", { name: "Pest ID" })).toBeNull();
  expect(asked("section=species")).toHaveLength(1);
});

it("opens an entry at once with what the list has, and adds what it is confused with", async () => {
  answers.entry = () => reply({}, false);
  show();
  await row("German Roach Service");
  type("ghost ant");
  fireEvent.click(await row(/^Ghost Ant/));
  const sheet = within(screen.getByRole("dialog", { name: "Ghost Ant" }));
  const headings = () => sheet.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
  expect(headings()).toEqual(["Safety", "Look for", "Hand check", "Field notes", "About"]);
  expect(sheet.getAllByRole("listitem").map((line) => line.textContent)).toEqual(["No sting.", "Pale legs", "Look under the sink.", "Bait it.", "No sprays.", "Tiny ants."]);
  expect(sheet.getByTestId("pictures")).toHaveTextContent("ours, library");
  expect(await sheet.findByText("Could not load what it is confused with.")).toBeVisible();
  answers = {};
  fireEvent.click(sheet.getByRole("button", { name: "Retry" }));
  const others = await sheet.findByRole("region", { name: "Not to be confused with" });
  expect(others).toHaveTextContent("White-footed antBlack all over.");
  expect(within(others).getByTestId("thumb-other")).toBeInTheDocument();
  expect(sheet.queryByRole("alert")).toBeNull();
});

it("says nothing matches only once Pest ID was looked through", async () => {
  let arrive;
  answers.species = () => new Promise((resolve) => { arrive = () => resolve(reply({}, false)); });
  show();
  await row("German Roach Service");
  type("zebra");
  expect(screen.getByText("Loading")).toBeVisible();
  expect(screen.queryByText("No matches.")).toBeNull();
  await act(async () => arrive());
  expect(await screen.findByText("Could not load Pest ID.")).toBeVisible();
  expect(screen.queryByText("No matches.")).toBeNull();
  answers = {};
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No matches.")).toBeVisible();
  expect(screen.queryByText("Loading")).toBeNull();
});

it("puts what the page has under the list out of the way of a search", async () => {
  render(<MemoryRouter><SopLibrary searchParams={new URLSearchParams()} view="all">Photos to approve</SopLibrary></MemoryRouter>);
  await row("German Roach Service");
  expect(screen.getByText("Photos to approve")).toBeVisible();
  type("ghost");
  expect(screen.getByText("Photos to approve")).not.toBeVisible();
  type("");
  expect(screen.getByText("Photos to approve")).toBeVisible();
});

it("finds a script or a checklist from any view", async () => {
  sheets = { guides: GUIDES, scripts: SCRIPTS, equipment: CHECKLISTS };
  show("view=pest", "pest");
  await row("I'm Still Seeing Bugs");
  type("kids");
  expect(await row("Kids and Pets Safety")).toBeVisible();
  expect(screen.queryByText("I'm Still Seeing Bugs")).toBeNull();
  type("standard visit");
  expect(await row("Lawn Care — Standard Visit")).toBeVisible();
  expect(screen.queryByText("No matches.")).toBeNull();
});

it("keeps the SOPs and the guides when the scripts do not load, and asks for them again", async () => {
  sheets = { guides: GUIDES, scripts: SCRIPTS, equipment: CHECKLISTS };
  answers.scripts = () => reply({}, false);
  show();
  expect(await screen.findByText("Could not load the guides, scripts and checklists.")).toBeVisible();
  expect(await row("German Roach Service")).toBeVisible();
  expect(await row("Using the spreader")).toBeVisible();
  answers = {};
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await row("I'm Still Seeing Bugs")).toBeVisible();
  expect(screen.queryByText("Could not load the guides, scripts and checklists.")).toBeNull();
  expect(asked("section=articles")).toHaveLength(1);
  expect(asked("services=1")).toHaveLength(1);
});

it("opens Tree & Shrub on the year of each plan, and asks for a month's card once one is picked", async () => {
  catalog = [...SERVICES, { id: "tree", serviceKey: "tree_shrub_program", name: "Tree & Shrub Care", category: "tree_shrub", programKey: "tree_shrub", isMonthly: true, available: true }];
  show();
  fireEvent.click(await row(/Tree & Shrub Care/));
  expect(screen.getByRole("tab", { name: "6 a year" })).toHaveAttribute("aria-selected", "true");
  expect(asked("serviceId=tree")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /May/ }));
  await waitFor(() => expect(asked("serviceId=tree&month=May")).toHaveLength(1));
  fireEvent.change(screen.getByLabelText("Month"), { target: { value: "" } });
  expect(screen.getByRole("tab", { name: "4 a year" })).toBeInTheDocument();
});
