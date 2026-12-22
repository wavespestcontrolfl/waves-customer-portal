// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockIsMobile = false;
vi.mock("../../../hooks/useIsMobile", () => ({ default: () => mockIsMobile }));
vi.mock("../DiscountsTabs", () => ({ DiscountsSection: () => <div>Discounts screen</div> }));

import ServiceLibraryPage from "../ServiceLibraryPage";

const service = (id, name, fields = {}) => ({
  id, name, category: "pest_control", billing_type: "one_time", pricing_type: "variable", default_duration_minutes: 30,
  is_active: true, is_archived: false, updated_at: "2026-12-19T15:00:00.000Z", ...fields,
});
let rows;
let posts;

beforeEach(() => {
  mockIsMobile = false;
  posts = [];
  rows = [
    service("ant", "Ant Trail"),
    service("roach", "Roach Cleanout", { pricing_type: "fixed", base_price: "99.00" }),
    service("palm", "Palm Injection", { category: "tree_shrub", billing_type: "recurring", frequency: "quarterly", is_waveguard: true }),
    service("wasp", "Wasp Visit", { is_active: false }),
    service("old", "Old Package", { category: "termite", is_active: false, is_archived: true }),
    service("loose", "Loose Visit", { category: null }),
  ];
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    if (!options?.method) return { ok: true, json: async () => structuredClone({ services: rows, total: rows.length }) };
    const { expected_updated_at: _opened, ...fields } = JSON.parse(options.body);
    if (options.method === "POST") {
      posts.push(fields);
      rows.push(service("new-id", fields.name));
      return { ok: true, json: async () => rows.at(-1) };
    }
    const at = rows.findIndex((row) => String(url).endsWith(`/${row.id}`));
    rows[at] = { ...rows[at], ...fields, updated_at: "2026-12-19T15:05:00.000Z" };
    return { ok: true, json: async () => rows[at] };
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const Address = () => <output data-testid="address">{useLocation().search}</output>;
const address = () => screen.getByTestId("address").textContent;
const row = (name) => screen.findByRole("button", { name: new RegExp(name) });
// The list focuses the row in an effect, so the row can be on screen a moment before it has focus.
const rowFocused = (name) => waitFor(() => expect(screen.getByRole("button", { name: new RegExp(name) })).toHaveFocus());
const nameBox = () => screen.getByRole("textbox", { name: "Name" });
const search = () => screen.getByRole("searchbox", { name: "Search" });
// The list's sections: [heading with its count, the rows]. The open Filters panel is no section.
const sections = () =>
  screen.queryAllByRole("region").filter((region) => region.matches("section")).map((section) => [
    within(section).getByRole("heading").textContent,
    within(section).getAllByRole("button").map((button) => button.textContent),
  ]);
const headings = () => sections().map(([heading]) => heading);
// The next write waits until the test lets its answer arrive.
function holdWrite() {
  const server = fetch;
  let answer;
  vi.stubGlobal("fetch", vi.fn((url, options) => {
    if (!options?.method) return server(url, options);
    return new Promise((resolve) => { answer = () => act(async () => resolve(await server(url, options))); });
  }));
  return () => answer();
}

function renderPage(entry = "/admin/service-library") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <ServiceLibraryPage />
      <Address />
    </MemoryRouter>,
  );
}

