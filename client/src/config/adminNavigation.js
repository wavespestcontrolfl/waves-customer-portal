import {
  Activity,
  Banknote,
  Bell,
  BookMarked,
  BookOpen,
  Building2,
  Calculator,
  Calendar,
  CalendarCheck,
  Camera,
  ClipboardList,
  Clock,
  FileText,
  Gavel,
  Gift,
  Home,
  Landmark,
  LayoutDashboard,
  Megaphone,
  Menu,
  MessageSquare,
  Newspaper,
  Package,
  Receipt,
  Search,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Star,
  Tags,
  Truck,
  UserPlus,
  Users,
  Wrench,
  Bot,
} from "lucide-react";

// Canonical metadata for every destination in Waves Admin.
// Desktop uses the 5-group workspace sidebar (getAdminWorkspaceGroups); phone
// uses 5 bottom tabs (getAdminMobileTabs) plus the Menu directory
// (getAdminMobileMenu). Every destination keeps its own URL and role rule.
//
// `adminOnly: true` scopes a destination to role === 'admin' (the owner).
// A technician-role login keeps only the day-to-day service surfaces:
// today, schedule, reports, customers, messages, assessments, staff
// time-tracking, equipment, inventory, knowledge, settings. Sales, marketing,
// finance, and system destinations are owner-only. The sidebar, Menu page, and
// deep-link guard (isPathAdminOnly) all read this rule; the API's
// requireAdmin / requireTechOrAdmin middleware stays the real enforcement.
export const ADMIN_NAV_ITEMS = {
  dashboard: {
    id: "dashboard",
    path: "/admin/dashboard",
    sectionPaths: ["/admin"],
    label: "Dashboard",
    icon: LayoutDashboard,
    mobileTabIcon: Home,
    keywords: ["home", "overview", "numbers"],
    // server/routes/admin-dashboard.js is requireAdmin — the page is a wall
    // of 403s for any other role. Technicians land on Schedule.
    adminOnly: true,
  },
  alerts: {
    id: "alerts",
    path: "/admin/alerts",
    label: "Alerts",
    icon: Bell,
    keywords: ["today", "board", "alerts", "inbox", "action queue", "notifications"],
    adminOnly: true,
  },
  // The technician field workspace (route, visits, tools) inside Waves Admin.
  // Only a technician's menu lists it, for the time clock: Schedule holds the rest (owner 2026-12-23).
  today: {
    id: "today",
    path: "/admin/today",
    label: "Today",
    // The menus name what is still only there.
    workspaceLabel: "Time clock",
    moreLabel: "Time clock and truck check",
    technicianMenu: true,
    icon: CalendarCheck,
    keywords: ["route", "field", "visits", "my day"],
  },
  customers: {
    id: "customers",
    path: "/admin/customers",
    label: "Customers",
    icon: Users,
  },
  pipeline: {
    id: "pipeline",
    path: "/admin/pipeline",
    label: "Quotes",
    mobileTabLabel: "Quotes",
    icon: ClipboardList,
    adminOnly: true,
    workspacePath: "/admin/pipeline?tab=leads",
    keywords: ["pipeline", "leads", "estimates", "quotes", "sales", "opportunities"],
  },
  schedule: {
    id: "schedule",
    path: "/admin/schedule",
    sectionPaths: ["/admin/dispatch"],
    label: "Schedule",
    keywords: ["dispatch", "calendar", "appointments", "board", "truck", "load", "low stock", "gas", "tools", "gate codes", "ready", "stops"],
    icon: Calendar,
  },
  // A Schedule section since 2026-12-24; metadata stays for usage history.
  truck: {
    id: "truck",
    path: "/admin/truck",
    label: "Truck",
    icon: Truck,
    hiddenFromMenu: true,
  },
  staff: {
    id: "staff",
    path: "/admin/timetracking",
    label: "Staff",
    keywords: ["time tracking", "timesheets", "team", "recruiting", "hiring", "careers"],
    icon: Clock,
  },
  services: {
    id: "services",
    path: "/admin/service-library",
    label: "Services",
    keywords: ["operations", "catalog", "treatments", "discounts", "mixing", "mix safety", "truck cards"],
    icon: BookOpen,
    adminOnly: true,
  },
  // Forms, Lawn, Prospects and Contracts are sections of one Documents page (owner 2026-12-23).
  // Each section keeps its own address, so saved links and the role guard are unchanged.
  jobs: {
    id: "jobs",
    keywords: ["forms", "state forms", "wdo", "pre-treat", "certificates", "reports", "service reports", "fdacs", "operations", "assessments", "lawn"],
    adminKeywords: ["prospects", "photos", "pest identifier", "contracts", "agreements", "templates", "requests"],
    path: "/admin/projects",
    sectionPaths: ["/admin/lawn-assessments", "/admin/contracts"],
    label: "Documents",
    icon: FileText,
  },
  // A Documents section; metadata stays for usage history.
  contracts: {
    id: "contracts",
    path: "/admin/contracts",
    label: "Contracts",
    keywords: ["customers", "documents", "agreements"],
    icon: FileText,
    adminOnly: true,
    hiddenFromMenu: true,
  },
  communications: {
    id: "communications",
    path: "/admin/communications",
    label: "Messages",
    mobileTabLabel: "Messages",
    keywords: ["communications", "messages", "sms", "calls", "email", "inbox"],
    icon: MessageSquare,
  },
  reviews: {
    id: "reviews",
    path: "/admin/reviews",
    label: "Reviews",
    keywords: ["marketing", "gbp"],
    icon: Star,
    adminOnly: true,
  },
  referrals: {
    id: "referrals",
    path: "/admin/referrals",
    label: "Referrals",
    keywords: ["marketing"],
    icon: Gift,
    adminOnly: true,
  },
  ppc: {
    id: "ppc",
    path: "/admin/ppc",
    label: "PPC",
    keywords: ["ads", "paid search", "advertising", "marketing"],
    icon: Megaphone,
    adminOnly: true,
  },
  seo: {
    id: "seo",
    path: "/admin/seo",
    label: "SEO",
    keywords: ["marketing", "backlinks"],
    icon: Search,
    adminOnly: true,
  },
  social: {
    id: "social",
    keywords: ["social media", "marketing"],
    path: "/admin/social-media",
    label: "Social",
    icon: Share2,
    adminOnly: true,
  },
  blog: {
    id: "blog",
    path: "/admin/blog",
    label: "Blog",
    keywords: ["marketing", "content"],
    icon: Newspaper,
    adminOnly: true,
  },
  newsletter: {
    id: "newsletter",
    path: "/admin/newsletter",
    label: "Newsletter",
    keywords: ["marketing"],
    icon: Send,
    adminOnly: true,
  },
  // The Lawn and Prospects sections of Documents; metadata stays for usage history.
  assessments: {
    id: "assessments",
    path: "/admin/lawn-assessments",
    label: "Assessments",
    keywords: ["operations", "lawn"],
    icon: Camera,
    hiddenFromMenu: true,
  },
  // A Staff section since 2026-12-22; metadata stays for usage history.
  recruiting: {
    id: "recruiting",
    path: "/admin/recruiting",
    label: "Recruiting",
    keywords: ["team", "hiring", "careers"],
    icon: UserPlus,
    adminOnly: true,
    hiddenFromMenu: true,
  },
  agents: {
    id: "agents",
    keywords: ["agent ops", "ai"],
    path: "/admin/agents",
    label: "Agents",
    icon: Bot,
    adminOnly: true,
  },
  // Hidden from top-level menus (owner 2026-12-01); metadata stays for usage
  // labels and active-state resolution when opened by direct bookmark.
  agentEstimate: {
    id: "agentEstimate",
    keywords: ["agent estimate"],
    path: "/admin/agent-estimate",
    label: "Estimator",
    icon: Sparkles,
    flag: "agent_estimate",
    adminOnly: true,
    hiddenFromMenu: true,
  },
  bids: {
    id: "bids",
    keywords: [
      "sales", "bid", "bids", "rfp", "rfq", "invitation to bid", "buildingconnected", "procore", "blue book", "proposal",
      "bid desk", "bid kit", "bid documents", "license copy", "insurance certificate", "w-9", "references", "facts sheet", "government bid",
      "builders", "pool builders", "home builders", "permits", "pre-slab",
      "restaurants", "new restaurants", "restaurant inspections", "dbpr", "commercial leads",
      "mail", "postcards", "new homes", "new home buyers", "mailer",
    ],
    path: "/admin/bids",
    label: "Bids",
    icon: Gavel,
    adminOnly: true,
  },
  equipment: {
    id: "equipment",
    path: "/admin/equipment",
    label: "Equipment",
    keywords: ["operations", "fleet"],
    icon: Wrench,
  },
  inventory: {
    id: "inventory",
    path: "/admin/inventory",
    label: "Inventory",
    keywords: ["operations", "products", "stock", "matching", "price match"],
    icon: Package,
    // Technicians get stock and the Order list one tap away, where the office has Quotes.
    technicianTab: true,
  },
  // An Inventory section since 2026-12-22; metadata stays for usage history.
  priceMatch: {
    id: "priceMatch",
    keywords: ["price match", "sales"],
    path: "/admin/price-match",
    label: "Matching",
    icon: Tags,
    adminOnly: true,
    hiddenFromMenu: true,
  },
  compliance: {
    id: "compliance",
    path: "/admin/compliance",
    label: "Compliance",
    keywords: ["operations", "fdacs", "licenses"],
    icon: ShieldCheck,
    adminOnly: true,
  },
  knowledge: {
    id: "knowledge",
    path: "/admin/knowledge",
    label: "Knowledge",
    keywords: ["operations", "field guide", "wiki"],
    icon: BookMarked,
  },
  invoices: {
    id: "invoices",
    path: "/admin/invoices",
    label: "Invoices",
    keywords: ["billing", "money"],
    icon: FileText,
    adminOnly: true,
  },
  recovery: {
    id: "recovery",
    path: "/admin/billing-recovery",
    label: "Recovery",
    keywords: ["billing", "billing recovery", "missing invoices", "overdue", "needs attention"],
    icon: Banknote,
    adminOnly: true,
  },
  payers: {
    id: "payers",
    keywords: ["billing", "billing accounts"],
    path: "/admin/payers",
    label: "Payers",
    icon: Building2,
    adminOnly: true,
  },
  banking: {
    id: "banking",
    path: "/admin/banking",
    label: "Banking",
    keywords: ["accounting", "payouts", "payments"],
    icon: Landmark,
    adminOnly: true,
  },
  taxes: {
    id: "taxes",
    path: "/admin/tax",
    label: "Taxes",
    keywords: ["bookkeeping", "accounting", "books and taxes"],
    icon: Receipt,
    adminOnly: true,
  },
  pricing: {
    id: "pricing",
    path: "/admin/pricing-logic",
    label: "Pricing",
    keywords: ["operations", "margins"],
    icon: Calculator,
    adminOnly: true,
  },
  // Hidden from top-level menus (owner 2026-12-01); reachable by bookmark or
  // Settings → System.
  toolHealth: {
    id: "toolHealth",
    keywords: ["tool health", "system health"],
    path: "/admin/tool-health",
    label: "Health",
    icon: Activity,
    adminOnly: true,
    hiddenFromMenu: true,
  },
  settings: {
    id: "settings",
    path: "/admin/settings",
    label: "Settings",
    icon: Settings,
  },
  // The fifth mobile tab. Routes to /admin/more (id / path / usage source stay
  // stable as `more` while the user-facing label is "Menu").
  more: {
    id: "more",
    path: "/admin/more",
    label: "Menu",
    icon: Menu,
  },
};

