import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ADMIN_MOBILE_MORE_SECTIONS,
  ADMIN_MOBILE_TABS,
  ADMIN_NAV_ITEMS,
  ADMIN_WORKSPACE_DESTINATIONS,
  getAdminMobileMenu,
  getAdminMobileTabs,
  isAdminNavItemActive,
  isAdminNavItemEnabled,
  isPathAdminOnly,
  getAdminWorkspaceGroups,
  getAdminWorkspaceSelection,
  searchAdminWorkspacePages,
} from "./adminNavigation";

describe("grouped workspaces (5 flat groups)", () => {
  it('finds pages by current and old names without widening access', () => {
    const admin = getAdminWorkspaceGroups('admin');
    for (const [query, id] of [
      ['Recovery', 'recovery'],
      ['Payers', 'payers'],
      ['Taxes', 'taxes'],
      ['dispatch', 'schedule'],
      ['Reports', 'jobs'],
      ['pipeline', 'pipeline'],
      ['estimates', 'pipeline'],
      ['communications', 'communications'],
    ]) {
      expect(searchAdminWorkspacePages(admin, query).map((item) => item.id), query).toContain(id);
    }
    expect(searchAdminWorkspacePages(admin, 'accounting').map((item) => item.id)).toEqual(['banking', 'taxes', 'books']);
    const tech = getAdminWorkspaceGroups('technician', { agent_estimate: true });
    expect(searchAdminWorkspacePages(tech, 'Sales')).toEqual([]);
    expect(searchAdminWorkspacePages(tech, 'Contracts')).toEqual([]);
    expect(searchAdminWorkspacePages(admin, 'Agent estimate')).toEqual([]);
    expect(searchAdminWorkspacePages(admin, 'Tool health')).toEqual([]);
  });

  it("keeps every visible menu destination exactly once across 5 groups, omitting hidden items", () => {
    const groups = getAdminWorkspaceGroups('admin', { agent_estimate: true });
    const ids = groups.flatMap(({ items }) => items.map(({ id }) => id));
    expect(groups).toHaveLength(5);
    expect(ids).toHaveLength(new Set(ids).size);
    const expectedVisible = Object.values(ADMIN_NAV_ITEMS)
      .filter(({ id, hiddenFromMenu }) => id !== 'more' && !hiddenFromMenu)
      .map(({ id }) => id);
    expect(new Set(ids)).toEqual(new Set(expectedVisible));
    expect(ids).not.toContain('agentEstimate');
    expect(ids).not.toContain('toolHealth');
  });

  it("applies leaf roles and gates even beneath accessible parents", () => {
    expect(getAdminWorkspaceGroups(null)).toEqual([]);
    const techIds = getAdminWorkspaceGroups('technician', { agent_estimate: true }).flatMap(({ items }) => items.map(({ id }) => id));
    expect(new Set(techIds)).toEqual(new Set(Object.values(ADMIN_NAV_ITEMS).filter((item) => !item.adminOnly && item.id !== 'more').map(({ id }) => id)));
    const adminIds = getAdminWorkspaceGroups('admin').flatMap(({ items }) => items.map(({ id }) => id));
    expect(adminIds).toContain('bids');
    expect(techIds).not.toContain('bids');
    for (const flags of [undefined, {}]) {
      const groups = getAdminWorkspaceGroups('admin', flags);
      expect(groups.find(({ id }) => id === 'growth').items.map(({ id }) => id)).toContain('bids');
    }
    expect(getAdminWorkspaceSelection({ pathname: '/admin/bids' })).toEqual({ groupId: 'growth', itemId: 'bids' });
    expect(getAdminWorkspaceSelection({ pathname: '/admin/bids', search: '?tab=kit' })).toEqual({ groupId: 'growth', itemId: 'bids' });
    expect(techIds).not.toEqual(expect.arrayContaining(['contracts', 'toolHealth', 'pipeline']));
    expect(techIds).not.toContain('gateCodes');
    expect(adminIds).toContain('gateCodes');
    const gatePath = '/admin/customers/gate-codes';
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.gateCodes, gatePath)).toBe(true);
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.customers, gatePath)).toBe(false);
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.customers, '/admin/customers/abc')).toBe(true);
    expect(getAdminWorkspaceSelection({ pathname: gatePath }).itemId).toBe('gateCodes');
  });

  it("resolves pipeline, estimate proposals, and redirected Schedule", () => {
    expect(getAdminWorkspaceSelection({ pathname: '/admin/pipeline', search: '?tab=estimates' })).toEqual({ groupId: 'daily', itemId: 'pipeline' });
    expect(getAdminWorkspaceSelection({ pathname: '/admin/estimates/fixture/proposal' })).toEqual({ groupId: 'daily', itemId: 'pipeline' });
    expect(getAdminWorkspaceSelection({ pathname: '/admin/dispatch', search: '?tab=schedule' })).toEqual({ groupId: 'daily', itemId: 'schedule' });
  });
});

