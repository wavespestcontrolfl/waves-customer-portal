// @vitest-environment jsdom
// 10-29 Ads screen audit #3 and #4: a failed read or a refused action shows as
// a failure (never as empty data or "0 bridge updates applied"), and an empty
// Services period keeps the period buttons.
// 12-24 admin audit: a failed read offers Retry; Call matching reads the queue
// again after Apply, reports writes that failed, and applies once per tap.
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import AdsPage from "./AdsPage";

beforeEach(_resetAdminReadCacheForTests);

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));
vi.mock("./PPCDashboardPage", () => ({ default: () => <div>Existing PPC dashboard</div> }));

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const PREVIEW = {
  configured: true,
  summary: { googleCalls: 3, ready: 2, alreadyBridged: 1, crmMainLineCalls: 4 },
  matches: [],
};

let routes;
beforeEach(() => {
  routes = {};
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, opts = {}) => {
      const key = `${opts.method || "GET"} ${url.replace(/^\/api/, "")}`;
      const route = routes[key];
      if (!route) throw new Error(`Unexpected fixture request: ${key}`);
      return route();
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = (tab) =>
  render(
    <MemoryRouter initialEntries={[`/admin/ppc?tab=${tab}`]}>
      <AdsPage />
    </MemoryRouter>,
  );

it("Call bridge: a refused apply shows the server's reason and keeps the preview", async () => {
  routes["GET /admin/ads/call-bridge?period=30d"] = () => json(PREVIEW);
  routes["POST /admin/ads/call-bridge/apply"] = () =>
    json({ error: "Call bridge is currently running. Try again shortly." }, 409);
  open("call-bridge");

  fireEvent.click(await screen.findByRole("button", { name: "Apply matches" }));

  expect(
    await screen.findByText("Bridge apply did not run: Call bridge is currently running. Try again shortly."),
  ).toBeInTheDocument();
  expect(screen.queryByText(/bridge updates? applied/)).not.toBeInTheDocument();
  // The loaded preview is still on screen: 2 ready matches, 3 Google calls.
  expect(screen.getByText("Ready matches").parentElement).toHaveTextContent("2");
  expect(screen.getByText("Google calls").parentElement).toHaveTextContent("3");
});

it("Call bridge: a failed preview leaves nothing to apply, shows no zero counts, and retries", async () => {
  let fail = true;
  routes["GET /admin/ads/call-bridge?period=30d"] = () =>
    fail ? json({ error: "Bridge scan failed" }, 500) : json(PREVIEW);
  open("call-bridge");

  expect(await screen.findByRole("alert")).toHaveTextContent("Bridge preview did not load: Bridge scan failed");
  expect(screen.getByRole("button", { name: "Record rescan" })).toBeDisabled();
  // Nothing is known, so no counts, no queue and no phone number are shown.
  expect(screen.queryByText("Google calls")).not.toBeInTheDocument();
  expect(screen.queryByText("Bridge queue")).not.toBeInTheDocument();
  expect(screen.queryByText(/Main call asset/)).not.toBeInTheDocument();

  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Google calls")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("Call bridge: a failed Google call report is an error, never a quiet period", async () => {
  let scanFailed = true;
  routes["GET /admin/ads/call-bridge?period=30d"] = () =>
    json({
      ...PREVIEW,
      scanFailed,
      summary: scanFailed ? { googleCalls: 0, ready: 0, alreadyBridged: 0, crmMainLineCalls: 4 } : PREVIEW.summary,
      recentMainLineCalls: [{ id: "call-1", fromPhone: "(941) 555-0101", durationSeconds: 65, source: null }],
    });
  open("call-bridge");

  expect(await screen.findByRole("alert")).toHaveTextContent("Google's call report did not load");
  expect(screen.queryByText("Google calls")).not.toBeInTheDocument();
  expect(screen.queryByText(/No Google Ads call rows/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Record rescan" })).toBeDisabled();
  // Calls from our own records did load, so they stay.
  expect(screen.getByText("(941) 555-0101")).toBeInTheDocument();

  scanFailed = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Google calls")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("Call bridge: after Apply the queue is read again, so applied rows stop saying Ready", async () => {
  const READY = {
    status: "ready", confidence: 96,
    googleCall: { resourceName: "calls/1", startLabel: "Dec 22, 10:14 AM" },
    callLog: { id: "call-1" },
  };
  let applied = false;
  routes["GET /admin/ads/call-bridge?period=30d"] = () =>
    json(applied
      ? { ...PREVIEW, summary: { ...PREVIEW.summary, ready: 0, alreadyBridged: 3 }, matches: [{ ...READY, status: "already_bridged" }] }
      : { ...PREVIEW, matches: [READY] });
  // The server answers with the preview it took before it wrote anything.
  routes["POST /admin/ads/call-bridge/apply"] = () => {
    applied = true;
    return json({ ...PREVIEW, matches: [READY], appliedCount: 2, skipped: [] });
  };
  open("call-bridge");

  expect(await screen.findByText("Ready · 96%")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Apply matches" }));

  await waitFor(() => expect(screen.getByText("Ready matches").parentElement).toHaveTextContent("0"));
  expect(screen.getByText("2 bridge updates applied")).toBeInTheDocument();
  expect(screen.queryByText("Ready · 96%")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Record rescan" })).toBeEnabled();
});

it("Call bridge: writes the server could not save are reported", async () => {
  routes["GET /admin/ads/call-bridge?period=30d"] = () => json(PREVIEW);
  routes["POST /admin/ads/call-bridge/apply"] = () =>
    json({
      ...PREVIEW,
      appliedCount: 1,
      skipped: [{ skipReason: "write_failed" }, { skipReason: "lead_retry_failed" }, { skipReason: "already_bridged" }],
    });
  open("call-bridge");

  fireEvent.click(await screen.findByRole("button", { name: "Apply matches" }));

  expect(await screen.findByText("1 bridge update applied. 2 could not be saved.")).toBeInTheDocument();
});

it("Call bridge: a double tap applies once, and the period stays locked until Apply ends", async () => {
  let release;
  routes["GET /admin/ads/call-bridge?period=30d"] = () => json(PREVIEW);
  routes["POST /admin/ads/call-bridge/apply"] = () =>
    new Promise((resolve) => {
      release = () => resolve(json({ ...PREVIEW, appliedCount: 2 }));
    });
  const posts = () => fetch.mock.calls.filter(([, opts]) => opts?.method === "POST");
  open("call-bridge");

  const apply = await screen.findByRole("button", { name: "Apply matches" });
  // Two taps in one tick: the second lands before the button re-renders as disabled.
  act(() => {
    apply.click();
    apply.click();
  });

  expect(posts()).toHaveLength(1);
  expect(screen.getByRole("button", { name: "7 days" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Preview" })).toBeDisabled();

  release();
  await waitFor(() => expect(screen.getByRole("button", { name: "7 days" })).toBeEnabled());
  expect(posts()).toHaveLength(1);
});

it("Services: an empty period keeps the period buttons, so another period can be picked", async () => {
  routes["GET /admin/ads/service-lines?period=30d"] = () => json({ totalLeads: 0, byBucket: [] });
  routes["GET /admin/ads/service-lines?period=90d"] = () =>
    json({
      totalLeads: 1,
      byBucket: [],
      bySpecificService: [],
    });
  open("service-lines");

  expect(await screen.findByText(/No leads in this period/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "90 days" }));

  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith("/api/admin/ads/service-lines?period=90d", expect.anything()),
  );
  await waitFor(() =>
    expect(screen.queryByText("Loading service-line data...")).not.toBeInTheDocument(),
  );
  expect(screen.getByRole("button", { name: "90 days" })).toBeInTheDocument();
  expect(screen.queryByText(/No leads in this period/)).not.toBeInTheDocument();
});

it("Services: a slower answer for an older period never replaces the newer period's data", async () => {
  let release7;
  routes["GET /admin/ads/service-lines?period=30d"] = () => json({ totalLeads: 0, byBucket: [] });
  routes["GET /admin/ads/service-lines?period=7d"] = () =>
    new Promise((resolve) => {
      release7 = () => resolve(json({ error: "Old period failed" }, 500));
    });
  routes["GET /admin/ads/service-lines?period=90d"] = () => json({ totalLeads: 0, byBucket: [] });
  open("service-lines");

  await screen.findByText(/No leads in this period/);
  fireEvent.click(screen.getByRole("button", { name: "7 days" }));
  fireEvent.click(screen.getByRole("button", { name: "90 days" }));
  expect(await screen.findByText(/No leads in this period/)).toBeInTheDocument();

  release7();
  await new Promise((r) => setTimeout(r, 0));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText(/No leads in this period/)).toBeInTheDocument();
});

it("Services: a failed read says so, keeps the period buttons, and retries", async () => {
  let fail = true;
  routes["GET /admin/ads/service-lines?period=30d"] = () =>
    fail ? json({ error: "Service unavailable" }, 503) : json({ totalLeads: 0, byBucket: [] });
  open("service-lines");

  expect(await screen.findByRole("alert")).toHaveTextContent("Service-line data did not load: Service unavailable");
  expect(screen.getByRole("button", { name: "7 days" })).toBeInTheDocument();
  expect(screen.queryByText(/No leads in this period/)).not.toBeInTheDocument();

  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/No leads in this period/)).toBeInTheDocument();
});
