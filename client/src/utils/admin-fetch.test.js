// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { _resetRefreshSessionState } from "../lib/adminAuth";
import { adminFetch } from "./admin-fetch";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  _resetRefreshSessionState();
});
describe("admin session return target", () => {
  it("preserves the actual document URL on an expired-token hard redirect", async () => {
    const location = { pathname: "/admin/data-hygiene", search: "?status=auto_applied&tag=a&tag=b", hash: "#evidence", href: "" };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 401 })));
    await expect(adminFetch("/admin/auth/me")).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(new URL(location.href, "https://fixture.invalid").searchParams.get("next"))
      .toBe("/admin/data-hygiene?status=auto_applied&tag=a&tag=b#evidence");
  });

  it("does not replace an existing login return target with a login loop", async () => {
    const location = { pathname: "/admin/login", search: "?next=%2Fadmin%2Fagents", hash: "", href: "" };
    vi.stubGlobal("window", { location });
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 401 })));
    await expect(adminFetch("/admin/auth/me")).rejects.toMatchObject({ status: 401 });
    expect(location.href).toBe("/admin/login?next=%2Fadmin%2Fagents");
  });
});

describe("admin request body headers", () => {
  const okResponse = { status: 200, ok: true, json: async () => ({ ok: true }) };

  it("sends JSON bodies as application/json", async () => {
    const fetchMock = vi.fn(async () => okResponse);
    vi.stubGlobal("fetch", fetchMock);
    await adminFetch("/admin/schedule/1/status", { method: "PATCH", body: JSON.stringify({ status: "en_route" }) });
    expect(fetchMock.mock.calls[0][1].headers["Content-Type"]).toBe("application/json");
  });

  it("leaves Content-Type unset for a FormData body so the browser adds the multipart boundary", async () => {
    const fetchMock = vi.fn(async () => okResponse);
    vi.stubGlobal("fetch", fetchMock);
    const body = new FormData();
    body.append("audio", new Blob(["clip"], { type: "audio/webm" }), "clip.webm");
    await adminFetch("/admin/dispatch/svc-1/fast-complete/voice-fill/dictation", { method: "POST", body });
    const { headers, body: sent } = fetchMock.mock.calls[0][1];
    expect(headers).not.toHaveProperty("Content-Type");
    expect(sent).toBe(body);
  });
});

describe("non-JSON error bodies", () => {
  const response = (status, body, type) => ({
    ok: false, status, statusText: "",
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
    clone() { return this; },
    json: async () => { throw new Error("not json"); },
    text: async () => body,
  });

  it("reads a Cloudflare 524 HTML page as the status, not its markup", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(524, "<!DOCTYPE html><html><title>524: A timeout occurred</title></html>", "text/html; charset=UTF-8")));
    await expect(adminFetch("/admin/lawn-assessment/assess", { method: "POST" }))
      .rejects.toMatchObject({ status: 524, message: "Request failed (524)" });
  });

  it("still surfaces a plain-text server message (Express labels res.send strings text/html)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response(400, "Missing ?location= parameter", "text/html; charset=utf-8")));
    await expect(adminFetch("/admin/settings/x")).rejects.toMatchObject({ status: 400, message: "Missing ?location= parameter" });
  });
});

describe("silent refresh on 401 TOKEN_EXPIRED", () => {
  it("refreshes once via HttpOnly cookie and retries the original request", async () => {
    localStorage.setItem("waves_admin_token", "old-token");
    const fetchMock = vi.fn(async (url, init) => {
      if (url === "/api/admin/auth/refresh") {
        return { ok: true, status: 200, json: async () => ({ token: "new-token", user: { id: "t1", role: "admin" } }) };
      }
      if (init.headers.Authorization === "Bearer old-token") {
        return { ok: false, status: 401, clone: () => ({ json: async () => ({ code: "TOKEN_EXPIRED" }) }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const data = await adminFetch("/admin/dashboard/summary", { redirectOn401: false });
    expect(data).toEqual({ ok: true });
    expect(localStorage.getItem("waves_admin_token")).toBe("new-token");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not refresh on 401 TOKEN_REVOKED and preserves the error code", async () => {
    localStorage.setItem("waves_admin_token", "revoked-token");
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      clone: () => ({ json: async () => ({ code: "TOKEN_REVOKED" }) }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/admin/dashboard/summary", { redirectOn401: false }))
      .rejects.toMatchObject({ status: 401, code: "TOKEN_REVOKED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves the session and does not redirect when refresh fails transiently (503/429)", async () => {
    const location = { pathname: "/admin/dashboard", search: "", hash: "", href: "" };
    vi.stubGlobal("window", { location });
    localStorage.setItem("waves_admin_token", "expired-token");
    const fetchMock = vi.fn(async (url) => {
      if (url === "/api/admin/auth/refresh") return { ok: false, status: 503 };
      return { ok: false, status: 401, clone: () => ({ json: async () => ({ code: "TOKEN_EXPIRED" }) }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(adminFetch("/admin/dashboard/summary"))
      .rejects.toMatchObject({ status: 503, transient: true });
    expect(localStorage.getItem("waves_admin_token")).toBe("expired-token");
    expect(location.href).toBe("");
  });
});
