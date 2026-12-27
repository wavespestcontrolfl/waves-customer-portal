// @vitest-environment jsdom
// Search replaces the category buttons and the changelog's category dropdown,
// so it has to reach everything they reached.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingLogicPanel from "./PricingLogicPanel";
import { settingTitle } from "./pricingWords";

const CONFIGS = [
  { config_key: "pest_base", name: "Pest Control Base Price", category: "pest", data: { base: 1295 } },
  { config_key: "rodent_trapping", name: "Rodent Trapping", category: "rodent", data: { standard: 350 } },
  { config_key: "rodent_setup_fee", name: "Bait Setup Fee", category: "rodent", data: { amount: 99 } },
  { config_key: "onetime_preslab", name: "Pre-Slab Termiticide Treatment", category: "one_time", data: { marginDivisor: 0.35 } },
  { config_key: "global_labor_rate", name: "Loaded Labor Rate", category: "global", data: { value: 35 } },
  { config_key: "floors_backup", name: "Backup of old floors", category: "system", data: { value: 350 } },
];
const CHANGES = ["bug", "leak", "rule", "cost", "architecture", "documentation", "infrastructure"].map((category, index) => ({
  id: index + 1, category, summary: `Entry ${index + 1}`, changed_by: "Fixture operator", changed_at: "2026-09-12T12:00:00Z", version_from: "v4", version_to: "v4", rationale: "", affected_services: ["palm"],
}));

const LAWN = {
  st_augustine: [{ sqft_bracket: 5000, tier: "standard", monthly_price: "70.00" }, { sqft_bracket: 10000, tier: "standard", monthly_price: "95.00" }],
  bermuda: [{ sqft_bracket: 5000, tier: "standard", monthly_price: "64.00" }],
};
const RULES = [
  { service_key: "palm_injection", tier_qualifier: true, max_discount_pct: "0.10" },
  { service_key: "mosquito", tier_qualifier: true, max_discount_pct: null, flat_credit: "25.00" },
];
// Newest first. Only the oldest edit is about rodents.
const EDITS = [
  ...Array(30).fill({ config_key: "pest_base", changed_by: "Fixture operator", changed_at: "2026-09-12T12:00:00Z" }),
  { config_key: "rodent_trapping", changed_by: "Fixture operator", changed_at: "2026-08-04T02:30:00Z" }, // Aug 3 in Florida
];
// The server sends the newest entries only, unless it is asked for all.
const newest = (rows, url, count) => url.endsWith("limit=all") ? rows : rows.slice(0, count);

const response = (data) => ({ ok: true, status: 200, json: async () => data });
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: (key) => key === "waves_admin_user" ? JSON.stringify({ role: "admin" }) : "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url === "/api/admin/pricing-config") return response({ configs: CONFIGS });
    if (url === "/api/admin/pricing-config/lawn-brackets") return response({ tracks: LAWN });
    if (url === "/api/admin/pricing-config/discount-rules") return response({ rules: RULES });
    if (url.startsWith("/api/admin/pricing-config/changelog")) return response({ entries: newest(CHANGES, url, 3) });
    if (url.startsWith("/api/admin/pricing-config/audit-log")) return response({ logs: newest(EDITS, url, 30) });
    throw new Error(`Unexpected request: GET ${url}`);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Location() {
  return <output data-testid="search">{useLocation().search}</output>;
}
const renderPanel = (search = "") => render(<MemoryRouter initialEntries={[`/admin/pricing-logic${search}`]}><PricingLogicPanel /><Location /></MemoryRouter>);
const search = (text) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: text } });
const cards = () => CONFIGS.map(settingTitle).filter((name) => screen.queryByText(name));

