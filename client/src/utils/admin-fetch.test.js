// @vitest-environment jsdom
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { _resetRefreshSessionState } from "../lib/adminAuth";
import { _clearInFlightAdminGets, adminFetch } from "./admin-fetch";

afterEach(() => {
  _clearInFlightAdminGets();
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

describe("gzip request bodies", () => {
  const okResponse = { status: 200, ok: true, json: async () => ({ ok: true }) };
  const refused = (status) => ({ status, ok: false, headers: new Headers(), clone: () => ({ json: async () => ({ error: "refused" }) }) });
  const photos = JSON.stringify({ photos: [{ data: randomBytes(300000).toString("base64") }] });
  const send = () => adminFetch("/admin/lawn-assessment/assess", { method: "POST", body: photos });
  const stubFetch = (...responses) => {
    const fetchMock = vi.fn();
    responses.forEach((response) => fetchMock.mockResolvedValueOnce(response));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("sends the same JSON about a quarter smaller, still signed in", async () => {
    localStorage.setItem("waves_admin_token", "token-1");
    const fetchMock = stubFetch(okResponse);
    await send();
    const { headers, body } = fetchMock.mock.calls[0][1];
    expect(headers).toMatchObject({ "Content-Encoding": "gzip", "Content-Type": "application/json", Authorization: "Bearer token-1" });
    expect(body.byteLength).toBeLessThan(photos.length * 0.8);
    expect(gunzipSync(new Uint8Array(body)).toString()).toBe(photos);
  });

  it.each([400, 415])("sends it plain once when the packed body is refused (%i)", async (status) => {
    const fetchMock = stubFetch(refused(status), okResponse);
    await expect(send()).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].body).toBe(photos);
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty("Content-Encoding");
  });

  it.each([404, 500, 524])("never sends twice on any other failure (%i), so the photos are read once", async (status) => {
    const fetchMock = stubFetch(refused(status), okResponse);
    await expect(send()).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves every other write plain", async () => {
    const fetchMock = stubFetch(okResponse);
    await adminFetch("/admin/other", { method: "POST", body: photos });
    expect(fetchMock.mock.calls[0][1].body).toBe(photos);
  });

  it("sends it plain when the browser cannot pack it", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    const fetchMock = stubFetch(okResponse);
    await send();
    expect(fetchMock.mock.calls[0][1].body).toBe(photos);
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
      .rejects.toMatchObject({ status: 524, message: "The server had a problem. This may have gone through, so check first." });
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

describe("resend after a rate limit", () => {
  const signIn = (technicianId, exp = 4102444800) => (
    ["h", btoa(JSON.stringify({ type: "access", technicianId, role: "admin", tokenVersion: 1, exp })), "s"].join(".")
  );
  const sendThenSignIn = async (nextToken, options) => {
    vi.useFakeTimers();
    try {
      localStorage.setItem("waves_admin_token", signIn("tech-1"));
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers({ "Retry-After": "1" }) })
        .mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
      vi.stubGlobal("fetch", fetchMock);
      const answer = adminFetch("/admin/example", options).catch((error) => error);
      await vi.advanceTimersByTimeAsync(100);
      localStorage.setItem("waves_admin_token", nextToken);
      await vi.advanceTimersByTimeAsync(2000);
      return { answer: await answer, sent: fetchMock.mock.calls.map(([, init]) => init.headers.Authorization) };
    } finally {
      vi.useRealTimers();
    }
  };
  const write = { method: "POST", body: "{}" };

  it.each([
    ["another staff member signs in", signIn("tech-2")],
    ["the staff member signs out", ""],
  ])("does not resend a write when %s during the wait", async (_, nextToken) => {
    const { answer, sent } = await sendThenSignIn(nextToken, write);
    expect(sent).toEqual([`Bearer ${signIn("tech-1")}`]);
    expect(answer).toMatchObject({ status: 429, code: "RATE_LIMITED" });
  });

  it.each([
    ["a write from an unchanged sign-in", signIn("tech-1"), write],
    ["a write whose session was renewed for the same staff member", signIn("tech-1", 4102448400), write],
    ["a read, whoever is signed in now", signIn("tech-2"), undefined],
  ])("still resends %s once", async (_, nextToken, options) => {
    const { answer, sent } = await sendThenSignIn(nextToken, options);
    expect(sent).toEqual([`Bearer ${signIn("tech-1")}`, `Bearer ${nextToken}`]);
    expect(answer).toEqual({ ok: true });
  });
});

describe("concurrent in-flight GET dedup", () => {
  it("coalesces concurrent opt-in identical GETs into one fetch and returns independent clones", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolveFetch = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({ items: [{ id: 1, label: "orig" }] }),
      });
    }));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = adminFetch("/admin/schedule?date=2026-12-18", { dedup: true });
    const p2 = adminFetch("/admin/schedule?date=2026-12-18", { dedup: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    r1.items[0].label = "mutated";
    expect(r2.items[0].label).toBe("orig");

    // Settled responses are never cached — next call issues a fresh fetch.
    const p3 = adminFetch("/admin/schedule?date=2026-12-18", { dedup: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolveFetch();
    await p3;
  });

  it("leaves GET deduplication off by default so explicit refreshes always hit the server", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolvers.push(resolve); }));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = adminFetch("/admin/schedule?date=2026-12-18");
    const p2 = adminFetch("/admin/schedule?date=2026-12-18");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvers[0]({ ok: true, status: 200, json: async () => ({ v: 1 }) });
    resolvers[1]({ ok: true, status: 200, json: async () => ({ v: 2 }) });
    await expect(p1).resolves.toEqual({ v: 1 });
    await expect(p2).resolves.toEqual({ v: 2 });
  });

  it("clears in-flight GETs immediately when a non-GET mutation starts", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    vi.stubGlobal("fetch", fetchMock);

    const getBefore = adminFetch("/admin/messages/unread-count", { dedup: true });
    const postMutation = adminFetch("/admin/messages/mark-read", { method: "POST", body: JSON.stringify({ id: "m1" }) });
    const getAfter = adminFetch("/admin/messages/unread-count", { dedup: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    resolvers[0]({ ok: true, status: 200, json: async () => ({ count: 3 }) });
    resolvers[1]({ ok: true, status: 200, json: async () => ({ ok: true }) });
    resolvers[2]({ ok: true, status: 200, json: async () => ({ count: 2 }) });

    await expect(getBefore).resolves.toEqual({ count: 3 });
    await expect(postMutation).resolves.toEqual({ ok: true });
    await expect(getAfter).resolves.toEqual({ count: 2 });
  });

  it("never lets a post-mutation refresh join a GET that started mid-mutation", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    vi.stubGlobal("fetch", fetchMock);

    const postMutation = adminFetch("/admin/messages/mark-read", { method: "POST", body: JSON.stringify({ id: "m1" }) });
    const midWriteGet = adminFetch("/admin/communications/unread-count", { dedup: true });
    resolvers[0]({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await postMutation;

    // Even while midWriteGet is still pending, a refresh after POST must fire a fresh request.
    const postWriteRefresh = adminFetch("/admin/communications/unread-count", { dedup: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    resolvers[1]({ ok: true, status: 200, json: async () => ({ conversations: 3 }) });
    resolvers[2]({ ok: true, status: 200, json: async () => ({ conversations: 0 }) });
    await expect(midWriteGet).resolves.toEqual({ conversations: 3 });
    await expect(postWriteRefresh).resolves.toEqual({ conversations: 0 });
  });

  it("invalidates pending adminFetch GETs when an alternative wrapper writes through portalVersion-watched fetch", async () => {
    const { installPortalVersionWatch } = await import("../lib/portalVersion");
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const baseFetch = vi.fn(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    vi.stubGlobal("fetch", baseFetch);
    const uninstall = installPortalVersionWatch({ target: globalThis });

    try {
      const preWritePoll = adminFetch("/admin/communications/unread-count", { dedup: true });
      // Simulates CommunicationsPageV2 calling global fetch directly to mark read.
      const rawWrite = fetch("/api/admin/communications/messages/read", { method: "POST" });
      const midWritePoll = adminFetch("/admin/communications/unread-count", { dedup: true });

      resolvers[1]({ ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) });
      await rawWrite;

      const postWriteRefresh = adminFetch("/admin/communications/unread-count", { dedup: true });
      expect(baseFetch).toHaveBeenCalledTimes(4);

      resolvers[0]({ ok: true, status: 200, headers: new Headers(), json: async () => ({ conversations: 4 }) });
      resolvers[2]({ ok: true, status: 200, headers: new Headers(), json: async () => ({ conversations: 4 }) });
      resolvers[3]({ ok: true, status: 200, headers: new Headers(), json: async () => ({ conversations: 1 }) });

      await expect(preWritePoll).resolves.toEqual({ conversations: 4 });
      await expect(midWritePoll).resolves.toEqual({ conversations: 4 });
      await expect(postWriteRefresh).resolves.toEqual({ conversations: 1 });
    } finally {
      uninstall();
    }
  });

  it("clears pending GETs when notifyUnreadChanged fires from another fetch wrapper", async () => {
    const { notifyUnreadChanged } = await import("../hooks/useUnreadConversations");
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    vi.stubGlobal("fetch", fetchMock);

    const pendingPoll = adminFetch("/admin/communications/unread-count", { dedup: true });
    notifyUnreadChanged();
    const freshAfterNotify = adminFetch("/admin/communications/unread-count", { dedup: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolvers[0]({ ok: true, status: 200, json: async () => ({ conversations: 2 }) });
    resolvers[1]({ ok: true, status: 200, json: async () => ({ conversations: 0 }) });
    await expect(pendingPoll).resolves.toEqual({ conversations: 2 });
    await expect(freshAfterNotify).resolves.toEqual({ conversations: 0 });
  });

  it("clears pending GETs when a service worker push or foreground visibility event fires", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => {
      resolvers.push(resolve);
    }));
    vi.stubGlobal("fetch", fetchMock);

    const pendingPoll = adminFetch("/admin/communications/unread-count", { dedup: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    const afterVisible = adminFetch("/admin/communications/unread-count", { dedup: true });

    window.dispatchEvent(new Event("waves:native-notification"));
    const afterNativePush = adminFetch("/admin/communications/unread-count", { dedup: true });

    const worker = new EventTarget();
    const hadSw = Object.prototype.hasOwnProperty.call(navigator, "serviceWorker");
    const prevSw = navigator.serviceWorker;
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    let afterSwPush;
    try {
      const beforeSwPush = adminFetch("/admin/communications/unread-count", { dedup: true });
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "waves:push-received" } }));
      afterSwPush = adminFetch("/admin/communications/unread-count", { dedup: true });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      resolvers[0]({ ok: true, status: 200, json: async () => ({ conversations: 0 }) });
      resolvers[1]({ ok: true, status: 200, json: async () => ({ conversations: 1 }) });
      resolvers[2]({ ok: true, status: 200, json: async () => ({ conversations: 2 }) });
      resolvers[3]({ ok: true, status: 200, json: async () => ({ conversations: 3 }) });
      await expect(beforeSwPush).resolves.toEqual({ conversations: 2 });
      await expect(afterSwPush).resolves.toEqual({ conversations: 3 });
    } finally {
      if (hadSw) Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: prevSw });
      else delete navigator.serviceWorker;
    }

    await expect(pendingPoll).resolves.toEqual({ conversations: 0 });
    await expect(afterVisible).resolves.toEqual({ conversations: 1 });
    await expect(afterNativePush).resolves.toEqual({ conversations: 2 });
  });

  it("bounds deduplication so a stalled GET does not suppress later polls", async () => {
    localStorage.setItem("waves_admin_token", "tok-1");
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolvers.push(resolve); }));
    vi.stubGlobal("fetch", fetchMock);
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1000);
      const stalled = adminFetch("/admin/communications/unread-count", { dedup: true });
      nowSpy.mockReturnValue(7000);
      const recovered = adminFetch("/admin/communications/unread-count", { dedup: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      resolvers[0]({ ok: true, status: 200, json: async () => ({ conversations: 5 }) });
      resolvers[1]({ ok: true, status: 200, json: async () => ({ conversations: 1 }) });
      await expect(stalled).resolves.toEqual({ conversations: 5 });
      await expect(recovered).resolves.toEqual({ conversations: 1 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("isolates by token, redirectOn401, signal, headers, and dedup:false", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);

    localStorage.setItem("waves_admin_token", "tok-a");
    const pA = adminFetch("/admin/ping", { dedup: true });
    localStorage.setItem("waves_admin_token", "tok-b");
    const pB = adminFetch("/admin/ping", { dedup: true });
    const pNoRedirect = adminFetch("/admin/ping", { dedup: true, redirectOn401: false });
    const pSignal = adminFetch("/admin/ping", { dedup: true, signal: new AbortController().signal });
    const pNoDedup = adminFetch("/admin/ping", { dedup: false });
    await Promise.all([pA, pB, pNoRedirect, pSignal, pNoDedup]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