const FIELD_OPS_ITEM_IDS = [
  "jobs",
  "services",
  "pricing",
  "equipment",
  "inventory",
  "compliance",
  "knowledge",
];

const NAV_SECTION_DEFINITIONS = [
  { section: "Daily", itemIds: ["alerts", "schedule", "communications", "pipeline", "customers", "dashboard", "today"] },
  { section: "Money", itemIds: ["invoices", "recovery", "payers", "banking", "taxes"] },
  { section: "Field", itemIds: FIELD_OPS_ITEM_IDS },
  { section: "Growth", itemIds: ["reviews", "seo", "ppc", "blog", "newsletter", "social", "referrals", "bids"] },
  { section: "Company", itemIds: ["staff", "agents", "settings"] },
];

// Order on the mobile bottom bar:
// - Admin: Schedule, Messages, Quotes, Customers, Menu
// - Technician, and an admin in Field view: Schedule, Messages, Customers, Inventory, Menu
const MOBILE_TAB_IDS = [
  "schedule",
  "communications",
  "pipeline",
  "customers",
  "inventory",
  "more",
];

function materializeItem(itemId, surface) {
  const item = ADMIN_NAV_ITEMS[itemId];
  if (!item) throw new Error(`Unknown admin navigation item: ${itemId}`);
  return {
    id: item.id,
    path:
      surface === "more" && item.morePath
        ? item.morePath
        : surface === "workspace" && item.workspacePath
          ? item.workspacePath
          : item.path,
    label:
      surface === "mobileTab" && item.mobileTabLabel
        ? item.mobileTabLabel
        : (surface === "more" && item.moreLabel) || item.label,
    icon:
      surface === "mobileTab" && item.mobileTabIcon
        ? item.mobileTabIcon
        : item.icon,
    adminOnly: Boolean(item.adminOnly),
    technicianTab: Boolean(item.technicianTab),
    technicianMenu: Boolean(item.technicianMenu),
    flag: item.flag || null,
    anyFlag: item.anyFlag || null,
    keywords: item.keywords || [],
    sectionPaths: item.sectionPaths,
  };
}

