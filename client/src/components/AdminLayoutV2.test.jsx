// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminLayoutV2 from "./AdminLayoutV2";
import { adminFetch } from "../utils/admin-fetch";
import { clearEmailDrafts, holdEmail, loadEmailDrafts, updateEmailDrafts } from "../lib/emailDrafts";
import { registerLeaveGuard } from "../lib/navigation-guard";
import TechNavigationLock, { useTechNavigationLock } from "./tech/TechNavigationLock";
import { forgetFieldView, reloadAdmin } from "../lib/fieldViewRole";
import { readLastAdminRoute } from "../lib/lastAdminRoute";

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: vi.fn(() => false),
  useFeatureFlagReady: () => ({ enabled: true, ready: true }),
}));
vi.mock("../utils/admin-fetch", async (importOriginal) => ({ ...(await importOriginal()), adminFetch: vi.fn() }));
vi.mock("../lib/fieldViewRole", async (importOriginal) => ({ ...(await importOriginal()), reloadAdmin: vi.fn() }));
vi.mock("./NotificationBell", () => ({ default: () => null }));
const askEnter = vi.hoisted(() => vi.fn());
vi.mock("./admin/GlobalCommandPalette", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef(function PaletteMock({ hold }, ref) {
      ReactModule.useImperativeHandle(ref, () => ({ open: vi.fn() }));
      return <section aria-label="Ask Waves" {...hold}><textarea aria-label="Ask box" onKeyDown={(event) => askEnter(event.key)} /></section>;
    }),
  };
});

function LoginProbe() {
  const location = useLocation();
  return <><div>Sign in required</div><output data-testid="return-target">{new URLSearchParams(location.search).get("next")}</output></>;
}

