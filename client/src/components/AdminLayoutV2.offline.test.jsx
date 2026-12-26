// @vitest-environment jsdom
// Field workspace (/admin/today) opens with no signal from the offline pass a
// verified /admin/auth/me left for the same token (ported from the #5590
// TechLayout tests). Any other admin path, and any server answer, keeps the
// plain verification behavior.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useOutletContext } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: vi.fn(() => false),
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));
vi.mock("./NotificationBell", () => ({ default: () => null }));
vi.mock("./admin/GlobalCommandPalette", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef(function PaletteMock(_props, ref) {
      ReactModule.useImperativeHandle(ref, () => ({ open: vi.fn() }));
      return null;
    }),
  };
});

import AdminLayoutV2 from "./AdminLayoutV2";
import { AUTH_CHECK_TIMEOUT_MS } from "../hooks/useStaffSession";
import { STAFF_OFFLINE_PASS_VERSION, etDateString } from "../lib/adminAuth";
import TechNavigationLock from "./tech/TechNavigationLock";

function LoginProbe() {
  const location = useLocation();
  return <div>{`Staff login ${location.pathname}${location.search}`}</div>;
}

function renderAt(initialPath = "/admin/today?visit=row%3Atwo") {
  return render(
    <TechNavigationLock>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/today" element={<div>Saved route content</div>} />
            <Route path="/admin/schedule" element={<div>Schedule content</div>} />
            <Route path="/admin/quotes" element={<div>Quotes content</div>} />
            <Route path="/admin/more" element={<div>Menu content</div>} />
            <Route path="/admin/dashboard" element={<div>Admin dashboard content</div>} />
          </Route>
          <Route path="/admin/login" element={<LoginProbe />} />
        </Routes>
      </MemoryRouter>
    </TechNavigationLock>,
  );
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), clone() { return this; }, json: vi.fn(async () => body), text: vi.fn(async () => "") };
}