describe("Prices list", () => {
  it("finds a setting by the label on its row, not only by its stored name", async () => {
    renderPanel();
    search("starting price");
    expect(await screen.findByText("Regular visit")).toBeInTheDocument();
    expect(cards()).toEqual(["Regular visit"]);
  });

  it("opens every service from one list, and goes back to it", async () => {
    renderPanel();
    expect(screen.getByRole("searchbox")).toHaveAttribute("placeholder", "Search");
    for (const name of ["Pest", "Lawn", "Trees & shrubs", "Palms", "Mosquito", "Termite", "Rodent", "One-time", "WaveGuard", "Labor & fees", "Price history"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getByRole("heading", { level: 2, name })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "All prices" }));
      expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    }
  });

  it("shows only the open service, and the server's own categories without a row stay hidden", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Rodent" }));
    expect(await screen.findByText("Trapping")).toBeInTheDocument();
    expect(cards()).toEqual(["Trapping", "Bait setup fee"]);
    expect(screen.getByTestId("search")).toHaveTextContent("?service=rodent");
  });

  it.each([
    ["rodent_bait", "Rodent"], ["lawn_care", "Lawn"], ["pest_control", "Pest"], ["termite_bait", "Termite"], ["tree_shrub", "Trees & shrubs"],
    ["palm_injection", "Palms"], ["trenching", "One-time"], ["exclusion", "One-time"], ["one_time_lawn", "One-time"], ["pest_initial_roach", "Pest"],
  ])("opens the settings behind a flagged %s line", async (key, label) => {
    renderPanel(`?service=${key}&focus=margin`);
    expect(screen.getByRole("heading", { level: 2, name: label })).toBeInTheDocument();
  });

  // German roach and stinging insect prices are not settings on this page.
  it.each(["commercial_pest", "german_roach", "stinging"])("shows the whole list for a %s line, which has no settings here, and drops the flag once a service is chosen", async (key) => {
    renderPanel(`?service=${key}&focus=margin`);
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pest" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?service=pest");
    expect(screen.getByTestId("search")).not.toHaveTextContent("focus");
  });
});

