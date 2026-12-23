import { normalizeTableColumns } from "../../lib/adminTableViewStorage";

export const CUSTOMER_TABLE_COLUMNS = [
  { id: "customer", label: "Customer", required: true },
  { id: "property", label: "Property" },
  { id: "tier", label: "WaveGuard Tier" },
  { id: "nextService", label: "Next service" },
  { id: "attention", label: "Attention" },
  { id: "actions", label: "Actions", required: true },
];

export const ALL_CUSTOMER_TABLE_COLUMNS = CUSTOMER_TABLE_COLUMNS.map(({ id }) => id);

// The lists staff work through, as one swipe row (server/services/customer-status-search.js holds the rows of each).
export const CUSTOMER_SECTIONS = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "leads", label: "Leads" },
  { key: "owes", label: "Owes" },
  { key: "at_risk", label: "At risk" },
  { key: "past", label: "Past" },
];
const SECTION_KEYS = new Set(CUSTOMER_SECTIONS.map(({ key }) => key));
const SORTS = new Set([
  "name",
  "lastName",
  "firstName",
  "lifetimeRevenue",
  "leadScore",
  "monthlyRate",
  "lastContactDate",
]);
const PAGE_SIZES = new Set([25, 50, 100, 500]);

function fromSet(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}

export const CUSTOMER_TABLE_VIEW_DEFAULTS = {
  search: "",
  section: "all",
  sortBy: "lastName",
  sortDir: "asc",
  pageSize: 100,
  visibleColumns: ALL_CUSTOMER_TABLE_COLUMNS,
  page: 1,
  scrollTop: 0,
};

// A view saved with the old status, balance or house-note filter: the search finds the same customers by these
// words (server/services/customer-status-search.js), and staff see in the box what narrows their list.
function savedSearch({ search, filterStage, filterHasBalance, filterHomeNotes }) {
  return [
    search,
    filterStage !== "all" && String(filterStage ?? "").replaceAll("_", " "),
    filterHasBalance === true && "owes",
    { missing: "no house note", has: "has note" }[filterHomeNotes],
  ].filter((part) => part && typeof part === "string").join(" ").slice(0, 160);
}

export function normalizeCustomerTableViewState(value) {
  const candidate = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    search: savedSearch(candidate),
    section: fromSet(candidate.section, SECTION_KEYS, "all"),
    sortBy: fromSet(candidate.sortBy, SORTS, "lastName"),
    sortDir: candidate.sortDir === "desc" ? "desc" : "asc",
    pageSize: PAGE_SIZES.has(Number(candidate.pageSize)) ? Number(candidate.pageSize) : 100,
    visibleColumns: normalizeTableColumns(candidate.visibleColumns, CUSTOMER_TABLE_COLUMNS),
  };
}
