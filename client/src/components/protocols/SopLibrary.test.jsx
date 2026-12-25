// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { DICTATED_EVENT, insertDictatedText } from "../../lib/dictationInsert";
import ProtocolGlancePanel from "./ProtocolGlancePanel";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));

const SERVICES = [
  { id: "one", serviceKey: "mosquito_monthly", name: "Monthly Mosquito Service", category: "mosquito", programKey: "mosquito", available: true },
  { id: "two", serviceKey: "german_roach", name: "German Roach Service", category: "pest_control", programKey: "cockroach", available: true },
  { id: "lawn", serviceKey: "lawn_care_monthly", name: "Monthly Lawn Care", category: "lawn_care", programKey: "st_augustine", isLawn: true, available: true },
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
const CARDS = [["Ghost ant", "pest_control"], ["Chinch bug", "lawn"]].map(([name, line], id) => ({ id, name, line, photoUrl: `https://photos.example/${id}.jpg`, looksLike: ["Small"], confusedWith: [] }));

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
  grasses = []; answers = {}; sheets = { scripts: [], equipment: [] };
  adminFetch.mockReset().mockImplementation(async (url) => {
    const { pathname, searchParams: q } = new URL(url, "https://example.test");
    if (pathname.endsWith("/photos")) return reply({ photos: CARDS });
    if (pathname.endsWith("/scripts")) return answers.scripts?.() || reply({ scripts: sheets.scripts });
    if (pathname.endsWith("/equipment")) return reply({ checklists: sheets.equipment });
    if (q.has("services")) return answers.catalog?.() || reply({ services: SERVICES, products: PRODUCTS.map(({ directions, ...p }) => p), references: [REFERENCE], grassTracks: grasses });
    if (q.has("productId")) return answers.product?.() || reply({ available: true, products: PRODUCTS.filter((p) => p.id === q.get("productId")) });
    return answers.sop?.(q) || reply(sop(q.get("serviceId")));
  });
});
afterEach(cleanup);

const library = (search, view) => <MemoryRouter><ProtocolGlancePanel searchParams={new URLSearchParams(search)} view={view} /></MemoryRouter>;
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
  expect(within(product).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual(expect.arrayContaining([
    ["Table heading · Page 1", `${URL_A}#page=1`], ["Label · Page 2", `${URL_A}#page=2`], ["Restriction · Page 8", `${URL_A}#page=8`],
    ["ApplicationsPage 5", `${URL_A}#page=5`],
  ]));
  expect(within(product).queryByText("Other use")).toBeNull();
  expect(asked("productId")).toHaveLength(0);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("dialog", { name: "German Roach Service SOP" })).toBeVisible();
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

it("opens a label on file from its EPA number with no product lookup", async () => {
  show();
  await row("German Roach Service");
  type("EPA 99-1");
  fireEvent.click(await row(/Example Dust/));
  const product = screen.getByRole("dialog", { name: "Example Dust" });
  expect(within(product).getByRole("link", { name: "Archived label" })).toHaveAttribute("href", REFERENCE.labelUrl);
  expect(within(product).getByRole("link", { name: "SDS" })).toHaveAttribute("href", REFERENCE.sdsUrl);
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

it("ends each view with its own scripts and checklists, and opens one from its row", async () => {
  sheets = { scripts: SCRIPTS, equipment: CHECKLISTS };
  const names = () => screen.getAllByRole("heading").map((heading) => heading.textContent);
  const { rerender } = show();
  await row("Kids and Pets Safety");
  expect(names()).toEqual(["Lawn care", "Cockroach", "Mosquito", "General", "Scripts", "Checklists"]);
  rerender(library("view=pest", "pest"));
  expect(names()).toEqual(["Photos", "Cockroach", "Mosquito", "Scripts"]);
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

it("finds a script or a checklist from any view", async () => {
  sheets = { scripts: SCRIPTS, equipment: CHECKLISTS };
  show("view=pest", "pest");
  await row("I'm Still Seeing Bugs");
  type("kids");
  expect(await row("Kids and Pets Safety")).toBeVisible();
  expect(screen.queryByText("I'm Still Seeing Bugs")).toBeNull();
  type("standard visit");
  expect(await row("Lawn Care — Standard Visit")).toBeVisible();
  expect(screen.queryByText("No matches.")).toBeNull();
});

it("keeps the SOPs when the scripts and checklists do not load, and asks for them again", async () => {
  sheets = { scripts: SCRIPTS, equipment: CHECKLISTS };
  answers.scripts = () => reply({}, false);
  show();
  expect(await screen.findByText("Could not load the scripts and checklists.")).toBeVisible();
  expect(await row("German Roach Service")).toBeVisible();
  answers = {};
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await row("I'm Still Seeing Bugs")).toBeVisible();
  expect(screen.queryByText("Could not load the scripts and checklists.")).toBeNull();
  expect(asked("services=1")).toHaveLength(1);
});