const MOBILE_MORE_SECTION_DEFINITIONS = NAV_SECTION_DEFINITIONS.map(
  ({ section, itemIds }) => ({
    section,
    itemIds: itemIds.filter((itemId) => !["schedule", "communications", "customers", "more"].includes(itemId)),
  }),
).filter(({ itemIds }) => itemIds.length > 0);

export const ADMIN_MOBILE_MORE_SECTIONS = MOBILE_MORE_SECTION_DEFINITIONS.map(
  ({ section, itemIds }) => ({
    section,
    items: itemIds.map((itemId) => materializeItem(itemId, "more")),
  }),
);

export const ADMIN_MOBILE_TABS = MOBILE_TAB_IDS.map((itemId) =>
  materializeItem(itemId, "mobileTab"),
);

// The 5 bottom tabs one login sees:
// - Admin: Schedule, Messages, Quotes, Customers, Menu
// - Technician, and an admin in Field view: Schedule, Messages, Customers, Inventory, Menu (Quotes is adminOnly)
export function getAdminMobileTabs(role) {
  return ADMIN_MOBILE_TABS.filter((item) => (!item.adminOnly || role === "admin")
    && (!item.technicianTab || role === "technician"));
}

// Canonical destinations shown in navigation menus (excludes mobile `more` tab
// and destinations intentionally hidden from top-level menus).
export const ADMIN_WORKSPACE_DESTINATIONS = Object.values(ADMIN_NAV_ITEMS)
  .filter(({ id, hiddenFromMenu }) => id !== "more" && !hiddenFromMenu)
  .map((item) => ({
    ...item,
    label: item.workspaceLabel || item.label,
    path: item.workspacePath || item.path,
  }));

