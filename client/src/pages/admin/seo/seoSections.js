// admin-ui-standard: v1
// The SEO screen's sections, and the address that selects one.

// One row, ordered by how often each view is opened.
export const SEO_SECTIONS = [
  { key: "dashboard", label: "Dashboard" },
  { key: "backlinks", label: "Links" },
  { key: "rankings-monitor", label: "Monitor" },
  { key: "geo-grid", label: "Grid" },
  { key: "site-audit", label: "Health" },
  { key: "analytics", label: "Analytics" },
  { key: "by-site", label: "Sites" },
  { key: "refresh-audit", label: "Refresh" },
  { key: "advisor", label: "Advisor" },
];

// Links is the one section with parts of its own (the header's second row).
export const LINKS_SECTIONS = [
  { key: "overview", label: "Overview" },
  { key: "citations", label: "Citations" },
  { key: "gaps", label: "Gaps" },
  { key: "llm", label: "Mentions" },
  { key: "prospects", label: "Outreach" },
  { key: "agent", label: "Agent" },
];

// Until 2026-12-24 the views sat in six groups. An old link that names only
// its group, or a view that never existed, opens that group's first view.
const GROUP_FIRST_VIEW = new Map([
  ["command", "dashboard"],
  ["strategy", "refresh-audit"],
  ["performance", "rankings-monitor"],
  ["authority", "backlinks"],
  ["technical", "site-audit"],
  ["measurement", "analytics"],
]);

// Views that left the screen: an old link opens the dashboard.
const RETIRED_VIEWS = new Set([
  "rankings",
  "ai-overview",
  "actions",
  "content-qa",
  "url-intel",
  "indexation",
]);

const has = (list, key) => list.some((item) => item.key === key);

function resolveView(view, group) {
  if (has(SEO_SECTIONS, view)) return view;
  if (RETIRED_VIEWS.has(view)) return "dashboard";
  return GROUP_FIRST_VIEW.get(group) || "dashboard";
}

/** The view, and the part of Links, an address asks for. */
export function resolveSeoView(searchParams) {
  const view = resolveView(searchParams.get("view"), searchParams.get("workspace"));
  const part = searchParams.get("linksTab");
  const linksTab = view === "backlinks" && has(LINKS_SECTIONS, part) ? part : "overview";
  return { view, linksTab };
}

/** The address for a view, keeping every unrelated parameter. */
export function seoSearch(searchParams, view, linksTab = "overview") {
  const next = new URLSearchParams(searchParams);
  next.delete("workspace");
  next.set("view", view);
  if (view === "backlinks" && linksTab !== "overview") next.set("linksTab", linksTab);
  else next.delete("linksTab");
  return `?${next.toString()}`;
}

/** What the usage log records: the part of Links on screen, else the view. */
export function seoUsageTab({ view, linksTab }) {
  return view === "backlinks" && linksTab !== "overview" ? linksTab : view;
}
