// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiSurface } from "../../ui";
import { INTEGRATION_CATEGORIES, buildHubItems, filterHubItems, normalizeCategoryKey } from "./integrationsHubCatalog";
import IntegrationsHubTab from "./IntegrationsHubTab";
import { _resetAdminReadCacheForTests } from "../../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

vi.mock("../../../hooks/useIsMobile", () => ({ default: () => false }));

function jsonResp(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

const SAMPLE_INTEGRATIONS = [
  {
    id: "twilio",
    category: "Messaging",
    name: "Twilio",
    description: "SMS, OTP login, voice calls",
    health: { status: "connected", label: "Connected", reason: "OK", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [{ key: "twilioSms", label: "SMS", enabled: true }],
    env: [{ key: "TWILIO_AUTH_TOKEN", present: true, required: true }],
  },
  {
    id: "meta_ads",
    category: "Advertising",
    name: "Meta Ads (ingestion)",
    description: "Campaign ingestion",
    health: { status: "connected", label: "Connected", reason: "OK", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "META_ADS_ACCESS_TOKEN", present: true, required: true }],
  },
  {
    id: "meta_capi",
    category: "Advertising",
    name: "Meta Conversions API",
    description: "Server-side conversions",
    health: { status: "connected", label: "Connected", reason: "OK", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "META_CAPI_ACCESS_TOKEN", present: true, required: true }],
  },
  {
    id: "meta_audiences",
    category: "Advertising",
    name: "Meta Custom Audiences",
    description: "Audience uploads",
    health: { status: "connected", label: "Connected", reason: "OK", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "META_AUDIENCES_ACCESS_TOKEN", present: true, required: true }],
  },
  {
    id: "google_business_profile",
    category: "Social & Listings",
    name: "Google Business Profile",
    description: "4 locations",
    health: { status: "connected", label: "Connected", reason: "4/4", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "GBP_CLIENT_ID_LWR", present: true, required: true }],
  },
  {
    id: "linkedin",
    category: "Social & Listings",
    name: "LinkedIn",
    description: "Company page",
    health: { status: "connected", label: "Connected", reason: "OK", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "LINKEDIN_CLIENT_ID", present: true, required: true }],
  },
  {
    id: "facebook",
    category: "Social & Listings",
    name: "Facebook",
    description: "Posts",
    health: { status: "expired", label: "Expired", reason: "Facebook signed us out.", lastCheckedAt: "2026-12-21T01:00:00.000Z", children: [] },
    gates: [],
    env: [{ key: "FACEBOOK_ACCESS_TOKEN", present: true, required: true }],
  },
];

let overrides;

function mountHub(props = {}) {
  return render(
    <UiSurface density="comfortable">
      <IntegrationsHubTab {...props} />
    </UiSurface>,
  );
}