// 5 flat desktop sidebar groups (owner 2026-12-01): Daily stays expanded as
// one-click rows at top; Money, Field, Growth, and Company collapse.
const WORKSPACE_GROUPS = [
  {
    id: "daily",
    label: "Daily",
    icon: Calendar,
    alwaysOpen: true,
    itemIds: ["alerts", "schedule", "communications", "pipeline", "customers", "dashboard", "today"],
    section: "Daily",
  },
  {
    id: "money",
    label: "Money",
    icon: Landmark,
    itemIds: ["invoices", "recovery", "payers", "banking", "taxes"],
    section: "Manage",
  },
  {
    id: "fieldOps",
    label: "Field",
    icon: Wrench,
    itemIds: FIELD_OPS_ITEM_IDS,
    section: "Manage",
  },
  {
    id: "growth",
    label: "Growth",
    icon: Megaphone,
    itemIds: ["reviews", "seo", "ppc", "blog", "newsletter", "social", "referrals", "bids"],
    section: "Manage",
  },
  {
    id: "teamSystem",
    label: "Company",
    icon: Users,
    itemIds: ["staff", "agents", "settings"],
    section: "Manage",
  },
];

// Phone Menu (/admin/more) keeps every non-tab destination inside 4
// collapsible groups named like the desktop sidebar (no Quick access block).
// Daily pages that are not tabs sit under Money and Field; Agents and Settings
// are System links. Group ids are saved on each device, so they stay as they are.
const MOBILE_BUSINESS_GROUPS = [
  { id: "money", label: "Money", icon: Landmark, itemIds: ["invoices", "alerts", "dashboard", "recovery", "payers", "banking", "taxes"] },
  { id: "fieldOps", label: "Field", icon: Wrench, itemIds: ["today", ...FIELD_OPS_ITEM_IDS] },
  { id: "growth", label: "Growth", icon: Megaphone, itemIds: ["reviews", "seo", "ppc", "blog", "newsletter", "social", "referrals", "bids"] },
  { id: "team", label: "Company", icon: Users, itemIds: ["staff"] },
];
// Sections of Schedule a technician's phone Menu also lists, so they are findable there.
const TECH_SCHEDULE_LINKS = [
  { id: "scheduleTruck", path: "/admin/dispatch?tab=truck", label: "Truck", icon: Truck },
  { id: "scheduleScoreboard", path: "/admin/dispatch?tab=scoreboard", label: "Scoreboard", icon: Star },
  { id: "scheduleProtocols", path: "/admin/dispatch?tab=protocols", label: "Protocols", icon: ClipboardList },
  { id: "scheduleReports", path: "/admin/dispatch?tab=reports", label: "Reports", icon: FileText },
  { id: "scheduleResources", path: "/admin/dispatch?tab=resources", label: "Resources", icon: BookOpen },
];
const MOBILE_SYSTEM_IDS = ["agents", "settings"];