function sectionItems(sections) {
  return sections.flatMap(({ items }) => items);
}

describe("getAdminMobileTabs", () => {
  it("gives the owner Schedule/Messages/Quotes/Customers/Menu and technicians Today/Schedule/Messages/Customers/Menu", () => {
    expect(getAdminMobileTabs("admin").map(({ id }) => id)).toEqual(["schedule", "communications", "pipeline", "customers", "more"]);
    expect(getAdminMobileTabs("technician").map(({ id }) => id)).toEqual(["today", "schedule", "communications", "customers", "more"]);
  });

  it("Field view puts Today in place of Quotes for an admin, matching the field bar", () => {
    expect(getAdminMobileTabs("admin", { fieldView: true }).map(({ id }) => id)).toEqual(["today", "schedule", "communications", "customers", "more"]);
    expect(getAdminMobileTabs("admin", { fieldView: false }).map(({ id }) => id)).toEqual(["schedule", "communications", "pipeline", "customers", "more"]);
  });

  it("Field view changes nothing for any other role", () => {
    for (const role of ["technician", "owner", undefined]) {
      expect(getAdminMobileTabs(role, { fieldView: true }).map(({ id }) => id), String(role)).toEqual(getAdminMobileTabs(role).map(({ id }) => id));
    }
  });

  it("Menu owns Dashboard and Today by default, and owns Quotes when Field view is on", () => {
    const more = ADMIN_MOBILE_TABS.find(({ id }) => id === "more");
    expect(isAdminNavItemActive(more, "/admin/dashboard")).toBe(true);
    expect(isAdminNavItemActive(more, "/admin/today")).toBe(true);
    expect(isAdminNavItemActive(more, "/admin/pipeline")).toBe(false);
    expect(isAdminNavItemActive(more, "/admin/pipeline", "", { fieldView: true })).toBe(true);
    expect(isAdminNavItemActive(more, "/admin/today", "", { fieldView: true })).toBe(false);
  });
});

