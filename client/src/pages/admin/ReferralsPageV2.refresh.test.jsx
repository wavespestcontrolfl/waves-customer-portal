// @vitest-environment jsdom
// An action on the Referrals page reads the lists again in place: the tab, its search and the answer to the
// tap all stay on screen. The tab itself lives in the URL.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import ReferralsPageV2 from "./ReferralsPageV2";

const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const promoter = (n) => ({
  id: n, first_name: "Example", last_name: `Promoter ${n}`, customer_phone: "+19415550199", referral_code: `EX${n}`,
  referral_link: `https://example.test/r/EX${n}`, total_referrals_converted: 0, total_referrals_sent: 0,
});
const referral = { id: "r1", referee_name: "Pat Friend", referee_phone: "+19415550142", status: "pending", promoter_first: "Sam", promoter_last: "Promo", source: "admin" };

let calls; // every request, as "METHOD path?query"
let queueRows;
let statusAnswer; // what PATCH /:id/status answers; a function, so a test can hold it back
let settingsAnswer;
beforeEach(() => {
  _resetAdminReadCacheForTests();
  calls = [];
  queueRows = [referral];
  statusAnswer = () => response({ success: true });
  settingsAnswer = () => response({ settings: { program_active: true, base_url: "https://example.test" } });
  localStorage.setItem("waves_admin_token", "fixture-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const u = new URL(url, "http://x");
    const key = u.pathname.replace("/api/admin/referrals/", "");
    const method = opts.method || "GET";
    calls.push(`${method} ${key}${u.search}`);
    if (method === "PATCH") return statusAnswer();
    if (method === "PUT") return settingsAnswer();
    if (key === "stats") return response({ activePromoters: 1, totalReferrals: 1, convertedReferrals: 0, pendingReferrals: 1, totalRewardsDollars: 0, totalPaidOutCents: 0, pendingPayouts: 0, programROI: 0 });
    if (key === "promoters") return response({ promoters: [promoter(u.searchParams.get("search") ? 60 : 1)], hasMore: false });
    if (key === "queue") return response({ referrals: queueRows });
    if (key === "payouts") return response({ payouts: [] });
    if (key === "inbound") return response({ enabled: false, items: [] });
    if (key === "thank-you-notes") return response({ notes: [], total: 0 });
    if (key === "analytics") return response({ error: "down" }, 500); // Overview shows its retry row
    if (key === "settings") return response({ settings: { program_active: true, base_url: "https://example.test" } });
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

function Where() {
  const { search } = useLocation();
  return <><output data-testid="where">{search}</output><Link to="/admin/referrals?tab=settings">bell link</Link></>;
}
const renderPage = (link = "/admin/referrals") => render(<MemoryRouter initialEntries={[link]}><ReferralsPageV2 /><Where /></MemoryRouter>);
const count = (start) => calls.filter((c) => c.startsWith(start)).length;
const held = () => {
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  return { answer, release };
};

describe("Referrals page: the tab lives in the URL", () => {
  it("a section tap writes ?tab= and keeps the rest of the link", async () => {
    renderPage("/admin/referrals?from=bell");
    fireEvent.click(await screen.findByRole("button", { name: /^Queue \(/ }, { timeout: 15000 }));
    expect(screen.getByTestId("where")).toHaveTextContent("?from=bell&tab=queue");
    expect(await screen.findByText("Pat Friend")).toBeInTheDocument();
  }, 30000);

  it("a link to another tab opens it while the page is already open", async () => {
    renderPage("/admin/referrals?tab=queue");
    expect(await screen.findByText("Pat Friend", {}, { timeout: 15000 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "bell link" }));
    expect(await screen.findByLabelText("Program active")).toBeInTheDocument();
    expect(screen.queryByText("Pat Friend")).toBeNull();
  }, 30000);
});

describe("Referrals page: a row action reads the lists again in place", () => {
  it("keeps the page, the tab and the promoter search; sends one request for two taps", async () => {
    const patch = held();
    statusAnswer = () => patch.answer;
    renderPage("/admin/referrals?tab=promoters");
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search promoters" }, { timeout: 15000 }), { target: { value: "Promoter 60" } });
    await waitFor(() => expect(screen.getByText("Example Promoter 60")).toBeInTheDocument(), { timeout: 3000 });

    fireEvent.click(screen.getByRole("button", { name: /^Queue \(/ }));
    const contacted = await screen.findByRole("button", { name: "Contacted" });
    fireEvent.click(contacted);
    fireEvent.click(contacted);
    expect(count("PATCH r1/status")).toBe(1);
    // The row is busy, its other actions are off, and the page is still the page.
    expect(contacted).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Convert" })).toBeDisabled();
    expect(screen.queryByText("Loading referral program...")).toBeNull();

    queueRows = [{ ...referral, status: "contacted" }];
    await act(async () => { patch.release(response({ success: true })); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Contacted" })).toBeNull());
    expect(count("GET queue")).toBe(2);
    expect(screen.queryByText("Loading referral program...")).toBeNull();
    expect(screen.getByRole("button", { name: "Convert" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Promoters" }));
    expect(screen.getByRole("searchbox", { name: "Search promoters" })).toHaveValue("Promoter 60");
    expect(await screen.findByText("Example Promoter 60")).toBeInTheDocument();
    expect(count("GET promoters?status=all&search=Promoter+60")).toBe(2);
  }, 30000);

  it("a refused change shows in its row and stays there", async () => {
    statusAnswer = () => response({ error: "This referral was already rewarded" }, 409);
    renderPage("/admin/referrals?tab=queue");
    fireEvent.click(await screen.findByRole("button", { name: "Contacted" }, { timeout: 15000 }));
    const problem = await screen.findByText("This referral was already rewarded");
    expect(problem.parentElement).toHaveAttribute("role", "alert");
    expect(within(problem.closest("div.border-b")).getByText("Pat Friend")).toBeInTheDocument();
    // The old page-top message vanished after three seconds; this one waits for the next try.
    await new Promise((r) => setTimeout(r, 3200));
    expect(screen.getByText("This referral was already rewarded")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Contacted" })).toBeEnabled();
    expect(count("GET queue")).toBe(1);
  }, 30000);
});

describe("Referrals page: a problem stays until the next try", () => {
  it("a refused settings save is shown as a problem above the Save button, with the edit kept", async () => {
    settingsAnswer = () => response({ error: "base_url must be text" }, 400);
    renderPage("/admin/referrals?tab=settings");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }, { timeout: 15000 }));
    fireEvent.change(screen.getByLabelText("Referral link starts with"), { target: { value: "https://example.test/new" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByText("base_url must be text")).parentElement).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText("Referral link starts with")).toHaveValue("https://example.test/new");
    fireEvent.click(screen.getByRole("button", { name: /^Queue \(/ }));
    expect(screen.queryByText("base_url must be text")).toBeNull();
  }, 30000);
});