describe("Prices search", () => {
  it.each([
    ["trapping", ["Trapping"]],
    ["RODENT", ["Trapping", "Bait setup fee"]],
    ["$1,295", ["Regular visit"]],
    ["350", ["Trapping"]],
    ["pre slab", ["Pre-slab termite treatment"]],
    ["margin divisor", ["Pre-slab termite treatment"]],
    ["marginDivisor", ["Pre-slab termite treatment"]],
    ["35.0%", ["Pre-slab termite treatment"]],
    ["labor & fees", ["Labor"]],
    ["fee bait", ["Bait setup fee"]],
  ])("finds %s in every service by name, field or amount", async (text, expected) => {
    renderPanel("?service=pest");
    await screen.findByText("Regular visit");
    search(text);
    expect(cards()).toEqual(expected);
  });

  it.each([
    ["lawn 70", "Monthly lawn prices", ["5,000"]],
    ["$64", "Monthly lawn prices", ["5,000"]],
    ["st. augustine 10000", "Monthly lawn prices", ["10,000"]],
    ["applications per year", "Monthly lawn prices", ["5,000", "10,000"]], // the words before the look
    ["$6", "Monthly lawn prices", ["5,000"]], // a dollar amount: Bermuda's $64, never the 6 visits a year
    ["6 visits", "Monthly lawn prices", ["5,000", "10,000"]], // the words above the column
    ["6 times a year", "Monthly lawn prices", ["5,000", "10,000"]], // a visit count picks the tier, not a price that starts with 6
  ])("finds %s in the table that holds it, and shows only the rows that match", async (text, name, rows) => {
    renderPanel();
    search(text);
    const table = await screen.findByRole("table", { name });
    expect(within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0].textContent)).toEqual(rows);
    expect(screen.getAllByRole("table")).toHaveLength(1);
  });

  it.each([
    ["palm discount", ["Palm injection"]],
    ["10%", ["Palm injection"]],
    ["waveguard discount", ["Palm injection", "Mosquito"]],
    ["counts toward tier", ["Palm injection", "Mosquito"]],
    ["up to 10% off", ["Palm injection"]], // as the row reads
    ["full tier discount", ["Mosquito"]],
  ])("finds %s in the discounts, and shows only the services that match", async (text, names) => {
    renderPanel();
    search(text);
    const title = await screen.findByRole("heading", { name: "Discounts by service" });
    const rows = within(title.parentElement).getAllByRole("button", { expanded: names.length === 1 });
    expect(rows.map((row) => row.querySelector("span > span").textContent)).toEqual(names);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("reads a visit count as a lawn tier, so with no 9-visit price it finds nothing", async () => {
    renderPanel();
    search("lawn 70");
    await screen.findByRole("table", { name: "Monthly lawn prices" });
    search("9 times a year"); // St. Augustine's $95 starts with 9, but it is a 6-visit price
    expect(screen.queryByRole("table", { name: "Monthly lawn prices" })).not.toBeInTheDocument();
    expect(screen.getByText("No prices match.")).toBeInTheDocument();
  });

  it("reads a visit count as plain words on a lawn setting, which has no price table", async () => {
    const lists = globalThis.fetch;
    const lawnSetting = { config_key: "lawn_times_cap", name: "Lawn Times a Year Cap", category: "lawn", data: { value: 9 } };
    vi.stubGlobal("fetch", vi.fn(async (url) => url === "/api/admin/pricing-config" ? response({ configs: [...CONFIGS, lawnSetting] }) : lists(url)));
    renderPanel();
    search("9 times a year");
    expect(await screen.findByText("Lawn Times a Year Cap")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Monthly lawn prices" })).not.toBeInTheDocument();
  });

  it("opens the lawn table on the grass that has the price, and says so when nothing matches", async () => {
    renderPanel();
    search("64");
    expect(await screen.findByRole("tab", { name: "Bermuda", selected: true })).toBeInTheDocument();
    search("zzz");
    expect(await screen.findByText("No prices match.")).toBeInTheDocument();
    search("");
    expect(screen.getByRole("button", { name: "Price history" })).toBeInTheDocument();
  });
});

describe("Price history search", () => {
  it("reads a typed date as the day shown, so \"sep 1\" is not Sep 12", async () => {
    renderPanel("?service=history");
    await screen.findAllByText("Regular visit");
    search("sep 1");
    expect(screen.queryAllByText("Regular visit")).toHaveLength(0);
    expect(screen.getByText("No rule changes match.")).toBeInTheDocument();
    search("pest sep 12, 2026");
    expect(screen.getAllByText("Regular visit")).toHaveLength(30);
    search("sep 12, 2025");
    expect(screen.queryAllByText("Regular visit")).toHaveLength(0);
  });

  it("finds an edit by the names it shows, not only by the stored ones", async () => {
    renderPanel("?service=history");
    await screen.findAllByText("Regular visit");
    search("regular visit");
    expect(screen.getAllByText("Regular visit")).toHaveLength(30);
    search("app update");
    expect(screen.queryAllByText("Regular visit")).toHaveLength(0);
  });

  it("finds an edit by the Eastern date it shows, not by the UTC one", async () => {
    renderPanel("?service=history");
    await screen.findAllByText("Regular visit");
    search("aug 3");
    expect(screen.getByText(/Aug 3, 2026/)).toBeInTheDocument();
    search("aug 4");
    expect(screen.queryByText("Trapping")).not.toBeInTheDocument();
  });

  it("finds every category the old dropdown listed and every edit, also those older than the newest ones", async () => {
    renderPanel("?service=history");
    const changes = await screen.findByRole("list", { name: "Rule changes" });
    for (const { category, summary } of CHANGES) {
      search(category);
      expect(within(changes).getByText(summary)).toBeInTheDocument();
      expect(within(changes).getAllByText(/^Entry \d$/)).toHaveLength(1);
    }
    search("");
    expect(screen.getAllByText("Regular visit")).toHaveLength(30);
    expect(screen.queryByText("Trapping")).not.toBeInTheDocument();
    search("rodent trapping");
    expect(screen.getByText("Trapping")).toBeInTheDocument();
    expect(screen.getByText("No rule changes match.")).toBeInTheDocument();
  });
});