export const ADMIN_WORKSPACE_GROUP_IDS = [
  ...new Set([
    ...WORKSPACE_GROUPS.map(({ id }) => id),
    ...MOBILE_BUSINESS_GROUPS.map(({ id }) => id),
  ]),
];

// The one flag rule for every menu surface (grouped sidebar, mobile Menu page).
// `flag` needs that flag on; `anyFlag` needs at least one on (fails closed).
export function isAdminNavItemEnabled(item, flags = {}) {
  if (item.flag && flags[item.flag] !== true) return false;
  if (item.anyFlag && !item.anyFlag.some((key) => flags[key] === true)) return false;
  return true;
}

function isItemVisibleForRole(item, role, flags = {}) {
  return Boolean(item) && (!item.adminOnly || role === "admin")
    && (!item.technicianMenu || role === "technician") && isAdminNavItemEnabled(item, flags);
}

export function getAdminWorkspaceGroups(role, flags = {}) {
  if (!role) return [];
  const visible = ADMIN_WORKSPACE_DESTINATIONS.filter((item) => isItemVisibleForRole(item, role, flags))
    .map((item) => (role === "admin" && item.adminKeywords
      ? { ...item, keywords: [...item.keywords, ...item.adminKeywords] }
      : item));
  return WORKSPACE_GROUPS.map((group) => {
    const items = group.itemIds.map((id) => visible.find((item) => item.id === id)).filter(Boolean);
    const target = group.target ? items.find(({ id }) => id === group.target) : undefined;
    return { ...group, items, target, icon: group.icon || target?.icon };
  }).filter(({ items }) => items.length);
}

export function getAdminMobileMenu(role, { flags = {}, scoreboard = false } = {}) {
  if (!role) return { businessGroups: [], systemLinks: [] };
  const tabIds = new Set(getAdminMobileTabs(role).map(({ id }) => id));
  const pick = (ids) => ids
    .filter((id) => !tabIds.has(id))
    .map((id) => materializeItem(id, "more"))
    .filter((item) => isItemVisibleForRole(item, role, flags));

  const scheduleLinks = role === "technician"
    ? TECH_SCHEDULE_LINKS.filter(({ id }) => scoreboard || id !== "scheduleScoreboard")
    : [];

  return {
    businessGroups: MOBILE_BUSINESS_GROUPS.map((group) => ({
      ...group,
      items: [...(group.id === "fieldOps" ? scheduleLinks : []), ...pick(group.itemIds)],
    })).filter(({ items }) => items.length > 0),
    systemLinks: pick(MOBILE_SYSTEM_IDS),
  };
}

// Page names only: this index never queries customer records, calls the
// assistant, or records the operator's search text.
export function searchAdminWorkspacePages(groups, query) {
  const normalize = (value) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const normalized = normalize(query);
  const words = normalized.split(/\s+/).filter(Boolean);
  return groups.flatMap((group) => group.items.map((item) => ({ ...item, groupLabel: group.label })))
    .filter((item) => {
      const text = normalize([item.label, ADMIN_NAV_ITEMS[item.id]?.label || '', item.groupLabel, item.path, ...(item.keywords || [])].join(' '));
      return words.every((word) => text.includes(word));
    }).sort((a, b) => Number(normalize(b.label).startsWith(normalized)) - Number(normalize(a.label).startsWith(normalized)));
}