describe("AdminLayoutV2", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(),
    });
    document.documentElement.className = "";
    document.head.innerHTML = `
      <link rel="manifest" href="/manifest.json">
      <meta name="apple-mobile-web-app-title" content="Waves">
      <meta name="description" content="Customer portal">
    `;
    document.title = "Waves Customer Portal";
    const store = new Map([["waves_admin_token", "test-token"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
      clear: () => store.clear(),
      key: (index) => [...store.keys()][index] ?? null,
      get length() { return store.size; },
    });
    adminFetch.mockResolvedValue({ id: 1, name: "Admin", role: "admin" });
  });

  afterEach(() => {
    forgetFieldView();
    viewport.mobile = false;
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.className = "";
  });

  it("renders the authenticated child route", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/dashboard"]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/dashboard" element={<div>Admin child</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Admin child")).toBeInTheDocument();
  });

  // SOS and Mix are fixed windows inside the page area. If the page area becomes its own
  // layer, the phone's top bar (z 90) and bottom tabs (z 95) cover them at any z-index.
  // Browsers on a Mac do not show the WebkitOverflowScrolling case; an iPhone does.
  it.each([false, true])("does not make the page area its own layer (phone: %s)", async (mobile) => {
    viewport.mobile = mobile;
    render(
      <MemoryRouter initialEntries={["/admin/dashboard"]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/dashboard" element={<div>Admin child</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Admin child");
    const main = document.getElementById("admin-main");
    const layering = [
      "WebkitOverflowScrolling", "isolation", "position", "zIndex", "opacity", "transform", "translate", "scale",
      "rotate", "filter", "backdropFilter", "perspective", "willChange", "contain", "containerType", "mixBlendMode",
      "clipPath", "mask",
    ].filter((property) => main.style[property]);
    expect(layering).toEqual([]);
    // A utility class could do the same, so the class list stays as it is.
    expect(main).toHaveAttribute("class", "admin-main");
  });

  it.each(["content-engine", "content-registry", "data-hygiene", "agent-decisions", "drafts", "health", "documents", "document-requests", "discounts", "email"])("blocks a technician at the %s alias before mounting its child", async (path) => {
    adminFetch.mockResolvedValue({ id: 2, name: "Fixture technician", role: "technician" });
    const ForbiddenChild = vi.fn(() => <div>Forbidden child</div>);
    render(<MemoryRouter initialEntries={[`/admin/${path}?id=fixture#context`]}>
      <Routes><Route element={<AdminLayoutV2 />}>
        <Route path={`/admin/${path}`} element={<ForbiddenChild />} />
        <Route path="/admin/dispatch" element={<div>Authorized schedule</div>} />
      </Route></Routes>
    </MemoryRouter>);
    expect(await screen.findByText("Authorized schedule")).toBeInTheDocument();
    expect(screen.queryByText("Forbidden child")).not.toBeInTheDocument();
    expect(ForbiddenChild).not.toHaveBeenCalled();
  });

  it.each(["payers", "billing-recovery", "invoices", "banking", "tax"].flatMap((path) => ["csr", "technician"].map((role) => ({ path, role }))))(
    "blocks $role at the migrated $path route before mounting its content",
    async ({ path, role }) => {
      adminFetch.mockResolvedValue({ id: 2, name: "Fixture staff", role });
      const ForbiddenChild = vi.fn(() => <div>Restricted billing content</div>);
      render(<MemoryRouter initialEntries={[`/admin/${path}?source=fixture`]}>
        <Routes><Route element={<AdminLayoutV2 />}>
          <Route path={`/admin/${path}`} element={<ForbiddenChild />} />
          <Route path="/admin/dispatch" element={<div>Authorized schedule</div>} />
        </Route></Routes></MemoryRouter>);
      expect(await screen.findByText("Authorized schedule")).toBeInTheDocument();
      expect(ForbiddenChild).not.toHaveBeenCalled();
    },
  );

  it("lands a technician deep link to an owner-only page on Schedule (owner 2026-12-21)", async () => {
    adminFetch.mockResolvedValue({ id: 2, name: "Fixture technician", role: "technician" });
    render(<MemoryRouter initialEntries={["/admin/dashboard"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/dashboard" element={<div>Owner dashboard</div>} />
      <Route path="/admin/dispatch" element={<div>Field workspace</div>} />
    </Route></Routes></MemoryRouter>);
    expect(await screen.findByText("Field workspace")).toBeInTheDocument();
    expect(screen.queryByText("Owner dashboard")).not.toBeInTheDocument();
  });

  it.each([
    "/admin/today",
    "/admin/today/tools",
    "/admin/schedule",
  ])("on mobile at %s the admin top bar and tab bar are present, with the normal padding (owner 2026-10-05)", async (path) => {
    viewport.mobile = true;
    adminFetch.mockResolvedValue({ id: 2, name: "Fixture technician", role: "technician" });
    render(<MemoryRouter initialEntries={[path]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/today/*" element={<div>Today content</div>} />
      <Route path="/admin/schedule" element={<div>Schedule content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText(path.startsWith("/admin/schedule") ? "Schedule content" : "Today content");
    // No menu button and no side menu on a phone: the Settings tab is the one
    // full menu (owner 2026-10-29). The top bar keeps search, the codes and the bell.
    expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();
    expect(document.getElementById("admin-sidebar")).toBeNull();
    expect(screen.getByRole("button", { name: "Search pages" })).toBeInTheDocument();
    const tabs = within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link").map((link) => link.textContent);
    expect(tabs).toEqual(["Schedule", "Messages", "Customers", "Inventory", "Menu"]);
    // Ask is the box above the page, the codes took its icon, and the trophy is gone (owner 2026-12-21).
    const main = document.getElementById("admin-main");
    expect(within(main).getByRole("region", { name: "Ask Waves" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask Waves" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show a code" })).toBeInTheDocument();
    expect(document.getElementById("tech-today-score")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show a code" }));
    expect(await screen.findByRole("dialog", { name: "Show a code" }, { timeout: 4000 })).toBeInTheDocument();
    const padding = document.getElementById("admin-main").style;
    expect(padding.paddingTop).toMatch(/68px/);
    expect(padding.paddingBottom).toMatch(/72px/);
    expect(padding.paddingLeft).toBe("16px");
  });

  it("shows Schedule, Messages, Quotes, Customers, Menu in the mobile tab bar for an admin", async () => {
    viewport.mobile = true;
    render(<MemoryRouter initialEntries={["/admin/schedule"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/schedule" element={<div>Schedule content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Schedule content");
    const tabs = within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link").map((link) => link.textContent);
    expect(tabs).toEqual(["Schedule", "Messages", "Quotes", "Customers", "Menu"]);
  });

  it("gives an admin whose Field view is on a technician's tabs, and a strip back to admin", async () => {
    viewport.mobile = true;
    localStorage.setItem("waves_admin_navigation:1", JSON.stringify({ version: 2, fieldView: true }));
    render(<MemoryRouter initialEntries={["/admin/schedule"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/schedule" element={<div>Schedule content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Schedule content");
    const tabs = within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link").map((link) => link.textContent);
    expect(tabs).toEqual(["Schedule", "Messages", "Customers", "Inventory", "Menu"]);
    expect(JSON.parse(localStorage.getItem("waves_admin_user")).role).toBe("admin");
    const strip = screen.getByRole("region", { name: "Field view" });
    fireEvent.click(within(strip).getByRole("button", { name: "Back" }));
    expect(reloadAdmin).toHaveBeenCalledTimes(1);
    expect(readLastAdminRoute("1", "admin")).toBeNull();
    expect(JSON.parse(localStorage.getItem("waves_admin_navigation:1")).fieldView).toBe(false);
  });

  // A top-level menu row is a link (workspace with a default page) or a
  // button (workspace that only expands); either counts as "shown".
  const hasMenuRow = (root, name) =>
    within(root).queryAllByRole("link", { name }).length + within(root).queryAllByRole("button", { name }).length > 0;

  it("gives a technician login the 5-group menu with only technician pages", async () => {
    adminFetch.mockResolvedValue({ id: 2, name: "Fixture technician", role: "technician" });
    render(<MemoryRouter initialEntries={["/admin/customers"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/customers" element={<div>Customers content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Customers content");
    expect(screen.queryByRole("navigation", { name: "Admin sections" })).not.toBeInTheDocument();
    const sidebar = document.getElementById("admin-sidebar");
    expect(within(sidebar).getByRole("navigation", { name: "Admin workspaces" })).toBeInTheDocument();
    expect(within(sidebar).getByRole("button", { name: "Search pages" })).toBeInTheDocument();
    for (const name of ["Schedule", "Messages", "Customers", "Field", "Company"]) {
      expect(hasMenuRow(sidebar, name), name).toBe(true);
    }
    for (const name of ["Today", "Time clock", "Dashboard", "Quotes", "Money", "Growth"]) {
      expect(hasMenuRow(sidebar, name), name).toBe(false);
    }
  });

  it.each(["technician", "admin"])("keeps the codes in the sidebar on a wider screen for a %s login", async (role) => {
    adminFetch.mockResolvedValue({ id: 2, name: "Fixture staff", role });
    render(<MemoryRouter initialEntries={["/admin/customers"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/customers" element={<div>Customers content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Customers content");
    fireEvent.click(within(document.getElementById("admin-sidebar")).getByRole("button", { name: "Codes" }));
    expect(await screen.findByRole("dialog", { name: "Show a code" }, { timeout: 4000 })).toBeInTheDocument();
  });

  it("gives an admin login the consolidated 5-group sidebar menu", async () => {
    render(<MemoryRouter initialEntries={["/admin/customers"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/customers" element={<div>Customers content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Customers content");
    expect(screen.queryByRole("navigation", { name: "Admin sections" })).not.toBeInTheDocument();
    const sidebar = document.getElementById("admin-sidebar");
    expect(within(sidebar).getByRole("navigation", { name: "Admin workspaces" })).toBeInTheDocument();
    for (const name of ["Schedule", "Messages", "Quotes", "Customers", "Dashboard", "Money", "Field", "Growth", "Company"]) {
      expect(hasMenuRow(sidebar, name), name).toBe(true);
    }
    for (const name of ["Today", "Time clock"]) expect(hasMenuRow(sidebar, name), name).toBe(false);
  });

  it.each([
    ["admin", { id: 1, name: "Admin", role: "admin" }],
    ["technician", { id: 2, name: "Fixture technician", role: "technician" }],
  ])("renders the mobile tab labels at 14px for a %s login", async (_label, profile) => {
    viewport.mobile = true;
    adminFetch.mockResolvedValue(profile);
    render(<MemoryRouter initialEntries={["/admin/schedule"]}><Routes><Route element={<AdminLayoutV2 />}>
      <Route path="/admin/schedule" element={<div>Schedule content</div>} />
    </Route></Routes></MemoryRouter>);
    await screen.findByText("Schedule content");
    const links = within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link");
    expect(links).toHaveLength(5);
    for (const link of links) {
      const labelSpan = [...link.querySelectorAll("span")].find((el) => el.textContent === link.textContent && !el.querySelector("span"));
      expect(labelSpan, link.textContent).toBeTruthy();
      expect(labelSpan.style.fontSize).toBe("14px");
    }
    // The phone top bar offers page search; Ask Waves is the box above the page.
    expect(screen.getAllByRole("button", { name: "Search pages" }).length).toBeGreaterThan(0);
    expect(within(screen.getByRole("main")).getByRole("region", { name: "Ask Waves" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Intelligence Bar" })).not.toBeInTheDocument();
  });

  it("explicit sign-out clears local Email recovery and Ask prompts, and invalidates pending callbacks", async () => {
    const session = loadEmailDrafts(1);
    updateEmailDrafts(session, (drafts) => ({ ...drafts, replies: { fixture: "Private unsent edit" } }));
    // ib.favorites.* is the older pinned list shared by every login.
    const askPrompts = ["admin_ib_recents:1", "admin_ib_recents:2", "admin_ib_recents", "ib.recents.schedule", "ib.favorites.schedule"];
    for (const key of askPrompts) localStorage.setItem(key, JSON.stringify(["Fixture private prompt"]));
    localStorage.setItem("ib.pinned.1.schedule", JSON.stringify(["Fixture pinned prompt"]));
    render(<MemoryRouter initialEntries={["/admin/dashboard"]}><Routes>
      <Route element={<AdminLayoutV2 />}><Route path="/admin/dashboard" element={<div>Admin child</div>} /></Route>
      <Route path="/admin/login" element={<div>Signed out</div>} />
    </Routes></MemoryRouter>);
    await screen.findByText("Admin child");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByText("Signed out");
    expect(loadEmailDrafts(1).drafts.replies).toEqual({});
    expect(updateEmailDrafts(session, () => ({ replies: { fixture: "Late result" } }))).toBeNull();
    // Every login's recent Ask prompts go; a login's own pinned prompts are deliberate saves and stay.
    for (const key of askPrompts) expect(localStorage.getItem(key), key).toBeNull();
    expect(localStorage.getItem("ib.pinned.1.schedule")).not.toBeNull();
  });

  // Sign-out calls navigate() from a plain button — no popstate, no <a
  // href> click — so a page's own in-app draft guard (CustomersPageV2's
  // guardLink/guardHistory) never sees it. It must go through the shared
  // registry instead (client/src/lib/navigation-guard.js), the same one a
  // draft-bearing page like CustomersPageV2 registers itself with.
  it("asks the shared navigation guard before sign-out, and honors a decline", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    function DraftChild() {
      const [open, setOpen] = React.useState(false);
      React.useEffect(() => {
        if (!open) return undefined;
        return registerLeaveGuard(() => window.confirm("Discard the open draft?"));
      }, [open]);
      return <button onClick={() => setOpen(true)}>Open draft</button>;
    }
    render(<MemoryRouter initialEntries={["/admin/dashboard"]}><Routes>
      <Route element={<AdminLayoutV2 />}><Route path="/admin/dashboard" element={<DraftChild />} /></Route>
      <Route path="/admin/login" element={<div>Signed out</div>} />
    </Routes></MemoryRouter>);
    await screen.findByRole("button", { name: "Open draft" });
    fireEvent.click(screen.getByRole("button", { name: "Open draft" }));

    // Declined: sign-out is blocked, credentials and the page are untouched.
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(screen.queryByText("Signed out")).not.toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe("test-token");

    // Confirmed: the same click now signs out.
    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    await screen.findByText("Signed out");
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
  });

  it("sends an unauthenticated alias to login without mounting its child", async () => {
    localStorage.clear();
    render(<MemoryRouter initialEntries={["/admin/data-hygiene?status=auto_applied#evidence"]}>
      <Routes>
        <Route element={<AdminLayoutV2 />}><Route path="/admin/data-hygiene" element={<div>Forbidden child</div>} /></Route>
        <Route path="/admin/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>);
    expect(await screen.findByText("Sign in required")).toBeInTheDocument();
    expect(screen.queryByText("Forbidden child")).not.toBeInTheDocument();
    expect(adminFetch).not.toHaveBeenCalled();
    expect(screen.getByTestId("return-target")).toHaveTextContent("/admin/data-hygiene?status=auto_applied#evidence");
  });

  it("preserves the original destination after an expired-token response", async () => {
    adminFetch.mockRejectedValue(Object.assign(new Error("Expired"), { status: 401 }));
    render(<MemoryRouter initialEntries={["/admin/documents?id=fixture-template#editor"]}>
      <Routes>
        <Route element={<AdminLayoutV2 />}><Route path="/admin/documents" element={<div>Forbidden child</div>} /></Route>
        <Route path="/admin/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>);
    expect(await screen.findByText("Sign in required")).toBeInTheDocument();
    expect(screen.getByTestId("return-target")).toHaveTextContent("/admin/documents?id=fixture-template#editor");
    expect(screen.queryByText("Forbidden child")).not.toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
  });

  it("an expired-token response inside Waves Admin stops this iPhone's staff alerts", async () => {
    const postMessage = vi.fn();
    window.webkit = { messageHandlers: { wavesAdmin: { postMessage } } };
    localStorage.setItem("waves_admin_push_signup", JSON.stringify({ token: "ab".repeat(32), reg: "reg-0001" }));
    try {
      adminFetch.mockRejectedValue(Object.assign(new Error("Expired"), { status: 401 }));
      render(<MemoryRouter initialEntries={["/admin/documents"]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}><Route path="/admin/documents" element={<div>Forbidden child</div>} /></Route>
          <Route path="/admin/login" element={<LoginProbe />} />
        </Routes>
      </MemoryRouter>);
      expect(await screen.findByText("Sign in required")).toBeInTheDocument();
      expect(postMessage).toHaveBeenCalledWith({ type: "signOut" });
      expect(localStorage.getItem("waves_admin_push_signup")).toBeNull();
    } finally {
      delete window.webkit;
    }
  });

  it("inside Waves Admin, a tapped alert opens its page through the router, behind the draft guard and the field lock", async () => {
    window.webkit = { messageHandlers: { wavesAdmin: { postMessage: vi.fn() } } };
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    function AlertChild() {
      const { setNavigationBusy } = useTechNavigationLock();
      const [open, setOpen] = React.useState(false);
      React.useEffect(() => {
        if (!open) return undefined;
        return registerLeaveGuard(() => window.confirm("Discard the open draft?"));
      }, [open]);
      return <>
        <button type="button" onClick={() => setOpen(true)}>Open draft</button>
        <button type="button" onClick={() => setNavigationBusy(true)}>Start contact</button>
        <button type="button" onClick={() => setNavigationBusy(false)}>Finish contact</button>
      </>;
    }
    function AlertTarget() {
      const location = useLocation();
      return <output data-testid="alert-target">{`${location.pathname}${location.search}${location.hash}`}</output>;
    }
    // The app's dispatch: a page that takes the link cancels the event.
    const tapAlert = () => window.dispatchEvent(new CustomEvent("wavesadmin:openlink", {
      detail: { url: `${window.location.origin}/admin/customers?id=fixture#notes` }, cancelable: true,
    }));
    try {
      render(<TechNavigationLock><MemoryRouter initialEntries={["/admin/today"]}><Routes>
        <Route element={<AdminLayoutV2 />}>
          <Route path="/admin/today" element={<AlertChild />} />
          <Route path="/admin/customers" element={<AlertTarget />} />
        </Route>
      </Routes></MemoryRouter></TechNavigationLock>);
      await screen.findByRole("button", { name: "Open draft" });

      // An open draft: the person declines, and the page stays.
      fireEvent.click(screen.getByRole("button", { name: "Open draft" }));
      expect(tapAlert()).toBe(false);
      expect(confirmSpy).toHaveBeenCalledOnce();
      // A visit action in flight: the tap is held without asking.
      fireEvent.click(screen.getByRole("button", { name: "Start contact" }));
      expect(tapAlert()).toBe(false);
      expect(confirmSpy).toHaveBeenCalledOnce();
      expect(screen.queryByTestId("alert-target")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Finish contact" }));
      confirmSpy.mockReturnValue(true);
      tapAlert();
      expect(await screen.findByTestId("alert-target")).toHaveTextContent("/admin/customers?id=fixture#notes");
    } finally {
      delete window.webkit;
    }
  });

  it("no longer owns the Safari bookmark identity (moved to AdminSafariShell in App)", async () => {
    // Regression pin: the manifest/title swap lives in useAdminBookmarkMeta,
    // mounted app-wide so /admin/login (outside this layout) is covered. A
    // duplicate effect here would fight the app-level one on unmount.
    render(
      <MemoryRouter initialEntries={["/admin/dashboard"]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/dashboard" element={<div>Admin child</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText("Admin child");
    expect(document.documentElement).not.toHaveClass("admin-app");
    expect(document.querySelector('link[rel="manifest"]')).toHaveAttribute(
      "href",
      "/manifest.json",
    );
    expect(document.title).toBe("Waves Customer Portal");
  });

  it("holds the sidebar, sign-out and palette while a field action is in flight (TechNavigationLock)", async () => {
    function BusyChild() {
      const { setNavigationBusy } = useTechNavigationLock();
      const location = useLocation();
      return <>
        <button type="button" onClick={() => setNavigationBusy(true)}>Start contact</button>
        <output data-testid="where">{location.pathname}</output>
      </>;
    }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<BusyChild />} />
              <Route path="/admin/customers" element={<div>Customers page</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByRole("button", { name: "Start contact" });
    const askBox = screen.getByLabelText("Ask box");
    askEnter.mockClear();
    fireEvent.keyDown(askBox, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Start contact" }));
    // Typing goes on, but Enter no longer reaches the box: it would send the question.
    fireEvent.keyDown(askBox, { key: "a" });
    fireEvent.keyDown(askBox, { key: "Enter" });
    expect(askEnter.mock.calls).toEqual([["Enter"], ["a"]]);
    const sidebar = document.getElementById("admin-sidebar");
    expect(sidebar).toHaveAttribute("aria-busy", "true");
    const customersLink = within(sidebar).getAllByRole("link", { name: /Customers/ })[0];
    fireEvent.click(customersLink);
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/today");
    expect(screen.queryByText("Customers page")).not.toBeInTheDocument();
    // ⌘K is swallowed while busy (fireEvent returns false when default was prevented).
    expect(fireEvent.keyDown(window, { key: "k", metaKey: true })).toBe(false);
  });

  it("holds the phone tab bar and top bar while a field action is in flight", async () => {
    viewport.mobile = true;
    function BusyChild() {
      const { setNavigationBusy } = useTechNavigationLock();
      const location = useLocation();
      return <>
        <button type="button" onClick={() => setNavigationBusy(true)}>Start contact</button>
        <output data-testid="where">{location.pathname}</output>
      </>;
    }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<BusyChild />} />
              <Route path="/admin/schedule" element={<div>Schedule page</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Start contact" }));
    const tabBar = screen.getByRole("navigation", { name: "Primary" });
    expect(tabBar).toHaveAttribute("aria-busy", "true");
    fireEvent.click(within(tabBar).getByRole("link", { name: /Schedule/ }));
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/today");
    expect(screen.queryByText("Schedule page")).not.toBeInTheDocument();
  });

  it("sign-out waits for a held email, and opens Email instead when it was not sent", async () => {
    localStorage.setItem("waves_admin_token", "desktop-jwt");
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    let settle;
    try {
      render(
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Admin child</div>} />
              <Route path="/admin/email" element={<div>Email page</div>} />
            </Route>
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByText("Admin child");
      holdEmail(loadEmailDrafts("fixture-owner"), "reply:a", () => new Promise((resolve) => { settle = resolve; }));
      fireEvent.click(screen.getByRole("button", { name: /Sign out/i }));
      settle(false);
      expect(await screen.findByText("Email page")).toBeInTheDocument();
      expect(localStorage.getItem("waves_admin_token")).toBe("desktop-jwt");
      expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/auth/logout"))).toEqual([]);
    } finally { clearEmailDrafts(); vi.unstubAllGlobals(); }
  });

  it("sign-out notifies /admin/auth/logout and unsubscribes Web Push with the bearer token before deleting waves_admin_token", async () => {
    localStorage.setItem("waves_admin_token", "desktop-jwt");
    const unsubscribe = vi.fn(async () => true);
    const prevSw = navigator.serviceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: async () => ({ endpoint: "https://push.example/desktop", unsubscribe }) },
        })),
      },
    });
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Admin child</div>} />
            </Route>
            <Route path="/admin/login" element={<div>Signed out</div>} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByText("Admin child");
      fireEvent.click(screen.getByRole("button", { name: /Sign out/i }));
      expect(await screen.findByText("Signed out")).toBeInTheDocument();
      expect(localStorage.getItem("waves_admin_token")).toBeNull();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/auth/logout",
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          headers: expect.objectContaining({ Authorization: "Bearer desktop-jwt" }),
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/push/unsubscribe",
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          headers: expect.objectContaining({ Authorization: "Bearer desktop-jwt" }),
          body: JSON.stringify({ endpoint: "https://push.example/desktop" }),
        }),
      );
      expect(unsubscribe).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: prevSw });
      vi.unstubAllGlobals();
    }
  });
});