describe("service catalog", () => {
  it.each([false, true])("lists every service in one list, with what is off or archived last (phone: %s)", async (phone) => {
    mockIsMobile = phone;
    renderPage();
    await row("Ant Trail");
    expect(sections()).toEqual([
      ["Pest Control2", ["Ant TrailOne-Time · Variable · 30 min", "Roach CleanoutOne-Time · $99 · 30 min"]],
      ["Tree & Shrub1", ["Palm InjectionWaveGuardRecurring · Quarterly · Variable · 30 min"]],
      ["Other1", ["Loose VisitOne-Time · Variable · 30 min"]],
      ["Inactive1", ["Wasp VisitPest Control · One-Time · Variable · 30 min"]],
      ["Archived1", ["Old PackageTermite · One-Time · Variable · 30 min"]],
    ]);
    expect(search()).not.toHaveAttribute("placeholder");
    expect(screen.getByRole("button", { name: "Add Service" })).toBeEnabled();
  });

  it("opens a service in place, and Back returns to the same row of the same search", async () => {
    renderPage("/admin/service-library?source=settings");
    await row("Ant Trail");
    fireEvent.change(search(), { target: { value: "pest" } });
    expect(screen.queryByRole("button", { name: /Palm Injection/ })).not.toBeInTheDocument();
    fireEvent.click(await row("Roach Cleanout"));

    expect(nameBox()).toHaveValue("Roach Cleanout");
    expect(address()).toBe("?source=settings&service=roach");
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Service" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await rowFocused("Roach Cleanout");
    expect(search()).toHaveValue("pest");
    expect(address()).toBe("?source=settings");

    fireEvent.change(search(), { target: { value: "ant" } });
    search().focus();
    fireEvent.change(search(), { target: { value: "" } });
    expect(await row("Roach Cleanout")).not.toHaveFocus();
  });

  it("gives the phone the full form, with the category and billing choices its short form lacked", async () => {
    mockIsMobile = true;
    renderPage();
    fireEvent.click(await row("Palm Injection"));
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveValue("tree_shrub");
    expect(screen.getByRole("combobox", { name: "Billing Type" })).toHaveValue("recurring");
  });

  it("opens a service from a link without showing the list first, and Back stays in Services", async () => {
    renderPage("/admin/service-library?service=old");
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    await waitFor(() => expect(nameBox()).toHaveValue("Old Package"));

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await row("Ant Trail")).toBeInTheDocument();
    expect(address()).toBe("");
  });

  it("opens the list for a link to a service the catalog does not have", async () => {
    renderPage("/admin/service-library?source=settings&service=gone");
    expect(await row("Ant Trail")).toBeInTheDocument();
    await waitFor(() => expect(address()).toBe("?source=settings"));
    expect(screen.getByRole("button", { name: "Add Service" })).toBeInTheDocument();
  });

  it("asks before an unsaved edit is left, on Back and on another tab", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderPage("/admin/service-library?service=ant");
    await waitFor(() => expect(nameBox()).toHaveValue("Ant Trail"));
    fireEvent.change(nameBox(), { target: { value: "Ants" } });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(nameBox()).toHaveValue("Ants");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(screen.getByText("Discounts screen")).toBeInTheDocument();
    expect(address()).toBe("?tab=discounts");
  });

  it("asks once when Back is the browser's own", async () => {
    window.history.replaceState(null, "", "/admin/service-library");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<BrowserRouter><ServiceLibraryPage /></BrowserRouter>);
    fireEvent.click(await row("Ant Trail"));
    fireEvent.change(nameBox(), { target: { value: "Ants" } });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.search).toBe("?service=ant"));
    expect(nameBox()).toHaveValue("Ants");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await rowFocused("Ant Trail");
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("ignores the other tabs while a write runs, so its answer finds the service it left", async () => {
    renderPage("/admin/service-library?service=wasp");
    await waitFor(() => expect(nameBox()).toHaveValue("Wasp Visit"));
    const answer = holdWrite();
    fireEvent.click(screen.getByRole("button", { name: "○ Inactive" }));

    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(address()).toBe("?service=wasp");
    expect(screen.queryByText("Discounts screen")).not.toBeInTheDocument();

    await answer();
    expect(await screen.findByRole("button", { name: "● Active" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Discounts" }));
    expect(screen.getByText("Discounts screen")).toBeInTheDocument();
  });

  it("keeps the list locked, Add Service included, when the phone's Back leaves a service whose write still runs", async () => {
    window.history.replaceState(null, "", "/admin/service-library");
    render(<BrowserRouter><ServiceLibraryPage /></BrowserRouter>);
    fireEvent.click(await row("Wasp Visit"));
    const answer = holdWrite();
    fireEvent.click(screen.getByRole("button", { name: "○ Inactive" }));

    act(() => window.history.back());
    expect(await row("Wasp Visit")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add Service" })).toBeDisabled();

    await answer();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add Service" })).toBeEnabled());
    expect(await row("Wasp Visit")).toBeEnabled();
  });

  it.each([
    ["an edit", "?service=roach", "Save Changes"],
    ["a new service", "?service=new", "Create Service"],
  ])("refuses a price finer than a cent on %s, before anything is sent", async (_what, link, save) => {
    renderPage("/admin/service-library" + link);
    fireEvent.change(await screen.findByRole("textbox", { name: "Name" }), { target: { value: "Flea Visit" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Price" }), { target: { value: "0.004" } });
    fireEvent.click(screen.getByRole("button", { name: save }));

    expect(await screen.findByText("Prices are in dollars and whole cents")).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
    expect(nameBox()).toHaveValue("Flea Visit");
  });

  // A real browser runs the window's listeners in the order they were added, so React Router sees
  // the phone's Back before the leave guard does. The record has to stay on screen all the same.
  it("keeps what was typed when the phone's Back is answered Cancel, where no listener can hide the move from React Router", async () => {
    vi.spyOn(Event.prototype, "stopImmediatePropagation").mockImplementation(() => {});
    window.history.replaceState(null, "", "/admin/service-library");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<BrowserRouter><ServiceLibraryPage /></BrowserRouter>);
    fireEvent.click(await row("Ant Trail"));
    fireEvent.change(nameBox(), { target: { value: "Ants" } });
    const typedIn = nameBox();

    act(() => window.history.back());
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.search).toBe("?service=ant"));
    expect(nameBox()).toBe(typedIn);
    expect(nameBox()).toHaveValue("Ants");
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("treats the Catalog tab, tapped beside an open service, as that service's Back", async () => {
    window.history.replaceState(null, "", "/admin/service-library");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<BrowserRouter><ServiceLibraryPage /></BrowserRouter>);
    fireEvent.click(await row("Ant Trail"));
    fireEvent.change(nameBox(), { target: { value: "Ants" } });
    const list = window.history.state.idx - 1;

    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.search).toBe("?service=ant"));
    expect(nameBox()).toHaveValue("Ants");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Catalog" }));
    await rowFocused("Ant Trail");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.history.state.idx).toBe(list);
  });

  it("creates a service, opens it, and Back goes to the list instead of the empty form", async () => {
    renderPage();
    await row("Ant Trail");
    fireEvent.click(screen.getByRole("button", { name: "Add Service" }));
    expect(address()).toBe("?service=new");
    fireEvent.change(nameBox(), { target: { value: "Flea Visit" } });
    // The server sets a new service's closeout rules, so the new form has none to show.
    expect(screen.queryByRole("checkbox", { name: "Customer notice" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create Service" }));

    await waitFor(() => expect(address()).toBe("?service=new-id"));
    expect(nameBox()).toHaveValue("Flea Visit");
    expect(screen.getByRole("checkbox", { name: "Customer notice" })).toBeInTheDocument();
    expect(posts.map((post) => post.name)).toEqual(["Flea Visit"]);
    expect(posts[0]).toMatchObject({
      category: "pest_control",
      billing_type: "recurring",
      min_tech_skill_level: 1,
      color: "#18181B",
      is_active: true,
      booking_enabled: true,
    });
    for (const unsent of [
      "icon",
      "pricing_model_key",
      "typical_materials_cost",
      "scheduling_buffer_minutes",
      "requires_certification",
      "default_equipment",
      "is_taxable",
      "tax_service_key",
      "requires_service_report",
      "requires_application_log",
      "required_photo_count",
      "requires_customer_signature",
      "requires_customer_notice",
      "closeout_requirements_source",
    ]) {
      expect(posts[0]).not.toHaveProperty(unsent);
    }

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await rowFocused("Flea Visit");
    expect(address()).toBe("");
  });

  it("opens a service without a duration as a blank, and has nothing to save until something is edited", async () => {
    rows = [service("foam", "Foam Visit", { default_duration_minutes: null })];
    renderPage("/admin/service-library?service=foam");
    await waitFor(() => expect(nameBox()).toHaveValue("Foam Visit"));
    expect(screen.getByRole("spinbutton", { name: "Duration (min)" })).toHaveValue(null);
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
  });

  it("says when the catalog did not load, and tries again", async () => {
    const working = fetch;
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: "Database is starting" }) })));
    renderPage();
    expect(await screen.findByText("Service catalog unavailable: Database is starting")).toBeInTheDocument();
    expect(screen.queryByText("No services found")).not.toBeInTheDocument();

    vi.stubGlobal("fetch", working);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await row("Ant Trail")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
  });

  it("says in one line that a search found nothing", async () => {
    renderPage();
    await row("Ant Trail");
    fireEvent.change(search(), { target: { value: "zzz" } });
    expect(screen.getByText("No services found")).toBeInTheDocument();
    expect(sections()).toEqual([]);
  });

  // The old screens: a category rail, saved views, chips, a phone dropdown and four status buttons.
  it("keeps one filter, the category with its count, behind Filters, and clears it without clearing the search", async () => {
    renderPage();
    await row("Ant Trail");
    const filters = screen.getByRole("button", { name: /^Filters/ });
    expect(search().compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(filters).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(filters);
    const category = screen.getByRole("combobox", { name: "Category" });
    expect([...category.options].map((option) => option.textContent)).toEqual([
      "All Categories (6)", "Pest Control (3)", "Termite (1)", "Tree & Shrub (1)", "Other (1)",
    ]);

    fireEvent.change(search(), { target: { value: "visit" } });
    fireEvent.change(category, { target: { value: "pest_control" } });
    expect(headings()).toEqual(["Inactive1"]);
    expect(filters).toHaveTextContent("1");

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search()).toHaveValue("visit");
    expect(category).toHaveValue("");
    expect(headings()).toEqual(["Other1", "Inactive1"]);
    expect(screen.queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();
  });

  it("drops a category filter once no service has that category, so All Categories never hides a service", async () => {
    renderPage();
    await row("Ant Trail");
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    fireEvent.change(screen.getByRole("combobox", { name: "Category" }), { target: { value: "tree_shrub" } });
    expect(headings()).toEqual(["Tree & Shrub1"]);

    fireEvent.click(await row("Palm Injection"));
    fireEvent.change(screen.getByRole("combobox", { name: "Category" }), { target: { value: "pest_control" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    await waitFor(() => expect(headings()).toEqual(["Pest Control3", "Other1", "Inactive1", "Archived1"]));
    expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent(/^Filters$/);
  });

  it.each(["inactive", "archived", "waveguard", "recurring", "one-time"])("finds by the word %s what its old filter showed", async (word) => {
    const shown = {
      inactive: ["Inactive1"], archived: ["Archived1"], waveguard: ["Tree & Shrub1"], recurring: ["Tree & Shrub1"],
      "one-time": ["Pest Control2", "Other1", "Inactive1", "Archived1"],
    };
    renderPage();
    await row("Ant Trail");
    fireEvent.change(search(), { target: { value: word } });
    expect(headings()).toEqual(shown[word]);
  });
});