beforeEach(() => {
  overrides = {};
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token", removeItem: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = String(url).replace(/^\/api/, "");
    if (overrides[path]) {
      const custom = overrides[path](options);
      if (custom) return custom;
    }
    if (path === "/admin/integrations/health") return jsonResp({ integrations: SAMPLE_INTEGRATIONS });
    if (path === "/admin/gbp/locations") {
      return jsonResp({
        locations: [
          { id: "lwr", name: "Lakewood Ranch", hasCredentials: true },
          { id: "parrish", name: "Parrish", hasCredentials: true },
          { id: "sarasota", name: "Sarasota", hasCredentials: true },
          { id: "venice", name: "Venice", hasCredentials: true },
        ],
      });
    }
    if (path === "/admin/settings/linkedin/status") {
      return jsonResp({
        configured: true,
        connected: true,
        orgVerified: true,
        hasRefreshToken: true,
        tokenExpiresAt: "2026-12-01T03:00:00.000Z",
      });
    }
    if (path === "/admin/token-health/check" && options.method === "POST") {
      return jsonResp({ ok: true });
    }
    return jsonResp({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("expiration on the card", () => {
  const build = (id, linkedinStatus) => buildHubItems({
    integrations: [{ id, name: id, category: "Social & Listings", health: { status: "connected", lastCheckedAt: new Date().toISOString(), expiresAt: "2027-08-10T12:00:00Z", children: [] }, gates: [], env: [] }],
    linkedinStatus,
  }).find((item) => item.id === id).footerText;
  const signedIn = { configured: true, connected: true, tokenExpiresAt: "2027-02-24T12:00:00Z" };

  it("shows the day for a key someone has to renew, and not for one that renews itself", () => {
    expect(build("apple_wallet")).toMatch(/^Checked .+ · Expires 8\/10\/2027$/);
    expect(build("linkedin", signedIn)).toBe("Expires 2/24/2027");
    expect(build("linkedin", { ...signedIn, hasRefreshToken: true })).toBe("Sign-in renews itself");
    expect(build("bouncie")).not.toMatch(/Expires/);
    expect(build("google_business_profile")).not.toMatch(/Expires/);
  });
});

describe("integration tabs", () => {
  it("keeps six tabs, and links saved with an old category open the tab that holds it", () => {
    expect(INTEGRATION_CATEGORIES.map((c) => c.label)).toEqual(["All", "Attention", "Messaging", "Marketing", "Operations", "Systems"]);
    for (const [old, tab] of [["ads", "marketing"], ["social", "marketing"], ["mobile", "messaging"], ["payments", "operations"], ["fleet", "operations"], ["ai", "systems"], ["data", "systems"], ["infra", "systems"], ["nope", "all"]]) {
      expect(normalizeCategoryKey(old)).toBe(tab);
    }
  });

  it("puts every integration in exactly one of the four group tabs", () => {
    const items = ["Messaging", "Mobile & Push", "Advertising", "Social & Listings", "Payments & Billing", "Fleet", "AI Providers", "Data & Research", "Infrastructure"]
      .map((category, i) => ({ id: `synthetic-${i}`, name: `Synthetic ${i}`, category, health: { status: "connected" }, gates: [], env: [] }));
    const all = buildHubItems({ integrations: items });
    const grouped = ["messaging", "marketing", "operations", "systems"].flatMap((tab) => filterHubItems(all, tab, ""));
    expect(grouped.map((i) => i.id).sort()).toEqual(all.map((i) => i.id).sort());
  });

  it("claims on or off only for a real gate", async () => {
    mountHub();
    fireEvent.click(await screen.findByText("LinkedIn"));
    const dialog = screen.getByRole("dialog", { name: "LinkedIn details" });
    expect(within(dialog).getByText("Used for")).toBeInTheDocument();
    expect(within(dialog).queryByText("What is on")).not.toBeInTheDocument();
  });
});

describe("IntegrationsHubTab", () => {
  it("merges the 3 Meta entries into one card, moves broken cards first, and filters by category + search", async () => {
    mountHub();

    expect(await screen.findByText("Meta Ads")).toBeInTheDocument();
    expect(screen.getByText("3 of 3 checks")).toBeInTheDocument();
    expect(screen.getByText("4 of 4 offices")).toBeInTheDocument();
    expect(screen.getByText("Sign-in renews itself")).toBeInTheDocument();
    expect(screen.getByText("4 connected. 1 needs attention.")).toBeInTheDocument();

    // Broken card sorts to the top.
    const cardButtons = screen.getAllByRole("button").filter((btn) => btn.className.includes("waves-integration-card"));
    expect(cardButtons[0]).toHaveTextContent("Facebook");
    expect(cardButtons[0]).toHaveTextContent("Facebook signed us out.");

    // Category filter: Attention shows only Facebook.
    fireEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(screen.getByText("Facebook")).toBeInTheDocument();
    expect(screen.queryByText("Twilio")).not.toBeInTheDocument();

    // Search finds by env key name even when key names are hidden on the card.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    const search = screen.getByRole("searchbox", { name: "Search integrations" });
    expect(search).toHaveAttribute("placeholder", "Search");
    fireEvent.change(search, { target: { value: "TWILIO_AUTH_TOKEN" } });
    expect(screen.getByText("Twilio")).toBeInTheDocument();
    expect(screen.queryByText("Meta Ads")).not.toBeInTheDocument();

    // Empty search state offers Clear search.
    fireEvent.change(search, { target: { value: "does-not-exist" } });
    expect(screen.getByText("No integrations match your search.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByText("Meta Ads")).toBeInTheDocument();
  });

  it("opens detail sheet with per-office GBP Reconnect, LinkedIn refresh copy + Eastern expiry, and Technical details", async () => {
    const loc = { pathname: "/admin/settings", search: "?tab=integrations", hash: "", href: "http://localhost/admin/settings?tab=integrations" };
    vi.stubGlobal("location", loc);
    overrides["/admin/settings/google/auth-url?location=lwr"] = () => jsonResp({ url: "https://accounts.google.example/consent" });
    overrides["/admin/settings/linkedin/auth-url"] = () => jsonResp({ url: "https://linkedin.example/consent" });

    mountHub();
    fireEvent.click(await screen.findByText("Google Business Profile"));
    const dialog = screen.getByRole("dialog", { name: "Google Business Profile details" });
    expect(within(dialog).getByText("Lakewood Ranch")).toBeInTheDocument();
    expect(within(dialog).getByText("Venice")).toBeInTheDocument();

    const reconnectButtons = within(dialog).getAllByRole("button", { name: "Reconnect" });
    expect(reconnectButtons).toHaveLength(4);
    fireEvent.click(reconnectButtons[0]);
    await waitFor(() => expect(loc.href).toBe("https://accounts.google.example/consent"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // LinkedIn sheet shows refresh copy, Eastern date under Technical details, and env key.
    fireEvent.click(screen.getByText("LinkedIn"));
    const liDialog = screen.getByRole("dialog", { name: "LinkedIn details" });
    expect(within(liDialog).getByText("Sign-in renews itself")).toBeInTheDocument();
    expect(within(liDialog).getByText("Current access token expires 11/30/2026.")).toBeInTheDocument();
    expect(within(liDialog).getByText(/Present · LINKEDIN_CLIENT_ID/)).toBeInTheDocument();

    fireEvent.click(within(liDialog).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(loc.href).toBe("https://linkedin.example/consent"));
  });

  it("runs Check all via /admin/token-health/check then /admin/kb/tokens/check and keeps cards visible if check fails", async () => {
    mountHub();
    expect(await screen.findByText("Twilio")).toBeInTheDocument();

    const postOrder = [];
    overrides["/admin/token-health/check"] = (opts) => {
      if (opts.method === "POST") postOrder.push("/admin/token-health/check");
      return jsonResp({ ok: true });
    };
    overrides["/admin/kb/tokens/check"] = (opts) => {
      if (opts.method === "POST") postOrder.push("/admin/kb/tokens/check");
      return jsonResp({ checked: 2, healthy: 2, failures: 0 });
    };
    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await waitFor(() => expect(postOrder).toEqual(["/admin/token-health/check", "/admin/kb/tokens/check"]));

    overrides["/admin/token-health/check"] = () => jsonResp({ error: "Upstream unavailable" }, 503);
    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    const alert = await screen.findByText("Failed to refresh checks: Upstream unavailable");
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByText("Twilio")).toBeInTheDocument();
  });

  it("surfaces GBP and LinkedIn load errors with retry and never says Not configured on failure", async () => {
    let fail = true;
    overrides["/admin/gbp/locations"] = () => (fail ? jsonResp({ error: "GBP read failed" }, 500) : undefined);
    overrides["/admin/settings/linkedin/status"] = () => (fail ? jsonResp({ error: "LinkedIn read failed" }, 500) : undefined);

    mountHub();
    expect(await screen.findByText("Could not load the Google Business Profile locations. GBP read failed")).toBeInTheDocument();
    expect(screen.getByText("Could not load the LinkedIn connection status. LinkedIn read failed")).toBeInTheDocument();
    expect(screen.queryByText(/Not configured/)).not.toBeInTheDocument();

    fail = false;
    screen.getAllByRole("button", { name: "Retry" }).forEach((btn) => fireEvent.click(btn));
    await waitFor(() => expect(screen.queryByText(/GBP read failed/)).not.toBeInTheDocument());
    expect(screen.queryByText(/LinkedIn read failed/)).not.toBeInTheDocument();
  });

  it("shows OAuth return banners and cleans OAuth query params before any sheet logic", async () => {
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.pushState({}, "", "/admin/settings?tab=integrations&gbpOAuth=error&linkedinOAuth=success");
    try {
      mountHub();
      expect(await screen.findByText(/Google Business Profile connection didn't complete/)).toBeInTheDocument();
      expect(screen.getByText(/LinkedIn connected\./)).toBeInTheDocument();
      expect(replaceSpy).toHaveBeenCalled();
      expect(window.location.search).toBe("?tab=integrations");
    } finally {
      replaceSpy.mockRestore();
      window.history.pushState({}, "", "/");
    }
  });

  it("preserves LinkedIn failed health verdict even when OAuth status reports a stored token", async () => {
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: SAMPLE_INTEGRATIONS.map((entry) => (
        entry.id === "linkedin"
          ? { ...entry, health: { ...entry.health, status: "expired", label: "Expired", reason: "LinkedIn refresh token rejected." } }
          : entry
      )),
    });

    mountHub();
    expect(await screen.findByText("LinkedIn refresh token rejected.")).toBeInTheDocument();
    expect(screen.queryByText("Sign-in renews itself")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(screen.getByText("LinkedIn")).toBeInTheDocument();

    fireEvent.click(screen.getByText("LinkedIn"));
    const dialog = screen.getByRole("dialog", { name: "LinkedIn details" });
    expect(within(dialog).getAllByText("LinkedIn refresh token rejected.").length).toBeGreaterThan(0);
    expect(within(dialog).getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
  });

  it("preserves GBP per-office child check failures, LinkedIn missing company ID, and surfaces Check errors inside the open sheet", async () => {
    overrides["/admin/gbp/locations"] = () => jsonResp({
      locations: [
        { id: "bradenton", name: "Lakewood Ranch", hasCredentials: true },
        { id: "parrish", name: "Parrish", hasCredentials: true },
      ],
    });
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: SAMPLE_INTEGRATIONS.map((entry) => {
        if (entry.id === "google_business_profile") {
          return {
            ...entry,
            health: {
              ...entry.health,
              status: "degraded",
              reason: "1 of 2 checks passed.",
              children: [
                { id: "gbp_lwr", label: "LWR", status: "expired", reason: "Refresh token revoked for LWR." },
                { id: "gbp_parrish", label: "Parrish", status: "connected", reason: null },
              ],
            },
          };
        }
        if (entry.id === "linkedin") {
          return {
            ...entry,
            health: { ...entry.health, status: "not_configured", reason: "Missing required config: LINKEDIN_COMPANY_ID." },
            env: [
              { key: "LINKEDIN_CLIENT_ID", present: true, required: true },
              { key: "LINKEDIN_COMPANY_ID", present: false, required: true },
            ],
          };
        }
        return entry;
      }),
    });
    overrides["/admin/token-health/check"] = () => jsonResp({ error: "Probe timeout" }, 503);

    mountHub();
    expect(await screen.findByText("Refresh token revoked for LWR.")).toBeInTheDocument();
    expect(screen.getByText("Missing required config: LINKEDIN_COMPANY_ID.")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Google Business Profile"));
    const dialog = screen.getByRole("dialog", { name: "Google Business Profile details" });
    // The office's own row names the problem, so the sheet does not say it again above the rows.
    expect(within(dialog).getAllByText("Refresh token revoked for LWR.")).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole("button", { name: "Check" }));
    expect(await within(dialog).findByText("Failed to refresh checks: Probe timeout")).toBeInTheDocument();
  });

  it("surfaces persisted non-registry tokens like GitHub and expiring-soon hints while hiding unconfigured Beehiiv", async () => {
    overrides["/admin/kb/tokens/status"] = () => jsonResp({
      tokens: [
        {
          id: 1,
          platform: "github",
          status: "expired",
          env_var_name: "GITHUB_TOKEN",
          last_error: "GitHub PAT expired (401).",
          last_verified_at: "2026-12-21T01:00:00.000Z",
          expires_at: "2026-12-20T05:00:00.000Z",
        },
        {
          id: 2,
          platform: "beehiiv",
          status: "not_configured",
          env_var_name: "BEEHIIV_API_KEY",
          last_error: "Missing: BEEHIIV_API_KEY",
        },
        {
          id: 3,
          platform: "twilio",
          status: "expiring-soon",
          env_var_name: "TWILIO_AUTH_TOKEN",
          expires_at: "2026-12-28T05:00:00.000Z",
        },
      ],
    });

    mountHub();
    expect(await screen.findByText("GitHub")).toBeInTheDocument();
    expect(screen.getByText("GitHub PAT expired (401).")).toBeInTheDocument();
    expect(screen.queryByText(/beehiiv/i)).not.toBeInTheDocument();
    expect(screen.getByText("Expiring soon")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(screen.getByText("GitHub")).toBeInTheDocument();
    expect(screen.getByText("Twilio")).toBeInTheDocument();

    fireEvent.click(screen.getByText("GitHub"));
    const dialog = screen.getByRole("dialog", { name: "GitHub details" });
    expect(within(dialog).getByText(/Present · GITHUB_TOKEN/)).toBeInTheDocument();
    expect(within(dialog).getByText("Current access token expires 12/20/2026.")).toBeInTheDocument();
  });

  it("preserves expiring-soon warnings for Facebook and LinkedIn even when integration-health maps expiring-soon to unknown", async () => {
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: SAMPLE_INTEGRATIONS.map((entry) => (
        entry.id === "facebook" || entry.id === "linkedin"
          ? { ...entry, health: { ...entry.health, status: "unknown", label: "Unknown", reason: "No credential check has run yet." } }
          : entry
      )),
    });
    overrides["/admin/kb/tokens/status"] = () => jsonResp({
      tokens: [
        { id: 10, platform: "facebook", status: "expiring-soon", expires_at: "2026-12-25T05:00:00.000Z" },
        { id: 11, platform: "linkedin", status: "expiring-soon", expires_at: "2026-12-26T05:00:00.000Z" },
      ],
    });

    mountHub();
    expect(await screen.findByText("Token expires 12/25/2026.")).toBeInTheDocument();
    expect(screen.getByText("Token expires 12/26/2026.")).toBeInTheDocument();
    expect(screen.queryByText("Sign-in renews itself")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(screen.getByText("Facebook")).toBeInTheDocument();
    expect(screen.getByText("LinkedIn")).toBeInTheDocument();
  });

  it("renders Step 2 cards (Google Ads, LSA last-sync-only, Bank feed, Gmail, YouTube, Search Console) and wires Gmail, Bouncie, and Banking actions", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: [
        ...SAMPLE_INTEGRATIONS,
        {
          id: "google_ads",
          category: "Advertising",
          name: "Google Ads",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, checkMode: "sync", children: [] },
          env: [{ key: "GOOGLE_ADS_CUSTOMER_ID", present: true, required: true }],
          gates: [],
        },
        {
          id: "google_lsa",
          category: "Advertising",
          name: "Google LSA",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, checkMode: "sync", children: [] },
          env: [{ key: "GOOGLE_LSA_CUSTOMER_ID", present: true, required: true }],
          gates: [],
        },
        {
          id: "plaid",
          category: "Payments & Billing",
          name: "Bank feed",
          health: {
            status: "connected",
            label: "Connected · 1/1",
            connectedChecks: 1,
            totalChecks: 1,
            lastCheckedAt: twoHoursAgo,
            checkMode: "sync",
            children: [{ id: "1", label: "Mercury", status: "connected", reason: null }],
          },
          env: [{ key: "PLAID_CLIENT_ID", present: true, required: true }],
          gates: [],
        },
        {
          id: "gmail",
          category: "Messaging",
          name: "Gmail",
          health: { status: "not_configured", label: "Not configured", reason: "Gmail is not connected yet.", lastCheckedAt: null, children: [] },
          env: [
            { key: "GMAIL_CLIENT_ID", present: true, required: true },
            { key: "GMAIL_CLIENT_SECRET", present: true, required: true },
            { key: "GMAIL_REDIRECT_URI", present: true, required: true },
          ],
          gates: [],
        },
        {
          id: "youtube",
          category: "Social & Listings",
          name: "YouTube",
          health: { status: "connected", label: "Connected", lastCheckedAt: null, children: [] },
          env: [{ key: "YOUTUBE_REFRESH_TOKEN", present: true, required: true }],
          gates: [{ key: "youtubeAutoPost", label: "YouTube auto-post", enabled: false }],
        },
        {
          id: "google_search_console",
          category: "Data & Research",
          name: "Search Console",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, checkMode: "sync", children: [] },
          env: [{ key: "GOOGLE_SERVICE_ACCOUNT_JSON", present: true, required: true }],
          gates: [],
        },
        {
          id: "bouncie",
          category: "Fleet",
          name: "Bouncie",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, children: [] },
          env: [{ key: "BOUNCIE_CLIENT_ID", present: true, required: true }],
          gates: [],
        },
      ],
    });
    overrides["/admin/email/oauth/auth-url"] = () => jsonResp({ error: "Simulated Gmail pause" }, 400);
    overrides["/bouncie/auth?format=json"] = () => jsonResp({ error: "Simulated Bouncie pause" }, 400);

    mountHub();
    expect(await screen.findByText("Google Ads")).toBeInTheDocument();
    expect(screen.getByText("Google LSA")).toBeInTheDocument();
    expect(screen.getByText("Bank feed")).toBeInTheDocument();
    expect(screen.getByText("1 bank active")).toBeInTheDocument();
    expect(screen.getByText("YouTube")).toBeInTheDocument();
    expect(screen.getByText("Search Console")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Google LSA"));
    const lsaDialog = screen.getByRole("dialog", { name: "Google LSA details" });
    expect(within(lsaDialog).getByText(/Last sync status only\. Google LSA has no live key check\./)).toBeInTheDocument();
    expect(within(lsaDialog).queryByRole("button", { name: "Check" })).not.toBeInTheDocument();
    fireEvent.click(within(lsaDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByText("Bank feed"));
    const bankDialog = screen.getByRole("dialog", { name: "Bank feed details" });
    const bankLink = within(bankDialog).getByRole("link", { name: "Open Banking" });
    expect(bankLink).toHaveAttribute("href", "/admin/tax?tab=bankimport");
    fireEvent.click(within(bankDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByText("Gmail"));
    const gmailDialog = screen.getByRole("dialog", { name: "Gmail details" });
    fireEvent.click(within(gmailDialog).getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === "/api/admin/email/oauth/auth-url")).toBe(true));
    fireEvent.click(within(gmailDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByText("Bouncie"));
    const bouncieDialog = screen.getByRole("dialog", { name: "Bouncie details" });
    fireEvent.click(within(bouncieDialog).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === "/api/bouncie/auth?format=json")).toBe(true));
  });

  it("renders Step 2B Infra & Mobile categories, Apple Wallet expiry, and syncOnly SAM.gov / Perplexity cards", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: [
        ...SAMPLE_INTEGRATIONS,
        {
          id: "railway",
          category: "Infrastructure",
          name: "Railway",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, children: [] },
          env: [{ key: "RAILWAY_TOKEN", present: true, required: false }],
          gates: [],
        },
        {
          id: "apple_wallet",
          category: "Mobile & Push",
          name: "Apple Wallet Pass",
          health: {
            status: "expiring_soon",
            label: "Expiring soon",
            reason: "Apple Wallet Pass certificate expires in 14 days.",
            lastCheckedAt: twoHoursAgo,
            expiresAt: "2027-01-04T05:00:00.000Z",
            children: [],
          },
          env: [{ key: "PASS_SIGNER_CERT_B64", present: true, required: true }],
          gates: [],
        },
        {
          id: "sam_gov",
          category: "Data & Research",
          name: "SAM.gov",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, checkMode: "sync", children: [] },
          env: [{ key: "SAM_GOV_API_KEY", present: true, required: true }],
          gates: [],
        },
        {
          id: "perplexity",
          category: "AI Providers",
          name: "Perplexity",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, checkMode: "sync", children: [] },
          env: [{ key: "PERPLEXITY_API_KEY", present: true, required: true }],
          gates: [],
        },
      ],
    });

    mountHub();
    expect(await screen.findByText("Railway")).toBeInTheDocument();
    expect(screen.getByText("Apple Wallet Pass")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Systems" }));
    expect(screen.getByText("Railway")).toBeInTheDocument();
    expect(screen.queryByText("Apple Wallet Pass")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    expect(screen.getByText("Apple Wallet Pass")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Apple Wallet Pass"));
    const walletDialog = screen.getByRole("dialog", { name: "Apple Wallet Pass details" });
    expect(within(walletDialog).getByText("Current access token expires 1/4/2027.")).toBeInTheDocument();
    fireEvent.click(within(walletDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByText("SAM.gov"));
    const samDialog = screen.getByRole("dialog", { name: "SAM.gov details" });
    expect(within(samDialog).getByText(/Last run status only\. No live ping runs on check\./)).toBeInTheDocument();
    expect(within(samDialog).queryByRole("button", { name: "Check" })).not.toBeInTheDocument();
    fireEvent.click(within(samDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByText("Perplexity"));
    const pplxDialog = screen.getByRole("dialog", { name: "Perplexity details" });
    expect(within(pplxDialog).getByText(/Last run status only\. No live ping runs on check\./)).toBeInTheDocument();
    expect(within(pplxDialog).queryByRole("button", { name: "Check" })).not.toBeInTheDocument();
  });

  it("renders Step 3 30-day activity counts on cards and detail sheet, merges Meta activity, and shows No count yet on partial failure", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: [
        {
          ...SAMPLE_INTEGRATIONS[0],
          activity: { tracked: true, available: true, count: 1552, label: "1,240 texts · 312 calls (30d)", window: "30d" },
        },
        {
          ...SAMPLE_INTEGRATIONS[1],
          activity: { tracked: true, available: true, count: 519, label: "519 ad clicks (30d)", window: "30d" },
        },
        {
          ...SAMPLE_INTEGRATIONS[2],
          activity: { tracked: true, available: true, count: 94, label: "94 conversions sent (30d)", window: "30d" },
        },
        SAMPLE_INTEGRATIONS[3],
        {
          id: "sendgrid",
          category: "Messaging",
          name: "SendGrid",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, children: [] },
          activity: { tracked: true, available: false, count: null, label: null, window: "30d" },
          env: [{ key: "SENDGRID_API_KEY", present: true, required: true }],
          gates: [],
        },
        {
          id: "railway",
          category: "Infrastructure",
          name: "Railway",
          health: { status: "connected", label: "Connected", lastCheckedAt: twoHoursAgo, children: [] },
          activity: null,
          env: [{ key: "RAILWAY_TOKEN", present: true, required: false }],
          gates: [],
        },
      ],
    });

    mountHub();
    expect(await screen.findByText("1,240 texts · 312 calls in 30 days")).toBeInTheDocument();
    expect(screen.getByText("519 ad clicks · 94 conversions sent in 30 days")).toBeInTheDocument();
    expect(screen.getByText("No count yet")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Twilio"));
    const twilioDialog = screen.getByRole("dialog", { name: "Twilio details" });
    expect(within(twilioDialog).getByText("Activity")).toBeInTheDocument();
    expect(within(twilioDialog).getByText("1,240 texts · 312 calls in 30 days")).toBeInTheDocument();
    fireEvent.click(within(twilioDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByText("Railway"));
    const railwayDialog = screen.getByRole("dialog", { name: "Railway details" });
    expect(within(railwayDialog).queryByText("Activity")).not.toBeInTheDocument();
  });

  it("redirects to /admin/login preserving ?next= on 401", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-jwt", removeItem, length: 0, key: () => null });
    const loc = { pathname: "/admin/settings", search: "?tab=integrations", hash: "", href: "" };
    vi.stubGlobal("location", loc);
    overrides["/admin/integrations/health"] = () => jsonResp({ error: "Expired" }, 401);

    mountHub();
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/settings?tab=integrations")}`);
  });
});

