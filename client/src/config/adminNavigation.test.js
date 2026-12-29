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
      ['Documents', 'jobs'],
      ['Forms', 'jobs'],
      ['Assessments', 'jobs'],
      ['Contracts', 'jobs'],
      ['WDO', 'jobs'],
      ['Reports', 'jobs'],
      ['pipeline', 'pipeline'],
      ['estimates', 'pipeline'],
      ['communications', 'communications'],
    ]) {
      expect(searchAdminWorkspacePages(admin, query).map((item) => item.id), query).toContain(id);
    }
    expect(searchAdminWorkspacePages(admin, 'accounting').map((item) => item.id)).toEqual(['banking', 'taxes']);
    // No menu lists the field workspace: the time clock is on Schedule (owner 2026-12-24).
    for (const role of ['admin', 'technician']) {
      expect(searchAdminWorkspacePages(getAdminWorkspaceGroups(role, {}), 'today').map((item) => item.id)).not.toContain('today');
    }
    // Hidden from every menu (owner 2026-12-23); its address still opens.
    expect(searchAdminWorkspacePages(admin, 'Ledger')).toEqual([]);
    const tech = getAdminWorkspaceGroups('technician', { agent_estimate: true });
    expect(searchAdminWorkspacePages(tech, 'Sales')).toEqual([]);
    expect(searchAdminWorkspacePages(tech, 'Contracts')).toEqual([]);
    expect(searchAdminWorkspacePages(admin, 'Agent estimate')).toEqual([]);
    expect(searchAdminWorkspacePages(admin, 'Tool health')).toEqual([]);
  });

  it("keeps every visible menu destination exactly once across 5 groups, omitting hidden items", () => {
    const groups = getAdminWorkspaceGroups('admin', { agent_estimate: true, owner_login: true });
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
    expect(new Set(techIds)).toEqual(new Set(Object.values(ADMIN_NAV_ITEMS).filter((item) => !item.adminOnly && !item.hiddenFromMenu && item.id !== 'more').map(({ id }) => id)));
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
    // Gate codes is a Schedule tab, never a Menu destination of its own.
    expect(adminIds).not.toContain('gateCodes');
    expect(isAdminNavItemActive(ADMIN_NAV_ITEMS.customers, '/admin/customers/abc')).toBe(true);
    expect(getAdminWorkspaceSelection({ pathname: '/admin/dispatch', search: '?tab=gate-codes' }).itemId).toBe('schedule');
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
  it("gives the owner Schedule/Messages/Quotes/Customers/Menu and technicians Schedule/Messages/Customers/Inventory/Menu", () => {
    expect(getAdminMobileTabs("admin").map(({ id }) => id)).toEqual(["schedule", "communications", "pipeline", "customers", "more"]);
    expect(getAdminMobileTabs("technician").map(({ id }) => id)).toEqual(["schedule", "communications", "customers", "inventory", "more"]);
  });

  it("Menu owns Dashboard, and owns Quotes only where it is not a tab", () => {
    const more = ADMIN_MOBILE_TABS.find(({ id }) => id === "more");
    expect(isAdminNavItemActive(more, "/admin/dashboard")).toBe(true);
    expect(isAdminNavItemActive(more, "/admin/pipeline")).toBe(false);
    expect(isAdminNavItemActive(more, "/admin/inventory", "", { role: "technician" })).toBe(false);
  });
});

