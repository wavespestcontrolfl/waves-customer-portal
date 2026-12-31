import { describe, expect, it } from "vitest";
import { SERVICE_CATEGORIES } from "../../../constants/serviceCategories";
import { groupCatalog, searchCatalog } from "./catalogSearch";

const service = (name, fields = {}) => ({
  id: name, name, category: "pest_control", billing_type: "one_time", frequency: null, pricing_type: "variable",
  base_price: null, is_waveguard: false, is_active: true, is_archived: false, ...fields,
});
const CATALOG = [
  service("Quarterly Pest Control", { billing_type: "recurring", frequency: "quarterly", is_waveguard: true }),
  service("Monthly Pest Control", { billing_type: "recurring", frequency: "monthly" }),
  service("Bi-Monthly Pest Control", { billing_type: "recurring", frequency: "bimonthly" }),
  service("Roach Cleanout", { base_price: "15.00", pricing_type: "fixed", description: "Free follow-up, monthly if needed" }),
  service("One-Time Pest Treatment", { base_price: "150.00" }),
  service("Old Roach Package", { is_archived: true, is_active: false }),
  service("Lawn Care Every 6 Weeks", { category: "lawn_care", service_key: "lawn_care_6week", billing_type: "recurring", frequency: "every_6_weeks" }),
  service("Tree Program", { category: "tree_shrub", subcategory: "Hedge Work", billing_type: "recurring", frequency: "annual" }),
  service("Semi-Annual Palm Injection", { category: "tree_shrub", billing_type: "recurring", frequency: "semiannual" }),
  service("Paused Wildlife Visit", { category: "specialty", is_active: false }),
  service("WDO Inspection", { category: "inspection", service_key: "wdo_inspection" }),
  service("Member Termite Check", { category: "inspection", billing_type: "free" }),
  service("Termite Liquid Treatment", { category: "termite", base_price: "1234.50", pricing_type: "quoted" }),
  service("Uncategorized Visit", { category: null }),
  service("Legacy Bundle Visit", { category: "legacy_bundle" }),
];
const names = (query) => searchCatalog(CATALOG, query).map((row) => row.name).sort();

describe("catalog search", () => {
  it.each([
    ["inactive", ["Paused Wildlife Visit"]],
    ["archived", ["Old Roach Package"]],
    ["archived roach", ["Old Roach Package"]],
    ["active roach", ["Roach Cleanout"]],
    ["monthly", ["Monthly Pest Control"]],
    ["bi-monthly", ["Bi-Monthly Pest Control"]],
    ["bimonthly", ["Bi-Monthly Pest Control"]],
    ["annual", ["Tree Program"]],
    ["semi annual", ["Semi-Annual Palm Injection"]],
    ["every 6 weeks", ["Lawn Care Every 6 Weeks"]],
    ["6wk", ["Lawn Care Every 6 Weeks"]],
    ["free", ["Member Termite Check"]],
    ["WaveGuard", ["Quarterly Pest Control"]],
    ["wg", ["Quarterly Pest Control"]],
    ["$15", ["Roach Cleanout"]],
    ["15", ["Roach Cleanout"]],
    ["$1,234.50", ["Termite Liquid Treatment"]],
    ["$", ["One-Time Pest Treatment", "Roach Cleanout", "Termite Liquid Treatment"]],
    ["one time roach", ["Old Roach Package", "Roach Cleanout"]],
    ["legacy", ["Legacy Bundle Visit"]],
    ["quoted termite", ["Termite Liquid Treatment"]],
    ["quart", ["Quarterly Pest Control"]],
    ["termite letter", ["WDO Inspection"]],
    ["pest bimonthly", ["Bi-Monthly Pest Control"]],
    ["recurring turf", ["Lawn Care Every 6 Weeks"]],
    ["hedge", ["Tree Program"]],
    ["nothing like this", []],
  ])("%s", (query, expected) => {
    expect(names(query)).toEqual(expected);
  });

  // What the removed rail, chips, category dropdown and status buttons showed.
  const live = (row) => row.is_active && !row.is_archived;
  it.each([
    ["recurring", (row) => row.billing_type === "recurring"],
    ["one-time", (row) => row.billing_type === "one_time"],
    ["waveguard", (row) => row.is_waveguard],
    ...SERVICE_CATEGORIES.map(({ value, label }) => [label, (row) => (row.category || "other") === value]),
    ["tree and shrub", (row) => row.category === "tree_shrub"],
  ])("finds everything the old %s filter showed", (query, filter) => {
    expect(names(query)).toEqual(expect.arrayContaining(CATALOG.filter((row) => live(row) && filter(row)).map((row) => row.name)));
  });

  it("lists every service when the box is empty", () => {
    expect(names("  ")).toHaveLength(CATALOG.length);
  });
});

it("groups by category, with switched-off and archived services last", () => {
  expect(groupCatalog(CATALOG).map((group) => [group.label, group.services.length])).toEqual([
    ["Pest Control", 5], ["Lawn Care", 1], ["Termite", 1], ["Tree & Shrub", 2], ["Inspection", 2], ["Other", 2], ["Inactive", 1], ["Archived", 1],
  ]);
});

it("lists each category A to Z by the name on the row, whatever the stored sort number", () => {
  const row = (name, sort_order) => ({ id: name, name, sort_order, category: "pest_control", is_active: true });
  const [group] = groupCatalog([row("Web Sweep", 1), row("Quarterly Pest Control Service", 2), row("Bi-Monthly Pest Control Service", 3)]);
  expect(group.services.map(({ name }) => name)).toEqual(["Bi-Monthly Pest Control Service", "Quarterly Pest Control Service", "Web Sweep"]);
});