describe("Integrations look pass (2026-12-28 audit)", () => {
  const allConnected = () => jsonResp({ integrations: SAMPLE_INTEGRATIONS.filter((entry) => entry.id !== "facebook") });

  it("leaves a zero count out of the summary line and says nothing there while the list loads", async () => {
    overrides["/admin/integrations/health"] = allConnected;
    mountHub();
    expect(screen.queryByText("Checking integrations...")).not.toBeInTheDocument();
    expect(await screen.findByText("4 connected.")).toBeInTheDocument();
    expect(screen.queryByText(/attention\./)).not.toBeInTheDocument();
  });

  it("shows nothing in an empty Attention tab, and still says when a search finds nothing", async () => {
    overrides["/admin/integrations/health"] = allConnected;
    mountHub();
    await screen.findByText("Twilio");
    fireEvent.click(screen.getByRole("button", { name: "Attention" }));
    expect(screen.queryByText("Twilio")).not.toBeInTheDocument();
    expect(screen.queryByText("Nothing needs attention.")).not.toBeInTheDocument();
    expect(screen.queryByText("No integrations match your search.")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search integrations" }), { target: { value: "does-not-exist" } });
    expect(screen.getByText("No integrations match your search.")).toBeInTheDocument();
  });

  it("keeps the sheet to facts: one word on the check button and no help sentences", async () => {
    mountHub();
    fireEvent.click(await screen.findByText("Twilio"));
    const dialog = screen.getByRole("dialog", { name: "Twilio details" });
    expect(within(dialog).getByRole("button", { name: "Check" })).toBeInTheDocument();
    expect(within(dialog).getByText("SMS: On")).toBeInTheDocument();
    for (const gone of [/Checks also run on their own/, /uses a key stored on the server/, /Change switches under/]) {
      expect(within(dialog).queryByText(gone)).not.toBeInTheDocument();
    }
  });

  it("still shows a service's problem in its sheet when no connection row names it", async () => {
    mountHub();
    fireEvent.click(await screen.findByText("Facebook"));
    const dialog = screen.getByRole("dialog", { name: "Facebook details" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Facebook signed us out.");
  });

  it("keeps the Check all button's words while a check runs", async () => {
    let finish;
    overrides["/admin/token-health/check"] = () => new Promise((resolve) => { finish = () => resolve(jsonResp({ ok: true })); });
    mountHub();
    await screen.findByText("Twilio");
    const check = screen.getByRole("button", { name: "Check all" });
    fireEvent.click(check);
    await waitFor(() => expect(check).toBeDisabled());
    expect(check).toHaveTextContent("Check all");
    expect(screen.queryByText("Checking...")).not.toBeInTheDocument();
    finish();
    await waitFor(() => expect(check).toBeEnabled());
  });

  it("shows no activity line for a count of zero, on the card or in the sheet", async () => {
    const idle = (entry, label) => ({ ...entry, activity: { tracked: true, available: true, count: 0, label, window: "30d" } });
    overrides["/admin/integrations/health"] = () => jsonResp({
      integrations: [
        idle(SAMPLE_INTEGRATIONS[0], "0 texts · 0 calls (30d)"),
        { ...SAMPLE_INTEGRATIONS[1], activity: { tracked: true, available: true, count: 519, label: "519 ad clicks (30d)", window: "30d" } },
        idle(SAMPLE_INTEGRATIONS[2], "0 conversions sent (30d)"),
      ],
    });
    mountHub();
    // Meta's two entries share one card: the one with a count still shows, the zero does not ride along.
    expect(await screen.findByText("519 ad clicks in 30 days")).toBeInTheDocument();
    expect(screen.queryByText(/0 texts/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0 conversions/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Twilio"));
    expect(within(screen.getByRole("dialog", { name: "Twilio details" })).queryByText("Activity")).not.toBeInTheDocument();
  });
});
