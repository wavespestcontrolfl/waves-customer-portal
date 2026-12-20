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
  { key: "no_house_note", label: "No house note" },
  { key: "past", label: "Past" },
];
const SECTION_KEYS = new Set(CUSTOMER_SECTIONS.map(({ key }) => key));
const TIERS = new Set(["all", "Platinum", "Gold", "Silver", "Bronze", "One-Time", "none"]);
const LAST_VISITED = new Set(["all", "30", "90", "180", "never"]);
const CARDS = new Set(["all", "has", "none"]);
const SORTS = new Set([
  "name",
  "lastName",
  "firstName",
  "lifetimeRevenue",
  "leadScore",
  "monthlyRate",
  "lastContactDate",
]);
const HEALTH_GRADES = new Set(["", "A", "B", "C", "D", "F", "ungraded"]);
const HEALTH_RISKS = new Set(["", "low", "moderate", "high", "critical", "at_risk"]);
const CHURN_PROBABILITIES = new Set(["", "0", "25", "50", "75"]);
const RETENTION_OUTCOMES = new Set([
  "",
  "outreach_sent",
  "saved",
  "revenue_saved",
  "upsell_accepted",
  "upsell_revenue",
]);
const PAGE_SIZES = new Set([25, 50, 100, 500]);

function fromSet(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}

function score(value) {
  if (value === "" || value === null || value === undefined) return "";
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 100 ? String(parsed) : "";
}

function normalizeHealthFilters(value) {
  const candidate = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const minHealthScore = score(candidate.minHealthScore);
  // Normalize each bound independently: during typing, the first digit of a
  // valid maximum can temporarily be lower than the minimum.
  const maxHealthScore = score(candidate.maxHealthScore);
  return {
    healthGrade: fromSet(candidate.healthGrade, HEALTH_GRADES, ""),
    healthRisk: fromSet(candidate.healthRisk, HEALTH_RISKS, ""),
    minHealthScore,
    maxHealthScore,
    minChurnProbability: fromSet(String(candidate.minChurnProbability ?? ""), CHURN_PROBABILITIES, ""),
    retention: fromSet(candidate.retention, RETENTION_OUTCOMES, ""),
  };
}

export const CUSTOMER_TABLE_VIEW_DEFAULTS = {
  search: "",
  section: "all",
  filterTier: "all",
  healthFilters: normalizeHealthFilters({}),
  sortBy: "lastName",
  sortDir: "asc",
  filterLastVisited: "all",
  filterCards: "all",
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
    filterTier: fromSet(candidate.filterTier, TIERS, "all"),
    healthFilters: normalizeHealthFilters(candidate.healthFilters),
    sortBy: fromSet(candidate.sortBy, SORTS, "lastName"),
    sortDir: candidate.sortDir === "desc" ? "desc" : "asc",
    filterLastVisited: fromSet(candidate.filterLastVisited, LAST_VISITED, "all"),
    filterCards: fromSet(candidate.filterCards, CARDS, "all"),
    pageSize: PAGE_SIZES.has(Number(candidate.pageSize)) ? Number(candidate.pageSize) : 100,
    visibleColumns: normalizeTableColumns(candidate.visibleColumns, CUSTOMER_TABLE_COLUMNS),
  };
}