describe("getAdminMobileMenu", () => {
  it("groups every non-tab admin destination into 5 business groups and System with no Quick access list", () => {
    const menu = getAdminMobileMenu("admin", { fieldView: false });
    expect(menu.quickAccess).toBeUndefined();
    expect(menu.businessGroups.map(({ id }) => id)).toEqual(["money", "fieldOps", "salesExtras", "growth", "team"]);
    expect(menu.businessGroups.find(({ id }) => id === "money").items.map(({ id }) => id)).toEqual([
      "invoices", "alerts", "dashboard", "recovery", "payers", "banking", "taxes", "books",
    ]);
    expect(menu.businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id)[0]).toBe("today");
    expect(menu.businessGroups.find(({ id }) => id === "salesExtras").items.map(({ id }) => id)).not.toContain("pipeline");
    expect(menu.businessGroups.find(({ id }) => id === "team").items.map(({ id }) => id)).toEqual(["staff", "recruiting"]);
    expect(menu.systemLinks.map(({ id }) => id)).toEqual(["agents", "settings"]);
  });

  it("moves Today out of Field Ops and Quotes into Sales Extras when Field view is on", () => {
    const menu = getAdminMobileMenu("admin", { fieldView: true });
    expect(menu.quickAccess).toBeUndefined();
    expect(menu.businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id)).not.toContain("today");
    expect(menu.businessGroups.find(({ id }) => id === "salesExtras").items.map(({ id }) => id)[0]).toBe("pipeline");
    expect(menu.businessGroups.find(({ id }) => id === "money").items.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["invoices", "dashboard"]),
    );
  });

  it("filters out all admin-only groups and links for a technician", () => {
    const menu = getAdminMobileMenu("technician");
    expect(menu.quickAccess).toBeUndefined();
    expect(menu.businessGroups.map(({ id }) => id)).toEqual(["fieldOps", "team"]);
    expect(menu.businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id)).toEqual(["jobs", "assessments", "equipment", "inventory", "knowledge"]);
    expect(menu.businessGroups.find(({ id }) => id === "team").items.map(({ id }) => id)).toEqual(["staff"]);
    expect(menu.systemLinks.map(({ id }) => id)).toEqual(["settings"]);
  });

  it("returns empty menu sections without a role and preserves exact desktop destination parity across mobile modes", () => {
    expect(getAdminMobileMenu(null)).toEqual({ businessGroups: [], systemLinks: [] });
    for (const [role, fieldView] of [["admin", false], ["admin", true], ["technician", false]]) {
      const desktopIds = getAdminWorkspaceGroups(role).flatMap(({ items }) => items.map(({ id }) => id));
      const tabIds = getAdminMobileTabs(role, { fieldView }).filter(({ id }) => id !== "more").map(({ id }) => id);
      const menu = getAdminMobileMenu(role, { fieldView });
      const mobileIds = [
        ...tabIds,
        ...menu.businessGroups.flatMap(({ items }) => items.map(({ id }) => id)),
        ...menu.systemLinks.map(({ id }) => id),
      ];
      expect(mobileIds, `${role}:${fieldView} duplicate`).toHaveLength(new Set(mobileIds).size);
      expect(new Set(mobileIds), `${role}:${fieldView} parity`).toEqual(new Set(desktopIds));
    }
  });
});

describe("isAdminNavItemEnabled", () => {
  it("needs the flag, or any one of the anyFlag list, and fails closed", () => {
    expect(isAdminNavItemEnabled({})).toBe(true);
    expect(isAdminNavItemEnabled({ flag: "a" }, {})).toBe(false);
    expect(isAdminNavItemEnabled({ flag: "a" }, { a: true })).toBe(true);
    expect(isAdminNavItemEnabled({ flag: "a" }, { a: "yes" })).toBe(false);
    const any = { anyFlag: ["a", "b"] };
    expect(isAdminNavItemEnabled(any, {})).toBe(false);
    expect(isAdminNavItemEnabled(any, { a: true })).toBe(true);
    expect(isAdminNavItemEnabled(any, { b: true })).toBe(true);
    expect(isAdminNavItemEnabled(any, { a: false, b: false })).toBe(false);
  });

  it("carries the Bids row, with no flag, onto the grouped workspace and mobile More rows", () => {
    expect(ADMIN_WORKSPACE_DESTINATIONS.find(({ id }) => id === "bids")).toMatchObject({ path: "/admin/bids", label: "Bids", adminOnly: true });
    expect(ADMIN_WORKSPACE_DESTINATIONS.find(({ id }) => id === "bids").anyFlag).toBeFalsy();
    expect(sectionItems(ADMIN_MOBILE_MORE_SECTIONS).find(({ id }) => id === "bids")?.anyFlag).toBeFalsy();
  });
});