const ADMIN_SETTINGS_RE = /^\/admin\/settings(?:\/|$)/;
const ADMIN_ESTIMATES_RE = /^\/admin\/estimates(?:\/|$)/;
const ADMIN_ROOT_PREFIX_RE = /^\/admin\//;

export function getAdminWorkspaceSelection(location, _renderedView) {
  const { pathname, search = "" } = location;
  if (pathname === "/admin/pipeline" || pathname === "/admin/estimates" || pathname.startsWith("/admin/estimates/")) {
    return { groupId: "daily", itemId: "pipeline" };
  }
  if (pathname === "/admin/more") return { groupId: "teamSystem", itemId: "settings" };
  const match = ADMIN_WORKSPACE_DESTINATIONS.find((item) => isAdminNavItemActive(item, pathname, search));
  const group = WORKSPACE_GROUPS.find(({ itemIds }) => itemIds.includes(match?.id));
  if (group) return { groupId: group.id, itemId: match.id };
  if (ADMIN_SETTINGS_RE.test(pathname)) {
    return { groupId: "teamSystem", itemId: "settings" };
  }
  return { groupId: null, itemId: null };
}

function pathnameFor(path) {
  return String(path || "").split("?")[0];
}

// Deep-link guard, DEFAULT-DENY: nav filtering alone is not a boundary — a
// non-admin can still type /admin/banking, and routes that never appear in
// the nav taxonomy (/admin/estimates/:id/proposal, /admin/_design-system,
// /admin/leads, …) would slip an adminOnly-flag check entirely (codex P1).
// So the guard allowlists the technician day-to-day prefixes and treats
// EVERY other /admin path — current or future — as owner-only. The API's
// role middleware stays the real enforcement.
const TECH_ALLOWED_PATH_PREFIXES = [
  "/admin/today", // technician field workspace
  "/admin/walkup-estimate", // scoped walk-up estimator (intake-bound server-side)
  "/admin/schedule",
  "/admin/dispatch",
  "/admin/truck",
  "/admin/timetracking",
  "/admin/projects", // Reports
  "/admin/customers",
  "/admin/communications",
  "/admin/lawn-assessments",
  "/admin/lawn-assessment",
  "/admin/lawn-protocol",
  "/admin/lawn-diagnostic",
  "/admin/protocols",
  "/admin/equipment",
  "/admin/equipment-calibration",
  "/admin/fleet",
  "/admin/inventory",
  "/admin/knowledge",
  "/admin/kb",
  "/admin/settings",
  "/admin/more",
];

const OWNER_ONLY_NESTED_PATHS = [
  "/admin/customers/duplicates",
  "/admin/customers/new",
  "/admin/settings/pest-pressure",
];

export function isPathAdminOnly(pathname) {
  const p = String(pathname || "").toLowerCase();
  if (p === "/admin" || p === "/admin/") return false;
  if (
    OWNER_ONLY_NESTED_PATHS.some(
      (nested) => p === nested || p.startsWith(`${nested}/`),
    )
  ) {
    return true;
  }
  const allowed = TECH_ALLOWED_PATH_PREFIXES.some(
    (prefix) => p === prefix || p.startsWith(`${prefix}/`),
  );
  return !allowed;
}

export function isAdminNavItemActive(item, pathname, search = "", { role = "admin" } = {}) {
  const itemPathname = pathnameFor(item?.path);
  if (!itemPathname) return false;
  if (pathname === itemPathname || item.sectionPaths?.includes(pathname)) return true;
  if (item.id === "pipeline" && ADMIN_ESTIMATES_RE.test(pathname)) {
    return true;
  }
  if (item.id === "more") {
    // Menu owns every /admin/* destination that is NOT one of the other active
    // primary bottom tabs for this login and mode.
    const primaryTabs = getAdminMobileTabs(role).filter(({ id }) => id !== "more");
    if (primaryTabs.some((tab) => isAdminNavItemActive(tab, pathname, search, { role }))) {
      return false;
    }
    return pathname === "/admin/more" || ADMIN_ROOT_PREFIX_RE.test(pathname);
  }
  return pathname.startsWith(`${itemPathname}/`);
}