function staffJwt(exp = Math.floor(Date.now() / 1000) + 3600, sig = "fixture-signature") {
  const part = (value) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${part({ alg: "HS256" })}.${part({ exp })}.${sig}`;
}
const LIVE_TOKEN = staffJwt();
const TECH = { id: "tech-1", name: "River Tech", role: "technician" };
function seedOfflinePass(token, profile = TECH, now = Date.now()) {
  localStorage.setItem("waves_tech_offline_pass", JSON.stringify({
    v: STAFF_OFFLINE_PASS_VERSION,
    binding: token.split(".")[2],
    profile,
    verifiedAt: now,
    verifiedEtDate: etDateString(now),
  }));
}
const offline = () => vi.fn(async () => { throw new TypeError("Failed to fetch"); });

describe("AdminLayoutV2 field workspace offline fallback", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("opens the saved route from this token's pass when /admin/auth/me gets no answer", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", offline());
    renderAt();
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
  });

  it("opens from the pass when the verification request hangs past the bound", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn((_url, options = {}) => new Promise((_, reject) => {
      options.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })));
    renderAt();
    expect(screen.getByRole("status")).toHaveTextContent("Verifying staff access");
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS + 100); });
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
  });

  it("an uppercase /ADMIN/TODAY bookmark gets the same offline fallback (pre-push P1)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", offline());
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/ADMIN/TODAY"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<div>Saved route content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
  });

  it("an account switch in another tab while on another admin page reaches Today as the new login (pre-push P1)", async () => {
    const NEW_TOKEN = staffJwt(undefined, "newer-signature");
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async (_url, options = {}) => {
      const auth = options.headers?.Authorization || "";
      return response(200, auth.endsWith(NEW_TOKEN)
        ? { id: "tech-2", name: "Newer Tech", role: "technician" }
        : { id: "tech-1", name: "River Tech", role: "technician" });
    }));
    function Dashboard() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/today")}>to today</button>; }
    function Today() { const { user } = useOutletContext() || {}; return <div>{`Today as ${user?.name}`}</div>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/schedule"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/schedule" element={<Dashboard />} />
              <Route path="/admin/today" element={<Today />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByRole("button", { name: "to today" });
    localStorage.setItem("waves_admin_token", NEW_TOKEN);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: "waves_admin_token" })); });
    await screen.findByRole("button", { name: "to today" });
    await act(async () => { screen.getByRole("button", { name: "to today" }).click(); });
    expect(await screen.findByText("Today as Newer Tech")).toBeInTheDocument();
  });

  it("leaving Offline Core after an offline open re-runs the online check before an online-only admin page mounts (Codex #5573 r8)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    const fetchMock = offline();
    vi.stubGlobal("fetch", fetchMock);
    function Today() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/dashboard")}>to dashboard</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<Today />} />
              <Route path="/admin/dashboard" element={<div>Dashboard content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByRole("button", { name: "to dashboard" });
    const before = fetchMock.mock.calls.length;
    let dashboardEverMounted = false;
    const observer = new MutationObserver(() => { if (document.body.textContent.includes("Dashboard content")) dashboardEverMounted = true; });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await act(async () => { screen.getByRole("button", { name: "to dashboard" }).click(); });
    observer.disconnect();
    expect(dashboardEverMounted).toBe(false);
    await act(async () => {});
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByText("Dashboard content")).not.toBeInTheDocument();
  });

  it("entering Today after a failed check on an online-only page re-runs it and opens from the pass (Codex #5573 r9)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", offline());
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/today")}>to today</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Dashboard content</div>} />
              <Route path="/admin/today" element={<div>Saved route content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByText(/Unable to verify staff access/i);
    await act(async () => { screen.getByRole("button", { name: "to today" }).click(); });
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
  });

  it("entering Today while an online-only page's check still hangs restarts it as the bounded offline check (pre-push P1)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn((_url, options = {}) => new Promise((_, reject) => {
      options.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })));
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/today")}>to today</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Dashboard content</div>} />
              <Route path="/admin/today" element={<div>Saved route content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await act(async () => { screen.getByRole("button", { name: "to today" }).click(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS + 100); });
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
  });

  it("a direct /admin/today load makes one staff check, not two (Codex #5573 r10)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    const fetchMock = vi.fn(async () => response(200, TECH));
    vi.stubGlobal("fetch", fetchMock);
    renderAt();
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/admin/auth/me"))).toHaveLength(1);
  });

  it("a technician who must rotate their password goes to the signed-in change page from Today (Codex #5573 r11)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    localStorage.setItem("waves_tech_route_snapshot", JSON.stringify({ techId: "tech-1" }));
    vi.stubGlobal("fetch", vi.fn(async () => response(200, { ...TECH, mustChangePassword: true, email: "tech@example.com" })));
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<div>Saved route content</div>} />
            </Route>
            <Route path="/admin/change-password" element={<div>Change password page</div>} />
            <Route path="/admin/forgot-password" element={<div>Forgot password page</div>} />
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText("Change password page")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
    // The pre-rotation offline pass and saved route are gone (Codex #5573 r22).
    expect(localStorage.getItem("waves_tech_offline_pass")).toBeNull();
    expect(localStorage.getItem("waves_tech_route_snapshot")).toBeNull();
  });

  it("a pass written before the two-step policy existed (no version) never opens Today offline", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    localStorage.setItem("waves_tech_offline_pass", JSON.stringify({ binding: LIVE_TOKEN.split(".")[2], profile: TECH }));
    vi.stubGlobal("fetch", offline());
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
  });

  it("a two-step session that must change its password keeps its token for the signed-in change page", async () => {
    const ADMIN = { id: "admin-1", name: "Owner", role: "admin", email: "owner@example.test", mustChangePassword: true, twoStep: { enabled: true, enrollmentRequired: false } };
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, ADMIN)));
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Admin dashboard content</div>} />
            </Route>
            <Route path="/admin/change-password" element={<div>Change password page</div>} />
            <Route path="/admin/forgot-password" element={<div>Forgot password page</div>} />
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText("Change password page")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
  });

  it("enforcement switched on under an open admin page sends the session to two-step setup", async () => {
    const ADMIN = { id: "admin-1", name: "Owner", role: "admin" };
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    // Enforcement is switched on after the page opened.
    let enforced = false;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/admin/auth/me") || !enforced) return response(200, String(url).includes("/admin/auth/me") ? ADMIN : {});
      return { ...response(403, { code: "MFA_ENROLLMENT_REQUIRED" }), clone() { return { json: async () => ({ code: "MFA_ENROLLMENT_REQUIRED" }) }; } };
    }));
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Admin dashboard content</div>} />
            </Route>
            <Route path="/admin/two-step" element={<div>Two-step setup page</div>} />
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText("Admin dashboard content")).toBeInTheDocument();
    enforced = true;
    await act(async () => {
      await window.fetch("/api/admin/customers", { headers: { Authorization: `Bearer ${LIVE_TOKEN}` } });
    });
    expect(await screen.findByText("Two-step setup page")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
  });

  it("an admin who still owes two-step setup goes to the setup page, and the offline pass goes (GATE_ADMIN_MFA_ENFORCE)", async () => {
    const ADMIN = { id: "admin-1", name: "Owner", role: "admin" };
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN, ADMIN);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, { ...ADMIN, twoStep: { enabled: false, enrollmentRequired: true } })));
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/dashboard"]}>
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/dashboard" element={<div>Admin dashboard content</div>} />
            </Route>
            <Route path="/admin/two-step" element={<div>Two-step setup page</div>} />
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText("Two-step setup page")).toBeInTheDocument();
    expect(screen.queryByText("Admin dashboard content")).not.toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
    expect(localStorage.getItem("waves_tech_offline_pass")).toBeNull();
  });

  it("leaving Offline Core while its bounded check is pending restarts it unbounded, so a slow answer still verifies (Codex #5573 r12)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    const pending = [];
    vi.stubGlobal("fetch", vi.fn((_url, options = {}) => new Promise((resolve, reject) => {
      pending.push({ resolve, signal: options.signal });
      options.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })));
    function Today() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/communications")}>to messages</button>; }
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/communications")}>leave</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<Today />} />
              <Route path="/admin/communications" element={<div>Messages content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await act(async () => { screen.getByRole("button", { name: "leave" }).click(); });
    const unbounded = pending[pending.length - 1];
    expect(unbounded.signal).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS + 100); });
    await act(async () => { unbounded.resolve(response(200, TECH)); });
    expect(await screen.findByText("Messages content")).toBeInTheDocument();
  });

  it("on a non-Today page too, an old login's late 401 neither redirects nor signs out the newer login (Codex #5573 r14)", async () => {
    const NEW_TOKEN = staffJwt(undefined, "newer-signature");
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    let answerOld;
    vi.stubGlobal("fetch", vi.fn((_url, options = {}) => {
      const auth = options.headers?.Authorization || "";
      if (auth.endsWith(LIVE_TOKEN)) return new Promise((resolve) => { answerOld = () => resolve(response(401, { error: "revoked" })); });
      return Promise.resolve(response(200, { ...TECH, id: "tech-2", name: "Newer Tech" }));
    }));
    const hrefBefore = window.location.href;
    renderAt("/admin/dashboard");
    await act(async () => {});
    localStorage.setItem("waves_admin_token", NEW_TOKEN);
    await act(async () => { answerOld(); });
    expect(window.location.href).toBe(hrefBefore);
    expect(localStorage.getItem("waves_admin_token")).toBe(NEW_TOKEN);
  });

  it("moving into Today, a first-request 401 from the page ends the session (guard installed before child effects; Codex #5573 r16)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    let revoked = false;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/admin/auth/me")) return response(200, TECH);
      if (String(url).includes("/fixture/today-data")) return response(revoked ? 401 : 200, revoked ? { error: "revoked" } : {});
      return response(200, {});
    }));
    function TodayChild() {
      React.useEffect(() => { fetch("/api/fixture/today-data", { headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}` } }); }, []);
      return <div>Today content</div>;
    }
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/today")}>to today</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/communications"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/communications" element={<div>Messages content</div>} />
              <Route path="/admin/today" element={<TodayChild />} />
            </Route>
            <Route path="/admin/login" element={<LoginProbe />} />
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByText("Messages content");
    revoked = true;
    await act(async () => { screen.getByRole("button", { name: "to today" }).click(); });
    await waitFor(() => expect(localStorage.getItem("waves_admin_token")).toBeNull());
  });

  it.each([
    ["no id", { name: "No Id", role: "technician" }],
    ["no role", { id: "x-1", name: "No Role" }],
  ])("a malformed staff profile (%s) never marks Today ready (Codex #5573 r18)", async (_label, profile) => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, profile)));
    renderAt();
    expect(await screen.findByText(/Unable to verify staff access/i)).toBeInTheDocument();
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
  });

  it("a malformed profile verified on an online-only page cannot open Today by navigating in (Codex #5573 r19)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, { name: "No Id", role: "technician" })));
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/today")}>to today</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/communications"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/communications" element={<div>Messages content</div>} />
              <Route path="/admin/today" element={<div>Saved route content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    await screen.findByText("Messages content");
    await act(async () => { screen.getByRole("button", { name: "to today" }).click(); });
    expect(await screen.findByText(/Unable to verify staff access/i)).toBeInTheDocument();
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
  });

  it("leaving Offline Core after its check failed re-runs the check for an online-only destination (Codex #5573 r21)", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async () => (fail ? response(503, { error: "unavailable" }) : response(200, TECH))));
    function Go() { const go = useNavigate(); return <button type="button" onClick={() => go("/admin/communications")}>leave</button>; }
    render(
      <TechNavigationLock>
        <MemoryRouter initialEntries={["/admin/today"]}>
          <Go />
          <Routes>
            <Route element={<AdminLayoutV2 />}>
              <Route path="/admin/today" element={<div>Saved route content</div>} />
              <Route path="/admin/communications" element={<div>Messages content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TechNavigationLock>,
    );
    expect(await screen.findByText(/Unable to verify staff access/i)).toBeInTheDocument();
    fail = false;
    await act(async () => { screen.getByRole("button", { name: "leave" }).click(); });
    expect(await screen.findByText("Messages content")).toBeInTheDocument();
  });

  it("treats a 2xx whose body cannot be read as weak signal", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ...response(200, null), json: () => Promise.reject(new TypeError("network error")) })));
    renderAt();
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
  });

  it.each([
    ["a pass written for another token", () => seedOfflinePass(staffJwt(undefined, "previous-login"))],
    ["an expired token", () => {
      const expired = staffJwt(Math.floor(Date.now() / 1000) - 60);
      localStorage.setItem("waves_admin_token", expired);
      seedOfflinePass(expired);
    }],
    ["only a stored profile and no pass", () => localStorage.setItem("waves_admin_user", JSON.stringify(TECH))],
    ["no stored data at all", () => {}],
  ])("never opens offline with %s", async (_label, seed) => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seed();
    vi.stubGlobal("fetch", offline());
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
  });

  it("keeps the verification error on a server error even with a valid pass", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(503, { error: "Unavailable" })));
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(LIVE_TOKEN);
  });

  it("does not open an online-only admin path from the pass", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN, { id: "admin-1", name: "Owner", role: "admin" });
    vi.stubGlobal("fetch", offline());
    renderAt("/admin/dashboard");
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(screen.queryByText("Admin dashboard content")).not.toBeInTheDocument();
  });

  it.each([
    ["/admin/schedule", "Schedule content"],
    ["/admin/quotes", "Quotes content"],
    ["/admin/more", "Menu content"],
  ])("opens Offline Core route %s from a same-day v3 pass when offline", async (path, content) => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN, { id: "admin-1", name: "Owner", role: "admin" });
    vi.stubGlobal("fetch", offline());
    renderAt(path);
    expect(await screen.findByText(content)).toBeInTheDocument();
  });

  it.each([
    ["/admin/today", TECH, "Saved route content"],
    ["/admin/dashboard", { id: "admin-1", name: "Owner", role: "admin" }, "Admin dashboard content"],
  ])("writes the offline pass and profile copy for the token it verified at %s", async (path, profile, content) => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(200, profile)));
    renderAt(path);
    expect(await screen.findByText(content)).toBeInTheDocument();
    const pass = JSON.parse(localStorage.getItem("waves_tech_offline_pass"));
    expect(pass).toMatchObject({ v: STAFF_OFFLINE_PASS_VERSION, binding: "fixture-signature", profile: { id: profile.id } });
    expect(JSON.parse(localStorage.getItem("waves_admin_user"))).toMatchObject({ id: profile.id });
  });

  it("clears the session, saved route and pass on a 401 and sends the field path to login", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    localStorage.setItem("adminToken", "legacy-token");
    localStorage.setItem("waves_admin_user", JSON.stringify(TECH));
    localStorage.setItem("waves_tech_route_snapshot", JSON.stringify({ techId: "tech-1" }));
    seedOfflinePass(LIVE_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async () => response(401, { error: "Session has been revoked" })));
    renderAt();
    expect(await screen.findByText(
      `Staff login /admin/login?next=${encodeURIComponent("/admin/today?visit=row%3Atwo")}`,
    )).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
    expect(localStorage.getItem("waves_admin_user")).toBeNull();
    expect(localStorage.getItem("waves_tech_route_snapshot")).toBeNull();
    expect(localStorage.getItem("waves_tech_offline_pass")).toBeNull();
    expect(screen.queryByText("Saved route content")).not.toBeInTheDocument();
  });

  it("an old login's late 401 neither redirects nor clears a newer login (pre-push P1)", async () => {
    const NEW_TOKEN = staffJwt(undefined, "newer-signature");
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    let answerOld;
    const calls = [];
    vi.stubGlobal("fetch", vi.fn((_url, options = {}) => {
      const auth = options.headers?.Authorization || "";
      calls.push(auth);
      if (auth.endsWith(LIVE_TOKEN)) return new Promise((resolve) => { answerOld = () => resolve(response(401, { error: "revoked" })); });
      return Promise.resolve(response(200, { ...TECH, id: "tech-2", name: "Newer Tech" }));
    }));
    const hrefBefore = window.location.href;
    renderAt();
    await act(async () => {});
    localStorage.setItem("waves_admin_token", NEW_TOKEN);
    await act(async () => { answerOld(); });
    expect(window.location.href).toBe(hrefBefore);
    expect(localStorage.getItem("waves_admin_token")).toBe(NEW_TOKEN);
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
    expect(calls.some((a) => a.endsWith(NEW_TOKEN))).toBe(true);
  });

  it("ends the session when any staff API call is answered 401 for the current token", async () => {
    localStorage.setItem("waves_admin_token", LIVE_TOKEN);
    seedOfflinePass(LIVE_TOKEN);
    localStorage.setItem("waves_tech_route_snapshot", JSON.stringify({ techId: "tech-1" }));
    vi.stubGlobal("fetch", vi.fn(async (url) => (String(url).endsWith("/admin/auth/me")
      ? response(200, TECH)
      // A technician's Messages badge polls its own unread count at start: that call is answered, the route call is not.
      : String(url).includes("/communications/unread-count")
        ? response(200, { conversations: 0, messages: 0 })
        // The staff-wide mic asks once at layout mount whether server dictation is on: answered, off.
        : String(url).includes("/tech/dictation/availability")
          ? response(200, { available: false })
          // The Office button asks once whether the chat is on.
          : String(url).includes("/tech/office-chat")
            ? response(200, { enabled: false })
            : response(401, { error: "Session expired" }))));
    renderAt();
    expect(await screen.findByText("Saved route content")).toBeInTheDocument();
    await act(async () => {
      await fetch("/api/admin/schedule/route", { headers: { Authorization: `Bearer ${LIVE_TOKEN}` } });
    });
    expect(await screen.findByText(/Staff login \/admin\/login\?next=/)).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
    expect(localStorage.getItem("waves_tech_route_snapshot")).toBeNull();
    expect(localStorage.getItem("waves_tech_offline_pass")).toBeNull();
  });

  it("keeps mounted page state intact when another tab silently renews the exact same staff session", async () => {
    const makeStaffJwt = (sig) => {
      const h = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=/g, "");
      const p = btoa(JSON.stringify({
        technicianId: TECH.id,
        role: TECH.role,
        type: "access",
        tokenVersion: 2,
        mfa: true,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      })).replace(/=/g, "");
      return `${h}.${p}.${sig}`;
    };
    const token1 = makeStaffJwt("sig-one");
    const token2 = makeStaffJwt("sig-two");
    localStorage.setItem("waves_admin_token", token1);
    const onMount = vi.fn();
    function DraftPage() {
      React.useEffect(() => { onMount(); }, []);
      return <div>Unsaved draft page</div>;
    }
    vi.stubGlobal("fetch", vi.fn(async (url) => (String(url).endsWith("/admin/auth/me")
      ? response(200, TECH)
      : response(200, {}))));
    render(
      <MemoryRouter initialEntries={["/admin/today"]}>
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/today" element={<DraftPage />} />
          </Route>
          <Route path="/admin/login" element={<div>Login</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Unsaved draft page")).toBeInTheDocument();
    expect(onMount).toHaveBeenCalledTimes(1);

    const refreshedEvents = [];
    const onRefreshed = (e) => refreshedEvents.push(e.detail?.token);
    window.addEventListener("waves:admin-token-refreshed", onRefreshed);
    try {
      localStorage.setItem("waves_admin_token", token2);
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", {
          key: "waves_admin_token",
          oldValue: token1,
          newValue: token2,
        }));
      });
      expect(screen.getByText("Unsaved draft page")).toBeInTheDocument();
      expect(onMount).toHaveBeenCalledTimes(1);
      expect(refreshedEvents).toEqual([token2]);
    } finally {
      window.removeEventListener("waves:admin-token-refreshed", onRefreshed);
    }
  });
});