describe("admin navigation registry", () => {
  it("uses the 5-group consolidated admin taxonomy", () => {
    const owner = getAdminWorkspaceGroups("admin", { agent_estimate: true });
    expect(owner.map(({ id, items }) => ({ id, itemIds: items.map((item) => item.id) }))).toEqual([
      { id: "daily", itemIds: ["alerts", "today", "schedule", "communications", "pipeline", "customers", "dashboard"] },
      { id: "money", itemIds: ["invoices", "recovery", "payers", "banking", "taxes", "books"] },
      { id: "fieldOps", itemIds: ["jobs", "assessments", "services", "pricing", "equipment", "inventory", "compliance", "knowledge"] },
      { id: "growth", itemIds: ["reviews", "seo", "ppc", "blog", "newsletter", "social", "referrals", "bids", "priceMatch"] },
      { id: "teamSystem", itemIds: ["staff", "recruiting", "contracts", "gateCodes", "agents", "settings"] },
    ]);
  });

  it("gives a technician login only technician pages inside the 5-group menu", () => {
    const tech = getAdminWorkspaceGroups("technician", { agent_estimate: true });
    expect(tech.map(({ id, items }) => ({ id, itemIds: items.map((item) => item.id) }))).toEqual([
      { id: "daily", itemIds: ["today", "schedule", "communications", "customers"] },
      { id: "fieldOps", itemIds: ["jobs", "assessments", "equipment", "inventory", "knowledge"] },
      { id: "teamSystem", itemIds: ["staff", "settings"] },
    ]);
  });

  it("keeps the five task-focused mobile tabs per role", () => {
    expect(getAdminMobileTabs("technician").map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "today", label: "Today" },
      { id: "schedule", label: "Schedule" },
      { id: "communications", label: "Messages" },
      { id: "customers", label: "Customers" },
      { id: "more", label: "Menu" },
    ]);
    expect(getAdminMobileTabs("admin").map(({ id, path, label }) => ({ id, path, label }))).toEqual([
      { id: "schedule", path: "/admin/schedule", label: "Schedule" },
      { id: "communications", path: "/admin/communications", label: "Messages" },
      { id: "pipeline", path: "/admin/pipeline", label: "Quotes" },
      { id: "customers", path: "/admin/customers", label: "Customers" },
      { id: "more", path: "/admin/more", label: "Menu" },
    ]);
  });

  it("only links to mounted admin routes", () => {
    const appSource = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
    const mountedPaths = new Set(
      [...appSource.matchAll(/<Route\s+path="([^"]+)"/g)].map((match) => match[1]),
    );

    for (const item of Object.values(ADMIN_NAV_ITEMS)) {
      const pathname = new URL(item.path, "https://admin.test").pathname;
      const nestedPath = pathname.replace(/^\/admin\/?/, "");
      expect(mountedPaths, `${item.label} points to an unmounted route`).toContain(nestedPath);
    }
  });

  it("redirects retired /admin/turf-height bookmarks to Schedule", () => {
    const appSource = readFileSync(new URL("../App.jsx", import.meta.url), "utf8");
    expect(appSource).toContain('<Route path="turf-height" element={<Navigate to="/admin/schedule" replace />} />');
    expect(appSource).not.toContain("TurfHeightReviewPage");
  });
});

describe("isAdminNavItemActive", () => {
  it("matches canonical, nested, and compatibility destinations", () => {
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.dashboard, "/admin")).toBe(true);
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.customers, "/admin/customers/duplicates")).toBe(true);
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.schedule, "/admin/dispatch", "?tab=schedule")).toBe(true);
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.pipeline, "/admin/estimates/est-1/proposal")).toBe(true);
  });

  it("keeps Menu active on secondary and settings routes and inactive on primary tabs", () => {
    const more = ADMIN_MOBILE_TABS.find(({ id }) => id === "more");
    for (const pathname of [
      "/admin/more",
      "/admin/dashboard",
      "/admin/invoices",
      "/admin/projects",
      "/admin/lawn-assessments",
      "/admin/settings",
      "/admin/settings/pest-pressure",
      "/admin/_design-system/flags",
      "/admin/tool-health",
    ]) {
      expect(isAdminNavItemActive(more, pathname), pathname).toBe(true);
    }
    for (const pathname of [
      "/admin/dispatch",
      "/admin/schedule",
      "/admin/communications",
      "/admin/pipeline",
      "/admin/estimates",
      "/admin/customers",
    ]) {
      expect(isAdminNavItemActive(more, pathname), pathname).toBe(false);
    }
  });
});

