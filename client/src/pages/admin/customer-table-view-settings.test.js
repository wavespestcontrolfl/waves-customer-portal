import { describe, expect, it } from "vitest";
import {
  ALL_CUSTOMER_TABLE_COLUMNS,
  normalizeCustomerTableViewState,
} from "./customer-table-view-settings";

describe("customer table view settings", () => {
  it("keeps required columns, drops unknown and duplicate columns, and restores canonical order", () => {
    expect(normalizeCustomerTableViewState({
      visibleColumns: ["attention", "unknown", "attention", "property"],
    }).visibleColumns).toEqual(["customer", "property", "attention", "actions"]);
    expect(normalizeCustomerTableViewState({ visibleColumns: "property" }).visibleColumns)
      .toEqual(ALL_CUSTOMER_TABLE_COLUMNS);
  });

  it("keeps known values only, and drops the filters of the removed popup", () => {
    const normalized = normalizeCustomerTableViewState({
      search: "x".repeat(200),
      section: "no_house_note",
      filterTier: "Gold",
      filterLastVisited: "30",
      filterCards: "none",
      healthFilters: { healthGrade: "A" },
      sortBy: "privateField",
      pageSize: 75,
      customerId: "must-not-survive",
    });

    expect(normalized).toEqual({
      search: "x".repeat(160),
      section: "all",
      sortBy: "lastName",
      sortDir: "asc",
      pageSize: 100,
      visibleColumns: ALL_CUSTOMER_TABLE_COLUMNS,
    });
  });

  it.each([
    ["owes", { filterHasBalance: true }],
    ["34209 active customer owes no house note", {
      search: "34209", filterStage: "active_customer", filterHasBalance: true, filterHomeNotes: "missing",
    }],
    ["has note", { filterHomeNotes: "has" }],
    // A space typed at the end is kept, or the next word could not be typed.
    ["Avery ", { search: "Avery ", filterStage: "all", filterHasBalance: false, filterHomeNotes: "all" }],
  ])("a view saved with the old filters searches for %j", (search, saved) => {
    expect(normalizeCustomerTableViewState(saved)).toMatchObject({ search, section: "all" });
  });
});