describe("getAdminMobileMenu", () => {
  it("groups every non-tab admin destination into 4 business groups and System with no Quick access list", () => {
    const menu = getAdminMobileMenu("admin");
    expect(menu.quickAccess).toBeUndefined();
    expect(menu.businessGroups.map(({ id }) => id)).toEqual(["money", "fieldOps", "growth", "team"]);
    expect(menu.businessGroups.find(({ id }) => id === "money").items.map(({ id }) => id)).toEqual([
      "invoices", "dashboard", "recovery", "payers", "banking", "taxes",
    ]);
    expect(menu.businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id)).not.toContain("today");
    expect(menu.businessGroups.find(({ id }) => id === "team").items.map(({ id }) => id)).toEqual(["staff"]);
    expect(menu.systemLinks.map(({ id }) => id)).toEqual(["agents", "settings"]);
  });

  it("shows Approvals to the owner's login only, on the phone, in the sidebar and in page search", () => {
    const seen = (role, flags) => [
      getAdminMobileMenu(role, { flags }).systemLinks.some(({ id }) => id === "approvals"),
      getAdminWorkspaceGroups(role, flags).some(({ items }) => items.some(({ id }) => id === "approvals")),
      searchAdminWorkspacePages(getAdminWorkspaceGroups(role, flags), "approvals").length > 0,
    ];
    expect(seen("admin", { owner_login: true })).toEqual([true, true, true]);
    expect(seen("admin", {})).toEqual([false, false, false]);
    expect(seen("technician", { owner_login: true })).toEqual([false, false, false]);
  });

  it("puts each phone Menu page under the same group name as the desktop sidebar", () => {
    const desktop = getAdminWorkspaceGroups("admin").filter(({ id }) => id !== "daily");
    const desktopGroupOf = Object.fromEntries(desktop.flatMap(({ label, items }) => items.map(({ id }) => [id, label])));
    const phone = getAdminMobileMenu("admin").businessGroups;
    expect(phone.map(({ label }) => label)).toEqual(desktop.map(({ label }) => label));
    for (const { label, items } of phone) {
      for (const { id } of items) if (desktopGroupOf[id]) expect([id, label]).toEqual([id, desktopGroupOf[id]]);
    }
  });

  it("filters out all admin-only groups and links for a technician", () => {
    const menu = getAdminMobileMenu("technician");
    expect(menu.quickAccess).toBeUndefined();
    expect(menu.businessGroups.map(({ id }) => id)).toEqual(["fieldOps", "team"]);
    expect(menu.businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id)).toEqual([
      "scheduleTruck", "scheduleProgram", "scheduleProtocols", "scheduleReports", "jobs", "equipment", "knowledge",
    ]);
    expect(menu.businessGroups.find(({ id }) => id === "team").items.map(({ id }) => id)).toEqual(["staff"]);
    expect(menu.systemLinks.map(({ id }) => id)).toEqual(["settings"]);
  });

  it("lists the Schedule sections for a technician, with Scoreboard only while it is on", () => {
    const field = (role, options) => getAdminMobileMenu(role, options).businessGroups.find(({ id }) => id === "fieldOps").items;
    expect(field("technician", { scoreboard: true }).slice(0, 5).map(({ label, path }) => [label, path])).toEqual([
      ["Truck", "/admin/dispatch?tab=truck"],
      ["Scoreboard", "/admin/dispatch?tab=scoreboard"],
      ["Program", "/admin/dispatch?tab=program"],
      ["SOPs", "/admin/dispatch?tab=protocols"],
      ["Reports", "/admin/dispatch?tab=reports"],
    ]);
    expect(field("admin", { scoreboard: true }).some(({ id }) => id.startsWith("schedule"))).toBe(false);
  });

  it("lists Estimates only for a technician who makes them", () => {
    const paths = (role, options) => getAdminMobileMenu(role, options).businessGroups.flatMap(({ items }) => items.map(({ path }) => path));
    expect(paths("technician", { estimates: true })).toContain("/admin/walkup-estimate");
    expect(paths("technician")).not.toContain("/admin/walkup-estimate");
    expect(paths("admin", { estimates: true })).not.toContain("/admin/walkup-estimate");
  });

  it("returns empty menu sections without a role and preserves exact desktop destination parity for each role", () => {
    expect(getAdminMobileMenu(null)).toEqual({ businessGroups: [], systemLinks: [] });
    for (const role of ["admin", "technician"]) {
      const desktopIds = getAdminWorkspaceGroups(role).flatMap(({ items }) => items.map(({ id }) => id));
      const tabIds = getAdminMobileTabs(role).filter(({ id }) => id !== "more").map(({ id }) => id);
      const menu = getAdminMobileMenu(role);
      const mobileIds = [
        ...tabIds,
        // Sections inside Schedule are extra links, not pages of their own.
        ...menu.businessGroups.flatMap(({ items }) => items.map(({ id }) => id)).filter((id) => !id.startsWith("schedule")),
        ...menu.systemLinks.map(({ id }) => id),
      ];
      expect(mobileIds, `${role} duplicate`).toHaveLength(new Set(mobileIds).size);
      expect(new Set(mobileIds), `${role} parity`).toEqual(new Set(desktopIds));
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
    const owner = getAdminWorkspaceGroups("admin", { agent_estimate: true, owner_login: true });
    expect(owner.map(({ id, items }) => ({ id, itemIds: items.map((item) => item.id) }))).toEqual([
      { id: "daily", itemIds: ["schedule", "communications", "pipeline", "customers", "approvals", "dashboard"] },
      { id: "money", itemIds: ["invoices", "recovery", "payers", "banking", "taxes"] },
      { id: "fieldOps", itemIds: ["jobs", "services", "pricing", "equipment", "inventory", "compliance", "knowledge"] },
      { id: "growth", itemIds: ["reviews", "seo", "ppc", "blog", "newsletter", "social", "referrals", "bids"] },
      { id: "teamSystem", itemIds: ["staff", "agents", "settings"] },
    ]);
  });

  it("gives a technician login only technician pages inside the 5-group menu", () => {
    const tech = getAdminWorkspaceGroups("technician", { agent_estimate: true });
    expect(tech.map(({ id, items }) => ({ id, itemIds: items.map((item) => item.id) }))).toEqual([
      { id: "daily", itemIds: ["schedule", "communications", "customers"] },
      { id: "fieldOps", itemIds: ["jobs", "equipment", "inventory", "knowledge"] },
      { id: "teamSystem", itemIds: ["staff", "settings"] },
    ]);
  });

  it("keeps the five task-focused mobile tabs per role", () => {
    expect(getAdminMobileTabs("technician").map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "schedule", label: "Schedule" },
      { id: "communications", label: "Messages" },
      { id: "customers", label: "Customers" },
      { id: "inventory", label: "Inventory" },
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
  it.each(["/admin/projects", "/admin/lawn-assessments", "/admin/contracts"])("selects Documents under Field on %s", (pathname) => {
    expect(getAdminWorkspaceSelection({ pathname })).toEqual({ groupId: "fieldOps", itemId: "jobs" });
  });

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
    "schedule",
    "truck",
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

describe("shared Field item list", () => {
  it("shares the same seven Field ids across desktop, more sections, and phone menu", () => {
    const expected = ["jobs", "services", "pricing", "equipment", "inventory", "compliance", "knowledge"];
    const desktopFieldOps = getAdminWorkspaceGroups("admin").find(({ id }) => id === "fieldOps").items.map(({ id }) => id);
    const moreFieldOps = ADMIN_MOBILE_MORE_SECTIONS.find(({ section }) => section === "Field").items.map(({ id }) => id);
    const phoneDefaultFieldOps = getAdminMobileMenu("admin").businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id);
    const techPhoneFieldOps = getAdminMobileMenu("technician").businessGroups.find(({ id }) => id === "fieldOps").items.map(({ id }) => id);

    expect(desktopFieldOps).toEqual(expected);
    expect(moreFieldOps).toEqual(expected);
    expect(phoneDefaultFieldOps).toEqual(expected);
    expect(techPhoneFieldOps).toEqual([
      "scheduleTruck", "scheduleProgram", "scheduleProtocols", "scheduleReports", "jobs", "equipment", "knowledge",
    ]);
  });
});