describe("role scoping (adminOnly)", () => {
  const TECH_VISIBLE_IDS = [
    "today",
    "schedule",
    "staff",
    "jobs",
    "communications",
    "customers",
    "assessments",
    "equipment",
    "inventory",
    "knowledge",
    "settings",
    "more",
  ];

  it("scopes every destination outside the day-to-day set to admin", () => {
    const techVisible = Object.values(ADMIN_NAV_ITEMS)
      .filter((item) => !item.adminOnly)
      .map(({ id }) => id);
    expect(new Set(techVisible)).toEqual(new Set(TECH_VISIBLE_IDS));
  });

  it("flags owner-only deep links, including nested and non-nav paths", () => {
    expect(isPathAdminOnly("/admin/customers/new")).toBe(true);
    expect(isPathAdminOnly("/admin/customers/some-customer-id")).toBe(false);
    expect(isPathAdminOnly("/admin/banking")).toBe(true);
    expect(isPathAdminOnly("/admin/invoices/123")).toBe(true);
    expect(isPathAdminOnly("/admin/seo")).toBe(true);
    expect(isPathAdminOnly("/admin/pricing-logic")).toBe(true);
    expect(isPathAdminOnly("/admin/estimates/est-1/proposal")).toBe(true);
    expect(isPathAdminOnly("/admin/_design-system")).toBe(true);
    expect(isPathAdminOnly("/admin/leads")).toBe(true);
    expect(isPathAdminOnly("/admin/credentials")).toBe(true);
    expect(isPathAdminOnly("/admin/revenue")).toBe(true);
    expect(isPathAdminOnly("/admin/not-a-page")).toBe(true);
    expect(isPathAdminOnly("/admin/customers/duplicates")).toBe(true);
    expect(isPathAdminOnly("/admin/customers/gate-codes")).toBe(true);
    expect(isPathAdminOnly("/admin/settings/pest-pressure")).toBe(true);
    expect(isPathAdminOnly("/admin/turf-height")).toBe(true);
    expect(isPathAdminOnly("/admin")).toBe(false);
    expect(isPathAdminOnly("/admin/dashboard")).toBe(true);
    expect(isPathAdminOnly("/admin/schedule")).toBe(false);
    expect(isPathAdminOnly("/admin/today")).toBe(false);
    expect(isPathAdminOnly("/admin/today/tools")).toBe(false);
    expect(isPathAdminOnly("/admin/dispatch")).toBe(false);
    expect(isPathAdminOnly("/admin/customers/abc")).toBe(false);
    expect(isPathAdminOnly("/admin/knowledge")).toBe(false);
    expect(isPathAdminOnly("/admin/settings")).toBe(false);
  });

  it("keeps every technician-visible nav destination reachable past the guard", () => {
    for (const item of Object.values(ADMIN_NAV_ITEMS)) {
      if (item.adminOnly || item.id === "more") continue;
      const pathname = item.path.split("?")[0];
      expect({ id: item.id, blocked: isPathAdminOnly(pathname) }).toEqual({
        id: item.id,
        blocked: false,
      });
    }
  });
});

describe("isPathAdminOnly casing (Codex #5573 r11)", () => {
  it("a case-variant Today deep link stays technician-allowed", () => {
    expect(isPathAdminOnly("/ADMIN/TODAY/PROTOCOLS")).toBe(isPathAdminOnly("/admin/today/protocols"));
    expect(isPathAdminOnly("/ADMIN/TODAY/PROTOCOLS")).toBe(false);
  });
});

describe("shared Field Ops item list", () => {
  it("shares the same eight Field Ops ids across desktop, more sections, and phone menu with Today prefix", () => {
    const expected = ["jobs", "assessments", "services", "pricing", "equipment", "inventory", "compliance", "knowledge"];
    const desktopFieldOps = getAdminWorkspaceGroups("admin").find(({ id }) => id === "fieldOps").items.map(({ id }) => id);
    const moreFieldOps = ADMIN_MOBILE_MORE_SECTIONS.find(({ section }) => section === "Field Ops").items.map(({ id }) => id);
    const phoneDefaultFieldOps = getAdminMobileMenu("admin", { fieldView: false }).businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id);
    const phoneFieldViewFieldOps = getAdminMobileMenu("admin", { fieldView: true }).businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id);
    const techPhoneFieldOps = getAdminMobileMenu("technician").businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id);

    expect(desktopFieldOps).toEqual(expected);
    expect(moreFieldOps).toEqual(expected);
    expect(phoneDefaultFieldOps).toEqual(["today", ...expected]);
    expect(phoneFieldViewFieldOps).toEqual(expected);
    expect(techPhoneFieldOps).toEqual(["jobs", "assessments", "equipment", "inventory", "knowledge"]);
  });
});
